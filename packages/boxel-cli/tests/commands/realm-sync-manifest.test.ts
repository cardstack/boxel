import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pull } from '../../src/commands/realm/pull.ts';
import { pushCommand } from '../../src/commands/realm/push.ts';
import { sync } from '../../src/commands/realm/sync.ts';
import { FakeRealm, runCommand } from '../helpers/fake-realm.ts';

// The sync manifest `boxel realm sync` writes records a file as in agreement
// only when the sync left both sides the same. A file it didn't settle keeps
// the previous record, so the next sync or push still sees what changed.

const ROOT = 'https://realms.example.test/example-user/example-realm/';

let localDir: string;
let realm: FakeRealm;

function runPull() {
  return runCommand(() =>
    pull(ROOT, localDir, {
      authenticator: realm.authenticator(),
      claudeSkills: false,
    }),
  );
}

function runSync() {
  return runCommand(() =>
    sync(localDir, ROOT, {
      authenticator: realm.authenticator(),
      claudeSkills: false,
    }),
  );
}

function runPush() {
  return runCommand(() =>
    pushCommand(localDir, ROOT, { authenticator: realm.authenticator() }),
  );
}

function writeLocal(relativePath: string, content: string): void {
  fs.writeFileSync(path.join(localDir, relativePath), content);
}

function readLocal(relativePath: string): string {
  return fs.readFileSync(path.join(localDir, relativePath), 'utf8');
}

beforeEach(() => {
  localDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-sync-manifest-')),
  );
});

afterEach(() => {
  fs.rmSync(localDir, { recursive: true, force: true });
});

describe('realm sync → sync manifest', () => {
  it('keeps a skipped conflict unresolved for the next push', async () => {
    realm = new FakeRealm(ROOT, {
      'claim.gts': 'submitted\n',
      'card.gts': 'v1\n',
    });
    await runPull();
    realm.write('claim.gts', 'approved\n');
    writeLocal('claim.gts', 'submitted\nnote\n');
    writeLocal('card.gts', 'v2\n');

    const synced = await runSync();
    expect(synced.stdout).toContain('Conflicts skipped');
    expect(realm.files.get('card.gts')).toBe('v2\n');

    const pushed = await runPush();
    expect(pushed.exitCode).toBe(1);
    expect(pushed.stderr).toContain('claim.gts (changed on the realm)');
    expect(realm.files.get('claim.gts')).toBe('approved\n');
  });

  it('pulls again a file whose download failed', async () => {
    realm = new FakeRealm(ROOT, { 'a.gts': 'a1\n', 'b.gts': 'b1\n' });
    await runPull();
    realm.write('a.gts', 'a2\n');
    realm.write('b.gts', 'b2\n');
    realm.unreadable.add('a.gts');

    await runSync();
    expect(readLocal('a.gts')).toBe('a1\n');
    expect(readLocal('b.gts')).toBe('b2\n');

    realm.unreadable.clear();
    await runSync();
    expect(readLocal('a.gts')).toBe('a2\n');
  });
});
