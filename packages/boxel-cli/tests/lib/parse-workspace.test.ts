import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  discoverWorkspaceGtsFiles,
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
