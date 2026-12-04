import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'path';
import { dirSync } from 'tmp';
import jwt from 'jsonwebtoken';
import supertest from 'supertest';
import type { Test } from 'supertest';
import {
  captureURLTokenBinding,
  captureURLTokenSecret,
  CAPTURE_URL_TOKEN_SCOPE,
  diagnosticSessionSecret,
  rri,
} from '@cardstack/runtime-common';
import type {
  QueuePublisher,
  QueueRunner,
  Realm,
} from '@cardstack/runtime-common';
import { setAnonymousRequestSink } from '@cardstack/runtime-common/card-operations/telemetry';
import {
  setCapabilityCheckSink,
  setPolicyDecisionSink,
  setPolicySearchScopeSink,
} from '@cardstack/runtime-common/card-operations';
import { archiveRealm } from '@cardstack/runtime-common/db-queries/realm-metadata-queries';
import { revokeUserSessions } from '@cardstack/runtime-common/db-queries/user-queries';
import {
  DELEGATED_USER_REALM_SESSION_SIGNATURE_HEADER,
  DELEGATED_USER_REALM_SESSION_TIMESTAMP_HEADER,
  delegatedUserRealmSessionSignature,
} from '@cardstack/runtime-common/user-delegated-realm-server-session';
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../../handlers/handle-fetch-catalog-realms.ts';
import { oauthIssuer } from '../../lib/oauth-provider/registry.ts';
import { sha256Hex } from '../../lib/oauth-provider/objects.ts';
import type { RealmHttpServer as Server } from '../../server.ts';
import { createJWT as createRealmServerJWT } from '../../utils/jwt.ts';
import { monitoringAuthToken } from '../../utils/monitoring.ts';
import {
  aiBotDelegationSecret,
  closeServer,
  createAutomationRunToken,
  createVirtualNetwork,
  grafanaSecret,
  matrixURL,
  realmConfigCardJSON,
  realmSecretSeed,
  realmServerSecretSeed,
  runTestRealmServerWithRealms,
  setupDB,
  setupTestDatabaseTemplate,
  testCreateOAuthTabAuth,
  testRealmServerMatrixUserId,
} from '../helpers/index.ts';
import { logLinesDuring, withLogDefinition } from '../helpers/log-capture.ts';
import {
  testOAuthProviderConfig,
  testOAuthSecureOriginURL,
} from '../helpers/oauth-provider.ts';

// The refusal matrix: every kind of credential the realm and the realm server
// accept, sent to a sample route for each way a route is guarded, in every
// kind of realm, with the whole answer pinned (status, body, headers, log
// lines and telemetry) against a recording made from the code as it is. It
// guards the promise that taking the permission checks apart changes nothing
// a caller sees until a change says otherwise. A change that means to alter
// an answer re-records:
//
//   REFUSAL_MATRIX_RECORD=1 TEST_FILES=refusal-matrix/realm-test pnpm test
//
// and the recording's diff shows which cells moved to which answers.
// `REFUSAL_MATRIX_REVERSE=1` sends the cells in reverse order, which must give
// the same answers: no cell may depend on another.

const ORIGIN = 'http://127.0.0.1:4444';

export const OWNER = '@matrix-owner:localhost';
export const WRITER = '@matrix-writer:localhost';
export const READER = '@matrix-reader:localhost';
// Has no permission row on any realm.
export const STRANGER = '@matrix-stranger:localhost';
// May act as another user, and nothing else.
export const ASSUMER = '@matrix-assumer:localhost';
// May read every realm, and has had their sessions revoked.
export const REVOKED = '@matrix-revoked:localhost';

export type RealmKind =
  | 'private'
  | 'public'
  | 'archived-private'
  | 'archived-public'
  | 'policy';

export const REALM_KINDS: RealmKind[] = [
  'private',
  'public',
  'archived-private',
  'archived-public',
  'policy',
];

export function realmURLOf(kind: RealmKind): string {
  return `${ORIGIN}/${kind}/`;
}

const MEMBERS = {
  [OWNER]: ['read', 'write', 'realm-owner'],
  [WRITER]: ['read', 'write'],
  [READER]: ['read'],
  [ASSUMER]: ['assume-user'],
  [REVOKED]: ['read'],
} as const;

function permissionsOf(kind: RealmKind) {
  let isPublic = kind === 'public' || kind === 'archived-public';
  let permissions: Record<
    string,
    ('read' | 'write' | 'realm-owner' | 'assume-user')[]
  > = isPublic ? { '*': ['read'] } : {};
  for (let [user, granted] of Object.entries(MEMBERS)) {
    permissions[user] = [...granted];
  }
  return permissions;
}

