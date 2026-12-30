import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  RealmWatcher,
  watchRealms,
} from '../../src/commands/realm/watch/start.ts';
import type { RealmAuthenticator } from '../../src/lib/realm-authenticator.ts';
import { loadManifest } from '../../src/lib/sync-manifest.ts';
import { FakeRealm } from '../helpers/fake-realm.ts';

// What a flush does when a poll or a stop arrives while it is downloading.
// Each test holds a download open, so the overlap never depends on timing.

const ROOT = 'https://realms.example.test/example-user/example-realm/';

let localDir: string;

beforeEach(() => {
  localDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-watch-flush-')),
  );
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(localDir, { recursive: true, force: true });
});

// Holds the realm's answer for one file until `release`. The answer ignores
// the request's abort signal, as a request stuck before it is sent would.
function holdDownload(realm: FakeRealm, file: string) {
  let release!: () => void;
  let started!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const requested = new Promise<void>((resolve) => (started = resolve));
  const downloads: string[] = [];
  const inner = realm.authenticator();
  const authenticator: RealmAuthenticator = {
    authedRealmFetch: async (input, init) => {
      const relativePath = String(input).slice(ROOT.length);
      if (relativePath !== '_mtimes') {
        downloads.push(relativePath);
      }
      const response = await inner.authedRealmFetch(input, init);
      if (relativePath === file) {
        started();
        await released;
      }
      return response;
    },
  };
  return { authenticator, downloads, requested, release };
}

function watcherFor(authenticator: RealmAuthenticator): RealmWatcher {
  return new RealmWatcher({ realmUrl: ROOT, localDir }, authenticator, {
    debounceMs: 0,
    claudeSkills: false,
  });
}

function readLocal(file: string): string {
  return fs.readFileSync(path.join(localDir, file), 'utf8');
}

describe('realm watch → a poll during a flush', () => {
  it('does not download a file again while it is being applied', async () => {
    const realm = new FakeRealm(ROOT, { 'a.txt': 'one' });
    const held = holdDownload(realm, 'a.txt');
    const watcher = watcherFor(held.authenticator);
    await watcher.initialize();
    await watcher.poll();
    const flush = watcher.flushPending();
    await held.requested;

    expect(await watcher.poll()).toBe(false);
    expect(watcher.pendingCount).toBe(0);

    held.release();
    expect((await flush).pulled).toEqual(['a.txt']);
    expect(await watcher.poll()).toBe(false);
    expect(held.downloads).toEqual(['a.txt']);
    await watcher.shutdown();
  });

  it('applies a newer change after the running flush, not alongside it', async () => {
    const realm = new FakeRealm(ROOT, { 'a.txt': 'one' });
    const held = holdDownload(realm, 'a.txt');
    const watcher = watcherFor(held.authenticator);
    await watcher.initialize();
    await watcher.poll();
    const first = watcher.flushPending();
    await held.requested;

    realm.write('a.txt', 'two');
    expect(await watcher.poll()).toBe(true);
    const second = watcher.flushPending();
    // Long enough for a flush that didn't wait to reach its download.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(held.downloads).toEqual(['a.txt']);

    held.release();
    expect((await first).pulled).toEqual(['a.txt']);
    expect((await second).pulled).toEqual(['a.txt']);
    expect(readLocal('a.txt')).toBe('two');
    await watcher.shutdown();
  });

  it('notices that a file being downloaded was deleted from the realm', async () => {
    const realm = new FakeRealm(ROOT, { 'a.txt': 'one' });
    const held = holdDownload(realm, 'a.txt');
    const watcher = watcherFor(held.authenticator);
    await watcher.initialize();
    await watcher.poll();
    const first = watcher.flushPending();
    await held.requested;

    realm.remove('a.txt');
    expect(await watcher.poll()).toBe(true);
    held.release();
    await first;
    expect((await watcher.flushPending()).deleted).toEqual(['a.txt']);
    expect(fs.existsSync(path.join(localDir, 'a.txt'))).toBe(false);
    await watcher.shutdown();
  });
});

