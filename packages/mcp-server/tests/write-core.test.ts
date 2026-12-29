// The write core (`saveThenCheck`) with a fake `RealmAccess`: the writeId it
// sends and checks by, each check with what it tells the model, the budgets,
// a refused check, the realm's refusals of the save (those a retry causes
// included), paths and sizes refused before anything is sent, and a call
// whose time limit passes while it saves.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { createMcpHandler } from '../src/handler.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { NO_DOCS } from '../src/docs.ts';
import {
  realmAccessWith,
  type IndexingErrorsInput,
  type JsonApiDocument,
  type JsonApiResource,
  type Outcome,
  type RealmRefusal,
} from '../src/realm-access.ts';
import type {
  Limits,
  McpCallReport,
  McpCaller,
  McpTool,
  ToolContext,
} from '../src/types.ts';
import { CHECK_NEXT, WAIT_MARGIN_MS } from '../src/write-check.ts';
import {
  RETRY_NEXT,
  UNCHECKABLE_NEXT,
  UNKNOWN_NEXT,
  WRITE_CHECK_BUDGET_MS,
  saveThenCheck,
  writeTimedOut,
  type SavedFile,
  type WriteFile,
  type WriteKind,
} from '../src/write-core.ts';

const WRITER: McpCaller = { scopes: ['boxel:read', 'boxel:write'] };
const NOTES = 'https://boxel.example/u/notes/';

// What the realm reports on writes asked about together: one outcome for
// each id `touchedBy` names.
function reportOn(
  touchedBy: string | string[] | undefined,
  outcome: string,
  data: JsonApiResource[] = [],
): JsonApiDocument {
  return {
    data,
    meta: {
      writes: [touchedBy ?? []]
        .flat()
        .map((id) => ({ touchedBy: id, outcome })),
    },
  };
}

type CheckAnswer = (input: IndexingErrorsInput) => Outcome<JsonApiDocument>;

interface Saved {
  writeId: string;
  urls: readonly string[];
}

// One write through the core: the realm answers the check with `check`, and
// the save with `save`, recording what each was sent.
async function write({
  files = [{ path: 'Person/ada.json', bytes: 100 }],
  kind = 'card',
  check = (input) => reportOn(input.touchedBy, 'clean'),
  save = async (_writeId, urls) => urls.map((url) => ({ path: url })),
  limits = DEFAULT_LIMITS,
  workspace = NOTES,
  deadline = Date.now() + limits.callTimeoutMs,
}: {
  files?: WriteFile[];
  kind?: WriteKind;
  check?: CheckAnswer;
  save?: (
    writeId: string,
    urls: readonly string[],
  ) => Promise<Outcome<SavedFile[]>>;
  limits?: Limits;
  workspace?: string;
  deadline?: number;
} = {}) {
  let asked: IndexingErrorsInput[] = [];
  let saved: Saved[] = [];
  let report: McpCallReport = {};
  let context: ToolContext = {
    realmAccess: realmAccessWith({
      async indexingErrors(input) {
        asked.push(input);
        return check(input);
      },
    }),
    limits,
    docs: NO_DOCS,
    deadline,
  };
  let result = await saveThenCheck(context, WRITER, report, {
    workspace,
    kind,
    files,
    save: (writeId, urls) => {
      saved.push({ writeId, urls });
      return save(writeId, urls);
    },
  });
  return {
    result,
    answer: result.structuredContent as Record<string, any>,
    asked,
    saved,
    report,
  };
}

