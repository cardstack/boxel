import type { MatrixClient } from './matrix-client.ts';
import { isMatrixServerName } from './matrix-server-name.ts';

export interface Utils {
  badRequest(message: string): Response;
  createResponse(
    body: BodyInit | null,
    responseInit: ResponseInit | undefined,
  ): Response;
  // `extendedLifetime` is a request from the caller, not a guarantee. An
  // implementation that has no reason to hand out long-lived tokens ignores it
  // and mints its usual lifetime.
  createJWT(
    user: string,
    sessionRoom?: string,
    opts?: { extendedLifetime?: boolean },
  ): Promise<string>;
  // Rejects with `SessionUserNotFoundError` for a Matrix user with no Boxel
  // account.
  ensureSessionRoom(user: string): Promise<string>;
}

// A Matrix user with no Boxel account on this realm server, which is made when
// they first sign in to Boxel. A session minted for
// them would carry no session room, so none is minted.
export class SessionUserNotFoundError extends Error {
  readonly user: string;
  constructor(user: string) {
    super(
      `${user} has no Boxel account on this realm server; sign in to Boxel as ${user} first`,
    );
    this.user = user;
  }
}

// What a session request's body asks for: the Matrix OpenID token, the
// homeserver that issued it (undefined for the paired homeserver), and
// whether the caller asked for an extended lifetime.
export interface SessionRequest {
  openIdToken: string;
  matrixServerName: string | undefined;
  extendedLifetime: boolean;
}

// A session request's body, read: what it asks for, or the 400 message for a
// body that asks for nothing a session can be minted from. The message is
// itself JSON, `{"errors":[…]}`, which is how both servers' session routes
// word it.
export function parseSessionRequest(
  body: string,
): SessionRequest | { malformed: string } {
  let malformed = (error: string) => ({
    malformed: JSON.stringify({ errors: [error] }),
  });
  let json;
  try {
    json = JSON.parse(body);
  } catch (e) {
    return malformed(`Request body is not valid JSON`);
  }
  let { access_token, matrix_server_name, lifetime } = json as {
    access_token?: string;
    matrix_server_name?: unknown;
    lifetime?: string;
  };
  if (!access_token) {
    return malformed(`Request body missing 'access_token' property`);
  }
  if (lifetime != null && lifetime !== 'extended') {
    return malformed(
      `'lifetime' must be omitted or "extended" (got "${lifetime}")`,
    );
  }
  // The homeserver that issued the token, as a Matrix OpenID token response
  // names it. A client that sends none is a user of the paired homeserver.
  if (
    matrix_server_name != null &&
    (typeof matrix_server_name !== 'string' ||
      !isMatrixServerName(matrix_server_name))
  ) {
    return malformed(`'matrix_server_name' must be a Matrix server name`);
  }
  return {
    openIdToken: access_token,
    matrixServerName: matrix_server_name ?? undefined,
    extendedLifetime: lifetime === 'extended',
  };
}

// The 400 message for an OpenID token its homeserver doesn't vouch for.
const UNVERIFIED_OPENID_TOKEN = JSON.stringify({
  errors: [`Unable to verify OpenID token`],
});

// The Matrix side of signing in with an OpenID token: what the realm and the
// realm server each provide, for their own Matrix client, to
// `signInWithOpenIdToken`.
export interface MatrixSignIn {
  // Signs the server's own Matrix client in, where its access token is no
  // longer valid.
  ensureMatrixLogin(): Promise<void>;
  // The Matrix user a homeserver says an OpenID token vouches for, asked
  // through the federation endpoint, or undefined where it vouches for no
  // one. A token with no homeserver named is the paired homeserver's.
  verifyOpenIdToken(
    openIdToken: string,
    matrixServerName: string | undefined,
  ): Promise<string | undefined>;
  // The session room of a user signing in, made where they have none, or
  // none for the server's own Matrix user, who has no room with itself. A
  // user with no Boxel account on this realm server has no room, and the
  // message says so.
  sessionRoomOf(
    user: string,
  ): Promise<{ room: string | undefined } | { noAccount: string }>;
}

// `MatrixSignIn` for a Matrix client, with the server's own way of finding or
// making a user's session room, which rejects with `SessionUserNotFoundError`
// for a user with no Boxel account.
export function matrixSignIn(
  matrixClient: MatrixClient,
  ensureSessionRoom: (user: string) => Promise<string>,
): MatrixSignIn {
  return {
    ensureMatrixLogin: async () => {
      if (!(await matrixClient.isTokenValid())) {
        await matrixClient.login();
      }
    },
    verifyOpenIdToken: (openIdToken, matrixServerName) =>
      matrixClient.verifyOpenIdToken(
        openIdToken,
        matrixServerName ?? matrixClient.serverName,
      ),
    sessionRoomOf: async (user) => {
      // The server's own Matrix user has no room: a DM with oneself can't be
      // made, and the rooms are for messaging the user directly.
      if (matrixClient.getUserId() === user) {
        return { room: undefined };
      }
      try {
        return { room: await ensureSessionRoom(user) };
      } catch (e) {
        if (e instanceof SessionUserNotFoundError) {
          return { noAccount: e.message };
        }
        throw e;
      }
    },
  };
}

