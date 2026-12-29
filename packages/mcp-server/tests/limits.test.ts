// The size limit's helpers, and how a refusal tells the model what to do
// next.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  boundedResult,
  DEFAULT_LIMITS,
  resultTextBytes,
} from '../src/limits.ts';
import { refusedResult } from '../src/tool-results.ts';
import type { McpCallReport } from '../src/types.ts';

const ITEMS = Array.from({ length: 50 }, (_, index) => ({
  id: `card-${index}`,
  title: `A card numbered ${index}, with a title long enough to count`,
}));

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

test('a list that fits is answered whole, marked not truncated', () => {
  let report: McpCallReport = {};
  let result = boundedResult(
    { cards: ITEMS, total: 50 },
    'cards',
    report,
    DEFAULT_LIMITS,
  );
  assert.deepEqual(result.structuredContent, {
    cards: ITEMS,
    total: 50,
    truncated: false,
  });
  assert.equal(report.truncated, false);
});

test('a list over the limit keeps as many of its first items as fit', () => {
  for (let limit of [200, 1000, 2500, bytes(ITEMS) - 1]) {
    let report: McpCallReport = {};
    let result = boundedResult({ cards: ITEMS, total: 50 }, 'cards', report, {
      resultBytes: limit,
    });
    let value = result.structuredContent as {
      cards: typeof ITEMS;
      total: number;
      truncated: boolean;
    };
    let kept = value.cards.length;
    assert.ok(kept < ITEMS.length, `cut at ${limit}`);
    assert.deepEqual(
      value.cards,
      ITEMS.slice(0, kept),
      'the first items, in order',
    );
    assert.equal(value.total, 50, 'the rest of the value is kept');
    assert.equal(value.truncated, true);
    assert.equal(report.truncated, true);
    assert.ok(resultTextBytes(result) <= limit, 'it fits');
    assert.ok(
      bytes({ ...value, cards: ITEMS.slice(0, kept + 1) }) > limit,
      'one more item would not fit',
    );
  }
});

test('a value too large without any of its list keeps none, for the handler to refuse', () => {
  let report: McpCallReport = {};
  let result = boundedResult(
    { cards: ITEMS, note: 'x'.repeat(500) },
    'cards',
    report,
    { resultBytes: 100 },
  );
  assert.deepEqual(
    (result.structuredContent as { cards: unknown[] }).cards,
    [],
  );
  assert.equal(report.truncated, true);
  assert.ok(resultTextBytes(result) > 100);
});

test('a result is measured by its JSON value, once, or by its text when it has none', () => {
  let value = { title: 'é' };
  assert.equal(
    resultTextBytes({
      structuredContent: value,
      content: [{ type: 'text', text: JSON.stringify(value) }],
    }),
    bytes(value),
  );
  assert.equal(
    resultTextBytes({
      content: [
        { type: 'text', text: 'ab' },
        { type: 'text', text: 'é' },
      ],
    }),
    4,
  );
});

test('a refusal passes on what to do next and when to call again', () => {
  let report: McpCallReport = {};
  let result = refusedResult(
    {
      refused: 'rate-limited',
      message: 'This connection has made more calls than its limit allows.',
      next: 'Wait 12 seconds, then call this tool again.',
      retryAfterSeconds: 12,
    },
    report,
  );
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, {
    refused: 'rate-limited',
    message: 'This connection has made more calls than its limit allows.',
    next: 'Wait 12 seconds, then call this tool again.',
    retryAfterSeconds: 12,
  });
  assert.equal(report.refused, 'rate-limited');
});
