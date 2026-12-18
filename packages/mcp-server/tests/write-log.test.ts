// The in-memory write log: a writeId resolves only for the connection that
// made the write, for as long as the log keeps it.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCaller } from '../src/types.ts';
import { inMemoryWriteLog, noWrites } from '../src/write-log.ts';

interface Caller extends McpCaller {
  connection: string;
}

const ALICE: Caller = { scopes: ['boxel:write'], connection: 'alice' };
const BOB: Caller = { scopes: ['boxel:write'], connection: 'bob' };
const NOTES = { workspace: 'https://boxel.example/alice/notes/' };
const PLANS = { workspace: 'https://boxel.example/alice/plans/' };

function log(
  options: { ttlMs?: number; maxWrites?: number; now?: () => number } = {},
) {
  return inMemoryWriteLog<Caller>({
    connectionOf: (caller) => caller.connection,
    ...options,
  });
}

test('finds the workspace of each write the connection made, and leaves out the rest', () => {
  let writes = log();
  writes.record(ALICE, 'w1', NOTES);
  writes.record(ALICE, 'w2', PLANS);
  assert.deepEqual(
    writes.find(ALICE, ['w2', 'w1', 'w9']),
    new Map([
      ['w2', PLANS],
      ['w1', NOTES],
    ]),
  );
});

test("never resolves another connection's write", () => {
  let writes = log();
  writes.record(ALICE, 'w1', NOTES);
  assert.equal(writes.find(BOB, ['w1']).size, 0);
});

test('forgets a write once it is older than the time it keeps writes', () => {
  let at = 0;
  let writes = log({ ttlMs: 1000, now: () => at });
  writes.record(ALICE, 'w1', NOTES);
  at = 999;
  writes.record(ALICE, 'w2', PLANS);
  assert.equal(writes.find(ALICE, ['w1', 'w2']).size, 2);
  at = 1000;
  assert.deepEqual(writes.find(ALICE, ['w1', 'w2']), new Map([['w2', PLANS]]));
});

test('forgets the oldest write once it holds as many as it keeps', () => {
  let writes = log({ maxWrites: 2 });
  writes.record(ALICE, 'w1', NOTES);
  writes.record(ALICE, 'w2', NOTES);
  writes.record(ALICE, 'w1', PLANS);
  writes.record(ALICE, 'w3', NOTES);
  assert.deepEqual(
    writes.find(ALICE, ['w1', 'w2', 'w3']),
    new Map([
      ['w1', PLANS],
      ['w3', NOTES],
    ]),
    'recording a write again makes it the newest',
  );
});

test('a log that holds no write finds none', () => {
  let writes = noWrites<Caller>();
  writes.record(ALICE, 'w1', NOTES);
  assert.equal(writes.find(ALICE, ['w1']).size, 0);
});
