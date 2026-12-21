import { on } from '@ember/modifier';
import { action } from '@ember/object';

import type Owner from '@ember/owner';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import AppWindow from '@cardstack/boxel-icons/app-window';
import KeyRound from '@cardstack/boxel-icons/key-round';
import LogOut from '@cardstack/boxel-icons/log-out';
import Settings from '@cardstack/boxel-icons/settings';
import { Badge } from '@cardstack/pretui/components/badge';
import { Button } from '@cardstack/pretui/components/button';
import { modifier } from 'ember-modifier';

import { framing } from '@cardstack/host/lib/secure-sign-in';
import { secureWindowURL } from '@cardstack/host/lib/secure-window';

import type AccountMenuService from '@cardstack/host/services/account-menu';
import type KeyNoticesService from '@cardstack/host/services/key-notices';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type OAuthProviderService from '@cardstack/host/services/oauth-provider';
import type SecureWindowService from '@cardstack/host/services/secure-window';

import AccountBox from './account-box';
import OtherAccounts from './other-accounts';
import PlanAndCredit from './plan-and-credit';

// The account menu the profile button opens while the account switcher is on
// (ADR 060): the signed-in account with its plan and credit, the other
// accounts this browser keeps with Add another account, then the rows for
// settings, keys, connected apps and signing out. A framed app is never
// navigated, so it offers no switch. While the browser keeps other accounts,
// Sign out signs out of this one only, and Sign out of all accounts of every
// one (ADR 005 §1.6). It replaces the profile
// popover (`profile-info-popover.gts`), which the app shows while the flag is
// off.

interface Signature {
  Args: {
    toggleProfileSettings: () => void;
    toggleSubscriptionPlans: () => void;
  };
  Element: HTMLElement;
}

