// `boxel_invoke_operation` with a fake `RealmAccess`: how it is annotated,
// the batch it sends for a card and for a type, which entry mode the
// operation's base picks (a declaration's base over a built-in's of the same
// name, and a write where the definition can't be read), how a write is
// answered through the write core and a read as it came back, and the names
// an unknown name is answered with.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCallReport, McpCaller } from '../src/types.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { NO_DOCS } from '../src/docs.ts';
import {
  realmAccessWith,
  type JsonApiDocument,
  type Outcome,
  type OperationsResults,
  type RealmAccess,
  type RealmRefusal,
  type RunOperationsInput,
  type SearchEntriesInput,
} from '../src/realm-access.ts';
import {
  INVOKE_OPERATION_TOOL_NAME,
  RETRY_WARNING,
  invokeOperationTool,
} from '../src/tools/invoke-operation.ts';
import { MCP_TOOLS } from '../src/tools.ts';
import { DROPPED_NEXT } from '../src/write-core.ts';

const WRITER: McpCaller = { scopes: ['boxel:read', 'boxel:write'] };
const REALM = 'https://boxel.example/u/notes/';
const CARD = `${REALM}Pet/mango`;
const PET = { module: `${REALM}pet`, name: 'Pet' };

function definition(operations: { name: string; base: string }[]) {
  return {
    data: {
      type: 'definition',
      attributes: { ...PET, kind: 'card-def', fields: [], operations },
    },
  } satisfies JsonApiDocument;
}

interface Seen {
  batches: RunOperationsInput[];
  checks: number;
  // The workspace each write's check asked about.
  checked: string[];
  searches: SearchEntriesInput[];
}

function access({
  operations = [] as { name: string; base: string }[],
  definitionRefused = false,
  batch = (input: RunOperationsInput): Outcome<OperationsResults> => ({
    'atomic:results': [
      {
        data: {
          type: 'card',
          id: CARD,
          meta: { version: 'v2' },
        },
      },
    ],
    writeId: input.writeId,
    realm: REALM,
  }),
  cardRefused = undefined as RealmRefusal | undefined,
  search = (_input: SearchEntriesInput): Outcome<JsonApiDocument> => ({
    data: [],
  }),
}: {
  operations?: { name: string; base: string }[];
  definitionRefused?: boolean;
  cardRefused?: RealmRefusal;
  batch?: (input: RunOperationsInput) => Outcome<OperationsResults>;
  search?: (input: SearchEntriesInput) => Outcome<JsonApiDocument>;
} = {}): { realmAccess: RealmAccess; seen: Seen } {
  let seen: Seen = { batches: [], checks: 0, checked: [], searches: [] };
  let realmAccess = realmAccessWith({
    async readCard({ url }) {
      if (cardRefused) {
        return cardRefused;
      }
      return {
        url: url.replace(/\.json$/, ''),
        realm: REALM,
        document: {
          data: {
            type: 'card',
            id: CARD,
            meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
          },
        },
      };
    },
    async readDefinition(input) {
      assert.deepEqual(input, PET, 'the card type, resolved against the card');
      return definitionRefused
        ? { refused: 'forbidden', message: 'not yours to read' }
        : definition(operations);
    },
    async runOperations(input) {
      seen.batches.push(input);
      return batch(input);
    },
    async searchEntries(input) {
      seen.searches.push(input);
      return search(input);
    },
    async indexingErrors({ realm, touchedBy }) {
      seen.checks++;
      seen.checked.push(realm);
      return {
        data: [],
        meta: {
          writes: [touchedBy ?? []]
            .flat()
            .map((id) => ({ touchedBy: id, outcome: 'clean' })),
        },
      };
    },
  });
  return { realmAccess, seen };
}

async function call(
  args: Record<string, unknown>,
  realmAccess: RealmAccess,
  report: McpCallReport = {},
  limits = DEFAULT_LIMITS,
) {
  return invokeOperationTool.call(args, WRITER, report, {
    realmAccess,
    limits,
    docs: NO_DOCS,
    deadline: Date.now() + DEFAULT_LIMITS.callTimeoutMs,
  });
}

