// Driving the OAuth provider's flows in tests: a realm server with the
// provider on, a registered client, and a flow started the way an app starts
// one.

import { createHash, randomBytes } from 'crypto';
import { dirname, join } from 'path';
import { dirSync } from 'tmp';
import fsExtra from 'fs-extra';
import supertest from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { PgAdapter } from '@cardstack/postgres';
import type {
  QueuePublisher,
  QueueRunner,
  Realm,
  RealmPermissions,
} from '@cardstack/runtime-common';
import {
  createVirtualNetwork,
  fixtureDir,
  matrixURL,
  runTestRealmServer,
  testPort,
} from './index.ts';
import {
  testOAuthProviderConfig,
  testOAuthSecureOriginURL,
} from './oauth-provider.ts';
import type { CallerLimit } from '../../lib/oauth-provider/caller-limit.ts';
import type { OAuthProviderMode } from '../../lib/oauth-provider/config.ts';
import type { DeviceCodeLimit } from '../../lib/oauth-provider/device.ts';
import type { LoopbackNetworkCheck } from '../../lib/oauth-provider/network-binding.ts';
import { CONFIRMATION_CODE_PARAM } from '@cardstack/secure-origin/security/confirmation-code.js';
import type { OAuthResourceDefinition } from '../../lib/oauth-provider/registry.ts';
import type { TokenLimit } from '../../lib/oauth-provider/token-limit.ts';
import { sha256Hex } from '../../lib/oauth-provider/objects.ts';
import type { McpTool } from '@cardstack/mcp-server/src/types';
import type { ProviderTransport } from '../support/mock-oauth-client/client.ts';
import type { RealmHttpServer as Server } from '../../server.ts';

const { copySync, ensureDirSync, writeFileSync } = fsExtra;

export const OAUTH_TEST_SERVER_URL = new URL('http://127.0.0.1:0/');
export const OAUTH_TEST_ISSUER = 'http://127.0.0.1:0';
export const OAUTH_TEST_MCP = `${OAUTH_TEST_ISSUER}/mcp`;
// A browser refuses to load anything from port 0, so nothing in a realm at
// `OAUTH_TEST_SERVER_URL` can be indexed. A test that needs its realm indexed
// starts its server here instead.
export const OAUTH_TEST_INDEXABLE_SERVER_URL = new URL(
  `http://127.0.0.1:${testPort(4478)}/`,
);
export const OAUTH_TEST_INDEXABLE_MCP = `${OAUTH_TEST_INDEXABLE_SERVER_URL.href}mcp`;
export const OAUTH_TEST_WEB_REDIRECT_URI =
  'https://app.connector.example.co.uk/callback';
export const OAUTH_TEST_STATE = 'state-marker-7c2e';

// Limits no test reaches, for modules that aren't testing them.
export const ROOMY_LIMIT: CallerLimit = {
  perAddress: { requests: 1000, windowSeconds: 600 },
  perNetwork: { requests: 1000, windowSeconds: 600 },
  overall: { requests: 1000, windowSeconds: 600 },
  alertAfter: 999,
};

// Token endpoint limits no test reaches, for modules that aren't testing them.
export const ROOMY_TOKEN_LIMIT: TokenLimit = {
  perGrant: { requests: 1000, windowSeconds: 600 },
  failures: {
    perAddress: { requests: 1000, windowSeconds: 600 },
    perNetwork: { requests: 1000, windowSeconds: 600 },
    overall: { requests: 1000, windowSeconds: 600 },
    alertAfter: 999,
  },
};

// Device-code entry limits no test reaches, for modules that aren't testing
// them.
export const ROOMY_DEVICE_CODE_LIMIT: DeviceCodeLimit = {
  perUser: { requests: 1000, windowSeconds: 600 },
  caller: ROOMY_LIMIT,
};

// The verifier every flow these helpers start proves its code with, and the
// S256 challenge it starts with.
export const OAUTH_TEST_CODE_VERIFIER = 'test-verifier-'.padEnd(64, 'v');
export const OAUTH_TEST_CODE_CHALLENGE = createHash('sha256')
  .update(OAUTH_TEST_CODE_VERIFIER)
  .digest('base64url');

