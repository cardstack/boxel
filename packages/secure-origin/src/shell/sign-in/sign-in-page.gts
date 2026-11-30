// The `sign-in` page: the window's own session. Signed in, the window says so,
// or hands the sign-in over to the app page that sent the user here (the
// `return` in the address's fragment); otherwise it shows the sign-in form.
// A page that names the account it needs (`user`, beside `return`) gets that
// account's form, filled in, when the window is signed in as another, unless
// that account was set aside in this browser, which the window then switches
// to. A page opened to switch accounts (`switch=1`, beside `return`) gets the
// account chooser; one opened to add an account (`switch=add`) sets the
// window's account aside and shows the sign-in form.
import type Owner from '@ember/owner';
import Component from '@glimmer/component';
import { trackedObject } from '@ember/reactive/collections';

import {
  addRequested,
  adoptSession,
  forgetSwitchRequest,
  hasKeptSession,
  otherAccounts,
  rememberSwitchRequest,
  removeAccount,
  setCurrentAside,
  signedInAs,
  switchRequested,
  switchToKept,
} from '../../security/accounts.js';
import {
  liveSession,
  readConfig,
  signInWithPassword,
  signOut,
  storedSession,
  storeSession,
} from '../../security/session.js';
import type { Session } from '../../security/session.js';
import {
  appOrigins,
  forgetReturn,
  pendingReturn,
  pendingReturnUser,
  rememberReturn,
  withoutHandOff,
} from '../../security/app-handoff.js';
import AuthContainer from '../../components/auth-container.gts';
import { navigation } from '../navigation.js';
import { signInFailed } from '../sign-in-copy.js';

import AccountChooser, { type ChooserAccount } from './account-chooser.gts';
import MessagePage from './message-page.gts';
import SignedIn from './signed-in.gts';
import SignInForm from './sign-in-form.gts';

type State =
  | 'starting'
  | 'checking'
  | 'signed-in'
  | 'signed-out'
  // Choosing which account to be: the window's own, one set aside, or another.
  | 'choosing'
  // Signed in as an account other than the one the page to go back to needs.
  | 'other-account';

// How long a switch runs before its row says it can take up to a minute.
export const SLOW_SWITCH_MS = 5000;

declare global {
  interface Window {
    boxelSignOut?: () => Promise<void>;
  }
}

