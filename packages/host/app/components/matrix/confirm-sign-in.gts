import { on } from '@ember/modifier';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { Button } from '@cardstack/pretui/components/button';
import AuthContainer from '@cardstack/secure-origin/components/auth-container.gts';

interface Signature {
  Args: {
    // The account the link's login token signs in as.
    account: string;
    // The account the app is signed in as, when it is.
    currentAccount?: string;
    onConfirm: () => void;
    onCancel: () => void;
  };
}

// Shown for a login token the app didn't ask for, such as the one `boxel
// browse` opens the app with: anyone can mint one for their own account and
// send it in a link, so the app names the account and lets the user decide
// before it signs in as it (ADR 005 §1.7). Either choice takes a moment, so
// the buttons stay busy once one is picked, until the caller moves on.
export default class ConfirmSignIn extends Component<Signature> {
  <template>
    <AuthContainer>
      <div class='centered' data-test-confirm-sign-in>
        <h1 class='title'>Sign in as {{@account}}?</h1>
        <p class='message' data-test-confirm-sign-in-message>
          This link signs you in as
          <strong data-test-confirm-sign-in-account>{{@account}}</strong>.
          {{#if @currentAccount}}
            You're signed in as
            <strong>{{@currentAccount}}</strong>.
          {{/if}}
          Continue only if you asked to sign in as this account.
        </p>
        <Button
          @variant='primary'
          @size='l'
          @busy={{this.accepted}}
          @disabled={{this.declined}}
          class='action'
          data-test-confirm-sign-in-accept
          {{on 'click' this.confirm}}
        >
          {{#if @currentAccount}}
            Switch to
            {{@account}}
          {{else}}
            Continue as
            {{@account}}
          {{/if}}
        </Button>
        <Button
          @variant='ghost'
          @size='l'
          @busy={{this.declined}}
          @disabled={{this.accepted}}
          class='action'
          data-test-confirm-sign-in-decline
          {{on 'click' this.cancel}}
        >
          {{#if @currentAccount}}
            Stay as
            {{@currentAccount}}
          {{else}}
            Sign in another way
          {{/if}}
        </Button>
      </div>
    </AuthContainer>

    <style scoped>
      .centered {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--boxel-sp);
        text-align: center;
      }
      .title {
        font: 600 var(--boxel-font-md);
        color: var(--foreground);
        margin: 0;
        overflow-wrap: anywhere;
      }
      .message {
        margin: 0;
        color: var(--foreground);
        font: 500 var(--boxel-font-sm);
        line-height: 1.4;
        overflow-wrap: anywhere;
      }
      .action {
        width: 100%;
        white-space: normal;
        overflow-wrap: anywhere;
      }
    </style>
  </template>

  @tracked private choice: 'accept' | 'decline' | undefined;

  private get accepted() {
    return this.choice === 'accept';
  }

  private get declined() {
    return this.choice === 'decline';
  }

  private confirm = () => {
    if (!this.choice) {
      this.choice = 'accept';
      this.args.onConfirm();
    }
  };

  private cancel = () => {
    if (!this.choice) {
      this.choice = 'decline';
      this.args.onCancel();
    }
  };
}
