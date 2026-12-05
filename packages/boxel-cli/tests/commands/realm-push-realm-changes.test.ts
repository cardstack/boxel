import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pull } from '../../src/commands/realm/pull.ts';
import { pushCommand } from '../../src/commands/realm/push.ts';
import { FakeRealm, runCommand } from '../helpers/fake-realm.ts';

// How `boxel realm push` treats files that changed on the realm since the last
// pull or push, at the edges a realm server can't easily stage: lost
// responses and unreadable mtimes. tests/integration/realm-push.test.ts covers
// the main cases against a real realm server.

const ROOT = 'https://realms.example.test/example-user/example-realm/';

let localDir: string;
let realm: FakeRealm;

async function runPull(): Promise<void> {
  const result = await runCommand(() =>
    pull(ROOT, localDir, {
      authenticator: realm.authenticator(),
      claudeSkills: false,
    }),
  );
  expect(result.stderr).toBe('');
}

function runPush(flags: { force?: boolean } = {}) {
  return runCommand(() =>
    pushCommand(localDir, ROOT, {
      authenticator: realm.authenticator(),
      ...flags,
    }),
  );
}

function writeLocal(relativePath: string, content: string): void {
  fs.writeFileSync(path.join(localDir, relativePath), content);
}

beforeEach(() => {
  localDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-push-realm-changes-')),
  );
});

afterEach(() => {
  fs.rmSync(localDir, { recursive: true, force: true });
});

describe('realm push → changes made on the realm', () => {
  it('stops without uploading when a file changed differently on both sides', async () => {
    realm = new FakeRealm(ROOT, { 'claim.gts': 'submitted\n' });
    await runPull();
    realm.write('claim.gts', 'approved\n');
    writeLocal('claim.gts', 'submitted\nnote\n');

    const result = await runPush();

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('claim.gts (changed on the realm)');
    expect(realm.files.get('claim.gts')).toBe('approved\n');
  });

  it('treats a file the realm already holds as in sync when a push that wrote it got no answer', async () => {
    realm = new FakeRealm(ROOT, { 'a.gts': 'a1\n', 'b.gts': 'b1\n' });
    await runPull();
    writeLocal('a.gts', 'a2\n');
    realm.unansweredAtomicWrites = 1;

    const unanswered = await runPush();
    expect(unanswered.exitCode).toBe(2);
    expect(realm.files.get('a.gts')).toBe('a2\n');

    const retry = await runPush();
    expect(retry.exitCode, retry.stderr).toBe(0);
    expect(retry.stderr).not.toContain('Push stopped');
    expect(retry.stdout).toContain('No files to upload');

    // The retry recorded the realm's current state, so the next push has
    // nothing to say about a.gts.
    const next = await runPush();
    expect(next.exitCode).toBe(0);
    expect(next.stdout).toContain('No files to upload');
    expect(next.stderr).not.toContain('a.gts');
  });

  it("stops without uploading when the realm's mtimes can't be read", async () => {
    realm = new FakeRealm(ROOT, { 'a.gts': 'a1\n' });
    await runPull();
    realm.write('a.gts', 'approved\n');
    writeLocal('a.gts', 'a2\n');
    realm.mtimesStatus = 503;

    const result = await runPush();

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      "couldn't read the realm's modification times",
    );
    expect(realm.files.get('a.gts')).toBe('approved\n');
  });

  it('pushes local changes to a realm that has never served mtimes', async () => {
    realm = new FakeRealm(ROOT, { 'a.gts': 'a1\n' });
    realm.mtimesStatus = 404;
    await runPull();
    writeLocal('a.gts', 'a2\n');

    const result = await runPush();

    expect(result.exitCode, result.stderr).toBe(0);
    expect(realm.files.get('a.gts')).toBe('a2\n');
  });

  it('warns about a realm deletion until the local copy is deleted too', async () => {
    realm = new FakeRealm(ROOT, { 'a.gts': 'a1\n', 'b.gts': 'b1\n' });
    await runPull();
    realm.remove('a.gts');

    const warned = await runPush();
    expect(warned.exitCode, warned.stderr).toBe(0);
    expect(warned.stderr).toContain(
      "didn't re-create 1 file(s) deleted on the realm",
    );
    expect(warned.stderr).toContain('Delete your copies');
    expect(realm.files.has('a.gts')).toBe(false);

    fs.rmSync(path.join(localDir, 'a.gts'));
    const accepted = await runPush();
    expect(accepted.exitCode, accepted.stderr).toBe(0);
    expect(accepted.stderr).not.toContain('a.gts');
  });

  it('treats the same edit made on both sides as in sync', async () => {
    realm = new FakeRealm(ROOT, { 'a.gts': 'a1\n' });
    await runPull();
    realm.write('a.gts', 'a2\n');
    writeLocal('a.gts', 'a2\n');

    const result = await runPush();

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('No files to upload');
  });
});
