import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { tracked } from '@glimmer/tracking';
import { modifier } from 'ember-modifier';
import { consume } from 'ember-provide-consume-context';

import {
  RealmURLContextName,
  fieldSerializer,
  isCardInstance,
  parsePathPrefix,
  primitive,
} from '@cardstack/runtime-common';
import { Button } from '@cardstack/pretui/components/button';
import { IconButton } from '@cardstack/pretui/components/icon-button';
import { Input } from '@cardstack/pretui/components/input';
import { VisuallyHidden } from '@cardstack/pretui/components/visually-hidden';

import FolderOpenIcon from '@cardstack/boxel-icons/folder-open';
import FolderSearchIcon from '@cardstack/boxel-icons/folder-search';
import FolderTreeIcon from '@cardstack/boxel-icons/folder-tree';
import PlusIcon from '@cardstack/boxel-icons/plus';
import TriangleAlertIcon from '@cardstack/boxel-icons/triangle-alert';
import XIcon from '@cardstack/boxel-icons/x';

import { cn } from '@cardstack/boxel-ui/helpers';

import { Component, FieldDef, instanceRealmId, type BaseDef } from './card-api';
import { BrowseDialog } from './realm-path-browser';

// A path specifier: a list of path prefixes, naming the set of paths in a
// realm that fall under any of them. `parsePathPrefix` in runtime-common's
// `path-specifier.ts` says what a prefix means and which ones are valid.
//
// The `path-specifier` serializer owns the stored value: the prefixes as a
// JSON array, exactly as written, or `null` when the specifier is unset. A
// malformed value fails the card rather than reading as unset. Both `null` and
// an empty list mean no path limit, so the view says so: emptying a specifier
// is the one edit that widens what it covers.
//
// It is a primitive field, not a compound one holding a
// `containsMany(StringField)`, because the stored value is read as JSON as
// well as through this field: the policy compile reads a card's attributes as
// stored, so the serializer's `asPrefixes` is the one reader both share. A
// compound field would store `{ prefixes: [...] }`, a shape only card-api's
// generic serialization defines; it would load list items of any type, since
// `StringField` has no serializer to refuse them; and it could never be unset.
//
// Nothing here rejects an invalid prefix. The editor stores what the author
// types and shows the validator's message under it, so a card holding an
// invalid prefix still saves and can be fixed later. Whatever reads the
// specifier decides what an invalid one means. The view marks an invalid
// prefix, so a specifier holding one doesn't read as a working path limit.
//
// The editor and the view can each open a browser on a realm
// (`realm-path-browser.gts`), which shows the realm's directories and files
// with the ones the specifier covers marked, and in the editor adds a picked
// directory or file as a prefix. A specifier names no realm: one policy card
// can govern several realms, and often lives in a realm its callers can't
// read. So the author chooses the realm to browse, starting from the realm of
// the card that holds the field. A card whose field can only ever mean its
// own realm, such as a realm's config card, fixes it with
// `configuration: { chooseRealm: false }`.

// The validator's message for an invalid prefix, or undefined for a valid one.
function messageFor(prefix: string): string | undefined {
  let result = parsePathPrefix(prefix);
  return result.ok ? undefined : result.error.message;
}

// What a card's configuration can say about browsing a realm: `realm` is the
// realm the browser starts on, and `chooseRealm: false` keeps it there.
interface BrowseConfiguration {
  realm?: string;
  chooseRealm?: boolean;
}

function browseConfiguration(
  configuration: Record<string, unknown> | undefined,
): BrowseConfiguration {
  return (configuration ?? {}) as BrowseConfiguration;
}

// The realm a browser starts on: the one the card's configuration names,
// which by default is the realm of the card holding the field, or else the
// realm of the stack item showing it.
function startingRealm(
  configuration: BrowseConfiguration,
  contextRealm: URL | undefined,
): string | undefined {
  return configuration.realm ?? contextRealm?.href;
}

interface PrefixItem {
  prefix: string;
  message: string | undefined;
}

class View extends Component<typeof PathSpecifierField> {
  @consume(RealmURLContextName) declare contextRealm: URL | undefined;
  @tracked private browsing = false;
  // Whether the browser has opened yet: see `BrowseDialog`.
  @tracked private browsed = false;

