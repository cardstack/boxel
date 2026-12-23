import { createHash, createHmac } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { join } from 'path';
import { dirSync } from 'tmp';
import jwt from 'jsonwebtoken';
import QUnit from 'qunit';
import supertest from 'supertest';
import type { Test } from 'supertest';
import {
  captureURLTokenBinding,
  captureURLTokenSecret,
  CAPTURE_URL_TOKEN_SCOPE,
  diagnosticSessionSecret,
  RealmPaths,
  renderSessionSecret,
  rri,
  SupportedMimeType,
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
import { finishAutomationRun } from '@cardstack/runtime-common/automation-runs';
import { archiveRealm } from '@cardstack/runtime-common/db-queries/realm-metadata-queries';
import { revokeUserSessions } from '@cardstack/runtime-common/db-queries/user-queries';
import {
  DELEGATED_USER_REALM_SESSION_SIGNATURE_HEADER,
  DELEGATED_USER_REALM_SESSION_TIMESTAMP_HEADER,
  delegatedUserRealmSessionSignature,
} from '@cardstack/runtime-common/user-delegated-realm-server-session';
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../../handlers/handle-fetch-catalog-realms.ts';
import type { RealmHttpServer as Server, RealmServer } from '../../server.ts';
import { monitoringAuthToken } from '../../utils/monitoring.ts';
import { setPlatformSecret } from '../../lib/platform-secrets.ts';
import { AI_BATCH_WEBHOOK_SECRET_NAME } from '../../lib/openrouter-batches.ts';
import {
  aiBotDelegationSecret,
  closeServer,
  createAutomationRunToken,
  createVirtualNetwork,
  grafanaSecret,
  insertIncomingWebhookRow,
  matrixURL,
  realmConfigCardJSON,
  realmSecretSeed,
  realmServerSecretSeed,
  runTestRealmServerWithRealms,
  setupDB,
  setupSecretsKeyring,
  setupTestDatabaseTemplate,
  testCreateOAuthTabAuth,
  testPort,
  testRealmServerMatrixUserId,
} from '../helpers/index.ts';
import { logLinesDuring, withLogDefinition } from '../helpers/log-capture.ts';
import {
  CLOSING_LINE_WORST_CASE_MS,
  watchClosingLine,
} from './closing-line.ts';
import { insertBoxelApiAccessToken } from '../server-endpoints/helpers.ts';
import {
  testOAuthProviderConfig,
  testOAuthSecureOriginURL,
} from '../helpers/oauth-provider.ts';

// The refusal matrix: every kind of credential the realm and the realm server
// accept, sent to a sample route for each way a route is guarded, in every
// kind of realm, with the whole answer (status, body, headers, log lines and
// telemetry) compared with a recording. A change to how requests are admitted
// or refused fails it wherever a caller would see the change. A change that
// means to alter an answer re-records:
//
//   REFUSAL_MATRIX_RECORD=1 TEST_FILES=refusal-matrix/realm-test pnpm test
//
// and the recording's diff shows which cells moved to which answers.
// `REFUSAL_MATRIX_REVERSE=1` sends the cells in reverse order, which must give
// the same answers: no cell may depend on another.

// Offset per test lane, as every test server's port is, so lanes can run side
// by side.
const ORIGIN = `http://127.0.0.1:${testPort(4444)}`;

export const OWNER = '@matrix-owner:localhost';
export const WRITER = '@matrix-writer:localhost';
export const READER = '@matrix-reader:localhost';
// Has no permission row on any realm.
export const STRANGER = '@matrix-stranger:localhost';
// May read every realm, and has had their sessions revoked.
export const REVOKED = '@matrix-revoked:localhost';

// An incoming webhook the owner registered, which the webhook signature
// credential signs for.
const WEBHOOK_PATH = 'refusal-matrix';
const WEBHOOK_SECRET = 'refusal-matrix-webhook-secret';
// The secrets two signed routes check, set so that a request reaches the
// signature check rather than an answer that the route isn't configured.
const INVITE_CHECK_SECRET = 'refusal-matrix-invite-check-secret';
const AI_BATCH_WEBHOOK_SECRET = 'refusal-matrix-ai-batch-webhook-secret';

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

// A published copy of each realm, which the realm server's publish routes
// name. It is only a registry row: nothing serves it.
function publishedURLOf(kind: RealmKind): string {
  return `${ORIGIN}/published-${kind}/`;
}

const MEMBERS = {
  [OWNER]: ['read', 'write', 'realm-owner'],
  [WRITER]: ['read', 'write'],
  [READER]: ['read'],
  [REVOKED]: ['read'],
} as const;

function permissionsOf(kind: RealmKind) {
  let isPublic = kind === 'public' || kind === 'archived-public';
  let permissions: Record<string, ('read' | 'write' | 'realm-owner')[]> =
    isPublic ? { '*': ['read'] } : {};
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

// The most bytes a file the matrix realms take may hold: more than any body
// the write probes send to be written, so a probe that sends one byte more is
// refused for its size by every caller its realm clears, automation runs
// included, and writes nothing that another cell would see.
export const MATRIX_FILE_SIZE_LIMIT_BYTES = 1024;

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
  realmServer: RealmServer;
  dbAdapter: PgAdapter;
  realms: Record<RealmKind, Realm>;
}

// One realm server with one realm of each kind, indexed once per module into
// a template database each test starts from. Before each test the archived
// realms are archived, every realm and its published copy are written to the
// realm registry (which the realm server's own routes look a realm up in),
// and the owner's incoming webhook is registered.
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
        fileSizeLimitBytes: MATRIX_FILE_SIZE_LIMIT_BYTES,
      })),
      dbAdapter,
      publisher,
      runner,
      matrixURL,
      secureOriginURL: testOAuthSecureOriginURL,
      clientAddress: { trustedProxyHops: 0, infraAddresses: [] },
      oauthProvider: testOAuthProviderConfig(),
      matrixModuleSecret: INVITE_CHECK_SECRET,
    });
    let realms = Object.fromEntries(
      REALM_KINDS.map((kind) => [
        kind,
        result.realms.find((realm) => realm.url === realmURLOf(kind))!,
      ]),
    ) as Record<RealmKind, Realm>;
    return {
      server: result.testRealmHttpServer,
      realmServer: result.testRealmServer,
      dbAdapter,
      realms,
    };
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

  // The owner's incoming webhook seals its signing secret.
  setupSecretsKeyring(hooks);
  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (dbAdapter, publisher, runner) => {
      current = await start({ dbAdapter, publisher, runner });
      for (let kind of ['archived-private', 'archived-public'] as const) {
        await archiveRealm(dbAdapter, new URL(realmURLOf(kind)));
      }
      for (let kind of REALM_KINDS) {
        await dbAdapter.execute(
          `INSERT INTO realm_registry (url, kind, disk_id, owner_username)
             VALUES ($1, 'source', $2, 'matrix-owner')
             ON CONFLICT (url) DO NOTHING`,
          { bind: [realmURLOf(kind), `/persistent/refusal-matrix-${kind}`] },
        );
        await dbAdapter.execute(
          `INSERT INTO realm_registry (url, kind, disk_id, owner_username, source_url)
             VALUES ($1, 'published', $2, 'matrix-owner', $3)
             ON CONFLICT (url) DO NOTHING`,
          {
            bind: [
              publishedURLOf(kind),
              `/persistent/refusal-matrix-published-${kind}`,
              realmURLOf(kind),
            ],
          },
        );
      }
      await setPlatformSecret(dbAdapter, {
        name: AI_BATCH_WEBHOOK_SECRET_NAME,
        value: AI_BATCH_WEBHOOK_SECRET,
        note: 'the batch webhook signing secret',
      });
      await insertIncomingWebhookRow(dbAdapter, {
        id: '00000000-0000-4000-8000-000000000001',
        username: OWNER,
        webhookPath: WEBHOOK_PATH,
        signingSecret: WEBHOOK_SECRET,
      });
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
  // Relative to the realm for a realm route. From the server's root for a
  // realm-server route, where `<realm>` stands for the target realm's URL,
  // `<realm-encoded>` for it URI-encoded, and `<published-encoded>` for its
  // published copy's URL URI-encoded.
  path: string;
  accept?: string;
  contentType?: string;
  // The page the request says it comes from, for a route that answers only
  // a page of one origin.
  origin?: string;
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
    request: { url: URL; body: string | undefined },
  ) => Presented | Promise<Presented>;
}

