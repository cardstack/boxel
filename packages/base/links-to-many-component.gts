import GlimmerComponent from '@glimmer/component';
import { on } from '@ember/modifier';
import { fn, get } from '@ember/helper';
import type { BaseDef, CreateCardFn, CardCrudFunctions } from './card-api';
import {
  type CardContext,
  type Box,
  type BoxComponent,
  type CardDef,
  type Field,
  type FieldDef,
  type Format,
  type LinkableDefConstructor,
  isFileDef,
  brokenLinkDisplayName,
  brokenLinkFormat,
  brokenLinkItemType,
} from './card-api';
import {
  getRelationshipMembershipState,
  type RelationshipState,
} from './field-support';
import { rawArrayValues } from './watched-array';
import type { BoxComponentSignature } from './field-component';
import {
  CardCrudFunctionsConsumer,
  DefaultFormatsConsumer,
  PermissionsConsumer,
  getBoxComponent,
} from './field-component';
import { Button, IconButton, Pill } from '@cardstack/boxel-ui/components';
import BrokenLink from '@cardstack/boxel-host/components/broken-link';
import { restartableTask } from 'ember-concurrency';
import type { CardErrorJSONAPI } from '@cardstack/runtime-common';
import {
  chooseCard,
  chooseFile,
  baseCardRef,
  identifyCard,
  getPlural,
  CardContextName,
  RealmURLContextName,
  getNarrowestType,
  loadCardDef,
  isCardInstance,
  type ResolvedCodeRef,
  uuidv4,
  CardCrudFunctionsContextName,
} from '@cardstack/runtime-common';
import {
  IconMinusCircle,
  IconX,
  FourLines,
  IconPlus,
} from '@cardstack/boxel-ui/icons';
import { cn, coalesce, eq } from '@cardstack/boxel-ui/helpers';
import { consume } from 'ember-provide-consume-context';
import {
  SortableGroupModifier as sortableGroup,
  SortableHandleModifier as sortableHandle,
  SortableItemModifier as sortableItem,
} from '@cardstack/boxel-ui/modifiers';

import { action } from '@ember/object';
import { removeItemLabel, sortItemLabel } from './contains-many-component';
import { initSharedState } from './shared-state';

interface Signature {
  Element: HTMLElement;
  Args: {
    model: Box<CardDef>;
    arrayField: Box<CardDef[]>;
    field: Field<LinkableDefConstructor>;
    cardTypeFor(
      field: Field<typeof BaseDef>,
      boxedElement: Box<BaseDef>,
      overrides?: () => Map<string, typeof BaseDef> | undefined,
    ): typeof BaseDef;
    childFormat: 'atom' | 'fitted';
    typeConstraint?: ResolvedCodeRef;
    createCard?: CreateCardFn;
  };
}

class LinksToManyEditor extends GlimmerComponent<Signature> {
  @consume(CardContextName) declare cardContext: CardContext;
  @consume(CardCrudFunctionsContextName)
  declare cardCrudFunctions: CardCrudFunctions;
  @consume(RealmURLContextName) declare realmURL: URL | undefined;

