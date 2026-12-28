import { bearerChallenge } from '../../lib/oauth-provider/resource.ts';
import { randomBytes } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import type { PgAdapter } from '@cardstack/postgres';
import {
  DBRateLimitStore,
  insertPermissions,
  param,
  query,
  VirtualNetwork,
  type DBAdapter,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import { APP_BOXEL_REALMS_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';
import { fetchAccountData, registerUser } from '../../synapse.ts';
import { sha256Hex } from '../../lib/oauth-provider/objects.ts';
import {
  MCP_RESOURCE_PATH,
  boxelApiResource,
  buildRegistry,
} from '../../lib/oauth-provider/registry.ts';
import { resourcePath } from '../../lib/oauth-provider/resource.ts';
import type { InProcessRealmAccessHost } from '../../lib/mcp-realm-access.ts';
import type { McpLimits } from '../../lib/mcp-limits.ts';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import { federatedRealms } from '../../lib/federated-realms.ts';
import type { ClearHost } from '../../realm-procedures/clear.ts';
import type { RealmServerDeps } from '../../realm-procedures/server.ts';
import { buildCreatePrerenderAuth } from '../../prerender/auth.ts';
import { buildCreateOAuthTabAuth } from '../../lib/oauth-tab-token.ts';
import {
  matrixRegistrationSecret,
  matrixURL,
  realmSecretSeed,
} from './index.ts';

export interface ListUser {
  userId: string;
  displayName: string;
  // The user's own Matrix token, so a test reads and seeds their workspace
  // list without going through the server under test.
  accessToken: string;
}

// A new user of the test homeserver.
export async function registerListUser(prefix: string): Promise<ListUser> {
  let localpart = `${prefix}-${uuidv4().slice(0, 8)}`;
  let displayName = `List ${localpart}`;
  let { userId, accessToken } = await registerUser({
    matrixURL,
    displayname: displayName,
    username: localpart,
    password: 'password',
    registrationSecret: matrixRegistrationSecret,
  });
  return { userId, displayName, accessToken };
}

// The user's `app.boxel.realms` list as Matrix holds it.
export async function workspaceListOf(user: ListUser): Promise<unknown> {
  let { realms } = await fetchAccountData(
    matrixURL,
    user.userId,
    user.accessToken,
    APP_BOXEL_REALMS_EVENT_TYPE,
  );
  return realms;
}

export async function setWorkspaceListOf(user: ListUser, realms: string[]) {
  let response = await fetch(
    `${matrixURL.href}_matrix/client/v3/user/${encodeURIComponent(
      user.userId,
    )}/account_data/${APP_BOXEL_REALMS_EVENT_TYPE}`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${user.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ realms }),
    },
  );
  if (!response.ok) {
    throw new Error(
      `could not set ${user.userId}'s workspace list: HTTP ${response.status}`,
    );
  }
}

// The realms one test grants under `base`, each `realm(name)` with the
// owner's row and the `permissions` given, and `archive(name)` to seal one.
export function realmsOf(
  dbAdapter: DBAdapter,
  base: string,
  owner = `@someone-else-${uuidv4()}:localhost`,
) {
  let realm = (name: string) => `${base}/${name}/`;
  let grant = (name: string, permissions: RealmPermissions) =>
    insertPermissions(dbAdapter, new URL(realm(name)), {
      [owner]: ['read', 'write', 'realm-owner'],
      ...permissions,
    });
  let archive = (name: string) =>
    query(dbAdapter, [
      'INSERT INTO realm_metadata (url, archived_at) VALUES (',
      param(realm(name)),
      ', NOW())',
    ]);
  return { realm, grant, archive, owner };
}

// A Matrix client as a realm server paired with `serverName` holds one, for
// reading lists without a server under test.
export function testMatrixClient(serverName = 'localhost'): MatrixClient {
  return new MatrixClient({
    matrixURL,
    serverName,
    username: 'unused',
    seed: realmSecretSeed,
  });
}

// The host the route's adapter hands `listWorkspaces`.
export function listWorkspacesHost(
  dbAdapter: DBAdapter,
): Pick<RealmServerDeps, 'dbAdapter' | 'matrixClient'> {
  return { dbAdapter, matrixClient: testMatrixClient() };
}

// What a served route hands the realm server's Clear on a server at
// `issuer`: the database, the test homeserver's name, a virtual network that
// maps no realm, and the Boxel API's scopes and challenge.
export function clearedDepsFor(
  dbAdapter: DBAdapter,
  issuer: string,
): ClearHost & Pick<RealmServerDeps, 'oauthResource'> {
  let resource = boxelApiResource(buildRegistry(issuer), issuer);
  return {
    dbAdapter,
    matrixServerName: testMatrixClient().serverName,
    serverURL: issuer,
    virtualNetwork: new VirtualNetwork(),
    oauthResource: {
      id: resource.id,
      scopes: resource.scopes,
      challenge: (options) => bearerChallenge(issuer, resource, options),
    },
  };
}

