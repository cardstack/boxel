import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  CLI_AUTH_TIMEOUT_MS,
  describeDuration,
} from '@cardstack/runtime-common/cli-auth';
import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';

import type { MatrixAuth } from './auth.ts';
import { openBrowser } from './open-browser.ts';

// Re-exported so this module's long-standing public surface is unchanged now
// that the browser opener lives in its own module (shared with `browse`).
export { openBrowser };

// The authorization page states this same window to the person waiting in it, so
// the two read it from one place.
export const DEFAULT_TIMEOUT_MS = CLI_AUTH_TIMEOUT_MS;
const CALLBACK_PATH = '/callback';

export { describeDuration };

// The user never finished in the browser (or never got there).
export class SsoTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsoTimeoutError';
  }
}

// The host app's Boxel mark, inlined with its brand teal baked in: this page is
// served from a loopback listener with no other assets to reference.
const BOXEL_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 22" width="22" height="22"><path fill="#00ffba" d="M17 22H5a5.006 5.006 0 0 1-5-5V5a5.006 5.006 0 0 1 5-5h12a5.005 5.005 0 0 1 5 5v12a5.006 5.006 0 0 1-5 5M3.271 2.425a.907.907 0 0 0-.682 1.515 1 1 0 0 0 .047.052L5.85 7.18a1.68 1.68 0 0 1 .433 1.039v5.566a1.68 1.68 0 0 1-.433 1.039l-3.215 3.188a1 1 0 0 0-.049.057.923.923 0 0 0 .7 1.509.9.9 0 0 0 .673-.3l3.15-3.128a1.7 1.7 0 0 1 1.042-.429h5.7a1.7 1.7 0 0 1 1.042.429l3.187 3.16a1 1 0 0 0 .051.045.9.9 0 0 0 .58.213.924.924 0 0 0 .7-1.508l-.037-.041-.007-.007-.036-.037-3.179-3.152a1.68 1.68 0 0 1-.432-1.039V8.219a1.68 1.68 0 0 1 .433-1.039l3.118-3.092a.923.923 0 0 0-.559-1.645.9.9 0 0 0-.492.148.6.6 0 0 0-.139.1l-3.187 3.16a1.7 1.7 0 0 1-1.042.429h-5.7a1.7 1.7 0 0 1-1.042-.429L3.922 2.694l-.053-.047a.92.92 0 0 0-.598-.222" transform="translate(0 -.001)"/><path fill="#00ffba" d="M1.117 0H4.97a1.117 1.117 0 0 1 1.117 1.117V4.97A1.117 1.117 0 0 1 4.97 6.087H1.117A1.117 1.117 0 0 1 0 4.97V1.117A1.117 1.117 0 0 1 1.117 0" transform="translate(7.968 8.018)"/></svg>`;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Styled to match the host app's auth screens (AuthContainer + the cli-auth
// page's finished state): the same dark shell, logo placement, type scale, and
// measure, so finishing here doesn't feel like leaving the product. All of it
// is inlined because nothing else is served from this address.
function page(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Boxel CLI</title>
<style>
  body {
    margin: 0;
    min-height: 100dvh;
    background-color: #191624;
    color: #fff;
    font: 0.875rem/1.4 'IBM Plex Sans', 'Helvetica Neue', Arial, sans-serif;
  }
  .logo {
    position: absolute;
    top: 1.33rem;
    left: 1.33rem;
    width: 2rem;
    height: 2rem;
  }
  .logo svg {
    width: 100%;
    height: 100%;
  }
  main {
    display: flex;
    flex-direction: column;
    justify-content: center;
    box-sizing: border-box;
    min-height: 100dvh;
    max-width: 25rem;
    margin: 0 auto;
    padding: 1.33rem;
  }
  h1 {
    margin: 0 0 0.75rem;
    font-size: 1.25rem;
    font-weight: 600;
    line-height: 1.4;
  }
  p {
    margin: 0 0 1.33rem;
  }
</style>
</head>
<body>
<div class="logo" aria-hidden="true">${BOXEL_LOGO_SVG}</div>
<main>
<h1>${title}</h1>
${bodyHtml}
</main>
</body>
</html>`;
}

function successPage(title = 'You’re signed in'): string {
  return page(
    title,
    `<p>Return to your terminal to continue. You can close this tab.</p>`,
  );
}

function errorPage(message: string): string {
  return page(
    'Sign-in failed',
    `<p>${escapeHtml(message)}</p>
<p>Return to your terminal for details.</p>`,
  );
}

// A session the authorizing page logged in for and handed over directly, as
// opposed to a single-use token this process still has to redeem.
export interface PostedSession {
  accessToken: string;
  deviceId: string;
  userId: string;
}

// A session signed in on the secure origin, which the secure window posts
// after the user confirms it is them (`boxel keys sign-in`).
export interface PostedSecureSession {
  token: string;
  userId: string;
  expiresAt: string;
}

// The ways a browser can finish the flow:
//
// - a single-use Matrix login token, for this process to redeem for a device
//   of its own. The secure origin's `cli-auth` page sends it, and so does a
//   Google sign-in on the `/cli-auth` page of a server with no secure origin,
//   through its Matrix server's single sign-on. A `?loginToken=` navigation is
//   the form every version of the CLI accepts; the secure origin POSTs it
//   instead when it also hands over a secure session.
// - the `/cli-auth` page of a server with no secure origin POSTing a Matrix
//   session it already signed in with a password.
// - the secure origin POSTing a secure session alone (`boxel keys sign-in`).
// - the secure window's `connected` page POSTing the end of an OAuth sign-in
//   `boxel keys connect` started: the service's one-use code and the
//   sign-in's state, which the CLI finishes with its own secure session, or
//   why the sign-in ended without them.
// - a page of the secure window the CLI opened to finish a change there (an
//   approval that grants a key a new destination, or a swap that does),
//   POSTing how it ended. It carries no session and no result to act on: the
//   CLI reads what changed from the realm server.
// - the realm server's OAuth provider redirecting the browser back with an
//   authorization code (`boxel profile add`'s OAuth sign-in), only on a listener
//   started with `oauthRedirect`. Its `state` is this listener's nonce, and
//   `iss` names the provider that sent it. A refusal (`?error=`) fails the
//   wait instead.
export type LoopbackResult =
  | {
      kind: 'loginToken';
      loginToken: string;
      secureSession?: PostedSecureSession;
    }
  | { kind: 'session'; session: PostedSession }
  | { kind: 'secureSession'; session: PostedSecureSession }
  | {
      kind: 'oauth';
      outcome: { code: string; state: string } | { error: string };
    }
  | { kind: 'window'; outcome: WindowOutcome }
  | { kind: 'oauthRedirect'; code: string; iss: string | null };

// How a page of the secure window the CLI opened ended: the change it was
// opened for was made (`done`), or the user cancelled or closed the window
// first (`cancelled`). Only the realm server says what changed.
export type WindowOutcome = 'done' | 'cancelled';

const WINDOW_OUTCOMES: readonly string[] = ['done', 'cancelled'];

export interface LoopbackCallback {
  // Where the browser should come back to. The authorization page rebuilds this
  // from `port` and `state` rather than being handed it, so the two must agree
  // on CALLBACK_PATH.
  redirectUrl: string;
  port: number;
  state: string;
  waitForResult(): Promise<LoopbackResult>;
  close(): void;
}

const MAX_CALLBACK_BODY_BYTES = 8 * 1024;

// `Connection: close` so the browser doesn't hold the socket open after reading
// the page. A kept-alive socket outlives `server.close()` and keeps the CLI
// running after it has nothing left to do.
const HTML_RESPONSE_HEADERS = {
  'Content-Type': 'text/html',
  Connection: 'close',
};

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_CALLBACK_BODY_BYTES) {
      throw new Error('callback body too large');
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Binds 127.0.0.1 on an ephemeral port. Bound before the browser opens so the
// redirect URL (and therefore the state nonce) is fixed up front.
export async function startLoopbackCallback(opts?: {
  state?: string;
  timeoutMs?: number;
  // Read a navigation as an OAuth authorization response (`?code=` or
  // `?error=`) rather than as a Matrix login token.
  oauthRedirect?: boolean;
}): Promise<LoopbackCallback> {
  const state = opts?.state ?? randomBytes(16).toString('hex');
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const oauthRedirect = opts?.oauthRedirect ?? false;

  let resolveResult: (result: LoopbackResult) => void;
  let rejectResult: (err: Error) => void;
  const resultPromise = new Promise<LoopbackResult>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  // The callback can arrive before anyone awaits `waitForResult`, and a bare
  // rejection there would surface as an unhandled rejection. Marking it handled
  // is safe: `waitForResult` races this same promise and still sees the error.
  resultPromise.catch(() => {});

  // Settle only once the page has reached the browser. Settling is what triggers
  // `close()`, which tears sockets down — do it first and the user is left
  // looking at a failed navigation instead of the outcome.
  const fail = (res: ServerResponse, shown: string, thrown: string) => {
    res.writeHead(400, HTML_RESPONSE_HEADERS);
    res.end(errorPage(shown), () => rejectResult(new Error(thrown)));
  };

  const succeed = (
    res: ServerResponse,
    result: LoopbackResult,
    title?: string,
  ) => {
    res.writeHead(200, HTML_RESPONSE_HEADERS);
    res.end(successPage(title), () => resolveResult(result));
  };

  const server = createServer((req, res) => {
    void (async () => {
      const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (requestUrl.pathname !== CALLBACK_PATH) {
        res.writeHead(404, { Connection: 'close' }).end();
        return;
      }

      // A POST carries a session or login token the page already obtained; a
      // navigation carries a login token. Both carry the nonce.
      let posted: URLSearchParams | undefined;
      if (req.method === 'POST') {
        try {
          posted = new URLSearchParams(await readBody(req));
        } catch (err: any) {
          fail(res, 'That sign-in response was not readable.', err.message);
          return;
        }
      }

      // A browser on this machine can reach any loopback port, so the nonce is
      // what distinguishes this sign-in from anything else that happens to
      // knock on the port mid-flow.
      const seenState =
        posted?.get('state') ?? requestUrl.searchParams.get('state');
      if (seenState !== state) {
        fail(
          res,
          'This sign-in request was not recognized.',
          'callback did not carry the expected state value',
        );
        return;
      }

      if (posted?.has('window_outcome')) {
        const outcome = posted.get('window_outcome') ?? '';
        if (!WINDOW_OUTCOMES.includes(outcome)) {
          fail(
            res,
            'That response from the secure window was not recognized.',
            'callback POST named an unknown window_outcome',
          );
          return;
        }
        succeed(
          res,
          { kind: 'window', outcome: outcome as WindowOutcome },
          'Back to your terminal',
        );
        return;
      }

      if (posted?.has('oauth_error')) {
        succeed(
          res,
          {
            kind: 'oauth',
            outcome: { error: posted.get('oauth_error') || 'failed' },
          },
          'Back to your terminal',
        );
        return;
      }
      if (posted?.has('oauth_code')) {
        const code = posted.get('oauth_code');
        const oauthState = posted.get('oauth_state');
        if (!code || !oauthState) {
          fail(
            res,
            'That sign-in did not include its code.',
            'callback POST was missing oauth_code or oauth_state',
          );
          return;
        }
        succeed(
          res,
          { kind: 'oauth', outcome: { code, state: oauthState } },
          'Back to your terminal',
        );
        return;
      }

      let secureSession: PostedSecureSession | undefined;
      if (posted?.has('secure_session')) {
        const token = posted.get('secure_session');
        const userId = posted.get('user_id');
        const expiresAt = posted.get('expires_at');
        if (!token || !userId || !expiresAt) {
          fail(
            res,
            'That sign-in did not include a complete session.',
            'callback POST was missing secure_session, user_id, or expires_at',
          );
          return;
        }
        secureSession = { token, userId, expiresAt };
      }

      if (posted?.has('login_token')) {
        const loginToken = posted.get('login_token');
        if (!loginToken) {
          fail(
            res,
            'That sign-in did not include a complete session.',
            'callback POST had an empty login_token',
          );
          return;
        }
        succeed(res, {
          kind: 'loginToken',
          loginToken,
          ...(secureSession ? { secureSession } : {}),
        });
        return;
      }

      if (secureSession) {
        succeed(res, { kind: 'secureSession', session: secureSession });
        return;
      }

      if (posted) {
        const accessToken = posted.get('access_token');
        const deviceId = posted.get('device_id');
        const userId = posted.get('user_id');
        if (!accessToken || !deviceId || !userId) {
          fail(
            res,
            'That sign-in did not include a complete session.',
            'callback POST was missing access_token, device_id, or user_id',
          );
          return;
        }
        succeed(res, {
          kind: 'session',
          session: { accessToken, deviceId, userId },
        });
        return;
      }

      if (oauthRedirect) {
        const params = requestUrl.searchParams;
        const code = params.get('code');
        if (code) {
          succeed(res, { kind: 'oauthRedirect', code, iss: params.get('iss') });
          return;
        }
        const error = params.get('error') ?? 'no code was returned';
        const description = params.get('error_description');
        fail(
          res,
          error === 'access_denied'
            ? 'Boxel CLI was not allowed to sign in. You can close this tab.'
            : 'The sign-in did not finish. You can close this tab and try again.',
          error === 'access_denied'
            ? 'You chose Deny in the browser, so no profile was saved.'
            : `The sign-in did not finish: ${error}${
                description ? ` (${description})` : ''
              }`,
        );
        return;
      }

      const loginToken = requestUrl.searchParams.get('loginToken');
      if (!loginToken) {
        const reason =
          requestUrl.searchParams.get('error') ?? 'no login token was returned';
        fail(
          res,
          'The homeserver did not return a login token.',
          `sign-in did not complete: ${reason}`,
        );
        return;
      }

      succeed(res, { kind: 'loginToken', loginToken });
    })().catch((err: unknown) => {
      // Without this, anything unexpected in the handler is an unhandled
      // rejection and the CLI waits out the whole timeout for a callback that
      // has already failed. Reject with what went wrong instead, so the command
      // exits on the real reason.
      const error = err instanceof Error ? err : new Error(String(err));
      // The terminal reports the rejection either way; what differs is whether
      // there is still a response left to write. Past `headersSent` a second
      // `writeHead` would throw from inside this handler, so the socket is
      // abandoned rather than answered.
      if (res.headersSent) {
        rejectResult(error);
        res.destroy();
        return;
      }
      fail(res, 'That sign-in could not be completed.', error.message);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address() as AddressInfo;
  const redirectUrl = `http://127.0.0.1:${port}${CALLBACK_PATH}?state=${state}`;

  let timer: NodeJS.Timeout | undefined;
  // Callers close defensively — `waitForResult()` closes when it settles and
  // `browserLogin()` closes again in its own `finally` — so closing has to be
  // safe to repeat.
  let closed = false;
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    server.close();
    // `close()` only stops listening; established sockets keep the event loop
    // alive, so the CLI would sit there having already finished. Closing only
    // *idle* sockets isn't enough — a browser follows the page with further
    // requests of its own (favicon, and whatever else it fancies), so the socket
    // often isn't idle at this moment. Every response is flushed before the flow
    // settles, so nothing in flight is lost by being blunt here.
    server.closeAllConnections();
  };

  return {
    redirectUrl,
    port,
    state,
    close,
    waitForResult: () =>
      Promise.race([
        resultPromise,
        new Promise<LoopbackResult>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new SsoTimeoutError(
                  `Timed out after ${describeDuration(timeoutMs)} waiting for ` +
                    'the browser sign-in to complete. ' +
                    (oauthRedirect
                      ? 'Run the same `boxel profile add` again to start over, ' +
                        'or add --no-browser to sign in with a code on any device.'
                      : 'Re-run with --no-browser to sign in with a username ' +
                        'and password instead.'),
                ),
              ),
            timeoutMs,
          );
        }),
      ]).finally(close),
  };
}