export default class AccountMenu extends Component<Signature> {
  <template>
    <style scoped>
      /* The dashboard's flyout panel: the same dark surface, edge, corner
         and rows, so the menu reads as part of the app around it. */
      .profile-popover {
        --_menu-top: calc(
          var(--container-button-size) + calc(2 * var(--operator-mode-spacing))
        );
        width: min(22.5rem, calc(100vw - 2 * var(--operator-mode-spacing)));
        max-height: calc(
          100dvh - var(--_menu-top) - var(--operator-mode-spacing)
        );
        overflow-y: auto;
        overscroll-behavior: contain;
        position: absolute;
        top: var(--_menu-top);
        right: var(--operator-mode-spacing);
        z-index: calc(var(--boxel-layer-floating-button) + 1);
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-4xs);
        padding: var(--boxel-sp-xs);
        border: 1px solid var(--boxel-light-10);
        border-radius: var(--boxel-border-radius-xl);
        background-color: var(--boxel-700);
        box-shadow: var(--boxel-deep-box-shadow);
        color: var(--foreground);
      }
      .rows {
        display: flex;
        flex-direction: column;
        padding-top: var(--boxel-sp-4xs);
        border-top: 1px solid var(--boxel-light-10);
      }
      .row {
        --pretui-button-h: 2.75rem;
        --pretui-button-px: var(--boxel-sp-xs);
        --pretui-button-radius: var(--boxel-border-radius-lg);
        justify-content: flex-start;
        gap: var(--boxel-sp-sm);
        width: 100%;
        font-size: var(--boxel-font-size-sm);
        font-weight: 400;
      }
      .row-badge {
        display: flex;
        width: 100%;
      }
      .icon {
        flex: none;
        width: 1.125rem;
        height: 1.125rem;
      }
    </style>

    <div
      class='profile-popover'
      role='dialog'
      aria-label='Account'
      data-theme='dark'
      data-test-profile-popover
      data-test-account-menu
      {{this.manageFocus}}
      ...attributes
    >
      <AccountBox>
        <PlanAndCredit
          @onUpgradePlan={{@toggleSubscriptionPlans}}
          @onBuyCredits={{@toggleProfileSettings}}
        />
      </AccountBox>

      {{#unless this.isFramed}}
        <OtherAccounts @onKeptChange={{this.setHasKept}} />
      {{/unless}}

      <div class='rows'>
        <Button
          class='row'
          @tone='neutral'
          @appearance='plain'
          {{on 'click' @toggleProfileSettings}}
          data-test-settings-button
        >
          <Settings class='icon' width='18' height='18' aria-hidden='true' />
          Settings
        </Button>
        <Badge
          class='row-badge'
          @count={{this.keyNotices.unread}}
          @label='unseen key notices'
          data-test-profile-api-keys-badge={{if
            this.keyNotices.unread
            this.keyNotices.unread
          }}
        >
          <Button
            class='row'
            @tone='neutral'
            @appearance='plain'
            {{on 'click' this.keyNotices.openKeys}}
            data-test-profile-api-keys-button
          >
            <KeyRound class='icon' width='18' height='18' aria-hidden='true' />
            API keys
          </Button>
        </Badge>
        {{#if this.oauthProvider.isOn}}
          <Button
            class='row'
            @tone='neutral'
            @appearance='plain'
            {{on 'click' this.openConnectedApps}}
            data-test-profile-connected-apps-button
          >
            <AppWindow class='icon' width='18' height='18' aria-hidden='true' />
            Connected apps
          </Button>
        {{/if}}
        <Button
          class='row'
          @tone='neutral'
          @appearance='plain'
          {{on 'click' this.logout}}
          data-test-signout-button
        >
          <LogOut class='icon' width='18' height='18' aria-hidden='true' />
          Sign out
        </Button>
        {{#if this.hasKept}}
          <Button
            class='row'
            @tone='neutral'
            @appearance='plain'
            {{on 'click' this.logoutAll}}
            data-test-signout-all-button
          >
            <LogOut class='icon' width='18' height='18' aria-hidden='true' />
            Sign out of all accounts
          </Button>
        {{/if}}
      </div>
    </div>
  </template>

  @service declare matrixService: MatrixService;
  @service declare private accountMenu: AccountMenuService;
  @service declare private keyNotices: KeyNoticesService;
  @service declare private oauthProvider: OAuthProviderService;
  @service declare private secureWindow: SecureWindowService;

  @tracked private hasKept = false;

  private get isFramed() {
    return framing.isFramed();
  }

  private setHasKept = (hasKept: boolean) => {
    this.hasKept = hasKept;
  };

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    // Connected apps is offered only while the realm server's OAuth provider
    // is on. The layout around the profile button asks when it renders, so
    // the answer is usually in before the menu opens; this asks again when
    // the realm server couldn't answer then.
    void this.oauthProvider.check();
  }

  // The menu renders after the page, so Tab from the control that opened it
  // would cross the whole open card to reach it: opening moves focus to its
  // first control. Escape closes it and returns focus to that control, or to
  // the profile button when the click that opened it left nothing focused.
  private manageFocus = modifier((element: HTMLElement) => {
    let active = document.activeElement;
    let opener =
      active instanceof HTMLElement && active !== document.body
        ? active
        : document.querySelector<HTMLElement>('[data-account-menu-button]');
    element.querySelector<HTMLElement>('button:not([disabled])')?.focus();
    let onKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return;
      }
      // The interact submode around the menu closes the top card on
      // Escape; this one is the menu's.
      event.preventDefault();
      event.stopPropagation();
      this.accountMenu.close();
      opener?.focus();
    };
    element.addEventListener('keydown', onKeydown);
    return () => element.removeEventListener('keydown', onKeydown);
  });

  // The secure origin's page listing the apps connected to the user's Boxel
  // account, where they disconnect one.
  private openConnectedApps = () => {
    this.secureWindow.open(secureWindowURL({ mode: 'connected-apps' }));
  };

  @action private logout() {
    this.matrixService.signOut();
  }

  @action private logoutAll() {
    this.matrixService.signOut({ allAccounts: true });
  }
}
