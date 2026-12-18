// `checkWrites` and `boxel_check` with a fake `RealmAccess` that reports on
// one write as the realm does (`meta.write`): each check and what it tells the
// model next, the budget, refusals, and the tool's answer over several writes.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCallReport, McpCaller } from '../src/types.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  realmAccessWith,
  type IndexingErrorsInput,
  type JsonApiDocument,
  type JsonApiResource,
  type RealmAccess,
  type RealmRefusal,
} from '../src/realm-access.ts';
import {
  CHECK_NEXT,
  CHECK_NEXT_MANY,
  MAX_WRITE_WAIT_MS,
  WAIT_MARGIN_MS,
  checkWrites,
  type WriteCheck,
} from '../src/write-check.ts';
import {
  CHECK_BUDGET_MS,
  CHECK_TOOL_NAME,
  checkTool,
} from '../src/tools/check.ts';
import { MCP_TOOLS } from '../src/tools.ts';
import { inMemoryWriteLog, type WriteLog } from '../src/write-log.ts';

const READER: McpCaller = { scopes: ['boxel:read'] };
const NOTES = 'https://boxel.example/u/notes/';
const PLANS = 'https://boxel.example/u/plans/';

function finding(url: string, type = 'indexing-error'): JsonApiResource {
  return { type, id: url, attributes: { url, message: `${url} is broken` } };
}

function reportOn(
  touchedBy: string,
  outcome: string,
  extra: { data?: JsonApiResource[]; failure?: string } = {},
): JsonApiDocument {
  return {
    data: extra.data ?? [],
    meta: {
      transientRenderRetriesExhausted: 0,
      write: {
        touchedBy,
        outcome,
        ...(extra.failure ? { failure: extra.failure } : {}),
      },
    },
  };
}

type Answer = JsonApiDocument | RealmRefusal | Promise<never>;

// A realm that answers each write by its id, and remembers what it was asked.
function realm(
  answers: Record<string, Answer>,
  asked: IndexingErrorsInput[] = [],
): RealmAccess {
  return realmAccessWith({
    async indexingErrors(input) {
      asked.push(input);
      let answer = answers[input.touchedBy ?? ''];
      if (!answer) {
        throw new Error(`no answer for ${input.touchedBy}`);
      }
      return answer;
    },
  });
}

const NEVER = () => new Promise<never>(() => {});

async function check(
  answers: Record<string, Answer>,
  writeIds: string[],
  budgetMs = CHECK_BUDGET_MS,
  asked: IndexingErrorsInput[] = [],
): Promise<WriteCheck> {
  let result = await checkWrites(
    realm(answers, asked),
    READER,
    { workspace: NOTES, writeIds },
    { budgetMs },
  );
  assert.ok(!('refused' in result), 'the check is answered');
  return result as WriteCheck;
}

test('asks the workspace about each write by its id, waiting within the budget', async () => {
  let asked: IndexingErrorsInput[] = [];
  let result = await check(
    { w1: reportOn('w1', 'clean'), w2: reportOn('w2', 'clean') },
    ['w1', 'w2'],
    CHECK_BUDGET_MS,
    asked,
  );
  assert.deepEqual(
    asked.map(({ realm, touchedBy }) => ({ realm, touchedBy })),
    [
      { realm: NOTES, touchedBy: 'w1' },
      { realm: NOTES, touchedBy: 'w2' },
    ],
  );
  for (let { waitMs } of asked) {
    assert.ok(
      waitMs !== undefined && waitMs <= CHECK_BUDGET_MS - WAIT_MARGIN_MS,
    );
    assert.ok(waitMs > CHECK_BUDGET_MS - WAIT_MARGIN_MS - 1000);
  }
  assert.deepEqual(result, {
    indexed: true,
    checks: 'ok',
    next: CHECK_NEXT.ok,
    writes: [
      { writeId: 'w1', checks: 'ok' },
      { writeId: 'w2', checks: 'ok' },
    ],
  });
});

test('never asks the realm to wait past its cap, or less than not at all', async () => {
  let asked: IndexingErrorsInput[] = [];
  await check({ w1: reportOn('w1', 'clean') }, ['w1'], 120_000, asked);
  await check({ w1: reportOn('w1', 'clean') }, ['w1'], 10, asked);
  assert.deepEqual(
    asked.map(({ waitMs }) => waitMs),
    [MAX_WRITE_WAIT_MS, 0],
  );
});

test('lists the findings on what the writes indexed, dependents included, once each', async () => {
  let card = finding(`${NOTES}Person/1.json`);
  let stale = finding(
    `${NOTES}Person/2.json`,
    'transient-render-retries-exhausted',
  );
  let result = await check(
    {
      w1: reportOn('w1', 'errors', { data: [card, stale] }),
      w2: reportOn('w2', 'errors', { data: [card] }),
    },
    ['w1', 'w2'],
  );
  assert.equal(result.checks, 'errors');
  assert.equal(result.indexed, true);
  assert.equal(result.next, CHECK_NEXT.errors);
  assert.deepEqual(result.errors, [card, stale]);
});

