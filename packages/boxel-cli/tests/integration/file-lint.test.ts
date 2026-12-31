import '../helpers/setup-realm-server.ts';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { stopSharedLintThread } from '@cardstack/runtime-common/tasks/lint';
import type { ProfileManager } from '../../src/lib/profile-manager.ts';
import {
  startTestRealmServer,
  stopTestRealmServer,
  createTestHome,
  reloadProfile,
  setupTestProfile,
  createTestRealmViaCli,
} from '../helpers/integration.ts';
import { runBoxel } from '../helpers/run-boxel.ts';

// `boxel file lint <path> --realm <url>` sources code either from a local
// `--file` or by fetching <path> from the realm, POSTs it to the realm's
// `_lint` endpoint, and (with --json) prints `{ ok, fixed, output, messages }`
// on stdout. With --fix it writes the auto-fixed output back to the source.
// We drive the installed binary and verify realm state in-process.

interface LintJson {
  ok: boolean;
  error?: string;
  fixed?: boolean;
  output?: string;
  messages?: {
    ruleId: string | null;
    severity: 1 | 2;
    message: string;
    line: number;
    column: number;
    code?: string;
    url?: string;
    fixable?: boolean;
  }[];
  stage?: string;
  definitionsNotChecked?: string;
}

let home: string;
let cleanupProfile: () => void;
let realmUrl: string;
let verifyPm: ProfileManager;

/**
 * Lint `source` (staged in a throwaway local file) with `--json`, returning
 * the parsed lint result. `--file` is how the CLI accepts arbitrary source
 * that doesn't already live in the realm.
 */
async function lintSource(source: string, filename: string): Promise<LintJson> {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-lint-'));
  let file = path.join(dir, filename);
  fs.writeFileSync(file, source, 'utf-8');
  try {
    let res = await runBoxel(
      ['file', 'lint', filename, '--realm', realmUrl, '--file', file, '--json'],
      { home },
    );
    return res.json<LintJson>();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  await startTestRealmServer();

  let testHome = createTestHome();
  home = testHome.home;
  cleanupProfile = testHome.cleanup;
  await setupTestProfile(testHome.profileManager);
  verifyPm = reloadProfile(home);

  ({ realmUrl } = await createTestRealmViaCli(home));
});

afterAll(async () => {
  cleanupProfile?.();
  await stopTestRealmServer();
});

