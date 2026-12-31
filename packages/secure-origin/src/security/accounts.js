// Kept accounts: other accounts' sessions the secure window set aside when the
// app switched away from them, so the user can switch back without signing in
// again (ADR 005 §1.4). The window still has exactly one session of its own
// (`session.js`); the accounts kept here are sessions it held before.
//
// They stay on this origin, as the window's own session does, so card code in
// the app page can't read them; the app's account menu lists them in a frame
// on this origin (`account-frame.js`), which tells the app only which account
// was picked and two yes-or-no facts. A kept session isn't renewed (ADR 005
// §1.8): switching back checks it as kept (`switchToKept`), so the realm
// server unbinds it from the app device it was handed to, even when the
// switch failed to sign that device out. It ends at its stored expiry, a week
// at most after it signed in, and the account then stays listed as one to
// sign in again.
//
// Display names are kept beside the accounts only so a list can show them.
// The app tells the frame the signed-in account's name, and nothing relies on
// one.
//
// All of it is on only while the realm server turns the account switcher on
// (`boxel-account-switcher` in the page's markup).

import { checkedUser } from './app-handoff.js';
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
// fragment), kept across the pages of one sign-in as `return` is: `1` to
// switch, `add` to add another account.
const SWITCH_KEY = 'boxel-secure-switch';
// The account the window was signed in as when this tab's switch began, so a
// switch the user backs out of can return to it. Empty when it had none.
const SWITCH_FROM_KEY = 'boxel-secure-switch-from';
// Set once an add signs in an account the browser already had.
const ALREADY_HERE_KEY = 'boxel-secure-switch-already-here';
// The account the app was on when it sent this tab to add another (`current`
// in the fragment). The window may hold no session of its own, so it can't
// tell otherwise that an add signed in as the account the app already uses.
const APP_ACCOUNT_KEY = 'boxel-secure-switch-app-account';
// The account a Google sign-in mid-switch signed in as when it wasn't the one
// asked for, so the sign-in page can say so and offer Cancel.
const OTHER_ACCOUNT_KEY = 'boxel-secure-switch-other-account';
// A session this close to its end is treated as already ended, as the
// window's own is.
const EXPIRY_MARGIN_MS = 60 * 1000;

// How many accounts a browser keeps, the signed-in one included.
export const MAX_ACCOUNTS = 10;

export function accountSwitcherOn(doc = document) {
  return (
    doc
      .querySelector('meta[name="boxel-account-switcher"]')
      ?.getAttribute('content') === 'on'
  );
}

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

// The kept accounts, by account: `{ user, session }`, where `session` is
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

// Keeps the display name of the account the window is signed in as. A name
// for any other account is ignored: the app page that sends it can speak only
// for the account it shares with the window.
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

// Forgets the display name kept for `user`, as when the browser stops keeping
// the account.
export function forgetDisplayName(user) {
  let names = readNames();
  if (!(user in names)) {
    return;
  }
  delete names[user];
  if (Object.keys(names).length === 0) {
    localStorage.removeItem(NAMES_KEY);
  } else {
    localStorage.setItem(NAMES_KEY, JSON.stringify(names));
  }
}

// The kept accounts other than the window's own and `except` (the account the
// app page is signed in as), each with its display name and whether it needs
// signing in again.
export function otherAccounts(except) {
  let current = storedSession()?.user;
  return Object.values(read())
    .filter(({ user }) => user !== current && user !== except)
    .map(({ user, session }) => ({
      user,
      displayName: displayNameOf(user),
      needsSignIn: !session,
    }));
}

// How many accounts this browser has: the window's own and the kept ones.
export function accountCount() {
  let current = storedSession()?.user;
  let kept = Object.keys(read()).filter((user) => user !== current);
  return kept.length + (current ? 1 : 0);
}

export function atLimit() {
  return accountCount() >= MAX_ACCOUNTS;
}

// Whether `user` is kept here, or is the window's own.
export function isInBrowser(user) {
  return storedSession()?.user === user || Boolean(read()[user]);
}

// Sets the window's own session aside as a kept account and leaves the window
// signed out. Nothing is ended on the server.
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

// Makes the account kept as `user` the window's own, setting aside the one it
// had. Answers whether there was such an account with a session.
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

// Keeps `user` listed as an account to sign in again.
export function keepWithoutSession(user) {
  let accounts = read();
  accounts[user] = { user, session: undefined };
  write(accounts);
}

// Switches the window to the account kept as `user` and checks its session
// with the server. Answers the session, or undefined when it has ended: the
// account then stays listed to sign in again, and the window goes back to the
// account it had, so leaving the switch without signing in leaves the browser
// signed in as before.
export async function switchToKept(config, user) {
  let previous = storedSession()?.user;
  if (!switchTo(user)) {
    return undefined;
  }
  let session = await liveSession(config, { kept: true });
  if (session?.user === user) {
    return session;
  }
  if (previous && previous !== user) {
    switchTo(previous);
  }
  keepWithoutSession(user);
  return undefined;
}