test('a write not indexed within the wait is pending', async () => {
  let result = await check({ w1: reportOn('w1', 'pending') }, ['w1']);
  assert.deepEqual(result, {
    indexed: false,
    checks: 'pending',
    next: CHECK_NEXT.pending,
    writes: [{ writeId: 'w1', checks: 'pending' }],
  });
});

test('a write whose indexing has not started is pending, and says the content may be unchanged', async () => {
  let result = await check({ w1: reportOn('w1', 'no-index-pass') }, ['w1']);
  assert.equal(result.checks, 'pending');
  assert.equal(result.next, CHECK_NEXT['not-started']);
  let mixed = await check(
    { w1: reportOn('w1', 'no-index-pass'), w2: reportOn('w2', 'pending') },
    ['w1', 'w2'],
  );
  assert.equal(
    mixed.next,
    CHECK_NEXT_MANY.pending,
    'a write still indexing is waited for as any other',
  );
  let both = await check(
    {
      w1: reportOn('w1', 'no-index-pass'),
      w2: reportOn('w2', 'no-index-pass'),
    },
    ['w1', 'w2'],
  );
  assert.equal(both.next, CHECK_NEXT_MANY['not-started']);
  assert.deepEqual(both.writes, [
    { writeId: 'w1', checks: 'pending', cause: 'not-started' },
    { writeId: 'w2', checks: 'pending', cause: 'not-started' },
  ]);
});

test('a workspace whose indexing failed says why, and outranks every other check', async () => {
  let result = await check(
    {
      w1: reportOn('w1', 'errors', { data: [finding(`${NOTES}a.gts`)] }),
      w2: reportOn('w2', 'index-failed', { failure: 'the job was rejected' }),
    },
    ['w1', 'w2'],
  );
  assert.equal(result.checks, 'index-failed');
  assert.equal(result.next, CHECK_NEXT['index-failed']);
  assert.deepEqual(result.writes, [
    { writeId: 'w1', checks: 'errors' },
    { writeId: 'w2', checks: 'index-failed', failure: 'the job was rejected' },
  ]);
});

test("a caller the realm won't show indexing errors to can't check, and is told to read back", async () => {
  let result = await check(
    { w1: { refused: 'forbidden', message: 'not yours to read' } },
    ['w1'],
  );
  assert.equal(result.checks, 'unavailable');
  assert.equal(result.next, CHECK_NEXT.unavailable);
});

test("a realm that doesn't report on one write can't check it", async () => {
  let result = await check({ w1: { data: [finding(`${NOTES}a.gts`)] } }, [
    'w1',
  ]);
  assert.equal(result.checks, 'unavailable');
  assert.equal(result.next, CHECK_NEXT['not-reported']);
  assert.equal(
    result.errors,
    undefined,
    "the workspace's other findings are not the write's",
  );
});

test("any other refusal is the check's answer", async () => {
  let refusal: RealmRefusal = {
    refused: 'archived',
    message: 'the workspace is archived',
  };
  let result = await checkWrites(
    realm({ w1: reportOn('w1', 'clean'), w2: refusal }),
    READER,
    { workspace: NOTES, writeIds: ['w1', 'w2'] },
    { budgetMs: CHECK_BUDGET_MS },
  );
  assert.deepEqual(result, refusal);
});

test('stops waiting for a realm that answers after the budget, and says pending', async () => {
  let started = Date.now();
  let result = await check(
    { w1: reportOn('w1', 'clean'), w2: NEVER() },
    ['w1', 'w2'],
    50,
  );
  assert.ok(Date.now() - started < 1000);
  assert.equal(result.checks, 'pending');
  assert.equal(result.next, CHECK_NEXT_MANY.pending);
  assert.deepEqual(result.writes, [
    { writeId: 'w1', checks: 'ok' },
    { writeId: 'w2', checks: 'pending' },
  ]);
});

test('stops waiting once the signal aborts', async () => {
  let controller = new AbortController();
  let checked = checkWrites(
    realm({ w1: NEVER() }),
    READER,
    { workspace: NOTES, writeIds: ['w1'] },
    { budgetMs: CHECK_BUDGET_MS, signal: controller.signal },
  );
  controller.abort();
  let result = (await checked) as WriteCheck;
  assert.equal(result.checks, 'pending');
});

// --- boxel_check -----------------------------------------------------------

function writesOf(entries: Record<string, string>): WriteLog {
  let writes = inMemoryWriteLog({ connectionOf: () => 'connection' });
  for (let [writeId, workspace] of Object.entries(entries)) {
    writes.record(READER, writeId, { workspace });
  }
  return writes;
}

async function callTool(
  args: Record<string, unknown>,
  realmAccess: RealmAccess,
  writes: WriteLog,
  report: McpCallReport = {},
  resultBytes = DEFAULT_LIMITS.resultBytes,
) {
  return await checkTool.call(args, READER, report, {
    realmAccess,
    writes,
    limits: { ...DEFAULT_LIMITS, resultBytes },
  });
}