interface MatrixLoginResponse {
  access_token: string;
  device_id: string;
  user_id: string;
}

export async function redeemLoginToken(
  matrixUrl: string,
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<MatrixAuth> {
  const response = await fetchFn(
    new URL('_matrix/client/v3/login', matrixUrl).href,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'm.login.token', token }),
    },
  );

  const json = (await response.json()) as MatrixLoginResponse;
  if (!response.ok) {
    throw new Error(
      `Matrix token login failed: ${response.status} ${JSON.stringify(json)}`,
    );
  }

  return {
    accessToken: json.access_token,
    deviceId: json.device_id,
    userId: json.user_id,
    matrixUrl,
  };
}

// Copies text through the platform's clipboard tool. Best-effort in the same
// way as openBrowser: reports failure rather than throwing, so the caller can
// tell the user to copy by hand. Linux offers no single tool, so the common
// ones are tried in turn.
export async function copyToClipboard(text: string): Promise<boolean> {
  const candidates: [string, string[]][] =
    process.platform === 'darwin'
      ? [['pbcopy', []]]
      : process.platform === 'win32'
        ? [['clip', []]]
        : [
            ['wl-copy', []],
            ['xclip', ['-selection', 'clipboard']],
            ['xsel', ['--clipboard', '--input']],
          ];

  for (const [command, args] of candidates) {
    const copied = await new Promise<boolean>((resolve) => {
      try {
        const child = spawn(command, args, {
          stdio: ['pipe', 'ignore', 'ignore'],
        });
        child.once('error', () => resolve(false));
        child.once('close', (code) => resolve(code === 0));
        // A missing tool surfaces as an error on the child and EPIPE here;
        // swallow the latter so the attempt reports false instead of crashing.
        child.stdin.once('error', () => {});
        child.stdin.end(text);
      } catch {
        resolve(false);
      }
    });
    if (copied) {
      return true;
    }
  }
  return false;
}

