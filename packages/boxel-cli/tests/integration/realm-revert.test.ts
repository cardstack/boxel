import '../helpers/setup-realm-server.ts';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ProfileManager } from '../../src/lib/profile-manager.ts';
import {
  dryRunRealmRevert,
  revertRealmPath,
} from '../../src/lib/realm-history.ts';
import {
  startTestRealmServer,
  stopTestRealmServer,
  createTestHome,
  setupTestProfile,
  getTestDbAdapter,
  getTestRealmsRootPath,
  TEST_REALM_SERVER_URL,
  TEST_USERNAME,
} from '../helpers/integration.ts';
import { saveManifest } from '../../src/lib/sync-manifest.ts';
import { recordingHistory } from '../helpers/realm-history.ts';
import { runBoxel } from '../helpers/run-boxel.ts';

// `boxel realm revert` against a realm that records its history:
// realm-historian runs in-process, the CLI previews a revert with
// `dryRunRevert` and applies it with `revertHistory`, and the revert is
// recorded as a revision of its own.

const realmURL = `${TEST_REALM_SERVER_URL}/test/`;
const writer = `@${TEST_USERNAME}:localhost`;

let history = recordingHistory();
let pm: ProfileManager;
let home: string;
let cleanups: (() => void)[] = [];

async function write(file: string, content: string): Promise<void> {
  let response = await pm.authedRealmFetch(new URL(file, realmURL).href, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.card+source',
      'Content-Type': 'text/plain;charset=UTF-8',
      'X-Boxel-Write-Channel': 'host',
    },
    body: content,
  });
  if (!response.ok) {
    throw new Error(`writing ${file} answered ${response.status}`);
  }
}

async function remove(file: string): Promise<void> {
  let response = await pm.authedRealmFetch(new URL(file, realmURL).href, {
    method: 'DELETE',
    headers: { Accept: 'application/vnd.card+source' },
  });
  if (!response.ok) {
    throw new Error(`removing ${file} answered ${response.status}`);
  }
}

async function read(file: string): Promise<string | undefined> {
  let response = await pm.authedRealmFetch(new URL(file, realmURL).href, {
    headers: { Accept: 'application/vnd.card+source' },
  });
  return response.ok ? await response.text() : undefined;
}

async function writeRecorded(files: [string, string | null][]) {
  for (let [file, content] of files) {
    if (content === null) {
      await remove(file);
    } else {
      await write(file, content);
    }
    await history.recorded();
  }
}

function boxel(args: string[]) {
  return runBoxel(args, { home });
}

async function revisions(): Promise<any[]> {
  let res = await boxel([
    'realm',
    'history',
    '--realm',
    realmURL,
    '--limit',
    '50',
    '--json',
  ]);
  expect(res.ok, res.stderr).toBe(true);
  return res.json<any>().revisions;
}

