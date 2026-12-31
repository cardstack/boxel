import type { TemplateOnlyComponent } from '@ember/component/template-only';

import { Field } from '@cardstack/pretui/components/field';

// AuthFormField, which the sign-in, registration and password-reset screens
// wrap each field in, in the app and on the secure origin alike: Pret UI's
// Field, its label above the control. Its block is given its label's id and
// the id its control takes, which the label points at; a control that can't
// take an id (`@labelTag='span'`) names itself by the label's id alone.
// `@errorIcon` draws the error icon inside the control, whose own error row
// says what is wrong.
interface Signature {
  Element: HTMLElement;
  Args: {
    label?: string;
    labelTag?: 'label' | 'span';
    errorIcon?: boolean;
  };
  Blocks: { default: [labelId: string | undefined, controlId: string] };
}

const AuthFormField: TemplateOnlyComponent<Signature> = <template>
  <Field
    @reserveMessage={{false}}
    @label={{@label}}
    @labelTag={{@labelTag}}
    @statusTone={{if @errorIcon 'danger'}}
    class='auth-form-field'
    ...attributes
    as |controlId _messageId labelId|
  >
    {{yield labelId controlId}}
  </Field>

  <style scoped>
    .auth-form-field {
      --pretui-field-message-font-size: var(--boxel-font-size-xs);
      --pretui-field-message-inset: 0;
      margin-top: var(--boxel-sp);
      justify-items: stretch;
    }
    .auth-form-field :deep(input:autofill) {
      transition:
        background-color 0s 600000s,
        color 0s 600000s;
    }
  </style>
</template>;

export default AuthFormField;