describe('realm watch → a flush that fails partway', () => {
  it('applies and records the other files, and retries the one that failed', async () => {
    const realm = new FakeRealm(ROOT, {
      'a.txt': 'one',
      'b.txt': 'one',
      'c.txt': 'one',
    });
    realm.unreadable.add('b.txt');
    const watcher = watcherFor(realm.authenticator());
    await watcher.initialize();
    await watcher.poll();
    await expect(watcher.flushPending()).rejects.toThrow(
      'Could not apply b.txt',
    );
    expect(readLocal('c.txt')).toBe('one');

    realm.unreadable.clear();
    await watcher.poll();
    const retried = await watcher.flushPending();
    expect(retried.pulled).toEqual(['b.txt']);
    expect(retried.skipped).toEqual([]);
    await watcher.shutdown();
  });
});

describe('realm watch → a stop during a poll', () => {
  it('cancels the request without reporting an error', async () => {
    const realm = new FakeRealm(ROOT);
    const inner = realm.authenticator();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    let polls = 0;
    let started!: () => void;
    const requested = new Promise<void>((resolve) => (started = resolve));
    let cancelled = false;
    const authenticator: RealmAuthenticator = {
      authedRealmFetch: (input, init) => {
        // The first request is the watcher's access check.
        if (++polls === 1) return inner.authedRealmFetch(input, init);
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            cancelled = true;
            reject(init.signal!.reason);
          });
          started();
        });
      },
    };
    const controller = new AbortController();
    const run = watchRealms([{ realmUrl: ROOT, localDir }], {
      authenticator,
      quiet: true,
      claudeSkills: false,
      signal: controller.signal,
    });
    await requested;
    controller.abort();
    await run;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(cancelled).toBe(true);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe('realm watch → a stop during a flush', () => {
  it('returns while a download is stalled, and writes nothing afterwards', async () => {
    const realm = new FakeRealm(ROOT, {
      'a.txt': 'one',
      'b.txt': 'one',
      'c.txt': 'one',
    });
    const held = holdDownload(realm, 'b.txt');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const controller = new AbortController();
    const run = watchRealms([{ realmUrl: ROOT, localDir }], {
      authenticator: held.authenticator,
      intervalMs: 5,
      debounceMs: 0,
      quiet: true,
      claudeSkills: false,
      signal: controller.signal,
    });
    await held.requested;
    controller.abort();
    expect((await run).error).toBeUndefined();

    const visible = () =>
      fs.readdirSync(localDir).filter((name) => !name.startsWith('.'));
    expect(visible()).toEqual(['a.txt']);
    expect(readLocal('a.txt')).toBe('one');
    // The file that was applied is on record, so the next watch doesn't take
    // it for a local edit.
    const manifest = await loadManifest(localDir);
    expect(Object.keys(manifest!.files)).toEqual(['a.txt']);
    expect(Object.keys(manifest!.remoteMtimes!)).toEqual(['a.txt']);

    held.release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(visible()).toEqual(['a.txt']);
    expect(held.downloads).toEqual(['a.txt', 'b.txt']);
    expect(errors).not.toHaveBeenCalled();
  });

  it('waits for a file that is being written, and holds the lock until then', async () => {
    const realm = new FakeRealm(ROOT, { 'a.txt': 'one' });
    let release!: () => void;
    let started!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const writing = new Promise<void>((resolve) => (started = resolve));
    // `downloadFile` writes the file itself, so holding its return holds the
    // flush at a point where a stop has nothing left to cancel.
    const download = vi.spyOn(
      RealmWatcher.prototype as unknown as {
        downloadFile: (...args: unknown[]) => Promise<void>;
      },
      'downloadFile',
    );
    download.mockImplementation(async (_file, localPath) => {
      fs.writeFileSync(String(localPath), '');
      started();
      await released;
      fs.writeFileSync(String(localPath), 'one');
    });

    const controller = new AbortController();
    let resolved = false;
    const run = watchRealms([{ realmUrl: ROOT, localDir }], {
      authenticator: realm.authenticator(),
      intervalMs: 5,
      debounceMs: 0,
      quiet: true,
      claudeSkills: false,
      signal: controller.signal,
    }).then((result) => {
      resolved = true;
      return result;
    });
    await writing;
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(resolved).toBe(false);
    expect(fs.existsSync(path.join(localDir, '.boxel-watch.lock'))).toBe(true);

    release();
    expect((await run).error).toBeUndefined();
    expect(readLocal('a.txt')).toBe('one');
    expect(fs.existsSync(path.join(localDir, '.boxel-watch.lock'))).toBe(false);
  });
});