const PERSON_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Person extends CardDef {
    @field firstName = contains(StringField);
  }
`;

function personCard(firstName: string) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { firstName },
      meta: { adoptsFrom: { module: './person', name: 'Person' } },
    },
  });
}

// The policy realm's own policy: anyone who isn't signed in may read its
// people, and the stranger may read them, read their source, and change them.
function policyCard(realmURL: string) {
  let targetType = { module: `${realmURL}person`, name: 'Person' };
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: {
        rules: [
          {
            targetType,
            grants: [
              { operation: 'read', where: 'actor() == "anonymous"' },
              { operation: 'read', where: `actor() == "${STRANGER}"` },
              { operation: 'readSource', where: `actor() == "${STRANGER}"` },
              { operation: 'update', where: `actor() == "${STRANGER}"` },
            ],
          },
        ],
      },
      meta: {
        adoptsFrom: {
          module: rri('@cardstack/catalog/realm-policy/realm-policy'),
          name: 'RealmPolicy',
        },
      },
    },
  });
}

function fileSystemOf(kind: RealmKind): Record<string, string> {
  let realmURL = realmURLOf(kind);
  return {
    'realm.json': realmConfigCardJSON({
      name: `Matrix ${kind}`,
      ...(kind === 'policy' ? { policy: `${realmURL}policies/realm` } : {}),
    }),
    'person.gts': PERSON_MODULE,
    'person-1.json': personCard('Mango'),
    'sample.md': '# Sample\n',
    ...(kind === 'policy'
      ? { 'policies/realm.json': policyCard(realmURL) }
      : {}),
  };
}

export interface MatrixServer {
  server: Server;
  dbAdapter: PgAdapter;
  realms: Record<RealmKind, Realm>;
}

// One realm server with one realm of each kind, indexed once per module into
// a template database each test starts from. The archived realms are archived
// and the revoked user's sessions revoked before each test, after the tokens
// that predate the revocation are minted.
export function setupMatrixServer(
  hooks: NestedHooks,
  // The test file's own `import.meta.filename`, which keys its template
  // database.
  templateKey: string,
): {
  current: () => MatrixServer;
} {
  let current: MatrixServer | undefined;

  async function start({
    dbAdapter,
    publisher,
    runner,
  }: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  }): Promise<MatrixServer> {
    let result = await runTestRealmServerWithRealms({
      virtualNetwork: createVirtualNetwork(),
      realmsRootPath: join(dirSync().name, 'realm_server_refusal_matrix'),
      realms: REALM_KINDS.map((kind) => ({
        realmURL: new URL(realmURLOf(kind)),
        fileSystem: fileSystemOf(kind),
        permissions: permissionsOf(kind),
      })),
      dbAdapter,
      publisher,
      runner,
      matrixURL,
      secureOriginURL: testOAuthSecureOriginURL,
      clientAddress: { trustedProxyHops: 0, infraAddresses: [] },
      oauthProvider: testOAuthProviderConfig(),
    });
    let realms = Object.fromEntries(
      REALM_KINDS.map((kind) => [
        kind,
        result.realms.find((realm) => realm.url === realmURLOf(kind))!,
      ]),
    ) as Record<RealmKind, Realm>;
    return { server: result.testRealmHttpServer, dbAdapter, realms };
  }

  async function stop(started: MatrixServer | undefined) {
    if (!started) {
      return;
    }
    for (let realm of Object.values(started.realms)) {
      realm.__testOnlyClearCaches();
      realm.unsubscribe();
    }
    await closeServer(started.server);
    resetCatalogRealms();
  }

  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: templateKey,
    build: async (args) => {
      let built = await start(args);
      return () => stop(built);
    },
  });

  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (dbAdapter, publisher, runner) => {
      current = await start({ dbAdapter, publisher, runner });
      for (let kind of ['archived-private', 'archived-public'] as const) {
        await archiveRealm(dbAdapter, new URL(realmURLOf(kind)));
      }
    },
    afterEach: async () => {
      await stop(current);
      current = undefined;
    },
  });

  return {
    current: () => {
      if (!current) {
        throw new Error('the refusal matrix server is not running');
      }
      return current;
    },
  };
}

// ---------------------------------------------------------------------------
// Requests

export type Method = 'GET' | 'HEAD' | 'POST' | 'PATCH' | 'DELETE' | 'QUERY';

// A request a route would answer with its own 4xx, or a read that changes
// nothing, should the credential get it through: so no cell changes what a
// later cell sees.
export interface Probe {
  label: string;
  method: Method;
  // Relative to the realm for a realm route; from the server's root, with
  // `<realm>` standing for the target realm's URL, for a realm-server route.
  path: string;
  accept?: string;
  contentType?: string;
  body?: string | ((realmURL: string) => string);
}

interface Presented {
  headers: Record<string, string>;
  query: Record<string, string>;
}

// What a credential adds to a request, for the realm the request targets.
export interface Credential {
  label: string;
  // Sent in process with `realm.maybeHandle` rather than over HTTP.
  realmInternal?: true;
  present?: (
    target: Realm,
    request: { path: string; body: string | undefined },
  ) => Presented;
}

function bearer(token: string): Presented {
  return { headers: { Authorization: `Bearer ${token}` }, query: {} };
}

function realmSession(
  target: Realm,
  user: string,
  permissions: readonly string[],
  extra: Record<string, unknown> = {},
  { iatOffsetSec = 0, ttlSec = 7 * 24 * 60 * 60 } = {},
): string {
  let iat = Math.floor(Date.now() / 1000) + iatOffsetSec;
  return jwt.sign(
    {
      user,
      realm: target.url,
      permissions,
      sessionRoom: `test-session-room-for-${user}`,
      realmServerURL: target.realmServerURL,
      ...extra,
      iat,
      exp: iat + ttlSec,
    },
    realmSecretSeed,
  );
}

const OAUTH_RESOURCE = oauthIssuer(ORIGIN);

// Tokens that live in the database, minted once per test, since each test
// starts from the template database.
export interface MintedTokens {
  oauth: Record<'read' | 'write' | 'spend-credit', string>;
  tabGrant: Record<'capture' | 'run-command', { grantId: string }>;
  runTokens: Record<RealmKind, string>;
  readOnlyRunTokens: Record<RealmKind, string>;
  revokedRealmSessions: Record<RealmKind, string>;
  revokedServerSession: string;
  // Every token and grant id above, which the answers name only by
  // placeholder.
  secrets: string[];
}

async function oauthGrant(
  dbAdapter: PgAdapter,
  user: string,
  scope: string,
): Promise<{ token: string; grantId: string }> {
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
      bind: [
        grantId,
        userId,
        JSON.stringify({ [OAUTH_RESOURCE]: scope.split(' ') }),
      ],
    },
  );
  await dbAdapter.execute(
    `INSERT INTO oauth_provider_tokens
       (id_hash, kind, grant_id, resource, scope, payload, expires_at)
       VALUES (decode($1, 'hex'), 'AccessToken', $2, $3, $4, '{}'::jsonb,
               now() + interval '1 hour')`,
    { bind: [sha256Hex(token), grantId, OAUTH_RESOURCE, scope] },
  );
  return { token, grantId };
}

// The realm whose run reads `kind` without writing it.
function siblingOf(kind: RealmKind): RealmKind {
  return kind === 'private' ? 'public' : 'private';
}

export async function mintTokens(started: MatrixServer): Promise<MintedTokens> {
  let { dbAdapter, realms } = started;
  let secrets: string[] = [];
  let grant = async (scope: string) => {
    let minted = await oauthGrant(dbAdapter, OWNER, scope);
    secrets.push(minted.token, minted.grantId);
    return minted;
  };
  let oauth = {
    read: (await grant('boxel:read')).token,
    write: (await grant('boxel:read boxel:write')).token,
    'spend-credit': (await grant('boxel:spend-credit')).token,
  };
  let tabGrant = {
    capture: { grantId: (await grant('boxel:read boxel:write')).grantId },
    'run-command': {
      grantId: (await grant('boxel:read boxel:write')).grantId,
    },
  };
  let runTokens = {} as Record<RealmKind, string>;
  let readOnlyRunTokens = {} as Record<RealmKind, string>;
  let revokedRealmSessions = {} as Record<RealmKind, string>;
  for (let kind of REALM_KINDS) {
    runTokens[kind] = (
      await createAutomationRunToken(dbAdapter, realms[kind], WRITER)
    ).token;
    readOnlyRunTokens[kind] = (
      await createAutomationRunToken(
        dbAdapter,
        realms[siblingOf(kind)],
        WRITER,
        { readRealms: [realms[kind].url] },
      )
    ).token;
    revokedRealmSessions[kind] = realmSession(
      realms[kind],
      REVOKED,
      MEMBERS[REVOKED],
      {},
      { iatOffsetSec: -60 },
    );
  }
  let revokedServerSession = createRealmServerJWT(
    {
      user: REVOKED,
      sessionRoom: `test-session-room-for-${REVOKED}`,
      iat: Math.floor(Date.now() / 1000) - 60,
    } as any,
    realmSecretSeed,
  );
  await revokeUserSessions(dbAdapter, REVOKED);
  secrets.push(
    revokedServerSession,
    ...Object.values(runTokens),
    ...Object.values(readOnlyRunTokens),
    ...Object.values(revokedRealmSessions),
  );
  return {
    secrets,
    oauth,
    tabGrant,
    runTokens,
    readOnlyRunTokens,
    revokedRealmSessions,
    revokedServerSession,
  };
}

function kindOf(target: Realm): RealmKind {
  let kind = REALM_KINDS.find((k) => realmURLOf(k) === target.url);
  if (!kind) {
    throw new Error(`${target.url} is not a refusal matrix realm`);
  }
  return kind;
}

// Every credential, sent to every route on both sides. Sending one to a route
// that doesn't take it is part of what the matrix pins: it is where taking
// the checks apart could change an answer without anyone meaning it to.
export function credentials(tokens: () => MintedTokens): Credential[] {
  let session =
    (user: string, permissions: readonly string[]): Credential['present'] =>
    (target) =>
      bearer(realmSession(target, user, permissions));
  return [
    { label: 'none', present: () => ({ headers: {}, query: {} }) },
    {
      label: 'realm session: owner',
      present: session(OWNER, MEMBERS[OWNER]),
    },
    {
      label: 'realm session: writer',
      present: session(WRITER, MEMBERS[WRITER]),
    },
    {
      label: 'realm session: reader',
      present: session(READER, MEMBERS[READER]),
    },
    { label: 'realm session: stranger', present: session(STRANGER, []) },
    {
      // Its claim no longer matches the reader's permission row.
      label: 'realm session: stale permissions',
      present: session(READER, ['read', 'write']),
    },
    {
      label: 'realm session: revoked',
      present: (target) =>
        bearer(tokens().revokedRealmSessions[kindOf(target)]),
    },
    {
      label: 'realm session: expired',
      present: (target) =>
        bearer(
          realmSession(
            target,
            READER,
            MEMBERS[READER],
            {},
            { iatOffsetSec: -7200, ttlSec: 3600 },
          ),
        ),
    },
    {
      label: 'realm-server session: owner',
      present: () =>
        bearer(
          createRealmServerJWT(
            { user: OWNER, sessionRoom: `test-session-room-for-${OWNER}` },
            realmSecretSeed,
          ),
        ),
    },
    {
      label: 'realm-server session: revoked',
      present: () => bearer(tokens().revokedServerSession),
    },
    {
      label: 'realm-server session: expired',
      present: () => {
        let iat = Math.floor(Date.now() / 1000) - 7200;
        return bearer(
          jwt.sign(
            {
              user: OWNER,
              sessionRoom: `test-session-room-for-${OWNER}`,
              iat,
              exp: iat + 3600,
            },
            realmSecretSeed,
          ),
        );
      },
    },
    {
      label: 'assume-user: as reader',
      present: (target) => ({
        headers: {
          Authorization: `Bearer ${realmSession(target, ASSUMER, MEMBERS[ASSUMER])}`,
          'X-Boxel-Assume-User': READER,
        },
        query: {},
      }),
    },
    {
      // Every test realm signs in to Matrix as the test realm server's user.
      label: "realm's own Matrix user",
      present: (target) =>
        bearer(realmSession(target, testRealmServerMatrixUserId, [])),
    },
    {
      label: 'render session: owner',
      present: (target) =>
        bearer(
          realmSession(target, OWNER, MEMBERS[OWNER], {
            realmAuthority: true,
          }),
        ),
    },
    {
      label: 'delegated session: reader, this realm',
      present: (target) =>
        bearer(
          realmSession(target, READER, ['read'], {
            delegated: true,
          }),
        ),
    },
    {
      label: 'delegated session: reader, another realm',
      present: (target) =>
        bearer(
          realmSession(target, READER, ['read'], {
            delegated: true,
            realm: realmURLOf(siblingOf(kindOf(target))),
          }),
        ),
    },
    {
      label: 'diagnostic session: reader',
      present: (target) => {
        let iat = Math.floor(Date.now() / 1000);
        return bearer(
          jwt.sign(
            {
              user: READER,
              realm: target.url,
              permissions: ['read'],
              sessionRoom: '',
              realmServerURL: target.realmServerURL,
              realmAuthority: true,
              diagnostic: {
                id: 'a-mint',
                note: 'refusal matrix',
                card: `${target.url}person-1`,
                scope: 'realm',
                realm: target.url,
              },
              iat,
              exp: iat + 600,
            },
            diagnosticSessionSecret(realmSecretSeed),
          ),
        );
      },
    },
    {
      // Signed for the request's own path: only a capture `GET` takes it.
      label: 'capture-URL token: reader',
      present: (target, { path }) => {
        let localPath = path.replace(/^\//, '').split('?')[0];
        let iat = Math.floor(Date.now() / 1000);
        return {
          headers: {},
          query: {
            token: jwt.sign(
              {
                user: READER,
                realm: target.url,
                scope: CAPTURE_URL_TOKEN_SCOPE,
                url: captureURLTokenBinding(localPath, new URLSearchParams()),
                iat,
                exp: iat + 600,
              },
              captureURLTokenSecret(realmSecretSeed),
            ),
          },
        };
      },
    },
    {
      label: 'failed token: not a JWT',
      present: () => bearer('not-a-real-token'),
    },
    { label: 'failed token: JWT-shaped', present: () => bearer('a.b.c') },
    { label: 'realm-internal', realmInternal: true },
    {
      label: 'OAuth token: boxel:read',
      present: () => bearer(tokens().oauth.read),
    },
    {
      label: 'OAuth token: boxel:write',
      present: () => bearer(tokens().oauth.write),
    },
    {
      label: 'OAuth token: boxel:spend-credit',
      present: () => bearer(tokens().oauth['spend-credit']),
    },
    ...(['capture', 'run-command'] as const).map(
      (purpose): Credential => ({
        label: `OAuth tab token: ${purpose}`,
        present: (target) => {
          let sessions = JSON.parse(
            testCreateOAuthTabAuth({
              userId: OWNER,
              permissions: { [target.url]: [...MEMBERS[OWNER]] },
              grantId: tokens().tabGrant[purpose].grantId,
              scopes: ['boxel:read', 'boxel:write'],
              purpose,
              permissionCeiling: 'write',
            }),
          ) as Record<string, string>;
          return bearer(sessions[target.url]);
        },
      }),
    ),
    {
      label: 'automation run token: this realm',
      present: (target) => bearer(tokens().runTokens[kindOf(target)]),
    },
    {
      label: 'automation run token: may only read this realm',
      present: (target) => bearer(tokens().readOnlyRunTokens[kindOf(target)]),
    },
    {
      label: 'operator token: system-keys',
      present: () =>
        bearer(
          // An operator token lives 15 minutes at most.
          jwt.sign({ operator: 'system-keys' }, realmSecretSeed, {
            expiresIn: '10m',
            audience: ORIGIN,
          }),
        ),
    },
    { label: 'Grafana secret', present: () => bearer(grafanaSecret) },
    {
      label: 'monitoring token',
      present: () => bearer(monitoringTokenValue!),
    },
    {
      label: 'delegation signature',
      present: (_target, { body }) => {
        let timestamp = String(Date.now());
        return {
          headers: {
            [DELEGATED_USER_REALM_SESSION_TIMESTAMP_HEADER]: timestamp,
            [DELEGATED_USER_REALM_SESSION_SIGNATURE_HEADER]:
              delegatedUserRealmSessionSignature(
                aiBotDelegationSecret,
                timestamp,
                body ?? '',
              ),
          },
          query: {},
        };
      },
    },
  ];
}

let monitoringTokenValue: string | undefined;
export async function prepareCredentials(): Promise<void> {
  monitoringTokenValue ??= await monitoringAuthToken(realmServerSecretSeed);
}

// ---------------------------------------------------------------------------
// Answers

export interface Answer {
  status: number;
  headers: Record<string, string>;
  body: string;
  logs: string[];
  telemetry: string[];
}

const LOG_CHANNELS = [
  'realm',
  'realm:router',
  'realm:policy',
  'realm:requests',
  'boxel:oauth-provider',
  'boxel:operations',
  'realm-server:multi-realm-authorization',
  'realm:grafana-identity',
  'realm:delegate-session',
  'realm:worker-request',
  'diagnostic-render',
];

// Headers that change from run to run whatever the realm decides.
const VOLATILE_HEADERS = new Set([
  'date',
  'etag',
  'last-modified',
  'content-length',
  'connection',
  'keep-alive',
  'x-boxel-request-id',
  'x-request-id',
  'server-timing',
  // Which process answered.
  'x-boxel-instance-id',
  // When a cached answer was made, and whether an earlier cell's request left
  // it in the cache.
  'x-created',
  'x-boxel-cache',
  'x-boxel-card-cache',
  // How the body went over the wire, which follows its length, and a refusal's
  // body carries a stack trace whose length follows the code.
  'content-encoding',
  'x-boxel-uncompressed-length',
]);

// Headers the answer always carries, whose value says whether an earlier
// cell's request left the answer in a cache: the matrix pins that they are
// there, not their value.
const CACHE_STATE_HEADERS = new Set(['x-boxel-live-search-cache']);

// Replaces what changes from run to run, and is no permission decision, with
// a placeholder: the target realm's URL and the others', ids, tokens,
// timings, timestamps and stack frames.
export function normalizer(target: string | undefined, secrets: string[]) {
  let replacements: [string, string][] = [
    ...(target ? ([[target, '<realm>/']] as [string, string][]) : []),
    ...REALM_KINDS.map(
      (kind) => [realmURLOf(kind), `<${kind}>/`] as [string, string],
    ),
    ...(target
      ? ([
          [encodeURIComponent(target), '<realm-encoded>'],
          [target.replace(/\/$/, ''), '<realm>'],
        ] as [string, string][])
      : []),
    [`${ORIGIN}`, '<origin>'],
    ['127.0.0.1:4444', '<host>'],
  ];
  let targetPath = target ? new URL(target).pathname : undefined;
  let secretPlaceholders = secrets
    .filter((s) => s.length > 8)
    .sort((a, b) => b.length - a.length)
    .map((s, i) => [s, `<secret-${i}>`] as [string, string]);
  return (text: string): string => {
    let out = text;
    for (let [secret, placeholder] of secretPlaceholders) {
      out = out.split(secret).join(placeholder);
    }
    for (let [from, to] of replacements) {
      out = out.split(from).join(to);
    }
    if (targetPath) {
      out = out.replace(
        new RegExp(`(^|[\\s"'(])${escapeRegExp(targetPath)}`, 'g'),
        '$1<realm-path>/',
      );
    }
    return (
      out
        .split('\n')
        .filter((line) => !/^\s+at\s/.test(line))
        .join('\n')
        // A stack trace a JSON body carries, in its escaped form.
        .replace(/,?"stack":"(?:[^"\\]|\\.)*"/g, '')
        .replace(/\\n\s+at [^"]*?(?=\\n|")/g, '')
        .replace(/file:\/\/\/[^\s"')]+/g, '<file>')
        // The provider's pseudonyms of a grant and a user, which are new for
        // every grant and account a test makes.
        .replace(/"(grant|user)":"[0-9a-f]{16}"/g, '"$1":"<pseudonym>"')
        // How many anonymous requests the caller's window has counted, which
        // follows how many cells came before it in the window.
        .replace(/"count":\d+/g, '"count":"<n>"')
        .replace(
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
          '<uuid>',
        )
        .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '<jwt>')
        .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z\b/g, '<time>')
        // A `Date` as `String(date)` prints it, as a `jwt expired` message
        // gives the time the token expired.
        .replace(
          /\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} \d{2} \d{4} \d{2}:\d{2}:\d{2} GMT[+-]\d{4}( \([^)]*\))?/g,
          '<time>',
        )
        .replace(/\b1[6-9]\d{8}(\d{3})?\b/g, '<epoch>')
        .replace(/\b\d+(\.\d+)?\s?ms\b/g, '<n>ms')
        .replace(
          /"(evaluationMs|predicateMs|lookupMs|ms)":\s*[\d.]+/g,
          '"$1":0',
        )
    );
  };
}