export default class SignInPage extends Component {
  <template>
    {{#if (this.is 'signed-in')}}
      <SignedIn />
    {{else if (this.is 'choosing')}}
      <AccountChooser
        @current={{this.page.signedInAs}}
        @accounts={{this.page.others}}
        @switching={{this.page.switching}}
        @slow={{this.page.slow}}
        @passwordFor={{this.page.passwordFor}}
        @error={{this.page.error}}
        @signingIn={{this.page.signingIn}}
        @onChoose={{this.choose}}
        @onSignIn={{this.signInAs}}
        @onUseAnother={{this.useAnother}}
        @onRemove={{this.remove}}
        @onCancel={{if this.hasReturn this.keepAccount}}
      />
    {{else if (this.is 'signed-out')}}
      <AuthContainer>
        <SignInForm
          @config={{this.config}}
          @client='window'
          @username={{this.wantedUser}}
          @onSignedIn={{this.signedIn}}
        />
      </AuthContainer>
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
    </style>
  </template>

  private config = readConfig();
  // Opened to add an account: the sign-in form shows, not the chooser.
  private adding = false;
  private page = trackedObject<{
    state: State;
    signedInAs?: string;
    others: ChooserAccount[];
    // The account being switched to, while its session is checked.
    switching?: string;
    slow: boolean;
    // The account whose row is open for its password.
    passwordFor?: string;
    error?: string;
    signingIn: boolean;
  }>({
    state: 'starting',
    others: [],
    slow: false,
    signingIn: false,
  });

  constructor(owner: Owner, args: object) {
    super(owner, args);
    // Read before `rememberReturn` takes the fragment out of the address.
    rememberSwitchRequest();
    rememberReturn(appOrigins(this.config));
    // Opened to add an account: the window's account is set aside, so the
    // next sign-in is another account and this one can be switched back to.
    if (addRequested()) {
      forgetSwitchRequest();
      setCurrentAside();
      this.adding = true;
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
    // The page asked for an account set aside here: the window becomes that
    // account, and the check runs again on its session. One whose session
    // has ended stays aside, needing its password, and the form asks for it.
    if (wanted && session?.user !== wanted && hasKeptSession(wanted)) {
      await switchToKept(this.config, wanted);
      await this.check();
      return;
    }
    // Sent here to switch, or signed out with accounts set aside to pick
    // from, unless sent here to add another.
    let others = otherAccounts();
    if (
      switchRequested() ||
      (!session && !wanted && !this.adding && others.length > 0)
    ) {
      this.page.signedInAs = session?.user;
      this.page.others = others;
      this.page.state = 'choosing';
      return;
    }
    if (session && wanted && session.user !== wanted) {
      this.page.signedInAs = session.user;
      this.page.state = 'other-account';
      return;
    }
    this.page.state = session ? 'signed-in' : 'signed-out';
  }

  // Staying signed in as the window's account hands nothing over, since the
  // page that sent the user here needs another account: the user goes back to
  // that page with no login token.
  private keepAccount = () => {
    let target = pendingReturn(appOrigins(this.config));
    forgetSwitchRequest();
    forgetReturn();
    if (target) {
      navigation.replace(withoutHandOff(target));
      return;
    }
    this.page.state = 'signed-in';
  };

  private get hasReturn() {
    return Boolean(pendingReturn(appOrigins(this.config)));
  }

  // An account set aside becomes the window's account, once its session is
  // checked with the server, and is handed over. One whose session has ended
  // opens its row for the password.
  private choose = async (user: string) => {
    let account = this.page.others.find((other) => other.user === user);
    if (!account) {
      return;
    }
    this.page.error = undefined;
    if (account.needsPassword) {
      this.page.passwordFor = this.page.passwordFor === user ? undefined : user;
      return;
    }
    this.page.passwordFor = undefined;
    this.page.switching = user;
    this.page.slow = false;
    let timer = setTimeout(() => (this.page.slow = true), SLOW_SWITCH_MS);
    try {
      let session = await switchToKept(this.config, user);
      if (!session) {
        this.page.others = otherAccounts();
        this.page.signedInAs = storedSession()?.user;
        this.page.passwordFor = user;
        return;
      }
      forgetSwitchRequest();
      this.page.state = 'signed-in';
    } finally {
      clearTimeout(timer);
      this.page.switching = undefined;
    }
  };

  // Signs in again as an account set aside whose session has ended, from the
  // password typed into its row, and hands it over.
  private signInAs = async (user: string, password: string) => {
    this.page.signingIn = true;
    this.page.error = undefined;
    let session: Session;
    try {
      session = await signInWithPassword(this.config, {
        username: user,
        password,
        client: 'window',
        registrationToken: undefined,
      });
    } catch (e) {
      this.page.error = signInFailed(e);
      return;
    } finally {
      this.page.signingIn = false;
    }
    forgetSwitchRequest();
    adoptSession(session);
    this.page.passwordFor = undefined;
    this.page.state = 'signed-in';
  };

  // Sets the window's account aside and shows the sign-in form.
  private useAnother = () => {
    forgetSwitchRequest();
    setCurrentAside();
    this.page.state = 'signed-out';
  };

  private remove = async (user: string) => {
    await removeAccount(this.config, user);
    this.page.others = otherAccounts();
  };

  private signedIn = (session: Session) => {
    forgetSwitchRequest();
    signedInAs(session.user);
    storeSession(session);
    this.page.state = 'signed-in';
  };
}
