import QUnit from 'qunit';
const { module, test } = QUnit;
import supertest from 'supertest';
import jwt from 'jsonwebtoken';
import type { Test, SuperTest } from 'supertest';
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import {
  SupportedMimeType,
  revokeUserSessions,
} from '@cardstack/runtime-common';
import type {
  QueuePublisher,
  QueueRunner,
  Realm,
  RealmPermissions,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  closeServer,
  createJWT,
  createVirtualNetwork,
  matrixURL,
  realmConfigCardJSON,
  realmSecretSeed,
  runTestRealmServerWithRealms,
  setupDB,
} from './helpers/index.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';

// A card read assembles the cards it links to, and the cards its query fields
// find, into `included`. Where one of those lives in another realm, the reader
// receives it only when they may read that realm themselves.
//
// Two private realms with one owner. The writer and the reader may read the
// Notes realm and not the Vault realm, which holds a card nobody but the owner
// may read. A Notes card links to it, and a Notes card's query field finds it.
//
// The Lobby realm anyone may read links to the same card. Two more users may
// read the vault, one of whose sessions were revoked after their token was
// minted.

const NOTES = 'http://127.0.0.1:4444/notes/';
const VAULT = 'http://127.0.0.1:4444/vault/';
const LOBBY = 'http://127.0.0.1:4444/lobby/';
const OWNER = '@owner:localhost';
const WRITER = '@writer:localhost';
const READER = '@reader:localhost';
const VAULT_READER = '@vault-reader:localhost';
const REVOKED = '@revoked-vault-reader:localhost';
const SECRET = `${VAULT}secrets/one`;
const MARKER = 'vault-only-marker-7f3a';

const SECRET_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Secret extends CardDef {
    @field note = contains(StringField);
  }
`;

const HOLDER_MODULE = `
  import { field, linksTo, CardDef } from "@cardstack/base/card-api";
  import { Secret } from "${VAULT}secret";
  export class Holder extends CardDef {
    @field secret = linksTo(() => Secret);
  }
`;

const FINDER_MODULE = `
  import { field, linksToMany, CardDef } from "@cardstack/base/card-api";
  import { Secret } from "${VAULT}secret";
  export class Finder extends CardDef {
    @field secrets = linksToMany(() => Secret, {
      query: { realm: "${VAULT}" },
    });
  }
