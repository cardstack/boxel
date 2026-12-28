// The window, signed in. When this tab's sign-in was started by the app with
// a page to come back to, it hands the sign-in over: a single-use login token,
// carried to that page by navigating there, which the app redeems for a Matrix
// session of its own. A hand-off to a program on the user's own machine waits
// for the user to confirm it. A page that named the account it needs is
// handed a sign-in only by that account: signed in as another, the window
// says so and hands nothing over, and Cancel goes back to that page with no
// login token. When a site started this tab's sign-in to connect its
// visitor, the window asks for consent instead (`connect-consent.gts`).
// Otherwise the window says it is signed in, and
// offers a link to the key page: the app asks the realm server whether the
// window has a session, rather than hearing it from the window.
//
// A switch of accounts (`@switching`) hands over a hand-off token instead of
// a login token (ADR 061 §1.1), with the account it signs in as, and tells
// the app to keep the window's other sessions when it signs out the account
// it is leaving.
import { on } from '@ember/modifier';
import type Owner from '@ember/owner';
import Component from '@glimmer/component';
import { trackedObject } from '@ember/reactive/collections';

import { forgetSwitchRequest } from '../../security/accounts.js';
import {
  appOrigins,
  forgetReturn,
  handOffSwitchURL,
  handOffURL,
  needsConfirmation,
  pendingReturn,
  pendingReturnUser,
  withoutHandOff,
} from '../../security/app-handoff.js';
import {
  handoffToken,
  loginToken,
  readConfig,
  storedSession,
} from '../../security/session.js';
import { pendingConnect } from '../../security/connect.js';
import AuthButton from '../../components/auth-button.gts';
import AuthContainer from '../../components/auth-container.gts';
import BusyMessage from '../../components/busy-message.gts';
import { navigation } from '../navigation.js';
import { asSentence } from '../sign-in-copy.js';
import { pageURL } from '../urls.js';

import ConnectConsent from './connect-consent.gts';
import MessagePage from './message-page.gts';

type State =
  | { name: 'signed-in' }
  | { name: 'confirming'; target: string; origin: string }
  | { name: 'handing-off' }
  | { name: 'wrong-account'; signedInAs: string; wanted: string }
  | { name: 'failed'; error: string };

interface Signature {
  Args: {
    switching?: boolean;
    // A line under "Switching to…", such as that the account was already in
    // this browser.
    switchNote?: string;
    // Offered beside Try again when a hand-off fails, so a switch can be left
    // with the window back on the account it began from.
    onCancel?: () => void;
  };
}

export default class SignedIn extends Component<Signature> {
  <template>
    {{#if this.connect}}
      <ConnectConsent @connect={{this.connect}} />
    {{else if this.confirming}}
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
        {{#if @switching}}
          <BusyMessage
            @title={{this.switchingTitle}}
            data-test-secure-switching
          />
          {{#if @switchNote}}
            <p class='info note' data-test-secure-switch-note>
              {{@switchNote}}
            </p>
          {{/if}}
        {{else}}
          <BusyMessage @title='Signing you in…' data-test-secure-handing-off />
        {{/if}}
      </AuthContainer>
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
            {{on 'click' this.handOff}}
          >Try again</AuthButton>
          {{#if @onCancel}}
            <AuthButton
              type='button'
              @variant='secondary'
              data-test-secure-handoff-cancel
              {{on 'click' @onCancel}}
            >Cancel</AuthButton>
          {{/if}}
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
      .note {
        margin-top: var(--boxel-sp-sm);
        text-align: center;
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
  // A connect replaces any `return` when it is kept, so the two never meet.
  private connect = pendingConnect();
  private page = trackedObject<{ state: State }>({
    state: { name: 'signed-in' },
  });

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    if (this.connect || !this.target) {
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

  private get switchingTitle() {
    let user = storedSession()?.user;
    return user ? `Switching to ${user}…` : 'Switching accounts…';
  }

  private get failure() {
    return this.page.state.name === 'failed' ? this.page.state : undefined;
  }

  private confirm = () => this.handOff();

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
    let url: string;
    try {
      if (this.args.switching) {
        let minted = await handoffToken(this.config, session);
        url = handOffSwitchURL(target, {
          handoffToken: minted.handoffToken,
          userId: session.user,
          deviceId: minted.deviceId,
        });
      } else {
        let minted = await loginToken(this.config, session);
        url = handOffURL(target, minted.loginToken, minted.deviceId);
      }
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
    forgetSwitchRequest();
    // Replaced, not pushed: Back from the app mustn't land on this page, nor
    // on the app's address with the spent token in it.
    navigation.replace(url);
  };
}