test('is served, needing boxel:write, annotated as a write that is not safe to retry', () => {
  assert.ok(MCP_TOOLS.includes(invokeOperationTool));
  assert.equal(invokeOperationTool.scope, 'boxel:write');
  let { definition } = invokeOperationTool;
  assert.equal(definition.name, INVOKE_OPERATION_TOOL_NAME);
  assert.equal(definition.name, 'boxel_invoke_operation');
  assert.deepEqual(definition.annotations, {
    title: definition.title,
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  });
  assert.ok(
    definition.description?.includes(
      'Not safe to retry. If the answer was lost, read the target before running it again',
    ),
  );
  assert.ok(definition.description?.includes(RETRY_WARNING));
});

test('a declared operation that writes is sent as a write batch on the card, and answered through the write core', async () => {
  let { realmAccess, seen } = access({
    operations: [{ name: 'addNote', base: 'appendContainsMany' }],
  });
  let report: McpCallReport = {};
  let result = await call(
    { card: `${CARD}.json`, name: 'addNote', payload: { text: 'Hi' } },
    realmAccess,
    report,
  );
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.equal(seen.batches.length, 1);
  let [batch] = seen.batches;
  assert.equal(batch.realm, REALM);
  assert.equal(batch.mode, 'write');
  assert.deepEqual(batch.body, {
    'boxel:operations': [
      {
        op: 'invoke',
        'boxel:name': 'addNote',
        href: CARD,
        data: { text: 'Hi' },
      },
    ],
  });
  assert.equal(report.writeId, batch.writeId, 'the batch carries the writeId');
  assert.equal(seen.checks, 1, 'the write is checked');
  let answer = result.structuredContent as Record<string, unknown>;
  assert.deepEqual(answer.saved, [
    { path: 'Pet/mango.json', contentVersion: 'v2' },
  ]);
  assert.equal(answer.checks, 'ok');
  assert.equal(answer.writeId, batch.writeId);
});

test('a declared operation that reads is sent as a read batch, answered as it came back, and not checked', async () => {
  let rows = { data: [{ type: 'card', id: `${REALM}Pet/kiwi` }] };
  let { realmAccess, seen } = access({
    operations: [{ name: 'siblings', base: 'validate' }],
    batch: (input) => ({
      'atomic:results': [rows],
      writeId: input.writeId,
      realm: REALM,
    }),
  });
  let report: McpCallReport = {};
  let result = await call(
    { card: CARD, name: 'siblings' },
    realmAccess,
    report,
  );
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.equal(seen.batches[0].mode, 'read');
  assert.equal(seen.checks, 0);
  assert.equal(report.writeId, undefined, 'nothing was written');
  assert.deepEqual(result.structuredContent, { result: rows });
});

test('a saved search runs by its name through search, on the type, in the workspace, and answers its cards', async () => {
  let kiwi = {
    type: 'card',
    id: `${REALM}Pet/kiwi`,
    attributes: { nickname: 'Kiwi' },
    meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
  };
  let { realmAccess, seen } = access({
    operations: [{ name: 'byNickname', base: 'query' }],
    search: () => ({
      data: [
        {
          type: 'entry',
          id: kiwi.id,
          relationships: { item: { data: { type: 'card', id: kiwi.id } } },
        },
      ],
      included: [kiwi],
      meta: { page: { total: 3 } },
    }),
  });
  let report: McpCallReport = {};
  let result = await call(
    { card: CARD, name: 'byNickname', payload: { nickname: 'Kiwi' } },
    realmAccess,
    report,
  );
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.equal(seen.batches.length, 0, 'no batch is sent');
  assert.deepEqual(seen.searches, [
    {
      query: {
        operation: 'byNickname',
        on: PET,
        params: { nickname: 'Kiwi' },
        fields: { entry: ['item'] },
      },
      realms: [REALM],
    },
  ]);
  assert.equal(report.writeId, undefined, 'nothing was written');
  let answer = result.structuredContent as {
    cards: { id: string; attributes: unknown }[];
    total: number;
  };
  assert.deepEqual(
    answer.cards.map(({ id, attributes }) => ({ id, attributes })),
    [{ id: kiwi.id, attributes: { nickname: 'Kiwi' } }],
  );
  assert.equal(answer.total, 3, "the search's own total");
});

test("a declaration's base decides the batch, over the built-in of the same name", async () => {
  // `read` declared on `transform` writes, though the built-in `read` doesn't.
  let { realmAccess, seen } = access({
    operations: [{ name: 'read', base: 'transform' }],
  });
  await call({ card: CARD, name: 'read' }, realmAccess);
  assert.equal(seen.batches[0].mode, 'write');
});

