// The protocol of the account list the app's account menu frames: the other
// accounts this browser can switch to (`accounts.js`). The list lives on the
// secure origin because the sessions it holds must: card code runs in the app
// page, and a list drawn there could be read by any card on it.
//
// What the app hears, and what it may ask:
//
// - Every message is exchanged with the app page that framed this one alone:
//   one of the origins the realm server lists in this page's markup, and only
//   the window that is this frame's parent.
// - The app learns how tall the list is (`resize`), that a switch has begun
//   (`switching`), and, once the switch is ready, a single-use Matrix login
//   token for the chosen account (`handoff`): the same token, for the same
//   page, as the sign-in page hands over in the address's fragment. No
//   session, password or list of accounts is ever sent to it.
// - The app tells the frame which account it is signed in as, and that
//   account's display name (`profile`), so the list leaves it out and can
//   show its name once it is set aside. The name is kept only when the window
//   is signed in as that account too (`rememberDisplayName`).
// - When the frame can't finish a switch itself, it asks the app to go to the
//   sign-in page for that account instead (`needs-navigation`), which
//   switches to an account set aside without asking. A hand-off to an app on
//   the user's own machine always goes that way, so the sign-in page can ask
//   the user to confirm it.
//
// The app page's origin is named by the `origin` parameter, in the URL's
// fragment, or in its query when the fragment names none, as the credential
// fields' is.

import { isListedOrigin } from './app-origins.js';

// How long a switch runs before its row says it can take up to a minute.
export const SLOW_SWITCH_MS = 5000;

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
// picked and typed. Everything it reaches outside itself is passed in, so it
// runs, and is tested, without a page.
//
// - `parent`, `appOrigin`, `send(message)`: as the credential fields'.
// - `accounts`: `otherAccounts`, `switchToKept`, `adoptSession` and
//   `rememberDisplayName` from `accounts.js`.
// - `session`: `signInWithPassword` and `loginToken` from `session.js`, and
//   the realm server's `config` they are called with.
// - `handsOffByNavigation`: whether a hand-off to the app page goes through
//   the sign-in page, as one to the user's own machine does.
// - `signInFailed(error)`: the sentence a refused sign-in shows.
// - `onChange()`: called whenever what the list shows changes.
export class AccountFrame {
  /**
   * @param {{
   *   appOrigin: string,
   *   parent: unknown,
   *   send: (message: object) => void,
   *   config: unknown,
   *   accounts: {
   *     otherAccounts: (except?: string) => { user: string, displayName?: string, needsPassword: boolean }[],
   *     switchToKept: (config: unknown, user: string) => Promise<any>,
   *     adoptSession: (session: any) => void,
   *     rememberDisplayName: (user: string, displayName: string) => void,
   *   },
   *   session: {
   *     signInWithPassword: (config: unknown, attributes: any) => Promise<any>,
   *     loginToken: (config: unknown, session: any) => Promise<{ loginToken: string, deviceId?: string }>,
   *   },
   *   handsOffByNavigation?: boolean,
   *   signInFailed?: (error: unknown) => string,
   *   onChange?: () => void,
   *   slowMs?: number,
   * }} options
   */
  constructor({
    appOrigin,
    parent,
    send,
    config,
    accounts,
    session,
    handsOffByNavigation = false,
    signInFailed = () => 'Sign-in failed.',
    onChange = () => {},
    slowMs = SLOW_SWITCH_MS,
  }) {
    this.appOrigin = appOrigin;
    this.parent = parent;
    this.send = send;
    this.config = config;
    this.accounts = accounts;
    this.session = session;
    this.handsOffByNavigation = handsOffByNavigation;
    this.signInFailed = signInFailed;
    this.onChange = onChange;
    this.slowMs = slowMs;

    // The account the app page is signed in as, once it says.
    this.appUser = undefined;
    this.list = [];
    // The account being switched to, and whether that has run long.
    this.switching = undefined;
    this.slow = false;
    // The account whose row is open for its password, and what the last
    // sign-in with it answered.
    this.passwordFor = undefined;
    this.error = undefined;
    this.signingIn = false;
    this.lastHeight = -1;
  }

  ready() {
    this.refresh();
    this.send({ type: 'ready' });
  }

  refresh() {
    this.list = this.accounts.otherAccounts(this.appUser);
    this.onChange();
  }

  // The rows, each with the state it is drawn in.
  get rows() {
    return this.list.map((account) => ({
      ...account,
      state:
        account.user === this.switching
          ? 'switching'
          : account.user === this.passwordFor
            ? 'password'
            : account.needsPassword
              ? 'needs-password'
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

  // Picking an account set aside switches to it in place; one that needs
  // its password opens its row, or closes it again.
  async choose(user) {
    let account = this.list.find((other) => other.user === user);
    if (!account || this.switching) {
      return;
    }
    this.error = undefined;
    if (account.needsPassword) {
      this.passwordFor = this.passwordFor === user ? undefined : user;
      this.onChange();
      return;
    }
    this.passwordFor = undefined;
    if (this.handsOffByNavigation) {
      this.send({ type: 'needs-navigation', user });
      return;
    }
    await this.whileSwitching(user, async () => {
      let session;
      try {
        session = await this.accounts.switchToKept(this.config, user);
      } catch {
        this.send({ type: 'needs-navigation', user });
        return;
      }
      if (!session) {
        // Its session has ended: the row asks for its password.
        this.refresh();
        this.passwordFor = user;
        return;
      }
      await this.handOff(user, session);
    });
  }

  // Signs in again, with the password typed into its row, as an account set
  // aside whose session has ended, and switches to it.
  async signIn(user, password) {
    if (this.signingIn) {
      return;
    }
    this.signingIn = true;
    this.error = undefined;
    this.onChange();
    let session;
    try {
      session = await this.session.signInWithPassword(this.config, {
        username: user,
        password,
        client: 'window',
      });
    } catch (e) {
      this.error = this.signInFailed(e);
      return;
    } finally {
      this.signingIn = false;
      this.onChange();
    }
    this.accounts.adoptSession(session);
    this.passwordFor = undefined;
    if (this.handsOffByNavigation) {
      this.send({ type: 'needs-navigation', user });
      return;
    }
    await this.whileSwitching(user, () => this.handOff(user, session));
  }

  async whileSwitching(user, work) {
    this.switching = user;
    this.slow = false;
    this.send({ type: 'switching', user });
    this.onChange();
    let timer = setTimeout(() => {
      this.slow = true;
      this.onChange();
    }, this.slowMs);
    try {
      await work();
    } finally {
      clearTimeout(timer);
      this.switching = undefined;
      this.slow = false;
      this.onChange();
    }
  }

  // Mints the account's login token, which waits while the Matrix server
  // refuses a second one within its minute, and hands it to the app. A
  // switch that can't be handed over here goes through the sign-in page.
  async handOff(user, session) {
    let minted;
    try {
      minted = await this.session.loginToken(this.config, session);
    } catch {
      this.send({ type: 'needs-navigation', user });
      return;
    }
    this.send({
      type: 'handoff',
      user,
      loginToken: minted.loginToken,
      ...(minted.deviceId ? { deviceId: minted.deviceId } : {}),
      keepWindows: true,
    });
  }
}
