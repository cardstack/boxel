// `boxel_edit_file` with a fake `RealmAccess` holding a workspace's files:
// edits applied in order, all or none; the version it edits from, checked on
// the read and again just before the write; the lint step's refusals and its
// autofix; and a retry of a saved edit.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { NO_DOCS } from '../src/docs.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { lintStep, MAX_LINT_ERRORS } from '../src/lint-step.ts';
import {
  realmAccessWith,
  type JsonApiResource,
  type LintInput,
  type LintReport,
  type Outcome,
  type RealmAccess,
  type WriteSourceInput,
} from '../src/realm-access.ts';
import { EDIT_FILE_TOOL_NAME, editFileTool } from '../src/tools/edit-file.ts';
import { MCP_TOOLS } from '../src/tools.ts';
import type { McpCallReport, McpCaller } from '../src/types.ts';
import { RETRY_NEXT } from '../src/write-core.ts';

const WRITER: McpCaller = { scopes: ['boxel:read', 'boxel:write'] };
const NOTES = 'https://boxel.example/u/notes/';

function versionOf(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

// A workspace's files by path, each read with the hash of its content as its
// version, as the realm reports one; a name with no extension is read as the
// `.gts` file it names, as the realm resolves it. A write naming a version
// the file is no longer at is refused, as the realm refuses it. `beforeWrite`
// runs before each write, so a test can change a file after the tool read it.
function workspace(
  files: Record<string, string>,
  {
    lint = async ({ source }) => ({
      output: source,
      fixed: false,
      messages: [],
    }),
    beforeWrite = () => {},
    findings = [],
  }: {
    lint?: (input: LintInput) => Promise<Outcome<LintReport>>;
    beforeWrite?: (files: Record<string, string>) => void;
    findings?: JsonApiResource[];
  } = {},
) {
  let writes: WriteSourceInput[] = [];
  let lints: LintInput[] = [];
  let realmAccess: RealmAccess = realmAccessWith({
    async readFile({ url, maxBytes }) {
      let path = url.slice(NOTES.length);
      if (files[path] === undefined && files[`${path}.gts`] !== undefined) {
        path = `${path}.gts`;
        url = `${NOTES}${path}`;
      }
      let content = files[path];
      if (content === undefined) {
        return { refused: 'not-found', message: `no file at ${url}` };
      }
      let read = {
        url,
        content,
        contentType: 'text/plain',
        version: versionOf(content),
      };
      // Cut at `maxBytes`, as the realm cuts a read (these files are ASCII).
      return maxBytes !== undefined && content.length > maxBytes
        ? {
            ...read,
            content: content.slice(0, maxBytes),
            truncated: true as const,
          }
        : read;
    },
    async lint(input) {
      lints.push(input);
      return await lint(input);
    },
    async writeSource(input) {
      beforeWrite(files);
      let current = files[input.url.slice(NOTES.length)];
      if (
        input.ifMatch !== undefined &&
        (current === undefined || versionOf(current) !== input.ifMatch)
      ) {
        return { refused: 'version-conflict', message: 'stale If-Match' };
      }
      writes.push(input);
      files[input.url.slice(NOTES.length)] = input.content;
      return { url: input.url, version: versionOf(input.content) };
    },
    async indexingErrors({ touchedBy }) {
      return {
        data: findings,
        meta: {
          writes: [touchedBy ?? []].flat().map((id) => ({
            touchedBy: id,
            outcome: findings.length ? 'errors' : 'clean',
          })),
        },
      };
    },
  });
  return { files, writes, lints, realmAccess };
}

async function edit(
  args: Record<string, unknown>,
  realmAccess: RealmAccess,
  report: McpCallReport = {},
  deadline = Date.now() + DEFAULT_LIMITS.callTimeoutMs,
) {
  let result = await editFileTool.call(
    { workspace: NOTES, ...args },
    WRITER,
    report,
    {
      realmAccess,
      docs: NO_DOCS,
      deadline,
      limits: DEFAULT_LIMITS,
    },
  );
  return {
    result,
    answer: result.structuredContent as Record<string, any>,
    report,
  };
}

const NOTE = 'Ada wrote the first program.\nShe wrote it for the engine.\n';

test('is served, needing boxel:write, with honest annotations', () => {
  assert.ok(MCP_TOOLS.includes(editFileTool));
  assert.equal(editFileTool.scope, 'boxel:write');
  let { definition } = editFileTool;
  assert.equal(definition.name, EDIT_FILE_TOOL_NAME);
  assert.equal(definition.annotations?.readOnlyHint, false);
  assert.equal(definition.annotations?.destructiveHint, true);
  assert.equal(definition.annotations?.idempotentHint, true);
  assert.match(definition.description ?? '', /one call/);
  assert.match(definition.description ?? '', /Safe to retry/);
});

test('applies the edits in order, each to the text the one before left, and saves once with the new etag', async () => {
  let notes = workspace({ 'notes.md': NOTE });
  let { answer, result } = await edit(
    {
      path: 'notes.md',
      etag: versionOf(NOTE),
      edits: [
        { oldText: 'the first program', newText: 'the first program ($&)' },
        // Only there after the edit before it.
        { oldText: 'program ($&)', newText: 'algorithm' },
      ],
    },
    notes.realmAccess,
  );
  let expected =
    'Ada wrote the first algorithm.\nShe wrote it for the engine.\n';
  assert.equal(result.isError, undefined);
  assert.equal(notes.files['notes.md'], expected);
  assert.equal(notes.writes.length, 1);
  assert.equal(notes.writes[0].ifMatch, versionOf(NOTE));
  assert.equal(notes.writes[0].writeId, answer.writeId);
  assert.deepEqual(answer.saved, [
    { path: 'notes.md', etag: versionOf(expected) },
  ]);
  assert.equal(answer.checks, 'ok');
  // Not a module, so not linted.
  assert.equal(notes.lints.length, 0);
});

test('an oldText that appears twice refuses the whole call, and nothing is saved', async () => {
  let notes = workspace({ 'notes.md': NOTE });
  let { answer, result, report } = await edit(
    {
      path: 'notes.md',
      etag: versionOf(NOTE),
      edits: [
        { oldText: 'Ada', newText: 'Ada Lovelace' },
        { oldText: 'wrote', newText: 'composed' },
      ],
    },
    notes.realmAccess,
  );
  assert.equal(result.isError, true);
  assert.equal(answer.refused, 'invalid-input');
  assert.match(answer.message, /edits\[1\]\.oldText appears 2 times/);
  assert.equal(report.writeId, undefined);
  assert.equal(notes.writes.length, 0);
  assert.equal(notes.files['notes.md'], NOTE);
});

test('an oldText that is not there is refused', async () => {
  let notes = workspace({ 'notes.md': NOTE });
  let { answer } = await edit(
    {
      path: 'notes.md',
      etag: versionOf(NOTE),
      edits: [{ oldText: 'Charles', newText: 'Babbage' }],
    },
    notes.realmAccess,
  );
  assert.equal(answer.refused, 'invalid-input');
  assert.match(answer.message, /edits\[0\]\.oldText is not in the file/);
  assert.equal(notes.writes.length, 0);
});

test('a stale etag is refused version-conflict before anything is linted or saved', async () => {
  let notes = workspace({ 'person.gts': 'export const a = 1;\n' });
  let { answer } = await edit(
    {
      path: 'person.gts',
      etag: versionOf('export const a = 0;\n'),
      edits: [{ oldText: '1', newText: '2' }],
    },
    notes.realmAccess,
  );
  assert.equal(answer.refused, 'version-conflict');
  assert.equal(answer.next, RETRY_NEXT['version-conflict']);
  assert.equal(notes.lints.length, 0);
  assert.equal(notes.writes.length, 0);
});

test('a file that changes between the read and the save is refused version-conflict by the realm, and not overwritten', async () => {
  let theirs = 'Someone else saved this.\n';
  let notes = workspace(
    { 'notes.md': NOTE },
    {
      beforeWrite: (files) => {
        files['notes.md'] = theirs;
      },
    },
  );
  let { answer } = await edit(
    {
      path: 'notes.md',
      etag: versionOf(NOTE),
      edits: [{ oldText: 'Ada', newText: 'Lovelace' }],
    },
    notes.realmAccess,
  );
  assert.equal(answer.refused, 'version-conflict');
  assert.equal(answer.next, RETRY_NEXT['version-conflict']);
  assert.equal(notes.writes.length, 0);
  assert.equal(notes.files['notes.md'], theirs);
});

test('a retry of a saved edit is refused version-conflict, telling the model it may have landed (W5)', async () => {
  let notes = workspace({ 'notes.md': NOTE });
  let args = {
    path: 'notes.md',
    etag: versionOf(NOTE),
    edits: [{ oldText: 'Ada', newText: 'Lovelace' }],
  };
  let first = await edit(args, notes.realmAccess);
  assert.equal(first.result.isError, undefined);
  let retry = await edit(args, notes.realmAccess);
  assert.equal(retry.answer.refused, 'version-conflict');
  assert.equal(retry.answer.next, RETRY_NEXT['version-conflict']);
  assert.equal(notes.writes.length, 1);
  assert.equal(notes.files['notes.md'], NOTE.replace('Ada', 'Lovelace'));
});

test("a module's lint error autofix can't fix refuses the write with its line, message and the line's text as autofix left it", async () => {
  let source = 'export const a = 1;\n';
  let notes = workspace(
    { 'person.gts': source },
    {
      // Autofix added a line above the error, so its line number is not the
      // model's: the quoted text is how the model finds it.
      lint: async ({ source }) => ({
        output: `import b from './b';\n${source}`,
        fixed: false,
        messages: [
          {
            ruleId: 'no-undef',
            severity: 2,
            message: "'b' is not defined.",
            line: 2,
            column: 18,
          },
          {
            ruleId: 'prefer-const',
            severity: 1,
            message: 'a warning',
            line: 1,
            column: 1,
          },
        ],
      }),
    },
  );
  let { answer, result, report } = await edit(
    {
      path: 'person.gts',
      etag: versionOf(source),
      edits: [{ oldText: '1', newText: 'b' }],
    },
    notes.realmAccess,
  );
  assert.equal(result.isError, true);
  assert.equal(answer.refused, 'lint-errors');
  assert.equal(report.refused, 'lint-errors');
  assert.deepEqual(answer.errors, [
    {
      path: 'person.gts',
      line: 2,
      column: 18,
      message: "'b' is not defined.",
      rule: 'no-undef',
      source: 'export const a = b;',
    },
  ]);
  assert.equal(notes.lints[0].filename, 'person.gts');
  assert.equal(notes.lints[0].source, 'export const a = b;\n');
  assert.equal(notes.writes.length, 0);
  assert.equal(notes.files['person.gts'], source);
});

test('a lint with more errors than a refusal names lists the first of them, within the result limit, and counts them all', async () => {
  let source = 'export const a = 1;\n';
  let notes = workspace(
    { 'person.gts': source },
    {
      lint: async ({ source }) => ({
        output: source,
        fixed: false,
        messages: Array.from({ length: 500 }, (_, i) => ({
          ruleId: 'no-unused-vars',
          severity: 2 as const,
          message: `'unused${i}' is defined but never used.`,
          line: 1,
          column: 1,
        })),
      }),
    },
  );
  let { answer, result } = await edit(
    {
      path: 'person.gts',
      etag: versionOf(source),
      edits: [{ oldText: '1', newText: '2' }],
    },
    notes.realmAccess,
  );
  assert.equal(answer.refused, 'lint-errors');
  assert.equal(answer.errors.length, MAX_LINT_ERRORS);
  assert.match(answer.message, /500 errors/);
  assert.ok(
    Buffer.byteLength(JSON.stringify(result.structuredContent), 'utf8') <=
      DEFAULT_LIMITS.resultBytes,
  );
  assert.equal(notes.writes.length, 0);
});

test('an edit that leaves a .json file that parsed unparseable is refused, with nothing saved', async () => {
  let card = '{"data":{"attributes":{"name":"Ada"}}}';
  let notes = workspace({ 'Person/ada.json': card });
  let { answer } = await edit(
    {
      path: 'Person/ada.json',
      etag: versionOf(card),
      edits: [{ oldText: '"Ada"}}}', newText: '"Ada"}}' }],
    },
    notes.realmAccess,
  );
  assert.equal(answer.refused, 'invalid-input');
  assert.match(answer.message, /invalid JSON/);
  assert.equal(notes.writes.length, 0);
  assert.equal(notes.files['Person/ada.json'], card);
});

test('a .json file that was already unparseable can be edited in steps', async () => {
  let broken = '{"data":{"attributes":{"name":"Ada",}}';
  let notes = workspace({ 'Person/ada.json': broken });
  let { result } = await edit(
    {
      path: 'Person/ada.json',
      etag: versionOf(broken),
      edits: [{ oldText: '"Ada",', newText: '"Ada"' }],
    },
    notes.realmAccess,
  );
  assert.equal(result.isError, undefined);
  assert.equal(
    notes.files['Person/ada.json'],
    '{"data":{"attributes":{"name":"Ada"}}',
  );
});

for (let [severity, named, effect] of [
  [1, 'warning', /still work/],
  [2, 'error', /may not index/],
] as const) {
  test(`a card definition outside the supported syntax is saved, and a lint ${named} about it is answered with its line as saved`, async () => {
    let source = 'export const a = 1;\n';
    let notes = workspace(
      { 'person.gts': source },
      {
        // Autofix added a line above, so the finding is on a line of the
        // saved text and not of the text the edit left.
        lint: async ({ source }) => ({
          output: `import b from './b';\n${source}`,
          fixed: true,
          messages: [
            {
              ruleId: 'some-other-rule',
              severity: 1,
              message: 'a warning of another rule',
              line: 1,
              column: 1,
            },
            {
              ruleId: '@cardstack/boxel/definition-syntax',
              severity,
              message: '`computeVia` must be a BXL formula',
              line: 2,
              column: 14,
            },
          ],
        }),
      },
    );
    let { answer, result } = await edit(
      {
        path: 'person.gts',
        etag: versionOf(source),
        edits: [{ oldText: '1', newText: '2' }],
      },
      notes.realmAccess,
    );
    let saved = "import b from './b';\nexport const a = 2;\n";
    assert.equal(result.isError, undefined);
    assert.equal(notes.files['person.gts'], saved);
    assert.deepEqual(answer.saved, [
      { path: 'person.gts', etag: versionOf(saved) },
    ]);
    assert.equal(answer.checks, 'ok');
    assert.deepEqual(answer.lintFixed, { content: saved });
    assert.deepEqual(answer.definitionSyntax, [
      {
        path: 'person.gts',
        line: 2,
        column: 14,
        severity: named,
        message: '`computeVia` must be a BXL formula',
        rule: '@cardstack/boxel/definition-syntax',
        source: 'export const a = 2;',
      },
    ]);
    assert.equal(answer.definitionSyntaxCount, undefined);
    assert.match(answer.next, /^Saved, but lint found/);
    assert.match(answer.next, effect);
  });
}

test('text autofix changed is the text saved, and comes back as lintFixed', async () => {
  let source = 'export const a = 1;\n';
  let fixedText = 'export const a = 2;\n';
  let notes = workspace(
    { 'person.gts': source },
    {
      lint: async () => ({ output: fixedText, fixed: true, messages: [] }),
    },
  );
  let { answer } = await edit(
    {
      path: 'person.gts',
      etag: versionOf(source),
      edits: [{ oldText: '1', newText: '2 ' }],
    },
    notes.realmAccess,
  );
  assert.equal(notes.files['person.gts'], fixedText);
  assert.deepEqual(answer.lintFixed, { content: fixedText });
  assert.deepEqual(answer.saved, [
    { path: 'person.gts', etag: versionOf(fixedText) },
  ]);
});

test('when indexing findings already fill the result, autofix is reported in it by cutting them further, keeping what was saved', async () => {
  let source = 'export const a = 1;\n';
  // Longer than the findings leave room for, so only the short form fits.
  let fixedText = `export const a = 2;\n// ${'y'.repeat(3000)}\n`;
  let findingsOf = (length: number): JsonApiResource[] =>
    ['small', 'large'].map((name, i) => ({
      type: 'indexing-error',
      id: `${NOTES}${name}.json`,
      attributes: {
        url: `${NOTES}${name}.json`,
        message: 'x'.repeat(i === 0 ? 10 : length),
      },
    }));
  let editWith = async (findings: JsonApiResource[], fixed: boolean) => {
    let notes = workspace(
      { 'person.gts': source },
      {
        lint: async ({ source: text }) => ({
          output: fixed ? fixedText : text,
          fixed,
          messages: [],
        }),
        findings,
      },
    );
    return {
      notes,
      ...(await edit(
        {
          path: 'person.gts',
          etag: versionOf(source),
          edits: [{ oldText: '1', newText: '2' }],
        },
        notes.realmAccess,
      )),
    };
  };
  let bytesOf = (value: unknown) =>
    Buffer.byteLength(JSON.stringify(value), 'utf8');
  // The large finding sized so the answer without autofix is 5 bytes under
  // the limit: too full for the note that autofix changed the text.
  let measured = await editWith(findingsOf(1), false);
  let length = 1 + DEFAULT_LIMITS.resultBytes - bytesOf(measured.answer) - 5;
  let full = await editWith(findingsOf(length), false);
  assert.equal(bytesOf(full.answer), DEFAULT_LIMITS.resultBytes - 5);
  assert.equal(full.answer.errors.length, 2);

  let { answer, report, notes } = await editWith(findingsOf(length), true);
  assert.ok(bytesOf(answer) <= DEFAULT_LIMITS.resultBytes);
  assert.equal(notes.files['person.gts'], fixedText);
  assert.deepEqual(answer.saved, [
    { path: 'person.gts', etag: versionOf(fixedText) },
  ]);
  assert.equal(typeof answer.writeId, 'string');
  assert.equal(answer.lintFixed, true);
  assert.match(answer.next, /Autofix changed your text/);
  assert.deepEqual(
    answer.errors.map((error: JsonApiResource) => error.id),
    [`${NOTES}small.json`],
  );
  assert.equal(answer.truncated, true);
  assert.equal(report.truncated, true);
});

test('a caller the realm will not lint for is refused lint-unavailable-for-access, with nothing saved', async () => {
  let source = 'export const a = 1;\n';
  let notes = workspace(
    { 'person.gts': source },
    {
      lint: async () => ({ refused: 'forbidden', message: 'no' }),
    },
  );
  let { answer } = await edit(
    {
      path: 'person.gts',
      etag: versionOf(source),
      edits: [{ oldText: '1', newText: '2' }],
    },
    notes.realmAccess,
  );
  assert.equal(answer.refused, 'lint-unavailable-for-access');
  assert.match(answer.next, /direct member/);
  assert.equal(notes.writes.length, 0);
});

test('a lint past its deadline is lint-unavailable', async () => {
  let realmAccess = realmAccessWith({
    lint: () => new Promise<never>(() => {}),
  });
  let answer = await lintStep(
    { realmAccess },
    WRITER,
    { workspace: NOTES, path: 'person.gts', content: 'export const a = 1;\n' },
    10,
  );
  assert.ok('refused' in answer);
  assert.equal(answer.refused, 'lint-unavailable');
  assert.match(answer.message, /didn't finish in time/);
});

test('a path no write names is refused before anything is read', async () => {
  let notes = workspace({});
  let read = false;
  let realmAccess = realmAccessWith({
    async readFile() {
      read = true;
      return { refused: 'not-found', message: 'no' };
    },
  });
  for (let path of ['.git/config', '_atomic', '../other/notes.md']) {
    let { answer } = await edit(
      { path, etag: 'v', edits: [{ oldText: 'a', newText: 'b' }] },
      realmAccess,
    );
    assert.equal(answer.refused, 'invalid-input', path);
  }
  assert.equal(read, false);
  assert.equal(notes.writes.length, 0);
});

test('a name the realm resolves to another file is refused, naming that file, and nothing is written', async () => {
  let source = 'export const a = 1;\n';
  let notes = workspace({ 'person.gts': source });
  let { answer } = await edit(
    {
      path: 'person',
      etag: versionOf(source),
      edits: [{ oldText: '1', newText: '2' }],
    },
    notes.realmAccess,
  );
  assert.equal(answer.refused, 'invalid-input');
  assert.match(answer.next, /"person\.gts"/);
  assert.equal(notes.writes.length, 0);
  assert.deepEqual(Object.keys(notes.files), ['person.gts']);
});

test('a file far longer than a result holds is edited whole, past the end of the first page', async () => {
  let middle = 'x'.repeat(DEFAULT_LIMITS.resultBytes * 3);
  let long = `// first\n${middle}\nexport const last = 1;\n`;
  let notes = workspace({ 'long.md': long });
  let { answer } = await edit(
    {
      path: 'long.md',
      etag: versionOf(long),
      edits: [
        { oldText: 'last = 1', newText: 'last = 2' },
        { oldText: '// first\n', newText: '// the first line\n' },
      ],
    },
    notes.realmAccess,
  );
  assert.equal(answer.refused, undefined, JSON.stringify(answer));
  assert.equal(
    notes.files['long.md'],
    `// the first line\n${middle}\nexport const last = 2;\n`,
    'both ends are edited, and nothing between them is lost',
  );
});

test('a file longer than the tool can read whole is refused, and nothing is written', async () => {
  let huge = 'a'.repeat(DEFAULT_LIMITS.writeBytes.file + 1);
  let notes = workspace({ 'huge.md': huge });
  let { answer } = await edit(
    {
      path: 'huge.md',
      etag: versionOf(huge),
      edits: [{ oldText: 'aa', newText: 'b' }],
    },
    notes.realmAccess,
  );
  assert.equal(answer.refused, 'invalid-input');
  assert.match(answer.message, /longer than this tool can read whole/);
  assert.equal(notes.writes.length, 0);
});

test('a call already answered as timed out by the time it would save writes nothing', async () => {
  let notes = workspace({ 'notes.md': NOTE });
  let report: McpCallReport = {};
  let { answer } = await edit(
    {
      path: 'notes.md',
      etag: versionOf(NOTE),
      edits: [{ oldText: 'Ada', newText: 'Lovelace' }],
    },
    notes.realmAccess,
    report,
    Date.now() - 1,
  );
  assert.equal(answer.refused, 'unavailable');
  assert.match(answer.next, /Nothing was written/);
  assert.equal(notes.writes.length, 0);
  assert.equal(notes.files['notes.md'], NOTE);
});

test('a lint the realm rate-limited is passed on with when to try again', async () => {
  let realmAccess = realmAccessWith({
    lint: async () => ({
      refused: 'rate-limited',
      message: 'slow down',
      retryAfterSeconds: 7,
    }),
  });
  let answer = await lintStep({ realmAccess }, WRITER, {
    workspace: NOTES,
    path: 'person.gts',
    content: 'export const a = 1;\n',
  });
  assert.ok('refused' in answer);
  assert.equal(answer.refused, 'rate-limited');
  assert.equal('retryAfterSeconds' in answer && answer.retryAfterSeconds, 7);
});
