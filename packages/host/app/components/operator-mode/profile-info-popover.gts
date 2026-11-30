import { on } from '@ember/modifier';
import { action } from '@ember/object';

import type Owner from '@ember/owner';
import { service } from '@ember/service';
import Component from '@glimmer/component';

import AppWindow from '@cardstack/boxel-icons/app-window';
import KeyRound from '@cardstack/boxel-icons/key-round';
import LogOut from '@cardstack/boxel-icons/log-out';
import Settings from '@cardstack/boxel-icons/settings';
import { Badge } from '@cardstack/pretui/components/badge';
import { Button } from '@cardstack/pretui/components/button';

import { Avatar } from '@cardstack/boxel-ui/components';

import { framing } from '@cardstack/host/lib/secure-sign-in';
import { secureWindowURL } from '@cardstack/host/lib/secure-window';

import type AccountMenuService from '@cardstack/host/services/account-menu';
import type KeyNoticesService from '@cardstack/host/services/key-notices';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type OAuthProviderService from '@cardstack/host/services/oauth-provider';
import type SecureWindowService from '@cardstack/host/services/secure-window';

import AccountBox from './account-menu/account-box';
import PlanAndCredit from './account-menu/plan-and-credit';
import SwitchAccount from './account-menu/switch-account';

interface ProfileInfoPopoverSignature {
  Args: {
    toggleProfileSettings: () => void;
    toggleSubscriptionPlans: () => void;
  };
  Element: HTMLElement;
}

interface ProfileInfoSignature {
  Args: {};
  Element: HTMLElement;
}

export default class ProfileInfoPopover extends Component<ProfileInfoPopoverSignature> {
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
      data-theme='dark'
      data-test-profile-popover
      ...attributes
    >
      <AccountBox>
        <PlanAndCredit
          @onUpgradePlan={{@toggleSubscriptionPlans}}
          @onBuyCredits={{@toggleProfileSettings}}
        />
      </AccountBox>

      {{#unless this.isFramed}}
        <SwitchAccount @onSignOut={{this.logout}} />
      {{/unless}}

      <div class='rows'>
        <Button
          class='row'
          @tone='neutral'
          @appearance='plain'
          {{on 'click' @toggleProfileSettings}}
          data-test-settings-button
        >
          <Settings class='icon' aria-hidden='true' />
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
            <KeyRound class='icon' aria-hidden='true' />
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
            <AppWindow class='icon' aria-hidden='true' />
            Connected apps
          </Button>
        {{/if}}
        {{#unless this.accountMenu.isSwitchExpanded}}
          <Button
            class='row'
            @tone='danger'
            @appearance='plain'
            {{on 'click' this.logout}}
            data-test-signout-button
          >
            <LogOut class='icon' aria-hidden='true' />
            Sign out
          </Button>
        {{/unless}}
      </div>
    </div>
  </template>

  @service declare matrixService: MatrixService;
  @service declare private accountMenu: AccountMenuService;
  @service declare private keyNotices: KeyNoticesService;
  @service declare private oauthProvider: OAuthProviderService;
  @service declare private secureWindow: SecureWindowService;

  constructor(owner: Owner, args: ProfileInfoPopoverSignature['Args']) {
    super(owner, args);
    // Connected apps is offered only while the realm server's OAuth provider
    // is on. The layout around the profile button asks when it renders, so
    // the answer is usually in before the menu opens; this asks again when
    // the realm server couldn't answer then.
    void this.oauthProvider.check();
  }

  // A framed app is never navigated, so it offers no switch (see
  // `MatrixService.chooseAccount`).
  private get isFramed() {
    return framing.isFramed();
  }

  // The secure origin's page listing the apps connected to the user's Boxel
  // account, where they disconnect one.
  private openConnectedApps = () => {
    this.secureWindow.open(secureWindowURL({ mode: 'connected-apps' }));
  };

  // Signing out signs out of every account kept in this browser too.
  @action private logout() {
    this.matrixService.signOut();
  }
}

export class ProfileInfo extends Component<ProfileInfoSignature> {
  @service declare matrixService: MatrixService;

  <template>
    <div class='profile-popover-body' data-test-profile-icon-container>
      <Avatar
        @isReady={{this.matrixService.profile.isLoaded}}
        @userId={{this.matrixService.userId}}
        @displayName={{this.matrixService.profile.displayName}}
      />

      <div class='display-name' data-test-profile-display-name>
        {{this.matrixService.profile.displayName}}
      </div>

      <div class='profile-handle' data-test-profile-icon-handle>
        {{this.matrixService.userId}}
      </div>
    </div>
    <style scoped>
      .profile-popover-body {
        margin: auto;
        display: flex;
        flex-direction: column;
        max-width: 100%;
        overflow: hidden;
        --profile-avatar-icon-size: 70px;
        --profile-avatar-icon-border: 0;
      }

      .profile-popover-body > * {
        margin: auto;
      }

      .display-name {
        margin-top: var(--boxel-sp-xxxs);
        font-size: var(--boxel-font-size);
        font-weight: 600;
        max-width: 100%;
        text-wrap: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .profile-handle {
        margin-top: var(--boxel-sp-xxxxs);
        color: var(--boxel-500);
        max-width: 100%;
        text-wrap: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
    </style>
  </template>
}
