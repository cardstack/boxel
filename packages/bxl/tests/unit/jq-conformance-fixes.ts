import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { runNativeJq, type NativeRuntimeLimits } from '../../src/index.ts';

// Each expectation below is jq 1.7.1's answer.

function outputs(
  program: string,
  input: unknown = null,
  runtimeLimits?: NativeRuntimeLimits,
): unknown[] {
  return runNativeJq(program, input, { runtimeLimits }).outputs;
}

function attempt(
  program: string,
  input: unknown,
  runtimeLimits?: NativeRuntimeLimits,
  readableSyntax?: boolean,
): { outputs?: unknown[]; error?: unknown } {
  try {
    const run = runNativeJq(program, input, { runtimeLimits, readableSyntax });
    return { outputs: run.outputs, error: (run as { error?: unknown }).error };
  } catch (error) {
    return { error };
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// For a test of another limit whose program runs long enough that a busy
// machine could take it past the default `maxMillis`.
const STOPPED_CLOCK: NativeRuntimeLimits = { clock: () => 0 };

// 1. Object lookups must not see Object.prototype.
deepStrictEqual(outputs('{"a":1} | .["toString"] | type'), ['null']);
deepStrictEqual(outputs('{"a":1} | has("toString")'), [false]);
deepStrictEqual(outputs('{} | .constructor | type'), ['null']);
deepStrictEqual(outputs('.toString | type', { a: 1 }), ['null']);
deepStrictEqual(outputs('.toString', { a: 1 }), [null]);
deepStrictEqual(outputs('{a:1} | {x: .toString}'), [{ x: null }]);
deepStrictEqual(outputs('{"constructor": 5} | .constructor'), [5]);
deepStrictEqual(outputs('{"constructor": 5} | has("constructor")'), [true]);
deepStrictEqual(outputs('{} | getpath(["toString"])'), [null]);
deepStrictEqual(outputs('{} | setpath(["__proto__","polluted"]; 1) | tojson'), [
  '{"__proto__":{"polluted":1}}',
]);
deepStrictEqual(
  outputs('{} | setpath(["__proto__","polluted"]; 1) | .["__proto__"]'),
  [{ polluted: 1 }],
);
strictEqual(
  ({} as { polluted?: unknown }).polluted,
  undefined,
  'Object.prototype must not be polluted by a path write',
);
deepStrictEqual(outputs('{} | del(.toString) | tojson'), ['{}']);
deepStrictEqual(outputs('{"a":{"b":1}} | .a.toString'), [null]);
deepStrictEqual(outputs('{"a":{"b":1}} | .a.b'), [1]);

// 2. Keywords are fields when they follow the dot directly.
deepStrictEqual(outputs('.label', { label: 7 }), [7]);
deepStrictEqual(outputs('.if', { if: 1 }), [1]);
deepStrictEqual(outputs('.end', { end: 2 }), [2]);
deepStrictEqual(outputs('.reduce', { reduce: 3 }), [3]);
deepStrictEqual(outputs('.as', { as: 4 }), [4]);
deepStrictEqual(outputs('{label: 1}'), [{ label: 1 }]);
deepStrictEqual(outputs('.label as $l | $l', { label: 7 }), [7]);
deepStrictEqual(outputs('. as $x | $x', 9), [9]);
deepStrictEqual(outputs('[1,2] | reduce .[] as $x (0; . + $x)'), [3]);
deepStrictEqual(outputs('.a.label', { a: { label: 'x' } }), ['x']);
deepStrictEqual(outputs('.[] | .label', [{ label: 1 }, { label: 2 }]), [1, 2]);

// 3. An escaped backslash before a parenthesis is not interpolation.
deepStrictEqual(outputs('"a(b)" | test("\\\\(")'), [true]);
deepStrictEqual(outputs('"\\\\("'), ['\\(']);
deepStrictEqual(outputs('"\\\\\\\\("'), ['\\\\(']);
deepStrictEqual(outputs('"\\(1)"'), ['1']);
deepStrictEqual(outputs('"x\\\\(y) \\(1 + 1)"'), ['x\\(y) 2']);

// 4. \u escapes, including a surrogate pair and the JSON solidus escape.
deepStrictEqual(outputs('"\\u0060"'), ['`']);
deepStrictEqual(outputs('"caf\\u00e9"'), ['café']);
deepStrictEqual(outputs('"\\ud83d\\ude00"'), ['😀']);
deepStrictEqual(outputs('"a\\/b"'), ['a/b']);
// The jq tokenizer rejects a short escape. (The readable pre-pass keeps a
// malformed escape as text, so this is checked on the plain jq route.)
ok(
  /hex digits/.test(
    message(
      (() => {
        try {
          runNativeJq('"\\u12"', null, { readableSyntax: false });
          return undefined;
        } catch (error) {
          return error;
        }
      })(),
    ),
  ),
);

// 5. The millisecond limit measures the configured clock, not host load.
const heavy = '[range(30000)] | length';
deepStrictEqual(
  outputs(heavy, null, { maxMillis: 1, clock: () => 0 }),
  [30000],
  'a clock that does not advance never trips the wall-clock limit',
);
let ticks = 0;
const tripped = attempt(heavy, null, {
  maxMillis: 1,
  clock: () => (ticks += 10),
});
ok(tripped.error, 'an advancing clock still enforces maxMillis');
ok(/maxMillis|runtime limit/.test(message(tripped.error)));
deepStrictEqual(
  outputs(heavy, null, { maxMillis: 60_000, clock: 'cpu' }),
  [30000],
  'the cpu clock runs a step-bounded program',
);

// The allocation limit caps each value, not the sum of every value a run
// makes, so building a value step by step costs only its final size.
deepStrictEqual(
  outputs(
    'reduce range(0; 2000) as $i ({}; . + {($i | tostring): $i}) | length',
    null,
    { ...STOPPED_CLOCK, maxAllocation: 200_000 },
  ),
  [2000],
  'an object grown key by key fits a limit far below the sum of its versions',
);
ok(
  /allocation runtime limit/.test(
    message(attempt('"x" * 200000', null, { maxAllocation: 200_000 }).error),
  ),
  'a value over the allocation limit is refused before it is built',
);

// Patterns run on RE2 but match what JavaScript's RegExp would where the two
// read the same text differently.
deepStrictEqual(outputs('[.[] | test("\\\\s")]', ['\u00a0', '\u000b', 'x']), [
  [true, true, false],
]);
deepStrictEqual(
  outputs('[.[] | [test("[\\\\S]"), test("[^\\\\S]")]]', ['\u00a0', 'x']),
  [
    [
      [false, true],
      [true, false],
    ],
  ],
);
deepStrictEqual(outputs('test("a.b")', 'a\rb'), [false]);
deepStrictEqual(outputs('test("a.b"; "s")', 'a\rb'), [true]);
deepStrictEqual(outputs('[test("[^]"), test("[]")]', '\n'), [[true, false]]);

// A regex is refused before it compiles when its repeats would make a program
// too large to compile quickly, however short its text.
ok(
  /too large a regex/.test(
    message(attempt('test("(?:a{0,1000}){0,30}")', 'a').error),
  ),
  'a pattern whose repeats multiply is refused before it compiles',
);
deepStrictEqual(outputs('test("^a{0,100}$")', 'aaa'), [true]);
// A format that writes many characters per character it reads is charged for
// its output before it builds it.
ok(
  /allocation runtime limit/.test(
    message(attempt('@uri', '/'.repeat(5_000_000)).error),
  ),
  '@uri is refused before it builds an output over the limit',
);

// 6. gsub replaces every occurrence and exposes named captures to the
//    replacement. It builds its result in one pass over the matches, so
//    long text doesn't exhaust the stack, a `^` anchor matches only at the
//    start of the input, a replacement that emits several values yields
//    one result per value, and a flag the caller repeats is accepted.
deepStrictEqual(outputs('"abc123def456ghi" | gsub("[0-9]"; "")'), [
  'abcdefghi',
]);
deepStrictEqual(outputs('"a-b-c" | gsub("-"; "+")'), ['a+b+c']);
deepStrictEqual(
  outputs(
    '"2026-09-15" | gsub("(?<y>\\\\d{4})-(?<m>\\\\d{2})"; "\\(.m)/\\(.y)")',
  ),
  ['09/2026-15'],
);
const sentence = 'The kids are working on fractions today. ';
const spacedOut = sentence.replace(/ /g, ' \t  ').repeat(120);
// jq defines `gsub` as a loop over its matches, which can take longer than
// the default `maxMillis` at this size, so this case gets a larger clock.
deepStrictEqual(
  outputs('gsub("\\\\s+"; " ")', spacedOut, { maxMillis: 10_000 }),
  [sentence.repeat(120)],
  'gsub over ~7,400 characters with 840 matches',
);
deepStrictEqual(outputs('"aaa" | gsub("^a"; "")'), ['aa']);
deepStrictEqual(outputs('"abab" | gsub("b"; "X", "Y")'), ['aXaX', 'aYaY']);
deepStrictEqual(outputs('"ab" | gsub(""; "-")'), ['-a-b-']);
deepStrictEqual(outputs('"abab" | sub("b"; "X")'), ['aXab']);
deepStrictEqual(outputs('"abab" | gsub("b"; empty)'), ['abab']);
deepStrictEqual(outputs('"AaA" | gsub("a"; "X"; "gi")'), ['XXX']);
deepStrictEqual(outputs('"AaA" | gsub("a"; "X"; "g")'), ['AXA']);
deepStrictEqual(outputs('[("aa" | match("a"; "gg") | .offset)]'), [[0, 1]]);

// 7. strftime honours the `-` no-padding flag and names format errors.
const march4 = 1741046400; // 2025-03-04T00:00:00Z
deepStrictEqual(outputs(`${march4} | strftime("%-d")`), ['4']);
deepStrictEqual(outputs(`${march4} | strftime("%d")`), ['04']);
deepStrictEqual(outputs(`${march4} | strftime("%-m/%-d/%Y")`), ['3/4/2025']);
deepStrictEqual(outputs(`${march4} | strftime("%-H:%-M:%-S")`), ['0:0:0']);
deepStrictEqual(outputs(`${march4} | strftime("%-j")`), ['63']);
deepStrictEqual(outputs(`${march4} | strftime("%e")`), [' 4']);
deepStrictEqual(outputs(`${march4} | gmtime | strftime("%-d")`), ['4']);
ok(
  /format directive: %Q/.test(
    message(attempt(`${march4} | strftime("%Q")`, null).error),
  ),
  'a bad directive is reported as a format error',
);

// 8. Builtins that jq defines as one recursive call per iteration (`until`,
//    `while`, `repeat`, `recurse` and `range/3`, which `while` drives) run
//    past thousands of iterations, and a loop that never ends stops at the
//    step limit instead of overflowing the stack. `splits` stands for the
//    builtins that chunk through `_nwise`.
//    These loops run thousands of iterations through jq definitions, which
//    can take longer than the default `maxMillis`, so they get a larger clock;
//    the step limit stays at its default.
const DEEP_LIMITS: NativeRuntimeLimits = { maxMillis: 60_000 };
function deepOutputs(program: string, input: unknown = null): unknown[] {
  const { outputs, error } = attempt(program, input, DEEP_LIMITS);
  if (error) throw error;
  return outputs!;
}
deepStrictEqual(deepOutputs('until(. >= 5000; . + 1)', 0), [5000]);
deepStrictEqual(deepOutputs('[while(. < 5000; . + 1)] | length', 0), [5000]);
deepStrictEqual(deepOutputs('[range(0; 10000; 2)] | length'), [5000]);
deepStrictEqual(deepOutputs('[limit(5000; repeat(1))] | length'), [5000]);
deepStrictEqual(
  deepOutputs('[recurse(if . < 5000 then . + 1 else empty end)] | length', 0),
  [5001],
);
deepStrictEqual(deepOutputs('[recurse(. + 1; . <= 5000)] | last', 0), [5000]);
deepStrictEqual(
  deepOutputs('[splits(",")] | length', Array(3000).fill('a').join(',')),
  [3000],
);
for (const endless of [
  'until(false; .)',
  'until(false; . + 1)',
  'last(while(true; . + 1))',
  'last(repeat(empty))',
  'last(recurse(. + 1))',
]) {
  const { error } = attempt(endless, 0, DEEP_LIMITS);
  ok(
    /exceeded the 250000 step runtime limit/.test(message(error)),
    `${endless} stops at the step limit, not ${message(error)}`,
  );
}
// Each keeps jq's output order when the condition or update emits several
// values.
deepStrictEqual(outputs('[until(. >= 2; . + 1, . + 2)]', 0), [[2, 3, 2]]);
deepStrictEqual(outputs('[until((. >= 2), (. >= 1); . + 1)]', 0), [
  [2, 2, 1, 2, 2, 1],
]);
deepStrictEqual(outputs('[while(. < 3; . + 1, . + 2)]', 0), [[0, 1, 2, 2]]);
deepStrictEqual(
  outputs('[recurse(if . < 3 then . + 1, . + 10 else empty end)]', 0),
  [[0, 1, 2, 3, 12, 11, 10]],
);
deepStrictEqual(outputs('[recurse(. + 1, . + 2; . < 4)]', 1), [[1, 2, 3, 3]]);
deepStrictEqual(outputs('[limit(4; repeat(1, 2))]'), [[1, 2, 1, 2]]);
deepStrictEqual(outputs('[paths]', { a: [1, { b: 2 }] }), [
  [['a'], ['a', 0], ['a', 1], ['a', 1, 'b']],
]);
// They're lazy too: a consumer that stops early never reaches an output, of
// the condition or of the update, past the ones it took.
deepStrictEqual(outputs('[limit(2; while(true; .+1, error("late")))]', 0), [
  [0, 1],
]);
deepStrictEqual(outputs('[limit(2; recurse(.+1, error("late")))]', 0), [
  [0, 1],
]);
deepStrictEqual(outputs('[limit(1; while(true, error("c"); .))]', 0), [[0]]);
deepStrictEqual(outputs('[limit(2; recurse(.+1; true, error("c")))]', 0), [
  [0, 1],
]);
deepStrictEqual(outputs('first(until(repeat(true); .))', 0), [0]);
deepStrictEqual(outputs('[first(while(true; .+1))]', 0), [[0]]);
deepStrictEqual(
  outputs('[label $f | while(true; if . > 2 then break $f else .+1 end)]', 0),
  [[0, 1, 2, 3]],
);
deepStrictEqual(outputs('[_nwise(2)]', [1, 2, 3, 4, 5]), [
  [[1, 2], [3, 4], [5]],
]);
deepStrictEqual(outputs('[_nwise(1.5)]', [1, 2, 3, 4]), [
  [[1, 2], [2, 3], [3, 4], [4]],
]);

// 9. `if` is lazy: a branch emits each value before the next is computed, and
//    each output of the condition picks its branch before the next one.
deepStrictEqual(
  outputs(
    '[label $out | (0,1,2,3,4) | if . > 2 then ., break $out else . end]',
  ),
  [[0, 1, 2, 3]],
);
deepStrictEqual(
  outputs('[limit(1; if (true, error("c")) then 1 else 2 end)]'),
  [[1]],
);
deepStrictEqual(
  outputs('[if (false,true) then 1 elif (true,false) then 2 else 3 end]'),
  [[2, 3, 1]],
);

// 10. A `def` that recurses stops at the call-depth limit, at the same depth on
//     every engine, before the JavaScript stack overflows, and `try` can't
//     swallow it. Deep recursion the limit doesn't count, such as through
//     deeply nested data, overflows into a runtime-limit error too.
for (const recursive of [
  'def f: if . >= 5000 then . else (. + 1 | f) end; f',
  'def f: f; f',
  'try (def f: f; f) catch "caught"',
  '(def f: f; f)?',
  'def f(x): if x >= 5000 then x else f(x + 1) end; f(0)',
]) {
  const { error } = attempt(recursive, 0, STOPPED_CLOCK);
  ok(
    /exceeded the 50 call depth runtime limit/.test(message(error)),
    `${recursive} stops at the call-depth limit, not ${message(error)}`,
  );
}
deepStrictEqual(
  outputs('def f: if . <= 0 then 0 else (. - 1 | f) + 1 end; f', 45),
  [45],
);
// A readable formula recursing through IF or IFS reaches the limit too,
// rather than the stack, however cold the stack is.
for (const readable of [
  'DEF f(x): IF(x <= 0, 0, f(x - 1) + 1); f(.)',
  'DEF f(x): IF(ISBLANK(x), 0, IF(x <= 0, 0, MAX(x, 1) + f(x - 1))); f(.)',
  'DEF f(x): IFS(ISBLANK(x), 0, x <= 0, 0, TRUE, f(x - 1) + 1); f(.)',
]) {
  const shallow = attempt(readable, 45, STOPPED_CLOCK, true);
  deepStrictEqual(
    shallow.outputs?.length,
    1,
    `${readable} recurses 45 deep, not ${message(shallow.error)}`,
  );
  const { error } = attempt(readable, 5000, STOPPED_CLOCK, true);
  ok(
    /exceeded the 50 call depth runtime limit/.test(message(error)),
    `${readable} stops at the call-depth limit, not ${message(error)}`,
  );
}
deepStrictEqual(
  outputs('def f: if . <= 0 then 0 else (. - 1 | f) + 1 end; f', 90, {
    ...STOPPED_CLOCK,
    maxDepth: 100,
  }),
  [90],
  'a host can raise maxDepth',
);
// Builtin calls don't count against it, so a builtin walks nested data as
// deep as the stack allows.
let nestedObject: unknown = 1;
for (let i = 0; i < 40; i++) nestedObject = { a: nestedObject };
deepStrictEqual(outputs('walk(.)', nestedObject, STOPPED_CLOCK), [
  nestedObject,
]);
deepStrictEqual(
  outputs('[tostream] | length', nestedObject, STOPPED_CLOCK),
  [41],
);
let nested: unknown = 1;
for (let i = 0; i < 20_000; i++) nested = [nested];
ok(
  /recursed too deeply for the JavaScript stack/.test(
    message(attempt('[..] | length', nested, DEEP_LIMITS).error),
  ),
  'deeply nested data stops with a runtime-limit error',
);

// 11. A filter parameter shadows a builtin of the same name inside its def,
// and only there.
deepStrictEqual(outputs('def f(floor): floor; f(3)'), [3]);
deepStrictEqual(
  outputs('def f(floor): [floor, (2.5 | floor)]; f(3), (2.5 | floor)'),
  [[3, 3], 2],
);
deepStrictEqual(outputs('def f(length): length; f(7)', 'ab'), [7]);

console.log(
  'jq conformance: prototype, keywords, escapes, clock, gsub, strftime flag, iterative loops, lazy if, call depth, parameter shadowing',
);
