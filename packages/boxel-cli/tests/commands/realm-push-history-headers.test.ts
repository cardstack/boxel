import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pull } from '../../src/commands/realm/pull.ts';
import { pushCommand } from '../../src/commands/realm/push.ts';
import { sync } from '../../src/commands/realm/sync.ts';
import { FakeRealm, runCommand } from '../helpers/fake-realm.ts';

// The realm's history records a push as one revision when every write of the
// push carries one push id, and closes that revision on the write marked
// final. Uploads and deletes go out concurrently, so these check that the
// mark is on a write sent once every other write was answered.

const ROOT = 'https://realms.example.test/example-user/example-realm/';

let localDir: string;
let realm: FakeRealm;

function writeLocal(relativePath: string, content: string): void {
  fs.writeFileSync(path.join(localDir, relativePath), content);
}

function pushHeaders() {
  return realm.writes.map((write) => ({
    write: `${write.method} ${write.path}`,
    pushId: write.headers.get('X-Boxel-Push-Id'),
    final: write.headers.get('X-Boxel-Push-Final'),
    othersInFlight: write.othersInFlight,
  }));
}

function expectOnePush(headers: ReturnType<typeof pushHeaders>) {
  const pushId = headers[0]?.pushId;
  expect(pushId).toMatch(/^[0-9a-f-]{36}$/);
  expect(headers.every((write) => write.pushId === pushId)).toBe(true);
  expect(headers.map((write) => write.final)).toEqual([
    ...headers.slice(1).map(() => null),
    'true',
  ]);
  expect(headers.at(-1)!.othersInFlight).toBe(0);
}

beforeEach(() => {
  localDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-push-history-headers-')),
  );
});

afterEach(() => {
  fs.rmSync(localDir, { recursive: true, force: true });
});

describe('realm push → push id headers', () => {
  it('sends one push id on every write and marks the last delete final', async () => {
    realm = new FakeRealm(ROOT, { 'stale.gts': 'old\n', 'gone.gts': 'old\n' });
    writeLocal('a.gts', 'a\n');
    writeLocal('b.gts', 'b\n');
    writeLocal('logo.png', 'png');
    realm.slowWriteMs = 20;

    const result = await runCommand(() =>
      pushCommand(localDir, ROOT, {
        authenticator: realm.authenticator(),
        delete: true,
        atomicBatchSize: 1,
      }),
    );

    expect(result.stderr).toBe('');
    const headers = pushHeaders();
    expect(headers.map((write) => write.write).sort()).toEqual([
      'DELETE gone.gts',
      'DELETE stale.gts',
      'POST _atomic',
      'POST _atomic',
      'POST logo.png',
    ]);
    expectOnePush(headers);
    expect(headers.at(-1)!.write).toBe('DELETE stale.gts');
  });

  it('marks the last text batch final once the binary uploads are answered', async () => {
    realm = new FakeRealm(ROOT);
    writeLocal('a.gts', 'a\n');
    writeLocal('b.gts', 'b\n');
    writeLocal('logo.png', 'png');
    writeLocal('icon.png', 'png');
    realm.slowWriteMs = 50;

    const result = await runCommand(() =>
      pushCommand(localDir, ROOT, {
        authenticator: realm.authenticator(),
        atomicBatchSize: 1,
      }),
    );

    expect(result.stderr).toBe('');
    const headers = pushHeaders();
    expect(headers).toHaveLength(4);
    expectOnePush(headers);
    expect(headers.at(-1)!.write).toBe('POST _atomic');
  });

  it('marks the last binary upload final when there is no text', async () => {
    realm = new FakeRealm(ROOT);
    writeLocal('logo.png', 'png');
    writeLocal('icon.png', 'png');
    writeLocal('photo.png', 'png');
    realm.slowWriteMs = 50;

    const result = await runCommand(() =>
      pushCommand(localDir, ROOT, { authenticator: realm.authenticator() }),
    );

    expect(result.stderr).toBe('');
    const headers = pushHeaders();
    expect(headers).toHaveLength(3);
    expectOnePush(headers);
  });

  it('marks no write final once a write of the push got no answer', async () => {
    realm = new FakeRealm(ROOT, { 'stale.gts': 'old\n', 'gone.gts': 'old\n' });
    writeLocal('a.gts', 'a\n');
    // The realm may still apply this delete after the push's last request.
    realm.unansweredWrites.add('gone.gts');

    await runCommand(() =>
      pushCommand(localDir, ROOT, {
        authenticator: realm.authenticator(),
        delete: true,
      }),
    );

    const headers = pushHeaders();
    expect(headers.map((write) => write.write)).toEqual([
      'POST _atomic',
      'DELETE gone.gts',
      'DELETE stale.gts',
    ]);
    expect(new Set(headers.map((write) => write.pushId)).size).toBe(1);
    expect(headers.map((write) => write.final)).toEqual([null, null, null]);
  });

  it('marks no write final once a binary upload got no answer', async () => {
    realm = new FakeRealm(ROOT);
    writeLocal('a.gts', 'a\n');
    writeLocal('logo.png', 'png');
    realm.unansweredWrites.add('logo.png');

    await runCommand(() =>
      pushCommand(localDir, ROOT, { authenticator: realm.authenticator() }),
    );

    expect(pushHeaders().map((write) => write.final)).toEqual([null, null]);
  });

  it('gives each push its own id', async () => {
    realm = new FakeRealm(ROOT);
    writeLocal('a.gts', 'a\n');
    await runCommand(() =>
      pushCommand(localDir, ROOT, { authenticator: realm.authenticator() }),
    );
    writeLocal('a.gts', 'a2\n');
    await runCommand(() =>
      pushCommand(localDir, ROOT, { authenticator: realm.authenticator() }),
    );

    const [first, second] = pushHeaders();
    expect(first!.pushId).toBeTruthy();
    expect(second!.pushId).toBeTruthy();
    expect(second!.pushId).not.toBe(first!.pushId);
  });
});

