// Accounts the user has switched away from in this browser, kept so they can
// switch back without signing in again. This is the account chooser other
// identity providers offer ("Choose an account"), mapped onto the secure
// window: the window still has exactly one session of its own (`session.js`),
// and the accounts set aside here are sessions it held before.
//
// An account is set aside only by the user's own choice: picking another
// account, or "Use another account" ("Add another account" in the app). A
// browser whose user never does keeps nothing here, and the window behaves as
// it did before there was a chooser.
//
// The sessions stay on this origin, as the window's own does, so card code in
// the app page can't read them; the app's account menu shows them in a frame
// on this origin (`account-frame.js`). A session set aside is no longer bound
// to an app session (the app signs the account's device out when it
// switches), so the realm server doesn't renew it and it ends at its stored
// expiry, a week at most after it was signed in. The account stays listed
// after that, with no session, as one that needs its password again.
//
// Display names are kept beside the accounts, by account, only so a list can
// show them. They are cosmetic: the app tells the frame the name of the
// account it is signed in as, and nothing here relies on one.

import {
  endSession,
  forgetSession,
  liveSession,
  storedSession,
  storeSession,
} from './session.js';

const ACCOUNTS_KEY = 'boxel-secure-accounts';
const NAMES_KEY = 'boxel-secure-account-names';
// This tab was sent here to switch accounts (`switch` in the address's
// fragment), kept across the pages of one sign-in as `return` is: `1` for the
// chooser, `add` to sign in as another account straight away.
const SWITCH_KEY = 'boxel-secure-switch';
// A session this close to its end is treated as already ended, as the
// window's own is.
const EXPIRY_MARGIN_MS = 60 * 1000;

function isSession(value) {
  return (
    value &&
    typeof value === 'object' &&
    typeof value.token === 'string' &&
    typeof value.user === 'string' &&
    typeof value.expiresAt === 'string'
  );
}

function hasExpired(session) {
  let end = Date.parse(session.expiresAt);
  return !Number.isFinite(end) || end - EXPIRY_MARGIN_MS <= Date.now();
}

// The accounts set aside, by account: `{ user, session }`, where `session` is
// undefined for an account whose session has ended.
function read() {
  let stored;
  try {
    stored = JSON.parse(localStorage.getItem(ACCOUNTS_KEY) ?? '{}');
  } catch {
    return {};
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return {};
  }
  let accounts = {};
  for (let [user, record] of Object.entries(stored)) {
    if (!record || typeof record !== 'object' || record.user !== user) {
      continue;
    }
    accounts[user] = {
      user,
      session: isSession(record) && !hasExpired(record) ? record : undefined,
    };
  }
  return accounts;
}

function write(accounts) {
  let records = Object.fromEntries(
    Object.values(accounts).map(({ user, session }) => [
      user,
      session ?? { user },
    ]),
  );
  if (Object.keys(records).length === 0) {
    localStorage.removeItem(ACCOUNTS_KEY);
  } else {
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(records));
  }
}

function readNames() {
  try {
    let names = JSON.parse(localStorage.getItem(NAMES_KEY) ?? '{}');
    return names && typeof names === 'object' && !Array.isArray(names)
      ? names
      : {};
  } catch {
    return {};
  }
}

// The display name kept for `user`, if any.
export function displayNameOf(user) {
  let name = readNames()[user];
  return typeof name === 'string' && name ? name : undefined;
}

// Keeps the display name of the account the window is signed in as, so the
// lists can show it once the account is set aside. A name for any other
// account is ignored: the app page that sends it can only speak for the
// account it shares with the window.
export function rememberDisplayName(user, displayName) {
  if (
    typeof user !== 'string' ||
    typeof displayName !== 'string' ||
    storedSession()?.user !== user
  ) {
    return;
  }
  let names = readNames();
  let name = displayName.trim().slice(0, 200);
  if (name) {
    names[user] = name;
  } else {
    delete names[user];
  }
  localStorage.setItem(NAMES_KEY, JSON.stringify(names));
}

// The accounts set aside in this browser, other than the one the window is
// signed in as, in the order they were set aside.
export function setAsideAccounts() {
  let current = storedSession()?.user;
  return Object.keys(read()).filter((user) => user !== current);
}

// The accounts set aside, other than the window's own and `except` (the
// account the app page is signed in as), each with its display name and
// whether it needs its password again.
export function otherAccounts(except) {
  let current = storedSession()?.user;
  return Object.values(read())
    .filter(({ user }) => user !== current && user !== except)
    .map(({ user, session }) => ({
      user,
      displayName: displayNameOf(user),
      needsPassword: !session,
    }));
}