test('mints a writeId, saves with it, and checks the write by it in the workspace', async () => {
  let { result, answer, asked, saved, report } = await write({
    save: async () => [{ path: 'Person/ada.json', contentVersion: 'v2' }],
  });
  assert.equal(saved.length, 1);
  let { writeId, urls } = saved[0];
  assert.match(writeId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(urls, [`${NOTES}Person/ada.json`]);
  assert.deepEqual(
    asked.map(({ realm, touchedBy }) => ({ realm, touchedBy })),
    [{ realm: NOTES, touchedBy: [writeId] }],
  );
  assert.equal(report.writeId, writeId);
  assert.equal(result.isError, undefined);
  assert.deepEqual(answer, {
    saved: [{ path: 'Person/ada.json', contentVersion: 'v2' }],
    indexed: true,
    checks: 'ok',
    writeId,
    next: 'Saved and checked.',
  });
  assert.deepEqual(
    JSON.parse((result.content[0] as { text: string }).text),
    answer,
  );
});

test('reports for the record how many files it sent, that they saved, and how the check went within its budget', async () => {
  let { report } = await write({
    files: [
      { path: 'Person/ada.json', bytes: 100 },
      { path: 'Person/bob.json', bytes: 100 },
    ],
  });
  assert.deepEqual(report.write, {
    files: 2,
    saved: 'saved',
    checkBudgetMs: WRITE_CHECK_BUDGET_MS.card,
    indexWaitMs: report.write?.indexWaitMs,
    checks: 'ok',
    budgetRanOut: false,
  });
  assert.ok(report.write!.indexWaitMs! >= 0);
});

test('reports that the budget ran out when the check is still pending at its end, with the time it waited', async () => {
  // A budget of 300 ms: the call's 2.3 s, less the 2 s kept to answer. The
  // realm answers after a second.
  let { report, answer } = await write({
    limits: { ...DEFAULT_LIMITS, callTimeoutMs: 2_300 },
    check: ((input: IndexingErrorsInput) =>
      new Promise((resolve) =>
        setTimeout(() => resolve(reportOn(input.touchedBy, 'clean')), 1_000),
      )) as unknown as CheckAnswer,
  });
  assert.equal(answer.checks, 'pending');
  let { checkBudgetMs, indexWaitMs, ...rest } = report.write!;
  assert.deepEqual(rest, {
    files: 1,
    saved: 'saved',
    checks: 'pending',
    budgetRanOut: true,
  });
  assert.ok(checkBudgetMs! > 200 && checkBudgetMs! <= 300, `${checkBudgetMs}`);
  assert.ok(
    indexWaitMs! >= checkBudgetMs! - 5 && indexWaitMs! < 900,
    `waited ${indexWaitMs} of ${checkBudgetMs}`,
  );
});

test("a write whose indexing hasn't started is pending, but its budget didn't run out", async () => {
  let { report } = await write({
    check: (input) => reportOn(input.touchedBy, 'no-index-pass'),
  });
  assert.equal(report.write?.checks, 'pending');
  assert.equal(report.write?.cause, 'not-started');
  assert.equal(report.write?.budgetRanOut, false);
});

test("reports a refused save as refused and unchecked, and a save whose outcome isn't known as unknown", async () => {
  let conflict = await write({
    save: async () => ({ refused: 'version-conflict', message: 'stale' }),
  });
  assert.deepEqual(conflict.report.write, { files: 1, saved: 'refused' });
  assert.equal(conflict.report.refused, 'version-conflict');
  let unavailable = await write({
    save: async () => ({ refused: 'unavailable', message: 'dropped' }),
  });
  assert.deepEqual(unavailable.report.write, { files: 1, saved: 'unknown' });
  let threw = await write({
    save: async () => {
      throw new Error('the connection dropped');
    },
  });
  assert.deepEqual(threw.report.write, { files: 1, saved: 'unknown' });
  let nothingWritten = await write({
    save: async () =>
      ({
        nothingWritten: { refused: 'invalid-input', message: 'not a file' },
      }) as never,
  });
  assert.deepEqual(nothingWritten.report.write, {
    files: 1,
    saved: 'refused',
  });
});

test('a check that failed is recorded as such, not as pending on its budget', async () => {
  let { report, answer } = await write({
    check: () => {
      throw new Error('the check broke');
    },
  });
  assert.equal(answer.checks, 'pending');
  assert.equal(report.write?.checks, 'pending');
  assert.equal(report.write?.cause, 'check-failed');
  assert.equal(report.write?.budgetRanOut, false);
});

test('each write gets a writeId of its own', async () => {
  let first = await write();
  let second = await write();
  assert.notEqual(first.saved[0].writeId, second.saved[0].writeId);
});

test('names each file by its URL in the workspace, escaped as the realm reads a path, in the order given', async () => {
  let { saved } = await write({
    workspace: 'https://boxel.example/u/notes',
    kind: 'source',
    files: [
      { path: 'b.gts', bytes: 1 },
      { path: 'Notes/a b?c#d.md', bytes: 1 },
      { path: 'x:y.md', bytes: 1 },
    ],
  });
  assert.deepEqual(saved[0].urls, [
    `${NOTES}b.gts`,
    `${NOTES}Notes/a%20b%3Fc%23d.md`,
    `${NOTES}x:y.md`,
  ]);
});

test('answers each check with what the model does next, the findings last', async () => {
  let finding: JsonApiResource = {
    type: 'indexing-error',
    id: `${NOTES}person.gts`,
    attributes: { url: `${NOTES}person.gts`, message: 'broken' },
  };
  let cases: [string, string, Record<string, unknown>][] = [
    [
      'errors',
      'errors',
      {
        indexed: true,
        next: CHECK_NEXT.errors,
        errors: [finding],
        truncated: false,
      },
    ],
    ['pending', 'pending', { indexed: false, next: CHECK_NEXT.pending }],
    [
      'no-index-pass',
      'pending',
      { indexed: false, next: CHECK_NEXT['not-started'] },
    ],
    [
      'index-failed',
      'index-failed',
      { indexed: false, next: CHECK_NEXT['index-failed'] },
    ],
    [
      'incomplete',
      'incomplete',
      { indexed: false, next: CHECK_NEXT.incomplete },
    ],
    [
      'something new',
      'unavailable',
      {
        indexed: false,
        next: CHECK_NEXT.unavailable,
      },
    ],
  ];
  for (let [outcome, checks, rest] of cases) {
    let { answer, saved } = await write({
      check: (input) =>
        reportOn(
          input.touchedBy,
          outcome,
          outcome === 'errors' ? [finding] : [],
        ),
    });
    assert.deepEqual(
      answer,
      {
        saved: [{ path: `${NOTES}Person/ada.json` }],
        checks,
        writeId: saved[0].writeId,
        ...rest,
      },
      outcome,
    );
    if (outcome === 'errors') {
      // Cut to the size limit, the list is cut at the end of the answer.
      assert.deepEqual(Object.keys(answer).slice(-2), ['errors', 'truncated']);
    }
  }
});

test('waits for indexing within the budget for what it saved: card data 10 s, source files 40 s', async (t) => {
  // The check asks the realm to wait for what is left of the budget by the
  // clock, so the whole budget is left only while the clock stands still.
  t.mock.timers.enable({ apis: ['Date'] });
  for (let kind of ['card', 'source'] as const) {
    let { asked } = await write({ kind });
    assert.equal(
      asked[0].waitMs,
      WRITE_CHECK_BUDGET_MS[kind] - WAIT_MARGIN_MS,
      kind,
    );
  }
  assert.deepEqual(WRITE_CHECK_BUDGET_MS, { card: 10_000, source: 40_000 });
});

test("cuts the check's budget to what is left of the call's time limit after a slow save", async () => {
  let { asked } = await write({
    kind: 'source',
    limits: { ...DEFAULT_LIMITS, callTimeoutMs: 10_000 },
    save: async (_writeId, urls) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return urls.map((url) => ({ path: url }));
    },
  });
  // 10 s, less the 0.5 s save, the 2 s kept to answer and the check's own
  // 1 s margin: well under the source budget's 39 s. A timer may fire a
  // millisecond early by the clock, so the bound leaves room for it, and
  // stays well below the 7 s the check would get had the save taken no time.
  let waitMs = asked[0].waitMs!;
  assert.ok(waitMs < 6_600 && waitMs > 6_000, `waitMs ${waitMs}`);
});

