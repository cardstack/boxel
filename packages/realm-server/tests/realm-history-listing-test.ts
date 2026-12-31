import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { RevisionSummary } from '@cardstack/runtime-common';
import { GitRealmHistoryReader } from '@cardstack/realm-historian/src/reader';
import { testRealmURLFor } from './helpers/index.ts';
import {
  aiAssistant,
  OTHER_WRITER,
  setupRecordingRealm,
  WRITER,
} from './helpers/realm-history-faults.ts';

// A superseded write changed nothing at HEAD, so a path-filtered `git log`
// doesn't list it. The reader inserts its revision after the revision that
// names it in `Boxel-Includes-Superseded`. Read a page at a time, a listing
// must hold every revision once and in the same place, wherever a page ends:
// on the naming revision, between two superseded revisions, or on one.

interface Shown {
  author: string;
  subject: string;
}

module(basename(import.meta.filename), function (hooks) {
  let realm = setupRecordingRealm(hooks, {
    realmURL: testRealmURLFor('test/'),
    fileSystem: { 'seed.txt': 'seed\n' },
  });

  // Starts a historian held before its first capture until `release`.
  function startHeld() {
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let reach!: () => void;
    let reached = new Promise<void>((resolve) => (reach = resolve));
    let held = false;
    realm.start({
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
    return { reached, release };
  }

  // docs/a.txt is written twice, then three times before realm-historian
  // captures any of the three, so the first two are superseded and the
  // third's revision names them, and once more after. docs/b.txt is written
  // between, which a listing of docs/a.txt leaves out.
  async function recordSupersededHistory(assert: Assert): Promise<void> {
    realm.start();
    await realm.write('docs/a.txt', 'one\n');
    await realm.recorded();
    await realm.write('docs/b.txt', 'b\n', { author: OTHER_WRITER });
    await realm.recorded();
    await realm.write('docs/a.txt', 'two\n', { author: OTHER_WRITER });
    await realm.recorded();
    await realm.stop();

    let held = startHeld();
    await realm.write('docs/a.txt', 'three\n');
    await held.reached;
    await realm.write('docs/a.txt', 'four\n', { author: OTHER_WRITER });
    await realm.write('docs/a.txt', 'five\n', {
      headers: aiAssistant({ toolCall: 'call-1' }),
    });
    held.release();
    await realm.recorded();

    await realm.write('docs/b.txt', 'b, again\n');
    await realm.recorded();
    await realm.write('docs/a.txt', 'six\n', { author: OTHER_WRITER });
    await realm.assertRecordedExactlyOnce(assert);
    await realm.stop();
  }

  function reader() {
    return new GitRealmHistoryReader({ historyRoot: realm.historyRoot });
  }

  async function listing(
    paths: string[],
    limit: number,
    before?: string,
  ): Promise<{ revisions: RevisionSummary[]; hasMore: boolean }> {
    let result = await reader().readHistory(realm.realmId, {
      paths,
      limit,
      includeDiffs: false,
      ...(before ? { before } : {}),
    });
    if (result.kind !== 'history') {
      throw new Error(`reading history answered ${result.kind}`);
    }
    return result;
  }

  // Every page of the listing at `limit`, joined, and whether each page
  // said more followed.
  async function paged(paths: string[], limit: number) {
    let revisions: RevisionSummary[] = [];
    let hasMore: boolean[] = [];
    let before: string | undefined;
    for (let page = 0; page < 50; page++) {
      let result = await listing(paths, limit, before);
      revisions.push(...result.revisions);
      hasMore.push(result.hasMore);
      if (!result.hasMore) {
        return { revisions, hasMore };
      }
      before = result.revisions[result.revisions.length - 1].id;
    }
    throw new Error(`paging ${paths} by ${limit} never ended`);
  }

  function shown(revisions: RevisionSummary[]): Shown[] {
    return revisions.map(({ author, message }) => ({
      author,
      subject: message.split('\n')[0],
    }));
  }

  test('a superseded revision is listed by path after the revision that names it', async function (assert) {
    await recordSupersededHistory(assert);
    let { revisions, hasMore } = await listing(['docs/a.txt'], 50);
    assert.false(hasMore);
    assert.deepEqual(shown(revisions), [
      { author: OTHER_WRITER, subject: 'Update docs/a.txt' },
      { author: WRITER, subject: 'Update docs/a.txt' },
      { author: OTHER_WRITER, subject: 'Update docs/a.txt (content not kept)' },
      { author: WRITER, subject: 'Update docs/a.txt (content not kept)' },
      { author: OTHER_WRITER, subject: 'Update docs/a.txt' },
      { author: WRITER, subject: 'Add docs/a.txt' },
    ]);
    assert.deepEqual(
      revisions[1].trailers['Boxel-Includes-Superseded'],
      [revisions[2].id, revisions[3].id].map((id) => `${id} docs/a.txt`),
      'the revision that records the path names both, newest first',
    );
  });

  test('paging a path at every page size lists each revision once, in the same place', async function (assert) {
    await recordSupersededHistory(assert);
    let whole = (await listing(['docs/a.txt'], 50)).revisions;
    for (let limit = 1; limit <= whole.length; limit++) {
      let { revisions, hasMore } = await paged(['docs/a.txt'], limit);
      assert.deepEqual(
        revisions.map(({ id }) => id),
        whole.map(({ id }) => id),
        `pages of ${limit}`,
      );
      let pages = Math.ceil(whole.length / limit);
      assert.deepEqual(
        hasMore,
        Array.from({ length: pages }, (_, page) => page < pages - 1),
        `pages of ${limit} say more follow until the last`,
      );
    }
  });

  test('paging a directory at every page size lists each revision once, in the same place', async function (assert) {
    await recordSupersededHistory(assert);
    let whole = (await listing(['docs/'], 50)).revisions;
    assert.deepEqual(shown(whole), [
      { author: OTHER_WRITER, subject: 'Update docs/a.txt' },
      { author: WRITER, subject: 'Update docs/b.txt' },
      { author: WRITER, subject: 'Update docs/a.txt' },
      { author: OTHER_WRITER, subject: 'Update docs/a.txt (content not kept)' },
      { author: WRITER, subject: 'Update docs/a.txt (content not kept)' },
      { author: OTHER_WRITER, subject: 'Update docs/a.txt' },
      { author: OTHER_WRITER, subject: 'Add docs/b.txt' },
      { author: WRITER, subject: 'Add docs/a.txt' },
    ]);
    for (let limit = 1; limit <= whole.length; limit++) {
      let { revisions } = await paged(['docs/'], limit);
      assert.deepEqual(
        revisions.map(({ id }) => id),
        whole.map(({ id }) => id),
        `pages of ${limit}`,
      );
    }
  });
});