describe('file lint (integration)', () => {
  it('lints source via the realm _lint endpoint and returns a result', async () => {
    let source = 'export const x = 1;\n';
    let result = await lintSource(source, 'test.gts');

    expect(result.ok).toBe(true);
    expect(result).toHaveProperty('messages');
    expect(Array.isArray(result.messages)).toBe(true);
    expect(result).toHaveProperty('output');
  });

  it('returns fixed output for source with formatting issues', async () => {
    let source = `import{CardDef}from '@cardstack/base/card-api';
export class MyCard extends CardDef {
@field name = contains(StringField);
}
`;
    let result = await lintSource(source, 'test.gts');

    expect(result.ok).toBe(true);
    expect(result.fixed).toBe(true);
    expect(result.output).toBeDefined();
    // ESLint should add the missing StringField import
    expect(result.output).toContain('import StringField from');
    // Prettier should fix indentation
    expect(result.output).toContain('  @field name = contains(StringField);');
  });

  it('returns fixed output with proper single-quote formatting', async () => {
    let source = `import { CardDef } from "@cardstack/base/card-api";
export class MyCard extends CardDef {
@field name = contains(StringField);
}
`;
    let result = await lintSource(source, 'test.gts');

    expect(result.ok).toBe(true);
    expect(result.fixed).toBe(true);
    expect(result.output).toBeDefined();
    // Prettier should convert double quotes to single quotes
    expect(result.output).toContain("'@cardstack/base/card-api'");
  });

  it('reports lint messages for unfixable issues', async () => {
    let source = `import { CardDef } from '@cardstack/base/card-api';
export class MyCard extends CardDef {
}
<template>
  <div class="my-card">Hello</div>
  <style scoped>
    .my-card {
      position: fixed;
      top: 0;
    }
  </style>
</template>
`;
    let result = await lintSource(source, 'test.gts');

    expect(result.ok).toBe(true);
    expect(result.messages).toBeDefined();
    let positionFixedWarning = result.messages!.find(
      (m) => m.ruleId === '@cardstack/boxel/no-css-position-fixed',
    );
    expect(positionFixedWarning).toBeDefined();
    expect(positionFixedWarning!.severity).toBe(1);
  });

  describe('--fix with --file (local file)', () => {
    it('writes fixed output back to a local file', async () => {
      let unfixedSource = `import{CardDef}from '@cardstack/base/card-api';
export class MyCard extends CardDef {
@field name = contains(StringField);
}
`;
      let tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-fix-'));
      let tmpFile = path.join(tmpDir, 'test-card.gts');
      fs.writeFileSync(tmpFile, unfixedSource, 'utf-8');

      try {
        // --fix rewrites the local file in place with the auto-fixed output.
        let res = await runBoxel(
          [
            'file',
            'lint',
            'test-card.gts',
            '--realm',
            realmUrl,
            '--file',
            tmpFile,
            '--fix',
          ],
          { home },
        );
        expect(res.ok, res.stderr).toBe(true);

        let fixedContent = fs.readFileSync(tmpFile, 'utf-8');
        expect(fixedContent).toContain('import StringField from');
        expect(fixedContent).toContain(
          '  @field name = contains(StringField);',
        );

        // Lint the fixed content again — should have no more fixable changes.
        let secondPass = await runBoxel(
          [
            'file',
            'lint',
            'test-card.gts',
            '--realm',
            realmUrl,
            '--file',
            tmpFile,
            '--json',
          ],
          { home },
        );
        expect(secondPass.ok, secondPass.stderr).toBe(true);
        expect(secondPass.json<LintJson>().fixed).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('--fix without --file (realm file)', () => {
    it('writes fixed output back to the realm', async () => {
      let unfixedSource = `import{CardDef}from '@cardstack/base/card-api';
export class MyCard extends CardDef {
@field name = contains(StringField);
}
`;
      let filePath = 'fix-test-card.gts';

      // Upload unfixed source to the realm (setup stays in-process).
      let uploadUrl = new URL(filePath, realmUrl).href;
      let upload = await verifyPm.authedRealmFetch(uploadUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.card+source',
          'Content-Type': 'application/vnd.card+source',
        },
        body: unfixedSource,
      });
      expect(upload.ok, `upload failed: ${upload.status}`).toBe(true);

      // --fix without --file reads the file from the realm, lints it, and
      // writes the auto-fixed output back to the realm.
      let res = await runBoxel(
        ['file', 'lint', filePath, '--realm', realmUrl, '--fix'],
        { home },
      );
      expect(res.ok, res.stderr).toBe(true);

      // Read the file back from the realm and verify it's fixed.
      let response = await verifyPm.authedRealmFetch(uploadUrl, {
        method: 'GET',
        headers: { Accept: 'application/vnd.card+source' },
      });
      expect(response.ok).toBe(true);
      let fixedContent = await response.text();
      expect(fixedContent).toContain('import StringField from');
      expect(fixedContent).toContain('  @field name = contains(StringField);');
    });
  });

  it('returns error result when no active profile', async () => {
    let emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-empty-'));
    let srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-lint-src-'));
    let srcFile = path.join(srcDir, 'test.gts');
    fs.writeFileSync(srcFile, 'let x = 1;', 'utf-8');

    try {
      let res = await runBoxel(
        [
          'file',
          'lint',
          'test.gts',
          '--realm',
          realmUrl,
          '--file',
          srcFile,
          '--json',
        ],
        { home: emptyHome },
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain('No active profile');
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
      fs.rmSync(srcDir, { recursive: true, force: true });
    }
  });

  it('reports what indexing would record for a callApi declaration, a non-https destination and a missing label', async () => {
    let source = `import { CardDef } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { operation, params } from '@cardstack/base/operations';
import { TOKEN_KIND } from './kinds';

export class Vendor extends CardDef {
  @operation static listItems = {
    base: 'callApi',
    label: 'List items',
    params: { id: StringField },
    url: 'https://api.example.com/v1/{id}/items',
    path: { id: params('id') },
    headers: { authorization: 'Bearer {{userKey}}' },
  };

  @operation static partSegment = {
    base: 'callApi',
    label: 'Part of a segment',
    url: 'https://api.example.com/v1/item-{id}',
  };

  @operation static undeclared = {
    base: 'callApi',
    label: 'Undeclared param',
    url: 'https://api.example.com/v1/{id}',
    path: { id: params('missing') },
  };

  @operation static slotInName = {
    base: 'callApi',
    label: 'Slot in a header name',
    url: 'https://api.example.com/v1/x',
    headers: { '{{userKey}}': 'x' },
  };

  @operation static placedTwice = {
    base: 'callApi',
    label: 'Placed twice',
    url: 'https://api.example.com/v1/x',
    headers: { a: '{{userKey}}', b: '{{userKey}}' },
  } as const;

  @operation static badSlot = {
    base: 'callApi',
    label: 'Bad slot',
    url: 'https://api.example.com/v1/x',
    headers: { authorization: '{{userKey|hex}}' },
  };

  @operation static plainHttp = {
    base: 'callApi',
    label: 'Plain http',
    url: 'http://api.example.com/v1/x',
  };

  @operation static unlabelled = {
    base: 'callApi',
    url: 'https://api.example.com/v1/x',
  };

  @operation static unknownKeyKind = {
    base: 'callApi',
    label: 'Unknown key kind',
    url: 'https://api.example.com/v1/x',
    headers: { authorization: 'Bearer {{userKey}}' },
    keyKind: 'password',
  };

  @operation static importedKeyKind = {
    base: 'callApi',
    label: 'Imported key kind',
    url: 'https://api.example.com/v1/x',
    headers: { authorization: 'Bearer {{userKey}}' },
    keyKind: { userKey: TOKEN_KIND },
  };
}
`;
    let result = await lintSource(source, 'vendor.gts');
    expect(result.ok).toBe(true);
    let messages = result.messages!.filter((m) =>
      m.ruleId?.startsWith('@cardstack/boxel-operations/'),
    );
    let errors = messages
      .filter((m) => m.ruleId === '@cardstack/boxel-operations/call-api')
      .map((m) => m.message.split(':')[0]);
    expect(errors.sort()).toEqual(
      [
        'invalid-request',
        'invalid-request',
        'invalid-slot',
        'slot-out-of-place',
        'slot-placed-twice',
        'undeclared-param',
        'unencoded-path-parameter',
      ].sort(),
    );
    for (let m of messages) {
      expect(m.severity).toBe(
        m.ruleId === '@cardstack/boxel-operations/call-api' ? 2 : 1,
      );
    }
    let advice = messages
      .filter((m) => m.ruleId === '@cardstack/boxel-operations/call-api-advice')
      .map((m) => m.message);
    expect(advice).toHaveLength(2);
    expect(advice.some((m) => m.includes('http://api.example.com/v1/'))).toBe(
      true,
    );
    expect(advice.some((m) => m.includes('`label`'))).toBe(true);
    // The well-formed declaration is reported for nothing, and nor is one
    // whose key kind is a constant the source alone can't settle.
    for (let name of ['listItems', 'importedKeyKind']) {
      let line =
        source.split('\n').indexOf(`  @operation static ${name} = {`) + 1;
      expect(messages.some((m) => m.line === line)).toBe(false);
    }
  });

  it('reports a label the decorator refuses on any operation, not only a callApi', async () => {
    let longLabel = 'Read the forecast for every resort in the region, '
      .repeat(2)
      .trim();
    let source = `import { CardDef } from '@cardstack/base/card-api';
import { operation } from '@cardstack/base/operations';

export class Forecast extends CardDef {
  @operation static refresh = {
    base: 'transform',
    label: '${longLabel}',
    deterministic: true,
  };

  @operation static fetchForecast = {
    base: 'callApi',
    label: '${longLabel}',
    url: 'https://api.example.com/v1/forecast',
  };

  @operation static tidy = {
    base: 'transform',
    label: 'Tidy the forecast',
    deterministic: true,
  };

  @operation static sort = {
    base: 'transform',
    deterministic: true,
  };
}
`;
    let result = await lintSource(source, 'forecast.gts');
    expect(result.ok).toBe(true);
    let invalidLabels = result
      .messages!.filter(
        (m) =>
          m.ruleId === '@cardstack/boxel-operations/call-api' &&
          m.message.startsWith('invalid-label:'),
      )
      .map((m) => m.line);
    let lineOf = (name: string) =>
      source.split('\n').indexOf(`  @operation static ${name} = {`) + 1;
    // One finding inside each long-labelled declaration, and none in `tidy`.
    let within = (from: string, to: string) =>
      invalidLabels.filter((line) => line > lineOf(from) && line < lineOf(to));
    expect(invalidLabels).toHaveLength(2);
    expect(within('refresh', 'fetchForecast')).toHaveLength(1);
    expect(within('fetchForecast', 'tidy')).toHaveLength(1);
    // A missing label is advice only for a callApi, which `sort` isn't.
    expect(
      result.messages!.some(
        (m) =>
          m.ruleId === '@cardstack/boxel-operations/call-api-advice' &&
          m.line === lineOf('sort'),
      ),
    ).toBe(false);
  });
});

// The rule that reports definition problems follows the realm server's
// `INDEXING_STAGE`, which its lint thread reads as it starts.
describe('definition problems (integration)', () => {
  // Not formatted, so a lint that formats it first moves every line below the
  // imports. Autofix repairs the string formula and not the function.
  const UNFORMATTED = `import { CardDef, field, contains } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { bxl } from '@cardstack/bxl';



export class Person extends CardDef {
@field name = contains(StringField);
@field initial = contains(StringField, { computeVia: function (this: Person) { return this.name; } });
@field shout = contains(StringField, { computeVia: bxl('UPPER(Name)') });
static isolated = class Isolated extends Component<typeof Person> {
<template><img src='a.png' /></template>
};
}
`;
  const REFERENCE =
    'https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md';
  const PROBLEMS = [
    {
      line: 9,
      code: 'js-compute',
      url: `${REFERENCE}#js-compute`,
      fixable: false,
    },
    {
      line: 10,
      code: 'bxl-string-form',
      url: `${REFERENCE}#bxl-string-form`,
      fixable: true,
    },
  ];

  let previousStage: string | undefined;
  let dir: string;
  let file: string;
  let definitionsRealm: string;

  async function useStage(stage: string | undefined) {
    if (stage === undefined) {
      delete process.env.INDEXING_STAGE;
    } else {
      process.env.INDEXING_STAGE = stage;
    }
    await stopSharedLintThread();
  }

  function definitionProblems(
    messages: {
      line: number;
      code?: string;
      url?: string;
      fixable?: boolean;
    }[],
  ) {
    return messages
      .filter(({ code }) => code)
      .map(({ line, code, url, fixable }) => ({ line, code, url, fixable }));
  }

  beforeAll(async () => {
    previousStage = process.env.INDEXING_STAGE;
    await useStage('browser-fallback');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-lint-definitions-'));
    file = path.join(dir, 'person.gts');
    ({ realmUrl: definitionsRealm } = await createTestRealmViaCli(home));
    for (let [name, source] of [
      ['person.gts', UNFORMATTED],
      ['people/plain.gts', 'export const plain = 1;\n'],
      ['people/person.gts', UNFORMATTED],
    ]) {
      let response = await verifyPm.authedRealmFetch(
        new URL(name, definitionsRealm).href,
        {
          method: 'POST',
          headers: {
            Accept: 'application/vnd.card+source',
            'Content-Type': 'application/vnd.card+source',
          },
          body: source,
        },
      );
      expect(response.ok, `upload failed: ${response.status}`).toBe(true);
    }
  });

  afterAll(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await useStage(previousStage);
  });

  function lintLocalFile(...flags: string[]) {
    fs.writeFileSync(file, UNFORMATTED, 'utf-8');
    return runBoxel(
      [
        'file',
        'lint',
        'person.gts',
        '--realm',
        definitionsRealm,
        '--file',
        file,
        ...flags,
      ],
      { home },
    );
  }

  it("prints them at the file's own lines, and says which --fix repairs", async () => {
    let res = await lintLocalFile();
    let lines = res.stdout.split('\n');
    let printed = (code: string) =>
      lines.filter((line) => line.includes(`(${code}: `));
    expect(printed('js-compute')).toHaveLength(1);
    expect(printed('js-compute')[0]).toMatch(/^warning 9:\d+ /);
    expect(printed('js-compute')[0]).not.toContain('[fixable]');
    expect(printed('bxl-string-form')).toHaveLength(1);
    expect(printed('bxl-string-form')[0]).toMatch(/^warning 10:\d+ /);
    expect(printed('bxl-string-form')[0]).toContain('[fixable]');
    expect(res.stdout).toContain(
      `boxel file lint person.gts --realm ${definitionsRealm} --file ${file} --fix`,
    );
    // The other rules' messages are still there, and theirs is the error.
    expect(res.stdout).toContain('(require-valid-alt-text)');
    expect(res.exitCode).toBe(1);
    expect(fs.readFileSync(file, 'utf-8')).toBe(UNFORMATTED);
  });

  it('exits 0 when they are all there is', async () => {
    fs.writeFileSync(
      file,
      UNFORMATTED.replace("<img src='a.png' />", '<p>Hi</p>'),
      'utf-8',
    );
    let res = await runBoxel(
      [
        'file',
        'lint',
        'person.gts',
        '--realm',
        definitionsRealm,
        '--file',
        file,
      ],
      { home },
    );
    expect(res.stdout).toContain('0 error(s), 2 warning(s)');
    expect(res.exitCode).toBe(0);
  });

  it('gives their code, link and whether they are fixable with --json', async () => {
    // Nothing is saved with `--json`, even with `--fix`.
    for (let flags of [['--json'], ['--json', '--fix']]) {
      let result = (await lintLocalFile(...flags)).json<LintJson>();
      expect(definitionProblems(result.messages!)).toEqual(PROBLEMS);
      expect(result.stage).toBe('browser-fallback');
      expect(result.fixed).toBe(true);
      expect(result.output).toContain('computeVia: bxl`UPPER(Name)`');
      expect(
        result.messages!.filter(
          ({ ruleId }) => ruleId === '@cardstack/boxel/definition-syntax',
        ),
      ).toHaveLength(PROBLEMS.length);
      expect(fs.readFileSync(file, 'utf-8')).toBe(UNFORMATTED);
    }
  });

  it("keeps the ordinary lint's problems for a module that lacks a platform import, and says so", async () => {
    // A lint adds the import, and so recognizes the definitions.
    let source = UNFORMATTED.replace('CardDef, field, contains', 'CardDef');
    let result = await lintSource(source, 'person.gts');
    expect(result.stage).toBe('browser-fallback');
    expect(result.definitionsNotChecked).toMatch(
      /Not imported: `field`, `contains`\.$/,
    );
    let line =
      result
        .output!.split('\n')
        .findIndex((text) => text.includes('function (')) + 1;
    expect(
      result.messages!.filter(
        ({ ruleId }) => ruleId === '@cardstack/boxel/definition-syntax',
      ),
    ).toMatchObject([
      { line, message: expect.stringContaining('(js-compute: ') },
    ]);
  });

  it('leaves out what --fix repaired, and gives the lines of the saved file', async () => {
    let res = await lintLocalFile('--fix');
    let saved = fs.readFileSync(file, 'utf-8');
    expect(saved).toContain('computeVia: bxl`UPPER(Name)`');
    expect(res.stdout).not.toContain('bxl-string-form');
    let line =
      saved.split('\n').findIndex((text) => text.includes('function (')) + 1;
    expect(res.stdout).toMatch(
      new RegExp(`^warning ${line}:.*\\(js-compute: `, 'm'),
    );
  });

  it('lists them for a whole realm', async () => {
    let args = ['lint', '--realm', definitionsRealm];
    let json = (await runBoxel([...args, '--json'], { home })).json<{
      stage?: string;
      violations: {
        file: string;
        rule: string | null;
        line: number;
        code?: string;
        url?: string;
        fixable?: boolean;
      }[];
    }>();
    expect(json.stage).toBe('browser-fallback');
    for (let name of ['person.gts', 'people/person.gts']) {
      expect(
        definitionProblems(json.violations.filter((v) => v.file === name)),
      ).toEqual(PROBLEMS);
    }
    expect(json.violations.some((v) => v.file === 'people/plain.gts')).toBe(
      false,
    );

    let text = (await runBoxel(args, { home })).stdout;
    expect(text.match(/\[fixable\]$/gm)).toHaveLength(2);
    expect(text).toContain(
      `boxel file lint <path> --realm ${definitionsRealm} --fix`,
    );
  });

  it('are warned about by a push of the module, which goes through', async () => {
    let localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-push-lint-'));
    try {
      let { realmUrl: pushRealm } = await createTestRealmViaCli(home);
      fs.writeFileSync(path.join(localDir, 'person.gts'), UNFORMATTED);
      for (let flags of [['--dry-run'], []]) {
        let res = await runBoxel(
          ['realm', 'push', localDir, pushRealm, ...flags],
          { home },
        );
        expect(res.exitCode, res.stderr).toBe(0);
        expect(res.stderr).toMatch(/^ {2}warning 9:\d+ .*\(js-compute: /m);
        expect(res.stderr).toMatch(
          /^ {2}warning 10:\d+ .*\(bxl-string-form: .* \[fixable\]$/m,
        );
      }
      let saved = await verifyPm.authedRealmFetch(
        new URL('person.gts', pushRealm).href,
        { headers: { Accept: 'application/vnd.card+source' } },
      );
      expect(await saved.text()).toBe(UNFORMATTED);
    } finally {
      fs.rmSync(localDir, { recursive: true, force: true });
    }
  });

  it('reports none while the rule is off', async () => {
    await useStage(undefined);
    try {
      let result = (await lintLocalFile('--json')).json<LintJson>();
      expect(result.stage).toBe('shadow');
      expect(result.messages!.map(({ ruleId }) => ruleId)).toEqual([
        'require-valid-alt-text',
      ]);
      expect((await lintLocalFile()).stdout).not.toContain('[fixable]');
    } finally {
      await useStage('browser-fallback');
    }
  });
});
