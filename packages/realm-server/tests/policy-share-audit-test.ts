import QUnit from 'qunit';
const { module, test } = QUnit;
import sinon from 'sinon';
import supertest from 'supertest';
import type { SuperTest, Test } from 'supertest';
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import {
  getOrCreateUser,
  POLICY_AUDIT_CONFIRMATION_HEADER,
  POLICY_OPENS_SHARES_CODE,
  rri,
  SupportedMimeType,
  type PolicyShareAudit,
} from '@cardstack/runtime-common';
import type {
  QueuePublisher,
  QueueRunner,
  Realm,
  RealmAction,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  closeServer,
  createJWT,
  insertUser,
  createVirtualNetwork,
  matrixURL,
  realmConfigCardJSON,
  runTestRealmServerWithRealms,
  setupDB,
  realmSecretSeed,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';
import {
  createPolicyWriteAuditor,
  seedSharedKeyOpenings,
} from '../lib/policy-share-audit.ts';
import { NodeAdapter } from '../node-realm.ts';
import {
  APP_BOXEL_REALM_SERVER_EVENT_MSGTYPE,
  KEY_NOTICES_UPDATED_EVENT_TYPE,
} from '@cardstack/runtime-common/matrix-constants';
import { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import { upsertSessionRoom } from '@cardstack/runtime-common/db-queries/session-room-queries';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';
import { registerServedRealm } from './helpers/capture-route.ts';
import { secureSessionAuth } from './helpers/secure-session.ts';
import { configureOutbound, resetOutbound } from '../lib/outbound/client.ts';
import {
  installSecretsKeyring,
  LocalKeyProvider,
  resetSecretsAtRest,
  type SecretsKeyring,
} from '../lib/secrets-at-rest/index.ts';
import {
  addUserKey,
  mintKeyWriteTicket,
  type KeyWriteAction,
} from '../lib/user-keys.ts';
import { READ_CARD_TOOL_NAME } from '@cardstack/mcp-server/src/tools/read-card';
import { UPDATE_CARDS_TOOL_NAME } from '@cardstack/mcp-server/src/tools/update-cards';
import {
  MCP_RESOURCE_PATH,
  boxelApiResource,
  buildRegistry,
} from '../lib/oauth-provider/registry.ts';
import { mintOAuthToken } from './helpers/oauth-provider-flow.ts';
import { testOAuthProviderConfig } from './helpers/oauth-provider.ts';

// ============================================================================
// A policy change that opens shared keys to people who aren't signed in is
// audited before it is saved. The team realm's policy lives in the org realm
// and opens its weather card's operations to signed-in callers only. Two keys
// are shared into the team realm: one whose owner allows anonymous use, bound
// to `forecast`, and one whose owner doesn't, bound to `alerts`. A save that
// would open either operation to visitors — of the policy card, or of the
// team realm's `realm.json` pointing at another card — is refused with the
// list of shares it opens, and saved once it carries that list's
// confirmation. Each listed share's owner then has a notice. An OAuth app's
// write is audited the same way: a Boxel API token's save lands once it
// carries the confirmation, and an `/mcp` connection, which has no way to send
// one, is refused.
// ============================================================================

const ORIGIN = 'http://127.0.0.1:4444';
const TEAM = 'http://127.0.0.1:4444/policy-share-audit-team/';
const ORG = 'http://127.0.0.1:4444/policy-share-audit-org/';
const TEAM_POLICY = `${ORG}policies/team`;
const OPEN_POLICY = `${ORG}policies/open`;
const COMPUTED_POLICY = `${ORG}policies/computed`;
const secureOriginURL = new URL(
  'https://secure.policy-share-audit.test/secure',
);
const VENDOR = 'http://127.0.0.1:4537';
const DESTINATION = `${VENDOR}/`;
const OWNER = '@audit-owner:localhost';
const OTHER_OWNER = '@audit-other-owner:localhost';
const ORG_ADMIN = '@audit-org-admin:localhost';

const REALM_POLICY = {
  module: rri('@cardstack/catalog/realm-policy/realm-policy'),
  name: 'RealmPolicy',
};

const WEATHER_MODULE = `import { CardDef } from '@cardstack/base/card-api';
import { operation } from '@cardstack/base/operations';

export class Weather extends CardDef {
  static displayName = 'Weather';

  @operation static forecast = {
    base: 'callApi',
    label: 'Read the forecast',
    url: '${VENDOR}/graphql',
    headers: { authorization: 'Bearer {{apiKey}}' },
    graphql: { document: 'query { viewer { login } }' },
  };

  @operation static alerts = {
    base: 'callApi',
    label: 'Read the weather alerts',
    url: '${VENDOR}/graphql',
    headers: { authorization: 'Bearer {{apiKey}}' },
    graphql: { document: 'query { viewer { name } }' },
  };
}
`;

const WEATHER = { module: rri(`${TEAM}weather`), name: 'Weather' };
const FORECAST = `${TEAM}weather#Weather.forecast`;
const ALERTS = `${TEAM}weather#Weather.alerts`;
const ANONYMOUS = 'actor() == "anonymous"';

function policy(
  anonymousOperations: string[] = [],
  {
    target = WEATHER,
    operations = ['forecast', 'alerts'],
  }: { target?: { module: string; name: string }; operations?: string[] } = {},
) {
  return JSON.stringify(
    {
      data: {
        type: 'card',
        attributes: {
          rules: [
            {
              targetType: { module: rri(target.module), name: target.name },
              grants: [
                ...operations.map((operation) => ({ operation })),
                ...anonymousOperations.map((operation) => ({
                  operation,
                  where: ANONYMOUS,
                })),
              ],
            },
          ],
        },
        meta: { adoptsFrom: REALM_POLICY },
      },
    },
    null,
    2,
  );
}

// A storm card with a forecast of its own, a weather card once `weather` says
// so.
const STORM = { module: rri(`${TEAM}storm`), name: 'Storm' };

function stormModule({ weather = false }: { weather?: boolean } = {}) {
  return `import { CardDef } from '@cardstack/base/card-api';
import { operation } from '@cardstack/base/operations';
import { Weather } from './weather';

export class Storm extends ${weather ? 'Weather' : 'CardDef'} {
  static displayName = 'Storm';

  @operation static forecast = {
    base: 'callApi',
    label: 'Read the storm forecast',
    url: '${VENDOR}/graphql',
    headers: { authorization: 'Bearer {{apiKey}}' },
    graphql: { document: 'query { viewer { login } }' },
  };
}
`;
}

// A policy type whose rules its code computes, so what the policy grants
// changes with the module and not with any write of the card. It grants the
// weather card's operations to signed-in callers, and those in
// `anonymousOperations` to visitors too.
function computedPolicyModule(
  anonymousOperations: string[] = [],
  { brokenRule = false }: { brokenRule?: boolean } = {},
) {
  let grants = [
    `new OperationGrant({ operation: 'forecast' })`,
    `new OperationGrant({ operation: 'alerts' })`,
    ...anonymousOperations.map(
      (operation) =>
        // A predicate assigned in code takes its in-memory shape.
        `new OperationGrant({ operation: '${operation}', where: { source: ${JSON.stringify(ANONYMOUS)}, snapshot: false } })`,
    ),
  ];
  return `import { containsMany, field } from '@cardstack/base/card-api';
import {
  OperationGrant,
  PolicyRule,
  RealmPolicy,
} from '@cardstack/catalog/realm-policy/realm-policy';

export class ComputedPolicy extends RealmPolicy {
  @field rules = containsMany(PolicyRule, {
    computeVia: function () {
      return [
        new PolicyRule({
          targetType: { module: '${WEATHER.module}', name: '${WEATHER.name}' },
          grants: [${grants.join(', ')}],
        }),${
          brokenRule
            ? `
        new PolicyRule({
          targetType: { module: '${WEATHER.module}', name: 'Missing' },
          grants: [new OperationGrant({ operation: 'alerts', where: { source: ${JSON.stringify(ANONYMOUS)}, snapshot: false } })],
        }),`
            : ''
        }
      ];
    },
  });
}
`;
}

module(basename(import.meta.filename), function (hooks) {
  let team: Realm;
  let org: Realm;
  let request: SuperTest<Test>;
  let server: Server;
  let dbAdapter: PgAdapter;
  let keyring: SecretsKeyring;

  setupCatalogTestSubset(hooks);

  async function start({
    dbAdapter: adapter,
    publisher,
    runner,
  }: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  }) {
    let result = await runTestRealmServerWithRealms({
      virtualNetwork: createVirtualNetwork(),
      realmsRootPath: join(dirSync().name, 'realm_server_1'),
      secureOriginURL,
      realms: [
        {
          realmURL: new URL(TEAM),
          fileSystem: {
            'realm.json': realmConfigCardJSON({
              name: 'Weather',
              policy: TEAM_POLICY,
            }),
            'weather.gts': WEATHER_MODULE,
            'today.json': JSON.stringify({
              data: {
                type: 'card',
                attributes: {},
                meta: { adoptsFrom: { module: './weather', name: 'Weather' } },
              },
            }),
          },
          permissions: {
            '*': ['read'],
            [OWNER]: ['read', 'write', 'realm-owner'],
            [OTHER_OWNER]: ['read', 'write'],
          },
        },
        {
          realmURL: new URL(ORG),
          fileSystem: {
            'realm.json': realmConfigCardJSON({ name: 'Org' }),
            'policies/team.json': policy(),
            'policies/open.json': policy(['forecast']),
            'computed-policy.gts': computedPolicyModule(),
            'policies/computed.json': JSON.stringify({
              data: {
                type: 'card',
                attributes: {},
                meta: {
                  adoptsFrom: {
                    module: '../computed-policy',
                    name: 'ComputedPolicy',
                  },
                },
              },
            }),
          },
          permissions: {
            '*': ['read'],
            [ORG_ADMIN]: ['read', 'write', 'realm-owner'],
          },
        },
      ],
      dbAdapter: adapter,
      publisher,
      runner,
      matrixURL,
      clientAddress: { trustedProxyHops: 0, infraAddresses: [] },
      oauthProvider: testOAuthProviderConfig(),
    });
    server = result.testRealmHttpServer;
    request = supertest(server);
    team = result.realms.find((realm) => realm.url === TEAM)!;
    org = result.realms.find((realm) => realm.url === ORG)!;
    // The held-openings routes name the team realm, which a realm built up
    // front leaves out of the registry they look it up in.
    await registerServedRealm(adapter, TEAM);
  }

  async function stop() {
    for (let realm of [team, org]) {
      realm.__testOnlyClearCaches();
      realm.unsubscribe();
    }
    await closeServer(server);
    resetCatalogRealms();
  }

  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: import.meta.filename,
    build: async (args) => {
      await start(args);
      return stop;
    },
  });

  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (adapter, publisher, runner) => {
      dbAdapter = adapter;
      keyring = installSecretsKeyring(
        await new LocalKeyProvider().loadDataKeys(),
      );
      // The vendor the weather card names is local.
      configureOutbound({ devAllowlist: ['127.0.0.1', 'localhost'] });
      await start({ dbAdapter: adapter, publisher, runner });
    },
    afterEach: async () => {
      sinon.restore();
      resetOutbound();
      resetSecretsAtRest();
      await stop();
    },
  });

  async function ticket(
    owner: string,
    action: KeyWriteAction,
    {
      keyId = null,
      realm = null,
    }: { keyId?: string | null; realm?: string | null } = {},
  ) {
    return (
      await mintKeyWriteTicket(dbAdapter, owner, {
        action,
        keyId,
        realmURL: realm,
        shareId: null,
      })
    ).ticket;
  }

  let keysAdded = 0;

  // Shares a key of `owner`'s into the team realm, labelled `label`, and
  // approves it for interactive use of `operation`.
  async function sharedFor(
    operation: string,
    {
      owner,
      label,
      anonymous,
      interactive = true,
      type = WEATHER,
    }: {
      owner: string;
      label: string;
      anonymous: boolean;
      interactive?: boolean;
      type?: { module: string; name: string };
    },
  ) {
    let key = await addUserKey(dbAdapter, keyring, {
      owner,
      name: `weather-${++keysAdded}`,
      value: `weather-key-${keysAdded}-3f81c2`,
      anonymous,
      ticket: await ticket(owner, 'add'),
    });
    let shared = await request
      .post('/_key-shares')
      .set('Authorization', await secureSessionAuth(dbAdapter, owner))
      .set('Origin', secureOriginURL.origin)
      .set('Content-Type', 'application/json')
      .send({
        data: {
          type: 'key-share',
          attributes: { realm: TEAM, keyId: key.id, label },
        },
        meta: {
          ticket: await ticket(owner, 'share', { keyId: key.id, realm: TEAM }),
        },
      });
    if (shared.status !== 201) {
      throw new Error(`could not share: ${shared.status} ${shared.text}`);
    }
    let shareId = shared.body.data.id as string;
    let previewed = await request
      .get('/_key-bindings/preview')
      .query({
        realm: TEAM,
        module: type.module,
        name: type.name,
        operation,
      })
      .set('Authorization', await secureSessionAuth(dbAdapter, owner));
    if (previewed.status !== 200) {
      throw new Error(
        `could not preview: ${previewed.status} ${previewed.text}`,
      );
    }
    let shown = previewed.body.data.attributes as {
      slots: { slot: string; fingerprint: string }[];
    };
    let approved = await request
      .post('/_key-bindings')
      .set('Authorization', await secureSessionAuth(dbAdapter, owner))
      .set('Origin', secureOriginURL.origin)
      .set('Content-Type', 'application/json')
      .send({
        data: {
          type: 'key-binding-approval',
          attributes: {
            realm: TEAM,
            interactive,
            ...(interactive ? { dailyBudgets: { [shareId]: 500 } } : {}),
            operations: [
              {
                codeRef: type,
                operation,
                expectedDestination: DESTINATION,
                slots: Object.fromEntries(
                  shown.slots.map((s) => [
                    s.slot,
                    { shareId, expectedFingerprint: s.fingerprint },
                  ]),
                ),
              },
            ],
          },
        },
      });
    if (approved.status !== 201) {
      throw new Error(`could not approve: ${approved.status} ${approved.text}`);
    }
    return { shareId, keyId: key.id };
  }

  async function shareBoth() {
    let forecast = await sharedFor('forecast', {
      owner: OWNER,
      label: 'Forecast key',
      anonymous: true,
    });
    let alerts = await sharedFor('alerts', {
      owner: OTHER_OWNER,
      label: 'Alerts key',
      anonymous: false,
    });
    return { forecast, alerts };
  }

  function auth(realm: Realm, user: string) {
    let permissions: RealmAction[] = ['read', 'write', 'realm-owner'];
    return `Bearer ${createJWT(realm, user, permissions)}`;
  }

  // Writes a file's source as the code editor and the CLI do.
  async function writeSource(
    realm: Realm,
    user: string,
    path: string,
    source: string,
    confirmation?: string,
  ) {
    let req = request
      .post(`${new URL(realm.url).pathname}${path}`)
      .set('Accept', SupportedMimeType.CardSource)
      .set('Authorization', auth(realm, user));
    if (confirmation) {
      req = req.set(POLICY_AUDIT_CONFIRMATION_HEADER, confirmation);
    }
    return await req.send(source);
  }

  function auditOf(response: { body: any }): PolicyShareAudit | undefined {
    let error = response.body?.errors?.[0];
    return error?.meta?.code === POLICY_OPENS_SHARES_CODE
      ? error.meta.audit
      : undefined;
  }

  async function stored(realm: Realm, path: string) {
    return (
      await request
        .get(`${new URL(realm.url).pathname}${path}`)
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', auth(realm, ORG_ADMIN))
    ).text;
  }

  async function notices(owner: string) {
    let response = await request
      .get('/_key-policy-notices')
      .set('Authorization', await secureSessionAuth(dbAdapter, owner));
    return (response.body.data as { attributes: Record<string, any> }[]).map(
      ({ attributes }) => attributes,
    );
  }

  // The weather operations the team realm's policy in force lets visitors
  // call with a shared key, once every index pass has landed.
  async function openToVisitors() {
    await org.incrementalIndexing();
    await team.incrementalIndexing();
    return (await team.sharedKeyOperationsOpenToAnonymous(WEATHER)).sort();
  }

  // A realm-server session of `user`'s own, as the app holds one.
  function sessionAuth(user: string) {
    return `Bearer ${createRealmServerJWT(
      { user, sessionRoom: 'test-session' },
      realmSecretSeed,
    )}`;
  }

  async function heldOpenings(user: string) {
    return await request
      .get('/_policy-held-openings')
      .query({ realm: TEAM })
      .set('Authorization', sessionAuth(user));
  }

  async function confirmHeld(authorization: string, confirmation: string) {
    return await request
      .post('/_policy-held-openings')
      .set('Authorization', authorization)
      .set('Content-Type', 'application/json')
      .send({
        data: {
          type: 'policy-held-openings',
          attributes: { realm: TEAM, confirmation },
        },
      });
  }

  // Points the team realm at the policy whose rules are computed, which opens
  // nothing to visitors yet, so the switch needs no confirmation.
  async function governByComputedPolicy(assert: Assert) {
    let pointed = await writeSource(
      team,
      OWNER,
      'realm.json',
      realmConfigCardJSON({ name: 'Weather', policy: COMPUTED_POLICY }),
    );
    assert.strictEqual(pointed.status, 204, pointed.text);
    assert.deepEqual(await openToVisitors(), [], 'nothing is open to visitors');
  }

  test('a policy save that opens shared keys to visitors is refused with the shares it opens, shown without the details of a realm the saver can’t see the shares of', async function (assert) {
    await shareBoth();
    let response = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      policy(['forecast', 'alerts']),
    );
    assert.strictEqual(response.status, 409, response.text);
    let audit = auditOf(response);
    assert.ok(audit, 'the refusal carries the audit');
    // The org admin writes the policy card but isn't a direct writer of the
    // team realm, so its shares' ids, labels and owners are left out.
    assert.deepEqual(audit?.entries, [
      {
        realm: TEAM,
        policy: TEAM_POLICY,
        share: null,
        label: null,
        owner: null,
        keyAllowsAnonymous: false,
        operations: [ALERTS],
      },
      {
        realm: TEAM,
        policy: TEAM_POLICY,
        share: null,
        label: null,
        owner: null,
        keyAllowsAnonymous: true,
        operations: [FORECAST],
      },
    ]);
    for (let name of ['Forecast key', 'Alerts key', OWNER, OTHER_OWNER]) {
      assert.notOk(
        response.text.includes(name),
        `nothing in the refusal names ${name}`,
      );
    }
    assert.strictEqual(
      await stored(org, 'policies/team.json'),
      policy(),
      'nothing is written',
    );
    assert.deepEqual(await notices(OWNER), [], 'and nobody is told');
  });

  test('the save lands once it carries the confirmation, and each share’s owner is told', async function (assert) {
    let { forecast, alerts } = await shareBoth();
    let opened = policy(['forecast', 'alerts']);
    let refused = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
    );
    let confirmation = auditOf(refused)!.confirmation;
    let saved = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
      confirmation,
    );
    assert.strictEqual(saved.status, 204, saved.text);
    assert.strictEqual(await stored(org, 'policies/team.json'), opened);
    assert.deepEqual(
      await openToVisitors(),
      ['alerts', 'forecast'],
      'confirming the save accepts what it opens, so the realm holds nothing back',
    );

    let [forecastNotice] = await notices(OWNER);
    assert.deepEqual(
      {
        ...forecastNotice,
        createdAt: typeof forecastNotice?.createdAt,
      },
      {
        realm: TEAM,
        share: forecast.shareId,
        label: 'Forecast key',
        key: forecast.keyId,
        policy: TEAM_POLICY,
        savedBy: ORG_ADMIN,
        reason: 'visitors-use',
        operations: [FORECAST],
        declinedAt: null,
        readAt: null,
        createdAt: 'string',
      },
      'the owner of a key that allows it is told visitors now use it',
    );
    let otherNotices = await notices(OTHER_OWNER);
    assert.deepEqual(
      otherNotices.map(({ share, key, reason, operations }) => ({
        share,
        key,
        reason,
        operations,
      })),
      [
        {
          share: alerts.shareId,
          key: alerts.keyId,
          reason: 'visitors-wanted',
          operations: [ALERTS],
        },
      ],
      'the owner of a key that doesn’t is told the realm wants visitors to use it',
    );
  });

  // An OAuth access token for `user`, as the provider stores one, for the
  // resource at `resource`.
  async function oauthToken(user: string, resource: string) {
    let {
      user: { id: userId },
    } = await getOrCreateUser(dbAdapter, user);
    return (await mintOAuthToken(dbAdapter, { userId, resource })).token;
  }

  test('a Boxel API token’s save is audited, and lands once it carries the confirmation', async function (assert) {
    await shareBoth();
    let token = await oauthToken(
      ORG_ADMIN,
      boxelApiResource(buildRegistry(ORIGIN), ORIGIN).id,
    );
    let opened = policy(['forecast', 'alerts']);
    let save = (confirmation?: string) => {
      let req = request
        .post(`${new URL(ORG).pathname}policies/team.json`)
        .set('Host', new URL(ORIGIN).host)
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', `Bearer ${token}`);
      if (confirmation) {
        req = req.set(POLICY_AUDIT_CONFIRMATION_HEADER, confirmation);
      }
      return req.send(opened);
    };
    let refused = await save();
    assert.strictEqual(refused.status, 409, refused.text);
    let audit = auditOf(refused);
    assert.ok(audit, 'the refusal carries the audit');
    assert.strictEqual(
      await stored(org, 'policies/team.json'),
      policy(),
      'nothing is written',
    );
    let saved = await save(audit!.confirmation);
    assert.strictEqual(saved.status, 204, saved.text);
    assert.strictEqual(await stored(org, 'policies/team.json'), opened);
  });

  test('an /mcp connection’s save that opens shares is refused, since it has no way to confirm', async function (assert) {
    await shareBoth();
    let token = await oauthToken(ORG_ADMIN, `${ORIGIN}${MCP_RESOURCE_PATH}`);
    let callTool = (name: string, args: Record<string, unknown>) =>
      request
        .post(MCP_RESOURCE_PATH)
        .set('Host', new URL(ORIGIN).host)
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json')
        .set('MCP-Protocol-Version', '2025-06-18')
        .set('Authorization', `Bearer ${token}`)
        .send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        );
    let read = await callTool(READ_CARD_TOOL_NAME, { url: TEAM_POLICY });
    let { contentVersion } = read.body.result.structuredContent;
    let response = await callTool(UPDATE_CARDS_TOOL_NAME, {
      workspace: ORG,
      updates: [
        {
          path: 'policies/team',
          attributes: JSON.parse(policy(['forecast', 'alerts'])).data
            .attributes,
          contentVersion,
        },
      ],
    });
    assert.strictEqual(response.status, 200, response.text);
    let answer = JSON.stringify(response.body.result.structuredContent);
    assert.true(response.body.result.isError, answer);
    // The audit's refusal, not a stale version's: it names what the change
    // opens and says a person has to make it in Boxel.
    for (let part of [
      '"forbidden"',
      'send a key shared into the workspace',
      "This connection can't confirm that.",
      'a person has to make this change in Boxel',
    ]) {
      assert.true(answer.includes(part), `the refusal says ${part}: ${answer}`);
    }
    assert.false(answer.includes('Confirm to save it'), answer);
    assert.strictEqual(
      await stored(org, 'policies/team.json'),
      policy(),
      'nothing is written',
    );
    assert.deepEqual(await notices(OWNER), [], 'and nobody is told');
  });

  test('a confirmation confirms only the list it was given', async function (assert) {
    await sharedFor('forecast', {
      owner: OWNER,
      label: 'Forecast key',
      anonymous: true,
    });
    let opened = policy(['forecast', 'alerts']);
    let refused = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
    );
    let confirmation = auditOf(refused)!.confirmation;
    // A share bound to another opened operation in between makes a new list.
    await sharedFor('alerts', {
      owner: OTHER_OWNER,
      label: 'Alerts key',
      anonymous: false,
    });
    let again = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
      confirmation,
    );
    assert.strictEqual(again.status, 409, again.text);
    assert.deepEqual(
      auditOf(again)?.entries.map((entry) => entry.operations),
      [[ALERTS], [FORECAST]],
    );
    assert.notStrictEqual(auditOf(again)?.confirmation, confirmation);
  });

  test('a save that opens nothing new to visitors needs no confirmation', async function (assert) {
    await shareBoth();
    let forecastOnly = policy(['forecast']);
    let refused = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      forecastOnly,
    );
    let saved = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      forecastOnly,
      auditOf(refused)!.confirmation,
    );
    assert.strictEqual(saved.status, 204, saved.text);
    // The team realm compares a later save with the policy now in force.
    await org.incrementalIndexing();
    team.__testOnlyClearCaches();

    // Opening the same operation again, and closing one, opens nothing.
    let reordered = JSON.parse(forecastOnly);
    reordered.data.attributes.rules[0].grants.reverse();
    let resaved = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      JSON.stringify(reordered, null, 2),
    );
    assert.strictEqual(resaved.status, 204, resaved.text);
    let closed = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      policy(),
    );
    assert.strictEqual(closed.status, 204, closed.text);
  });

  test('a write of a policy card no realm with shares names is not audited', async function (assert) {
    await shareBoth();
    let response = await writeSource(
      org,
      ORG_ADMIN,
      'policies/draft.json',
      policy(['forecast', 'alerts']),
    );
    assert.strictEqual(response.status, 204, response.text);
  });

  test('pointing a realm at a policy that opens its shares is audited the same way', async function (assert) {
    let { forecast } = await shareBoth();
    let config = realmConfigCardJSON({ name: 'Weather', policy: OPEN_POLICY });
    let refused = await writeSource(team, OWNER, 'realm.json', config);
    assert.strictEqual(refused.status, 409, refused.text);
    let audit = auditOf(refused);
    assert.deepEqual(
      audit?.entries.map(({ share, label, owner, policy, operations }) => ({
        share,
        label,
        owner,
        policy,
        operations,
      })),
      [
        {
          share: forecast.shareId,
          label: 'Forecast key',
          owner: OWNER,
          policy: OPEN_POLICY,
          operations: [FORECAST],
        },
      ],
      'a direct writer of the realm sees each share, and only the operation the policy it points at opens',
    );
    let saved = await writeSource(
      team,
      OWNER,
      'realm.json',
      config,
      audit!.confirmation,
    );
    assert.strictEqual(saved.status, 204, saved.text);
    assert.deepEqual(
      (await notices(OWNER)).map(({ reason, policy }) => ({ reason, policy })),
      [{ reason: 'visitors-use', policy: OPEN_POLICY }],
    );
  });

  test('an atomic write and a card patch are audited too', async function (assert) {
    await shareBoth();
    let atomic = await request
      .post(`${new URL(ORG).pathname}_atomic`)
      .set('Accept', SupportedMimeType.JSONAPI)
      .set('Authorization', auth(org, ORG_ADMIN))
      .send(
        JSON.stringify({
          'atomic:operations': [
            {
              op: 'update',
              href: 'policies/team.json',
              data: {
                type: 'source',
                attributes: { content: policy(['forecast']) },
                meta: {},
              },
            },
          ],
        }),
      );
    assert.strictEqual(atomic.status, 409, atomic.text);
    assert.strictEqual(
      auditOf(atomic)?.entries.length,
      1,
      'the atomic route answers with the audit',
    );

    let current = JSON.parse(policy()).data;
    let patched = await request
      .patch(`${new URL(ORG).pathname}policies/team`)
      .set('Accept', SupportedMimeType.CardJson)
      .set('Authorization', auth(org, ORG_ADMIN))
      .send(
        JSON.stringify({
          data: {
            type: 'card',
            attributes: {
              rules: [
                {
                  ...current.attributes.rules[0],
                  grants: [
                    ...current.attributes.rules[0].grants,
                    { operation: 'alerts', where: ANONYMOUS },
                  ],
                },
              ],
            },
            meta: { adoptsFrom: REALM_POLICY },
          },
        }),
      );
    assert.strictEqual(patched.status, 409, patched.text);
    assert.deepEqual(
      auditOf(patched)?.entries.map((entry) => entry.operations),
      [[ALERTS]],
      'the card route answers with the audit',
    );
    assert.strictEqual(await stored(org, 'policies/team.json'), policy());
  });
  test('creating the card a realm already names is audited like changing it', async function (assert) {
    await shareBoth();
    let missing = `${ORG}policies/upcoming`;
    let pointed = await writeSource(
      team,
      OWNER,
      'realm.json',
      realmConfigCardJSON({ name: 'Weather', policy: missing }),
    );
    assert.strictEqual(
      pointed.status,
      204,
      'naming a card that doesn’t exist yet opens nothing',
    );
    let created = await writeSource(
      org,
      ORG_ADMIN,
      'policies/upcoming.json',
      policy(['forecast']),
    );
    assert.strictEqual(created.status, 409, created.text);
    assert.deepEqual(
      auditOf(created)?.entries.map(({ policy, operations }) => ({
        policy,
        operations,
      })),
      [{ policy: missing, operations: [FORECAST] }],
    );
  });

  test('a share bound for automations only is not listed, since it never serves a visitor', async function (assert) {
    await sharedFor('forecast', {
      owner: OWNER,
      label: 'Forecast key',
      anonymous: true,
      interactive: false,
    });
    let response = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      policy(['forecast']),
    );
    assert.strictEqual(response.status, 204, response.text);
  });

  test('a save confirmed again owes no second notice', async function (assert) {
    await shareBoth();
    let opened = policy(['forecast']);
    let refused = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
    );
    let { confirmation } = auditOf(refused)!;
    for (let i = 0; i < 2; i++) {
      let saved = await writeSource(
        org,
        ORG_ADMIN,
        'policies/team.json',
        opened,
        confirmation,
      );
      assert.strictEqual(saved.status, 204, saved.text);
    }
    assert.strictEqual((await notices(OWNER)).length, 1);
  });
  test('a browser on another origin may send the confirmation', async function (assert) {
    let response = await request
      .options(`${new URL(ORG).pathname}policies/team.json`)
      .set('Origin', 'https://app.policy-share-audit.test')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', POLICY_AUDIT_CONFIRMATION_HEADER);
    let allowed = (response.headers['access-control-allow-headers'] ?? '')
      .split(',')
      .map((header: string) => header.trim().toLowerCase());
    assert.true(
      allowed.includes(POLICY_AUDIT_CONFIRMATION_HEADER),
      `the preflight allows ${POLICY_AUDIT_CONFIRMATION_HEADER}`,
    );
  });
  test('an owner can decline a workspace’s request that visitors use their key, and the same request isn’t made again', async function (assert) {
    await shareBoth();
    let opened = policy(['forecast', 'alerts']);
    let refused = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
    );
    let { confirmation } = auditOf(refused)!;
    await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
      confirmation,
    );

    let decline = async (owner: string, id: string) =>
      await request
        .post(`/_key-policy-notices/${id}/decline`)
        .set('Authorization', await secureSessionAuth(dbAdapter, owner))
        .set('Origin', secureOriginURL.origin);

    let ownerNotices = await request
      .get('/_key-policy-notices')
      .set('Authorization', await secureSessionAuth(dbAdapter, OWNER));
    let visitorsUseId = ownerNotices.body.data[0].id as string;
    let otherNotices = await request
      .get('/_key-policy-notices')
      .set('Authorization', await secureSessionAuth(dbAdapter, OTHER_OWNER));
    let requestId = otherNotices.body.data[0].id as string;

    assert.strictEqual(
      (await decline(OWNER, requestId)).status,
      404,
      'another owner’s request is not theirs to see',
    );
    assert.strictEqual(
      (await decline(OWNER, visitorsUseId)).status,
      409,
      'a notice that visitors use a key asks for no answer',
    );
    let declined = await decline(OTHER_OWNER, requestId);
    assert.strictEqual(declined.status, 200, declined.text);
    assert.strictEqual(
      typeof declined.body.data.attributes.declinedAt,
      'string',
    );
    assert.strictEqual(
      (await decline(OTHER_OWNER, requestId)).status,
      409,
      'a declined request is declined once',
    );
    let [listed] = await notices(OTHER_OWNER);
    assert.strictEqual(typeof listed.declinedAt, 'string');

    // Saving the same policy again, before its index pass lands, is
    // audited again; it makes no new request of the owner who declined.
    await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
      confirmation,
    );
    assert.strictEqual((await notices(OTHER_OWNER)).length, 1);
  });
  // The app's own session, which the app page (and card code in it) holds.
  function appSessionAuth(user: string) {
    return `Bearer ${createRealmServerJWT(
      { user, sessionRoom: 'test-session' },
      realmSecretSeed,
    )}`;
  }

  async function saveOpenedPolicy() {
    let opened = policy(['forecast', 'alerts']);
    let refused = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
    );
    let saved = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
      auditOf(refused)!.confirmation,
    );
    if (saved.status !== 204) {
      throw new Error(`could not save: ${saved.status} ${saved.text}`);
    }
  }

  test('the app reads how many notices are unread, and the key page marks the ones it shows read', async function (assert) {
    await shareBoth();
    await saveOpenedPolicy();

    let unreadFor = async (user: string) =>
      (
        await request
          .get('/_key-policy-notices')
          .set('Authorization', appSessionAuth(user))
      ).body.meta.unread;
    assert.strictEqual(await unreadFor(OWNER), 1, 'the app session reads it');
    assert.strictEqual(await unreadFor(OTHER_OWNER), 1);

    let listed = await request
      .get('/_key-policy-notices')
      .set('Authorization', await secureSessionAuth(dbAdapter, OWNER));
    let ownId = listed.body.data[0].id as string;
    let othersId = (
      await request
        .get('/_key-policy-notices')
        .set('Authorization', await secureSessionAuth(dbAdapter, OTHER_OWNER))
    ).body.data[0].id as string;
    let markRead = (authorization: string, ids: unknown[]) =>
      request
        .post('/_key-policy-notices/read')
        .set('Authorization', authorization)
        .set('Origin', secureOriginURL.origin)
        .set('Content-Type', 'application/json')
        .send({
          data: ids.map((id) => ({ type: 'key-policy-notice', id })),
        });

    // The realm server tells the owner's session room each time it marks
    // something read, so their other sessions clear the badge.
    const OWNER_ROOM = '!owner-session-room:localhost';
    try {
      await upsertSessionRoom(dbAdapter, OWNER, OWNER_ROOM);
    } catch {
      await insertUser(dbAdapter, OWNER, 'cus_policy_audit_owner', null);
      await upsertSessionRoom(dbAdapter, OWNER, OWNER_ROOM);
    }
    sinon.stub(MatrixClient.prototype, 'isLoggedIn').returns(true);
    let sent = sinon.stub(MatrixClient.prototype, 'sendEvent').resolves();
    let pushes = () =>
      sent
        .getCalls()
        .map((call) => call.args as [string, string, Record<string, any>])
        .filter(
          (args) =>
            args[0] === OWNER_ROOM &&
            args[2]?.msgtype === APP_BOXEL_REALM_SERVER_EVENT_MSGTYPE &&
            JSON.parse(args[2].body).eventType ===
              KEY_NOTICES_UPDATED_EVENT_TYPE,
        ).length;

    let fromApp = await request
      .post('/_key-policy-notices/read')
      .set('Authorization', appSessionAuth(OWNER))
      .set('Content-Type', 'application/json')
      .send({ data: [{ type: 'key-policy-notice', id: ownId }] });
    assert.strictEqual(
      fromApp.status,
      403,
      'the app page, where card code runs, cannot clear the badge',
    );
    assert.strictEqual(await unreadFor(OWNER), 1);

    assert.strictEqual(
      (await markRead(await secureSessionAuth(dbAdapter, OWNER), ['x1']))
        .status,
      400,
      'an id that is not a notice id is refused',
    );

    let marked = await markRead(await secureSessionAuth(dbAdapter, OWNER), [
      ownId,
      othersId,
    ]);
    assert.strictEqual(marked.status, 200, marked.text);
    assert.deepEqual(
      marked.body.meta,
      { marked: 1, unread: 0 },
      'only the owner’s own notice is marked',
    );
    assert.strictEqual(pushes(), 1, 'marking read tells the owner’s sessions');
    assert.strictEqual(await unreadFor(OWNER), 0);
    assert.strictEqual(
      await unreadFor(OTHER_OWNER),
      1,
      'another owner’s notice stays unread',
    );
    let [read] = await notices(OWNER);
    assert.strictEqual(typeof read.readAt, 'string');

    let again = await markRead(await secureSessionAuth(dbAdapter, OWNER), [
      ownId,
    ]);
    assert.deepEqual(
      again.body.meta,
      { marked: 0, unread: 0 },
      'a notice is marked read once',
    );
    assert.strictEqual(
      pushes(),
      1,
      'a mark that changes nothing sends nothing',
    );
  });

  test('the unread count covers the notices the key page lists, so marking them read clears it', async function (assert) {
    await shareBoth();
    await saveOpenedPolicy();
    // A hundred newer notices for the same share push the first one out of the
    // listing's window.
    await dbAdapter.execute(
      `INSERT INTO key_policy_notices (owner, share_id, key_id, realm_url, label, policy_card, saved_by, reason, operations, created_at)
       SELECT owner, share_id, key_id, realm_url, label, policy_card, saved_by, reason, operations, created_at + (n * interval '1 second')
         FROM key_policy_notices, generate_series(1, 100) AS n
        WHERE owner = $1`,
      { bind: [OWNER] },
    );
    let listed = await request
      .get('/_key-policy-notices')
      .set('Authorization', await secureSessionAuth(dbAdapter, OWNER));
    assert.strictEqual(listed.body.data.length, 100);
    assert.strictEqual(
      listed.body.meta.unread,
      100,
      'an unread notice older than the listing is not counted',
    );
    let marked = await request
      .post('/_key-policy-notices/read')
      .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
      .set('Origin', secureOriginURL.origin)
      .set('Content-Type', 'application/json')
      .send({
        data: (listed.body.data as { id: string }[]).map(({ id }) => ({
          type: 'key-policy-notice',
          id,
        })),
      });
    assert.strictEqual(marked.status, 200, marked.text);
    assert.deepEqual(
      marked.body.meta,
      { marked: 100, unread: 0 },
      'marking what the page lists clears the count',
    );
  });

  test('recording a notice tells each owner one is waiting, once per notice', async function (assert) {
    let { forecast, alerts } = await shareBoth();
    let sent: { user: string; eventType: string }[] = [];
    let auditor = createPolicyWriteAuditor({
      dbAdapter,
      realmFor: async () => undefined,
      virtualNetwork: createVirtualNetwork(),
      sendEvent: async (user, eventType) => {
        sent.push({ user, eventType });
      },
    });
    let audit: PolicyShareAudit = {
      entries: [
        {
          realm: TEAM,
          policy: TEAM_POLICY,
          share: forecast.shareId,
          label: 'Forecast key',
          owner: OWNER,
          keyAllowsAnonymous: true,
          operations: [FORECAST],
        },
        {
          realm: TEAM,
          policy: TEAM_POLICY,
          share: alerts.shareId,
          label: 'Alerts key',
          owner: OTHER_OWNER,
          keyAllowsAnonymous: false,
          operations: [ALERTS],
        },
      ],
      confirmation: 'unused',
    };
    await auditor.notify(audit, ORG_ADMIN);
    assert.deepEqual(
      sent.sort((a, b) => a.user.localeCompare(b.user)),
      [OTHER_OWNER, OWNER]
        .sort((a, b) => a.localeCompare(b))
        .map((user) => ({ user, eventType: KEY_NOTICES_UPDATED_EVENT_TYPE })),
    );

    sent = [];
    await auditor.notify(audit, ORG_ADMIN);
    assert.deepEqual(
      sent,
      [],
      'a notice that says the same as the last one is not recorded or sent again',
    );
  });

  test('a module write that makes a computed policy open a shared key to visitors is held back until a direct writer confirms it', async function (assert) {
    let { forecast } = await shareBoth();
    await governByComputedPolicy(assert);

    // Nothing about the write is audited: the policy card isn't written.
    let rewritten = await writeSource(
      org,
      ORG_ADMIN,
      'computed-policy.gts',
      computedPolicyModule(['forecast']),
    );
    assert.strictEqual(rewritten.status, 204, rewritten.text);
    assert.deepEqual(
      await openToVisitors(),
      [],
      'the opening the module computes is held back from visitors',
    );
    assert.deepEqual(await notices(OWNER), [], 'and nobody is told yet');

    let listed = await heldOpenings(OWNER);
    assert.strictEqual(listed.status, 200, listed.text);
    let audit = listed.body.data?.attributes?.audit as
      | PolicyShareAudit
      | undefined;
    assert.deepEqual(
      audit?.entries,
      [
        {
          realm: TEAM,
          policy: COMPUTED_POLICY,
          share: forecast.shareId,
          label: 'Forecast key',
          owner: OWNER,
          keyAllowsAnonymous: true,
          operations: [FORECAST],
        },
      ],
      'a direct writer sees the share confirming it would open',
    );

    let stale = await confirmHeld(sessionAuth(OWNER), 'not-what-was-shown');
    assert.strictEqual(stale.status, 409, stale.text);
    assert.deepEqual(
      await openToVisitors(),
      [],
      'a stale confirmation opens nothing',
    );

    let confirmed = await confirmHeld(sessionAuth(OWNER), audit!.confirmation);
    assert.strictEqual(confirmed.status, 200, confirmed.text);
    assert.deepEqual(
      await openToVisitors(),
      ['forecast'],
      'once confirmed, visitors may call it',
    );
    assert.deepEqual(
      (await notices(OWNER)).map(({ reason, policy, savedBy, operations }) => ({
        reason,
        policy,
        savedBy,
        operations,
      })),
      [
        {
          reason: 'visitors-use',
          policy: COMPUTED_POLICY,
          savedBy: OWNER,
          operations: [FORECAST],
        },
      ],
      'and the key’s owner is told, as for a confirmed save',
    );
    let after = await heldOpenings(OWNER);
    assert.strictEqual(after.body.data, null, 'nothing is held any more');
  });

  test('only a direct writer of the realm, in their own session, can see or confirm what its policy holds back', async function (assert) {
    await shareBoth();
    await governByComputedPolicy(assert);
    await writeSource(
      org,
      ORG_ADMIN,
      'computed-policy.gts',
      computedPolicyModule(['forecast']),
    );
    assert.deepEqual(await openToVisitors(), []);
    let confirmation = (await heldOpenings(OWNER)).body.data.attributes.audit
      .confirmation as string;

    // The org admin wrote the module, but isn't a direct writer of the team
    // realm.
    let notAdmin = await heldOpenings(ORG_ADMIN);
    assert.strictEqual(notAdmin.status, 403, notAdmin.text);
    let notAdminConfirm = await confirmHeld(
      sessionAuth(ORG_ADMIN),
      confirmation,
    );
    assert.strictEqual(notAdminConfirm.status, 403, notAdminConfirm.text);

    // No OAuth app, /mcp included, can confirm: the route takes only a
    // user's own session.
    for (let resource of [
      `${ORIGIN}${MCP_RESOURCE_PATH}`,
      boxelApiResource(buildRegistry(ORIGIN), ORIGIN).id,
    ]) {
      let token = await oauthToken(OWNER, resource);
      let byApp = await confirmHeld(`Bearer ${token}`, confirmation);
      assert.strictEqual(byApp.status, 401, `${resource}: ${byApp.text}`);
    }
    assert.deepEqual(await openToVisitors(), [], 'it stays held');
  });

  test('a computed opening no bound share reaches is put in force without asking, and closing one needs no confirmation', async function (assert) {
    await sharedFor('forecast', {
      owner: OWNER,
      label: 'Forecast key',
      anonymous: true,
    });
    await governByComputedPolicy(assert);

    // No share is bound to `alerts`, so opening it puts no one's key in
    // front of visitors.
    await writeSource(
      org,
      ORG_ADMIN,
      'computed-policy.gts',
      computedPolicyModule(['alerts']),
    );
    assert.deepEqual(await openToVisitors(), ['alerts']);
    assert.strictEqual((await heldOpenings(OWNER)).body.data, null);

    // Binding a share to it afterwards keeps it open: the sharer bound it to
    // a call the realm already opens.
    await sharedFor('alerts', {
      owner: OTHER_OWNER,
      label: 'Alerts key',
      anonymous: true,
    });
    team.__testOnlyClearCaches();
    assert.deepEqual(await openToVisitors(), ['alerts']);

    // Closing it narrows the policy at once.
    await writeSource(
      org,
      ORG_ADMIN,
      'computed-policy.gts',
      computedPolicyModule(),
    );
    assert.deepEqual(await openToVisitors(), []);
  });
  test('an opening a bound share reaches is held when the realm never recorded it, as when this ships', async function (assert) {
    await shareBoth();
    await governByComputedPolicy(assert);
    await writeSource(
      org,
      ORG_ADMIN,
      'computed-policy.gts',
      computedPolicyModule(['forecast']),
    );
    assert.deepEqual(await openToVisitors(), []);

    // A realm whose openings were never recorded, as every realm is before
    // this ships, holds what its policy already opens to a bound share
    // rather than taking it as confirmed by whoever triggers its first
    // screen.
    await dbAdapter.execute(`DELETE FROM policy_shared_key_openings`);
    team.__testOnlyClearCaches();
    assert.deepEqual(await openToVisitors(), [], 'it stays held');
    let listed = await heldOpenings(OWNER);
    assert.deepEqual(
      (
        listed.body.data?.attributes?.audit as PolicyShareAudit | undefined
      )?.entries.map(({ label }) => label),
      ['Forecast key'],
      'and a direct writer is asked about it',
    );
  });

  test("an opening is held when the type a share is bound to can't be looked up", async function (assert) {
    await sharedFor('forecast', {
      owner: OWNER,
      label: 'Forecast key',
      anonymous: true,
    });
    await governByComputedPolicy(assert);
    // The share's type can't be looked up, as when the lookup fails or times
    // out, so whether the opening reaches it can't be told.
    await dbAdapter.execute(
      `UPDATE key_bindings SET definition_url = '${TEAM}weather-missing'`,
    );

    await writeSource(
      org,
      ORG_ADMIN,
      'computed-policy.gts',
      computedPolicyModule(['forecast']),
    );
    await openToVisitors();
    let accepted = await dbAdapter.execute(
      `SELECT opening FROM policy_shared_key_openings`,
    );
    assert.deepEqual(accepted, [], 'the opening is not accepted unseen');
    assert.deepEqual(
      (
        (await heldOpenings(OWNER)).body.data?.attributes?.audit as
          | PolicyShareAudit
          | undefined
      )?.entries.map(({ label }) => label),
      ['Forecast key'],
      'a direct writer is asked about it',
    );
  });

  test('an accepted opening is held again once it reaches a share it was never confirmed for', async function (assert) {
    await sharedFor('forecast', {
      owner: OWNER,
      label: 'Forecast key',
      anonymous: true,
    });
    await governByComputedPolicy(assert);
    await writeSource(
      org,
      ORG_ADMIN,
      'computed-policy.gts',
      computedPolicyModule(['forecast']),
    );
    assert.deepEqual(await openToVisitors(), [], 'the opening is held');
    let audit = (await heldOpenings(OWNER)).body.data.attributes
      .audit as PolicyShareAudit;
    let confirmed = await confirmHeld(sessionAuth(OWNER), audit.confirmation);
    assert.strictEqual(confirmed.status, 200, confirmed.text);
    assert.deepEqual(await openToVisitors(), ['forecast']);

    // A storm card that isn't a weather card yet, with a key bound to its own
    // forecast: the opening doesn't reach it.
    let written = await writeSource(team, OWNER, 'storm.gts', stormModule());
    assert.strictEqual(written.status, 204, written.text);
    await sharedFor('forecast', {
      owner: OTHER_OWNER,
      label: 'Storm key',
      anonymous: true,
      type: STORM,
    });
    team.__testOnlyClearCaches();
    assert.deepEqual(
      await openToVisitors(),
      ['forecast'],
      'what was confirmed stays open',
    );

    // Making it a weather card puts the storm key in front of visitors
    // through the opening, which nobody confirmed for it.
    written = await writeSource(
      team,
      OWNER,
      'storm.gts',
      stormModule({ weather: true }),
    );
    assert.strictEqual(written.status, 204, written.text);
    team.__testOnlyClearCaches();
    assert.deepEqual(await openToVisitors(), [], 'the opening is held again');
    let listed = (await heldOpenings(OWNER)).body.data?.attributes?.audit as
      | PolicyShareAudit
      | undefined;
    assert.true(
      listed?.entries.some(({ label }) => label === 'Storm key'),
      `a direct writer is asked about the storm key: ${JSON.stringify(listed?.entries)}`,
    );
    confirmed = await confirmHeld(sessionAuth(OWNER), listed!.confirmation);
    assert.strictEqual(confirmed.status, 200, confirmed.text);
    assert.deepEqual(
      await openToVisitors(),
      ['forecast'],
      'and once confirmed it opens',
    );
  });

  test('a confirmed save is put in force even when its opening was accepted before for fewer shares', async function (assert) {
    let { shareId } = await sharedFor('forecast', {
      owner: OWNER,
      label: 'Forecast key',
      anonymous: true,
    });
    // Saved while the share is suspended, so nothing it opens reaches a
    // share and the realm accepts the opening as reaching none.
    await dbAdapter.execute(
      `UPDATE key_shares SET state = 'suspended', suspension_reason = 'suspended-by-writer', suspended_by = '${OWNER}', suspended_at = NOW() WHERE id = '${shareId}'`,
    );
    let opened = policy(['forecast']);
    let saved = await writeSource(org, ORG_ADMIN, 'policies/team.json', opened);
    assert.strictEqual(saved.status, 204, saved.text);
    assert.deepEqual(await openToVisitors(), ['forecast']);

    // Resumed, the share is one the opening was never confirmed for.
    await dbAdapter.execute(
      `UPDATE key_shares SET state = 'active', suspension_reason = NULL, suspended_by = NULL, suspended_at = NULL WHERE id = '${shareId}'`,
    );
    team.__testOnlyClearCaches();
    assert.deepEqual(await openToVisitors(), [], 'it is held');

    // Saving the policy again asks about the share, and confirming it puts
    // the opening in force for it.
    let refused = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
    );
    let confirmation = auditOf(refused)?.confirmation;
    assert.ok(confirmation, refused.text);
    saved = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
      confirmation,
    );
    assert.strictEqual(saved.status, 204, saved.text);
    assert.deepEqual(
      await openToVisitors(),
      ['forecast'],
      'the confirmed save is not held',
    );
  });

  test('a confirmed save that fails accepts nothing', async function (assert) {
    await sharedFor('forecast', {
      owner: OWNER,
      label: 'Forecast key',
      anonymous: true,
    });
    let opened = policy(['forecast']);
    let refused = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
    );
    let confirmation = auditOf(refused)!.confirmation;
    let write = sinon
      .stub(NodeAdapter.prototype, 'write')
      .rejects(new Error('the disk is full'));
    let failed = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
      confirmation,
    );
    write.restore();
    assert.strictEqual(failed.status, 500, failed.text);
    assert.deepEqual(
      await dbAdapter.execute(`SELECT opening FROM policy_shared_key_openings`),
      [],
      'nothing is accepted',
    );

    // A module write then opens the same call, which nobody confirmed.
    await governByComputedPolicy(assert);
    await writeSource(
      org,
      ORG_ADMIN,
      'computed-policy.gts',
      computedPolicyModule(['forecast']),
    );
    assert.deepEqual(await openToVisitors(), [], 'it is held');
  });

  test('moving a confirmed rule to a subtype keeps what visitors were allowed', async function (assert) {
    let written = await writeSource(
      team,
      OWNER,
      'storm.gts',
      stormModule({ weather: true }),
    );
    assert.strictEqual(written.status, 204, written.text);
    await sharedFor('forecast', {
      owner: OWNER,
      label: 'Storm key',
      anonymous: true,
      type: STORM,
    });
    let opened = policy(['forecast']);
    let refused = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
    );
    let saved = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      opened,
      auditOf(refused)!.confirmation,
    );
    assert.strictEqual(saved.status, 204, saved.text);
    await openToVisitors();
    assert.deepEqual(await team.sharedKeyOperationsOpenToAnonymous(STORM), [
      'forecast',
    ]);

    // The same grant on the subtype opens nothing new, so the save asks
    // nothing, and the call stays open.
    saved = await writeSource(
      org,
      ORG_ADMIN,
      'policies/team.json',
      policy(['forecast'], { target: STORM, operations: ['forecast'] }),
    );
    assert.strictEqual(saved.status, 204, saved.text);
    await openToVisitors();
    assert.deepEqual(
      await team.sharedKeyOperationsOpenToAnonymous(STORM),
      ['forecast'],
      'visitors may still call it',
    );
  });

  test('an opening the policy stops holding is forgotten, so opening it again asks again', async function (assert) {
    await sharedFor('forecast', {
      owner: OWNER,
      label: 'Forecast key',
      anonymous: true,
    });
    await governByComputedPolicy(assert);

    // Opened while no share is bound to it, so the realm accepts it.
    await writeSource(
      org,
      ORG_ADMIN,
      'computed-policy.gts',
      computedPolicyModule(['alerts']),
    );
    assert.deepEqual(await openToVisitors(), ['alerts']);

    // Closed, then a key that allows visitors is bound to it.
    await writeSource(
      org,
      ORG_ADMIN,
      'computed-policy.gts',
      computedPolicyModule(),
    );
    assert.deepEqual(await openToVisitors(), []);
    await sharedFor('alerts', {
      owner: OTHER_OWNER,
      label: 'Alerts key',
      anonymous: true,
    });

    // Opening it again puts that key in front of visitors, so it is held,
    // as the same change written to the policy card would be refused.
    await writeSource(
      org,
      ORG_ADMIN,
      'computed-policy.gts',
      computedPolicyModule(['alerts']),
    );
    assert.deepEqual(await openToVisitors(), [], 'it is held');
    let listed = await heldOpenings(OWNER);
    assert.deepEqual(
      (
        listed.body.data?.attributes?.audit as PolicyShareAudit | undefined
      )?.entries.map(({ label }) => label),
      ['Alerts key'],
    );
  });

  test("a rule whose type can't be read keeps only what was accepted of it", async function (assert) {
    await sharedFor('forecast', {
      owner: OWNER,
      label: 'Forecast key',
      anonymous: true,
    });
    await governByComputedPolicy(assert);
    let write = async (operations: string[]) => {
      let written = await writeSource(
        org,
        ORG_ADMIN,
        'computed-policy.gts',
        computedPolicyModule(operations, { brokenRule: true }),
      );
      assert.strictEqual(written.status, 204, written.text);
    };

    await write(['forecast']);
    assert.deepEqual(await openToVisitors(), [], 'the opening is held');
    let listed = await heldOpenings(OWNER);
    let audit = listed.body.data?.attributes?.audit as
      | PolicyShareAudit
      | undefined;
    let confirmed = await confirmHeld(sessionAuth(OWNER), audit!.confirmation);
    assert.strictEqual(confirmed.status, 200, confirmed.text);
    assert.deepEqual(await openToVisitors(), ['forecast']);

    // The broken rule names another type, so closing the call forgets it.
    await write([]);
    assert.deepEqual(await openToVisitors(), []);
    await write(['forecast']);
    assert.deepEqual(
      await openToVisitors(),
      [],
      'opening it again asks again, despite the broken rule',
    );
  });

  test('the openings in force in a realm the deploy listed are recorded once, so its visitors keep them', async function (assert) {
    await sharedFor('forecast', {
      owner: OWNER,
      label: 'Forecast key',
      anonymous: true,
    });
    await governByComputedPolicy(assert);
    await writeSource(
      org,
      ORG_ADMIN,
      'computed-policy.gts',
      computedPolicyModule(['forecast']),
    );
    assert.deepEqual(await openToVisitors(), [], 'unrecorded, it is held');

    let seed = () =>
      seedSharedKeyOpenings({
        dbAdapter,
        realmFor: async () => ({ url: team.url, mount: async () => team }),
        attempts: 1,
      });
    await dbAdapter.execute(
      `INSERT INTO policy_shared_key_opening_seeds (realm_url) VALUES ('${team.url}')`,
    );
    await seed();
    assert.deepEqual(
      await openToVisitors(),
      ['forecast'],
      'the realm the deploy listed keeps what visitors could already call',
    );
    assert.deepEqual(
      await dbAdapter.execute(`SELECT * FROM policy_shared_key_opening_seeds`),
      [],
      'and is recorded only once',
    );
    assert.deepEqual(await notices(OWNER), [], 'nobody is told of it');

    // A later start records nothing: a call a later change opens is held.
    await sharedFor('alerts', {
      owner: OTHER_OWNER,
      label: 'Alerts key',
      anonymous: true,
    });
    await writeSource(
      org,
      ORG_ADMIN,
      'computed-policy.gts',
      computedPolicyModule(['forecast', 'alerts']),
    );
    await seed();
    assert.deepEqual(await openToVisitors(), ['forecast'], 'alerts is held');
  });
});
