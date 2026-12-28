import QUnit from 'qunit';
const { module, test } = QUnit;
import type { Test, SuperTest } from 'supertest';
import { basename } from 'path';
import type { RealmHttpServer as Server } from '../server.ts';
import type { DirResult } from 'tmp';
import sinon from 'sinon';
import type { PgAdapter } from '@cardstack/postgres';
import type { Realm, RealmAdapter } from '@cardstack/runtime-common';
import {
  CachingDefinitionLookup,
  Deferred,
  type LooseSingleCardDocument,
  readFileAsText,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import { STAGING_WAIT_RETRY_AFTER_SECONDS } from '@cardstack/runtime-common/card-operations';
import { FilterRefersToNonexistentTypeError } from '@cardstack/runtime-common/definition-lookup';
import {
  DEFINITION_NOT_READY_CODE,
  DEFINITION_RETRY_AFTER_SECONDS,
} from '@cardstack/runtime-common/definition-not-ready';
import type {
  IncrementalIndexEventContent,
  RealmWideIncrementalIndexEventContent,
  IncrementalIndexInitiationContent,
  RealmEventContent,
} from '@cardstack/base/matrix-event';
import {
  setupPermissionedRealmCached,
  createJWT,
  type RealmRequest,
  waitUntil,
  withRealmPath,
} from './helpers/index.ts';
import '@cardstack/runtime-common/helpers/code-equality-assertion';

type DiskSnapshot =
  | { kind: 'present'; lastModified: number; content: string }
  | { kind: 'absent' }
  | { kind: 'error'; message: string };

async function readDiskSnapshot(
  adapter: RealmAdapter,
  path: string,
): Promise<DiskSnapshot> {
  try {
    let file = await readFileAsText(path, (p) => adapter.openFile(p));
    if (!file) {
      return { kind: 'absent' };
    }
    return {
      kind: 'present',
      lastModified: file.lastModified,
      content: file.content,
    };
  } catch (e) {
    return { kind: 'error', message: (e as Error).message };
  }
}

function formatDiskSnapshot(snapshot: DiskSnapshot): string {
  switch (snapshot.kind) {
    case 'absent':
      return '<absent>';
    case 'error':
      return `<error: ${snapshot.message}>`;
    case 'present':
      return `lastModified=${snapshot.lastModified} content=${JSON.stringify(snapshot.content)}`;
  }
}

// Read the raw rows for a URL from boxel_index + boxel_index_pending,
// plus realm_generations, so we can tell whether a stale GET is the index
// being out of date or the GET path picking up the wrong row.
async function readIndexSnapshot(
  dbAdapter: PgAdapter,
  realmHref: string,
  cardURL: string,
  fileURL: string,
): Promise<{
  generation: unknown;
  stable: unknown[];
  pending: unknown[];
}> {
  let [versionRow] = (await dbAdapter.execute(
    `SELECT current_generation FROM realm_generations WHERE realm_url = $1`,
    { bind: [realmHref] },
  )) as { current_generation: number }[];

  let stable = (await dbAdapter.execute(
    `SELECT url, file_alias, type, generation, is_deleted,
            pristine_doc, last_modified
       FROM boxel_index
      WHERE realm_url = $1 AND (url = $2 OR url = $3 OR file_alias = $2 OR file_alias = $3)`,
    { bind: [realmHref, cardURL, fileURL] },
  )) as unknown[];

  let pending = (await dbAdapter.execute(
    `SELECT url, file_alias, type, generation, is_deleted,
            pristine_doc, last_modified
       FROM boxel_index_pending
      WHERE realm_url = $1 AND (url = $2 OR url = $3 OR file_alias = $2 OR file_alias = $3)`,
    { bind: [realmHref, cardURL, fileURL] },
  )) as unknown[];

  return {
    generation: versionRow?.current_generation ?? null,
    stable,
    pending,
  };
}

module(basename(import.meta.filename), function () {
  module(
    'Realm-specific Endpoints: can make request to post /_atomic',
    function () {
      let realmURL = new URL('http://127.0.0.1:4444/test/');
      let testRealmHref = realmURL.href;
      let testRealm: Realm;
      let testRealmAdapter: RealmAdapter;
      let dbAdapter: PgAdapter;
      let request: RealmRequest;

      function onRealmSetup(args: {
        testRealm: Realm;
        testRealmHttpServer: Server;
        testRealmAdapter: RealmAdapter;
        dbAdapter: PgAdapter;
        request: SuperTest<Test>;
        dir: DirResult;
      }) {
        testRealm = args.testRealm;
        testRealmAdapter = args.testRealmAdapter;
        dbAdapter = args.dbAdapter;
        request = withRealmPath(args.request, realmURL);
      }

      module('writes', function (hooks) {
        setupPermissionedRealmCached(hooks, {
          fixture: 'simple',
          permissions: {
            '*': ['read', 'write'],
          },
          realmURL,
          onRealmSetup,
        });
        test('can write single new module', async function (assert) {
          let source = `
              import { field, CardDef, contains } from "@cardstack/base/card-api";
              import StringField from "@cardstack/base/string";
              export class Place extends CardDef {
                static displayName = 'Place';
                @field name = contains(StringField);
              }
              `.trim();
          let doc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'place-modules/place.gts',
                data: {
                  type: 'source',
                  attributes: {
                    content: source,
                  },
                  meta: {},
                },
              },
            ],
          };
          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(doc));
          assert.strictEqual(response.body['atomic:results'].length, 1);
          assert.strictEqual(response.status, 201);
          assert.deepEqual(
            response.body['atomic:results'][0].data.id,
            `${testRealmHref}place-modules/place.gts`,
          );
          let sourceResponse = await request
            .get('/place-modules/place.gts')
            .set('Accept', SupportedMimeType.CardSource);
          assert.strictEqual(
            sourceResponse.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            sourceResponse.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
          assert.strictEqual(
            sourceResponse.text.trim(),
            source,
            'the card source is correct',
          );
        });
        test('can write multiple new modules', async function (assert) {
          let place1Source = `
              import { field, CardDef, contains } from "@cardstack/base/card-api";
              import StringField from "@cardstack/base/string";
              export class Place extends CardDef {
                static displayName = 'Place';
                @field name = contains(StringField);
              }
              `.trim();
          let place2Source = `
              import { field, CardDef, contains } from "@cardstack/base/card-api";
              import StringField from "@cardstack/base/string";
              export class Place2 extends CardDef {
                static displayName = 'Place2';
                @field name = contains(StringField);
              }
              `.trim();
          let countrySource = `
              import { field, contains } from "@cardstack/base/card-api";
              import StringField from "@cardstack/base/string";
              export class Country extends CardDef {
                static displayName = 'Country';
                @field name = contains(StringField);
              }
              `.trim();

          let doc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'place-modules/place1.gts',
                data: {
                  type: 'source',
                  attributes: {
                    content: place1Source,
                  },
                  meta: {},
                },
              },
              {
                op: 'add',
                href: 'place-modules/place2.gts',
                data: {
                  type: 'source',
                  attributes: {
                    content: place2Source,
                  },
                },
              },
              {
                op: 'add',
                href: 'country.gts',
                data: {
                  type: 'source',
                  attributes: {
                    content: countrySource,
                  },
                  meta: {},
                },
              },
            ],
          };
          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(doc));

          assert.strictEqual(response.status, 201, 'HTTP 200 status');
          assert.strictEqual(response.body['atomic:results'].length, 3);
          let place1Response = await request
            .get('/place-modules/place1.gts')
            .set('Accept', SupportedMimeType.CardSource);
          assert.strictEqual(place1Response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            place1Response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            place1Response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
          assert.strictEqual(
            place1Response.text.trim(),
            place1Source,
            'the card source is correct',
          );
          let place2Response = await request
            .get('/place-modules/place2.gts')
            .set('Accept', SupportedMimeType.CardSource);
          assert.strictEqual(place2Response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            place2Response.text.trim(),
            place2Source,
            'the card source is correct',
          );
          assert.strictEqual(
            place2Response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            place2Response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );

          let countryResponse = await request
            .get('/country.gts')
            .set('Accept', SupportedMimeType.CardSource);
          assert.strictEqual(countryResponse.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            countryResponse.text.trim(),
            countrySource,
            'the card source is correct',
          );
          assert.strictEqual(
            countryResponse.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            countryResponse.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
        });
        test('can write a single instance', async function (assert) {
          let doc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'new-person-1.json',
                data: {
                  type: 'card',
                  attributes: {
                    firstName: 'Mango',
                  },
                  meta: {
                    adoptsFrom: {
                      module: './person',
                      name: 'Person',
                    },
                  },
                },
              },
            ],
          };
          // The follow-up GET is credential-less, so it doesn't share this
          // authenticated write's read-your-writes principal and won't wait
          // on its indexing — make the write itself synchronous instead.
          let response = await request
            .post('/_atomic?waitForIndex=true')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(doc));
          assert.strictEqual(response.status, 201);
          assert.strictEqual(response.body['atomic:results'].length, 1);
          let cardResponse = await request
            .get('/new-person-1')
            .set('Accept', SupportedMimeType.CardJson);
          let json = cardResponse.body as LooseSingleCardDocument;
          assert.strictEqual(json.data.attributes?.firstName, 'Mango');
        });
        test('can write multiple instances', async function (assert) {
          let doc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'new-person-1.json',
                data: {
                  type: 'card',
                  attributes: {
                    firstName: 'Mango',
                  },
                  meta: {
                    adoptsFrom: {
                      module: './person',
                      name: 'Person',
                    },
                  },
                },
              },
              {
                op: 'add',
                href: 'new-person-2.json',
                data: {
                  type: 'card',
                  attributes: {
                    firstName: 'Van Gogh',
                  },
                  meta: {
                    adoptsFrom: {
                      module: './person',
                      name: 'Person',
                    },
                  },
                },
              },
            ],
          };

          // Synchronous write for the same reason as the single-instance
          // test: the credential-less GETs below don't wait on this
          // authenticated write's indexing.
          let response = await request
            .post('/_atomic?waitForIndex=true')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(doc));
          assert.strictEqual(response.status, 201);
          assert.strictEqual(response.body['atomic:results'].length, 2);
          let cardResponse1 = await request
            .get('/new-person-1')
            .set('Accept', SupportedMimeType.CardJson);
          let json1 = cardResponse1.body as LooseSingleCardDocument;
          assert.strictEqual(json1.data.attributes?.firstName, 'Mango');
          let cardResponse2 = await request
            .get('/new-person-2')
            .set('Accept', SupportedMimeType.CardJson);
          let json2 = cardResponse2.body as LooseSingleCardDocument;
          assert.strictEqual(json2.data.attributes?.firstName, 'Van Gogh');
        });
        test('can write multiple modules that depend on each other', async function (assert) {
          let place1Source = `
            import { field, CardDef, contains } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";
            export class Place extends CardDef {
              static displayName = 'Place';
              @field name = contains(StringField);
            }
            `.trim();
          let place2Source = `
            import { field, CardDef, contains } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";
            import { Place } from './place'
            export class Place2 extends Place {
              static displayName = 'Place2';
              @field name = contains(StringField);
            }
            `.trim();
          let doc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'place-modules/place1.gts',
                data: {
                  type: 'source',
                  attributes: {
                    content: place1Source,
                  },
                  meta: {},
                },
              },
              {
                op: 'add',
                href: 'place-modules/place2.gts',
                data: {
                  type: 'source',
                  attributes: {
                    content: place2Source,
                  },
                },
              },
            ],
          };
          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(doc));

          assert.strictEqual(response.status, 201, 'HTTP 200 status');
          assert.strictEqual(response.body['atomic:results'].length, 2);
          let place1Response = await request
            .get('/place-modules/place1.gts')
            .set('Accept', SupportedMimeType.CardSource);
          assert.strictEqual(place1Response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            place1Response.text.trim(),
            place1Source,
            'the card source is correct',
          );
          assert.strictEqual(
            place1Response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            place1Response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
          let place2Response = await request
            .get('/place-modules/place2.gts')
            .set('Accept', SupportedMimeType.CardSource);
          assert.strictEqual(place2Response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            place2Response.text.trim(),
            place2Source,
            'the card source is correct',
          );
          assert.strictEqual(
            place2Response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            place2Response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
        });

        test('can write multiple instances that depend on each other', async function (assert) {
          let placeSource = `
              import { field, CardDef, contains, linksTo } from "@cardstack/base/card-api";
              import StringField from "@cardstack/base/string";
              import { Country } from './country'
              export class Place extends CardDef {
                static displayName = 'Place';
                @field name = contains(StringField);
                @field country = linksTo(()=>Country);
              }
              `.trim();
          let countrySource = `
              import { field, CardDef, contains } from "@cardstack/base/card-api";
              import StringField from "@cardstack/base/string";
              export class Country extends CardDef {
                static displayName = 'Country';
                @field name = contains(StringField);
              }
              `.trim();
          let doc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'place.gts',
                data: {
                  type: 'source',
                  attributes: {
                    content: placeSource,
                  },
                  meta: {},
                },
              },
              {
                op: 'add',
                href: 'country.gts',
                data: {
                  type: 'source',
                  attributes: {
                    content: countrySource,
                  },
                  meta: {},
                },
              },
            ],
          };
          // This module batch is setup for the instance batch below, which
          // adopts from Place/Country. /_atomic returns as soon as writes are
          // durable — not indexed — and a subsequent /_atomic write does not
          // wait for a prior write's indexing to settle. Without waitForIndex
          // the modules can still be indexing when the instance batch's
          // fileSerialization looks up the Place definition; that lookup then
          // races the in-flight module index (generation bump discards the
          // on-demand prerender result) and the batch fails with
          // FilterRefersToNonexistentTypeError. waitForIndex makes the modules
          // indexed before we move on, which is what a caller writing modules
          // then dependent instances across separate batches must do.
          let response = await request
            .post('/_atomic?waitForIndex=true')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(doc));

          assert.strictEqual(response.status, 201);
          assert.strictEqual(response.body['atomic:results'].length, 2);
          let placeResponse = await request
            .get('/place.gts')
            .set('Accept', SupportedMimeType.CardSource);
          let countryResponse = await request
            .get('/country.gts')
            .set('Accept', SupportedMimeType.CardSource);

          assert.strictEqual(
            placeResponse.text.trim(),
            placeSource,
            'the card source is correct',
          );
          assert.strictEqual(
            countryResponse.text.trim(),
            countrySource,
            'the card source is correct',
          );
          let instanceDoc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'malaysia.json',
                data: {
                  type: 'card',
                  attributes: {
                    name: 'Malaysia',
                  },
                  meta: {
                    adoptsFrom: {
                      module: './country',
                      name: 'Country',
                    },
                  },
                },
              },
              {
                op: 'add',
                href: 'menara-kuala-lumpur.json',
                data: {
                  type: 'card',
                  attributes: {
                    name: 'Menara Kuala Lumpur',
                  },
                  relationships: {
                    country: {
                      links: {
                        self: './malaysia.json', //at least in our implementation, it seems you need this although data already exists
                      },
                      data: {
                        id: '/malaysia.json',
                        type: 'card',
                      },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: './place',
                      name: 'Place',
                    },
                  },
                },
              },
            ],
          };
          let instanceResponse = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(instanceDoc));
          assert.strictEqual(
            instanceResponse.status,
            201,
            `expected 201, got ${instanceResponse.status}: ${JSON.stringify(
              instanceResponse.body,
            )}`,
          );
          assert.strictEqual(instanceResponse.body['atomic:results'].length, 2);
        });
        test('can write new instance with new module', async function (assert) {
          let source = `
            import { field, CardDef, contains } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";
            export class Place extends CardDef {
              static displayName = 'Place';
              @field name = contains(StringField);
            }
            `.trim();
          let doc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'place-modules/place.gts',
                data: {
                  type: 'source',
                  attributes: {
                    content: source,
                  },
                  meta: {},
                },
              },
              {
                op: 'add',
                href: 'place.json',
                data: {
                  type: 'card',
                  attributes: {
                    name: 'Kuala Lumpur',
                  },
                  meta: {
                    adoptsFrom: {
                      module: './place-modules/place.gts',
                      name: 'Place',
                    },
                  },
                },
              },
            ],
          };
          // Synchronous write: the credential-less card+json GET below
          // doesn't wait on this authenticated write's indexing.
          let response = await request
            .post('/_atomic?waitForIndex=true')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(doc));

          assert.strictEqual(response.status, 201);
          assert.strictEqual(response.body['atomic:results'].length, 2);
          let cardResponse = await request
            .get('/place')
            .set('Accept', SupportedMimeType.CardJson);
          let json = cardResponse.body as LooseSingleCardDocument;
          assert.strictEqual(json.data.attributes?.name, 'Kuala Lumpur');
          let sourceResponse = await request
            .get('/place-modules/place.gts')
            .set('Accept', SupportedMimeType.CardSource);
          assert.strictEqual(
            sourceResponse.text.trim(),
            source,
            'the card source is correct',
          );
        });

        test('can write new instance with new module when instance comes first in the batch', async function (assert) {
          // Regression test: the atomic batch loop iterates files in
          // map order. If the instance comes before the module its
          // adoptsFrom points at, fileSerialization would (without the
          // module-first sort) try to resolve the module before its
          // bytes are on disk, throwing FilterRefersToNonexistentTypeError
          // and rolling back the whole batch.
          //
          // Reorder is safe because the operations are atomic — the
          // realm is free to write them in any order so long as the
          // observable result is "all or nothing".
          let source = `
            import { field, CardDef, contains } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";
            export class Town extends CardDef {
              static displayName = 'Town';
              @field name = contains(StringField);
            }
            `.trim();
          let doc = {
            'atomic:operations': [
              // Instance listed FIRST — module SECOND.
              {
                op: 'add',
                href: 'town.json',
                data: {
                  type: 'card',
                  attributes: {
                    name: 'Petaling Jaya',
                  },
                  meta: {
                    adoptsFrom: {
                      module: './town-modules/town.gts',
                      name: 'Town',
                    },
                  },
                },
              },
              {
                op: 'add',
                href: 'town-modules/town.gts',
                data: {
                  type: 'source',
                  attributes: {
                    content: source,
                  },
                  meta: {},
                },
              },
            ],
          };
          // Synchronous write: the credential-less card+json GET below
          // doesn't wait on this authenticated write's indexing.
          let response = await request
            .post('/_atomic?waitForIndex=true')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(doc));

          assert.strictEqual(
            response.status,
            201,
            `expected 201, got ${response.status}: ${JSON.stringify(response.body)}`,
          );
          assert.strictEqual(response.body['atomic:results'].length, 2);
          let cardResponse = await request
            .get('/town')
            .set('Accept', SupportedMimeType.CardJson);
          let json = cardResponse.body as LooseSingleCardDocument;
          assert.strictEqual(json.data.attributes?.name, 'Petaling Jaya');
          let sourceResponse = await request
            .get('/town-modules/town.gts')
            .set('Accept', SupportedMimeType.CardSource);
          assert.strictEqual(
            sourceResponse.text.trim(),
            source,
            'the card source is correct',
          );
        });

        test('update is a no-op when content is unchanged', async function (assert) {
          let source = `
              import { field, CardDef, contains } from "@cardstack/base/card-api";
              import StringField from "@cardstack/base/string";
              export class Place extends CardDef {
                static displayName = 'Place';
                @field name = contains(StringField);
              }
              `.trim();
          let addDoc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'place-modules/place-noop.gts',
                data: {
                  type: 'source',
                  attributes: {
                    content: source,
                  },
                  meta: {},
                },
              },
            ],
          };

          let addResponse = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(addDoc));

          assert.strictEqual(addResponse.status, 201, 'initial write succeeds');
          assert.strictEqual(
            addResponse.body['atomic:results'].length,
            1,
            'initial write returns one result',
          );

          let initialLastModified = await testRealmAdapter.lastModified(
            'place-modules/place-noop.gts',
          );

          let writeCalls = 0;
          let originalWrite = testRealmAdapter.write.bind(testRealmAdapter);
          testRealmAdapter.write = (async (path, contents) => {
            writeCalls++;
            return originalWrite(path, contents);
          }) as RealmAdapter['write'];

          try {
            let updateDoc = {
              'atomic:operations': [
                {
                  op: 'update',
                  href: 'place-modules/place-noop.gts',
                  data: {
                    type: 'source',
                    attributes: {
                      content: source,
                    },
                    meta: {},
                  },
                },
              ],
            };

            let updateResponse = await request
              .post('/_atomic')
              .set('Accept', SupportedMimeType.JSONAPI)
              .set(
                'Authorization',
                `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
              )
              .send(JSON.stringify(updateDoc));

            assert.strictEqual(
              updateResponse.status,
              201,
              'atomic update returns created status even when no writes occur',
            );
            assert.strictEqual(
              updateResponse.body['atomic:results'].length,
              1,
              'one result entry is returned even when no writes occur',
            );
            assert.strictEqual(
              writeCalls,
              0,
              'adapter.write not invoked for identical content',
            );
            assert.strictEqual(
              await testRealmAdapter.lastModified(
                'place-modules/place-noop.gts',
              ),
              initialLastModified,
              'lastModified unchanged when content is identical',
            );
          } finally {
            testRealmAdapter.write = originalWrite;
          }
        });

        test('an instance update that stores the same JSON as the stored card leaves its bytes alone', async function (assert) {
          // Stored as a source checkout lays it out: keys in another order,
          // a different indent, and a trailing newline. The JSON itself is
          // what the update stores.
          let path = 'same-json.json';
          await testRealm.write(
            path,
            JSON.stringify(
              {
                data: {
                  meta: { adoptsFrom: { name: 'Person', module: './person' } },
                  attributes: { firstName: 'Mango' },
                  type: 'card',
                },
              },
              null,
              4,
            ) + '\n',
          );
          let storedBefore = await readDiskSnapshot(testRealmAdapter, path);
          if (storedBefore.kind !== 'present') {
            throw new Error(`expected ${path} to be stored`);
          }

          let writeCalls = 0;
          let originalWrite = testRealmAdapter.write.bind(testRealmAdapter);
          testRealmAdapter.write = (async (path, contents) => {
            writeCalls++;
            return originalWrite(path, contents);
          }) as RealmAdapter['write'];

          let update = (data: Record<string, unknown>) =>
            request
              .post('/_atomic')
              .set('Accept', SupportedMimeType.JSONAPI)
              .set(
                'Authorization',
                `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
              )
              .send(
                JSON.stringify({
                  'atomic:operations': [{ op: 'update', href: path, data }],
                }),
              );

          try {
            let sameResponse = await update({
              type: 'card',
              attributes: { firstName: 'Mango' },
              meta: { adoptsFrom: { module: './person', name: 'Person' } },
            });
            assert.strictEqual(sameResponse.status, 201);
            assert.strictEqual(
              writeCalls,
              0,
              'adapter.write not invoked for a card whose JSON is the stored one',
            );
            assert.deepEqual(
              await readDiskSnapshot(testRealmAdapter, path),
              storedBefore,
              'stored bytes and lastModified are kept',
            );

            let changedResponse = await update({
              type: 'card',
              attributes: { firstName: 'Papaya' },
              meta: { adoptsFrom: { module: './person', name: 'Person' } },
            });
            assert.strictEqual(changedResponse.status, 201);
            assert.strictEqual(
              writeCalls,
              1,
              'adapter.write invoked for a card whose JSON changed',
            );
            let storedAfter = await readDiskSnapshot(testRealmAdapter, path);
            assert.strictEqual(
              storedAfter.kind === 'present'
                ? JSON.parse(storedAfter.content).data.attributes.firstName
                : undefined,
              'Papaya',
              'the changed card is stored',
            );
          } finally {
            testRealmAdapter.write = originalWrite;
          }
        });

        test('an instance update rewrites a stored card whose JSON differs from what it stores', async function (assert) {
          // Each stored card is written as given and differs from what the
          // update stores in its JSON, not just its layout: base named by its
          // URL alias rather than its prefix, a module ref with its
          // extension, and a field the definition doesn't declare. The
          // control matches the update's JSON exactly.
          let sourceFor = (
            module: string,
            name: string,
            attributes: Record<string, unknown>,
          ) =>
            JSON.stringify(
              {
                data: {
                  type: 'card',
                  attributes,
                  meta: { adoptsFrom: { module, name } },
                },
              },
              null,
              2,
            ) + '\n';
          let stored: Record<string, string> = {
            'base-by-alias.json': sourceFor(
              'https://cardstack.com/base/card-api',
              'CardDef',
              {},
            ),
            'module-with-extension.json': sourceFor('./person.gts', 'Person', {
              firstName: 'Mango',
            }),
            'undeclared-field.json': sourceFor('./person', 'Person', {
              firstName: 'Mango',
              formerField: 'stale',
            }),
            'control.json': sourceFor('./person', 'Person', {
              firstName: 'Mango',
            }),
          };
          let updateFor: Record<string, Record<string, unknown>> = {
            'base-by-alias.json': {
              type: 'card',
              attributes: {},
              meta: {
                adoptsFrom: {
                  module: '@cardstack/base/card-api',
                  name: 'CardDef',
                },
              },
            },
          };
          for (let [path, source] of Object.entries(stored)) {
            await testRealm.write(path, source);
            updateFor[path] ??= {
              type: 'card',
              attributes: { firstName: 'Mango' },
              meta: { adoptsFrom: { module: './person', name: 'Person' } },
            };
          }
          let controlBefore = await readDiskSnapshot(
            testRealmAdapter,
            'control.json',
          );

          let writtenPaths: string[] = [];
          let originalWrite = testRealmAdapter.write.bind(testRealmAdapter);
          testRealmAdapter.write = (async (path, contents) => {
            writtenPaths.push(path);
            return originalWrite(path, contents);
          }) as RealmAdapter['write'];

          try {
            let response = await request
              .post('/_atomic')
              .set('Accept', SupportedMimeType.JSONAPI)
              .set(
                'Authorization',
                `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
              )
              .send(
                JSON.stringify({
                  'atomic:operations': Object.entries(updateFor).map(
                    ([href, data]) => ({ op: 'update', href, data }),
                  ),
                }),
              );
            assert.strictEqual(response.status, 201);
            assert.deepEqual(
              writtenPaths.sort(),
              [
                'base-by-alias.json',
                'module-with-extension.json',
                'undeclared-field.json',
              ],
              'every card whose JSON differs is rewritten',
            );
            let after = async (path: string) => {
              let snapshot = await readDiskSnapshot(testRealmAdapter, path);
              return snapshot.kind === 'present'
                ? JSON.parse(snapshot.content).data
                : undefined;
            };
            assert.strictEqual(
              (await after('base-by-alias.json'))?.meta.adoptsFrom.module,
              '@cardstack/base/card-api',
              'the rewritten card names base by its prefix',
            );
            assert.strictEqual(
              (await after('module-with-extension.json'))?.meta.adoptsFrom
                .module,
              './person',
              'the rewritten card names its module without the extension',
            );
            assert.deepEqual(
              (await after('undeclared-field.json'))?.attributes,
              { firstName: 'Mango' },
              'the rewritten card drops the undeclared field',
            );
            assert.deepEqual(
              await readDiskSnapshot(testRealmAdapter, 'control.json'),
              controlBefore,
              'the control card keeps its bytes and lastModified',
            );
          } finally {
            testRealmAdapter.write = originalWrite;
          }
        });

        test('a write that changes nothing announces its index event only to its own writer', async function (assert) {
          let source = `
              import { field, CardDef, contains } from "@cardstack/base/card-api";
              import StringField from "@cardstack/base/string";
              export class Place extends CardDef {
                static displayName = 'Place';
                @field name = contains(StringField);
              }
              `.trim();
          let doc = (op: 'add' | 'update') => ({
            'atomic:operations': [
              {
                op,
                href: 'place-modules/place-silent.gts',
                data: {
                  type: 'source',
                  attributes: { content: source },
                  meta: {},
                },
              },
            ],
          });
          let post = (op: 'add' | 'update', clientRequestId?: string) => {
            let req = request
              .post('/_atomic')
              .set('Accept', SupportedMimeType.JSONAPI)
              .set(
                'Authorization',
                `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
              );
            if (clientRequestId) {
              req = req.set('X-Boxel-Client-Request-Id', clientRequestId);
            }
            return req.send(JSON.stringify(doc(op)));
          };

          let addResponse = await post('add');
          assert.strictEqual(addResponse.status, 201, 'initial write succeeds');
          // The initial write's own index event lands before the broadcasts
          // below are recorded.
          await testRealm.incrementalIndexing();

          let broadcasts: {
            event: RealmEventContent;
            recipients: string[] | undefined;
          }[] = [];
          let originalBroadcast =
            testRealmAdapter.broadcastRealmEvent.bind(testRealmAdapter);
          testRealmAdapter.broadcastRealmEvent = (async (
            event,
            realmUrl,
            matrixClient,
            dbAdapter,
            opts,
          ) => {
            broadcasts.push({ event, recipients: opts?.recipients });
            return originalBroadcast(
              event,
              realmUrl,
              matrixClient,
              dbAdapter,
              opts,
            );
          }) as RealmAdapter['broadcastRealmEvent'];
          let indexEvents = () =>
            broadcasts.filter(
              ({ event }) =>
                event.eventName === 'index' &&
                'indexType' in event &&
                event.indexType === 'incremental',
            );

          try {
            let anonymous = await post('update');
            assert.strictEqual(anonymous.status, 201, 'no-op write succeeds');
            assert.deepEqual(
              broadcasts.map(({ event }) => event.eventName),
              [],
              'a no-op write that names no request id broadcasts nothing',
            );

            let identified = await post('update', 'test-noop-request');
            assert.strictEqual(identified.status, 201, 'no-op write succeeds');
            let events = indexEvents();
            assert.strictEqual(
              events.length,
              1,
              'a no-op write that names a request id announces its index event once',
            );
            assert.strictEqual(
              (events[0]?.event as { clientRequestId?: string | null })
                .clientRequestId,
              'test-noop-request',
              'the event carries the request id',
            );
            assert.deepEqual(
              events[0]?.recipients,
              ['user'],
              "the event goes to the writer's own session room only",
            );
            assert.strictEqual(
              broadcasts.length,
              1,
              'no initiation or file update event goes out for a no-op write',
            );

            // A module that changes beside a byte-identical instance runs
            // an index pass, and that pass is every subscriber's news even
            // though the instance changed nothing.
            let instance = JSON.stringify({
              data: {
                type: 'card',
                attributes: { name: 'Silent' },
                meta: {
                  adoptsFrom: {
                    module: './place-modules/place-silent',
                    name: 'Place',
                  },
                },
              },
            });
            let mixed = (moduleSource: string) => ({
              'atomic:operations': [
                {
                  op: 'update',
                  href: 'place-modules/place-silent.gts',
                  data: {
                    type: 'source',
                    attributes: { content: moduleSource },
                    meta: {},
                  },
                },
                {
                  op: 'add',
                  href: 'place-silent-1.json',
                  data: {
                    type: 'source',
                    attributes: { content: instance },
                    meta: {},
                  },
                },
              ],
            });
            let send = (body: object) =>
              request
                .post('/_atomic')
                .set('Accept', SupportedMimeType.JSONAPI)
                .set(
                  'Authorization',
                  `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
                )
                .send(JSON.stringify(body));
            assert.strictEqual(
              (await send(mixed(source))).status,
              201,
              'the instance is written beside the unchanged module',
            );
            await testRealm.incrementalIndexing();

            broadcasts = [];
            let changedSource = source.replace(
              "static displayName = 'Place';",
              "static displayName = 'Silent Place';",
            );
            let mixedBody = mixed(changedSource);
            mixedBody['atomic:operations'][1].op = 'update';
            assert.strictEqual(
              (await send(mixedBody)).status,
              201,
              'the module changes and the instance does not',
            );
            await testRealm.incrementalIndexing();
            let flushEvents = indexEvents();
            assert.strictEqual(
              flushEvents.length,
              1,
              "the module's pass is announced",
            );
            assert.strictEqual(
              flushEvents[0]?.recipients,
              undefined,
              'to every subscriber',
            );
            assert.true(
              (
                flushEvents[0]?.event as { invalidations?: string[] }
              ).invalidations?.some((url) =>
                url.includes('place-modules/place-silent'),
              ),
              'naming the module the pass invalidated',
            );
          } finally {
            testRealmAdapter.broadcastRealmEvent = originalBroadcast;
          }
        });

        test('waitForIndex write preserves compound field values backed by an unexported FieldDef', async function (assert) {
          let logSource = `
              import {
                contains,
                containsMany,
                field,
                CardDef,
                FieldDef,
              } from "@cardstack/base/card-api";
              import StringField from "@cardstack/base/string";
              import DatetimeField from "@cardstack/base/datetime";

              class Entry extends FieldDef {
                @field kind = contains(StringField);
                @field at = contains(DatetimeField);
                @field headline = contains(StringField);
              }

              export class Log extends CardDef {
                @field logTitle = contains(StringField);
                @field entries = containsMany(Entry);
              }
              `.trim();
          let moduleDoc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'log.gts',
                data: {
                  type: 'source',
                  attributes: {
                    content: logSource,
                  },
                  meta: {},
                },
              },
            ],
          };
          await request
            .post('/_atomic?waitForIndex=true')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(moduleDoc))
            .expect(201);

          // Instance pushed as a raw `source` resource — the shape realm
          // sync tools send — so the handler re-serializes it through
          // fileSerialization before writing to disk.
          let instanceContent = JSON.stringify(
            {
              data: {
                type: 'card',
                attributes: {
                  logTitle: 'Probe',
                  entries: [
                    {
                      kind: 'phase',
                      at: '2026-07-17T02:45:29.259Z',
                      headline: 'probe entry',
                    },
                  ],
                },
                meta: {
                  adoptsFrom: {
                    module: '../log',
                    name: 'Log',
                  },
                },
              },
            },
            null,
            2,
          );
          let instanceDoc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'Log/log-1.json',
                data: {
                  type: 'source',
                  attributes: {
                    content: instanceContent,
                  },
                  meta: {},
                },
              },
            ],
          };
          let response = await request
            .post('/_atomic?waitForIndex=true')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(instanceDoc));
          assert.strictEqual(
            response.status,
            201,
            `expected 201, got ${response.status}: ${JSON.stringify(response.body)}`,
          );

          let sourceResponse = await request
            .get('/Log/log-1.json')
            .set('Accept', SupportedMimeType.CardSource);
          assert.strictEqual(sourceResponse.status, 200);
          let storedDoc = JSON.parse(sourceResponse.text);
          assert.deepEqual(
            storedDoc.data.attributes?.entries,
            [
              {
                kind: 'phase',
                at: '2026-07-17T02:45:29.259Z',
                headline: 'probe entry',
              },
            ],
            'containsMany compound entries survive the waitForIndex write',
          );
          assert.strictEqual(
            storedDoc.data.attributes?.logTitle,
            'Probe',
            'top-level attribute survives the waitForIndex write',
          );
        });

        test('a waitForIndex write that meets a module pass longer than the limit is refused with nothing written', async function (assert) {
          // The pass is held in flight by shadowing the staging gate on the
          // updater, since a real pass ends as fast as the worker runs it.
          let held = new Deferred<void>();
          let updater = testRealm.realmIndexUpdater as any;
          updater.incrementalIndexingAffectingStaging = () => held.promise;
          let limitBefore = process.env.STAGING_WAIT_LIMIT_MS;
          process.env.STAGING_WAIT_LIMIT_MS = '300';
          try {
            let response = await request
              .post('/_atomic?waitForIndex=true')
              .set('Accept', SupportedMimeType.JSONAPI)
              .set(
                'Authorization',
                `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
              )
              .send(
                JSON.stringify({
                  'atomic:operations': [
                    {
                      op: 'add',
                      href: 'held-back.json',
                      data: {
                        type: 'card',
                        attributes: { firstName: 'Held' },
                        meta: {
                          adoptsFrom: { module: './person', name: 'Person' },
                        },
                      },
                    },
                  ],
                }),
              );
            assert.strictEqual(response.status, 503, 'HTTP 503 status');
            assert.strictEqual(
              response.headers['retry-after'],
              String(STAGING_WAIT_RETRY_AFTER_SECONDS),
              'it says when to retry',
            );
            assert.deepEqual(
              await readDiskSnapshot(testRealmAdapter, 'held-back.json'),
              { kind: 'absent' },
              'no card was written',
            );
          } finally {
            held.fulfill();
            delete updater.incrementalIndexingAffectingStaging;
            if (limitBefore === undefined) {
              delete process.env.STAGING_WAIT_LIMIT_MS;
            } else {
              process.env.STAGING_WAIT_LIMIT_MS = limitBefore;
            }
          }
        });
      });
      module('realm events', function (hooks) {
        setupPermissionedRealmCached(hooks, {
          fixture: 'simple',
          permissions: {
            '*': ['read', 'write'],
          },
          realmURL,
          onRealmSetup,
        });

        // Every realm event the realm sends passes through its adapter, so
        // wrapping the adapter's broadcast records each one a write produced.
        let restoreBroadcast: (() => void) | undefined;
        function recordRealmEvents() {
          let original = testRealmAdapter.broadcastRealmEvent;
          let events: RealmEventContent[] = [];
          testRealmAdapter.broadcastRealmEvent = async (event, ...rest) => {
            events.push(event);
            return await original.call(testRealmAdapter, event, ...rest);
          };
          restoreBroadcast = () => {
            testRealmAdapter.broadcastRealmEvent = original;
          };
          return events;
        }
        hooks.afterEach(function () {
          restoreBroadcast?.();
          restoreBroadcast = undefined;
        });

        function eventKinds(events: RealmEventContent[]) {
          return events.map((event) =>
            'indexType' in event
              ? `${event.eventName}:${event.indexType}`
              : event.eventName,
          );
        }

        function peopleBatch(names: string[]) {
          return {
            'atomic:operations': names.map((name) => ({
              op: 'add',
              href: `${name}.json`,
              data: {
                type: 'card',
                attributes: { firstName: name },
                meta: {
                  adoptsFrom: { module: './person', name: 'Person' },
                },
              },
            })),
          };
        }

        async function postAtomic(
          doc: unknown,
          headers: Record<string, string> = {},
        ) {
          let pending = request
            .post('/_atomic?waitForIndex=true')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            );
          for (let [name, value] of Object.entries(headers)) {
            pending = pending.set(name, value);
          }
          return await pending.send(JSON.stringify(doc));
        }

        test('a multi-file batch sends one initiation, one update and one incremental event', async function (assert) {
          let events = recordRealmEvents();
          let response = await postAtomic(
            peopleBatch(['batch-a', 'batch-b', 'batch-c']),
          );
          assert.strictEqual(response.status, 201);
          await testRealm.incrementalIndexing();

          assert.deepEqual(
            eventKinds(events),
            [
              'index:incremental-index-initiation',
              'update',
              'index:incremental',
            ],
            'the batch is announced once, not once per file',
          );
          let initiation = events[0] as IncrementalIndexInitiationContent;
          assert.strictEqual(
            initiation.updatedFile,
            `${testRealmHref}batch-a.json`,
            'the initiation names the first file the batch changed',
          );
          let incremental = events[2] as IncrementalIndexEventContent;
          assert.deepEqual(
            [...incremental.invalidations].sort(),
            [
              `${testRealmHref}batch-a`,
              `${testRealmHref}batch-b`,
              `${testRealmHref}batch-c`,
            ],
            'the completion event names every card the batch wrote',
          );
        });

        // Enough cards, with paths long enough, that listing them overruns
        // what one Matrix event may carry: each URL runs to about 1 KB, so
        // ninety of them are well past the budget while staying few enough to
        // index quickly.
        function oversizedNames(prefix: string) {
          let dirs = ['a', 'b', 'c', 'd'].map((d) => d.repeat(200)).join('/');
          return Array.from(
            { length: 90 },
            (_, i) =>
              `${dirs}/${prefix}-${String(i).padStart(3, '0')}-${'x'.repeat(200)}`,
          );
        }

        function encodedBytes(event: RealmEventContent) {
          return new TextEncoder().encode(JSON.stringify(event)).length;
        }

        test('a batch whose invalidations would not fit in one event completes realm-wide, keeping its request id', async function (assert) {
          assert.timeout(180_000);
          let events = recordRealmEvents();
          let names = oversizedNames('wide');
          // Adopted from by absolute URL, since the cards sit in nested
          // directories that a relative module reference would resolve into.
          let response = await postAtomic(
            {
              'atomic:operations': names.map((name) => ({
                op: 'add',
                href: `${name}.json`,
                data: {
                  type: 'card',
                  attributes: { firstName: name },
                  meta: {
                    adoptsFrom: {
                      module: `${testRealmHref}person`,
                      name: 'Person',
                    },
                  },
                },
              })),
            },
            { 'X-Boxel-Client-Request-Id': 'instance:realm-wide-batch' },
          );
          assert.strictEqual(response.status, 201);
          await testRealm.incrementalIndexing();

          assert.deepEqual(
            eventKinds(events),
            [
              'index:incremental-index-initiation',
              'update',
              'index:incremental',
            ],
            'the batch ends in exactly one completion',
          );
          let completion = events[2] as RealmWideIncrementalIndexEventContent;
          assert.true(completion.realmWide, 'the completion is realm-wide');
          assert.false(
            'invalidations' in completion,
            'the completion carries no invalidation list',
          );
          assert.strictEqual(
            completion.clientRequestId,
            'instance:realm-wide-batch',
            "the writer's request id rides along",
          );
          assert.deepEqual(
            completion.invalidatedModules,
            [],
            'the completion says no module changed',
          );
          assert.strictEqual(
            typeof completion.generation,
            'number',
            'the completion names the generation the pass committed',
          );
          assert.ok(
            encodedBytes(completion) < 65536,
            'the completion fits in a Matrix event',
          );
          let card = await request
            .get(`/${names[names.length - 1]}`)
            .set('Accept', SupportedMimeType.CardJson);
          assert.strictEqual(card.status, 200, 'every card is indexed');
        });

        test('a writer whose authorship list would not fit keeps its request id, with an empty list', async function (assert) {
          assert.timeout(180_000);
          let events = recordRealmEvents();
          let names = oversizedNames('authored');
          let files = new Map<string, string>(
            names.map((name) => [
              `${name}.json`,
              JSON.stringify({
                data: {
                  type: 'card',
                  attributes: { firstName: name },
                  meta: {
                    adoptsFrom: {
                      module: `${testRealmHref}person`,
                      name: 'Person',
                    },
                  },
                },
              }),
            ]),
          );
          await testRealm.writeMany(files, {
            clientRequestId: 'instance:realm-wide-authored',
            clientAuthored: names.map((name) => `${testRealmHref}${name}`),
          });
          await testRealm.incrementalIndexing();

          let completions = events.filter(
            (event): event is RealmWideIncrementalIndexEventContent =>
              event.eventName === 'index' &&
              event.indexType === 'incremental' &&
              'realmWide' in event,
          );
          assert.strictEqual(
            completions.length,
            1,
            'one realm-wide completion',
          );
          let [completion] = completions;
          assert.strictEqual(
            completion.clientRequestId,
            'instance:realm-wide-authored',
            "the writer's request id rides along",
          );
          assert.deepEqual(
            completion.clientAuthored,
            [],
            'authorship is reported as covering no card, so the writer re-reads them all',
          );
          assert.ok(
            encodedBytes(completion) < 65536,
            'the completion fits in a Matrix event',
          );
        });

        test('a batch sent with X-Boxel-Realm-Events: none is indexed without any realm event', async function (assert) {
          let events = recordRealmEvents();
          let response = await postAtomic(peopleBatch(['quiet-a', 'quiet-b']), {
            'X-Boxel-Realm-Events': 'none',
          });
          assert.strictEqual(response.status, 201);
          await testRealm.incrementalIndexing();

          assert.deepEqual(eventKinds(events), [], 'no realm event was sent');
          let card = await request
            .get('/quiet-b')
            .set('Accept', SupportedMimeType.CardJson);
          assert.strictEqual(card.status, 200, 'the card is indexed');
          assert.strictEqual(
            (card.body as LooseSingleCardDocument).data.attributes?.firstName,
            'quiet-b',
          );

          // The same bytes again leave every file as it is, which otherwise
          // still sends a completion event.
          let repeat = await postAtomic(
            {
              'atomic:operations': peopleBatch(['quiet-a'])[
                'atomic:operations'
              ].map((operation) => ({ ...operation, op: 'update' })),
            },
            { 'X-Boxel-Realm-Events': 'none' },
          );
          assert.strictEqual(repeat.status, 201);
          await testRealm.incrementalIndexing();
          assert.deepEqual(
            eventKinds(events),
            [],
            'an unchanged batch sends nothing either',
          );
        });

        test('per-file source writes and removals sent with X-Boxel-Realm-Events: none send no realm event', async function (assert) {
          let events = recordRealmEvents();
          let auth = `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`;
          let write = await request
            .post('/quiet-notes.txt')
            .set('Accept', SupportedMimeType.CardSource)
            .set('Content-Type', 'text/plain;charset=UTF-8')
            .set('Authorization', auth)
            .set('X-Boxel-Realm-Events', 'none')
            .send('hello');
          assert.strictEqual(write.status, 204);
          let binary = await request
            .post('/quiet-bytes.bin')
            .set('Content-Type', 'application/octet-stream')
            .set('Authorization', auth)
            .set('X-Boxel-Realm-Events', 'none')
            .send(Buffer.from([1, 2, 3]));
          assert.strictEqual(binary.status, 204);
          let removal = await request
            .delete('/quiet-notes.txt')
            .set('Accept', SupportedMimeType.CardSource)
            .set('Authorization', auth)
            .set('X-Boxel-Realm-Events', 'none');
          assert.strictEqual(removal.status, 204);
          await testRealm.incrementalIndexing();

          assert.deepEqual(eventKinds(events), [], 'no realm event was sent');
          assert.notOk(
            await testRealmAdapter.exists('quiet-notes.txt'),
            'the removal landed',
          );
          assert.ok(
            await testRealmAdapter.exists('quiet-bytes.bin'),
            'the binary write landed',
          );
        });

        test('an ignore-file write sent with X-Boxel-Realm-Events: none reindexes the realm without any realm event', async function (assert) {
          let auth = `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`;
          let writeIgnoreFile = async (
            content: string,
            headers: Record<string, string>,
          ) => {
            let pending = request
              .post('/.boxelignore')
              .set('Accept', SupportedMimeType.CardSource)
              .set('Content-Type', 'text/plain;charset=UTF-8')
              .set('Authorization', auth);
            for (let [name, value] of Object.entries(headers)) {
              pending = pending.set(name, value);
            }
            let response = await pending.send(content);
            assert.strictEqual(response.status, 204);
          };

          let [{ max: jobsBefore }] = (await dbAdapter.execute(
            'SELECT coalesce(max(id), 0) AS max FROM jobs',
          )) as { max: number }[];
          let events = recordRealmEvents();
          await writeIgnoreFile('quiet-ignored.json\n', {
            'X-Boxel-Realm-Events': 'none',
          });
          // The write's own pass, then the from-scratch pass it starts.
          await testRealm.indexing();
          await testRealm.indexing();
          // The reindex announces right after its pass settles.
          await new Promise((resolve) => setTimeout(resolve, 250));
          assert.deepEqual(
            eventKinds(events),
            [],
            'neither the write nor the reindex it started sent a realm event',
          );
          // What the worker would announce is carried by the jobs the pass
          // spawned: its render job and any follow-up pass.
          let spawned = (await dbAdapter.execute(
            `SELECT job_type, args FROM jobs
             WHERE id > $1
               AND job_type IN ('from-scratch-index', 'prerender_html')
             ORDER BY id`,
            { bind: [jobsBefore] },
          )) as {
            job_type: string;
            args: { realmEvents?: boolean; announce?: boolean };
          }[];
          let reindex = spawned.find(
            ({ job_type }) => job_type === 'from-scratch-index',
          );
          assert.ok(reindex, 'the ignore-file write started a reindex');
          assert.false(
            reindex?.args.realmEvents,
            'the reindex announces nothing',
          );
          assert.deepEqual(
            spawned
              .filter(({ job_type }) => job_type === 'prerender_html')
              .map(({ args }) => args.announce),
            spawned
              .filter(({ job_type }) => job_type === 'prerender_html')
              .map(() => false),
            'no render job the passes spawned announces',
          );

          await writeIgnoreFile('loud-ignored.json\n', {});
          await waitUntil(
            async () => eventKinds(events).includes('index:full'),
            {
              timeout: 30000,
              timeoutMessage: () =>
                `no full index event; saw ${JSON.stringify(eventKinds(events))}`,
            },
          );
          assert.ok(
            eventKinds(events).includes('index:full'),
            'an ignore-file write without the header announces the reindex',
          );
        });

        test('removing several files at once sends one initiation', async function (assert) {
          await postAtomic(peopleBatch(['gone-a', 'gone-b', 'gone-c']));
          await testRealm.incrementalIndexing();
          let events = recordRealmEvents();

          await testRealm.deleteAll([
            'gone-a.json',
            'gone-b.json',
            'gone-c.json',
          ]);
          await testRealm.incrementalIndexing();

          assert.deepEqual(
            eventKinds(events),
            [
              'index:incremental-index-initiation',
              'update',
              'index:incremental',
            ],
            'the removal is announced once, not once per file',
          );
        });
      });
      module('error handling', function (hooks) {
        setupPermissionedRealmCached(hooks, {
          fixture: 'simple',
          permissions: {
            '*': ['read', 'write'],
          },
          realmURL,
          onRealmSetup,
        });
        test('returns error when resource already exists', async function (assert) {
          let source = `
              import { field, CardDef, contains } from "@cardstack/base/card-api";
              import StringField from "@cardstack/base/string";
              export class Place extends CardDef {
                static displayName = 'Place';
                @field name = contains(StringField);
              }
              `.trim();
          let doc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'person.gts',
                data: {
                  type: 'source',
                  attributes: {
                    content: source,
                  },
                  meta: {},
                },
              },
            ],
          };
          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(doc));
          assert.strictEqual(response.status, 409);
          assert.strictEqual(response.body.errors.length, 1);
          assert.strictEqual(
            response.body.errors[0].title,
            'Resource already exists',
          );
          assert.strictEqual(
            response.body.errors[0].detail,
            `Resource person.gts already exists`,
          );
        });
        test('refuses a card whose type does not exist, naming the card', async function (assert) {
          let doc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'place.json',
                data: {
                  type: 'card',
                  attributes: {
                    name: 'Kuala Lumpur',
                  },
                  meta: {
                    adoptsFrom: {
                      module: './missing-place/does-not-exist',
                      name: 'Place',
                    },
                  },
                },
              },
            ],
          };
          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(doc));
          assert.strictEqual(response.status, 422);
          assert.strictEqual(response.body.errors.length, 1);
          assert.strictEqual(
            response.body.errors[0].title,
            'Invalid card document',
          );
          assert.true(
            response.body.errors[0].detail.startsWith(
              `Resource ${testRealmHref}place.json uses Place from "${testRealmHref}missing-place/does-not-exist", which this realm can't load`,
            ),
            `the detail names the card and its type: ${response.body.errors[0].detail}`,
          );
          assert.deepEqual(
            await readDiskSnapshot(testRealmAdapter, 'place.json'),
            { kind: 'absent' },
            'the card is not written',
          );
        });

        test('a card whose type does not exist refuses the batch before anything in it is written', async function (assert) {
          let source = (data: unknown) => ({
            type: 'source',
            attributes: { content: JSON.stringify({ data }, null, 2) },
            meta: {},
          });
          let doc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'notes.md',
                data: {
                  type: 'source',
                  attributes: { content: '# Notes\n' },
                  meta: {},
                },
              },
              {
                op: 'add',
                href: 'Person/written-first.json',
                data: source({
                  type: 'card',
                  attributes: { firstName: 'Written First' },
                  meta: { adoptsFrom: { module: '../person', name: 'Person' } },
                }),
              },
              {
                op: 'add',
                href: 'Ghost/haunted.json',
                data: source({
                  type: 'card',
                  attributes: {},
                  meta: { adoptsFrom: { module: '../ghost', name: 'Ghost' } },
                }),
              },
            ],
          };
          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(doc));
          assert.strictEqual(response.status, 422);
          assert.strictEqual(response.body.errors.length, 1);
          assert.strictEqual(
            response.body.errors[0].detail.split(' ')[1],
            `${testRealmHref}Ghost/haunted.json`,
            `the detail names the card that was refused: ${response.body.errors[0].detail}`,
          );
          for (let path of [
            'notes.md',
            'Person/written-first.json',
            'Ghost/haunted.json',
          ]) {
            assert.deepEqual(
              await readDiskSnapshot(testRealmAdapter, path),
              { kind: 'absent' },
              `${path} is not written`,
            );
          }
        });

        test('a card whose type does not exist leaves the modules in its batch written, and none of its cards', async function (assert) {
          let doc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'NewPlace/lisbon.json',
                data: {
                  type: 'card',
                  attributes: { name: 'Lisbon' },
                  meta: {
                    adoptsFrom: { module: '../new-place', name: 'NewPlace' },
                  },
                },
              },
              {
                op: 'add',
                href: 'new-place.gts',
                data: {
                  type: 'source',
                  attributes: {
                    content: `
                      import { field, CardDef, contains } from "@cardstack/base/card-api";
                      import StringField from "@cardstack/base/string";
                      export class NewPlace extends CardDef {
                        @field name = contains(StringField);
                      }
                    `,
                  },
                  meta: {},
                },
              },
              {
                op: 'add',
                href: 'Ghost/alongside-module.json',
                data: {
                  type: 'card',
                  attributes: {},
                  meta: { adoptsFrom: { module: '../ghost', name: 'Ghost' } },
                },
              },
            ],
          };
          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(doc));
          assert.strictEqual(response.status, 422);
          let detail: string = response.body.errors[0].detail;
          assert.strictEqual(
            detail.split(' ')[1],
            `${testRealmHref}Ghost/alongside-module.json`,
            `the detail names the card that was refused: ${detail}`,
          );
          assert.true(
            detail.endsWith(
              `The batch's modules were written; none of its cards were.`,
            ),
            `the detail says what the batch left: ${detail}`,
          );
          assert.strictEqual(
            (await readDiskSnapshot(testRealmAdapter, 'new-place.gts')).kind,
            'present',
            'the module is written',
          );
          for (let path of [
            'NewPlace/lisbon.json',
            'Ghost/alongside-module.json',
          ]) {
            assert.deepEqual(
              await readDiskSnapshot(testRealmAdapter, path),
              { kind: 'absent' },
              `${path} is not written`,
            );
          }
        });

        test('a card whose definition is not ready refuses the batch as retryable, with nothing written', async function (assert) {
          // The realm serializes cards through its own lookup, which reads the
          // shared lookup per realm. Failing that read for `Person` the way a
          // timed-out module render does stands in for a definition that isn't
          // ready yet.
          let original =
            CachingDefinitionLookup.prototype.lookupDefinitionForRealm;
          let stub = sinon
            .stub(CachingDefinitionLookup.prototype, 'lookupDefinitionForRealm')
            .callsFake(async function (
              this: CachingDefinitionLookup,
              codeRef,
              realm,
              opts,
            ) {
              if (codeRef.name === 'Person') {
                throw new FilterRefersToNonexistentTypeError(codeRef, {
                  transient: true,
                });
              }
              return await original.call(this, codeRef, realm, opts);
            });
          try {
            let doc = {
              'atomic:operations': [
                {
                  op: 'add',
                  href: 'notes.md',
                  data: {
                    type: 'source',
                    attributes: { content: '# Notes\n' },
                    meta: {},
                  },
                },
                {
                  op: 'add',
                  href: 'Person/not-ready.json',
                  data: {
                    type: 'card',
                    attributes: { firstName: 'Not Ready' },
                    meta: {
                      adoptsFrom: { module: '../person', name: 'Person' },
                    },
                  },
                },
              ],
            };
            let response = await request
              .post('/_atomic')
              .set('Accept', SupportedMimeType.JSONAPI)
              .set(
                'Authorization',
                `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
              )
              .send(JSON.stringify(doc));
            assert.strictEqual(response.status, 503, response.text);
            assert.strictEqual(
              response.headers['retry-after'],
              String(DEFINITION_RETRY_AFTER_SECONDS),
            );
            let [error] = response.body.errors;
            assert.strictEqual(error.meta?.code, DEFINITION_NOT_READY_CODE);
            assert.strictEqual(
              error.meta?.modulesWritten,
              undefined,
              'and does not say part of it was written',
            );
            assert.strictEqual(
              error.detail.split(' ')[1],
              `${testRealmHref}Person/not-ready.json`,
              `the detail names the card that was refused: ${error.detail}`,
            );
            for (let path of ['notes.md', 'Person/not-ready.json']) {
              assert.deepEqual(
                await readDiskSnapshot(testRealmAdapter, path),
                { kind: 'absent' },
                `${path} is not written`,
              );
            }
          } finally {
            stub.restore();
          }
        });

        test('a card whose definition is not ready, in a batch whose modules were written, says so in its refusal', async function (assert) {
          // A client that resends a write the realm turned away for now reads
          // `meta.modulesWritten` to tell this refusal from one that wrote
          // nothing.
          let original =
            CachingDefinitionLookup.prototype.lookupDefinitionForRealm;
          let stub = sinon
            .stub(CachingDefinitionLookup.prototype, 'lookupDefinitionForRealm')
            .callsFake(async function (
              this: CachingDefinitionLookup,
              codeRef,
              realm,
              opts,
            ) {
              if (codeRef.name === 'Person') {
                throw new FilterRefersToNonexistentTypeError(codeRef, {
                  transient: true,
                });
              }
              return await original.call(this, codeRef, realm, opts);
            });
          try {
            let doc = {
              'atomic:operations': [
                {
                  op: 'add',
                  href: 'written-first.gts',
                  data: {
                    type: 'source',
                    attributes: {
                      content: `
                        import { CardDef } from "@cardstack/base/card-api";
                        export class WrittenFirst extends CardDef {}
                      `,
                    },
                    meta: {},
                  },
                },
                {
                  op: 'add',
                  href: 'Person/not-ready-after-module.json',
                  data: {
                    type: 'card',
                    attributes: { firstName: 'Not Ready' },
                    meta: {
                      adoptsFrom: { module: '../person', name: 'Person' },
                    },
                  },
                },
              ],
            };
            let response = await request
              .post('/_atomic')
              .set('Accept', SupportedMimeType.JSONAPI)
              .set(
                'Authorization',
                `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
              )
              .send(JSON.stringify(doc));
            assert.strictEqual(response.status, 503, response.text);
            let [error] = response.body.errors;
            assert.strictEqual(error.meta?.code, DEFINITION_NOT_READY_CODE);
            assert.true(
              error.meta?.modulesWritten,
              'the refusal says part of the batch was written',
            );
            assert.strictEqual(
              (await readDiskSnapshot(testRealmAdapter, 'written-first.gts'))
                .kind,
              'present',
              'the module is written',
            );
            assert.deepEqual(
              await readDiskSnapshot(
                testRealmAdapter,
                'Person/not-ready-after-module.json',
              ),
              { kind: 'absent' },
              'the card is not',
            );
          } finally {
            stub.restore();
          }
        });

        test('can update an existing instance', async function (assert) {
          let addDoc = {
            'atomic:operations': [
              {
                op: 'add',
                href: 'update-person.json',
                data: {
                  type: 'card',
                  attributes: {
                    firstName: 'Initial',
                  },
                  meta: {
                    adoptsFrom: {
                      module: './person',
                      name: 'Person',
                    },
                  },
                },
              },
            ],
          };

          let addResponse = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(addDoc))
            .expect(201);

          // Snapshot the on-disk serialized form right after the add so
          // the timeout message can show whether the update actually
          // changed the file or not.
          let postAddDisk = await readDiskSnapshot(
            testRealmAdapter,
            'update-person.json',
          );

          let updateDoc = {
            'atomic:operations': [
              {
                op: 'update',
                href: 'update-person.json',
                data: {
                  type: 'card',
                  attributes: {
                    firstName: 'Updated',
                  },
                  meta: {
                    adoptsFrom: {
                      module: './person',
                      name: 'Person',
                    },
                  },
                },
              },
            ],
          };

          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'user', ['read', 'write'])}`,
            )
            .send(JSON.stringify(updateDoc));

          assert.strictEqual(response.status, 201);
          assert.strictEqual(response.body['atomic:results'].length, 1);

          // Snapshot the on-disk serialized form right after the update.
          // Together with postAddDisk this distinguishes "write was
          // skipped (content-equality false positive)" from "write
          // happened but reindex didn't pick it up".
          let postUpdateDisk = await readDiskSnapshot(
            testRealmAdapter,
            'update-person.json',
          );
          // Snapshot boxel_index/boxel_index_pending too. With the disk
          // diagnostic from #4530 we know the file write lands; if the
          // index rows here have firstName="Initial" it's an indexer/
          // promotion bug, if they have "Updated" it's a GET-path bug.
          let postUpdateIndex = await readIndexSnapshot(
            dbAdapter,
            testRealmHref,
            `${testRealmHref}update-person`,
            `${testRealmHref}update-person.json`,
          );

          // The atomic POST awaits indexing, so by 201 boxel_index should
          // be updated. Poll up to 30s in case CI load delays read-path
          // readiness; the diagnostics above are captured pre-poll so
          // the timeout message reflects the immediate post-201 state.
          let updatedCard: LooseSingleCardDocument | undefined;
          let lastStatus: number | undefined;
          await waitUntil(
            async () => {
              let updatedCardResponse = await request
                .get('/update-person')
                .set('Accept', SupportedMimeType.CardJson);
              lastStatus = updatedCardResponse.status;
              updatedCard = updatedCardResponse.body as
                | LooseSingleCardDocument
                | undefined;
              return updatedCard?.data?.attributes?.firstName === 'Updated';
            },
            {
              timeout: 30_000,
              interval: 100,
              timeoutMessage: () =>
                [
                  'updated firstName was not visible via /update-person',
                  `last GET status=${lastStatus}`,
                  `last firstName=${JSON.stringify(updatedCard?.data?.attributes?.firstName)}`,
                  `add 201 body=${JSON.stringify(addResponse.body)}`,
                  `update 201 body=${JSON.stringify(response.body)}`,
                  `disk after add=${formatDiskSnapshot(postAddDisk)}`,
                  `disk after update=${formatDiskSnapshot(postUpdateDisk)}`,
                  `index after update=${JSON.stringify(postUpdateIndex)}`,
                ].join(' | '),
            },
          );
          assert.strictEqual(
            updatedCard?.data.attributes?.firstName,
            'Updated',
          );
        });
      });
      module('validation', function (hooks) {
        setupPermissionedRealmCached(hooks, {
          fixture: 'simple',
          permissions: {
            '*': ['read', 'write'],
          },
          realmURL,
          onRealmSetup,
        });
        test('rejects non-array atomic:operations', async function (assert) {
          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .send({ 'atomic:operations': 'not-an-array' })
            .expect(400);
          assert.strictEqual(response.status, 400);
          assert.strictEqual(response.body.errors.length, 1);
          let error = response.body.errors[0];
          assert.strictEqual(error.status, 400);
          assert.strictEqual(
            error.detail,
            `Request body must contain 'atomic:operations' array`,
          );
          assert.strictEqual(
            response.body.errors[0].title,
            'Invalid atomic:operations format',
          );
        });
        test('rejects request without atomic:operations array', async function (assert) {
          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .send({ data: { something: 'else' } })
            .expect(400);
          assert.strictEqual(response.body.errors.length, 1);
          let error = response.body.errors[0];
          assert.strictEqual(error.title, 'Invalid atomic:operations format');
          assert.strictEqual(error.status, 400);
          assert.strictEqual(
            error.detail,
            `Request body must contain 'atomic:operations' array`,
          );
        });
        test('rejects an operation that is not an object', async function (assert) {
          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .send({
              'atomic:operations': [
                null,
                'add',
                [],
                {
                  op: 'add',
                  href: 'fine.md',
                  data: { type: 'source', attributes: { content: '# Fine' } },
                },
              ],
            })
            .expect(400);
          assert.deepEqual(
            response.body.errors,
            [0, 1, 2].map(() => ({
              title: 'Invalid atomic:operations format',
              detail: 'Request operation must be an object',
              status: 400,
            })),
            'one error for each entry that is no operation, and none for the one that is',
          );
        });
        test('rejects if href is not present', async function (assert) {
          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .send({
              'atomic:operations': [{ op: 'add', data: { type: 'card' } }],
            })
            .expect(400);

          assert.strictEqual(response.body.errors.length, 1);
          let error = response.body.errors[0];
          assert.strictEqual(error.title, 'Invalid atomic:operations format');
          assert.strictEqual(error.status, 400);
          assert.strictEqual(
            error.detail,
            `Request operation must contain 'href' property`,
          );
        });
        test('rejects unsupported operation types', async function (assert) {
          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .send({
              'atomic:operations': [{ op: 'delete', data: { type: 'card' } }],
            })
            .expect(400);
          assert.strictEqual(response.body.errors.length, 2);
          let [error1, error2] = response.body.errors;
          assert.strictEqual(error1.title, 'Invalid atomic:operations format');
          assert.strictEqual(error1.status, 422);
          assert.strictEqual(
            error1.detail,
            `You tried to use an unsupported operation type: 'delete'. Only 'add' and 'update' operations are currently supported`,
          );
          assert.strictEqual(error2.title, 'Invalid atomic:operations format');
          assert.strictEqual(error2.status, 400);
          assert.strictEqual(
            error2.detail,
            `Request operation must contain 'href' property`,
          );
        });
        test('rejects unsupported resource types', async function (assert) {
          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .send({
              'atomic:operations': [
                { op: 'add', href: 'file.json', data: { type: 'file' } },
              ],
            })
            .expect(400);
          assert.strictEqual(response.body.errors.length, 1);
          let error = response.body.errors[0];
          assert.strictEqual(error.title, 'Invalid atomic:operations format');
          assert.strictEqual(error.status, 422);
          assert.strictEqual(
            error.detail,
            `You tried to use an unsupported resource type: 'file'. Only 'card' and 'source' resource types are currently supported`,
          );
        });

        test('rejects update when resource does not exist', async function (assert) {
          let response = await request
            .post('/_atomic')
            .set('Accept', SupportedMimeType.JSONAPI)
            .send({
              'atomic:operations': [
                {
                  op: 'update',
                  href: 'missing.json',
                  data: { type: 'card' },
                },
              ],
            })
            .expect(404);

          assert.strictEqual(response.body.errors.length, 1);
          let error = response.body.errors[0];
          assert.strictEqual(error.title, 'Resource does not exist');
          assert.strictEqual(error.status, 404);
          assert.strictEqual(
            error.detail,
            'Resource missing.json does not exist',
          );
        });
      });
    },
  );
});
