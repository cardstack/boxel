// `boxel_update_cards` with a fake `RealmAccess`: the stored files it takes
// the cards' types from and the write batch it sends, a batch the realm
// refuses for cards that moved, and the inputs it refuses before sending
// anything.
// What the realm does with the batch (merges, the version check under its
// lock) is the realm server's tests' to prove.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_LIMITS } from '../src/limits.ts';
import { NO_DOCS } from '../src/docs.ts';
import {
  realmAccessWith,
  type Outcome,
  type OperationsResults,
  type ReadFileInput,
  type RunOperationsInput,
  type SourceFile,
} from '../src/realm-access.ts';
import type { McpCallReport, McpCaller, ToolContext } from '../src/types.ts';
import {
  MAX_UPDATES,
  STALE_NEXT,
  updateCardsTool,
} from '../src/tools/update-cards.ts';

const WRITER: McpCaller = { scopes: ['boxel:read', 'boxel:write'] };
const PETS = 'https://boxel.example/u/pets/';
const PET_TYPE = { module: `${PETS}pet`, name: 'Pet' };

// One call of the tool: the realm answers a read of a card's stored file
// with `read`, by default a card of `PET_TYPE`, and a write batch with
// `write`, recording every file read and batch it is sent.
async function call(
  args: Record<string, unknown>,
  {
    read = ({ url }: ReadFileInput) => ({
      url,
      contentType: 'application/vnd.card+json',
      content: JSON.stringify({
        data: { type: 'card', meta: { adoptsFrom: PET_TYPE } },
      }),
    }),
    write = (input: RunOperationsInput) => ({
      'atomic:results': operationsOf(input).map((entry, index) => ({
        data: { id: entry.href, meta: { version: `v${index + 2}` } },
      })),
      writeId: input.writeId,
    }),
  }: {
    read?: (input: ReadFileInput) => Outcome<SourceFile>;
    write?: (input: RunOperationsInput) => Outcome<OperationsResults>;
  } = {},
) {
  let reads: ReadFileInput[] = [];
  let batches: RunOperationsInput[] = [];
  let report: McpCallReport = {};
  let context: ToolContext = {
    realmAccess: realmAccessWith({
      async readFile(input) {
        reads.push(input);
        return read(input);
      },
      async runOperations(input) {
        batches.push(input);
        return write(input);
      },
      async indexingErrors(input) {
        return {
          data: [],
          meta: { write: { touchedBy: input.touchedBy, outcome: 'clean' } },
        };
      },
    }),
    limits: DEFAULT_LIMITS,
    docs: NO_DOCS,
    deadline: Date.now() + DEFAULT_LIMITS.callTimeoutMs,
  };
  let result = await updateCardsTool.call(args, WRITER, report, context);
  return {
    result,
    answer: result.structuredContent as Record<string, any>,
    reads,
    batches,
    report,
  };
}

function operationsOf(input: RunOperationsInput) {
  return input.body['boxel:operations'] as {
    href: string;
    data?: Record<string, any>;
  }[];
}

test('reads the cards’ types from their stored files, then sends one batch that enforces every card’s version', async () => {
  let { answer, reads, batches } = await call({
    workspace: PETS,
    updates: [
      {
        path: 'Pet/rex.json',
        attributes: { name: 'Rex', address: { city: 'Bandung' } },
        contentVersion: 'v1',
      },
      {
        path: 'Pet/mittens',
        relationships: {
          owner: null,
          vet: { links: { self: `${PETS}Vet/lee` } },
        },
        contentVersion: 'v7',
      },
    ],
  });

  assert.deepEqual(
    reads.map(({ url }) => url),
    [`${PETS}Pet/rex.json`, `${PETS}Pet/mittens.json`],
    'a `.json` ending names the same card',
  );
  assert.deepEqual(
    batches.map(({ mode }) => mode),
    ['write'],
    'one write batch',
  );
  let [write] = batches;
  assert.equal(write.body['boxel:enforceBaseVersions'], true);
  assert.deepEqual(operationsOf(write), [
    {
      op: 'invoke',
      'boxel:name': 'update',
      href: `${PETS}Pet/rex`,
      data: {
        type: 'card',
        attributes: { name: 'Rex', address: { city: 'Bandung' } },
        meta: { adoptsFrom: PET_TYPE, baseVersion: 'v1' },
      },
    },
    {
      op: 'invoke',
      'boxel:name': 'update',
      href: `${PETS}Pet/mittens`,
      data: {
        type: 'card',
        relationships: {
          owner: { links: { self: null } },
          vet: { links: { self: `${PETS}Vet/lee` } },
        },
        meta: { adoptsFrom: PET_TYPE, baseVersion: 'v7' },
      },
    },
  ]);
  assert.equal(
    write.writeId,
    answer.writeId,
    'the write batch carries the writeId the answer names',
  );
  assert.deepEqual(answer.saved, [
    { path: 'Pet/rex', contentVersion: 'v2' },
    { path: 'Pet/mittens', contentVersion: 'v3' },
  ]);
  assert.equal(answer.checks, 'ok');
});

