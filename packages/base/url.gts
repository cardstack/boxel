import GlimmerComponent from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { on } from '@ember/modifier';
import { StringField, Component, field, CardDef, contains } from './card-api';
import { Field } from '@cardstack/pretui/components/field';
import { Input } from '@cardstack/pretui/components/input';
import { not } from '@cardstack/pretui/helpers';
import { markdownEscape } from '@cardstack/boxel-ui/helpers';
import { ignoredByPasswordManagers } from './components/password-managers';

import ExternalLink from '@cardstack/boxel-icons/external-link';
import { markdownLink } from './markdown-helpers';

export default class UrlField extends StringField {
  static icon = ExternalLink;
  static displayName = 'Url';

  static edit = class Edit extends Component<typeof UrlField> {
    <template>
      <UrlEditor @value={{@model}} @set={{@set}} @canEdit={{@canEdit}} />
    </template>
  };

  static atom = class Atom extends Component<typeof UrlField> {
    <template>
      {{#if @model}}
        {{#if (isValidUrl @model)}}
          <a href={{@model}} target='_blank' rel='noopener noreferrer'>
            {{@model}}
          </a>
        {{else}}
          Invalid URL
        {{/if}}
      {{/if}}
      <style scoped>
        a:hover {
          text-decoration: underline;
          color: inherit;
        }
      </style>
    </template>
  };

  // CS-10786: emit a markdown link when the URL parses; otherwise fall back
  // to an escaped plain string so invalid values still render safely.
  static markdown = class Markdown extends Component<typeof UrlField> {
    get text() {
      let value = this.args.model;
      if (value == null || value === '') {
        return '';
      }
      if (isValidUrl(value)) {
        return markdownLink(value, value);
      }
      return markdownEscape(value);
    }
    <template>{{this.text}}</template>
  };
}

interface UrlEditorSignature {
  Args: {
    value: string | null;
    set: (value: string) => void;
    canEdit?: boolean;
  };
}

// An entry is stored as typed; one that isn't a URL is only reported. The
// report waits until the input first loses focus, so a URL isn't flagged on
// its first letter, then follows each change. A stored value that isn't a
// URL is reported straight away.
class UrlEditor extends GlimmerComponent<UrlEditorSignature> {
  @tracked private left = Boolean(
    this.args.value && !isValidUrl(this.args.value),
  );

  get error() {
    let value = this.args.value;
    if (!this.left || !value || isValidUrl(value)) {
      return undefined;
    }
    return 'Enter a valid URL, such as https://example.com.';
  }

  private leave = () => {
    this.left = true;
  };

  <template>
    <Field
      @error={{this.error}}
      @reserveMessage={{false}}
      class='url-field-edit'
      as |controlId describedBy|
    >
      <Input
        @type='url'
        @controlId={{controlId}}
        @describedBy={{if this.error describedBy}}
        @value={{if @value @value ''}}
        @onInput={{@set}}
        @invalid={{if this.error true false}}
        @disabled={{not @canEdit}}
        {{on 'blur' this.leave}}
        {{ignoredByPasswordManagers}}
        data-test-url-input
      />
    </Field>
    <style scoped>
      .url-field-edit {
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
      }
    </style>
  </template>
}

export function isValidUrl(urlString: string): boolean {
  try {
    new URL(urlString);
    return true;
  } catch (err) {
    return false;
  }
}

//TODO: Remove after URL field is implemented
export class CardWithURL extends CardDef {
  static displayName = 'Card with URL';
  @field url = contains(UrlField);
  static isolated = class Isolated extends Component<typeof CardWithURL> {
    <template><@fields.url @format='atom' /></template>
  };
}
