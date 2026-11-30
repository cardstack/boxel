// One account in a list of the accounts this browser can be: the chooser page
// (`shell/sign-in/account-chooser.gts`) and the list the app's account menu
// frames (`accounts/account-list.gts`). The row is a rounded box in every
// state, and everything that belongs to the account stays inside it:
//
// - `kept`: an account set aside; picking it switches to it.
// - `current`: the account the window is signed in as, marked "Signed in".
// - `switching`: picked, while its sign-in is handed over. After a few
//   seconds (`@slow`) it says the wait can take up to a minute, since the
//   Matrix server mints one login token per account per minute.
// - `needs-password`: its kept session has ended. Picking it opens
//   `password`, the row expanded to a password field and Sign in.
//
// The whole row picks the account: its button lies under the row's content,
// which lets the pointer through except to the copy button beside the Boxel
// id.
import { on } from '@ember/modifier';
import Component from '@glimmer/component';
import { trackedObject } from '@ember/reactive/collections';

import LockIcon from '@cardstack/boxel-icons/lock';
import { Button } from '@cardstack/pretui/components/button';
import { CopyButton } from '@cardstack/pretui/components/copy-button';
import { Field } from '@cardstack/pretui/components/field';
import { Input } from '@cardstack/pretui/components/input';
import { Spinner } from '@cardstack/pretui/components/spinner';
import { focusWhen } from '@cardstack/pretui/focus';
import { eq } from '@cardstack/pretui/helpers';
import { statusHue } from '@cardstack/pretui/internal/ink';
import { modifier } from 'ember-modifier';

export type AccountRowState =
  | 'kept'
  | 'current'
  | 'switching'
  | 'needs-password'
  | 'password';

interface Signature {
  Element: HTMLElement;
  Args: {
    user: string;
    displayName?: string;
    state: AccountRowState;
    slow?: boolean;
    removable?: boolean;
    // Drawn with its border at rest, as a page's list draws it; a menu's
    // rows show theirs only while open for a password.
    outlined?: boolean;
    // A refused sign-in, shown under the password field.
    error?: string;
    signingIn?: boolean;
    onPick?: () => void;
    onRemove?: () => void;
    onSignIn?: (password: string) => void;
  };
}

// The initials a disc shows, as Pret UI's Avatar draws them: the first
// letter of up to two words of the display name, or of the Boxel id, that
// start with a letter or digit. A Boxel id alone gives the first letter of
// its local part.
export function initialsOf(user: string, displayName?: string): string {
  return (
    (displayName || user)
      .split(/\s+/)
      .filter((word) => /^[\p{L}\p{N}]/u.test(word))
      .slice(0, 2)
      .map((word) => word[0]!.toUpperCase())
      .join('') || (user.replace(/^@/, '')[0] ?? '').toUpperCase()
  );
}

// Pret UI's Avatar writes its hue in a `style` attribute, which this origin's
// policy refuses, so the disc here sets the same hue through the CSSOM.
const hue = modifier((element: HTMLElement, [seed]: [string]) => {
  element.style.setProperty('--account-hue', statusHue(seed));
});

