import { describe, it, expect } from 'vitest';
import { lint, lintAsWritten } from '../../src/commands/file/lint.ts';
import { lintRealm } from '../../src/commands/lint.ts';
import { checkDefinitions } from '../../src/lib/definition-check.ts';
import { definitionsNotCheckedNote } from '../../src/lib/definition-problem-text.ts';
import type { LintMessage } from '../../src/lib/lint-request.ts';
import type { ProfileManager } from '../../src/lib/profile-manager.ts';

// The parts of the definition check that depend on what a realm server answers
// rather than on lint itself: one that doesn't have the check, one where the
// rule is off, and checks that fail. `integration/file-lint.test.ts` runs the
// commands against the real check.

const REALM = 'https://realms.example.test/user/realm/';
const RULE = '@cardstack/boxel/definition-syntax';

const OTHER: LintMessage = {
  ruleId: 'no-undef',
  severity: 1,
  message: "'thing' is not defined.",
  line: 7,
  column: 3,
};

// As an ordinary lint gives it: at the line in the formatted text.
function formattedLine(line: number): LintMessage {
  return { ruleId: RULE, severity: 1, message: 'a problem', line, column: 1 };
}

// As a check gives it.
function ownLine(line: number, fixable = false): LintMessage {
  return {
    ...formattedLine(line),
    code: 'js-compute',
    url: 'https://example.test/#js-compute',
    fixable,
  };
}

type Answer =
  | { messages: LintMessage[]; stage?: string; importsNotChecked?: string }
  | { status: number };

class LintServer {
  // The modules checked, in the order the requests arrived.
  readonly checked: string[] = [];
  mostAtOnce = 0;
  private atOnce = 0;
  private readonly files: string[];
  private readonly onLint: (path: string) => LintMessage[];
  private readonly onCheck: (path: string) => Answer;

  constructor(
    files: string[],
    answers: {
      lint: (path: string) => LintMessage[];
      check: (path: string) => Answer;
    },
  ) {
    this.files = files;
    this.onLint = answers.lint;
    this.onCheck = answers.check;
  }

  get profileManager(): ProfileManager {
    return {
      getActiveProfile: () => ({ id: '@user:example.test' }),
      authedRealmFetch: (input: string, init?: RequestInit) =>
        this.handle(new URL(input), new Headers(init?.headers)),
    } as unknown as ProfileManager;
  }

  private async handle(url: URL, headers: Headers): Promise<Response> {
    if (url.pathname.endsWith('/_mtimes')) {
      let mtimes = Object.fromEntries(this.files.map((f) => [REALM + f, 1]));
      return Response.json({ data: { attributes: { mtimes } } });
    }
    if (!url.pathname.endsWith('/_lint')) {
      return new Response('source');
    }
    let path = decodeURIComponent(headers.get('X-Filename')!);
    if (url.searchParams.get('check') !== 'definitions') {
      return Response.json({
        fixed: true,
        output: 'formatted',
        messages: this.onLint(path),
      });
    }
    this.checked.push(path);
    this.mostAtOnce = Math.max(this.mostAtOnce, ++this.atOnce);
    await new Promise((resolve) => setTimeout(resolve, 5));
    this.atOnce--;
    let answer = this.onCheck(path);
    return 'status' in answer
      ? new Response('unavailable', { status: answer.status })
      : Response.json({ fixed: false, output: 'source', ...answer });
  }
}

const FILES = Array.from({ length: 12 }, (_, i) => `card-${i + 10}.gts`);

describe('checkDefinitions', () => {
  function check(server: LintServer) {
    return checkDefinitions(
      server.profileManager,
      REALM,
      FILES.map((path) => ({ path, source: 'source' })),
    );
  }

  it('returns the problems by file, asking about a few files at a time', async () => {
    let server = new LintServer(FILES, {
      lint: () => [],
      check: (path) => ({
        stage: 'browser-fallback',
        messages: path === FILES[3] ? [ownLine(9)] : [],
      }),
    });
    let { stage, problems, notChecked } = await check(server);
    expect(stage).toBe('browser-fallback');
    expect([...problems.keys()]).toEqual(FILES);
    expect(problems.get(FILES[3])).toEqual([ownLine(9)]);
    expect(problems.get(FILES[4])).toEqual([]);
    expect(notChecked.size).toBe(0);
    expect(server.checked.length).toBe(FILES.length);
    expect(server.mostAtOnce).toBeGreaterThan(1);
    expect(server.mostAtOnce).toBeLessThanOrEqual(4);
  });

  it('asks once when the rule is off', async () => {
    let server = new LintServer(FILES, {
      lint: () => [],
      check: () => ({ stage: 'shadow', messages: [] }),
    });
    let { stage, problems, notChecked } = await check(server);
    expect(stage).toBe('shadow');
    expect(problems.size + notChecked.size).toBe(0);
    expect(server.checked).toEqual([FILES[0]]);
  });

  it('asks once when the realm server does not have the check', async () => {
    let server = new LintServer(FILES, {
      lint: () => [],
      check: () => ({ messages: [OTHER, formattedLine(4)] }),
    });
    let { stage, problems, notChecked } = await check(server);
    expect(stage).toBeUndefined();
    expect(problems.size + notChecked.size).toBe(0);
    expect(server.checked).toEqual([FILES[0]]);
  });

  it('asks no further than the first answer when the rule is off, though a check before it failed', async () => {
    let server = new LintServer(FILES, {
      lint: () => [],
      check: (path) =>
        path === FILES[0] ? { status: 400 } : { stage: 'shadow', messages: [] },
    });
    let { stage, problems, notChecked } = await check(server);
    expect(stage).toBe('shadow');
    expect(problems.size + notChecked.size).toBe(0);
    expect(server.checked).toEqual(FILES.slice(0, 2));
  });

  it('says why each file was not checked when every check fails', async () => {
    let server = new LintServer(FILES, {
      lint: () => [],
      check: () => ({ status: 503 }),
    });
    let { stage, problems, notChecked } = await check(server);
    expect(stage).toBeUndefined();
    expect(problems.size).toBe(0);
    expect([...notChecked]).toEqual(
      FILES.map((path) => [path, 'HTTP 503: unavailable']),
    );
  });

  it('checks the rest when the first check fails, and says which failed', async () => {
    let server = new LintServer(FILES, {
      lint: () => [],
      check: (path) =>
        path === FILES[0]
          ? { status: 503 }
          : { stage: 'browser-fallback', messages: [ownLine(2)] },
    });
    let { problems, notChecked } = await check(server);
    expect([...problems.keys()]).toEqual(FILES.slice(1));
    expect([...notChecked]).toEqual([[FILES[0], 'HTTP 503: unavailable']]);
  });
});

