import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pull } from '../../src/commands/realm/pull.ts';
import { FakeRealm, runCommand } from '../helpers/fake-realm.ts';

// `boxel realm pull` must not write over a local file that changed since the
// last pull or push: someone edited it and the realm hasn't seen the edit.

const ROOT = 'https://realms.example.test/example-user/example-realm/';

let localDir: string;
let realm: FakeRealm;

async function runPull(
  flags: { preferLocal?: boolean; preferRemote?: boolean } = {},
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

beforeEach(async () => {
  localDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-pull-local-edits-')),
  );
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

afterEach(() => {
  fs.rmSync(localDir, { recursive: true, force: true });
});

describe('realm pull → local edits since the last sync', () => {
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

    const sha = /Checkpoint created before pull: ([0-9a-f]+)/.exec(
      result.stdout,
    )?.[1];
    expect(sha).toBeDefined();
    const show = (file: string) =>
      execFileSync(
        'git',
        ['-C', path.join(localDir, '.boxel-history'), 'show', `${sha}:${file}`],
        { encoding: 'utf8' },
      );
    expect(show('edited.gts')).toBe('local edit\n');
    expect(show('created.gts')).toBe('local new file\n');

    expect((await runPull()).error).toBeUndefined();
  });
});
