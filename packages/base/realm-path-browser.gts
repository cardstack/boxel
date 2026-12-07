import { on } from '@ember/modifier';
import { isDestroyed, isDestroying } from '@ember/destroyable';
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

type Listing =
  | { state: 'loading' }
  | { state: 'loaded'; entries: RealmEntry[] }
  | { state: 'failed' };

// Lists one directory of a realm as the author. `directory` is a URL, or an
// identifier in prefix form, which the loader resolves. Undefined when the
// realm refuses or nothing there serves a listing. `listed` is the URL of the
// directory listed, and `root` is the realm's own URL, which every realm
// response names, so a URL inside a realm is browsed from the realm's root.
async function listDirectory(directory: string): Promise<
  | {
      listed: string;
      root: string;
      entries: RealmEntry[];
    }
  | undefined
> {
  let response: Response;
  try {
    // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
    response = await import.meta.loader.fetch(directory, {
      headers: { Accept: SupportedMimeType.DirectoryListing },
    });
  } catch {
    return undefined;
  }
  if (!response.ok) {
    return undefined;
  }
  let listed: string;
  let root: string;
  let relationships: Record<
    string,
    { links?: { related?: string }; meta?: { kind?: string } }
  >;
  try {
    let document = await response.json();
    listed = ensureTrailingSlash(new URL(document.data.id).href);
    root = ensureTrailingSlash(
      new URL(response.headers.get('x-boxel-realm-url') ?? listed, listed).href,
    );
    relationships = document.data.relationships ?? {};
  } catch {
    return undefined;
  }
  let paths = new RealmPaths(new URL(root));
  let entries: RealmEntry[] = [];
  for (let [key, relationship] of Object.entries(relationships)) {
    let url = relationship.links?.related;
    let kind = relationship.meta?.kind;
    if (!url || (kind !== 'file' && kind !== 'directory')) {
      continue;
    }
    let path: string;
    try {
      path = paths.local(new URL(url));
    } catch {
      continue;
    }
    entries.push({
      path,
      name: kind === 'directory' ? key.replace(/\/$/, '') : key,
      kind,
      url,
    });
  }
  return { listed, root, entries };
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

export class RealmPathBrowser extends GlimmerComponent<RealmPathBrowserSignature> {
  @tracked private realmInput = this.args.realm ?? '';
  @tracked private status:
    | 'idle'
    | 'loading'
    | 'loaded'
    | 'failed'
    | 'bad-url' = this.args.realm ? 'loading' : 'idle';
  // The root of the realm being browsed.
  @tracked private root: string | undefined;
  // Each listed directory's entries, by the directory's path.
  @tracked private listings: Record<string, Listing> = {};
  @tracked private expanded: string[] = [];
  @tracked private selectedId: string | undefined;
  @tracked private added: string | undefined;
  // Counts the realms browsed, so a listing that lands after the author has
  // moved to another realm is dropped.
  private generation = 0;

  constructor(owner: Owner, args: RealmPathBrowserSignature['Args']) {
    super(owner, args);
    if (this.args.realm) {
      void this.browse(this.args.realm);
    }
  }

  private get gone() {
    return isDestroying(this) || isDestroyed(this);
  }

  private get isIdle() {
    return this.status === 'idle';
  }

  private get isLoading() {
    return this.status === 'loading';
  }

  private get isLoaded() {
    return this.status === 'loaded';
  }

  private get isFailed() {
    return this.status === 'failed';
  }

  private get isBadURL() {
    return this.status === 'bad-url';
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

  // Browses a realm by its URL, or by its identifier in prefix form, such as
  // a card's realm in a realm registered under a prefix.
  private browse = async (typed: string) => {
    let generation = ++this.generation;
    let realm = typed.trim();
    if (isPrefixForm(realm)) {
      realm = ensureTrailingSlash(realm);
    } else {
      try {
        realm = ensureTrailingSlash(new URL(realm).href);
      } catch {
        this.status = 'bad-url';
        return;
      }
    }
    this.status = 'loading';
    this.root = undefined;
    this.listings = {};
    this.expanded = [];
    this.selectedId = undefined;
    this.added = undefined;

    let listing = await listDirectory(realm);
    if (listing && listing.listed !== listing.root) {
      listing = await listDirectory(listing.root);
    }
    if (this.gone || generation !== this.generation) {
      return;
    }
    if (!listing) {
      this.status = 'failed';
      return;
    }
    this.root = listing.root;
    this.listings = { '': { state: 'loaded', entries: listing.entries } };
    this.expanded = [ROOT_ID];
    this.status = 'loaded';
    await this.revealPrefixes(generation);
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
      let entry = this.findDirectory(path);
      if (!entry) {
        continue;
      }
      await this.load(entry, generation);
      if (this.gone || generation !== this.generation) {
        return;
      }
      this.expanded = [...new Set([...this.expanded, nodeIdFor(entry)])];
    }
  }

  // Lists a directory once. A listing that failed is asked for again, so
  // opening the directory again retries it.
  private async load(entry: RealmEntry, generation: number) {
    let cached = this.listings[entry.path];
    if (cached && cached.state !== 'failed') {
      return;
    }
    this.listings = { ...this.listings, [entry.path]: { state: 'loading' } };
    let listing = await listDirectory(entry.url);
    if (this.gone || generation !== this.generation) {
      return;
    }
    this.listings = {
      ...this.listings,
      [entry.path]: listing
        ? { state: 'loaded', entries: listing.entries }
        : { state: 'failed' },
    };
  }

  // The directory at `path`, once its parent has been listed.
  private findDirectory(path: string): RealmEntry | undefined {
    let parent = this.listings[parentOf(path)];
    return parent?.state === 'loaded'
      ? parent.entries.find((e) => e.path === path && e.kind === 'directory')
      : undefined;
  }

  // Opening a directory lists it, unless it is listed already.
  private changeExpanded = (ids: string[]) => {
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

  private get nodes(): TreeNode[] {
    if (!this.root || this.listings['']?.state !== 'loaded') {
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
    let listing = this.listings[path];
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
    if (listing.entries.length === 0) {
      return undefined;
    }
    return listing.entries.map((entry) => {
      let entryId = nodeIdFor(entry);
      if (entry.kind === 'file') {
        return { id: entryId, label: entry.name, icon: 'file-text' };
      }
      let inner = this.listings[entry.path];
      let empty = inner?.state === 'loaded' && inner.entries.length === 0;
      return {
        id: entryId,
        label: entry.name,
        icon: 'Folder',
        meta: empty ? 'empty' : undefined,
        children: empty ? undefined : this.childNodes(entry.path, entryId),
      };
    });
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
        <div class='realm-row'>
          <Field @label='Realm (URL)' @reserveMessage={{false}} as |controlId|>
            <Input
              @controlId={{controlId}}
              @value={{this.realmInput}}
              @onInput={{this.updateRealmInput}}
              @placeholder='https://example.com/my-realm/'
              {{on 'keydown' this.realmKeydown}}
              data-test-realm-path-browser-realm
            />
          </Field>
          <Button
            @appearance='outlined'
            {{on 'click' this.browseTyped}}
            data-test-realm-path-browser-browse
          >
            Browse
          </Button>
        </div>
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
        <p class='realm' data-test-realm-path-browser-root>
          <span class='realm-label'>Realm</span>
          <code class='realm-url'>{{this.root}}</code>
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
          @nodes={{this.nodes}}
          @label='Directories and files in the realm'
          @expanded={{this.expanded}}
          @onExpandedChange={{this.changeExpanded}}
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
              <Button
                @icon={{PlusIcon}}
                @disabled={{this.pickedIsListed}}
                {{on 'click' this.add}}
                data-test-realm-path-browser-add
              >
                Add
                <code class='picked'>{{this.pickedPrefix}}</code>
              </Button>
              {{#if this.showListedNote}}
                <p class='hint' data-test-realm-path-browser-listed>
                  It's already a prefix.
                </p>
              {{/if}}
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
        display: grid;
        gap: var(--boxel-sp-sm);
        color: var(--foreground);
      }
      .realm-row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        align-items: end;
        gap: var(--boxel-sp-xs);
      }
      .message,
      .note,
      .hint {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
      }
      .realm {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: var(--boxel-sp-2xs);
        font-size: var(--boxel-font-size-sm);
      }
      .realm-label {
        color: var(--muted-foreground);
      }
      .realm-url,
      .picked {
        font-family: var(--font-mono);
        overflow-wrap: anywhere;
      }
      /* The selected row takes the card's own selected tier, and keeps the
         card's text color. */
      .tree {
        --pretui-selected: var(--selected);
        --pretui-primary-ink: var(--foreground);
        max-height: 20rem;
        overflow: auto;
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius-sm);
      }
      /* A long name is cut short before its chip is, so the chip always
         shows. */
      .entry-row {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-2xs);
        min-width: 0;
      }
      .entry {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        padding: 0 var(--boxel-sp-4xs);
        border-radius: var(--boxel-border-radius-xs);
      }
      .entry.covered {
        background-color: color-mix(in oklab, var(--primary) 18%, transparent);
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
const ownEvents = modifier((element: HTMLElement) => {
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