test("cuts the check's budget to what is left before the call's deadline, which the tool's own work before the write has used", async () => {
  let { asked } = await write({
    kind: 'source',
    deadline: Date.now() + 8_000,
  });
  // 8 s, less the 2 s kept to answer and the check's own 1 s margin.
  let waitMs = asked[0].waitMs!;
  assert.ok(waitMs <= 5_000 && waitMs > 4_500, `waitMs ${waitMs}`);
});

test('a write of more files than its answer can list still answers with its writeId and what to do next', async () => {
  let files = Array.from({ length: 2_000 }, (_, index) => ({
    path: `Person/someone-with-a-long-name-${index}.json`,
    bytes: 100,
  }));
  let { result, answer, report } = await write({
    files,
    save: async (_writeId, urls) =>
      urls.map((url, index) => ({ path: files[index].path, etag: url })),
  });
  assert.equal(result.isError, undefined);
  assert.ok(
    Buffer.byteLength(JSON.stringify(answer)) <= DEFAULT_LIMITS.resultBytes,
  );
  assert.match(answer.writeId, /^[0-9a-f-]{36}$/);
  assert.equal(answer.checks, 'ok');
  assert.equal(typeof answer.next, 'string');
  assert.equal(answer.savedCount, 2_000);
  assert.ok(answer.saved.length > 0 && answer.saved.length < 2_000);
  assert.deepEqual(answer.saved[0], {
    path: files[0].path,
    etag: `${NOTES}${files[0].path}`,
  });
  assert.equal(report.truncated, true);

  let few = await write();
  assert.equal(few.answer.savedCount, undefined);
});

