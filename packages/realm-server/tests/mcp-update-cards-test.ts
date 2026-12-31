import QUnit from 'qunit';
const { module, test } = QUnit;
import { readFileSync } from 'fs';
import { basename, join } from 'path';
import { v4 as uuidv4 } from 'uuid';
import type { PgAdapter } from '@cardstack/postgres';
import { param, query, rri, type Realm } from '@cardstack/runtime-common';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import { NO_DOCS } from '@cardstack/mcp-server/src/docs';
import {
  isRealmRefusal,
  type RealmAccess,
  type SourceFile,
} from '@cardstack/mcp-server/src/realm-access';
import { readCardTool } from '@cardstack/mcp-server/src/tools/read-card';
import {
  STALE_NEXT,
  updateCardsTool,
} from '@cardstack/mcp-server/src/tools/update-cards';
import { CHECK_NEXT } from '@cardstack/mcp-server/src/write-check';
import { DROPPED_NEXT } from '@cardstack/mcp-server/src/write-core';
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
// `boxel_update_cards` over the realm server's in-process access, against a
// mounted realm: named fields merge into the stored cards, links are set and
// cleared, and a batch any of whose cards moved from the version its entry
// names writes nothing, whether the card moved under a concurrent update or
// before the call, and whether the call is a retry of one that landed. The
// batch's own version check is `realm-endpoints/operations-test.ts`'s
// ("enforced base versions"); this is the tool and the access together.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const REALM = `${SERVER}update-cards/`;
const WRITER = '@mcp-update-cards-writer:localhost';
// A user with no row on the realm, whom its policy lets update its people and
// nothing else: not read them, nor read their files.
const STRANGER = '@mcp-update-cards-stranger:localhost';