// A realm server with the provider on, serving a fresh copy of the `simple`
// fixture realm at its root.
export async function startOAuthProviderServer(
  {
    dbAdapter,
    publisher,
    runner,
  }: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  },
  name: string,
  {
    serverURL = OAUTH_TEST_SERVER_URL,
    onRealm,
    tokenLimit,
    authorizationLimit,
    deviceCodeLimit,
    testResources,
    documentOrigins,
    trustedProxyHops = 0,
    mode,
    loopbackNetworkCheck,
    mcpTools,
    mcpProbe,
    realmPath,
    extraFiles,
    permissions,
  }: {
    // Where the server answers, which is also the provider's issuer.
    serverURL?: URL;
    // Handed the realm the server mounts at its root, for a test that writes
    // to it directly.
    onRealm?: (realm: Realm) => void;
    tokenLimit?: TokenLimit;
    authorizationLimit?: CallerLimit;
    deviceCodeLimit?: DeviceCodeLimit;
    testResources?: OAuthResourceDefinition[];
    // Client ID metadata documents served from a stub: each `https://` origin
    // maps to the stub's plain HTTP origin on loopback.
    documentOrigins?: ReadonlyMap<string, string>;
    // 1 reads each caller's address from the last `X-Forwarded-For` entry,
    // as behind the load balancer, so a test can send requests from
    // addresses of its choosing; 0 reads the socket's.
    trustedProxyHops?: number;
    // What the provider serves: everything unless a test names
    // `pre-registered`.
    mode?: OAuthProviderMode;
    // Whether a boxel-cli code exchange from another network is refused:
    // `log`, the default, unless a test names `enforce`.
    loopbackNetworkCheck?: LoopbackNetworkCheck;
    // Tools added to the MCP server at `/mcp`.
    mcpTools?: readonly McpTool[];
    // Serves the MCP probe at `/mcp` (`lib/mcp-probe.ts`).
    mcpProbe?: boolean;
    // Where the server's realm is mounted, such as `test/`: at the server's
    // root unless a test names a path. A server with a realm at its root
    // creates no other realm.
    realmPath?: string;
    // Files the realm holds beside the `simple` fixture's, by path.
    extraFiles?: Readonly<Record<string, string | Uint8Array>>;
    // Who may do what in the realm: anyone may read unless a test says.
    permissions?: RealmPermissions;
  } = {},
): Promise<Server> {
  let realmsRootPath = join(dirSync().name, name);
  let testRealmDir = join(realmsRootPath, 'root');
  ensureDirSync(testRealmDir);
  copySync(fixtureDir('simple'), testRealmDir);
  for (let [path, content] of Object.entries(extraFiles ?? {})) {
    ensureDirSync(dirname(join(testRealmDir, path)));
    writeFileSync(join(testRealmDir, path), content);
  }
  let { testRealm, testRealmHttpServer } = await runTestRealmServer({
    virtualNetwork: createVirtualNetwork(),
    testRealmDir,
    realmsRootPath,
    realmURL: realmPath ? new URL(realmPath, serverURL) : serverURL,
    ...(permissions ? { permissions } : {}),
    dbAdapter,
    publisher,
    runner,
    matrixURL,
    secureOriginURL: testOAuthSecureOriginURL,
    clientAddress: { trustedProxyHops, infraAddresses: [] },
    oauthProvider: testOAuthProviderConfig(mode),
    oauthNewClientLimit: ROOMY_LIMIT,
    oauthAuthorizationLimit: authorizationLimit ?? ROOMY_LIMIT,
    oauthTokenLimit: tokenLimit ?? ROOMY_TOKEN_LIMIT,
    oauthDeviceCodeLimit: deviceCodeLimit ?? ROOMY_DEVICE_CODE_LIMIT,
    ...(loopbackNetworkCheck
      ? { oauthLoopbackNetworkCheck: loopbackNetworkCheck }
      : {}),
    ...(testResources ? { oauthTestResources: testResources } : {}),
    ...(documentOrigins ? { oauthTestDocumentOrigins: documentOrigins } : {}),
    ...(mcpTools ? { mcpTestTools: mcpTools } : {}),
    ...(mcpProbe ? { mcpProbe } : {}),
  });
  onRealm?.(testRealm);
  return testRealmHttpServer;
}

