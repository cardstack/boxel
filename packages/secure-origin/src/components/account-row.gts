// One account in a list of the accounts this browser keeps: the sign-in page's
// chooser (`shell/sign-in/sign-in-page.gts`), the switch page
// (`shell/sign-in/account-switch.gts`) and the list the app's account menu
// frames (`accounts/account-list.gts`).
//
// - `kept`: an account set aside; picking it switches to it.
// - `needs-sign-in`: its kept session has ended. Picking it still switches,
//   through the sign-in page, which asks for its password first.
// - `switching`: picked, while the app goes to the sign-in page.
// - `removing`: being signed out of.
//
// The whole row picks the account: its button lies under the row's content,
// which lets the pointer through except to the Sign out button beside it.
import { on } from '@ember/modifier';
import Component from '@glimmer/component';

import LockIcon from '@cardstack/boxel-icons/lock';
import { Button } from '@cardstack/pretui/components/button';
import { Spinner } from '@cardstack/pretui/components/spinner';
import { eq } from '@cardstack/pretui/helpers';
import { statusHue } from '@cardstack/pretui/internal/ink';
import { modifier } from 'ember-modifier';

export type AccountRowState =
  | 'kept'
  | 'needs-sign-in'
  | 'switching'
  | 'removing';

interface Signature {
  Element: HTMLElement;
  Args: {
    user: string;
    displayName?: string;
    state: AccountRowState;
    onPick?: () => void;
    // Offers "Sign out" on the row when given.
    onRemove?: () => void;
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
      data-test-secure-account-row={{@user}}
      ...attributes
    >
      <Button
        class='pick'
        @tone='neutral'
        @appearance='plain'
        aria-label={{this.pickLabel}}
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
            <span class='id'>{{@user}}</span>
          {{/if}}
        </span>
        {{#if (eq @state 'switching')}}
          <span class='meta strong' data-test-secure-account-switching>
            <Spinner @size={{14}} aria-hidden='true' />
            Switching…
          </span>
        {{else if (eq @state 'removing')}}
          <span class='meta' data-test-secure-account-removing>
            <Spinner @size={{14}} aria-hidden='true' />
            Signing out…
          </span>
        {{else if (eq @state 'needs-sign-in')}}
          <span class='meta' data-test-secure-account-needs-sign-in>
            <LockIcon width='14' height='14' aria-hidden='true' />
            Sign in again
          </span>
        {{/if}}
      </div>
      {{#if this.showRemove}}
        <Button
          class='remove'
          @tone='neutral'
          @appearance='plain'
          @size='s'
          aria-label='Sign out of {{this.title}}'
          {{on 'click' this.remove}}
          data-test-secure-account-remove={{@user}}
        >Sign out</Button>
      {{/if}}
    </div>

    <style scoped>
      .account-row {
        --account-row-radius: var(--boxel-border-radius-lg);
        position: relative;
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-4xs);
        padding: var(--boxel-sp-4xs) var(--boxel-sp-xs);
        border-radius: var(--account-row-radius);
        color: var(--foreground);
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
      .account-row[data-state='switching'] .pick,
      .account-row[data-state='removing'] .pick {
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
      .id {
        font-size: var(--boxel-font-size-xs);
        color: var(--muted-foreground);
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
      .meta.strong {
        color: var(--foreground);
        font-weight: 600;
      }
      .remove {
        position: relative;
        flex: none;
        color: var(--muted-foreground);
      }
    </style>
  </template>

  private get title() {
    return this.args.displayName || this.args.user;
  }

  private get inert() {
    return this.args.state === 'switching' || this.args.state === 'removing';
  }

  private get showRemove() {
    return Boolean(this.args.onRemove) && !this.inert;
  }

  private get pickLabel() {
    if (this.args.state === 'needs-sign-in') {
      return `Sign in again as ${this.title}, ${this.args.user}`;
    }
    return `Switch to ${this.title}, ${this.args.user}`;
  }

  private pick = () => {
    if (this.inert) {
      return;
    }
    this.args.onPick?.();
  };

  private remove = () => this.args.onRemove?.();
}
