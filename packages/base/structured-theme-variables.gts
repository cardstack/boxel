import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { schedule } from '@ember/runloop';
import { tracked } from '@glimmer/tracking';
import { modifier } from 'ember-modifier';

import { Button } from '@cardstack/pretui/components/button';
import { Chip } from '@cardstack/pretui/components/chip';
import { CopyButton } from '@cardstack/pretui/components/copy-button';
import { Field } from '@cardstack/pretui/components/field';
import { FormSection } from '@cardstack/pretui/components/form-section';
import { HoverCard } from '@cardstack/pretui/components/hover-card';
import { Tooltip } from '@cardstack/pretui/components/tooltip';
import {
  buildCssVariableName,
  entriesToCssRuleMap,
  markdownEscape,
  sanitizeHtmlSafe,
  type CssVariableEntry,
  type CssRuleMap,
} from '@cardstack/boxel-ui/helpers';

import {
  field,
  contains,
  Component,
  FieldDef,
  getFields,
  type BaseDef,
  type BaseDefComponent,
  type BoxComponent,
} from './card-api';

import ColorField from './color';
import CSSValueField from './css-value';
import enumField from './enum';
import StringField from './string';
import TypographyField from './typography';
import ValueSwatch from './components/value-swatch';
import GlimmerComponent from '@glimmer/component';

export interface CssVariableFieldEntry extends CssVariableEntry {
  fieldName: string;
  cssVariableName: string;
  component?: BoxComponent;
}

export type CssVariableField = Record<string, any>;

const COLOR_VALUE_INPUT_HELP =
  'Use CSS color values such as hex (#ff00ff), rgb(...), hsl(...), or okhcl(...).';

export const DEFAULT_THEME_SCALE = '1.333';

const TYPESCALE_OPTIONS = [
  { value: '1.067', label: 'Minor Second (1.067)' },
  { value: '1.125', label: 'Major Second (1.125)' },
  { value: '1.200', label: 'Minor Third (1.200)' },
  { value: '1.250', label: 'Major Third (1.250)' },
  { value: DEFAULT_THEME_SCALE, label: 'Perfect Fourth (1.333)' },
  { value: '1.414', label: 'Augmented Fourth (1.414)' },
  { value: '1.500', label: 'Perfect Fifth (1.500)' },
  { value: '1.618', label: 'Golden Ratio (1.618)' },
];

function describeColor(base: string) {
  return `${base} ${COLOR_VALUE_INPUT_HELP}`;
}

// `property` is what an unset variable is probed through to resolve its
// inherited default (see resolveThemeVariable)
function getFieldGroup(
  fieldNames: string[],
  model?: Record<string, any>,
  property = 'background-color',
) {
  return fieldNames?.map((fieldName: string) => ({
    name: buildCssVariableName(fieldName),
    value: model?.[fieldName],
    property,
  }));
}

// what a probe computes to when the variable is undeclared or not valid for
// the probed property
const UNRESOLVED_PROBE_VALUES = new Set([
  '',
  'none',
  'auto',
  'rgba(0, 0, 0, 0)',
]);

// Resolves a contract token the theme leaves unset. The swatch grid renders
// inside the dashboard's theme scope, where theme.css declares every token, so
// reading it there yields the default the card actually renders with, in the
// color mode the preview is showing. `expression` is the declared value with
// var() substituted (a color-mix formula stays a formula); `resolved` applies
// it to `property` on a probe so formulas collapse to a literal.
function resolveThemeVariable(el: HTMLElement, name: string, property: string) {
  let expression = getComputedStyle(el).getPropertyValue(name).trim();
  let probe = document.createElement('span');
  probe.style.cssText =
    'position:absolute;visibility:hidden;pointer-events:none';
  probe.style.setProperty(property, `var(${name})`);
  el.appendChild(probe);
  let resolved = getComputedStyle(probe).getPropertyValue(property).trim();
  probe.remove();
  if (UNRESOLVED_PROBE_VALUES.has(resolved)) {
    resolved = expression;
  }
  return { expression, resolved };
}

