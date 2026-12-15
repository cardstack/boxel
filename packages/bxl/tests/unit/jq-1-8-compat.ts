import { deepStrictEqual, ok, throws } from 'node:assert';
import { evaluateBxl } from '../../src/index.ts';

// Each expectation below is jq 1.8's answer, unless a case says BXL keeps a
// deliberate difference.

function jq(program: string, input: unknown = null): unknown[] {
  return evaluateBxl(program, input, { readableSyntax: false }).outputs;
}

function readable(program: string, input: unknown = null): unknown[] {
  return evaluateBxl(program, input).outputs;
}

// 1. `if` without `else` means `else .`, with or without `elif`.
deepStrictEqual(jq('[.[] | if . > 1 then "big" end]', [1, 2]), [[1, 'big']]);
deepStrictEqual(
  jq('[.[] | if . > 2 then "big" elif . > 1 then "mid" end]', [1, 2, 3]),
  [[1, 'mid', 'big']],
);
deepStrictEqual(readable('[.[] | if . > 1 then "big" end]', [1, 2]), [
  [1, 'big'],
]);

// 2. `|=` deletes a path whose update yields nothing.
deepStrictEqual(jq('(.[] | select(. == 2)) |= empty', [1, 2, 3]), [[1, 3]]);
deepStrictEqual(jq('.[] |= empty', [1, 2, 3]), [[]]);
deepStrictEqual(jq('(.[] | select(. >= 2)) |= empty', [1, 2, 3, 4]), [[1]]);
deepStrictEqual(jq('.[-1] |= empty', [1, 2, 3]), [[1, 2]]);
deepStrictEqual(jq('(.[0], .[2].a) |= empty', [1, 2, { a: 1 }]), [[2, {}]]);
deepStrictEqual(
  jq('.. |= (if type == "number" and . > 1 then empty else . end)', [
    1,
    [2, 3],
    { a: 4, b: 1 },
  ]),
  [[1, [], { b: 1 }]],
);
// Each update reads the value as the earlier paths left it.
deepStrictEqual(jq('(.a, .a) |= . + 1', { a: 1 }), [{ a: 3 }]);
deepStrictEqual(jq('map_values(empty)', { a: 1, b: 2 }), [{}]);
deepStrictEqual(
  jq('walk(if type == "number" then empty else . end)', [1, [2], { a: 3 }]),
  [[[], {}]],
);

// `..` carries each value's path, and deleting the empty path deletes all.
deepStrictEqual(jq('[path(..)]', [1, [2], { a: 3 }]), [
  [[], [0], [1], [1, 0], [2], [2, 'a']],
]);
deepStrictEqual(jq('delpaths([[]])', [1, 2]), [null]);
deepStrictEqual(jq('delpaths([[-1], [0]])', [1, 2, 3]), [[2]]);
deepStrictEqual(jq('delpaths([[0, 0], [0]])', [[1, 2], 2, 3]), [[2, 3]]);
// An element outside the array deletes nothing, and a path inside a deleted
// value is skipped.
deepStrictEqual(jq('del(.[-4])', [1, 2, 3]), [[1, 2, 3]]);
deepStrictEqual(jq('.[-5] |= empty', [1, 2]), [[1, 2]]);
deepStrictEqual(jq('delpaths([[-5, "a"]])', [1, 2]), [[1, 2]]);
deepStrictEqual(jq('delpaths([["a"], ["a", "x"]])', { a: 1 }), [{}]);
deepStrictEqual(jq('delpaths([[0], [0, "x"]])', [1, 2]), [[2]]);
deepStrictEqual(jq('del(.[0:2], .[1].x)', [1, { x: 1 }, 3]), [[3]]);

// 4. `try`/`catch` hands the handler the error's value, not its message.
deepStrictEqual(jq('try error({a: 1}) catch .a'), [1]);
deepStrictEqual(jq('try error(null) catch .'), [null]);
deepStrictEqual(jq('[.[] | try error catch .]', [1, { a: 1 }]), [
  [1, { a: 1 }],
]);
deepStrictEqual(jq('try error("x") catch .'), ['x']);
// Uncaught, the value is reported as a string.
throws(() => jq('error({a: 1})'), /\{"a":1\}/);

