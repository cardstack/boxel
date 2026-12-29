import { on } from '@ember/modifier';
import {
  entriesToCssRuleMap,
  markdownEscape,
  type CssRuleMap,
} from '@cardstack/boxel-ui/helpers';
import { not } from '@cardstack/pretui/helpers';
import { Button } from '@cardstack/pretui/components/button';
import { Field } from '@cardstack/pretui/components/field';
import { FormSection } from '@cardstack/pretui/components/form-section';
import { IconButton } from '@cardstack/pretui/components/icon-button';
import { Input } from '@cardstack/pretui/components/input';

import { chooseFile, identifyCard } from '@cardstack/runtime-common';
import XIcon from '@cardstack/boxel-icons/x';

import {
  field,
  contains,
  getFields,
  Component,
  FieldDef,
  ImageDef,
  StringField,
  getFieldDescription,
} from './card-api';
import { buildCssVariableName } from '@cardstack/boxel-ui/helpers';
import { ignoredByPasswordManagers } from './components/password-managers';
import { markdownLink } from './markdown-helpers';
import type {
  CssVariableField,
  CssVariableFieldEntry,
} from './structured-theme-variables';
import { fieldLabel } from './helpers/field-label';
import URLField, { isValidUrl } from './url';

class Embedded extends Component<typeof BrandLogo> {
  <template>
    <div class='mark-usage-embedded'>
      <Field @label='Clearance Area' @labelTag='span' @reserveMessage={{false}}>
        <div class='preview-field'>
          <p>Scales in proportion to size of logo used</p>
          <div class='preview-grid border-container'>
            <div class='preview-container'>
              <@fields.primaryMark1
                class='primary-mark clearance-annotation-border'
              />
            </div>
            <div class='preview-container'>
              <@fields.secondaryMark1
                class='secondary-mark clearance-annotation-border'
              />
            </div>
          </div>
        </div>
      </Field>
      {{! minimum size }}
      <Field @label='Minimum Size' @labelTag='span' @reserveMessage={{false}}>
        <div class='preview-field'>
          <p>For screen use</p>
          <div class='preview-flex-container border-container'>
            <div class='preview-container'>
              <span class='annotation'><@fields.primaryMarkMinHeight /></span>
              <@fields.primaryMark1
                class='primary-mark height-annotation-border'
              />
            </div>
            <div class='preview-container'>
              <span class='annotation'>
                <@fields.secondaryMarkMinHeight />
              </span>
              <@fields.secondaryMark1
                class='secondary-mark height-annotation-border'
              />
            </div>
          </div>
        </div>
      </Field>
      {{! primary mark }}
      <div class='preview-grid mark-pair'>
        <Field
          @label='Primary Mark 1'
          @labelTag='span'
          @reserveMessage={{false}}
        >
          <div class='preview-field'>
            {{#let
              (getFieldDescription @model 'primaryMark1')
              as |description|
            }}
              <p>{{description}}</p>
            {{/let}}
            <div class='preview-container border-container'>
              <@fields.primaryMark1 class='primary-mark' />
            </div>
          </div>
        </Field>
        <Field
          @label='Primary Mark 2'
          @labelTag='span'
          @reserveMessage={{false}}
        >
          <div class='preview-field'>
            {{#let
              (getFieldDescription @model 'primaryMark2')
              as |description|
            }}
              <p>{{description}}</p>
            {{/let}}
            <div class='preview-container border-container dark-container'>
              <@fields.primaryMark2 class='primary-mark' />
            </div>
          </div>
        </Field>
      </div>
      {{! secondary mark }}
      <div class='preview-grid mark-pair'>
        <Field
          @label='Secondary Mark 1'
          @labelTag='span'
          @reserveMessage={{false}}
        >
          <div class='preview-field'>
            {{#let
              (getFieldDescription @model 'secondaryMark1')
              as |description|
            }}
              <p>{{description}}</p>
            {{/let}}
            <div class='preview-container border-container'>
              <@fields.secondaryMark1 class='secondary-mark' />
            </div>
          </div>
        </Field>
        <Field
          @label='Secondary Mark 2'
          @labelTag='span'
          @reserveMessage={{false}}
        >
          <div class='preview-field'>
            {{#let
              (getFieldDescription @model 'secondaryMark2')
              as |description|
            }}
              <p>{{description}}</p>
            {{/let}}
            <div class='preview-container border-container dark-container'>
              <@fields.secondaryMark2 class='secondary-mark' />
            </div>
          </div>
        </Field>
      </div>
      {{! greyscale versions }}
      <Field
        @label='Greyscale versions'
        @labelTag='span'
        @reserveMessage={{false}}
      >
        <div class='preview-field'>
          <p>When full color option is not available, for display on light &
            dark backgrounds</p>
          <div class='preview-grid border-container border-group'>
            <div class='preview-container greyscale-group'>
              {{#if @model.primaryMarkGreyscale1}}
                <@fields.primaryMarkGreyscale1 class='primary-mark' />
              {{else}}
                <@fields.primaryMark1 class='primary-mark grayscale' />
              {{/if}}
              {{#if @model.secondaryMarkGreyscale1}}
                <@fields.secondaryMarkGreyscale1 class='secondary-mark' />
              {{else if @model.secondaryMark1}}
                <@fields.secondaryMark1 class='secondary-mark grayscale' />
              {{/if}}
            </div>
            <div class='preview-container greyscale-group dark-container'>
              {{#if @model.primaryMarkGreyscale2}}
                <@fields.primaryMarkGreyscale2 class='primary-mark' />
              {{else}}
                <@fields.primaryMark2 class='primary-mark grayscale' />
              {{/if}}
              {{#if @model.secondaryMarkGreyscale2}}
                <@fields.secondaryMarkGreyscale2 class='secondary-mark' />
              {{else if @model.secondaryMark2}}
                <@fields.secondaryMark2 class='secondary-mark grayscale' />
              {{/if}}
            </div>
          </div>
        </div>
      </Field>
      {{! social media icon }}
      <Field
        @label='Social media/profile icon'
        @labelTag='span'
        @reserveMessage={{false}}
      >
        <div class='preview-field'>
          {{#let
            (getFieldDescription @model 'socialMediaProfileIcon')
            as |description|
          }}
            <p>{{description}}</p>
          {{/let}}
          <div class='preview-grid border-container border-group'>
            <div class='preview-container'>
              <div class='icon-preview-container'>
                <@fields.socialMediaProfileIcon class='profile-icon' />
              </div>
            </div>
            <div class='preview-container'>
              <div class='icon-preview-container'>
                <@fields.socialMediaProfileIcon class='profile-icon' />
              </div>
              <span class='media-handle'>@username</span>
            </div>
          </div>
        </div>
      </Field>
    </div>

    <style scoped>
      p {
        margin-block: 0;
      }
      .mark-usage-embedded {
        display: grid;
        --annotation: rgba(255 0 0 / 0.15);
        --annotation-foreground: rgb(255 0 0);
        --container-border: 1px solid var(--border, var(--boxel-400));
        gap: var(--boxel-sp-xl);
      }
      .preview-field {
        justify-self: stretch;
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
      }
      .preview-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
      }
      .mark-pair {
        gap: var(--boxel-sp);
      }
      .preview-flex-container {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-around;
      }
      .preview-flex-container > .preview-container {
        flex-wrap: nowrap;
      }
      .border-container {
        background-color: var(--boxel-light);
        color: var(--boxel-dark);
        border: var(--container-border);
        border-radius: var(--boxel-border-radius);
        overflow: hidden;
      }
      .border-group > * + * {
        border-left: var(--container-border);
      }
      .preview-container {
        min-height: 11.25rem; /* 180px */
        max-width: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-wrap: wrap;
        gap: var(--boxel-sp-xs);
        background-color: var(--boxel-light);
        color: var(--boxel-dark);
        overflow: hidden;
      }
      .dark-container {
        background-color: var(--boxel-dark);
        color: var(--boxel-light);
      }
      .greyscale-group {
        justify-content: space-evenly;
        gap: var(--boxel-sp-6xs);
      }
      .clearance-annotation-border {
        border-color: var(--annotation);
        border-style: solid;
        border-width: var(--mark-clearance, 0px);
        box-sizing: content-box;
      }
      .annotation {
        color: var(--annotation-foreground);
        font-weight: 700;
        white-space: nowrap;
      }
      .height-annotation-border {
        padding-left: var(--boxel-sp-xs);
        border-left: 4px solid var(--annotation);
      }
      .primary-mark {
        --logo-min-height: var(--brand-primary-mark-min-height);
        --mark-clearance: calc(
          var(--brand-primary-mark-clearance-ratio) *
            var(--brand-primary-mark-min-height)
        );
      }
      .secondary-mark {
        --logo-min-height: var(--brand-secondary-mark-min-height);
        --mark-clearance: calc(
          var(--brand-secondary-mark-clearance-ratio) *
            var(--brand-secondary-mark-min-height)
        );
      }
      .profile-icon {
        --logo-min-height: var(--boxel-icon-lg);
        aspect-ratio: 1;
      }
      .grayscale {
        filter: grayscale(1);
      }
      .icon-preview-container {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: var(--container-border);
        border-radius: var(--boxel-border-radius-sm);
        overflow: hidden;
      }
      .media-handle {
        font-weight: 600;
      }
    </style>
  </template>
}

// Each name contains the label BrandLogoEdit shows above the input, plus its
// section, since both sections use the same labels.
const markLabels: Record<string, string> = {
  primaryMark1: 'Primary Mark, Light Background',
  primaryMark2: 'Primary Mark, Dark Background',
  primaryMarkGreyscale1: 'Primary Mark, Greyscale — Light',
  primaryMarkGreyscale2: 'Primary Mark, Greyscale — Dark',
  secondaryMark1: 'Secondary Mark, Light Background',
  secondaryMark2: 'Secondary Mark, Dark Background',
  secondaryMarkGreyscale1: 'Secondary Mark, Greyscale — Light',
  secondaryMarkGreyscale2: 'Secondary Mark, Greyscale — Dark',
};

class MarkFieldEdit extends Component<typeof MarkField> {
  get validationState() {
    if (!this.args.model) {
      // do not error before any input
      return;
    }
    return isValidUrl(this.args.model) ? 'valid' : 'invalid';
  }

  get isInvalid() {
    return this.validationState === 'invalid';
  }

  // The input names itself after its field: a form may label the field with
  // an element that names no control.
  get label() {
    let { fieldName } = this.args;
    return (
      (fieldName && markLabels[fieldName]) || fieldLabel(fieldName, 'Mark URL')
    );
  }

  uploadImage = async () => {
    let imageRef = identifyCard(ImageDef);
    let file = await chooseFile(
      imageRef ? { fileType: imageRef, fileTypeName: 'Image' } : undefined,
    );
    if (file?.url) {
      this.args.set(file.url);
    }
  };

  clearImage = (event: Event) => {
    // this button goes away with the URL, so focus moves to the input
    (event.currentTarget as HTMLElement).parentElement
      ?.querySelector<HTMLElement>('[data-mark-url-input]')
      ?.focus();
    this.args.set(null);
  };

  <template>
    <div class='mark-field-edit'>
      {{! Input's attributes land on its <input>, so this wrapper is the row's
          flex item }}
      <div class='mark-field-input'>
        <Input
          @type='url'
          @value={{if @model @model ''}}
          @onInput={{@set}}
          @disabled={{not @canEdit}}
          @invalid={{this.isInvalid}}
          aria-label={{this.label}}
          {{ignoredByPasswordManagers}}
          data-mark-url-input
          data-test-mark-url-input
        />
      </div>
      {{#if @model}}
        {{#if @canEdit}}
          <IconButton
            @label='Clear image'
            @icon={{XIcon}}
            @appearance='plain'
            @size='s'
            data-test-mark-clear
            {{on 'click' this.clearImage}}
          />
        {{/if}}
      {{else if @canEdit}}
        <span class='mark-field-or'>or</span>
        <Button
          @tone='neutral'
          @appearance='outlined'
          @size='s'
          data-test-mark-select-image
          {{on 'click' this.uploadImage}}
        >
          Select image
        </Button>
      {{/if}}
    </div>
    <style scoped>
      .mark-field-edit {
        /* the app's full control size, beside the edit form's other inputs */
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
        display: flex;
        flex-direction: row;
        align-items: center;
        gap: var(--boxel-sp-xs);
      }
      .mark-field-input {
        flex: 1;
        min-width: 0;
      }
      .mark-field-or {
        flex-shrink: 0;
        font-size: var(--boxel-font-size-xs);
        color: var(--muted-foreground);
      }
    </style>
  </template>
}

export class MarkField extends URLField {
  static displayName = 'Mark URL';
  static edit = MarkFieldEdit;

  static embedded = class Embedded extends Component<typeof MarkField> {
    <template>
      <img
        class='mark-image'
        src={{@model}}
        {{! @glint-ignore }}
        ...attributes
      />
      <style scoped>
        @layer {
          .mark-image {
            width: auto;
            height: var(--logo-min-height, 2.5rem);
          }
        }
      </style>
    </template>
  };

  // CS-10787: render the mark as a markdown image — the URL is the asset,
  // and the alt text is empty (callers set alt via context).
  static markdown = class Markdown extends Component<typeof MarkField> {
    get text() {
      let url = this.args.model;
      if (!url) {
        return '';
      }
      let encoded: string;
      try {
        encoded = encodeURI(url);
      } catch {
        encoded = url;
      }
      encoded = encoded.replace(/\(/g, '%28').replace(/\)/g, '%29');
      return `![](${encoded})`;
    }
    <template>{{this.text}}</template>
  };
}

class BrandLogoEdit extends Component<typeof BrandLogo> {
  <template>
    <div class='brand-logo-edit'>

      <FormSection @title='Primary Mark' class='brand-logo-edit-section'>
        <div class='brand-logo-edit-row brand-logo-edit-row--2col'>
          <Field
            @label='Min Height'
            @labelTag='span'
            @reserveMessage={{false}}
            data-test-field='primaryMarkMinHeight'
          >
            <div class='part'><@fields.primaryMarkMinHeight /></div>
          </Field>
          <Field
            @label='Clearance Ratio'
            @labelTag='span'
            @reserveMessage={{false}}
            data-test-field='primaryMarkClearanceRatio'
          >
            <div class='part'><@fields.primaryMarkClearanceRatio /></div>
          </Field>
        </div>
        <div class='brand-logo-edit-row brand-logo-edit-row--2col'>
          <Field
            @label='Light Background'
            @labelTag='span'
            @reserveMessage={{false}}
            data-test-field='primaryMark1'
          >
            <div class='part'><@fields.primaryMark1 /></div>
          </Field>
          <Field
            @label='Dark Background'
            @labelTag='span'
            @reserveMessage={{false}}
            data-test-field='primaryMark2'
          >
            <div class='part'><@fields.primaryMark2 /></div>
          </Field>
        </div>
        <div class='brand-logo-edit-row brand-logo-edit-row--2col'>
          <Field
            @label='Greyscale — Light'
            @labelTag='span'
            @reserveMessage={{false}}
            data-test-field='primaryMarkGreyscale1'
          >
            <div class='part'><@fields.primaryMarkGreyscale1 /></div>
          </Field>
          <Field
            @label='Greyscale — Dark'
            @labelTag='span'
            @reserveMessage={{false}}
            data-test-field='primaryMarkGreyscale2'
          >
            <div class='part'><@fields.primaryMarkGreyscale2 /></div>
          </Field>
        </div>
      </FormSection>

      <FormSection @title='Secondary Mark' class='brand-logo-edit-section'>
        <div class='brand-logo-edit-row brand-logo-edit-row--2col'>
          <Field
            @label='Min Height'
            @labelTag='span'
            @reserveMessage={{false}}
            data-test-field='secondaryMarkMinHeight'
          >
            <div class='part'><@fields.secondaryMarkMinHeight /></div>
          </Field>
          <Field
            @label='Clearance Ratio'
            @labelTag='span'
            @reserveMessage={{false}}
            data-test-field='secondaryMarkClearanceRatio'
          >
            <div class='part'><@fields.secondaryMarkClearanceRatio /></div>
          </Field>
        </div>
        <div class='brand-logo-edit-row brand-logo-edit-row--2col'>
          <Field
            @label='Light Background'
            @labelTag='span'
            @reserveMessage={{false}}
            data-test-field='secondaryMark1'
          >
            <div class='part'><@fields.secondaryMark1 /></div>
          </Field>
          <Field
            @label='Dark Background'
            @labelTag='span'
            @reserveMessage={{false}}
            data-test-field='secondaryMark2'
          >
            <div class='part'><@fields.secondaryMark2 /></div>
          </Field>
        </div>
        <div class='brand-logo-edit-row brand-logo-edit-row--2col'>
          <Field
            @label='Greyscale — Light'
            @labelTag='span'
            @reserveMessage={{false}}
            data-test-field='secondaryMarkGreyscale1'
          >
            <div class='part'><@fields.secondaryMarkGreyscale1 /></div>
          </Field>
          <Field
            @label='Greyscale — Dark'
            @labelTag='span'
            @reserveMessage={{false}}
            data-test-field='secondaryMarkGreyscale2'
          >
            <div class='part'><@fields.secondaryMarkGreyscale2 /></div>
          </Field>
        </div>
      </FormSection>

      <FormSection @title='Social Media Icon' class='brand-logo-edit-section'>
        <Field
          @label='Profile Icon'
          @labelTag='span'
          @reserveMessage={{false}}
          data-test-field='socialMediaProfileIcon'
        >
          <div class='part'><@fields.socialMediaProfileIcon /></div>
        </Field>
      </FormSection>

    </div>
    <style scoped>
      .brand-logo-edit {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-lg);
      }
      .brand-logo-edit-section {
        --pretui-section-gap: var(--boxel-sp-sm);
        /* a fieldset's gap doesn't reach its legend */
        padding-block-start: var(--boxel-sp-sm);
      }
      .brand-logo-edit-row {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-sm);
      }
      .brand-logo-edit-row--2col {
        display: grid;
        /* one column once an input would have no room beside its button */
        grid-template-columns: repeat(auto-fit, minmax(min(16rem, 100%), 1fr));
        gap: var(--boxel-sp-sm);
      }
      .part {
        justify-self: stretch;
      }
    </style>
  </template>
}

export default class BrandLogo extends FieldDef {
  static displayName = 'Mark Usage';

  // Mark Usage
  // primary mark
  @field primaryMarkClearanceRatio = contains(StringField);
  @field primaryMarkMinHeight = contains(StringField);
  @field primaryMark1 = contains(MarkField, {
    description: 'For use on light background',
  });
  @field primaryMark2 = contains(MarkField, {
    description: 'For use on dark background',
  });
  @field primaryMarkGreyscale1 = contains(MarkField, {
    description: 'Greyscale version for use on light background',
  });
  @field primaryMarkGreyscale2 = contains(MarkField, {
    description: 'Greyscale version for use on dark background',
  });

  // secondary mark
  @field secondaryMarkClearanceRatio = contains(StringField);
  @field secondaryMarkMinHeight = contains(StringField);
  @field secondaryMark1 = contains(MarkField, {
    description: 'For use on light background',
  });
  @field secondaryMark2 = contains(MarkField, {
    description: 'For use on dark background',
  });
  @field secondaryMarkGreyscale1 = contains(MarkField, {
    description: 'Greyscale version for use on light background',
  });
  @field secondaryMarkGreyscale2 = contains(MarkField, {
    description: 'Greyscale version for use on dark background',
  });

  // social media mark
  @field socialMediaProfileIcon = contains(MarkField, {
    description:
      'For social media purposes or any small format usage requiring 1:1 aspect ratio',
  });

  get cssVariableFields(): CssVariableFieldEntry[] | undefined {
    let fields = getFields(this);
    if (!fields) {
      return;
    }

    let fieldNames = Object.keys(fields);
    if (!fieldNames?.length) {
      return;
    }

    let cssVariableFields: CssVariableFieldEntry[] = [];
    for (let fieldName of fieldNames) {
      let cssVariableName = buildCssVariableName(fieldName, {
        prefix: 'brand',
      });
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

  get cssRuleMap(): CssRuleMap | undefined {
    if (!entriesToCssRuleMap) {
      return;
    }
    return entriesToCssRuleMap(this.cssVariableFields);
  }

  static edit = BrandLogoEdit;
  static embedded = Embedded;

  // CS-10787: emit a bulleted list of the logo URLs that are actually
  // populated. Skips empty slots so the output stays compact.
  static markdown = class Markdown extends Component<typeof BrandLogo> {
    get text() {
      let model = this.args.model;
      if (!model) {
        return '';
      }
      let rows: { label: string; url: string }[] = [];
      let pairs: { key: keyof typeof model; label: string }[] = [
        { key: 'primaryMark1', label: 'Primary mark (light)' },
        { key: 'primaryMark2', label: 'Primary mark (dark)' },
        {
          key: 'primaryMarkGreyscale1',
          label: 'Primary mark greyscale (light)',
        },
        {
          key: 'primaryMarkGreyscale2',
          label: 'Primary mark greyscale (dark)',
        },
        { key: 'secondaryMark1', label: 'Secondary mark (light)' },
        { key: 'secondaryMark2', label: 'Secondary mark (dark)' },
        {
          key: 'secondaryMarkGreyscale1',
          label: 'Secondary mark greyscale (light)',
        },
        {
          key: 'secondaryMarkGreyscale2',
          label: 'Secondary mark greyscale (dark)',
        },
        { key: 'socialMediaProfileIcon', label: 'Social media icon' },
      ];
      for (let { key, label } of pairs) {
        let url = model[key] as string | undefined;
        if (url) {
          rows.push({ label, url });
        }
      }
      if (!rows.length) {
        return '';
      }
      return rows
        .map(
          ({ label, url }) =>
            `- ${markdownEscape(label)}: ${markdownLink(url, url)}`,
        )
        .join('\n');
    }
    <template>{{this.text}}</template>
  };
}
