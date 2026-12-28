// `boxel_create_cards` with a fake `RealmAccess`: the one batch it sends
// (each card at its path, linked by path), the paths it answers from the
// realm's answer, the second send without paths for a caller whose cards the
// realm names, and what it refuses before sending anything.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_LIMITS } from '../src/limits.ts';
import { NO_DOCS } from '../src/docs.ts';
import {
  realmAccessWith,
  type Outcome,
  type OperationsResults,
  type RunOperationsInput,
} from '../src/realm-access.ts';
import type { McpCallReport, McpCaller, ToolContext } from '../src/types.ts';
import {
  MAX_CREATED_CARDS,
  MINTED_UNKNOWN_NEXT,
  createCardsTool,
} from '../src/tools/create-cards.ts';
import { DROPPED_NEXT, RETRY_NEXT, UNKNOWN_NEXT } from '../src/write-core.ts';
import { CHECK_NEXT } from '../src/write-check.ts';
import { createMcpHandler } from '../src/handler.ts';

const WRITER: McpCaller = { scopes: ['boxel:read', 'boxel:write'] };
const NOTES = 'https://boxel.example/u/notes/';
const PERSON = { module: `${NOTES}person`, name: 'Person' };

type Answer = (
  input: RunOperationsInput,
) => Outcome<OperationsResults> | Promise<Outcome<OperationsResults>>;

// The realm as it answers a batch that names its cards' paths: each card at
// its creation path.
const atCreationPaths: Answer = ({ body, writeId }) => ({
  'atomic:results': (body['boxel:operations'] as any[]).map((entry) => ({
    data: {
      id: `${NOTES}${entry['boxel:creationPath']}`,
      lid: entry.data.lid,
      meta: { version: 'v1', generation: null },
    },
  })),
  writeId,
  realm: NOTES,
});

async function create(
  args: Record<string, unknown>,
  answers: Answer[] = [atCreationPaths],
  // Whether the realm lists the workspace to the caller.
  reads = true,
  // How long the call has before its time limit.
  timeLeftMs = DEFAULT_LIMITS.callTimeoutMs,
) {
  let sent: RunOperationsInput[] = [];
  let listed: string[] = [];
  let report: McpCallReport = {};
  let context: ToolContext = {
    realmAccess: realmAccessWith({
      async runOperations(input) {
        sent.push(input);
        let answer = answers[sent.length - 1];
        assert.ok(answer, `send ${sent.length} is answered`);
        return answer(input);
      },
      async listDirectory({ url }) {
        listed.push(url);
        return reads
          ? { data: [] }
          : { refused: 'not-found', message: 'no such folder' };
      },
      async indexingErrors(input) {
        return {
          data: [],
          meta: {
            writes: [input.touchedBy ?? []]
              .flat()
              .map((touchedBy) => ({ touchedBy, outcome: 'clean' })),
          },
        };
      },
    }),
    limits: DEFAULT_LIMITS,
    docs: NO_DOCS,
    deadline: Date.now() + timeLeftMs,
  };
  let result = await createCardsTool.call(args, WRITER, report, context);
  return {
    result,
    answer: result.structuredContent as Record<string, any>,
    sent,
    listed,
    report,
  };
}

const LINKED = {
  workspace: NOTES,
  cards: [
    {
      path: 'Person/ada.json',
      type: PERSON,
      attributes: { firstName: 'Ada' },
    },
    {
      path: 'Person/bob.json',
      type: PERSON,
      attributes: { firstName: 'Bob' },
      // Named without `.json`, as a model may.
      relationships: { friend: { data: { lid: 'Person/ada' } } },
    },
  ],
};

test('is a boxel:write tool that is neither read-only nor idempotent', () => {
  assert.equal(createCardsTool.scope, 'boxel:write');
  assert.deepEqual(createCardsTool.definition.annotations, {
    title: 'Create cards',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  });
  assert.deepEqual(
    (createCardsTool.definition.inputSchema as any).properties.cards.items
      .required,
    ['path', 'type'],
  );
});