export interface Sent {
  credential: Credential;
  probe: Probe;
  // The realm the probe targets: the one it is sent to, or the one a
  // realm-server route names.
  target: Realm;
  // Whether the probe is a realm route, sent below the target realm's URL.
  realmRoute: boolean;
}

function pathFor({ probe, target, realmRoute }: Sent): string {
  if (realmRoute) {
    return `${new URL(target.url).pathname}${probe.path.replace(/^\//, '')}`;
  }
  return probe.path
    .split('<realm-encoded>')
    .join(encodeURIComponent(target.url))
    .split('<realm>')
    .join(target.url);
}

function bodyFor({ probe, target }: Sent): string | undefined {
  return typeof probe.body === 'function' ? probe.body(target.url) : probe.body;
}

// Sends one cell and returns its answer, normalized.
export async function sendCell(
  started: MatrixServer,
  sent: Sent,
  secrets: string[],
): Promise<Answer> {
  let { credential, probe, target } = sent;
  let path = pathFor(sent);
  let body = bodyFor(sent);
  let presented = credential.present?.(target, {
    path: sent.realmRoute ? probe.path : path,
    body,
  }) ?? { headers: {}, query: {} };
  let query = new URLSearchParams(presented.query).toString();
  let fullPath = query
    ? `${path}${path.includes('?') ? '&' : '?'}${query}`
    : path;
  let headers: Record<string, string> = {
    ...(probe.accept ? { Accept: probe.accept } : {}),
    ...(probe.contentType ? { 'Content-Type': probe.contentType } : {}),
    ...(probe.method === 'QUERY' ? { 'X-HTTP-Method-Override': 'QUERY' } : {}),
    ...presented.headers,
  };
  let normalize = normalizer(target.url, [
    ...secrets,
    ...Object.values(presented.headers),
    ...Object.values(presented.query),
  ]);

  let decisions: unknown[] = [];
  setPolicyDecisionSink((event) => decisions.push(event));
  setCapabilityCheckSink((event) => decisions.push(event));
  setPolicySearchScopeSink((event) => decisions.push(event));
  setAnonymousRequestSink((event) => decisions.push(event));

  let status = 0;
  let responseHeaders: Record<string, string> = {};
  let text = '';
  let lines: { channel: string; level: string; message: string }[] = [];
  try {
    lines = await withLogDefinition('realm:requests', 'info', () =>
      logLinesDuring(LOG_CHANNELS, async (captured) => {
        if (credential.realmInternal) {
          let response = await target.maybeHandle(
            new Request(`${ORIGIN}${fullPath}`, {
              method: probe.method === 'QUERY' ? 'POST' : probe.method,
              headers,
              ...(body !== undefined ? { body } : {}),
            }),
          );
          status = response?.status ?? 0;
          response?.headers.forEach((value, key) => {
            responseHeaders[key] = value;
          });
          text =
            response && probe.method !== 'HEAD' ? await response.text() : '';
        } else {
          let agent = supertest(started.server);
          let method = probe.method === 'QUERY' ? 'POST' : probe.method;
          let request: Test = (agent as any)[method.toLowerCase()](fullPath);
          for (let [name, value] of Object.entries(headers)) {
            request = request.set(name, value);
          }
          let response = await (body !== undefined
            ? request.send(body)
            : request);
          status = response.status;
          responseHeaders = { ...(response.headers as Record<string, string>) };
          text = response.text ?? '';
          // The request log's last line is written as the response ends,
          // which can be just after the client has it.
          let deadline = Date.now() + 1000;
          while (
            !captured.some(
              (line) =>
                line.channel === 'realm:requests' &&
                line.message.startsWith('-->'),
            ) &&
            Date.now() < deadline
          ) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
        }
      }),
    );
  } finally {
    setPolicyDecisionSink(undefined);
    setCapabilityCheckSink(undefined);
    setPolicySearchScopeSink(undefined);
    setAnonymousRequestSink(undefined);
  }

  let served = status >= 200 && status < 300;
  let contentType = responseHeaders['content-type'] ?? '';
  return {
    status,
    headers: Object.fromEntries(
      Object.entries(responseHeaders)
        .filter(([name]) => !VOLATILE_HEADERS.has(name.toLowerCase()))
        .map(([name, value]) => [
          name.toLowerCase(),
          name.toLowerCase() === 'vary'
            ? // The compression middleware adds it with the encoding.
              String(value)
                .split(',')
                .map((v) => v.trim())
                .filter((v) => v.toLowerCase() !== 'accept-encoding')
                .join(', ')
            : CACHE_STATE_HEADERS.has(name.toLowerCase())
              ? '<cache state>'
              : normalize(String(value)),
        ])
        .filter(([name, value]) => !(name === 'vary' && value === ''))
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
    body: served
      ? `<served ${contentType.split(';')[0] || 'no content type'}>`
      : normalize(text),
    logs: lines
      .filter(
        (line) =>
          !(line.channel === 'realm:requests' && line.level === 'debug'),
      )
      .map((line) =>
        normalize(`${line.level} ${line.channel}: ${line.message}`).replace(
          /dur=\S+/,
          'dur=<n>',
        ),
      ),
    telemetry: decisions.map((event) => normalize(JSON.stringify(event))),
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// The recording

// Each distinct answer is stored once, under an id made from its content, and
// each cell names its answer's id. Header sets repeat across answers, so they
// are stored once each too. A change to an answer then shows in the
// recording's diff as the cells that moved to a new id, and the new answer.
interface RecordingFile {
  headers: Record<string, Record<string, string>>;
  answers: Record<string, Omit<Answer, 'headers'> & { headers: string }>;
  // Realm (or what the route names), then route, then credential.
  cells: Record<string, Record<string, Record<string, string>>>;
}

export interface Cell {
  realm: string;
  route: string;
  credential: string;
}

function cellName({ realm, route, credential }: Cell): string {
  return `${realm} | ${route} | ${credential}`;
}

function idOf(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(value))
    .digest('hex')
    .slice(0, 10);
}

function sortedByKey<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).sort(([a], [b]) => a.localeCompare(b)),
  );
}

