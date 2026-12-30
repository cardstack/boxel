import { module, test } from 'qunit';

import {
  IndexWriter,
  rri,
  type SearchIndexEntry,
} from '@cardstack/runtime-common';
import { linkedCardsForPass } from '@cardstack/runtime-common/index-runner/linked-card-reader';
import { VirtualNetwork } from '@cardstack/runtime-common/virtual-network';

import type SQLiteAdapter from '@cardstack/host/lib/sqlite-adapter';

import { getDbAdapter, testRealmURL } from '../helpers';

const POLICY_REALM = 'http://test-realm/policy/';
const REALM_USER = '@realm:localhost';

const cardFile = JSON.stringify({
  data: {
    type: 'card',
    attributes: { name: 'Mango' },
    meta: { adoptsFrom: { module: './person', name: 'Person' } },
  },
});

// The realm server's tests cover the reader on Postgres. This one covers what
// SQLite answers differently: untyped columns, its JSON operators and its limit
// on a statement's parameters.
module('Unit | linked-card-reader', function (hooks) {
  let adapter: SQLiteAdapter;

  hooks.before(async function () {
    adapter = await getDbAdapter();
  });

  hooks.beforeEach(async function () {
    await adapter.reset();
  });

  test('a live pass reads linked cards from SQLite', async function (assert) {
    let urlOf = (name: string) => `${testRealmURL}Person/${name}`;
    let files = new Set(['staged', 'failed', 'unvisited', 'committed']);
    for (let [realm, user] of [
      [testRealmURL, REALM_USER],
      [POLICY_REALM, '@someone:localhost'],
    ]) {
      await adapter.execute(
        `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner) VALUES ($1, $2, TRUE, FALSE, FALSE)`,
        { bind: [realm, user] },
      );
    }
    let commit = async (
      realm: string,
      cardURL: string,
      errorDoc: string | null,
      pristineDoc: string | null,
    ) =>
      await adapter.execute(
        `INSERT INTO boxel_index (url, file_alias, type, generation, realm_url, has_error, error_doc, pristine_doc)
         VALUES ($1, $2, 'instance', 1, $3, $4, $5, $6)`,
        {
          bind: [
            `${cardURL}.json`,
            cardURL,
            realm,
            errorDoc !== null,
            errorDoc,
            pristineDoc,
          ],
        },
      );
    await commit(testRealmURL, urlOf('committed'), null, null);
    await commit(
      testRealmURL,
      urlOf('committed-error'),
      JSON.stringify({ message: 'broken', status: 500 }),
      null,
    );
    await commit(
      POLICY_REALM,
      `${POLICY_REALM}realm`,
      null,
      JSON.stringify({ attributes: { policy: 'Policy/main' } }),
    );

    let virtualNetwork = new VirtualNetwork();
    let batch = await new IndexWriter(adapter).createBatch(
      new URL(testRealmURL),
      virtualNetwork,
    );
    let stage = async (name: string, entry: SearchIndexEntry) =>
      await batch.bufferEntry(new URL(`${urlOf(name)}.json`), entry);
    await stage('staged', {
      type: 'instance',
      resource: {
        id: rri(urlOf('staged')),
        type: 'card',
        attributes: {},
        meta: {
          adoptsFrom: { module: rri(`${testRealmURL}person`), name: 'Person' },
        },
      },
      lastModified: 1,
      resourceCreatedAt: 1,
      searchData: {},
      deps: new Set<string>(),
      displayNames: ['Person'],
      types: [`${testRealmURL}person/Person`],
    });
    await stage('failed', {
      type: 'instance-error',
      error: { message: 'boom', status: 500, additionalErrors: null },
    });

    let links = linkedCardsForPass({
      dbAdapter: adapter,
      virtualNetwork,
      realmURL: new URL(testRealmURL),
      realmUserId: REALM_USER,
      fetch: (async (input: RequestInfo | URL) => {
        let name = String(input).split('/').pop()!.replace('.json', '');
        return files.has(name)
          ? new Response(cardFile)
          : new Response(null, { status: 404 });
      }) as typeof globalThis.fetch,
      pass: {
        stagingId: batch.stagingId,
        visits: new Set(
          ['staged', 'failed', 'unvisited', 'gone'].map(
            (name) => `${urlOf(name)}.json`,
          ),
        ),
        whenStaged: (urls) => batch.flushRowsOf(urls),
      },
    });

    let expected: [id: string, status: string][] = [
      [urlOf('staged'), 'found'],
      [urlOf('failed'), 'error'],
      [urlOf('unvisited'), 'found'],
      [urlOf('gone'), 'not-found'],
      [urlOf('committed'), 'found'],
      [urlOf('committed-error'), 'error'],
      [`${POLICY_REALM}Person/1`, 'error'],
    ];
    for (let [id, status] of expected) {
      assert.strictEqual((await links.read(id)).status, status, id);
    }
    assert.deepEqual(await links.read(urlOf('committed-error')), {
      status: 'error',
      reason: 'error-row',
      error: { message: 'broken', status: 500 },
    } as unknown as Awaited<ReturnType<typeof links.read>>);
    assert.deepEqual(await links.read(`${POLICY_REALM}Person/1`), {
      status: 'error',
      reason: 'unreadable-under-policy',
    });

    let many = Array.from({ length: 1200 }, (_, i) => urlOf(`missing-${i}`));
    let checks = await links.linkStatuses(
      [...expected.map(([id]) => id), ...many].map((id) => ({
        id,
        kind: 'card' as const,
      })),
    );
    assert.deepEqual(
      checks.slice(0, expected.length).map(({ status }) => status),
      expected.map(([, status]) => status),
      'a check of a link agrees with a read of its target',
    );
    assert.true(
      checks
        .slice(expected.length)
        .every(({ status }) => status === 'not-found'),
      'a card with more links than a statement takes parameters',
    );
  });
});