test('is served, needing boxel:read, read-only and honestly annotated', () => {
  assert.ok(MCP_TOOLS.includes(checkTool));
  assert.equal(checkTool.scope, 'boxel:read');
  let { definition } = checkTool;
  assert.equal(definition.name, CHECK_TOOL_NAME);
  assert.deepEqual(definition.annotations, {
    title: 'Check writes',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(definition.inputSchema.required, ['writeIds']);
  assert.match(definition.description ?? '', /pending/);
});

test('checks the writes to each workspace there, and answers the worst with every write in order', async () => {
  let asked: IndexingErrorsInput[] = [];
  let report: McpCallReport = {};
  let broken = finding(`${PLANS}Person/1.json`);
  let result = await callTool(
    { writeIds: ['w1', 'w2', 'w3'] },
    realm(
      {
        w1: reportOn('w1', 'clean'),
        w2: reportOn('w2', 'errors', { data: [broken] }),
        w3: reportOn('w3', 'clean'),
      },
      asked,
    ),
    writesOf({ w1: NOTES, w2: PLANS, w3: NOTES }),
    report,
  );
  assert.deepEqual(
    asked.map(({ realm, touchedBy }) => [touchedBy, realm]).sort(),
    [
      ['w1', NOTES],
      ['w2', PLANS],
      ['w3', NOTES],
    ],
  );
  let answer = {
    indexed: true,
    checks: 'errors',
    next: CHECK_NEXT.errors,
    writes: [
      { writeId: 'w1', checks: 'ok' },
      { writeId: 'w2', checks: 'errors' },
      { writeId: 'w3', checks: 'ok' },
    ],
    errors: [broken],
    truncated: false,
  };
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, answer);
  assert.deepEqual(result.content, [
    { type: 'text', text: JSON.stringify(answer) },
  ]);
  assert.deepEqual(report, { truncated: false });
});

test('words pending for several writes', async () => {
  let result = await callTool(
    { writeIds: ['w1', 'w2'] },
    realm({ w1: reportOn('w1', 'pending'), w2: reportOn('w2', 'clean') }),
    writesOf({ w1: NOTES, w2: NOTES }),
  );
  assert.equal(
    result.structuredContent?.next,
    "Saved. Call `boxel_check` with these writeIds; don't write again.",
  );
});

test('cuts a list of errors over the size limit short, and marks it truncated', async () => {
  let errors = [finding(`${NOTES}a.gts`), finding(`${NOTES}b.gts`)];
  let report: McpCallReport = {};
  let whole = await callTool(
    { writeIds: ['w1'] },
    realm({ w1: reportOn('w1', 'errors', { data: errors }) }),
    writesOf({ w1: NOTES }),
  );
  let first = {
    ...whole.structuredContent,
    errors: [errors[0]],
    truncated: true,
  };
  let result = await callTool(
    { writeIds: ['w1'] },
    realm({ w1: reportOn('w1', 'errors', { data: errors }) }),
    writesOf({ w1: NOTES }),
    report,
    Buffer.byteLength(JSON.stringify(first), 'utf8'),
  );
  assert.deepEqual(result.structuredContent, first);
  assert.deepEqual(report, { truncated: true });
});

test("refuses a writeId this connection didn't make, naming it", async () => {
  let report: McpCallReport = {};
  let result = await callTool(
    { writeIds: ['w1', 'w9'] },
    realm({ w1: reportOn('w1', 'clean') }),
    writesOf({ w1: NOTES }),
    report,
  );
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.refused, 'not-found');
  assert.match(String(result.structuredContent?.message), /^w9 isn't a write/);
  assert.equal(report.refused, 'not-found');
});

test('refuses arguments it does not take', async () => {
  for (let args of [
    {},
    { writeIds: [] },
    { writeIds: ['w1', ''] },
    { writeIds: Array.from({ length: 21 }, (_, n) => `w${n}`) },
    { writeIds: ['w1'], deep: 'yes' },
    { writeIds: ['w1'], paths: ['a.gts'] },
  ]) {
    let report: McpCallReport = {};
    let result = await callTool(
      args,
      realm({ w1: reportOn('w1', 'clean') }),
      writesOf({ w1: NOTES }),
      report,
    );
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(report.refused, 'invalid-input', JSON.stringify(args));
  }
});

test('answers a deep check as not available, and checks as usual', async () => {
  let result = await callTool(
    { writeIds: ['w1'], deep: true },
    realm({ w1: reportOn('w1', 'clean') }),
    writesOf({ w1: NOTES }),
  );
  assert.equal(result.structuredContent?.checks, 'ok');
  assert.equal(result.structuredContent?.deep, 'unavailable');
});

test("passes a workspace's refusal on as an error result", async () => {
  let report: McpCallReport = {};
  let refusal: RealmRefusal = {
    refused: 'authentication-required',
    message: 'sign in again',
  };
  let result = await callTool(
    { writeIds: ['w1'] },
    realm({ w1: refusal }),
    writesOf({ w1: NOTES }),
    report,
  );
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, refusal);
  assert.equal(report.refused, 'authentication-required');
});

test('a call past the time limit is answered pending, not as a failure', () => {
  let result = checkTool.timedOut!({});
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    indexed: false,
    checks: 'pending',
    next: "Saved. Call `boxel_check` again with the same writeIds; don't write again.",
  });
});