// An access token as the provider stores one, without running a flow: its
// hash, bound to one resource, on a grant of its own that holds `scope` at
// that resource, issued to `boxel-cli`, which may revoke it. A negative
// `expiresInSeconds` gives a token already expired.
export async function mintOAuthToken(
  dbAdapter: PgAdapter,
  {
    userId,
    resource,
    scope = 'boxel:read boxel:write',
    expiresInSeconds = 600,
  }: {
    // The user's internal ID (`users.id`).
    userId: string;
    resource: string;
    scope?: string;
    expiresInSeconds?: number;
  },
): Promise<{ token: string; grantId: string }> {
  let grantId = randomBytes(16).toString('base64url');
  let token = randomBytes(32).toString('base64url');
  await dbAdapter.execute(
    `INSERT INTO oauth_provider_grants
       (id, user_id, client_id, resources, renewing, expires_at)
       VALUES ($1, $2::uuid, 'boxel-cli', $3::jsonb, false,
               now() + interval '1 hour')`,
    {
      bind: [grantId, userId, JSON.stringify({ [resource]: scope.split(' ') })],
    },
  );
  // The payload the library stores with a token it issues, so the client
  // that holds the token can revoke it.
  let now = Math.floor(Date.now() / 1000);
  let payload = {
    kind: 'AccessToken',
    iat: now,
    exp: now + expiresInSeconds,
    accountId: userId,
    clientId: 'boxel-cli',
    grantId,
    aud: resource,
    scope,
    gty: 'authorization_code',
  };
  await dbAdapter.execute(
    `INSERT INTO oauth_provider_tokens
       (id_hash, kind, grant_id, resource, scope, payload, expires_at)
       VALUES (decode($1, 'hex'), 'AccessToken', $2, $3, $4, $6::jsonb,
               now() + make_interval(secs => $5))`,
    {
      bind: [
        sha256Hex(token),
        grantId,
        resource,
        scope,
        expiresInSeconds,
        JSON.stringify(payload),
      ],
    },
  );
  return { token, grantId };
}

// Registers a client by dynamic client registration, and answers its ID.
export async function registerOAuthClient(
  server: Server,
  {
    redirectUri = OAUTH_TEST_WEB_REDIRECT_URI,
    clientName = 'Test App',
    grantTypes,
  }: {
    redirectUri?: string;
    clientName?: string;
    grantTypes?: string[];
  } = {},
): Promise<string> {
  let response = await supertest(server)
    .post('/_oauth-provider/reg')
    .set('Host', OAUTH_TEST_SERVER_URL.host)
    .set('Content-Type', 'application/json')
    .send(
      JSON.stringify({
        client_name: clientName,
        redirect_uris: [redirectUri],
        ...(grantTypes ? { grant_types: grantTypes } : {}),
      }),
    );
  if (response.status !== 201) {
    throw new Error(`registration failed: ${JSON.stringify(response.body)}`);
  }
  return response.body.client_id as string;
}

// What sends requests: `supertest(server)`, which keeps no cookies, or
// `supertest.agent(server)`, a browser that keeps them.
export interface OAuthRequester {
  get(url: string): supertest.Test;
}

// Starts a flow the way an app does, and answers its interaction ID.
export async function startOAuthFlow(
  requester: OAuthRequester,
  clientId: string,
  {
    redirectUri = OAUTH_TEST_WEB_REDIRECT_URI,
    scope = 'boxel:read',
    resources = [OAUTH_TEST_MCP],
    codeChallenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    confirmationCode,
  }: {
    // null leaves `redirect_uri` out, as a client with one registered may.
    redirectUri?: string | null;
    scope?: string;
    resources?: string[];
    codeChallenge?: string;
    // The code a pre-registered app on the user's computer sends.
    confirmationCode?: string;
  } = {},
): Promise<string> {
  let query = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    ...(redirectUri === null ? {} : { redirect_uri: redirectUri }),
    scope,
    state: OAUTH_TEST_STATE,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    ...(confirmationCode
      ? { [CONFIRMATION_CODE_PARAM]: confirmationCode }
      : {}),
  });
  for (let resource of resources) {
    query.append('resource', resource);
  }
  let response = await requester
    .get(`/_oauth-provider/auth?${query}`)
    .set('Host', OAUTH_TEST_SERVER_URL.host);
  if (response.status !== 303) {
    throw new Error(`the flow didn't start: ${response.status}`);
  }
  return interactionUid(response.headers.location);
}