// 5. `E as $x | body` binds all of E up to the nearest `,` or `|`.
deepStrictEqual(jq('[-1 as $x | 1, $x]'), [[1, -1]]);
deepStrictEqual(jq('1 | . + 2 as $x | -$x'), [-3]);
deepStrictEqual(jq('[1 + 2 as $x | $x, 10]'), [[3, 10]]);
deepStrictEqual(jq('[1, 2 as $x | $x * 10]'), [[1, 20]]);
deepStrictEqual(jq('[1 // 2, 3 as $x | $x]'), [[1, 3]]);
deepStrictEqual(jq('[if true then 1 else 2 end as $x | $x]'), [[1]]);
deepStrictEqual(jq('.a = 2 as $x | 5', {}), [5]);
deepStrictEqual(readable('[-1 as $x | 1, $x]'), [[1, -1]]);
deepStrictEqual(readable('1 | . + 2 as $x | -$x'), [-3]);
// A readable LET stays one operand on either side of an operator.
deepStrictEqual(readable('1 + LET(x, 2, x * 10)'), [21]);
deepStrictEqual(readable('LET(x, 2, x * 10) + 1'), [21]);
deepStrictEqual(readable('LET(x, 2, x + 1) * 3'), [9]);

// 6. Deliberate difference: `ltrimstr`/`rtrimstr` keep a blank input blank,
// so a following `// "default"` still applies. jq 1.8 raises an error.
deepStrictEqual(jq('[.[] | ltrimstr("x")]', ['xa', 'b', null]), [
  ['a', 'b', null],
]);
deepStrictEqual(jq('[.[] | rtrimstr("x")]', ['ax', 'b', null]), [
  ['a', 'b', null],
]);
deepStrictEqual(jq('.a | ltrimstr("x") // "none"', {}), ['none']);
throws(() => jq('ltrimstr("a")', 1), /string expected/);

// 7. `last` and `nth` yield nothing for a stream too short.
deepStrictEqual(jq('[last(empty)]'), [[]]);
deepStrictEqual(jq('[last(1, 2, 3)]'), [[3]]);
deepStrictEqual(jq('[last(null)]'), [[null]]);
deepStrictEqual(jq('[nth(5; 1, 2)]'), [[]]);
deepStrictEqual(jq('[nth(1; 1, 2, 3)]'), [[2]]);

// 8. Windows (CRLF) line breaks.
deepStrictEqual(jq('.a\r\n| . + 1', { a: 1 }), [2]);

// 9. A fractional index names the element its integer part does; a fractional
// slice widens to whole elements.
deepStrictEqual(jq('.[1.7]', [10, 20, 30]), [20]);
deepStrictEqual(jq('.[-1.7]', [10, 20, 30]), [30]);
deepStrictEqual(jq('.[1.5] = 9', [10, 20, 30]), [[10, 9, 30]]);
deepStrictEqual(jq('del(.[1.5])', [10, 20, 30]), [[10, 30]]);
deepStrictEqual(jq('getpath([1.5])', [10, 20, 30]), [20]);
deepStrictEqual(jq('has(1.5)', [10, 20, 30]), [true]);
deepStrictEqual(jq('has(-1)', [10, 20, 30]), [false]);
deepStrictEqual(jq('.[1.2:2.8]', [10, 20, 30]), [[20, 30]]);
deepStrictEqual(jq('.[1.7:3.2]', 'abcde'), ['bcd']);

// 10. `$__loc__` is where it is written.
deepStrictEqual(jq('$__loc__'), [{ file: '<top-level>', line: 1 }]);
deepStrictEqual(jq('1 |\n$__loc__ | .line'), [2]);

// Deliberate difference: `tonumber` accepts surrounding spaces.
deepStrictEqual(jq('" 1 " | tonumber'), [1]);

ok(true);
console.log('jq 1.8 compatibility: passed');