  <template>
    <div
      class='links-to-many-editor'
      data-card-field={{@field.name}}
      data-test-links-to-many={{@field.name}}
    >
      {{#if (eq @childFormat 'atom')}}
        <LinksToManyCompactEditor
          @model={{@model}}
          @arrayField={{@arrayField}}
          @field={{@field}}
          @cardTypeFor={{@cardTypeFor}}
          @add={{this.add}}
          @remove={{this.remove}}
          ...attributes
        />
      {{else}}
        <LinksToManyStandardEditor
          @model={{@model}}
          @arrayField={{@arrayField}}
          @field={{@field}}
          @cardTypeFor={{@cardTypeFor}}
          @add={{this.add}}
          @remove={{this.remove}}
          ...attributes
        />
      {{/if}}
    </div>
  </template>

  add = () => {
    this.chooseCard.perform();
  };

  // getNarrowestType only narrows card refs; a FileDef constraint is checked here
  private async narrowestFileDef(): Promise<typeof BaseDef> {
    let fieldDef = this.args.field.card;
    if (!this.args.typeConstraint) {
      return fieldDef;
    }
    try {
      let constrained = await loadCardDef(this.args.typeConstraint, {
        // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
        loader: import.meta.loader,
      });
      if (
        isFileDef(constrained) &&
        (constrained === fieldDef ||
          constrained.prototype instanceof (fieldDef as any))
      ) {
        return constrained;
      }
    } catch {
      // unloadable constraint: keep the field's own type
    }
    return fieldDef;
  }

  private chooseCard = restartableTask(async () => {
    if (isFileDef(this.args.field.card)) {
      let fileDef = await this.narrowestFileDef();
      let fileType = identifyCard(fileDef);
      let fileTypeName = fileDef.displayName;
      let file = await chooseFile(
        fileType ? { fileType, fileTypeName } : undefined,
      );
      if (file) {
        // Rebuild from the raw backing array so any broken sibling slot keeps
        // its sentinel instead of collapsing to `undefined` (per-slot reads are
        // masked). The new file is appended after the existing entries.
        let existing = rawArrayValues(
          (this.args.model.value as any)[this.args.field.name] ?? [],
        );
        (this.args.model.value as any)[this.args.field.name] = [
          ...existing,
          file,
        ];
      }
      return;
    }
    let selectedCards = (this.args.model.value as any)[this.args.field.name];
    let selectedCardsQuery =
      selectedCards
        ?.map((card: any) =>
          card ? { not: { eq: { id: card.id } } } : undefined,
        )
        .filter(Boolean) ?? [];
    let type = identifyCard(this.args.field.card) ?? baseCardRef;
    if (this.args.typeConstraint) {
      // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
      let loader = import.meta.loader;
      type = await getNarrowestType(this.args.typeConstraint, type, loader);
    }
    let filter = {
      every: [{ type }, ...selectedCardsQuery],
    };
    let cardId = await chooseCard(
      { filter },
      {
        offerToCreate: {
          ref: type,
          relativeTo: undefined,
          realmURL: this.realmURL,
        },
        multiSelect: true,
        createNewCard: this.cardCrudFunctions?.createCard,
        consumingRealm: this.realmURL,
      },
    );
    if (cardId) {
      let cardsOrCardErrors = (await Promise.all(
        cardId.map((id: string) => this.cardContext.store.get(id)),
      )) as (CardDef | CardErrorJSONAPI)[];
      let newCards = cardsOrCardErrors.filter((card) =>
        isCardInstance(card),
      ) as CardDef[];
      if (newCards.length > 0) {
        // `selectedCards` above is the masked read used only to build the
        // already-selected query filter. Rebuild the field from the raw backing
        // array so broken sibling slots keep their sentinels rather than
        // collapsing to `undefined` on append.
        let existing = rawArrayValues(
          (this.args.model.value as any)[this.args.field.name] ?? [],
        );
        (this.args.model.value as any)[this.args.field.name] = [
          ...existing,
          ...newCards,
        ];
      }
    }
  });

  remove = (index: number) => {
    // Drop the slot by position on the raw backing array so the other slots —
    // including any broken sentinels — are preserved verbatim. Filtering the
    // masked field value would turn every other broken slot into `undefined`.
    let raw = rawArrayValues<CardDef>(
      (this.args.model.value as any)[this.args.field.name] ?? [],
    );
    (this.args.model.value as any)[this.args.field.name] = raw.filter(
      (_c, i) => i !== index,
    );
  };
}

interface LinksToManyStandardEditorSignature {
  Element: HTMLElement;
  Args: {
    model: Box<CardDef>;
    arrayField: Box<CardDef[]>;
    field: Field<LinkableDefConstructor>;
    cardTypeFor(
      field: Field<typeof BaseDef>,
      boxedElement: Box<BaseDef>,
      overrides?: () => Map<string, typeof BaseDef> | undefined,
    ): typeof BaseDef;
    add: () => void;
    remove: (i: number) => void;
  };
}

class LinksToManyStandardEditor extends GlimmerComponent<LinksToManyStandardEditorSignature> {
  @consume(CardContextName) declare cardContext: CardContext;
  private sortableGroupId = uuidv4();

  @action
  setItems(items: any) {
    this.args.arrayField.set(items);
  }

  get decoratedChildren() {
    // Returning a fresh wrapper object with a nonce-backed key ensures we refresh
    // the child component identity after reordering. That keeps templates that
    // read directly from @model (instead of <@fields>) in sync.
    //
    // `broken` carries the per-slot terminal failure state (read once here via a
    // pure `getRelationshipMembershipState`) so a broken element shows the placeholder + remove
    // affordance instead of trying to render a sentinel as a card. The `{{#each}}`
    // still keys on the stable index `key`, so adding this never changes block
    // identity and an input elsewhere in the edit form keeps focus.
    let broken = brokenSlotsFor(this.args.model, this.args.field.name);
    // `raw` is the per-slot backing value handed to ember-sortable as its item
    // model. A broken slot's masked value is `undefined` (non-unique and lossy
    // across a reorder), so we pass the raw entry — the card for a present slot,
    // the sentinel object for a broken one — as an opaque, stable token. This is
    // never inspected here; it only keeps reorder from dropping broken slots.
    let raw = rawArrayValues(this.args.arrayField.value ?? []);
    return this.args.arrayField.children.map((child, index) => ({
      box: child,
      index,
      key: index,
      broken: broken[index],
      raw: raw[index],
    }));
  }

  get noItems() {
    return this.args.arrayField.children.length === 0;
  }

  <template>
    <PermissionsConsumer as |permissions|>
      {{#if this.decoratedChildren.length}}
        <ul
          {{sortableGroup
            groupName=this.sortableGroupId
            onChange=this.setItems
          }}
          class='list'
          data-test-list={{@field.name}}
          ...attributes
        >
          {{#each this.decoratedChildren key='key' as |entry|}}
            <li
              class='editor {{if permissions.canWrite "can-write" "read-only"}}'
              data-test-item={{entry.index}}
              {{sortableItem groupName=this.sortableGroupId model=entry.raw}}
            >
              {{#if permissions.canWrite}}
                <IconButton
                  {{sortableHandle}}
                  @icon={{FourLines}}
                  @width='18px'
                  @height='18px'
                  class='sort'
                  aria-label={{sortItemLabel @field entry.index}}
                  data-test-sort-card
                  data-test-sort={{entry.index}}
                />
                <IconButton
                  @icon={{IconMinusCircle}}
                  @width='20px'
                  @height='20px'
                  class='remove'
                  {{on 'click' (fn @remove entry.index)}}
                  aria-label={{removeItemLabel @field entry.index}}
                  data-test-remove-card
                  data-test-remove={{entry.index}}
                />
              {{/if}}
              {{#if entry.broken}}
                <CardCrudFunctionsConsumer as |crud|>
                  <BrokenLink
                    @brokenUrl={{entry.broken.reference}}
                    @errorDoc={{entry.broken.errorDoc}}
                    @state={{entry.broken.kind}}
                    @format='fitted'
                    @itemType={{brokenLinkItemType @field}}
                    @displayName={{brokenLinkDisplayName
                      @field
                      entry.broken.reference
                    }}
                    @viewCard={{crud.viewCard}}
                    data-test-plural-view-item={{entry.index}}
                  />
                </CardCrudFunctionsConsumer>
              {{else}}
                {{#let
                  (getBoxComponent
                    (@cardTypeFor @field entry.box) entry.box @field
                  )
                  as |Item|
                }}
                  <Item @format='fitted' />
                {{/let}}
              {{/if}}
            </li>
          {{/each}}
        </ul>
      {{/if}}

      {{#if permissions.canWrite}}
        <Button
          class={{cn 'add-new' no-items=this.noItems}}
          @kind='secondary'
          @size='tall'
          @rectangular={{true}}
          {{on 'click' @add}}
          data-test-add-new={{@field.name}}
        >
          <IconPlus
            class='icon'
            width='12px'
            height='12px'
            role='presentation'
          />
          Add
          {{getPlural @field.card.displayName}}
        </Button>
      {{/if}}
    </PermissionsConsumer>
    <style scoped>
      .list {
        list-style: none;
        padding: 0;
        margin: 0 0 var(--boxel-sp);
      }
      .list > li + li {
        margin-top: var(--boxel-sp);
      }
      .editor {
        position: relative;
        display: grid;
        min-height: 65px;
      }
      .editor.read-only {
        grid-template-columns: 1fr;
      }
      .editor.can-write {
        grid-template-columns: auto 1fr auto;
        gap: var(--boxel-sp-xs);
        align-items: center;
      }
      .remove {
        --icon-color: var(--background, var(--boxel-light));
        --icon-border: var(--foreground, var(--boxel-dark));
        --icon-bg: var(--foreground, var(--boxel-dark));
        --boxel-icon-button-width: var(--boxel-icon-med);
        --boxel-icon-button-height: var(--boxel-icon-med);
        outline: 0;
        order: 1;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .remove:focus,
      .remove:hover {
        --icon-bg: var(--primary, var(--boxel-highlight));
        --icon-border: var(--primary, var(--boxel-highlight));
      }
      .remove:focus + :deep(.boxel-card-container),
      .remove:hover + :deep(.boxel-card-container),
      .sort:focus ~ :deep(.boxel-card-container),
      .sort:hover ~ :deep(.boxel-card-container) {
        box-shadow:
          0 0 0 1px var(--border, var(--boxel-300)),
          var(--boxel-box-shadow);
      }
      .add-new {
        --icon-color: currentColor;
        gap: var(--boxel-sp-3xs);
        width: fit-content;
        margin-left: calc(var(--boxel-icon-med) + var(--boxel-sp-xs));
        /* for alignment due to sort handle */
      }
      .add-new.no-items {
        margin-left: 0;
      }
      .sort {
        cursor: move;
        cursor: grab;
        fill: currentColor;
        --boxel-icon-button-width: var(--boxel-icon-med);
        --boxel-icon-button-height: var(--boxel-icon-med);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border-radius: 5px;
      }
      .sort:active {
        cursor: grabbing;
      }
      .sort:active ~ :deep(.boxel-card-container) {
        box-shadow:
          0 0 0 1px var(--border, var(--boxel-300)),
          var(--boxel-box-shadow-hover);
      }
      :deep(.is-dragging) {
        z-index: 99;
        transform: translateY(var(--boxel-sp));
      }
    </style>
  </template>
}

interface LinksToManyCompactEditorSignature {
  Element: HTMLElement;
  Args: {
    model: Box<CardDef>;
    arrayField: Box<CardDef[]>;
    field: Field<LinkableDefConstructor>;
    cardTypeFor(
      field: Field<typeof BaseDef>,
      boxedElement: Box<BaseDef>,
      overrides?: () => Map<string, typeof BaseDef> | undefined,
    ): typeof BaseDef;
    add: () => void;
    remove: (i: number) => void;
  };
}
class LinksToManyCompactEditor extends GlimmerComponent<LinksToManyCompactEditorSignature> {
  @consume(CardContextName) declare cardContext: CardContext;

  // Per-slot broken-link state, read once per render via a pure
  // `getRelationshipMembershipState`. The `{{#each}}` keeps keying on the stable child box, so
  // this only drives the inner branch that swaps a broken card for the
  // placeholder and never destabilizes a sibling pill mid-edit.
  get brokenSlots() {
    return brokenSlotsFor(this.args.model, this.args.field.name);
  }

  <template>
    <div class='boxel-pills' data-test-pills ...attributes>
      {{#let this.brokenSlots as |brokenSlots|}}
        {{#each @arrayField.children as |boxedElement i|}}
          {{#let (get brokenSlots i) as |broken|}}
            {{#if broken}}
              <Pill class='item-pill' data-test-pill-item={{i}}>
                <CardCrudFunctionsConsumer as |crud|>
                  <BrokenLink
                    @brokenUrl={{broken.reference}}
                    @errorDoc={{broken.errorDoc}}
                    @state={{broken.kind}}
                    @format='atom'
                    @itemType={{brokenLinkItemType @field}}
                    @displayName={{brokenLinkDisplayName
                      @field
                      broken.reference
                    }}
                    @viewCard={{crud.viewCard}}
                    data-test-plural-view-item={{i}}
                  />
                </CardCrudFunctionsConsumer>
                <IconButton
                  @icon={{IconX}}
                  @width='10px'
                  @height='10px'
                  class='remove-item-button'
                  {{on 'click' (fn @remove i)}}
                  aria-label={{removeItemLabel @field i}}
                  data-test-remove-card
                  data-test-remove={{i}}
                />
              </Pill>
            {{else}}
              {{#let
                (getBoxComponent
                  (@cardTypeFor @field boxedElement) boxedElement @field
                )
                as |Item|
              }}
                <Pill class='item-pill' data-test-pill-item={{i}}>
                  <Item @format='atom' @displayContainer={{false}} />
                  <IconButton
                    @icon={{IconX}}
                    @width='10px'
                    @height='10px'
                    class='remove-item-button'
                    {{on 'click' (fn @remove i)}}
                    aria-label={{removeItemLabel @field i}}
                    data-test-remove-card
                    data-test-remove={{i}}
                  />
                </Pill>
              {{/let}}
            {{/if}}
          {{/let}}
        {{/each}}
      {{/let}}
      <Button
        class='compact-add-new'
        @size='small'
        @kind='primary'
        @rectangular={{true}}
        {{on 'click' @add}}
        data-test-add-new={{@field.name}}
      >
        <IconPlus class='icon' width='12px' height='12px' role='presentation' />
        Add
        {{@field.card.displayName}}
      </Button>
    </div>
    <style scoped>
      .boxel-pills {
        --pill-border-radius: var(--boxel-border-radius-sm);
        display: flex;
        flex-wrap: wrap;
        gap: var(--boxel-sp-xs);
        padding: var(--boxel-sp-xs);
        border: 1px solid var(--border, var(--boxel-form-control-border-color));
        border-radius: var(--boxel-form-control-border-radius);
      }
      .remove-item-button {
        width: 18px;
        height: 18px;
        display: inline-flex;
        align-items: center;
      }
      .remove-item-button:hover {
        --icon-color: var(--card-foreground, var(--boxel-600));
        color: var(--card-foreground, var(--boxel-600));
      }
      .item-pill :deep(.atom-default-template:hover) {
        text-decoration: underline;
        cursor: pointer;
      }
      .item-pill {
        --pill-background-color: var(--card);
        --pill-font-color: var(--card-foreground);
      }
      .item-pill:has(button:hover) {
        --icon-color: var(--muted-foreground, var(--boxel-600));
        --pill-font-color: var(--muted-foreground, var(--boxel-600));
        --pill-border-color: var(--muted-foreground, var(--boxel-600));
      }
      .compact-add-new {
        --icon-color: currentColor;
        gap: var(--boxel-sp-3xs);
      }
    </style>
  </template>
}

function getEditorChildFormat(
  format: Format | undefined,
  defaultFormat: Format,
  model: Box<FieldDef>,
) {
  if (
    (format ?? defaultFormat) === 'edit' &&
    'isFieldDef' in model.value.constructor &&
    model.value.constructor.isFieldDef
  ) {
    return 'atom';
  }
  return 'fitted';
}

function getPluralChildFormat(
  effectiveFormat: Format,
  model: Box<FieldDef>,
  isFileDef: boolean,
) {
  if (
    effectiveFormat === 'edit' &&
    (('isCardDef' in model.value.constructor &&
      model.value.constructor.isCardDef) ||
      isFileDef)
  ) {
    return 'fitted';
  }
  return effectiveFormat;
}

function shouldRenderEditor(
  format: Format | undefined,
  defaultFormat: Format,
  isComputed: boolean,
) {
  return (format ?? defaultFormat) === 'edit' && !isComputed;
}

type BrokenSlot = Extract<RelationshipState, { kind: 'error' | 'not-found' }>;

// Per-slot broken-link state for a `linksToMany` field, index-aligned with
// `arrayField.children`: a terminal failure (`error` / `not-found`) at slot `i`
// surfaces here; every other kind — `present`, `not-loaded`, `not-set` — is
// `undefined`, so the caller falls through to its normal per-item render.
//
// `getRelationshipMembershipState` is a pure read (it never retriggers `lazilyLoadLink`) and
// returns a FRESH array on every call, so callers MUST NOT key a `{{#each}}` on
// these entries; read it once per render and index into the result by the slot
// position the surrounding loop already keys on. A computed whole-field sentinel
// surfaces as a one-element array while the field getter yields an empty child
// list, so the lengths can differ — indexing by the child position is safe
// because the extra entry is never read.
function brokenSlotsFor(
  model: Box<CardDef>,
  fieldName: string,
): (BrokenSlot | undefined)[] {
  let owner = model.value;
  if (owner == null) {
    return [];
  }
  let { membership } = getRelationshipMembershipState(owner, fieldName);
  return (membership ?? []).map((rel) =>
    rel.kind === 'error' || rel.kind === 'not-found' ? rel : undefined,
  );
}
const componentCache = initSharedState(
  'linksToManyComponentCache',
  () => new WeakMap<Box<BaseDef[]>, { component: BoxComponent }>(),
);

export function getLinksToManyComponent({
  model,
  arrayField,
  field,
  cardTypeFor,
}: {
  model: Box<CardDef>;
  arrayField: Box<CardDef[]>;
  field: Field<LinkableDefConstructor>;
  cardTypeFor(
    field: Field<typeof BaseDef>,
    boxedElement: Box<BaseDef>,
    overrides?: () => Map<string, typeof BaseDef> | undefined,
  ): typeof BaseDef;
}): BoxComponent {
  let stable = componentCache.get(arrayField);
  if (stable) {
    return stable.component;
  }
  let getComponents = () =>
    arrayField.children.map((child) =>
      getBoxComponent(cardTypeFor(field, child), child, field),
    ); // Wrap the the components in a function so that the template is reactive to changes in the model (this is essentially a helper)
  // Read per-slot broken-link state once per render (a pure read), index-aligned
  // with getComponents() above. The `{{#each}}` keeps keying on the stable
  // per-child component identity; this only feeds the inner branch that swaps in
  // the placeholder, so a broken slot never destabilizes its siblings.
  let getBrokenSlots = () => brokenSlotsFor(model, field.name);
  let isComputed = !!field.computeVia || !!field.queryDefinition;
  let isFileDefField = isFileDef(field.card);
  // Inside an indexing render the resolved content of a query-backed
  // `linksToMany` is throwaway: the host re-resolves query fields live at view
  // time and consumes only the result ids, and the indexer records membership
  // server-side from the parent doc's `relationships.{field}.data`. So
  // deep-rendering each result here is pure waste — and on a densely
  // query-backed graph it is the combinatorial breadth that pegs a render (the
  // same instance reached along many sibling paths). Emit each result as a
  // bounded atom instead: no embedded render, so no recursion into the result's
  // own links/query fields. Gated on `__boxelJobId` (not just the render flag)
  // so it applies only to indexing renders whose HTML is stored-then-rehydrated;
  // the SPA and non-indexing prerenders deep-render as before.
  let boundQueryResultInPrerender = () =>
    !!field.queryDefinition &&
    typeof globalThis !== 'undefined' &&
    Boolean((globalThis as any).__boxelRenderContext) &&
    Boolean((globalThis as any).__boxelJobId);
  let linksToManyComponent = class LinksToManyComponent extends GlimmerComponent<BoxComponentSignature> {
    <template>
      <DefaultFormatsConsumer as |defaultFormats|>
        {{#if (shouldRenderEditor @format defaultFormats.cardDef isComputed)}}
          <LinksToManyEditor
            @model={{model}}
            @arrayField={{arrayField}}
            @field={{field}}
            @cardTypeFor={{cardTypeFor}}
            @childFormat={{getEditorChildFormat
              @format
              defaultFormats.cardDef
              model
            }}
            @typeConstraint={{@typeConstraint}}
            ...attributes
          />
        {{else}}
          {{#let
            (coalesce @format defaultFormats.cardDef)
            (if (eq @displayContainer false) false true)
            as |effectiveFormat displayContainer|
          }}
            <div
              class='plural-field linksToMany-field
                {{effectiveFormat}}-effectiveFormat
                {{unless arrayField.children.length "empty"}}
                display-container-{{displayContainer}}'
              data-card-field={{field.name}}
              data-test-plural-view-field={{field.name}}
              data-test-plural-view={{field.fieldType}}
              data-test-plural-view-format={{effectiveFormat}}
              ...attributes
            >
              {{#let (getBrokenSlots) as |brokenSlots|}}
                {{#each (getComponents) as |Item i|}}
                  <div class='linksToMany-itemContainer'>
                    {{#let (get brokenSlots i) as |broken|}}
                      {{#if broken}}
                        <CardCrudFunctionsConsumer as |crud|>
                          <BrokenLink
                            @brokenUrl={{broken.reference}}
                            @errorDoc={{broken.errorDoc}}
                            @state={{broken.kind}}
                            @format={{brokenLinkFormat
                              effectiveFormat
                              effectiveFormat
                            }}
                            @itemType={{brokenLinkItemType field}}
                            @displayName={{brokenLinkDisplayName
                              field
                              broken.reference
                            }}
                            @viewCard={{crud.viewCard}}
                            data-test-plural-view-item={{i}}
                          />
                        </CardCrudFunctionsConsumer>
                      {{else if (boundQueryResultInPrerender)}}
                        {{! Indexing render of a query-backed field: the
                            resolved content is throwaway (re-resolved live at
                            view time), so emit a bounded atom instead of
                            deep-rendering the result. Caps render breadth on
                            dense query-backed graphs; membership is recorded
                            server-side from the parent doc relationships. }}
                        <Item
                          @format='atom'
                          @displayContainer={{false}}
                          class='linksToMany-item'
                          data-test-plural-view-item={{i}}
                          data-test-prerender-query-atom
                        />
                      {{else}}
                        <Item
                          @format={{getPluralChildFormat
                            effectiveFormat
                            model
                            isFileDefField
                          }}
                          @displayContainer={{@displayContainer}}
                          class='linksToMany-item'
                          data-test-plural-view-item={{i}}
                        />
                      {{/if}}
                    {{/let}}
                  </div>
                {{/each}}
              {{/let}}
            </div>
          {{/let}}
        {{/if}}
      </DefaultFormatsConsumer>
      <style scoped>
        @layer {
          .linksToMany-field:is(
              .fitted-effectiveFormat,
              .embedded-effectiveFormat,
              .edit-effectiveFormat
            )
            > .linksToMany-itemContainer
            + .linksToMany-itemContainer {
            margin-top: var(--boxel-sp);
          }
          .linksToMany-field.atom-effectiveFormat.display-container-false {
            display: contents;
          }
          .linksToMany-field.atom-effectiveFormat.display-container-true {
            display: inline-flex;
            gap: var(--boxel-sp-sm);
          }
          .linksToMany-field.fitted-effectiveFormat
            > .linksToMany-itemContainer {
            height: 65px;
          }
        }
      </style>
    </template>
  };
  let proxy = new Proxy(linksToManyComponent, {
    get(target, property, received) {
      // proxying the bare minimum of an Array in order to render within a
      // template. add more getters as necessary...
      //
      // An iterator walks one snapshot of the component list, so a whole
      // `{{#each @fields.x}}` builds the list once: an array iterator bound to
      // this proxy would read `length` and every index back through it, and
      // each of those reads re-reads the field, which re-evaluates it when it
      // is computed or query-backed.
      if (property === Symbol.iterator) {
        return () => getComponents()[Symbol.iterator]();
      }
      if (property === 'length') {
        return arrayField.children.length;
      }
      if (typeof property === 'string' && /^\d+$/.test(property)) {
        let child = arrayField.children[parseInt(property)];
        if (!child) {
          return undefined;
        }
        return getBoxComponent(cardTypeFor(field, child), child, field);
      }
      return Reflect.get(target, property, received);
    },
    getPrototypeOf() {
      // This is necessary for Ember to be able to locate the template associated
      // with a proxied component. Our Proxy object won't be in the template WeakMap,
      // but we can pretend our Proxy object inherits from the true component, and
      // Ember's template lookup respects inheritance.
      return linksToManyComponent;
    },
  });
  stable = {
    component: proxy as unknown as BoxComponent,
  };

  componentCache.set(arrayField, stable);
  return stable.component;
}
