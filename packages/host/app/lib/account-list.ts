import { isOnThisMachine } from './credential-fields';

// The other accounts this browser keeps are listed by the secure origin, in a
// frame in the account menu (`packages/secure-origin`'s
// `security/account-frame.js`): their sessions stay on that origin, where
// card code in this page can't read them. The app learns only the list's
// height, whether any account is kept and whether the browser is at its
// limit, and which account the user picked. It then switches by sending the
// user to the secure origin (ADR 060): no credential ever comes through the
// frame.

// Where the list is loaded from, on the secure origin at `secureOriginURL`,
// for a page on `pageOrigin`. The origin rides in the fragment, as the
// credential fields' does, and in the query too for a page that isn't on
// the user's own machine.
export function accountListURL(
  secureOriginURL: string,
  pageOrigin: string,
): string {
  let base = secureOriginURL.endsWith('/')
    ? secureOriginURL
    : `${secureOriginURL}/`;
  let url = new URL('accounts', base);
  let params = new URLSearchParams({ origin: pageOrigin }).toString();
  if (!isOnThisMachine(pageOrigin)) {
    url.search = params;
  }
  url.hash = params;
  return url.href;
}

// A message from the list, already checked to come from the frame on the
// secure origin.
export type AccountListMessage =
  | { type: 'ready' }
  | { type: 'unavailable' }
  | { type: 'resize'; height: number }
  | { type: 'accounts'; hasKept: boolean; atLimit: boolean }
  | { type: 'needs-navigation'; user: string };

// Reads a message the frame posted, or undefined for one that isn't a
// message of the list's.
export function readAccountListMessage(
  data: unknown,
): AccountListMessage | undefined {
  if (!data || typeof data !== 'object') {
    return undefined;
  }
  let message = data as Record<string, unknown>;
  switch (message.type) {
    case 'ready':
    case 'unavailable':
      return { type: message.type };
    case 'resize': {
      let height = Number(message.height);
      return Number.isFinite(height) && height >= 0
        ? { type: 'resize', height }
        : undefined;
    }
    case 'accounts':
      return {
        type: 'accounts',
        hasKept: message.hasKept === true,
        atLimit: message.atLimit === true,
      };
    case 'needs-navigation':
      return typeof message.user === 'string' && message.user
        ? { type: 'needs-navigation', user: message.user }
        : undefined;
    default:
      return undefined;
  }
}