test('sends one batch creating each card at its path, linked to the others by path', async () => {
  let { answer, sent, report } = await create(LINKED);
  assert.equal(sent.length, 1);
  let [{ realm, mode, body, writeId }] = sent;
  assert.equal(realm, NOTES);
  assert.equal(mode, 'write');
  assert.equal(writeId, report.writeId);
  assert.equal(answer.writeId, writeId);
  assert.deepEqual(body, {
    'boxel:operations': [
      {
        op: 'invoke',
        'boxel:name': 'create',
        'boxel:creationPath': 'Person/ada',
        data: {
          type: 'card',
          attributes: { firstName: 'Ada' },
          meta: { adoptsFrom: PERSON },
          lid: 'Person/ada.json',
        },
      },
      {
        op: 'invoke',
        'boxel:name': 'create',
        'boxel:creationPath': 'Person/bob',
        data: {
          type: 'card',
          attributes: { firstName: 'Bob' },
          relationships: {
            friend: { data: { type: 'card', lid: 'Person/ada.json' } },
          },
          meta: { adoptsFrom: PERSON },
          lid: 'Person/bob.json',
        },
      },
    ],
  });
  assert.deepEqual(answer.saved, [
    { path: 'Person/ada.json', contentVersion: 'v1' },
    { path: 'Person/bob.json', contentVersion: 'v1' },
  ]);
  assert.equal(answer.checks, 'ok');
});

test('a caller whose cards the realm names gets them at the paths it chose, each with the path it asked for', async () => {
  // As the realm hides its refusal of a creation path from such a caller.
  let forbidden: Answer = () => ({
    refused: 'not-found',
    message: 'no such target (entry 0 of the batch, counting from 0)',
  });
  let minted: Answer = ({ body, writeId }) => ({
    'atomic:results': (body['boxel:operations'] as any[]).map(
      (entry, index) => ({
        data: {
          id: `${NOTES}Person/minted-${index}`,
          lid: entry.data.lid,
          meta: { version: 'v1', generation: null },
        },
      }),
    ),
    writeId,
    realm: NOTES,
  });
  let { answer, sent, listed } = await create(
    LINKED,
    [forbidden, minted],
    false,
  );
  assert.deepEqual(listed, [NOTES], 'asked whether it may read the workspace');
  assert.equal(sent.length, 2);
  assert.equal(sent[1].writeId, sent[0].writeId, 'one write, sent twice');
  let entries = sent[1].body['boxel:operations'] as any[];
  assert.deepEqual(
    entries.map((entry) => [entry['boxel:creationPath'], entry.data.lid]),
    [
      [undefined, 'card-0'],
      [undefined, 'card-1'],
    ],
  );
  assert.deepEqual(entries[1].data.relationships, {
    friend: { data: { type: 'card', lid: 'card-0' } },
  });
  assert.deepEqual(answer.saved, [
    {
      path: 'Person/minted-0.json',
      contentVersion: 'v1',
      requested: 'Person/ada.json',
    },
    {
      path: 'Person/minted-1.json',
      contentVersion: 'v1',
      requested: 'Person/bob.json',
    },
  ]);
});

// The realm's hidden refusal of a batch naming paths, from a caller whose
// cards it names.
const hidden: Answer = () => ({ refused: 'not-found', message: 'hidden' });

test('a caller whose cards the realm names is not sent again once the call has run out of time', async () => {
  let slow: Answer = async (input) => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return hidden(input);
  };
  let { result, answer, sent } = await create(LINKED, [slow], false, 10);
  assert.equal(sent.length, 1, 'the second send never went out');
  assert.equal(result.isError, true);
  assert.equal(answer.message, 'hidden');
});

