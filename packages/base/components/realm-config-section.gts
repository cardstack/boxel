import { eq } from '@cardstack/boxel-ui/helpers';
import { Field, type FieldIcon } from '@cardstack/pretui/components/field';
import type { TemplateOnlyComponent } from '@ember/component/template-only';

interface RealmConfigSectionSignature {
  Args: {
    title: string;
    icon: FieldIcon;
    format: 'edit' | 'isolated' | undefined;
  };
  Blocks: { action: []; default: [] };
  // The field row. A section has no element of its own.
  Element: HTMLDivElement;
}

// A section of the realm config as one of the config card's field rows
// (`edit`), or as one of its titled sections, around the same body. The
// section's action leads the body in a field row, and sits beside the title in
// a section.
export const RealmConfigSection: TemplateOnlyComponent<RealmConfigSectionSignature> =
  <template>
    {{#if (eq @format 'edit')}}
      {{! The body is a list rather than one control, so the label is a span
          the body names itself by, and sits level with the body's first
          line. }}
      <Field
        class='field'
        @label={{@title}}
        @icon={{@icon}}
        @orientation='horizontal'
        @labelTag='span'
        @reserveMessage={{false}}
        ...attributes
      >
        <:default as |_controlId _messageId labelId|>
          <div class='field-body' role='group' aria-labelledby={{labelId}}>
            <div class='field-action'>{{yield to='action'}}</div>
            {{yield}}
          </div>
        </:default>
      </Field>
    {{else}}
      <header class='header'>
        <h2 class='section-title'>{{@title}}</h2>
        {{yield to='action'}}
      </header>
      {{yield}}
    {{/if}}
    <style scoped>
      /* The row lines up with the config card's other field rows, which
         the edit scaffold draws: their content starts one outline width past
         the label column, and their labels set in the body size. */
      .field {
        --pretui-field-label-offset: 0;
        --pretui-field-column-gap: var(--boxel-outline-width);
        --boxel-ui-label-font-size: var(--boxel-body-font-size);
        --boxel-ui-label-line-height: 1.1;
        --boxel-ui-label-letter-spacing: var(--boxel-lsp-xs);
      }
      .field-body {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        min-width: 0;
        gap: var(--boxel-sp-xs);
      }
      /* Whitespace-only text never counts as empty, so "holds no element"
         is the test for an action cell with no action in it. */
      .field-action:not(:has(*)) {
        display: none;
      }
      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--boxel-sp-xs);
      }
      .section-title {
        font-weight: 600;
        font-size: var(--boxel-font-size);
        margin: 0;
      }
    </style>
  </template>;
