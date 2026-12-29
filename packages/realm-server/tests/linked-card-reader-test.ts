import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { PgAdapter } from '@cardstack/postgres';
import { computeContentHash, VirtualNetwork } from '@cardstack/runtime-common';
import {
  withLinkedCardSnapshot,
  type LinkCheck,
  type LinkedCardSnapshot,
} from '@cardstack/runtime-common/index-runner/linked-card-reader';
import { setupDB } from './helpers/index.ts';

const REALM = 'http://127.0.0.1:4444/indexing/';
const PUBLIC_REALM = 'http://127.0.0.1:4444/public/';
const SHARED_REALM = 'http://127.0.0.1:4444/shared/';
const PRIVATE_REALM = 'http://127.0.0.1:4444/private/';
const ARCHIVED_REALM = 'http://127.0.0.1:4444/archived/';
const NESTED_REALM = `${REALM}nested/`;
const USERS_REALM = 'http://127.0.0.1:4444/users-only/';
const POLICY_REALM = 'http://127.0.0.1:4444/policy/';
const PRIVATE_ARCHIVED_REALM = 'http://127.0.0.1:4444/private-archived/';
// The base realm: registered under an alias, served at another URL, and
// reached by a prefix too.
const ALIASED_REALM = 'https://cardstack.com/base/';
const ALIASED_SERVED = 'http://127.0.0.1:4444/base/';
const OTHER_SERVER = 'http://elsewhere.example/realm/';
const REALM_USER = '@realm/indexing_1:localhost';
const PERSON_TYPE = `${REALM}person/Person`;
const BROKEN = { message: 'broken', status: 500, additionalErrors: null };

function cardFile(name: string) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { name },
      meta: { adoptsFrom: { module: './person', name: 'Person' } },
    },
  });
}

