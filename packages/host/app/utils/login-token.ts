import window from 'ember-window-mock';

// The `loginToken` handed off by `boxel browse` arrives in the query string;
// the secure origin's sign-in hands it over in the URL's fragment, which no
// server or access log sees. It is deliberately NOT a
// registered route query param, so it must be read straight from
// `window.location`. It is single-use, so readers strip it from the URL
// immediately: a refresh must not re-trigger a spent exchange, and any
// `transitionTo` in the login flow would otherwise drop the unregistered param.
//
// Anyone can mint a login token for their own account, so a link carrying one
// could sign the app in as someone else (a login CSRF). A token is redeemed
// unasked only for a sign-in this tab started: every page that sends the user
// to the secure origin to sign in keeps a random nonce in this tab's
// `sessionStorage` and puts it in the page to come back to, as `loginNonce`,
// which the secure origin hands back unchanged beside the token (ADR 005
// §1.7). A token in the fragment without the nonce is dropped. One in the
// query, the form `boxel browse` opens the app with, can't have been asked
// for, so it comes back marked `unsolicited`, and the app asks the user to
// confirm the account it signs in as.

function fragmentParams(): URLSearchParams {
  return new URLSearchParams(window.location.hash.replace(/^#/, ''));
}

// An account switch hands off a `handoffToken` instead (ADR 061), only in the
// fragment, with the account it signs in as (`userId`), the device and
// `keepWindows`: the switch keeps the outgoing account's secure window
// sessions, so they stay kept on the secure origin (ADR 005 §1.6).
export function peekLoginToken(): string | null {
  let fragment = fragmentParams();
  return (
    new URLSearchParams(window.location.search).get('loginToken') ??
    fragment.get('loginToken') ??
    fragment.get('handoffToken')
  );
}

// A login token, and the Matrix device to sign in as with it, when the
// secure origin names one: the device the secure window's session is bound
// to, so the window stays signed in for as long as the app session it makes.
// A hand-off token also names its account, and says whether the outgoing
// account's secure windows stay kept.
export interface LoginHandoff {
  token: string;
  deviceId?: string;
  handoff?: { userId: string; keepWindows: boolean };
  unsolicited?: true;
}

export const LOGIN_NONCE_PARAM = 'loginNonce';
const LOGIN_NONCE_KEY = 'boxel-login-nonce';

function storage(): Storage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

// `returnTo`, the page a sign-in this tab starts comes back to, with a fresh
// nonce in its query, kept in this tab to match against the token handed
// back. A sign-in started later in this tab replaces it.
export function withLoginNonce(returnTo: string): string {
  let bytes = crypto.getRandomValues(new Uint8Array(16));
  let nonce = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  storage()?.setItem(LOGIN_NONCE_KEY, nonce);
  let url = new URL(returnTo);
  url.searchParams.set(LOGIN_NONCE_PARAM, nonce);
  return url.href;
}

// Takes a nonce handed back with no token out of the address, as when the
// user went back from the secure origin without signing in, and forgets it:
// its sign-in is over, so no token may match it later.
export function stripLoginNonce() {
  let url = new URL(window.location.href);
  if (!url.searchParams.has(LOGIN_NONCE_PARAM)) {
    return;
  }
  storage()?.removeItem(LOGIN_NONCE_KEY);
  url.searchParams.delete(LOGIN_NONCE_PARAM);
  window.history.replaceState(
    window.history.state,
    '',
    url.pathname + url.search + url.hash,
  );
}

const FRAGMENT_KEYS = [
  'loginToken',
  'handoffToken',
  'deviceId',
  'userId',
  'keepWindows',
];

// Reads the single-use loginToken, and the device id beside it, and strips
// both from the URL via `history.replaceState`, returning them (or null if no
// token is present). A hand-off token is stripped even when it lacks its
// account or device, so it never stays in the address or the history, and is
// then ignored: it is never sent as a login token (ADR 061 §1.5). The nonce
// is stripped and forgotten too, matched or not, so it is used once. A token
// in the fragment that doesn't come back with this tab's nonce is dropped
// the same way: this tab never asked for it.
export function consumeLoginTokenFromUrl(): LoginHandoff | null {
  let params = new URLSearchParams(window.location.search);
  let fragment = fragmentParams();
  let handoffToken = fragment.get('handoffToken');
  let handoffUser = fragment.get('userId');
  let queryToken = params.get('loginToken');
  let token = queryToken ?? fragment.get('loginToken');
  if (!token && !handoffToken) {
    return null;
  }
  let expectedNonce = storage()?.getItem(LOGIN_NONCE_KEY);
  storage()?.removeItem(LOGIN_NONCE_KEY);
  let solicited =
    !!expectedNonce && params.get(LOGIN_NONCE_PARAM) === expectedNonce;
  params.delete('loginToken');
  params.delete(LOGIN_NONCE_PARAM);
  let search = params.toString();
  // A fragment that didn't carry the token is kept exactly as it was.
  let hash = window.location.hash;
  let deviceId: string | undefined;
  let keepWindows = fragment.get('keepWindows') === '1';
  let fromFragment = fragment.has('loginToken') || fragment.has('handoffToken');
  if (fromFragment) {
    deviceId = fragment.get('deviceId') || undefined;
    for (let key of FRAGMENT_KEYS) {
      fragment.delete(key);
    }
    hash = fragment.size > 0 ? `#${fragment}` : '';
  }
  let newUrl = window.location.pathname + (search ? `?${search}` : '') + hash;
  window.history.replaceState({}, '', newUrl);
  if (queryToken) {
    return { token: queryToken, unsolicited: true };
  }
  if (!solicited) {
    return null;
  }
  if (token) {
    return deviceId ? { token, deviceId } : { token };
  }
  if (handoffToken && handoffUser && deviceId) {
    return {
      token: handoffToken,
      deviceId,
      handoff: { userId: handoffUser, keepWindows },
    };
  }
  return null;
}
