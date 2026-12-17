// The protocol of the account list the app's account menu frames: the other
// accounts this browser keeps (`accounts.js`). The list lives on the secure
// origin because the sessions it holds must: card code runs in the app page,
// and a list drawn there could be read by any card on it (ADR 005 §1.4).
//
// What the app hears, and what it may ask:
//
// - Every message is exchanged with the app page that framed this one alone:
//   one of the origins the realm server lists in this page's markup, and only
//   the window that is this frame's parent.
// - The app learns how tall the list is (`resize`), whether the browser keeps
//   any other account and whether it is at its limit (`accounts`, two
//   yes-or-no facts, so the menu can label Sign out and Add another account),
//   and which account the user picked (`needs-navigation`). It then sends the
//   user to the secure sign-in page to switch to that account (ADR 060): the
//   frame never switches in place and never hands the app a token. No
//   session, password or list of accounts is ever sent to it.
// - The app tells the frame which account it is signed in as, and that
//   account's display name (`profile`), so the list leaves it out and can show
//   its name once it is set aside. The name is kept only when the window is
//   signed in as that account too (`rememberDisplayName`).
// - Signing out of one kept account ("Sign out of this account") happens here,
//   on this origin, where its session is.
//
// The app page frames this list, and card code runs in that page, so it can
// cover the list and steer a click onto a row. That is accepted: a click
// there can only pick an account, which the sign-in page then asks the user
// to confirm (ADR 005 §1.7), or sign out of a kept account, which ends that
// session and leaves the user to sign in to it again. No click here reveals
// a session or switches the window.
//
// The app page's origin is named by the `origin` parameter, in the URL's
// fragment, or in its query when the fragment names none, as the credential
// fields' is.

import { isListedOrigin } from './app-origins.js';

// The app page's origin, read from the frame's URL.
export function readParams(href) {
  let url = new URL(href);
  let fragmentParams = new URLSearchParams(url.hash.slice(1));
  let params = fragmentParams.has('origin') ? fragmentParams : url.searchParams;
  return { appOrigin: params.get('origin') };
}

// The app origins the frame may talk to, from the page's markup.
export function readAppOrigins(doc = document) {
  return (
    doc
      .querySelector('meta[name="boxel-app-origins"]')
      ?.getAttribute('content')
      ?.split(/\s+/)
      .filter(Boolean) ?? []
  );
}

// Only an app page on one of the listed origins, framing this one, is ever
// talked to. `frame-ancestors` already refuses any other page.
export function mayStart({ appOrigin, appOrigins, framed }) {
  return Boolean(appOrigin && isListedOrigin(appOrigin, appOrigins) && framed);
}

// The frame's side of the conversation, and the list's state. It draws
// nothing: `src/accounts/` renders the rows from it and reports what is
// picked. Everything it reaches outside itself is passed in, so it runs, and
// is tested, without a page.
//
// - `parent`, `appOrigin`, `send(message)`: as the credential fields'.
// - `accounts`: `otherAccounts`, `atLimit`, `removeAccount` and
//   `rememberDisplayName` from `accounts.js`.
// - `config`: the realm server's, which `removeAccount` ends a session with.
// - `onChange()`: called whenever what the list shows changes.
export class AccountFrame {
  /**
   * @param {{
   *   appOrigin: string,
   *   parent: unknown,
   *   send: (message: object) => void,
   *   config: unknown,
   *   accounts: {
   *     otherAccounts: (except?: string) => { user: string, displayName?: string, needsSignIn: boolean }[],
   *     atLimit: () => boolean,
   *     removeAccount: (config: unknown, user: string) => Promise<void>,
   *     rememberDisplayName: (user: string, displayName: string) => void,
   *   },
   *   onChange?: () => void,
   * }} options
   */
  constructor({ appOrigin, parent, send, config, accounts, onChange }) {
    this.appOrigin = appOrigin;
    this.parent = parent;
    this.send = send;
    this.config = config;
    this.accounts = accounts;
    this.onChange = onChange ?? (() => {});

    // The account the app page is signed in as, once it says.
    this.appUser = undefined;
    /** @type {{ user: string, displayName?: string, needsSignIn: boolean }[]} */
    this.list = [];
    // The account the user picked, while the app navigates away.
    this.picked = undefined;
    // Accounts being signed out of.
    this.removing = new Set();
    this.lastHeight = -1;
    this.lastFacts = undefined;
  }

  ready() {
    this.refresh();
    this.send({ type: 'ready' });
  }

  // Reads the accounts again, and tells the app the two facts it shows when
  // they change.
  refresh() {
    this.list = this.accounts.otherAccounts(this.appUser);
    let facts = {
      hasKept: this.list.length > 0,
      atLimit: this.accounts.atLimit(),
    };
    if (
      this.lastFacts?.hasKept !== facts.hasKept ||
      this.lastFacts?.atLimit !== facts.atLimit
    ) {
      this.lastFacts = facts;
      this.send({ type: 'accounts', ...facts });
    }
    this.onChange();
  }

  // The rows, each with the state it is drawn in.
  get rows() {
    return this.list.map((account) => ({
      ...account,
      state:
        account.user === this.picked
          ? 'switching'
          : this.removing.has(account.user)
            ? 'removing'
            : account.needsSignIn
              ? 'needs-sign-in'
              : 'kept',
    }));
  }

  sendSize(height) {
    if (height !== this.lastHeight) {
      this.lastHeight = height;
      this.send({ type: 'resize', height });
    }
  }

  receive(event) {
    if (event.source !== this.parent || event.origin !== this.appOrigin) {
      return;
    }
    let message = event.data;
    if (!message || typeof message !== 'object') {
      return;
    }
    if (message.type === 'profile' && typeof message.user === 'string') {
      this.appUser = message.user;
      if (typeof message.displayName === 'string') {
        this.accounts.rememberDisplayName(message.user, message.displayName);
      }
      this.refresh();
    }
  }

  // Picking an account asks the app to send the user to the sign-in page to
  // switch to it, whether its session is kept or it needs signing in again:
  // the sign-in page tells them apart.
  choose(user) {
    if (
      this.picked ||
      this.removing.has(user) ||
      !this.list.some((account) => account.user === user)
    ) {
      return;
    }
    this.picked = user;
    this.onChange();
    this.send({ type: 'needs-navigation', user });
  }

  // "Sign out of this account": forgets the kept account and ends its session.
  async remove(user) {
    if (this.removing.has(user) || this.picked === user) {
      return;
    }
    this.removing.add(user);
    this.onChange();
    try {
      await this.accounts.removeAccount(this.config, user);
    } finally {
      this.removing.delete(user);
      this.refresh();
    }
  }
}
