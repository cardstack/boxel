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

// The operands for `-`, `*`, `/`, `%`, `<`, `<=`, `Math.pow`, `Math.max` and
// `Math.min`: zero divisors and
// remainders of fractions, `null` and booleans as numbers, numeric and
// non-numeric strings, strings compared with strings (by UTF-16 code unit, so
// an astral character sorts below U+FFFF), and bigints alone and mixed.
const arithmeticOperands: unknown[] = [
  5.5,
  -5,
  2,
  0,
  -0,
  NaN,
  Infinity,
  null,
  true,
  '3',
  '10',
  '9',
  'a',
  '',
  '\u{1F600}',
  '\uffff',
  [],
  [4],
  {},
  10n,
  3n,
  0n,
];

// `any`, because these run JavaScript's own operators on arbitrary values.
const jsTruthy = (value: any) => !!value;
const jsString = (value: any) => `${value}`;
const jsAdd = (a: any, b: any) => a + b;
const jsRound = (value: any) => Math.round(value);
const mathFunctions: [string, (value: any) => unknown][] = [
  ['js_floor', (value) => Math.floor(value)],
  ['js_ceil', (value) => Math.ceil(value)],
  ['js_abs', (value) => Math.abs(value)],
];
const binaryOperators: [string, (a: any, b: any) => unknown][] = [
  ['js_pow', (a, b) => Math.pow(a, b)],
  ['js_max', (a, b) => Math.max(a, b)],
  ['js_min', (a, b) => Math.min(a, b)],
  ['js_sub', (a, b) => a - b],
  ['js_mul', (a, b) => a * b],
  ['js_div', (a, b) => a / b],
  ['js_mod', (a, b) => a % b],
  ['js_lt', (a, b) => a < b],
  ['js_le', (a, b) => a <= b],
];

const isObject = (value: unknown) =>
  value !== null && typeof value === 'object';

// The string methods, with arguments that JavaScript reads from the end,
// swaps, truncates, converts or takes as a pattern. A method an array has too
// also runs on the arrays.
const methodStrings: unknown[] = [
  '',
  ' a b\u00a0\n',
  'abcabc',
  'a\u{1F600}b',
  'Stra\u00dfe \u0130',
  'null,5,',
];
const methodArrays: unknown[] = [
  [],
  ['a', 'b', 'a'],
  [5, '5', null, NaN, -0, true, 10n],
  [[1], { a: 1 }],
];
// Lists to sort by what they hold: text that converts from other kinds, equal
// elements, and strings whose order differs between code units and a locale.
const sortLists: unknown[][] = [
  ...(methodArrays as unknown[][]),
  [10, 9, 1, 100, -1],
  ['b', 'B', 'a', '\u00e9', 'f', '\u{1F600}', '\uffff', '', 'a'],
  [true, null, 'n', 'o', { a: 1 }, [2, 1], [2, 0]],
  [3n, 20n, 1n],
  ['only'],
];
const rows = (keys: unknown[][]) => keys.map((key, id) => ({ id, key }));
const sortRows: { id: number; key: unknown[] }[][] = [
  rows([
    [2, 'b'],
    [1, 'b'],
    [2, 'a'],
    [null, 'c'],
    ['1', 'B'],
    ['x', 'a'],
  ]),
  rows([
    ['10', 'e'],
    ['9', '\u00e9'],
    [NaN, 'f'],
    [true, 'E'],
    [[5], 'e'],
  ]),
  rows([
    [1, 'z'],
    [1, 'y'],
    [1, 'z'],
    [0, 'x'],
  ]),
  rows([
    [2n, 'a'],
    [1n, 'b'],
  ]),
  rows([
    [2n, 'a'],
    [1, 'b'],
  ]),
  rows([
    [1, 'a'],
    [2, 5],
  ]),
  rows([[1, null]]),
  // Long enough that JavaScript's sort merges runs.
  rows(
    Array.from({ length: 100 }, (_, i) => [(i * 37) % 10, `k${(i * 7) % 3}`]),
  ),
  [],
];
const lessThan = (a: any, b: any) => (a < b ? -1 : a > b ? 1 : 0);
const sortOrders: [string, (a: any[], b: any[]) => any][] = [
  ['a - b || b - a', ([a, c], [b, d]) => a - b || d - c],
  ['b - a || a < b', ([a, c], [b, d]) => b - a || lessThan(c, d)],
  ['a < b || b < a', ([a, c], [b, d]) => lessThan(a, b) || lessThan(d, c)],
  [
    'a - b || a.localeCompare(b)',
    ([a, c], [b, d]) => a - b || c.localeCompare(d, 'en-US'),
  ],
  [
    'b - a || b.localeCompare(a)',
    ([a, c], [b, d]) => b - a || d.localeCompare(c, 'en-US'),
  ],
];
const positions: unknown[] = [0, 1, -2, 1.9, 99, NaN, Infinity, null, '1', []];
const texts: unknown[] = ['', 'a', 'b', ',', 'null', '$&', '$$', 5, null, [5]];
const stringMethods: {
  name: string;
  method: string;
  args?: unknown[][];
  onArrays?: boolean;
}[] = [
  { name: 'js_trim', method: 'trim' },
  { name: 'js_upper', method: 'toUpperCase' },
  { name: 'js_lower', method: 'toLowerCase' },
  {
    name: 'js_slice',
    method: 'slice',
    args: [positions, positions],
    onArrays: true,
  },
  { name: 'js_substring', method: 'substring', args: [positions, positions] },
  { name: 'js_split', method: 'split', args: [texts, [0, 2, -1, null]] },
  {
    name: 'js_includes',
    method: 'includes',
    args: [
      ['', 'a', 5, '5', NaN, 0, null, true, 10n],
      [0, 1, -1, null],
    ],
    onArrays: true,
  },
  {
    name: 'js_index_of',
    method: 'indexOf',
    args: [
      ['', 'a', 'b', 5, '5', NaN, 0, null, true, 10n],
      [0, 1, -1, 99, null],
    ],
    onArrays: true,
  },
  {
    name: 'js_starts_with',
    method: 'startsWith',
    args: [texts, [0, 1, -1, null]],
  },
  {
    name: 'js_ends_with',
    method: 'endsWith',
    args: [texts, [0, 1, 99, null]],
  },
  {
    name: 'js_pad_start',
    method: 'padStart',
    args: [
      [0, 8, 9.9, -1, NaN, null, '8'],
      ['', '0', 'ab', 5, null],
    ],
  },
  { name: 'js_replace', method: 'replace', args: [texts, texts] },
];