// Whether the account set aside as `user` has a session to switch to.
export function hasKeptSession(user) {
  return Boolean(read()[user]?.session);
}

// Whether the user has set any account aside here: the window then keeps the
// account it switches away from, and asks the app to leave that account's
// windows signed in.
export function hasSetAsideAccounts() {
  return setAsideAccounts().length > 0;
}

// Sets the window's own session aside and leaves the window signed out, ready
// to sign in as another account. Nothing is ended on the server.
export function setCurrentAside() {
  let current = storedSession();
  if (!current) {
    return;
  }
  let accounts = read();
  accounts[current.user] = { user: current.user, session: current };
  write(accounts);
  forgetSession();
}

// Makes the account set aside as `user` the window's own, setting aside the
// one it had. Answers whether there was such an account with a session. The
// caller checks the session with the server (`liveSession`) before relying on
// it, as `switchToKept` does.
export function switchTo(user) {
  let accounts = read();
  let session = accounts[user]?.session;
  if (!session) {
    return false;
  }
  let current = storedSession();
  if (current && current.user !== user) {
    accounts[current.user] = { user: current.user, session: current };
  }
  delete accounts[user];
  write(accounts);
  storeSession(session);
  return true;
}

// Keeps `user` listed as an account that needs its password again, as when
// its session turns out to have ended.
export function keepWithoutSession(user) {
  let accounts = read();
  accounts[user] = { user, session: undefined };
  write(accounts);
}

// Switches the window to the account set aside as `user` and checks its
// session with the server. Answers the session, or undefined when it has
// ended: the account then stays listed as needing its password, and the
// window goes back to the account it had.
export async function switchToKept(config, user) {
  let previous = storedSession()?.user;
  if (!switchTo(user)) {
    return undefined;
  }
  let session = await liveSession(config);
  if (session?.user === user) {
    return session;
  }
  keepWithoutSession(user);
  if (previous && previous !== user) {
    switchTo(previous);
  }
  return undefined;
}

// Called once the window has signed in: an account set aside under the same
// name is the older session, so it is dropped.
export function signedInAs(user) {
  let accounts = read();
  if (accounts[user]) {
    delete accounts[user];
    write(accounts);
  }
}

// Makes a session just signed in with a password the window's own, setting
// aside the account the window had.
export function adoptSession(session) {
  let current = storedSession();
  if (current && current.user !== session.user) {
    setCurrentAside();
  }
  signedInAs(session.user);
  storeSession(session);
}

// Drops the account set aside as `user` and ends its session on the server.
export async function removeAccount(config, user) {
  let accounts = read();
  let account = accounts[user];
  if (!account) {
    return;
  }
  delete accounts[user];
  write(accounts);
  if (!account.session) {
    return;
  }
  try {
    await endSession(config, account.session);
  } catch {
    // Forgotten here whatever the server answers; the session ends on its
    // own at its expiry.
  }
}

// Drops every account set aside and ends each one's session on the server:
// signing out of Boxel in this browser signs out of all of them.
export async function removeAllAccounts(config) {
  let accounts = read();
  write({});
  localStorage.removeItem(NAMES_KEY);
  await Promise.all(
    Object.values(accounts)
      .filter(({ session }) => session)
      .map(({ session }) => endSession(config, session).catch(() => undefined)),
  );
}

// Notes that the page was opened to switch accounts (`#…&switch=1`), or to
// add another account (`#…&switch=add`), before `rememberReturn` takes the
// fragment out of the address.
export function rememberSwitchRequest(hash = window.location.hash) {
  let params = new URLSearchParams(hash.replace(/^#/, ''));
  if (!params.has('return')) {
    return;
  }
  let request = params.get('switch');
  if (request === '1' || request === 'add') {
    sessionStorage.setItem(SWITCH_KEY, request);
  } else {
    sessionStorage.removeItem(SWITCH_KEY);
  }
}

export function switchRequested() {
  try {
    return sessionStorage.getItem(SWITCH_KEY) === '1';
  } catch {
    return false;
  }
}

export function addRequested() {
  try {
    return sessionStorage.getItem(SWITCH_KEY) === 'add';
  } catch {
    return false;
  }
}

export function forgetSwitchRequest() {
  sessionStorage.removeItem(SWITCH_KEY);
}
