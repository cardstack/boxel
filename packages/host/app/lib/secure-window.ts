import { pageURL, withFragment } from './secure-sign-in';

// The secure window: the secure origin's key pages, opened as a popup. A key's
// value is only ever typed there, in a window whose address bar names the
// secure origin, never in the app page, where card code could read it. Its
// connect mode signs the user in to a service through an OAuth app, from that
// same window, so no token the service issues passes through the app page.
// Its approve mode approves a card's operations, every one on the card's
// definition that needs the user's approval in one confirmation, and its
// review-changes mode the same for the ones whose request changed since they
// were approved; the caller names only the one operation it is blocked on.
// Opened for a switched-on automation, approve mode approves every key
// approval the automation is missing that the user can give, across the card
// types its operations are on, for that automation; opened for several
// automations of one workspace, it approves them all in one confirmation.
// Its share-limits mode is where the owner of a share's key changes the
// share's limits, which the app's session may not. Its connected-apps mode
// lists the apps connected to the user's Boxel account, the other way from
// connect, and is where the user disconnects one.
//
// The app tells the window which page to show and what it is for, and nothing
// else. Everything it says names something (a realm, a card or a card type,
// an operation) or is the one line of reason the window shows as written by
// whoever opened it. The window signs in with its own session, mints its own
// key write tickets, and asks the realm server what each name refers to, so
// the address carries no ticket, session or value, and nothing the app page
// sends can stand in for what the realm server says.

export const SECURE_WINDOW_MODES = [
  'enter-key',
  'replace-key',
  'share-key',
  'swap-key',
  'share-limits',
  'connect',
  'approve',
  'review-changes',
  'connected-apps',
] as const;
export type SecureWindowMode = (typeof SECURE_WINDOW_MODES)[number];

export function isSecureWindowMode(mode: unknown): mode is SecureWindowMode {
  return SECURE_WINDOW_MODES.includes(mode as SecureWindowMode);
}

// What a key is entered, or an account connected, for: an operation on a
// card instance, or on a card type, which is named by its module, its export
// and the realm it is used in.
export type SecureWindowTarget =
  | { kind: 'instance'; card: string; operation?: string }
  | {
      kind: 'type';
      module: string;
      name: string;
      realm: string;
      operation?: string;
    };

// `replace-key` is for an operation, whose key the window finds from the
// user's binding for it, so its target always names one. An account is
// connected for a target, or for a realm whose shared apps the window offers,
// or for nothing in particular.
export type SecureWindowRequest =
  | { mode: 'enter-key'; target?: SecureWindowTarget; reason?: string }
  | {
      mode: 'replace-key';
      target: SecureWindowTarget & { operation: string };
      reason?: string;
    }
  | { mode: 'share-key'; realm: string; reason?: string }
  | {
      mode: 'swap-key' | 'share-limits';
      realm: string;
      share: string;
      reason?: string;
    }
  | {
      mode: 'connect';
      target?: SecureWindowTarget;
      realm?: string;
      reason?: string;
    }
  // Signs one of the user's connections in again, by its key id: the connect
  // page offers only that connection's own app.
  | { mode: 'connect'; reconnect: string; reason?: string }
  | {
      mode: 'approve' | 'review-changes';
      target: SecureWindowTarget;
      reason?: string;
    }
  | { mode: 'approve'; automation: string; reason?: string }
  // Several automations of one workspace, approved in one confirmation.
  | { mode: 'approve'; automations: string[]; reason?: string }
  // The page that can disconnect apps from the account shows nothing its
  // opener wrote, so this mode carries no reason.
  | { mode: 'connected-apps' };

// The popup's size: the page area below the address bar. The key pages are
// laid out for at least 640 wide; the share page puts a key's name and its
// fields on one line from that width. On a screen too short for the height, the
// browser fits the window to the screen and the page scrolls.
export const SECURE_WINDOW_FEATURES = 'popup,width=800,height=1000';

// Whether `value` can name a realm, card or module to the window: an http(s)
// URL, or a prefix-form id (`@cardstack/…`). The window reads nothing else.
export function isSecureWindowName(value: string): boolean {
  if (value.startsWith('@')) {
    return true;
  }
  try {
    let { protocol } = new URL(value);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

// The window's address: the page for the mode, with what it is for in the
// fragment. They are URLs, which a firewall in front of a deployment may
// refuse in a query string, and a fragment never leaves the browser.
export function secureWindowURL(request: SecureWindowRequest): string {
  let fragment: Record<string, string> = {};
  if (request.mode === 'share-key') {
    fragment.realm = request.realm;
  } else if (request.mode === 'swap-key' || request.mode === 'share-limits') {
    fragment.realm = request.realm;
    fragment.share = request.share;
  } else if ('automation' in request) {
    fragment.automation = request.automation;
  } else if ('automations' in request) {
    // Each id is encoded on its own, since a card URL may hold a comma.
    fragment.automations = request.automations
      .map(encodeURIComponent)
      .join(',');
  } else if ('reconnect' in request) {
    fragment.reconnect = request.reconnect;
  } else {
    let target = 'target' in request ? request.target : undefined;
    if (target?.kind === 'instance') {
      fragment.card = target.card;
    } else if (target?.kind === 'type') {
      fragment.module = target.module;
      fragment.name = target.name;
      fragment.realm = target.realm;
    } else if (request.mode === 'connect' && request.realm) {
      fragment.realm = request.realm;
    }
    if (target?.operation) {
      fragment.operation = target.operation;
    }
  }
  if ('reason' in request && request.reason) {
    fragment.reason = request.reason;
  }
  return withFragment(pageURL(request.mode), fragment);
}