test("where the definition can't be read, a built-in name keeps its kind and any other is sent as a write", async () => {
  for (let [name, mode] of [
    ['read', 'read'],
    ['query', 'read'],
    ['archive', 'write'],
  ] as const) {
    let { realmAccess, seen } = access({ definitionRefused: true });
    let result = await call({ card: CARD, name }, realmAccess);
    assert.equal(
      result.isError,
      undefined,
      `${name}: ${JSON.stringify(result)}`,
    );
    assert.equal(seen.batches[0].mode, mode, name);
  }
});

test('an operation on a type names the type in its payload, in the workspace given', async () => {
  let { realmAccess, seen } = access({
    operations: [{ name: 'adopt', base: 'create' }],
  });
  let result = await call(
    {
      type: PET,
      workspace: REALM.slice(0, -1),
      name: 'adopt',
      payload: { nickname: 'Kiwi', meta: { note: 'kept' } },
    },
    realmAccess,
  );
  assert.equal(result.isError, undefined, JSON.stringify(result));
  let [batch] = seen.batches;
  assert.equal(batch.realm, REALM, 'the workspace, ending in /');
  assert.equal(batch.mode, 'write');
  assert.deepEqual(batch.body, {
    'boxel:operations': [
      {
        op: 'invoke',
        'boxel:name': 'adopt',
        data: { nickname: 'Kiwi', meta: { note: 'kept', adoptsFrom: PET } },
      },
    ],
  });
});

test('an unknown name is refused as the realm refused it, with the operations the realm says the caller may run', async () => {
  let unknown: RealmRefusal = {
    refused: 'not-found',
    message: `there is no operation named "fly" on card ${CARD}`,
    reason: 'unknown-operation',
    available: ['addNote', 'siblings', 'read', 'update'],
  };
  let { realmAccess } = access({ batch: () => unknown });
  let report: McpCallReport = {};
  let result = await call({ card: CARD, name: 'fly' }, realmAccess, report);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, {
    refused: 'not-found',
    message: unknown.message,
    next: 'Run one of the operations you may run on it: addNote, siblings, read, update.',
  });
  assert.equal(report.refused, 'not-found');

  // The realm lists nothing for a caller who may run nothing there.
  let { realmAccess: bare } = access({
    batch: () => ({ ...unknown, available: undefined }),
  });
  let unlisted = await call({ card: CARD, name: 'fly' }, bare);
  assert.deepEqual(unlisted.structuredContent, {
    refused: 'not-found',
    message: unknown.message,
  });
});

test("a refusal that isn't for the name is passed on as it is", async () => {
  let gone: RealmRefusal = {
    refused: 'not-found',
    message: 'no card there',
    reason: 'target-not-found',
  };
  let { realmAccess } = access({
    operations: [{ name: 'siblings', base: 'validate' }],
    batch: () => gone,
  });
  let result = await call({ card: CARD, name: 'siblings' }, realmAccess);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, {
    refused: 'not-found',
    message: 'no card there',
  });
});

test('a target named both ways, or neither, is invalid input, and nothing is sent', async () => {
  for (let args of [
    { name: 'read' },
    { name: 'read', card: CARD, type: PET, workspace: REALM },
    { name: 'read', type: PET },
    { name: 'read', card: CARD, payload: [1] },
    { name: '', card: CARD },
  ]) {
    let { realmAccess, seen } = access();
    let result = await call(args, realmAccess);
    assert.equal(
      (result.structuredContent as { refused?: string }).refused,
      'invalid-input',
      JSON.stringify(args),
    );
    assert.equal(seen.batches.length, 0);
  }
});

test("a card the caller can't read is still sent the batch, on its own URL, as a write in the workspace the realm says ran it", async () => {
  for (let refused of ['not-found', 'forbidden'] as const) {
    let { realmAccess, seen } = access({
      cardRefused: { refused, message: 'not yours to read' },
    });
    let result = await call(
      { card: `${CARD}.json`, name: 'rename', payload: { to: 'Kiwi' } },
      realmAccess,
    );
    assert.equal(result.isError, undefined, JSON.stringify(result));
    let [batch] = seen.batches;
    assert.equal(batch.realm, CARD, `${refused}: sent on the card's URL`);
    assert.equal(batch.mode, 'write');
    assert.deepEqual(batch.body, {
      'boxel:operations': [
        {
          op: 'invoke',
          'boxel:name': 'rename',
          href: CARD,
          data: { to: 'Kiwi' },
        },
      ],
    });
    assert.deepEqual(seen.checked, [REALM], 'checked in the workspace');
    assert.deepEqual((result.structuredContent as { saved?: unknown }).saved, [
      { path: 'Pet/mango.json', contentVersion: 'v2' },
    ]);
  }
});

