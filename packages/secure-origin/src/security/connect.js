// Boxel Connect: a visitor to a site, a realm served whole at its own host
// URL, connects their Boxel account to that site's realm. The site sends the
// visitor to the sign-in page here with, in the fragment, the page they started
// on (`site`), the hash of a nonce the site keeps (`nonceHash`) and the site's
// id for this browser (`device`). Once the visitor is signed in here, the
// window shows what the site would get (`POST /_connect-preview`) and, when
// they allow it, asks the realm server for a single-use code
// (`POST /_connect-code`) and goes to the site's return address with it. A
// visitor whose consent for the site's workspace stands (the preview says
// `remembered`) is not asked again: the window asks for the code at once. The
// site redeems the code, with its nonce, for a session for its own realm
// alone. Cancel goes back to the page the visitor started on with nothing.
//
// The secure session never leaves this origin, and the code is worth nothing
// without the nonce, which never comes here.

import { forgetReturn } from './app-handoff.js';
import { authorizedRequest } from './session.js';

// The connect this tab's sign-in leads to, kept across the pages a sign-in
// passes through on this origin, as `return` is kept.
const CONNECT_KEY = 'boxel-secure-connect';
const MAX_PAGE_LENGTH = 4096;
// A SHA-256 digest in base64url, unpadded.
const NONCE_HASH = /^[A-Za-z0-9_-]{43}$/;
const DEVICE = /^[A-Za-z0-9_-]{8,128}$/;
// The path on the site's origin a code is handed back to.
export const RETURN_PATH = '/_boxel-connect/return';

// The page the visitor started on, without its fragment, when `value` is an
// absolute http(s) URL with no credentials in it; otherwise undefined.
export function checkedSite(value) {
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

export function checkedNonceHash(value) {
  return typeof value === 'string' && NONCE_HASH.test(value)
    ? value
    : undefined;
}

export function checkedDevice(value) {
  return typeof value === 'string' && DEVICE.test(value) ? value : undefined;
}

// The connect named in a fragment such as
// `#site=…&nonceHash=…&device=…`, checked, or undefined when any part is
// missing or malformed.
export function connectFromFragment(hash) {
  let params = new URLSearchParams(hash.replace(/^#/, ''));
  let site = checkedSite(params.get('site'));
  let nonceHash = checkedNonceHash(params.get('nonceHash'));
  let device = checkedDevice(params.get('device'));
  return site && nonceHash && device ? { site, nonceHash, device } : undefined;
}

// Takes a connect out of the address bar at once, so a reload or a copied
// address doesn't carry it on, and keeps it for the rest of this tab's
// sign-in in place of any `return` kept before. An address that names a
// `return` instead forgets any connect kept before: the latest request wins.
// A page opened with neither keeps what it was already handed.
export function rememberConnect() {
  let hash = window.location.hash;
  if (/(^#|&)site=/.test(hash)) {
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

// The connect this tab's sign-in leads to, checked again, or undefined.
export function pendingConnect() {
  let kept;
  try {
    kept = JSON.parse(sessionStorage.getItem(CONNECT_KEY) ?? 'null');
  } catch {
    return undefined;
  }
  let site = checkedSite(kept?.site);
  let nonceHash = checkedNonceHash(kept?.nonceHash);
  let device = checkedDevice(kept?.device);
  return site && nonceHash && device ? { site, nonceHash, device } : undefined;
}

export function forgetConnect() {
  try {
    sessionStorage.removeItem(CONNECT_KEY);
  } catch {
    // Nothing kept where storage can't be reached.
  }
}

// What connecting `site` would give it, under the window's own session:
// `{ origin, remembered, workspaces: [{ url, name, iconURL, permission }] }`,
// where `remembered` says the visitor's consent for it stands. A site that
// can't connect is refused with a 4xx naming why, and every site with a bare
// 404 while Connect is off for the server (`isConnectRefusal`).
/** @returns {Promise<{ origin: string, remembered?: boolean, workspaces: { url: string, name: string, iconURL?: string | null, permission: string }[] }>} */
export async function connectPreview(config, site) {
  return await authorizedRequest(config, '_connect-preview', {
    body: { site },
  });
}

// A single-use code for `connect`, and the site's address to hand it back to.
// The address must be the site's own return path, on the site's own origin:
// anything else the realm server answered is refused here, so the code never
// goes anywhere but the site that asked for it. `allowed` says the visitor
// allowed the site on the consent screen just now; without it the realm
// server issues the code only on their standing consent, and refuses with
// `consent-required` otherwise.
/** @returns {Promise<{ code: string, returnURL: string }>} */
export async function connectCode(config, connect, { allowed = false } = {}) {
  let json = await authorizedRequest(config, '_connect-code', {
    body: {
      site: connect.site,
      deviceId: connect.device,
      deviceLabel: deviceLabel(),
      nonceHash: connect.nonceHash,
      allowed,
    },
  });
  let returnURL = checkedReturnURL(json?.returnURL, connect.site);
  if (typeof json?.code !== 'string' || !json.code || !returnURL) {
    throw new Error('Boxel answered with an address it can’t go back to.');
  }
  return { code: json.code, returnURL };
}

// `value` when it is the return path on `site`'s origin carrying a code in its
// fragment; otherwise undefined.
export function checkedReturnURL(value, site) {
  if (typeof value !== 'string') {
    return undefined;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (
    url.origin !== new URL(site).origin ||
    url.pathname !== RETURN_PATH ||
    url.search ||
    !/^#code=[^&]+$/.test(url.hash)
  ) {
    return undefined;
  }
  return url.href;
}

const REFUSALS = new Set([
  'connect-off',
  'not-canonical',
  'not-whole-origin',
  'unknown-site',
]);

// Whether `e` is the realm server saying the visitor's consent doesn't stand
// any more, so the consent screen must be shown.
export function isConsentRequired(e) {
  return e?.status === 403 && e?.code === 'consent-required';
}

// Whether `e` is the realm server saying the site can't connect. A 404 is
// Connect being off for the whole server, which names no reason.
export function isConnectRefusal(e) {
  return (
    typeof e?.status === 'number' &&
    e.status >= 400 &&
    e.status < 500 &&
    (e.status === 404 || REFUSALS.has(e?.code))
  );
}

// A short name for this browser, so the visitor can tell their connections
// apart later. Nothing more specific than the browser's kind and platform.
function deviceLabel() {
  let ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  let browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'A browser';
  let platform = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Mac OS X/.test(ua)
      ? 'macOS'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Android/.test(ua)
          ? 'Android'
          : /Linux/.test(ua)
            ? 'Linux'
            : undefined;
  return platform ? `${browser} on ${platform}` : browser;
}
