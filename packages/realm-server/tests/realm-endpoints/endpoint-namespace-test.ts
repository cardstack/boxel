import QUnit from 'qunit';
const { module, test } = QUnit;
import type { Test, SuperTest } from 'supertest';
import { basename } from 'path';
import type { LocalPath, Realm } from '@cardstack/runtime-common';
import { SupportedMimeType } from '@cardstack/runtime-common';
import { setupPermissionedRealmCached, createJWT } from '../helpers/index.ts';

// The realm's `_` namespace belongs to its endpoints (ADR 058): no write
// stores anything beneath a `_`-prefixed name at the realm's root, whichever
// route names it, while reads and removals still reach a file stored there
// before the reservation.
module(`realm-endpoints/${basename(import.meta.filename)}`, function () {
  module('writes in the endpoint namespace', function (hooks) {
    let testRealm: Realm;
    let request: SuperTest<Test>;

    setupPermissionedRealmCached(hooks, {
      fixture: 'blank',
      permissions: {
        mary: ['read', 'write'],
        '@node-test_realm:localhost': ['read', 'realm-owner'],
      },
      onRealmSetup: (args: { testRealm: Realm; request: SuperTest<Test> }) => {
        testRealm = args.testRealm;
        request = args.request;
      },
    });

    let writer = () =>
      `Bearer ${createJWT(testRealm, 'mary', ['read', 'write'])}`;
    let card = (title: string) => ({
      type: 'card',
      attributes: { title },
      meta: {
        adoptsFrom: {
          module: 'https://cardstack.com/base/card-api',
          name: 'CardDef',
        },
      },
    });
    let stored = async (path: string) =>
      (await testRealm.operationCore.readFileAsText(path as LocalPath)) !==
      undefined;

    test('a card+json create beneath a `_` directory is refused, and one beneath an ordinary directory is not', async function (assert) {
      let refused = await request
        .post('/_foo/')
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', writer())
        .send(JSON.stringify({ data: { ...card('Hidden'), lid: 'hidden' } }));
      assert.strictEqual(refused.status, 400, refused.text);
      assert.false(
        await stored('_foo/CardDef/hidden.json'),
        'nothing is written beneath _foo/',
      );

      let created = await request
        .post('/foo/')
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', writer())
        .send(JSON.stringify({ data: { ...card('Shown'), lid: 'shown' } }));
      assert.strictEqual(created.status, 201, created.text);
      assert.true(await stored('foo/CardDef/shown.json'));
    });

    test('the card+source write and /_atomic refuse a `_` path', async function (assert) {
      let source = await request
        .post('/_foo/notes.md')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', writer())
        .send('# notes');
      assert.strictEqual(source.status, 400, source.text);

      let atomic = await request
        .post('/_atomic')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', writer())
        .send(
          JSON.stringify({
            'atomic:operations': [
              {
                op: 'add',
                href: '_foo/CardDef/atomic.json',
                data: card('Atomic'),
              },
            ],
          }),
        );
      assert.strictEqual(atomic.status, 422, atomic.text);
      assert.strictEqual(atomic.body.errors?.[0]?.title, 'Reserved path');

      assert.false(await stored('_foo/notes.md'));
      assert.false(await stored('_foo/CardDef/atomic.json'));
    });

    test('an /_operations create at a `_` creation path is refused', async function (assert) {
      let response = await request
        .post('/_operations')
        .set('Accept', SupportedMimeType.BoxelOperations)
        .set('Content-Type', SupportedMimeType.BoxelOperations)
        .set('Authorization', writer())
        .send(
          JSON.stringify({
            'boxel:operations': [
              {
                op: 'invoke',
                'boxel:name': 'create',
                'boxel:creationPath': '_foo/minted',
                data: card('Minted'),
              },
            ],
          }),
        );
      assert.strictEqual(response.status, 422, response.text);
      assert.false(await stored('_foo/minted.json'));
    });

    test('a card stored before the reservation is read and removed, but not updated', async function (assert) {
      await testRealm.write(
        '_legacy/CardDef/old.json',
        JSON.stringify({ data: card('Old') }),
      );

      let patch = await request
        .patch('/_legacy/CardDef/old')
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', writer())
        .send(JSON.stringify({ data: card('New') }));
      assert.strictEqual(patch.status, 400, patch.text);

      let read = await request
        .get('/_legacy/CardDef/old.json')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', writer());
      assert.strictEqual(read.status, 200, read.text);
      assert.strictEqual(JSON.parse(read.text).data.attributes.title, 'Old');

      let removal = await request
        .delete('/_legacy/CardDef/old.json')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', writer());
      assert.strictEqual(removal.status, 204, removal.text);
      assert.false(await stored('_legacy/CardDef/old.json'));
    });
  });
});