test('a check the caller may not make still reports the write as saved', async () => {
  for (let [refused, checks, next] of [
    ['forbidden', 'unavailable', UNCHECKABLE_NEXT],
    ['ceiling-exceeded', 'unavailable', UNCHECKABLE_NEXT],
    ['rate-limited', 'pending', CHECK_NEXT.pending],
    ['unavailable', 'pending', CHECK_NEXT.pending],
  ] as const) {
    let { result, answer, saved } = await write({
      check: () => ({ refused, message: 'no' }),
    });
    assert.equal(result.isError, undefined, refused);
    assert.deepEqual(
      answer,
      {
        saved: [{ path: `${NOTES}Person/ada.json` }],
        indexed: false,
        checks,
        writeId: saved[0].writeId,
        next,
      },
      refused,
    );
  }
});

test('a check that throws still reports the write as saved, to be checked later', async () => {
  let { result, answer, saved } = await write({
    check: () => {
      throw new Error('the index could not be read');
    },
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(answer, {
    saved: [{ path: `${NOTES}Person/ada.json` }],
    indexed: false,
    checks: 'pending',
    writeId: saved[0].writeId,
    next: CHECK_NEXT.pending,
  });
});

test('a save the realm refused is answered as its refusal, never as saved, and not checked', async () => {
  let { result, answer, asked, report } = await write({
    save: async () => ({ refused: 'forbidden', message: 'you may not write' }),
  });
  assert.equal(result.isError, true);
  assert.deepEqual(answer, {
    refused: 'forbidden',
    message: 'you may not write',
  });
  assert.equal(asked.length, 0);
  assert.equal(report.refused, 'forbidden');
});

test('a refusal a retry causes tells the model the earlier attempt may have landed', async () => {
  // An existing path, as `/_operations`, `/_atomic` `add` and workspace
  // creation each answer it once `RealmAccess` names it, and a stale version.
  let refusals: RealmRefusal[] = [
    {
      refused: 'already-exists',
      message: `Resource ${NOTES}Person/ada.json already exists`,
    },
    {
      refused: 'already-exists',
      message: `realm '${NOTES}' already exists on this server`,
    },
    { refused: 'version-conflict', message: 'the card has moved on' },
  ];
  for (let refusal of refusals) {
    let { result, answer } = await write({ save: async () => refusal });
    assert.equal(result.isError, true);
    assert.deepEqual(answer, {
      ...refusal,
      next: RETRY_NEXT[refusal.refused],
    });
    assert.ok(!('saved' in answer), 'claims no save');
  }
  assert.equal(
    RETRY_NEXT['already-exists'],
    "If you were retrying, your earlier attempt saved this. Read it; don't write it again.",
  );
  assert.equal(
    RETRY_NEXT['version-conflict'],
    'Re-read; if you were retrying, your earlier attempt may have landed.',
  );
});

test('a save the access could not complete may have landed, so the model is told to read first', async () => {
  let { result, answer } = await write({
    save: async () => ({
      refused: 'unavailable',
      message: 'The file could not be written.',
    }),
  });
  assert.equal(result.isError, true);
  assert.deepEqual(answer, {
    refused: 'unavailable',
    message: 'The file could not be written.',
    next: UNKNOWN_NEXT,
  });

  // An access that also says when to call again (an overloaded realm) still
  // has the model read first.
  let overloaded = await write({
    save: async () => ({
      refused: 'unavailable',
      message: 'The realm is busy.',
      next: 'Wait 3 seconds, then call this tool again.',
    }),
  });
  assert.equal(
    overloaded.answer.next,
    `${UNKNOWN_NEXT} Wait 3 seconds, then call this tool again.`,
  );
});

test('a refusal that says what to do next keeps its own next', async () => {
  let { answer } = await write({
    save: async () => ({
      refused: 'rate-limited',
      message: 'slow down',
      next: 'Wait 3 seconds, then call this tool again.',
      retryAfterSeconds: 3,
    }),
  });
  assert.deepEqual(answer, {
    refused: 'rate-limited',
    message: 'slow down',
    next: 'Wait 3 seconds, then call this tool again.',
    retryAfterSeconds: 3,
  });
});

test("a save that threw may have landed, so it is answered saved: 'unknown', never as failed", async () => {
  let { result, answer, saved, asked } = await write({
    save: async () => {
      throw new Error('the connection dropped');
    },
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(answer, {
    saved: 'unknown',
    writeId: saved[0].writeId,
    next: UNKNOWN_NEXT,
  });
  assert.equal(asked.length, 0);
});

test("a call whose time limit passes while it saves answers saved: 'unknown' with its writeId, and the save still completes", async () => {
  let finishSave: () => void = () => {};
  let saveFinished = false;
  let sentWriteId: string | undefined;
  let tool: McpTool = {
    scope: 'boxel:write',
    definition: {
      name: 'test_write',
      description: 'A test write.',
      inputSchema: { type: 'object' },
    },
    call: (_args, caller, report, context) =>
      saveThenCheck(context, caller, report, {
        workspace: NOTES,
        kind: 'card',
        files: [{ path: 'Person/ada.json', bytes: 10 }],
        save: async (writeId, urls) => {
          sentWriteId = writeId;
          await new Promise<void>((resolve) => (finishSave = resolve));
          saveFinished = true;
          return urls.map((url) => ({ path: url }));
        },
      }),
    timedOut: writeTimedOut,
  };
  let handler = createMcpHandler({
    realmAccess: realmAccessWith({
      async indexingErrors(input) {
        return reportOn(input.touchedBy, 'clean');
      },
    }),
    outcomes: {},
    limits: { ...DEFAULT_LIMITS, callTimeoutMs: 30 },
    telemetry: { toolCall() {}, toolThrew() {} },
    docs: NO_DOCS,
    tools: [tool],
  });
  let response = await handler(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'test_write', arguments: {} },
      }),
    }),
    WRITER,
  );
  assert.ok(response instanceof Response);
  let result = ((await response.json()) as { result: CallToolResult }).result;
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    saved: 'unknown',
    writeId: sentWriteId,
    next: 'Read the target before retrying; the write may have landed.',
  });
  assert.equal(saveFinished, false, 'answered while the save ran');
  finishSave();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(saveFinished, true, 'the save was not stopped');
});

