import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { v4 as uuidv4 } from 'uuid';
import type { PgAdapter } from '@cardstack/postgres';
import { param, query, rri, type Realm } from '@cardstack/runtime-common';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import { NO_DOCS } from '@cardstack/mcp-server/src/docs';
import { createCardsTool } from '@cardstack/mcp-server/src/tools/create-cards';
import { DROPPED_NEXT, RETRY_NEXT } from '@cardstack/mcp-server/src/write-core';
import { inProcessRealmAccess } from '../lib/mcp-realm-access.ts';
import type { RealmServerMcpCaller } from '../lib/mcp-telemetry.ts';
import {
  MCP_RESOURCE_PATH,
  buildRegistry,
  type OAuthResource,
} from '../lib/oauth-provider/registry.ts';
import { resourcePath } from '../lib/oauth-provider/resource.ts';
import { requesterFromOAuthCaller } from '../realm-procedures/requester.ts';
import {
  ensureMatrixAdminUser,
  realmConfigCardJSON,
  setupPermissionedRealmCached,
} from './helpers/index.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';
import { inProcessHostFor } from './helpers/workspace-list.ts';

// ============================================================================
// `boxel_create_cards` over the realm server's in-process access, against a
// mounted realm: what one call writes, all or nothing, at the paths it names;
// the same call sent again; and a caller the realm ACL won't let read the
// workspace, whom its policy lets create cards, at paths the realm chooses,
// so the same call sent again creates them again.
// The tool through `/mcp` itself is `mcp-create-cards-endpoint-test.ts`'s.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const REALM = `${SERVER}create-cards/`;
const WRITER = '@mcp-create-writer:localhost';
// Holds no permission on the realm: only its policy admits them.
const GRANTEE = '@mcp-create-grantee:localhost';

