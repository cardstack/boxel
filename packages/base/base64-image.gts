import StringField from './string';
import NumberField from './number';
import {
  FieldDef,
  field,
  contains,
  Component,
  primitive,
  useIndexBasedKey,
} from './card-api';
import { markdownEscape } from '@cardstack/boxel-ui/helpers';
import { tracked } from '@glimmer/tracking';
import { hash } from '@ember/helper';
import { on } from '@ember/modifier';
import { htmlSafe } from '@ember/template';
import { not } from '@cardstack/pretui/helpers';
import { Alert } from '@cardstack/pretui/components/alert';
import { EmptyState } from '@cardstack/pretui/components/empty-state';
import { Field } from '@cardstack/pretui/components/field';
import { FileTrigger } from '@cardstack/pretui/components/file-trigger';
import { IconButton } from '@cardstack/pretui/components/icon-button';
import { Select } from '@cardstack/pretui/components/select';
import type { SelectOption } from '@cardstack/pretui/components/select';
import PhotoIcon from '@cardstack/boxel-icons/photo';
import TrashIcon from '@cardstack/boxel-icons/trash-2';
import { fieldSerializer } from '@cardstack/runtime-common';

import { fieldLabel } from './helpers/field-label';

const atomImgHeight = 200;

class Edit extends Component<typeof Base64ImageField> {
  @tracked error: string | undefined;
  // the read in flight, so a remove or a newer choice can cancel it
  private reader: FileReader | undefined;

  fileChosen = ([file]: File[]) => {
    this.error = undefined;
    this.reader?.abort();
    let reader = new FileReader();
    this.reader = reader;
    reader.onload = () => {
      this.args.model.base64 = reader.result as string;
    };
    reader.onerror = () => {
      this.error = 'Unable to read that file. Choose another image.';
    };
    reader.readAsDataURL(file);
  };

  removeImage = (event: Event) => {
    // this button goes away with the image, so focus moves to the upload button
    (event.currentTarget as HTMLElement).parentElement
      ?.querySelector<HTMLElement>('[data-image-upload] button')
      ?.focus();
    this.reader?.abort();
    this.reader = undefined;
    this.error = undefined;
    this.args.model.base64 = undefined;
  };

  get usesActualSize() {
    return this.args.model.size === 'actual' || this.args.model.size == null;
  }

  get backgroundMaskStyle() {
    let css: string[] = [];
    if (this.args.model.height) {
      css.push(`height: ${this.args.model.height}px;`);
    }
    if (this.args.model.width) {
      css.push(`width: ${this.args.model.width}px`);
    }
    return htmlSafe(css.join(' '));
  }

  get needsHeight() {
    return (
      (this.args.model.size === 'contain' ||
        this.args.model.size === 'cover') &&
      !this.args.model.height
    );
  }

