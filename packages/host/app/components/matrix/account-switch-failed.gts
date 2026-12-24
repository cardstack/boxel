import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { on } from '@ember/modifier';

import AuthContainer from '@cardstack/secure-origin/components/auth-container.gts';

import { Button } from '@cardstack/boxel-ui/components';

interface Signature {
  Args: {
    onBackToHome: () => void;
  };
}

// Shown when an account switch fails before any teardown: the sign-in with the
// other account was refused, whether its token had expired or the homeserver
// turned it down. The current session is untouched, so this is a
// non-destructive dead end with a single recovery action. Mirrors the auth
// status screens (login "signing you in", register "setting up") — same dark
// AuthContainer shell, centered title + message — ending in a text link rather
// than a spinner or a filled button.
const AccountSwitchFailed: TemplateOnlyComponent<Signature> = <template>
  <AuthContainer>
    <div class='centered' data-test-account-switch-failed>
      <h1 class='title'>Couldn't switch accounts</h1>
      <p class='message'>Boxel couldn't sign in to the other account. You're
        still signed in — return home to keep using your current account.</p>
      <Button
        @kind='link-primary'
        @size='extra-small'
        data-test-account-switch-back-home
        {{on 'click' @onBackToHome}}
      >Back to home</Button>
    </div>
  </AuthContainer>

  <style scoped>
    .centered {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: var(--boxel-sp-sm);
      text-align: center;
    }
    .title {
      font: 600 var(--boxel-font-md);
      color: var(--foreground);
      margin: 0;
    }
    .message {
      margin: 0 0 var(--boxel-sp-xs);
      color: var(--foreground);
      font: 500 var(--boxel-font-sm);
      line-height: 1.4;
    }
  </style>
</template>;

export default AccountSwitchFailed;
