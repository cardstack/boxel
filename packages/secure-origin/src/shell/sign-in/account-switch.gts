// The sign-in page while the app switches accounts (ADR 060): opened with
// `switch=1` and the account to switch to (`user`), or with `switch=add` to
// add another account. Only while the account switcher is on.
//
// A switch sets the window's session aside as a kept account, makes the
// account it switches to the window's own, and hands that account to the app
// with a hand-off token (`SignedIn` with `@switching`). When that account's
// kept session has ended, or the browser doesn't keep it, the user signs in
// as it here first; signing in as anyone else ends that session and says so.
//
// An add shows the sign-in form, unless the browser already keeps as many
// accounts as it may. The window keeps its session until another signs in,
// so opening this page alone sets nothing aside. Signing in as an
// account the browser already has switches to it and says so; signing in as
// the account the app is on says so, and offers to sign in as another or go
// back. The app names that account (`current`), since the window may hold no
// session of its own to tell by.
//
// `switch=1` with no account shows the kept accounts to pick from.
//
// A kept account named in the address is switched to only once the user
// confirms it here: card code can open this page naming any kept account, and
// only a click on this page, which nothing can frame, is the user's own
// choice (ADR 005 §1.7). A pick from the list here is that choice already.
//
// Going back, by Cancel, returns the window to the account it had when the
// switch began and the user to the app with nothing handed over. A reload
// carries on from where the switch was: what it began from is kept in this
// tab (`beginSwitch`).
import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import type Owner from '@ember/owner';
import Component from '@glimmer/component';
import { trackedObject } from '@ember/reactive/collections';

import {
  MAX_ACCOUNTS,
  adoptSession,
  appAccount,
  atLimit,
  beginSwitch,
  displayNameOf,
  forgetAlreadyHere,
  forgetSwitchRequest,
  isInBrowser,
  noteAlreadyHere,
  otherAccounts,
  switchBegun,
  switchRequest,
  switchTo,
  switchToKept,
  takeOtherAccount,
  wasAlreadyHere,
} from '../../security/accounts.js';
import {
  appOrigins,
  forgetReturn,
  keepReturn,
  pendingReturn,
  pendingReturnUser,
  withoutHandOff,
} from '../../security/app-handoff.js';
import {
  endSession,
  liveSession,
  readConfig,
  storedSession,
} from '../../security/session.js';
import type { Session } from '../../security/session.js';
import AccountRow from '../../components/account-row.gts';
import AuthButton from '../../components/auth-button.gts';
import AuthContainer from '../../components/auth-container.gts';
import BusyMessage from '../../components/busy-message.gts';
import { navigation } from '../navigation.js';

import MessagePage from './message-page.gts';
import SignedIn from './signed-in.gts';
import SignInForm from './sign-in-form.gts';

type State =
  | { name: 'starting' }
  | { name: 'handing-off'; note?: string }
  | { name: 'confirm'; user: string; displayName?: string }
  | { name: 'sign-in-again'; user: string }
  | { name: 'other-account'; signedInAs: string; wanted: string }
  | { name: 'add' }
  | { name: 'already-using'; user: string }
  | { name: 'at-limit' }
  | { name: 'choose' };

