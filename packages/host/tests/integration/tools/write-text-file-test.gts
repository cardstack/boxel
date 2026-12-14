import { getOwner } from '@ember/owner';
import type { RenderingTestContext } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { aiToolContext } from '@cardstack/host/lib/host-base-tool';
import type NetworkService from '@cardstack/host/services/network';

import RealmService from '@cardstack/host/services/realm';
import WriteTextFileTool from '@cardstack/host/tools/write-text-file';

import {
  setupIntegrationTestRealm,
  setupLocalIndexing,
  testRealmURL,
  testRealmInfo,
  setupRealmCacheTeardown,
  withCachedRealmSetup,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { recordWrites } from '../../helpers/record-writes';
import { setupRenderingTest } from '../../helpers/setup';

let fetch: NetworkService['fetch'];

// A realm-prefix spelling of the test realm, registered per test, so the tool
// receives the realm identifier in prefix form from `realmOf`.
const testRealmPrefix = '@test/write-realm/';

class StubRealmService extends RealmService {
  get defaultReadableRealm() {
    return {
      path: testRealmURL,
      info: testRealmInfo,
    };
  }

  realmOf(input: URL | string) {
    let str = input instanceof URL ? input.href : input;
    if (str.startsWith(testRealmURL)) {
      return testRealmURL;
    }
    if (str.startsWith(testRealmPrefix)) {
      return testRealmPrefix as ReturnType<RealmService['realmOf']>;
    }
    return undefined;
  }
}

module('Integration | tools | write-text-file', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks);

  hooks.beforeEach(function (this: RenderingTestContext) {
    getOwner(this)!.register('service:realm', StubRealmService);
    fetch = getService('network').fetch;
  });

  setupRealmCacheTeardown(hooks);

  hooks.beforeEach(async function () {
    await withCachedRealmSetup(async () =>
      setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {},
      }),
    );
  });

  test('writes a text file', async function (assert) {
    let toolService = getService('tool-service');
    let writeTextFileCommand = new WriteTextFileTool(toolService.toolContext);
    await writeTextFileCommand.execute({
      path: 'test.txt',
      content: 'Hello!',
      realm: testRealmURL,
    });
    let response = await fetch(new URL('test.txt', testRealmURL));
    let content = await response.text();
    assert.strictEqual(content, 'Hello!');
  });

  test('marks a file the AI assistant writes with its room and tool call', async function (assert) {
    let recorded = recordWrites();
    try {
      let tool = new WriteTextFileTool(
        aiToolContext(getService('tool-service').toolContext, {
          roomId: '!room:localhost',
          toolCallId: 'call-7',
        }),
      );
      await tool.execute({
        path: 'ai.txt',
        content: 'From the assistant',
        realm: testRealmURL,
      });
    } finally {
      recorded.stop();
    }
    assert.deepEqual(recorded.writeHeadersOf(`${testRealmURL}ai.txt`), {
      channel: 'ai-assistant',
      agent: null,
      room: '!room:localhost',
      toolCall: 'call-7',
    });
  });

  test('writes a text file into a realm registered in prefix form', async function (assert) {
    let { virtualNetwork } = getService('network');
    virtualNetwork.addRealmMapping(testRealmPrefix, testRealmURL);
    try {
      let toolService = getService('tool-service');
      let writeTextFileCommand = new WriteTextFileTool(toolService.toolContext);
      let result = await writeTextFileCommand.execute({
        path: 'prefixed.txt',
        content: 'Hello, prefix!',
        realm: testRealmPrefix,
      });
      assert.strictEqual(
        result.fileIdentifier,
        `${testRealmPrefix}prefixed.txt`,
        'the result keeps the prefix-form identifier',
      );
      let response = await fetch(new URL('prefixed.txt', testRealmURL));
      assert.strictEqual(await response.text(), 'Hello, prefix!');
    } finally {
      virtualNetwork.removeRealmMapping(testRealmPrefix);
    }
  });

  test('fails if the file already exists', async function (assert) {
    let toolService = getService('tool-service');
    let writeTextFileCommand = new WriteTextFileTool(toolService.toolContext);
    await writeTextFileCommand.execute({
      path: 'test.txt',
      content: 'Hello!',
      realm: testRealmURL,
    });
    try {
      await writeTextFileCommand.execute({
        path: 'test.txt',
        content: 'Hello again!',
        realm: testRealmURL,
      });
      assert.notOk(true, 'Should have thrown an error');
    } catch (error: any) {
      assert.ok(
        error.message.includes('File already exists'),
        'Error message should mention file exists',
      );
    }
    let response = await fetch(new URL('test.txt', testRealmURL));
    let content = await response.text();
    assert.strictEqual(content, 'Hello!');
  });

  test('is able to overwrite a file', async function (assert) {
    let toolService = getService('tool-service');
    let writeTextFileCommand = new WriteTextFileTool(toolService.toolContext);
    await writeTextFileCommand.execute({
      path: 'test.txt',
      content: 'Hello!',
      realm: testRealmURL,
    });
    await writeTextFileCommand.execute({
      path: 'test.txt',
      content: 'Hello again!',
      realm: testRealmURL,
      overwrite: true,
    });
    let response = await fetch(new URL('test.txt', testRealmURL));
    let content = await response.text();
    assert.strictEqual(content, 'Hello again!');
  });

  test('handles a leading slash in the path', async function (assert) {
    let toolService = getService('tool-service');
    let writeTextFileCommand = new WriteTextFileTool(toolService.toolContext);
    await writeTextFileCommand.execute({
      path: '/test.txt',
      content: 'Hello with slash!',
      realm: testRealmURL,
    });
    let response = await fetch(new URL('test.txt', testRealmURL));
    let content = await response.text();
    assert.strictEqual(content, 'Hello with slash!');
  });

  test('useNonConflictingFilename writes to a new file when content exists', async function (assert) {
    let toolService = getService('tool-service');
    let cardService = getService('card-service');
    let writeTextFileCommand = new WriteTextFileTool(toolService.toolContext);
    await cardService.saveSource(
      new URL('test.txt', testRealmURL),
      'Already here',
      'create-file',
    );

    let result = await writeTextFileCommand.execute({
      path: 'test.txt',
      content: 'Hello!',
      realm: testRealmURL,
      useNonConflictingFilename: true,
    });

    assert.strictEqual(result.fileIdentifier, `${testRealmURL}test-1.txt`);

    let originalResponse = await fetch(new URL('test.txt', testRealmURL));
    let originalContent = await originalResponse.text();
    assert.strictEqual(originalContent, 'Already here');

    let newResponse = await fetch(new URL('test-1.txt', testRealmURL));
    let newContent = await newResponse.text();
    assert.strictEqual(newContent, 'Hello!');
  });

  test('useNonConflictingFilename reuses an existing blank file', async function (assert) {
    let toolService = getService('tool-service');
    let cardService = getService('card-service');
    let writeTextFileCommand = new WriteTextFileTool(toolService.toolContext);
    await cardService.saveSource(
      new URL('empty.txt', testRealmURL),
      '',
      'create-file',
    );

    let result = await writeTextFileCommand.execute({
      path: 'empty.txt',
      content: '',
      realm: testRealmURL,
      useNonConflictingFilename: true,
    });

    assert.strictEqual(result.fileIdentifier, `${testRealmURL}empty.txt`);

    let { status, content } = await cardService.getSource(
      new URL('empty.txt', testRealmURL),
    );
    assert.strictEqual(status, 200);
    assert.strictEqual(content, '');

    let nonConflicting = await cardService.getSource(
      new URL('empty-1.txt', testRealmURL),
    );
    assert.strictEqual(nonConflicting.status, 404);
  });

  test('useNonConflictingFilename writes into an existing blank file when content is provided', async function (assert) {
    let toolService = getService('tool-service');
    let cardService = getService('card-service');
    let writeTextFileCommand = new WriteTextFileTool(toolService.toolContext);
    await cardService.saveSource(
      new URL('empty.txt', testRealmURL),
      '',
      'create-file',
    );

    let result = await writeTextFileCommand.execute({
      path: 'empty.txt',
      content: 'Now filled',
      realm: testRealmURL,
      useNonConflictingFilename: true,
    });

    assert.strictEqual(result.fileIdentifier, `${testRealmURL}empty.txt`);

    let { status, content } = await cardService.getSource(
      new URL('empty.txt', testRealmURL),
    );
    assert.strictEqual(status, 200);
    assert.strictEqual(content, 'Now filled');
  });

  test('throws an error when an invalid realm is provided', async function (assert) {
    let toolService = getService('tool-service');
    let writeTextFileCommand = new WriteTextFileTool(toolService.toolContext);
    try {
      await writeTextFileCommand.execute({
        path: 'bad.txt',
        content: 'Nope',
        realm: 'https://not-a-known-realm.example/',
      });
      assert.notOk(true, 'Should have thrown an error for invalid realm');
    } catch (error: any) {
      assert.ok(
        error.message.includes('Invalid or unknown realm provided'),
        'Error message should mention invalid realm',
      );
    }
  });

  test('throws when overwrite and useNonConflictingFilename are both true', async function (assert) {
    let toolService = getService('tool-service');
    let writeTextFileCommand = new WriteTextFileTool(toolService.toolContext);
    try {
      await writeTextFileCommand.execute({
        path: 'test.txt',
        content: 'Hello!',
        realm: testRealmURL,
        overwrite: true,
        useNonConflictingFilename: true,
      });
      assert.notOk(true, 'Should have thrown an error');
    } catch (error: any) {
      assert.ok(
        error.message.includes('overwrite and useNonConflictingFilename'),
        'Error message should mention conflicting flags',
      );
    }
  });
});
