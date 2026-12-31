import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Realm } from '@cardstack/runtime-common';
import { SupportedMimeType } from '@cardstack/runtime-common';

import {
  createJWT,
  setupPermissionedRealmCached,
  testRealmURLFor,
  type RealmRequest,
  withRealmPath,
} from '../helpers/index.ts';

const OWNER = '@mango:localhost';
const READER = '@reader:localhost';
const STRANGER = '@stranger:localhost';

interface ModuleDefinitionsDocument {
  data: {
    type: string;
    id: string;
    attributes: {
      module: string;
      exports: { name: string; kind: string; displayName: string | null }[];
    };
  };
}

module(`realm-endpoints/${basename(import.meta.filename)}`, function (hooks) {
  let realmURL = testRealmURLFor('test/');
  let request: RealmRequest;
  let testRealm: Realm;

  setupPermissionedRealmCached(hooks, {
    permissions: {
      [OWNER]: ['read', 'write', 'realm-owner'],
      [READER]: ['read'],
    },
    realmURL,
    fileSystem: {
      'pet.gts': `
        import { contains, field, CardDef, FieldDef } from "@cardstack/base/card-api";
        import { FileDef } from "@cardstack/base/file-api";
        import StringField from "@cardstack/base/string";
        export class Pet extends CardDef {
          static displayName = 'Pet';
          @field name = contains(StringField);
        }
        export class Collar extends FieldDef {
          @field color = contains(StringField);
        }
        export class PetPhoto extends FileDef {
          static displayName = 'Pet Photo';
        }
        export function petName(pet: Pet) {
          return pet.name;
        }
      `,
      'animals/dog.gts': `
        import { CardDef } from "@cardstack/base/card-api";
        export class Dog extends CardDef {
          static displayName = 'Dog';
        }
      `,
      'imports-missing.gts': `
        import { CardDef } from "@cardstack/base/card-api";
        import { Thing } from "./no-such-file";
        export class Holder extends CardDef {
          static thing = Thing;
        }
      `,
      'broken.gts': `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        export class Broken extends CardDef {
          @field title = contains(NoSuchField);
        }
      `,
    },
    onRealmSetup({ testRealm: realm, request: req }) {
      testRealm = realm;
      request = withRealmPath(req, realmURL);
    },
  });

  function read(query: string, user = READER) {
    return request
      .get(`/_module-definitions?${query}`)
      .set('Accept', SupportedMimeType.JSONAPI)
      .set(
        'Authorization',
        `Bearer ${createJWT(testRealm, user, user === STRANGER ? [] : ['read'])}`,
      );
  }

  test('a reader gets every type a module exports, with its kind, and no other export', async function (assert) {
    let response = await read('module=pet');
    assert.strictEqual(response.status, 200, response.text);
    assert.strictEqual(
      response.headers['content-type'],
      SupportedMimeType.JSONAPI,
    );
    let { data } = response.body as ModuleDefinitionsDocument;
    assert.strictEqual(data.type, 'module-definitions');
    assert.strictEqual(data.id, `${realmURL.href}pet`);
    assert.deepEqual(data.attributes.exports, [
      { name: 'Collar', kind: 'field-def', displayName: null },
      { name: 'Pet', kind: 'card-def', displayName: 'Pet' },
      { name: 'PetPhoto', kind: 'file-def', displayName: 'Pet Photo' },
    ]);
  });

  test("the module's URL and its file name read the same module", async function (assert) {
    for (let module of [`${realmURL.href}pet`, `${realmURL.href}pet.gts`]) {
      let response = await read(`module=${encodeURIComponent(module)}`);
      assert.strictEqual(response.status, 200, `${module}: ${response.text}`);
      assert.deepEqual(
        (response.body as ModuleDefinitionsDocument).data.attributes.exports
          .map((e) => e.name)
          .sort(),
        ['Collar', 'Pet', 'PetPhoto'],
      );
    }
  });

  test('a module in a directory is read by its path', async function (assert) {
    let response = await read('module=animals/dog');
    assert.strictEqual(response.status, 200, response.text);
    let { data } = response.body as ModuleDefinitionsDocument;
    assert.strictEqual(data.id, `${realmURL.href}animals/dog`);
    assert.deepEqual(data.attributes.exports, [
      { name: 'Dog', kind: 'card-def', displayName: 'Dog' },
    ]);
  });

  test('a caller the realm does not let read is refused', async function (assert) {
    let response = await read('module=pet', STRANGER);
    assert.strictEqual(response.status, 403, response.text);
  });

  test('a request without a module is a bad request', async function (assert) {
    let response = await read('');
    assert.strictEqual(response.status, 400, response.text);
  });

  test('a module outside the realm is a bad request', async function (assert) {
    for (let module of [
      '../elsewhere/pet',
      '@cardstack/base/card-api',
      `${realmURL.href}%2e%2e/elsewhere/pet`,
    ]) {
      let response = await read(`module=${encodeURIComponent(module)}`);
      assert.strictEqual(response.status, 400, `${module}: ${response.text}`);
    }
  });

  test('a module that does not exist is not found', async function (assert) {
    let response = await read('module=no-such-module');
    assert.strictEqual(response.status, 404, response.text);
    assert.true(response.text.includes('is not a module'), response.text);
  });

  test('a module that does not load is unprocessable, with why', async function (assert) {
    let response = await read('module=broken');
    assert.strictEqual(response.status, 422, response.text);
    assert.true(response.text.includes('did not load'), response.text);
  });

  // The module exists, so it is not the route's 404, even though what failed
  // was a 404 for one of its imports.
  test('a module that imports a missing file is unprocessable, not missing', async function (assert) {
    let response = await read('module=imports-missing');
    assert.strictEqual(response.status, 422, response.text);
    assert.true(response.text.includes('did not load'), response.text);
  });
});