// Such a call's cards land at paths it didn't name, so reading those finds
// nothing: the model is told to look for them by type instead.
test('a second send whose outcome is not known says the cards may be at paths the workspace chose', async () => {
  let thrown = await create(
    LINKED,
    [
      hidden,
      () => {
        throw new Error('connection reset');
      },
    ],
    false,
  );
  assert.equal(thrown.answer.saved, 'unknown');
  assert.equal(thrown.answer.next, MINTED_UNKNOWN_NEXT);
  assert.equal(
    (createCardsTool.timedOut!(thrown.report).structuredContent as any).next,
    MINTED_UNKNOWN_NEXT,
    'and so does the call answered at its time limit',
  );

  let unavailable = await create(
    LINKED,
    [hidden, () => ({ refused: 'unavailable', message: 'down' })],
    false,
  );
  assert.equal(unavailable.answer.refused, 'unavailable');
  assert.ok(unavailable.answer.next.startsWith(MINTED_UNKNOWN_NEXT));

  // A call that named its paths says to read them.
  let named = await create(LINKED, [
    () => {
      throw new Error('connection reset');
    },
  ]);
  assert.equal(named.answer.next, UNKNOWN_NEXT);
  assert.equal(
    (createCardsTool.timedOut!(named.report).structuredContent as any).next,
    UNKNOWN_NEXT,
  );
});

// Through the handler, which hands the tool a report of its own and copies it
// into the one its time-limit answer reads.
test("a second send still running at the call's time limit says the cards may be at paths the workspace chose", async () => {
  let sends = 0;
  let handler = createMcpHandler({
    realmAccess: realmAccessWith({
      async runOperations() {
        sends++;
        return sends === 1
          ? { refused: 'not-found', message: 'hidden' }
          : await new Promise<never>(() => {});
      },
      async listDirectory() {
        return { refused: 'not-found', message: 'no such folder' };
      },
    }),
    outcomes: {},
    limits: { ...DEFAULT_LIMITS, callTimeoutMs: 100 },
    docs: NO_DOCS,
    telemetry: { toolCall() {}, toolThrew() {} },
    tools: [createCardsTool],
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
        params: { name: createCardsTool.definition.name, arguments: LINKED },
      }),
    }),
    WRITER,
  );
  assert.ok(response instanceof Response);
  let { result } = (await response.json()) as { result: any };
  assert.equal(sends, 2);
  assert.equal(result.structuredContent.saved, 'unknown');
  assert.equal(result.structuredContent.next, MINTED_UNKNOWN_NEXT);
});

test('a field of many links sent as a list goes as one numbered link per card', async () => {
  let { sent, answer } = await create({
    workspace: NOTES,
    cards: [
      { path: 'Person/ada.json', type: PERSON },
      { path: 'Person/bob.json', type: PERSON },
      {
        path: 'Person/cy.json',
        type: PERSON,
        relationships: {
          friends: {
            data: [
              { lid: 'Person/bob' },
              { type: 'card', id: `${NOTES}Person/existing` },
              { lid: 'Person/ada.json' },
            ],
          },
          friend: { data: { lid: 'Person/ada' } },
        },
      },
    ],
  });
  assert.equal(answer.checks, 'ok');
  let entries = sent[0].body['boxel:operations'] as any[];
  assert.deepEqual(entries[2].data.relationships, {
    'friends.0': { data: { type: 'card', lid: 'Person/bob.json' } },
    'friends.1': { data: { type: 'card', id: `${NOTES}Person/existing` } },
    'friends.2': { data: { type: 'card', lid: 'Person/ada.json' } },
    friend: { data: { type: 'card', lid: 'Person/ada.json' } },
  });
});

test('a caller refused again without paths is answered the first refusal', async () => {
  let first: Answer = () => ({ refused: 'not-found', message: 'first' });
  let second: Answer = () => ({ refused: 'not-found', message: 'second' });
  let { result, answer, sent } = await create(LINKED, [first, second], false);
  assert.equal(sent.length, 2);
  assert.equal(result.isError, true);
  assert.equal(answer.message, 'first');
});