const MCP = buildRegistry(SERVER).find(
  (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
) as OAuthResource;

const PERSON_MODULE = `
  import { contains, containsMany, field, linksTo, linksToMany, CardDef, FieldDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Address extends FieldDef {
    @field street = contains(StringField);
  }
  export class Person extends CardDef {
    @field firstName = contains(StringField);
    @field address = contains(Address);
    @field addresses = containsMany(Address);
    @field shout = contains(StringField, {
      computeVia: function (this: Person) {
        return this.firstName?.toUpperCase();
      },
    });
    @field friend = linksTo(() => Person);
    @field friends = linksToMany(() => Person);
  }
`;

const PERSON = { module: `${REALM}person`, name: 'Person' };

const POLICY = JSON.stringify({
  data: {
    type: 'card',
    attributes: {
      rules: [{ targetType: PERSON, grants: [{ operation: 'create' }] }],
    },
    meta: {
      adoptsFrom: {
        module: rri('@cardstack/catalog/realm-policy/realm-policy'),
        name: 'RealmPolicy',
      },
    },
  },
});

const LINKED = {
  workspace: REALM,
  cards: [
    { path: 'people/ada.json', type: PERSON, attributes: { firstName: 'Ada' } },
    {
      path: 'people/bob.json',
      type: PERSON,
      attributes: { firstName: 'Bob' },
      relationships: { friend: { data: { lid: 'people/ada.json' } } },
    },
  ],
};

function callerOf(
  user: string,
  scopes: readonly string[],
): RealmServerMcpCaller {
  let oauthCaller = {
    user,
    userId: uuidv4(),
    grantId: uuidv4(),
    clientId: 'test-client',
    scopes,
    grantCreatedAt: 1_700_000_000,
  };
  return {
    scopes,
    oauthCaller,
    requester: requesterFromOAuthCaller(oauthCaller, MCP),
    callId: 'test-call',
  };
}

module(basename(import.meta.filename), function (hooks) {
  let db: PgAdapter;
  let realm: Realm;
  let realmPath: string;

  hooks.before(async function () {
    await ensureMatrixAdminUser();
  });

  setupCatalogTestSubset(hooks);
  setupPermissionedRealmCached(hooks, {
    realmURL: new URL(REALM),
    permissions: {
      '@node-test_realm:localhost': ['read', 'write', 'realm-owner'],
      [WRITER]: ['read', 'write'],
    },
    fileSystem: {
      'realm.json': realmConfigCardJSON({
        name: 'Create cards',
        policy: `${REALM}policies/main`,
      }),
      'policies/main.json': POLICY,
      'person.gts': PERSON_MODULE,
    },
    onRealmSetup: ({ dbAdapter, testRealm, testRealmPath }) => {
      db = dbAdapter;
      realm = testRealm;
      realmPath = testRealmPath;
    },
  });

  // `boxel_create_cards` as `/mcp` runs it for `user`.
  async function create(user: string, args: Record<string, unknown>) {
    await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(REALM),
      `, 'source', 'test/create-cards', 'test-owner') ON CONFLICT (url) DO NOTHING`,
    ]);
    let realmAccess = inProcessRealmAccess(
      inProcessHostFor(db, SERVER, async (url) =>
        String(url).startsWith(realm.url) ? realm : undefined,
      ),
    );
    let result = await createCardsTool.call(
      args,
      callerOf(user, ['boxel:read', 'boxel:write']),
      {},
      {
        realmAccess,
        limits: DEFAULT_LIMITS,
        docs: NO_DOCS,
        deadline: Date.now() + DEFAULT_LIMITS.callTimeoutMs,
      },
    );
    return {
      isError: result.isError,
      answer: result.structuredContent as Record<string, any>,
    };
  }

  function stored(path: string): any {
    let file = join(realmPath, path);
    return existsSync(file)
      ? JSON.parse(readFileSync(file, 'utf8'))
      : undefined;
  }

  test('creates two cards in one call, at their paths, one linked to the other by path', async function (assert) {
    let { isError, answer } = await create(WRITER, LINKED);
    assert.strictEqual(isError, undefined, JSON.stringify(answer));
    assert.deepEqual(
      answer.saved.map(({ path }: { path: string }) => path),
      ['people/ada.json', 'people/bob.json'],
    );
    assert.true(
      answer.saved.every(
        ({ contentVersion }: { contentVersion?: unknown }) =>
          typeof contentVersion === 'string',
      ),
      'each saved card carries the version a later write sends back',
    );
    assert.strictEqual(typeof answer.writeId, 'string');
    assert.strictEqual(
      stored('people/ada.json')?.data.attributes.firstName,
      'Ada',
    );
    let link = stored('people/bob.json')?.data.relationships.friend.links.self;
    assert.strictEqual(
      new URL(link, `${REALM}people/bob`).href,
      `${REALM}people/ada`,
      "Bob's friend is the card created beside him",
    );
  });

  test('links a field of many links, sent as a list, to the cards created beside it', async function (assert) {
    let { isError, answer } = await create(WRITER, {
      workspace: REALM,
      cards: [
        { path: 'crowd/ada.json', type: PERSON },
        { path: 'crowd/bob.json', type: PERSON },
        {
          path: 'crowd/cy.json',
          type: PERSON,
          relationships: {
            friends: {
              data: [{ lid: 'crowd/bob.json' }, { lid: 'crowd/ada' }],
            },
          },
        },
      ],
    });
    assert.strictEqual(isError, undefined, JSON.stringify(answer));
    let relationships = stored('crowd/cy.json')?.data.relationships;
    assert.deepEqual(
      [0, 1].map(
        (index) =>
          new URL(
            relationships[`friends.${index}`].links.self,
            `${REALM}crowd/cy`,
          ).href,
      ),
      [`${REALM}crowd/bob`, `${REALM}crowd/ada`],
      "Cy's friends are the cards created beside him, in the order sent",
    );
  });

  test('names on each card the attributes and relationships its type doesn’t declare, which are not saved', async function (assert) {
    let { isError, answer } = await create(WRITER, {
      workspace: REALM,
      cards: [
        {
          path: 'typos/bob.json',
          type: PERSON,
          attributes: { firstName: 'Bob' },
        },
        {
          path: 'typos/ada.json',
          type: PERSON,
          attributes: {
            firstNam: 'Ada',
            address: { street: '1 Main St', stret: '1 Main St' },
            addresses: [
              { street: '2 Side St', stret: '2 Side St' },
              { street: '3 Side St', stret: '3 Side St' },
            ],
            shout: 'ADA',
            friend: `${REALM}typos/bob`,
          },
          relationships: {
            frends: { data: [{ lid: 'typos/bob.json' }, { lid: 'typos/bob' }] },
          },
        },
      ],
    });
    assert.strictEqual(isError, undefined, JSON.stringify(answer));
    let [bob, ada] = answer.saved;
    assert.deepEqual(
      Object.keys(bob).sort(),
      ['contentVersion', 'path'],
      'a card with only declared fields names none',
    );
    assert.deepEqual(
      ada.droppedAttributes,
      ['firstNam', 'address.stret', 'addresses.stret', 'friend'],
      'a nested field is named by its path, a list item’s once for the list, a link sent as text once, and a computed field is not named',
    );
    assert.deepEqual(
      ada.droppedRelationships,
      ['frends'],
      'a field of many links is named once',
    );
    assert.ok(answer.next.endsWith(` ${DROPPED_NEXT}`), answer.next);
    let saved = stored('typos/ada.json')?.data;
    assert.strictEqual(saved.attributes.firstNam, undefined);
    assert.deepEqual(saved.attributes.address, { street: '1 Main St' });
    assert.deepEqual(saved.attributes.addresses, [
      { street: '2 Side St' },
      { street: '3 Side St' },
    ]);
    assert.strictEqual(saved.relationships, undefined);
  });

  test('a batch with one invalid card writes nothing', async function (assert) {
    let { isError, answer } = await create(WRITER, {
      workspace: REALM,
      cards: [
        LINKED.cards[0],
        {
          path: 'people/nobody.json',
          type: { module: `${REALM}person`, name: 'Nobody' },
        },
      ],
    });
    assert.true(isError, JSON.stringify(answer));
    assert.strictEqual(answer.saved, undefined, 'claims no save');
    assert.strictEqual(
      stored('people/ada.json'),
      undefined,
      'Ada is not saved',
    );
  });

  test('the same call sent twice is refused already-exists the second time, and the workspace holds one card', async function (assert) {
    let first = await create(WRITER, LINKED);
    assert.strictEqual(first.isError, undefined, JSON.stringify(first.answer));
    let ada = readFileSync(join(realmPath, 'people/ada.json'), 'utf8');

    let second = await create(WRITER, LINKED);
    assert.true(second.isError, JSON.stringify(second.answer));
    assert.strictEqual(second.answer.refused, 'already-exists');
    assert.strictEqual(second.answer.next, RETRY_NEXT['already-exists']);
    assert.strictEqual(
      readFileSync(join(realmPath, 'people/ada.json'), 'utf8'),
      ada,
      'the card the first call saved is untouched',
    );
    assert.deepEqual(
      readdirSync(join(realmPath, 'people')).sort(),
      ['ada.json', 'bob.json'],
      'the workspace holds one of each card',
    );
  });

  test('a caller only the policy admits gets the cards at paths the realm chose, each with the path it asked for', async function (assert) {
    let { isError, answer } = await create(GRANTEE, LINKED);
    assert.strictEqual(isError, undefined, JSON.stringify(answer));
    let saved = answer.saved as {
      path: string;
      requested?: string;
    }[];
    assert.deepEqual(
      saved.map(({ requested }) => requested),
      ['people/ada.json', 'people/bob.json'],
    );
    for (let { path, requested } of saved) {
      assert.notStrictEqual(
        path,
        requested,
        `${requested} was not named by the caller`,
      );
      assert.ok(stored(path), `${path} is stored`);
      assert.strictEqual(stored(requested!), undefined, `${requested} is not`);
    }
    let [ada, bob] = saved;
    let link = stored(bob.path).data.relationships.friend.links.self;
    assert.strictEqual(
      new URL(link, `${REALM}${bob.path}`).href,
      `${REALM}${ada.path.replace(/\.json$/, '')}`,
      "Bob's friend is Ada, wherever the realm put her",
    );
  });

  // The one create W5 calls unsafe to retry: the realm chose the paths, so
  // nothing refuses the repeat. The tool's description tells such a caller
  // to read before retrying.
  test('a retry of a call by a caller only the policy admits creates the cards again, at other paths the realm chose', async function (assert) {
    let first = await create(GRANTEE, LINKED);
    assert.strictEqual(first.isError, undefined, JSON.stringify(first.answer));
    let retry = await create(GRANTEE, LINKED);
    assert.strictEqual(retry.isError, undefined, JSON.stringify(retry.answer));

    let pathsOf = (answer: Record<string, any>) =>
      (answer.saved as { path: string }[]).map(({ path }) => path);
    let paths = [...pathsOf(first.answer), ...pathsOf(retry.answer)];
    assert.strictEqual(new Set(paths).size, 4, `four paths: ${paths}`);
    assert.deepEqual(
      paths.map((path) => stored(path)?.data.attributes.firstName),
      ['Ada', 'Bob', 'Ada', 'Bob'],
      'the workspace holds each card twice',
    );
  });
});
