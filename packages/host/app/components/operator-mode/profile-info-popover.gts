import { on } from '@ember/modifier';
import { action } from '@ember/object';

import type Owner from '@ember/owner';
import { service } from '@ember/service';
import Component from '@glimmer/component';

import { Badge } from '@cardstack/pretui/components/badge';

import { Button } from '@cardstack/pretui/components/button';

import { Avatar, BoxelButton } from '@cardstack/boxel-ui/components';
import { cn } from '@cardstack/boxel-ui/helpers';

import WithSubscriptionData from '@cardstack/host/components/with-subscription-data';
import { secureWindowURL } from '@cardstack/host/lib/secure-window';

import type BillingService from '@cardstack/host/services/billing-service';
import type KeyNoticesService from '@cardstack/host/services/key-notices';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type OAuthProviderService from '@cardstack/host/services/oauth-provider';
import type SecureWindowService from '@cardstack/host/services/secure-window';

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
      .profile-popover {
        width: 320px;
        position: absolute;
        top: calc(
          var(--container-button-size) + calc(2 * var(--operator-mode-spacing))
        );
        right: var(--operator-mode-spacing);
        z-index: calc(var(--boxel-layer-floating-button) + 1);
        background: var(--boxel-100);
        padding: var(--boxel-sp);
        flex-direction: column;
        border-radius: var(--boxel-border-radius);
        box-shadow: var(--boxel-deep-box-shadow);
        display: flex;
      }
      :deep(.profile-popover-body) {
        padding: var(--boxel-sp-xl) 0;
      }

      .header {
        display: flex;
        justify-content: space-between;
        align-items: center;
      }

      .header button {
        --boxel-button-font: 600 var(--boxel-font-xs);
      }

      .credit-info {
        display: flex;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: var(--boxel-sp-lg);
        margin-bottom: var(--boxel-sp);
        padding-top: var(--boxel-sp-lg);
        border-top: 1px solid var(--boxel-dark);
      }
      .info-group {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xxs);
      }
      .label {
        color: var(--boxel-dark);
        font: var(--boxel-font-xs);
      }
      .info-group .value {
        color: var(--boxel-dark);
        font: 700 var(--boxel-font-sm);
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-4xs);

        --icon-color: var(--boxel-teal);
        --boxel-loading-indicator-size: var(--boxel-icon-xs);
      }
      .info-group .value.out-of-credit {
        --icon-color: #ff0000;
        color: #ff0000;
      }
      .info-group.additional-credit {
        align-items: flex-end;
      }

      .info-group button {
        margin-top: var(--boxel-sp-xs);
      }
      .buy-more-credits {
        display: flex;
        justify-content: flex-end;
        width: 100%;
        margin-top: var(--boxel-sp-xs);
      }
      .buy-more-credits.out-of-credit {
        justify-content: center;
        margin-top: var(--boxel-sp-sm);
        --boxel-button-min-width: 100%;
      }
      :deep(.buy-more-credits.out-of-credit .size-base) {
        --boxel-button-min-height: 39px;
      }
      .api-keys-item {
        display: flex;
        margin-bottom: var(--boxel-sp);
      }
      .api-keys-button {
        inline-size: 100%;
      }
      .connected-apps-button {
        inline-size: 100%;
        margin-bottom: var(--boxel-sp);
      }
      .daily-grant-note {
        flex-basis: 100%;
        color: var(--boxel-500);
        font: var(--boxel-font-xs);
        padding: var(--boxel-sp-xxs) var(--boxel-sp-xs);
        border: 1px solid var(--boxel-300);
        background: var(--boxel-50);
        border-radius: calc(var(--boxel-border-radius) / 2);
        line-height: 1.3;
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-4xs);
      }
    </style>

    <div class='profile-popover' data-test-profile-popover ...attributes>
      <header class='header'>
        <BoxelButton
          @kind='secondary-light'
          @size='small'
          {{on 'click' @toggleProfileSettings}}
          data-test-settings-button
        >
          Settings
        </BoxelButton>

        <BoxelButton
          @kind='secondary-light'
          @size='small'
          {{on 'click' this.switchAccount}}
          data-test-switch-account-button
        >
          Switch Account
        </BoxelButton>

        <BoxelButton
          @kind='primary-dark'
          @size='small'
          {{on 'click' this.logout}}
          data-test-signout-button
        >
          Sign Out
        </BoxelButton>
      </header>

      <ProfileInfo />
      <Badge
        class='api-keys-item'
        @count={{this.keyNotices.unread}}
        @label='unseen key notices'
        data-test-profile-api-keys-badge={{if
          this.keyNotices.unread
          this.keyNotices.unread
        }}
      >
        <Button
          class='api-keys-button'
          @tone='neutral'
          @appearance='outlined'
          {{on 'click' this.keyNotices.openKeys}}
          data-test-profile-api-keys-button
        >API Keys</Button>
      </Badge>
      {{#if this.oauthProvider.isOn}}
        <Button
          class='connected-apps-button'
          @tone='neutral'
          @appearance='outlined'
          {{on 'click' this.openConnectedApps}}
          data-test-profile-connected-apps-button
        >Connected apps</Button>
      {{/if}}
      <WithSubscriptionData as |subscriptionData|>
        <div class='credit-info' data-test-credit-info>
          <div class='info-group'>
            <span class='label'>Membership Tier</span>
            {{subscriptionData.plan}}
          </div>

          <BoxelButton
            @kind='primary-dark'
            @size='small'
            {{on 'click' @toggleSubscriptionPlans}}
            data-test-upgrade-plan-button
          >Upgrade Plan</BoxelButton>

          <div class='info-group'>
            <span class='label'>Monthly Credit</span>
            {{subscriptionData.monthlyCredit}}
          </div>
          <div class='info-group additional-credit'>
            <span class='label'>Extra Credit</span>
            {{subscriptionData.additionalCredit}}
          </div>
          {{#if subscriptionData.dailyGrantNote}}
            <div class='daily-grant-note' data-test-daily-grant-note>
              {{#each subscriptionData.dailyGrantNote as |line|}}
                <div>{{line}}</div>
              {{/each}}
            </div>
          {{/if}}
          <div
            class={{cn
              'buy-more-credits'
              out-of-credit=subscriptionData.isOutOfCredit
            }}
            data-test-buy-more-credits
          >
            <BoxelButton
              @kind={{if
                subscriptionData.isOutOfCredit
                'primary'
                'secondary-light'
              }}
              @size={{if subscriptionData.isOutOfCredit 'base' 'small'}}
              {{on 'click' @toggleProfileSettings}}
            >Buy more credits</BoxelButton>
          </div>
        </div>
      </WithSubscriptionData>
    </div>
  </template>

  @service declare matrixService: MatrixService;
  @service declare billingService: BillingService;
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

  // The secure origin's page listing the apps connected to the user's Boxel
  // account, where they disconnect one.
  private openConnectedApps = () => {
    this.secureWindow.open(secureWindowURL({ mode: 'connected-apps' }));
  };

  @action private switchAccount() {
    void this.matrixService.chooseAccount();
  }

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