const POLICY = JSON.stringify({
  data: {
    type: 'card',
    attributes: {
      rules: [
        {
          targetType: { module: `${REALM}person`, name: 'Person' },
          grants: [{ operation: 'update', where: `actor() == "${STRANGER}"` }],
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

const MCP = buildRegistry(SERVER).find(
  (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
) as OAuthResource;

const PERSON = `
  import {
    contains,
    containsMany,
    field,
    linksTo,
    linksToMany,
    CardDef,
    FieldDef,
  } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Address extends FieldDef {
    @field street = contains(StringField);
    @field city = contains(StringField);
  }
  export class SignedAddress extends Address {
    @field author = linksTo(() => Person);
  }
  export class Person extends CardDef {
    @field firstName = contains(StringField);
    @field nicknames = containsMany(StringField);
    @field address = contains(Address);
    @field addresses = containsMany(Address);
    @field bestFriend = linksTo(() => Person);
    @field friends = linksToMany(() => Person);
  }
`;

function person(firstName: string, bestFriend?: string): string {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: {
        firstName,
        nicknames: [`${firstName} one`, `${firstName} two`],
        address: { street: '1 Main St', city: 'Bandung' },
      },
      relationships: {
        bestFriend: { links: { self: bestFriend ?? null } },
      },
      meta: { adoptsFrom: { module: '../person', name: 'Person' } },
    },
  });
}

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

const CALLER = callerOf(WRITER, ['boxel:read', 'boxel:write']);

module(basename(import.meta.filename), function (hooks) {
  let db: PgAdapter;
  let realm: Realm;
  let realmPath: string;
  let realmAccess: RealmAccess<RealmServerMcpCaller>;

  hooks.before(async function () {
    await ensureMatrixAdminUser();
  });

  setupCatalogTestSubset(hooks);
  setupPermissionedRealmCached(hooks, {
    realmURL: new URL(REALM),
    permissions: {
      // The realm's own user, which its indexer reads it as.
      '@node-test_realm:localhost': ['read', 'write', 'realm-owner'],
      [WRITER]: ['read', 'write'],
    },
    fileSystem: {
      'realm.json': realmConfigCardJSON({
        name: 'MCP update cards',
        policy: `${REALM}policies/realm`,
      }),
      'policies/realm.json': POLICY,
      'person.gts': PERSON,
      'Person/ada.json': person('Ada', './bo'),
      'Person/bo.json': person('Bo', './ada'),
      'Person/cy.json': person('Cy'),
      // Holds a field its type doesn't declare, as a card stored before its
      // type stopped declaring one does.
      'Person/dee.json': JSON.stringify({
        data: {
          ...JSON.parse(person('Dee')).data,
          attributes: {
            ...JSON.parse(person('Dee')).data.attributes,
            middleName: 'Stale',
          },
        },
      }),
      // Its only link is declared by the subtype of one list item.
      'Person/eve.json': JSON.stringify({
        data: {
          type: 'card',
          attributes: {
            firstName: 'Eve',
            addresses: [{ street: '5 Side St', city: 'Bandung' }],
          },
          relationships: {
            'addresses.0.author': { links: { self: './ada' } },
          },
          meta: {
            adoptsFrom: { module: '../person', name: 'Person' },
            fields: {
              addresses: [
                { adoptsFrom: { module: '../person', name: 'SignedAddress' } },
              ],
            },
          },
        },
      }),
      // Larger than a tool's answer may be, though well within a card.
      'Person/big.json': person('x'.repeat(50_000)),
    },
    onRealmSetup: ({ dbAdapter, testRealm, testRealmPath }) => {
      db = dbAdapter;
      realm = testRealm;
      realmPath = testRealmPath;
    },
  });

  hooks.beforeEach(async function () {
    await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(REALM),
      `, 'source', 'test/update-cards', 'test-owner') ON CONFLICT (url) DO NOTHING`,
    ]);
    realmAccess = inProcessRealmAccess(
      inProcessHostFor(db, SERVER, async (url) =>
        String(url).startsWith(realm.url) ? realm : undefined,
      ),
    );
  });

  hooks.afterEach(function () {
    realm.__testOnlySetBeforeBatchLock(undefined);
  });

  // `boxel_update_cards` as `/mcp` runs it.
  async function update(updates: Record<string, unknown>[], caller = CALLER) {
    let result = await updateCardsTool.call(
      { workspace: REALM, updates },
      caller,
      {},
      {
        realmAccess,
        limits: DEFAULT_LIMITS,
        docs: NO_DOCS,
        deadline: Infinity,
      },
    );
    return {
      isError: result.isError,
      answer: result.structuredContent as Record<string, any>,
    };
  }

  // `boxel_read_card` as `/mcp` runs it.
  async function readCard(path: string) {
    let result = await readCardTool.call(
      { url: `${REALM}${path}` },
      CALLER,
      {},
      {
        realmAccess,
        limits: DEFAULT_LIMITS,
        docs: NO_DOCS,
        deadline: Infinity,
      },
    );
    return result.structuredContent as Record<string, any>;
  }

  // The card's stored file, read from disk, and its version, as a read
  // reports it.
  async function stored(
    path: string,
  ): Promise<{ version: string; data: Record<string, any> }> {
    let file = await realmAccess.readFile(
      { url: `${REALM}${path}.json` },
      CALLER,
    );
    if (isRealmRefusal(file)) {
      throw new Error(`reading ${path}: ${JSON.stringify(file)}`);
    }
    let content = readFileSync(join(realmPath, `${path}.json`), 'utf8');
    return {
      version: (file as SourceFile).version!,
      data: JSON.parse(content).data,
    };
  }

  test('merges named fields, sets and clears links, and answers each card’s new version', async function (assert) {
    let ada = await stored('Person/ada');
    let bo = await stored('Person/bo');
    let { isError, answer } = await update([
      {
        path: 'Person/ada',
        attributes: {
          firstName: 'Ada L',
          address: { city: 'Paris' },
          nicknames: ['Countess'],
        },
        relationships: { bestFriend: { links: { self: `${REALM}Person/cy` } } },
        contentVersion: ada.version,
      },
      {
        path: 'Person/bo.json',
        relationships: { bestFriend: null },
        contentVersion: bo.version,
      },
    ]);
    assert.strictEqual(isError, undefined, JSON.stringify(answer));
    assert.strictEqual(answer.checks, 'ok', JSON.stringify(answer));
    assert.strictEqual(answer.next, CHECK_NEXT.ok);

    let adaAfter = await stored('Person/ada');
    let boAfter = await stored('Person/bo');
    assert.deepEqual(answer.saved, [
      { path: 'Person/ada', contentVersion: adaAfter.version },
      { path: 'Person/bo', contentVersion: boAfter.version },
    ]);
    assert.strictEqual(adaAfter.data.attributes.firstName, 'Ada L');
    assert.deepEqual(
      adaAfter.data.attributes.address,
      { street: '1 Main St', city: 'Paris' },
      'a nested object merges into what the card holds',
    );
    assert.deepEqual(
      adaAfter.data.attributes.nicknames,
      ['Countess'],
      'an array replaces the card’s whole array',
    );
    assert.strictEqual(
      new URL(
        adaAfter.data.relationships.bestFriend.links.self,
        `${REALM}Person/ada`,
      ).href,
      `${REALM}Person/cy`,
      'a link is set',
    );
    assert.strictEqual(
      boAfter.data.relationships.bestFriend.links.self,
      null,
      'a link is cleared with null',
    );
    assert.strictEqual(
      boAfter.data.attributes.firstName,
      'Bo',
      'a field the update doesn’t name is left alone',
    );
  });

  test('names the fields its patch sent that the type doesn’t declare, and not those the card already held', async function (assert) {
    let declared = await update([
      {
        path: 'Person/dee',
        attributes: { firstName: 'Deidre' },
        contentVersion: (await stored('Person/dee')).version,
      },
    ]);
    assert.strictEqual(declared.isError, undefined, JSON.stringify(declared));
    assert.deepEqual(
      declared.answer.saved,
      [
        {
          path: 'Person/dee',
          contentVersion: (await stored('Person/dee')).version,
        },
      ],
      'a field the card held but its type doesn’t declare is not named',
    );
    assert.notOk(
      declared.answer.next.includes(DROPPED_NEXT),
      declared.answer.next,
    );

    let { isError, answer } = await update([
      {
        path: 'Person/dee',
        attributes: {
          firstNam: 'Dee',
          address: { stret: '2 Side St' },
          addresses: [{ stret: '3 Side St' }, { stret: '4 Side St' }],
        },
        relationships: {
          bestFrend: { links: { self: `${REALM}Person/cy` } },
          'addresses.0.athor': { links: { self: `${REALM}Person/cy` } },
          'addresses.1.athor': { links: { self: `${REALM}Person/cy` } },
        },
        contentVersion: (await stored('Person/dee')).version,
      },
    ]);
    assert.strictEqual(isError, undefined, JSON.stringify(answer));
    let [saved] = answer.saved;
    assert.deepEqual([...saved.droppedAttributes].sort(), [
      'address.stret',
      'addresses.stret',
      'firstNam',
    ]);
    assert.deepEqual(
      [...saved.droppedRelationships].sort(),
      ['addresses.athor', 'bestFrend'],
      'a link misspelled in every list item is named once',
    );
    assert.ok(answer.next.endsWith(` ${DROPPED_NEXT}`), answer.next);
    let after = await stored('Person/dee');
    assert.strictEqual(after.data.attributes.firstNam, undefined);
    assert.strictEqual(after.data.attributes.address.stret, undefined);
    assert.strictEqual(after.data.relationships.bestFrend, undefined);

    let unwalkable = await update([
      {
        path: 'Person/dee',
        attributes: { 'address.city': 'Jakarta', address: '2 Side St' },
        contentVersion: after.version,
      },
    ]);
    assert.strictEqual(
      unwalkable.isError,
      undefined,
      JSON.stringify(unwalkable.answer),
    );
    assert.deepEqual(
      [...unwalkable.answer.saved[0].droppedAttributes].sort(),
      ['address', 'address.city'],
      'a dotted key is named as sent, and a compound field sent as text is named once',
    );

    let many = await update([
      {
        path: 'Person/dee',
        attributes: Object.fromEntries(
          Array.from({ length: 101 }, (_, i) => [`typo${i}`, 'x']),
        ),
        contentVersion: (await stored('Person/dee')).version,
      },
    ]);
    assert.strictEqual(many.isError, undefined, JSON.stringify(many.answer));
    assert.strictEqual(many.answer.saved[0].droppedAttributes.length, 100);
    assert.true(
      many.answer.saved[0].droppedFieldsTruncated,
      'an answer that names fewer dropped fields than were dropped says so',
    );
  });

  test('keeps a link a list item’s own subtype declares, though it is the card’s only link', async function (assert) {
    let { isError, answer } = await update([
      {
        path: 'Person/eve',
        attributes: { firstName: 'Evelyn' },
        contentVersion: (await stored('Person/eve')).version,
      },
    ]);
    assert.strictEqual(isError, undefined, JSON.stringify(answer));
    assert.deepEqual(Object.keys(answer.saved[0]).sort(), [
      'contentVersion',
      'path',
    ]);
    let after = await stored('Person/eve');
    assert.strictEqual(after.data.attributes.firstName, 'Evelyn');
    assert.deepEqual(after.data.relationships, {
      'addresses.0.author': { links: { self: './ada' } },
    });
  });

  test('updates a card from the version `boxel_read_card` gave', async function (assert) {
    let read = await readCard('Person/cy');
    assert.strictEqual(typeof read.contentVersion, 'string');
    let { isError, answer } = await update([
      {
        path: 'Person/cy',
        attributes: { firstName: 'Cyrus' },
        contentVersion: read.contentVersion,
      },
    ]);
    assert.strictEqual(isError, undefined, JSON.stringify(answer));
    assert.strictEqual(
      (await stored('Person/cy')).data.attributes.firstName,
      'Cyrus',
    );
  });

  test('a list of links is replaced whole by its numbered keys, and cleared with null', async function (assert) {
    let friendsOf = (data: Record<string, any>) =>
      Object.entries(data.relationships ?? {})
        .filter(([field]) => field.startsWith('friends.'))
        .map(([, link]: [string, any]) =>
          link.links.self === null
            ? null
            : new URL(link.links.self, `${REALM}Person/cy`).href,
        );
    let set = await update([
      {
        path: 'Person/cy',
        relationships: {
          'friends.0': { links: { self: `${REALM}Person/ada` } },
          'friends.1': { links: { self: `${REALM}Person/bo` } },
        },
        contentVersion: (await stored('Person/cy')).version,
      },
    ]);
    assert.strictEqual(set.isError, undefined, JSON.stringify(set.answer));
    assert.deepEqual(friendsOf((await stored('Person/cy')).data), [
      `${REALM}Person/ada`,
      `${REALM}Person/bo`,
    ]);

    let shortened = await update([
      {
        path: 'Person/cy',
        relationships: {
          'friends.0': { links: { self: `${REALM}Person/bo` } },
        },
        contentVersion: set.answer.saved[0].contentVersion,
      },
    ]);
    assert.strictEqual(
      shortened.isError,
      undefined,
      JSON.stringify(shortened.answer),
    );
    assert.deepEqual(
      friendsOf((await stored('Person/cy')).data),
      [`${REALM}Person/bo`],
      'the numbered keys replace the whole list',
    );

    let cleared = await update([
      {
        path: 'Person/cy',
        relationships: { friends: null },
        contentVersion: shortened.answer.saved[0].contentVersion,
      },
    ]);
    assert.strictEqual(
      cleared.isError,
      undefined,
      JSON.stringify(cleared.answer),
    );
    assert.deepEqual(
      friendsOf((await stored('Person/cy')).data).filter(Boolean),
      [],
      'null clears the list',
    );
  });

  test('a card larger than a tool’s answer may be is updated', async function (assert) {
    // The card is too large for a tool's answer, so the version is the
    // realm's own read's.
    let read = await realmAccess.runOperations(
      {
        realm: REALM,
        mode: 'read',
        body: {
          'boxel:operations': [
            { op: 'invoke', 'boxel:name': 'read', href: `${REALM}Person/big` },
          ],
        },
        writeId: uuidv4(),
      },
      CALLER,
    );
    if (isRealmRefusal(read)) {
      throw new Error(JSON.stringify(read));
    }
    let version = (read['atomic:results'][0] as any).data.meta.version;
    let { isError, answer } = await update([
      {
        path: 'Person/big',
        attributes: { address: { city: 'Medan' } },
        contentVersion: version,
      },
    ]);
    assert.strictEqual(isError, undefined, JSON.stringify(answer));
    let after = await stored('Person/big');
    assert.strictEqual(after.data.attributes.address.city, 'Medan');
    assert.strictEqual(after.data.attributes.firstName.length, 50_000);
  });

  test('a caller the realm admits only through a policy that grants update can update', async function (assert) {
    let ada = await stored('Person/ada');
    let { isError, answer } = await update(
      [
        {
          path: 'Person/ada',
          attributes: { firstName: 'Ada by policy' },
          contentVersion: ada.version,
        },
      ],
      callerOf(STRANGER, ['boxel:read', 'boxel:write']),
    );
    assert.strictEqual(isError, undefined, JSON.stringify(answer));
    assert.strictEqual(
      (await stored('Person/ada')).data.attributes.firstName,
      'Ada by policy',
    );
  });

  // Two models that read the same version of a card, each sending its own
  // update, the second overtaking the first at the realm's write lock.
  async function overtaken(
    first: Record<string, unknown>,
    second: Record<string, unknown>,
  ) {
    let { version } = await stored('Person/ada');
    let overtaking: Promise<{ isError?: boolean; answer: any }> | undefined;
    realm.__testOnlySetBeforeBatchLock(async () => {
      realm.__testOnlySetBeforeBatchLock(undefined);
      overtaking = update([
        { path: 'Person/ada', attributes: second, contentVersion: version },
      ]);
      await overtaking;
    });
    let overtakenAnswer = await update([
      { path: 'Person/ada', attributes: first, contentVersion: version },
    ]);
    return { version, landed: await overtaking!, refused: overtakenAnswer };
  }

  test('two updates of one field from the same version: one lands, and the other is refused naming the version the card moved to', async function (assert) {
    let { version, landed, refused } = await overtaken(
      { firstName: 'From the first' },
      { firstName: 'From the second' },
    );
    assert.strictEqual(landed.isError, undefined, JSON.stringify(landed));
    assert.true(refused.isError, JSON.stringify(refused));
    let after = await stored('Person/ada');
    assert.notStrictEqual(after.version, version);
    assert.deepEqual(refused.answer.stale, [
      {
        path: 'Person/ada',
        url: `${REALM}Person/ada`,
        contentVersion: after.version,
      },
    ]);
    assert.strictEqual(refused.answer.refused, 'version-conflict');
    assert.strictEqual(refused.answer.next, STALE_NEXT);
    assert.strictEqual(
      after.data.attributes.firstName,
      'From the second',
      'the overtaken update wrote nothing',
    );
  });

  test('two updates replacing one array from the same version: one lands, and the other is refused', async function (assert) {
    let { landed, refused } = await overtaken(
      { nicknames: ['First'] },
      { nicknames: ['Second', 'Third'] },
    );
    assert.strictEqual(landed.isError, undefined, JSON.stringify(landed));
    assert.strictEqual(refused.answer.refused, 'version-conflict');
    let after = await stored('Person/ada');
    assert.deepEqual(refused.answer.stale, [
      {
        path: 'Person/ada',
        url: `${REALM}Person/ada`,
        contentVersion: after.version,
      },
    ]);
    assert.deepEqual(after.data.attributes.nicknames, ['Second', 'Third']);
  });

  test('one stale card among several writes nothing, and only it is named', async function (assert) {
    let ada = await stored('Person/ada');
    let bo = await stored('Person/bo');
    let cy = await stored('Person/cy');
    await realm.write('Person/bo.json', person('Bo moved'));
    let boMoved = await stored('Person/bo');

    let { isError, answer } = await update([
      {
        path: 'Person/ada',
        attributes: { firstName: 'Ada 2' },
        contentVersion: ada.version,
      },
      {
        path: 'Person/bo',
        attributes: { firstName: 'Bo 2' },
        contentVersion: bo.version,
      },
      {
        path: 'Person/cy',
        attributes: { firstName: 'Cy 2' },
        contentVersion: cy.version,
      },
    ]);
    assert.true(isError, JSON.stringify(answer));
    assert.strictEqual(answer.refused, 'version-conflict');
    assert.deepEqual(answer.stale, [
      {
        path: 'Person/bo',
        url: `${REALM}Person/bo`,
        contentVersion: boMoved.version,
      },
    ]);
    assert.strictEqual(answer.saved, undefined, 'it claims nothing was saved');
    assert.strictEqual((await stored('Person/ada')).version, ada.version);
    assert.strictEqual((await stored('Person/cy')).version, cy.version);
    assert.strictEqual(
      (await stored('Person/bo')).data.attributes.firstName,
      'Bo moved',
    );
  });

  test('a retry of an update that landed is refused, and changes nothing more', async function (assert) {
    let { version } = await stored('Person/cy');
    let call = [
      {
        path: 'Person/cy',
        attributes: { firstName: 'Cy once' },
        contentVersion: version,
      },
    ];
    let first = await update(call);
    assert.strictEqual(first.isError, undefined, JSON.stringify(first.answer));
    let landed = await stored('Person/cy');

    let retry = await update(call);
    assert.true(retry.isError, JSON.stringify(retry.answer));
    assert.strictEqual(retry.answer.refused, 'version-conflict');
    assert.deepEqual(retry.answer.stale, [
      {
        path: 'Person/cy',
        url: `${REALM}Person/cy`,
        contentVersion: landed.version,
      },
    ]);
    assert.true(
      /earlier attempt may have landed/.test(retry.answer.next),
      retry.answer.next,
    );
    assert.strictEqual((await stored('Person/cy')).version, landed.version);
  });
});
