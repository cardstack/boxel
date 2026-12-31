// `boxel_create_files` with a fake `RealmAccess`: the code files linted and
// autofixed before one `add` batch, a lint error or a slow lint refusing the
// whole call with nothing sent, a path that holds a file refused with what to
// use instead, and the files autofix changed answered as saved.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_LIMITS } from '../src/limits.ts';
import { NO_DOCS } from '../src/docs.ts';
import {
  realmAccessWith,
  type AtomicWriteInput,
  type JsonApiResource,
  type LintInput,
  type LintReport,
  type Outcome,
  type RealmAccess,
} from '../src/realm-access.ts';
import { MAX_SYNTAX_FINDINGS } from '../src/lint-step.ts';
import type { Limits, McpCallReport, McpCaller } from '../src/types.ts';
import { CHECK_NEXT } from '../src/write-check.ts';
import { ANSWER_MARGIN_MS } from '../src/write-core.ts';
import {
  EXISTING_PATH_NEXT,
  FIXED_UNSHOWN_NEXT,
  MAX_CREATED_FILES,
  createFilesTool,
} from '../src/tools/create-files.ts';

const WRITER: McpCaller = { scopes: ['boxel:read', 'boxel:write'] };
const NOTES = 'https://boxel.example/u/notes/';

const PERSON_GTS = `import { CardDef } from '@cardstack/base/card-api';\nexport class Person extends CardDef {}\n`;

function clean(input: LintInput): LintReport {
  return { output: input.source, fixed: false, messages: [] };
}

async function create(
  files: unknown,
  {
    lint = async (input: LintInput): Promise<Outcome<LintReport>> =>
      clean(input),
    atomicWrite,
    readFile,
    findings = [],
    limits = DEFAULT_LIMITS,
    workspace = NOTES,
    deadline = Infinity,
  }: {
    lint?: (input: LintInput) => Promise<Outcome<LintReport>>;
    atomicWrite?: RealmAccess['atomicWrite'];
    // What a read answers; by default, the file as it was sent.
    readFile?: RealmAccess['readFile'];
    // What indexing the write found.
    findings?: JsonApiResource[];
    limits?: Limits;
    workspace?: unknown;
    deadline?: number;
  } = {},
) {
  let linted: LintInput[] = [];
  let sent: AtomicWriteInput[] = [];
  let read: string[] = [];
  let report: McpCallReport = {};
  let result = await createFilesTool.call(
    { workspace, files },
    WRITER,
    report,
    {
      realmAccess: realmAccessWith({
        async lint(input) {
          linted.push(input);
          return lint(input);
        },
        async atomicWrite(input, caller) {
          sent.push(input);
          return atomicWrite
            ? atomicWrite(input, caller)
            : {
                'atomic:results': input.operations.map(({ href }) => ({
                  data: { id: href },
                })),
              };
        },
        async readFile(input, caller) {
          read.push(input.url);
          if (readFile) {
            return readFile(input, caller);
          }
          let content = sent
            .flatMap(({ operations }) => operations)
            .find(({ href }) => href === input.url)?.data?.attributes?.content;
          return typeof content === 'string'
            ? {
                url: input.url,
                content,
                contentType: 'text/plain',
                version: 'v1',
              }
            : { refused: 'not-found', message: `${input.url} not found` };
        },
        async indexingErrors(input) {
          return {
            data: findings,
            meta: {
              writes: [input.touchedBy ?? []].flat().map((touchedBy) => ({
                touchedBy,
                outcome: findings.length ? 'errors' : 'clean',
              })),
            },
          };
        },
      }),
      limits,
      docs: NO_DOCS,
      deadline,
    },
  );
  return {
    result,
    answer: result.structuredContent as Record<string, any>,
    linted,
    sent,
    read,
    report,
  };
}

