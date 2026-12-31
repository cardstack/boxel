import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import supertest from 'supertest';
import type { SuperTest, Test } from 'supertest';
import type { Realm } from '@cardstack/runtime-common';
import { rri, userInitiatedPriority } from '@cardstack/runtime-common';
import {
  CachingDefinitionLookup,
  DEFAULT_PERMISSIONS,
  SKIP_INDEX_WAIT_HEADER,
  SupportedMimeType,
  TRANSIENT_RENDER_FAILURE_RETRY_CAP,
} from '@cardstack/runtime-common';
import type { DBAdapter } from '@cardstack/runtime-common';
import { indexingConcurrencyGroup } from '@cardstack/runtime-common/jobs/indexing';

import {
  createJWT,
  createRealm,
  createVirtualNetwork,
  getTestPrerenderer,
  testCreatePrerenderAuth,
  setupPermissionedRealmCached,
  setupPermissionedRealmsCached,
  testRealmURLFor,
  type RealmRequest,
  withRealmPath,
} from '../helpers/index.ts';
import { testRowParity } from '../helpers/row-parity.ts';
import {
  holdIndexingLane,
  settlePrerenderHtmlJobs,
} from '../helpers/indexing.ts';

const ownerUserId = '@mango:localhost';

// A trigger that fails the index swap for one realm, so its index job is
// rejected: a real database failure late in the commit.
const FAIL_FUNCTION = 'indexing_errors_test_fail';
const FAIL_TRIGGER = 'indexing_errors_test_fail_trigger';

async function installSwapFailure(dbAdapter: DBAdapter, realmURL: string) {
  // DDL takes no bound parameters, so the realm URL is inlined; it is a test
  // constant with no quote characters.
  await dbAdapter.execute(`
    CREATE OR REPLACE FUNCTION ${FAIL_FUNCTION}() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'injected index swap failure';
    END;
    $$ LANGUAGE plpgsql;
  `);
  await dbAdapter.execute(`
    CREATE TRIGGER ${FAIL_TRIGGER}
    BEFORE INSERT OR UPDATE ON realm_type_generations
    FOR EACH ROW WHEN (NEW.realm_url = '${realmURL}')
    EXECUTE FUNCTION ${FAIL_FUNCTION}();
  `);
}

async function removeSwapFailure(dbAdapter: DBAdapter) {
  await dbAdapter.execute(
    `DROP TRIGGER IF EXISTS ${FAIL_TRIGGER} ON realm_type_generations`,
  );
  await dbAdapter.execute(`DROP FUNCTION IF EXISTS ${FAIL_FUNCTION}()`);
}