// What a search reads of the realm server where no realm is mounted: every
// realm is a registry row, which the realm server finds in the database.
function noRealmsMounted(): SearchHost {
  return {
    realms: [],
    // A registered realm this server holds no files for: it never mounts.
    reconciler: {
      knownByUrl: new Map(),
      mounted: new Map(),
      lookupOrMount: async () => undefined,
    } as unknown as RealmServerDeps['reconciler'],
    realmsRootPath: '/nonexistent',
    virtualNetwork: new VirtualNetwork(),
  };
}

// What `InProcessRealmAccessHost` reads for a capture: the queue its render
// runs on, the store it keeps captures in, and how long a call waits.
export type CaptureHost = Pick<
  InProcessRealmAccessHost,
  'queue' | 'mediaCacheAdapter' | 'captureSyncWaitMs'
>;

// A capture host for a test that never renders: a capture that gets as far
// as queueing its render fails the test.
export function noCaptureQueue(): CaptureHost {
  return {
    queue: {
      publish: async () => {
        throw new Error('this test queues no capture');
      },
      destroy: async () => {},
    },
  };
}

// What `InProcessRealmAccessHost` reads to make a workspace beyond what a
// search reads: what tells the owner's other sessions, and what deleting a
// workspace again takes.
export type CreateHost = Pick<
  InProcessRealmAccessHost,
  'sendEvent' | 'hostURLResolver' | 'changeJournal'
>;

// A create host that tells nobody of a new workspace and has nothing to
// delete one again with: a call that gets as far as deleting one fails the
// test.
export function noWorkspaceDeletion(): CreateHost {
  return {
    sendEvent: async () => {},
    hostURLResolver: new Proxy({} as RealmServerDeps['hostURLResolver'], {
      get() {
        throw new Error('this test deletes no workspace');
      },
    }),
  };
}

// What `InProcessRealmAccessHost` reads for a search: the realms this server
// has mounted, and where it finds and mounts the rest.
export type SearchHost = Omit<
  Parameters<typeof federatedRealms>[0],
  'dbAdapter'
>;

// What `/mcp`'s in-process access is handed on a server at `issuer`: what
// the realm server's Clear and the procedures the access serves read, with
// `/mcp` as the OAuth resource, and `realmFor`. A search reads `search`'s
// realms, or with none, finds no realm mounted.
export function inProcessHostFor(
  dbAdapter: DBAdapter,
  issuer: string,
  realmFor: InProcessRealmAccessHost['realmFor'],
  search: SearchHost = noRealmsMounted(),
  mcpLimits: McpLimits = {
    rate: DEFAULT_LIMITS.rate,
    resultBytes: DEFAULT_LIMITS.resultBytes,
    store: new DBRateLimitStore(dbAdapter),
  },
  capture: CaptureHost = noCaptureQueue(),
  create: CreateHost = noWorkspaceDeletion(),
): InProcessRealmAccessHost {
  let mcp = buildRegistry(issuer).find(
    (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
  );
  if (!mcp) {
    throw new Error(`no /mcp resource on ${issuer}`);
  }
  return {
    ...listWorkspacesHost(dbAdapter),
    ...clearedDepsFor(dbAdapter, issuer),
    virtualNetwork: search.virtualNetwork,
    realms: search.realms,
    reconciler: search.reconciler,
    realmsRootPath: search.realmsRootPath,
    federatedRealms: federatedRealms({ ...search, dbAdapter }),
    ...capture,
    ...create,
    oauthResource: {
      id: mcp.id,
      scopes: mcp.scopes,
      challenge: (options) => bearerChallenge(issuer, mcp, options),
    },
    createPrerenderAuth: buildCreatePrerenderAuth(realmSecretSeed, issuer),
    createOAuthTabAuth: buildCreateOAuthTabAuth(realmSecretSeed, {
      realmServerURL: issuer,
    }),
    realmFor,
    mcpLimits,
  };
}

// A Boxel API access token for `user`, stored as the provider stores one: its
// hash, bound to `resource`, on a grant of its own.
export async function boxelApiToken(
  dbAdapter: PgAdapter,
  user: string,
  resource: string,
  scope = 'boxel:read boxel:write',
): Promise<string> {
  let [{ id: userId }] = (await dbAdapter.execute(
    `INSERT INTO users (matrix_user_id) VALUES ($1)
       ON CONFLICT (matrix_user_id)
       DO UPDATE SET matrix_user_id = EXCLUDED.matrix_user_id
       RETURNING id`,
    { bind: [user] },
  )) as { id: string }[];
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
  await dbAdapter.execute(
    `INSERT INTO oauth_provider_tokens
       (id_hash, kind, grant_id, resource, scope, payload, expires_at)
       VALUES (decode($1, 'hex'), 'AccessToken', $2, $3, $4, '{}'::jsonb,
               now() + interval '10 minutes')`,
    { bind: [sha256Hex(token), grantId, resource, scope] },
  );
  return token;
}