// A caller who may read the workspace names their own paths, so the realm's
// `forbidden` is the answer to the call they made: sent again without paths,
// their cards would be stored at `<Type>/card-0.json`.
test('a caller who may read the workspace and is refused forbidden is not sent again without paths', async () => {
  let { result, answer, sent, listed } = await create(LINKED, [
    () => ({ refused: 'forbidden', message: 'outside the grant' }),
  ]);
  assert.deepEqual(listed, [NOTES]);
  assert.equal(sent.length, 1);
  assert.equal(result.isError, true);
  assert.equal(answer.message, 'outside the grant');
});

// A path the realm reads with a space or a non-ASCII letter is answered as
// the call named it, never as its id escapes it.
test('answers each saved card at the path the call named, unescaped', async () => {
  let { answer } = await create(
    {
      workspace: NOTES,
      cards: [{ path: 'People/Ada Lovelace.json', type: PERSON }],
    },
    [
      ({ writeId }) => ({
        'atomic:results': [
          {
            data: {
              id: `${NOTES}People/Ada%20Lovelace`,
              lid: 'People/Ada Lovelace.json',
              meta: { version: 'v1', generation: null },
            },
          },
        ],
        writeId,
        realm: NOTES,
      }),
    ],
  );
  assert.deepEqual(answer.saved, [
    { path: 'People/Ada Lovelace.json', contentVersion: 'v1' },
  ]);
});

test('names on each saved card the fields the realm left out, and says to fix them after how the check went', async () => {
  let { answer } = await create(LINKED, [
    ({ body, writeId }) => ({
      'atomic:results': (body['boxel:operations'] as any[]).map(
        (entry, index) => ({
          data: {
            id: `${NOTES}${entry['boxel:creationPath']}`,
            lid: entry.data.lid,
            meta: {
              version: 'v1',
              generation: null,
              ...(index === 1
                ? {
                    droppedAttributes: ['firstNam', 'address.stret'],
                    droppedRelationships: ['frends'],
                  }
                : {}),
            },
          },
        }),
      ),
      writeId,
      realm: NOTES,
    }),
  ]);
  assert.deepEqual(answer.saved, [
    { path: 'Person/ada.json', contentVersion: 'v1' },
    {
      path: 'Person/bob.json',
      contentVersion: 'v1',
      droppedAttributes: ['firstNam', 'address.stret'],
      droppedRelationships: ['frends'],
    },
  ]);
  assert.equal(answer.next, `${CHECK_NEXT.ok} ${DROPPED_NEXT}`);

  let { answer: clean } = await create(LINKED);
  assert.equal(
    clean.next,
    CHECK_NEXT.ok,
    'a write that dropped nothing says nothing of it',
  );
});

test('a card already at its path is refused already-exists, telling a retry to read, and is not sent again', async () => {
  let { result, answer, sent } = await create(LINKED, [
    () => ({ refused: 'already-exists', message: 'Resource already exists' }),
  ]);
  assert.equal(sent.length, 1);
  assert.equal(result.isError, true);
  assert.equal(answer.refused, 'already-exists');
  assert.equal(answer.next, RETRY_NEXT['already-exists']);
});

test('refuses before sending anything: a card without a path, too many cards, two cards at one path, a path outside the workspace', async () => {
  let card = { path: 'Person/ada.json', type: PERSON };
  for (let [label, cards] of [
    ['no path', [{ type: PERSON }]],
    [
      'too many',
      Array.from({ length: MAX_CREATED_CARDS + 1 }, (_, i) => ({
        ...card,
        path: `Person/p${i}.json`,
      })),
    ],
    ['one path twice', [card, { ...card, path: 'Person/ada' }]],
    ['outside', [{ ...card, path: '../other/ada.json' }]],
    ['an endpoint', [{ ...card, path: '_atomic.json' }]],
  ] as const) {
    let { answer, sent } = await create({ workspace: NOTES, cards });
    assert.equal(answer.refused, 'invalid-input', label);
    assert.equal(sent.length, 0, `${label}: nothing is sent`);
  }
});