describe('realm sync → push id headers', () => {
  it('sends its uploads and remote deletes as one push, the last delete final', async () => {
    realm = new FakeRealm(ROOT, {
      'a.gts': 'a\n',
      'b.gts': 'b\n',
      'c.gts': 'c\n',
    });
    await runCommand(() =>
      pull(ROOT, localDir, {
        authenticator: realm.authenticator(),
        claudeSkills: false,
      }),
    );
    writeLocal('a.gts', 'a2\n');
    fs.rmSync(path.join(localDir, 'b.gts'));
    fs.rmSync(path.join(localDir, 'c.gts'));
    realm.slowWriteMs = 50;

    const result = await sync(localDir, ROOT, {
      authenticator: realm.authenticator(),
      preferLocal: true,
      delete: true,
      claudeSkills: false,
    });

    expect(result.error).toBeUndefined();
    const headers = pushHeaders();
    expect(headers.map((write) => write.write).sort()).toEqual([
      'DELETE b.gts',
      'DELETE c.gts',
      'POST _atomic',
    ]);
    expectOnePush(headers);
    expect(headers.at(-1)!.write).toMatch(/^DELETE /);
  });

  it('marks no write final once its upload got no answer', async () => {
    realm = new FakeRealm(ROOT, { 'a.gts': 'a\n', 'b.gts': 'b\n' });
    await runCommand(() =>
      pull(ROOT, localDir, {
        authenticator: realm.authenticator(),
        claudeSkills: false,
      }),
    );
    writeLocal('a.gts', 'a2\n');
    fs.rmSync(path.join(localDir, 'b.gts'));
    realm.unansweredAtomicWrites = 1;

    await sync(localDir, ROOT, {
      authenticator: realm.authenticator(),
      preferLocal: true,
      delete: true,
      claudeSkills: false,
    });

    const headers = pushHeaders();
    expect(headers.map((write) => write.write)).toEqual([
      'POST _atomic',
      'DELETE b.gts',
    ]);
    expect(headers.map((write) => write.final)).toEqual([null, null]);
  });
});