test('a call that ran out of time before its write was sent says nothing was written', async () => {
  let result = writeTimedOut({});
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, {
    refused: 'unavailable',
    message: 'The call ran out of time before anything was written.',
    next: 'Nothing was written; call the tool again.',
  });
});

test('a write whose call has passed its deadline before the save starts is not sent, as its timed-out answer said', async () => {
  let { result, answer, saved, report } = await write({
    deadline: Date.now() - 1,
  });
  assert.equal(result.isError, true);
  assert.equal(answer.refused, 'unavailable');
  assert.match(answer.next, /Nothing was written/);
  assert.equal(saved.length, 0);
  assert.equal(report.writeId, undefined);
});

test('refuses a path no write names before anything is sent', async () => {
  for (let path of [
    '',
    'https://boxel.example/u/notes/a.json',
    '/Person/ada.json',
    'Person/',
    'Person//ada.json',
    '../other/a.json',
    'Person/../../other/a.json',
    './a.json',
    '_atomic',
    '_search',
    '_drafts/note.md',
    // Read the way the realm reads it, this names `_atomic`.
    'Person/%2E%2E/_atomic',
    '.history/a.json',
    'Person/.git/config',
    // Read the way the realm reads a path, these name `..` or `.history`.
    '%2E%2E/other/a.json',
    '%252E%252E/other/a.json',
    '%2Ehistory/a.json',
    '%252Ehistory/a.json',
    'Person\\..\\..\\other.json',
    '.his\ttory/a.json',
    // Read the way the realm reads a path, this names the folder `Person/`.
    'Person\\',
  ]) {
    let { result, answer, saved, report } = await write({
      files: [
        { path: 'Person/ok.json', bytes: 1 },
        { path, bytes: 1 },
      ],
    });
    assert.equal(result.isError, true, JSON.stringify(path));
    assert.equal(answer.refused, 'invalid-input', JSON.stringify(path));
    assert.equal(typeof answer.next, 'string');
    assert.equal(saved.length, 0, `${JSON.stringify(path)} was not sent`);
    assert.equal(report.writeId, undefined, 'no write was made');
  }
});