/** Every choice of one value from each list. */
function choices(lists: unknown[][]): unknown[][] {
  return lists.reduce<unknown[][]>(
    (chosen, list) =>
      chosen.flatMap((values) => list.map((value) => [...values, value])),
    [[]],
  );
}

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

/**
 * `javaScriptGives` for a sort. A key that has no `localeCompare` is refused in
 * BXL's words, since JavaScript names the variable it was called on.
 */
function sortGives(operation: () => unknown): Expectation {
  const gives = javaScriptGives(operation);
  return 'throws' in gives && /localeCompare/.test(String(gives.throws))
    ? { throws: /localeCompare is called on a string/ }
    : gives;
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
  ...coercionValues.map(
    (value): CoverageCase => ({
      covers: 'js_number/1',
      source: 'js_number(.value)',
      input: { value },
      ...javaScriptGives(() => Number(value)),
    }),
  ),
  ...coercionValues.map(
    (value): CoverageCase => ({
      covers: 'js_neg/1',
      source: 'js_neg(.value)',
      input: { value },
      ...javaScriptGives(() => -(value as any)),
    }),
  ),
  ...mathFunctions.flatMap(([name, fn]) =>
    roundValues.map(
      (value): CoverageCase => ({
        covers: `${name}/1`,
        source: `${name}(.value)`,
        input: { value },
        ...javaScriptGives(() => fn(value)),
      }),
    ),
  ),
  ...binaryOperators.flatMap(([name, operator]) =>
    arithmeticOperands.flatMap((left) =>
      arithmeticOperands.map(
        (right): CoverageCase => ({
          covers: `${name}/2`,
          source: `${name}(.left; .right)`,
          input: { left, right },
          ...javaScriptGives(() => operator(left, right)),
        }),
      ),
    ),
  ),
  ...[
    'Sample',
    '',
    '\u{1F600}',
    ['first', 'second'],
    [],
    { '0': 'zero', '1': null },
    {},
    5,
    true,
    null,
    date,
  ].flatMap((value) =>
    [0, 1].map(
      (index): CoverageCase => ({
        covers: 'js_index/2',
        source: `js_index(.value; ${index})`,
        input: { value },
        // An index into `null` is `null` here, as BXL reads a property of
        // `null`, where JavaScript throws.
        expected: value == null ? null : ((value as any)[index] ?? null),
      }),
    ),
  ),
  ...[
    { constructor: 'own', '0': 'zero', '1.5': 'half', true: 'yes', null: 'no' },
    ['first', 'second'],
    'Sample',
  ].flatMap((value) =>
    ['constructor', '0', '00', 'length', '', 0, -0, 1.5, -1, NaN, true, null]
      .concat([10n, ['0'], [], {}] as any[])
      // The keys only a prototype holds are below.
      .filter(
        (key) => key !== 'constructor' || Object.hasOwn(Object(value), key),
      )
      .map(
        (key): CoverageCase => ({
          covers: 'js_index/2',
          source: 'js_index(.value; .key)',
          input: { value, key },
          expected: (value as any)[key as any] ?? null,
        }),
      ),
  ),
  ...['toString', 'constructor', '__proto__'].flatMap((key) =>
    [{}, [], 'Sample', 5].map(
      (value): CoverageCase => ({
        covers: 'js_index/2',
        // Only a property of the value's own is read, where JavaScript goes
        // on to its prototype.
        source: 'js_index(.value; .key)',
        input: { value, key },
        expected: null,
      }),
    ),
  ),
  {
    covers: 'js_index/2',
    source: 'js_index(.value; .key)',
    input: { value: {}, key: date },
    throws: /host time zone/,
  },
  ...[
    [],
    ['a'],
    ['a', 'b', 'c'],
    ['a', null, ''],
    [1.5, true, 10n, NaN],
    [[1, 2], [3], { a: 1 }],
  ].flatMap((value) =>
    [', ', '', ',', null, 0].map(
      (separator): CoverageCase => ({
        covers: 'js_join/2',
        source: 'js_join(.value; .separator)',
        input: { value, separator },
        expected: value.join(separator as any),
      }),
    ),
  ),
  ...[...methodArrays, ...methodStrings].map(
    (value): CoverageCase => ({
      covers: 'js_spread/1',
      source: 'js_spread(.value)',
      input: { value },
      expected: [...(value as any)],
    }),
  ),
  ...[null, 5, true, { '0': 'a' }, date].map(
    (value): CoverageCase => ({
      covers: 'js_spread/1',
      source: 'js_spread(.value)',
      input: { value },
      // JavaScript throws too: none of these can be spread.
      throws: /js_spread takes a list or a string/,
    }),
  ),
  ...[
    [],
    [1, [2, [3, [4, []]]], null, 'ab', { a: [1] }],
    [[[[]]], [[null]]],
  ].flatMap((value) =>
    [0, 1, 1.9, 2, -1, Infinity, NaN, null, '2'].map(
      (depth): CoverageCase => ({
        covers: 'js_flat/2',
        source: 'js_flat(.value; .depth)',
        input: { value, depth },
        ...javaScriptGives(() => (value as any[]).flat(depth as any)),
      }),
    ),
  ),
  ...sortLists.map(
    (value): CoverageCase => ({
      covers: 'js_sort/1',
      source: 'js_sort(.value)',
      input: { value },
      expected: [...value].sort(),
    }),
  ),
  ...sortOrders.flatMap(([order, compare]) =>
    sortRows.map(
      (value): CoverageCase => ({
        covers: 'js_sort/3',
        source: 'js_sort(.value; [.value[] as $row | $row.key]; .order)',
        input: { value, order },
        ...sortGives(() => [...value].sort((a, b) => compare(a.key, b.key))),
      }),
    ),
  ),
  {
    covers: 'js_sort/3',
    // A Date compares as its epoch milliseconds.
    source: 'js_sort(.value; [.value[] | [.]]; "b - a")',
    input: { value: [new Date(0), date] },
    expected: [date, new Date(0)],
  },
  {
    covers: 'js_sort/1',
    // JavaScript compares dates as host-zone text.
    source: 'js_sort(.value)',
    input: { value: [date, date] },
    throws: /host time zone/,
  },
  ...['a - c', '', 'constructor'].map(
    (order): CoverageCase => ({
      covers: 'js_sort/3',
      source: 'js_sort([1, 2]; [[1], [2]]; .order)',
      input: { order },
      throws: /js_sort has no order/,
    }),
  ),
  ...['[[1]]', '[1, 2]', '[[1, 1], [2, 2]]', '1'].map(
    (keys): CoverageCase => ({
      covers: 'js_sort/3',
      source: `js_sort([1, 2]; ${keys}; "a - b")`,
      input: {},
      throws: /js_sort takes a list of keys for each element/,
    }),
  ),
  ...(
    [
      ['js_flat/2', 'js_flat(.value; 1)'],
      ['js_sort/1', 'js_sort(.value)'],
      ['js_sort/3', 'js_sort(.value; []; "a - b")'],
    ] as const
  ).flatMap(([covers, source]): CoverageCase[] => [
    // Optional chaining skips the method.
    { covers, source, input: { value: null }, expected: null },
    // None of these has the method to call in JavaScript.
    ...['ab', 5, { a: 1 }].map((value) => ({
      covers,
      source,
      input: { value },
      throws: /takes an array/,
    })),
  ]),
  ...[null, 'ab', { '0': 'a' }].map(
    (value): CoverageCase => ({
      covers: 'js_join/2',
      // None of these has a `join` to call in JavaScript.
      source: 'js_join(.value; ",")',
      input: { value },
      throws: /js_join takes an array/,
    }),
  ),
  {
    covers: 'js_join/2',
    // A date's string form depends on the host zone, inside a list as well.
    source: 'js_join(.value; ",")',
    input: { value: ['a', date] },
    throws: /host time zone/,
  },
  ...arithmeticOperands.flatMap((left) =>
    arithmeticOperands.map(
      (right): CoverageCase => ({
        covers: 'js_eq/2',
        source: 'js_eq(.left; .right)',
        input: { left, right },
        ...(isObject(left) && isObject(right)
          ? { throws: /js_eq cannot compare two objects/ }
          : { expected: left === right }),
      }),
    ),
  ),
  {
    covers: 'js_eq/2',
    // A date is an object to JavaScript, whatever text it holds.
    source: 'js_eq(.date; .text)',
    input: { date, text: date.toISOString() },
    expected: false,
  },
  ...stringMethods.flatMap(({ name, method, args = [], onArrays }) =>
    // Only `replace` needs its last argument.
    (args.length === 0 || name === 'js_replace'
      ? [args]
      : [args.slice(0, 1), args]
    ).flatMap((lists) => {
      const covers = `${name}/${lists.length + 1}`;
      const params = lists.map((_, i) => `; .args[${i}]`).join('');
      const source = `${name}(.value${params})`;
      return [
        ...[...methodStrings, ...(onArrays ? methodArrays : [])].flatMap(
          (value) =>
            choices(lists).map(
              (given): CoverageCase => ({
                covers,
                source,
                input: { value, args: given },
                // A `null` to look for may have been `undefined`, which
                // JavaScript wouldn't find in a list that holds `null`.
                ...((name === 'js_includes' || name === 'js_index_of') &&
                given[0] === null &&
                Array.isArray(value) &&
                value.includes(null)
                  ? { throws: /`undefined` from `null`/ }
                  : javaScriptGives(() => (value as any)[method](...given))),
              }),
            ),
        ),
        // Optional chaining skips the method.
        {
          covers,
          source,
          input: { value: null, args: lists.map(() => 1) },
          expected: null,
        },
        // None of these has the method to call in JavaScript.
        ...[5, true, { a: 1 }, date, ...(onArrays ? [] : [['a']])].map(
          (value): CoverageCase => ({
            covers,
            source,
            input: { value, args: lists.map(() => 1) },
            throws: new RegExp(`${name} takes a string`),
          }),
        ),
      ];
    }),
  ),
  ...[
    ...methodStrings,
    ...methodArrays,
    { length: 4 },
    { length: null },
    { length: { unit: 'cm' } },
    { a: 1 },
    5,
    true,
    10n,
    date,
    null,
  ].map(
    (value): CoverageCase => ({
      covers: 'js_length/1',
      source: 'js_length(.value)',
      input: { value },
      expected: (value as any)?.length ?? null,
    }),
  ),
  {
    covers: 'js_includes/2',
    // JavaScript finds an object by identity, which is gone from the input.
    source: 'js_includes(.value; .search)',
    input: { value: [1, { a: 1 }], search: { a: 1 } },
    throws: /by identity/,
  },
  {
    covers: 'js_includes/2',
    // An object equals no primitive, so no identity is needed.
    source: 'js_includes(.value; .search)',
    input: { value: ['5'], search: ['5'] },
    expected: ['5'].includes(['5'] as any),
  },
  {
    covers: 'js_split/2',
    // A date's string form depends on the host zone, as an argument as well.
    source: 'js_split(.value; .separator)',
    input: { value: 'a', separator: date },
    throws: /host time zone/,
  },
  {
    covers: 'js_pad_start/2',
    // Stops at the runtime limit, before the text is built.
    source: 'js_pad_start("a"; 1e10)',
    input: {},
    throws: /allocation runtime limit/,
  },
  {
    covers: 'js_sub/2',
    // Two dates subtract as their epoch milliseconds, as JavaScript does.
    source: 'js_sub(.later; .earlier)',
    input: { later: date, earlier: new Date('2026-12-20T15:30:00Z') },
    expected: (date as any) - (new Date('2026-12-20T15:30:00Z') as any),
  },
  {
    covers: 'js_lt/2',
    // `>` is `js_lt` with its sides swapped, nested as a translation does.
    source: 'js_lt(js_mul(.price; .quantity); 100)',
    input: { price: '12.5', quantity: null },
    expected: ('12.5' as any) * (null as any) < 100,
  },
];
