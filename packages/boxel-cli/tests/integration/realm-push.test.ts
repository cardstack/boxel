import '../helpers/setup-realm-server.ts';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { pushCommand } from '../../src/commands/realm/push.ts';
import { CheckpointManager } from '../../src/lib/checkpoint-manager.ts';
import {
  startTestRealmServer,
  stopTestRealmServer,
  createTestHome,
  reloadProfile,
  setupTestProfile,
  createTestRealmViaCli,
} from '../helpers/integration.ts';
import { runBoxel } from '../helpers/run-boxel.ts';
import {
  TINY_MP3_BYTES,
  NON_UTF8_BYTES,
  TINY_MP4_BYTES,
  TINY_PDF_BYTES,
  TINY_PNG_BYTES,
} from '../helpers/binary-fixtures.ts';

// `boxel realm push <local-dir> <realm-url>` is driven as a subprocess. The
// local working directory, the `.boxel-sync.json` manifest, and the
// CheckpointManager history are all inspected in-process from the same
// directory the CLI wrote — only the push COMMAND goes through the binary.
// Realm state is verified with a fresh profile loaded from the home the CLI
// authenticated against (`reloadProfile(home)`).

let home: string;
let cleanupProfile: () => void;
let localDirs: string[] = [];

function makeLocalDir(): string {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-push-int-'));
  localDirs.push(dir);
  return dir;
}

function writeLocalFile(localDir: string, relPath: string, content: string) {
  let fullPath = path.join(localDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
}

function writeLocalBytes(localDir: string, relPath: string, bytes: Uint8Array) {
  let fullPath = path.join(localDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, bytes);
}

// Drive the push subprocess against the CLI-authenticated home.
function runPush(
  localDir: string,
  realmUrl: string,
  flags: string[] = [],
): ReturnType<typeof runBoxel> {
  return runBoxel(['realm', 'push', localDir, realmUrl, ...flags], { home });
}

function runPull(realmUrl: string, localDir: string) {
  return runBoxel(['realm', 'pull', realmUrl, localDir, '--no-claude-skills'], {
    home,
  });
}

// The server records mtimes with second resolution, so an edit made on the
// realm right after a sync waits > 1s to get a strictly newer mtime.
function waitForNewerRealmMtime(): Promise<void> {
  return new Promise((r) => setTimeout(r, 1100));
}

async function fetchRemoteBytes(
  realmUrl: string,
  relPath: string,
): Promise<Buffer> {
  let url = buildFileUrl(realmUrl, relPath);
  let response = await reloadProfile(home).authedRealmFetch(url, {
    headers: { Accept: 'application/vnd.card+source' },
  });
  if (!response.ok) {
    throw new Error(
      `Fetching ${url} failed: ${response.status} ${response.statusText}`,
    );
  }
  return Buffer.from(await response.arrayBuffer());
}

interface SyncManifest {
  realmUrl: string;
  files: Record<string, string>;
  remoteMtimes?: Record<string, number>;
}

function readManifest(localDir: string): SyncManifest {
  return JSON.parse(
    fs.readFileSync(path.join(localDir, '.boxel-sync.json'), 'utf8'),
  );
}

function manifestExists(localDir: string): boolean {
  return fs.existsSync(path.join(localDir, '.boxel-sync.json'));
}

// Create a fresh realm via the CLI and return its URL.
async function createTestRealm(): Promise<string> {
  let { realmUrl } = await createTestRealmViaCli(home);
  return realmUrl;
}

function buildFileUrl(realmUrl: string, relPath: string): string {
  let base = realmUrl.endsWith('/') ? realmUrl : `${realmUrl}/`;
  return `${base}${relPath.replace(/^\/+/, '')}`;
}

// Hit the realm file endpoint directly to verify a file's contents.
async function fetchRemoteFile(
  realmUrl: string,
  relPath: string,
): Promise<string> {
  let url = buildFileUrl(realmUrl, relPath);
  let response = await reloadProfile(home).authedRealmFetch(url, {
    headers: { Accept: 'application/vnd.card+source' },
  });
  if (!response.ok) {
    throw new Error(
      `Fetching ${url} failed: ${response.status} ${response.statusText}`,
    );
  }
  return response.text();
}

async function remoteFileExists(
  realmUrl: string,
  relPath: string,
): Promise<boolean> {
  let url = buildFileUrl(realmUrl, relPath);
  let response = await reloadProfile(home).authedRealmFetch(url, {
    headers: { Accept: 'application/vnd.card+source' },
  });
  return response.ok;
}

// Simulate an out-of-band actor modifying the realm state directly.
async function deleteRemoteFile(
  realmUrl: string,
  relPath: string,
): Promise<void> {
  let url = buildFileUrl(realmUrl, relPath);
  let response = await reloadProfile(home).authedRealmFetch(url, {
    method: 'DELETE',
    headers: { Accept: 'application/vnd.card+source' },
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(
      `Delete ${url} failed: ${response.status} ${response.statusText}`,
    );
  }
}

async function writeRemoteFile(
  realmUrl: string,
  relPath: string,
  content: string,
): Promise<void> {
  let url = buildFileUrl(realmUrl, relPath);
  let response = await reloadProfile(home).authedRealmFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain;charset=UTF-8',
      Accept: 'application/vnd.card+source',
    },
    body: content,
  });
  if (!response.ok) {
    throw new Error(
      `Write ${url} failed: ${response.status} ${response.statusText}`,
    );
  }
}

// Commit everything in `dir` (initialising the repository on first use) and
// return the commit, so a test can push with `--changed-since` against it.
function commitLocal(dir: string, message: string): string {
  let git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: dir, encoding: 'utf8' },
    ).trim();
  if (!fs.existsSync(path.join(dir, '.git'))) {
    git('init', '-q');
    // The push writes these into the directory; a real checkout doesn't
    // track them.
    fs.writeFileSync(
      path.join(dir, '.gitignore'),
      '.boxel-sync.json\n.boxel-history/\n',
    );
  }
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', message);
  return git('rev-parse', 'HEAD');
}

// The relative paths each /_atomic request carried, by spying on the
// in-process push's fetches.
function spyOnAtomicUploads(
  profileManager: ReturnType<typeof reloadProfile>,
  realmUrl: string,
) {
  let realFetch = profileManager.authedRealmFetch.bind(profileManager);
  let uploaded: string[] = [];
  let spy = vi
    .spyOn(profileManager, 'authedRealmFetch')
    .mockImplementation(async (input, init) => {
      let url = typeof input === 'string' ? input : (input as URL).href;
      if (init?.method === 'POST' && url.includes('/_atomic')) {
        let body = JSON.parse(String(init.body)) as {
          'atomic:operations': Array<{ href: string }>;
        };
        for (let op of body['atomic:operations']) {
          uploaded.push(op.href.slice(realmUrl.length));
        }
      }
      return realFetch(input, init);
    });
  return { uploaded, restore: () => spy.mockRestore() };
}

