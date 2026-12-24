import { on } from '@ember/modifier';
import { isDestroyed, isDestroying } from '@ember/destroyable';
import { guidFor } from '@ember/object/internals';
import type { TemplateOnlyComponent } from '@ember/component/template-only';
import type Owner from '@ember/owner';
import GlimmerComponent from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { modifier } from 'ember-modifier';

import {
  RealmPaths,
  SupportedMimeType,
  ensureTrailingSlash,
  isPrefixForm,
  parsePathPrefix,
  parsePathSpecifier,
  pathSpecifierMatches,
  type PathSpecifier,
} from '@cardstack/runtime-common';
import { Button } from '@cardstack/pretui/components/button';
import { Chip } from '@cardstack/pretui/components/chip';
import { Dialog } from '@cardstack/pretui/components/dialog';
import { Field } from '@cardstack/pretui/components/field';
import { Input } from '@cardstack/pretui/components/input';
import { Tree, type TreeNode } from '@cardstack/pretui/components/tree';

import PlusIcon from '@cardstack/boxel-icons/plus';

import { cn } from '@cardstack/boxel-ui/helpers';

// A browser on one realm's directories and files, for a path specifier
// (`path-specifier.gts`). It marks the entries the specifier covers, using
// runtime-common's matcher, and, given `@onAdd`, adds a picked directory or
// file as a prefix.
//
// It lists directories as the author, with the realm's own directory listing,
// so it shows nothing the author couldn't read already, and it writes nothing
// to the realm.

// One directory or file in a browsed realm.
interface RealmEntry {
  // The realm-relative path, as `RealmPaths.local` resolves it: no leading or
  // trailing slash, and `''` for the realm's root.
  path: string;
  name: string;
  kind: 'file' | 'directory';
  // Where the realm serves it, so a directory is listed at the URL the realm
  // gave for it rather than one rebuilt from its path.
  url: string;
}

// A directory's listing. One that is loading holds the request, so a second
// caller waits for the same listing rather than asking again.
type Listing =
  | { state: 'loading'; done: Promise<void> }
  | { state: 'loaded'; entries: RealmEntry[] }
  | { state: 'failed' };

