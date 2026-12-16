import window from 'ember-window-mock';

// The `loginToken` handed off by `boxel browse` arrives in the query string;
// the secure origin's sign-in hands it over in the URL's fragment, which no
// server or access log sees. It is deliberately NOT a
// registered route query param, so it must be read straight from
// `window.location`. It is single-use, so readers strip it from the URL
// immediately: a refresh must not re-trigger a spent exchange, and any
// `transitionTo` in the login flow would otherwise drop the unregistered param.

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
// token is present). A hand-off token is stripped even when it names no
// account, so it never stays in the address or the history, and is then
// ignored.
export function consumeLoginTokenFromUrl(): LoginHandoff | null {
  let params = new URLSearchParams(window.location.search);
  let fragment = fragmentParams();
  let handoffToken = fragment.get('handoffToken');
  let handoffUser = fragment.get('userId');
  let token =
    params.get('loginToken') ??
    fragment.get('loginToken') ??
    (handoffUser ? handoffToken : null);
  if (!token && !handoffToken) {
    return null;
  }
  params.delete('loginToken');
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
  if (!token) {
    return null;
  }
  if (handoffToken && token === handoffToken && handoffUser && deviceId) {
    return {
      token,
      deviceId,
      handoff: { userId: handoffUser, keepWindows },
    };
  }
  return deviceId ? { token, deviceId } : { token };
}