test('refuses a workspace URL inside `.history/` or `.git/` before anything is sent', async () => {
  for (let workspace of [`${NOTES}.git/`, `${NOTES}.history/Person/`]) {
    let { answer, saved } = await write({
      workspace,
      kind: 'source',
      files: [{ path: 'HEAD', bytes: 1 }],
    });
    assert.equal(answer.refused, 'invalid-input', workspace);
    assert.equal(saved.length, 0, `${workspace} was not sent`);
  }
});

test('writes a file whose name starts with `_` below the first segment', async () => {
  for (let path of ['styles/_variables.scss', 'notes/_drafts/a.md']) {
    let { saved } = await write({
      kind: 'source',
      files: [{ path, bytes: 1 }],
    });
    assert.deepEqual(saved[0]?.urls, [`${NOTES}${path}`], path);
  }
});

test('refuses a workspace that is not a URL', async () => {
  for (let workspace of ['notes', 'ftp://boxel.example/u/notes/']) {
    let { answer, saved } = await write({ workspace });
    assert.equal(answer.refused, 'invalid-input', workspace);
    assert.equal(saved.length, 0);
  }
});

test("refuses a file over the realm's size limit for its kind before it is sent, and sends one at the limit", async () => {
  let { card, file, video } = DEFAULT_LIMITS.writeBytes;
  let cases: [WriteKind, string, number, boolean][] = [
    ['card', 'Person/ada.json', card, true],
    ['card', 'Person/ada.json', card + 1, false],
    ['source', 'person.gts', file, true],
    ['source', 'person.gts', file + 1, false],
    // A card's limit is the card's, whatever the file is called; a video's is
    // its own, a floor over a file's.
    ['card', 'Person/ada.mp4', card + 1, false],
    ['source', 'clips/intro.MP4', file + 1, true],
    ['source', 'clips/intro.mp4', video + 1, false],
    ['source', 'sounds/a.mp3', 20 * 1024 * 1024 + 1, false],
    ['source', 'sounds/a.mp3', 20 * 1024 * 1024, true],
    // A file with no extension is a file to the realm; one with an extension
    // the connector doesn't know may be audio or video to the realm, so only
    // the largest limit is applied.
    ['source', 'LICENSE', file + 1, false],
    ['source', 'clips/intro.3gp', file + 1, true],
    ['source', 'clips/intro.3gp', video, true],
    ['source', 'clips/intro.3gp', video + 1, false],
  ];
  for (let [kind, path, bytes, sent] of cases) {
    let { answer, saved } = await write({ kind, files: [{ path, bytes }] });
    assert.equal(saved.length === 1, sent, `${kind} ${path} ${bytes}`);
    if (!sent) {
      assert.equal(answer.refused, 'invalid-input');
      assert.match(answer.next, /smaller than/);
    }
  }
});

test("holds a file to the limits it is configured with, as the realm's own", async () => {
  let limits: Limits = {
    ...DEFAULT_LIMITS,
    writeBytes: { ...DEFAULT_LIMITS.writeBytes, card: 1024 * 1024 },
  };
  let { saved } = await write({
    limits,
    files: [{ path: 'Person/ada.json', bytes: 600 * 1024 }],
  });
  assert.equal(saved.length, 1);
});
