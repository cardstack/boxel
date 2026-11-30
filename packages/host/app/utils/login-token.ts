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

export function peekLoginToken(): string | null {
  return (
    new URLSearchParams(window.location.search).get('loginToken') ??
    fragmentParams().get('loginToken')
  );
}

// A login token, and the Matrix device to sign in as with it, when the
// secure origin names one: the device the secure window's session is bound
// to, so the window stays signed in for as long as the app session it makes.
export interface LoginHandoff {
  token: string;
  deviceId?: string;
  // The secure origin set the outgoing account aside to switch back to (its
  // account chooser), so a switch leaves that account's secure windows signed
  // in.
  keepSecureWindows?: boolean;
}

// Reads the single-use loginToken, and the device id beside it, and strips
// both from the URL via `history.replaceState`, returning them (or null if no
// token is present).
export function consumeLoginTokenFromUrl(): LoginHandoff | null {
  let params = new URLSearchParams(window.location.search);
  let fragment = fragmentParams();
  let token = params.get('loginToken') ?? fragment.get('loginToken');
  if (!token) {
    return null;
  }
  params.delete('loginToken');
  let search = params.toString();
  // A fragment that didn't carry the token is kept exactly as it was.
  let hash = window.location.hash;
  let deviceId: string | undefined;
  let keepSecureWindows = false;
  if (fragment.has('loginToken')) {
    deviceId = fragment.get('deviceId') || undefined;
    keepSecureWindows = fragment.get('keepWindows') === '1';
    fragment.delete('loginToken');
    fragment.delete('deviceId');
    fragment.delete('keepWindows');
    hash = fragment.size > 0 ? `#${fragment}` : '';
  }
  let newUrl = window.location.pathname + (search ? `?${search}` : '') + hash;
  window.history.replaceState({}, '', newUrl);
  return {
    token,
    ...(deviceId ? { deviceId } : {}),
    ...(keepSecureWindows ? { keepSecureWindows } : {}),
  };
}
