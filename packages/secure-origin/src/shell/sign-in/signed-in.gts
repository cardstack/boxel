// The window, signed in. When this tab's sign-in was started by the app with
// a page to come back to, it hands the sign-in over: a single-use login token,
// carried to that page by navigating there, which the app redeems for a Matrix
// session of its own. A hand-off to a program on the user's own machine waits
// for the user to confirm it. A page that named the account it needs is
// handed a sign-in only by that account: signed in as another, the window
// says so and hands nothing over, and Cancel goes back to that page with no
// login token. When a site started this tab's sign-in to connect its visitor,
// the window asks for a connect session for the site's page and goes back to
// it with that; a site the realm server won't connect ends here, never going
// back. Otherwise the window says it is signed in, and
// offers a link to the key page: the app asks the realm server whether the
// window has a session, rather than hearing it from the window.
import { on } from '@ember/modifier';
import type Owner from '@ember/owner';
import Component from '@glimmer/component';
import { trackedObject } from '@ember/reactive/collections';

import {
  appOrigins,
  forgetReturn,
  handOffURL,
  needsConfirmation,
  pendingReturn,
  pendingReturnUser,
  withoutHandOff,
} from '../../security/app-handoff.js';
import {
  connectedURL,
  forgetConnect,
  isConnectRefusal,
  mintConnectSession,
  pendingConnect,
} from '../../security/connect.js';
import {
  loginToken,
  readConfig,
  storedSession,
} from '../../security/session.js';
import AuthButton from '../../components/auth-button.gts';
import AuthContainer from '../../components/auth-container.gts';
import BusyMessage from '../../components/busy-message.gts';
import { navigation } from '../navigation.js';
import { asSentence } from '../sign-in-copy.js';
import { pageURL } from '../urls.js';

import MessagePage from './message-page.gts';

type State =
  | { name: 'signed-in' }
  | { name: 'confirming'; target: string; origin: string }
  | { name: 'handing-off' }
  | { name: 'confirming-connect'; host: string }
  | { name: 'connecting' }
  | { name: 'connect-refused' }
  | { name: 'wrong-account'; signedInAs: string; wanted: string }
  | { name: 'failed'; error: string };

