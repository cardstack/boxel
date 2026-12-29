import QUnit from 'qunit';
const { module, test } = QUnit;
import type { Test, SuperTest } from 'supertest';
import { join, basename } from 'path';
import type { RealmHttpServer as Server } from '../server.ts';
import type { DirResult } from 'tmp';
import fsExtra from 'fs-extra';
const { removeSync, writeJSONSync, writeFileSync } = fsExtra;
import type { Realm } from '@cardstack/runtime-common';
import {
  insertPermissions,
  removeRealmPermissions,
  rri,
} from '@cardstack/runtime-common';
import {
  setupPermissionedRealmCached,
  setupMatrixRoom,
  waitForRealmEvent,
  waitUntil,
  type RealmRequest,
  withRealmPath,
} from './helpers/index.ts';
import '@cardstack/runtime-common/helpers/code-equality-assertion';
import type { PgAdapter } from '@cardstack/postgres';
import type {
  RealmEvent,
  UpdateRealmEventContent,
} from '@cardstack/base/matrix-event';

module(basename(import.meta.filename), function () {
  module('file watcher realm events', function (hooks) {
    let realmURL = new URL('http://127.0.0.1:4444/test/');
    let testRealm: Realm;
    let testRealmHttpServer: Server;
    let request: RealmRequest;
    let serverRequest: SuperTest<Test>;
    let dir: DirResult;
    let dbAdapter: PgAdapter;
    let realmEventTimestampStart: number;

    function onRealmSetup(args: {
      testRealm: Realm;
      testRealmHttpServer: Server;
      request: SuperTest<Test>;
      dir: DirResult;
      dbAdapter: PgAdapter;
    }) {
      testRealm = args.testRealm;
      testRealmHttpServer = args.testRealmHttpServer;
      serverRequest = args.request;
      request = withRealmPath(args.request, realmURL);
      dir = args.dir;
      dbAdapter = args.dbAdapter;
    }

    function getRealmSetup() {
      return {
        testRealm,
        testRealmHttpServer,
        request,
        serverRequest,
        dir,
        dbAdapter,
      };
    }

    setupPermissionedRealmCached(hooks, {
      realmURL,
      permissions: {
        '*': ['read'],
        '@node-test_realm:localhost': ['read', 'realm-owner'],
      },
      subscribeToRealmEvents: true,
      onRealmSetup,
      fileSystem: {
        'person.gts': `
        import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";

        export class Person extends CardDef {
          @field firstName = contains(StringField);
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <h1><@fields.firstName/></h1>
            </template>
          }
          static embedded = class Embedded extends Component<typeof this> {
            <template>
              Embedded Card Person: <@fields.firstName/>
            </template>
          }
          static fitted = class Fitted extends Component<typeof this> {
            <template>
              Fitted Card Person: <@fields.firstName/>
            </template>
          }
        }
      `,
        'louis.json': {
          data: {
            attributes: {
              firstName: 'Louis',
            },
            meta: {
              adoptsFrom: {
                module: rri('./person'),
                name: 'Person',
              },
            },
          },
        },
      },
    });

    let { getMessagesSince } = setupMatrixRoom(hooks, getRealmSetup);

    type FileChangeType = 'added' | 'updated' | 'removed';

    function matchesFileChange(
      event: RealmEvent,
      changeType: FileChangeType,
      fileName: string,
    ): boolean {
      if (event.content.eventName !== 'update') {
        return false;
      }

      let content = event.content as UpdateRealmEventContent;

      switch (changeType) {
        case 'added':
          return (
            'added' in content && content.added?.includes(fileName) === true
          );
        case 'updated':
          return (
            'updated' in content && content.updated?.includes(fileName) === true
          );
        case 'removed':
          return (
            'removed' in content && content.removed?.includes(fileName) === true
          );
      }
    }

    async function waitForFileChange(
      changeType: FileChangeType,
      fileName: string,
    ): Promise<RealmEvent> {
      try {
        return await waitForRealmEvent(
          getMessagesSince,
          realmEventTimestampStart,
          {
            predicate: (event) =>
              matchesFileChange(event, changeType, fileName),
            timeout: 20000,
            timeoutMessage: `Waiting for ${changeType} event for ${fileName} exceeded timeout`,
          },
        );
      } catch (error) {
        // Log all received events to help debug failures
        let allMessages = await getMessagesSince(realmEventTimestampStart);
        console.log(
          `Failed waiting for ${changeType} event for ${fileName}. Received ${allMessages.length} messages:`,
        );
        allMessages.forEach((msg, index) => {
          console.log(`Message ${index + 1}:`, JSON.stringify(msg, null, 2));
        });
        throw error;
      }
    }

    test('file creation produces an added event', async function (assert) {
      realmEventTimestampStart = Date.now();

      let newFilePath = join(
        dir.name,
        'realm_server_1',
        'test',
        'new-file.json',
      );

      writeJSONSync(newFilePath, {
        data: {
          type: 'card',
          attributes: {
            cardTitle: 'Mango',
            name: 'Mango',
          },
          meta: {
            adoptsFrom: {
              module: './sample-card',
              name: 'SampleCard',
            },
          },
        },
      });

      let updateEvent = await waitForFileChange('added', basename(newFilePath));

      assert.deepEqual(updateEvent.content, {
        eventName: 'update',
        added: [basename(newFilePath)],
        realmURL: realmURL.href,
      });
    });

    test('file updating produces an updated event', async function (assert) {
      realmEventTimestampStart = Date.now();

      let updatedFilePath = join(
        dir.name,
        'realm_server_1',
        'test',
        'louis.json',
      );

      writeJSONSync(updatedFilePath, {
        data: {
          attributes: {
            firstName: 'Louis.',
          },
          meta: {
            adoptsFrom: {
              module: './person',
              name: 'Person',
            },
          },
        },
      });

      let updateEvent = await waitForFileChange(
        'updated',
        basename(updatedFilePath),
      );

      assert.deepEqual(updateEvent.content, {
        eventName: 'update',
        updated: [basename(updatedFilePath)],
        realmURL: realmURL.href,
      });
    });

    test('file deletion produces a removed event', async function (assert) {
      realmEventTimestampStart = Date.now();

      let deletedFilePath = join(
        dir.name,
        'realm_server_1',
        'test',
        'louis.json',
      );

      removeSync(deletedFilePath);

      let updateEvent = await waitForFileChange(
        'removed',
        basename(deletedFilePath),
      );

      assert.deepEqual(updateEvent.content, {
        eventName: 'update',
        removed: [basename(deletedFilePath)],
        realmURL: realmURL.href,
      });
    });

    test('file watcher invalidates caches after external edits', async function (assert) {
      const personFilePath = join(
        dir.name,
        'realm_server_1',
        'test',
        'person.gts',
      );
      const louisFilePath = join(
        dir.name,
        'realm_server_1',
        'test',
        'louis.json',
      );

      testRealm.__testOnlyClearCaches();

      let initialSourceResponse = await request
        .get('/person.gts')
        .set('Accept', 'application/vnd.card+source');
      assert.strictEqual(
        initialSourceResponse.headers['x-boxel-cache'],
        'miss',
        'initial card-source response seeds the cache',
      );

      let cachedSourceResponse = await request
        .get('/person.gts')
        .set('Accept', 'application/vnd.card+source');
      assert.strictEqual(
        cachedSourceResponse.headers['x-boxel-cache'],
        'hit',
        'card source is cached',
      );
      let cachedSourceBody = cachedSourceResponse.text.trim();

      await request.get('/louis').set('Accept', 'application/vnd.card+json');

      realmEventTimestampStart = Date.now();

      let updatedPersonSource = `
import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
import StringField from "@cardstack/base/string";

export class Person extends CardDef {
  @field firstName = contains(StringField);
  @field lastName = contains(StringField);
  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <h1><@fields.firstName/> <@fields.lastName/></h1>
    </template>
  }
  static embedded = class Embedded extends Component<typeof this> {
    <template>
      Embedded Card Person: <@fields.firstName/> <@fields.lastName/>
    </template>
  }
  static fitted = class Fitted extends Component<typeof this> {
    <template>
      Fitted Card Person: <@fields.firstName/> <@fields.lastName/>
    </template>
  }
}
      `.trim();

      writeFileSync(personFilePath, `${updatedPersonSource}\n`);
      writeJSONSync(louisFilePath, {
        data: {
          attributes: {
            firstName: 'Louis',
            lastName: 'Riel',
          },
          meta: {
            adoptsFrom: {
              module: './person',
              name: 'Person',
            },
          },
        },
      });

      await waitForFileChange('updated', basename(personFilePath));
      await waitForFileChange('updated', basename(louisFilePath));
      await testRealm.flushUpdateEvents();

      let updatedSourceResponse = await request
        .get('/person.gts')
        .set('Accept', 'application/vnd.card+source');

      assert.strictEqual(
        updatedSourceResponse.text.trim(),
        updatedPersonSource,
        'module source reflects the external edit',
      );
      assert.notStrictEqual(
        updatedSourceResponse.text.trim(),
        cachedSourceBody,
        'stale cached source was not served after external edits',
      );

      let repopulatedSourceResponse = await request
        .get('/person.gts')
        .set('Accept', 'application/vnd.card+source');

      assert.strictEqual(
        repopulatedSourceResponse.headers['x-boxel-cache'],
        'hit',
        'updated source is cached again after invalidation',
      );
      assert.strictEqual(
        repopulatedSourceResponse.text.trim(),
        updatedPersonSource,
        'cached source reflects the updated module after invalidation',
      );

      let updatedCardResponse = await request
        .get('/louis')
        .set('Accept', 'application/vnd.card+json');

      assert.strictEqual(
        updatedCardResponse.status,
        200,
        'card request succeeds',
      );
      assert.strictEqual(
        updatedCardResponse.body.data.attributes.firstName,
        'Louis',
        'existing attributes remain intact',
      );
      assert.strictEqual(
        updatedCardResponse.body.data.attributes.lastName,
        'Riel',
        'module and definition caches are refreshed after external edits',
      );
    });

    test('a change reported while the realm is being deleted is dropped without ending the process', async function (assert) {
      let realmDir = join(dir.name, 'realm_server_1', 'test');
      let unhandled: unknown[] = [];
      let onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      // Deleting a realm deletes its permissions before it is unmounted, and
      // indexing a change then finds no owner to index as. Outside tests that
      // lookup throws; in tests it falls back to a fixed owner, so it is made
      // to throw here as it does outside them. The realm's events go only to
      // people with permissions, so the lookup also says when the change
      // reached indexing.
      let ownerLookup = testRealm.getRealmOwnerUserId;
      let lookedUp = false;
      testRealm.getRealmOwnerUserId = async () => {
        lookedUp = true;
        throw new Error(`Cannot determine realm owner for realm ${realmURL}.`);
      };
      try {
        await removeRealmPermissions(dbAdapter, realmURL);
        removeSync(join(realmDir, 'louis.json'));
        await waitUntil(async () => lookedUp, {
          timeout: 20_000,
          timeoutMessage: 'the removed file never reached indexing',
        });
        await testRealm.flushUpdateEvents();
        assert.deepEqual(unhandled, [], 'no unhandled rejection');
      } finally {
        testRealm.getRealmOwnerUserId = ownerLookup;
        process.off('unhandledRejection', onUnhandled);
      }

      // The failed change leaves the realm's queue of changes moving: one
      // reported after it is still indexed.
      await insertPermissions(dbAdapter, realmURL, {
        '*': ['read'],
        '@node-test_realm:localhost': ['read', 'realm-owner'],
      });
      realmEventTimestampStart = Date.now();
      writeJSONSync(join(realmDir, 'mango.json'), {
        data: {
          attributes: { firstName: 'Mango' },
          meta: { adoptsFrom: { module: './person', name: 'Person' } },
        },
      });
      await waitForFileChange('added', 'mango.json');
      await testRealm.flushUpdateEvents();
      let response = await request
        .get('/mango')
        .set('Accept', 'application/vnd.card+json');
      assert.strictEqual(response.status, 200, 'the later change is indexed');
      assert.strictEqual(response.body.data.attributes.firstName, 'Mango');
    });

    test('a change that fails to index in a realm that still exists is logged and the next change is indexed', async function (assert) {
      let realmDir = join(dir.name, 'realm_server_1', 'test');
      let unhandled: unknown[] = [];
      let onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      // The realm keeps its permissions; only the first change's indexing
      // fails.
      let ownerLookup = testRealm.getRealmOwnerUserId;
      let failed = false;
      testRealm.getRealmOwnerUserId = async function (this: Realm) {
        if (!failed) {
          failed = true;
          throw new Error('indexing failed');
        }
        return await ownerLookup.call(this);
      };
      try {
        writeJSONSync(join(realmDir, 'pear.json'), {
          data: {
            attributes: { firstName: 'Pear' },
            meta: { adoptsFrom: { module: './person', name: 'Person' } },
          },
        });
        await waitUntil(async () => failed, {
          timeout: 20_000,
          timeoutMessage: 'the first change never reached indexing',
        });
        await testRealm.flushUpdateEvents();
        assert.deepEqual(unhandled, [], 'no unhandled rejection');
      } finally {
        testRealm.getRealmOwnerUserId = ownerLookup;
        process.off('unhandledRejection', onUnhandled);
      }

      realmEventTimestampStart = Date.now();
      writeJSONSync(join(realmDir, 'mango.json'), {
        data: {
          attributes: { firstName: 'Mango' },
          meta: { adoptsFrom: { module: './person', name: 'Person' } },
        },
      });
      await waitForFileChange('added', 'mango.json');
      await testRealm.flushUpdateEvents();
      let response = await request
        .get('/mango')
        .set('Accept', 'application/vnd.card+json');
      assert.strictEqual(response.status, 200, 'the later change is indexed');
      assert.strictEqual(response.body.data.attributes.firstName, 'Mango');
    });
  });
});
