import window from 'ember-window-mock';

import { pageURL, withFragment } from '@cardstack/host/lib/secure-sign-in';
import {
  ConnectNonceSessionStorageKey,
  ConnectSessionLocalStorageKey,
} from '@cardstack/host/utils/local-storage-keys';

// Connecting a site's visitor (ADR 052). A page on a host URL sends the
// visitor to the secure origin's sign-in with the page to come back to and a
// nonce it keeps in `sessionStorage`. The secure origin signs them in, asks
// the realm server for a connect session for that page, and navigates back
// with the session and the nonce in the fragment (`security/connect.js` in
// the secure origin). The site then holds that one session, for its own realm
// alone: never a Matrix login, a realm-server session or another realm's.

export interface HeldConnectSession {
  realmURL: string;
  token: string;
}

interface ConnectSessionClaims {
  user: string;
  exp?: number;
}

export function newConnectNonce(): string {
  let bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function keepConnectNonce(nonce: string): void {
  window.sessionStorage.setItem(ConnectNonceSessionStorageKey, nonce);
}

// The nonce this tab kept when it set off to connect.
export function keptConnectNonce(): string | null {
  return window.sessionStorage.getItem(ConnectNonceSessionStorageKey);
}

export function forgetConnectNonce(): void {
  window.sessionStorage.removeItem(ConnectNonceSessionStorageKey);
}

// The secure origin's sign-in, told to connect `page` and to bring `nonce`
// back. Both travel in the fragment, which no server sees.
export function connectSignInURL(page: string, nonce: string): string {
  return withFragment(pageURL('sign-in'), { connect: page, nonce });
}

export function currentPageWithoutFragment(): string {
  let url = new URL(window.location.href);
  url.hash = '';
  return url.href;
}

// The connect session and nonce the secure origin handed back in the
// fragment, or undefined when the fragment carries none. A fragment that
// carries one is taken out of the address before it is read, so nothing that
// runs later, card code included, finds the session there.
export function takeConnectHandOff():
  | { token: string; nonce: string }
  | undefined {
  let hash = window.location.hash;
  if (!/(^#|&)connectSession=/.test(hash)) {
    return undefined;
  }
  window.history.replaceState(
    window.history.state,
    '',
    window.location.pathname + window.location.search,
  );
  let params = new URLSearchParams(hash.replace(/^#/, ''));
  let token = params.get('connectSession');
  let nonce = params.get('connectNonce');
  return token && nonce ? { token, nonce } : undefined;
}

// The claims a connect session carries, read without verifying it: the realm
// verifies it on every request. Undefined for anything that isn't a token
// naming a user.
export function connectSessionClaims(
  token: string,
): ConnectSessionClaims | undefined {
  try {
    let [, payload] = token.split('.');
    if (!payload) {
      return undefined;
    }
    let claims = JSON.parse(
      atob(payload.replace(/-/g, '+').replace(/_/g, '/')),
    );
    if (!claims || typeof claims.user !== 'string' || !claims.user) {
      return undefined;
    }
    return {
      user: claims.user,
      exp: typeof claims.exp === 'number' ? claims.exp : undefined,
    };
  } catch {
    return undefined;
  }
}

export function connectSessionExpired(token: string, now = Date.now()) {
  let exp = connectSessionClaims(token)?.exp;
  return exp !== undefined && exp * 1000 <= now;
}

// The connect session this origin holds, kept beside the realm sessions so
// the code that reads those can tell it apart from a session minted through
// Matrix, which it must never try to mint again.
export function heldConnectSession(): HeldConnectSession | undefined {
  try {
    let value = JSON.parse(
      window.localStorage.getItem(ConnectSessionLocalStorageKey) ?? 'null',
    );
    if (
      value &&
      typeof value.realmURL === 'string' &&
      typeof value.token === 'string'
    ) {
      return { realmURL: value.realmURL, token: value.token };
    }
  } catch {
    // Unreadable storage holds no connect session.
  }
  return undefined;
}

export function holdConnectSession(session: HeldConnectSession): void {
  window.localStorage.setItem(
    ConnectSessionLocalStorageKey,
    JSON.stringify(session),
  );
}

export function forgetConnectSession(): void {
  try {
    window.localStorage.removeItem(ConnectSessionLocalStorageKey);
  } catch {
    // Nothing held where storage can't be reached.
  }
}

export function isConnectSession(token: string | undefined): boolean {
  return Boolean(token) && heldConnectSession()?.token === token;
}
