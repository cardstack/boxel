// "Choose an account": the accounts this browser can be without signing in
// again. The window's own account comes first, then the ones the user set
// aside by switching away from them (`security/accounts.js`), then a way to
// sign in as an account that isn't listed. Each account set aside can be
// removed, which signs it out.
import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import type { TemplateOnlyComponent } from '@ember/component/template-only';

import { Button } from '@cardstack/pretui/components/button';

import AuthButton from '../../components/auth-button.gts';

import MessagePage from './message-page.gts';

interface Signature {
  Args: {
    // The account the window is signed in as, if any.
    current?: string;
    // The accounts set aside.
    others: string[];
    onChoose: (user: string) => void;
    onUseAnother: () => void;
    onRemove: (user: string) => void;
    // Goes back to the app as it is, when there is a page to go back to.
    onCancel?: () => void;
  };
}

const AccountChooser: TemplateOnlyComponent<Signature> = <template>
  <MessagePage @heading='Choose an account' @focus={{true}}>
    <ul class='accounts' data-test-secure-account-chooser>
      {{#if @current}}
        <li class='account'>
          <AuthButton
            type='button'
            @variant='secondary'
            class='choose'
            data-test-secure-account={{@current}}
            {{on 'click' (fn @onChoose @current)}}
          >
            <span class='user-id'>{{@current}}</span>
            <span class='status' data-test-secure-account-current>Signed in</span>
          </AuthButton>
        </li>
      {{/if}}
      {{#each @others as |user|}}
        <li class='account'>
          <AuthButton
            type='button'
            @variant='secondary'
            class='choose'
            data-test-secure-account={{user}}
            {{on 'click' (fn @onChoose user)}}
          >
            <span class='user-id'>{{user}}</span>
          </AuthButton>
          <Button
            type='button'
            @variant='link'
            class='remove'
            aria-label='Remove {{user}} from this browser'
            data-test-secure-account-remove={{user}}
            {{on 'click' (fn @onRemove user)}}
          >Remove</Button>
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
    .account {
      display: flex;
      align-items: center;
      gap: var(--boxel-sp-xs);
    }
    .choose {
      flex: 1;
      min-width: 0;
      display: flex;
      justify-content: space-between;
      gap: var(--boxel-sp-xs);
      text-align: start;
    }
    .user-id {
      font-weight: 600;
      overflow-wrap: anywhere;
    }
    .status {
      color: var(--muted-foreground);
      font-size: var(--boxel-font-size-xs);
      white-space: nowrap;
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
