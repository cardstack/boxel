import { StringField, Component } from './card-api';
import { EmailInput } from '@cardstack/pretui/components/email-input';
import { not } from '@cardstack/pretui/helpers';
import { ignoredByPasswordManagers } from './components/password-managers';
import { fieldSerializer } from '@cardstack/runtime-common';
import { markdownLink } from './markdown-helpers';

import MailIcon from '@cardstack/boxel-icons/mail';

class Edit extends Component<typeof EmailField> {
  // EmailInput reports each entry, then whether it is valid; only a valid
  // entry is stored.
  private entry = '';

  private noteEntry = (value: string) => {
    this.entry = value;
  };

  private storeIfValid = (error: string | null) => {
    if (error === null && this.args.model !== this.entry) {
      this.args.set(this.entry);
    }
  };

  <template>
    <div class='email-field-edit'>
      <EmailInput
        @value={{if @model @model ''}}
        @onInput={{this.noteEntry}}
        @onValidation={{this.storeIfValid}}
        @disabled={{not @canEdit}}
        {{ignoredByPasswordManagers}}
        data-test-email-input
      />
    </div>
    <style scoped>
      .email-field-edit {
        --pretui-field-h: var(--boxel-form-control-height);
        --pretui-field-font-size: var(--boxel-font-size-sm);
      }
      /* an invalid entry stays red while focused */
      .email-field-edit:has([aria-invalid='true']) {
        --ring: var(--destructive-ink);
      }
    </style>
  </template>
}

export default class EmailField extends StringField {
  static icon = MailIcon;
  static displayName = 'Email';
  static [fieldSerializer] = 'email';

  static edit = Edit;

  static atom = class Atom extends Component<typeof EmailField> {
    <template>
      {{#if @model}}
        <span class='email-atom'>
          <MailIcon width='20' height='20' class='icon' aria-hidden='true' />
          <a
            href='mailto:{{@model}}'
            rel='noopener noreferrer'
            data-test-atom-email
          >
            {{@model}}
          </a>
        </span>
      {{/if}}
      <style scoped>
        .email-atom {
          display: flex;
          align-items: center;
          gap: var(--boxel-sp-3xs);
          min-width: 0;
        }
        .icon {
          flex: none;
          width: var(--entity-display-icon-size, var(--boxel-icon-sm));
          height: var(--entity-display-icon-size, var(--boxel-icon-sm));
          color: var(--muted-foreground);
        }
        a {
          min-width: 0;
          overflow-wrap: break-word;
        }
        a:hover {
          text-decoration: underline;
          color: inherit;
        }
      </style>
    </template>
  };

  // CS-10786: emit a markdown `mailto:` link. Text and href are escaped /
  // URL-encoded by `markdownLink` to keep special characters in the local
  // part (e.g. `+`, `.`, unlikely-but-possible `[`) from breaking parsing.
  static markdown = class Markdown extends Component<typeof EmailField> {
    get text() {
      let value = this.args.model;
      if (value == null || value === '') {
        return '';
      }
      return markdownLink(value, `mailto:${value}`);
    }
    <template>{{this.text}}</template>
  };
}
