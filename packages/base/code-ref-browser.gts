import { fn } from '@ember/helper';
import { guidFor } from '@ember/object/internals';
import { on } from '@ember/modifier';
import { isDestroyed, isDestroying } from '@ember/destroyable';
import type Owner from '@ember/owner';
import GlimmerComponent from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import {
  RealmPaths,
  SupportedMimeType,
  isPrefixForm,
  pathSegmentsOfIdentifier,
  ri,
  rri,
  trimExecutableExtension,
  type DefinitionKind,
  type ResolvedCodeRef,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import { Button } from '@cardstack/pretui/components/button';
import { Dialog } from '@cardstack/pretui/components/dialog';
import { Tree, type TreeNode } from '@cardstack/pretui/components/tree';

import { RealmTree, fetchAsAuthor, ownEvents } from './realm-path-browser';

// The Browse dialog of a code ref field (`code-ref.gts`): it offers the types
// the field suggests, and the types each module of the card's realm exports,
// as the realm's definition cache records them (`_module-definitions`), so
// what it offers is what the realm itself reads the module as. Picking one
// hands its code ref to the field.
//
// It reads as the author, so it shows nothing the author couldn't read
// already, and it writes nothing to the realm.

// One type a module exports.
interface ExportedType {
  name: string;
  kind: DefinitionKind;
  displayName: string | null;
}

type Exports =
  | { state: 'loading' }
  | { state: 'loaded'; types: ExportedType[] }
  // The realm is still rendering the module.
  | { state: 'not-ready'; message: string }
  | { state: 'failed'; message: string };

// The entry that names a module of the realm from the card holding the field:
// a path relative to the card, so the field resolves it against the card's
// canonical id and stores the module the way the realm names it, in prefix
// form for a realm registered under a prefix. `cardPath` and `modulePath` are
// realm-relative paths.
export function relativeReference(
  cardPath: string,
  modulePath: string,
): string {
  let from = cardPath.split('/').slice(0, -1);
  let to = modulePath.split('/');
  let shared = 0;
  while (
    shared < from.length &&
    shared < to.length - 1 &&
    from[shared] === to[shared]
  ) {
    shared++;
  }
  let up = from.length - shared;
  let rest = to.slice(shared).join('/');
  return up === 0 ? `./${rest}` : `${'../'.repeat(up)}${rest}`;
}

// A module's URL as the realm names it: its prefix form when the realm is
// registered under a prefix, the URL itself otherwise.
function canonicalIdentifier(url: string): string {
  let virtualNetwork: VirtualNetwork | undefined;
  try {
    // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
    virtualNetwork = import.meta.loader.getVirtualNetwork();
  } catch {
    return url;
  }
  return virtualNetwork ? virtualNetwork.unresolveURL(url) : url;
}

// Files that can hold a module.
const MODULE_FILE = /\.(gts|gjs|ts|js)$/;

const KIND_WORDS: Record<DefinitionKind, string> = {
  'card-def': 'card',
  'field-def': 'field',
  'file-def': 'file',
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// What an error response says went wrong, in the realm's own words.
async function errorMessageOf(response: Response): Promise<string> {
  try {
    let document: unknown = await response.json();
    let errors = isObject(document) ? document.errors : undefined;
    let first = Array.isArray(errors) ? errors[0] : undefined;
    if (isObject(first)) {
      for (let key of ['detail', 'message', 'title']) {
        if (typeof first[key] === 'string' && first[key]) {
          return first[key] as string;
        }
      }
    }
  } catch {
    // Not JSON: fall through to the status.
  }
  return `The realm answered ${response.status}.`;
}

// Reads the types a module exports.
async function readExports(root: string, moduleURL: string): Promise<Exports> {
  let url = `${root}_module-definitions?module=${encodeURIComponent(moduleURL)}`;
  let response: Response;
  try {
    response = await fetchAsAuthor(url, {
      headers: { Accept: SupportedMimeType.JSONAPI },
    });
  } catch {
    return { state: 'failed', message: "The realm couldn't be reached." };
  }
  if (response.status === 503) {
    return { state: 'not-ready', message: await errorMessageOf(response) };
  }
  if (response.status === 404) {
    return {
      state: 'failed',
      message: "This file isn't a module the realm can load.",
    };
  }
  if (!response.ok) {
    return { state: 'failed', message: await errorMessageOf(response) };
  }
  try {
    let document: unknown = await response.json();
    let data = isObject(document) ? document.data : undefined;
    let attributes = isObject(data) ? data.attributes : undefined;
    let exports = isObject(attributes) ? attributes.exports : undefined;
    if (!Array.isArray(exports)) {
      throw new Error('no exports');
    }
    return { state: 'loaded', types: exports as ExportedType[] };
  } catch {
    return {
      state: 'failed',
      message: "The realm's answer couldn't be read.",
    };
  }
}

interface CodeRefBrowserSignature {
  Args: {
    // The realm to browse: the card's own.
    realm: string | undefined;
    // The card's id, which a picked module is named relative to. Undefined
    // for a card with no id yet, whose picks name the module's URL.
    cardId: string | undefined;
    // The kinds of type the field takes.
    kinds: readonly DefinitionKind[];
    suggestedTypes: readonly ResolvedCodeRef[];
    // Takes the entry the field's input is given.
    onPick: (entry: string) => void;
  };
}

class CodeRefBrowser extends GlimmerComponent<CodeRefBrowserSignature> {
  private tree = new RealmTree(
    () => this.gone,
    (name) => MODULE_FILE.test(name),
  );
  @tracked private selectedId: string | undefined;
  // The module selected in the tree: its URL and its realm-relative path,
  // each without the file's extension.
  @tracked private module: string | undefined;
  @tracked private modulePath: string | undefined;
  @tracked private exports: Exports | undefined;

  constructor(owner: Owner, args: CodeRefBrowserSignature['Args']) {
    super(owner, args);
    if (this.args.realm) {
      this.tree.status = 'loading';
      void this.tree.browse(this.args.realm);
    }
  }

  private get gone() {
    return isDestroying(this) || isDestroyed(this);
  }

  private get status() {
    return this.tree.status;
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

  private get kindWords(): string {
    let words = this.args.kinds.map((kind) => KIND_WORDS[kind]);
    return words.length > 1
      ? `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`
      : (words[0] ?? 'card');
  }

  private get types(): ExportedType[] {
    let exports = this.exports;
    return exports?.state === 'loaded'
      ? exports.types.filter((type) => this.args.kinds.includes(type.kind))
      : [];
  }

  private get exportsLoading() {
    return this.exports?.state === 'loading';
  }

  private get exportsLoaded() {
    return this.exports?.state === 'loaded';
  }

  private get exportsNotReady() {
    return this.exports?.state === 'not-ready';
  }

  private get exportsFailed() {
    return this.exports?.state === 'failed';
  }

  private get exportsMessage(): string | undefined {
    let exports = this.exports;
    return exports?.state === 'not-ready' || exports?.state === 'failed'
      ? exports.message
      : undefined;
  }

  private select = (node: TreeNode) => {
    let file = this.tree.fileFor(node.id);
    if (!file) {
      return;
    }
    this.selectedId = node.id;
    this.module = trimExecutableExtension(file.url);
    this.modulePath = trimExecutableExtension(file.path);
    void this.loadExports();
  };

  private loadExports = async () => {
    let module = this.module;
    let root = this.tree.root;
    if (!module || !root) {
      return;
    }
    this.exports = { state: 'loading' };
    let exports = await readExports(root, module);
    // Dropped when the author has moved to another module meanwhile.
    if (this.gone || module !== this.module) {
      return;
    }
    this.exports = exports;
  };

  // A click on a folder's row, outside its arrow, opens or closes it, as the
  // arrow does: a folder can't be picked. The Tree selects on Enter and opens
  // a folder itself, and a key press makes no click, so the keyboard doesn't
  // reach this.
  private toggleFolder = (event: Event) => {
    let target = event.target as HTMLElement | null;
    if (!target || target.closest('[data-tree-twisty]')) {
      return;
    }
    let row = target.closest<HTMLElement>('[data-tree-id]');
    let id = row?.dataset.treeId;
    if (id && row?.dataset.branch === 'true') {
      this.tree.toggle(id);
    }
  };

  // The card's path in the browsed realm, without its extension, or
  // undefined when the card has no id or isn't in that realm. A prefix-form id
  // names its realm by the prefix, which maps to the realm's root.
  private get cardPath(): string | undefined {
    let { cardId } = this.args;
    let root = this.tree.root;
    if (!cardId || !root) {
      return undefined;
    }
    if (isPrefixForm(cardId)) {
      return trimExecutableExtension(
        pathSegmentsOfIdentifier(cardId).join('/'),
      );
    }
    let paths = new RealmPaths(ri(root));
    let id = rri(cardId);
    return paths.inRealm(id)
      ? trimExecutableExtension(paths.local(id))
      : undefined;
  }

  // A pick names the module relative to the card. With no card to be
  // relative to, it names the module the way the realm does: in prefix form
  // for a realm registered under a prefix, as a URL otherwise.
  private pick = (name: string) => {
    let { cardPath } = this;
    let module =
      cardPath !== undefined && this.modulePath !== undefined
        ? relativeReference(cardPath, this.modulePath)
        : this.module && canonicalIdentifier(this.module);
    if (module) {
      this.args.onPick(`${module}/${name}`);
    }
  };

  private pickSuggested = (type: ResolvedCodeRef) => {
    this.args.onPick(`${type.module}/${type.name}`);
  };

  private get suggestedHeadingId() {
    return `${guidFor(this)}-suggested`;
  }

  private get realmHeadingId() {
    return `${guidFor(this)}-realm`;
  }

  private labelOf = (type: ExportedType) => type.displayName ?? type.name;

  private showsName = (type: ExportedType) =>
    type.displayName !== null && type.displayName !== type.name;

  <template>
    <div class='code-ref-browser' data-test-code-ref-browser>
      {{#if @suggestedTypes.length}}
        <section class='section' aria-labelledby={{this.suggestedHeadingId}}>
          <h3 class='heading' id={{this.suggestedHeadingId}}>Suggested types</h3>
          <ul class='types' data-test-code-ref-browser-suggested>
            {{#each @suggestedTypes as |type|}}
              <li>
                <Button
                  @appearance='plain'
                  class='type'
                  {{on 'click' (fn this.pickSuggested type)}}
                  data-test-code-ref-browser-suggested-type={{type.name}}
                >
                  <span class='type-name'>{{type.name}}</span>
                  <code class='type-module'>{{type.module}}</code>
                </Button>
              </li>
            {{/each}}
          </ul>
        </section>
      {{/if}}

      <section class='section' aria-labelledby={{this.realmHeadingId}}>
        <h3 class='heading' id={{this.realmHeadingId}}>Types in this realm</h3>
        {{#if this.isIdle}}
          <p class='message' data-test-code-ref-browser-idle>
            This card isn't in a realm yet, so there is nothing to browse.
          </p>
        {{else if this.isLoading}}
          <p class='message' role='status' data-test-code-ref-browser-loading>
            Listing the realm…
          </p>
        {{else if this.isLoaded}}
          <div class='columns'>
            <Tree
              @nodes={{this.tree.nodes}}
              @label='Modules in the realm'
              @expanded={{this.tree.expanded}}
              @onExpandedChange={{this.tree.changeExpanded}}
              @selected={{this.selectedId}}
              @onSelect={{this.select}}
              class='tree'
              {{on 'click' this.toggleFolder}}
              data-test-code-ref-browser-tree
            >
              <:label as |node|>
                <span class='entry-row'>
                  <span
                    class='entry'
                    data-test-code-ref-browser-entry={{node.id}}
                  >{{node.label}}</span>
                </span>
              </:label>
            </Tree>
            <div class='exports' data-test-code-ref-browser-exports>
              {{#if this.exportsLoading}}
                <p class='message' role='status'>Reading the module…</p>
              {{else if this.exportsNotReady}}
                <p class='message' role='status'>
                  The realm is still reading this module.
                </p>
                <Button
                  @appearance='outlined'
                  @size='s'
                  {{on 'click' this.loadExports}}
                  data-test-code-ref-browser-retry
                >
                  Try again
                </Button>
              {{else if this.exportsFailed}}
                <p
                  class='message'
                  role='alert'
                  data-test-code-ref-browser-exports-failed
                >
                  {{this.exportsMessage}}
                </p>
                <Button
                  @appearance='outlined'
                  @size='s'
                  {{on 'click' this.loadExports}}
                  data-test-code-ref-browser-retry
                >
                  Try again
                </Button>
              {{else if this.exportsLoaded}}
                {{#if this.types.length}}
                  <ul class='types' data-test-code-ref-browser-types>
                    {{#each this.types as |type|}}
                      <li>
                        <Button
                          @appearance='plain'
                          class='type'
                          {{on 'click' (fn this.pick type.name)}}
                          data-test-code-ref-browser-type={{type.name}}
                        >
                          <span class='type-name'>{{this.labelOf type}}</span>
                          {{#if (this.showsName type)}}
                            <code class='type-module'>{{type.name}}</code>
                          {{/if}}
                        </Button>
                      </li>
                    {{/each}}
                  </ul>
                {{else}}
                  <p class='message' data-test-code-ref-browser-no-types>
                    This module exports no
                    {{this.kindWords}}
                    types. Close this and enter the export's name in the field
                    instead.
                  </p>
                {{/if}}
              {{else}}
                <p class='message'>
                  Select a module to see the types it exports.
                </p>
              {{/if}}
            </div>
          </div>
        {{else}}
          <p class='message' role='alert' data-test-code-ref-browser-failed>
            This realm can't be listed. You may not be able to read it.
          </p>
        {{/if}}
      </section>
    </div>
    <style scoped>
      .code-ref-browser {
        --_panel-height: 20rem;
        container-type: inline-size;
        display: grid;
        gap: var(--boxel-sp);
      }
      .section {
        display: grid;
        gap: var(--boxel-sp-xs);
      }
      /* A section label inside the dialog, smaller than the h3 role. */
      .heading {
        font-size: var(--boxel-font-size-sm);
        font-weight: 600;
      }
      .message {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
      }
      .columns {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
        gap: var(--boxel-sp-sm);
      }
      /* Too narrow for two columns, as on a phone: the module's types go
         under the tree. */
      @container (width < 30rem) {
        .columns {
          grid-template-columns: minmax(0, 1fr);
        }
      }
      /* The selected row takes the card's own selected tier, and keeps the
         card's text color, as in the realm path browser. */
      .tree {
        --pretui-selected: var(--selected);
        --pretui-primary-ink: var(--foreground);
        max-height: var(--_panel-height);
        overflow: auto;
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius-sm);
      }
      /* A long name wraps, rather than being cut short. The Tree keeps a
         label on one line, so the row sets its own wrapping, as in the realm
         path browser. */
      .entry-row {
        display: flex;
        align-items: center;
        min-width: 0;
        white-space: normal;
      }
      .entry {
        min-width: 0;
        overflow-wrap: anywhere;
      }
      .exports {
        display: grid;
        align-content: start;
        justify-items: start;
        gap: var(--boxel-sp-xs);
        max-height: var(--_panel-height);
        overflow: auto;
      }
      .types {
        display: grid;
        gap: var(--boxel-sp-4xs);
        margin: 0;
        padding: 0;
        list-style: none;
        justify-self: stretch;
      }
      /* A row of a list: its name and module wrap at the start of the row
         rather than sitting centered on one line. */
      .type {
        --pretui-button-h: auto;
        flex-wrap: wrap;
        align-items: baseline;
        justify-content: flex-start;
        gap: var(--boxel-sp-2xs);
        width: 100%;
        text-align: start;
      }
      .type-name {
        font-weight: 600;
      }
      .type-module {
        min-width: 0;
        color: var(--muted-foreground);
        font-family: var(--font-mono);
        font-size: var(--boxel-font-size-xs);
        overflow-wrap: break-word;
      }
    </style>
  </template>
}

interface CodeRefBrowseDialogSignature {
  Args: {
    open: boolean;
    onClose: () => void;
    realm: string | undefined;
    cardId: string | undefined;
    kinds: readonly DefinitionKind[];
    suggestedTypes: readonly ResolvedCodeRef[];
    onPick: (entry: string) => void;
  };
}

// The browser in a dialog. As with the realm path browser's, its caller
// renders it once it first opens and keeps it rendered after it closes, so
// closing the native dialog returns the focus to the Browse button, and the
// browser inside is made afresh each time it opens.
export class CodeRefBrowseDialog extends GlimmerComponent<CodeRefBrowseDialogSignature> {
  <template>
    <Dialog
      @open={{@open}}
      @onClose={{@onClose}}
      @label='Choose a type'
      @size='l'
      {{ownEvents}}
      data-test-code-ref-browse-dialog
    >
      <:title>Choose a type</:title>
      <:default>
        {{#if @open}}
          <CodeRefBrowser
            @realm={{@realm}}
            @cardId={{@cardId}}
            @kinds={{@kinds}}
            @suggestedTypes={{@suggestedTypes}}
            @onPick={{@onPick}}
          />
        {{/if}}
      </:default>
      <:footer>
        <Button
          @appearance='outlined'
          {{on 'click' @onClose}}
          data-test-code-ref-browse-close
        >
          Cancel
        </Button>
      </:footer>
    </Dialog>
  </template>
}