test('is listed for boxel:write only, and annotated as a write that never destroys', () => {
  assert.equal(createFilesTool.scope, 'boxel:write');
  assert.deepEqual(createFilesTool.definition.annotations, {
    title: 'Create files',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  let description = createFilesTool.definition.description ?? '';
  assert.match(description, /never one call per file/);
  assert.match(description, /Safe to retry/);
  assert.match(description, /`boxel_edit_file`/);
});

test('creates a definition and two cards in one add batch, linting only the code file', async () => {
  let { answer, linted, sent, report } = await create([
    { path: 'person.gts', content: PERSON_GTS },
    { path: 'Person/ada.json', content: '{"data":{}}' },
    { path: 'Person/grace.json', content: '{"data":{}}' },
  ]);
  assert.deepEqual(
    linted.map(({ realm, filename }) => ({ realm, filename })),
    [{ realm: NOTES, filename: 'person.gts' }],
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.realm, NOTES);
  assert.equal(sent[0]!.writeId, report.writeId);
  assert.deepEqual(sent[0]!.operations, [
    {
      op: 'add',
      href: `${NOTES}person.gts`,
      data: { type: 'source', attributes: { content: PERSON_GTS } },
    },
    {
      op: 'add',
      href: `${NOTES}Person/ada.json`,
      data: { type: 'source', attributes: { content: '{"data":{}}' } },
    },
    {
      op: 'add',
      href: `${NOTES}Person/grace.json`,
      data: { type: 'source', attributes: { content: '{"data":{}}' } },
    },
  ]);
  assert.deepEqual(answer.saved, [
    { path: 'person.gts' },
    { path: 'Person/ada.json' },
    { path: 'Person/grace.json' },
  ]);
  assert.equal(answer.checks, 'ok');
  assert.equal(answer.writeId, report.writeId);
  assert.equal(answer.fixed, undefined);
});

test('saves what autofix left, and answers the files it changed as saved', async () => {
  let fixedText = `${PERSON_GTS.replace(/'/g, '"')}`;
  let { answer, sent } = await create(
    [
      { path: 'person.gts', content: PERSON_GTS },
      { path: 'helper.ts', content: 'export const a = 1;\n' },
    ],
    {
      lint: async (input) =>
        input.filename === 'person.gts'
          ? { output: fixedText, fixed: true, messages: [] }
          : clean(input),
    },
  );
  assert.deepEqual(
    sent[0]!.operations.map(({ data }) => data?.attributes?.content),
    [fixedText, 'export const a = 1;\n'],
  );
  assert.deepEqual(answer.fixed, [
    { path: 'person.gts', content: fixedText, etag: 'v1' },
  ]);
  assert.equal(answer.checks, 'ok');
});

test('reads each .json and each file autofix changed back, and answers those stored with other text in fixed, with their versions', async () => {
  let fixedText = `${PERSON_GTS.replace(/'/g, '"')}`;
  let card = '{"data":{"attributes":{"name":"Ada"}}}';
  let stored = `{\n  "data": {\n    "type": "card",\n    "attributes": {\n      "name": "Ada"\n    }\n  }\n}`;
  let { answer, read } = await create(
    [
      { path: 'Person/ada.json', content: card },
      { path: 'person.gts', content: PERSON_GTS },
      { path: 'data.json', content: '{"a":1}' },
      { path: 'notes.md', content: '# Notes' },
    ],
    {
      lint: async (input) =>
        input.filename === 'person.gts'
          ? { output: fixedText, fixed: true, messages: [] }
          : clean(input),
      readFile: async ({ url }) => ({
        url,
        content: url.endsWith('ada.json')
          ? stored
          : url.endsWith('.gts')
            ? fixedText
            : '{"a":1}',
        contentType: 'application/json',
        version: `version-of-${url.slice(NOTES.length)}`,
      }),
    },
  );
  assert.deepEqual(read, [
    `${NOTES}Person/ada.json`,
    `${NOTES}person.gts`,
    `${NOTES}data.json`,
  ]);
  assert.deepEqual(answer.fixed, [
    {
      path: 'Person/ada.json',
      content: stored,
      etag: 'version-of-Person/ada.json',
    },
    { path: 'person.gts', content: fixedText, etag: 'version-of-person.gts' },
  ]);
  assert.equal(answer.checks, 'ok');
});

test('a .json whose read back fails is answered in fixed by its path, and the write as saved', async () => {
  let { answer } = await create(
    [
      { path: 'a.json', content: '{}' },
      { path: 'b.json', content: '{}' },
      { path: 'c.json', content: '{}' },
    ],
    {
      readFile: async ({ url }) => {
        if (url.endsWith('a.json')) {
          return { refused: 'unavailable', message: 'down' };
        }
        if (url.endsWith('b.json')) {
          throw new Error('boom');
        }
        return {
          url,
          content: '{}',
          contentType: 'application/json',
          truncated: true,
        };
      },
    },
  );
  assert.deepEqual(answer.saved, [
    { path: 'a.json' },
    { path: 'b.json' },
    { path: 'c.json' },
  ]);
  assert.deepEqual(answer.fixed, [
    { path: 'a.json' },
    { path: 'b.json' },
    { path: 'c.json' },
  ]);
  assert.equal(answer.checks, 'ok');
});

test('a read back that never answers stops within the time the call has left', async () => {
  let started = Date.now();
  let { answer } = await create([{ path: 'a.json', content: '{}' }], {
    readFile: () => new Promise(() => {}),
    deadline: started + ANSWER_MARGIN_MS + 200,
  });
  assert.ok(Date.now() - started < ANSWER_MARGIN_MS, 'answered in time');
  assert.deepEqual(answer.saved, [{ path: 'a.json' }]);
  assert.deepEqual(answer.fixed, [{ path: 'a.json' }]);
});

test("an error autofix can't repair in one file refuses the whole call, and nothing is sent", async () => {
  let { result, answer, sent } = await create(
    [
      { path: 'person.gts', content: PERSON_GTS },
      { path: 'pet.gts', content: 'export class Pet {' },
      { path: 'Person/ada.json', content: '{}' },
    ],
    {
      lint: async (input) =>
        input.filename === 'pet.gts'
          ? {
              output: input.source,
              fixed: false,
              messages: [
                {
                  ruleId: null,
                  severity: 2,
                  message: "Parsing error: '}' expected.",
                  line: 1,
                  column: 19,
                },
                {
                  ruleId: 'no-unused-vars',
                  severity: 1,
                  message: "'Pet' is defined but never used.",
                  line: 1,
                  column: 14,
                },
              ],
            }
          : clean(input),
    },
  );
  assert.equal(result.isError, true);
  assert.equal(answer.refused, 'lint-errors');
  assert.match(answer.message, /^Nothing was saved: .* in pet\.gts\.$/);
  assert.deepEqual(answer.errors, [
    {
      path: 'pet.gts',
      line: 1,
      column: 19,
      message: "Parsing error: '}' expected.",
      source: 'export class Pet {',
    },
  ]);
  assert.equal(sent.length, 0);
});

test('warnings alone refuse nothing', async () => {
  let { answer, sent } = await create(
    [{ path: 'person.gts', content: PERSON_GTS }],
    {
      lint: async (input) => ({
        output: input.source,
        fixed: false,
        messages: [
          {
            ruleId: 'x',
            severity: 1,
            message: 'a warning',
            line: 1,
            column: 1,
          },
        ],
      }),
    },
  );
  assert.equal(sent.length, 1);
  assert.equal(answer.checks, 'ok');
  assert.equal(answer.next, CHECK_NEXT.ok);
  assert.equal(answer.definitionSyntax, undefined);
});

// A lint that finds `count` uses of unsupported definition syntax, one a line.
function syntaxFindings(
  { source }: LintInput,
  count: number,
  message = 'not supported',
): LintReport {
  return {
    output: source,
    fixed: false,
    messages: Array.from({ length: count }, (_, i) => ({
      ruleId: '@cardstack/boxel/definition-syntax',
      severity: 1 as const,
      message: `${message} ${i}`,
      line: i + 1,
      column: 1,
    })),
  };
}

test('files with card definition syntax outside the supported subset are saved with the rest, and each finding names its file', async () => {
  let { answer, result, sent } = await create(
    [
      { path: 'person.gts', content: 'person one\nperson two\n' },
      { path: 'plain.gts', content: PERSON_GTS },
      { path: 'pet.gts', content: 'pet one\n' },
      { path: 'Person/ada.json', content: '{}' },
    ],
    {
      lint: async (input) =>
        syntaxFindings(
          input,
          { 'person.gts': 2, 'pet.gts': 1 }[input.filename] ?? 0,
        ),
    },
  );
  assert.equal(result.isError, undefined);
  assert.equal(sent[0]!.operations.length, 4);
  assert.equal(answer.saved.length, 4);
  assert.deepEqual(
    answer.definitionSyntax.map(({ path, line, source, message }: any) => ({
      path,
      line,
      source,
      message,
    })),
    [
      {
        path: 'person.gts',
        line: 1,
        source: 'person one',
        message: 'not supported 0',
      },
      {
        path: 'person.gts',
        line: 2,
        source: 'person two',
        message: 'not supported 1',
      },
      {
        path: 'pet.gts',
        line: 1,
        source: 'pet one',
        message: 'not supported 0',
      },
    ],
  );
  assert.equal(answer.definitionSyntaxCount, undefined);
  assert.match(answer.next, /^Saved, but lint found/);
});

for (let [what, message] of [
  ['many', 'not supported'],
  ['long', 'x'.repeat(2_000)],
]) {
  test(`${what} definition syntax findings are cut within the result limit, with every file named and the total given`, async () => {
    let paths = ['a.gts', 'b.gts', 'c.gts'];
    let { answer, report } = await create(
      paths.map((path) => ({ path, content: PERSON_GTS })),
      {
        lint: async (input) =>
          syntaxFindings(input, input.filename === 'a.gts' ? 100 : 2, message),
      },
    );
    assert.deepEqual(
      answer.saved,
      paths.map((path) => ({ path })),
    );
    let listed = answer.definitionSyntax as { path: string }[];
    assert.ok(listed.length <= MAX_SYNTAX_FINDINGS);
    assert.deepEqual([...new Set(listed.map(({ path }) => path))], paths);
    assert.equal(answer.definitionSyntaxCount, 104);
    assert.equal(answer.definitionSyntaxUnlisted, undefined);
    assert.match(answer.next, new RegExp(`${listed.length} of 104 listed`));
    assert.ok(
      Buffer.byteLength(JSON.stringify(listed), 'utf8') <=
        DEFAULT_LIMITS.resultBytes / 4,
    );
    assert.equal(report.truncated, true);
  });
}

test('a file whose only syntax finding was cut for size is still named', async () => {
  let paths = Array.from({ length: 20 }, (_, i) => `card-${i}.gts`);
  let { answer } = await create(
    paths.map((path) => ({ path, content: '漢'.repeat(300) })),
    { lint: async (input) => syntaxFindings(input, 1, 'x'.repeat(1_000)) },
  );
  let listed = answer.definitionSyntax.map(({ path }: any) => path);
  assert.ok(listed.length > 0 && listed.length < paths.length);
  assert.deepEqual([...listed, ...answer.definitionSyntaxUnlisted], paths);
  assert.equal(answer.definitionSyntaxCount, 20);
  assert.match(answer.next, /`definitionSyntaxUnlisted`/);
});

test('a cut list of syntax findings is still reported as cut beside index errors that all fit, and `next` covers both', async () => {
  let { answer, report } = await create(
    [{ path: 'person.gts', content: PERSON_GTS }],
    {
      lint: async (input) => syntaxFindings(input, 100),
      findings: [
        {
          type: 'indexing-error',
          id: `${NOTES}ada.json`,
          attributes: { url: `${NOTES}ada.json`, message: 'broken' },
        },
      ],
    },
  );
  assert.equal(answer.checks, 'errors');
  assert.equal(answer.errors.length, 1);
  assert.equal(answer.truncated, false);
  assert.equal(answer.definitionSyntaxCount, 100);
  assert.equal(report.truncated, true);
  assert.match(answer.next, /^Saved, but lint found .* at most three rounds/);
  assert.ok(answer.next.endsWith(CHECK_NEXT.errors));
});

for (let ruleId of ['lint-source/too-large', 'lint-source/out-of-memory']) {
  test(`a file lint skipped (${ruleId}) is saved and named in notLinted, beside another file's findings`, async () => {
    let lint = async (input: LintInput): Promise<LintReport> =>
      input.filename === 'big.gts'
        ? {
            ...clean(input),
            messages: [
              { ruleId, severity: 1, message: 'skipped', line: 1, column: 1 },
            ],
          }
        : syntaxFindings(input, 1);
    let big = { path: 'big.gts', content: PERSON_GTS };
    let alone = await create([big], { lint });
    assert.deepEqual(alone.answer.saved, [{ path: 'big.gts' }]);
    assert.deepEqual(alone.answer.notLinted, [
      { path: 'big.gts', message: 'skipped' },
    ]);
    assert.equal(alone.answer.definitionSyntax, undefined);
    assert.match(alone.answer.next, /^Saved, but lint skipped/);

    let both = await create([big, { path: 'pet.gts', content: PERSON_GTS }], {
      lint,
    });
    assert.equal(both.answer.notLinted.length, 1);
    assert.equal(both.answer.definitionSyntax.length, 1);
    assert.match(both.answer.next, /lint found .* lint skipped/);
  });
}

test("a file linted without the modules it imports is saved and named in importsNotChecked, beside another file's findings", async () => {
  let message = 'the modules it imports could not be read';
  let { answer } = await create(
    [
      { path: 'person.gts', content: PERSON_GTS },
      { path: 'pet.gts', content: PERSON_GTS },
    ],
    {
      lint: async (input) =>
        input.filename === 'person.gts'
          ? { ...clean(input), importsNotChecked: message }
          : syntaxFindings(input, 1),
    },
  );
  assert.deepEqual(answer.importsNotChecked, [{ path: 'person.gts', message }]);
  assert.equal(answer.notLinted, undefined);
  assert.equal(answer.definitionSyntax.length, 1);
  assert.match(answer.next, /lint found .* couldn't look up/);
});

test('a lint the realm refuses refuses the call, naming the file, and nothing is sent', async () => {
  let { answer, sent } = await create(
    [{ path: 'person.gts', content: PERSON_GTS }],
    {
      lint: async () => ({ refused: 'forbidden', message: 'you may not lint' }),
    },
  );
  assert.equal(answer.refused, 'lint-unavailable-for-access');
  assert.match(answer.message, /^person\.gts wasn't saved/);
  assert.equal(sent.length, 0);
});

test('lints that run past the deadline refuse the write, saying to wait before a retry', async () => {
  let { answer, sent } = await create(
    [
      { path: 'person.gts', content: PERSON_GTS },
      { path: 'pet.gts', content: PERSON_GTS },
      { path: 'notes.md', content: '# Notes' },
    ],
    {
      deadline: Date.now() + ANSWER_MARGIN_MS + 20,
      lint: () => new Promise(() => {}),
    },
  );
  assert.equal(answer.refused, 'lint-unavailable');
  assert.equal(
    answer.next,
    'Nothing was saved. Wait a minute, then call the tool again.',
  );
  assert.equal(sent.length, 0);
});

test("a lint that finishes after the call's deadline sends nothing", async () => {
  let deadline = Date.now() + 20;
  let { answer, sent } = await create(
    [{ path: 'person.gts', content: PERSON_GTS }],
    {
      deadline,
      lint: async (input) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return clean(input);
      },
    },
  );
  assert.equal(answer.refused, 'lint-unavailable');
  assert.equal(sent.length, 0);
});

test('a blank code file is written without a lint, which would refuse it', async () => {
  let { answer, linted, sent } = await create([
    { path: 'empty.ts', content: '  \n' },
  ]);
  assert.equal(linted.length, 0);
  assert.equal(sent.length, 1);
  assert.deepEqual(answer.saved, [{ path: 'empty.ts' }]);
});

test('a path that holds a file is refused with what to use instead, and not checked', async () => {
  let { result, answer } = await create(
    [{ path: 'Person/ada.json', content: '{}' }],
    {
      atomicWrite: async () => ({
        refused: 'already-exists',
        message: 'Person/ada.json already exists',
      }),
    },
  );
  assert.equal(result.isError, true);
  assert.deepEqual(answer, {
    refused: 'already-exists',
    message: 'Person/ada.json already exists',
    next: EXISTING_PATH_NEXT,
  });
});

test('refuses a call it would not send before linting anything', async () => {
  let gts = { path: 'person.gts', content: PERSON_GTS };
  let tooMany = Array.from({ length: MAX_CREATED_FILES + 1 }, (_, i) => ({
    path: `f${i}.gts`,
    content: PERSON_GTS,
  }));
  for (let [files, workspace, pattern] of [
    [tooMany, NOTES, /from 1 to 20 files/],
    [[], NOTES, /from 1 to 20 files/],
    [[gts, gts], NOTES, /"person\.gts" is named more than once/],
    [[{ path: 'a.md' }], NOTES, /`\{ path, content \}`/],
    [[gts], 'notes', /must be the URL of a workspace/],
  ] as const) {
    let { answer, linted, sent } = await create(files, { workspace });
    assert.equal(answer.refused, 'invalid-input');
    assert.match(answer.message, pattern);
    assert.equal(linted.length, 0);
    assert.equal(sent.length, 0);
  }
});

test('refuses a path or a size the write core would refuse before linting anything', async () => {
  for (let [file, limits, pattern] of [
    [
      { path: '../other/evil.gts', content: PERSON_GTS },
      DEFAULT_LIMITS,
      /`\.` or `\.\.` segment/,
    ],
    [
      { path: '.git/hooks/x.js', content: 'x;' },
      DEFAULT_LIMITS,
      /not a file the connector writes/,
    ],
    [
      { path: 'big.gts', content: PERSON_GTS },
      {
        ...DEFAULT_LIMITS,
        writeBytes: { ...DEFAULT_LIMITS.writeBytes, file: 10 },
      },
      /over the workspace's limit/,
    ],
  ] as const) {
    let { answer, linted, sent } = await create([file], { limits });
    assert.equal(answer.refused, 'invalid-input');
    assert.match(answer.message, pattern);
    assert.equal(linted.length, 0, `${file.path} not linted`);
    assert.equal(sent.length, 0);
  }
});

test("answers only the changed files' paths when their contents don't fit the size limit", async () => {
  let big = 'x'.repeat(4_000);
  let { answer } = await create([{ path: 'big.ts', content: 'a' }], {
    lint: async () => ({ output: big, fixed: true, messages: [] }),
    limits: { ...DEFAULT_LIMITS, resultBytes: 2_000 },
  });
  assert.deepEqual(answer.saved, [{ path: 'big.ts' }]);
  assert.deepEqual(answer.fixed, [{ path: 'big.ts' }]);
  assert.ok((answer.next as string).endsWith(FIXED_UNSHOWN_NEXT));
});

test('keeps the texts that fit the size limit, and lists the rest by path', async () => {
  let files = Array.from({ length: 4 }, (_, i) => ({
    path: `Card/${i}.json`,
    content: '{}',
  }));
  let { answer } = await create(files, {
    readFile: async ({ url }) => ({
      url,
      content: 'x'.repeat(700),
      contentType: 'application/json',
      version: 'v1',
    }),
    limits: { ...DEFAULT_LIMITS, resultBytes: 2_000 },
  });
  let shown = answer.fixed.filter((file: any) => 'content' in file);
  assert.ok(shown.length > 0 && shown.length < 4, JSON.stringify(answer));
  assert.deepEqual(
    answer.fixed,
    files.map(({ path }, i) =>
      i < shown.length
        ? { path, content: 'x'.repeat(700), etag: 'v1' }
        : { path },
    ),
  );
  assert.equal(answer.fixedCount, undefined);
  assert.ok((answer.next as string).endsWith(FIXED_UNSHOWN_NEXT));
});

test('cuts the changed paths to the size limit rather than lose a saved write', async () => {
  let files = Array.from({ length: 20 }, (_, i) => ({
    path: `${'deeply/nested/'.repeat(6)}file-${String(i).padStart(2, '0')}.ts`,
    content: 'a',
  }));
  let { result, answer, report } = await create(files, {
    lint: async () => ({ output: 'b', fixed: true, messages: [] }),
    limits: { ...DEFAULT_LIMITS, resultBytes: 2_000 },
  });
  assert.ok(
    Buffer.byteLength(JSON.stringify(result.structuredContent)) <= 2_000,
  );
  assert.equal(typeof answer.writeId, 'string');
  assert.equal(answer.savedCount, 20);
  assert.equal(answer.fixedCount, 20);
  assert.ok(answer.fixed.length > 0 && answer.fixed.length < 20);
  assert.deepEqual(
    answer.fixed,
    files.slice(0, answer.fixed.length).map(({ path }) => ({ path })),
  );
  assert.equal(report.truncated, true);
});
