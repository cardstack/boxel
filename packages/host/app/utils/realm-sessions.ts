import window from 'ember-window-mock';

import { inMemorySessions } from '@cardstack/runtime-common/in-memory-sessions';
import { presentsAsOAuthTabToken } from '@cardstack/runtime-common/oauth-tab-token';
import { presentsAsRunToken } from '@cardstack/runtime-common/run-token';

import { SessionLocalStorageKey } from './local-storage-keys';

// The realm sessions this tab holds, as the raw JSON map from realm URL to
// session. A command's prerender tab (an automation run's among them), and
// the tab of a capture an OAuth app starts, hold them in memory (see
// `inMemorySessions`); every other tab holds them in local storage.
export function readRealmSessionsString(): string | null {
  let sessions = inMemorySessions();
  if (sessions) {
    return JSON.stringify(sessions);
  }
  return window.localStorage.getItem(SessionLocalStorageKey);
}

export function readRealmSessions(): Record<string, string> | undefined {
  let sessions = inMemorySessions();
  if (sessions) {
    return sessions;
  }
  let sessionsString = window.localStorage.getItem(SessionLocalStorageKey);
  return sessionsString ? JSON.parse(sessionsString) : undefined;
}

// Once another tab has switched this browser to another account (ADR 060
// §1.3), the sessions this browser shares between its tabs, in local storage
// and the auth service worker, are the new account's. This tab still holds the
// old account's in memory, so it must make no request with them and must
// never write over the new account's: a refresh or sign-in that fails here
// would otherwise remove them, and sign the other tab out.
let sharedSessionsHeld = false;

export function holdSharedSessions(): void {
  sharedSessionsHeld = true;
}

export function releaseSharedSessions(): void {
  sharedSessionsHeld = false;
}

export function areSharedSessionsHeld(): boolean {
  return sharedSessionsHeld;
}

// Replaces the tab's realm sessions where the tab holds them. A tab whose
// shared sessions are held (`holdSharedSessions`) writes nothing.
export function writeRealmSessions(sessions: Record<string, string>): void {
  let held = inMemorySessions();
  if (held) {
    for (let realmURL of Object.keys(held)) {
      delete held[realmURL];
    }
    Object.assign(held, sessions);
    return;
  }
  if (sharedSessionsHeld) {
    return;
  }
  window.localStorage.setItem(SessionLocalStorageKey, JSON.stringify(sessions));
}

// Whether the tab holds its sessions in memory. Such a tab hands them to no
// one else, except that it answers its own auth service worker's ask with one
// (`sessionsForWorkerRequests`).
export function realmSessionsAreInMemory(): boolean {
  return inMemorySessions() !== undefined;
}

// The tab tokens an OAuth app's tab holds in memory (`oauth-tab-token.ts`),
// or undefined when the tab holds none.
export function heldOAuthTabTokens(): Record<string, string> | undefined {
  let sessions = inMemorySessions();
  if (!sessions) {
    return undefined;
  }
  let tokens = Object.fromEntries(
    Object.entries(sessions).filter(([, token]) =>
      presentsAsOAuthTabToken(token),
    ),
  );
  return Object.keys(tokens).length > 0 ? tokens : undefined;
}

// The in-memory sessions the tab hands its auth service worker, for the one
// request the worker asks about, so the images and other assets a command
// fetches without its own Authorization header still load. A prerender
// affinity has one browser context, and so one worker, and a command's
// affinity only ever serves commands holding sessions for the same realms
// (`toAffinityKey` in the prerender server), so the worker never answers
// another command's request with them. A run's token is never among them: it
// stays in the page (ADR 026 §1.2). Undefined when the tab holds none.
export function sessionsForWorkerRequests():
  | Record<string, string>
  | undefined {
  let sessions = inMemorySessions();
  if (!sessions) {
    return undefined;
  }
  let forWorker = Object.fromEntries(
    Object.entries(sessions).filter(([, token]) => !presentsAsRunToken(token)),
  );
  return Object.keys(forWorker).length > 0 ? forWorker : undefined;
}
