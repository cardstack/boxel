// The `sign-in` page: the window's own session. Signed in, the window says so,
// or hands the sign-in over to the app page that sent the user here (the
// `return` in the address's fragment); otherwise it shows the sign-in form.
// A page that names the account it needs (`user`, beside `return`) gets that
// account's form, filled in, when the window is signed in as another. A site
// connecting its visitor (`site`, `nonceHash` and `device` in the fragment)
// gets the same sign-in, then the connect consent (`security/connect.js`).
// While the account switcher is on, a page opened to switch accounts or add
// one (`switch`, beside `return`) is the switch's (`account-switch.gts`).
// Signed out while the browser keeps other accounts, as signing out of only
// the account in use leaves it, the page offers those accounts first; a pick
// here is the user's own choice (ADR 005 §1.6, §1.7).
import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import type Owner from '@ember/owner';
import Component from '@glimmer/component';
import { trackedObject } from '@ember/reactive/collections';

import {
  liveSession,
  readConfig,
  signOut,
  storedSession,
  storeSession,
} from '../../security/session.js';
import type { Session } from '../../security/session.js';
import {
  accountSwitcherOn,
  otherAccounts,
  rememberSwitchRequest,
  switchRequest,
  switchToKept,
} from '../../security/accounts.js';
import {
  appOrigins,
  forgetReturn,
  pendingReturn,
  pendingReturnUser,
  rememberReturn,
  withoutHandOff,
} from '../../security/app-handoff.js';
import AccountRow from '../../components/account-row.gts';
import AuthButton from '../../components/auth-button.gts';
import { rememberConnect } from '../../security/connect.js';
import AuthContainer from '../../components/auth-container.gts';
import { navigation } from '../navigation.js';

import AccountSwitch from './account-switch.gts';
import MessagePage from './message-page.gts';
import SignedIn from './signed-in.gts';
import SignInForm from './sign-in-form.gts';

type State =
  | 'starting'
  | 'checking'
  | 'signed-in'
  | 'signed-out'
  // Signed in as an account other than the one the page to go back to needs.
  | 'other-account'
  // Switching accounts, or adding one.
  | 'switching'
  // Signed out, with other accounts kept in this browser to pick from.
  | 'choose-kept';

declare global {
  interface Window {
    boxelSignOut?: () => Promise<void>;
  }
}