export default class AccountSwitch extends Component {
  <template>
    {{#if this.handingOff}}
      <SignedIn
        @switching={{true}}
        @switchNote={{this.handingOff.note}}
        @onCancel={{this.goBack}}
      />
    {{else if this.confirming}}
      <MessagePage @heading='Switch accounts?' @focus={{true}}>
        <p class='info' data-test-secure-switch-confirm>
          Switch to
          {{#if this.confirming.displayName}}
            {{this.confirming.displayName}}
            (<span class='user-id'>{{this.confirming.user}}</span>)?
          {{else}}
            <span class='user-id'>{{this.confirming.user}}</span>?
          {{/if}}
          Continue only if you chose this account.
        </p>
        <div class='button-wrapper'>
          <AuthButton
            type='button'
            @variant='primary'
            data-test-secure-switch-confirm-continue
            {{on 'click' this.confirmSwitch}}
          >Switch</AuthButton>
          <AuthButton
            type='button'
            @variant='secondary'
            data-test-secure-switch-cancel
            {{on 'click' this.goBack}}
          >Cancel</AuthButton>
        </div>
      </MessagePage>
    {{else if this.signInAgain}}
      <AuthContainer>
        <SignInForm
          @config={{this.config}}
          @client='window'
          @username={{this.signInAgain.user}}
          @chooseGoogleAccount={{true}}
          @onSignedIn={{this.signedIn}}
          @onCancel={{this.goBack}}
        >
          <:intro>
            <p class='intro-text' data-test-secure-switch-sign-in-again>
              Sign in again as
              <span class='user-id'>{{this.signInAgain.user}}</span>
              to switch to it.
            </p>
          </:intro>
        </SignInForm>
      </AuthContainer>
    {{else if this.otherAccount}}
      <MessagePage @heading='That’s another account' @focus={{true}}>
        <p class='info' data-test-secure-switch-other-account>
          You signed in as
          <span class='user-id'>{{this.otherAccount.signedInAs}}</span>, not
          <span class='user-id'>{{this.otherAccount.wanted}}</span>, so that
          sign-in was ended.
        </p>
        <div class='button-wrapper'>
          <AuthButton
            type='button'
            @variant='primary'
            data-test-secure-switch-try-again
            {{on 'click' this.tryAgain}}
          >Try again</AuthButton>
          <AuthButton
            type='button'
            @variant='secondary'
            data-test-secure-switch-cancel
            {{on 'click' this.goBack}}
          >Cancel</AuthButton>
        </div>
      </MessagePage>
    {{else if (this.is 'add')}}
      <AuthContainer>
        <SignInForm
          @config={{this.config}}
          @client='window'
          @chooseGoogleAccount={{true}}
          @onSignedIn={{this.signedIn}}
          @onCancel={{this.goBack}}
        >
          <:intro>
            <p class='intro-text' data-test-secure-switch-add>
              Sign in to another account to add it to this browser.
            </p>
          </:intro>
        </SignInForm>
      </AuthContainer>
    {{else if this.alreadyUsing}}
      <MessagePage @heading='This account is already signed in' @focus={{true}}>
        <p class='info' data-test-secure-switch-already-using>
          <span class='user-id'>{{this.alreadyUsing.user}}</span>
          is already signed in here. To add another account, sign in with a
          different one.
        </p>
        <div class='button-wrapper'>
          <AuthButton
            type='button'
            @variant='primary'
            data-test-secure-switch-add-different
            {{on 'click' this.addDifferent}}
          >Sign in with a different account</AuthButton>
          <AuthButton
            type='button'
            @variant='secondary'
            data-test-secure-switch-cancel
            {{on 'click' this.goBack}}
          >Go back</AuthButton>
        </div>
      </MessagePage>
    {{else if (this.is 'at-limit')}}
      <MessagePage @heading='This browser has {{MAX_ACCOUNTS}} accounts'>
        <p class='info' data-test-secure-switch-at-limit>
          Sign out of an account to add another.
        </p>
        <div class='button-wrapper'>
          <AuthButton
            type='button'
            @variant='secondary'
            data-test-secure-switch-cancel
            {{on 'click' this.goBack}}
          >Go back</AuthButton>
        </div>
      </MessagePage>
    {{else if (this.is 'choose')}}
      <MessagePage @heading='Switch accounts'>
        {{#if this.choices.length}}
          <ul class='accounts' aria-label='Accounts' data-test-secure-chooser>
            {{#each this.choices key='user' as |account|}}
              <li>
                <AccountRow
                  @user={{account.user}}
                  @displayName={{account.displayName}}
                  @state={{if account.needsSignIn 'needs-sign-in' 'kept'}}
                  @onPick={{fn this.choose account.user}}
                />
              </li>
            {{/each}}
          </ul>
        {{else}}
          <p class='info' data-test-secure-chooser-empty>No other accounts in
            this browser</p>
        {{/if}}
        <div class='button-wrapper'>
          <AuthButton
            type='button'
            @variant='secondary'
            data-test-secure-switch-cancel
            {{on 'click' this.goBack}}
          >Cancel</AuthButton>
        </div>
      </MessagePage>
    {{else}}
      <AuthContainer>
        <BusyMessage
          @title='Switching accounts…'
          data-test-secure-switch-starting
        />
      </AuthContainer>
    {{/if}}

    <style scoped>
      .intro-text,
      .info {
        margin: 0;
        color: var(--foreground);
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
        justify-content: center;
        align-items: center;
        gap: var(--boxel-sp-sm);
      }
    </style>
  </template>

  private config = readConfig();
  private page = trackedObject<{ state: State }>({
    state: { name: 'starting' },
  });

  constructor(owner: Owner, args: object) {
    super(owner, args);
    void this.start();
  }

  private is = (name: State['name']) => this.page.state.name === name;

  private get handingOff() {
    return this.page.state.name === 'handing-off' ? this.page.state : undefined;
  }

  private get confirming() {
    return this.page.state.name === 'confirm' ? this.page.state : undefined;
  }

  // The account the user chose on this page, by a pick from its list or by
  // confirming the one the address named.
  private chosen: string | undefined;

  private get signInAgain() {
    return this.page.state.name === 'sign-in-again'
      ? this.page.state
      : undefined;
  }

  private get otherAccount() {
    return this.page.state.name === 'other-account'
      ? this.page.state
      : undefined;
  }

  private get alreadyUsing() {
    return this.page.state.name === 'already-using'
      ? this.page.state
      : undefined;
  }

  private get choices() {
    return otherAccounts();
  }

  private get wanted() {
    return pendingReturnUser();
  }

  private async start() {
    let request = switchRequest();
    let begun = switchBegun();
    if (request === 'add') {
      await this.startAdd(begun);
      return;
    }
    let wanted = this.wanted;
    if (!wanted) {
      this.page.state = { name: 'choose' };
      return;
    }
    // Back from a Google sign-in as another account, which the callback
    // ended.
    let signedInAs = takeOtherAccount();
    if (signedInAs) {
      this.page.state = { name: 'other-account', signedInAs, wanted };
      return;
    }
    if (!begun) {
      beginSwitch(storedSession()?.user);
    }
    let current = await liveSession(this.config);
    if (current?.user === wanted) {
      this.handOff();
      return;
    }
    let keptLive = otherAccounts().some(
      (account) => account.user === wanted && !account.needsSignIn,
    );
    // An account that needs signing in again is chosen by signing in as it.
    if (keptLive && this.chosen !== wanted) {
      this.page.state = {
        name: 'confirm',
        user: wanted,
        displayName: displayNameOf(wanted),
      };
      return;
    }
    if (await switchToKept(this.config, wanted)) {
      this.handOff();
      return;
    }
    // The browser doesn't keep the account, or its kept session has ended.
    // An account it doesn't keep is one more, which a browser at its limit
    // can't take.
    if (!isInBrowser(wanted) && atLimit()) {
      this.page.state = { name: 'at-limit' };
      return;
    }
    // The window keeps its session until the user signs in as `wanted`:
    // `adoptSession` sets it aside then.
    this.page.state = { name: 'sign-in-again', user: wanted };
  }

  private async startAdd(begun: { from?: string } | undefined) {
    if (begun) {
      // Back from Google, or reloaded. The window is signed in as the account
      // just added, or still as the one the add began from: that one is an
      // add only once a sign-in has found it already here.
      let current = await liveSession(this.config);
      if (current && (current.user !== begun.from || wasAlreadyHere())) {
        this.addedAccount(current, begun.from);
        return;
      }
      this.page.state = { name: 'add' };
      return;
    }
    if (atLimit()) {
      this.page.state = { name: 'at-limit' };
      return;
    }
    // The window keeps its session until another signs in: `adoptSession`
    // sets it aside then.
    beginSwitch(storedSession()?.user);
    this.page.state = { name: 'add' };
  }

  private handOff(note?: string) {
    this.page.state = { name: 'handing-off', note };
  }

  private signedIn = (session: Session) => {
    if (switchRequest() === 'add') {
      if (adoptSession(this.config, session)) {
        noteAlreadyHere();
      }
      this.addedAccount(session, switchBegun()?.from);
      return;
    }
    let wanted = this.wanted;
    if (wanted && session.user !== wanted) {
      // Not the account the app asked for: never kept, and ended, so the
      // browser holds no session the user didn't mean to add.
      void endSession(this.config, session).catch(() => undefined);
      this.page.state = {
        name: 'other-account',
        signedInAs: session.user,
        wanted,
      };
      return;
    }
    adoptSession(this.config, session);
    this.handOff();
  };

  // An add signed in as `session`'s account. The account the app is already
  // on is no account to add, and the page says so; any other is switched to.
  // The app names its account (`current`); the window's own account stands in
  // only when it doesn't, since after a failed switch the window holds an
  // account the app never took.
  private addedAccount(session: Session, from: string | undefined) {
    if (session.user === (appAccount() ?? from)) {
      this.page.state = { name: 'already-using', user: session.user };
      return;
    }
    this.handOff(
      wasAlreadyHere()
        ? `${session.user} was already in this browser.`
        : undefined,
    );
  }

  // The add starts again from the account the window now holds, so a reload
  // shows the form rather than this page again. A browser already at its
  // limit shows the limit instead, as opening the add does.
  private addDifferent = () => {
    forgetAlreadyHere();
    beginSwitch(storedSession()?.user);
    this.page.state = { name: atLimit() ? 'at-limit' : 'add' };
  };

  private tryAgain = () => {
    let wanted = this.wanted;
    if (wanted) {
      this.page.state = { name: 'sign-in-again', user: wanted };
    }
  };

  private confirmSwitch = () => {
    this.chosen = this.confirming?.user;
    this.page.state = { name: 'starting' };
    void this.start();
  };

  private choose = (user: string) => {
    this.chosen = user;
    keepReturn(pendingReturn(appOrigins(this.config)), user);
    this.page.state = { name: 'starting' };
    void this.start();
  };

  // Back to the app with nothing handed over, the window signed in as the
  // account it had when the switch began.
  private goBack = () => {
    let from = switchBegun()?.from;
    if (from && storedSession()?.user !== from) {
      switchTo(from);
    }
    this.leave();
  };

  private leave() {
    let target = pendingReturn(appOrigins(this.config));
    forgetSwitchRequest();
    forgetReturn();
    if (target) {
      navigation.replace(withoutHandOff(target));
    }
  }
}