test('a card read that fails for another reason is refused as it was, and nothing is sent', async () => {
  let { realmAccess, seen } = access({
    cardRefused: { refused: 'unavailable', message: 'try again' },
  });
  let result = await call({ card: CARD, name: 'rename' }, realmAccess);
  assert.equal(
    (result.structuredContent as { refused?: string }).refused,
    'unavailable',
  );
  assert.equal(seen.batches.length, 0);
});

test('a delete lists the file it deleted, and a projected answer is passed on as `result`', async () => {
  let deleted = access({
    batch: (input) => ({
      'atomic:results': [{ data: null }],
      writeId: input.writeId,
      realm: REALM,
    }),
  });
  let answer = (await call({ card: CARD, name: 'delete' }, deleted.realmAccess))
    .structuredContent as Record<string, unknown>;
  assert.deepEqual(answer.saved, []);
  assert.deepEqual(answer.deleted, ['Pet/mango.json']);
  assert.equal(answer.result, undefined);

  let projected = access({
    operations: [{ name: 'tally', base: 'transform' }],
    batch: (input) => ({
      'atomic:results': [{ total: 3 }],
      writeId: input.writeId,
      realm: REALM,
    }),
  });
  answer = (await call({ card: CARD, name: 'tally' }, projected.realmAccess))
    .structuredContent as Record<string, unknown>;
  assert.deepEqual(answer.saved, [{ path: 'Pet/mango.json' }]);
  assert.deepEqual(answer.result, { total: 3 });
  assert.equal(answer.checks, 'ok', 'still checked as a write');

  // A projection that names the card it saved keeps the rest of its answer.
  let cardShaped = {
    data: { type: 'card', id: CARD, attributes: { answer: 'important' } },
  };
  let named = access({
    operations: [{ name: 'tally', base: 'transform' }],
    batch: (input) => ({
      'atomic:results': [cardShaped],
      writeId: input.writeId,
      realm: REALM,
    }),
  });
  answer = (await call({ card: CARD, name: 'tally' }, named.realmAccess))
    .structuredContent as Record<string, unknown>;
  assert.deepEqual(answer.saved, [{ path: 'Pet/mango.json' }]);
  assert.deepEqual(answer.result, cardShaped);
});

test('a projected answer too large to show is left out, and the write still answers what it saved', async () => {
  let { realmAccess } = access({
    operations: [{ name: 'tally', base: 'transform' }],
    batch: (input) => ({
      'atomic:results': [
        { data: { type: 'card', id: CARD, meta: { version: 'v2' } } },
        { report: 'x'.repeat(DEFAULT_LIMITS.resultBytes + 5_000) },
      ],
      writeId: input.writeId,
      realm: REALM,
    }),
  });
  let report: McpCallReport = {};
  let result = await call({ card: CARD, name: 'tally' }, realmAccess, report);
  assert.equal(result.isError, undefined, 'answered as a saved write');
  let answer = result.structuredContent as Record<string, unknown>;
  assert.deepEqual(answer.saved, [
    { path: 'Pet/mango.json', contentVersion: 'v2' },
  ]);
  assert.equal(answer.result, undefined);
  assert.equal(answer.writeId, report.writeId);
  assert.match(answer.next as string, /too large to show/);
  assert.equal(report.truncated, true);
});

test("the built-in update names the card's type, as the realm reads a card document", async () => {
  let { realmAccess, seen } = access();
  await call(
    {
      card: CARD,
      name: 'update',
      payload: { attributes: { nickname: 'Kiwi' } },
    },
    realmAccess,
  );
  assert.deepEqual(
    (seen.batches[0].body['boxel:operations'] as { data?: unknown }[])[0].data,
    { attributes: { nickname: 'Kiwi' }, meta: { adoptsFrom: PET } },
  );
});

