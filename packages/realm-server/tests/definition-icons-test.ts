import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Test, SuperTest } from 'supertest';
import {
  param,
  query,
  rri,
  type Expression,
  type Realm,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { LIVE_SEARCH_CACHE_HEADER } from '../handlers/handle-search.ts';
import {
  setupPermissionedRealmCached,
  testRealmURLFor,
  withRealmPath,
  type RealmRequest,
} from './helpers/index.ts';

const STORED_ICON = '<svg data-icon="stored"></svg>';
const NEWER_ICON = '<svg data-icon="newer"></svg>';
const OTHER_REALM = testRealmURLFor('other/').href;

// A type's icon as each reader serves it, with one stored for the definition
// (`definition_icons`), with one only on the type's rows, and with both.
module(basename(import.meta.filename), function () {
  module('icons stored for definitions', function (hooks) {
    let realmURL = testRealmURLFor('test/');
    let testRealm: Realm;
    let dbAdapter: PgAdapter;
    let request: RealmRequest;
    let serverRequest: SuperTest<Test>;
    let personKey = `${realmURL.href}person/Person`;
    let petKey = `${realmURL.href}pet/Pet`;

    setupPermissionedRealmCached(hooks, {
      realmURL,
      permissions: { '*': ['read'] },
      fileSystem: {
        'person.gts': `
          import { contains, field, CardDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          export class Person extends CardDef {
            static displayName = 'Person';
            @field firstName = contains(StringField);
          }
        `,
        'pet.gts': `
          import { CardDef } from "@cardstack/base/card-api";
          export class Pet extends CardDef {
            static displayName = 'Pet';
          }
        `,
        'john.json': {
          data: {
            attributes: { firstName: 'John' },
            meta: { adoptsFrom: { module: rri('./person'), name: 'Person' } },
          },
        },
        'mango.json': {
          data: {
            attributes: {},
            meta: { adoptsFrom: { module: rri('./pet'), name: 'Pet' } },
          },
        },
        'hello.md': '# Hello',
      },
      onRealmSetup(args: {
        testRealm: Realm;
        dbAdapter: PgAdapter;
        request: SuperTest<Test>;
      }) {
        testRealm = args.testRealm;
        dbAdapter = args.dbAdapter;
        serverRequest = args.request;
        request = withRealmPath(args.request, realmURL);
      },
    });

    let clock = 1_700_000_000_000;
    async function storeIcon(
      typeKey: string,
      iconHtml: string,
      {
        realm = realmURL.href,
        moduleURL = `${typeKey.slice(0, typeKey.lastIndexOf('/'))}.gts`.replace(
          realmURL.href,
          realm,
        ),
      }: { realm?: string; moduleURL?: string } = {},
    ) {
      await query(dbAdapter, [
        `INSERT INTO definition_icons (type_key, realm_url, module_url, icon_html, source_hash, rendered_at) VALUES (`,
        param(typeKey),
        ',',
        param(realm),
        ',',
        param(moduleURL),
        ',',
        param(iconHtml),
        `, 'source-hash',`,
        param(clock++),
        `) ON CONFLICT ON CONSTRAINT definition_icons_pkey DO UPDATE SET
             realm_url = EXCLUDED.realm_url, module_url = EXCLUDED.module_url, icon_html = EXCLUDED.icon_html, rendered_at = EXCLUDED.rendered_at`,
      ] as Expression);
    }

    async function storedTypes(): Promise<string[]> {
      let rows = (await query(dbAdapter, [
        `SELECT type_key FROM definition_icons ORDER BY type_key`,
      ])) as { type_key: string }[];
      return rows.map(({ type_key }) => type_key);
    }

    async function clearRowIcons() {
      await query(dbAdapter, [`UPDATE boxel_index SET icon_html = NULL`]);
      for (let arm of ['instances', 'files']) {
        await query(dbAdapter, [
          `UPDATE realm_meta SET value = jsonb_set(value, '{${arm}}', (
             SELECT COALESCE(jsonb_agg(entry || '{"icon_html": null}'::jsonb), '[]'::jsonb)
             FROM jsonb_array_elements(value->'${arm}') AS entry))`,
        ]);
      }
    }

    function search(headers: Record<string, string> = {}) {
      return serverRequest
        .post('/_federated-search')
        .set('Accept', 'application/vnd.card+json')
        .set('Content-Type', 'application/json')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set(headers)
        .send({ realms: [realmURL.href], fields: { entry: ['html'] } });
    }
    function iconOf(body: any, typeKey: string): string | undefined {
      return body.included?.find(
        (resource: any) => resource.type === 'icon' && resource.id === typeKey,
      )?.attributes.iconHtml;
    }
    async function searchedIcon(typeKey: string) {
      return iconOf(JSON.parse((await search()).text), typeKey);
    }
    async function summaryIcon(typeKey: string): Promise<string | undefined> {
      let response = await request
        .get('/_types')
        .set('Accept', 'application/json');
      return response.body.data.find((entry: any) => entry.id === typeKey)
        ?.attributes.iconHTML;
    }
    function cardHtml(headers: Record<string, string> = {}) {
      return request
        .get('/john')
        .set('Accept', 'application/vnd.card+html')
        .set(headers);
    }

    // The type key of the realm's markdown file, which the base realm defines.
    async function fileTypeKey(): Promise<string> {
      let [row] = (await query(dbAdapter, [
        `SELECT types->>0 AS type FROM boxel_index WHERE type = 'file' AND url =`,
        param(`${realmURL.href}hello.md`),
      ])) as { type: string }[];
      return row.type;
    }

    test('with an icon only on the rows, every reader serves the rows', async function (assert) {
      for (let typeKey of [personKey, await fileTypeKey()]) {
        let searched = await searchedIcon(typeKey);
        assert.true(
          searched?.startsWith('<svg'),
          `a search serves the icon of ${typeKey}`,
        );
        assert.strictEqual(
          await summaryIcon(typeKey),
          searched,
          'and the type summary serves the same one',
        );
      }
      assert.true(
        /^"\d+:\d+"$/.test((await cardHtml()).get('etag') ?? ''),
        'the card+html validator names no icon',
      );
    });

    test('with an icon on both, every reader serves the stored one', async function (assert) {
      let fileKey = await fileTypeKey();
      await storeIcon(personKey, STORED_ICON);
      await storeIcon(fileKey, STORED_ICON, {
        moduleURL: `${realmURL.href}markdown.gts`,
      });
      for (let typeKey of [personKey, fileKey]) {
        assert.strictEqual(await searchedIcon(typeKey), STORED_ICON);
        assert.strictEqual(await summaryIcon(typeKey), STORED_ICON);
      }
      let petIcon = await searchedIcon(petKey);
      assert.true(petIcon?.startsWith('<svg'));
      assert.notStrictEqual(
        petIcon,
        STORED_ICON,
        'a type with none stored keeps the icon of its rows',
      );
    });

    test('with an icon only stored, every reader serves it', async function (assert) {
      await clearRowIcons();
      await storeIcon(personKey, STORED_ICON);
      assert.strictEqual(await searchedIcon(personKey), STORED_ICON);
      assert.strictEqual(await summaryIcon(personKey), STORED_ICON);
      assert.strictEqual(
        await searchedIcon(petKey),
        undefined,
        'a type with no icon anywhere has none',
      );
    });

    test("a definition's stored icon is left out unless its realm is this one or readable by everyone", async function (assert) {
      let rowIcon = await searchedIcon(personKey);
      await storeIcon(personKey, STORED_ICON, { realm: OTHER_REALM });
      await query(dbAdapter, [
        `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner) VALUES (`,
        param(OTHER_REALM),
        `, '@someone:localhost', TRUE, FALSE, FALSE)`,
      ] as Expression);
      assert.strictEqual(await searchedIcon(personKey), rowIcon);
      assert.strictEqual(await summaryIcon(personKey), rowIcon);

      await query(dbAdapter, [
        `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner) VALUES (`,
        param(OTHER_REALM),
        `, '*', TRUE, FALSE, FALSE)`,
      ] as Expression);
      assert.strictEqual(await searchedIcon(personKey), STORED_ICON);
      assert.strictEqual(await summaryIcon(personKey), STORED_ICON);

      await query(dbAdapter, [
        `INSERT INTO realm_metadata (url, archived_at) VALUES (`,
        param(OTHER_REALM),
        `, NOW())`,
      ] as Expression);
      assert.strictEqual(
        await searchedIcon(personKey),
        rowIcon,
        'an archived realm is readable by no one',
      );
      assert.strictEqual(await summaryIcon(personKey), rowIcon);
    });

    test('a card+html validator moves with the stored icon', async function (assert) {
      let etags: string[] = [(await cardHtml()).get('etag') ?? ''];
      for (let icon of [STORED_ICON, NEWER_ICON]) {
        await storeIcon(personKey, icon);
        let response = await cardHtml({ 'If-None-Match': etags.join(', ') });
        assert.strictEqual(
          response.status,
          200,
          'no validator from before the change matches',
        );
        let body = JSON.parse(response.text);
        assert.strictEqual(iconOf(body, personKey), icon);
        let etag = response.get('etag') ?? '';
        let version = body.included.find(
          (resource: any) => resource.type === 'icon',
        ).meta.version;
        assert.true(
          etag.endsWith(`:icon-${version}"`),
          `the validator names the version the client is sent, got ${etag}`,
        );
        assert.strictEqual(
          (await cardHtml({ 'If-None-Match': etag })).status,
          304,
          'the current validator matches',
        );
        etags.push(etag);
      }

      await storeIcon(personKey, NEWER_ICON);
      assert.strictEqual(
        (await cardHtml({ 'If-None-Match': etags[2] })).status,
        304,
        'storing the same markup again leaves the validator alone',
      );
    });

    test('a cached live search is not served once an icon it shows changes', async function (assert) {
      await search();
      let cached = await search();
      assert.strictEqual(cached.headers[LIVE_SEARCH_CACHE_HEADER], 'hit');

      await storeIcon(personKey, STORED_ICON);
      assert.strictEqual(await searchedIcon(personKey), STORED_ICON);
      await storeIcon(personKey, NEWER_ICON);
      assert.strictEqual(await searchedIcon(personKey), NEWER_ICON);
      await query(dbAdapter, [`DELETE FROM definition_icons`]);
      assert.notStrictEqual(await searchedIcon(personKey), NEWER_ICON);

      await search();
      await storeIcon(petKey, STORED_ICON, { realm: OTHER_REALM });
      assert.strictEqual(
        (await search()).headers[LIVE_SEARCH_CACHE_HEADER],
        'hit',
        'an icon the search may not show leaves the cached body in place',
      );
    });

    test("a render's cached search is revalidated once an icon it shows changes", async function (assert) {
      let headers = {
        'x-boxel-during-prerender': 'true',
        'x-boxel-job-id': '77.1',
        'x-boxel-consuming-realm': realmURL.href,
      };
      let etag = (await search(headers)).get('etag') ?? '';
      assert.strictEqual(
        (await search({ ...headers, 'If-None-Match': etag })).status,
        304,
      );
      await storeIcon(personKey, STORED_ICON);
      let response = await search({ ...headers, 'If-None-Match': etag });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(
        iconOf(JSON.parse(response.text), personKey),
        STORED_ICON,
      );
    });

    test("deleting a module deletes its definitions' stored icons", async function (assert) {
      await storeIcon(personKey, STORED_ICON);
      await storeIcon(petKey, STORED_ICON);

      await testRealm.write('person.gts', 'export class Person extends {');
      await testRealm.indexing();
      assert.deepEqual(
        await storedTypes(),
        [personKey, petKey],
        'a module that stops parsing keeps its icon',
      );

      await testRealm.delete('person.gts');
      await testRealm.indexing();
      assert.deepEqual(
        await storedTypes(),
        [petKey],
        "a deleted module's icon goes and another module's stays",
      );
    });
  });
});
