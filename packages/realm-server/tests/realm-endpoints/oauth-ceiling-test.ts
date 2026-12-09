import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import supertest from 'supertest';
import {
  rri,
  SupportedMimeType,
  type QueuePublisher,
  type QueueRunner,
  type Realm,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import { CLIENT_IP_HEADER } from '@cardstack/runtime-common/anonymous-access';
import type { CapabilityAnswer } from '@cardstack/runtime-common/card-operations';
import type { PolicyGateStats } from '@cardstack/runtime-common/card-operations/gate';
import { isRefused } from '@cardstack/runtime-common/realm';
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../../handlers/handle-fetch-catalog-realms.ts';
import type { RealmHttpServer as Server } from '../../server.ts';
import {
  closeServer,
  createVirtualNetwork,
  matrixURL,
  realmConfigCardJSON,
  runTestRealmServerWithRealms,
  setupDB,
  setupTestDatabaseTemplate,
  testCreateOAuthTabAuth,
  testPort,
} from '../helpers/index.ts';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset.ts';
import {
  testOAuthProviderConfig,
  testOAuthSecureOriginURL,
} from '../helpers/oauth-provider.ts';
import { insertBoxelApiAccessToken } from '../server-endpoints/helpers.ts';

// An OAuth token's scopes set a ceiling on what its user may do in any realm,
// `read` or `write`. Clear decides it (ADR 056 §1.4): before the realm ACL,
// before the policy and before any public-read shortcut, and its refusal is
// final. A re-ask after Clear (`/_capabilities` asking whether a read-level
// call's user may write) reads the ceiling Clear recorded rather than
// deciding again (§1.3). These tests pin both on the three realms where
// something other than the ceiling would admit the write: one the user owns,
// one anyone may write, and one whose policy grants the user the write. The
// policy gate's counters show it was never asked.

const ORIGIN = `http://127.0.0.1:${testPort(4444)}`;
const APP_USER = '@oauth-ceiling-app-user:localhost';
const OWNER = '@oauth-ceiling-owner:localhost';

type Kind = 'owned' | 'open' | 'policy';

// The challenge a refusal for want of a write scope carries: the scope held
// and the one that would admit the write.
const INSUFFICIENT_SCOPE_CHALLENGE =
  /error="insufficient_scope", .*scope="boxel:read boxel:write"/;
const KINDS: Kind[] = ['owned', 'open', 'policy'];

function realmURLOf(kind: Kind): string {
  return `${ORIGIN}/${kind}/`;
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

// The policy realm's policy: the app's user, whom the ACL lists nowhere, may
// read its people and change them.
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
              { operation: 'read', where: `actor() == "${APP_USER}"` },
              { operation: 'readSource', where: `actor() == "${APP_USER}"` },
              { operation: 'update', where: `actor() == "${APP_USER}"` },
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

function permissionsOf(kind: Kind): RealmPermissions {
  let owner: RealmPermissions = { [OWNER]: ['read', 'write', 'realm-owner'] };
  switch (kind) {
    case 'owned':
      return { ...owner, [APP_USER]: ['read', 'write', 'realm-owner'] };
    case 'open':
      return { ...owner, '*': ['read', 'write'] };
    case 'policy':
      return owner;
  }
}

function fileSystemOf(kind: Kind): Record<string, string> {
  let realmURL = realmURLOf(kind);
  return {
    'realm.json': realmConfigCardJSON({
      name: `Ceiling ${kind}`,
      ...(kind === 'policy' ? { policy: `${realmURL}policies/realm` } : {}),
    }),
    'person.gts': PERSON_MODULE,
    'person-1.json': personCard('Mango'),
    ...(kind === 'policy'
      ? { 'policies/realm.json': policyCard(realmURL) }
      : {}),
  };
}

interface Started {
  server: Server;
  dbAdapter: PgAdapter;
  realms: Record<Kind, Realm>;
}

module(`realm-endpoints/${basename(import.meta.filename)}`, function (hooks) {
  setupCatalogTestSubset(hooks);
  let started: Started | undefined;
  // The app's tokens, minted fresh for each test's copy of the database.
  let readToken: string;
  let writeToken: string;
  let writeGrantId: string;

  async function start({
    dbAdapter,
    publisher,
    runner,
  }: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  }): Promise<Started> {
    let result = await runTestRealmServerWithRealms({
      virtualNetwork: createVirtualNetwork(),
      realmsRootPath: join(dirSync().name, 'realm_server_oauth_ceiling'),
      realms: KINDS.map((kind) => ({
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
      KINDS.map((kind) => [
        kind,
        result.realms.find((realm) => realm.url === realmURLOf(kind))!,
      ]),
    ) as Record<Kind, Realm>;
    return { server: result.testRealmHttpServer, dbAdapter, realms };
  }

  async function stop(built: Started | undefined) {
    if (!built) {
      return;
    }
    for (let realm of Object.values(built.realms)) {
      realm.__testOnlyClearCaches();
      realm.unsubscribe();
    }
    await closeServer(built.server);
    resetCatalogRealms();
  }

  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: import.meta.filename,
    build: async (args) => {
      let built = await start(args);
      return () => stop(built);
    },
  });

  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (dbAdapter, publisher, runner) => {
      started = await start({ dbAdapter, publisher, runner });
      readToken = (
        await insertBoxelApiAccessToken(dbAdapter, APP_USER, 'boxel:read', {
          origin: ORIGIN,
        })
      ).token;
      let write = await insertBoxelApiAccessToken(
        dbAdapter,
        APP_USER,
        'boxel:read boxel:write',
        { origin: ORIGIN },
      );
      writeToken = write.token;
      writeGrantId = write.grantId;
    },
    afterEach: async () => {
      await stop(started);
      started = undefined;
    },
  });

  // A capture's tab token on the app's write grant: its scopes allow a write,
  // and the capture's purpose caps it at a read.
  function captureTabToken(kind: Kind): string {
    let realmURL = realmURLOf(kind);
    let sessions = JSON.parse(
      testCreateOAuthTabAuth({
        userId: APP_USER,
        permissions: { [realmURL]: ['read', 'write', 'realm-owner'] },
        grantId: writeGrantId,
        scopes: ['boxel:read', 'boxel:write'],
        purpose: 'capture',
        permissionCeiling: 'write',
      }),
    ) as Record<string, string>;
    return sessions[realmURL];
  }

  function gateStats(kind: Kind): PolicyGateStats {
    return started!.realms[kind].__testOnlyPolicyGateStats();
  }

  // The counters the policy gate moves when it is asked: loading a policy and
  // evaluating a grant's predicate.
  function consulted(stats: PolicyGateStats) {
    return {
      policyLoads: stats.policyLoads,
      predicateEvaluations: stats.predicateEvaluations,
    };
  }

  // A card write handed to Clear alone, as the realm's entry point hands it.
  async function clearCardWrite(kind: Kind, token: string) {
    let realm = started!.realms[kind];
    let request = new Request(realmURLOf(kind), {
      method: 'POST',
      headers: {
        Accept: SupportedMimeType.CardJson,
        Authorization: `Bearer ${token}`,
        [CLIENT_IP_HEADER]: '127.0.0.1',
      },
      body: personCard('Van Gogh'),
    });
    return await realm.clear(request, { isLocal: false, automation: false });
  }

  function http() {
    return supertest(started!.server);
  }

  // The same card write over HTTP, through the realm server.
  function writeCard(kind: Kind, token: string) {
    return http()
      .post(`/${kind}/`)
      .set('Accept', SupportedMimeType.CardJson)
      .set('Content-Type', SupportedMimeType.CardJson)
      .set('Authorization', `Bearer ${token}`)
      .send(personCard('Van Gogh'));
  }

  function writeSource(kind: Kind, token: string) {
    return http()
      .post(`/${kind}/notes.md`)
      .set('Accept', SupportedMimeType.CardSource)
      .set('Content-Type', SupportedMimeType.CardSource)
      .set('Authorization', `Bearer ${token}`)
      .send('# Changed');
  }

  async function capabilities(
    kind: Kind,
    token: string,
    operations: string[],
  ): Promise<CapabilityAnswer[]> {
    let response = await http()
      .post(`/${kind}/_capabilities`)
      .set('Accept', SupportedMimeType.JSON)
      .set('Content-Type', SupportedMimeType.JSON)
      .set('Authorization', `Bearer ${token}`)
      .send({
        checks: operations.map((operation) => ({
          target: `${realmURLOf(kind)}person-1`,
          operation,
        })),
      });
    if (response.status !== 200) {
      throw new Error(
        `capability check answered ${response.status}: ${response.text}`,
      );
    }
    return (response.body as { checks: CapabilityAnswer[] }).checks;
  }

  function operations(kind: Kind, token: string, method: 'POST' | 'QUERY') {
    let request = http()
      .post(`/${kind}/_operations`)
      .set('Accept', SupportedMimeType.BoxelOperations)
      .set('Content-Type', SupportedMimeType.BoxelOperations)
      .set('Authorization', `Bearer ${token}`);
    if (method === 'QUERY') {
      request = request.set('X-HTTP-Method-Override', 'QUERY');
    }
    return request.send(
      JSON.stringify({
        'boxel:operations': [
          { op: 'invoke', 'boxel:name': 'read', href: '/person-1' },
        ],
      }),
    );
  }

  for (let kind of KINDS) {
    module(`on the ${kind} realm`, function () {
      test('a write past the ceiling is refused for good at Clear, before the ACL and the policy', async function (assert) {
        let before = consulted(gateStats(kind));

        let cleared = await clearCardWrite(kind, captureTabToken(kind));
        assert.true(isRefused(cleared), 'the capture tab token is refused');
        if (isRefused(cleared)) {
          assert.strictEqual(cleared.outcome.kind, 'final');
          assert.strictEqual(
            cleared.outcome.reason.code,
            'ceiling-exceeded',
            "the capture's purpose caps its grant at a read, and the ceiling refuses the write",
          );
          assert.strictEqual(cleared.outcome.effectiveUser, APP_USER);
        }

        cleared = await clearCardWrite(kind, readToken);
        assert.true(isRefused(cleared), 'the boxel:read token is refused');
        if (isRefused(cleared)) {
          assert.strictEqual(cleared.outcome.kind, 'final');
          assert.strictEqual(
            cleared.outcome.reason.code,
            'insufficient-scope',
            'a read scope holds no write route, so the route map refuses it one step earlier',
          );
        }

        let admitted = await clearCardWrite(kind, writeToken);
        assert.false(
          isRefused(admitted),
          `a boxel:write token's write is admitted on the ${kind} realm, so only the ceiling stood in the way`,
        );

        // Over HTTP the refused write would otherwise run its route, where the
        // policy realm's policy would judge it and the gate's counters move.
        let response = await writeCard(kind, captureTabToken(kind));
        assert.strictEqual(response.status, 403, response.text);
        assert.true(
          /error="insufficient_scope"/.test(
            response.headers['www-authenticate'] ?? '',
          ),
          `the challenge says insufficient_scope: ${response.headers['www-authenticate']}`,
        );
        assert.deepEqual(
          consulted(gateStats(kind)),
          before,
          'the policy was never consulted',
        );
      });

      test('a boxel:read token’s write is refused over HTTP by the route map, with an insufficient_scope challenge', async function (assert) {
        let before = consulted(gateStats(kind));
        let response = await writeSource(kind, readToken);
        assert.strictEqual(response.status, 403, response.text);
        assert.true(
          INSUFFICIENT_SCOPE_CHALLENGE.test(
            response.headers['www-authenticate'] ?? '',
          ),
          `the challenge names the scope held and the one that would admit it: ${response.headers['www-authenticate']}`,
        );
        assert.deepEqual(
          consulted(gateStats(kind)),
          before,
          'the policy was never consulted',
        );
      });

      test('a boxel:read token asking whether it may write is told no, without the policy', async function (assert) {
        let before = consulted(gateStats(kind));
        let [update] = await capabilities(kind, readToken, ['update']);
        let told: { allowed: boolean; reason: string | undefined } = {
          allowed: update.allowed,
          reason: update.reason,
        };
        assert.deepEqual(
          told,
          kind === 'policy'
            ? // A caller the ACL lists nowhere is told one thing, with no
              // reason, however the answer was reached.
              { allowed: false, reason: undefined }
            : { allowed: false, reason: 'operation-not-permitted' },
          'the re-ask at write reads the ceiling Clear recorded',
        );
        let afterRead = consulted(gateStats(kind));

        let [granted] = await capabilities(kind, writeToken, ['update']);
        assert.true(
          granted.allowed,
          `the same user with a boxel:write token may update on the ${kind} realm, so only the ceiling refused it: DEBUG ${JSON.stringify({ granted, before, afterRead, afterWriteNow: consulted(gateStats(kind)) })}`,
        );
        let afterWrite = consulted(gateStats(kind));

        if (kind === 'policy') {
          // Admitting the read-level call itself is the policy's, since the
          // ACL lists the user nowhere; the write pair added no evaluation
          // of the policy's grants, where the write token's did.
          assert.strictEqual(
            afterRead.predicateEvaluations,
            before.predicateEvaluations,
            'no grant was evaluated for the write the ceiling refused',
          );
          assert.true(
            afterWrite.predicateEvaluations > afterRead.predicateEvaluations,
            'the write token’s check did evaluate the policy’s grant',
          );
        } else {
          assert.deepEqual(
            afterRead,
            before,
            'nothing reached the policy: the ACL answers this realm',
          );
          assert.deepEqual(
            afterWrite,
            afterRead,
            'for the write token too: the ACL admits it',
          );
        }
      });
    });
  }

  test('a batch of operations is judged at its own level: a read batch as a read, a POST as a write', async function (assert) {
    let read = await operations('owned', readToken, 'QUERY');
    assert.strictEqual(read.status, 200, read.text);
    assert.strictEqual(
      read.body['atomic:results'][0].data.attributes.firstName,
      'Mango',
      'a boxel:read token runs a read-only batch sent as a QUERY',
    );

    let write = await operations('owned', readToken, 'POST');
    assert.strictEqual(write.status, 403, write.text);
    assert.true(
      INSUFFICIENT_SCOPE_CHALLENGE.test(
        write.headers['www-authenticate'] ?? '',
      ),
      'the same batch sent as a POST asks for a write, which the scopes refuse',
    );
  });
});
