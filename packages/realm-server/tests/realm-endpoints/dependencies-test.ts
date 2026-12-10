import QUnit from 'qunit';
const { module, test } = QUnit;
import type { SuperTest, Test } from 'supertest';
import { basename } from 'path';
import type { Realm } from '@cardstack/runtime-common';
import { SupportedMimeType } from '@cardstack/runtime-common';
import type { RealmHttpServer as Server } from '../../server.ts';
import { closeServer, setupPermissionedRealmCached } from '../helpers/index.ts';

module(`realm-endpoints/${basename(import.meta.filename)}`, function (hooks) {
  let testRealm: Realm;
  let testRealmHttpServer: Server;
  let request: SuperTest<Test>;
  function onRealmSetup({
    testRealm: realm,
    testRealmHttpServer: server,
    request: req,
  }: {
    testRealm: Realm;
    testRealmHttpServer: Server;
    request: SuperTest<Test>;
  }) {
    testRealm = realm;
    testRealmHttpServer = server;
    request = req;
  }

  hooks.afterEach(async function () {
    await closeServer(testRealmHttpServer);
  });

  setupPermissionedRealmCached(hooks, {
    fixture: 'blank',
    permissions: {
      '*': ['read'],
    },
    onRealmSetup,
  });

  test('returns resource index entries for an existing file', async function (assert) {
    await testRealm.write(
      'dependencies-card.gts',
      `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        export class ResourceIndexCard extends CardDef {
          @field title = contains(StringField);
        }
      `,
    );
    await testRealm.realmIndexUpdater.fullIndex();

    let targetUrl = `${testRealm.url}dependencies-card.gts`;
    let response = await request
      .get(`/_dependencies?url=${encodeURIComponent(targetUrl)}&type=file`)
      .set('Accept', SupportedMimeType.JSONAPI);

    assert.strictEqual(response.status, 200, 'HTTP 200 status');
    assert.true(response.body.data.length > 0, 'returns at least one entry');

    let entry = response.body.data.find(
      (candidate: any) => candidate.attributes?.entryType === 'file',
    );
    assert.ok(entry, 'returns file entry');
    assert.strictEqual(entry.id, targetUrl);
    assert.strictEqual(entry.attributes.canonicalUrl, targetUrl);
    assert.strictEqual(entry.attributes.realmUrl, testRealm.url);
    assert.strictEqual(entry.attributes.entryType, 'file');
    assert.false(entry.attributes.hasError);
    assert.true(
      entry.attributes.dependencies.includes('@cardstack/base/card-api'),
      'includes consumed card-api module dependency',
    );
    assert.false(
      entry.attributes.dependencies.includes(targetUrl),
      'self url is excluded from dependencies',
    );
  });

  test("answers a card's dependencies after the indexing a module edit starts", async function (assert) {
    await testRealm.write('helper.gts', `export const label = 'Gadget';`);
    await testRealm.write(
      'gadget.gts',
      `
        import { CardDef } from "@cardstack/base/card-api";
        export class Gadget extends CardDef {}
      `,
    );
    await testRealm.write(
      'Gadget/one.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: {},
          meta: { adoptsFrom: { module: '../gadget', name: 'Gadget' } },
        },
      }),
    );
    await testRealm.realmIndexUpdater.fullIndex();

    await testRealm.write(
      'gadget.gts',
      `
        import { CardDef } from "@cardstack/base/card-api";
        import { label } from "./helper";
        export class Gadget extends CardDef {
          static displayName = label;
        }
      `,
      // The write answers ahead of its indexing, so the indexing is in flight
      // when the dependencies are asked for.
      { waitForIndex: false },
    );

    let cardUrl = `${testRealm.url}Gadget/one`;
    let response = await request
      .get(`/_dependencies?url=${encodeURIComponent(cardUrl)}`)
      .set('Accept', SupportedMimeType.JSONAPI);

    assert.strictEqual(response.status, 200, 'HTTP 200 status');
    let entry = response.body.data.find(
      (candidate: any) => candidate.attributes?.entryType === 'instance',
    );
    assert.ok(entry, 'returns the instance entry');
    assert.true(
      entry.attributes.dependencies.some((dep: string) =>
        /\/helper(\.gts)?$/.test(dep),
      ),
      'the card depends on the module its adopted module imports',
    );
  });

  test('returns empty array for unknown resources', async function (assert) {
    let response = await request
      .get(
        `/_dependencies?url=${encodeURIComponent(`${testRealm.url}missing-resource.gts`)}`,
      )
      .set('Accept', SupportedMimeType.JSONAPI);

    assert.strictEqual(response.status, 200, 'HTTP 200 status');
    assert.deepEqual(
      response.body.data,
      [],
      'missing resource returns an empty array',
    );
  });

  test('returns bad request when url parameter is missing', async function (assert) {
    let response = await request
      .get('/_dependencies')
      .set('Accept', SupportedMimeType.JSONAPI);

    assert.strictEqual(response.status, 400, 'HTTP 400 status');

    assert.strictEqual(
      response.body.errors?.[0]?.message,
      'The request is missing the url query parameter',
    );
  });
});