// Fetches as the author. `url` is a URL, or an identifier in prefix form,
// which the loader resolves.
export function fetchAsAuthor(
  url: string,
  init: RequestInit,
): Promise<Response> {
  // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
  return import.meta.loader.fetch(url, init);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// The root of the realm that holds `url`, which can be a realm's, a
// directory's, a card's or a file's. Asked for a card document, a realm names
// itself in its response for any path inside it, including one it doesn't
// have. With a trailing slash, a realm's own URL typed without one is inside
// the realm, and a URL already inside it stays there. Undefined when nothing
// there names a realm.
async function realmOf(url: string): Promise<string | undefined> {
  try {
    let response = await fetchAsAuthor(ensureTrailingSlash(url), {
      method: 'HEAD',
      headers: { Accept: SupportedMimeType.CardJson },
    });
    let realm = response.headers.get('x-boxel-realm-url');
    return realm ? ensureTrailingSlash(new URL(realm).href) : undefined;
  } catch {
    return undefined;
  }
}

// Lists one directory of the realm at `root` as the author. Undefined when
// the realm refuses, nothing there serves a listing, or the response isn't a
// directory listing whose every entry names a file or a directory inside the
// realm.
async function listDirectory(
  directory: string,
  root: string,
): Promise<RealmEntry[] | undefined> {
  try {
    let response = await fetchAsAuthor(directory, {
      headers: { Accept: SupportedMimeType.DirectoryListing },
    });
    if (!response.ok) {
      return undefined;
    }
    let document: unknown = await response.json();
    let data = isObject(document) ? document.data : undefined;
    if (!isObject(data) || data.type !== 'directory') {
      return undefined;
    }
    let relationships = data.relationships ?? {};
    if (!isObject(relationships)) {
      return undefined;
    }
    let paths = new RealmPaths(new URL(root));
    let entries: RealmEntry[] = [];
    for (let [key, relationship] of Object.entries(relationships)) {
      let url =
        isObject(relationship) && isObject(relationship.links)
          ? relationship.links.related
          : undefined;
      let kind =
        isObject(relationship) && isObject(relationship.meta)
          ? relationship.meta.kind
          : undefined;
      if (
        typeof url !== 'string' ||
        (kind !== 'file' && kind !== 'directory')
      ) {
        return undefined;
      }
      // Throws for a URL outside the realm, which fails the listing.
      let path = paths.local(new URL(url));
      entries.push({
        path,
        name: kind === 'directory' ? key.replace(/\/$/, '') : key,
        kind,
        url,
      });
    }
    return entries;
  } catch {
    return undefined;
  }
}

// A tree node's id: `/` for the realm's root, a directory's path with a
// trailing slash, and a file's path, so a directory and a file of the same
// name never share one. A row that stands in for a directory's contents while
// they load has an id holding a NUL, which no realm path can.
const ROOT_ID = '/';
const STAND_IN = '\u0000';

function nodeIdFor(entry: Pick<RealmEntry, 'path' | 'kind'>): string {
  if (entry.path === '') {
    return ROOT_ID;
  }
  return entry.kind === 'directory' ? `${entry.path}/` : entry.path;
}

function entryFor(
  nodeId: string,
): Pick<RealmEntry, 'path' | 'kind'> | undefined {
  if (nodeId.includes(STAND_IN)) {
    return undefined;
  }
  if (nodeId === ROOT_ID) {
    return { path: '', kind: 'directory' };
  }
  return nodeId.endsWith('/')
    ? { path: nodeId.slice(0, -1), kind: 'directory' }
    : { path: nodeId, kind: 'file' };
}

// The directories that hold a prefix's directory or file, from the realm's
// root down, so the browser can open them and show the prefix's own entry.
function ancestorsOf(segments: readonly string[]): string[] {
  let ancestors: string[] = [];
  for (let i = 1; i < segments.length; i++) {
    ancestors.push(segments.slice(0, i).join('/'));
  }
  return ancestors;
}

function parentOf(path: string): string {
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
}

// Escapes what a prefix can't hold as written: `*` and `:`, which are
// reserved, `?` and `#`, and optionally `%`. Whitespace at either end of the
// whole prefix is escaped too.
function spell(path: string, escapePercent: boolean): string {
  let spelled = path
    .split('/')
    .map((segment) =>
      (escapePercent ? segment.replaceAll('%', '%25') : segment)
        .replaceAll('*', '%2A')
        .replaceAll(':', '%3A')
        .replaceAll('?', '%3F')
        .replaceAll('#', '%23'),
    )
    .join('/');
  return spelled.replace(/^\s+|\s+$/g, (space) => encodeURIComponent(space));
}

// The prefix that names one entry, written so that it parses back to exactly
// the entry's path, or why no prefix can. It is spelled as the path reads
// where that parses back, so `blog/My Post.json` stays readable, and with
// every `%` escaped where it doesn't.
function prefixFor(
  entry: Pick<RealmEntry, 'path' | 'kind'>,
): { prefix: string } | { reason: string } {
  if (entry.path === '') {
    return { prefix: '/' };
  }
  let suffix = entry.kind === 'directory' ? '/' : '';
  let expected = entry.path + suffix;
  let lastError: string | undefined;
  for (let escapePercent of [false, true]) {
    let candidate = spell(entry.path, escapePercent) + suffix;
    let result = parsePathPrefix(candidate);
    if (result.ok && result.prefix.path === expected) {
      return { prefix: candidate };
    }
    lastError = result.ok ? undefined : result.error.message;
  }
  return {
    reason: lastError ?? "No path prefix can name this realm's path exactly.",
  };
}

// Whether `prefix` already names the same path as one of `prefixes`.
function alreadyListed(prefixes: readonly string[], prefix: string): boolean {
  let wanted = parsePathPrefix(prefix);
  if (!wanted.ok) {
    return prefixes.includes(prefix);
  }
  return prefixes.some((existing) => {
    let parsed = parsePathPrefix(existing);
    return parsed.ok && parsed.prefix.path === wanted.prefix.path;
  });
}

interface EntryState {
  // The specifier's matcher matches this entry.
  covered: boolean;
  // A directory the matcher doesn't match, holding a path it does.
  holdsCovered: boolean;
}

interface RealmPathBrowserSignature {
  Args: {
    prefixes: readonly string[];
    // The realm the browser starts on.
    realm: string | undefined;
    chooseRealm: boolean;
    // Present in the editor: adds a picked entry's prefix.
    onAdd?: (prefix: string) => void;
  };
}

// A realm's directories and files as a tree, listed as the author one
// directory at a time as the author opens them. A browser holds one and draws
// its `nodes` with a Tree. `showFile` decides which files are listed;
// directories are always listed.
export class RealmTree {
  @tracked status: 'idle' | 'loading' | 'loaded' | 'failed' | 'bad-url' =
    'idle';
  // The root of the realm being browsed.
  @tracked root: string | undefined;
  // Each listed directory's entries, by the directory's path. A Map, so a
  // directory named like an object's own property, such as `constructor`, is
  // looked up like any other.
  @tracked private listings: Map<string, Listing> = new Map();
  @tracked expanded: string[] = [];
  // Counts the realms browsed, so a listing that lands after the author has
  // moved to another realm is dropped.
  private generation = 0;
  // Whether the browser holding the tree is gone, so nothing lands on it.
  private isGone: () => boolean;
  private showFile: (name: string) => boolean;

  constructor(
    isGone: () => boolean,
    showFile: (name: string) => boolean = () => true,
  ) {
    this.isGone = isGone;
    this.showFile = showFile;
  }

  // Whether a step of the browse that `generation` counts should still land.
  isCurrent(generation: number): boolean {
    return !this.isGone() && generation === this.generation;
  }

  // Browses the realm that holds a URL, or an identifier in prefix form, such
  // as a card's in a realm registered under a prefix. The URL can be the
  // realm's own, or that of a directory, a card or a file inside it; the
  // realm is browsed from its root. Answers the browse's generation once its
  // root is listed, or undefined when it failed or another browse overtook
  // it.
  async browse(typed: string): Promise<number | undefined> {
    let generation = ++this.generation;
    let url = typed.trim();
    if (!isPrefixForm(url)) {
      try {
        url = new URL(url).href;
      } catch {
        this.status = 'bad-url';
        return undefined;
      }
    }
    this.status = 'loading';
    this.root = undefined;
    this.listings = new Map();
    this.expanded = [];

    let root = await realmOf(url);
    let entries = root ? await listDirectory(root, root) : undefined;
    if (!this.isCurrent(generation)) {
      return undefined;
    }
    if (!root || !entries) {
      this.status = 'failed';
      return undefined;
    }
    this.root = root;
    this.listings = new Map([['', { state: 'loaded', entries }]]);
    this.expanded = [ROOT_ID];
    this.status = 'loaded';
    return generation;
  }

  private setListing(path: string, listing: Listing) {
    this.listings = new Map(this.listings).set(path, listing);
  }

  // Lists a directory once, and settles when its listing has landed. A
  // caller that finds the listing loading waits for that same request. A
  // listing that failed is asked for again, so opening the directory again
  // retries it.
  load(entry: RealmEntry, generation: number): Promise<void> {
    let cached = this.listings.get(entry.path);
    if (cached?.state === 'loading') {
      return cached.done;
    }
    let root = this.root;
    if (cached?.state === 'loaded' || !root) {
      return Promise.resolve();
    }
    let done = this.fetchListing(entry, root, generation);
    this.setListing(entry.path, { state: 'loading', done });
    return done;
  }

  private async fetchListing(
    entry: RealmEntry,
    root: string,
    generation: number,
  ) {
    let entries = await listDirectory(entry.url, root);
    if (!this.isCurrent(generation)) {
      return;
    }
    this.setListing(
      entry.path,
      entries ? { state: 'loaded', entries } : { state: 'failed' },
    );
  }

  // The directory at `path`, once its parent has been listed.
  findDirectory(path: string): RealmEntry | undefined {
    let parent = this.listings.get(parentOf(path));
    return parent?.state === 'loaded'
      ? parent.entries.find((e) => e.path === path && e.kind === 'directory')
      : undefined;
  }

  // The listed file a tree node stands for.
  fileFor(nodeId: string): RealmEntry | undefined {
    let target = entryFor(nodeId);
    if (!target || target.kind !== 'file') {
      return undefined;
    }
    let parent = this.listings.get(parentOf(target.path));
    return parent?.state === 'loaded'
      ? parent.entries.find((e) => e.path === target.path && e.kind === 'file')
      : undefined;
  }

  expand(entry: Pick<RealmEntry, 'path' | 'kind'>) {
    this.expanded = [...new Set([...this.expanded, nodeIdFor(entry)])];
  }

  // Opens a directory's node, or closes it when it is open.
  toggle(nodeId: string) {
    if (entryFor(nodeId)?.kind !== 'directory') {
      return;
    }
    this.changeExpanded(
      this.expanded.includes(nodeId)
        ? this.expanded.filter((id) => id !== nodeId)
        : [...this.expanded, nodeId],
    );
  }

  // Opening a directory lists it, unless it is listed already.
  changeExpanded = (ids: string[]) => {
    let opened = ids.filter((id) => !this.expanded.includes(id));
    this.expanded = ids;
    for (let id of opened) {
      let target = entryFor(id);
      if (!target || target.path === '' || target.kind !== 'directory') {
        continue;
      }
      let entry = this.findDirectory(target.path);
      if (entry) {
        void this.load(entry, this.generation);
      }
    }
  };

  get nodes(): TreeNode[] {
    if (!this.root || this.listings.get('')?.state !== 'loaded') {
      return [];
    }
    return [
      {
        id: ROOT_ID,
        label: '/',
        icon: 'Folder',
        meta: 'whole realm',
        children: this.childNodes('', ROOT_ID),
      },
    ];
  }

  private childNodes(path: string, id: string): TreeNode[] | undefined {
    let listing = this.listings.get(path);
    if (!listing || listing.state === 'loading') {
      return [{ id: `${id}${STAND_IN}`, label: 'Loading…', disabled: true }];
    }
    if (listing.state === 'failed') {
      return [
        {
          id: `${id}${STAND_IN}`,
          label:
            "Couldn't list this directory. Collapse it and open it again to retry.",
          disabled: true,
        },
      ];
    }
    let entries = listing.entries.filter(
      (entry) => entry.kind === 'directory' || this.showFile(entry.name),
    );
    if (entries.length === 0) {
      return undefined;
    }
    return entries.map((entry) => {
      let entryId = nodeIdFor(entry);
      if (entry.kind === 'file') {
        return { id: entryId, label: entry.name, icon: 'file-text' };
      }
      let inner = this.listings.get(entry.path);
      let empty =
        inner?.state === 'loaded' &&
        !inner.entries.some(
          (e) => e.kind === 'directory' || this.showFile(e.name),
        );
      return {
        id: entryId,
        label: entry.name,
        icon: 'Folder',
        meta: empty ? 'empty' : undefined,
        children: empty ? undefined : this.childNodes(entry.path, entryId),
      };
    });
  }
}

export class RealmPathBrowser extends GlimmerComponent<RealmPathBrowserSignature> {
  @tracked private realmInput = this.args.realm ?? '';
  private tree = new RealmTree(() => this.gone);
  @tracked private selectedId: string | undefined;
  @tracked private added: string | undefined;

  constructor(owner: Owner, args: RealmPathBrowserSignature['Args']) {
    super(owner, args);
    if (this.args.realm) {
      this.tree.status = 'loading';
      void this.browse(this.args.realm);
    }
  }

  private get gone() {
    return isDestroying(this) || isDestroyed(this);
  }

  private get isIdle() {
    return this.tree.status === 'idle';
  }

  private get isLoading() {
    return this.tree.status === 'loading';
  }

  private get isLoaded() {
    return this.tree.status === 'loaded';
  }

  private get isFailed() {
    return this.tree.status === 'failed';
  }

  private get isBadURL() {
    return this.tree.status === 'bad-url';
  }

  // The specifier, parsed, or undefined when a prefix in it is invalid.
  private get specifier(): PathSpecifier | undefined {
    let result = parsePathSpecifier(this.args.prefixes);
    return result.ok ? result.specifier : undefined;
  }

  private get isInvalid() {
    return this.specifier === undefined;
  }

  private get hasNoLimit() {
    return this.specifier?.prefixes.length === 0;
  }

  private browse = async (typed: string) => {
    this.selectedId = undefined;
    this.added = undefined;
    let generation = await this.tree.browse(typed);
    if (generation !== undefined) {
      await this.revealPrefixes(generation);
    }
  };

  // Opens the directories that lead to each prefix, so what it covers shows
  // without the author opening them one by one.
  private async revealPrefixes(generation: number) {
    let specifier = this.specifier;
    if (!specifier) {
      return;
    }
    let toOpen = new Set<string>();
    for (let prefix of specifier.prefixes) {
      for (let ancestor of ancestorsOf(prefix.segments)) {
        toOpen.add(ancestor);
      }
    }
    // Shorter paths first, so each directory's parent is listed before it.
    let ordered = [...toOpen].sort(
      (a, b) => a.split('/').length - b.split('/').length,
    );
    for (let path of ordered) {
      let entry = this.tree.findDirectory(path);
      if (!entry) {
        continue;
      }
      await this.tree.load(entry, generation);
      if (!this.tree.isCurrent(generation)) {
        return;
      }
      this.tree.expand(entry);
    }
  }

  // Whether the matcher matches the entry a row shows, and for a directory
  // it doesn't match, whether it holds a path the matcher does. An invalid
  // specifier marks nothing: what it covers is up to whatever reads it.
  private entryState = (node: TreeNode): EntryState => {
    let entry = entryFor(node.id);
    let specifier = this.specifier;
    if (!entry || !specifier) {
      return { covered: false, holdsCovered: false };
    }
    let covered = pathSpecifierMatches(specifier, entry.path, entry.kind);
    if (covered || entry.kind !== 'directory') {
      return { covered, holdsCovered: false };
    }
    let segments = entry.path === '' ? [] : entry.path.split('/');
    let holdsCovered = specifier.prefixes.some(
      (prefix) =>
        prefix.segments.length > segments.length &&
        segments.every((segment, i) => prefix.segments[i] === segment),
    );
    return { covered, holdsCovered };
  };

  private get treeSelected(): string | null {
    return this.selectedId ?? null;
  }

  // A new selection clears the last "Added" note, which spoke of the entry
  // selected before.
  private select = (node: TreeNode) => {
    if (this.args.onAdd && entryFor(node.id)) {
      if (node.id !== this.selectedId) {
        this.added = undefined;
      }
      this.selectedId = node.id;
    }
  };

  // The picked entry, and the prefix that would name it.
  private get selection():
    | { prefix: string; listed: boolean }
    | { reason: string }
    | undefined {
    let entry = this.selectedId ? entryFor(this.selectedId) : undefined;
    if (!entry) {
      return undefined;
    }
    let named = prefixFor(entry);
    if ('reason' in named) {
      return named;
    }
    return {
      prefix: named.prefix,
      listed: alreadyListed(this.args.prefixes, named.prefix),
    };
  }

  // The picked prefix's element, which describes the Add button.
  private get pickedId(): string {
    return `${guidFor(this)}-picked`;
  }

  private get pickedPrefix(): string | undefined {
    let selection = this.selection;
    return selection && 'prefix' in selection ? selection.prefix : undefined;
  }

  private get pickedIsListed(): boolean {
    let selection = this.selection;
    return selection !== undefined && 'listed' in selection
      ? selection.listed
      : false;
  }

  // The selection is listed because it was just added here: the "Added" note
  // says so, and "already a prefix" would read as a refusal.
  private get showListedNote(): boolean {
    return this.pickedIsListed && this.added !== this.pickedPrefix;
  }

  private get pickRefusal(): string | undefined {
    let selection = this.selection;
    return selection && 'reason' in selection ? selection.reason : undefined;
  }

  private add = () => {
    let prefix = this.pickedPrefix;
    if (!prefix || this.pickedIsListed) {
      return;
    }
    this.args.onAdd?.(prefix);
    this.added = prefix;
  };

  private updateRealmInput = (value: string) => {
    this.realmInput = value;
  };

  private browseTyped = () => {
    void this.browse(this.realmInput);
  };

  private realmKeydown = (event: Event) => {
    if ((event as KeyboardEvent).key === 'Enter') {
      event.preventDefault();
      this.browseTyped();
    }
  };

  <template>
    <div class='realm-path-browser' data-test-realm-path-browser>
      {{#if @chooseRealm}}
        {{! The Browse button sits in the input's own row, so the two line up
          whatever the field draws around its control. }}
        <Field
          @label='Realm (URL)'
          @reserveMessage={{false}}
          class='realm-field'
        >
          <:default as |controlId|>
            <Input
              @controlId={{controlId}}
              @value={{this.realmInput}}
              @onInput={{this.updateRealmInput}}
              @placeholder='https://example.com/my-realm/'
              {{on 'keydown' this.realmKeydown}}
              data-test-realm-path-browser-realm
            />
          </:default>
          <:inlineEnd>
            <Button
              @appearance='outlined'
              class='browse'
              {{on 'click' this.browseTyped}}
              data-test-realm-path-browser-browse
            >
              Browse
            </Button>
          </:inlineEnd>
        </Field>
      {{/if}}

      {{#if this.isIdle}}
        <p class='message' data-test-realm-path-browser-idle>
          {{#if @chooseRealm}}
            Enter a realm's URL to see its directories and files.
          {{else}}
            This card isn't in a realm yet, so there is nothing to browse.
          {{/if}}
        </p>
      {{else if this.isBadURL}}
        <p class='message' role='alert' data-test-realm-path-browser-bad-url>
          That isn't a URL. Enter the realm's URL, such as
          https://example.com/my-realm/.
        </p>
      {{else if this.isLoading}}
        <p class='message' role='status' data-test-realm-path-browser-loading>
          Listing the realm…
        </p>
      {{else if this.isFailed}}
        <p class='message' role='alert' data-test-realm-path-browser-failed>
          This realm can't be listed. It may not exist, or you may not be able
          to read it.
        </p>
      {{else if this.isLoaded}}
        <p class='labelled' data-test-realm-path-browser-root>
          <span class='label'>Realm</span>
          <code class='value'>{{this.tree.root}}</code>
        </p>
        {{#if this.isInvalid}}
          <p class='note' data-test-realm-path-browser-invalid>
            A prefix in this path specifier is invalid, which makes the whole
            specifier invalid, so nothing is marked as covered. Fix it to see
            what the specifier covers.
          </p>
        {{else if this.hasNoLimit}}
          <p class='note' data-test-realm-path-browser-no-limit>
            No path limit: every path in the realm is covered.
          </p>
        {{/if}}
        <Tree
          @nodes={{this.tree.nodes}}
          @label='Directories and files in the realm'
          @expanded={{this.tree.expanded}}
          @onExpandedChange={{this.tree.changeExpanded}}
          @selected={{this.treeSelected}}
          @onSelect={{this.select}}
          class='tree'
          data-test-realm-path-browser-tree
        >
          <:label as |node|>
            {{#let (this.entryState node) as |state|}}
              <span class='entry-row'>
                <span
                  class={{cn 'entry' covered=state.covered}}
                  data-test-realm-path-entry={{node.id}}
                  data-test-realm-path-covered={{if state.covered 'true'}}
                  data-test-realm-path-holds-covered={{if
                    state.holdsCovered
                    'true'
                  }}
                >{{node.label}}</span>
                {{#if state.covered}}
                  <Chip
                    @label='covered'
                    @tone='primary'
                    @appearance='soft'
                    @dot={{false}}
                    class='mark'
                  />
                {{else if state.holdsCovered}}
                  <Chip
                    @label='holds covered paths'
                    @appearance='plain'
                    class='mark'
                  />
                {{/if}}
              </span>
            {{/let}}
          </:label>
        </Tree>
        {{#if @onAdd}}
          <div class='pick' data-test-realm-path-browser-pick>
            {{#if this.pickedPrefix}}
              {{! The prefix sits outside the button, so it stays readable
                while the button is disabled. }}
              <p class='labelled' data-test-realm-path-browser-picked>
                <span class='label'>Prefix</span>
                <code
                  class='value'
                  id={{this.pickedId}}
                >{{this.pickedPrefix}}</code>
              </p>
              <div class='add-row'>
                <Button
                  @icon={{PlusIcon}}
                  @disabled={{this.pickedIsListed}}
                  aria-describedby={{this.pickedId}}
                  {{on 'click' this.add}}
                  data-test-realm-path-browser-add
                >
                  Add prefix
                </Button>
                {{#if this.showListedNote}}
                  <p class='hint' data-test-realm-path-browser-listed>
                    It's already a prefix.
                  </p>
                {{/if}}
              </div>
            {{else if this.pickRefusal}}
              <p class='hint' data-test-realm-path-browser-unnamed>
                {{this.pickRefusal}}
              </p>
            {{else}}
              <p class='hint'>
                Select a directory or a file to add it as a prefix.
              </p>
            {{/if}}
            <p
              class='hint'
              role='status'
              data-test-realm-path-browser-added
            >{{#if this.added}}Added {{this.added}}.{{/if}}</p>
          </div>
        {{/if}}
      {{/if}}
    </div>
    <style scoped>
      .realm-path-browser {
        --_tree-max-height: 20rem;
        --_covered: color-mix(in oklab, var(--primary) 18%, transparent);
        display: grid;
        gap: var(--boxel-sp-sm);
      }
      /* The input and the Browse button share one height, so their top and
         bottom edges line up. */
      .realm-field {
        --pretui-row-h: var(--boxel-form-control-height-sm);
      }
      .browse {
        margin-inline-start: var(--boxel-sp-xs);
      }
      .message,
      .note,
      .hint {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
      }
      .labelled {
        display: flex;
        align-items: baseline;
        gap: var(--boxel-sp-2xs);
        justify-self: stretch;
        font-size: var(--boxel-font-size-sm);
      }
      .label {
        flex: none;
        color: var(--muted-foreground);
      }
      .value {
        flex: 1 1 0;
        min-width: 0;
        font-family: var(--font-mono);
        overflow-wrap: break-word;
      }
      /* The selected row takes the card's own selected tier, and keeps the
         card's text color. */
      .tree {
        --pretui-selected: var(--selected);
        --pretui-primary-ink: var(--foreground);
        max-height: var(--_tree-max-height);
        overflow: auto;
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius-sm);
      }
      /* A long name wraps, rather than being cut short, and its chip stays
         beside it. The Tree keeps a label on one line, so the row sets its
         own wrapping. */
      .entry-row {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-2xs);
        min-width: 0;
        white-space: normal;
      }
      .entry {
        min-width: 0;
        overflow-wrap: break-word;
        padding: 0 var(--boxel-sp-4xs);
        border-radius: var(--boxel-border-radius-xs);
      }
      .entry.covered {
        background-color: var(--_covered);
        color: var(--foreground);
      }
      .mark {
        flex: none;
      }
      .pick {
        display: grid;
        justify-items: start;
        gap: var(--boxel-sp-2xs);
      }
      .add-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xs);
      }
    </style>
  </template>
}

// A `RealmPathBrowser` in a dialog. Its caller renders it once it first
// opens, and keeps it rendered after it closes, so closing the native dialog
// returns the focus to the button that opened it. The browser inside is made
// afresh each time it opens. A view that is never opened, as in a prerender,
// lists nothing.
interface BrowseDialogSignature {
  Args: {
    open: boolean;
    title: string;
    onClose: () => void;
    prefixes: readonly string[];
    realm: string | undefined;
    chooseRealm: boolean;
    onAdd?: (prefix: string) => void;
  };
}

// A modal owns its events. The dialog sits inside the card's DOM, so its key
// presses and clicks would otherwise reach the host behind it: Escape would
// leave edit mode or close the card instead of closing the dialog, and a click
// would open a linked card that holds the field. The dialog's own Escape is
// the native `cancel`, which stopping propagation leaves alone.
export const ownEvents = modifier((element: HTMLElement) => {
  let stop = (event: Event) => event.stopPropagation();
  element.addEventListener('keydown', stop);
  element.addEventListener('click', stop);
  return () => {
    element.removeEventListener('keydown', stop);
    element.removeEventListener('click', stop);
  };
});

export const BrowseDialog: TemplateOnlyComponent<BrowseDialogSignature> =
  <template>
    <Dialog
      @open={{@open}}
      @onClose={{@onClose}}
      @label={{@title}}
      @size='l'
      {{ownEvents}}
      data-test-path-specifier-browse-dialog
    >
      <:title>{{@title}}</:title>
      <:default>
        {{#if @open}}
          <RealmPathBrowser
            @prefixes={{@prefixes}}
            @realm={{@realm}}
            @chooseRealm={{@chooseRealm}}
            @onAdd={{@onAdd}}
          />
        {{/if}}
      </:default>
      <:footer>
        <Button {{on 'click' @onClose}} data-test-path-specifier-browse-close>
          {{if @onAdd 'Done' 'Close'}}
        </Button>
      </:footer>
    </Dialog>
  </template>;
