import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { PgAdapter } from '@cardstack/postgres';
import { computeContentHash } from '@cardstack/runtime-common';
import {
  withLinkedCardSnapshot,
  type LinkedCardSnapshot,
} from '@cardstack/runtime-common/index-runner/linked-card-reader';
import { setupDB } from './helpers/index.ts';

const REALM = 'http://127.0.0.1:4444/indexing/';
const PUBLIC_REALM = 'http://127.0.0.1:4444/public/';
const SHARED_REALM = 'http://127.0.0.1:4444/shared/';
const PRIVATE_REALM = 'http://127.0.0.1:4444/private/';
const ARCHIVED_REALM = 'http://127.0.0.1:4444/archived/';
const NESTED_REALM = `${REALM}nested/`;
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

    let fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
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
      return withLinkedCardSnapshot(
        {
          dbAdapter,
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
        await dbAdapter.execute(
          `INSERT INTO realm_metadata (url, archived_at) VALUES ($1, NOW())`,
          { bind: [ARCHIVED_REALM] },
        );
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
        assert.deepEqual(
          await links.read(`${ARCHIVED_REALM}Person/kept`),
          { status: 'not-found' },
          'an archived realm is unmounted, so its cards are not found',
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
      });
      assert.deepEqual(fetched, [], 'its file is never fetched');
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