export class Recording {
  #path: string;
  #recording = process.env.REFUSAL_MATRIX_RECORD === '1';
  #expected: Record<string, Answer> = {};
  #expectedCells = new Set<string>();
  #actual: Record<string, Answer> = {};
  #actualCells: Cell[] = [];

  constructor(fileName: string) {
    this.#path = join(import.meta.dirname, fileName);
    if (this.#recording || !existsSync(this.#path)) {
      return;
    }
    let file = JSON.parse(readFileSync(this.#path, 'utf8')) as RecordingFile;
    for (let [realm, routes] of Object.entries(file.cells)) {
      for (let [route, byCredential] of Object.entries(routes)) {
        for (let [credential, id] of Object.entries(byCredential)) {
          let cell = cellName({ realm, route, credential });
          let stored = file.answers[id];
          this.#expected[cell] = {
            ...stored,
            headers: file.headers[stored.headers],
          };
          this.#expectedCells.add(cell);
        }
      }
    }
  }

  get reverse(): boolean {
    return process.env.REFUSAL_MATRIX_REVERSE === '1';
  }

  check(assert: Assert, at: Cell, answer: Answer): void {
    let cell = cellName(at);
    this.#actual[cell] = answer;
    this.#actualCells.push(at);
    if (this.#recording) {
      assert.true(true, `recorded ${cell}`);
      return;
    }
    let expected = this.#expected[cell];
    if (!expected) {
      assert.ok(
        false,
        `${cell}: not in the recording (re-record with REFUSAL_MATRIX_RECORD=1)`,
      );
      return;
    }
    if (idOf(expected) === idOf(answer)) {
      assert.true(true, cell);
      return;
    }
    assert.deepEqual(answer, expected, cell);
  }

  // Writes the recording in record mode. Otherwise checks that every cell the
  // recording holds was sent.
  finish(assert: Assert): void {
    if (!this.#recording) {
      let unsent = [...this.#expectedCells].filter(
        (cell) => !(cell in this.#actual),
      );
      assert.deepEqual(unsent, [], 'every recorded cell was sent');
      return;
    }
    let file: RecordingFile = { headers: {}, answers: {}, cells: {} };
    for (let at of this.#actualCells) {
      let answer = this.#actual[cellName(at)];
      let headersId = idOf(answer.headers);
      file.headers[headersId] = answer.headers;
      let stored = { ...answer, headers: headersId };
      let answerId = idOf(stored);
      file.answers[answerId] = stored;
      ((file.cells[at.realm] ??= {})[at.route] ??= {})[at.credential] =
        answerId;
    }
    let cells = Object.fromEntries(
      Object.entries(sortedByKey(file.cells)).map(([realm, routes]) => [
        realm,
        Object.fromEntries(
          Object.entries(sortedByKey(routes)).map(([route, byCredential]) => [
            route,
            sortedByKey(byCredential),
          ]),
        ),
      ]),
    );
    writeFileSync(
      this.#path,
      `${JSON.stringify(
        {
          headers: sortedByKey(file.headers),
          answers: sortedByKey(file.answers),
          cells,
        },
        null,
        2,
      )}\n`,
    );
    assert.true(true, `recorded ${this.#actualCells.length} cells`);
  }
}