`;

function instance(module: string, name: string, relationships?: object) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: {},
      ...(relationships ? { relationships } : {}),
      meta: { adoptsFrom: { module, name } },
    },
  });
}

type Caller = 'owner' | 'writer' | 'reader';

const USERS: Record<Caller, string> = {
  owner: OWNER,
  writer: WRITER,
  reader: READER,
};

const NOTES_PERMISSIONS: RealmPermissions = {
  [OWNER]: ['read', 'write', 'realm-owner'],
  [WRITER]: ['read', 'write'],
  [READER]: ['read'],
};

module(basename(import.meta.filename), function (hooks) {
  let notes: Realm;
  let vault: Realm;
  let lobby: Realm;
  let db: PgAdapter;
  let request: SuperTest<Test>;
  let server: Server;

  async function start({
    dbAdapter,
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
      realms: [
        {
          realmURL: new URL(VAULT),
          fileSystem: {
            'realm.json': realmConfigCardJSON({ name: 'Vault' }),
            'secret.gts': SECRET_MODULE,
            'secrets/one.json': JSON.stringify({
              data: {
                type: 'card',
                attributes: { note: MARKER },
                meta: { adoptsFrom: { module: '../secret', name: 'Secret' } },
              },
            }),
          },
          permissions: {
            [OWNER]: ['read', 'write', 'realm-owner'],
            [VAULT_READER]: ['read'],
            [REVOKED]: ['read'],
          },
        },
        {
          realmURL: new URL(LOBBY),
          fileSystem: {
            'realm.json': realmConfigCardJSON({ name: 'Lobby' }),
            'holder.gts': HOLDER_MODULE,
            'holders/one.json': instance('../holder', 'Holder', {
              secret: { links: { self: SECRET } },
            }),
          },
          permissions: {
            '*': ['read'],
            [OWNER]: ['read', 'write', 'realm-owner'],
          },
        },
        {
          realmURL: new URL(NOTES),
          fileSystem: {
            'realm.json': realmConfigCardJSON({ name: 'Notes' }),
            'holder.gts': HOLDER_MODULE,
            'finder.gts': FINDER_MODULE,
            'holders/one.json': instance('../holder', 'Holder', {
              secret: { links: { self: SECRET } },
            }),
            'finders/one.json': instance('../finder', 'Finder'),
          },
          permissions: NOTES_PERMISSIONS,
        },
      ],
      dbAdapter,
      publisher,
      runner,
      matrixURL,
    });
    server = result.testRealmHttpServer;
    request = supertest(server);
    notes = result.realms.find((realm) => realm.url === NOTES)!;
    vault = result.realms.find((realm) => realm.url === VAULT)!;
    lobby = result.realms.find((realm) => realm.url === LOBBY)!;
    db = dbAdapter;
  }

  // One server for the whole module, since every test only reads. Booting it
  // indexes both realms, which runs inside the first test's budget.
  hooks.before(function (assert) {
    assert.timeout(300_000);
  });

  setupDB(hooks, {
    before: async (dbAdapter, publisher, runner) => {
      await start({ dbAdapter, publisher, runner });
    },
    after: async () => {
      for (let realm of [notes, vault, lobby]) {
        realm?.unsubscribe();
      }
      if (server) {
        await closeServer(server);
      }
      resetCatalogRealms();
    },
  });

  function bearer(caller: Caller) {
    let permissions = NOTES_PERMISSIONS[USERS[caller]];
    return `Bearer ${createJWT(notes, USERS[caller], permissions)}`;
  }

  async function readCard(caller: Caller, path: string) {
    return await request
      .get(new URL(`${NOTES}${path}`).pathname)
      .set('Accept', SupportedMimeType.CardJson)
      .set('Authorization', bearer(caller));
  }

  async function federatedSearch(
    caller: Caller,
    type: string,
    name: string,
    page?: { size: number; number: number },
  ) {
    return await request
      .post('/_federated-search')
      .set('Accept', SupportedMimeType.CardJson)
      .set('Content-Type', 'application/json')
      .set('X-HTTP-Method-Override', 'QUERY')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: USERS[caller], sessionRoom: `session-room-${caller}` },
          realmSecretSeed,
        )}`,
      )
      .send({
        filter: { 'item.on': { module: `${NOTES}${type}`, name } },
        realms: [NOTES],
        fields: { entry: ['item'] },
        ...(page ? { page } : {}),
      });
  }

  async function search(caller: Caller, type: string, name: string) {
    return await request
      .post(`${new URL(NOTES).pathname}_search`)
      .set('Accept', SupportedMimeType.CardJson)
      .set('Content-Type', 'application/json')
      .set('X-HTTP-Method-Override', 'QUERY')
      .set('Authorization', bearer(caller))
      .send({
        filter: { 'item.on': { module: `${NOTES}${type}`, name } },
        realms: [NOTES],
        fields: { entry: ['item'] },
      });
  }

  function vaultResources(body: {
    included?: { id?: string; attributes?: Record<string, unknown> }[];
  }) {
    return (body.included ?? []).filter((resource) =>
      new URL(resource.id ?? '', NOTES).href.startsWith(VAULT),
    );
  }

  test('the premise: only the owner may read the vault card directly', async function (assert) {
    for (let caller of ['writer', 'reader'] as Caller[]) {
      let response = await request
        .get(new URL(SECRET).pathname)
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', `Bearer ${createJWT(vault, USERS[caller], [])}`);
      assert.notStrictEqual(response.status, 200, `${caller}: refused`);
    }
    let response = await request
      .get(new URL(SECRET).pathname)
      .set('Accept', SupportedMimeType.CardJson)
      .set(
        'Authorization',
        `Bearer ${createJWT(vault, OWNER, ['read', 'write', 'realm-owner'])}`,
      );
    assert.strictEqual(response.status, 200, 'owner: read');
  });

  test('a link into the vault still names its card to someone who may not read it', async function (assert) {
    for (let caller of ['writer', 'reader'] as Caller[]) {
      let response = await readCard(caller, 'holders/one');
      assert.deepEqual(
        response.body.data.relationships.secret.data,
        { type: 'card', id: SECRET },
        `${caller}: the link is there, not loaded`,
      );
    }
  });

  test('a query field over the vault finds nothing for someone who may not read it', async function (assert) {
    for (let caller of ['writer', 'reader'] as Caller[]) {
      let response = await readCard(caller, 'finders/one');
      assert.deepEqual(
        response.body.data.relationships.secrets.data,
        [],
        `${caller}: no match`,
      );
    }
  });

  for (let path of ['holders/one', 'finders/one']) {
    test(`a card read of ${path} carries the vault card only to a reader of the vault`, async function (assert) {
      for (let caller of ['writer', 'reader'] as Caller[]) {
        let response = await readCard(caller, path);
        assert.strictEqual(
          response.status,
          200,
          `${caller}: the card itself is still served: ${response.text}`,
        );
        assert.deepEqual(
          vaultResources(response.body),
          [],
          `${caller}: no vault card in included`,
        );
        assert.false(
          response.text.includes(MARKER),
          `${caller}: nothing of the vault card in the response`,
        );
      }
      let response = await readCard('owner', path);
      assert.strictEqual(response.status, 200, `owner: ${response.text}`);
      let vaultCards = vaultResources(response.body);
      assert.deepEqual(
        vaultCards.map((resource) => resource.attributes?.note),
        [MARKER],
        'owner: the vault card is in included',
      );
    });
  }

  for (let [type, name] of [
    ['holder', 'Holder'],
    ['finder', 'Finder'],
  ]) {
    test(`a search for ${name} carries the vault card only to a reader of the vault`, async function (assert) {
      for (let caller of ['writer', 'reader'] as Caller[]) {
        let response = await search(caller, type, name);
        assert.strictEqual(response.status, 200, `${caller}: ${response.text}`);
        assert.strictEqual(
          response.body.data.length,
          1,
          `${caller}: the notes card is found`,
        );
        assert.deepEqual(
          vaultResources(response.body),
          [],
          `${caller}: no vault card in included`,
        );
        assert.false(
          response.text.includes(MARKER),
          `${caller}: nothing of the vault card in the response`,
        );
      }
      let response = await search('owner', type, name);
      assert.strictEqual(response.status, 200, `owner: ${response.text}`);
      assert.deepEqual(
        vaultResources(response.body).map(
          (resource) => resource.attributes?.note,
        ),
        [MARKER],
        'owner: the vault card is in included',
      );
    });
  }

  for (let [type, name] of [
    ['holder', 'Holder'],
    ['finder', 'Finder'],
  ]) {
    test(`a federated search for ${name} carries the vault card only to a reader of the vault`, async function (assert) {
      // The owner first, so a body computed for them is there to be handed
      // to the others if the cache shared it.
      let response = await federatedSearch('owner', type, name);
      assert.strictEqual(response.status, 200, `owner: ${response.text}`);
      assert.deepEqual(
        vaultResources(response.body).map(
          (resource) => resource.attributes?.note,
        ),
        [MARKER],
        'owner: the vault card is in included',
      );
      for (let caller of ['writer', 'reader'] as Caller[]) {
        let response = await federatedSearch(caller, type, name);
        assert.strictEqual(response.status, 200, `${caller}: ${response.text}`);
        assert.strictEqual(
          response.body.data.length,
          1,
          `${caller}: the notes card is found`,
        );
        assert.false(
          response.text.includes(MARKER),
          `${caller}: nothing of the vault card in the response`,
        );
      }
      let again = await federatedSearch('owner', type, name);
      assert.true(
        again.text.includes(MARKER),
        'owner: still served the vault card after the others',
      );
    });
  }

  // Requests that arrive together share one computation in the card document
  // cache and in the live search cache, so these are sent at once: each
  // caller must still get only what they may read, whichever of them
  // computed.
  test('a card read made at the same moment as the owner’s gets its own document', async function (assert) {
    let [owner, reader] = await Promise.all([
      readCard('owner', 'finders/one'),
      readCard('reader', 'finders/one'),
    ]);
    assert.true(owner.text.includes(MARKER), 'owner: the vault card is there');
    assert.false(reader.text.includes(MARKER), 'reader: it is not');
  });

  test('a federated search made at the same moment as the owner’s gets its own body', async function (assert) {
    // A page no other test asks for, so the live cache meets this query for
    // the first time with both requests in flight.
    let page = { size: 7, number: 0 };
    let [owner, writer, reader] = await Promise.all([
      federatedSearch('owner', 'finder', 'Finder', page),
      federatedSearch('writer', 'finder', 'Finder', page),
      federatedSearch('reader', 'finder', 'Finder', page),
    ]);
    assert.true(owner.text.includes(MARKER), 'owner: the vault card is there');
    assert.false(writer.text.includes(MARKER), 'writer: it is not');
    assert.false(reader.text.includes(MARKER), 'reader: it is not');
  });

  test('a reader who sends back the owner’s validator is sent their own body', async function (assert) {
    let owner = await readCard('owner', 'finders/one');
    assert.true(owner.text.includes(MARKER), 'owner: the vault card is there');
    let ownerEtag = owner.headers['etag'];
    assert.ok(ownerEtag, 'the owner was sent a validator');

    let again = await request
      .get(new URL(`${NOTES}finders/one`).pathname)
      .set('Accept', SupportedMimeType.CardJson)
      .set('Authorization', bearer('owner'))
      .set('If-None-Match', ownerEtag);
    assert.strictEqual(again.status, 304, 'owner: their own validator holds');

    let reader = await request
      .get(new URL(`${NOTES}finders/one`).pathname)
      .set('Accept', SupportedMimeType.CardJson)
      .set('Authorization', bearer('reader'))
      .set('If-None-Match', ownerEtag);
    assert.strictEqual(reader.status, 200, 'reader: not a 304');
    assert.false(reader.text.includes(MARKER), 'reader: no vault card');
    assert.notStrictEqual(
      reader.headers['etag'],
      ownerEtag,
      'reader: a validator of their own',
    );
  });

  // On a realm anyone may read, the realm takes a session without checking
  // it, so another realm is read as its user only once those checks pass.
  test('a public card carries the vault card to a vault reader, and not on a revoked session', async function (assert) {
    // Issued a minute ago, so a revocation made now covers it.
    function lobbySession(user: string) {
      let iat = Math.floor(Date.now() / 1000) - 60;
      return jwt.sign(
        {
          user,
          realm: LOBBY,
          permissions: [],
          sessionRoom: `session-room-${user}`,
          realmServerURL: lobby.realmServerURL,
          iat,
          exp: iat + 900,
        },
        realmSecretSeed,
      );
    }
    async function readLobby(authorization?: string) {
      let pending = request
        .get(new URL(`${LOBBY}holders/one`).pathname)
        .set('Accept', SupportedMimeType.CardJson);
      return await (authorization
        ? pending.set('Authorization', `Bearer ${authorization}`)
        : pending);
    }

    let vaultReader = await readLobby(lobbySession(VAULT_READER));
    assert.strictEqual(vaultReader.status, 200);
    assert.true(
      vaultReader.text.includes(MARKER),
      'a vault reader: the vault card is there',
    );

    let anonymous = await readLobby();
    assert.strictEqual(anonymous.status, 200);
    assert.false(anonymous.text.includes(MARKER), 'no one: it is not');

    let revokedSession = lobbySession(REVOKED);
    await revokeUserSessions(db, REVOKED);
    let revoked = await readLobby(revokedSession);
    assert.strictEqual(revoked.status, 200, 'the public card is still served');
    assert.false(
      revoked.text.includes(MARKER),
      'a revoked session: the vault card is not there',
    );
  });
});
