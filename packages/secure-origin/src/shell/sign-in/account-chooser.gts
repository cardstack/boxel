// "Choose an account": the accounts this browser can be without signing in
// again. The window's own account comes first, then the ones the user set
// aside by switching away from them (`security/accounts.js`), then a way to
// sign in as an account that isn't listed. Each account set aside can be
// removed, which signs it out. One whose session has ended asks for its
// password in its own row.
import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import type { TemplateOnlyComponent } from '@ember/component/template-only';

import { eq } from '@cardstack/pretui/helpers';

import AccountRow from '../../components/account-row.gts';
import AuthButton from '../../components/auth-button.gts';
import { displayNameOf } from '../../security/accounts.js';

import MessagePage from './message-page.gts';

export interface ChooserAccount {
  user: string;
  displayName?: string;
  needsPassword: boolean;
}

interface Signature {
  Args: {
    // The account the window is signed in as, if any.
    current?: string;
    // The accounts set aside.
    accounts: ChooserAccount[];
    // The account being switched to.
    switching?: string;
    slow?: boolean;
    // The account whose row asks for its password.
    passwordFor?: string;
    error?: string;
    signingIn?: boolean;
    onChoose: (user: string) => void;
    onSignIn: (user: string, password: string) => void;
    onUseAnother: () => void;
    onRemove: (user: string) => void;
    // Goes back to the app as it is, when there is a page to go back to.
    onCancel?: () => void;
  };
}

function rowState(
  account: ChooserAccount,
  switching: string | undefined,
  passwordFor: string | undefined,
) {
  if (account.user === switching) {
    return 'switching';
  }
  if (account.user === passwordFor) {
    return 'password';
  }
  return account.needsPassword ? 'needs-password' : 'kept';
}

const AccountChooser: TemplateOnlyComponent<Signature> = <template>
  <MessagePage @heading='Choose an account' @focus={{true}}>
    <ul class='accounts' data-test-secure-account-chooser>
      {{#if @current}}
        <li>
          <AccountRow
            @user={{@current}}
            @displayName={{displayNameOf @current}}
            @state='current'
            @outlined={{true}}
          />
        </li>
      {{/if}}
      {{#each @accounts key='user' as |account|}}
        <li>
          <AccountRow
            @user={{account.user}}
            @displayName={{account.displayName}}
            @state={{rowState account @switching @passwordFor}}
            @slow={{@slow}}
            @removable={{true}}
            @outlined={{true}}
            @error={{if (eq account.user @passwordFor) @error}}
            @signingIn={{if (eq account.user @passwordFor) @signingIn}}
            @onPick={{fn @onChoose account.user}}
            @onRemove={{fn @onRemove account.user}}
            @onSignIn={{fn @onSignIn account.user}}
          />
        </li>
      {{/each}}
    </ul>
    <div class='button-wrapper'>
      <AuthButton
        type='button'
        @variant='primary'
        data-test-secure-account-use-another
        {{on 'click' @onUseAnother}}
      >Use another account</AuthButton>
      {{#if @onCancel}}
        <AuthButton
          type='button'
          @variant='secondary'
          data-test-secure-account-cancel
          {{on 'click' @onCancel}}
        >Cancel</AuthButton>
      {{/if}}
    </div>
  </MessagePage>

  <style scoped>
    .accounts {
      list-style: none;
      margin: 0;
      padding: 0;
      width: 100%;
      display: flex;
      flex-direction: column;
      gap: var(--boxel-sp-xs);
    }
    .button-wrapper {
      width: 100%;
      margin-top: var(--boxel-sp-xl);
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: center;
      gap: var(--boxel-sp-sm);
    }
  </style>
</template>;

export default AccountChooser;
