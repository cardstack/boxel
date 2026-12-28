// `checkWrites` and `boxel_check` with a fake `RealmAccess` that reports on
// a list of writes as the realm does (`meta.writes`, and each finding once in
// `data`): each check and what it tells the model next, the budget, refusals,
// and the tool's answer over several writes.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCallReport, McpCaller } from '../src/types.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { NO_DOCS } from '../src/docs.ts';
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
  CHECK_NEXT_ALL_WITHHELD,
  CHECK_NEXT_MANY,
  CHECK_NEXT_PARTIAL,
  DEEP_NEXT_ERRORS,
  DEEP_NEXT_UNAVAILABLE,
  MAX_DEEP_MODULES,
  CHECK_NEXT_WITHHELD,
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

const READER: McpCaller = { scopes: ['boxel:read'] };
const NOTES = 'https://boxel.example/u/notes/';

function finding(url: string, type = 'indexing-error'): JsonApiResource {
  return { type, id: url, attributes: { url, message: `${url} is broken` } };
}

// What the fake realm says about one write: its report, and the findings on
// what its indexing rewrote.
interface Written {
  outcome: string;
  data?: JsonApiResource[];
  failure?: string;
  complete?: false;
  indexedURLs?: string[];
  withheld?: number;
}

function reportOn(
  outcome: string,
  extra: Omit<Written, 'outcome'> = {},
): Written {
  return { outcome, ...extra };
}

// A realm's whole answer to the check's one call: the writes it reports on
// by id, a document as it stands, a refusal, or no answer.
type Answer =
  | Record<string, Written>
  | JsonApiDocument
  | RealmRefusal
  | Promise<never>;

// A realm that answers the writes it is asked about together, as the realm
// does: one report per write it knows in `meta.writes`, and each finding on
// what they rewrote once in `data`. It remembers what it was asked.
function realm(answer: Answer, asked: IndexingErrorsInput[] = []): RealmAccess {
  return realmAccessWith({
    async indexingErrors(input) {
      asked.push(input);
      if (
        answer instanceof Promise ||
        'refused' in answer ||
        'data' in answer
      ) {
        return answer as JsonApiDocument | RealmRefusal;
      }
      let writes = answer as Record<string, Written>;
      let ids = Array.isArray(input.touchedBy) ? input.touchedBy : [];
      let data = new Map<string, JsonApiResource>();
      for (let id of ids) {
        for (let found of writes[id]?.data ?? []) {
          data.set(`${found.type} ${found.id}`, found);
        }
      }
      return {
        data: [...data.values()],
        meta: {
          transientRenderRetriesExhausted: 0,
          writes: ids
            .filter((id) => writes[id])
            .map((id) => {
              let { data: _data, ...report } = writes[id];
              return { touchedBy: id, ...report };
            }),
        },
      };
    },
  });
}

const NEVER = () => new Promise<never>(() => {});

async function check(
  answer: Answer,
  writeIds: string[],
  budgetMs = CHECK_BUDGET_MS,
  asked: IndexingErrorsInput[] = [],
): Promise<WriteCheck> {
  let result = await checkWrites(
    realm(answer, asked),
    READER,
    { workspace: NOTES, writeIds },
    { budgetMs },
  );
  assert.ok(!('refused' in result), 'the check is answered');
  return result as WriteCheck;
}

