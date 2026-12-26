import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { computeContentHash } from '@cardstack/runtime-common';
import {
  parseSizeOnlyMarker,
  runGit,
  SIZE_ONLY_MARKER_NAME,
} from '@cardstack/realm-historian/src/repo-format';
import { testRealmURLFor } from './helpers/index.ts';
import {
  OTHER_WRITER,
  setupRecordingRealm,
  WRITER,
} from './helpers/realm-history-faults.ts';

// An appended change records the bytes its write left: the file's first
// `size` bytes, however much later appends have added by the time
// realm-historian reads it. Above the size threshold it reads nothing, and
// records a size-only entry of the size and fingerprint the event carries.
// The recorder is held before its first capture until a second append, by
// another writer so it is a revision of its own, has landed.

const LOG = 'telemetry.log';
const BOOT = 'boot\n';
const FIRST = 'first append\n';
const SECOND = 'second append\n';

// What a revision holds at `path`: its bytes, or the size-only entry that
// stands for them.
type Held =
  | { kind: 'blob'; content: string }
  | { kind: 'size-only'; size: number; fingerprint: string };

module(basename(import.meta.filename), function (hooks) {
  let realm = setupRecordingRealm(hooks, {
    realmURL: testRealmURLFor('test/'),
    fileSystem: { [LOG]: BOOT },
  });

  async function warmUp(): Promise<number> {
    realm.start();
    await realm.write('warm.txt', 'warm\n');
    await realm.recorded();
    await realm.stop();
    return (await realm.revisions()).length;
  }

  // Appends FIRST, holds the recorder before capturing it until SECOND has
  // landed too, then lets it record both.
  async function appendTwiceBeforeCapture(
    assert: Assert,
    sizeOnlyThresholdBytes?: number,
  ): Promise<Held[]> {
    let before = await warmUp();
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let reach!: () => void;
    let reached = new Promise<void>((resolve) => (reach = resolve));
    let held = false;
    realm.start({
      sizeOnlyThresholdBytes,
      before: {
        capture: async () => {
          if (!held) {
            held = true;
            reach();
            await released;
          }
        },
      },
    });
    await realm.append(LOG, FIRST.trimEnd(), { author: WRITER });
    await reached;
    await realm.append(LOG, SECOND.trimEnd(), { author: OTHER_WRITER });
    release();
    await realm.assertRecordedExactlyOnce(assert);

    let added = (await realm.revisions()).slice(before);
    assert.deepEqual(
      added.map(({ trailers }) => trailers.superseded),
      [undefined, undefined],
      'two revisions, neither superseded',
    );
    let recorded: Held[] = [];
    for (let { id } of added) {
      recorded.push(await heldAt(id));
    }
    return recorded;
  }

  async function heldAt(revision: string): Promise<Held> {
    let listing = (
      await runGit(realm.gitDir, ['ls-tree', '-r', '--full-tree', revision])
    ).toString('utf8');
    for (let line of listing.split('\n').filter(Boolean)) {
      let [meta, path] = line.split('\t');
      let id = meta.split(' ')[2];
      if (path === LOG) {
        let blob = await runGit(realm.gitDir, ['cat-file', 'blob', id]);
        return { kind: 'blob', content: blob.toString('utf8') };
      }
      if (path === `${LOG}/${SIZE_ONLY_MARKER_NAME}`) {
        let blob = await runGit(realm.gitDir, ['cat-file', 'blob', id]);
        let { size, fingerprint } = parseSizeOnlyMarker(blob)!;
        return { kind: 'size-only', size, fingerprint };
      }
    }
    throw new Error(`${revision} holds nothing at ${LOG}`);
  }

  let sizeOnly = (content: string): Held => ({
    kind: 'size-only',
    size: Buffer.byteLength(content),
    fingerprint: computeContentHash(Buffer.from(content)),
  });

  test('an append below the threshold records only the bytes it left, though a later append landed before capture', async function (assert) {
    let held = await appendTwiceBeforeCapture(assert);
    assert.deepEqual(held, [
      { kind: 'blob', content: BOOT + FIRST },
      { kind: 'blob', content: BOOT + FIRST + SECOND },
    ]);
  });

  test('an append above the threshold is a size-only entry of the size its write left, though a later append landed before capture', async function (assert) {
    // Smaller than the file before either append.
    let held = await appendTwiceBeforeCapture(assert, 4);
    assert.deepEqual(held, [
      sizeOnly(BOOT + FIRST),
      sizeOnly(BOOT + FIRST + SECOND),
    ]);
  });

  test('a file whose appends cross the threshold is a blob below it and a size-only entry above it', async function (assert) {
    let threshold = Buffer.byteLength(BOOT + FIRST);
    let held = await appendTwiceBeforeCapture(assert, threshold);
    assert.deepEqual(held, [
      { kind: 'blob', content: BOOT + FIRST },
      sizeOnly(BOOT + FIRST + SECOND),
    ]);
  });
});
