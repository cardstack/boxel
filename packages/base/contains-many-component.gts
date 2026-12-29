import GlimmerComponent from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { on } from '@ember/modifier';
import { fn } from '@ember/helper';
import {
  primitive,
  type Box,
  type BoxComponent,
  type Format,
  type Field,
  type FieldDef,
  type BaseDef,
  type CardDef,
} from './card-api';
import { initSharedState } from './shared-state';
import {
  type BoxComponentSignature,
  getBoxComponent,
  DefaultFormatsConsumer,
  PermissionsConsumer,
} from './field-component';
import { Button, IconButton } from '@cardstack/boxel-ui/components';
import {
  getPlural,
  fields,
  type ResolvedCodeRef,
  loadCardDef,
  uuidv4,
  isCardInstance,
} from '@cardstack/runtime-common';
import { cn, coalesce } from '@cardstack/boxel-ui/helpers';
import { IconTrash, FourLines, IconPlus } from '@cardstack/boxel-ui/icons';
import { task } from 'ember-concurrency';
import { startCase } from 'lodash-es';
import { action } from '@ember/object';
import {
  SortableGroupModifier as sortableGroup,
  SortableHandleModifier as sortableHandle,
  SortableItemModifier as sortableItem,
} from '@cardstack/boxel-ui/modifiers';

// Names one item of a plural field's editor by the field's label and the
// item's position, such as "Rules, item 2", so an item and the controls that
// act on it can be told apart from its siblings.
export function pluralItemLabel(
  field: Field<typeof BaseDef>,
  index: number,
): string {
  return `${startCase(field.name)}, item ${index + 1}`;
}

export function sortItemLabel(
  field: Field<typeof BaseDef>,
  index: number,
): string {
  return `Sort ${pluralItemLabel(field, index)}`;
}

export function removeItemLabel(
  field: Field<typeof BaseDef>,
  index: number,
): string {
  return `Remove ${pluralItemLabel(field, index)}`;
}

interface ContainsManyEditorSignature {
  Args: {
    model: Box<FieldDef>;
    arrayField: Box<FieldDef[]>;
    field: Field<typeof FieldDef>;
    cardTypeFor(
      field: Field<typeof BaseDef>,
      boxedElement: Box<BaseDef>,
      overrides?: () => Map<string, typeof BaseDef> | undefined,
    ): typeof BaseDef;
    typeConstraint?: ResolvedCodeRef;
  };
}

class ContainsManyEditor extends GlimmerComponent<ContainsManyEditorSignature> {
  @tracked private reorderNonce = 0;
  private sortableGroupId = uuidv4();

  @action
  setItems(items: any) {
    this.args.arrayField.set(items);
    this.reorderNonce++;
  }

  get decoratedChildren() {
    // Returning a fresh wrapper object with a nonce-backed key ensures we refresh
    // the child component identity after reordering. That keeps templates that
    // read directly from @model (instead of <@fields>) in sync.
    return this.args.arrayField.children.map((child, index) => ({
      box: child,
      index,
      key: `${this.reorderNonce}-${index}`,
    }));
  }

  get noItems() {
    return this.args.arrayField.children.length === 0;
  }

