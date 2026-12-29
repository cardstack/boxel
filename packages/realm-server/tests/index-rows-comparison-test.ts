import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { PgAdapter } from '@cardstack/postgres';
import {
  compareIndexRows,
  describeComparison,
  isUnchanged,
  readIndexRows,
} from '../lib/index-rows-comparison.ts';
import { setupDB } from './helpers/index.ts';

const realm = 'http://test-realm/';
const card = `${realm}Person/1.json`;
const otherCard = `${realm}Person/2.json`;

interface Row {
  attributes: Record<string, unknown>;
  searchDoc: Record<string, unknown>;
  deps: string[];
  links: string[];
  friend: string | null;
  brokenLinks: { fieldName: string; reference: string; kind: string }[];
  contentHash: string;
  lastModified: number;
  error: { status: number; message: string } | null;
  diagnostics: Record<string, unknown>;
}

function person(overrides: Partial<Row> = {}): Row {
  return {
    attributes: { name: 'Mango', total: 12, items: [{ label: 'a' }] },
    searchDoc: { name: 'Mango', total: 12, items: [{ label: 'a' }] },
    deps: ['@cardstack/base/card-api', `${realm}person`, `${realm}helpers`],
    links: [],
    friend: null,
    brokenLinks: [],
    contentHash: 'hash-1',
    lastModified: 1,
    error: null,
    diagnostics: {},
    ...overrides,
  };
}

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;
  let visits = 0;

  setupDB(hooks, {
    beforeEach: async (_dbAdapter) => {
      dbAdapter = _dbAdapter;
    },
  });

  // Commits `row` as an index visit of the card would.
  async function index(url: string, row: Row) {
    await dbAdapter.execute(`DELETE FROM boxel_index WHERE url = $1`, {
      bind: [url],
    });
    let id = url.replace(/\.json$/, '');
    await dbAdapter.execute(
      `INSERT INTO boxel_index
         (url, file_alias, type, generation, realm_url, pristine_doc,
          search_doc, types, display_names, deps, relationship_deps,
          source_content_hash, has_error, error_doc, diagnostics)
       VALUES ($1, $2, 'instance', 1, $3, $4::jsonb, $5::jsonb, $6::jsonb,
               '["Person"]'::jsonb, $7::jsonb, $8::jsonb, $9, $10, $11::jsonb,
               $12::jsonb)`,
      {
        bind: [
          url,
          id,
          realm,
          JSON.stringify({
            id,
            type: 'card',
            attributes: row.attributes,
            relationships: { friend: { links: { self: row.friend } } },
            meta: {
              realmURL: realm,
              adoptsFrom: { module: '../person', name: 'Person' },
              lastModified: row.lastModified,
            },
          }),
          JSON.stringify(row.searchDoc),
          JSON.stringify([`${realm}person/Person`]),
          JSON.stringify(row.deps),
          JSON.stringify(row.links),
          row.contentHash,
          Boolean(row.error),
          row.error ? JSON.stringify(row.error) : null,
          JSON.stringify({
            indexedAt: ++visits,
            brokenLinks: row.brokenLinks,
            ...row.diagnostics,
          }),
        ],
      },
    );
  }

  // Commits a row to another realm on the server, or a file row to this one.
  async function indexTarget(
    type: 'instance' | 'file',
    realmURL: string,
    path: string,
    id = `${realmURL}${path}`,
  ) {
    let url = `${realmURL}${path}`;
    await dbAdapter.execute(
      `INSERT INTO boxel_index
         (url, file_alias, type, generation, realm_url, pristine_doc)
       VALUES ($1, $2, $3, 1, $4, $5::jsonb)`,
      {
        bind: [
          url,
          url.replace(/\.json$/, ''),
          type,
          realmURL,
          JSON.stringify({ id }),
        ],
      },
    );
  }

  // Compares the realm's rows, recorded through JSON as the task records
  // them, with its rows after `change`.
  async function compareAfter(change: () => Promise<unknown>) {
    let recorded = JSON.parse(
      JSON.stringify(await readIndexRows(dbAdapter, realm)),
    );
    await change();
    return compareIndexRows(recorded, await readIndexRows(dbAdapter, realm));
  }

  test('rows that index the same are unchanged', async function (assert) {
    await index(card, person());
    await index(otherCard, person());
    // A new modification time says nothing about what the card indexes as.
    let comparison = await compareAfter(async () => {
      await index(card, person({ lastModified: 2 }));
      await index(otherCard, person());
    });
    assert.true(isUnchanged(comparison));
    assert.strictEqual(comparison.compared, 2);
    assert.strictEqual(comparison.reindexed, 2);
    assert.strictEqual(comparison.same, 2);
    assert.false(describeComparison(comparison).includes('Not re-indexed'));
  });

  test('a card that was not re-indexed keeps the rows from being unchanged', async function (assert) {
    await index(card, person());
    await index(otherCard, person());
    let comparison = await compareAfter(() => index(card, person()));
    assert.strictEqual(comparison.same, 2);
    assert.strictEqual(comparison.reindexed, 1);
    assert.false(isUnchanged(comparison));
    assert.true(
      describeComparison(comparison).includes(
        'Not re-indexed since the recording: 1.',
      ),
    );
  });

  test('a changed computed value is listed by path, without its value', async function (assert) {
    await index(card, person());
    let comparison = await compareAfter(() =>
      index(
        card,
        person({
          attributes: { name: 'Mango', total: 99887, items: [{ label: 'zz' }] },
          searchDoc: { name: 'Mango', total: 99887, items: [{ label: 'zz' }] },
        }),
      ),
    );
    assert.false(isUnchanged(comparison));
    assert.deepEqual(comparison.changed, [
      {
        url: card,
        differences: [
          { column: 'pristine_doc', path: 'data.attributes.items[0].label' },
          { column: 'pristine_doc', path: 'data.attributes.total' },
          { column: 'search_doc', path: 'items[0].label' },
          { column: 'search_doc', path: 'total' },
        ],
      },
    ]);
    assert.deepEqual(comparison.undefinedShaped, []);
    let text = describeComparison(comparison);
    assert.true(text.includes('search_doc total'));
    assert.false(/99887|zz|Mango/.test(text), 'no card value is printed');
  });

  test('differences shaped like an undefined read are listed apart', async function (assert) {
    await index(
      card,
      person({
        attributes: { total: null, items: [{ label: 'Hi undefined' }], n: 1 },
        searchDoc: { items: [{ label: 'Hi undefined' }], n: 1 },
      }),
    );
    let comparison = await compareAfter(() =>
      index(
        card,
        person({
          // `total` was NaN, `label` printed "undefined", and the search doc
          // left out a key. `n` has none of those shapes.
          attributes: { total: 5, items: [{ label: 'Hi null' }], n: 2 },
          searchDoc: { items: [{ label: 'Hi null' }], n: 2, note: null },
        }),
      ),
    );
    assert.false(isUnchanged(comparison), 'a person has to confirm them');
    assert.deepEqual(comparison.undefinedShaped, [
      {
        url: card,
        differences: [
          {
            column: 'pristine_doc',
            path: 'data.attributes.items[0].label',
            code: 'undefined-read',
          },
          {
            column: 'pristine_doc',
            path: 'data.attributes.total',
            code: 'undefined-read',
          },
          {
            column: 'search_doc',
            path: 'items[0].label',
            code: 'undefined-read',
          },
          {
            column: 'search_doc',
            path: 'note',
            nullVersusAbsent: true,
            code: 'undefined-read',
          },
        ],
      },
    ]);
    assert.deepEqual(comparison.changed, [
      {
        url: card,
        differences: [
          { column: 'pristine_doc', path: 'data.attributes.n' },
          { column: 'search_doc', path: 'n' },
        ],
      },
    ]);
  });

  test('a card that starts to error is reported with its status, not its message', async function (assert) {
    await index(card, person());
    let failing = person({ error: { status: 500, message: 'old' } });
    await index(otherCard, failing);
    let comparison = await compareAfter(async () => {
      await index(
        card,
        person({ error: { status: 404, message: 'secret text' } }),
      );
      await index(otherCard, failing);
    });
    assert.false(isUnchanged(comparison));
    assert.deepEqual(comparison.newlyInError, [
      { url: card, error: { type: 'instance-error', status: 404 } },
    ]);
    assert.strictEqual(comparison.same, 1, 'the other still fails as it did');
    let text = describeComparison(comparison);
    assert.true(text.includes(`${card} [404]`));
    assert.false(text.includes('secret text'));
  });

  test('a card that fails with another message is different', async function (assert) {
    await index(card, person({ error: { status: 500, message: 'old text' } }));
    let comparison = await compareAfter(() =>
      index(card, person({ error: { status: 500, message: 'new text' } })),
    );
    assert.false(isUnchanged(comparison));
    assert.deepEqual(comparison.changed, [
      { url: card, differences: [{ column: 'error_doc', path: 'message' }] },
    ]);
    assert.false(/old text|new text/.test(describeComparison(comparison)));
  });

  test('a card whose index visit failed is not compared', async function (assert) {
    // The index keeps the earlier row when a visit fails for the environment's
    // reasons, and stamps the attempt's time on it.
    let kept = person({
      diagnostics: { transientRenderFailure: ['instance'] },
    });
    for (let [was, is] of [
      [person(), kept],
      [kept, person()],
    ]) {
      await index(card, was);
      let comparison = await compareAfter(() => index(card, is));
      assert.false(isUnchanged(comparison));
      assert.deepEqual(comparison.visitFailed, [card]);
      assert.strictEqual(comparison.reindexed, 0);
      assert.strictEqual(comparison.same, 0);
      assert.true(describeComparison(comparison).includes('visit failed'));
    }
    // A verdict on the file's row says nothing about the card's.
    await index(card, person());
    let fileOnly = await compareAfter(() =>
      index(card, person({ diagnostics: { gatewayFailure: ['file'] } })),
    );
    assert.true(isUnchanged(fileOnly));
  });

  test('a card that disappears is missing, and one that appears is new', async function (assert) {
    await index(card, person());
    let comparison = await compareAfter(async () => {
      await dbAdapter.execute(
        `UPDATE boxel_index SET is_deleted = true WHERE url = $1`,
        { bind: [card] },
      );
      await index(otherCard, person());
    });
    assert.false(isUnchanged(comparison));
    assert.deepEqual(comparison.missing, [card]);
    assert.deepEqual(comparison.added, [otherCard]);
  });

  test('a card whose own file changed is not compared', async function (assert) {
    await index(card, person());
    let comparison = await compareAfter(() =>
      index(card, person({ contentHash: 'hash-2', searchDoc: {} })),
    );
    assert.false(isUnchanged(comparison));
    assert.deepEqual(comparison.sourceChanged, [card]);
    assert.deepEqual(comparison.changed, []);
  });

  test('a changed import is listed as a module, and a changed card dep as a difference', async function (assert) {
    let theme = 'http://other-realm/Theme/1.json';
    let base = ['@cardstack/base/card-api', `${realm}person`];
    await index(
      card,
      person({
        deps: [...base, `${realm}helpers`, theme],
        links: [theme],
      }),
    );
    await index(otherCard, person({ deps: [...base, `${realm}helpers`] }));
    let converted = [...base, 'https://packages/@cardstack/bxl'];
    let onlyImports = await compareAfter(async () => {
      await index(
        card,
        person({ deps: [...converted, theme], links: [theme] }),
      );
      await index(otherCard, person({ deps: converted }));
    });
    assert.true(isUnchanged(onlyImports));
    assert.deepEqual(onlyImports.modules, [
      { module: 'https://packages/@cardstack/bxl', change: 'added', cards: 2 },
      { module: `${realm}helpers`, change: 'dropped', cards: 2 },
    ]);

    let lostCard = await compareAfter(() =>
      index(card, person({ deps: converted, links: [theme] })),
    );
    assert.false(isUnchanged(lostCard));
    assert.deepEqual(lostCard.changed, [
      { url: card, differences: [{ column: 'deps', path: '', url: theme }] },
    ]);
  });

  test('a card or file the card reads through another one is not a module', async function (assert) {
    let otherRealm = 'http://other-realm/';
    let prefixRealm = 'http://prefix-realm/';
    await indexTarget('instance', otherRealm, 'Theme/1.json');
    await indexTarget('file', otherRealm, 'logo.png');
    await indexTarget('file', otherRealm, 'theme.gts');
    await indexTarget(
      'instance',
      prefixRealm,
      'Skill/1.json',
      '@cardstack/prefixed/Skill/1',
    );
    await indexTarget('file', prefixRealm, 'SKILL.md');
    let targets = [
      '@cardstack/prefixed/SKILL.md',
      '@cardstack/prefixed/Skill/1',
      `${otherRealm}Theme/1`,
      `${otherRealm}logo.png`,
    ];
    let imported = [
      '@cardstack/prefixed/skill',
      `${otherRealm}theme`,
      'https://esm.run/chess@8.7.3',
    ];
    await index(card, person({ deps: [...targets, ...imported] }));
    let comparison = await compareAfter(() =>
      index(card, person({ deps: [] })),
    );
    assert.false(isUnchanged(comparison));
    assert.deepEqual(
      comparison.changed.flatMap((c) => c.differences.map((d) => d.url)).sort(),
      [...targets].sort(),
    );
    assert.deepEqual(
      comparison.modules.map((m) => m.module).sort(),
      [...imported].sort(),
    );
  });

  test('the spelling of a loaded link is not a difference', async function (assert) {
    // The browser spells a link by its target's id when the tab had loaded the
    // target, and as the card's file has it otherwise.
    let read = `${realm}Person/9.json`;
    let { searchDoc } = person();
    let asStored = person({
      friend: './9.json',
      searchDoc: { ...searchDoc, friend: { id: read } },
      deps: [`${realm}person`, read],
      links: [read],
    });
    let asLoaded = person({
      friend: './9',
      searchDoc: { ...searchDoc, friend: { id: `${realm}Person/9` } },
      deps: [`${realm}person`, read],
      links: [read],
    });
    for (let [was, is] of [
      [asStored, asLoaded],
      [asLoaded, asStored],
    ]) {
      await index(card, was);
      let comparison = await compareAfter(() => index(card, is));
      assert.true(isUnchanged(comparison), describeComparison(comparison));
      assert.deepEqual(comparison.modules, []);
    }

    // A dep is matched exactly when a card changes, so its spelling counts.
    let bare = read.replace(/\.json$/, '');
    let respelledDep = await compareAfter(() =>
      index(card, { ...asStored, deps: [`${realm}person`, bare] }),
    );
    assert.deepEqual(respelledDep.changed, [
      {
        url: card,
        differences: [
          { column: 'deps', path: '', url: read },
          { column: 'deps', path: '', url: bare },
        ],
      },
    ]);
    await index(card, asStored);

    let otherFriend = await compareAfter(() =>
      index(card, { ...asStored, friend: './8' }),
    );
    assert.deepEqual(otherFriend.changed, [
      {
        url: card,
        differences: [
          {
            column: 'pristine_doc',
            path: 'data.relationships.friend.links.self',
          },
        ],
      },
    ]);
  });

  test('a link that becomes broken is a difference', async function (assert) {
    await index(card, person());
    let comparison = await compareAfter(() =>
      index(
        card,
        person({
          brokenLinks: [
            {
              fieldName: 'friend',
              reference: `${realm}Person/9`,
              kind: 'not-found',
            },
          ],
        }),
      ),
    );
    assert.false(isUnchanged(comparison));
    assert.strictEqual(comparison.changed.length, 1);
  });

  test('rows are not read while an index pass is queued', async function (assert) {
    await index(card, person());
    await dbAdapter.execute(
      `INSERT INTO jobs (job_type, concurrency_group, timeout, args, status)
       VALUES ('from-scratch-index', $1, 60, '{}'::jsonb, 'unfulfilled')`,
      { bind: [`indexing:${realm}`] },
    );
    await assert.rejects(
      readIndexRows(dbAdapter, realm),
      /still being indexed \(from-scratch-index job/,
    );
  });
});