function bearer(token: string): Presented {
  return { headers: { Authorization: `Bearer ${token}` }, query: {} };
}

export function realmSession(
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

// A render session: what a realm's own render holds (`prerender/auth.ts`),
// signed under the render-session key.
function renderSession(
  target: Realm,
  user: string,
  permissions: readonly string[],
): string {
  let iat = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      user,
      realm: target.url,
      permissions,
      sessionRoom: '',
      realmServerURL: target.realmServerURL,
      realmAuthority: true,
      renderSession: { scope: 'owner-read-set' },
      iat,
      exp: iat + 3600,
    },
    renderSessionSecret(realmSecretSeed),
  );
}

function realmServerSession(
  user: string,
  { iatOffsetSec = 0, ttlSec = 7 * 24 * 60 * 60 } = {},
): string {
  let iat = Math.floor(Date.now() / 1000) + iatOffsetSec;
  return jwt.sign(
    {
      user,
      sessionRoom: `test-session-room-for-${user}`,
      iat,
      exp: iat + ttlSec,
    },
    realmSecretSeed,
  );
}

// The run tokens an automation's run carries, one set for each realm.
//
// A run that acts as someone who may no longer write the realm directly is
// not among them: the first request it sends ends the run, so a token for it
// is minted for each cell that sends one (`MintedTokens.runActingAsRealmUser`),
// and no cell's answer depends on another cell having stopped its run.
interface RunTokens {
  // A run in this realm.
  own: string;
  // A run in another realm that may read this one.
  readsThisRealm: string;
  // A run in another realm that names no access to this one.
  otherRealm: string;
  // A run that acts as someone whose sessions were revoked after it started.
  actsAsRevoked: string;
  // A run that has finished.
  finished: string;
}

