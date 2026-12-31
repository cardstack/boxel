import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pull } from '../../src/commands/realm/pull.ts';
import { pushCommand } from '../../src/commands/realm/push.ts';
import { FakeRealm, runCommand } from '../helpers/fake-realm.ts';

// `boxel realm pull` must not write over a local file that changed since the
// last pull or push: someone edited it and the realm hasn't seen the edit.

const ROOT = 'https://realms.example.test/example-user/example-realm/';

let localDir: string;
let realm: FakeRealm;

async function runPull(
  flags: {
    preferLocal?: boolean;
    preferRemote?: boolean;
    dryRun?: boolean;
    delete?: boolean;
  } = {},
): Promise<{ error?: string; stdout: string }> {
  let error: string | undefined;
  const { stdout } = await runCommand(async () => {
    ({ error } = await pull(ROOT, localDir, {
      authenticator: realm.authenticator(),
      claudeSkills: false,
      ...flags,
    }));
  });
  return { error, stdout };
}

function readLocal(relativePath: string): string {
  return fs.readFileSync(path.join(localDir, relativePath), 'utf8');
}

function writeLocal(relativePath: string, content: string): void {
  fs.writeFileSync(path.join(localDir, relativePath), content);
}

function showCheckpoint(sha: string, file: string): string {
  return execFileSync(
    'git',
    ['-C', path.join(localDir, '.boxel-history'), 'show', `${sha}:${file}`],
    { encoding: 'utf8' },
  );
}

function checkpointShown(stdout: string): string | undefined {
  return /Checkpoint created before pull: ([0-9a-f]+)/.exec(stdout)?.[1];
}

beforeEach(() => {
  localDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-pull-local-edits-')),
  );
});

afterEach(() => {
  fs.rmSync(localDir, { recursive: true, force: true });
});

describe('realm pull → local edits since the last sync', () => {
  beforeEach(async () => {
    realm = new FakeRealm(ROOT, {
      'edited.gts': 'realm v1\n',
      'untouched.gts': 'realm v1\n',
    });
    expect((await runPull()).error).toBeUndefined();
    // Since that pull: the realm changed every file and gained one, and this
    // directory edited one file and created the one the realm gained.
    realm.write('edited.gts', 'realm v2\n');
    realm.write('untouched.gts', 'realm v2\n');
    realm.write('created.gts', 'realm v2\n');
    writeLocal('edited.gts', 'local edit\n');
    writeLocal('created.gts', 'local new file\n');
  });

  it('refuses to pull and names the files it would overwrite', async () => {
    const result = await runPull();

    expect(result.error).toBeDefined();
    expect(result.error).toContain(
      '2 local file(s) changed since the last sync',
    );
    expect(result.error).toContain('  created.gts');
    expect(result.error).toContain('  edited.gts');
    expect(result.error).not.toContain('  untouched.gts');
    expect(readLocal('edited.gts')).toBe('local edit\n');
    expect(readLocal('created.gts')).toBe('local new file\n');
    expect(readLocal('untouched.gts')).toBe('realm v1\n');
  });

  it('--prefer-local keeps the edits, pulls the rest, and still sees the edits next time', async () => {
    const result = await runPull({ preferLocal: true });

    expect(result.error).toBeUndefined();
    expect(readLocal('edited.gts')).toBe('local edit\n');
    expect(readLocal('created.gts')).toBe('local new file\n');
    expect(readLocal('untouched.gts')).toBe('realm v2\n');

    const again = await runPull();
    expect(again.error).toBeDefined();
    expect(again.error).toContain('  edited.gts');
  });

  it('--prefer-remote overwrites the edits after checkpointing them', async () => {
    const result = await runPull({ preferRemote: true });

    expect(result.error).toBeUndefined();
    expect(readLocal('edited.gts')).toBe('realm v2\n');
    expect(readLocal('created.gts')).toBe('realm v2\n');

    const sha = checkpointShown(result.stdout);
    expect(sha).toBeDefined();
    expect(showCheckpoint(sha!, 'edited.gts')).toBe('local edit\n');
    expect(showCheckpoint(sha!, 'created.gts')).toBe('local new file\n');

    expect((await runPull()).error).toBeUndefined();
  });

  it('--prefer-remote names a checkpoint that holds the edits even when nothing new was committed', async () => {
    // Pulling with --prefer-local leaves .boxel-history matching the
    // directory, so the next pull has nothing new to commit.
    await runPull({ preferLocal: true });

    const result = await runPull({ preferRemote: true });

    expect(result.error).toBeUndefined();
    const sha = checkpointShown(result.stdout);
    expect(sha).toBeDefined();
    expect(showCheckpoint(sha!, 'edited.gts')).toBe('local edit\n');
  });

  it('--dry-run lists the edits it would refuse to overwrite without failing', async () => {
    const result = await runPull({ dryRun: true });

    expect(result.error).toBeUndefined();
    expect(result.stdout).toContain('[DRY RUN] 2 local file(s) changed');
    expect(result.stdout).toContain('  edited.gts');
    expect(readLocal('edited.gts')).toBe('local edit\n');
    expect(readLocal('untouched.gts')).toBe('realm v1\n');
  });

  it('overwrites as before in a directory with no sync manifest', async () => {
    fs.rmSync(path.join(localDir, '.boxel-sync.json'));

    const result = await runPull();

    expect(result.error).toBeUndefined();
    expect(readLocal('edited.gts')).toBe('realm v2\n');
  });
});