export function calculateTypographyVariables(
  fieldDef: BaseDef,
  prefix?: string,
): CssVariableFieldEntry[] | undefined {
  let fields = getFields(fieldDef);
  if (!fields) {
    return;
  }

  let fieldNames = Object.keys(fields);
  if (!fieldNames?.length) {
    return;
  }

  let cssVariableFields: CssVariableFieldEntry[] = [];

  for (let fieldName of fieldNames) {
    let fieldValue = (fieldDef as CssVariableField)?.[fieldName];
    if (!fieldValue?.fieldEntries) {
      continue;
    }

    let entries = fieldValue.fieldEntries as CssVariableEntry[] | undefined;
    if (!entries?.length) {
      continue;
    }

    for (let { name, value } of entries) {
      if (!name || !value) {
        continue;
      }
      if (name === 'sampleText') {
        continue;
      }
      let camelInnerName = `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
      let combinedFieldName = `${fieldName}${camelInnerName}`;
      let cssVariableName = buildCssVariableName(combinedFieldName, {
        prefix,
      });

      cssVariableFields.push({
        fieldName: combinedFieldName,
        cssVariableName,
        name: cssVariableName,
        value,
      });
    }
  }

  if (!cssVariableFields.length) {
    return;
  }

  return cssVariableFields;
}

export class ThemeTypographyField extends FieldDef {
  static displayName = 'Theme Typography Variables';

  @field heading = contains(TypographyField, {
    description: 'Primary hero/heading typography settings.',
  });
  @field sectionHeading = contains(TypographyField, {
    description: 'Section heading typography settings.',
  });
  @field subheading = contains(TypographyField, {
    description: 'Subheading or tertiary title typography settings.',
  });
  @field body = contains(TypographyField, {
    description: 'Default body copy typography settings.',
  });
  @field caption = contains(TypographyField, {
    description: 'Caption/annotation and small text typography settings.',
  });
  @field label = contains(TypographyField, {
    description:
      'UI label typography: control text, table headers, badges, and other chrome.',
  });
  @field eyebrow = contains(TypographyField, {
    description:
      'Eyebrow typography: the small, tracked-out kicker above a title.',
  });
  get cssVariableFields(): CssVariableFieldEntry[] | undefined {
    return calculateTypographyVariables(this, 'theme');
  }

  get cssRuleMap(): CssRuleMap | undefined {
    if (!entriesToCssRuleMap) {
      return;
    }
    return entriesToCssRuleMap(this.cssVariableFields);
  }

  // CS-10787: emit a small header + bulleted entries section for each
  // populated typography slot. Delegates the per-slot rendering to
  // TypographyField.markdown by emitting its text directly.
  static markdown = class Markdown extends Component<
    typeof ThemeTypographyField
  > {
    get text() {
      let model = this.args.model;
      if (!model) {
        return '';
      }
      let entries = model.cssVariableFields ?? [];
      if (!entries.length) {
        return '';
      }
      let rows: string[] = [];
      for (let { name, value } of entries) {
        if (!value) continue;
        rows.push(`- ${markdownEscape(name ?? '')}: \`${value}\``);
      }
      return rows.join('\n');
    }
    <template>{{this.text}}</template>
  };

  static edit = class Edit extends Component<typeof ThemeTypographyField> {
    <template>
      <div class='theme-typography-edit'>

        <FormSection @title='Heading' class='theme-typography-edit-section'>
          <@fields.heading />
        </FormSection>

        <FormSection
          @title='Section Heading'
          class='theme-typography-edit-section'
        >
          <@fields.sectionHeading />
        </FormSection>

        <FormSection @title='Subheading' class='theme-typography-edit-section'>
          <@fields.subheading />
        </FormSection>

        <FormSection @title='Body' class='theme-typography-edit-section'>
          <@fields.body />
        </FormSection>

        <FormSection @title='Caption' class='theme-typography-edit-section'>
          <@fields.caption />
        </FormSection>

        <FormSection @title='Label' class='theme-typography-edit-section'>
          <@fields.label />
        </FormSection>

        <FormSection @title='Eyebrow' class='theme-typography-edit-section'>
          <@fields.eyebrow />
        </FormSection>

      </div>
      <style scoped>
        .theme-typography-edit {
          display: flex;
          flex-direction: column;
          gap: var(--boxel-sp-lg);
        }
        .theme-typography-edit-section {
          --pretui-section-gap: var(--boxel-sp-sm);
          /* a fieldset's gap doesn't reach its legend */
          padding-block-start: var(--boxel-sp-sm);
        }
      </style>
    </template>
  };

  static embedded = class Embedded extends Component<typeof this> {
    <template>
      <section class='theme-typography'>
        <MeasuredType @role='Eyebrow' @token='--boxel-eyebrow-*'>
          <span class='theme-typography-eyebrow'>
            {{#if @model.eyebrow.sampleText}}
              {{@model.eyebrow.sampleText}}
            {{else}}
              Eyebrow
            {{/if}}
          </span>
        </MeasuredType>
        <MeasuredType @role='Heading' @token='--boxel-heading-*'>
          <h1>
            {{#if @model.heading.sampleText}}
              {{@model.heading.sampleText}}
            {{else}}
              Sample Heading (H1)
            {{/if}}
          </h1>
        </MeasuredType>
        <MeasuredType
          @role='Section heading'
          @token='--boxel-section-heading-*'
        >
          <h2>
            {{#if @model.sectionHeading.sampleText}}
              {{@model.sectionHeading.sampleText}}
            {{else}}
              Sample Section Heading (H2)
            {{/if}}
          </h2>
        </MeasuredType>
        <MeasuredType @role='Subheading' @token='--boxel-subheading-*'>
          <h3>
            {{#if @model.subheading.sampleText}}
              {{@model.subheading.sampleText}}
            {{else}}
              Sample Subheading (H3)
            {{/if}}
          </h3>
        </MeasuredType>
        <MeasuredType @role='Body' @token='--boxel-body-*'>
          <p>
            {{#if @model.body.sampleText}}
              {{@model.body.sampleText}}
            {{else}}
              Sample body text.
            {{/if}}
          </p>
        </MeasuredType>
        <MeasuredType @role='Caption' @token='--boxel-caption-*'>
          <small>
            {{#if @model.caption.sampleText}}
              {{@model.caption.sampleText}}
            {{else}}
              Small text
            {{/if}}
          </small>
        </MeasuredType>
        <MeasuredType @role='UI label' @token='--boxel-ui-label-*'>
          <span class='theme-typography-label'>
            {{#if @model.label.sampleText}}
              {{@model.label.sampleText}}
            {{else}}
              UI label
            {{/if}}
          </span>
        </MeasuredType>
      </section>
      <style scoped>
        .theme-typography {
          display: flex;
          flex-direction: column;
          gap: var(--boxel-sp);
          word-break: break-word;
        }
        h1,
        h2,
        h3,
        h4,
        h5,
        h6,
        p {
          margin: 0;
          word-break: break-word;
        }
        .theme-typography-label {
          font-family: var(--boxel-ui-label-font-family);
          font-size: var(--boxel-ui-label-font-size);
          font-weight: var(--boxel-ui-label-font-weight);
          line-height: var(--boxel-ui-label-line-height);
          letter-spacing: var(--boxel-ui-label-letter-spacing);
        }
        .theme-typography-eyebrow {
          font-family: var(--boxel-eyebrow-font-family);
          font-size: var(--boxel-eyebrow-font-size);
          font-weight: var(--boxel-eyebrow-font-weight);
          line-height: var(--boxel-eyebrow-line-height);
          letter-spacing: var(--boxel-eyebrow-letter-spacing);
          text-transform: uppercase;
        }
      </style>
    </template>
  };
}

// The variable name behind a sample, so a reader can find what to edit: a
// neutral Chip holding the name as <code>, in the mono face
export class TokenPill extends GlimmerComponent<{
  Args: { name: string };
  Element: HTMLElement;
}> {
  <template>
    <Chip @dot={{false}} class='token-pill' ...attributes>
      <code>{{@name}}</code>
    </Chip>
    <style scoped>
      .token-pill code {
        font-family: var(--font-mono, var(--boxel-monospace-font-family));
        font-weight: 400;
        letter-spacing: normal;
        white-space: nowrap;
      }
    </style>
  </template>
}

// One rung of the type ladder: the specimen, its token, and the size and
// weight the browser actually resolved for it
class MeasuredType extends GlimmerComponent<{
  Args: { role: string; token: string };
  Blocks: { default: [] };
  Element: HTMLElement;
}> {
  @tracked private measured?: string;

  private measure = modifier((el: HTMLElement) => {
    let read = () =>
      schedule('afterRender', () => {
        if (!el.isConnected) {
          return;
        }
        // the yielded specimen carries the role's styles, not the wrapper
        let style = getComputedStyle(el.firstElementChild ?? el);
        let size = parseFloat(style.fontSize);
        let line = parseFloat(style.lineHeight);
        let ratio =
          size && line
            ? ` / ${(line / size).toFixed(2).replace(/0$/, '')}`
            : '';
        let next = `${Math.round(size * 100) / 100}px${ratio} · ${style.fontWeight}`;
        // the observer below also sees this component's own output, so only
        // dirty the tracked value when the measurement actually moved
        if (next !== this.measured) {
          this.measured = next;
        }
      });
    read();
    // theme edits and the light/dark toggle land inside the dashboard: its
    // <style> tag is rewritten and its wrapper's data-theme flips. Neither
    // changes this component's args, so watch that subtree and re-measure.
    let scope =
      el.closest<HTMLElement>('[data-theme-dashboard]')?.parentElement ??
      document.head;
    let observer = new MutationObserver(read);
    observer.observe(scope, {
      attributes: true,
      attributeFilter: ['data-theme'],
      childList: true,
      characterData: true,
      subtree: true,
    });
    return () => observer.disconnect();
  });

  <template>
    <div class='measured-type' ...attributes>
      <div class='measured-type-specimen' {{this.measure}}>
        {{yield}}
      </div>
      <dl class='measured-type-meta'>
        <dt class='measured-type-role'>{{@role}}</dt>
        <dd class='measured-type-value' data-test-measured-type={{@role}}>
          {{this.measured}}
        </dd>
        <dd><TokenPill @name={{@token}} /></dd>
      </dl>
    </div>
    <style scoped>
      .measured-type {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: var(--boxel-sp);
        align-items: baseline;
        padding-bottom: var(--boxel-sp-xs);
        border-bottom: 1px solid var(--border);
      }
      .measured-type-specimen {
        min-width: 0;
      }
      .measured-type-meta {
        margin: 0;
        display: flex;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: var(--boxel-sp-4xs) var(--boxel-sp-xs);
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-xs);
        text-align: right;
      }
      .measured-type-meta dd {
        margin: 0;
      }
      .measured-type-role {
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }
      .measured-type-value {
        font-family: var(--font-mono, var(--boxel-monospace-font-family));
        font-variant-numeric: tabular-nums;
      }
      @container (width < 480px) {
        .measured-type {
          grid-template-columns: 1fr;
        }
        .measured-type-meta {
          justify-content: flex-start;
          text-align: left;
        }
      }
    </style>
  </template>
}

export class FontPreviews extends GlimmerComponent<{
  Args: {
    fontStack?: { label: string; stack?: string }[];
  };
  Element: HTMLElement;
}> {
  private fontStyle(stack: string | null | undefined) {
    return stack ? sanitizeHtmlSafe(`font-family: ${stack}`) : undefined;
  }

  <template>
    <div class='theme-var-font-previews' ...attributes>
      {{#each @fontStack as |font|}}
        {{#if font.stack}}
          <div
            class='theme-var-font-preview'
            style={{this.fontStyle font.stack}}
          >
            <div class='theme-var-font-preview-line'>
              <span class='theme-var-font-label'>{{font.label}}</span>
              The quick brown fox
            </div>
          </div>
        {{/if}}
      {{/each}}
    </div>
    <style scoped>
      .theme-var-font-previews {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-2xs);
      }
      .theme-var-font-preview {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-4xs);
        padding: var(--boxel-sp-xs) var(--boxel-sp);
        background: var(--muted, var(--boxel-100));
        border-radius: var(--boxel-border-radius-sm);
        color: var(--foreground, var(--boxel-dark));
        font-size: 1rem;
        word-break: break-word;
      }
      .theme-var-font-preview-line {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: var(--boxel-sp-sm);
      }
      .theme-var-font-label {
        flex-shrink: 0;
        font-size: var(--boxel-font-size-xs);
        font-weight: 600;
        color: var(--muted-foreground, var(--boxel-400));
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }
    </style>
  </template>
}

class Embedded extends Component<typeof ThemeVarField> {
  <template>
    {{#each @model.fieldGroups as |group|}}
      <h4 class='field-group-title'>{{group.title}}</h4>
      {{#if group.description}}
        <p class='field-group-description'>{{group.description}}</p>
      {{/if}}
      <FieldGrid class='field-group-grid' @fields={{group.fields}} />
    {{/each}}
    <style scoped>
      @layer baseComponent {
        .field-group-title {
          margin-block: var(--boxel-sp);
          color: var(--muted-foreground);
          font-weight: 500;
          font-size: var(--boxel-font-size);
        }
        .field-group-description {
          margin: calc(-1 * var(--boxel-sp-xs)) 0 var(--boxel-sp);
          color: var(--muted-foreground);
          font-size: var(--boxel-font-size-sm);
        }
        .field-group-grid {
          margin-bottom: var(--boxel-sp-2xl);
        }
      }
    </style>
  </template>
}

// Copies a swatch's value. The tooltip shows the value whole, on keyboard focus
// too, since the swatch beside it may cut it short.
const CopyValueButton: TemplateOnlyComponent<{
  Args: { value: string };
  Element: HTMLElement;
}> = <template>
  <Tooltip
    class='copy-value'
    @content='Copy {{@value}}'
    @labels={{true}}
    ...attributes
  >
    {{! an empty title drops the native tooltip, which would repeat this one }}
    <CopyButton
      @text={{@value}}
      @label='Copy {{@value}}'
      @appearance='plain'
      @size='xs'
      title=''
    />
  </Tooltip>
  <style scoped>
    .copy-value {
      --pretui-tooltip-measure: 20rem;
    }
  </style>
</template>;

// A field the theme leaves blank, shown with the value it inherits from the
// Boxel defaults so the preview reads as the card will render
class InheritedSwatch extends GlimmerComponent<{
  Args: {
    name: string;
    property: string;
  };
  Element: HTMLElement;
}> {
  @tracked private resolved?: string;
  @tracked private expression?: string;

  // Tracked state is written after render: the values are consumed by this
  // template before the modifier installs. The preview's light/dark toggle
  // flips `data-theme` on an ancestor without necessarily tearing this tree
  // down (Style Reference renders the palette unconditionally), so watch that
  // attribute and re-resolve rather than relying on a re-render.
  private resolve = modifier(
    (el: HTMLElement, [name, property]: [string, string]) => {
      let read = () =>
        schedule('afterRender', () => {
          if (!el.isConnected) {
            return;
          }
          let { expression, resolved } = resolveThemeVariable(
            el,
            name,
            property,
          );
          this.expression = expression;
          this.resolved = resolved;
        });
      read();
      let scheme = el.closest('[data-theme]');
      let observer: MutationObserver | undefined;
      if (scheme) {
        observer = new MutationObserver(read);
        observer.observe(scheme, { attributeFilter: ['data-theme'] });
      }
      return () => observer?.disconnect();
    },
  );

  <template>
    {{! class names here must not repeat ThemeSwatch's: its scoped rules reach
        this element through ...attributes }}
    <div
      class='inherited-swatch'
      {{this.resolve @name @property}}
      data-test-var-value={{@name}}
      data-test-var-inherited={{this.resolved}}
      ...attributes
    >
      <HoverCard @placement='top' @label='Inherited value'>
        <:trigger>
          <Button
            @tone='neutral'
            @appearance='outlined'
            @size='xs'
            class='inherited-tag'
            aria-label='inherited {{@name}}'
          >
            inherited
          </Button>
        </:trigger>
        <:default>
          <div class='inherited-note'>
            Not set on this theme. Resolves from the Boxel defaults as
            <code>{{this.expression}}</code>
          </div>
        </:default>
      </HoverCard>
      <div class='inherited-swatch-row'>
        <ValueSwatch
          class='inherited-swatch-preview'
          @value={{this.resolved}}
          @label={{@name}}
          @layout='inline'
        />
        {{#if this.resolved}}
          <CopyValueButton @value={{this.resolved}} />
        {{/if}}
      </div>
    </div>
    <style scoped>
      @layer {
        /* tag at the top of the cell and swatch at the bottom, so across a row
           the tags line up with each other and the swatches with the set
           swatches in neighbouring cells, which also bottom-align */
        .inherited-swatch {
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          align-items: flex-start;
          gap: var(--boxel-sp-4xs);
          width: 100%;
          min-width: 0;
        }
        /* same swatch + copy button layout as ThemeSwatch */
        .inherited-swatch-row {
          display: grid;
          grid-template-columns: minmax(50%, 1fr) 1.875rem;
          align-items: end;
          width: 100%;
          min-width: 0;
        }
        .inherited-swatch-preview {
          --value-swatch-border-style: dashed;
        }
        .inherited-tag {
          text-transform: uppercase;
        }
        .inherited-note {
          font-size: var(--boxel-font-size-xs);
        }
      }
    </style>
  </template>
}

class ThemeSwatch extends GlimmerComponent<{
  Args: {
    value: string;
    label: string;
    property?: string;
  };
  Element: HTMLElement;
}> {
  <template>
    {{#if @value.length}}
      <div
        class='theme-swatch-display'
        data-test-var-value={{@label}}
        ...attributes
      >
        <ValueSwatch @value={{@value}} @label={{@label}} @layout='inline' />
        <CopyValueButton @value={{@value}} />
      </div>
    {{else if @label.length}}
      <InheritedSwatch
        @name={{@label}}
        @property={{if @property @property 'background-color'}}
        ...attributes
      />
    {{/if}}
    <style scoped>
      @layer {
        .theme-swatch-display {
          display: inline-grid;
          grid-template-columns: minmax(50%, 1fr) 1.875rem;
          align-items: end;
          width: 100%;
        }
      }
    </style>
  </template>
}

class FieldGrid extends GlimmerComponent<{
  Args: {
    fields: { name: string; value: string; property?: string }[];
  };
  Element: HTMLElement;
}> {
  <template>
    <div class='field-grid' ...attributes>
      {{#each @fields as |field|}}
        <ThemeSwatch
          @value={{field.value}}
          @label={{field.name}}
          @property={{field.property}}
        />
      {{/each}}
    </div>
    <style scoped>
      .field-grid {
        display: grid;
        /* min() lets the column shrink instead of overflowing a narrow card */
        grid-template-columns: repeat(auto-fill, minmax(min(11rem, 100%), 1fr));
        gap: var(--boxel-sp-sm) var(--boxel-sp-2xs);
      }
    </style>
  </template>
}

export default class ThemeVarField extends FieldDef {
  static displayName = 'Structured Theme Variables';

  // color variables
  @field background = contains(ColorField, {
    description: describeColor('Base page background color.'),
  });
  @field foreground = contains(ColorField, {
    description: describeColor('The main foreground/text color.'),
  });
  @field card = contains(ColorField, {
    description: describeColor(
      'Nested card or box background-color. Do not use as foreground color.',
    ),
  });
  @field cardForeground = contains(ColorField, {
    description: describeColor('Foreground text color used on card surfaces.'),
  });
  @field popover = contains(ColorField, {
    description: describeColor('Background color for popovers/overlays.'),
  });
  @field popoverForeground = contains(ColorField, {
    description: describeColor('Text color for popover content.'),
  });
  // neutral surfaces beyond shadcn's; --foreground must read on all of them
  @field canvas = contains(ColorField, {
    description: describeColor(
      'Workspace ground behind the page background. Do not use as foreground color.',
    ),
  });
  @field inset = contains(ColorField, {
    description: describeColor(
      'Background of a well sunk into a card. Do not use as foreground color.',
    ),
  });
  @field field = contains(ColorField, {
    description: describeColor(
      'Background of an editable input at rest; its border is --input. Do not use as foreground color.',
    ),
  });
  @field hover = contains(ColorField, {
    description: describeColor(
      'Pointer-hover surface, usually translucent so it composes over any background.',
    ),
  });
  @field stripe = contains(ColorField, {
    description: describeColor(
      'Alternate (zebra) row background. Sits between --card and --hover.',
    ),
  });
  @field selected = contains(ColorField, {
    description: describeColor(
      'Selected row/item background. Falls back to a tint of --primary over --card when unset.',
    ),
  });
  @field tooltip = contains(ColorField, {
    description: describeColor(
      'Tooltip background; the one inverted surface. Do not use as foreground color.',
    ),
  });
  @field tooltipForeground = contains(ColorField, {
    description: describeColor('Text color on tooltip surfaces.'),
  });
  @field primary = contains(ColorField, {
    description: describeColor(
      'Primary brand/action cta background-color. Do not use as foreground color.',
    ),
  });
  @field primaryForeground = contains(ColorField, {
    description: describeColor(
      'Text/icon foreground color on primary surfaces.',
    ),
  });
  @field secondary = contains(ColorField, {
    description: describeColor(
      'Secondary brand/action cta background-color. Do not use as foreground color.',
    ),
  });
  @field secondaryForeground = contains(ColorField, {
    description: describeColor(
      'Text/icon foreground color on secondary surfaces.',
    ),
  });
  @field muted = contains(ColorField, {
    description: describeColor('Muted background color for subtle UI.'),
  });
  @field mutedForeground = contains(ColorField, {
    description: describeColor('Muted foreground color.'),
  });
  @field subtleForeground = contains(ColorField, {
    description: describeColor(
      'Third ink step, fainter than --muted-foreground: timestamps, tertiary counts, placeholder-adjacent text.',
    ),
  });
  @field accent = contains(ColorField, {
    description: describeColor('Accent background-color.'),
  });
  @field accentForeground = contains(ColorField, {
    description: describeColor(
      'Text/icon foreground color on accent surfaces.',
    ),
  });
  @field destructive = contains(ColorField, {
    description: describeColor('Destructive/error action color.'),
  });
  @field destructiveForeground = contains(ColorField, {
    description: describeColor('Text/icon color on destructive actions.'),
  });
  @field success = contains(ColorField, {
    description: describeColor(
      'Success/positive feedback color. Not standard shadcn: falls back to the fixed Boxel status palette green (--boxel-success) when unset.',
    ),
  });
  @field successForeground = contains(ColorField, {
    description: describeColor('Text/icon color on success surfaces.'),
  });
  @field warning = contains(ColorField, {
    description: describeColor(
      'Warning/caution feedback color. Not standard shadcn: falls back to the fixed Boxel status palette yellow (--boxel-warning) when unset.',
    ),
  });
  @field warningForeground = contains(ColorField, {
    description: describeColor('Text/icon color on warning surfaces.'),
  });
  @field info = contains(ColorField, {
    description: describeColor(
      'Informational feedback color. Not standard shadcn. Do not use as foreground color.',
    ),
  });
  @field infoForeground = contains(ColorField, {
    description: describeColor('Text/icon color on info surfaces.'),
  });
  @field attention = contains(ColorField, {
    description: describeColor(
      'Needs-your-attention feedback color, distinct from warning and destructive. Not standard shadcn. Do not use as foreground color.',
    ),
  });
  @field attentionForeground = contains(ColorField, {
    description: describeColor('Text/icon color on attention surfaces.'),
  });
  @field overlay = contains(ColorField, {
    description: describeColor('Translucent scrim behind modals and drawers.'),
  });

  // hue-as-ink variables: each hue used as text/icon color on a neutral
  // surface, as opposed to the -foreground color used on the hue's own fill
  @field primaryInk = contains(ColorField, {
    description: describeColor(
      'Primary hue as text/icon color on neutral surfaces (links, labels). Falls back to a mix of --primary and --foreground when unset.',
    ),
  });
  @field secondaryInk = contains(ColorField, {
    description: describeColor(
      'Secondary hue as text/icon color on neutral surfaces. Falls back to a mix of --secondary and --foreground when unset.',
    ),
  });
  @field accentInk = contains(ColorField, {
    description: describeColor(
      'Accent hue as text/icon color on neutral surfaces. Falls back to a mix of --accent and --foreground when unset.',
    ),
  });
  @field destructiveInk = contains(ColorField, {
    description: describeColor(
      'Destructive hue as text/icon color on neutral surfaces. Falls back to a mix of --destructive and --foreground when unset.',
    ),
  });
  @field successInk = contains(ColorField, {
    description: describeColor(
      'Success hue as text/icon color on neutral surfaces. Falls back to a mix of --success and --foreground when unset.',
    ),
  });
  @field warningInk = contains(ColorField, {
    description: describeColor(
      'Warning hue as text/icon color on neutral surfaces. Falls back to a mix of --warning and --foreground when unset.',
    ),
  });
  @field infoInk = contains(ColorField, {
    description: describeColor(
      'Info hue as text/icon color on neutral surfaces. Falls back to a mix of --info and --foreground when unset.',
    ),
  });
  @field attentionInk = contains(ColorField, {
    description: describeColor(
      'Attention hue as text/icon color on neutral surfaces. Falls back to a mix of --attention and --foreground when unset.',
    ),
  });

  @field border = contains(ColorField, {
    description: describeColor('Specifies border-color.'),
  });
  @field borderStrong = contains(ColorField, {
    description: describeColor(
      'One visible step darker than --border, for dividers that must hold their own.',
    ),
  });
  @field input = contains(ColorField, {
    description: describeColor(
      'Border color for inputs, and the track fill of unfilled controls such as a switch. Input backgrounds come from --field.',
    ),
  });
  @field ring = contains(ColorField, {
    description: describeColor('Focus ring color.'),
  });

  // chart color variables
  @field chart1 = contains(ColorField, {
    description: describeColor('Primary chart/graph color.'),
  });
  @field chart2 = contains(ColorField, {
    description: describeColor('Secondary chart/graph color.'),
  });
  @field chart3 = contains(ColorField, {
    description: describeColor('Tertiary chart/graph color.'),
  });
  @field chart4 = contains(ColorField, {
    description: describeColor('Quaternary chart/graph color.'),
  });
  @field chart5 = contains(ColorField, {
    description: describeColor('Quinary chart/graph color.'),
  });
  @field chart6 = contains(ColorField, {
    description: describeColor('Sixth chart/graph color.'),
  });
  @field chart7 = contains(ColorField, {
    description: describeColor('Seventh chart/graph color.'),
  });

  // sidebar color variables
  @field sidebar = contains(ColorField, {
    description: describeColor('Sidebar background-color.'),
  });
  @field sidebarForeground = contains(ColorField, {
    description: describeColor('Sidebar text/icon foreground color.'),
  });
  @field sidebarPrimary = contains(ColorField, {
    description: describeColor(
      'Primary action background-color within sidebar. Do not use as foreground color.',
    ),
  });
  @field sidebarPrimaryForeground = contains(ColorField, {
    description: describeColor('Text/icon color on sidebar primary surface.'),
  });
  @field sidebarAccent = contains(ColorField, {
    description: describeColor(
      'Accent background-color within sidebar. Do not use as foreground color.',
    ),
  });
  @field sidebarAccentForeground = contains(ColorField, {
    description: describeColor('Text/icon color for sidebar accent surfaces.'),
  });
  @field sidebarBorder = contains(ColorField, {
    description: describeColor('Border color used in sidebar.'),
  });
  @field sidebarRing = contains(ColorField, {
    description: describeColor('Focus ring color in sidebar.'),
  });

  // font variables
  @field fontSans = contains(CSSValueField, {
    description: 'Font stack for sans-serif text.',
  });
  @field fontSerif = contains(CSSValueField, {
    description: 'Font stack for serif text.',
  });
  @field fontMono = contains(CSSValueField, {
    description: 'Font stack for monospaced text.',
  });

  // geometry variables
  @field radius = contains(CSSValueField, {
    description: 'Specifies border-radius base value.',
  });
  @field spacing = contains(CSSValueField, {
    description:
      'Specifies a quarter of the base value for spacing properties such as padding, margin, gap. For example, if a gap of 1rem is desired, enter 0.25rem.',
  });
  @field themeFontSize = contains(CSSValueField, {
    description:
      'Base font size used to derive all --boxel-font-size-* and --boxel-fs-* steps. Defaults to 1rem (16px).',
  });
  @field themeScale = contains(
    enumField(StringField, { options: TYPESCALE_OPTIONS }),
    {
      description: `Typescale ratio used to derive --boxel-fs-* (font-size) steps and --boxel-sp-* (spacing) steps from the base --boxel-font-size and --boxel-sp values, respectively (both default to 1rem - 16px). Scale defaults to Perfect Fourth (${DEFAULT_THEME_SCALE}).`,
    },
  );
  @field trackingNormal = contains(CSSValueField, {
    description: 'Specifies letter-spacing base value.',
  });
  @field controlHeight = contains(CSSValueField, {
    description:
      'Height of form controls (inputs, selects, buttons). Defaults to 2.5rem.',
  });
  // box-shadow primitives, stored so tweakcn themes round-trip losslessly.
  // The composed shadow scale below does not derive from them; editing these
  // has no effect on rendered shadows.
  @field shadowX = contains(CSSValueField, {
    description: 'Horizontal shadow offset (e.g. 0, 3px).',
  });
  @field shadowY = contains(CSSValueField, {
    description: 'Vertical shadow offset (e.g. 1px, 3px).',
  });
  @field shadowBlur = contains(CSSValueField, {
    description: 'Shadow blur radius (e.g. 3px, 0px).',
  });
  @field shadowSpread = contains(CSSValueField, {
    description: 'Shadow spread radius (e.g. 0px, -1px).',
  });
  @field shadowOpacity = contains(CSSValueField, {
    description: 'Shadow opacity as a 0-1 number (e.g. 0.1).',
  });
  @field shadowColor = contains(ColorField, {
    description: describeColor(
      'Shadow base color from tweakcn; not applied to the shadow scale.',
    ),
  });

  // box-shadow variables
  @field shadow2xs = contains(CSSValueField, {
    description: 'Smallest shadow depth.',
  });
  @field shadowXs = contains(CSSValueField, {
    description: 'Extra-small shadow depth.',
  });
  @field shadowSm = contains(CSSValueField, {
    description: 'Small shadow depth.',
  });
  @field shadow = contains(CSSValueField, {
    description: 'Specifies box-shadow base value.',
  });
  @field shadowMd = contains(CSSValueField, {
    description: 'Medium shadow depth.',
  });
  @field shadowLg = contains(CSSValueField, {
    description: 'Large shadow depth.',
  });
  @field shadowXl = contains(CSSValueField, {
    description: 'Extra-large shadow depth.',
  });
  @field shadow2xl = contains(CSSValueField, {
    description: 'Largest shadow depth.',
  });
  @field shadowInset = contains(CSSValueField, {
    description: 'Inset shadow for sunken wells and inputs.',
  });

  get cssVariableFields(): CssVariableFieldEntry[] | undefined {
    let fields = getFields(this);
    if (!fields) {
      return;
    }

    let fieldNames = Object.keys(fields)?.sort();
    if (!fieldNames?.length) {
      return;
    }
    let cssVariableFields: CssVariableFieldEntry[] = [];
    for (let fieldName of fieldNames) {
      let cssVariableName = buildCssVariableName(fieldName);
      let value = (this as CssVariableField)?.[fieldName];
      cssVariableFields.push({
        fieldName,
        cssVariableName,
        name: cssVariableName,
        value,
      });
    }
    return cssVariableFields;
  }

  private primaryColors = [
    'background',
    'foreground',
    'primary',
    'primaryForeground',
  ];
  private secondaryColors = [
    'secondary',
    'secondaryForeground',
    'accent',
    'accentForeground',
  ];
  private uiComponentColors = [
    'card',
    'cardForeground',
    'popover',
    'popoverForeground',
    'muted',
    'mutedForeground',
    'subtleForeground',
  ];
  private surfaceColors = [
    'canvas',
    'inset',
    'field',
    'hover',
    'stripe',
    'selected',
    'tooltip',
    'tooltipForeground',
  ];
  private formColors = [
    'border',
    'borderStrong',
    'input',
    'ring',
    'destructive',
    'destructiveForeground',
    'success',
    'successForeground',
    'warning',
    'warningForeground',
    'info',
    'infoForeground',
    'attention',
    'attentionForeground',
    'overlay',
  ];
  private inkColors = [
    'primaryInk',
    'secondaryInk',
    'accentInk',
    'destructiveInk',
    'successInk',
    'warningInk',
    'infoInk',
    'attentionInk',
  ];
  private chartColors = [
    'chart1',
    'chart2',
    'chart3',
    'chart4',
    'chart5',
    'chart6',
    'chart7',
  ];
  private sidebarColors = [
    'sidebar',
    'sidebarForeground',
    'sidebarPrimary',
    'sidebarPrimaryForeground',
    'sidebarAccent',
    'sidebarAccentForeground',
    'sidebarBorder',
    'sidebarRing',
  ];
  private boxShadows = [
    'shadowColor',
    'shadow2xs',
    'shadowXs',
    'shadowSm',
    'shadow',
    'shadowMd',
    'shadowLg',
    'shadowXl',
    'shadow2xl',
    'shadowInset',
  ];
  get fieldGroups() {
    return [
      {
        title: 'Primary Colors',
        fields: getFieldGroup(this.primaryColors, this),
      },
      {
        title: 'Secondary & Accent Colors',
        fields: getFieldGroup(this.secondaryColors, this),
      },
      {
        title: 'UI Component Colors',
        fields: getFieldGroup(this.uiComponentColors, this),
      },
      {
        title: 'Surface Colors',
        description:
          'Neutral backgrounds beyond the card: the workspace ground, sunken wells, hover and selected states, zebra rows, and tooltips.',
        fields: getFieldGroup(this.surfaceColors, this),
      },
      {
        title: 'Form & Feedback Colors',
        fields: getFieldGroup(this.formColors, this),
      },
      {
        title: 'Ink Colors',
        description:
          "Each hue used as text or icon color on a neutral surface, as opposed to the -foreground color used on the hue's own fill.",
        fields: getFieldGroup(this.inkColors, this),
      },
      {
        title: 'Chart Colors',
        fields: getFieldGroup(this.chartColors, this),
      },
      {
        title: 'Sidebar Colors',
        fields: getFieldGroup(this.sidebarColors, this),
      },
      {
        title: 'Box Shadow',
        fields: getFieldGroup(this.boxShadows, this, 'box-shadow'),
      },
    ];
  }

  get cssRuleMap(): CssRuleMap | undefined {
    if (!entriesToCssRuleMap) {
      return;
    }
    return entriesToCssRuleMap(this.cssVariableFields);
  }

  static edit = class Edit extends Component<typeof ThemeVarField> {
    private get typescaleSteps() {
      let baseStr = this.args.model.themeFontSize;
      let scaleStr = this.args.model.themeScale;
      if (!baseStr && !scaleStr) return [];
      let base = 1;
      if (baseStr) {
        let remMatch = baseStr.match(/^([\d.]+)rem$/);
        let pxMatch = baseStr.match(/^([\d.]+)px$/);
        if (remMatch) base = parseFloat(remMatch[1]);
        else if (pxMatch) base = parseFloat(pxMatch[1]) / 16;
      }
      let scale = parseFloat(scaleStr ?? DEFAULT_THEME_SCALE);
      return [
        { label: '2xs', exp: -3 },
        { label: 'xs', exp: -2 },
        { label: 'sm', exp: -1 },
        { label: 'base', exp: 0 },
        { label: 'md', exp: 1 },
        { label: 'lg', exp: 2 },
        { label: 'xl', exp: 3 },
        { label: '2xl', exp: 4 },
      ].map(({ label, exp }) => {
        let size = base * Math.pow(scale, exp);
        return {
          label,
          remLabel: `${parseFloat(size.toFixed(2))}rem`,
          pxLabel: `${parseFloat((size * 16).toFixed(2))}px`,
          style: sanitizeHtmlSafe(`font-size: ${size.toFixed(3)}rem`),
        };
      });
    }

    private shadowStyle(value: string | undefined) {
      return value ? sanitizeHtmlSafe(`box-shadow: ${value}`) : undefined;
    }
    private get shadows() {
      let m = this.args.model;
      return [
        { label: '2xs', value: m.shadow2xs },
        { label: 'xs', value: m.shadowXs },
        { label: 'sm', value: m.shadowSm },
        { label: 'Base', value: m.shadow },
        { label: 'md', value: m.shadowMd },
        { label: 'lg', value: m.shadowLg },
        { label: 'xl', value: m.shadowXl },
        { label: '2xl', value: m.shadow2xl },
        { label: 'Inset', value: m.shadowInset },
      ].filter((s) => s.value);
    }

    private get fontStack() {
      if (!this.args.model) {
        return undefined;
      }
      let { fontSans, fontSerif, fontMono } = this.args.model;
      return [
        {
          label: 'sans-serif',
          stack: fontSans,
        },
        {
          label: 'serif',
          stack: fontSerif,
        },
        {
          label: 'monospace',
          stack: fontMono,
        },
      ];
    }

    <template>
      <div class='theme-var-edit'>

        <FormSection @title='Main' class='theme-var-edit-section'>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Background'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='background'
            >
              <div class='part'><@fields.background /></div>
            </Field>
            <Field
              @label='Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='foreground'
            >
              <div class='part'><@fields.foreground /></div>
            </Field>
          </div>
        </FormSection>

        <FormSection @title='Primary' class='theme-var-edit-section'>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Primary'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='primary'
            >
              <div class='part'><@fields.primary /></div>
            </Field>
            <Field
              @label='Primary Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='primaryForeground'
            >
              <div class='part'><@fields.primaryForeground /></div>
            </Field>
          </div>
        </FormSection>

        <FormSection @title='Secondary & Accent' class='theme-var-edit-section'>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Secondary'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='secondary'
            >
              <div class='part'><@fields.secondary /></div>
            </Field>
            <Field
              @label='Secondary Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='secondaryForeground'
            >
              <div class='part'><@fields.secondaryForeground /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Accent'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='accent'
            >
              <div class='part'><@fields.accent /></div>
            </Field>
            <Field
              @label='Accent Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='accentForeground'
            >
              <div class='part'><@fields.accentForeground /></div>
            </Field>
          </div>
        </FormSection>

        <FormSection @title='UI Components' class='theme-var-edit-section'>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Card'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='card'
            >
              <div class='part'><@fields.card /></div>
            </Field>
            <Field
              @label='Card Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='cardForeground'
            >
              <div class='part'><@fields.cardForeground /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Popover'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='popover'
            >
              <div class='part'><@fields.popover /></div>
            </Field>
            <Field
              @label='Popover Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='popoverForeground'
            >
              <div class='part'><@fields.popoverForeground /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Muted'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='muted'
            >
              <div class='part'><@fields.muted /></div>
            </Field>
            <Field
              @label='Muted Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='mutedForeground'
            >
              <div class='part'><@fields.mutedForeground /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Subtle Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='subtleForeground'
            >
              <div class='part'><@fields.subtleForeground /></div>
            </Field>
          </div>
        </FormSection>

        <FormSection @title='Surfaces' class='theme-var-edit-section'>
          <p class='theme-var-edit-hint'>
            Neutral backgrounds beyond the card: the workspace ground, sunken
            wells, hover and selected states, zebra rows, and tooltips.
          </p>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Canvas'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='canvas'
            >
              <div class='part'><@fields.canvas /></div>
            </Field>
            <Field
              @label='Inset'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='inset'
            >
              <div class='part'><@fields.inset /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Field'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='field'
            >
              <div class='part'><@fields.field /></div>
            </Field>
            <Field
              @label='Hover'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='hover'
            >
              <div class='part'><@fields.hover /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Stripe'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='stripe'
            >
              <div class='part'><@fields.stripe /></div>
            </Field>
            <Field
              @label='Selected'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='selected'
            >
              <div class='part'><@fields.selected /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Tooltip'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='tooltip'
            >
              <div class='part'><@fields.tooltip /></div>
            </Field>
            <Field
              @label='Tooltip Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='tooltipForeground'
            >
              <div class='part'><@fields.tooltipForeground /></div>
            </Field>
          </div>
        </FormSection>

        <FormSection @title='Form & Feedback' class='theme-var-edit-section'>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Border'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='border'
            >
              <div class='part'><@fields.border /></div>
            </Field>
            <Field
              @label='Border Strong'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='borderStrong'
            >
              <div class='part'><@fields.borderStrong /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Input'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='input'
            >
              <div class='part'><@fields.input /></div>
            </Field>
            <Field
              @label='Ring'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='ring'
            >
              <div class='part'><@fields.ring /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Destructive'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='destructive'
            >
              <div class='part'><@fields.destructive /></div>
            </Field>
            <Field
              @label='Destructive Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='destructiveForeground'
            >
              <div class='part'><@fields.destructiveForeground /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Success'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='success'
            >
              <div class='part'><@fields.success /></div>
            </Field>
            <Field
              @label='Success Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='successForeground'
            >
              <div class='part'><@fields.successForeground /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Warning'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='warning'
            >
              <div class='part'><@fields.warning /></div>
            </Field>
            <Field
              @label='Warning Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='warningForeground'
            >
              <div class='part'><@fields.warningForeground /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Info'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='info'
            >
              <div class='part'><@fields.info /></div>
            </Field>
            <Field
              @label='Info Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='infoForeground'
            >
              <div class='part'><@fields.infoForeground /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Attention'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='attention'
            >
              <div class='part'><@fields.attention /></div>
            </Field>
            <Field
              @label='Attention Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='attentionForeground'
            >
              <div class='part'><@fields.attentionForeground /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Overlay'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='overlay'
            >
              <div class='part'><@fields.overlay /></div>
            </Field>
          </div>
        </FormSection>

        <FormSection @title='Ink Colors' class='theme-var-edit-section'>
          <p class='theme-var-edit-hint'>
            Each hue used as text or icon color on a neutral surface. Leave
            blank to derive from the hue and the foreground color.
          </p>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Primary Ink'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='primaryInk'
            >
              <div class='part'><@fields.primaryInk /></div>
            </Field>
            <Field
              @label='Secondary Ink'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='secondaryInk'
            >
              <div class='part'><@fields.secondaryInk /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Accent Ink'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='accentInk'
            >
              <div class='part'><@fields.accentInk /></div>
            </Field>
            <Field
              @label='Destructive Ink'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='destructiveInk'
            >
              <div class='part'><@fields.destructiveInk /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Success Ink'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='successInk'
            >
              <div class='part'><@fields.successInk /></div>
            </Field>
            <Field
              @label='Warning Ink'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='warningInk'
            >
              <div class='part'><@fields.warningInk /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Info Ink'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='infoInk'
            >
              <div class='part'><@fields.infoInk /></div>
            </Field>
            <Field
              @label='Attention Ink'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='attentionInk'
            >
              <div class='part'><@fields.attentionInk /></div>
            </Field>
          </div>
        </FormSection>

        <FormSection @title='Chart Colors' class='theme-var-edit-section'>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Chart 1'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='chart1'
            >
              <div class='part'><@fields.chart1 /></div>
            </Field>
            <Field
              @label='Chart 2'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='chart2'
            >
              <div class='part'><@fields.chart2 /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Chart 3'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='chart3'
            >
              <div class='part'><@fields.chart3 /></div>
            </Field>
            <Field
              @label='Chart 4'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='chart4'
            >
              <div class='part'><@fields.chart4 /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Chart 5'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='chart5'
            >
              <div class='part'><@fields.chart5 /></div>
            </Field>
            <Field
              @label='Chart 6'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='chart6'
            >
              <div class='part'><@fields.chart6 /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Chart 7'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='chart7'
            >
              <div class='part'><@fields.chart7 /></div>
            </Field>
          </div>
        </FormSection>

        <FormSection @title='Sidebar' class='theme-var-edit-section'>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Sidebar'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='sidebar'
            >
              <div class='part'><@fields.sidebar /></div>
            </Field>
            <Field
              @label='Sidebar Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='sidebarForeground'
            >
              <div class='part'><@fields.sidebarForeground /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Sidebar Primary'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='sidebarPrimary'
            >
              <div class='part'><@fields.sidebarPrimary /></div>
            </Field>
            <Field
              @label='Sidebar Primary Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='sidebarPrimaryForeground'
            >
              <div class='part'><@fields.sidebarPrimaryForeground /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Sidebar Accent'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='sidebarAccent'
            >
              <div class='part'><@fields.sidebarAccent /></div>
            </Field>
            <Field
              @label='Sidebar Accent Foreground'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='sidebarAccentForeground'
            >
              <div class='part'><@fields.sidebarAccentForeground /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Sidebar Border'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='sidebarBorder'
            >
              <div class='part'><@fields.sidebarBorder /></div>
            </Field>
            <Field
              @label='Sidebar Ring'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='sidebarRing'
            >
              <div class='part'><@fields.sidebarRing /></div>
            </Field>
          </div>
        </FormSection>

        <FormSection @title='Geometry' class='theme-var-edit-section'>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Border Radius'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='radius'
            >
              <div class='part'><@fields.radius /></div>
            </Field>
            <Field
              @label='Spacing'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='spacing'
            >
              <div class='part'><@fields.spacing /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Base Font Size'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='themeFontSize'
            >
              <div class='part'><@fields.themeFontSize /></div>
            </Field>
            <Field
              @label='Typescale'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='themeScale'
            >
              <div class='part'><@fields.themeScale /></div>
            </Field>
          </div>
          {{#if this.typescaleSteps.length}}
            <div class='theme-var-typescale-preview'>
              {{#each this.typescaleSteps as |step|}}
                <div class='theme-var-typescale-step'>
                  <span
                    class='theme-var-typescale-sample'
                    style={{step.style}}
                  >Aa</span>
                  <span class='theme-var-typescale-label'>{{step.label}}</span>
                  <span
                    class='theme-var-typescale-size'
                  >{{step.remLabel}}</span>
                  <span class='theme-var-typescale-size'>{{step.pxLabel}}</span>
                </div>
              {{/each}}
            </div>
          {{/if}}
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Letter Spacing'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='trackingNormal'
            >
              <div class='part'><@fields.trackingNormal /></div>
            </Field>
            <Field
              @label='Control Height'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='controlHeight'
            >
              <div class='part'><@fields.controlHeight /></div>
            </Field>
          </div>
        </FormSection>

        <FormSection @title='Box Shadows' class='theme-var-edit-section'>
          {{#if this.shadows.length}}
            <div class='theme-var-shadow-previews'>
              {{#each this.shadows as |s|}}
                <div class='theme-var-shadow-preview'>
                  <div
                    class='theme-var-shadow-swatch'
                    style={{this.shadowStyle s.value}}
                  ></div>
                  <span class='theme-var-shadow-label'>{{s.label}}</span>
                </div>
              {{/each}}
            </div>
          {{/if}}
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='2xs'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadow2xs'
            >
              <div class='part'><@fields.shadow2xs /></div>
            </Field>
            <Field
              @label='xs'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadowXs'
            >
              <div class='part'><@fields.shadowXs /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='sm'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadowSm'
            >
              <div class='part'><@fields.shadowSm /></div>
            </Field>
            <Field
              @label='Base'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadow'
            >
              <div class='part'><@fields.shadow /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='md'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadowMd'
            >
              <div class='part'><@fields.shadowMd /></div>
            </Field>
            <Field
              @label='lg'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadowLg'
            >
              <div class='part'><@fields.shadowLg /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='xl'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadowXl'
            >
              <div class='part'><@fields.shadowXl /></div>
            </Field>
            <Field
              @label='2xl'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadow2xl'
            >
              <div class='part'><@fields.shadow2xl /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Shadow inset'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadowInset'
            >
              <div class='part'><@fields.shadowInset /></div>
            </Field>
          </div>
          <h5 class='theme-var-edit-subheading'>Imported shadow primitives</h5>
          <p class='theme-var-edit-hint'>
            Kept so a tweakcn export round-trips. The shadow scale above is not
            derived from them, so editing these has no effect on rendered
            shadows.
          </p>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='X Offset'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadowX'
            >
              <div class='part'><@fields.shadowX /></div>
            </Field>
            <Field
              @label='Y Offset'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadowY'
            >
              <div class='part'><@fields.shadowY /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Blur'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadowBlur'
            >
              <div class='part'><@fields.shadowBlur /></div>
            </Field>
            <Field
              @label='Spread'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadowSpread'
            >
              <div class='part'><@fields.shadowSpread /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Opacity'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadowOpacity'
            >
              <div class='part'><@fields.shadowOpacity /></div>
            </Field>
            <Field
              @label='Color'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='shadowColor'
            >
              <div class='part'><@fields.shadowColor /></div>
            </Field>
          </div>
        </FormSection>

        <FormSection @title='Fonts' class='theme-var-edit-section'>
          <p class='theme-var-edit-hint'>
            Custom font family links must be added to the
            <strong>CSS Imports</strong>
            section (e.g. a Google Fonts url) below before they will render
            correctly.
          </p>
          <FontPreviews @fontStack={{this.fontStack}} />
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Sans-serif'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='fontSans'
            >
              <div class='part'><@fields.fontSans /></div>
            </Field>
            <Field
              @label='Serif'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='fontSerif'
            >
              <div class='part'><@fields.fontSerif /></div>
            </Field>
          </div>
          <div class='theme-var-edit-row theme-var-edit-row--2col'>
            <Field
              @label='Monospace'
              @labelTag='span'
              @reserveMessage={{false}}
              data-test-field='fontMono'
            >
              <div class='part'><@fields.fontMono /></div>
            </Field>
          </div>
        </FormSection>
      </div>
      <style scoped>
        .theme-var-edit {
          display: flex;
          flex-direction: column;
          gap: var(--boxel-sp-lg);
        }
        .theme-var-edit-section {
          --pretui-section-gap: var(--boxel-sp-sm);
          /* a fieldset's gap doesn't reach its legend */
          padding-block-start: var(--boxel-sp-sm);
        }
        .part {
          justify-self: stretch;
        }
        .theme-var-edit-subheading {
          margin: var(--boxel-sp-sm) 0 0;
          font-size: var(--boxel-font-size-xs);
          font-weight: 600;
          color: var(--muted-foreground, var(--boxel-400));
          text-transform: uppercase;
          letter-spacing: 0.04em;
        }
        .theme-var-edit-row {
          display: flex;
          flex-direction: column;
          gap: var(--boxel-sp-sm);
        }
        .theme-var-edit-row--2col {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: var(--boxel-sp-sm);
        }
        .theme-var-edit-hint {
          margin: 0;
          font-size: var(--boxel-font-size-sm);
          color: var(--muted-foreground, var(--boxel-400));
        }
        .theme-var-typescale-preview {
          display: flex;
          align-items: flex-end;
          gap: var(--boxel-sp);
          padding: var(--boxel-sp-sm) var(--boxel-sp);
          background: var(--muted, var(--boxel-100));
          border-radius: var(--boxel-border-radius-sm);
          overflow-x: auto;
        }
        .theme-var-typescale-step {
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: var(--boxel-sp-4xs);
          flex-shrink: 0;
        }
        .theme-var-typescale-sample {
          color: var(--foreground, var(--boxel-dark));
          line-height: 1;
        }
        .theme-var-typescale-label {
          font-size: var(--boxel-font-size-xs);
          font-weight: 600;
          color: var(--muted-foreground, var(--boxel-400));
          text-transform: uppercase;
          letter-spacing: 0.04em;
        }
        .theme-var-typescale-size {
          font-size: var(--boxel-font-size-xs);
          color: var(--muted-foreground, var(--boxel-400));
          font-variant-numeric: tabular-nums;
        }
        .theme-var-shadow-previews {
          display: flex;
          flex-wrap: wrap;
          gap: var(--boxel-sp-lg) var(--boxel-sp);
          padding: var(--boxel-sp) var(--boxel-sp-sm);
          background: var(--muted, var(--boxel-100));
          border-radius: var(--boxel-border-radius-sm);
        }
        .theme-var-shadow-preview {
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: var(--boxel-sp-xs);
        }
        .theme-var-shadow-swatch {
          width: 2.5rem;
          height: 2.5rem;
          background: var(--card, var(--boxel-light));
          border-radius: var(--boxel-border-radius-sm);
        }
        .theme-var-shadow-label {
          font-size: var(--boxel-font-size-xs);
          font-weight: 600;
          color: var(--muted-foreground, var(--boxel-400));
          text-transform: uppercase;
          letter-spacing: 0.04em;
        }
      </style>
    </template>
  };

  static embedded: BaseDefComponent = Embedded;

  // CS-10787: emit a bulleted list of populated CSS variables — each entry
  // is the CSS variable name paired with its value in inline code. Empty
  // slots are skipped.
  static markdown = class Markdown extends Component<typeof ThemeVarField> {
    get text() {
      let model = this.args.model;
      if (!model) {
        return '';
      }
      let entries = model.cssVariableFields ?? [];
      if (!entries.length) {
        return '';
      }
      let rows: string[] = [];
      for (let { name, value } of entries) {
        if (!value) continue;
        rows.push(`- ${markdownEscape(name ?? '')}: \`${value}\``);
      }
      return rows.join('\n');
    }
    <template>{{this.text}}</template>
  };
}