export default class SignedIn extends Component {
  <template>
    {{#if this.confirming}}
      <MessagePage @heading='Continue to {{this.confirming.origin}}?'>
        <p class='info' data-test-secure-loopback-confirm>
          A program on this computer at
          {{this.confirming.origin}}
          wants to sign in to Boxel as you. Continue only if you started this
          sign-in from that program.
        </p>
        <div class='button-wrapper'>
          <AuthButton
            type='button'
            @variant='primary'
            data-test-secure-loopback-continue
            {{on 'click' this.confirm}}
          >Continue</AuthButton>
          <AuthButton
            type='button'
            @variant='secondary'
            data-test-secure-loopback-cancel
            {{on 'click' this.cancel}}
          >Cancel</AuthButton>
        </div>
      </MessagePage>
    {{else if this.confirmingConnect}}
      <MessagePage @heading='Connect to {{this.confirmingConnect.host}}?'>
        <p class='info' data-test-secure-connect-confirm>
          The site at
          {{this.confirmingConnect.host}}
          wants to use your Boxel account. It can act as you in its own
          workspace, and nowhere else. Continue only if you meant to connect
          this site.
        </p>
        <div class='button-wrapper'>
          <AuthButton
            type='button'
            @variant='primary'
            data-test-secure-connect-continue
            {{on 'click' this.connectSite}}
          >Connect</AuthButton>
          <AuthButton
            type='button'
            @variant='secondary'
            data-test-secure-connect-cancel
            {{on 'click' this.cancelConnect}}
          >Cancel</AuthButton>
        </div>
      </MessagePage>
    {{else if this.wrongAccount}}
      <MessagePage @heading='Signed in as another account' @focus={{true}}>
        <p class='info' data-test-secure-wrong-account>
          You’re signed in as
          <span class='user-id'>{{this.wrongAccount.signedInAs}}</span>, but the
          page that sent you here needs
          <span class='user-id'>{{this.wrongAccount.wanted}}</span>. Sign in as
          that account to continue.
        </p>
        <div class='button-wrapper'>
          <AuthButton
            @href={{this.signInPage}}
            @variant='primary'
            data-test-secure-wrong-account-sign-in
          >Sign in as another account</AuthButton>
          <AuthButton
            type='button'
            @variant='secondary'
            data-test-secure-wrong-account-cancel
            {{on 'click' this.keepAccount}}
          >Cancel</AuthButton>
        </div>
      </MessagePage>
    {{else if this.handingOff}}
      <AuthContainer>
        <BusyMessage @title='Signing you in…' data-test-secure-handing-off />
      </AuthContainer>
    {{else if this.connecting}}
      <AuthContainer>
        <BusyMessage @title='Connecting you…' data-test-secure-connecting />
      </AuthContainer>
    {{else if this.connectRefused}}
      <MessagePage @heading='This site can’t connect' @focus={{true}}>
        <p class='info' data-test-secure-connect-refused>
          The site that sent you here isn’t set up to let visitors connect their
          Boxel account. Nothing was shared with it. You can close this window.
        </p>
      </MessagePage>
    {{else if this.failure}}
      <MessagePage @heading='That didn’t work'>
        <div class='error' role='alert' data-test-secure-error>
          {{this.failure.error}}
        </div>
        <div class='button-wrapper'>
          <AuthButton
            type='button'
            @variant='secondary'
            data-test-secure-handoff-retry
            {{on 'click' this.retry}}
          >Try again</AuthButton>
        </div>
      </MessagePage>
    {{else}}
      <MessagePage @heading='You’re signed in to Boxel'>
        <p class='info' data-test-secure-signed-in>You can close this window.</p>
        <div class='button-wrapper'>
          <AuthButton
            @href={{this.keyPage}}
            @variant='secondary'
            data-test-secure-manage-keys
          >Manage your keys</AuthButton>
        </div>
      </MessagePage>
    {{/if}}

    <style scoped>
      .info {
        margin-top: 0;
        margin-bottom: var(--boxel-sp-sm);
        letter-spacing: var(--boxel-lsp);
        line-height: 20px;
        color: var(--foreground);
      }
      .user-id {
        font-weight: 600;
        overflow-wrap: anywhere;
      }
      .error {
        color: var(--destructive-ink);
        padding: 0;
        font: 500 var(--boxel-font-xs);
        margin: var(--boxel-sp-2xs) auto 0 auto;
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
  </template>

  private config = readConfig();
  // The key page is a link away, never where signing in lands: a sign-in
  // the app started hands back to the app, and one that didn't ends here.
  private keyPage = pageURL('keys');
  // Back to this page's sign-in, where the window offers the form for the
  // account the page to go back to needs.
  private signInPage = pageURL('sign-in');
  private target = pendingReturn(appOrigins(this.config));
  private wanted = this.target ? pendingReturnUser() : undefined;
  private connect = pendingConnect();
  private page = trackedObject<{ state: State }>({
    state: { name: 'signed-in' },
  });

  constructor(owner: Owner, args: object) {
    super(owner, args);
    if (this.connect) {
      // A link can start a connect for any site, so the visitor confirms
      // which one before anything is shared with it.
      this.page.state = {
        name: 'confirming-connect',
        host: new URL(this.connect.page).host,
      };
      return;
    }
    if (!this.target) {
      return;
    }
    if (this.isWrongAccount()) {
      return;
    }
    if (needsConfirmation(this.target, this.config)) {
      this.page.state = {
        name: 'confirming',
        target: this.target,
        origin: new URL(this.target).origin,
      };
      return;
    }
    this.handOff();
  }

  private get confirming() {
    return this.page.state.name === 'confirming' ? this.page.state : undefined;
  }

  private get handingOff() {
    return this.page.state.name === 'handing-off';
  }

  private get wrongAccount() {
    return this.page.state.name === 'wrong-account'
      ? this.page.state
      : undefined;
  }

  // Whether the window's session is another account than the one the page to
  // go back to needs, saying so when it is. Checked again just before a
  // hand-off, since another tab may have signed the window in as someone else.
  private isWrongAccount(): boolean {
    let session = storedSession();
    if (!this.wanted || !session || session.user === this.wanted) {
      return false;
    }
    this.page.state = {
      name: 'wrong-account',
      signedInAs: session.user,
      wanted: this.wanted,
    };
    return true;
  }

  private get confirmingConnect() {
    return this.page.state.name === 'confirming-connect'
      ? this.page.state
      : undefined;
  }

  private cancelConnect = () => {
    forgetConnect();
    this.page.state = { name: 'signed-in' };
  };

  private get connecting() {
    return this.page.state.name === 'connecting';
  }

  private get connectRefused() {
    return this.page.state.name === 'connect-refused';
  }

  private get failure() {
    return this.page.state.name === 'failed' ? this.page.state : undefined;
  }

  private confirm = () => this.handOff();

  private retry = () => (this.connect ? this.connectSite() : this.handOff());

  // Declining a loopback hand-off leaves the user signed in here, handing
  // nothing over.
  private cancel = () => {
    forgetReturn();
    this.page.state = { name: 'signed-in' };
  };

  // Keeping the window's account, when the page to go back to needs another,
  // goes back to that page with no login token.
  private keepAccount = () => {
    let target = this.target;
    forgetReturn();
    if (target) {
      navigation.replace(withoutHandOff(target));
      return;
    }
    this.page.state = { name: 'signed-in' };
  };

  private handOff = async () => {
    let target = this.target;
    let session = storedSession();
    if (!target || !session) {
      this.page.state = { name: 'signed-in' };
      return;
    }
    if (this.isWrongAccount()) {
      return;
    }
    this.page.state = { name: 'handing-off' };
    let minted;
    try {
      minted = await loginToken(this.config, session);
    } catch (e: any) {
      if (e.code === 'signed-out') {
        // The session ended since the window checked it, as signing out in
        // another tab ends it: sign in again, and the hand-off this tab is
        // waiting on follows.
        navigation.replace(pageURL('sign-in'));
        return;
      }
      this.page.state = { name: 'failed', error: asSentence(e.message) };
      return;
    }
    forgetReturn();
    // Replaced, not pushed: Back from the app mustn't land on this page, nor
    // on the app's address with the spent token in it.
    navigation.replace(handOffURL(target, minted.loginToken, minted.deviceId));
  };

  private connectSite = async () => {
    let connect = this.connect;
    if (!connect || !storedSession()) {
      this.page.state = { name: 'signed-in' };
      return;
    }
    this.page.state = { name: 'connecting' };
    let minted;
    try {
      minted = await mintConnectSession(this.config, connect.page);
    } catch (e: any) {
      if (e.code === 'signed-out') {
        // Signed in again, the connect this tab is waiting on follows.
        navigation.replace(pageURL('sign-in'));
        return;
      }
      if (isConnectRefusal(e)) {
        forgetConnect();
        this.page.state = { name: 'connect-refused' };
        return;
      }
      this.page.state = { name: 'failed', error: asSentence(e.message) };
      return;
    }
    forgetConnect();
    // Replaced, not pushed: Back from the site mustn't land on this page.
    navigation.replace(connectedURL(connect.page, minted.token, connect.nonce));
  };
}
