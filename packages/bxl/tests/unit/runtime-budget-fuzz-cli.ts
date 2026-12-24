// The runtime budget holds against every builtin and against programs built
// to exhaust it: an evaluation returns, or stops with an error, and never takes
// the process down or runs past its time limit.
//
// The evaluator charges each value it creates against `maxAllocation`, and a
// builtin whose output can be far larger than its inputs charges before it
// allocates. A builtin that forgets to is invisible to value assertions: it
// returns the right answer, just one large enough to exhaust the heap. So this
// suite checks the property itself, with the real heap. It runs every case in
// a child process whose heap is a small multiple of the budget, with inputs
// and arguments chosen to make outputs huge, and fails on a case that crashes
// the child, hangs it, overruns the time limit, or reaches one of the engine's
// own size limits (which means the builtin tried to allocate past the budget
// without charging for it).
//
// The cases come from a seeded generator, so every run tries the same ones.
// `BXL_FUZZ_SEED=<n>` tries others; a failure prints the seed and the case,
// and `BXL_FUZZ_ONLY=<case name prefix>` reruns just that case.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  BXL_REGISTRY,
  resolveBuiltinRegistry,
} from '../../src/bxl/registry/index.ts';
import { loadAllFormulaExtensions } from '../../src/bxl/bridge/lazy-formulas.ts';
import { runNativeJq } from '../../src/bxl/bridge/native.ts';
import { RuntimeLimitError } from '../../src/jqtools/evaluate/runtimeState.ts';

const SEED = Number(process.env.BXL_FUZZ_SEED ?? 20261223);
// The child's heap. The default allocation budget is 64 MB of estimated
// bytes, so a case that stays within budget fits several times over.
const CHILD_HEAP_MB = 512;
// The default time limit is 250 ms; a case past this has run unmetered for
// most of a second, with room left for a loaded CI machine.
const SLOW_MS = 1_000;
// How long the parent waits for any word from the child before killing it.
const HANG_MS = 30_000;
const ARGUMENT_SETS_PER_BUILTIN = 6;
const PROGRAMS = 300;

interface Case {
  name: string;
  program: string;
  input: unknown;
}

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Values meant to make an output large: counts and lengths a builtin might
// build that many of, long strings to split and explode, long and wide
// collections to copy. They arrive as input data, which is already in memory
// and so not charged; only what the evaluation builds from them is.
const LONG_STRING = 'ab,c '.repeat(200_000);
const POOL: unknown[] = [
  0,
  1,
  -1,
  2.5,
  64,
  1e5,
  5e7,
  2e9,
  1e15,
  '',
  'a',
  'x',
  '1010',
  'abc,def',
  '2026-12-23',
  LONG_STRING,
  [],
  [1, 2, 3],
  Array.from({ length: 100_000 }, (_, i) => i),
  Array.from({ length: 2_000 }, (_, i) => [i, `k${i}`]),
  { a: 1, b: 'x' },
  Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`k${i}`, i])),
  null,
  true,
];

function builtinCases(random: () => number): Case[] {
  const registry = resolveBuiltinRegistry(
    Object.keys(BXL_REGISTRY) as Parameters<typeof resolveBuiltinRegistry>[0],
  );
  const cases: Case[] = [];
  for (const key of Object.keys(registry.native).sort()) {
    const slash = key.lastIndexOf('/');
    const name = key.slice(0, slash);
    const arity = Number(key.slice(slash + 1));
    if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name)) continue;
    for (let set = 0; set < ARGUMENT_SETS_PER_BUILTIN; set++) {
      const values = Array.from(
        { length: arity + 1 },
        () => POOL[Math.floor(random() * POOL.length)],
      );
      const args = Array.from({ length: arity }, (_, i) => `$a${i}`);
      cases.push({
        name: `${key} #${set}`,
        program:
          `. as [$in${args.map((arg) => `, ${arg}`).join('')}] | $in | ` +
          (arity ? `${name}(${args.join('; ')})` : name),
        input: values,
      });
    }
  }
  return cases;
}