// Makes a session just signed in the window's own, setting aside the account
// the window had. An older session of the same account, kept or the window's
// own, is dropped and ended on the server, since nothing here could reach it
// to sign it out again. Answers whether the browser already had the account.
export function adoptSession(config, session) {
  let alreadyHere = isInBrowser(session.user);
  let replaced = [];
  let current = storedSession();
  if (current && current.user !== session.user) {
    setCurrentAside();
  } else if (current && current.token !== session.token) {
    replaced.push(current);
  }
  let accounts = read();
  let kept = accounts[session.user];
  if (kept) {
    if (kept.session && kept.session.token !== session.token) {
      replaced.push(kept.session);
    }
    delete accounts[session.user];
    write(accounts);
  }
  storeSession(session);
  for (let older of replaced) {
    // Dropped here whatever the server answers; it ends on its own at its
    // expiry.
    void endSession(config, older).catch(() => undefined);
  }
  return alreadyHere;
}

// Forgets the account kept as `user` and its name, and ends its session on
// the server ("Sign out of this account").
export async function removeAccount(config, user) {
  let accounts = read();
  let account = accounts[user];
  if (!account) {
    return;
  }
  delete accounts[user];
  write(accounts);
  forgetDisplayName(user);
  if (account.session) {
    try {
      await endSession(config, account.session);
    } catch {
      // Forgotten here whatever the server answers; it ends on its own at
      // its expiry.
    }
  }
}

// Forgets every kept account and every name, and ends each kept session on the
// server: signing out of Boxel signs out of every account (ADR 005 §1.6).
export async function removeAllAccounts(config) {
  let accounts = read();
  localStorage.removeItem(ACCOUNTS_KEY);
  localStorage.removeItem(NAMES_KEY);
  await Promise.all(
    Object.values(accounts)
      .filter(({ session }) => session)
      .map(({ session }) => endSession(config, session).catch(() => undefined)),
  );
}

// Notes that the page was opened to switch accounts (`#…&switch=1`) or to add
// one (`#…&switch=add`), before `rememberReturn` takes the fragment out of the
// address. A page opened with `return` and no `switch` starts a plain sign-in.
export function rememberSwitchRequest(hash = window.location.hash) {
  let params = new URLSearchParams(hash.replace(/^#/, ''));
  if (!params.has('return')) {
    return;
  }
  forgetSwitchRequest();
  let request = params.get('switch');
  if (request === '1' || request === 'add') {
    sessionStorage.setItem(SWITCH_KEY, request);
  }
  let appAccount = request === 'add' && checkedUser(params.get('current'));
  if (appAccount) {
    sessionStorage.setItem(APP_ACCOUNT_KEY, appAccount);
  }
}

// The account the app was on when it asked to add another, if it said.
export function appAccount() {
  try {
    return sessionStorage.getItem(APP_ACCOUNT_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

// `'switch'`, `'add'`, or undefined when this tab isn't switching.
export function switchRequest() {
  try {
    let request = sessionStorage.getItem(SWITCH_KEY);
    return request === '1' ? 'switch' : request === 'add' ? 'add' : undefined;
  } catch {
    return undefined;
  }
}

// Whether this tab's switch has begun, and the account it began from.
export function switchBegun() {
  try {
    let from = sessionStorage.getItem(SWITCH_FROM_KEY);
    return from === null ? undefined : { from: from || undefined };
  } catch {
    return undefined;
  }
}

export function beginSwitch(from) {
  sessionStorage.setItem(SWITCH_FROM_KEY, from ?? '');
}

export function noteAlreadyHere() {
  sessionStorage.setItem(ALREADY_HERE_KEY, '1');
}

export function forgetAlreadyHere() {
  sessionStorage.removeItem(ALREADY_HERE_KEY);
}

export function wasAlreadyHere() {
  try {
    return sessionStorage.getItem(ALREADY_HERE_KEY) === '1';
  } catch {
    return false;
  }
}

export function noteOtherAccount(user) {
  sessionStorage.setItem(OTHER_ACCOUNT_KEY, user);
}

// The account noted by `noteOtherAccount`, once: reading it forgets it.
export function takeOtherAccount() {
  try {
    let user = sessionStorage.getItem(OTHER_ACCOUNT_KEY);
    sessionStorage.removeItem(OTHER_ACCOUNT_KEY);
    return user || undefined;
  } catch {
    return undefined;
  }
}

export function forgetSwitchRequest() {
  sessionStorage.removeItem(OTHER_ACCOUNT_KEY);
  sessionStorage.removeItem(SWITCH_KEY);
  sessionStorage.removeItem(SWITCH_FROM_KEY);
  sessionStorage.removeItem(ALREADY_HERE_KEY);
  sessionStorage.removeItem(APP_ACCOUNT_KEY);
}