test('a batch refused for cards that moved names each by its path, with its current version', async () => {
  let { result, answer, report } = await call(
    {
      workspace: PETS,
      updates: [
        { path: 'Pet/rex', attributes: { name: 'Rex' }, contentVersion: 'v1' },
        {
          path: 'Pet/mittens',
          attributes: { name: 'Mittens' },
          contentVersion: 'v1',
        },
        { path: 'Pet/bo', attributes: { name: 'Bo' }, contentVersion: 'v1' },
      ],
    },
    {
      write: () => ({
        refused: 'version-conflict',
        message:
          'entries 1, 2 name base versions their targets have moved from',
        stale: [
          { url: `${PETS}Pet/mittens`, contentVersion: 'v4' },
          { url: `${PETS}Pet/bo` },
        ],
      }),
    },
  );

  assert.equal(result.isError, true);
  assert.equal(report.refused, 'version-conflict');
  assert.deepEqual(answer.stale, [
    { path: 'Pet/mittens', url: `${PETS}Pet/mittens`, contentVersion: 'v4' },
    { path: 'Pet/bo', url: `${PETS}Pet/bo` },
  ]);
  assert.equal(answer.next, STALE_NEXT);
  assert.equal(answer.saved, undefined, 'it claims nothing was saved');
});

test('a file that is not a card document is refused, and nothing is written', async () => {
  let { answer, batches } = await call(
    {
      workspace: PETS,
      updates: [
        { path: 'Pet/rex', attributes: { name: 'Rex' }, contentVersion: 'v1' },
        { path: 'notes', attributes: { title: 'x' }, contentVersion: 'v1' },
      ],
    },
    {
      read: ({ url }) => ({
        url,
        contentType: 'application/json',
        content: url.endsWith('notes.json')
          ? '{ "not": "a card" }'
          : JSON.stringify({ data: { meta: { adoptsFrom: PET_TYPE } } }),
      }),
    },
  );
  assert.equal(answer.refused, 'invalid-input');
  assert.match(answer.message, /notes is not a card/);
  assert.equal(batches.length, 0);
});

test('a read the realm refuses is passed on, naming the card, and nothing is written', async () => {
  let { answer, batches } = await call(
    {
      workspace: PETS,
      updates: [
        { path: 'Pet/gone', attributes: { name: 'x' }, contentVersion: 'v1' },
      ],
    },
    {
      read: () => ({ refused: 'not-found', message: 'there is no such file' }),
    },
  );
  assert.equal(answer.refused, 'not-found');
  assert.match(answer.message, /^Pet\/gone: /);
  assert.equal(answer.next, 'Nothing was written.');
  assert.equal(batches.length, 0);
});

test('refuses, before sending anything, a call it can’t carry out as asked', async () => {
  let update = (path: string, rest: Record<string, unknown> = {}) => ({
    path,
    attributes: { name: 'x' },
    contentVersion: 'v1',
    ...rest,
  });
  for (let [why, updates, pattern] of [
    [
      'one card named twice, once with `.json`',
      [update('Pet/rex'), update('Pet/bo'), update('Pet/rex.json')],
      /Entries 0 and 2 of `updates` name the same card/,
    ],
    [
      'more updates than one call takes',
      Array.from({ length: MAX_UPDATES + 1 }, (_, i) => update(`Pet/p${i}`)),
      /from 1 to 200 entries/,
    ],
    [
      'an update with no version',
      [update('Pet/rex', { contentVersion: undefined })],
      /Entry 0 .*contentVersion/,
    ],
    [
      'an update that names no field',
      [{ path: 'Pet/rex', contentVersion: 'v1' }],
      /Entry 0 .*at least one field/,
    ],
    [
      'a link that is neither a link nor null',
      [update('Pet/rex', { relationships: { owner: `${PETS}Person/ada` } })],
      /relationship owner/,
    ],
    ['a path outside the workspace', [update('../other/Pet/rex')], /\.\./],
  ] as const) {
    let { answer, reads, batches } = await call({
      workspace: PETS,
      updates: updates as unknown as Record<string, unknown>[],
    });
    assert.equal(answer.refused, 'invalid-input', why);
    assert.match(answer.message, pattern, why);
    assert.equal(reads.length + batches.length, 0, `${why}: nothing is sent`);
  }
});
