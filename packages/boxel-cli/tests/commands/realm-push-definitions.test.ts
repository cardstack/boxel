import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pull } from '../../src/commands/realm/pull.ts';
import {
  pushCommand,
  type PushCommandOptions,
} from '../../src/commands/realm/push.ts';
import type { LintMessage } from '../../src/lib/lint-request.ts';
import type { UploadedDefinitions } from '../../src/lib/uploaded-definitions.ts';
import { FakeRealm, runCommand } from '../helpers/fake-realm.ts';

// What `boxel realm push` says about the card definitions it uploads, by what
// the realm server answers. tests/integration/file-lint.test.ts runs a push
// against the real check.

const ROOT = 'https://realms.example.test/example-user/example-realm/';
const LINK = 'https://example.test/syntax.md#js-compute';

let localDir: string;
let realm: FakeRealm;
// The files the realm server was asked to check, in order.
let checked: string[];

function writeLocal(relativePath: string, content: string): void {
  let file = path.join(localDir, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function problem(line: number, fixable = false): LintMessage {
  return {
    ruleId: '@cardstack/boxel/definition-syntax',
    severity: 1,
    message: `a formula is needed (js-compute: ${LINK})`,
    line,
    column: 5,
    code: 'js-compute',
    url: LINK,
    fixable,
  };
}

// Each line of a source that says `bad` is a problem, and `fixable` one that
// autofix repairs.
function problemsIn(source: string): LintMessage[] {
  return source.split('\n').flatMap((text, i) => {
    return /bad|fixable/.test(text)
      ? [problem(i + 1, text.includes('fixable'))]
      : [];
  });
}

function answer(body: object): Response {
  return Response.json({ fixed: false, output: '', messages: [], ...body });
}

async function runPush(options: PushCommandOptions = {}) {
  let result: UploadedDefinitions | undefined;
  let run = await runCommand(async () => {
    result = await pushCommand(localDir, ROOT, {
      authenticator: realm.authenticator(),
      ...options,
    });
  });
  return { ...run, result };
}

beforeEach(() => {
  localDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-push-definitions-')),
  );
  realm = new FakeRealm(ROOT);
  checked = [];
  answerWith(({ source }) =>
    answer({ stage: 'browser-fallback', messages: problemsIn(source) }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(localDir, { recursive: true, force: true });
});

function answerWith(
  lint: (request: {
    file: string;
    source: string;
    signal?: AbortSignal | null;
  }) => Response | Promise<Response>,
) {
  realm.lint = (file, { url, source, signal }) => {
    expect(url.searchParams.get('check')).toBe('definitions');
    checked.push(file);
    return lint({ file, source, signal });
  };
}

describe('realm push → card definitions', () => {
  it('warns about the modules it uploads, and only those, and uploads them', async () => {
    realm.write('changed.gts', 'fine\n');
    realm.write('unchanged.gts', 'bad\n');
    await runCommand(() =>
      pull(ROOT, localDir, {
        authenticator: realm.authenticator(),
        claudeSkills: false,
      }),
    );
    writeLocal('changed.gts', 'fine\nbad\n');
    writeLocal('people/new.ts', 'fixable\n');
    writeLocal('card.json', '{"bad":true}\n');
    writeLocal('script.js', 'bad\n');

    let { exitCode, stdout, stderr, result } = await runPush();

    expect(exitCode, stderr).toBe(0);
    expect(checked).toEqual(['changed.gts', 'people/new.ts']);
    expect(stderr).toContain(
      '2 problem(s) in the card definitions of 2 file(s) to upload',
    );
    expect(stderr).toContain(
      `changed.gts\n  warning 2:5 a formula is needed (js-compute: ${LINK})\n`,
    );
    expect(stderr).toMatch(/people\/new\.ts\n {2}warning 1:5 .* \[fixable\]\n/);
    // The command names the local copy, or it would repair the realm's.
    expect(stderr).toContain(`--file '${localDir}/<path>' --fix`);
    expect(stderr).not.toContain('boxel lint');
    expect(stdout).toContain('Push completed successfully');
    expect(realm.files.get('changed.gts')).toBe('fine\nbad\n');
    expect(realm.files.get('people/new.ts')).toBe('fixable\n');
    expect(result).toEqual({
      stage: 'browser-fallback',
      definitionProblems: [
        { file: 'changed.gts', ...problem(2) },
        { file: 'people/new.ts', ...problem(1, true) },
      ],
    });
  });

  it('warns on a dry run, and uploads nothing', async () => {
    writeLocal('person.gts', 'fixable\n');

    let { exitCode, stderr, result } = await runPush({ dryRun: true });

    expect(exitCode).toBe(0);
    expect(stderr).toContain('person.gts\n  warning 1:5 ');
    expect(stderr).toContain(
      `boxel file lint person.gts --realm ${ROOT} --file ${localDir}/person.gts --fix`,
    );
    expect(result?.definitionProblems).toHaveLength(1);
    expect(realm.writes).toEqual([]);
  });

  it('prints the first 20 problems, the total, and the command that lists them all', async () => {
    writeLocal('a.gts', 'bad\n'.repeat(15));
    writeLocal('b.gts', 'bad\n'.repeat(8));

    let { exitCode, stderr, result } = await runPush();

    expect(exitCode).toBe(0);
    expect(stderr).toContain('23 problem(s)');
    expect(stderr.match(/^ {2}warning /gm)).toHaveLength(20);
    expect(stderr).toContain('3 more not shown.');
    expect(stderr).toContain(`boxel lint --realm ${ROOT}`);
    expect(result?.definitionProblems).toHaveLength(23);
  });

  it('on a dry run, names a command that reads the local files for the rest', async () => {
    writeLocal('a.gts', 'bad\n'.repeat(21));

    let { stderr } = await runPush({ dryRun: true });

    expect(stderr).toContain(
      `1 more not shown. List every problem in a file with: boxel file lint <path> --realm ${ROOT} --file '${localDir}/<path>'`,
    );
    expect(stderr).not.toContain('boxel lint');
  });

  it('asks once and prints nothing when the rule is off, or the realm server does not have the check', async () => {
    let ordinaryLint = { messages: [{ ...problem(1), code: undefined }] };
    for (let body of [{ stage: 'shadow' }, ordinaryLint]) {
      checked = [];
      answerWith(() => answer(body));
      for (let name of ['a.gts', 'b.gts', 'c.gts']) {
        writeLocal(name, 'bad\n');
      }

      let { exitCode, stderr, result } = await runPush({ force: true });

      expect(exitCode).toBe(0);
      expect(stderr).toBe('');
      expect(checked).toEqual(['a.gts']);
      expect(result?.definitionProblems).toEqual([]);
    }
  });

  it('asks nothing when it uploads no module', async () => {
    writeLocal('card.json', '{}\n');
    expect((await runPush()).stderr).toBe('');
    expect(checked).toEqual([]);
  });

  it('gives up after a few failed checks, says so in one line, and uploads', async () => {
    answerWith(() => new Response('<html>\n<p>down\n', { status: 502 }));
    let names = Array.from({ length: 8 }, (_, i) => `card-${i}.gts`);
    for (let name of names) {
      writeLocal(name, 'bad\n');
    }

    let { exitCode, stderr, result } = await runPush();

    expect(exitCode).toBe(0);
    expect(checked).toHaveLength(3);
    expect(stderr).toBe(
      "Note: the card definitions in card-0.gts and 7 other file(s) couldn't be checked before the upload: HTTP 502: <html> <p>down",
    );
    expect(result?.definitionsNotChecked?.map(({ file }) => file)).toEqual(
      names,
    );
    expect([...realm.files.keys()].sort()).toEqual(names);
  });

  it('gives each reason files were not checked its own line, however many there are', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let unparseable = 11;
    answerWith(({ file, signal }) => {
      if (file.startsWith('broken')) {
        return answer({
          stage: 'browser-fallback',
          messages: [
            { ...problem(1), ruleId: null, message: `can't parse ${file}` },
          ],
        });
      }
      return new Promise((_, reject) => {
        let abort = () => reject(signal!.reason);
        if (signal!.aborted) {
          abort();
          return;
        }
        signal!.addEventListener('abort', abort);
        vi.advanceTimersByTime(60_000);
      });
    });
    for (let i = 0; i < unparseable; i++) {
      writeLocal(`broken-${i + 10}.gts`, 'x\n');
    }
    for (let i = 0; i < 6; i++) {
      writeLocal(`slow-${i}.gts`, 'x\n');
    }

    let { exitCode, stderr } = await runPush();

    expect(exitCode).toBe(0);
    let lines = stderr.split('\n');
    expect(lines).toHaveLength(11);
    expect(lines[0]).toBe(
      "Note: the card definitions in slow-0.gts and 5 other file(s) couldn't be checked before the upload: the check took over 30 seconds",
    );
    expect(lines[1]).toBe(
      "Note: the card definitions in broken-10.gts couldn't be checked before the upload: can't parse broken-10.gts",
    );
    expect(lines[10]).toBe(
      "Note: the card definitions in 2 more file(s) couldn't be checked before the upload, for other reasons",
    );
  });

  it('stops waiting for a slow check, prints what it found by then, and uploads', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    answerWith(({ file, source, signal }) => {
      if (file !== 'slow.gts') {
        return answer({
          stage: 'browser-fallback',
          messages: problemsIn(source),
        });
      }
      return new Promise((_, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason));
        vi.advanceTimersByTime(60_000);
      });
    });
    writeLocal('person.gts', 'bad\n');
    writeLocal('slow.gts', 'bad\n');

    let { exitCode, stderr } = await runPush();

    expect(exitCode).toBe(0);
    expect(stderr).toContain('person.gts\n  warning 1:5 ');
    expect(stderr).toMatch(
      /^Note: .* slow\.gts couldn't be checked before the upload: the check took over 30 seconds$/m,
    );
    expect(realm.files.has('slow.gts')).toBe(true);
  });

  it('uploads after a shorter wait when the realm server gives no first answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    answerWith(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason));
          if (signal!.aborted) {
            reject(signal!.reason);
          }
          vi.advanceTimersByTime(10_000);
        }),
    );
    writeLocal('person.gts', 'bad\n');

    let { exitCode, stderr } = await runPush();

    expect(exitCode).toBe(0);
    expect(stderr).toBe(
      "Note: the card definitions in person.gts couldn't be checked before the upload: the realm server's first answer took over 10 seconds",
    );
    expect(realm.files.has('person.gts')).toBe(true);
  });

  it('gives the rest of the check longer than the first answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    answerWith(({ file, source, signal }) => {
      if (file === 'second.gts') {
        vi.advanceTimersByTime(15_000);
      }
      if (signal!.aborted) {
        throw signal!.reason;
      }
      return answer({
        stage: 'browser-fallback',
        messages: problemsIn(source),
      });
    });
    writeLocal('first.gts', 'fine\n');
    writeLocal('second.gts', 'bad\n');

    let { stderr } = await runPush();

    expect(stderr).toContain('second.gts\n  warning 1:5 ');
    expect(stderr).not.toContain("couldn't be checked");
  });

  it('leaves out empty modules, which the realm server refuses to lint', async () => {
    answerWith(({ source }) =>
      source.trim() === ''
        ? Response.json(
            { error: 'Empty source code provided' },
            { status: 400 },
          )
        : answer({ stage: 'browser-fallback', messages: problemsIn(source) }),
    );
    for (let name of ['a.ts', 'b.ts', 'c.ts']) {
      writeLocal(name, ' \n');
    }
    writeLocal('person.gts', 'bad\n');

    let { stderr, result } = await runPush();

    expect(stderr).toContain('person.gts\n  warning 1:5 ');
    expect(result?.definitionsNotChecked).toBeUndefined();
    expect(realm.files.has('a.ts')).toBe(true);
  });

  describe('when the realm changes during the check', () => {
    beforeEach(async () => {
      realm.write('person.gts', 'one\n');
      realm.write('other.gts', 'one\n');
      await runCommand(() =>
        pull(ROOT, localDir, {
          authenticator: realm.authenticator(),
          claudeSkills: false,
        }),
      );
      writeLocal('person.gts', 'mine\n');
      writeLocal('new.gts', 'mine\n');
    });

    function duringCheck(change: () => void) {
      let changed = false;
      answerWith(() => {
        if (!changed) {
          changed = true;
          change();
        }
        return answer({ stage: 'shadow' });
      });
    }

    it.each([
      [
        'person.gts (changed on the realm)',
        () => realm.write('person.gts', 'theirs\n'),
      ],
      [
        'new.gts (created on the realm)',
        () => realm.write('new.gts', 'theirs\n'),
      ],
      ['person.gts (deleted on the realm)', () => realm.remove('person.gts')],
    ])('stops before it writes: %s', async (line, change) => {
      duringCheck(change);

      let { exitCode, stderr } = await runPush();

      expect(exitCode).toBe(1);
      expect(stderr).toContain('Push stopped: 1 file(s)');
      expect(stderr).toContain(line);
      expect(realm.writes).toEqual([]);
    });

    it("stops when the realm's mtimes can't be read again", async () => {
      duringCheck(() => {
        realm.mtimesStatus = 503;
      });

      let { exitCode, stderr } = await runPush();

      expect(exitCode).toBe(1);
      expect(stderr).toContain("couldn't read the realm's modification times");
      expect(realm.writes).toEqual([]);
    });

    it('goes on when only a file it does not upload changed', async () => {
      duringCheck(() => realm.write('other.gts', 'theirs\n'));

      let { exitCode, stderr } = await runPush();

      expect(exitCode, stderr).toBe(0);
      expect(realm.files.get('person.gts')).toBe('mine\n');
      expect(realm.files.get('other.gts')).toBe('theirs\n');
    });

    it('replaces the change with --force', async () => {
      duringCheck(() => realm.write('person.gts', 'theirs\n'));

      let { exitCode } = await runPush({ force: true });

      expect(exitCode).toBe(0);
      expect(realm.files.get('person.gts')).toBe('mine\n');
    });
  });

  it('says when a module was checked without what it imports', async () => {
    answerWith(() =>
      answer({ stage: 'browser-fallback', importsNotChecked: 'too slow' }),
    );
    writeLocal('person.gts', 'fine\n');

    let { stderr, result } = await runPush();

    expect(stderr).toBe(
      'Note: the card definitions in person.gts were checked without the modules they import: too slow',
    );
    expect(result?.importsNotChecked).toEqual([
      { file: 'person.gts', reason: 'too slow' },
    ]);
  });
});
