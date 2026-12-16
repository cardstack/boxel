import window from 'ember-window-mock';

import { CONNECT_RETURN_PATH } from '@cardstack/runtime-common/connect-session';

import { pageURL, withFragment } from '@cardstack/host/lib/secure-sign-in';
import {
  ConnectDeviceLocalStorageKey,
  ConnectFailedSessionStorageKey,
  ConnectNonceSessionStorageKey,
  ConnectSessionLocalStorageKey,
} from '@cardstack/host/utils/local-storage-keys';

// Boxel Connect on a site: a realm served whole at its own host URL. The
// visitor signs in on the secure origin, which hands the site a single-use
// code at `CONNECT_RETURN_PATH`. The site redeems it at its realm, with a
// nonce only this tab knows, for a session that works on that realm alone.
// These are the pieces that touch the address and storage;
// `services/boxel-connect.ts` holds the state.

// A connect session as the realm issues it.
export interface ConnectSession {
  token: string;
  realm: string;
  user: string;
  expiresAt: string;
}

// What a tab keeps while the visitor is away signing in: the nonce whose hash
// the secure origin carried, the page to come back to, and the realm the code
// is redeemed at.
export interface PendingConnect {
  nonce: string;
  page: string;
  realm: string;
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function newNonce(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function nonceHash(nonce: string): Promise<string> {
  let digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(nonce),
  );
  return base64url(new Uint8Array(digest));
}

// This browser's id for connections, made once and kept.
export function deviceId(): string {
  let id = window.localStorage.getItem(ConnectDeviceLocalStorageKey);
  if (!id) {
    id = base64url(crypto.getRandomValues(new Uint8Array(16)));
    window.localStorage.setItem(ConnectDeviceLocalStorageKey, id);
  }
  return id;
}

export function keepPendingConnect(pending: PendingConnect): void {
  window.sessionStorage.setItem(
    ConnectNonceSessionStorageKey,
    JSON.stringify(pending),
  );
}

// The pending connect this tab kept, taken out of storage: a nonce is used
// once.
export function takePendingConnect(): PendingConnect | undefined {
  let raw = window.sessionStorage.getItem(ConnectNonceSessionStorageKey);
  window.sessionStorage.removeItem(ConnectNonceSessionStorageKey);
  try {
    let value = JSON.parse(raw ?? 'null');
    if (
      typeof value?.nonce === 'string' &&
      typeof value?.page === 'string' &&
      typeof value?.realm === 'string'
    ) {
      return value;
    }
  } catch {
    // Nothing usable kept.
  }
  return undefined;
}

// Notes that a hand-off failed, for the page this tab goes back to: going back
// reloads the app, so nothing held in memory would reach it.
export function noteHandOffFailed(): void {
  try {
    window.sessionStorage.setItem(ConnectFailedSessionStorageKey, 'true');
  } catch {
    // Where storage can't be reached, the visitor is only offered sign-in.
  }
}

// Whether the hand-off this tab just came back from failed. Told once.
export function takeHandOffFailed(): boolean {
  try {
    let failed =
      window.sessionStorage.getItem(ConnectFailedSessionStorageKey) !== null;
    window.sessionStorage.removeItem(ConnectFailedSessionStorageKey);
    return failed;
  } catch {
    return false;
  }
}

// The secure origin's sign-in, told to connect `site` (the page the visitor
// is on). Everything rides in the fragment, which no server sees.
export function connectEntryURL(
  site: string,
  hash: string,
  device: string,
): string {
  return withFragment(pageURL('sign-in'), {
    site,
    nonceHash: hash,
    device,
  });
}

export function currentPageWithoutFragment(): string {
  let url = new URL(window.location.href);
  url.hash = '';
  return url.href;
}

export function isReturnPath(): boolean {
  return window.location.pathname === `/${CONNECT_RETURN_PATH}`;
}

// The code in the return address's fragment, taken out of the address before
// anything else reads it.
export function takeReturnCode(): string | undefined {
  let hash = window.location.hash;
  window.history.replaceState(
    window.history.state,
    '',
    window.location.pathname + window.location.search,
  );
  let code = new URLSearchParams(hash.replace(/^#/, '')).get('code');
  return code || undefined;
}

type StoredSessions = Record<string, ConnectSession>;

function readSessions(): StoredSessions {
  try {
    let value = JSON.parse(
      window.localStorage.getItem(ConnectSessionLocalStorageKey) ?? '{}',
    );
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

// The connect session this browser holds for `realm`, if any.
export function storedSession(realm: string): ConnectSession | undefined {
  let session = readSessions()[realm];
  if (
    session &&
    typeof session.token === 'string' &&
    typeof session.user === 'string' &&
    typeof session.expiresAt === 'string'
  ) {
    return session;
  }
  return undefined;
}

export function storeSession(realm: string, session: ConnectSession): void {
  let sessions = readSessions();
  sessions[realm] = session;
  window.localStorage.setItem(
    ConnectSessionLocalStorageKey,
    JSON.stringify(sessions),
  );
}

export function forgetSession(realm: string): void {
  let sessions = readSessions();
  delete sessions[realm];
  try {
    window.localStorage.setItem(
      ConnectSessionLocalStorageKey,
      JSON.stringify(sessions),
    );
  } catch {
    // Nothing held where storage can't be reached.
  }
}

export function hasExpired(session: ConnectSession, now = Date.now()) {
  let end = Date.parse(session.expiresAt);
  return !Number.isFinite(end) || end <= now;
}

// How long until the session expires; negative once it has.
export function millisUntilExpiry(session: ConnectSession, now = Date.now()) {
  let end = Date.parse(session.expiresAt);
  return Number.isFinite(end) ? end - now : Number.NEGATIVE_INFINITY;
}
