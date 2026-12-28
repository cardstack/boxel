// Whether people who aren't signed in may use a key, as rows of a card's edit
// format: a checkbox, with what ticking it means beside it, and once it is
// ticked, the key's optional daily and monthly anonymous caps. It is a key's
// own setting, made when the key is added or on the key page, never per
// workspace. Each page words the checkbox and its note for itself; the caps
// read the same everywhere, since they are the key's, counted across every
// workspace the key is shared into.
import type { TemplateOnlyComponent } from '@ember/component/template-only';

import { Checkbox } from '@cardstack/pretui/components/checkbox';
import { Field } from '@cardstack/pretui/components/field';

import HatGlasses from '@cardstack/boxel-icons/hat-glasses';
import { Input } from '@cardstack/pretui/components/input';
import { ignoredByPasswordManagers } from '@cardstack/pretui/password-managers';

import { anonymousCapsPhrase, type AnonymousCaps } from './anonymous-caps.ts';

// The most calls a cap can be, as the realm server takes it.
const MAX_CAP = 2_147_483_647;

// The cap as typed: null for none (empty, or anonymous use not allowed), a
// whole number of calls from one up, or undefined when it is neither.
// Whether a key can serve people who aren't signed in at all, and so takes
// the setting and is held to a workspace's rule about them: a sign-in app's
// calls are each person's own sign-in, and a connection is one person's, so
// neither ever does. An app that gets its own tokens (`client_credentials`)
// does.
export function servesVisitors(key: {
  kind: string;
  oauth?: { client?: { grantType: string } };
}): boolean {
  return (
    key.kind !== 'oauth-connection' &&
    (key.kind !== 'oauth-client' ||
      key.oauth?.client?.grantType === 'client_credentials')
  );
}

export function anonymousCapOf(
  anonymous: boolean,
  text: string,
): number | null | undefined {
  let trimmed = text.trim();
  if (!anonymous || trimmed === '') {
    return null;
  }
  let cap = Number(trimmed);
  return /^\d+$/.test(trimmed) && cap >= 1 && cap <= MAX_CAP ? cap : undefined;
}

// What a key's anonymous use is, as a line under it: whether people who
// aren't signed in can use it, and up to how many calls a day and a month.
export function anonymousUseSummary(
  key: { anonymous: boolean } & AnonymousCaps,
): string {
  if (!key.anonymous) {
    return 'Only people who are signed in can use it';
  }
  let caps = anonymousCapsPhrase(key);
  return caps
    ? `People who aren’t signed in can use it where a workspace lets them, up to ${caps} all together`
    : 'People who aren’t signed in can use it where a workspace lets them, with no cap';
}

function capInvalid(anonymous: boolean, text: string): boolean {
  return anonymousCapOf(anonymous, text) === undefined;
}

function capError(anonymous: boolean, text: string): string | undefined {
  return capInvalid(anonymous, text)
    ? 'A whole number of calls, at least one, or empty for no cap'
    : undefined;
}

interface Signature {
  Args: {
    anonymous: boolean;
    // The caps as typed.
    cap: string;
    monthlyCap: string;
    // What ticking the checkbox says, and the note under it.
    agreement: string;
    note: string;
    onToggle: () => void;
    onCap: (value: string) => void;
    onMonthlyCap: (value: string) => void;
  };
}

const AnonymousUseFields: TemplateOnlyComponent<Signature> = <template>
  <Field
    @reserveMessage={{false}}
    @orientation='horizontal'
    @label='People who aren’t signed in'
    @icon={{HatGlasses}}
    data-test-anonymous-use
    as |controlId|
  >
    {{! The checkbox's own label holds what ticking it says, so the box is
        named by the row's label and that, and a click on either ticks it. }}
    <div class='agree'>
      <Checkbox
        @controlId={{controlId}}
        @checked={{@anonymous}}
        @onCheckedChange={{@onToggle}}
        data-test-anonymous-use-input
      >
        <span class='agree-text'>
          <span data-test-anonymous-use-agreement>{{@agreement}}</span>
          <span class='note' data-test-anonymous-use-note>{{@note}}</span>
        </span>
      </Checkbox>
    </div>
  </Field>
  {{#if @anonymous}}
    <Field
      @reserveMessage={{false}}
      @orientation='horizontal'
      @labelTag='span'
      @label='Daily anonymous cap (optional)'
      @icon={{HatGlasses}}
      data-test-anonymous-cap
      as |_controlId _messageId labelId|
    >
      <Input
        @type='text'
        autocomplete='off'
        @placeholder='No cap'
        @value={{@cap}}
        @onInput={{@onCap}}
        @invalid={{capInvalid @anonymous @cap}}
        @errorMessage={{capError @anonymous @cap}}
        @describedBy='anonymous-cap-note'
        inputmode='numeric'
        aria-labelledby={{labelId}}
        {{ignoredByPasswordManagers}}
        data-test-anonymous-cap-input
      />
      <span id='anonymous-cap-note' class='note cap-note'>How many calls people
        who aren’t signed in can make with this key each day (UTC), all
        together, in every workspace it’s shared into. Leave it empty for no
        cap.</span>
    </Field>
    <Field
      @reserveMessage={{false}}
      @orientation='horizontal'
      @labelTag='span'
      @label='Monthly anonymous cap (optional)'
      @icon={{HatGlasses}}
      data-test-anonymous-monthly-cap
      as |_controlId _messageId labelId|
    >
      <Input
        @type='text'
        autocomplete='off'
        @placeholder='No cap'
        @value={{@monthlyCap}}
        @onInput={{@onMonthlyCap}}
        @invalid={{capInvalid @anonymous @monthlyCap}}
        @errorMessage={{capError @anonymous @monthlyCap}}
        @describedBy='anonymous-monthly-cap-note'
        inputmode='numeric'
        aria-labelledby={{labelId}}
        {{ignoredByPasswordManagers}}
        data-test-anonymous-monthly-cap-input
      />
      <span id='anonymous-monthly-cap-note' class='note cap-note'>How many calls
        people who aren’t signed in can make with this key each calendar month
        (UTC), all together, in every workspace it’s shared into. Leave it empty
        for no cap.</span>
    </Field>
  {{/if}}

  <style scoped>
    .agree {
      --pretui-checkbox-align: flex-start;
      --pretui-checkbox-gap: var(--boxel-sp-xs);
    }
    .agree-text {
      display: grid;
      min-width: 0;
      font-size: var(--boxel-font-size-sm);
      line-height: var(--boxel-line-height-sm);
    }
    .note {
      font-size: var(--boxel-font-size-xs);
      line-height: var(--boxel-line-height-xs);
      color: var(--muted-foreground);
    }
    .cap-note {
      display: block;
    }
  </style>
</template>;

export default AnonymousUseFields;