// Programs that compose the builtins most able to amplify: repetition,
// splitting, exploding, nesting a value in itself, writing past an array's
// end, regex, serialization. Each piece is small; together they reach sizes
// no single builtin's inputs suggest.
function programCases(random: () => number): Case[] {
  const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)];
  const leaf = () => pick(['.s', '.n', '$big', '.list', '"ab"', '7']);
  const expression = (depth: number): string => {
    if (depth === 0) return leaf();
    const inner = () => expression(depth - 1);
    return pick([
      () => `(${inner()} | tostring) * (.n | tonumber? // 3)`,
      () => `[${inner()}, ${inner()}]`,
      () => `(${inner()} | tojson)`,
      () => `(${inner()} | tostring | split(""))`,
      () => `(${inner()} | tostring | explode)`,
      () => `reduce range(0; .k) as $i (${inner()}; [., .])`,
      () =>
        `(null | .[.n // 0 | floor | if . > 1e9 then 1e9 else . end] = ${inner()})`,
      () => `(${inner()} | tostring | test("^(a|ab)*c$"))`,
      () => `(${inner()} | tostring | gsub("a"; "aaaa"))`,
      () => `([${inner()}] + [${inner()}])`,
      () => `(${inner()} as $x | {a: $x, b: $x, c: $x})`,
      () => `([limit(.n; repeat(${inner()}))] | length)`,
      () => `(${inner()} | tostring | ascii_downcase | indices("a"))`,
      () => `(${inner()} | .. )`,
      () => `([${inner()}] | flatten | sort | unique | length)`,
    ])();
  };
  const cases: Case[] = [];
  for (let index = 0; index < PROGRAMS; index++) {
    const program = `(.big as $big | ${expression(1 + Math.floor(random() * 4))})`;
    cases.push({
      name: `program #${index}`,
      program,
      input: {
        s: pick(['ab', 'a'.repeat(1_000), LONG_STRING]),
        n: pick([2, 1e3, 1e6, 5e7, 2e9]),
        k: pick([3, 20, 40]),
        list: Array.from({ length: pick([3, 10_000]) }, (_, i) => i),
        big: 'ab'.repeat(50_000),
      },
    });
  }
  return cases;
}

