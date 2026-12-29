import QUnit from 'qunit';
const { module, test } = QUnit;
import { writeFileSync } from 'fs';
import { basename, join } from 'path';
import type { Realm } from '@cardstack/runtime-common';
import { SupportedMimeType } from '@cardstack/runtime-common';
import { requestDefinitionLookup } from '@cardstack/runtime-common/card-operations';
import { FilterRefersToNonexistentTypeError } from '@cardstack/runtime-common/definition-lookup';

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

interface DefinitionDocument {
  data: {
    type: string;
    id: string;
    attributes: {
      module: string;
      name: string;
      kind: string;
      displayName: string | null;
      fields: {
        name: string;
        type: string;
        fieldOrCard: { module: string; name: string };
        isPrimitive: boolean;
        isComputed: boolean;
      }[];
      operations: { name: string; base: string }[];
    };
  };
}

module(`realm-endpoints/${basename(import.meta.filename)}`, function (hooks) {
  let realmURL = testRealmURLFor('test/');
  let request: RealmRequest;
  let testRealm: Realm;
  let testRealmPath: string;

  setupPermissionedRealmCached(hooks, {
    permissions: {
      [OWNER]: ['read', 'write', 'realm-owner'],
      [READER]: ['read'],
    },
    realmURL,
    fileSystem: {
      'pet.gts': `
        import {
          contains,
          containsMany,
          field,
          linksTo,
          CardDef,
        } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        export class Pet extends CardDef {
          static displayName = 'Pet';
          @field name = contains(StringField);
          @field tags = containsMany(StringField);
          @field friend = linksTo(() => Pet);
        }
      `,
      'broken.gts': `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        export class Broken extends CardDef {
          @field title = contains(NoSuchField);
        }
      `,
    },
    onRealmSetup({ testRealm: realm, testRealmPath: path, request: req }) {
      testRealm = realm;
      testRealmPath = path;
      request = withRealmPath(req, realmURL);
    },
  });

  function read(query: string, user = READER) {
    return request
      .get(`/_definition?${query}`)
      .set('Accept', SupportedMimeType.JSONAPI)
      .set(
        'Authorization',
        `Bearer ${createJWT(testRealm, user, user === STRANGER ? [] : ['read'])}`,
      );
  }

  test("a reader gets a type's definition, by a module relative to the realm", async function (assert) {
    let response = await read('module=pet&name=Pet');
    assert.strictEqual(response.status, 200, response.text);
    assert.strictEqual(
      response.headers['content-type'],
      SupportedMimeType.JSONAPI,
    );
    let { data } = response.body as DefinitionDocument;
    assert.strictEqual(data.type, 'definition');
    assert.strictEqual(data.id, `${realmURL.href}pet/Pet`);
    assert.strictEqual(data.attributes.module, `${realmURL.href}pet`);
    assert.strictEqual(data.attributes.kind, 'card-def');
    assert.strictEqual(data.attributes.displayName, 'Pet');
    let fields = Object.fromEntries(
      data.attributes.fields.map((field) => [field.name, field]),
    );
    assert.strictEqual(fields.name?.type, 'contains');
    assert.true(fields.name?.isPrimitive, 'a string is primitive');
    assert.strictEqual(fields.tags?.type, 'containsMany');
    assert.strictEqual(fields.friend?.type, 'linksTo');
    assert.strictEqual(fields.friend?.fieldOrCard.name, 'Pet');
    assert.true(
      fields.name?.fieldOrCard.module.startsWith('@cardstack/base/'),
      `a base field names its type in prefix form: ${fields.name?.fieldOrCard.module}`,
    );
    assert.deepEqual(data.attributes.operations, [], 'declares none');
  });

  test("the module's URL and its file name read the same type", async function (assert) {
    for (let module of [`${realmURL.href}pet`, `${realmURL.href}pet.gts`]) {
      let response = await read(
        `module=${encodeURIComponent(module)}&name=Pet`,
      );
      assert.strictEqual(response.status, 200, `${module}: ${response.text}`);
      assert.strictEqual(
        (response.body as DefinitionDocument).data.attributes.name,
        'Pet',
      );
    }
  });

  // A definition names a field's type in prefix form, so the route takes that
  // spelling (ADR 002 §1.3) and fences it as it fences a URL: a prefix that
  // maps to another realm is refused before any lookup.
  test('a module named in prefix form for another realm is a bad request', async function (assert) {
    let response = await read(
      `module=${encodeURIComponent('@cardstack/base/card-api')}&name=CardDef`,
    );
    assert.strictEqual(response.status, 400, response.text);
    assert.true(
      response.text.includes('@cardstack/base/card-api is not in the realm'),
      response.text,
    );
  });

  test('a caller the realm does not let read is refused', async function (assert) {
    let response = await read('module=pet&name=Pet', STRANGER);
    assert.strictEqual(response.status, 403, response.text);
  });

  test('a name the module does not export is not found', async function (assert) {
    let response = await read('module=pet&name=NoSuchType');
    assert.strictEqual(response.status, 404, response.text);
    assert.true(
      response.text.includes(
        `${realmURL.href}pet exports no card, field or file type named NoSuchType`,
      ),
      response.text,
    );
  });

  test('a request without a module or a name is a bad request', async function (assert) {
    for (let query of ['name=Pet', 'module=pet', '']) {
      let response = await read(query);
      assert.strictEqual(response.status, 400, `${query}: ${response.text}`);
    }
  });

  test('a module outside the realm is a bad request', async function (assert) {
    let response = await read('module=../elsewhere/pet&name=Pet');
    assert.strictEqual(response.status, 400, response.text);
    assert.true(response.text.includes('is not in the realm'), response.text);
  });

  // The realm checks a module's spelling, and the lookup reads the module it
  // resolves to as that module's own realm's owner, so a spelling inside this
  // realm that resolves outside it must be refused before any lookup.
  test('a module spelled inside the realm that resolves outside it is a bad request', async function (assert) {
    for (let module of [
      `${realmURL.href}../elsewhere/pet`,
      `${realmURL.href}%2e%2e/elsewhere/pet`,
      `${realmURL.href}pet%2F..%2F..%2Felsewhere%2Fpet`,
    ]) {
      let response = await read(
        `module=${encodeURIComponent(module)}&name=Pet`,
      );
      assert.strictEqual(response.status, 400, `${module}: ${response.text}`);
    }
  });

  test('a type in a module that does not load is unprocessable, with why', async function (assert) {
    let response = await read('module=broken&name=Broken');
    assert.strictEqual(response.status, 422, response.text);
    assert.true(response.text.includes('did not load'), response.text);
  });

  test('a definition not built in time is a 503 that says when to retry', async function (assert) {
    // The realm reads through the request path's lookup it hands its
    // operation core: its read of Late fails as a prerender timing out does.
    // Late is written behind the indexer's back, so no definition of it is
    // cached and the read goes to the lookup.
    writeFileSync(
      join(testRealmPath, 'late.gts'),
      `import { CardDef } from "@cardstack/base/card-api";
       export class Late extends CardDef {}`,
    );
    let lookup = testRealm.operationCore.definitionLookup as ReturnType<
      typeof requestDefinitionLookup
    >;
    let original = lookup.lookupDefinitionEntry;
    let failing = requestDefinitionLookup({
      lookupDefinition: async () => {
        throw new Error('not read');
      },
      lookupDefinitionEntry: async (codeRef) => {
        if (codeRef.name === 'Late') {
          throw new FilterRefersToNonexistentTypeError(codeRef, {
            transient: true,
          });
        }
        return await original.call(lookup, codeRef);
      },
    });
    lookup.lookupDefinitionEntry = failing.lookupDefinitionEntry;
    try {
      let response = await read('module=late&name=Late');
      assert.strictEqual(response.status, 503, response.text);
      assert.true(
        /^\d+$/.test(response.headers['retry-after'] ?? ''),
        `says when: ${response.headers['retry-after']}`,
      );
    } finally {
      lookup.lookupDefinitionEntry = original;
    }
  });
});