export function interactionUid(location: string): string {
  let prefix = `${OAUTH_TEST_ISSUER}/_oauth-provider/interaction/`;
  if (!location?.startsWith(prefix)) {
    throw new Error(`not the interaction route: ${location}`);
  }
  return location.slice(prefix.length);
}

// The user's decision on a flow, posted by the authorize page under their
// secure session (`Authorization` header), and the ticket it answers.
export async function decideOAuthFlow(
  server: Server,
  uid: string,
  session: string,
  {
    decision = 'allow',
    renew = true,
  }: { decision?: 'allow' | 'deny'; renew?: boolean } = {},
): Promise<string> {
  let response = await supertest(server)
    .post(`/_oauth-provider/consent/${uid}`)
    .set('Host', OAUTH_TEST_SERVER_URL.host)
    .set('Origin', testOAuthSecureOriginURL.origin)
    .set('Authorization', session)
    .set('Content-Type', 'application/json')
    .send(JSON.stringify({ decision, renew }));
  if (response.status !== 201) {
    throw new Error(`the decision wasn't recorded: ${response.status}`);
  }
  return response.body.ticket as string;
}

// Finishes a decided flow in the browser that started it, follows the
// library's resume, and answers the code the app is sent.
export async function finishOAuthFlow(
  browser: OAuthRequester,
  uid: string,
  ticket: string,
): Promise<string> {
  let landed = await landOAuthFlow(browser, uid, ticket);
  let code = landed.searchParams.get('code');
  if (!code) {
    throw new Error(`the app got no code: ${landed.href}`);
  }
  return code;
}

// Finishes a decided flow in the browser that started it, follows the
// library's resume, and answers the URL the browser is sent to at the app:
// its redirect URI, with the code or the error, and the flow's `state`.
export async function landOAuthFlow(
  browser: OAuthRequester,
  uid: string,
  ticket: string,
): Promise<URL> {
  let finished = await browser
    .get(
      `/_oauth-provider/interaction/${uid}/finish?${new URLSearchParams({ ticket })}`,
    )
    .set('Host', OAUTH_TEST_SERVER_URL.host);
  let resume = finished.headers.location as string | undefined;
  if (finished.status !== 303 || !resume) {
    throw new Error(`the flow didn't finish: ${finished.status}`);
  }
  let resumed = await browser
    .get(new URL(resume).pathname)
    .set('Host', OAUTH_TEST_SERVER_URL.host);
  let landed = resumed.headers.location as string | undefined;
  if (!landed) {
    throw new Error(
      `the flow didn't send the browser to the app: ${resumed.status}`,
    );
  }
  return new URL(landed);
}

// Runs a whole flow for a client, from its start to the code the app is
// sent, with the user allowing it under their secure session. The flow
// proves its code with `OAUTH_TEST_CODE_VERIFIER`.
export async function codeForOAuthClient(
  server: Server,
  clientId: string,
  session: string,
  {
    renew = true,
    scope = 'boxel:read',
    resources,
    redirectUri,
    confirmationCode,
  }: {
    renew?: boolean;
    scope?: string;
    resources?: string[];
    // null leaves `redirect_uri` out of the authorization request.
    redirectUri?: string | null;
    confirmationCode?: string;
  } = {},
): Promise<string> {
  let browser = supertest.agent(server);
  let uid = await startOAuthFlow(browser, clientId, {
    scope,
    codeChallenge: OAUTH_TEST_CODE_CHALLENGE,
    confirmationCode,
    ...(resources ? { resources } : {}),
    ...(redirectUri !== undefined ? { redirectUri } : {}),
  });
  let ticket = await decideOAuthFlow(server, uid, session, { renew });
  return await finishOAuthFlow(browser, uid, ticket);
}

// A request to the token endpoint, as an app sends one.
export function tokenRequest(
  server: Server,
  params: Record<string, string>,
  { origin }: { origin?: string } = {},
): supertest.Test {
  let request = supertest(server)
    .post('/_oauth-provider/token')
    .set('Host', OAUTH_TEST_SERVER_URL.host)
    .set('Content-Type', 'application/x-www-form-urlencoded');
  if (origin) {
    request = request.set('Origin', origin);
  }
  return request.send(new URLSearchParams(params).toString());
}