// Who signing in with an OpenID token signed in, and their session room; or
// the 400 message for a body that asks for nothing a session can be minted
// from or a token its homeserver doesn't vouch for; or, for a user with no
// Boxel account, the message that says so.
export type OpenIdSignIn =
  | { user: string; sessionRoom: string | undefined }
  | { invalid: string }
  | { noAccount: string };

// The sign-in both servers' session routes run before they mint a session:
// signs the server's Matrix client in, then reads the request, asks the
// issuing homeserver who the token vouches for (ADR 004 §1.3) and finds that
// user's session room. The login comes first, so a sign-in that fails
// answers before a malformed body does.
export async function signInWithOpenIdToken(
  request: SessionRequest | { malformed: string },
  signIn: MatrixSignIn,
): Promise<OpenIdSignIn> {
  await signIn.ensureMatrixLogin();
  if ('malformed' in request) {
    return { invalid: request.malformed };
  }
  let user = await signIn.verifyOpenIdToken(
    request.openIdToken,
    request.matrixServerName,
  );
  if (!user) {
    return { invalid: UNVERIFIED_OPENID_TOKEN };
  }
  let room = await signIn.sessionRoomOf(user);
  if ('noAccount' in room) {
    return room;
  }
  return { user, sessionRoom: room.room };
}

// What exchanging a Matrix OpenID token for a session answers: the session's
// token, or why none was minted. A body that asks for nothing a session can
// be minted from and a token the issuing homeserver doesn't vouch for are a
// bad request, whose message is already the `{"errors":[…]}` document; a
// Matrix user with no Boxel account is refused.
export type OpenIdSessionOutcome =
  | { kind: 'session'; jwt: string }
  | { kind: 'bad-request'; message: string }
  | { kind: 'no-account'; message: string };

// What minting a session reads: the `Utils` that word no response.
export type OpenIdSessionUtils = Pick<Utils, 'createJWT' | 'ensureSessionRoom'>;

// Exchanges the Matrix OpenID token a request body carries for a session:
// signs in with it (`signInWithOpenIdToken`) and mints the session. Anything
// that fails rather than refuses (the homeserver can't be logged in to, the
// session room can't be made) throws.
export async function exchangeOpenIdToken(
  matrixClient: MatrixClient,
  utils: OpenIdSessionUtils,
  body: string,
): Promise<OpenIdSessionOutcome> {
  let parsed = parseSessionRequest(body);
  let signedIn = await signInWithOpenIdToken(
    parsed,
    matrixSignIn(matrixClient, (user) => utils.ensureSessionRoom(user)),
  );
  if ('invalid' in signedIn) {
    return { kind: 'bad-request', message: signedIn.invalid };
  }
  if ('noAccount' in signedIn) {
    return { kind: 'no-account', message: signedIn.noAccount };
  }
  let jwt = await utils.createJWT(signedIn.user, signedIn.sessionRoom, {
    extendedLifetime: !('malformed' in parsed) && parsed.extendedLifetime,
  });
  return { kind: 'session', jwt };
}

export class MatrixBackendAuthentication {
  private signIn: MatrixSignIn;
  private utils: Utils;
  constructor(matrixClient: MatrixClient, utils: Utils) {
    this.signIn = matrixSignIn(matrixClient, (user) =>
      utils.ensureSessionRoom(user),
    );
    this.utils = utils;
  }

  async createSession(request: Request): Promise<Response> {
    let parsed = parseSessionRequest(await request.text());
    let signedIn = await signInWithOpenIdToken(parsed, this.signIn);
    if ('invalid' in signedIn) {
      return this.utils.badRequest(signedIn.invalid);
    }
    if ('noAccount' in signedIn) {
      return this.utils.createResponse(
        JSON.stringify({ errors: [signedIn.noAccount] }),
        {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }
    let jwt = await this.utils.createJWT(signedIn.user, signedIn.sessionRoom, {
      extendedLifetime: !('malformed' in parsed) && parsed.extendedLifetime,
    });
    return this.utils.createResponse(null, {
      status: 201,
      headers: {
        'Content-Type': 'application/json',
        Authorization: jwt,
        'Access-Control-Expose-Headers': 'Authorization',
      },
    });
  }
}
