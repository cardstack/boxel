import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, dirname, join } from 'path';
import { createRequire } from 'module';
import type { PgAdapter } from '@cardstack/postgres';
import { setupDB } from './helpers/index.ts';

const require = createRequire(import.meta.url);
const BACKFILL = join(
  dirname(require.resolve('@cardstack/postgres/package.json')),
  'migrations-removal',
  '1798647829573_backfill-shadow-row-history.js',
);

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;

  setupDB(hooks, {
    beforeEach: async (_dbAdapter) => {
      dbAdapter = _dbAdapter;
      await dbAdapter.execute(
        `insert into realm_registry (url, kind, disk_id, owner_username)
         values ('a/', 'source', 'a', 'mango'), ('b/', 'source', 'b', 'mango')`,
      );
    },
  });

  async function backfill() {
    let statements: string[] = [];
    require(BACKFILL).up({ sql: (sql: string) => statements.push(sql) });
    await dbAdapter.withTransaction(async (query) => {
      for (let statement of statements) {
        await query([statement]);
      }
    });
  }

  // Each check's version is `v<checked at>`.
  async function recordChecks(
    checks: [
      realm: string,
      card: string,
      at: number,
      verdict: string,
      definition: string | null,
      nodeType?: string,
    ][],
  ) {
    for (let [realm, card, at, verdict, definition, nodeType] of checks) {
      await dbAdapter.execute(
        `insert into shadow_index
           (realm_url, url, checked_at, verdict, definition, indexer_version, node_row)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        {
          bind: [
            realm,
            `${realm}${card}`,
            at,
            verdict,
            definition,
            `v${at}`,
            nodeType
              ? JSON.stringify({ instance: { types: [nodeType, 'card'] } })
              : null,
          ],
        },
      );
    }
  }

  async function tables() {
    let history = await dbAdapter.execute(
      `select definition, first_checked_at::int, last_matched_at::int,
              last_failed_at::int, last_failed_url, last_failed_version
         from shadow_row_history order by definition`,
    );
    let failing = await dbAdapter.execute(
      `select url, definition, failed_at::int, indexer_version
         from shadow_failing_cards order by url`,
    );
    return {
      history: history.map((row) => Object.values(row)),
      failing: failing.map((row) => Object.values(row)),
    };
  }

  test('it works out the history and the failing cards from the checks shadow_index holds', async function (assert) {
    await recordChecks([
      // Checks that count neither way, before and after those that do.
      ['a/', 'mended', 1, 'rejected', 'm/Person'],
      ['a/', 'mended', 2, 'mismatch', 'm/Person'],
      ['a/', 'mended', 5, 'match', 'm/Person'],
      ['a/', 'failing', 3, 'match', 'm/Person'],
      ['a/', 'failing', 6, 'timeout', 'm/Person'],
      ['a/', 'failing', 9, 'superseded', 'm/Person'],
      // Another realm's card.
      ['b/', 'failing', 4, 'mismatch', 'm/Person'],
      // The last check of a card that has since changed type is of the new one.
      ['b/', 'retyped', 3, 'mismatch', 'm/Person'],
      ['b/', 'retyped', 7, 'mismatch', 'm/Pet'],
      // A card with no type is no definition's, and a failure of it doesn't
      // hide the one before.
      ['b/', 'untyped', 4, 'mismatch', 'm/Pet'],
      ['b/', 'untyped', 8, 'mismatch', null],
      // Only Node's row says the type of a card the browser never rendered.
      ['b/', 'unrendered', 3, 'mismatch', null, 'm/Plant'],
      ['b/', 'only-rejected', 8, 'rejected', 'm/Unchecked'],
      // A realm that has been unpublished.
      ['gone/', 'failing', 1, 'mismatch', 'gone/Person'],
      ['gone/', 'failing', 9, 'mismatch', 'm/Person'],
    ]);
    let expected = {
      history: [
        ['m/Person', 2, 5, 6, 'a/failing', 'v6'],
        ['m/Pet', 4, null, 7, 'b/retyped', 'v7'],
        ['m/Plant', 3, null, 3, 'b/unrendered', 'v3'],
      ],
      failing: [
        ['a/failing', 'm/Person', 6, 'v6'],
        ['b/failing', 'm/Person', 4, 'v4'],
        ['b/retyped', 'm/Pet', 7, 'v7'],
        ['b/unrendered', 'm/Plant', 3, 'v3'],
        ['b/untyped', 'm/Pet', 4, 'v4'],
      ],
    };
    // What a job that ran before the backfill wrote.
    await dbAdapter.execute(
      `insert into shadow_row_history
         (definition, first_checked_at, last_failed_at, last_failed_url, last_failed_version)
       values ('m/Pet', 7, 7, 'b/retyped', 'v7')`,
    );
    await dbAdapter.execute(
      `insert into shadow_failing_cards
         (realm_url, url, definition, failed_at, indexer_version)
       values ('b/', 'b/retyped', 'm/Pet', 7, 'v7')`,
    );
    await backfill();
    assert.deepEqual(await tables(), expected);

    await backfill();
    assert.deepEqual(await tables(), expected, 'running it again is harmless');
  });

  test('run again after a rollback, it adds the checks made meanwhile and keeps what has expired', async function (assert) {
    await recordChecks([
      ['a/', 'mended', 100, 'match', 'm/Person'],
      ['a/', 'mended', 150, 'mismatch', 'm/Person'],
      ['a/', 'failing', 160, 'mismatch', 'm/Pet'],
      ['a/', 'expired', 170, 'mismatch', 'm/Pet'],
    ]);
    await backfill();
    await dbAdapter.execute(`delete from shadow_index`);
    await recordChecks([
      ['a/', 'mended', 9000, 'match', 'm/Person'],
      ['a/', 'failing', 9100, 'timeout', 'm/Pet'],
      // Two error rows that match are of no definition.
      ['a/', 'expired', 9200, 'match', null],
    ]);
    await backfill();
    assert.deepEqual(await tables(), {
      history: [
        ['m/Person', 100, 9000, 150, 'a/mended', 'v150'],
        ['m/Pet', 160, null, 9100, 'a/failing', 'v9100'],
      ],
      failing: [
        ['a/expired', 'm/Pet', 170, 'v170'],
        ['a/failing', 'm/Pet', 9100, 'v9100'],
      ],
    });
  });
});