export interface OAuthTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type: string;
  scope?: string;
}

// Exchanges a code from `codeForOAuthClient` for tokens.
export function exchangeOAuthCode(
  server: Server,
  clientId: string,
  code: string,
  {
    verifier = OAUTH_TEST_CODE_VERIFIER,
    redirectUri = OAUTH_TEST_WEB_REDIRECT_URI,
    resource,
  }: { verifier?: string; redirectUri?: string; resource?: string } = {},
): supertest.Test {
  return tokenRequest(server, {
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    ...(resource ? { resource } : {}),
  });
}

// Exchanges a refresh token for new tokens.
export function refreshOAuthTokens(
  server: Server,
  clientId: string,
  refreshToken: string,
): supertest.Test {
  return tokenRequest(server, {
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: refreshToken,
  });
}

// A request to the revocation endpoint (RFC 7009), as an app sends one when
// it gives up a token. Each param left undefined is left out. It is sent to
// `host`, the issuer's, which is the default test server's unless a test
// starts its server elsewhere.
export function revokeOAuthToken(
  server: Server,
  params: { client_id?: string; token?: string; token_type_hint?: string },
  {
    origin,
    path = '/_oauth-provider/token/revocation',
    host = OAUTH_TEST_SERVER_URL.host,
  }: {
    origin?: string;
    path?: string;
    host?: string;
  } = {},
): supertest.Test {
  let body = new URLSearchParams();
  for (let [name, value] of Object.entries(params)) {
    if (value !== undefined) {
      body.set(name, value);
    }
  }
  let request = supertest(server)
    .post(path)
    .set('Host', host)
    .set('Content-Type', 'application/x-www-form-urlencoded');
  if (origin) {
    request = request.set('Origin', origin);
  }
  return request.send(body.toString());
}

// A user with a row in `users` and a secure window session, for a flow's
// consent.
export interface OAuthTestUser {
  // The Matrix user ID the secure session names.
  matrixId: string;
  // The internal ID (`users.id`) a grant stores.
  id: string;
  // The secure window session's `Authorization` header.
  session: string;
}

export function randomMatrixId(prefix: string): string {
  return `@${prefix}-${randomBytes(6).toString('hex')}:localhost`;
}

// The mock client's requests to the provider, sent to the test's realm server
// in process, as the issuer's host.
export function inProcessProviderTransport(
  server: () => Server,
): ProviderTransport {
  let pathOf = (url: string) => {
    let parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  };
  let answer = (response: supertest.Response) => ({
    status: response.status,
    body: response.type === 'application/json' ? response.body : undefined,
  });
  return {
    async get(url) {
      return answer(
        await supertest(server())
          .get(pathOf(url))
          .set('Host', OAUTH_TEST_SERVER_URL.host),
      );
    },
    async post(url, contentType, body) {
      return answer(
        await supertest(server())
          .post(pathOf(url))
          .set('Host', OAUTH_TEST_SERVER_URL.host)
          .set('Content-Type', contentType)
          .send(body),
      );
    },
  };
}

// A fetch that sends each request to `server` in process, as the host its URL
// names, for the MCP SDK's client.
export function inProcessFetch(server: Server): typeof fetch {
  return async (url, init = {}) => {
    let { host, pathname, search } = new URL(
      url instanceof Request ? url.url : url,
    );
    let method = (init.method ?? 'GET').toLowerCase() as
      | 'get'
      | 'post'
      | 'delete';
    let request = supertest(server)
      [method](`${pathname}${search}`)
      .set('Host', host);
    new Headers(init.headers).forEach((value, name) => {
      request = request.set(name, value);
    });
    let response = init.body
      ? await request.send(String(init.body))
      : await request;
    let headers = new Headers();
    for (let [name, value] of Object.entries(response.headers)) {
      for (let one of [value].flat()) {
        headers.append(name, String(one));
      }
    }
    return new Response(response.text ? response.text : null, {
      status: response.status,
      headers,
    });
  };
}

// The MCP SDK's own client, connected to `server`'s `/mcp` with a token. The
// test closes it.
export async function connectMcpClient(
  server: Server,
  token: string,
  mcpURL = OAUTH_TEST_MCP,
): Promise<Client> {
  let client = new Client({ name: 'mcp-test-client', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcpURL), {
      fetch: inProcessFetch(server),
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}
