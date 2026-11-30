// Connecting a site's visitor (ADR 052). A site, a realm served at a host
// URL, sends the visitor here with the page to come back to, `connect`, and a
// nonce the site keeps, `nonce`, in the URL's fragment. Once the visitor is
// signed in here, the window asks the realm server for a connect session for
// that page and navigates back to it with the session and the nonce in the
// fragment. The realm server decides whether the page's site may connect, so
// the page is not held to the app origins a sign-in is handed over to. A
// refusal ends here, and never goes back to the site.
//
// The secure session never leaves this origin: the site gets a session for
// its own realm alone.

import { forgetReturn } from './app-handoff.js';
import { authorizedRequest } from './session.js';

// The connect this tab's sign-in hands back to, kept across the pages a
// sign-in passes through on this origin, as `return` is kept.
const CONNECT_KEY = 'boxel-secure-connect';
const NONCE = /^[A-Za-z0-9_-]{16,256}$/;
const MAX_PAGE_LENGTH = 4096;

// The page to go back to, without its fragment, when `value` is an absolute
// http(s) URL with no credentials in it; otherwise undefined.
export function checkedConnectPage(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_PAGE_LENGTH) {
    return undefined;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return undefined;
  }
  if (url.username || url.password) {
    return undefined;
  }
  url.hash = '';
  return url.href;
}

export function checkedNonce(value) {
  return typeof value === 'string' && NONCE.test(value) ? value : undefined;
}

// The page and nonce named in a fragment such as `#connect=…&nonce=…`,
// checked, or undefined when either is missing or malformed.
export function connectFromFragment(hash) {
  let params = new URLSearchParams(hash.replace(/^#/, ''));
  let page = checkedConnectPage(params.get('connect'));
  let nonce = checkedNonce(params.get('nonce'));
  return page && nonce ? { page, nonce } : undefined;
}

// Takes `connect` out of the address bar at once, so a reload or a copied
// address doesn't carry it on, and keeps it for the rest of this tab's
// sign-in in place of any `return` kept before. An address that names a
// `return` instead forgets any connect kept before: the latest request wins.
// A page opened with neither keeps what it was already handed.
export function rememberConnect() {
  let hash = window.location.hash;
  if (/(^#|&)connect=/.test(hash)) {
    history.replaceState(
      history.state,
      '',
      window.location.pathname + window.location.search,
    );
    forgetReturn();
    keepConnect(connectFromFragment(hash));
  } else if (/(^#|&)return=/.test(hash)) {
    forgetConnect();
  }
}

// Keeps `connect`, already checked; undefined forgets any kept before.
export function keepConnect(connect) {
  if (connect) {
    sessionStorage.setItem(CONNECT_KEY, JSON.stringify(connect));
  } else {
    sessionStorage.removeItem(CONNECT_KEY);
  }
}

// The connect this tab's sign-in hands back to, checked again, or undefined.
export function pendingConnect() {
  let kept;
  try {
    kept = JSON.parse(sessionStorage.getItem(CONNECT_KEY) ?? 'null');
  } catch {
    return undefined;
  }
  let page = checkedConnectPage(kept?.page);
  let nonce = checkedNonce(kept?.nonce);
  return page && nonce ? { page, nonce } : undefined;
}

export function forgetConnect() {
  try {
    sessionStorage.removeItem(CONNECT_KEY);
  } catch {
    // Nothing kept where storage can't be reached.
  }
}

// A connect session for `page`, minted under the window's own session:
// `{ token, realmURL, connectionId, expiresAt }`. A refusal because the
// page's site may not connect is a 403 with code `connect-not-allowed`
// (`isConnectRefusal`); an ended secure session answers `signed-out`.
/** @returns {Promise<{ token: string, realmURL: string, connectionId: string, expiresAt: string }>} */
export async function mintConnectSession(config, page) {
  let json = await authorizedRequest(
    config,
    '_secure-session/connect-session',
    {
      body: {
        data: { type: 'connect-session', attributes: { page } },
      },
    },
  );
  return json.data.attributes;
}

export function isConnectRefusal(e) {
  return e?.status === 403 && e?.code === 'connect-not-allowed';
}

// `page` with the connect session and the nonce in its fragment, in place of
// any fragment it carried. The fragment never reaches a server, so no request
// log records the session on its way to the site.
export function connectedURL(page, token, nonce) {
  let url = new URL(page);
  url.hash = new URLSearchParams({
    connectSession: token,
    connectNonce: nonce,
  }).toString();
  return url.href;
}