describe('realm pull --delete → local edits to files the realm deleted', () => {
  beforeEach(async () => {
    realm = new FakeRealm(ROOT, {
      'edited.gts': 'realm v1\n',
      'untouched.gts': 'realm v1\n',
    });
    expect((await runPull()).error).toBeUndefined();
    realm.remove('edited.gts');
    realm.remove('untouched.gts');
    writeLocal('edited.gts', 'local edit\n');
    writeLocal('local-only.gts', 'never pushed\n');
  });

  it('refuses to delete a file that changed since the last sync', async () => {
    const result = await runPull({ delete: true });

    expect(result.error).toContain('  edited.gts');
    expect(result.error).not.toContain('untouched.gts');
    expect(result.error).not.toContain('local-only.gts');
    expect(readLocal('edited.gts')).toBe('local edit\n');
  });

  it('--prefer-local keeps it and deletes the unchanged files', async () => {
    const result = await runPull({ delete: true, preferLocal: true });

    expect(result.error).toBeUndefined();
    expect(readLocal('edited.gts')).toBe('local edit\n');
    expect(fs.existsSync(path.join(localDir, 'untouched.gts'))).toBe(false);
    expect(fs.existsSync(path.join(localDir, 'local-only.gts'))).toBe(false);
  });

  it('--prefer-remote deletes it', async () => {
    const result = await runPull({ delete: true, preferRemote: true });

    expect(result.error).toBeUndefined();
    expect(fs.existsSync(path.join(localDir, 'edited.gts'))).toBe(false);
  });
});

describe('realm pull → files that are not local edits', () => {
  it('pulls after a push when the realm has a file the local directory ignores', async () => {
    realm = new FakeRealm(ROOT, {
      'card.gts': 'realm v1\n',
      'build/out.js': 'built\n',
    });
    writeLocal('.gitignore', 'build/\n');
    expect((await runPull()).error).toBeUndefined();
    writeLocal('card.gts', 'local edit\n');
    const push = await runCommand(() =>
      pushCommand(localDir, ROOT, { authenticator: realm.authenticator() }),
    );
    expect(push.exitCode).toBe(0);

    const result = await runPull();

    expect(result.error).toBeUndefined();
    expect(readLocal('card.gts')).toBe('local edit\n');
  });

  it('refuses, naming the path, when a local path it would overwrite cannot be read', async () => {
    realm = new FakeRealm(ROOT, { 'notes.md': 'realm v1\n' });
    expect((await runPull()).error).toBeUndefined();
    fs.rmSync(path.join(localDir, 'notes.md'));
    fs.mkdirSync(path.join(localDir, 'notes.md'));
    writeLocal('notes.md/inner.md', 'local\n');

    const result = await runPull();

    expect(result.error).toContain('  notes.md');
  });
});