export default class SignInPage extends Component {
  <template>
    {{#if (this.is 'switching')}}
      <AccountSwitch />
    {{else if (this.is 'signed-in')}}
      <SignedIn />
    {{else if (this.is 'signed-out')}}
      <AuthContainer>
        <SignInForm
          @config={{this.config}}
          @client='window'
          @username={{this.formUsername}}
          @onSignedIn={{this.signedIn}}
        />
      </AuthContainer>
    {{else if (this.is 'choose-kept')}}
      <MessagePage @heading='Choose an account'>
        <ul
          class='accounts'
          aria-label='Accounts'
          data-test-secure-kept-chooser
        >
          {{#each this.keptAccounts key='user' as |account|}}
            <li>
              <AccountRow
                @user={{account.user}}
                @displayName={{account.displayName}}
                @state={{if account.needsSignIn 'needs-sign-in' 'kept'}}
                @onPick={{fn this.pickKept account.user}}
              />
            </li>
          {{/each}}
        </ul>
        <div class='button-wrapper'>
          <AuthButton
            type='button'
            @variant='secondary'
            data-test-secure-kept-another
            {{on 'click' this.useAnother}}
          >Sign in to another account</AuthButton>
        </div>
      </MessagePage>
    {{else if (this.is 'other-account')}}
      <AuthContainer>
        <SignInForm
          @config={{this.config}}
          @client='window'
          @username={{this.wantedUser}}
          @onSignedIn={{this.signedIn}}
          @onCancel={{this.keepAccount}}
        >
          <:intro>
            <p class='intro-text' data-test-secure-other-account>
              You’re signed in as
              <span class='user-id'>{{this.page.signedInAs}}</span>. The page
              that sent you here needs
              <span class='user-id'>{{this.wantedUser}}</span>. Sign in as that
              account to continue.
            </p>
          </:intro>
        </SignInForm>
      </AuthContainer>
    {{else if (this.is 'checking')}}
      <MessagePage @heading='Checking your sign-in…' @info='One moment.' />
    {{/if}}

    <style scoped>
      .intro-text {
        margin: 0;
      }
      .user-id {
        font-weight: 600;
        overflow-wrap: anywhere;
      }
      .accounts {
        list-style: none;
        margin: 0;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-5xs);
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius-lg);
      }
      .button-wrapper {
        width: 100%;
        margin-top: var(--boxel-sp-xl);
        display: flex;
        flex-direction: column;
        align-items: center;
      }
    </style>
  </template>

  private config = readConfig();
  private page = trackedObject<{
    state: State;
    signedInAs?: string;
    // A kept account picked here whose session has ended, to sign in as.
    signInAs?: string;
  }>({
    state: 'starting',
  });

  constructor(owner: Owner, args: object) {
    super(owner, args);
    // Each helper reads the fragment and takes it out of the address bar, and
    // each clears what the other kept when its own half is named. The connect
    // goes first: an address naming `return` leaves its fragment for
    // `rememberReturn` after forgetting any connect kept before, so an
    // abandoned site's connect never outlives a later sign-in the app started.
    rememberConnect();
    let switcher = accountSwitcherOn();
    if (switcher) {
      rememberSwitchRequest();
    }
    rememberReturn(appOrigins(this.config));
    if (switcher && switchRequest() && pendingReturn(appOrigins(this.config))) {
      this.page.state = 'switching';
      return;
    }
    // The window has no sign-out control; this ends its session from the
    // browser's console. Signed out here, the window shows its sign-in again.
    window.boxelSignOut = async () => {
      await signOut(this.config);
      await this.check();
    };
    this.check();
  }

  private is = (state: State) => this.page.state === state;

  // The account the page to go back to needs, when it named one.
  private get wantedUser() {
    return pendingReturn(appOrigins(this.config))
      ? pendingReturnUser()
      : undefined;
  }

  // A stored session the server has ended, as signing out of the app ends it,
  // shows the sign-in, with no error: the user simply isn't signed in.
  private async check() {
    this.page.state = storedSession() ? 'checking' : 'starting';
    let session = await liveSession(this.config);
    let wanted = this.wantedUser;
    if (session && wanted && session.user !== wanted) {
      this.page.signedInAs = session.user;
      this.page.state = 'other-account';
      return;
    }
    if (
      !session &&
      !wanted &&
      accountSwitcherOn() &&
      this.keptAccounts.length > 0
    ) {
      this.page.state = 'choose-kept';
      return;
    }
    this.page.state = session ? 'signed-in' : 'signed-out';
  }

  private get keptAccounts() {
    return otherAccounts();
  }

  private get formUsername() {
    return this.page.signInAs ?? this.wantedUser;
  }

  private pickKept = async (user: string) => {
    if (await switchToKept(this.config, user)) {
      this.page.state = 'signed-in';
      return;
    }
    this.page.signInAs = user;
    this.page.state = 'signed-out';
  };

  private useAnother = () => {
    this.page.signInAs = undefined;
    this.page.state = 'signed-out';
  };

  // Staying signed in as the window's account hands nothing over, since the
  // page that sent the user here needs another account: the user goes back to
  // that page with no login token.
  private keepAccount = () => {
    let target = pendingReturn(appOrigins(this.config));
    forgetReturn();
    if (target) {
      navigation.replace(withoutHandOff(target));
      return;
    }
    this.page.state = 'signed-in';
  };

  private signedIn = (session: Session) => {
    storeSession(session);
    this.page.state = 'signed-in';
  };
}