module(`realm-endpoints/${basename(import.meta.filename)}`, function () {
  module('with a clean realm', function (hooks) {
    let realmURL = testRealmURLFor('test/');
    let request: RealmRequest;
    let testRealm: Realm;

    setupPermissionedRealmCached(hooks, {
      permissions: {
        [ownerUserId]: ['read', 'write', 'realm-owner'],
      },
      realmURL,
      fileSystem: {
        'good-card.gts': `
              import { contains, field, CardDef } from "@cardstack/base/card-api";
              import StringField from "@cardstack/base/string";
              export class GoodCard extends CardDef {
                @field label = contains(StringField);
              }
            `,
        'good-instance.json': {
          data: {
            type: 'card',
            attributes: { label: 'Public Label' },
            meta: {
              adoptsFrom: { module: rri('./good-card'), name: 'GoodCard' },
            },
          },
        },
      },
      onRealmSetup({ testRealm: realm, request: req }) {
        testRealm = realm;
        request = withRealmPath(req, realmURL);
      },
    });

    test('returns an empty data array when there are no indexing errors', async function (assert) {
      let response = await request
        .get('/_indexing-errors')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, ownerUserId, DEFAULT_PERMISSIONS)}`,
        );

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.ok(Array.isArray(response.body.data), 'data is an array');
      assert.deepEqual(response.body.data, [], 'no error rows reported');
    });
  });

  module('with error documents', function (hooks) {
    let sourceRealm: Realm;
    let request: SuperTest<Test>;
    let sourceRealmURL = new URL('http://127.0.0.1:4810/source/');
    let dbAdapter: import('@cardstack/postgres').PgAdapter;

    setupPermissionedRealmsCached(hooks, {
      realms: [
        {
          realmURL: sourceRealmURL.href,
          permissions: {
            [ownerUserId]: DEFAULT_PERMISSIONS,
          },
          fileSystem: {
            'broken-card.gts': `
        import { CardDef, field, contains } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";

        export class BrokenCard extends CardDef {
          @field title = contains(StringField);
        }
      `,
            'broken-instance.json': {
              data: {
                type: 'card',
                attributes: { cardTitle: 'Broken' },
                meta: {
                  adoptsFrom: {
                    module: rri('./broken-card.gts'),
                    name: 'BrokenCard',
                  },
                },
              },
            },
          },
        },
      ],
      onRealmSetup({ realms, dbAdapter: adapter }) {
        dbAdapter = adapter;
        sourceRealm = realms.find(
          ({ realm }) => realm.url === sourceRealmURL.href,
        )!.realm;
        request = supertest(
          realms.find(({ realm }) => realm.url === sourceRealmURL.href)!
            .realmHttpServer,
        );
      },
    });

    testRowParity(() => ({ realm: sourceRealm, dbAdapter }));

    test('lists errored entries with their error doc and diagnostics', async function (assert) {
      await sourceRealm.realmIndexUpdater.fullIndex();

      let errorDoc = {
        message: 'render failed: missing module',
        status: 500,
        title: 'RenderError',
        additionalErrors: null,
      };
      let diagnostics = { invalidationId: 'inv-test-1', ms: 42 };
      let cardURL = `${sourceRealm.url}broken-instance.json`;
      await dbAdapter.execute(
        `UPDATE boxel_index
         SET has_error = TRUE,
             error_doc = $1::jsonb,
             diagnostics = $2::jsonb
         WHERE url = $3 AND type = 'instance'`,
        {
          bind: [
            JSON.stringify(errorDoc),
            JSON.stringify(diagnostics),
            cardURL,
          ],
        },
      );

      let response = await request
        .get(`${new URL(sourceRealm.url).pathname}_indexing-errors`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(sourceRealm, ownerUserId, DEFAULT_PERMISSIONS)}`,
        );

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.ok(Array.isArray(response.body.data), 'data is an array');
      assert.strictEqual(
        response.body.data.length,
        1,
        'exactly one errored entry is reported',
      );

      let entry = response.body.data[0];
      assert.strictEqual(entry.type, 'indexing-error', 'JSON-API type');
      assert.strictEqual(
        entry.id,
        `instance::${cardURL}`,
        'id encodes both entry type and URL',
      );
      assert.strictEqual(entry.attributes.url, cardURL, 'attributes.url');
      assert.strictEqual(
        entry.attributes.entryType,
        'instance',
        'attributes.entryType',
      );
      assert.deepEqual(
        entry.attributes.errorDoc,
        errorDoc,
        'errorDoc is the persisted SerializedError',
      );
      assert.deepEqual(
        entry.attributes.diagnostics,
        diagnostics,
        'diagnostics is included',
      );
    });

    test('leaves out the queue claim, which names the writer whose pass wrote the row', async function (assert) {
      await sourceRealm.realmIndexUpdater.fullIndex();

      let cardURL = `${sourceRealm.url}broken-instance.json`;
      await dbAdapter.execute(
        `UPDATE boxel_index
         SET has_error = TRUE,
             error_doc = $1::jsonb,
             diagnostics = $2::jsonb
         WHERE url = $3 AND type = 'instance'`,
        {
          bind: [
            JSON.stringify({ message: 'render failed', status: 500 }),
            JSON.stringify({
              invalidationId: 'inv-test-2',
              queueClaim: {
                queueWaitMs: 12,
                concurrencyGroup: `indexing:${sourceRealm.url}#user:@someone-else:localhost`,
                laneFamily: `indexing:${sourceRealm.url}`,
              },
            }),
            cardURL,
          ],
        },
      );

      let response = await request
        .get(`${new URL(sourceRealm.url).pathname}_indexing-errors`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(sourceRealm, ownerUserId, DEFAULT_PERMISSIONS)}`,
        );

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.deepEqual(
        response.body.data[0]?.attributes.diagnostics,
        { invalidationId: 'inv-test-2' },
        'the rest of the diagnostics are served, and the queue claim is not',
      );
    });

    test('disambiguates same URL with different boxel_index types', async function (assert) {
      await sourceRealm.realmIndexUpdater.fullIndex();

      let cardURL = `${sourceRealm.url}broken-instance.json`;
      let instanceError = {
        message: 'instance render failed',
        status: 500,
        title: 'RenderError',
      };
      let fileError = {
        message: 'file extract failed',
        status: 500,
        title: 'FileExtractError',
      };

      // Force the file row to exist (post-full-index it may not be there if
      // the .json was treated as instance-only). Upsert the (url, file) row.
      await dbAdapter.execute(
        `INSERT INTO boxel_index
           (url, file_alias, type, generation, realm_url,
            has_error, error_doc, is_deleted)
         VALUES ($1, $2, 'file', 1, $3, TRUE, $4::jsonb, FALSE)
         ON CONFLICT (url, realm_url, type) DO UPDATE
         SET has_error = EXCLUDED.has_error,
             error_doc = EXCLUDED.error_doc,
             is_deleted = FALSE`,
        {
          bind: [
            cardURL,
            cardURL.replace(/\.json$/, ''),
            sourceRealm.url,
            JSON.stringify(fileError),
          ],
        },
      );
      await dbAdapter.execute(
        `UPDATE boxel_index
         SET has_error = TRUE, error_doc = $1::jsonb
         WHERE url = $2 AND realm_url = $3 AND type = 'instance'`,
        {
          bind: [JSON.stringify(instanceError), cardURL, sourceRealm.url],
        },
      );

      let response = await request
        .get(`${new URL(sourceRealm.url).pathname}_indexing-errors`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(sourceRealm, ownerUserId, DEFAULT_PERMISSIONS)}`,
        );

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let entries = response.body.data as Array<{
        type: string;
        id: string;
        attributes: {
          url: string;
          entryType: string;
          errorDoc?: { message: string };
        };
      }>;
      let forUrl = entries.filter((e) => e.attributes.url === cardURL);
      assert.strictEqual(
        forUrl.length,
        2,
        'both (instance, file) rows are reported',
      );
      let ids = forUrl.map((e) => e.id).sort();
      assert.deepEqual(
        ids,
        [`file::${cardURL}`, `instance::${cardURL}`],
        'JSON-API ids are unique per (entryType, url)',
      );
      let byType = Object.fromEntries(
        forUrl.map((e) => [e.attributes.entryType, e]),
      );
      assert.strictEqual(
        byType.instance.attributes.errorDoc?.message,
        instanceError.message,
        'instance row carries its own errorDoc',
      );
      assert.strictEqual(
        byType.file.attributes.errorDoc?.message,
        fileError.message,
        'file row carries its own errorDoc',
      );
    });

    test('surfaces rows with has_error TRUE even when error_doc is NULL', async function (assert) {
      // The query selects on `has_error = TRUE`, so a row with that flag set
      // must surface even if its `error_doc` column was never populated. This
      // locks in that the discriminator follows `has_error`, not `error_doc`.
      await sourceRealm.realmIndexUpdater.fullIndex();

      let cardURL = `${sourceRealm.url}broken-instance.json`;
      await dbAdapter.execute(
        `UPDATE boxel_index
         SET has_error = TRUE,
             error_doc = NULL,
             diagnostics = NULL
         WHERE url = $1 AND realm_url = $2 AND type = 'instance'`,
        { bind: [cardURL, sourceRealm.url] },
      );

      let response = await request
        .get(`${new URL(sourceRealm.url).pathname}_indexing-errors`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(sourceRealm, ownerUserId, DEFAULT_PERMISSIONS)}`,
        );

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let entries = (
        response.body.data as Array<{
          type: string;
          id: string;
          attributes: { url: string; entryType: string; errorDoc: unknown };
        }>
      ).filter(
        (e) =>
          e.attributes.url === cardURL && e.attributes.entryType === 'instance',
      );
      assert.strictEqual(
        entries.length,
        1,
        'has_error=TRUE row is surfaced even with a NULL error_doc',
      );
      assert.strictEqual(entries[0].type, 'indexing-error', 'discriminator');
      assert.strictEqual(
        entries[0].attributes.errorDoc,
        null,
        'errorDoc passes through as null',
      );
    });

    test('lists the rows and renderings whose transient render failures used up their retries, and counts them', async function (assert) {
      await sourceRealm.realmIndexUpdater.fullIndex();
      // Any rendering job in flight lands first, so it cannot overwrite the
      // rows this test stamps.
      await settlePrerenderHtmlJobs(dbAdapter, sourceRealm.url, {
        timeout: 60_000,
      });
      let cardURL = `${sourceRealm.url}broken-instance.json`;
      let stamp = (renders: number) =>
        JSON.stringify({
          transientRenderFailure: ['instance'],
          transientRenderFailureRenders: renders,
          transientRenderError: {
            status: 504,
            message: 'Render timed-out after 60000 ms',
          },
        });
      let get = async () =>
        await request
          .get(`${new URL(sourceRealm.url).pathname}_indexing-errors`)
          .set('Accept', SupportedMimeType.JSONAPI)
          .set(
            'Authorization',
            `Bearer ${createJWT(sourceRealm, ownerUserId, DEFAULT_PERMISSIONS)}`,
          );
      let exhausted = (body: {
        data: Array<{ type: string; attributes: Record<string, unknown> }>;
      }) =>
        body.data
          .filter((e) => e.type === 'transient-render-retries-exhausted')
          .map((e) => `${e.attributes.channel}:${e.attributes.url}`)
          .sort();
      let stampBoth = async (renders: number | null) => {
        let diagnostics = renders === null ? null : stamp(renders);
        await dbAdapter.execute(
          `UPDATE boxel_index SET has_error = FALSE, error_doc = NULL, diagnostics = $1::jsonb
           WHERE url = $2 AND realm_url = $3 AND type = 'instance'`,
          { bind: [diagnostics, cardURL, sourceRealm.url] },
        );
        await dbAdapter.execute(
          `INSERT INTO prerendered_html (url, file_alias, realm_url, type, generation, diagnostics)
           VALUES ($1, $1, $2, 'instance', 0, $3::jsonb)
           ON CONFLICT (url, realm_url, type)
           DO UPDATE SET error_doc = NULL, diagnostics = EXCLUDED.diagnostics`,
          { bind: [cardURL, sourceRealm.url, diagnostics] },
        );
      };

      try {
        // Still within its retries: nothing to report yet.
        await stampBoth(TRANSIENT_RENDER_FAILURE_RETRY_CAP);
        let response = await get();
        assert.strictEqual(response.status, 200);
        assert.deepEqual(exhausted(response.body), []);
        assert.strictEqual(
          response.body.meta.transientRenderRetriesExhausted,
          0,
        );

        // The last retry failed too: both channels kept their stale content.
        await stampBoth(TRANSIENT_RENDER_FAILURE_RETRY_CAP + 1);
        response = await get();
        assert.deepEqual(exhausted(response.body), [
          `html:${cardURL}`,
          `index:${cardURL}`,
        ]);
        assert.strictEqual(
          response.body.meta.transientRenderRetriesExhausted,
          2,
          'counted',
        );
        let finding = response.body.data.find(
          (e: { type: string; attributes: { channel: string } }) =>
            e.type === 'transient-render-retries-exhausted' &&
            e.attributes.channel === 'html',
        );
        assert.strictEqual(
          finding.attributes.failedRenders,
          TRANSIENT_RENDER_FAILURE_RETRY_CAP + 1,
        );
        assert.strictEqual(
          finding.attributes.transientRenderError.message,
          'Render timed-out after 60000 ms',
        );
      } finally {
        await stampBoth(null);
      }
    });

    test('surfaces broken-link rows even when has_error is FALSE', async function (assert) {
      await sourceRealm.realmIndexUpdater.fullIndex();

      let cardURL = `${sourceRealm.url}broken-instance.json`;
      let brokenLinks = [
        {
          fieldName: 'author',
          reference: 'https://example.com/missing-author',
          kind: 'not-found',
        },
        {
          fieldName: 'tags',
          reference: 'https://example.com/missing-tag',
          kind: 'error',
        },
      ];
      let diagnostics = { brokenLinks };

      // Clear any residual error state on both rows from prior tests in this
      // module, then mark the instance row as a clean-index row with broken
      // links surfaced via diagnostics.
      await dbAdapter.execute(
        `UPDATE boxel_index
         SET has_error = FALSE,
             error_doc = NULL,
             diagnostics = NULL
         WHERE url = $1 AND realm_url = $2`,
        { bind: [cardURL, sourceRealm.url] },
      );
      await dbAdapter.execute(
        `UPDATE boxel_index
         SET diagnostics = $1::jsonb
         WHERE url = $2 AND realm_url = $3 AND type = 'instance'`,
        {
          bind: [JSON.stringify(diagnostics), cardURL, sourceRealm.url],
        },
      );

      let response = await request
        .get(`${new URL(sourceRealm.url).pathname}_indexing-errors`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(sourceRealm, ownerUserId, DEFAULT_PERMISSIONS)}`,
        );

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let entries = (
        response.body.data as Array<{
          type: string;
          id: string;
          attributes: {
            url: string;
            entryType: string;
            errorDoc?: unknown;
            brokenLinks?: Array<{ fieldName: string }>;
          };
        }>
      ).filter(
        (e) =>
          e.attributes.url === cardURL && e.attributes.entryType === 'instance',
      );
      assert.strictEqual(entries.length, 1, 'one broken-link row reported');
      let entry = entries[0];
      assert.strictEqual(entry.type, 'broken-link', 'discriminator');
      assert.strictEqual(
        entry.attributes.errorDoc,
        undefined,
        'no errorDoc on a healthy-but-broken-links row',
      );
      assert.deepEqual(
        entry.attributes.brokenLinks?.map((l) => l.fieldName).sort(),
        ['author', 'tags'],
        'brokenLinks payload included',
      );
    });

    test('surfaces frontmatter-error rows even when has_error is FALSE', async function (assert) {
      await sourceRealm.realmIndexUpdater.fullIndex();

      let fileURL = `${sourceRealm.url}skills/bad/SKILL.md`;
      let frontmatterParseError = {
        message: 'Implicit map keys need to be on a single line',
        line: 4,
        column: 3,
      };
      let diagnostics = { frontmatterParseError };

      // A file row that indexed cleanly (has_error = FALSE) but whose YAML
      // frontmatter wouldn't parse. Upsert keeps the test re-runnable against
      // the cached realm.
      await dbAdapter.execute(
        `INSERT INTO boxel_index
           (url, file_alias, type, generation, realm_url,
            has_error, error_doc, diagnostics, is_deleted)
         VALUES ($1, $2, 'file', 1, $3, FALSE, NULL, $4::jsonb, FALSE)
         ON CONFLICT (url, realm_url, type) DO UPDATE
         SET has_error = FALSE,
             error_doc = NULL,
             diagnostics = EXCLUDED.diagnostics,
             is_deleted = FALSE`,
        {
          bind: [
            fileURL,
            fileURL.replace(/\.md$/, ''),
            sourceRealm.url,
            JSON.stringify(diagnostics),
          ],
        },
      );

      let response = await request
        .get(`${new URL(sourceRealm.url).pathname}_indexing-errors`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(sourceRealm, ownerUserId, DEFAULT_PERMISSIONS)}`,
        );

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let entries = (
        response.body.data as Array<{
          type: string;
          id: string;
          attributes: {
            url: string;
            entryType: string;
            errorDoc?: unknown;
            frontmatterParseError?: {
              message: string;
              line?: number;
              column?: number;
            };
          };
        }>
      ).filter((e) => e.attributes.url === fileURL);
      assert.strictEqual(
        entries.length,
        1,
        'one frontmatter-error row reported',
      );
      let entry = entries[0];
      assert.strictEqual(entry.type, 'frontmatter-error', 'discriminator');
      assert.strictEqual(
        entry.id,
        `file::${fileURL}`,
        'id encodes both entry type and URL',
      );
      assert.strictEqual(
        entry.attributes.errorDoc,
        undefined,
        'no errorDoc on a healthy-but-unparseable-frontmatter row',
      );
      assert.deepEqual(
        entry.attributes.frontmatterParseError,
        frontmatterParseError,
        'frontmatterParseError payload included',
      );
    });

    test('surfaces tool-schema-error rows even when has_error is FALSE', async function (assert) {
      await sourceRealm.realmIndexUpdater.fullIndex();

      let fileURL = `${sourceRealm.url}skills/broken-tool/SKILL.md`;
      let toolSchemaErrors = [
        {
          module: `${sourceRealm.url}missing-tool`,
          name: 'default',
          message: 'module not found',
        },
      ];
      let diagnostics = { toolSchemaErrors };

      // A skill row that indexed cleanly (has_error = FALSE) but where a
      // frontmatter tool failed schema generation. Upsert keeps the test
      // re-runnable against the cached realm.
      await dbAdapter.execute(
        `INSERT INTO boxel_index
           (url, file_alias, type, generation, realm_url,
            has_error, error_doc, diagnostics, is_deleted)
         VALUES ($1, $2, 'file', 1, $3, FALSE, NULL, $4::jsonb, FALSE)
         ON CONFLICT (url, realm_url, type) DO UPDATE
         SET has_error = FALSE,
             error_doc = NULL,
             diagnostics = EXCLUDED.diagnostics,
             is_deleted = FALSE`,
        {
          bind: [
            fileURL,
            fileURL.replace(/\.md$/, ''),
            sourceRealm.url,
            JSON.stringify(diagnostics),
          ],
        },
      );

      let response = await request
        .get(`${new URL(sourceRealm.url).pathname}_indexing-errors`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(sourceRealm, ownerUserId, DEFAULT_PERMISSIONS)}`,
        );

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let entries = (
        response.body.data as Array<{
          type: string;
          id: string;
          attributes: {
            url: string;
            entryType: string;
            errorDoc?: unknown;
            toolSchemaErrors?: {
              module: string;
              name: string;
              message: string;
            }[];
          };
        }>
      ).filter((e) => e.attributes.url === fileURL);
      assert.strictEqual(
        entries.length,
        1,
        'one tool-schema-error row reported',
      );
      let entry = entries[0];
      assert.strictEqual(entry.type, 'tool-schema-error', 'discriminator');
      assert.strictEqual(
        entry.id,
        `file::${fileURL}`,
        'id encodes both entry type and URL',
      );
      assert.strictEqual(
        entry.attributes.errorDoc,
        undefined,
        'no errorDoc on a healthy row with tool schema failures',
      );
      assert.deepEqual(
        entry.attributes.toolSchemaErrors,
        toolSchemaErrors,
        'toolSchemaErrors payload included',
      );
    });

    test('emits both findings when a healthy row has broken links AND a frontmatter parse error', async function (assert) {
      await sourceRealm.realmIndexUpdater.fullIndex();

      let fileURL = `${sourceRealm.url}skills/both/SKILL.md`;
      let frontmatterParseError = {
        message: 'Implicit map keys need to be on a single line',
        line: 4,
        column: 3,
      };
      let brokenLinks = [
        {
          fieldName: 'related',
          reference: 'https://example.com/missing',
          kind: 'not-found',
        },
      ];
      let diagnostics = { frontmatterParseError, brokenLinks };

      // A healthy file row (has_error = FALSE) that carries two independent
      // findings at once. Neither should mask the other.
      await dbAdapter.execute(
        `INSERT INTO boxel_index
           (url, file_alias, type, generation, realm_url,
            has_error, error_doc, diagnostics, is_deleted)
         VALUES ($1, $2, 'file', 1, $3, FALSE, NULL, $4::jsonb, FALSE)
         ON CONFLICT (url, realm_url, type) DO UPDATE
         SET has_error = FALSE,
             error_doc = NULL,
             diagnostics = EXCLUDED.diagnostics,
             is_deleted = FALSE`,
        {
          bind: [
            fileURL,
            fileURL.replace(/\.md$/, ''),
            sourceRealm.url,
            JSON.stringify(diagnostics),
          ],
        },
      );

      let response = await request
        .get(`${new URL(sourceRealm.url).pathname}_indexing-errors`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(sourceRealm, ownerUserId, DEFAULT_PERMISSIONS)}`,
        );

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let entries = (
        response.body.data as Array<{
          type: string;
          id: string;
          attributes: {
            url: string;
            entryType: string;
            errorDoc?: unknown;
            brokenLinks?: Array<{ fieldName: string }>;
            frontmatterParseError?: { message: string };
          };
        }>
      ).filter((e) => e.attributes.url === fileURL);
      assert.strictEqual(
        entries.length,
        2,
        'one finding per class for the same row',
      );
      let byType = Object.fromEntries(entries.map((e) => [e.type, e]));

      let frontmatterEntry = byType['frontmatter-error'];
      assert.ok(frontmatterEntry, 'frontmatter-error finding present');
      assert.strictEqual(
        frontmatterEntry.id,
        `file::${fileURL}::frontmatter-error`,
        'multi-finding ids append the finding class to stay unique',
      );
      assert.deepEqual(
        frontmatterEntry.attributes.frontmatterParseError,
        frontmatterParseError,
        'frontmatterParseError payload on the frontmatter-error finding',
      );

      let brokenLinkEntry = byType['broken-link'];
      assert.ok(
        brokenLinkEntry,
        'broken-link finding is not hidden by the frontmatter error',
      );
      assert.strictEqual(
        brokenLinkEntry.id,
        `file::${fileURL}::broken-link`,
        'broken-link finding gets its own unique id',
      );
      assert.deepEqual(
        brokenLinkEntry.attributes.brokenLinks?.map((l) => l.fieldName),
        ['related'],
        'brokenLinks payload on the broken-link finding',
      );
    });
  });

  // The report on one write (`?touchedBy=<client request id>`): the write's
  // index jobs are found in the jobs table by the id the write sent, so the
  // report answers for that write alone, its dependents included, on any
  // replica.
  module('a report on one write', function (hooks) {
    let realmURL = testRealmURLFor('one-write/');
    let request: RealmRequest;
    let testRealm: Realm;
    let testRealmPath: string;
    let dbAdapter: import('@cardstack/postgres').PgAdapter;
    let publisher: import('@cardstack/runtime-common').QueuePublisher;
    let runner: import('@cardstack/runtime-common').QueueRunner;

    setupPermissionedRealmCached(hooks, {
      permissions: {
        [ownerUserId]: ['read', 'write', 'realm-owner'],
      },
      realmURL,
      fileSystem: {
        'person.gts': `
          import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          export class Person extends CardDef {
            @field firstName = contains(StringField);
            static isolated = class Isolated extends Component<typeof this> {
              <template><h1><@fields.firstName /></h1></template>
            }
          }
        `,
        'pet.gts': `
          import { contains, field, linksTo, CardDef, Component } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          import { Person } from "./person";
          export class Pet extends CardDef {
            @field petName = contains(StringField);
            @field owner = linksTo(() => Person);
            static isolated = class Isolated extends Component<typeof this> {
              <template><h1><@fields.petName /></h1><@fields.owner /></template>
            }
          }
        `,
        'person-1.json': {
          data: {
            type: 'card',
            attributes: { firstName: 'Mango' },
            meta: { adoptsFrom: { module: rri('./person'), name: 'Person' } },
          },
        },
        'pet-1.json': {
          data: {
            type: 'card',
            attributes: { petName: 'Van Gogh' },
            relationships: { owner: { links: { self: './person-1' } } },
            meta: { adoptsFrom: { module: rri('./pet'), name: 'Pet' } },
          },
        },
      },
      onRealmSetup(args) {
        testRealm = args.testRealm;
        testRealmPath = args.testRealmPath;
        dbAdapter = args.dbAdapter;
        publisher = args.publisher;
        runner = args.runner;
        request = withRealmPath(args.request, realmURL);
      },
    });

    testRowParity(() => ({ realm: testRealm, dbAdapter }));

    function auth() {
      return `Bearer ${createJWT(testRealm, ownerUserId, DEFAULT_PERMISSIONS)}`;
    }

    function report(touchedBy: string, waitMs?: number) {
      return request
        .get(
          `/_indexing-errors?touchedBy=${encodeURIComponent(touchedBy)}${
            waitMs !== undefined ? `&waitMs=${waitMs}` : ''
          }`,
        )
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', auth());
    }

    function reportOnEach(touchedBy: string[], waitMs: number) {
      return request
        .get(
          `/_indexing-errors?${touchedBy
            .map((id) => `touchedBy=${encodeURIComponent(id)}`)
            .join('&')}&waitMs=${waitMs}`,
        )
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', auth());
    }

    function patchPerson(firstName: string, clientRequestId: string) {
      return request
        .patch('/person-1')
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', auth())
        .set(SKIP_INDEX_WAIT_HEADER, 'true')
        .set('X-Boxel-Client-Request-Id', clientRequestId)
        .send({
          data: {
            type: 'card',
            attributes: { firstName },
            meta: { adoptsFrom: { module: rri('./person'), name: 'Person' } },
          },
        });
    }

    function writeSource(
      path: string,
      source: string,
      clientRequestId: string,
    ) {
      return request
        .post(`/${path}`)
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', auth())
        .set('X-Boxel-Client-Request-Id', clientRequestId)
        .send(source);
    }

    // A module whose class no longer exists: every card adopting from it
    // fails to index.
    const brokenPerson = `
      import { CardDef } from "@cardstack/base/card-api";
      export class SomeoneElse extends CardDef {}
    `;

    function findingURLs(body: { data: { attributes: { url: string } }[] }) {
      return body.data.map((finding) => finding.attributes.url);
    }

    test('a card write found by its id that indexed cleanly is clean', async function (assert) {
      let write = await patchPerson('Paper', 'clean-card-write');
      assert.strictEqual(write.status, 200, write.text);

      let response = await report('clean-card-write', 30_000);
      assert.strictEqual(response.status, 200, response.text);
      assert.deepEqual(response.body.data, [], 'no findings');
      assert.strictEqual(response.body.meta.write.outcome, 'clean');
      assert.strictEqual(
        response.body.meta.write.complete,
        undefined,
        'a report that followed all of it is not marked partial',
      );
      assert.strictEqual(
        response.body.meta.write.touchedBy,
        'clean-card-write',
      );
      assert.ok(
        response.body.meta.write.indexedURLs.includes(
          `${realmURL.href}person-1.json`,
        ),
        `the card is among what its indexing rewrote: ${JSON.stringify(response.body.meta.write.indexedURLs)}`,
      );
    });

    test('a card document written with an error is found by its id with its error', async function (assert) {
      let write = await writeSource(
        'broken-1.json',
        JSON.stringify({
          data: {
            type: 'card',
            attributes: {},
            meta: { adoptsFrom: { module: rri('./missing'), name: 'Missing' } },
          },
        }),
        'broken-card-write',
      );
      assert.strictEqual(write.status, 204, write.text);

      let response = await report('broken-card-write', 30_000);
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.meta.write.outcome, 'errors');
      assert.ok(
        findingURLs(response.body).includes(`${realmURL.href}broken-1.json`),
        `the card's error is reported: ${JSON.stringify(findingURLs(response.body))}`,
      );
    });

    // Seventeen finished index jobs for the write `clientRequestId` names, each
    // leaving a follow-up to the next, as a long run of follow-up passes
    // does: one more than a report follows. The first rewrote `firstURL`.
    async function seedLongChain(clientRequestId: string, firstURL: string) {
      let family = indexingConcurrencyGroup(realmURL.href);
      let seed = async (
        callers: { clientRequestId: string }[],
        invalidations: string[],
        followUpJobId?: number,
      ) => {
        let [{ id }] = (await dbAdapter.execute(
          `INSERT INTO jobs (job_type, concurrency_group, lane_family, timeout, priority, args, status, result, finished_at)
             VALUES ('incremental-index', $1, $2, 600, $3, $4::jsonb, 'resolved', $5::jsonb, NOW())
             RETURNING id`,
          {
            bind: [
              `${family}#user:${ownerUserId}`,
              family,
              userInitiatedPriority,
              JSON.stringify({
                realmURL: realmURL.href,
                changes: [],
                coalescedCallers: callers.map((caller, index) => ({
                  waiterId: `waiter-${index}`,
                  clientRequestId: caller.clientRequestId,
                  urls: [],
                  clientAuthored: null,
                  initiatedBy: ownerUserId,
                  announcesPass: false,
                })),
              }),
              JSON.stringify({
                invalidations,
                ignoreData: {},
                stats: {},
                phaseTimings:
                  followUpJobId === undefined ? {} : { followUpJobId },
              }),
            ],
          },
        )) as { id: number }[];
        return Number(id);
      };
      let next: number | undefined;
      for (let index = 0; index < 16; index++) {
        next = await seed([], [`${realmURL.href}person-1.json`], next);
      }
      await seed([{ clientRequestId }], [firstURL], next);
    }

    test('a write whose indexing took more jobs than one report follows is incomplete, not clean', async function (assert) {
      await seedLongChain('long-clean-write', `${realmURL.href}person-1.json`);

      let response = await report('long-clean-write', 0);
      assert.strictEqual(response.status, 200, response.text);
      assert.deepEqual(
        response.body.data,
        [],
        'no findings in what it followed',
      );
      assert.strictEqual(response.body.meta.write.outcome, 'incomplete');
      assert.false(response.body.meta.write.complete);
      assert.deepEqual(response.body.meta.write.indexedURLs, [
        `${realmURL.href}person-1.json`,
      ]);
    });

    test('a finding in the part of a long write that the report followed makes it errors, marked not complete', async function (assert) {
      let write = await writeSource(
        'broken-2.json',
        JSON.stringify({
          data: {
            type: 'card',
            attributes: {},
            meta: { adoptsFrom: { module: rri('./missing'), name: 'Missing' } },
          },
        }),
        'broken-write-before-long-one',
      );
      assert.strictEqual(write.status, 204, write.text);
      assert.strictEqual(
        (await report('broken-write-before-long-one', 30_000)).body.meta.write
          .outcome,
        'errors',
        'the broken card is indexed with its error',
      );
      await seedLongChain('long-broken-write', `${realmURL.href}broken-2.json`);

      let response = await report('long-broken-write', 0);
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.meta.write.outcome, 'errors');
      assert.false(response.body.meta.write.complete);
      assert.ok(
        findingURLs(response.body).includes(`${realmURL.href}broken-2.json`),
        `the card's error is reported: ${JSON.stringify(findingURLs(response.body))}`,
      );
    });

    test('a module write found by its id reports the errors on cards that use it, which were not written', async function (assert) {
      let write = await writeSource('person.gts', brokenPerson, 'module-write');
      assert.strictEqual(write.status, 204, write.text);

      let response = await report('module-write', 30_000);
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.meta.write.outcome, 'errors');
      let urls = findingURLs(response.body);
      assert.ok(
        urls.includes(`${realmURL.href}person-1.json`),
        `the dependent card's error is reported: ${JSON.stringify(urls)}`,
      );
    });

    test('a write whose indexing has not finished is pending within its wait', async function (assert) {
      let release = await holdIndexingLane(dbAdapter, realmURL.href, {
        priority: userInitiatedPriority,
      });
      try {
        let write = await patchPerson('Paper', 'held-write');
        assert.strictEqual(write.status, 200, write.text);

        let started = Date.now();
        let response = await report('held-write', 300);
        assert.strictEqual(response.status, 200, response.text);
        assert.strictEqual(response.body.meta.write.outcome, 'pending');
        assert.deepEqual(response.body.data, []);
        assert.ok(
          Date.now() - started < 5_000,
          'the report answered within its wait, not after indexing',
        );
      } finally {
        await release();
      }
      let response = await report('held-write', 30_000);
      assert.strictEqual(response.body.meta.write.outcome, 'clean');
    });

    test('a request that asks not to wait answers at once, whatever waitMs it names', async function (assert) {
      let release = await holdIndexingLane(dbAdapter, realmURL.href, {
        priority: userInitiatedPriority,
      });
      try {
        let write = await patchPerson('Paper', 'no-wait-write');
        assert.strictEqual(write.status, 200, write.text);
        let started = Date.now();
        let response = await report('no-wait-write', 30_000).set(
          SKIP_INDEX_WAIT_HEADER,
          'true',
        );
        assert.strictEqual(response.status, 200, response.text);
        assert.strictEqual(response.body.meta.write.outcome, 'pending');
        assert.ok(
          Date.now() - started < 5_000,
          'the report did not wait for the held indexing',
        );
      } finally {
        await release();
      }
    });

    test('a rendering of what the write indexed whose transient render failures used up their retries makes it errors, not clean', async function (assert) {
      let write = await patchPerson('Paper', 'stale-render-write');
      assert.strictEqual(write.status, 200, write.text);
      let response = await report('stale-render-write', 30_000);
      assert.strictEqual(response.body.meta.write.outcome, 'clean');
      // Any rendering job in flight lands first, so it cannot overwrite the
      // row this test stamps.
      await settlePrerenderHtmlJobs(dbAdapter, realmURL.href, {
        timeout: 60_000,
      });
      let cardURL = `${realmURL.href}person-1.json`;
      await dbAdapter.execute(
        `INSERT INTO prerendered_html (url, file_alias, realm_url, type, generation, diagnostics)
         VALUES ($1, $1, $2, 'instance', 0, $3::jsonb)
         ON CONFLICT (url, realm_url, type)
         DO UPDATE SET error_doc = NULL, diagnostics = EXCLUDED.diagnostics`,
        {
          bind: [
            cardURL,
            realmURL.href,
            JSON.stringify({
              transientRenderFailure: ['instance'],
              transientRenderFailureRenders:
                TRANSIENT_RENDER_FAILURE_RETRY_CAP + 1,
              transientRenderError: {
                status: 504,
                message: 'Render timed-out after 60000 ms',
              },
            }),
          ],
        },
      );

      response = await report('stale-render-write', 0);
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.meta.write.outcome, 'errors');
      assert.deepEqual(
        response.body.data.map(
          (finding: {
            type: string;
            attributes: { channel: string; url: string };
          }) =>
            `${finding.type}:${finding.attributes.channel}:${finding.attributes.url}`,
        ),
        [`transient-render-retries-exhausted:html:${cardURL}`],
      );
      assert.strictEqual(response.body.meta.transientRenderRetriesExhausted, 1);
    });

    test('two writes merged into one index job are each found by their own id', async function (assert) {
      let release = await holdIndexingLane(dbAdapter, realmURL.href, {
        priority: userInitiatedPriority,
      });
      try {
        assert.strictEqual(
          (await patchPerson('Paper', 'first-write')).status,
          200,
        );
        assert.strictEqual(
          (await writeSource('person.gts', brokenPerson, 'second-write'))
            .status,
          204,
        );
      } finally {
        await release();
      }
      for (let id of ['first-write', 'second-write']) {
        let response = await report(id, 30_000);
        assert.strictEqual(response.status, 200, response.text);
        assert.notStrictEqual(
          response.body.meta.write.outcome,
          'no-index-pass',
          `${id} is found`,
        );
        assert.notStrictEqual(response.body.meta.write.outcome, 'pending');
      }
    });

    test('several writes are reported on in one request, each by its own outcome', async function (assert) {
      assert.strictEqual(
        (await patchPerson('Paper', 'listed-clean')).status,
        200,
      );
      assert.strictEqual(
        (
          await writeSource(
            'broken-3.json',
            JSON.stringify({
              data: {
                type: 'card',
                attributes: {},
                meta: {
                  adoptsFrom: { module: rri('./missing'), name: 'Missing' },
                },
              },
            }),
            'listed-broken',
          )
        ).status,
        204,
      );
      assert.strictEqual(
        (await report('listed-clean', 30_000)).body.meta.write.outcome,
        'clean',
        'the clean write is indexed before the lane is held',
      );
      assert.strictEqual(
        (await report('listed-broken', 30_000)).body.meta.write.outcome,
        'errors',
        'the broken write is indexed before the lane is held',
      );
      await seedLongChain('listed-long', `${realmURL.href}person-1.json`);
      let release = await holdIndexingLane(dbAdapter, realmURL.href, {
        priority: userInitiatedPriority,
      });
      try {
        assert.strictEqual(
          (await patchPerson('Pencil', 'listed-held')).status,
          200,
        );
        let response = await reportOnEach(
          [
            'listed-held',
            'listed-broken',
            'listed-unknown',
            'listed-clean',
            'listed-long',
          ],
          300,
        );
        assert.strictEqual(response.status, 200, response.text);
        assert.strictEqual(response.body.meta.write, undefined);
        assert.deepEqual(
          response.body.meta.writes.map(
            (write: { touchedBy: string; outcome: string }) => [
              write.touchedBy,
              write.outcome,
            ],
          ),
          [
            ['listed-held', 'pending'],
            ['listed-broken', 'errors'],
            ['listed-unknown', 'no-index-pass'],
            ['listed-clean', 'clean'],
            ['listed-long', 'incomplete'],
          ],
        );
        assert.deepEqual(
          findingURLs(response.body),
          [`${realmURL.href}broken-3.json`],
          'the findings are those on what the writes rewrote',
        );
      } finally {
        await release();
      }

      for (let query of [
        'touchedBy=some-write&touchedBy=',
        Array.from({ length: 21 }, (_, n) => `touchedBy=write-${n}`).join('&'),
      ]) {
        let refused = await request
          .get(`/_indexing-errors?${query}`)
          .set('Accept', SupportedMimeType.JSONAPI)
          .set('Authorization', auth());
        assert.strictEqual(refused.status, 400, `${query}: ${refused.text}`);
      }
    });

    test('a write whose index job is rejected is index-failed', async function (assert) {
      await installSwapFailure(dbAdapter, realmURL.href);
      try {
        let write = await patchPerson('Paper', 'rejected-write');
        assert.strictEqual(write.status, 200, write.text);
        let response = await report('rejected-write', 30_000);
        assert.strictEqual(response.status, 200, response.text);
        assert.strictEqual(response.body.meta.write.outcome, 'index-failed');
        assert.ok(
          String(response.body.meta.write.failure).includes(
            'injected index swap failure',
          ),
          `the failure says why: ${response.body.meta.write.failure}`,
        );
      } finally {
        await removeSwapFailure(dbAdapter);
      }
    });

    test('a write made through one realm server is reported by another on the same database', async function (assert) {
      // A second realm server: the same realm, directory and database, with
      // nothing in its memory of the first one's index passes.
      let virtualNetwork = createVirtualNetwork();
      let { realm: peer } = await createRealm({
        dir: testRealmPath,
        definitionLookup: new CachingDefinitionLookup(
          dbAdapter,
          await getTestPrerenderer(),
          virtualNetwork,
          testCreatePrerenderAuth,
        ),
        realmURL: realmURL.href,
        permissions: { [ownerUserId]: ['read', 'write', 'realm-owner'] },
        virtualNetwork,
        publisher,
        runner,
        dbAdapter,
      });
      let askPeer = async (waitMs: number) => {
        let response = await peer.handle(
          new Request(
            `${realmURL.href}_indexing-errors?touchedBy=peer-write&waitMs=${waitMs}`,
            {
              headers: {
                Accept: SupportedMimeType.JSONAPI,
                Authorization: `Bearer ${createJWT(peer, ownerUserId, DEFAULT_PERMISSIONS)}`,
              },
            },
          ),
        );
        return (await response!.json()) as {
          data: { attributes: { url: string } }[];
          meta: { write: { outcome: string } };
        };
      };
      try {
        let release = await holdIndexingLane(dbAdapter, realmURL.href, {
          priority: userInitiatedPriority,
        });
        try {
          let write = await writeSource(
            'person.gts',
            brokenPerson,
            'peer-write',
          );
          assert.strictEqual(write.status, 204, write.text);
          assert.strictEqual(
            (await askPeer(300)).meta.write.outcome,
            'pending',
            'the peer sees the write pending, though it started no pass',
          );
        } finally {
          await release();
        }
        let answered = await askPeer(30_000);
        assert.strictEqual(answered.meta.write.outcome, 'errors');
        assert.ok(
          findingURLs(answered).includes(`${realmURL.href}person-1.json`),
          `the peer reports the dependent's error: ${JSON.stringify(findingURLs(answered))}`,
        );
      } finally {
        peer.__testOnlyClearCaches();
        peer.unsubscribe();
      }
    });

    test('a card delete is found by its id', async function (assert) {
      let removal = await request
        .delete('/person-1')
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', auth())
        .set('X-Boxel-Client-Request-Id', 'card-delete');
      assert.strictEqual(removal.status, 204, removal.text);

      let response = await report('card-delete', 30_000);
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.meta.write.outcome, 'clean');
      assert.ok(
        response.body.meta.write.indexedURLs.includes(
          `${realmURL.href}person-1.json`,
        ),
        `the removed card is among what its indexing rewrote: ${JSON.stringify(response.body.meta.write.indexedURLs)}`,
      );
    });

    test('a file delete is found by its id, with the errors on cards that used it', async function (assert) {
      let removal = await request
        .delete('/pet.gts')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', auth())
        .set('X-Boxel-Client-Request-Id', 'file-delete');
      assert.strictEqual(removal.status, 204, removal.text);

      let response = await report('file-delete', 30_000);
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.meta.write.outcome, 'errors');
      assert.ok(
        findingURLs(response.body).includes(`${realmURL.href}pet-1.json`),
        `the card adopting from it is reported: ${JSON.stringify(findingURLs(response.body))}`,
      );
    });

    test('an id no index job carries has no index pass, and a filter that is not well formed is refused', async function (assert) {
      let response = await report('no-such-write', 0);
      assert.strictEqual(response.status, 200, response.text);
      assert.deepEqual(response.body.data, []);
      assert.strictEqual(response.body.meta.write.outcome, 'no-index-pass');

      for (let query of [
        'touchedBy=some-write&waitMs=-1',
        'touchedBy=some-write&waitMs=abc',
        'touchedBy=some-write&waitMs=60001',
        'waitMs=100',
        'touchedBy=',
      ]) {
        let refused = await request
          .get(`/_indexing-errors?${query}`)
          .set('Accept', SupportedMimeType.JSONAPI)
          .set('Authorization', auth());
        assert.strictEqual(refused.status, 400, `${query}: ${refused.text}`);
      }
    });
  });
});
