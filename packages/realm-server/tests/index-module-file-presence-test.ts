import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import type { Reader } from '@cardstack/runtime-common';
import { moduleFileIsServed } from '@cardstack/runtime-common/index-runner/module-file-presence';

const realm = 'http://127.0.0.1:4444/module-presence/';

// A realm that answers each file with a status, serves the files given
// `serves`, throws for the files given `throws`, and answers 404 for the rest.
function realmReader(answers: {
  serves?: string[];
  statuses?: Record<string, number>;
  throws?: string[];
}): Reader {
  return {
    async readFile(fileURL: URL, opts) {
      let name = fileURL.href.slice(realm.length);
      if (answers.throws?.includes(name)) {
        throw new Error(`the read of ${name} was cut off`);
      }
      if (answers.serves?.includes(name)) {
        return { content: '', lastModified: 1, path: name };
      }
      opts?.onNoFile?.(answers.statuses?.[name] ?? 404);
      return undefined;
    },
    async readStream() {
      return undefined;
    },
    async mtimes() {
      return {};
    },
  };
}

const urls = ['person.gts', 'person.ts'].map(
  (name) => new URL(`${realm}${name}`),
);

module(basename(import.meta.filename), function () {
  test('a module served at any of its extensions is there', async function (assert) {
    assert.true(
      await moduleFileIsServed(
        realmReader({ serves: ['person.ts'], statuses: { 'person.gts': 503 } }),
        urls,
      ),
    );
  });

  test('the realm saying the file is not there is a removal', async function (assert) {
    for (let status of [404, 410, 403, 200]) {
      assert.false(
        await moduleFileIsServed(
          realmReader({
            statuses: { 'person.gts': status, 'person.ts': status },
          }),
          urls,
        ),
        `an answer of ${status} with no file`,
      );
    }
  });

  test('a server error or a failed read is not a removal', async function (assert) {
    await assert.rejects(
      moduleFileIsServed(realmReader({ statuses: { 'person.ts': 503 } }), urls),
      /answered 503/,
      'a 5xx for one extension, with 404 for the other',
    );
    await assert.rejects(
      moduleFileIsServed(realmReader({ throws: ['person.gts'] }), urls),
      /was cut off/,
      'a read that fails after the reader retries',
    );
  });
});