  private get items(): PrefixItem[] {
    return (this.args.model ?? []).map((prefix) => ({
      prefix,
      message: messageFor(prefix),
    }));
  }

  // Whether the view offers to show its prefixes in a realm. `FittedView`
  // has no room for the button.
  protected get offersBrowsing() {
    return true;
  }

  // An empty specifier has nothing to show in a realm.
  private get canBrowse() {
    return this.offersBrowsing && this.items.length > 0;
  }

  private get configuration() {
    return browseConfiguration(this.args.configuration);
  }

  private get realm() {
    return startingRealm(this.configuration, this.contextRealm);
  }

  private get chooseRealm() {
    return this.configuration.chooseRealm ?? true;
  }

  private get prefixes(): readonly string[] {
    return this.args.model ?? [];
  }

  // The click opens the browser and goes no further, so a linked card that
  // shows this view doesn't open as well.
  private openBrowser = (event: Event) => {
    event.stopPropagation();
    this.browsing = true;
    this.browsed = true;
  };

  private closeBrowser = () => {
    this.browsing = false;
  };

  <template>
    {{#if this.items.length}}
      <ul class='path-specifier' data-test-path-specifier>
        {{#each this.items as |item|~}}
          <li
            class={{cn 'item' invalid=item.message}}
            data-test-path-specifier-item
          >
            {{#if item.prefix}}
              {{! The interpolation sits flush against the tags: a prefix is
                shown as written, whitespace included. }}
              <code
                class='prefix'
                data-test-path-specifier-prefix
              >{{item.prefix}}</code>
            {{else}}
              <span class='prefix empty' data-test-path-specifier-empty>
                empty
              </span>
            {{/if}}
            {{#if item.message}}
              <span
                class='invalid-mark'
                title={{item.message}}
                aria-hidden='true'
              >
                <TriangleAlertIcon class='invalid-icon' />
              </span>
              <VisuallyHidden data-test-path-specifier-invalid>
                Invalid.
                {{item.message}}
              </VisuallyHidden>
            {{/if}}
          </li>
        {{~/each}}
      </ul>
      {{#if this.canBrowse}}
        <IconButton
          @label='Show these paths in a realm'
          @icon={{FolderTreeIcon}}
          @appearance='plain'
          @size='xs'
          class='show-in-realm'
          {{on 'click' this.openBrowser}}
          data-test-path-specifier-show-in-realm
        />
        {{#if this.browsed}}
          <BrowseDialog
            @open={{this.browsing}}
            @title='These paths in a realm'
            @onClose={{this.closeBrowser}}
            @prefixes={{this.prefixes}}
            @realm={{this.realm}}
            @chooseRealm={{this.chooseRealm}}
          />
        {{/if}}
      {{/if}}
    {{else}}
      <span class='no-limit' data-test-path-specifier-no-limit>
        No path limit
      </span>
    {{/if}}
    <style scoped>
      /* Inline, so that as an atom in a sentence the prefixes wrap with the
         text around them instead of moving to a line of their own. */
      .path-specifier {
        display: inline;
        margin: 0;
        padding: 0;
        list-style: none;
      }
      .item {
        display: inline-flex;
        align-items: center;
        gap: var(--boxel-sp-4xs);
        max-width: 100%;
        margin-inline-end: var(--boxel-sp-xxs);
      }
      .item:last-child {
        margin-inline-end: 0;
      }
      .prefix {
        padding: 0 var(--boxel-sp-4xs);
        border-radius: var(--boxel-border-radius-xs);
        background-color: var(--muted);
        color: var(--foreground);
        font-family: var(--font-mono);
        font-size: var(--boxel-font-size-sm);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      .empty {
        color: var(--muted-foreground);
        font-family: inherit;
        font-style: italic;
        white-space: normal;
      }
      .invalid .prefix {
        box-shadow: inset 0 0 0 1px var(--destructive);
      }
      .invalid-mark {
        display: inline-flex;
        flex-shrink: 0;
        color: var(--destructive-ink);
        font-size: var(--boxel-font-size-sm);
      }
      .invalid-icon {
        width: 1em;
        height: 1em;
      }
      .show-in-realm {
        margin-inline-start: var(--boxel-sp-4xs);
        vertical-align: middle;
      }
      .no-limit {
        color: var(--muted-foreground);
      }
    </style>
  </template>
}

class FittedView extends View {
  protected get offersBrowsing() {
    return false;
  }
}

interface PrefixRow {
  prefix: string;
  index: number;
  draft: boolean;
  label: string;
  removeLabel: string;
  message: string | undefined;
}

function prefixRow(prefix: string, index: number, draft: boolean): PrefixRow {
  return {
    prefix,
    index,
    draft,
    label: `Path prefix ${index + 1}`,
    removeLabel: `Remove path prefix ${index + 1}`,
    message: draft ? undefined : messageFor(prefix),
  };
}

// Where the editor puts the cursor after a change. Each request is a new
// object, and the element it names takes it once, so a later render of that
// element doesn't take the focus again.
interface FocusRequest {
  target: 'input' | 'remove' | 'add';
  index?: number;
  taken?: boolean;
}

class Edit extends Component<typeof PathSpecifierField> {
  @consume(RealmURLContextName) declare contextRealm: URL | undefined;
  // Whether the author has added a row and not typed in it yet. An empty
  // prefix is invalid, so the new row isn't stored until it has content, and
  // it goes away if the author leaves it empty.
  @tracked private drafting = false;
  @tracked private focusRequest: FocusRequest | undefined;
  @tracked private browsing = false;
  // Whether the browser has opened yet: see `BrowseDialog`.
  @tracked private browsed = false;

  private get prefixes(): readonly string[] {
    return this.args.model ?? [];
  }

  private get rows(): PrefixRow[] {
    let rows = this.prefixes.map((prefix, index) =>
      prefixRow(prefix, index, false),
    );
    if (this.drafting) {
      rows.push(prefixRow('', rows.length, true));
    }
    return rows;
  }

  // The new row always comes after the stored prefixes.
  private get draftIndex(): number | undefined {
    return this.drafting ? this.prefixes.length : undefined;
  }

  private get readonly() {
    return !this.args.canEdit;
  }

  private get configuration() {
    return browseConfiguration(this.args.configuration);
  }

  private get realm() {
    return startingRealm(this.configuration, this.contextRealm);
  }

  private get chooseRealm() {
    return this.configuration.chooseRealm ?? true;
  }

  private setPrefix = (index: number, prefix: string) => {
    if (index === this.draftIndex) {
      if (prefix === '') {
        return;
      }
      this.drafting = false;
    }
    let next = [...this.prefixes];
    next[index] = prefix;
    this.args.set(next);
  };

  private addPrefix = () => {
    this.drafting = true;
    this.focusRequest = { target: 'input', index: this.prefixes.length };
  };

  // A prefix picked in the browser goes after the stored ones, in place of an
  // empty new row.
  private addPicked = (prefix: string) => {
    this.drafting = false;
    this.args.set([...this.prefixes, prefix]);
  };

  // Removing the last prefix leaves an empty list, which means no path limit.
  private removePrefix = (index: number) => {
    let next = this.prefixes.filter((_, i) => i !== index);
    // The rows are keyed by position, so a removal takes the bottom row's
    // elements off the page. Removing any other row leaves the focus on the
    // same remove button, now in the row that moved up. Removing the bottom
    // row takes away the button that had the focus, so it goes to the row
    // above, or to Add when no rows are left.
    if (index === next.length) {
      this.focusRequest =
        index > 0 ? { target: 'remove', index: index - 1 } : { target: 'add' };
    }
    this.args.set(next);
  };

  private leaveRow = (index: number, event: FocusEvent) => {
    // An input keeps the focus while the window loses it: the author hasn't
    // left the row.
    if (event.target === document.activeElement) {
      return;
    }
    if (index === this.draftIndex) {
      this.drafting = false;
    }
  };

  private openBrowser = () => {
    this.browsing = true;
    this.browsed = true;
  };

  private closeBrowser = () => {
    this.browsing = false;
  };

  private takeFocus = modifier(
    (
      element: HTMLElement,
      [request, target, index]: [
        FocusRequest | undefined,
        FocusRequest['target'],
        number?,
      ],
    ) => {
      if (
        request &&
        !request.taken &&
        request.target === target &&
        request.index === index
      ) {
        request.taken = true;
        element.focus();
      }
    },
  );

  <template>
    <div class='path-specifier-edit' data-test-path-specifier-edit>
      {{#if this.rows.length}}
        <ul class='rows'>
          {{! Keyed by position, so a row keeps its input, and the author's
            focus, while its prefix changes. }}
          {{#each this.rows key='@index' as |row|}}
            <li class='row' data-test-path-specifier-row={{row.index}}>
              <Input
                @value={{row.prefix}}
                @onInput={{fn this.setPrefix row.index}}
                @readonly={{this.readonly}}
                @invalid={{if row.message true false}}
                @errorMessage={{row.message}}
                @placeholder='blog/'
                aria-label={{row.label}}
                {{on 'blur' (fn this.leaveRow row.index)}}
                {{this.takeFocus this.focusRequest 'input' row.index}}
                data-test-path-specifier-input={{row.index}}
              />
              {{! A new row has nothing stored to remove until the author
                types in it. }}
              {{#if @canEdit}}
                {{#unless row.draft}}
                  <IconButton
                    @label={{row.removeLabel}}
                    @icon={{XIcon}}
                    @appearance='plain'
                    @size='s'
                    {{on 'click' (fn this.removePrefix row.index)}}
                    {{this.takeFocus this.focusRequest 'remove' row.index}}
                    data-test-path-specifier-remove={{row.index}}
                  />
                {{/unless}}
              {{/if}}
            </li>
          {{/each}}
        </ul>
      {{else}}
        <p class='no-limit' data-test-path-specifier-no-limit>
          No path limit
        </p>
      {{/if}}
      {{#if @canEdit}}
        <div class='actions'>
          <Button
            @icon={{PlusIcon}}
            @appearance='outlined'
            @size='s'
            {{on 'click' this.addPrefix}}
            {{this.takeFocus this.focusRequest 'add'}}
            data-test-path-specifier-add
          >
            Add path prefix
          </Button>
          <Button
            @icon={{FolderOpenIcon}}
            @appearance='outlined'
            @size='s'
            {{on 'click' this.openBrowser}}
            data-test-path-specifier-browse
          >
            Browse a realm
          </Button>
        </div>
        {{#if this.browsed}}
          <BrowseDialog
            @open={{this.browsing}}
            @title='Pick paths from a realm'
            @onClose={{this.closeBrowser}}
            @prefixes={{this.prefixes}}
            @realm={{this.realm}}
            @chooseRealm={{this.chooseRealm}}
            @onAdd={{this.addPicked}}
          />
        {{/if}}
      {{/if}}
    </div>
    <style scoped>
      .path-specifier-edit {
        display: grid;
        justify-items: start;
        gap: var(--boxel-sp-xs);
      }
      .rows {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        justify-self: stretch;
        gap: var(--boxel-sp-xs) var(--boxel-sp-xxs);
        margin: 0;
        padding: 0;
        list-style: none;
      }
      /* The rows share the list's columns, so a new row's input, which has
         no remove button yet, lines up with the inputs above it. */
      .row {
        display: grid;
        grid-column: 1 / -1;
        grid-template-columns: subgrid;
        align-items: start;
      }
      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--boxel-sp-xs);
      }
      .no-limit {
        margin: 0;
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
      }
    </style>
  </template>
}

export default class PathSpecifierField extends FieldDef {
  static displayName = 'Path Specifier';
  static icon = FolderSearchIcon;
  static [primitive]: string[];
  static [fieldSerializer] = 'path-specifier';
  // The browser starts on the realm of the card holding the field. A field
  // held by another field has no card here, so it starts on the stack item's
  // realm. A card's own configuration for the field is merged over this.
  static configuration = function (this: BaseDef) {
    let realm = isCardInstance(this) ? instanceRealmId(this) : undefined;
    return realm ? { realm } : {};
  };
  static embedded = View;
  static atom = View;
  static fitted = FittedView;
  static edit = Edit;
}
