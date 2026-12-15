import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  discoverWorkspaceGtsFiles,
  parseRealm,
  runGlintCheck,
} from '../../src/commands/parse.ts';

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('boxel parse workspace discovery', () => {
  it('skips local-only dirs such as .boxel-history', () => {
    dir = mkdtempSync(join(tmpdir(), 'parse-ws-'));
    mkdirSync(join(dir, '.boxel-history', 'snap'), { recursive: true });
    writeFileSync(join(dir, '.boxel-history', 'snap', 'old.gts'), '');
    writeFileSync(join(dir, 'card.gts'), '');
    expect(discoverWorkspaceGtsFiles(dir)).toEqual(['card.gts']);
  });

  it('still finds files under dist/, which realm sync uploads', () => {
    dir = mkdtempSync(join(tmpdir(), 'parse-ws-'));
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist', 'x.gts'), '');
    expect(discoverWorkspaceGtsFiles(dir)).toEqual(['dist/x.gts']);
  });
});

describe('boxel parse timeout', () => {
  it('honours timeoutMs and reports a timeout, not a file error', async () => {
    await expect(
      runGlintCheck([{ path: 'a.ts', content: 'export const a = 1;' }], {
        timeoutMs: 1,
      }),
    ).rejects.toThrow(/timed out after 0\.001s/);
  });
});

describe('boxel parse timeout reporting', () => {
  it('parseRealm blames (all files), not the first .gts, on a timeout', async () => {
    dir = mkdtempSync(join(tmpdir(), 'parse-ws-'));
    writeFileSync(join(dir, 'a.gts'), 'export const a = 1;');
    let result = await parseRealm(undefined, { workspace: dir, timeoutMs: 1 });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].file).toBe('(all files)');
    expect(result.errors[0].message).toMatch(/timed out/);
  });
});
