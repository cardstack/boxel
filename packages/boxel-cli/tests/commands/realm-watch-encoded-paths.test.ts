import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pull } from '../../src/commands/realm/pull.ts';
import { RealmWatcher } from '../../src/commands/realm/watch/start.ts';
import { FakeRealm, runCommand } from '../helpers/fake-realm.ts';

// A realm's `_mtimes` keys are URL-encoded hrefs, while the sync manifest and
// local listings use decoded paths. The watcher has to read them the same way,
// or a file whose path needs encoding looks deleted under one name and added
// under the other.

const ROOT = 'https://realms.example.test/example-user/example-realm/';
const SPACED = 'Knowledge Articles/foo.json';

let localDir: string;

beforeEach(() => {
  localDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-watch-encoded-')),
  );
});

afterEach(() => {
  fs.rmSync(localDir, { recursive: true, force: true });
});

describe('realm watch → encoded paths', () => {
  it('leaves a pulled file whose path needs encoding where it is', async () => {
    const realm = new FakeRealm(ROOT, {
      'hello.gts': 'export const hello = 1;\n',
      [SPACED]: '{"a":1}\n',
    });
    await runCommand(() =>
      pull(ROOT, localDir, {
        authenticator: realm.authenticator(),
        claudeSkills: false,
      }),
    );

    const watcher = new RealmWatcher(
      { realmUrl: ROOT, localDir },
      realm.authenticator(),
      { debounceMs: 0, claudeSkills: false },
    );
    let flushed: Awaited<ReturnType<RealmWatcher['flushPending']>> | undefined;
    await runCommand(async () => {
      await watcher.initialize();
      await watcher.poll();
      flushed = await watcher.flushPending();
    });
    watcher.shutdown();

    expect(flushed?.pulled).toEqual([]);
    expect(flushed?.deleted).toEqual([]);
    expect(fs.readFileSync(path.join(localDir, SPACED), 'utf8')).toBe(
      '{"a":1}\n',
    );
    expect(fs.existsSync(path.join(localDir, 'Knowledge%20Articles'))).toBe(
      false,
    );
  });
});