// What the copy-key watcher needs from stdin, so tests can hand in a stand-in.
type KeyInput = NodeJS.EventEmitter & {
  isTTY?: boolean;
  readableFlowing: boolean | null;
  setRawMode?: (mode: boolean) => void;
  resume(): void;
  pause(): void;
};

export interface CopyKeyWatchOptions {
  log?: (message: string) => void;
  copyFn?: (text: string) => Promise<boolean>;
  stdin?: KeyInput;
  exit?: (code?: number) => void;
}

// While the CLI waits on the browser, `c` copies the authorization URL — for
// anyone whose default browser isn't the one they want to finish in. Raw mode
// is what makes single keypresses visible, and it also swallows Ctrl-C, so
// Ctrl-C is re-implemented here; the waiting message promises both keys.
//
// Returns a stop function, or undefined when stdin is not a TTY (piped input
// has no keys to press).
export function watchForCopyKey(
  url: string,
  options?: CopyKeyWatchOptions,
): (() => void) | undefined {
  const {
    log = console.log,
    copyFn = copyToClipboard,
    stdin = process.stdin as KeyInput,
    exit = process.exit,
  } = options ?? {};

  if (!stdin.isTTY || !stdin.setRawMode) {
    return undefined;
  }

  const wasFlowing = stdin.readableFlowing;
  const stop = () => {
    stdin.removeListener('data', onData);
    stdin.setRawMode?.(false);
    if (!wasFlowing) {
      stdin.pause();
    }
  };

  const onData = (chunk: Buffer | string) => {
    const input = chunk.toString();
    if (input.includes('\u0003')) {
      stop();
      exit(130);
      return;
    }
    if (input.toLowerCase().includes('c')) {
      void copyFn(url).then((copied) =>
        log(
          copied
            ? 'Copied the sign-in URL to your clipboard.'
            : 'No clipboard tool answered; copy the URL printed above instead.',
        ),
      );
    }
  };

  stdin.setRawMode(true);
  stdin.on('data', onData);
  stdin.resume();
  return stop;
}