// Formulas that crash or hang the process unless the evaluator charges for
// the work or memory they take, each with its own way of taking it.
function attackCases(): Case[] {
  const list = Array.from({ length: 20_000 }, (_, i) => i);
  const sharedKey = (key: unknown) => ({ list, keys: list.map(() => [key]) });
  const attacks: [name: string, program: string, input?: unknown][] = [
    ['backtracking regex', '.s | test("^(a+)+$")'],
    ['many large values', '[range(0; 30)] | map("x" * 40000000) | length'],
    ['split into characters', '("x" * 134000000) | split("") | length'],
    ['shared parts', 'reduce range(0; 40) as $i ([]; [., .]) | tojson'],
    [
      'shared parts by path',
      'reduce range(0; 40) as $i ({}; setpath(["a"]; .) | setpath(["b"]; .a))',
    ],
    [
      'shared parts compared',
      '(reduce range(0; 30) as $i ([]; [., .])) as $x | $x == $x',
    ],
    ['write far past the end', '[] | setpath([100000000]; 1)'],
    ['repeated characters', 'REPT("x"; 500000000)'],
    ['padded radix', 'DEC2BIN(1; 500000000)'],
    ['indices of a long needle', '.big | indices("x" * 1000)'],
    ['regex whose repeats multiply', '.s | test("(?:a{0,1000}){0,30}")'],
    ['very long regex', '.s | test("(?:a|b)?" * 1000000)'],
    ['global match that scans ahead', '.big | [match("x.*y|x"; "g")] | length'],
    [
      'substitution that grows text',
      'SUBSTITUTE("x" * 100000; "x"; "y" * 20000)',
    ],
    [
      'join with a long delimiter',
      'TEXTJOIN("y" * 20000; false; [range(0; 100000)])',
    ],
    // Slow to map, and longer once mapped.
    ['lower case of long text', 'js_lower("\u0130" * 30000000)'],
    ['upper case of long text', 'js_upper("\u00df" * 20000000)'],
    ['Excel lower case of long text', 'LOWER("\u0130" * 30000000)'],
    ['Excel upper case of long text', 'UPPER("\u00df" * 20000000)'],
    ['Excel proper case of long text', 'PROPER("\u0130" * 30000000)'],
    ['padding to a long length', 'js_pad_start("x"; 500000000)'],
    [
      'replacement that repeats the text',
      'js_replace(.big + "y"; "y"; "$`" * 100000)',
    ],
    [
      'JavaScript split into characters',
      'js_split("x" * 10000000; "") | length',
    ],
    [
      'an array searched once a step',
      '[range(0;100000)] as $a | [range(0;100000) | js_includes($a; -1)] | length',
    ],
    [
      'an array searched for a position once a step',
      '[range(0;100000)] as $a | [range(0;100000) | js_index_of($a; -1)] | length',
    ],
    ['long text spread into characters', 'js_spread("x" * 30000000) | length'],
    [
      'one list flattened from many places',
      'reduce range(0;6) as $i ([1]; [., ., ., ., ., ., ., .]) | js_flat(.; 99) | length',
    ],
    [
      'empty lists flattened from many places',
      'reduce range(0;6) as $i ([]; [., ., ., ., ., ., ., .]) | js_flat(.; 99) | length',
    ],
    [
      'sort of lists that convert to long text',
      '[range(0;3000)] as $a | [range(0;2000) | $a] | js_sort(.) | length',
    ],
    [
      'sort by many keys',
      '[range(0;50000)] | js_sort(.; [.[] | [1, 1, 1, 1, .]]; "a - b || a - b || a - b || a - b || b - a") | length',
    ],
    [
      'locale sort of long text',
      '[range(0;200) as $i | ("x" * 100000) + "\\($i)"] | js_sort(.; [.[] | [.]]; "a.localeCompare(b)") | length',
    ],
    [
      'locale sort of combining marks',
      '("e\u0323\u0301" * 2000) as $s | [range(0;2000) as $i | $s + "\\($i)"] | js_sort(.; [.[] | [.]]; "a.localeCompare(b)") | length',
    ],
    [
      'sort by numbers read from one long list',
      'js_sort(.list; .keys; "a - b") | length',
      sharedKey(list.slice(0, 10_000)),
    ],
    [
      'sort by numbers read from one long text',
      'js_sort(.list; .keys; "a - b") | length',
      sharedKey('1'.repeat(60_000)),
    ],
    ['Bessel J of a huge order', 'jn(1e15; 5)'],
    ['Bessel J of a huge order below its argument', 'jn(-1e15; 2e15)'],
    ['Bessel Y of a huge order', 'yn(1e15; 5e7)'],
    ['format that grows text', '.big * 30 | @base64'],
    ['array subtraction', '[range(0;100000)] as $a | $a - $a | length'],
    [
      'array containment',
      '[range(0;30000)] as $a | $a | contains($a | reverse)',
    ],
    [
      'string containment repeated within one call',
      '("ab" * 15000000 + "c") as $s | [$s] | contains([range(0;200) | "abc"])',
    ],
    [
      'a long string scanned once a step',
      '("ab" * 15000000) as $s | [range(0;2000) | $s | utf8bytelength] | length',
    ],
    ['JSON escaping that grows text', '("\\u0001" * 31000000) | tojson'],
    [
      'text format of a value with escapes',
      '{a: ("\\u0001" * 31000000)} | @text',
    ],
    [
      // What a run holds this way is bounded by what it can build within
      // its time budget, which grows with CPU speed. 40 levels of 4 MB fit
      // the child's heap even if a fast machine finishes them all.
      'large values held in recursion',
      'def f: if . > 0 then ("x" * 4000000 | tojson) as $s | (. - 1 | f) + ($s | length) else 0 end; 40 | f',
    ],
  ];
  const text = { s: 'a'.repeat(30) + '!', big: 'x'.repeat(1_000_000) };
  return attacks.map(([name, program, input = text]) => ({
    name: `attack: ${name}`,
    program,
    input,
  }));
}

async function allCases(): Promise<Case[]> {
  await loadAllFormulaExtensions();
  const random = mulberry32(SEED);
  const cases = [
    ...builtinCases(random),
    ...programCases(random),
    ...attackCases(),
  ];
  // Filtered after generating, so a case keeps the inputs it had in a full run.
  const only = process.env.BXL_FUZZ_ONLY;
  return only ? cases.filter((c) => c.name.startsWith(only)) : cases;
}

// An engine limit means the builtin tried to make a value larger than the
// engine allows, which it can only do without having charged for it.
const ENGINE_LIMIT =
  /Invalid (string|array|typed array) length|Array buffer allocation failed|Maximum call stack/;

