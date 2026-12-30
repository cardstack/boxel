import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pull } from '../../src/commands/realm/pull.ts';
import { pushCommand } from '../../src/commands/realm/push.ts';
import { sync } from '../../src/commands/realm/sync.ts';
import { FakeRealm, runCommand } from '../helpers/fake-realm.ts';

// How `boxel realm push` treats files that changed on the realm since the last
// pull or push, at the edges a realm server can't easily stage: lost
// responses and unreadable mtimes. tests/integration/realm-push.test.ts covers
// the main cases against a real realm server. Also how push and sync resend a
// write the realm turns away for now.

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

  it('sends files again after a push that wrote them got no answer', async () => {
    const card = (title: string) =>
      `{"data":{"type":"card","attributes":{"title":"${title}"}}}\n`;
    realm = new FakeRealm(ROOT, {
      'a.gts': 'a1\n',
      'b.gts': 'b1\n',
      'card.json': card('v1'),
    });
    await runPull();
    writeLocal('a.gts', 'a2\n');
    writeLocal('card.json', card('v2'));
    realm.unansweredAtomicWrites = 1;

    const unanswered = await runPush();
    expect(unanswered.exitCode).toBe(2);
    expect(realm.files.get('a.gts')).toBe('a2\n');
    // The realm stores the card re-serialized, not as the local bytes.
    expect(realm.files.get('card.json')).not.toBe(card('v2'));
    expect(JSON.parse(realm.files.get('card.json')!)).toEqual(
      JSON.parse(card('v2')),
    );

    const retry = await runPush();
    expect(retry.exitCode, retry.stderr).toBe(0);
    expect(retry.stderr).not.toContain('Push stopped');
    expect(retry.stdout).toContain('Uploading 2 file(s)');

    const next = await runPush();
    expect(next.exitCode).toBe(0);
    expect(next.stdout).toContain('No files to upload');
    expect(next.stderr).not.toContain('a.gts');
    expect(next.stderr).not.toContain('card.json');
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

describe('realm push and sync → writes the realm turns away for now', () => {
  const atomicWrites = () =>
    realm.writes.filter((write) => write.path === '_atomic').length;

  it('sends a batch again after the realm turns it away with Retry-After', async () => {
    realm = new FakeRealm(ROOT, { 'a.gts': 'a1\n' });
    await runPull();
    writeLocal('a.gts', 'a2\n');
    realm.turnedAwayAtomicWrites.push({}, {});

    const result = await runPush();

    expect(result.exitCode, result.stderr).toBe(0);
    expect(atomicWrites()).toBe(3);
    expect(realm.files.get('a.gts')).toBe('a2\n');
    expect(result.stdout).toContain('The realm is busy (503)');
  });

  it('lands a sync that waits for indexing once the realm stops turning it away', async () => {
    realm = new FakeRealm(ROOT, { 'a.gts': 'a1\n' });
    await runPull();
    writeLocal('a.gts', 'a2\n');
    realm.turnedAwayAtomicWrites.push({});
    const atomicUrls: string[] = [];
    const authenticator = realm.authenticator();
    const recording = {
      authedRealmFetch: (input: string | URL, init?: RequestInit) => {
        if (String(input).includes('_atomic')) {
          atomicUrls.push(String(input));
        }
        return authenticator.authedRealmFetch(input, init);
      },
    } as typeof authenticator;

    const result = await runCommand(() =>
      sync(localDir, ROOT, {
        authenticator: recording,
        preferLocal: true,
        waitForIndex: true,
        claudeSkills: false,
      }),
    );

    expect(result.stderr).toBe('');
    expect(atomicUrls).toEqual([
      `${ROOT}_atomic?waitForIndex=true`,
      `${ROOT}_atomic?waitForIndex=true`,
    ]);
    expect(realm.files.get('a.gts')).toBe('a2\n');
  });

  it("doesn't resend over a change made on the realm while the batch was turned away", async () => {
    realm = new FakeRealm(ROOT, { 'a.gts': 'a1\n' });
    await runPull();
    writeLocal('a.gts', 'a2\n');
    realm.turnedAwayAtomicWrites.push({
      meanwhile: () => realm.write('a.gts', 'theirs\n'),
    });

    const result = await runPush();

    expect(result.exitCode).not.toBe(0);
    expect(atomicWrites()).toBe(1);
    expect(realm.files.get('a.gts')).toBe('theirs\n');
    expect(result.stdout).toContain('Not sending the batch again');

    const next = await runPush();
    expect(next.exitCode).toBe(1);
    expect(next.stderr).toContain('a.gts (changed on the realm)');
  });

  it("doesn't resend a sync batch over a change made on the realm meanwhile", async () => {
    realm = new FakeRealm(ROOT, { 'a.gts': 'a1\n' });
    await runPull();
    writeLocal('a.gts', 'a2\n');
    realm.turnedAwayAtomicWrites.push({
      meanwhile: () => realm.write('a.gts', 'theirs\n'),
    });

    let result: Awaited<ReturnType<typeof sync>> | undefined;
    await runCommand(async () => {
      result = await sync(localDir, ROOT, {
        authenticator: realm.authenticator(),
        claudeSkills: false,
      });
    });

    expect(result?.error).toContain('503');
    expect(atomicWrites()).toBe(1);
    expect(realm.files.get('a.gts')).toBe('theirs\n');
  });

  it('resends over a change made on the realm meanwhile with --force', async () => {
    realm = new FakeRealm(ROOT, { 'a.gts': 'a1\n' });
    await runPull();
    writeLocal('a.gts', 'a2\n');
    realm.turnedAwayAtomicWrites.push({
      meanwhile: () => realm.write('a.gts', 'theirs\n'),
    });

    const result = await runPush({ force: true });

    expect(result.exitCode, result.stderr).toBe(0);
    expect(atomicWrites()).toBe(2);
    expect(realm.files.get('a.gts')).toBe('a2\n');
  });

  it('reports a batch the realm keeps turning away after three resends', async () => {
    realm = new FakeRealm(ROOT, { 'a.gts': 'a1\n' });
    await runPull();
    writeLocal('a.gts', 'a2\n');
    realm.turnedAwayAtomicWrites.push({}, {}, {}, {}, {});

    const result = await runPush();

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('503');
    expect(atomicWrites()).toBe(4);
    expect(realm.files.get('a.gts')).toBe('a1\n');
  });

  it('reports without resending a 503 that says part of the batch was written', async () => {
    realm = new FakeRealm(ROOT, { 'a.gts': 'a1\n' });
    await runPull();
    writeLocal('a.gts', 'a2\n');
    realm.turnedAwayAtomicWrites.push({ modulesWritten: true }, {});

    const result = await runPush();

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('503');
    expect(atomicWrites()).toBe(1);
    expect(result.stdout).not.toContain('The realm is busy');
  });
});
