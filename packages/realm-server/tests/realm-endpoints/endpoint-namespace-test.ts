import QUnit from 'qunit';
const { module, test } = QUnit;
import type { Test, SuperTest } from 'supertest';
import { basename } from 'path';
import type { LocalPath, Realm } from '@cardstack/runtime-common';
import { SupportedMimeType } from '@cardstack/runtime-common';
import {
  setupPermissionedRealmCached,
  createJWT,
  grafanaSecret,
} from '../helpers/index.ts';

// The realm's `_` namespace belongs to its endpoints (ADR 058): nothing is
// written or removed beneath a `_`-prefixed name at the realm's root,
// whichever route names it.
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

    test('the card+source, binary and /_atomic writes refuse a `_` path, and a `_` segment deeper in a path is not reserved', async function (assert) {
      let source = await request
        .post('/_foo/notes.md')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', writer())
        .send('# notes');
      assert.strictEqual(source.status, 400, source.text);

      let binary = await request
        .post('/_foo/logo.png')
        .set('Accept', SupportedMimeType.OctetStream)
        .set('Content-Type', 'application/octet-stream')
        .set('Authorization', writer())
        .send(Buffer.from([137, 80, 78, 71]));
      assert.strictEqual(binary.status, 400, binary.text);

      let nested = await request
        .post('/foo/_drafts/notes.md')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', writer())
        .send('# drafts');
      assert.strictEqual(nested.status, 204, nested.text);
      assert.true(await stored('foo/_drafts/notes.md'));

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
      assert.false(await stored('_foo/logo.png'));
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
      assert.strictEqual(response.body.errors?.[0]?.title, 'Reserved path');
      assert.false(await stored('_foo/minted.json'));
    });

    test('nothing in the namespace is updated or removed, whichever route names it', async function (assert) {
      // No route stores a file there; one is written directly so each refusal
      // has something it would otherwise change.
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

      for (let [path, accept] of [
        ['/_legacy/CardDef/old.json', SupportedMimeType.CardSource],
        ['/_legacy/CardDef/old', SupportedMimeType.CardJson],
      ]) {
        let removal = await request
          .delete(path)
          .set('Accept', accept)
          .set('Authorization', writer());
        assert.strictEqual(removal.status, 400, `${accept}: ${removal.text}`);
      }

      let operation = await request
        .post('/_operations')
        .set('Accept', SupportedMimeType.BoxelOperations)
        .set('Content-Type', SupportedMimeType.BoxelOperations)
        .set('Authorization', writer())
        .send(
          JSON.stringify({
            'boxel:operations': [
              {
                op: 'invoke',
                'boxel:name': 'delete',
                href: './_legacy/CardDef/old',
              },
            ],
          }),
        );
      assert.strictEqual(operation.status, 422, operation.text);
      assert.strictEqual(operation.body.errors?.[0]?.title, 'Reserved path');

      assert.true(
        await stored('_legacy/CardDef/old.json'),
        'the file is untouched',
      );
    });

    test('an operator lists and removes the files a realm already holds in the namespace', async function (assert) {
      // Stored the way a realm came to hold one before the namespace was
      // reserved; a nested `_` directory is outside it and stays.
      await testRealm.write(
        '_legacy/CardDef/old.json',
        JSON.stringify({ data: card('Old') }),
      );
      await testRealm.write('_notes.md', '# notes');
      await testRealm.write('foo/_drafts/keep.md', '# keep');

      let operatorRequest = (query: string) =>
        request
          .post(
            `/_grafana-remove-endpoint-namespace-files?realm=${encodeURIComponent(testRealm.url)}${query}`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`);

      let before = await request
        .get('/_legacy/CardDef/old')
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', writer());
      assert.strictEqual(before.status, 200, 'the index serves it beforehand');

      let listed = await operatorRequest('');
      assert.strictEqual(listed.status, 200, listed.text);
      assert.deepEqual(listed.body, {
        realm: testRealm.url,
        removed: false,
        files: ['_legacy/CardDef/old.json', '_notes.md'],
      });
      assert.true(
        await stored('_notes.md'),
        'listing leaves the files in place',
      );

      let removed = await operatorRequest('&confirm=true');
      assert.strictEqual(removed.status, 200, removed.text);
      assert.deepEqual(removed.body.files, [
        '_legacy/CardDef/old.json',
        '_notes.md',
      ]);
      assert.false(await stored('_legacy/CardDef/old.json'));
      assert.false(await stored('_notes.md'));
      assert.true(await stored('foo/_drafts/keep.md'));

      let served = await request
        .get('/_legacy/CardDef/old')
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', writer());
      assert.strictEqual(served.status, 404, 'the index no longer serves it');

      let unauthorized = await request.post(
        `/_grafana-remove-endpoint-namespace-files?realm=${encodeURIComponent(testRealm.url)}&confirm=true`,
      );
      assert.strictEqual(unauthorized.status, 401);
    });
  });
});