module(basename(import.meta.filename), function () {
  module('withLinkedCardSnapshot', function (hooks) {
    let dbAdapter: PgAdapter;
    // What each file URL serves, as a realm server would answer a
    // card+source GET from the indexing realm.
    // `hang` never answers, until the request is aborted.
    let files: Map<string, { status: number; body?: string; hang?: true }>;
    let fetched: string[];

    let fetch: typeof globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      let url = String(input);
      fetched.push(url);
      let file = files.get(url) ?? { status: 404 };
      if (file.hang) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(init.signal?.reason),
          );
        });
      }
      return new Response(file.body ?? null, { status: file.status });
    }) as typeof globalThis.fetch;

    async function grant(realmURL: string, username: string, read: boolean) {
      await dbAdapter.execute(
        `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner) VALUES ($1, $2, $3, false, false)`,
        { bind: [realmURL, username, read] },
      );
    }

    // A committed instance row for the card at `cardURL`, built from
    // `content`, and the file serving those bytes.
    async function indexCard(
      realmURL: string,
      cardURL: string,
      content: string,
      opts: {
        error?: boolean;
        generation?: number;
        indexedAt?: number;
        deleted?: boolean;
      } = {},
    ) {
      await dbAdapter.execute(
        `INSERT INTO boxel_index (url, file_alias, type, generation, realm_url, types, source_content_hash, has_error, error_doc, indexed_at, is_deleted)
         VALUES ($1, $2, 'instance', $8, $3, $4::jsonb, $5, $6, $7::jsonb, $9, $10)`,
        {
          bind: [
            `${cardURL}.json`,
            cardURL,
            realmURL,
            JSON.stringify([PERSON_TYPE]),
            computeContentHash(content),
            Boolean(opts.error),
            opts.error ? JSON.stringify(BROKEN) : null,
            opts.generation ?? 1,
            opts.indexedAt ?? null,
            Boolean(opts.deleted),
          ],
        },
      );
      files.set(`${cardURL}.json`, { status: 200, body: content });
    }

    // The ledger row of the commit that took `generation` in `realmURL`.
    async function recordCommit(
      realmURL: string,
      generation: number,
      committedAt: number,
    ) {
      await dbAdapter.execute(
        `INSERT INTO realm_index_commits (realm_url, generation, base_generation, pass_id, committed_at) VALUES ($1, $2, $3, 'pass', $4)`,
        { bind: [realmURL, generation, generation - 1, committedAt] },
      );
    }

    function snapshot<T>(
      fn: (snapshot: LinkedCardSnapshot) => Promise<T>,
      opts: { fetchTimeoutMs?: number } = {},
    ) {
      let virtualNetwork = new VirtualNetwork();
      virtualNetwork.addURLMapping(
        new URL(ALIASED_REALM),
        new URL(ALIASED_SERVED),
      );
      virtualNetwork.addRealmMapping('@cardstack/base/', ALIASED_SERVED);
      return withLinkedCardSnapshot(
        {
          dbAdapter,
          virtualNetwork,
          realmURL: new URL(REALM),
          realmUserId: REALM_USER,
          fetch,
          ...opts,
        },
        fn,
      );
    }

    setupDB(hooks, {
      beforeEach: async (adapter) => {
        dbAdapter = adapter;
        files = new Map();
        fetched = [];
        await grant(REALM, REALM_USER, true);
        await grant(PUBLIC_REALM, '*', true);
        await grant(SHARED_REALM, REALM_USER, true);
        await grant(PRIVATE_REALM, '@someone:localhost', true);
        await grant(ARCHIVED_REALM, '*', true);
        await grant(NESTED_REALM, '@someone:localhost', true);
        await grant(USERS_REALM, 'users', true);
        await grant(POLICY_REALM, '@someone:localhost', true);
        await grant(PRIVATE_ARCHIVED_REALM, '@someone:localhost', true);
        // The migrations grant `*` read on the base realm, keyed by its alias.
        for (let url of [ARCHIVED_REALM, PRIVATE_ARCHIVED_REALM]) {
          await dbAdapter.execute(
            `INSERT INTO realm_metadata (url, archived_at) VALUES ($1, NOW())`,
            { bind: [url] },
          );
        }
      },
    });

    test('reads a target as its committed row and file describe it, in a read-only transaction', async function (assert) {
      let content = cardFile('Mango');
      await indexCard(REALM, `${REALM}Person/mango`, content);

      await snapshot(async ({ links }) => {
        let read = await links.read(`${REALM}Person/mango`);
        assert.deepEqual(read, {
          status: 'found',
          fileURL: `${REALM}Person/mango.json`,
          content,
          sourceContentHash: computeContentHash(content),
          types: [PERSON_TYPE],
          offSnapshot: false,
        });
        assert.deepEqual(
          await links.read(`${REALM}Person/mango.json`),
          read,
          'the id with its extension reads the same target',
        );
        assert.deepEqual(
          await links.read(`${REALM}Person/mango?format=fitted#top`),
          read,
          'so does the id with a query and a fragment',
        );
        assert.deepEqual(links.offSnapshotReads, []);
        assert.deepEqual(links.crossRealmReads, []);
      });
      await assert.rejects(
        snapshot(({ query }) => query(['DELETE FROM boxel_index'])),
        /read-only transaction/,
        'the snapshot cannot write',
      );
    });

    test("compares the file's bytes with the row's hash, so a file that starts with a byte-order mark still matches", async function (assert) {
      let content = `\uFEFF${cardFile('Mango')}`;
      await indexCard(REALM, `${REALM}Person/mango`, content);

      await snapshot(async ({ links }) => {
        assert.deepEqual(await links.read(`${REALM}Person/mango`), {
          status: 'found',
          fileURL: `${REALM}Person/mango.json`,
          content: cardFile('Mango'),
          sourceContentHash: computeContentHash(content),
          types: [PERSON_TYPE],
          offSnapshot: false,
        });
      });
    });

    test('a target whose file moved ahead of its committed row is superseded, even when the row moves after the snapshot opens', async function (assert) {
      await indexCard(REALM, `${REALM}Person/mango`, cardFile('Mango'));
      await indexCard(REALM, `${REALM}Person/van-gogh`, cardFile('Van Gogh'));
      let edited = cardFile('Vincent');

      await snapshot(async ({ links }) => {
        // The first read fixes the snapshot.
        assert.strictEqual(
          (await links.read(`${REALM}Person/mango`)).status,
          'found',
        );

        // A pass writes the file and commits its new row while the
        // snapshot is open.
        files.set(`${REALM}Person/van-gogh.json`, {
          status: 200,
          body: edited,
        });
        await dbAdapter.execute(
          `UPDATE boxel_index SET source_content_hash = $1, generation = 2 WHERE url = $2`,
          {
            bind: [computeContentHash(edited), `${REALM}Person/van-gogh.json`],
          },
        );

        assert.deepEqual(await links.read(`${REALM}Person/van-gogh`), {
          status: 'superseded',
          fileURL: `${REALM}Person/van-gogh.json`,
          fileContentHash: computeContentHash(edited),
          rowContentHash: computeContentHash(cardFile('Van Gogh')),
        });
      });

      await snapshot(async ({ links }) => {
        let read = await links.read(`${REALM}Person/van-gogh`);
        assert.strictEqual(
          read.status,
          'found',
          'a snapshot opened after the commit reads the new row',
        );
      });
    });

    test('a target with no live row, or whose file is gone, is not read as found', async function (assert) {
      await indexCard(REALM, `${REALM}Person/deleted-file`, cardFile('Gone'));
      files.delete(`${REALM}Person/deleted-file.json`);

      await snapshot(async ({ links }) => {
        assert.deepEqual(await links.read(`${REALM}Person/missing`), {
          status: 'not-found',
        });
        assert.strictEqual(
          (await links.read(`${REALM}Person/deleted-file`)).status,
          'superseded',
          'a file deleted after its row was committed moved ahead of it',
        );
      });
    });

    test('a readable archived realm answers as a broken link of kind error, as its 403 does', async function (assert) {
      await indexCard(ARCHIVED_REALM, `${ARCHIVED_REALM}Person/kept`, 'x');
      await indexCard(
        PRIVATE_ARCHIVED_REALM,
        `${PRIVATE_ARCHIVED_REALM}Person/kept`,
        'x',
      );

      await snapshot(async ({ links }) => {
        assert.deepEqual(await links.read(`${ARCHIVED_REALM}Person/kept`), {
          status: 'error',
          reason: 'archived',
        });
        assert.deepEqual(
          await links.read(`${PRIVATE_ARCHIVED_REALM}Person/kept`),
          { status: 'error', reason: 'unreadable' },
          'an unreadable archived realm reads as unreadable, not as archived',
        );
      });
      assert.deepEqual(fetched, []);
    });

    test("resolves a prefixed or served id to its realm's registered spelling, and fetches the file where it is served", async function (assert) {
      let content = cardFile('Theme');
      await indexCard(ALIASED_REALM, `${ALIASED_REALM}Theme/x`, content);
      files.delete(`${ALIASED_REALM}Theme/x.json`);
      files.set(`${ALIASED_SERVED}Theme/x.json`, {
        status: 200,
        body: content,
      });
      let expected = {
        status: 'found' as const,
        fileURL: `${ALIASED_REALM}Theme/x.json`,
        content,
        sourceContentHash: computeContentHash(content),
        types: [PERSON_TYPE],
        offSnapshot: false,
      };

      await snapshot(async ({ links }) => {
        assert.deepEqual(await links.read('@cardstack/base/Theme/x'), expected);
        assert.deepEqual(
          await links.read(`${ALIASED_SERVED}Theme/x.json`),
          expected,
          'the served URL',
        );
        assert.deepEqual(
          await links.read(`${ALIASED_REALM}Theme/x`),
          expected,
          'the registered URL',
        );
        assert.deepEqual(links.offSnapshotReads, []);
        assert.deepEqual(
          await links.read('@cardstack/unregistered/Theme/x'),
          { status: 'error', reason: 'read-failed' },
          'an id that resolves to no URL',
        );
      });
      assert.deepEqual(fetched, [`${ALIASED_SERVED}Theme/x.json`]);
    });

    test("reports each target read from the indexing realm with its row's generation and commit time", async function (assert) {
      // Its commit has been pruned from the ledger.
      await indexCard(REALM, `${REALM}Person/mango`, cardFile('Mango'), {
        indexedAt: 500,
      });
      await indexCard(REALM, `${REALM}Person/van-gogh`, cardFile('Van Gogh'), {
        generation: 3,
        indexedAt: 1_000,
      });
      await recordCommit(REALM, 3, 2_000);
      await indexCard(REALM, `${REALM}Person/gone`, cardFile('Gone'), {
        generation: 4,
        deleted: true,
      });
      await recordCommit(REALM, 4, 3_000);
      await indexCard(PUBLIC_REALM, `${PUBLIC_REALM}Person/1`, cardFile('P'));

      await snapshot(async ({ links }) => {
        await links.read(`${REALM}Person/van-gogh`);
        await links.read(`${REALM}Person/mango`);
        await links.read(`${REALM}Person/gone`);
        await links.read(`${REALM}Person/never`);
        await links.read(`${PUBLIC_REALM}Person/1`);
        assert.deepEqual(links.sameRealmReads, [
          { id: `${REALM}Person/van-gogh`, generation: 3, writtenAt: 2_000 },
          { id: `${REALM}Person/mango`, generation: 1, writtenAt: 500 },
          { id: `${REALM}Person/gone`, generation: 4, writtenAt: 3_000 },
          { id: `${REALM}Person/never`, generation: null, writtenAt: null },
        ]);
        assert.deepEqual(
          links.crossRealmReads.map(({ id }) => id),
          [`${PUBLIC_REALM}Person/1`],
          'a target in another realm is listed there instead',
        );
      });
    });

    test('an error row is a broken link, read without fetching the file', async function (assert) {
      await indexCard(REALM, `${REALM}Person/broken`, cardFile('Broken'), {
        error: true,
      });

      await snapshot(async ({ links }) => {
        assert.deepEqual(await links.read(`${REALM}Person/broken`), {
          status: 'error',
          reason: 'error-row',
          error: BROKEN,
        });
      });
      assert.deepEqual(fetched, []);
    });

    test('says whether a link is broken from the committed row alone, and records no read', async function (assert) {
      await indexCard(REALM, `${REALM}Person/mango`, cardFile('Mango'));
      await indexCard(REALM, `${REALM}Person/bad`, cardFile('Bad'), {
        error: true,
      });
      await indexCard(REALM, `${REALM}Person/removed`, cardFile('Removed'), {
        deleted: true,
      });
      await indexCard(PUBLIC_REALM, `${PUBLIC_REALM}Person/ann`, 'x');
      await indexCard(PRIVATE_REALM, `${PRIVATE_REALM}Person/bob`, 'x');
      await indexCard(ARCHIVED_REALM, `${ARCHIVED_REALM}Person/kept`, 'x');
      files.set(`${OTHER_SERVER}Person/far.json`, { status: 200, body: 'x' });
      files.set(`${OTHER_SERVER}Person/down.json`, { status: 500 });

      await snapshot(async ({ links }) => {
        let assertStatuses = async (
          kind: 'card' | 'file',
          expected: [id: string, status: string][],
        ) => {
          let statuses = await links.linkStatuses(
            expected.map(([id]) => ({ id, kind })),
          );
          assert.deepEqual(
            expected.map(([id], i) => [id, statuses[i].status]),
            expected,
          );
        };
        await assertStatuses('card', [
          [`${REALM}Person/mango`, 'found'],
          [`${REALM}Person/mango.json`, 'found'],
          [`${REALM}Person/bad`, 'error'],
          [`${REALM}Person/removed`, 'not-found'],
          [`${REALM}Person/missing`, 'not-found'],
          [`${PUBLIC_REALM}Person/ann`, 'found'],
          [`${PRIVATE_REALM}Person/bob`, 'error'],
          [`${ARCHIVED_REALM}Person/kept`, 'error'],
          ['@cardstack/unregistered/Person/x', 'error'],
        ]);
        // The card's row isn't the row of its file.
        await assertStatuses('file', [
          [`${REALM}Person/mango.json`, 'not-found'],
        ]);
        assert.deepEqual(fetched, [], 'no file is read on this server');
        let reasons = await links.linkStatuses(
          [
            `${REALM}Person/bad`,
            `${PRIVATE_REALM}Person/bob`,
            `${ARCHIVED_REALM}Person/kept`,
            `${OTHER_SERVER}Person/down`,
          ].map((id) => ({ id, kind: 'card' as const })),
        );
        assert.deepEqual(
          reasons.map(({ reason, row, offSnapshot }) => [
            reason,
            row?.inIndexingRealm,
            offSnapshot,
          ]),
          [
            ['error-row', true, undefined],
            ['unreadable', undefined, undefined],
            ['archived', undefined, undefined],
            ['read-failed', undefined, true],
          ],
        );
        await assertStatuses('card', [
          [`${OTHER_SERVER}Person/far`, 'found'],
          [`${OTHER_SERVER}Person/gone`, 'not-found'],
          [`${OTHER_SERVER}Person/down`, 'error'],
        ]);
        assert.deepEqual(links.sameRealmReads, []);
        assert.deepEqual(links.crossRealmReads, []);
        assert.deepEqual(links.offSnapshotReads, []);
      });
    });

    test("says how new a checked link's row is", async function (assert) {
      await indexCard(REALM, `${REALM}Person/mango`, 'x', {
        generation: 4,
        indexedAt: 1000,
      });
      await recordCommit(REALM, 4, 2000);
      await indexCard(PUBLIC_REALM, `${PUBLIC_REALM}Person/ann`, 'x', {
        generation: 9,
        indexedAt: 3000,
        deleted: true,
      });
      await snapshot(async ({ links }) => {
        assert.deepEqual(
          await links.linkStatuses([
            { id: `${REALM}Person/mango`, kind: 'card' },
            { id: `${PUBLIC_REALM}Person/ann`, kind: 'card' },
            { id: `${REALM}Person/missing`, kind: 'card' },
          ]),
          [
            {
              status: 'found',
              row: { inIndexingRealm: true, generation: 4, writtenAt: 2000 },
            },
            {
              status: 'not-found',
              row: { inIndexingRealm: false, generation: 9, writtenAt: 3000 },
            },
            { status: 'not-found' },
          ],
        );
      });
    });

    test('fetches ten files at a time from other servers', async function (assert) {
      let running = 0;
      let most = 0;
      let answer = fetch;
      fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        return await answer(input, init);
      }) as typeof globalThis.fetch;
      try {
        await snapshot(async ({ links }) => {
          let ids = Array.from(
            { length: 25 },
            (_, i) => `${OTHER_SERVER}Person/${i}`,
          );
          for (let id of ids) {
            files.set(`${id}.json`, { status: 200, body: id });
          }
          let reads = await Promise.all([
            ...ids.map((id) => links.read(id)),
            ...ids.map((id) => links.readFile(`${id}.json`)),
          ]);
          assert.true(reads.every(({ status }) => status === 'found'));
          assert.strictEqual(most, 10);
        });
      } finally {
        fetch = answer;
      }
    });

    test('stops checking links to a server that gave no answer', async function (assert) {
      files.set(`${OTHER_SERVER}Person/a.json`, { status: 200, hang: true });
      files.set(`${OTHER_SERVER}Person/b.json`, { status: 200, body: 'x' });
      let check = (links: LinkedCardSnapshot['links'], name: string) =>
        links.linkStatuses([
          { id: `${OTHER_SERVER}Person/${name}`, kind: 'card' },
        ]);
      await snapshot(
        async ({ links }) => {
          let failed: LinkCheck[] = [
            { status: 'error', reason: 'read-failed', offSnapshot: true },
          ];
          assert.deepEqual(await check(links, 'a'), failed);
          assert.deepEqual(await check(links, 'b'), failed);
          assert.deepEqual(fetched, [`${OTHER_SERVER}Person/a.json`]);
        },
        { fetchTimeoutMs: 50 },
      );
    });

    test('stops reading targets on a server that gave no answer', async function (assert) {
      let ids = Array.from(
        { length: 30 },
        (_, i) => `${OTHER_SERVER}Person/${i}`,
      );
      for (let id of ids) {
        files.set(`${id}.json`, { status: 200, hang: true });
      }
      await snapshot(
        async ({ links }) => {
          let reads = await Promise.all(ids.map((id) => links.read(id)));
          assert.true(
            reads.every(
              (read) =>
                read.status === 'error' && read.reason === 'read-failed',
            ),
          );
          assert.strictEqual(fetched.length, 10, 'only the first ten');
          assert.strictEqual(links.offSnapshotReads.length, 30);
        },
        { fetchTimeoutMs: 50 },
      );
    });

    test('reads a target in another readable realm on this server from its committed row', async function (assert) {
      let publicCard = cardFile('Public');
      let sharedCard = cardFile('Shared');
      await indexCard(PUBLIC_REALM, `${PUBLIC_REALM}Person/1`, publicCard, {
        generation: 3,
        indexedAt: 1_000,
      });
      await recordCommit(PUBLIC_REALM, 2, 1_500);
      await recordCommit(PUBLIC_REALM, 3, 2_000);
      // Its commit has been pruned from the ledger.
      await indexCard(SHARED_REALM, `${SHARED_REALM}Person/1`, sharedCard, {
        generation: 4,
        indexedAt: 3_000,
      });
      await indexCard(SHARED_REALM, `${SHARED_REALM}Person/gone`, sharedCard, {
        generation: 5,
        deleted: true,
      });
      await recordCommit(SHARED_REALM, 5, 4_000);

      await snapshot(async ({ links }) => {
        assert.deepEqual(
          await links.read(`${PUBLIC_REALM}Person/1`),
          {
            status: 'found',
            fileURL: `${PUBLIC_REALM}Person/1.json`,
            content: publicCard,
            sourceContentHash: computeContentHash(publicCard),
            types: [PERSON_TYPE],
            offSnapshot: false,
          },
          'a world-readable realm',
        );
        assert.deepEqual(
          await links.read(`${SHARED_REALM}Person/1`),
          {
            status: 'found',
            fileURL: `${SHARED_REALM}Person/1.json`,
            content: sharedCard,
            sourceContentHash: computeContentHash(sharedCard),
            types: [PERSON_TYPE],
            offSnapshot: false,
          },
          "a realm that grants the indexing realm's user read",
        );
        assert.deepEqual(
          await links.read(`${SHARED_REALM}Person/gone`),
          { status: 'not-found' },
          'a deleted row',
        );
        assert.deepEqual(
          await links.read(`${SHARED_REALM}Person/never`),
          { status: 'not-found' },
          'no row at all',
        );
        assert.deepEqual(links.offSnapshotReads, []);
        assert.deepEqual(
          links.crossRealmReads,
          [
            { id: `${PUBLIC_REALM}Person/1`, writtenAt: 2_000 },
            { id: `${SHARED_REALM}Person/1`, writtenAt: 3_000 },
            { id: `${SHARED_REALM}Person/gone`, writtenAt: 4_000 },
            { id: `${SHARED_REALM}Person/never`, writtenAt: null },
          ],
          "each with when its row became visible: its commit, else the row's own write",
        );
      });
    });

    test("a target the indexing realm's identity can't read is a broken link", async function (assert) {
      await indexCard(PRIVATE_REALM, `${PRIVATE_REALM}Person/1`, cardFile('X'));
      await dbAdapter.execute(
        `INSERT INTO boxel_index (url, file_alias, type, generation, realm_url, pristine_doc)
         VALUES ($1, $2, 'instance', 1, $3, $4::jsonb)`,
        {
          bind: [
            `${POLICY_REALM}realm.json`,
            `${POLICY_REALM}realm`,
            POLICY_REALM,
            JSON.stringify({ attributes: { policy: 'Policy/main' } }),
          ],
        },
      );

      await snapshot(async ({ links }) => {
        assert.deepEqual(await links.read(`${PRIVATE_REALM}Person/1`), {
          status: 'error',
          reason: 'unreadable',
        });
        assert.deepEqual(
          await links.read(`${PRIVATE_REALM}Person/no-such-card`),
          { status: 'error', reason: 'unreadable' },
          'whether or not the target exists',
        );
        assert.deepEqual(
          await links.read(`${NESTED_REALM}Person/1`),
          { status: 'error', reason: 'unreadable' },
          'a realm nested inside a readable realm decides for itself',
        );
        assert.deepEqual(
          await links.read(`${USERS_REALM}Person/1`),
          { status: 'error', reason: 'unreadable' },
          "a users row, which gives the browser's session nothing",
        );
        assert.deepEqual(
          await links.read(`${POLICY_REALM}Person/1`),
          { status: 'error', reason: 'unreadable-under-policy' },
          'a realm that names a policy, which may open the card to the anonymous browser read',
        );
        assert.deepEqual(
          await links.linkStatuses([
            { id: `${POLICY_REALM}Person/1`, kind: 'card' },
          ]),
          [{ status: 'error', reason: 'unreadable-under-policy' }],
        );
      });
      assert.deepEqual(fetched, [], 'its file is never fetched');
    });

    test("reads a linked file's metadata document once its committed file row passes the checks a card's does", async function (assert) {
      // A committed file row for the file at `fileURL`, and the metadata
      // document the realm serves for it.
      async function indexFile(
        realmURL: string,
        fileURL: string,
        opts: { error?: boolean; generation?: number; deleted?: boolean } = {},
      ) {
        await dbAdapter.execute(
          `INSERT INTO boxel_index (url, file_alias, type, generation, realm_url, has_error, error_doc, is_deleted)
           VALUES ($1, $1, 'file', $2, $3, $4, $5::jsonb, $6)`,
          {
            bind: [
              fileURL,
              opts.generation ?? 1,
              realmURL,
              Boolean(opts.error),
              opts.error ? JSON.stringify(BROKEN) : null,
              Boolean(opts.deleted),
            ],
          },
        );
        files.set(fileURL, { status: 200, body: `{"data":"${fileURL}"}` });
      }
      await indexFile(REALM, `${REALM}images/hero.svg`, { generation: 3 });
      await recordCommit(REALM, 3, 2_000);
      await indexFile(REALM, `${REALM}images/gone.svg`, { deleted: true });
      await indexFile(REALM, `${REALM}images/broken.svg`, { error: true });
      await indexFile(PUBLIC_REALM, `${PUBLIC_REALM}images/shared.svg`);
      await indexFile(ARCHIVED_REALM, `${ARCHIVED_REALM}images/kept.svg`);
      await indexFile(PRIVATE_REALM, `${PRIVATE_REALM}images/secret.svg`);
      await indexFile(POLICY_REALM, `${POLICY_REALM}images/secret.svg`);
      await dbAdapter.execute(
        `INSERT INTO boxel_index (url, file_alias, type, generation, realm_url, pristine_doc)
         VALUES ($1, $2, 'instance', 1, $3, $4::jsonb)`,
        {
          bind: [
            `${POLICY_REALM}realm.json`,
            `${POLICY_REALM}realm`,
            POLICY_REALM,
            JSON.stringify({ attributes: { policy: 'Policy/main' } }),
          ],
        },
      );
      // A card's instance row is not a file's.
      await indexCard(REALM, `${REALM}Person/card`, cardFile('Card'));
      files.set(`${OTHER_SERVER}images/remote.svg`, {
        status: 200,
        body: '{"data":"remote"}',
      });

      await snapshot(async ({ links }) => {
        assert.deepEqual(await links.readFile(`${REALM}images/hero.svg`), {
          status: 'found',
          fileURL: `${REALM}images/hero.svg`,
          content: `{"data":"${REALM}images/hero.svg"}`,
        });
        assert.deepEqual(
          await links.readFile(`${PUBLIC_REALM}images/shared.svg`),
          {
            status: 'found',
            fileURL: `${PUBLIC_REALM}images/shared.svg`,
            content: `{"data":"${PUBLIC_REALM}images/shared.svg"}`,
          },
        );
        for (let [id, read, message] of [
          [`${REALM}images/missing.svg`, { status: 'not-found' }, 'no row'],
          [`${REALM}images/gone.svg`, { status: 'not-found' }, 'deleted'],
          [`${REALM}Person/card.json`, { status: 'not-found' }, 'a card row'],
          [
            `${REALM}images/broken.svg`,
            { status: 'error', reason: 'error-row', error: BROKEN },
            'an error row',
          ],
          [
            `${ARCHIVED_REALM}images/kept.svg`,
            { status: 'error', reason: 'archived' },
            'an archived realm',
          ],
          [
            `${PRIVATE_REALM}images/secret.svg`,
            { status: 'error', reason: 'unreadable' },
            'an unreadable realm',
          ],
          [
            `${POLICY_REALM}images/secret.svg`,
            { status: 'error', reason: 'unreadable-under-policy' },
            'an unreadable realm that names a policy',
          ],
        ] as const) {
          assert.deepEqual(await links.readFile(id), read, message);
        }
        assert.deepEqual(
          await links.readFile(`${OTHER_SERVER}images/remote.svg`),
          {
            status: 'found',
            fileURL: `${OTHER_SERVER}images/remote.svg`,
            content: '{"data":"remote"}',
          },
        );
        assert.deepEqual(links.sameRealmReads, [
          { id: `${REALM}images/hero.svg`, generation: 3, writtenAt: 2_000 },
          {
            id: `${REALM}images/missing.svg`,
            generation: null,
            writtenAt: null,
          },
          { id: `${REALM}images/gone.svg`, generation: 1, writtenAt: null },
          { id: `${REALM}Person/card.json`, generation: null, writtenAt: null },
          { id: `${REALM}images/broken.svg`, generation: 1, writtenAt: null },
        ]);
        assert.deepEqual(
          links.crossRealmReads.map(({ id }) => id),
          [`${PUBLIC_REALM}images/shared.svg`],
        );
        assert.deepEqual(links.offSnapshotReads, [
          `${OTHER_SERVER}images/remote.svg`,
        ]);
      });
      assert.deepEqual(
        fetched.sort(),
        [
          `${REALM}images/hero.svg`,
          `${PUBLIC_REALM}images/shared.svg`,
          `${OTHER_SERVER}images/remote.svg`,
        ],
        'only a file whose row passes is fetched',
      );
    });

    test('reads a target on another server over HTTP and reports it as off-snapshot', async function (assert) {
      let content = cardFile('Remote');
      files.set(`${OTHER_SERVER}Person/1.json`, { status: 200, body: content });
      files.set(`${OTHER_SERVER}Person/private.json`, { status: 403 });
      files.set(`${OTHER_SERVER}Person/failing.json`, { status: 500 });
      files.set(`${OTHER_SERVER}Person/stalled.json`, {
        status: 200,
        hang: true,
      });

      await snapshot(
        async ({ links }) => {
          assert.deepEqual(await links.read(`${OTHER_SERVER}Person/1`), {
            status: 'found',
            fileURL: `${OTHER_SERVER}Person/1.json`,
            content,
            sourceContentHash: null,
            types: null,
            offSnapshot: true,
          });
          assert.deepEqual(await links.read(`${OTHER_SERVER}Person/missing`), {
            status: 'not-found',
          });
          assert.deepEqual(await links.read(`${OTHER_SERVER}Person/private`), {
            status: 'error',
            reason: 'unreadable',
          });
          assert.deepEqual(await links.read(`${OTHER_SERVER}Person/failing`), {
            status: 'error',
            reason: 'read-failed',
          });
          assert.deepEqual(
            await links.read(`${OTHER_SERVER}Person/stalled`),
            { status: 'error', reason: 'read-failed' },
            'a fetch that outlasts its deadline fails',
          );
          assert.deepEqual(links.offSnapshotReads, [
            `${OTHER_SERVER}Person/1`,
            `${OTHER_SERVER}Person/missing`,
            `${OTHER_SERVER}Person/private`,
            `${OTHER_SERVER}Person/failing`,
            `${OTHER_SERVER}Person/stalled`,
          ]);
          assert.deepEqual(links.crossRealmReads, []);
        },
        { fetchTimeoutMs: 200 },
      );
    });
  });
});
