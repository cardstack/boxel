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
export const UNVERIFIED_OPENID_TOKEN = JSON.stringify({
  errors: [`Unable to verify OpenID token`],
});

// What exchanging a Matrix OpenID token for a session answers: the session's
// token, or why none was minted. A body that isn't JSON or that names no
// token, a lifetime or server name that isn't one, and a token the issuing
// homeserver doesn't vouch for are a bad request; a Matrix user with no
// Boxel account is refused.
export type OpenIdSessionOutcome =
  | { kind: 'session'; jwt: string }
  | { kind: 'bad-request'; message: string }
  | { kind: 'no-account'; message: string };

// What minting a session reads: the `Utils` that word no response.
export type OpenIdSessionUtils = Pick<Utils, 'createJWT' | 'ensureSessionRoom'>;

// Exchanges the Matrix OpenID token a request body carries for a session:
// asks the issuing homeserver who the token vouches for (ADR 004 §1.3),
// makes sure that user has a session room, and mints the session. Anything
// that fails rather than refuses (the homeserver can't be logged in to, the
// session room can't be made) throws.
export async function exchangeOpenIdToken(
  matrixClient: MatrixClient,
  utils: OpenIdSessionUtils,
  body: string,
): Promise<OpenIdSessionOutcome> {
  if (!(await matrixClient.isTokenValid())) {
    await matrixClient.login();
  }
  let badRequest = (message: string): OpenIdSessionOutcome => ({
    kind: 'bad-request',
    message,
  });
  let json;
  try {
    json = JSON.parse(body);
  } catch (e) {
    return badRequest(`Request body is not valid JSON`);
  }
  let { access_token, matrix_server_name, lifetime } = json as {
    access_token?: string;
    matrix_server_name?: unknown;
    lifetime?: string;
  };
  if (!access_token) {
    return badRequest(`Request body missing 'access_token' property`);
  }
  if (lifetime != null && lifetime !== 'extended') {
    return badRequest(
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
    return badRequest(`'matrix_server_name' must be a Matrix server name`);
  }
  let user = await matrixClient.verifyOpenIdToken(
    access_token,
    matrix_server_name ?? matrixClient.serverName,
  );
  if (!user) {
    return badRequest(`Unable to verify OpenID token`);
  }
  let roomId;
  // Only create a session room if the user is different from the backend user
  // because we can't create DM rooms with ourselves
  // and these are used just for direct messaging.
  if (matrixClient.getUserId() !== user) {
    try {
      roomId = await utils.ensureSessionRoom(user);
    } catch (e) {
      if (e instanceof SessionUserNotFoundError) {
        return { kind: 'no-account', message: e.message };
      }
      throw e;
    }
  }
  let jwt = await utils.createJWT(user, roomId, {
    extendedLifetime: lifetime === 'extended',
  });
  return { kind: 'session', jwt };
}

export class MatrixBackendAuthentication {
  private matrixClient: MatrixClient;
  private utils: Utils;
  constructor(matrixClient: MatrixClient, utils: Utils) {
    this.matrixClient = matrixClient;
    this.utils = utils;
  }

  async createSession(request: Request): Promise<Response> {
    let outcome = await exchangeOpenIdToken(
      this.matrixClient,
      this.utils,
      await request.text(),
    );
    switch (outcome.kind) {
      case 'bad-request':
        return this.utils.badRequest(
          JSON.stringify({ errors: [outcome.message] }),
        );
      case 'no-account':
        return this.utils.createResponse(
          JSON.stringify({ errors: [outcome.message] }),
          {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      case 'session':
        return this.utils.createResponse(null, {
          status: 201,
          headers: {
            'Content-Type': 'application/json',
            Authorization: outcome.jwt,
            'Access-Control-Expose-Headers': 'Authorization',
          },
        });
    }
  }
}