function scratchDir(): string {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-revert-int-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

beforeAll(async () => {
  await startTestRealmServer({
    realms: [
      {
        realmURL: new URL(realmURL),
        permissions: { [writer]: ['read', 'write', 'realm-owner'] },
        history: history.history,
      },
    ],
  });
  await history.register({
    db: getTestDbAdapter()!,
    realmURL,
    realmsRoot: getTestRealmsRootPath()!,
    diskId: 'realm_0',
  });
  history.start();
  let testHome = createTestHome();
  home = testHome.home;
  cleanups.push(testHome.cleanup);
  pm = testHome.profileManager;
  await setupTestProfile(pm);
});

afterAll(async () => {
  await history.cleanup();
  for (let cleanup of cleanups) cleanup();
  await stopTestRealmServer();
});

describe('realm revert', () => {
  it('previews with --dry-run, refuses to apply without --yes off a TTY, then reverts, restoring a deleted file, and pulls', async () => {
    await writeRecorded([
      ['notes/a.txt', 'one\n'],
      ['notes/b.txt', 'bee\n'],
    ]);
    let [target] = await revisions();
    await writeRecorded([
      ['notes/a.txt', 'two\n'],
      ['notes/b.txt', null],
      ['notes/c.txt', 'sea\n'],
      ['notes/d.txt', 'dee\n'],
      ['notes/.hidden.txt', 'realm\n'],
    ]);

    let checkout = scratchDir();
    let pulled = await boxel(['realm', 'pull', realmURL, checkout]);
    expect(pulled.ok, pulled.stderr).toBe(true);
    expect(fs.existsSync(path.join(checkout, 'notes/c.txt'))).toBe(true);
    // Neither blocks the pull: the revert deletes notes/d.txt, so the pull
    // leaves the edit alone, and the pull never downloads dotfiles.
    fs.writeFileSync(path.join(checkout, 'notes/d.txt'), 'edited\n');
    fs.writeFileSync(path.join(checkout, 'notes/.hidden.txt'), 'mine\n');
    let before = (await revisions()).length;

    let dryRun = await boxel([
      'realm',
      'revert',
      target.id.slice(0, 10),
      'notes/',
      '--realm',
      realmURL,
      '--dry-run',
      '--json',
    ]);
    expect(dryRun.ok, dryRun.stderr).toBe(true);
    let preview = dryRun.json<any>().preview;
    expect(preview.kind).toBe('revert-plan');
    expect(
      preview.plan.map(({ path, action }: any) => `${action} ${path}`),
    ).toEqual(
      expect.arrayContaining([
        'write notes/a.txt',
        'create notes/b.txt',
        'delete notes/c.txt',
        'delete notes/d.txt',
      ]),
    );
    expect(dryRun.json<any>().revert).toBeUndefined();

    let text = await boxel([
      'realm',
      'revert',
      target.id,
      'notes/',
      '--realm',
      realmURL,
      '--dry-run',
      '--diff',
    ]);
    expect(text.ok, text.stderr).toBe(true);
    expect(text.stdout).toMatch(/would change \d+ files/);
    expect(text.stdout).toContain('+one');
    expect(text.stdout).toContain('Dry run: nothing was changed.');

    let refused = await boxel([
      'realm',
      'revert',
      target.id,
      'notes/',
      '--realm',
      realmURL,
    ]);
    expect(refused.ok).toBe(false);
    expect(refused.stderr).toContain('Pass --yes to confirm');

    await history.recorded();
    expect(await read('notes/a.txt')).toBe('two\n');
    expect(await read('notes/b.txt')).toBeUndefined();
    expect((await revisions()).length, 'the dry runs wrote nothing').toBe(
      before,
    );

    let reverted = await boxel([
      'realm',
      'revert',
      target.id,
      'notes/',
      '--realm',
      realmURL,
      '--yes',
      '--local-dir',
      checkout,
    ]);
    expect(reverted.ok, reverted.stderr).toBe(true);
    expect(reverted.stdout).not.toContain('forced');
    expect(reverted.stdout).toContain('Pulled into');
    expect(reverted.stderr).not.toContain('a pull would overwrite');
    expect(reverted.stderr).not.toContain('Local checkpoints');

    expect(await read('notes/a.txt')).toBe('one\n');
    expect(await read('notes/b.txt')).toBe('bee\n');
    expect(await read('notes/c.txt')).toBeUndefined();
    expect(fs.readFileSync(path.join(checkout, 'notes/a.txt'), 'utf8')).toBe(
      'one\n',
    );
    expect(fs.readFileSync(path.join(checkout, 'notes/b.txt'), 'utf8')).toBe(
      'bee\n',
    );
    expect(fs.existsSync(path.join(checkout, 'notes/c.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(checkout, 'notes/d.txt'), 'utf8')).toBe(
      'edited\n',
    );

    await history.recorded();
    let after = await revisions();
    expect(after.length, 'exactly one revert revision').toBe(before + 1);
    expect(after[0].trailers['Boxel-Revert-Of']?.[0]).toContain(target.id);
  });

  it('explains a change made since the preview, and --force reverts over it', async () => {
    await writeRecorded([['forced.txt', 'first\n']]);
    let [target] = await revisions();
    await writeRecorded([['forced.txt', 'second\n']]);

    let preview = await dryRunRealmRevert(realmURL, target.id, 'forced.txt', {
      profileManager: pm,
    });
    expect(preview.ok && preview.answer.kind).toBe('revert-plan');
    await write('forced.txt', 'third, after the preview\n');

    let stale = await revertRealmPath(realmURL, target.id, 'forced.txt', {
      profileManager: pm,
      previewToken: (preview as any).answer.previewToken,
    });
    expect(stale.ok).toBe(false);
    expect(!stale.ok && stale.status).toBe(409);
    expect(!stale.ok && stale.error).toContain(
      'changed after the revert was previewed',
    );
    expect(await read('forced.txt')).toBe('third, after the preview\n');

    let forced = await boxel([
      'realm',
      'revert',
      target.id,
      'forced.txt',
      '--realm',
      realmURL,
      '--yes',
      '--force',
      '--no-pull',
    ]);
    expect(forced.ok, forced.stderr).toBe(true);
    expect(forced.stdout).toContain('forced');
    expect(await read('forced.txt')).toBe('first\n');
    await history.recorded();
    let [latest] = await revisions();
    expect(latest.trailers['Boxel-Revert-Forced']).toBeDefined();
  });

  it('refuses a --local-dir of another realm before reverting, and keeps a local file the pull would overwrite', async () => {
    await writeRecorded([['local/kept.txt', 'v1\n']]);
    let [target] = await revisions();
    await writeRecorded([['local/kept.txt', 'v2\n']]);
    let before = (await revisions()).length;

    let otherRealm = scratchDir();
    await saveManifest(otherRealm, {
      realmUrl: `${TEST_REALM_SERVER_URL}/other/`,
      files: {},
    });
    let refused = await boxel([
      'realm',
      'revert',
      target.id,
      'local/',
      '--realm',
      realmURL,
      '--yes',
      '--local-dir',
      otherRealm,
    ]);
    expect(refused.ok).toBe(false);
    expect(refused.stderr).toContain(
      `is a checkout of ${TEST_REALM_SERVER_URL}/other/`,
    );
    expect(await read('local/kept.txt')).toBe('v2\n');
    expect(fs.readdirSync(otherRealm)).toEqual(['.boxel-sync.json']);

    let checkout = scratchDir();
    let pulled = await boxel(['realm', 'pull', realmURL, checkout]);
    expect(pulled.ok, pulled.stderr).toBe(true);
    // A file the realm gained after the pull, with a local copy never synced:
    // the revert doesn't touch it, but a pull of the realm would overwrite it.
    await writeRecorded([['elsewhere.txt', 'from the realm\n']]);
    fs.writeFileSync(path.join(checkout, 'elsewhere.txt'), 'mine\n');
    before = (await revisions()).length;

    let reverted = await boxel([
      'realm',
      'revert',
      target.id.slice(0, 8).toUpperCase(),
      'local/',
      '--realm',
      realmURL,
      '--yes',
      '--local-dir',
      checkout,
    ]);
    expect(reverted.ok, reverted.stderr).toBe(true);
    expect(await read('local/kept.txt')).toBe('v1\n');
    expect(`${reverted.stdout}${reverted.stderr}`).toContain('elsewhere.txt');
    expect(reverted.stdout).toContain('Not pulling');
    expect(fs.readFileSync(path.join(checkout, 'elsewhere.txt'), 'utf8')).toBe(
      'mine\n',
    );
    expect(fs.readFileSync(path.join(checkout, 'local/kept.txt'), 'utf8')).toBe(
      'v2\n',
    );
    await history.recorded();
    expect((await revisions()).length).toBe(before + 1);
  });

  it('takes a skill the revert deleted out of .claude/skills', async () => {
    await writeRecorded([['skills/notes.md', '# Notes\n']]);
    let [target] = await revisions();
    await writeRecorded([
      [
        'skills/packing/SKILL.md',
        '---\nname: packing\ndescription: Lists what to pack.\nboxel:\n  kind: skill\n---\n\nPack light.\n',
      ],
    ]);

    let checkout = scratchDir();
    let pulled = await boxel(['realm', 'pull', realmURL, checkout]);
    expect(pulled.ok, pulled.stderr).toBe(true);
    let mirrored = path.join(checkout, '.claude', 'skills', 'test-packing');
    expect(fs.existsSync(mirrored)).toBe(true);

    let reverted = await boxel([
      'realm',
      'revert',
      target.id,
      'skills/',
      '--realm',
      // Without its trailing slash, which the mirror's key has.
      realmURL.replace(/\/$/, ''),
      '--yes',
      '--local-dir',
      checkout,
    ]);
    expect(reverted.ok, reverted.stderr).toBe(true);
    expect(fs.existsSync(path.join(checkout, 'skills/packing/SKILL.md'))).toBe(
      false,
    );
    expect(fs.existsSync(mirrored)).toBe(false);
  });
});