test('asks the workspace about every write in one call, waiting within the budget', async () => {
  let asked: IndexingErrorsInput[] = [];
  let result = await check(
    { w1: reportOn('clean'), w2: reportOn('clean') },
    ['w1', 'w2'],
    CHECK_BUDGET_MS,
    asked,
  );
  assert.deepEqual(
    asked.map(({ realm, touchedBy }) => ({ realm, touchedBy })),
    [{ realm: NOTES, touchedBy: ['w1', 'w2'] }],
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
  await check({ w1: reportOn('clean') }, ['w1'], 120_000, asked);
  await check({ w1: reportOn('clean') }, ['w1'], 10, asked);
  assert.deepEqual(
    asked.map(({ waitMs }) => waitMs),
    [MAX_WRITE_WAIT_MS, 0],
  );
});

test("lists the realm's findings on what the writes indexed, dependents included", async () => {
  let card = finding(`${NOTES}Person/1.json`);
  let stale = finding(
    `${NOTES}Person/2.json`,
    'transient-render-retries-exhausted',
  );
  let result = await check(
    {
      w1: reportOn('errors', { data: [card, stale] }),
      w2: reportOn('errors', { data: [card] }),
    },
    ['w1', 'w2'],
  );
  assert.equal(result.checks, 'errors');
  assert.equal(result.indexed, true);
  assert.equal(result.next, CHECK_NEXT.errors);
  assert.deepEqual(result.errors, [card, stale]);
});

test('a write not indexed within the wait is pending', async () => {
  let result = await check({ w1: reportOn('pending') }, ['w1']);
  assert.deepEqual(result, {
    indexed: false,
    checks: 'pending',
    next: CHECK_NEXT.pending,
    writes: [{ writeId: 'w1', checks: 'pending' }],
  });
});

test('a write whose indexing has not started is pending, and says the content may be unchanged', async () => {
  let result = await check({ w1: reportOn('no-index-pass') }, ['w1']);
  assert.equal(result.checks, 'pending');
  assert.equal(result.next, CHECK_NEXT['not-started']);
  let mixed = await check(
    { w1: reportOn('no-index-pass'), w2: reportOn('pending') },
    ['w1', 'w2'],
  );
  assert.equal(
    mixed.next,
    CHECK_NEXT_MANY.pending,
    'a write still indexing is waited for as any other',
  );
  let both = await check(
    {
      w1: reportOn('no-index-pass'),
      w2: reportOn('no-index-pass'),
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
      w1: reportOn('errors', { data: [finding(`${NOTES}a.gts`)] }),
      w2: reportOn('index-failed', { failure: 'the job was rejected' }),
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

test("a realm that doesn't report on a write can't check it", async () => {
  let result = await check(
    { data: [finding(`${NOTES}a.gts`)], meta: {} } as JsonApiDocument,
    ['w1'],
  );
  assert.equal(result.checks, 'unavailable');
  assert.equal(result.next, CHECK_NEXT.unavailable);
  assert.equal(
    result.errors,
    undefined,
    "the workspace's other findings are not the write's",
  );
});

test('a write whose indexing went past what one check follows, with no errors in that part, is incomplete', async () => {
  let result = await check({ w1: reportOn('incomplete') }, ['w1']);
  assert.deepEqual(result, {
    indexed: false,
    checks: 'incomplete',
    next: CHECK_NEXT.incomplete,
    writes: [{ writeId: 'w1', checks: 'incomplete' }],
  });
  let several = await check(
    { w1: reportOn('incomplete'), w2: reportOn('clean') },
    ['w1', 'w2'],
  );
  assert.equal(several.checks, 'incomplete', 'it outranks clean');
  assert.equal(several.next, CHECK_NEXT_MANY.incomplete);
  let unreported = await check({ w1: reportOn('incomplete') }, ['w1', 'w2']);
  assert.equal(
    unreported.checks,
    'unavailable',
    'a write the workspace reports nothing on outranks it',
  );
});

test('errors found in the part one check follows are listed, and say more may follow', async () => {
  let card = finding(`${NOTES}Person/1.json`);
  let result = await check(
    { w1: reportOn('errors', { data: [card], complete: false }) },
    ['w1'],
  );
  assert.deepEqual(result, {
    indexed: false,
    checks: 'errors',
    errors: [card],
    next: CHECK_NEXT.errors + CHECK_NEXT_PARTIAL,
    writes: [{ writeId: 'w1', checks: 'errors', complete: false }],
  });
  let followed = await check(
    {
      w1: reportOn('errors', { data: [card] }),
      w2: reportOn('incomplete'),
    },
    ['w1', 'w2'],
  );
  assert.equal(followed.checks, 'errors', 'errors outrank incomplete');
  assert.equal(
    followed.next,
    CHECK_NEXT_MANY.errors,
    'only a write with errors in a partial report says more may follow',
  );
});

test("a refusal is the check's answer, a caller who can't read the workspace's errors included", async () => {
  for (let refusal of [
    { refused: 'archived', message: 'the workspace is archived' },
    { refused: 'forbidden', message: 'not yours to read' },
  ] as RealmRefusal[]) {
    let result = await checkWrites(
      realm(refusal),
      READER,
      { workspace: NOTES, writeIds: ['w1', 'w2'] },
      { budgetMs: CHECK_BUDGET_MS },
    );
    assert.deepEqual(result, refusal);
  }
});

test('stops waiting for a realm that answers after the budget, and says pending', async () => {
  let started = Date.now();
  let result = await check(NEVER(), ['w1', 'w2'], 50);
  assert.ok(Date.now() - started < 1000);
  assert.equal(result.checks, 'pending');
  assert.equal(result.next, CHECK_NEXT_MANY.pending);
  assert.deepEqual(result.writes, [
    { writeId: 'w1', checks: 'pending' },
    { writeId: 'w2', checks: 'pending' },
  ]);
});

test('one call answers each write by its own report, whatever order the realm lists them in', async () => {
  let broken = finding(`${NOTES}Person/1.json`);
  let result = await check(
    {
      w4: reportOn('no-index-pass'),
      w3: reportOn('pending'),
      w2: reportOn('errors', { data: [broken] }),
      w1: reportOn('clean'),
      w5: reportOn('incomplete'),
    },
    ['w1', 'w2', 'w3', 'w4', 'w5'],
  );
  assert.deepEqual(result, {
    indexed: false,
    checks: 'errors',
    errors: [broken],
    next: CHECK_NEXT_MANY.errors,
    writes: [
      { writeId: 'w1', checks: 'ok' },
      { writeId: 'w2', checks: 'errors' },
      { writeId: 'w3', checks: 'pending' },
      { writeId: 'w4', checks: 'pending', cause: 'not-started' },
      { writeId: 'w5', checks: 'incomplete' },
    ],
  });
});

// --- boxel_check -----------------------------------------------------------

async function callTool(
  args: Record<string, unknown>,
  realmAccess: RealmAccess,
  report: McpCallReport = {},
  resultBytes = DEFAULT_LIMITS.resultBytes,
) {
  return await checkTool.call(args, READER, report, {
    realmAccess,
    limits: { ...DEFAULT_LIMITS, resultBytes },
    docs: NO_DOCS,
    deadline: Infinity,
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
  assert.deepEqual(definition.inputSchema.required, ['workspace', 'writeIds']);
  assert.match(definition.description ?? '', /pending/);
});

test('checks the writes in the workspace named, and answers the worst with every write in order', async () => {
  let asked: IndexingErrorsInput[] = [];
  let report: McpCallReport = {};
  let broken = finding(`${NOTES}Person/1.json`);
  let result = await callTool(
    { workspace: NOTES, writeIds: ['w1', 'w2', 'w3'] },
    realm(
      {
        w1: reportOn('clean'),
        w2: reportOn('errors', { data: [broken] }),
        w3: reportOn('clean'),
      },
      asked,
    ),
    report,
  );
  assert.deepEqual(
    asked.map(({ realm, touchedBy }) => [touchedBy, realm]),
    [[['w1', 'w2', 'w3'], NOTES]],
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
  assert.equal(report.truncated, false);
  // The record says how the check went, and that its budget didn't run out.
  assert.deepEqual(report.write, {
    checkBudgetMs: 30_000,
    indexWaitMs: report.write?.indexWaitMs,
    checks: 'errors',
    budgetRanOut: false,
  });
});

test('records that the budget ran out when a write is still pending after it, but not when its indexing never started', async () => {
  let ranOut: McpCallReport = {};
  await callTool(
    { workspace: NOTES, writeIds: ['w1', 'w2'] },
    realm({ w1: reportOn('pending'), w2: reportOn('clean') }),
    ranOut,
  );
  assert.equal(ranOut.write?.checks, 'pending');
  assert.equal(ranOut.write?.budgetRanOut, true);
  let notStarted: McpCallReport = {};
  await callTool(
    { workspace: NOTES, writeIds: ['w1'] },
    realm({ w1: reportOn('no-index-pass') }),
    notStarted,
  );
  assert.equal(notStarted.write?.checks, 'pending');
  assert.equal(notStarted.write?.cause, 'not-started');
  assert.equal(notStarted.write?.budgetRanOut, false);
});

test('words pending for several writes', async () => {
  let result = await callTool(
    { workspace: NOTES, writeIds: ['w1', 'w2'] },
    realm({ w1: reportOn('pending'), w2: reportOn('clean') }),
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
    { workspace: NOTES, writeIds: ['w1'] },
    realm({ w1: reportOn('errors', { data: errors }) }),
  );
  let first = {
    ...whole.structuredContent,
    errors: [errors[0]],
    truncated: true,
  };
  let result = await callTool(
    { workspace: NOTES, writeIds: ['w1'] },
    realm({ w1: reportOn('errors', { data: errors }) }),
    report,
    Buffer.byteLength(JSON.stringify(first), 'utf8'),
  );
  assert.deepEqual(result.structuredContent, first);
  assert.equal(report.truncated, true);
});

test('a write with no indexing in the workspace named says to check the workspace it went to', async () => {
  let result = await callTool(
    { workspace: NOTES, writeIds: ['w1'] },
    realm({ w1: reportOn('no-index-pass') }),
  );
  assert.equal(result.structuredContent?.checks, 'pending');
  assert.match(
    String(result.structuredContent?.next),
    /went to another workspace, check it there/,
  );
});

test('refuses arguments it does not take', async () => {
  for (let args of [
    {},
    { writeIds: ['w1'] },
    { workspace: '', writeIds: ['w1'] },
    { workspace: [NOTES], writeIds: ['w1'] },
    { workspace: NOTES },
    { workspace: NOTES, writeIds: [] },
    { workspace: NOTES, writeIds: ['w1', ''] },
    {
      workspace: NOTES,
      writeIds: Array.from({ length: 21 }, (_, n) => `w${n}`),
    },
    { workspace: NOTES, writeIds: ['w1'], deep: 'yes' },
    { workspace: NOTES, writeIds: ['w1'], deep: 1 },
    { workspace: NOTES, writeIds: ['w1'], paths: ['a.gts'] },
  ]) {
    let report: McpCallReport = {};
    let result = await callTool(args, realm({ w1: reportOn('clean') }), report);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(report.refused, 'invalid-input', JSON.stringify(args));
  }
});

test("passes a workspace's refusal on as an error result, with the realm's code", async () => {
  for (let refusal of [
    { refused: 'authentication-required', message: 'sign in again' },
    { refused: 'forbidden', message: 'not yours to read' },
  ] as RealmRefusal[]) {
    let report: McpCallReport = {};
    let result = await callTool(
      { workspace: NOTES, writeIds: ['w1'] },
      realm(refusal),
      report,
    );
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, refusal);
    assert.equal(report.refused, refusal.refused);
  }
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

// A realm that reports on writes as `realm` does and loads modules as the
// module check does: by URL, each answer given, and remembers what it loaded.
// It holds every module but those in `deleted`.
function realmWithModules(
  answer: Answer,
  modules: Record<string, JsonApiDocument | RealmRefusal | Promise<never>>,
  loaded: string[] = [],
  deleted: string[] = [],
): RealmAccess {
  return realmAccessWith({
    indexingErrors: realm(answer).indexingErrors,
    async readFile({ url }) {
      if (deleted.includes(url)) {
        return { refused: 'not-found', message: `${url} is not found` };
      }
      return { url, content: 'i', contentType: 'text/plain', truncated: true };
    },
    async prerenderModule({ url }) {
      loaded.push(url);
      let answer = modules[url];
      if (!answer) {
        throw new Error(`no answer for ${url}`);
      }
      return answer;
    },
  });
}

function moduleResult(url: string, error?: string): JsonApiDocument {
  return {
    data: {
      type: 'prerender-module-result',
      id: url,
      attributes: error
        ? {
            id: url,
            status: 'error',
            error: { type: 'module-error', error: { message: error } },
          }
        : { id: url, status: 'ready', definitions: {} },
    },
  } as unknown as JsonApiDocument;
}

test('with deep, loads each module the writes indexed, once, and only modules', async () => {
  let person = `${NOTES}person.gts`;
  let pet = `${NOTES}pet.gts`;
  let util = `${NOTES}lib/util.ts`;
  let loaded: string[] = [];
  let result = await checkWrites(
    realmWithModules(
      {
        w1: reportOn('clean', {
          indexedURLs: [person, `${NOTES}Person/1.json`, util],
        }),
        w2: reportOn('errors', {
          data: [finding(`${NOTES}Pet/1.json`)],
          indexedURLs: [pet, person],
        }),
      },
      {
        [person]: moduleResult(person),
        [pet]: moduleResult(pet, 'Pet is not defined'),
        [util]: { refused: 'rate-limited', message: 'too many module renders' },
      },
      loaded,
    ),
    READER,
    { workspace: NOTES, writeIds: ['w1', 'w2'] },
    { budgetMs: CHECK_BUDGET_MS, deep: true },
  );
  assert.ok(!('refused' in result));
  assert.deepEqual(loaded.sort(), [person, pet, util].sort());
  assert.deepEqual(result.deep, {
    modules: [
      { module: person, status: 'ok' },
      {
        module: util,
        status: 'unavailable',
        message: 'too many module renders',
      },
      { module: pet, status: 'error', message: 'Pet is not defined' },
    ],
  });
  assert.equal(
    result.checks,
    'errors',
    'deep leaves the writes checks as they were',
  );
  assert.equal(
    result.next,
    CHECK_NEXT_MANY.errors + DEEP_NEXT_ERRORS + DEEP_NEXT_UNAVAILABLE,
  );
});

test('without deep, loads no module', async () => {
  let person = `${NOTES}person.gts`;
  let loaded: string[] = [];
  let result = await checkWrites(
    realmWithModules(
      { w1: reportOn('clean', { indexedURLs: [person] }) },
      { [person]: moduleResult(person) },
      loaded,
    ),
    READER,
    { workspace: NOTES, writeIds: ['w1'] },
    { budgetMs: CHECK_BUDGET_MS },
  );
  assert.deepEqual(loaded, []);
  assert.ok(!('refused' in result) && result.deep === undefined);
});

test(`with deep, loads at most ${MAX_DEEP_MODULES} modules and counts the rest`, async () => {
  let urls = Array.from(
    { length: MAX_DEEP_MODULES + 2 },
    (_, n) => `${NOTES}m${n}.gts`,
  );
  let loaded: string[] = [];
  let result = await checkWrites(
    realmWithModules(
      { w1: reportOn('clean', { indexedURLs: urls }) },
      Object.fromEntries(urls.map((url) => [url, moduleResult(url)])),
      loaded,
    ),
    READER,
    { workspace: NOTES, writeIds: ['w1'] },
    { budgetMs: CHECK_BUDGET_MS, deep: true },
  );
  assert.equal(loaded.length, MAX_DEEP_MODULES);
  assert.ok(!('refused' in result));
  assert.equal(result.deep?.modules.length, MAX_DEEP_MODULES);
  assert.equal(result.deep?.skipped, 2);
  assert.equal(result.next, CHECK_NEXT.ok, 'nothing failed to load');
});

test('with deep, a module the writes deleted is left out, and the next module loaded in its place', async () => {
  let urls = Array.from(
    { length: MAX_DEEP_MODULES + 1 },
    (_, n) => `${NOTES}m${n}.gts`,
  );
  let gone = urls[1]!;
  let loaded: string[] = [];
  let result = await checkWrites(
    realmWithModules(
      { w1: reportOn('clean', { indexedURLs: urls }) },
      Object.fromEntries(urls.map((url) => [url, moduleResult(url, 'gone')])),
      loaded,
      [gone],
    ),
    READER,
    { workspace: NOTES, writeIds: ['w1'] },
    { budgetMs: CHECK_BUDGET_MS, deep: true },
  );
  assert.ok(!('refused' in result));
  assert.deepEqual(loaded.sort(), urls.filter((url) => url !== gone).sort());
  assert.equal(result.deep?.skipped, undefined);
});

test('with deep, nothing is loaded while a write is still pending', async () => {
  let person = `${NOTES}person.gts`;
  let loaded: string[] = [];
  let result = await checkWrites(
    realmWithModules(
      {
        w1: reportOn('clean', { indexedURLs: [person] }),
        w2: reportOn('pending'),
      },
      { [person]: moduleResult(person) },
      loaded,
    ),
    READER,
    { workspace: NOTES, writeIds: ['w1', 'w2'] },
    { budgetMs: CHECK_BUDGET_MS, deep: true },
  );
  assert.ok(!('refused' in result));
  assert.equal(result.checks, 'pending');
  assert.deepEqual(loaded, [], 'no render is taken while a write indexes');
  assert.equal(result.deep, undefined);
});

test('with deep, a write whose indexing never started holds up no other write', async () => {
  let person = `${NOTES}person.gts`;
  let loaded: string[] = [];
  let result = await checkWrites(
    realmWithModules(
      {
        w1: reportOn('clean', { indexedURLs: [person] }),
        w2: reportOn('no-index-pass'),
      },
      { [person]: moduleResult(person) },
      loaded,
    ),
    READER,
    { workspace: NOTES, writeIds: ['w1', 'w2'] },
    { budgetMs: CHECK_BUDGET_MS, deep: true },
  );
  assert.ok(!('refused' in result));
  assert.deepEqual(loaded, [person]);
  assert.deepEqual(result.deep, {
    modules: [{ module: person, status: 'ok' }],
  });
});

test("with deep, a renderer that couldn't finish is unavailable, not an error to fix", async () => {
  let crashed = `${NOTES}crashed.gts`;
  let dropped = `${NOTES}dropped.gts`;
  let droppedMessage = `unable to fetch ${dropped}: Failed to fetch`;
  let stale = `${NOTES}stale.gts`;
  let gateway = `${NOTES}gateway.gts`;
  let broken = `${NOTES}broken.gts`;
  let failed = (url: string, error: Record<string, unknown>) =>
    ({
      data: {
        type: 'prerender-module-result',
        id: url,
        attributes: {
          id: url,
          status: 'error',
          error: { type: 'module-error', error },
        },
      },
    }) as unknown as JsonApiDocument;
  let result = await checkWrites(
    realmWithModules(
      {
        w1: reportOn('clean', {
          indexedURLs: [crashed, dropped, stale, gateway, broken],
        }),
      },
      {
        [crashed]: failed(crashed, { message: 'gone', rendererCrashed: true }),
        [dropped]: failed(dropped, {
          message: droppedMessage,
          status: 500,
          gatewayFailure: true,
        }),
        [stale]: failed(stale, {
          message: 'x',
          title: 'Stale module response',
        }),
        [gateway]: failed(gateway, { message: 'bad gateway', status: 502 }),
        [broken]: failed(broken, {
          message: 'Pet is not defined',
          status: 500,
        }),
      },
    ),
    READER,
    { workspace: NOTES, writeIds: ['w1'] },
    { budgetMs: CHECK_BUDGET_MS, deep: true },
  );
  assert.ok(!('refused' in result));
  let statuses = Object.fromEntries(
    (result.deep?.modules ?? []).map(({ module, status }) => [module, status]),
  );
  assert.deepEqual(statuses, {
    [crashed]: 'unavailable',
    [dropped]: 'unavailable',
    [stale]: 'unavailable',
    [gateway]: 'unavailable',
    [broken]: 'error',
  });
  assert.equal(
    result.deep?.modules.find(({ module }) => module === dropped)?.message,
    droppedMessage,
    'a failed fetch names the URL that failed',
  );
  assert.equal(
    result.next,
    CHECK_NEXT.ok + DEEP_NEXT_ERRORS + DEEP_NEXT_UNAVAILABLE,
  );
});

// The budget's timer and the clock don't agree to the millisecond, so each
// runs out here while the other still has time left.
for (let first of ['timer', 'clock'] as const) {
  test(`with deep, no render starts once the time has run out, by the ${first} first`, async (t) => {
    let person = `${NOTES}person.gts`;
    let loaded: string[] = [];
    let access = realmWithModules(
      { w1: reportOn('clean', { indexedURLs: [person] }) },
      { [person]: moduleResult(person) },
      loaded,
    );
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    let result = await checkWrites(
      {
        ...access,
        readFile(input, caller) {
          if (first === 'clock') {
            t.mock.timers.setTime(50);
            return access.readFile(input, caller);
          }
          t.mock.timers.tick(50);
          t.mock.timers.setTime(49);
          return NEVER();
        },
      },
      READER,
      { workspace: NOTES, writeIds: ['w1'] },
      { budgetMs: 50, deep: true },
    );
    assert.ok(!('refused' in result));
    assert.deepEqual(loaded, [], 'no render is taken past the time');
    assert.deepEqual(result.deep?.modules, [
      {
        module: person,
        status: 'unavailable',
        message: "It didn't load within the check's time.",
      },
    ]);
  });
}

test("with deep, a module that doesn't load within the budget is unavailable", async () => {
  let person = `${NOTES}person.gts`;
  let result = await checkWrites(
    realmWithModules(
      { w1: reportOn('clean', { indexedURLs: [person] }) },
      { [person]: NEVER() },
    ),
    READER,
    { workspace: NOTES, writeIds: ['w1'] },
    { budgetMs: 50, deep: true },
  );
  assert.ok(!('refused' in result));
  assert.deepEqual(result.deep?.modules, [
    {
      module: person,
      status: 'unavailable',
      message: "It didn't load within the check's time.",
    },
  ]);
});

test('the tool answers deep when asked for it', async () => {
  let person = `${NOTES}person.gts`;
  let result = await callTool(
    { workspace: NOTES, writeIds: ['w1'], deep: true },
    realmWithModules(
      { w1: reportOn('clean', { indexedURLs: [person] }) },
      { [person]: moduleResult(person) },
    ),
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent?.deep, {
    modules: [{ module: person, status: 'ok' }],
  });
});
test('errors left out of what the caller is shown are counted, and the model is told to say so', async () => {
  let card = finding(`${NOTES}Person/1.json`);
  let result = await check(
    {
      w1: reportOn('errors', { data: [card], withheld: 2 }),
      w2: reportOn('clean'),
    },
    ['w1', 'w2'],
  );
  assert.deepEqual(result, {
    indexed: true,
    checks: 'errors',
    errors: [card],
    next: CHECK_NEXT_MANY.errors + CHECK_NEXT_WITHHELD,
    writes: [
      { writeId: 'w1', checks: 'errors', withheld: 2 },
      { writeId: 'w2', checks: 'ok' },
    ],
  });
  let hidden = await check({ w1: reportOn('errors', { withheld: 1 }) }, ['w1']);
  assert.equal(hidden.checks, 'errors', 'errors none of which are listed');
  assert.equal(hidden.errors, undefined);
  assert.equal(
    hidden.next,
    CHECK_NEXT_ALL_WITHHELD,
    'the model is not told to re-read errors it was not shown',
  );
});