// Tokens that live in the database, minted once per test, since each test
// starts from the template database.
export interface MintedTokens {
  oauth: Record<'read' | 'write' | 'spend-credit', string>;
  tabGrant: Record<
    'capture' | 'run-command' | 'run-command, spend-credit',
    { grantId: string }
  >;
  runTokens: Record<RealmKind, RunTokens>;
  // A fresh run in the realm of `kind`, acting as the realm's own user, who
  // is not a direct writer of it; its token is added to `secrets`.
  runActingAsRealmUser(kind: RealmKind): Promise<string>;
  revokedRealmSessions: Record<RealmKind, string>;
  revokedServerSession: string;
  // Every token and grant id above, which the answers name only by
  // placeholder.
  secrets: string[];
}

// The realm whose runs reach `kind` from outside it.
function siblingOf(kind: RealmKind): RealmKind {
  return kind === 'private' ? 'public' : 'private';
}

export async function mintTokens(started: MatrixServer): Promise<MintedTokens> {
  let { dbAdapter, realms } = started;
  let secrets: string[] = [];
  let grant = async (scope: string) => {
    let minted = await insertBoxelApiAccessToken(dbAdapter, OWNER, scope, {
      origin: ORIGIN,
    });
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
    'run-command, spend-credit': {
      grantId: (await grant('boxel:read boxel:write boxel:spend-credit'))
        .grantId,
    },
  };
  let run = async (
    kind: RealmKind,
    actsAs: string,
    opts: Parameters<typeof createAutomationRunToken>[3] = {},
  ) => {
    let minted = await createAutomationRunToken(
      dbAdapter,
      realms[kind],
      actsAs,
      opts,
    );
    secrets.push(minted.token);
    return minted;
  };
  let runTokens = {} as Record<RealmKind, RunTokens>;
  let revokedRealmSessions = {} as Record<RealmKind, string>;
  for (let kind of REALM_KINDS) {
    let finished = await run(kind, WRITER);
    await finishAutomationRun(
      dbAdapter,
      finished.run.id,
      // The test run's first attempt, which started it.
      1,
      { state: 'complete' },
    );
    runTokens[kind] = {
      own: (await run(kind, WRITER)).token,
      readsThisRealm: (
        await run(siblingOf(kind), WRITER, { readRealms: [realms[kind].url] })
      ).token,
      otherRealm: (await run(siblingOf(kind), WRITER)).token,
      actsAsRevoked: (await run(kind, REVOKED)).token,
      finished: finished.token,
    };
    revokedRealmSessions[kind] = realmSession(
      realms[kind],
      REVOKED,
      MEMBERS[REVOKED],
      {},
      { iatOffsetSec: -60 },
    );
    secrets.push(revokedRealmSessions[kind]);
  }
  let revokedServerSession = realmServerSession(REVOKED, {
    iatOffsetSec: -60,
  });
  secrets.push(revokedServerSession);
  // Revocation is kept in whole seconds and refuses only what was issued
  // before it, so it is dated a minute ahead: every token minted for the
  // revoked user above, in this second included, is then revoked.
  await revokeUserSessions(dbAdapter, REVOKED);
  await dbAdapter.execute(
    `UPDATE users SET sessions_revoked_at = sessions_revoked_at + 60
       WHERE matrix_user_id = $1`,
    { bind: [REVOKED] },
  );
  return {
    secrets,
    oauth,
    tabGrant,
    runTokens,
    runActingAsRealmUser: async (kind) =>
      (await run(kind, testRealmServerMatrixUserId)).token,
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

// Every credential, sent to every route on both sides, including routes that
// don't take it: how a route answers a credential meant for another is part
// of what a caller sees.
export function credentials(tokens: MintedTokens): Credential[] {
  let session =
    (user: string, permissions: readonly string[]): Credential['present'] =>
    (target) =>
      bearer(realmSession(target, user, permissions));
  let runToken =
    (which: keyof RunTokens): Credential['present'] =>
    (target) =>
      bearer(tokens.runTokens[kindOf(target)][which]);
  let tabToken = (
    purpose: 'capture' | 'run-command',
    grant: keyof MintedTokens['tabGrant'],
    scopes: string[],
  ): Credential['present'] => {
    return (target) => {
      let sessions = JSON.parse(
        testCreateOAuthTabAuth({
          userId: OWNER,
          permissions: { [target.url]: [...MEMBERS[OWNER]] },
          grantId: tokens.tabGrant[grant].grantId,
          scopes,
          purpose,
          permissionCeiling: 'write',
        }),
      ) as Record<string, string>;
      return bearer(sessions[target.url]);
    };
  };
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
      present: (target) => bearer(tokens.revokedRealmSessions[kindOf(target)]),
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
      present: () => bearer(realmServerSession(OWNER)),
    },
    {
      label: 'realm-server session: revoked',
      present: () => bearer(tokens.revokedServerSession),
    },
    {
      // Within how long ago a route that signs a secure window out takes an
      // expired session.
      label: 'realm-server session: expired',
      present: () =>
        bearer(
          realmServerSession(OWNER, { iatOffsetSec: -7200, ttlSec: 3600 }),
        ),
    },
    {
      // Longer ago than any route takes an expired session.
      label: 'realm-server session: expired over a week ago',
      present: () =>
        bearer(
          realmServerSession(OWNER, {
            iatOffsetSec: -(8 * 24 * 60 * 60),
            ttlSec: 3600,
          }),
        ),
    },
    {
      // The realm grants its own user `assume-user`.
      label: "assume-user: realm's own user as reader",
      present: (target) => ({
        headers: {
          Authorization: `Bearer ${realmSession(target, testRealmServerMatrixUserId, ['assume-user'])}`,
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
      present: (target) => bearer(renderSession(target, OWNER, MEMBERS[OWNER])),
    },
    {
      // An ordinary session, under the bare seed, that carries the claim only
      // a render session or a diagnostic session may carry.
      label: 'realm session: owner, carrying realm authority',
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
      present: (target, { url }) => {
        let paths = new RealmPaths(new URL(target.url));
        let localPath = paths.inRealm(url)
          ? paths.local(url)
          : url.pathname.slice(1);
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
      present: () => bearer(tokens.oauth.read),
    },
    {
      label: 'OAuth token: boxel:write',
      present: () => bearer(tokens.oauth.write),
    },
    {
      label: 'OAuth token: boxel:spend-credit',
      present: () => bearer(tokens.oauth['spend-credit']),
    },
    {
      label: 'OAuth token: boxel:read, assuming the reader',
      present: () => ({
        headers: {
          Authorization: `Bearer ${tokens.oauth.read}`,
          'X-Boxel-Assume-User': READER,
        },
        query: {},
      }),
    },
    {
      label: 'OAuth tab token: capture',
      present: tabToken('capture', 'capture', ['boxel:read', 'boxel:write']),
    },
    {
      label: 'OAuth tab token: run-command',
      present: tabToken('run-command', 'run-command', [
        'boxel:read',
        'boxel:write',
      ]),
    },
    {
      label: 'OAuth tab token: run-command, boxel:spend-credit',
      present: tabToken('run-command', 'run-command, spend-credit', [
        'boxel:read',
        'boxel:write',
        'boxel:spend-credit',
      ]),
    },
    {
      label: 'automation run token: this realm',
      present: runToken('own'),
    },
    {
      label: 'automation run token: may only read this realm',
      present: runToken('readsThisRealm'),
    },
    {
      label: 'automation run token: another realm',
      present: runToken('otherRealm'),
    },
    {
      label: "automation run token: acts as the realm's own user",
      present: async (target) =>
        bearer(await tokens.runActingAsRealmUser(kindOf(target))),
    },
    {
      label: 'automation run token: acts as a revoked user',
      present: runToken('actsAsRevoked'),
    },
    {
      label: 'automation run token: finished run',
      present: runToken('finished'),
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
    {
      // Signs for the owner's incoming webhook.
      label: 'webhook signature',
      present: (_target, { body }) => ({
        headers: {
          'X-Hub-Signature-256': `sha256=${createHmac('sha256', WEBHOOK_SECRET)
            .update(body ?? '', 'utf8')
            .digest('hex')}`,
        },
        query: {},
      }),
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

// A value to mask, and the stable name it is masked as. A name says where the
// value came from, never its position in a list, so adding or removing a
// credential doesn't rename what the other cells recorded.
export interface Secret {
  value: string;
  name: string;
}

// Replaces what changes from run to run, and is no permission decision, with
// a placeholder: the target realm's URL and the others', ids, tokens,
// timings, timestamps and stack frames.
export function normalizer(target: string | undefined, secrets: Secret[]) {
  let replacements: [string, string][] = [
    ...(target ? ([[target, '<realm>/']] as [string, string][]) : []),
    ...REALM_KINDS.flatMap(
      (kind) =>
        [
          [publishedURLOf(kind), `<published-${kind}>/`],
          [
            encodeURIComponent(publishedURLOf(kind)),
            `<published-${kind}-encoded>`,
          ],
          [realmURLOf(kind), `<${kind}>/`],
        ] as [string, string][],
    ),
    ...(target
      ? ([
          [encodeURIComponent(target), '<realm-encoded>'],
          [target.replace(/\/$/, ''), '<realm>'],
        ] as [string, string][])
      : []),
    [`${ORIGIN}`, '<origin>'],
    [new URL(ORIGIN).host, '<host>'],
  ];
  let targetPath = target ? new URL(target).pathname : undefined;
  let secretPlaceholders = secrets
    .filter((s) => s.value.length > 8)
    .sort((a, b) => b.value.length - a.value.length)
    .map((s) => [s.value, `<${s.name}>`] as [string, string]);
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
        // The reference an authorization refusal sends the browser to the
        // secure origin with, which is new for every refusal.
        .replace(/([?&]error=)[\w-]{32,}/g, '$1<ref>')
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

function urlFor({ probe, target, realmRoute }: Sent): URL {
  if (realmRoute) {
    return new RealmPaths(new URL(target.url)).fileURL(
      probe.path.replace(/^\//, ''),
    );
  }
  return new URL(
    probe.path
      .split('<published-encoded>')
      .join(encodeURIComponent(publishedURLOf(kindOf(target))))
      .split('<realm-encoded>')
      .join(encodeURIComponent(target.url))
      .split('<realm>')
      .join(target.url),
    ORIGIN,
  );
}

function bodyFor({ probe, target }: Sent): string | undefined {
  return typeof probe.body === 'function' ? probe.body(target.url) : probe.body;
}

// Presented headers that name someone rather than prove who the caller is, so
// the recording shows them as sent.
const NOT_SECRET_HEADERS = new Set(['x-boxel-assume-user']);

// Sends one cell and returns its answer, normalized.
export async function sendCell(
  started: MatrixServer,
  sent: Sent,
  secrets: string[],
): Promise<Answer> {
  let { credential, probe, target } = sent;
  let url = urlFor(sent);
  let body = bodyFor(sent);
  let presented = (await credential.present?.(target, { url, body })) ?? {
    headers: {},
    query: {},
  };
  for (let [name, value] of Object.entries(presented.query)) {
    url.searchParams.set(name, value);
  }
  let fullPath = `${url.pathname}${url.search}`;
  let headers: Record<string, string> = {
    ...(probe.accept ? { Accept: probe.accept } : {}),
    ...(probe.contentType ? { 'Content-Type': probe.contentType } : {}),
    ...(probe.origin ? { Origin: probe.origin } : {}),
    ...(probe.method === 'QUERY' ? { 'X-HTTP-Method-Override': 'QUERY' } : {}),
    ...presented.headers,
  };
  let normalize = normalizer(target.url, [
    ...secrets.map((value) => ({ value, name: 'secret' })),
    ...Object.entries(presented.headers)
      .filter(([name]) => !NOT_SECRET_HEADERS.has(name.toLowerCase()))
      .map(([name, value]) => ({
        value,
        name: `presented ${name.toLowerCase()}`,
      })),
    ...Object.entries(presented.query).map(([name, value]) => ({
      value,
      name: `presented ${name} query`,
    })),
  ]);

  // No rate limit carries over from the cells before: the OAuth provider's
  // authorization and registration limits count every attempt from a network,
  // and would otherwise refuse the later cells of a probe.
  await started.dbAdapter.execute('DELETE FROM rate_limit_buckets');
  await started.dbAdapter.execute('DELETE FROM rate_limit_budgets');

  let decisions: unknown[] = [];
  setPolicyDecisionSink((event) => decisions.push(event));
  setCapabilityCheckSink((event) => decisions.push(event));
  setPolicySearchScopeSink((event) => decisions.push(event));
  setAnonymousRequestSink((event) => decisions.push(event));

  let status = 0;
  let responseHeaders: Record<string, string> = {};
  let text = '';
  let lines: { channel: string; level: string; message: string }[];
  let closingLine = watchClosingLine(started.server as HttpServer);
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
          await closingLine.wait(
            captured,
            `${probe.method} ${fullPath} with ${credential.label}`,
          );
        }
      }),
    );
  } finally {
    closingLine.stop();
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
          !(line.channel === 'realm:requests' && line.level === 'debug') &&
          !isPolicyRevalidation(line) &&
          !isLintAdmission(line),
      )
      .map((line) =>
        normalize(`${line.level} ${line.channel}: ${line.message}`).replace(
          // The client can have every declared byte of a file before the
          // server ends the response, and hang up first. Which side gets there
          // first is timing, not the request's outcome, so the closing line's
          // `aborted` mark isn't recorded.
          /dur=\S+( aborted)?/,
          'dur=<n>',
        ),
      ),
    telemetry: decisions.map((event) => normalize(JSON.stringify(event))),
  };
}

// A realm re-checks its cached policy once the cache is a few seconds old, and
// logs that it did. Which cell the line lands on depends on how long the
// earlier cells took, not on the request, so it isn't recorded.
function isPolicyRevalidation(line: { channel: string; message: string }) {
  if (line.channel !== 'boxel:operations') {
    return false;
  }
  try {
    let event = JSON.parse(line.message);
    return event?.kind === 'policy-compile' && event?.outcome === 'revalidated';
  } catch {
    return false;
  }
}

// The lint route's admission record (`emitLintAdmission`) fetches its logger
// the first time it is logged, and fetching a logger resets its level from the
// log definitions, undoing the capture's `info`. Whether the record shows in a
// cell then depends on whether an earlier test in the same process logged one,
// not on the request, so it isn't recorded.
function isLintAdmission(line: { channel: string; message: string }) {
  if (line.channel !== 'boxel:operations') {
    return false;
  }
  try {
    return JSON.parse(line.message)?.kind === 'lint-admission';
  } catch {
    return false;
  }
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
  // The cell realms the module's tests send, each marked once all its cells
  // were sent.
  #realms: Set<string>;
  #completed = new Set<string>();

  constructor(fileName: string, realms: string[]) {
    this.#path = join(import.meta.dirname, fileName);
    this.#realms = new Set(realms);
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

  // Every cell of `realm` was sent.
  completed(realm: string): void {
    this.#completed.add(realm);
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

  // Writes the recording in record mode, once every test sent all its cells:
  // a run that stopped early, or was filtered to some of the tests, would
  // write a recording missing the rest. Otherwise checks that every cell the
  // recording holds was sent.
  finish(assert: Assert): void {
    if (!this.#recording) {
      let unsent = [...this.#expectedCells].filter(
        (cell) => !(cell in this.#actual),
      );
      assert.deepEqual(unsent, [], 'every recorded cell was sent');
      return;
    }
    let incomplete = [...this.#realms].filter(
      (realm) => !this.#completed.has(realm),
    );
    if (incomplete.length > 0) {
      assert.ok(
        false,
        `the recording was not written: not every cell was sent for ${incomplete.join(', ')}`,
      );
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

// ---------------------------------------------------------------------------
// Running a matrix

// Sends every credential to every probe, for one target realm, and checks
// each answer against the recording under `cellRealm`.
export async function runMatrix(
  assert: Assert,
  {
    started,
    recording,
    probes,
    target,
    cellRealm,
    realmRoute,
  }: {
    started: MatrixServer;
    recording: Recording;
    probes: Probe[];
    target: RealmKind;
    cellRealm: string;
    realmRoute: boolean;
  },
): Promise<void> {
  // A cell whose closing line doesn't come spends up to
  // `CLOSING_LINE_WORST_CASE_MS` before it fails with its report. The test
  // gets that on top of the suite's usual budget, so the report fails this
  // test rather than landing after QUnit has timed it out and moved on.
  assert.timeout(
    (QUnit.config.testTimeout ?? 60_000) + CLOSING_LINE_WORST_CASE_MS,
  );
  let tokens = await mintTokens(started);
  let all = credentials(tokens).filter(
    (credential) => realmRoute || !credential.realmInternal,
  );
  let cells = probes.flatMap((probe) =>
    all.map((credential) => ({ probe, credential })),
  );
  if (recording.reverse) {
    cells.reverse();
  }
  // The matrix pins a warm realm's answers. The first request a realm answers
  // does work that later ones don't, and logs it (a realm policy is compiled
  // then, with its warnings), so one request goes first, unrecorded, and no
  // cell's answer depends on the order cells are sent in.
  await sendCell(
    started,
    {
      credential: all[0],
      probe: {
        label: 'warm-up',
        method: 'GET',
        path: '/person-1',
        accept: SupportedMimeType.CardJson,
      },
      target: started.realms[target],
      realmRoute: true,
    },
    tokens.secrets,
  );
  for (let { probe, credential } of cells) {
    let answer = await sendCell(
      started,
      { credential, probe, target: started.realms[target], realmRoute },
      tokens.secrets,
    );
    recording.check(
      assert,
      { realm: cellRealm, route: probe.label, credential: credential.label },
      answer,
    );
  }
  recording.completed(cellRealm);
}