export default class AccountRow extends Component<Signature> {
  <template>
    <div
      class='account-row'
      data-state={{@state}}
      data-outlined={{if @outlined 'true'}}
      data-test-secure-account-row={{@user}}
      ...attributes
    >
      <div class='head'>
        <Button
          class='pick'
          @tone='neutral'
          @appearance='plain'
          aria-label={{this.pickLabel}}
          aria-expanded={{if this.mayExpand (if this.expanded 'true' 'false')}}
          aria-disabled={{if this.inert 'true'}}
          {{on 'click' this.pick}}
          data-test-secure-account={{@user}}
        />
        <div class='content'>
          <span
            class='disc'
            aria-hidden='true'
            {{hue (if @displayName @displayName @user)}}
          >{{initialsOf @user @displayName}}</span>
          <span class='names'>
            <span class='name'>{{this.title}}</span>
            {{#if @displayName}}
              <span class='id-line'>
                <span class='id'>{{@user}}</span>
                <CopyButton
                  class='copy'
                  @text={{@user}}
                  @label='Copy Boxel ID'
                  @appearance='plain'
                  @size='xs'
                  data-test-secure-account-copy={{@user}}
                />
              </span>
            {{/if}}
          </span>
          {{#if (eq @state 'switching')}}
            <span class='meta switching' data-test-secure-account-switching>
              <Spinner @size={{14}} aria-hidden='true' />
              Switching…
            </span>
          {{else if (eq @state 'current')}}
            <span class='meta current' data-test-secure-account-current>Signed
              in</span>
          {{else if this.needsPassword}}
            <span class='meta' data-test-secure-account-needs-password>
              <LockIcon width='14' height='14' aria-hidden='true' />
              Password needed
            </span>
          {{/if}}
        </div>
        {{#if this.showRemove}}
          <Button
            class='remove'
            @tone='neutral'
            @appearance='plain'
            @size='s'
            aria-label='Remove {{this.title}} from this browser'
            {{on 'click' this.remove}}
            data-test-secure-account-remove={{@user}}
          >Remove</Button>
        {{/if}}
      </div>
      {{#if this.showSlow}}
        <p class='slow' data-test-secure-account-slow>This can take up to a
          minute</p>
      {{/if}}
      {{#if this.expanded}}
        <form
          class='password'
          {{on 'submit' this.submit}}
          data-test-secure-account-password-form={{@user}}
        >
          <Field @label='Password' @error={{@error}} as |controlId|>
            <Input
              @controlId={{controlId}}
              @type='password'
              @value={{this.form.password}}
              @onInput={{this.setPassword}}
              @invalid={{if @error true false}}
              autocomplete='current-password'
              name='password'
              data-test-secure-account-password={{@user}}
              {{focusWhen true}}
            />
          </Field>
          <Button
            class='sign-in'
            type='submit'
            @variant='primary'
            @shape='pill'
            @busy={{@signingIn}}
            @busyLabel='Signing in'
            @disabled={{this.submitDisabled}}
            data-test-secure-account-sign-in={{@user}}
          >Sign in</Button>
        </form>
      {{/if}}
    </div>

    <style scoped>
      .account-row {
        --account-row-radius: var(--boxel-border-radius-lg);
        border: 1px solid transparent;
        border-radius: var(--account-row-radius);
        color: var(--foreground);
      }
      .account-row[data-outlined] {
        border-color: var(--border);
      }
      .account-row[data-state='password'] {
        border-color: var(--border);
        background-color: color-mix(
          in oklch,
          var(--foreground) 4%,
          transparent
        );
      }
      .head {
        position: relative;
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-4xs);
        padding: var(--boxel-sp-4xs) var(--boxel-sp-xs);
      }
      /* Unlayered, so it wins over Pret UI's PretComponent layer. */
      .pick {
        --pretui-button-radius: var(--account-row-radius);
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        min-height: 0;
        padding: 0;
      }
      .account-row[data-state='current'] .pick,
      .account-row[data-state='switching'] .pick {
        cursor: default;
      }
      .content {
        position: relative;
        flex: 1;
        min-width: 0;
        min-height: 2.75rem;
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-sm);
        pointer-events: none;
      }
      .disc {
        --account-hue: var(--primary);
        flex: none;
        width: 2rem;
        height: 2rem;
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        background-color: color-mix(
          in oklch,
          var(--account-hue) 16%,
          var(--card)
        );
        outline: 1px solid
          color-mix(in oklch, var(--account-hue) 28%, var(--border));
        outline-offset: -1px;
        font-family: var(--font-mono);
        font-size: var(--boxel-font-size-xs);
        font-weight: 600;
      }
      .names {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
      }
      .name,
      .id {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .name {
        font-size: var(--boxel-font-size-sm);
        font-weight: 600;
        line-height: 1.25rem;
      }
      .id-line {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-5xs);
        min-width: 0;
      }
      .id {
        min-width: 0;
        font-size: var(--boxel-font-size-xs);
        color: var(--muted-foreground);
      }
      /* Shown while the row is hovered or focused, and while it says the id
         was copied. */
      .copy {
        flex: none;
        margin-block: -0.25rem;
        pointer-events: auto;
        color: var(--muted-foreground);
        opacity: 0;
      }
      .head:hover .copy,
      .head:focus-within .copy,
      .copy[data-state] {
        opacity: 1;
      }
      .meta {
        flex: none;
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-5xs);
        font-size: var(--boxel-font-size-xs);
        color: var(--muted-foreground);
        white-space: nowrap;
      }
      .meta.current,
      .meta.switching {
        color: var(--foreground);
        font-weight: 600;
      }
      .remove {
        position: relative;
        flex: none;
        color: var(--muted-foreground);
      }
      .slow {
        margin: 0;
        padding: 0 var(--boxel-sp-sm) var(--boxel-sp-xs)
          calc(var(--boxel-sp-xs) + 2rem + var(--boxel-sp-sm));
        font-size: var(--boxel-font-size-xs);
        color: var(--muted-foreground);
      }
      .password {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
        margin: 0;
        padding: 0 var(--boxel-sp-sm) var(--boxel-sp-sm);
      }
      .sign-in {
        align-self: flex-end;
      }
    </style>
  </template>

  private form = trackedObject({ password: '' });

  private get title() {
    return this.args.displayName || this.args.user;
  }

  private get needsPassword() {
    return (
      this.args.state === 'needs-password' || this.args.state === 'password'
    );
  }

  private get mayExpand() {
    return this.needsPassword;
  }

  private get expanded() {
    return this.args.state === 'password';
  }

  private get inert() {
    return this.args.state === 'current' || this.args.state === 'switching';
  }

  private get showRemove() {
    return (
      this.args.removable &&
      this.args.state !== 'current' &&
      this.args.state !== 'switching'
    );
  }

  private get showSlow() {
    return this.args.state === 'switching' && this.args.slow;
  }

  private get pickLabel() {
    if (this.args.state === 'current') {
      return `${this.title}, ${this.args.user}, signed in`;
    }
    if (this.needsPassword) {
      return `Sign in again as ${this.title}, ${this.args.user}`;
    }
    return `Switch to ${this.title}, ${this.args.user}`;
  }

  private get submitDisabled() {
    return !this.form.password || this.args.signingIn;
  }

  private pick = () => {
    if (this.inert) {
      return;
    }
    this.args.onPick?.();
  };

  private remove = () => this.args.onRemove?.();

  private setPassword = (value: string) => {
    this.form.password = value;
  };

  private submit = (event: Event) => {
    event.preventDefault();
    if (this.submitDisabled) {
      return;
    }
    this.args.onSignIn?.(this.form.password);
  };
}
