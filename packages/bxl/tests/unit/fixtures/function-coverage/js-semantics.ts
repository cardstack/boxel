/**
 * The JavaScript-semantics builtins: `js_truthy`, `js_string`, `js_add` and
 * `js_round`, which translated `computeVia` bodies call to give the value the
 * JavaScript did.
 *
 * Every expected value here is computed by running the JavaScript operation
 * itself — `!!v`, a template literal, `a + b`, `Math.round(v)` — on the same
 * value the program reads, never by calling the helper or writing down what
 * it returned. The value tables are the edge cases where BXL's own rules and
 * JavaScript's part ways: empty strings, `0` and `-0`, `NaN`, `null`, arrays
 * (empty, one element, nested, holding `null`), objects, numeric strings,
 * mixed number and string `+`, and halves and negatives under rounding.
 *
 * Where the JavaScript throws, as it does mixing a `bigint` with a number,
 * the case expects the helper to throw JavaScript's own message.
 *
 * BXL has no `undefined`, so it is not in the tables: a field JavaScript read
 * as `undefined` reaches a translated body as `null`. A `Date` is in its own
 * cases below, because its JavaScript string form depends on the host time
 * zone and the helpers refuse it.
 */
import type { CoverageCase, Expectation } from './case.ts';

const coercionValues: unknown[] = [
  '',
  ' ',
  'abc',
  '0',
  '5',
  '2.5',
  0,
  -0,
  1,
  -1.5,
  1e21,
  NaN,
  Infinity,
  null,
  true,
  false,
  [],
  [0],
  [null],
  [1, 2],
  [[1, 2], 3, null, 'x'],
  [{ a: 1 }],
  {},
  { a: 1 },
  0n,
  10n,
];

const addOperands: unknown[] = [
  1,
  2.5,
  0,
  NaN,
  '1',
  '',
  'a',
  null,
  true,
  false,
  [],
  [1, 2],
  {},
  10n,
];

const roundValues: unknown[] = [
  0.5,
  1.5,
  2.5,
  -0.5,
  -1.5,
  -2.5,
  2.4999,
  -0.4,
  -7.6,
  0.49999999999999994,
  4503599627370495.5,
  1e21,
  NaN,
  -Infinity,
  '2.5',
  '-2.5',
  '',
  ' 3 ',
  'x',
  null,
  true,
  [],
  [3.5],
  [1, 2],
  {},
  10n,
];

// `any`, because these run JavaScript's own operators on arbitrary values.
const jsTruthy = (value: any) => !!value;
const jsString = (value: any) => `${value}`;
const jsAdd = (a: any, b: any) => a + b;
const jsRound = (value: any) => Math.round(value);

/** What running `operation` in JavaScript gives: its value, or its error. */
function javaScriptGives(operation: () => unknown): Expectation {
  try {
    return { expected: operation() };
  } catch (error) {
    const message = (error as Error).message;
    return {
      throws: new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    };
  }
}

// A fixed instant, so the cases agree under every zone the runner sweeps.
const date = new Date('2026-12-21T15:30:00.5Z');

export const jsSemanticsCases: CoverageCase[] = [
  ...coercionValues.map(
    (value): CoverageCase => ({
      covers: 'js_truthy/1',
      source: 'js_truthy(.value)',
      input: { value },
      ...javaScriptGives(() => jsTruthy(value)),
    }),
  ),
  ...coercionValues.map(
    (value): CoverageCase => ({
      covers: 'js_string/1',
      source: 'js_string(.value)',
      input: { value },
      ...javaScriptGives(() => jsString(value)),
    }),
  ),
  ...addOperands.flatMap((left) =>
    addOperands.map(
      (right): CoverageCase => ({
        covers: 'js_add/2',
        source: 'js_add(.left; .right)',
        input: { left, right },
        ...javaScriptGives(() => jsAdd(left, right)),
      }),
    ),
  ),
  ...roundValues.map(
    (value): CoverageCase => ({
      covers: 'js_round/1',
      source: 'js_round(.value)',
      input: { value },
      ...javaScriptGives(() => jsRound(value)),
    }),
  ),
  {
    covers: 'js_add/2',
    // Nested calls, as a translated `"Total: " + Math.round(a + b)` becomes.
    // The whole program is scalar, so this runs on the compiled fast path.
    source: 'js_add("Total: "; js_round(js_add(.a; .b)))',
    input: { a: 1.25, b: '1' },
    expected: jsAdd('Total: ', jsRound(jsAdd(1.25, '1'))),
  },
  {
    covers: 'js_add/2',
    // Commas separate arguments as they do for other helpers. Without the
    // helper dispatch, the comma is jq's and `js_add/1` is not defined.
    source: 'js_add(.a, .b)',
    input: { a: 2, b: '3' },
    expected: jsAdd(2, '3'),
  },
  {
    covers: 'js_truthy/1',
    source: 'js_truthy(.value)',
    input: { value: date },
    expected: jsTruthy(date),
  },
  {
    covers: 'js_round/1',
    // A Date converts to a number as its epoch milliseconds.
    source: 'js_round(.value)',
    input: { value: date },
    expected: jsRound(date),
  },
  {
    covers: 'js_string/1',
    // JavaScript gives the date in the host's zone, which indexing and a
    // viewer's browser don't share, so the helper refuses it.
    source: 'js_string(.value)',
    input: { value: date },
    throws: /host time zone/,
  },
  {
    covers: 'js_string/1',
    // `String([date])` prints the date in the host zone too, so the refusal
    // has to reach a date nested in an array.
    source: 'js_string(.value)',
    input: { value: [1, date] },
    throws: /host time zone/,
  },
  {
    covers: 'js_add/2',
    // `date + 1` converts the date to that same host-zone string.
    source: 'js_add(.value; 1)',
    input: { value: date },
    throws: /host time zone/,
  },
];