export const CLI_AUTH_PATH = 'cli-auth';

// The host app's authorization page. On a server with a secure origin it
// forwards to the secure origin's `cli-auth` page with the same port and
// state; on one without, it is that host app's own sign-in. The CLI opens it
// when the realm server's secure origin can't sign a profile in (see
// `buildSecureCliAuthUrl`), or when `--host-url` names it.
//
// The listener is identified by port rather than by handing over its URL. A URL
// in a query argument reads as an SSRF attempt to the WAF in front of deployed
// realm servers, which answers 403 (`EC2MetaDataSSRF_QUERYARGUMENTS`). Sending
// only the port is also tighter: the page can address nothing but loopback,
// so there is no supplied origin for it to have to distrust.
export function buildCliAuthUrl(
  hostUrl: string,
  callback: { port: number; state: string },
): string {
  const url = new URL(CLI_AUTH_PATH, ensureTrailingSlash(hostUrl));
  url.searchParams.set('port', String(callback.port));
  url.searchParams.set('state', callback.state);
  return url.href;
}

// The address of one of the secure origin's pages, each at its own path
// beneath the secure origin's URL.
export function secureOriginPageUrl(
  secureOriginUrl: string,
  page: string,
): URL {
  const url = new URL(secureOriginUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${page}`;
  return url;
}

// The secure origin's sign-in for a new profile (its `cli-auth` page). It
// hands the listener a Matrix login token to redeem, and, because this CLI
// asks for one with `session=secure`, the secure session `boxel keys` uses,
// so one sign-in sets up both. As with the app's page, the listener is named
// by port alone.
export function buildSecureCliAuthUrl(
  secureOriginUrl: string,
  callback: { port: number; state: string },
): string {
  const url = secureOriginPageUrl(secureOriginUrl, 'cli-auth');
  url.searchParams.set('port', String(callback.port));
  url.searchParams.set('state', callback.state);
  url.searchParams.set('session', 'secure');
  return url.href;
}

// The page is paired with one homeserver, so a session it returns should be
// valid on the homeserver this profile is being created against. Checking it
// here turns a host/homeserver mismatch into a clear message instead of a
// confusing failure later, when realm tokens are first requested.
async function verifySession(
  matrixUrl: string,
  session: PostedSession,
  fetchFn: typeof fetch,
): Promise<void> {
  const response = await fetchFn(
    new URL('_matrix/client/v3/account/whoami', matrixUrl).href,
    { headers: { Authorization: `Bearer ${session.accessToken}` } },
  );
  if (!response.ok) {
    throw new Error(
      `The browser returned a session that ${matrixUrl} does not recognize ` +
        `(${response.status}). Check that the host app and homeserver belong ` +
        'to the same environment.',
    );
  }
  const who = (await response.json()) as { user_id?: string };
  if (who.user_id !== session.userId) {
    throw new Error(
      `The browser returned a session for ${who.user_id ?? 'an unknown user'} ` +
        `but reported ${session.userId}.`,
    );
  }
}

export interface BrowserLoginOptions {
  matrixUrl: string;
  // Origin of the host app serving the authorization page, opened when
  // `secureOriginUrl` is not given.
  hostUrl: string;
  // The realm server's secure origin, when it signs profiles in. Its
  // `cli-auth` page is opened instead of the host app's.
  secureOriginUrl?: string;
  // Ends a secure session that came with a login token that couldn't be
  // redeemed, so nothing leaves it live with no profile holding it.
  discardSecureSession?: (session: PostedSecureSession) => Promise<void>;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  openBrowserFn?: (url: string) => Promise<boolean>;
  // Where to tell the user what's happening. Injected so tests stay quiet.
  log?: (message: string) => void;
  copyToClipboardFn?: (text: string) => Promise<boolean>;
}

// What a browser sign-in gives the new profile: a Matrix device of its own,
// and, from the secure origin, a secure session for `boxel keys`.
export type BrowserLoginResult = MatrixAuth & {
  secureSession?: PostedSecureSession;
};

// Sign in through the browser. The authorization page decides how the user
// authenticates. The secure origin always ends with a single-use login token
// to redeem, with a secure session beside it. The app's page ends one of two
// ways: Google sends the browser back through Synapse with a single-use token
// to redeem, or the page signs in with a password and hands over the
// resulting session directly.
export async function browserLogin(
  options: BrowserLoginOptions,
): Promise<BrowserLoginResult> {
  const {
    matrixUrl,
    hostUrl,
    secureOriginUrl,
    discardSecureSession,
    timeoutMs,
    fetchFn = fetch,
    openBrowserFn = openBrowser,
    log = console.log,
    copyToClipboardFn = copyToClipboard,
  } = options;

  const callback = await startLoopbackCallback({ timeoutMs });
  let stopCopyKey: (() => void) | undefined;
  try {
    const authUrl = secureOriginUrl
      ? buildSecureCliAuthUrl(secureOriginUrl, callback)
      : buildCliAuthUrl(hostUrl, callback);
    const opened = await openBrowserFn(authUrl);
    if (opened) {
      log('Opening your browser to sign in or create an account...');
      log(`If it didn't open, visit:\n  ${authUrl}`);
    } else {
      log(
        `Open this URL in your browser to sign in or create an account:\n  ${authUrl}`,
      );
    }
    stopCopyKey = watchForCopyKey(authUrl, { log, copyFn: copyToClipboardFn });
    log(
      `Waiting up to ${describeDuration(timeoutMs ?? DEFAULT_TIMEOUT_MS)} for ` +
        'you to finish in the browser. ' +
        (stopCopyKey
          ? 'Press c to copy the URL, or Ctrl-C to stop.'
          : 'Press Ctrl-C to stop.'),
    );

    const result = await callback.waitForResult();
    if (result.kind === 'loginToken') {
      let auth;
      try {
        auth = await redeemLoginToken(matrixUrl, result.loginToken, fetchFn);
      } catch (e) {
        if (result.secureSession) {
          await discardSecureSession?.(result.secureSession).catch(() => {});
        }
        throw e;
      }
      return result.secureSession
        ? { ...auth, secureSession: result.secureSession }
        : auth;
    }
    if (result.kind !== 'session') {
      throw new Error('The browser returned a different kind of sign-in.');
    }
    await verifySession(matrixUrl, result.session, fetchFn);
    return { ...result.session, matrixUrl };
  } finally {
    stopCopyKey?.();
    callback.close();
  }
}
