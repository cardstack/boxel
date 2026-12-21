import { on } from '@ember/modifier';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import Plus from '@cardstack/boxel-icons/plus';
import { Button } from '@cardstack/pretui/components/button';
import { ScrollArea } from '@cardstack/pretui/components/scroll-area';

import type { AccountListMessage } from '@cardstack/host/lib/account-list';
import type MatrixService from '@cardstack/host/services/matrix-service';

import AccountListFrame from './account-list-frame';

// The account menu's other accounts: the list the secure origin draws in a
// frame (`AccountListFrame`), then "Add another account". Picking an account
// sends the user to the secure origin, which switches to it and hands it back
// to this page in a new page load (ADR 060). Add another account is disabled
// once the browser keeps as many accounts as it may. A browser that keeps
// the frame's storage apart from the secure window's leaves the list out;
// adding an account still works.

interface Signature {
  Args: {
    // Called with whether the browser keeps any other account, so the menu
    // can offer to sign out of all of them.
    onKeptChange: (hasKept: boolean) => void;
  };
}

export default class OtherAccounts extends Component<Signature> {
  <template>
    <section class='other-accounts' data-test-other-accounts>
      {{#unless this.listUnavailable}}
        <ScrollArea class='list' @label='Other accounts' @edge='fade'>
          <AccountListFrame
            @user={{this.userId}}
            @displayName={{this.matrixService.profile.displayName}}
            @onMessage={{this.onMessage}}
          />
        </ScrollArea>
      {{/unless}}
      <Button
        class='row'
        @tone='neutral'
        @appearance='plain'
        @disabled={{this.atLimit}}
        aria-describedby={{if this.atLimit 'account-limit-note'}}
        {{on 'click' this.addAccount}}
        data-test-add-account-button
      >
        <Plus class='icon' width='18' height='18' aria-hidden='true' />
        <span class='label'>Add another account</span>
      </Button>
      {{#if this.atLimit}}
        <p class='note' id='account-limit-note' data-test-account-limit-note>
          Sign out of an account to add another
        </p>
      {{/if}}
    </section>

    <style scoped>
      .other-accounts {
        display: flex;
        flex-direction: column;
        padding-top: var(--boxel-sp-4xs);
        border-top: 1px solid var(--boxel-light-10);
      }
      .list {
        max-height: 15rem;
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
      .icon {
        flex: none;
        width: 1.125rem;
        height: 1.125rem;
      }
      .note {
        margin: 0;
        padding: 0 var(--boxel-sp-xs) var(--boxel-sp-xs)
          calc(var(--boxel-sp-xs) + 1.125rem + var(--boxel-sp-sm));
        font-size: var(--boxel-font-size-xs);
        color: var(--muted-foreground);
      }
    </style>
  </template>

  @service declare private matrixService: MatrixService;

  @tracked private listUnavailable = false;
  @tracked private atLimit = false;

  private get userId() {
    return this.matrixService.userId ?? '';
  }

  private onMessage = (message: AccountListMessage) => {
    switch (message.type) {
      case 'unavailable':
        this.listUnavailable = true;
        break;
      case 'accounts':
        this.atLimit = message.atLimit;
        this.args.onKeptChange(message.hasKept);
        break;
      case 'needs-navigation':
        void this.matrixService.switchToAccount(message.user);
        break;
    }
  };

  private addAccount = () => {
    if (this.atLimit) {
      return;
    }
    void this.matrixService.addAccount();
  };
}