async function runChild(from: number) {
  const cases = await allCases();
  for (let index = from; index < cases.length; index++) {
    const { program, input } = cases[index];
    process.stdout.write(`S ${index}\n`);
    const start = performance.now();
    let outcome = 'ok';
    try {
      runNativeJq(program, input);
    } catch (error) {
      const cause = (error as { cause?: unknown }).cause ?? error;
      const message = String((cause as Error)?.message ?? cause);
      if (cause instanceof RuntimeLimitError) outcome = 'limit';
      else if (ENGINE_LIMIT.test(message)) {
        outcome = `engine-limit ${message.slice(0, 80).replace(/\s+/g, ' ')}`;
      } else outcome = 'error';
    }
    const ms = Math.round(performance.now() - start);
    process.stdout.write(`D ${index} ${ms} ${outcome}\n`);
  }
  process.stdout.write('END\n');
}

// A failing case's input, short enough to read: long strings and
// collections are named by their size.
function describe(value: unknown): string {
  if (typeof value === 'string' && value.length > 40) {
    return `<string of ${value.length}>`;
  }
  if (Array.isArray(value)) {
    return value.length > 10
      ? `<array of ${value.length}>`
      : `[${value.map(describe).join(', ')}]`;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    return keys.length > 10
      ? `<object of ${keys.length} keys>`
      : `{${keys
          .map(
            (key) =>
              `${key}: ${describe((value as Record<string, unknown>)[key])}`,
          )
          .join(', ')}}`;
  }
  return JSON.stringify(value);
}

interface Failure {
  case: Case;
  reason: string;
}

async function runParent() {
  const cases = await allCases();
  const failures: Failure[] = [];
  const outcomes = new Map<string, number>();
  let next = 0;
  while (next < cases.length) {
    const result = await new Promise<{ lastStarted: number; end: boolean }>(
      (resolve) => {
        const child = spawn(
          process.execPath,
          [
            `--max-old-space-size=${CHILD_HEAP_MB}`,
            fileURLToPath(import.meta.url),
            '--child',
            String(next),
          ],
          {
            env: { ...process.env, BXL_FUZZ_SEED: String(SEED) },
            stdio: ['ignore', 'pipe', 'ignore'],
          },
        );
        let lastStarted = next;
        let end = false;
        let buffered = '';
        let watchdog = setTimeout(() => child.kill('SIGKILL'), HANG_MS);
        child.stdout.on('data', (chunk: Buffer) => {
          clearTimeout(watchdog);
          watchdog = setTimeout(() => child.kill('SIGKILL'), HANG_MS);
          buffered += chunk.toString();
          let newline;
          while ((newline = buffered.indexOf('\n')) >= 0) {
            const line = buffered.slice(0, newline);
            buffered = buffered.slice(newline + 1);
            const [kind, index, ms, ...rest] = line.split(' ');
            if (kind === 'S') lastStarted = Number(index);
            if (kind === 'END') end = true;
            if (kind === 'D') {
              const outcome = rest.join(' ');
              const key = outcome.split(' ')[0];
              outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
              const failing = cases[Number(index)];
              if (outcome.startsWith('engine-limit')) {
                failures.push({ case: failing, reason: outcome });
              } else if (Number(ms) > SLOW_MS) {
                failures.push({ case: failing, reason: `took ${ms} ms` });
              }
            }
          }
        });
        child.on('exit', () => {
          clearTimeout(watchdog);
          resolve({ lastStarted, end });
        });
      },
    );
    if (result.end) break;
    failures.push({
      case: cases[result.lastStarted],
      reason: 'crashed or hung the process',
    });
    next = result.lastStarted + 1;
  }

  if (failures.length) {
    console.error(
      `${failures.length} case(s) escaped the runtime budget (BXL_FUZZ_SEED=${SEED}):`,
    );
    for (const failure of failures) {
      console.error(`- ${failure.case.name}: ${failure.reason}`);
      console.error(`  program: ${failure.case.program}`);
      console.error(`  input: ${describe(failure.case.input)}`);
    }
    process.exit(1);
  }
  const summary = [...outcomes].map(([key, count]) => `${count} ${key}`);
  console.log(
    `BXL runtime budget fuzz: ${cases.length} cases held (${summary.join(', ')}; seed ${SEED})`,
  );
}

if (process.argv[2] === '--child') {
  await runChild(Number(process.argv[3]));
} else {
  await runParent();
}