test('a write names the fields the realm says it dropped, and says to fix them', async () => {
  let { realmAccess } = access({
    batch: (input) => ({
      'atomic:results': [
        {
          data: {
            type: 'card',
            id: CARD,
            meta: {
              version: 'v2',
              droppedAttributes: ['firstNam'],
              droppedRelationships: ['bestFrend'],
            },
          },
        },
      ],
      writeId: input.writeId,
      realm: REALM,
    }),
  });
  let result = await call(
    {
      card: CARD,
      name: 'update',
      payload: { attributes: { firstNam: 'Kiwi' } },
    },
    realmAccess,
  );
  assert.equal(result.isError, undefined, JSON.stringify(result));
  let answer = result.structuredContent as Record<string, unknown>;
  assert.deepEqual(answer.saved, [
    {
      path: 'Pet/mango.json',
      contentVersion: 'v2',
      droppedAttributes: ['firstNam'],
      droppedRelationships: ['bestFrend'],
    },
  ]);
  assert.ok(
    (answer.next as string).endsWith(` ${DROPPED_NEXT}`),
    answer.next as string,
  );
});

test("a read's rows are cut to the size limit, and the rows cut are named", async () => {
  let rows = Array.from({ length: 40 }, (_, index) => ({
    type: 'card',
    id: `${REALM}Pet/${index}`,
    attributes: { notes: 'x'.repeat(200) },
  }));
  let { realmAccess } = access({
    operations: [{ name: 'siblings', base: 'validate' }],
    batch: (input) => ({
      'atomic:results': [{ data: rows, meta: { page: { total: 40 } } }],
      writeId: input.writeId,
      realm: REALM,
    }),
  });
  let report: McpCallReport = {};
  let result = await call(
    { card: CARD, name: 'siblings' },
    realmAccess,
    report,
    {
      ...DEFAULT_LIMITS,
      resultBytes: 3000,
    },
  );
  let answer = result.structuredContent as {
    result: { data: { id: string }[]; meta: unknown };
    truncated?: boolean;
    cut?: string[];
  };
  let kept = answer.result.data.length;
  assert.ok(kept > 0 && kept < 40, `kept ${kept}`);
  assert.equal(answer.truncated, true);
  assert.equal(report.truncated, true);
  assert.deepEqual(answer.result.meta, { page: { total: 40 } }, 'meta kept');
  assert.deepEqual(
    answer.cut,
    rows.slice(kept).map(({ id }) => id),
  );
  assert.ok(JSON.stringify(answer).length <= 3000);
});

test("a write whose output failed after it landed says it may have saved, so it isn't sent again", async () => {
  let { realmAccess } = access({
    operations: [{ name: 'addNote', base: 'appendContainsMany' }],
    batch: () => ({
      refused: 'invalid-input',
      message: 'the output could not be computed',
      reason: 'invalid-params',
      landed: true,
    }),
  });
  let report: McpCallReport = {};
  let result = await call({ card: CARD, name: 'addNote' }, realmAccess, report);
  assert.equal(result.isError, undefined);
  let answer = result.structuredContent as Record<string, unknown>;
  assert.equal(answer.saved, 'unknown');
  assert.equal(answer.writeId, report.writeId);
  assert.equal(answer.error, 'the output could not be computed');
  assert.match(answer.next as string, /Read the target before retrying/);
});

test('a write to a card inside .git or .history is refused, and nothing is sent', async () => {
  for (let card of [`${REALM}.git/config`, `${REALM}.his%74ory/x`]) {
    let { realmAccess, seen } = access();
    let result = await call(
      { card, name: 'update', payload: { content: 'x' } },
      realmAccess,
    );
    assert.equal(
      (result.structuredContent as { refused?: string }).refused,
      'invalid-input',
      card,
    );
    assert.equal(seen.batches.length, 0, card);
  }
});

test('an operation whose base is unknown is not answered as saving a card it only names', async () => {
  let { realmAccess } = access({
    definitionRefused: true,
    batch: (input) => ({
      'atomic:results': [
        { data: { type: 'card', id: CARD, attributes: { nickname: 'Mango' } } },
      ],
      writeId: input.writeId,
      realm: REALM,
    }),
  });
  let answer = (await call({ card: CARD, name: 'peek' }, realmAccess))
    .structuredContent as Record<string, unknown>;
  assert.deepEqual(answer.saved, []);
  assert.deepEqual(answer.result, {
    data: { type: 'card', id: CARD, attributes: { nickname: 'Mango' } },
  });
  assert.match(answer.next as string, /may have saved\. Read the target/);
});

