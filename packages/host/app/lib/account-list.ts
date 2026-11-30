// The other accounts this browser can switch to are listed by the secure
// origin, in a frame in the account menu (`packages/secure-origin`'s
// `security/account-frame.js`): their sessions stay on that origin, where
// card code in this page can't read them. The app learns the list's height,
// that a switch has begun, and, once it is ready, the chosen account's
// single-use Matrix login token, which it redeems as it does one handed back
// in the address.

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
  if (!/localhost|127\.0\.0\.1|\[::1\]/i.test(pageOrigin)) {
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
  | { type: 'switching'; user: string }
  | {
      type: 'handoff';
      user: string;
      loginToken: string;
      deviceId?: string;
      keepWindows: boolean;
    }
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
  let user = typeof message.user === 'string' ? message.user : undefined;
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
    case 'switching':
    case 'needs-navigation':
      return user ? { type: message.type, user } : undefined;
    case 'handoff':
      if (!user || typeof message.loginToken !== 'string') {
        return undefined;
      }
      return {
        type: 'handoff',
        user,
        loginToken: message.loginToken,
        ...(typeof message.deviceId === 'string' && message.deviceId
          ? { deviceId: message.deviceId }
          : {}),
        keepWindows: message.keepWindows === true,
      };
    default:
      return undefined;
  }
}