  <template>
    <div class='base64-edit'>
      <Field
        class='image-row'
        @orientation='horizontal'
        @label='Image'
        @labelTag='span'
        @reserveMessage={{false}}
        data-test-field='base64'
      >
        <div class='image-field'>
          {{#if this.error}}
            <Alert @tone='danger' data-test-base64-error>
              {{this.error}}
            </Alert>
          {{/if}}
          {{#if @model.base64}}
            <div class='preview-wrapper'>
              {{#if this.needsHeight}}
                <Alert @tone='warning' data-test-height-warning>
                  This image can’t be shown yet. Enter a height to use the
                  “Contain” or “Cover” size.
                </Alert>
              {{else if this.usesActualSize}}
                <img
                  data-test-actual-img
                  src={{sanitizeBase64 @model.base64}}
                  height={{@model.height}}
                  width={{@model.width}}
                  alt={{@model.altText}}
                />
              {{else}}
                <div
                  class='checkerboard-preview-background'
                  style={{this.backgroundMaskStyle}}
                >
                  <div
                    data-test-contain-cover-img
                    role='img'
                    aria-label={{@model.altText}}
                    class='preview'
                    style={{cssForBase64
                      (hash
                        base64=@model.base64
                        size=@model.size
                        height=@model.height
                        width=@model.width
                      )
                    }}
                  >
                  </div>
                </div>
              {{/if}}
            </div>
          {{else}}
            <EmptyState
              @title='No image'
              @message={{if @canEdit 'Upload an image to show it here.'}}
              @size='s'
              data-test-base64-empty
            />
          {{/if}}
          <div class='image-actions'>
            <FileTrigger
              @accept='image/*'
              @tone='neutral'
              @appearance='outlined'
              @label={{if @model.base64 'Replace image' 'Upload image'}}
              @size='s'
              @disabled={{not @canEdit}}
              @onSelect={{this.fileChosen}}
              data-image-upload
              data-test-base64-field
            />
            {{#if @model.base64}}
              <IconButton
                @label='Remove image'
                @icon={{TrashIcon}}
                @tone='danger'
                @size='s'
                @disabled={{not @canEdit}}
                {{on 'click' this.removeImage}}
                data-test-base64-remove
              />
            {{/if}}
          </div>
        </div>
      </Field>
      <Field
        class='image-row'
        @orientation='horizontal'
        @label='Alt Text'
        @labelTag='span'
        @reserveMessage={{false}}
        data-test-field='altText'
      >
        <@fields.altText />
      </Field>
      <Field
        class='image-row'
        @orientation='horizontal'
        @label='Size'
        @labelTag='span'
        @reserveMessage={{false}}
        data-test-field='size'
      >
        <@fields.size />
      </Field>
      <Field
        class='image-row'
        @orientation='horizontal'
        @label='Height (px)'
        @labelTag='span'
        @reserveMessage={{false}}
        data-test-field='height'
      >
        <@fields.height />
      </Field>
      <Field
        class='image-row'
        @orientation='horizontal'
        @label='Width (px)'
        @labelTag='span'
        @reserveMessage={{false}}
        data-test-field='width'
      >
        <@fields.width />
      </Field>
    </div>

    <style scoped>
      .base64-edit {
        container: base64-edit / inline-size;
        display: grid;
        gap: var(--boxel-sp-lg);
      }
      /* the width at which the default edit template stacks its own labels */
      @container base64-edit (width < 22rem) {
        .image-row {
          --pretui-field-label-offset: 0;
          grid-template-columns: minmax(0, 1fr);
        }
      }
      .image-field {
        display: grid;
        gap: var(--boxel-sp-sm);
      }
      .preview-wrapper {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 100%;
      }
      .image-actions {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
      }
      .preview {
        border-radius: var(--boxel-form-control-border-radius);
        background-repeat: no-repeat;
        background-position: center;
      }
      .checkerboard-preview-background {
        --_b64-checker: color-mix(in oklab, var(--card), var(--foreground) 15%);
        width: 100%;
        border: 1px solid var(--border);
        border-radius: var(--boxel-form-control-border-radius);
        background-color: var(--card);
        background-size: 24px 24px;
        background-position:
          12px 12px,
          -12px 0,
          0 0,
          0 12px;
        background-image:
          linear-gradient(45deg, var(--_b64-checker) 25%, transparent 25%),
          linear-gradient(-45deg, var(--_b64-checker) 25%, transparent 25%),
          linear-gradient(45deg, transparent 75%, var(--_b64-checker) 75%),
          linear-gradient(-45deg, transparent 75%, var(--_b64-checker) 75%);
      }
    </style>
  </template>
}

const IMAGE_SIZE_OPTIONS: SelectOption[] = [
  { value: 'actual', label: 'Actual' },
  { value: 'contain', label: 'Contain' },
  { value: 'cover', label: 'Cover' },
];

export class ImageSizeField extends FieldDef {
  static displayName = 'Image Size';
  static [primitive]: 'actual' | 'contain' | 'cover';
  static [fieldSerializer] = 'image-size';
  static [useIndexBasedKey]: never;
  static embedded = class Embedded extends Component<typeof this> {
    <template>{{@model}}</template>
  };
  static edit = class Edit extends Component<typeof this> {
    // The picker names itself after the field, in the words its label shows:
    // a form may label the field with an element that names no control.
    get label() {
      return fieldLabel(this.args.fieldName, 'Image Size');
    }

    setSize = (value: string) => {
      this.args.set(value as 'actual' | 'contain' | 'cover');
    };

    <template>
      {{! An unset size renders at the image's actual size, so the placeholder
          reads as that choice. }}
      <Select
        @options={{IMAGE_SIZE_OPTIONS}}
        @value={{if @model @model ''}}
        @placeholder='Actual'
        @label={{this.label}}
        @disabled={{not @canEdit}}
        @onValueChange={{this.setSize}}
        class='image-size-edit'
        data-test-image-size={{@fieldName}}
      />
      <style scoped>
        /* the app's full control size, beside the edit form's other inputs */
        .image-size-edit {
          --pretui-field-h: var(--boxel-form-control-height);
          --pretui-field-font-size: var(--boxel-font-size-sm);
        }
      </style>
    </template>
  };
  static atom = class Atom extends Component<typeof this> {
    <template>{{@model}}</template>
  };
}

function getConstrainedImageSize(maxHeight: number) {
  return class ConstrainedSize extends Component<typeof Base64ImageField> {
    get height() {
      return Math.min(maxHeight, this.args.model.height || 0) || maxHeight;
    }
    <template>
      {{#if @model.base64}}
        <div
          data-test-contain-cover-img
          role='img'
          aria-label={{@model.altText}}
          class='preview'
          style={{cssForBase64
            (hash base64=@model.base64 size='contain' height=this.height)
          }}
        >
        </div>
      {{/if}}
      <style scoped>
        .preview {
          background-repeat: no-repeat;
          background-position: center;
        }
      </style>
    </template>
  };
}

export default class Base64ImageField extends FieldDef {
  static displayName = 'Base64 Image Card';
  static icon = PhotoIcon;
  @field altText = contains(StringField);
  @field size = contains(ImageSizeField);
  @field height = contains(NumberField);
  @field width = contains(NumberField);
  @field base64 = contains(StringField);

  static edit = Edit;
  static atom = getConstrainedImageSize(atomImgHeight);
  static isolated = class Isolated extends Component<typeof this> {
    get usesActualSize() {
      return this.args.model.size === 'actual' || this.args.model.size == null;
    }
    <template>
      {{#if @model.base64}}
        {{#if this.usesActualSize}}
          <img
            data-test-actual-img
            src={{sanitizeBase64 @model.base64}}
            height={{@model.height}}
            width={{@model.width}}
            alt={{@model.altText}}
          />
        {{else}}
          <div
            data-test-contain-cover-img
            role='img'
            aria-label={{@model.altText}}
            class='preview'
            style={{cssForBase64
              (hash
                base64=@model.base64
                size=@model.size
                height=@model.height
                width=@model.width
              )
            }}
          >
          </div>
        {{/if}}
      {{/if}}
      <style scoped>
        .preview {
          background-repeat: no-repeat;
          background-position: center;
        }
      </style>
    </template>
  };
  static embedded = Base64ImageField.isolated;

  // CS-10786: never emit the raw base64 payload — it bloats the document
  // and is useless to downstream consumers. Emit a placeholder that names
  // the alt text if available, mirroring MaybeBase64Field's behavior.
  static markdown = class Markdown extends Component<typeof Base64ImageField> {
    get text() {
      if (!this.args.model?.base64) {
        return '';
      }
      let alt = this.args.model?.altText;
      if (alt) {
        return `[binary image: ${markdownEscape(alt)}]`;
      }
      return '[binary image]';
    }
    <template>{{this.text}}</template>
  };
}

// from "ember-css-url"
function sanitizeBase64(base64: string) {
  // sanitize the base64 by making sure there are no unencoded double quotes
  let encodedURL = base64.replace(/"/g, '%22');
  let match = /^([^:]+):/.exec(encodedURL);
  let proto = match?.[1].toLowerCase();
  // also make sure "data:" protocol is used (prevents "javascript://" from older browsers)
  if (proto !== 'data') {
    throw new Error(`disallowed protocol in css url: ${base64}`);
  }
  return encodedURL;
}

function cssForBase64({
  base64,
  size,
  height,
  width,
}: {
  base64: string | undefined;
  size: 'actual' | 'contain' | 'cover' | undefined;
  height?: number;
  width?: number;
}) {
  if (!base64) {
    return undefined;
  }

  let css: string[] = [];
  base64 = sanitizeBase64(base64);
  css.push(`background-image: url("${base64}");`);
  if (size && ['contain', 'cover'].includes(size)) {
    css.push(`background-size: ${size};`);
  }
  if (height) {
    css.push(`height: ${height}px;`);
  }
  if (width) {
    css.push(`width: ${width}px`);
  }
  return htmlSafe(css.join(' '));
}