test('a write whose answer names no card still names the card it ran on as saved', async () => {
  let { realmAccess } = access({
    operations: [{ name: 'addNote', base: 'appendContainsMany' }],
    batch: (input) => ({
      'atomic:results': [{ data: { count: 3 } }],
      writeId: input.writeId,
      realm: REALM,
    }),
  });
  let answer = (await call({ card: CARD, name: 'addNote' }, realmAccess))
    .structuredContent as Record<string, unknown>;
  assert.deepEqual(answer.saved, [{ path: 'Pet/mango.json' }]);
  assert.deepEqual(answer.result, { data: { count: 3 } });
  assert.equal(answer.next, 'Saved and checked.');
});

test('a revert names the files it changed, and one that changed nothing says so', async () => {
  let reverted = {
    history: {
      kind: 'reverted',
      changes: [
        { path: 'Pet/mango.json', action: 'update' },
        { path: 'Pet/kiwi.json', action: 'delete' },
      ],
    },
  };
  let { realmAccess } = access({
    batch: (input) => ({
      'atomic:results': [reverted],
      writeId: input.writeId,
      realm: REALM,
    }),
  });
  let answer = (
    await call(
      { card: CARD, name: 'revertHistory', payload: { revision: 'abc' } },
      realmAccess,
    )
  ).structuredContent as Record<string, unknown>;
  assert.deepEqual(answer.saved, [{ path: 'Pet/mango.json' }]);
  assert.deepEqual(answer.deleted, ['Pet/kiwi.json']);
  assert.deepEqual(answer.result, reverted);

  for (let kind of ['revision-not-found', 'history-unavailable']) {
    let unchanged = access({
      batch: (input) => ({
        'atomic:results': [{ history: { kind } }],
        writeId: input.writeId,
        realm: REALM,
      }),
    });
    answer = (
      await call(
        { card: CARD, name: 'revertHistory', payload: { revision: 'abc' } },
        unchanged.realmAccess,
      )
    ).structuredContent as Record<string, unknown>;
    assert.deepEqual(answer.saved, [], kind);
    assert.equal(answer.deleted, undefined, kind);
    assert.match(answer.next as string, /^Nothing was reverted/, kind);
  }
});

test('a create on a card whose answer names no card does not name the card it ran on', async () => {
  let { realmAccess } = access({
    operations: [{ name: 'addSibling', base: 'create' }],
    batch: (input) => ({
      'atomic:results': [{ data: { count: 1 } }],
      writeId: input.writeId,
      realm: REALM,
    }),
  });
  let answer = (await call({ card: CARD, name: 'addSibling' }, realmAccess))
    .structuredContent as Record<string, unknown>;
  assert.deepEqual(answer.saved, []);
  assert.match(answer.next as string, /^Saved, .*Search the workspace/);
});

test('a create on a type whose answer names no card says it saved, and how to find it', async () => {
  let { realmAccess } = access({
    operations: [{ name: 'adopt', base: 'create' }],
    batch: (input) => ({
      'atomic:results': [{ data: { count: 1 } }],
      writeId: input.writeId,
      realm: REALM,
    }),
  });
  let answer = (
    await call(
      { type: PET, workspace: REALM, name: 'adopt', payload: {} },
      realmAccess,
    )
  ).structuredContent as Record<string, unknown>;
  assert.deepEqual(answer.saved, []);
  assert.match(answer.next as string, /^Saved, .*Search the workspace/);
});

test("an unknown name's list leaves out operations that call an outside service", async () => {
  let { realmAccess } = access({
    operations: [
      { name: 'status', base: 'callApi' },
      { name: 'rename', base: 'transform' },
    ],
    batch: () => ({
      refused: 'not-found',
      message: 'there is no operation named "fly"',
      reason: 'unknown-operation',
      available: ['status', 'rename', 'read'],
    }),
  });
  let answer = (await call({ card: CARD, name: 'fly' }, realmAccess))
    .structuredContent as Record<string, unknown>;
  assert.equal(
    answer.next,
    'Run one of the operations you may run on it: rename, read.',
  );
});