  <template>
    <PermissionsConsumer as |permissions|>
      <div
        class='contains-many-editor'
        data-card-field={{@field.name}}
        data-test-contains-many={{@field.name}}
      >
        {{#if this.decoratedChildren.length}}
          <ul
            {{sortableGroup
              groupName=this.sortableGroupId
              onChange=this.setItems
            }}
            class='list'
            data-test-list={{@field.name}}
          >
            {{#each this.decoratedChildren key='key' as |entry|}}
              <li
                class='editor
                  {{if permissions.canWrite "can-write" "read-only"}}'
                data-test-item={{entry.index}}
                {{sortableItem
                  groupName=this.sortableGroupId
                  model=entry.box.value
                }}
              >
                {{#if permissions.canWrite}}
                  <IconButton
                    {{sortableHandle}}
                    @icon={{FourLines}}
                    @width='18px'
                    @height='18px'
                    class='sort'
                    aria-label={{sortItemLabel @field entry.index}}
                    data-test-sort-handle
                    data-test-sort={{entry.index}}
                  />
                  <IconButton
                    @icon={{IconTrash}}
                    @width='18px'
                    @height='18px'
                    class='remove'
                    {{on 'click' (fn this.remove entry.index)}}
                    data-test-remove={{entry.index}}
                    aria-label={{removeItemLabel @field entry.index}}
                  />
                {{/if}}
                <div
                  class='item-container'
                  role='group'
                  aria-label={{pluralItemLabel @field entry.index}}
                >
                  {{#let
                    (getBoxComponent
                      (@cardTypeFor @field entry.box) entry.box @field
                    )
                    as |Item|
                  }}
                    <Item />
                  {{/let}}
                </div>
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
            {{on 'click' this.add}}
            data-test-add-new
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
      </div>
    </PermissionsConsumer>
    <style scoped>
      .contains-many-editor {
        --remove-icon-size: var(--boxel-icon-med);
      }
      .list {
        list-style: none;
        padding: 0;
        margin: 0 0 var(--boxel-sp);
      }
      .editor {
        position: relative;
        display: grid;
      }
      .editor.read-only {
        grid-template-columns: 1fr;
      }
      .editor.can-write {
        grid-template-columns: auto 1fr auto;
        gap: var(--boxel-sp-xs);
      }
      .editor + .editor {
        margin-top: var(--boxel-sp-xs);
      }
      .item-container {
        padding: var(--boxel-sp);
        background-color: var(--muted, var(--boxel-100));
        border-radius: var(--boxel-form-control-border-radius);
        transition: background-color var(--boxel-transition);
      }
      .remove {
        --icon-color: currentColor;
        --icon-stroke-width: 1.5px;
        --boxel-icon-button-width: var(--remove-icon-size);
        --boxel-icon-button-height: var(--remove-icon-size);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        outline: 0;
        order: 1;
      }
      .remove:focus,
      .remove:hover {
        --icon-color: var(--destructive-ink);
        outline: 0;
      }
      .remove:focus + .item-container,
      .remove:hover + .item-container,
      .sort:active ~ .item-container,
      .sort:hover ~ .item-container {
        background-color: var(--accent, var(--boxel-200));
        color: var(--accent-foreground);
      }
      .sort:active ~ .item-container {
        box-shadow: var(--boxel-box-shadow-hover);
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
      :deep(.is-dragging) {
        z-index: 99;
        transform: translateY(var(--boxel-sp));
      }
    </style>
  </template>

  addField = task(async () => {
    let newValue: FieldDef | null =
      primitive in this.args.field.card ? null : new this.args.field.card();
    if (this.args.typeConstraint) {
      let subclassField = await loadCardDef(this.args.typeConstraint, {
        // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
        loader: import.meta.loader,
      });
      newValue = new subclassField();
    }
    (this.args.model.value as any)[this.args.field.name].push(newValue);
  });

  add = () => {
    this.addField.perform();
  };

  remove = (index: number) => {
    (this.args.model.value as any)[this.args.field.name].splice(index, 1);
  };
}

function getPluralChildFormat(effectiveFormat: Format, model: Box<FieldDef>) {
  if (
    effectiveFormat === 'edit' &&
    'isFieldDef' in model.value.constructor &&
    model.value.constructor.isFieldDef
  ) {
    return 'atom';
  }
  return effectiveFormat;
}

const componentCache = initSharedState(
  'containsManyComponentCache',
  () => new WeakMap<Box<BaseDef[]>, { component: BoxComponent }>(),
);

const overridesCache = initSharedState(
  'overridesCache',
  () => new WeakMap<CardDef, Map<string, typeof BaseDef>>(),
);

function setOverrides(maybeInstance: any) {
  if (isCardInstance(maybeInstance)) {
    let instance = maybeInstance;
    let overrides = new Map<string, typeof BaseDef>(
      Object.entries(instance[fields]!),
    );
    overridesCache.set(instance, overrides);
  }
}

export function getContainsManyComponent({
  model,
  arrayField,
  field,
  cardTypeFor,
}: {
  model: Box<FieldDef>;
  arrayField: Box<FieldDef[]>;
  field: Field<typeof FieldDef>;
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
  let componentFor = (child: Box<FieldDef>) =>
    getBoxComponent(
      cardTypeFor(field, child, () =>
        isCardInstance(model.value as CardDef)
          ? overridesCache.get(model.value as CardDef)
          : undefined,
      ),
      child,
      field,
    );
  // Wrap the the components in a function so that the template is reactive
  // to changes in the model (this is essentially a helper)
  let getComponents = () => arrayField.children.map(componentFor);
  let isComputed = !!field.computeVia;
  function shouldRenderEditor(
    format: Format | undefined,
    defaultFormat: Format,
    isComputed: boolean,
  ) {
    if (
      'isFieldDef' in model.value.constructor &&
      model.value.constructor.isFieldDef
    ) {
      console.warn(
        'We intentionally DO NOT render a contains-many editor when the plural field is nested inside another field. The decision of what to display is complex and should be user-defined',
      );
      return false;
    }
    if (isComputed) {
      return false;
    }
    return (format ?? defaultFormat) === 'edit';
  }
  let containsManyComponent = class ContainsManyComponent extends GlimmerComponent<BoxComponentSignature> {
    <template>
      <DefaultFormatsConsumer as |defaultFormats|>
        {{setOverrides model.value}}
        {{#if (shouldRenderEditor @format defaultFormats.fieldDef isComputed)}}
          <ContainsManyEditor
            @model={{model}}
            @arrayField={{arrayField}}
            @field={{field}}
            @cardTypeFor={{cardTypeFor}}
            @typeConstraint={{@typeConstraint}}
          />
        {{else}}
          {{#let
            (coalesce @format defaultFormats.fieldDef)
            as |effectiveFormat|
          }}
            {{#if (coalesce @displayContainer true)}}
              <div
                class='plural-field containsMany-field
                  {{effectiveFormat}}-format
                  {{unless arrayField.children.length "empty"}}'
                data-card-field={{field.name}}
                data-test-plural-view={{field.fieldType}}
                data-test-plural-view-field={{field.name}}
                data-test-plural-view-format={{effectiveFormat}}
                ...attributes
              >
                {{#each (getComponents) as |Item i|}}
                  <div
                    class='containsMany-item'
                    data-test-plural-view-item={{i}}
                  >
                    <Item
                      @format={{getPluralChildFormat effectiveFormat model}}
                    />
                  </div>

                {{/each}}
              </div>
            {{else}}
              {{#each (getComponents) as |Item|}}
                <Item
                  @format={{getPluralChildFormat effectiveFormat model}}
                  @displayContainer={{false}}
                />
              {{/each}}
            {{/if}}
          {{/let}}
        {{/if}}
      </DefaultFormatsConsumer>
      <style scoped>
        @layer {
          .containsMany-field.edit-format {
            padding: var(--boxel-sp-sm);
            background-color: var(--muted, var(--boxel-100));
            border: none !important;
            border-radius: var(--boxel-border-radius);
          }
          .containsMany-field.atom-format {
            display: contents;
          }
          .containsMany-field.atom-format > .containsMany-item {
            display: inline;
          }
          .containsMany-field.embedded-format {
            display: grid;
            gap: var(--boxel-sp);
            word-break: break-word;
          }
        }
      </style>
    </template>
  };
  let proxy = new Proxy(containsManyComponent, {
    get(target, property, received) {
      // proxying the bare minimum of an Array in order to render within a
      // template. add more getters as necessary...
      //
      // Each read builds only what it returns, from the field's current rows.
      // An iterator walks one snapshot of the component list, so a whole
      // `{{#each @fields.x}}` builds the list once, not once per row: the
      // iterator reads `length` and every index through its `this`, and an
      // array iterator bound to this proxy would rebuild the list on each of
      // those reads. Building a row's component reads that row's value, which
      // re-evaluates the field when it is computed.
      if (property === Symbol.iterator) {
        return () => getComponents()[Symbol.iterator]();
      }
      if (property === 'length') {
        return arrayField.children.length;
      }
      if (typeof property === 'string' && /^\d+$/.test(property)) {
        let child = arrayField.children[parseInt(property)];
        return child ? componentFor(child) : undefined;
      }
      return Reflect.get(target, property, received);
    },
    getPrototypeOf() {
      // This is necessary for Ember to be able to locate the template associated
      // with a proxied component. Our Proxy object won't be in the template WeakMap,
      // but we can pretend our Proxy object inherits from the true component, and
      // Ember's template lookup respects inheritance.
      return containsManyComponent;
    },
  });
  stable = {
    component: proxy as unknown as BoxComponent,
  };

  componentCache.set(arrayField, stable);
  return stable.component;
}