beforeAll(async () => {
  await startTestRealmServer();

  let testHome = createTestHome();
  home = testHome.home;
  cleanupProfile = testHome.cleanup;
  await setupTestProfile(testHome.profileManager);
});

afterAll(async () => {
  for (let dir of localDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  cleanupProfile?.();
  await stopTestRealmServer();
});

describe('realm push (integration)', () => {
  it('pushes local files to realm', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'card.gts', 'export const card = true;\n');
    writeLocalFile(localDir, 'data.json', '{"title":"Hello"}\n');

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);

    // Manifest assertions
    expect(manifestExists(localDir)).toBe(true);
    let manifest = readManifest(localDir);
    expect(manifest.realmUrl).toBe(realmUrl);
    expect(Object.keys(manifest.files).sort()).toEqual([
      'card.gts',
      'data.json',
    ]);
    for (let hash of Object.values(manifest.files)) {
      expect(hash).toMatch(/^[0-9a-f]{32}$/);
    }
    expect(manifest.files['.boxel-sync.json']).toBeUndefined();

    // Verify file presence and content directly via the realm endpoints
    expect(await remoteFileExists(realmUrl, 'card.gts')).toBe(true);
    expect(await remoteFileExists(realmUrl, 'data.json')).toBe(true);
    expect(await fetchRemoteFile(realmUrl, 'card.gts')).toContain(
      'card = true',
    );
    expect(await fetchRemoteFile(realmUrl, 'data.json')).toContain(
      '"title":"Hello"',
    );

    // Checkpoint assertions
    let cm = new CheckpointManager(localDir);
    let checkpoints = await cm.getCheckpoints();
    expect(checkpoints.length).toBe(1);
    expect(checkpoints[0].source).toBe('local');
    expect(checkpoints[0].message).toContain('2 files');
    expect(checkpoints[0].message).toContain('~2');
    // The implicit checkpoint says once that local checkpoints are going away.
    expect(
      res.stderr.split('Local checkpoints in .boxel-history/ are deprecated')
        .length - 1,
    ).toBe(1);
  });

  it('incremental push skips unchanged files and only checkpoints the changed one', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'a.gts', 'export const a = 1;\n');
    writeLocalFile(localDir, 'b.gts', 'export const b = 2;\n');

    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);
    let manifestAfterFirst = readManifest(localDir);
    let bHashFirst = manifestAfterFirst.files['b.gts'];
    let aHashFirst = manifestAfterFirst.files['a.gts'];

    let cm = new CheckpointManager(localDir);
    expect((await cm.getCheckpoints()).length).toBe(1);

    // Modify only one file
    writeLocalFile(localDir, 'a.gts', 'export const a = 999;\n');

    let res2 = await runPush(localDir, realmUrl);
    expect(res2.ok, res2.stderr).toBe(true);
    let manifestAfterSecond = readManifest(localDir);

    expect(await fetchRemoteFile(realmUrl, 'a.gts')).toContain('a = 999');
    expect(await fetchRemoteFile(realmUrl, 'b.gts')).toContain('b = 2');

    // Manifest assertions: a's hash changes, b's stays the same
    expect(manifestAfterSecond.files['a.gts']).not.toBe(aHashFirst);
    expect(manifestAfterSecond.files['b.gts']).toBe(bHashFirst);

    // A second checkpoint mentioning only a.gts
    let afterSecond = await cm.getCheckpoints();
    expect(afterSecond.length).toBe(2);
    expect(afterSecond[0].message).toContain('a.gts');
    expect(afterSecond[0].message).not.toContain('b.gts');
  });

  it('re-pushing with no local changes adds no new checkpoint and leaves manifest byte-identical', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'noop.gts', 'export const noop = true;\n');
    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);

    let manifestBefore = fs.readFileSync(
      path.join(localDir, '.boxel-sync.json'),
      'utf8',
    );

    let cm = new CheckpointManager(localDir);
    let baseline = (await cm.getCheckpoints()).length;

    let res2 = await runPush(localDir, realmUrl);
    expect(res2.ok, res2.stderr).toBe(true);

    let manifestAfter = fs.readFileSync(
      path.join(localDir, '.boxel-sync.json'),
      'utf8',
    );
    expect(manifestAfter).toBe(manifestBefore);
    expect((await cm.getCheckpoints()).length).toBe(baseline);
  });

  it('push with --force uploads all files but does not duplicate checkpoint when content is unchanged', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'file.gts', 'export const v = 1;\n');

    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);
    let manifestAfterFirst = readManifest(localDir);

    let res2 = await runPush(localDir, realmUrl, ['--force']);
    expect(res2.ok, res2.stderr).toBe(true);
    let manifestAfterForce = readManifest(localDir);

    expect(await remoteFileExists(realmUrl, 'file.gts')).toBe(true);

    // Manifest hash equals freshly recomputed hash (file content unchanged
    // so the hash must match the first push exactly)
    expect(manifestAfterForce.files['file.gts']).toBe(
      manifestAfterFirst.files['file.gts'],
    );

    // Force re-uploads bytes to the server, but CheckpointManager only
    // records a commit when the workspace state differs from the previous
    // checkpoint. Identical content → no second checkpoint.
    let cm = new CheckpointManager(localDir);
    let checkpoints = await cm.getCheckpoints();
    expect(checkpoints.length).toBe(1);
    expect(checkpoints[0].source).toBe('local');
  });

  it('push with --force creates a new checkpoint when content has actually changed', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'file.gts', 'export const v = 1;\n');
    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);

    writeLocalFile(localDir, 'file.gts', 'export const v = 2;\n');
    let res2 = await runPush(localDir, realmUrl, ['--force']);
    expect(res2.ok, res2.stderr).toBe(true);

    expect(await fetchRemoteFile(realmUrl, 'file.gts')).toContain('v = 2');

    let cm = new CheckpointManager(localDir);
    let checkpoints = await cm.getCheckpoints();
    expect(checkpoints.length).toBe(2);
    expect(checkpoints.every((c) => c.source === 'local')).toBe(true);
  });

  it('push with --delete removes remote-only files (delete alone does not checkpoint)', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'keep.gts', 'export const keep = true;\n');
    writeLocalFile(localDir, 'remove.gts', 'export const remove = true;\n');
    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);

    let cm = new CheckpointManager(localDir);
    let baseline = (await cm.getCheckpoints()).length;

    fs.unlinkSync(path.join(localDir, 'remove.gts'));
    let res2 = await runPush(localDir, realmUrl, ['--delete']);
    expect(res2.ok, res2.stderr).toBe(true);

    expect(await remoteFileExists(realmUrl, 'keep.gts')).toBe(true);
    expect(await remoteFileExists(realmUrl, 'remove.gts')).toBe(false);

    // Manifest no longer lists the removed file
    let manifest = readManifest(localDir);
    expect(manifest.files['keep.gts']).toBeDefined();
    expect(manifest.files['remove.gts']).toBeUndefined();

    // Push only writes a checkpoint when files were uploaded; a delete-only
    // second push does not bump the checkpoint count.
    expect((await cm.getCheckpoints()).length).toBe(baseline);
  });

  it('push with --dry-run makes no changes and writes no manifest or checkpoint', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'draft.gts', 'export const draft = true;\n');

    let res = await runPush(localDir, realmUrl, ['--dry-run']);
    expect(res.ok, res.stderr).toBe(true);

    expect(manifestExists(localDir)).toBe(false);
    expect(await remoteFileExists(realmUrl, 'draft.gts')).toBe(false);

    let cm = new CheckpointManager(localDir);
    expect(await cm.isInitialized()).toBe(false);
    expect(await cm.getCheckpoints()).toEqual([]);
  });

  it('push ignores .boxel-sync.json (does not upload it to the realm)', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'card.gts', 'export const card = true;\n');
    writeLocalFile(
      localDir,
      '.boxel-sync.json',
      '{"realmUrl":"old","files":{}}',
    );

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);

    expect(await remoteFileExists(realmUrl, 'card.gts')).toBe(true);
    expect(await remoteFileExists(realmUrl, '.boxel-sync.json')).toBe(false);

    let manifest = readManifest(localDir);
    expect(manifest.files['.boxel-sync.json']).toBeUndefined();
  });

  it('respects .boxelignore patterns', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, '.boxelignore', '*.ignore\nignore-dir/\n');
    writeLocalFile(localDir, 'card.gts', 'export const card = true;\n');
    writeLocalFile(localDir, 'test.ignore', 'should not be uploaded');
    writeLocalFile(localDir, 'ignore-dir/ignored.json', '{"ignored":true}\n');

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);

    // Non-ignored file is uploaded
    expect(await remoteFileExists(realmUrl, 'card.gts')).toBe(true);
    // Files matching .boxelignore patterns are not uploaded
    expect(await remoteFileExists(realmUrl, 'test.ignore')).toBe(false);
    expect(await remoteFileExists(realmUrl, 'ignore-dir/ignored.json')).toBe(
      false,
    );
    // The .boxelignore file itself is also not uploaded (dotfile rule)
    expect(await remoteFileExists(realmUrl, '.boxelignore')).toBe(false);

    let manifest = readManifest(localDir);
    expect(Object.keys(manifest.files).sort()).toEqual(['card.gts']);
  });

  it('pushes nested subdirectories recursively', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'top.gts', 'export const top = 1;\n');
    writeLocalFile(localDir, 'a/inner.gts', 'export const inner = 2;\n');
    writeLocalFile(localDir, 'a/b/deep.gts', 'export const deep = 3;\n');

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);

    expect(await remoteFileExists(realmUrl, 'top.gts')).toBe(true);
    expect(await remoteFileExists(realmUrl, 'a/inner.gts')).toBe(true);
    expect(await remoteFileExists(realmUrl, 'a/b/deep.gts')).toBe(true);
    expect(await fetchRemoteFile(realmUrl, 'a/b/deep.gts')).toContain(
      'deep = 3',
    );
    expect(await fetchRemoteFile(realmUrl, 'a/inner.gts')).toContain(
      'inner = 2',
    );

    let manifest = readManifest(localDir);
    expect(Object.keys(manifest.files).sort()).toEqual([
      'a/b/deep.gts',
      'a/inner.gts',
      'top.gts',
    ]);
  });

  it('does not upload dotfiles even if present locally', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'card.gts', 'export const card = true;\n');
    // .gitkeep stands in for any local dotfile a workspace might carry;
    // sync ignores anything starting with `.` (see shouldIgnoreFile in
    // realm-sync-base).
    writeLocalFile(localDir, '.gitkeep', 'locally-edited-marker');

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);

    expect(await remoteFileExists(realmUrl, 'card.gts')).toBe(true);
    expect(await remoteFileExists(realmUrl, '.gitkeep')).toBe(false);

    let manifest = readManifest(localDir);
    expect(manifest.files['.gitkeep']).toBeUndefined();
  });

  // --- Flag-combination scenarios ---

  it('--force --dry-run: force does not bypass dry-run', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'forced.gts', 'export const forced = true;\n');

    let res = await runPush(localDir, realmUrl, ['--force', '--dry-run']);
    expect(res.ok, res.stderr).toBe(true);

    expect(manifestExists(localDir)).toBe(false);
    expect(await remoteFileExists(realmUrl, 'forced.gts')).toBe(false);

    let cm = new CheckpointManager(localDir);
    expect(await cm.isInitialized()).toBe(false);
  });

  it('--delete --dry-run: stale remote files are not removed and manifest is unchanged', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'a.gts', 'export const a = 1;\n');
    writeLocalFile(localDir, 'b.gts', 'export const b = 2;\n');
    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);

    let manifestBefore = fs.readFileSync(
      path.join(localDir, '.boxel-sync.json'),
      'utf8',
    );
    let cm = new CheckpointManager(localDir);
    let baseline = (await cm.getCheckpoints()).length;

    fs.unlinkSync(path.join(localDir, 'b.gts'));
    let res2 = await runPush(localDir, realmUrl, ['--delete', '--dry-run']);
    expect(res2.ok, res2.stderr).toBe(true);

    expect(await remoteFileExists(realmUrl, 'a.gts')).toBe(true);
    expect(await remoteFileExists(realmUrl, 'b.gts')).toBe(true);

    let manifestAfter = fs.readFileSync(
      path.join(localDir, '.boxel-sync.json'),
      'utf8',
    );
    expect(manifestAfter).toBe(manifestBefore);
    expect((await cm.getCheckpoints()).length).toBe(baseline);
  });

  it('--force --delete: re-uploads everything locally and removes remote-only files', async () => {
    let realmUrl = await createTestRealm();
    let dirA = makeLocalDir();
    let dirB = makeLocalDir();

    // dirA has a.gts and b.gts
    writeLocalFile(dirA, 'a.gts', 'export const a = 1;\n');
    writeLocalFile(dirA, 'b.gts', 'export const b = 2;\n');
    let resA = await runPush(dirA, realmUrl);
    expect(resA.ok, resA.stderr).toBe(true);

    // Out-of-band: dirB pushes c.gts to the same realm
    writeLocalFile(dirB, 'c.gts', 'export const c = 3;\n');
    let resB = await runPush(dirB, realmUrl);
    expect(resB.ok, resB.stderr).toBe(true);

    expect(await remoteFileExists(realmUrl, 'c.gts')).toBe(true);

    let cmA = new CheckpointManager(dirA);
    let baselineA = (await cmA.getCheckpoints()).length;

    // Now push from dirA with both flags
    let res = await runPush(dirA, realmUrl, ['--force', '--delete']);
    expect(res.ok, res.stderr).toBe(true);

    expect(await remoteFileExists(realmUrl, 'a.gts')).toBe(true);
    expect(await remoteFileExists(realmUrl, 'b.gts')).toBe(true);
    // c.gts was on the realm but not in dirA: --delete removes it
    expect(await remoteFileExists(realmUrl, 'c.gts')).toBe(false);

    // dirA's manifest still tracks only a and b
    let manifest = readManifest(dirA);
    expect(Object.keys(manifest.files).sort()).toEqual(['a.gts', 'b.gts']);

    // Force re-uploaded the bytes but the local workspace state is
    // unchanged from dirA's previous checkpoint, so CheckpointManager does
    // not record a new commit. Delete-only operations also do not
    // checkpoint. Net: no checkpoint count change.
    expect((await cmA.getCheckpoints()).length).toBe(baselineA);
  });

  it('--force --delete --dry-run: all three flags together still mutate nothing', async () => {
    let realmUrl = await createTestRealm();
    let dirA = makeLocalDir();
    let dirB = makeLocalDir();

    writeLocalFile(dirA, 'a.gts', 'export const a = 1;\n');
    writeLocalFile(dirA, 'b.gts', 'export const b = 2;\n');
    let resA = await runPush(dirA, realmUrl);
    expect(resA.ok, resA.stderr).toBe(true);

    writeLocalFile(dirB, 'c.gts', 'export const c = 3;\n');
    let resB = await runPush(dirB, realmUrl);
    expect(resB.ok, resB.stderr).toBe(true);

    let manifestBefore = fs.readFileSync(
      path.join(dirA, '.boxel-sync.json'),
      'utf8',
    );
    let cmA = new CheckpointManager(dirA);
    let baselineA = (await cmA.getCheckpoints()).length;

    let res = await runPush(dirA, realmUrl, [
      '--force',
      '--delete',
      '--dry-run',
    ]);
    expect(res.ok, res.stderr).toBe(true);

    // Out-of-band file remains on the server
    expect(await remoteFileExists(realmUrl, 'c.gts')).toBe(true);
    expect(await remoteFileExists(realmUrl, 'a.gts')).toBe(true);
    expect(await remoteFileExists(realmUrl, 'b.gts')).toBe(true);

    let manifestAfter = fs.readFileSync(
      path.join(dirA, '.boxel-sync.json'),
      'utf8',
    );
    expect(manifestAfter).toBe(manifestBefore);
    expect((await cmA.getCheckpoints()).length).toBe(baselineA);
  });

  // --- Drift detection, atomic batching, and schema validation ---

  it('sends all uploads in a single /_atomic request', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'a.gts', 'export const a = 1;\n');
    writeLocalFile(localDir, 'b.gts', 'export const b = 2;\n');
    writeLocalFile(localDir, 'c.gts', 'export const c = 3;\n');

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);
    // The three text files are batched through a single /_atomic upload —
    // the CLI logs the batch it sends. The per-request count can't be
    // observed across the subprocess boundary, so we assert the atomic
    // path was taken for all three and that every file landed.
    expect(res.stdout).toContain('3 file(s) via /_atomic');

    // All three files landed on the server
    expect(await remoteFileExists(realmUrl, 'a.gts')).toBe(true);
    expect(await remoteFileExists(realmUrl, 'b.gts')).toBe(true);
    expect(await remoteFileExists(realmUrl, 'c.gts')).toBe(true);
  });

  it('--no-realm-events marks every write it sends, and a plain push marks none', async () => {
    // In-process so the requests the push sends can be inspected.
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();
    writeLocalFile(localDir, 'a.gts', 'export const a = 1;\n');
    writeLocalBytes(localDir, 'pixel.png', TINY_PNG_BYTES);
    writeLocalFile(localDir, 'stale.gts', 'export const stale = 1;\n');

    let profileManager = reloadProfile(home);
    let realFetch = profileManager.authedRealmFetch.bind(profileManager);
    let writes: { method: string; marker: string | null }[] = [];
    let fetchSpy = vi
      .spyOn(profileManager, 'authedRealmFetch')
      .mockImplementation(async (input, init) => {
        let method = init?.method ?? 'GET';
        let headers = new Headers(init?.headers);
        // A POST that stands in for a QUERY, as a lint is sent, is a read.
        let isRead = headers.get('X-HTTP-Method-Override') === 'QUERY';
        if ((method === 'POST' && !isRead) || method === 'DELETE') {
          writes.push({
            method,
            marker: headers.get('X-Boxel-Realm-Events'),
          });
        }
        return realFetch(input, init);
      });

    try {
      await pushCommand(localDir, realmUrl, { profileManager });
      expect(writes.length).toBeGreaterThan(0);
      expect(writes.every(({ marker }) => marker === null)).toBe(true);

      writes = [];
      fs.rmSync(path.join(localDir, 'stale.gts'));
      writeLocalFile(localDir, 'a.gts', 'export const a = 2;\n');
      await pushCommand(localDir, realmUrl, {
        profileManager,
        delete: true,
        force: true,
        realmEvents: false,
      });
      // The upload batch, the binary upload and the removal of the file
      // that no longer exists locally.
      expect(writes.map(({ method }) => method).sort()).toEqual([
        'DELETE',
        'POST',
        'POST',
      ]);
      expect(writes.every(({ marker }) => marker === 'none')).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }

    expect(await fetchRemoteFile(realmUrl, 'a.gts')).toContain('a = 2');
    expect(await remoteFileExists(realmUrl, 'stale.gts')).toBe(false);
  });

  it('splits an upload into /_atomic requests, modules first', async () => {
    // In-process so the /_atomic requests can be read.
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();
    writeLocalFile(localDir, 'a.md', '# A\n');
    writeLocalFile(localDir, 'b.md', '# B\n');
    writeLocalFile(localDir, 'z.gts', 'export const z = 1;\n');

    let profileManager = reloadProfile(home);
    let realFetch = profileManager.authedRealmFetch.bind(profileManager);
    let requests: string[][] = [];
    let fetchSpy = vi
      .spyOn(profileManager, 'authedRealmFetch')
      .mockImplementation(async (input, init) => {
        let url = typeof input === 'string' ? input : (input as URL).href;
        if (init?.method === 'POST' && url.includes('/_atomic')) {
          let body = JSON.parse(String(init.body)) as {
            'atomic:operations': Array<{ href: string }>;
          };
          requests.push(
            body['atomic:operations'].map((op) => op.href.split('/').pop()!),
          );
        }
        return realFetch(input, init);
      });

    try {
      await pushCommand(localDir, realmUrl, {
        profileManager,
        atomicBatchSize: 2,
      });
    } finally {
      fetchSpy.mockRestore();
    }

    expect(requests).toHaveLength(2);
    expect(requests[0][0]).toBe('z.gts');
    expect(requests.flat().sort()).toEqual(['a.md', 'b.md', 'z.gts']);
    expect(Object.keys(readManifest(localDir).files).sort()).toEqual([
      'a.md',
      'b.md',
      'z.gts',
    ]);
    expect(await fetchRemoteFile(realmUrl, 'b.md')).toBe('# B\n');
  });

  it('keeps a request that got no answer retryable, and skips --delete after it', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();
    writeLocalFile(localDir, 'a.md', '# A\n');
    writeLocalFile(localDir, 'b.md', '# B\n');
    writeLocalFile(localDir, 'c.md', '# C\n');
    await writeRemoteFile(realmUrl, 'stale.md', '# Stale\n');

    // The second request is written by the realm, but its answer is lost.
    let profileManager = reloadProfile(home);
    let realFetch = profileManager.authedRealmFetch.bind(profileManager);
    let atomicPosts = 0;
    let fetchSpy = vi
      .spyOn(profileManager, 'authedRealmFetch')
      .mockImplementation(async (input, init) => {
        let url = typeof input === 'string' ? input : (input as URL).href;
        let response = await realFetch(input, init);
        if (init?.method === 'POST' && url.includes('/_atomic')) {
          atomicPosts++;
          if (atomicPosts === 2) {
            throw new TypeError('fetch failed');
          }
        }
        return response;
      });
    let exitCode: number | undefined;
    let exitSpy = vi.spyOn(process, 'exit').mockImplementation(((
      code?: number,
    ) => {
      if (exitCode === undefined) exitCode = code;
      return undefined as never;
    }) as never);

    try {
      await pushCommand(localDir, realmUrl, {
        profileManager,
        atomicBatchSize: 2,
        delete: true,
      });
    } finally {
      fetchSpy.mockRestore();
      exitSpy.mockRestore();
    }

    expect(exitCode).toBe(2);
    expect(await remoteFileExists(realmUrl, 'stale.md')).toBe(true);
    expect(Object.keys(readManifest(localDir).files)).toHaveLength(3);

    // The next push re-sends the unanswered file as an update, not an add
    // the realm would refuse.
    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);
    expect(await fetchRemoteFile(realmUrl, 'c.md')).toBe('# C\n');
  });

  it('keeps the files a rejected request stopped retryable', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();
    for (let name of ['a', 'b', 'c']) {
      writeLocalFile(localDir, `${name}.md`, `# ${name} 1\n`);
    }
    let first = await runPush(localDir, realmUrl);
    expect(first.ok, first.stderr).toBe(true);
    for (let name of ['a', 'b', 'c']) {
      writeLocalFile(localDir, `${name}.md`, `# ${name} 2\n`);
    }
    writeLocalFile(localDir, 'd.md', '# d 1\n');

    // The first request is refused, so nothing after it is sent.
    let profileManager = reloadProfile(home);
    let realFetch = profileManager.authedRealmFetch.bind(profileManager);
    let fetchSpy = vi
      .spyOn(profileManager, 'authedRealmFetch')
      .mockImplementation(async (input, init) => {
        let url = typeof input === 'string' ? input : (input as URL).href;
        if (init?.method === 'POST' && url.includes('/_atomic')) {
          return new Response('Unavailable', { status: 503 });
        }
        return realFetch(input, init);
      });
    let exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined as never) as never);

    try {
      await pushCommand(localDir, realmUrl, {
        profileManager,
        atomicBatchSize: 2,
      });
    } finally {
      fetchSpy.mockRestore();
      exitSpy.mockRestore();
    }

    // Files the realm has stay known; the new file the realm doesn't have
    // stays out, so the next push adds it.
    let files = readManifest(localDir).files;
    expect(Object.keys(files).sort()).toEqual(['a.md', 'b.md', 'c.md']);

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);
    for (let name of ['a', 'b', 'c']) {
      expect(await fetchRemoteFile(realmUrl, `${name}.md`)).toBe(
        `# ${name} 2\n`,
      );
    }
    expect(await fetchRemoteFile(realmUrl, 'd.md')).toBe('# d 1\n');
  });

  it('--changed-since uploads only the files git changed since the revision, with no manifest', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();
    writeLocalFile(localDir, 'a.gts', 'export const a = 1;\n');
    writeLocalFile(localDir, 'b.gts', 'export const b = 2;\n');
    writeLocalFile(localDir, 'gone.md', '# Gone\n');
    let deployed = commitLocal(localDir, 'deployed');
    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);

    // A fresh checkout: no manifest from the push above.
    fs.rmSync(path.join(localDir, '.boxel-sync.json'));
    writeLocalFile(localDir, 'a.gts', 'export const a = 999;\n');
    writeLocalFile(localDir, 'added.md', '# Added\n');
    fs.rmSync(path.join(localDir, 'gone.md'));
    commitLocal(localDir, 'target');

    let profileManager = reloadProfile(home);
    let atomic = spyOnAtomicUploads(profileManager, realmUrl);
    try {
      await pushCommand(localDir, realmUrl, {
        profileManager,
        changedSince: [deployed],
        delete: true,
      });
    } finally {
      atomic.restore();
    }

    expect(atomic.uploaded.sort()).toEqual(['a.gts', 'added.md']);
    expect(await fetchRemoteFile(realmUrl, 'a.gts')).toContain('a = 999');
    expect(await fetchRemoteFile(realmUrl, 'b.gts')).toContain('b = 2');
    expect(await remoteFileExists(realmUrl, 'added.md')).toBe(true);
    expect(await remoteFileExists(realmUrl, 'gone.md')).toBe(false);
    // Skipped files are recorded as matching the realm, so a later push
    // from this directory can go incremental from the manifest.
    expect(Object.keys(readManifest(localDir).files).sort()).toEqual([
      'a.gts',
      'added.md',
      'b.gts',
    ]);
  });

  it('--changed-since with a failed later revision re-sends the files that revision wrote', async () => {
    // The realm was synced to `deployed`, then a sync to `failed` wrote
    // part of its files before stopping. The next sync goes to `target`,
    // which branches from `deployed` and never had `failed`'s change.
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();
    let git = (...args: string[]) =>
      execFileSync('git', args, { cwd: localDir, encoding: 'utf8' }).trim();
    writeLocalFile(localDir, 'a.gts', 'export const a = 1;\n');
    writeLocalFile(localDir, 'b.gts', 'export const b = 1;\n');
    let deployed = commitLocal(localDir, 'deployed');
    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);

    git('checkout', '-q', '-b', 'later');
    writeLocalFile(localDir, 'a.gts', 'export const a = 2;\n');
    let failed = commitLocal(localDir, 'failed');
    let res2 = await runPush(localDir, realmUrl);
    expect(res2.ok, res2.stderr).toBe(true);

    git('checkout', '-q', deployed);
    git('checkout', '-q', '-b', 'target');
    writeLocalFile(localDir, 'b.gts', 'export const b = 2;\n');
    commitLocal(localDir, 'target');

    let res3 = await runPush(localDir, realmUrl, [
      '--changed-since',
      deployed,
      '--changed-since',
      failed,
    ]);
    expect(res3.ok, res3.stderr).toBe(true);

    expect(await fetchRemoteFile(realmUrl, 'a.gts')).toContain('a = 1');
    expect(await fetchRemoteFile(realmUrl, 'b.gts')).toContain('b = 2');
  });

  it('--changed-since uploads an unchanged file the realm is missing', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();
    writeLocalFile(localDir, 'a.gts', 'export const a = 1;\n');
    writeLocalFile(localDir, 'b.gts', 'export const b = 2;\n');
    let deployed = commitLocal(localDir, 'deployed');
    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);
    await deleteRemoteFile(realmUrl, 'b.gts');

    let res2 = await runPush(localDir, realmUrl, ['--changed-since', deployed]);
    expect(res2.ok, res2.stderr).toBe(true);

    expect(res2.stdout).toContain('1 unchanged file(s) are missing');
    expect(res2.stdout).toContain('1 file(s) via /_atomic');
    expect(await fetchRemoteFile(realmUrl, 'b.gts')).toContain('b = 2');
  });

  it('--changed-since uploads an edit to a file git does not track, even one git ignores', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();
    writeLocalFile(localDir, 'a.gts', 'export const a = 1;\n');
    let deployed = commitLocal(localDir, 'deployed');
    // Never committed, so git can't vouch for it; the first push puts it on
    // the realm.
    writeLocalFile(localDir, 'local-only.md', '# Before\n');
    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);
    // Ignored by a git rule the push doesn't read, so the push still lists it.
    writeLocalFile(localDir, '.git/info/exclude', 'local-only.md\n');
    writeLocalFile(localDir, 'local-only.md', '# After\n');

    let res2 = await runPush(localDir, realmUrl, ['--changed-since', deployed]);
    expect(res2.ok, res2.stderr).toBe(true);

    expect(await fetchRemoteFile(realmUrl, 'local-only.md')).toContain(
      '# After',
    );
  });

  it('--changed-since at the current commit uploads nothing', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();
    writeLocalFile(localDir, 'a.gts', 'export const a = 1;\n');
    let deployed = commitLocal(localDir, 'deployed');
    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);
    fs.rmSync(path.join(localDir, '.boxel-sync.json'));

    let res2 = await runPush(localDir, realmUrl, ['--changed-since', deployed]);
    expect(res2.ok, res2.stderr).toBe(true);

    expect(res2.stdout).toContain('No files to upload');
    // A later plain push needs the realm mtime to notice a realm-side edit.
    expect(readManifest(localDir).remoteMtimes?.['a.gts']).toBeTypeOf('number');
  });

  it('--changed-since fails without uploading when the revision is not in the checkout', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();
    writeLocalFile(localDir, 'a.gts', 'export const a = 1;\n');
    commitLocal(localDir, 'only');

    let res = await runPush(localDir, realmUrl, [
      '--changed-since',
      '0123456789abcdef0123456789abcdef01234567',
    ]);

    expect(res.ok).toBe(false);
    expect(res.stdout + res.stderr).toContain('is not a commit');
    expect(await remoteFileExists(realmUrl, 'a.gts')).toBe(false);
  });

  it('refuses --force together with --changed-since', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();
    writeLocalFile(localDir, 'a.gts', 'export const a = 1;\n');
    let deployed = commitLocal(localDir, 'deployed');

    let res = await runPush(localDir, realmUrl, [
      '--force',
      '--changed-since',
      deployed,
    ]);

    expect(res.ok).toBe(false);
    expect(res.stderr).toContain('pass one of them');
    expect(await remoteFileExists(realmUrl, 'a.gts')).toBe(false);
  });

  it('leaves a file deleted on the realm deleted when the local copy is unchanged, and --force re-creates it', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'f.gts', 'export const f = 1;\n');
    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);

    await deleteRemoteFile(realmUrl, 'f.gts');

    let res2 = await runPush(localDir, realmUrl);
    expect(res2.ok, res2.stderr).toBe(true);
    expect(await remoteFileExists(realmUrl, 'f.gts')).toBe(false);
    expect(res2.stderr).toContain('f.gts');

    let forced = await runPush(localDir, realmUrl, ['--force']);
    expect(forced.ok, forced.stderr).toBe(true);
    expect(await fetchRemoteFile(realmUrl, 'f.gts')).toContain('f = 1');
  });

  it('keeps a file edited on the realm when the local copy is unchanged, still pushing other local changes, and --force replaces it', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'f.gts', 'export const f = "local";\n');
    writeLocalFile(localDir, 'g.gts', 'export const g = 1;\n');
    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);

    await waitForNewerRealmMtime();
    await writeRemoteFile(realmUrl, 'f.gts', 'export const f = "rival";\n');
    writeLocalFile(localDir, 'g.gts', 'export const g = 2;\n');

    let res2 = await runPush(localDir, realmUrl);
    expect(res2.ok, res2.stderr).toBe(true);
    expect(await fetchRemoteFile(realmUrl, 'f.gts')).toContain('"rival"');
    expect(await fetchRemoteFile(realmUrl, 'g.gts')).toContain('g = 2');
    expect(res2.stderr).toContain('f.gts');

    // The realm's edit is still told apart on the next push.
    let res3 = await runPush(localDir, realmUrl);
    expect(res3.ok, res3.stderr).toBe(true);
    expect(await fetchRemoteFile(realmUrl, 'f.gts')).toContain('"rival"');
    expect(res3.stderr).toContain('f.gts');

    let forced = await runPush(localDir, realmUrl, ['--force']);
    expect(forced.ok, forced.stderr).toBe(true);
    expect(await fetchRemoteFile(realmUrl, 'f.gts')).toContain('"local"');

    // After --force the two sides match, so a plain push has nothing to say.
    let res4 = await runPush(localDir, realmUrl);
    expect(res4.ok, res4.stderr).toBe(true);
    expect(res4.stderr).not.toContain('f.gts');
  });

  it('after a pull, stops without uploading anything when a file changed both locally and on the realm, and --force replaces it', async () => {
    let realmUrl = await createTestRealm();
    let seedDir = makeLocalDir();
    writeLocalFile(
      seedDir,
      'claim.gts',
      'export const status = "submitted";\n',
    );
    writeLocalFile(seedDir, 'card.gts', 'export const v = 1;\n');
    let seeded = await runPush(seedDir, realmUrl);
    expect(seeded.ok, seeded.stderr).toBe(true);

    let localDir = makeLocalDir();
    let pull = await runPull(realmUrl, localDir);
    expect(pull.ok, pull.stderr).toBe(true);
    // This test server can't write back the realm's own index.json and
    // realm.json, because it can't load the base card definition they rely
    // on. Leaving them out of the local copy keeps --force to the files under
    // test.
    fs.rmSync(path.join(localDir, 'index.json'));
    fs.rmSync(path.join(localDir, 'realm.json'));

    // An approval made in the app, then local edits to the same file and
    // another one.
    await waitForNewerRealmMtime();
    await writeRemoteFile(
      realmUrl,
      'claim.gts',
      'export const status = "approved";\n',
    );
    writeLocalFile(
      localDir,
      'claim.gts',
      'export const status = "submitted";\nexport const note = "local";\n',
    );
    writeLocalFile(localDir, 'card.gts', 'export const v = 2;\n');
    let manifestBefore = fs.readFileSync(
      path.join(localDir, '.boxel-sync.json'),
      'utf8',
    );

    let res = await runPush(localDir, realmUrl);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain('claim.gts (changed on the realm)');
    expect(await fetchRemoteFile(realmUrl, 'claim.gts')).toContain(
      '"approved"',
    );
    expect(await fetchRemoteFile(realmUrl, 'card.gts')).toContain('v = 1');
    expect(
      fs.readFileSync(path.join(localDir, '.boxel-sync.json'), 'utf8'),
    ).toBe(manifestBefore);

    let forced = await runPush(localDir, realmUrl, ['--force']);
    expect(forced.ok, forced.stderr).toBe(true);
    expect(await fetchRemoteFile(realmUrl, 'claim.gts')).toContain(
      'note = "local"',
    );
    expect(await fetchRemoteFile(realmUrl, 'card.gts')).toContain('v = 2');
  });

  it('after a pull, pushes only the files changed locally', async () => {
    let realmUrl = await createTestRealm();
    let seedDir = makeLocalDir();
    writeLocalFile(seedDir, 'a.gts', 'export const a = 1;\n');
    writeLocalFile(seedDir, 'b.gts', 'export const b = 1;\n');
    let seeded = await runPush(seedDir, realmUrl);
    expect(seeded.ok, seeded.stderr).toBe(true);

    let localDir = makeLocalDir();
    let pull = await runPull(realmUrl, localDir);
    expect(pull.ok, pull.stderr).toBe(true);

    writeLocalFile(localDir, 'a.gts', 'export const a = 2;\n');

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);
    expect(res.stdout).toContain('Uploaded: a.gts');
    expect(res.stdout).not.toContain('Uploaded: b.gts');
    expect(await fetchRemoteFile(realmUrl, 'a.gts')).toContain('a = 2');
  });

  it('after pulling again, leaves a file the realm deleted deleted', async () => {
    let realmUrl = await createTestRealm();
    let seedDir = makeLocalDir();
    writeLocalFile(seedDir, 'f.gts', 'export const f = 1;\n');
    let seeded = await runPush(seedDir, realmUrl);
    expect(seeded.ok, seeded.stderr).toBe(true);

    let localDir = makeLocalDir();
    expect((await runPull(realmUrl, localDir)).ok).toBe(true);
    await deleteRemoteFile(realmUrl, 'f.gts');
    // Without --delete the pull keeps the local copy.
    expect((await runPull(realmUrl, localDir)).ok).toBe(true);
    expect(fs.existsSync(path.join(localDir, 'f.gts'))).toBe(true);

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);
    expect(await remoteFileExists(realmUrl, 'f.gts')).toBe(false);
    expect(res.stderr).toContain('f.gts');
  });

  it('stops without uploading anything when a file changed locally was deleted on the realm', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'f.gts', 'export const f = 1;\n');
    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);

    await deleteRemoteFile(realmUrl, 'f.gts');
    writeLocalFile(localDir, 'f.gts', 'export const f = 2;\n');

    let res2 = await runPush(localDir, realmUrl);
    expect(res2.exitCode).toBe(1);
    expect(res2.stderr).toContain('f.gts (deleted on the realm)');
    expect(await remoteFileExists(realmUrl, 'f.gts')).toBe(false);
  });

  it('recovers from a malformed .boxel-sync.json instead of crashing', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'card.gts', 'export const card = 1;\n');
    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);

    // Corrupt the manifest: parseable JSON but `files` is null — the
    // old code would crash in the incremental branch when it tried to
    // read `manifest.files[rel]`.
    fs.writeFileSync(
      path.join(localDir, '.boxel-sync.json'),
      JSON.stringify({ realmUrl, files: null }),
    );

    // Edit the local file so we have something to upload on the retry
    writeLocalFile(localDir, 'card.gts', 'export const card = 2;\n');

    // Should not crash
    let res2 = await runPush(localDir, realmUrl);
    expect(res2.ok, res2.stderr).toBe(true);

    expect(await fetchRemoteFile(realmUrl, 'card.gts')).toContain('card = 2');

    // Manifest was rebuilt with a real files map
    let manifest = readManifest(localDir);
    expect(typeof manifest.files).toBe('object');
    expect(manifest.files['card.gts']).toMatch(/^[0-9a-f]{32}$/);
  });

  // --- Binary file uploads (CS-11075) ---

  it('pushes a PNG file and reads it back byte-identical', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalBytes(localDir, 'image.png', TINY_PNG_BYTES);

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);

    let remote = await fetchRemoteBytes(realmUrl, 'image.png');
    expect(remote.equals(Buffer.from(TINY_PNG_BYTES))).toBe(true);

    let manifest = readManifest(localDir);
    expect(manifest.files['image.png']).toMatch(/^[0-9a-f]{32}$/);
  });

  it('pushes a PDF file byte-identically', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalBytes(localDir, 'doc.pdf', TINY_PDF_BYTES);

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);

    let remote = await fetchRemoteBytes(realmUrl, 'doc.pdf');
    expect(remote.equals(Buffer.from(TINY_PDF_BYTES))).toBe(true);
  });

  it('pushes an MP3 file byte-identically', async () => {
    // Audio files are binary; if `isBinaryFilename` missed `audio/*`,
    // the bytes would be UTF-8 round-tripped and corrupted on the wire.
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalBytes(localDir, 'sample.mp3', TINY_MP3_BYTES);

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);

    let remote = await fetchRemoteBytes(realmUrl, 'sample.mp3');
    expect(remote.equals(Buffer.from(TINY_MP3_BYTES))).toBe(true);
  });

  it('pushes an MP4 file byte-identically', async () => {
    // Video is binary for the same reason audio is; if `isBinaryFilename`
    // missed `video/*`, the bytes would be UTF-8 round-tripped and corrupted
    // on the wire.
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalBytes(localDir, 'clip.mp4', TINY_MP4_BYTES);

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);

    let remote = await fetchRemoteBytes(realmUrl, 'clip.mp4');
    expect(remote.equals(Buffer.from(TINY_MP4_BYTES))).toBe(true);
  });

  it('mixed batch carves binary out of /_atomic but lands every file', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'card.gts', 'export const c = 1;\n');
    writeLocalFile(localDir, 'data.json', '{"x":1}\n');
    writeLocalBytes(localDir, 'image.png', TINY_PNG_BYTES);
    writeLocalBytes(localDir, 'doc.pdf', TINY_PDF_BYTES);

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);

    // Every file landed byte-identical on the server (the binary files ride
    // their own octet-stream POSTs; the text files ride the atomic batch).
    expect(await fetchRemoteFile(realmUrl, 'card.gts')).toContain('c = 1');
    expect(await fetchRemoteFile(realmUrl, 'data.json')).toContain('"x":1');
    expect(
      (await fetchRemoteBytes(realmUrl, 'image.png')).equals(
        Buffer.from(TINY_PNG_BYTES),
      ),
    ).toBe(true);
    expect(
      (await fetchRemoteBytes(realmUrl, 'doc.pdf')).equals(
        Buffer.from(TINY_PDF_BYTES),
      ),
    ).toBe(true);

    // Manifest tracks all four files
    let manifest = readManifest(localDir);
    expect(Object.keys(manifest.files).sort()).toEqual([
      'card.gts',
      'data.json',
      'doc.pdf',
      'image.png',
    ]);
  });

  it('pushes .zip, .bin, and .mp4 files byte-identically', async () => {
    // These three span the range that has to reach the byte path: an archive
    // type, a video type, and application/octet-stream — the type unknown
    // extensions resolve to. A text-pipeline round-trip would replace the
    // payload's invalid UTF-8 sequences with U+FFFD, so recovering the bytes
    // intact is the proof that each one stayed on the byte path.
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalBytes(localDir, 'archive.zip', NON_UTF8_BYTES);
    writeLocalBytes(localDir, 'blob.bin', NON_UTF8_BYTES);
    writeLocalBytes(localDir, 'clip.mp4', NON_UTF8_BYTES);

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);

    for (let relPath of ['archive.zip', 'blob.bin', 'clip.mp4']) {
      let remote = await fetchRemoteBytes(realmUrl, relPath);
      expect(
        remote.equals(Buffer.from(NON_UTF8_BYTES)),
        `${relPath} should round-trip byte-identically`,
      ).toBe(true);
    }
  });

  it('pushes an extensionless file byte-identically via the binary path', async () => {
    // No extension means no MIME mapping, which defaults to
    // application/octet-stream — the binary side of the classification.
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalBytes(localDir, 'LICENSE', NON_UTF8_BYTES);

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);

    let remote = await fetchRemoteBytes(realmUrl, 'LICENSE');
    expect(remote.equals(Buffer.from(NON_UTF8_BYTES))).toBe(true);
  });

  it('treats SVG as text — round-trips through /_atomic without corruption', async () => {
    // SVG is XML, so isBinaryFilename returns false. Confirm it still
    // rides the atomic batch path and comes back exactly (a byte-for-byte
    // round-trip is the observable proof it was not treated as binary).
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    let svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>';
    writeLocalFile(localDir, 'icon.svg', svg);

    let res = await runPush(localDir, realmUrl);
    expect(res.ok, res.stderr).toBe(true);

    expect(await fetchRemoteFile(realmUrl, 'icon.svg')).toBe(svg);
  });

  it('stops without uploading anything when a new local file was also created on the realm', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    // Establish a manifest first so the incremental path kicks in on the
    // next push.
    writeLocalFile(localDir, 'baseline.gts', 'export const b = 1;\n');
    let res1 = await runPush(localDir, realmUrl);
    expect(res1.ok, res1.stderr).toBe(true);
    let manifestBefore = fs.readFileSync(
      path.join(localDir, '.boxel-sync.json'),
      'utf8',
    );

    // Two brand-new local files; a rival copy of one is created on the realm.
    writeLocalFile(localDir, 'rival.gts', 'export const n = "local";\n');
    writeLocalFile(localDir, 'other.gts', 'export const o = 1;\n');
    await writeRemoteFile(realmUrl, 'rival.gts', 'export const n = "rival";\n');

    let res2 = await runPush(localDir, realmUrl);
    expect(res2.exitCode).toBe(1);
    expect(res2.stderr).toContain('rival.gts (created on the realm)');

    expect(await fetchRemoteFile(realmUrl, 'rival.gts')).toContain('"rival"');
    expect(await remoteFileExists(realmUrl, 'other.gts')).toBe(false);
    let manifestAfter = fs.readFileSync(
      path.join(localDir, '.boxel-sync.json'),
      'utf8',
    );
    expect(manifestAfter).toBe(manifestBefore);
  });

  it('names the card the realm refuses over a type that does not exist, and why', async () => {
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();
    let card = (module: string, name: string) =>
      JSON.stringify(
        {
          data: {
            type: 'card',
            attributes: {},
            meta: { adoptsFrom: { module, name } },
          },
        },
        null,
        2,
      );
    writeLocalFile(
      localDir,
      'Note/atomic-ok.json',
      card('@cardstack/base/card-api', 'CardDef'),
    );
    writeLocalFile(
      localDir,
      'Ghost/atomic-bad.json',
      card('../ghost', 'Ghost'),
    );

    let res = await runPush(localDir, realmUrl);
    // pushCommand exits 2 on any upload error.
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain('Atomic upload failed: 422');
    expect(res.stderr).toMatch(
      /Ghost\/atomic-bad\.json: Invalid card document\n\s+Resource \S+Ghost\/atomic-bad\.json uses Ghost from "\S+\/ghost", which this realm can't load/,
    );
    // The batch is refused before any card in it is written.
    expect(await remoteFileExists(realmUrl, 'Note/atomic-ok.json')).toBe(false);
    expect(await remoteFileExists(realmUrl, 'Ghost/atomic-bad.json')).toBe(
      false,
    );
  });

  it('records text successes in manifest when binary partially fails', async () => {
    // White-box: injecting a 413 into the per-file binary POST (while the
    // atomic text batch lands) can't be reproduced across the subprocess
    // boundary, so this stays an in-process `pushCommand` call with a
    // mocked fetch. A fresh profile off disk (reloadProfile) carries the
    // realm token the CLI wrote during createTestRealm. The manifest must
    // still record the text file the server actually wrote — otherwise
    // the next push sees it as missing and re-adds it, hitting a 409.
    let realmUrl = await createTestRealm();
    let localDir = makeLocalDir();

    writeLocalFile(localDir, 'card.gts', 'export const c = 1;\n');
    writeLocalBytes(localDir, 'image.png', TINY_PNG_BYTES);

    let profileManager = reloadProfile(home);
    let realFetch = profileManager.authedRealmFetch.bind(profileManager);
    let fetchSpy = vi
      .spyOn(profileManager, 'authedRealmFetch')
      .mockImplementation(async (input, init) => {
        let url = typeof input === 'string' ? input : (input as URL).href;
        let contentType =
          (init?.headers as Record<string, string> | undefined)?.[
            'Content-Type'
          ] ?? '';
        if (
          init?.method === 'POST' &&
          contentType === 'application/octet-stream' &&
          url.endsWith('/image.png')
        ) {
          return new Response('Payload Too Large', {
            status: 413,
            statusText: 'Payload Too Large',
          });
        }
        return realFetch(input, init);
      });

    // pushCommand exits 2 on any upload error; intercept so the test
    // can observe state instead of being terminated.
    let exitCode: number | undefined;
    let exitSpy = vi.spyOn(process, 'exit').mockImplementation(((
      code?: number,
    ) => {
      if (exitCode === undefined) exitCode = code;
      return undefined as never;
    }) as never);

    try {
      await pushCommand(localDir, realmUrl, { profileManager });
    } finally {
      fetchSpy.mockRestore();
      exitSpy.mockRestore();
    }
    expect(exitCode).toBe(2);

    // The text file landed.
    expect(await fetchRemoteFile(realmUrl, 'card.gts')).toContain('c = 1');

    // The manifest records the text success even though the binary failed.
    let manifest = readManifest(localDir);
    expect(manifest.files['card.gts']).toMatch(/^[0-9a-f]{32}$/);
    expect(manifest.files['image.png']).toBeUndefined();
  });
});
