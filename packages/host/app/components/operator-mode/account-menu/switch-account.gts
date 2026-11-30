import { on } from '@ember/modifier';
import { guidFor } from '@ember/object/internals';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import ArrowLeftRight from '@cardstack/boxel-icons/arrow-left-right';
import ChevronRight from '@cardstack/boxel-icons/chevron-right';
import LogOut from '@cardstack/boxel-icons/log-out';
import Plus from '@cardstack/boxel-icons/plus';
import { Button } from '@cardstack/pretui/components/button';
import { ScrollArea } from '@cardstack/pretui/components/scroll-area';
import { or } from '@cardstack/pretui/helpers';

import { cn } from '@cardstack/boxel-ui/helpers';

import type { AccountListMessage } from '@cardstack/host/lib/account-list';
import {
  currentAppPage,
  secureSignInURL,
} from '@cardstack/host/lib/secure-sign-in';
import type AccountMenuService from '@cardstack/host/services/account-menu';
import type MatrixService from '@cardstack/host/services/matrix-service';

import AccountListFrame from './account-list-frame';

// The account menu's "Switch account" row. Expanded, it shows the other
// accounts this browser can switch to, which the secure origin lists in a
// frame (`AccountListFrame`), and under them "Add another account" and
// "Sign out of all accounts". Collapsed, it shows none of them, and the list
// is loaded again each time the row opens, so it is never stale. Picking an
// account switches in place: the list hands over the account's login token
// and the app redeems it without leaving the page. When the list can't (a
// browser that keeps the frame's storage apart from the secure window's, or
// an app on the user's own machine, whose hand-off the secure origin asks
// about first), the app goes to the secure origin's own pages instead.

interface Signature {
  Args: {
    onSignOut: () => void;
  };
}

export default class SwitchAccount extends Component<Signature> {
  <template>
    <div
      class={{cn 'switch-account' is-open=this.accountMenu.isSwitchExpanded}}
      data-test-switch-account
    >
      <Button
        class='row trigger'
        @tone='neutral'
        @appearance='plain'
        aria-expanded={{if this.accountMenu.isSwitchExpanded 'true' 'false'}}
        aria-controls={{this.regionId}}
        {{on 'click' this.toggle}}
        data-test-switch-account-button
      >
        <ArrowLeftRight class='icon' aria-hidden='true' />
        <span class='label'>Switch account</span>
        <ChevronRight
          class={{cn 'chevron' is-open=this.accountMenu.isSwitchExpanded}}
          aria-hidden='true'
        />
      </Button>
      <div id={{this.regionId}} role='region' aria-label='Switch account'>
        {{#if this.accountMenu.isSwitchExpanded}}
          <div
            class={{cn
              'accounts'
              has-content=(or this.hasAccounts this.listUnavailable this.failed)
            }}
          >
            {{#if this.listUnavailable}}
              <Button
                class='row'
                @tone='neutral'
                @appearance='plain'
                {{on 'click' this.chooseOnSecureOrigin}}
                data-test-switch-account-choose
              >
                <span class='row-label'>Choose an account…</span>
              </Button>
            {{else}}
              <ScrollArea class='list' @label='Other accounts' @edge='fade'>
                <AccountListFrame
                  @user={{this.userId}}
                  @displayName={{this.matrixService.profile.displayName}}
                  @onMessage={{this.onMessage}}
                />
              </ScrollArea>
            {{/if}}
            {{#if this.failed}}
              <p class='failed' role='alert' data-test-switch-account-failed>
                That account couldn’t be switched to. Try again.
              </p>
            {{/if}}
          </div>
          <div class='actions'>
            <Button
              class='row'
              @tone='neutral'
              @appearance='plain'
              {{on 'click' this.addAccount}}
              data-test-add-account-button
            >
              <Plus class='icon' aria-hidden='true' />
              <span class='row-label strong'>Add another account</span>
            </Button>
            <Button
              class='row'
              @tone='danger'
              @appearance='plain'
              {{on 'click' @onSignOut}}
              data-test-signout-all-button
            >
              <LogOut class='icon' aria-hidden='true' />
              <span class='row-label'>Sign out of all accounts</span>
            </Button>
          </div>
        {{/if}}
      </div>
    </div>

    <style scoped>
      .switch-account {
        border: 1px solid transparent;
        border-radius: var(--boxel-border-radius-lg);
        font-size: var(--boxel-font-size-sm);
      }
      .switch-account.is-open {
        border-color: var(--boxel-light-10);
      }
      .row.trigger {
        font-weight: 600;
      }
      .label {
        flex: 1;
        text-align: start;
      }
      .icon {
        flex: none;
        width: 1.125rem;
        height: 1.125rem;
      }
      .chevron {
        flex: none;
        width: 1rem;
        height: 1rem;
        transition: transform var(--pretui-dur-snap, 180ms) ease;
      }
      .chevron.is-open {
        transform: rotate(90deg);
      }
      /* The list takes no room, and draws no edge, while there is no other
         account. */
      .accounts.has-content {
        border-top: 1px solid var(--boxel-light-10);
      }
      .list {
        max-height: 15rem;
      }
      .failed {
        margin: 0;
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        font-size: var(--boxel-font-size-xs);
        color: var(--destructive);
      }
      .actions {
        display: flex;
        flex-direction: column;
        padding: var(--boxel-sp-4xs);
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
      .row-label.strong {
        font-weight: 600;
      }
    </style>
  </template>

  @service declare private accountMenu: AccountMenuService;
  @service declare private matrixService: MatrixService;

  @tracked private listUnavailable = false;
  @tracked private hasAccounts = false;
  @tracked private failed = false;

  private regionId = `${guidFor(this)}-accounts`;

  private toggle = () => {
    this.accountMenu.setSwitchExpanded(!this.accountMenu.isSwitchExpanded);
  };

  private get userId() {
    return this.matrixService.userId ?? '';
  }

  private onMessage = (message: AccountListMessage) => {
    switch (message.type) {
      case 'resize':
        this.hasAccounts = message.height > 0;
        break;
      case 'unavailable':
        this.listUnavailable = true;
        break;
      case 'switching':
        this.failed = false;
        break;
      case 'needs-navigation':
        window.location.assign(secureSignInURL(currentAppPage(), message.user));
        break;
      case 'handoff':
        void this.switchTo(message);
        break;
    }
  };

  private async switchTo(
    message: Extract<AccountListMessage, { type: 'handoff' }>,
  ) {
    try {
      await this.matrixService.switchAccountInPlace({
        token: message.loginToken,
        ...(message.deviceId ? { deviceId: message.deviceId } : {}),
        keepSecureWindows: message.keepWindows,
      });
      this.accountMenu.close();
    } catch {
      this.failed = true;
    }
  }

  private chooseOnSecureOrigin = () => {
    void this.matrixService.chooseAccount();
  };

  private addAccount = () => {
    void this.matrixService.addAccount();
  };
}