describe('lint commands', () => {
  it("keep an older realm server's answer as it is", async () => {
    let messages = [OTHER, formattedLine(4)];
    let server = new LintServer(FILES.slice(0, 2), {
      lint: () => messages,
      check: () => ({ messages }),
    });
    let options = { profileManager: server.profileManager };
    let ordinary = await lint(REALM, 'source', FILES[0], options);
    expect(await lintAsWritten(REALM, 'source', FILES[0], options)).toEqual(
      ordinary,
    );

    let result = await lintRealm(REALM, options);
    expect(result).not.toHaveProperty('stage');
    expect(result).not.toHaveProperty('definitionsNotChecked');
    expect(result.violations).toEqual(
      FILES.slice(0, 2).flatMap((file) =>
        messages.map(({ ruleId, line, column, message }) => ({
          rule: ruleId,
          file,
          line,
          column,
          message,
          severity: 'warning',
        })),
      ),
    );
  });

  it("list each definition problem once, at the file's own line, beside the other rules' messages", async () => {
    let server = new LintServer(FILES.slice(0, 1), {
      lint: () => [formattedLine(4), OTHER],
      check: () => ({
        stage: 'browser-fallback',
        messages: [ownLine(2), ownLine(3, true)],
      }),
    });
    let options = { profileManager: server.profileManager };
    let result = await lintAsWritten(REALM, 'source', FILES[0], options);
    expect(result.messages).toEqual([OTHER, ownLine(2), ownLine(3, true)]);
    expect(result.stage).toBe('browser-fallback');

    let realm = await lintRealm(REALM, options);
    expect(realm.status).toBe('passed');
    expect(realm.warningCount).toBe(3);
    expect(
      realm.violations.map(({ line, code, fixable }) => [line, code, fixable]),
    ).toEqual([
      [7, undefined, undefined],
      [2, 'js-compute', false],
      [3, 'js-compute', true],
    ]);
  });

  it("keep the ordinary lint's problems for a file that can't be checked, and say why", async () => {
    let parseError: LintMessage = {
      ruleId: null,
      severity: 2,
      message: 'Parsing error: Duplicate declaration "field"',
      line: 2,
      column: 1,
    };
    let server = new LintServer(FILES.slice(0, 2), {
      // The lint repairs the first file's duplicate import, and can't parse
      // the second file either.
      lint: (path) => (path === FILES[0] ? [formattedLine(4)] : [parseError]),
      check: () => ({ stage: 'browser-fallback', messages: [parseError] }),
    });
    let result = await lintRealm(REALM, {
      profileManager: server.profileManager,
    });
    expect(result.violations.map(({ file, line }) => [file, line])).toEqual([
      [FILES[0], 4],
      [FILES[1], 2],
    ]);
    expect(result.errorCount).toBe(1);
    expect(result.definitionsNotChecked).toEqual([
      { file: FILES[0], reason: parseError.message },
      { file: FILES[1], reason: parseError.message },
    ]);
    // In text, only the first file's needs saying: the second's is listed.
    let note = (file: string) =>
      definitionsNotCheckedNote(
        file,
        parseError.message,
        result.violations.filter((violation) => violation.file === file),
      );
    expect(note(FILES[0])).toContain(parseError.message);
    expect(note(FILES[1])).toBeUndefined();
  });

  it('say which files were checked without the modules they import', async () => {
    let reason = 'it took too long';
    let server = new LintServer(FILES.slice(0, 2), {
      lint: () => [],
      check: (path) => ({
        stage: 'browser-fallback',
        messages: [],
        ...(path === FILES[0] ? { importsNotChecked: reason } : {}),
      }),
    });
    let options = { profileManager: server.profileManager };
    let realm = await lintRealm(REALM, options);
    expect(realm.importsNotChecked).toEqual([{ file: FILES[0], reason }]);
    let [first, second] = await Promise.all(
      FILES.slice(0, 2).map((file) =>
        lintAsWritten(REALM, 'source', file, options),
      ),
    );
    expect(first.importsNotChecked).toBe(reason);
    expect(second.importsNotChecked).toBeUndefined();
  });
});
