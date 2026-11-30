// Accounts the user has switched away from in this browser, kept so they can
// switch back without signing in again. This is the account chooser other
// identity providers offer ("Choose an account"), mapped onto the secure
// window: the window still has exactly one session of its own (`session.js`),
// and the accounts set aside here are sessions it held before.
//
// An account is set aside only by the user's own choice on the chooser:
// picking another account, or "Use another account". A browser whose user
// never opens the chooser keeps nothing here, and the window behaves as it
// did before there was one.
//
// The sessions stay on this origin, as the window's own does, so card code in
// the app page can't read them. A session set aside is no longer bound to an
// app session (the app signs the account's device out when it switches), so
// the realm server doesn't renew it and it ends at its stored expiry, a week
// at most after it was signed in. One past that is dropped from the list.

import {
  endSession,
  forgetSession,
  storedSession,
  storeSession,
} from './session.js';

const ACCOUNTS_KEY = 'boxel-secure-accounts';
// This tab was sent here to switch accounts (`switch` in the address's
// fragment), kept across the pages of one sign-in as `return` is.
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

// The sessions set aside, by account, without the expired ones.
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
  for (let [user, session] of Object.entries(stored)) {
    if (isSession(session) && session.user === user && !hasExpired(session)) {
      accounts[user] = session;
    }
  }
  return accounts;
}

function write(accounts) {
  if (Object.keys(accounts).length === 0) {
    localStorage.removeItem(ACCOUNTS_KEY);
  } else {
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts));
  }
}

// The accounts set aside in this browser, other than the one the window is
// signed in as, in the order they were set aside.
export function setAsideAccounts() {
  let current = storedSession()?.user;
  return Object.keys(read()).filter((user) => user !== current);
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
  accounts[current.user] = current;
  write(accounts);
  forgetSession();
}

// Makes the account set aside as `user` the window's own, setting aside the
// one it had. Answers whether there was such an account. The caller checks
// the session with the server (`liveSession`) before relying on it.
export function switchTo(user) {
  let accounts = read();
  let session = accounts[user];
  if (!session) {
    return false;
  }
  let current = storedSession();
  if (current && current.user !== user) {
    accounts[current.user] = current;
  }
  delete accounts[user];
  write(accounts);
  storeSession(session);
  return true;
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

// Drops the account set aside as `user` and ends its session on the server.
export async function removeAccount(config, user) {
  let accounts = read();
  let session = accounts[user];
  if (!session) {
    return;
  }
  delete accounts[user];
  write(accounts);
  try {
    await endSession(config, session);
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
  await Promise.all(
    Object.values(accounts).map((session) =>
      endSession(config, session).catch(() => undefined),
    ),
  );
}

// Notes that the page was opened to switch accounts (`#…&switch=1`), before
// `rememberReturn` takes the fragment out of the address.
export function rememberSwitchRequest(hash = window.location.hash) {
  let params = new URLSearchParams(hash.replace(/^#/, ''));
  if (!params.has('return')) {
    return;
  }
  if (params.get('switch') === '1') {
    sessionStorage.setItem(SWITCH_KEY, '1');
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

export function forgetSwitchRequest() {
  sessionStorage.removeItem(SWITCH_KEY);
}
