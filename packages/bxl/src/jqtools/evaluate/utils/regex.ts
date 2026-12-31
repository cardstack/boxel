import { RE2JS } from 're2js';
import { JqEvaluateError } from '../../errors.ts';
import { chargeWork, checkRuntimeClock } from '../runtimeState.ts';

/**
 * Regular expressions for every builtin that matches a pattern a program
 * supplies, run on RE2's engine (re2js, a JavaScript port) rather than the
 * host's RegExp.
 *
 * A backtracking engine can take time exponential in the input for patterns
 * such as `^(a+)+$`, all inside one call the evaluator can't interrupt. RE2
 * matches in time proportional to the input's length times the compiled
 * program's size, so each match is charged that much work before it runs and
 * an over-budget match stops with a runtime-limit error instead of hanging.
 * In exchange RE2 has no backreferences and no lookahead; a pattern that uses
 * them fails to compile, with RE2's message.
 */

export interface CompiledRegex {
  readonly re: RE2JS;
  readonly global: boolean;
  /** The work units one match over a string of `length` characters costs. */
  cost(length: number): number;
}

const MAX_CACHED = 256;
// The most program the cache holds, in RE2 instructions, about 800 bytes each.
const MAX_CACHED_SIZE = 50_000;
const compiled = new Map<string, CompiledRegex & { size: number }>();
let cachedSize = 0;

// The largest program a pattern may compile to, by `estimateProgramSize`.
// Compiling costs about 1µs and 800 bytes per instruction on Node 24, so this
// holds one compile to about 20 ms and 16 MB. RE2's own limit is 1.4 million
// instructions, which takes seconds and gigabytes.
const MAX_PROGRAM_SIZE = 20_000;
// Work units of `chargeWork` per instruction compiled: about 1µs at about
// 50ns a unit.
const COMPILE_WORK_PER_INSTRUCTION = 20;

/**
 * A pattern over `MAX_PROGRAM_SIZE`. A program can catch it, unlike a runtime
 * limit: the pattern is refused before it costs anything.
 */
export class RegexSizeError extends JqEvaluateError {}

const REPEAT = /\{(\d+)(?:,(\d*))?\}/y;

/**
 * An upper bound on the size of the program RE2 compiles `pattern` to, read
 * from its text without compiling it. A counted repeat copies what it
 * repeats, so `(?:a{0,1000}){0,1000}` is a million instructions though it's
 * 21 characters long; nothing else grows a program by more than a few
 * instructions per character.
 */
export function estimateProgramSize(pattern: string): number {
  // The size of each open group, innermost last, and of the last atom or
  // group, which a quantifier after it repeats.
  const groups = [0];
  let last = 0;
  const add = (size: number) => {
    groups[groups.length - 1] += size;
    last = size;
  };
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') {
      i++;
      // `\x{41}`, `\u{41}` and `\p{L}` carry braces that aren't a repeat.
      if (pattern[i + 1] === '{' && 'xupP'.includes(pattern[i])) {
        const close = pattern.indexOf('}', i);
        if (close > 0) i = close;
      }
      add(2);
    } else if (char === '[') {
      i++;
      if (pattern[i] === '^') i++;
      if (pattern[i] === ']') i++;
      while (i < pattern.length && pattern[i] !== ']') {
        if (pattern[i] === '\\') i++;
        i++;
      }
      add(2);
    } else if (char === '(') {
      groups.push(0);
      last = 0;
    } else if (char === ')' && groups.length > 1) {
      add(groups.pop()! + 2);
    } else if (char === '{') {
      REPEAT.lastIndex = i;
      const repeat = REPEAT.exec(pattern);
      if (repeat) {
        const count = Math.max(
          1,
          Number(repeat[1]),
          repeat[2] ? Number(repeat[2]) : 0,
        );
        groups[groups.length - 1] += last * (count - 1) + count;
        last = last * count + count;
        i = REPEAT.lastIndex - 1;
      } else {
        add(1);
      }
    } else if (char === '*' || char === '+' || char === '?' || char === '|') {
      groups[groups.length - 1] += 1;
      last += 1;
    } else {
      add(1);
    }
    if (groups[0] + last > MAX_PROGRAM_SIZE * 4) break;
  }
  // RE2 adds a few instructions around every program.
  return groups.reduce((sum, size) => sum + size, 0) + 4;
}

// The flags a pattern may carry, as JavaScript's RegExp spells them. `d`, `u`
// and `v` change nothing here: offsets are always reported, and RE2 always
// reads a pattern as Unicode.
const FLAG_BITS: Record<string, number> = {
  i: RE2JS.CASE_INSENSITIVE,
  m: RE2JS.MULTILINE,
  s: RE2JS.DOTALL,
  g: 0,
  d: 0,
  u: 0,
  v: 0,
};

// JavaScript's whitespace, which RE2's `\s` reads as only `[\t\n\f\r ]`.
const JS_SPACE =
  '\\t\\n\\x{0b}\\f\\r \\x{a0}\\x{1680}\\x{2000}-\\x{200a}\\x{2028}\\x{2029}\\x{202f}\\x{205f}\\x{3000}\\x{feff}';
// What JavaScript's `.` matches without the `s` flag. RE2's matches `\r`,
// `\u2028` and `\u2029` too.
const JS_DOT = '[^\\n\\r\\x{2028}\\x{2029}]';
// Everything but JavaScript's whitespace, written out as ranges, for a `\S`
// inside a class, where a negated class can't be nested.
const JS_NON_SPACE =
  '\\x{00}-\\x{08}\\x{0e}-\\x{1f}\\x{21}-\\x{9f}\\x{a1}-\\x{167f}\\x{1681}-\\x{1fff}\\x{200b}-\\x{2027}\\x{202a}-\\x{202e}\\x{2030}-\\x{205e}\\x{2060}-\\x{2fff}\\x{3001}-\\x{fefe}\\x{ff00}-\\x{10ffff}';

/**
 * A JavaScript pattern in RE2's syntax, so it matches what JavaScript's would
 * where RE2 reads the same text differently: `\s` and `\S` mean JavaScript's
 * whitespace, `.` excludes every line terminator, `[^]` matches anything, and
 * a `\u0041` or `\u{41}` escape is spelled `\x{41}`. With the `m` flag, `^`
 * and `$` still meet only at `\n`, `i` folds case by Unicode's rules, and
 * a `.` inside an inline `(?s:...)` group still excludes line terminators.
 */
function toRe2Syntax(pattern: string, dotAll: boolean): string {
  let out = '';
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') {
      const next = pattern[i + 1];
      if (next === 's') {
        out += inClass ? JS_SPACE : `[${JS_SPACE}]`;
      } else if (next === 'S') {
        out += inClass ? JS_NON_SPACE : `[^${JS_SPACE}]`;
      } else if (next === 'u') {
        const unicode = /^u(?:\{([0-9a-fA-F]+)\}|([0-9a-fA-F]{4}))/.exec(
          pattern.slice(i + 1, i + 12),
        );
        if (unicode) {
          out += `\\x{${unicode[1] ?? unicode[2]}}`;
          i += unicode[0].length;
          continue;
        }
        out += char + (next ?? '');
      } else {
        out += char + (next ?? '');
      }
      i++;
    } else if (inClass) {
      if (char === ']') inClass = false;
      out += char;
    } else if (char === '[') {
      // JavaScript closes a class at its first `]`, so `[]` matches nothing
      // and `[^]` anything, where RE2 reads that `]` as a literal.
      if (pattern.startsWith('[]', i)) {
        out += '[^\\x00-\\x{10ffff}]';
        i += 1;
        continue;
      }
      if (pattern.startsWith('[^]', i)) {
        out += '(?s:.)';
        i += 2;
        continue;
      }
      inClass = true;
      out += char;
    } else if (char === '.' && !dotAll) {
      out += JS_DOT;
    } else {
      out += char;
    }
  }
  return out;
}

export function compileRegex(pattern: string, flags = ''): CompiledRegex {
  const key = `${flags}/${pattern}`;
  const cached = compiled.get(key);
  if (cached) {
    compiled.delete(key);
    compiled.set(key, cached);
    return cached;
  }
  let bits = RE2JS.LOOKBEHINDS;
  for (const flag of flags) {
    const bit = FLAG_BITS[flag];
    if (bit === undefined) {
      throw new JqEvaluateError(`${flags} is not a valid modifier string`);
    }
    bits |= bit;
  }
  const estimate = estimateProgramSize(pattern);
  if (estimate > MAX_PROGRAM_SIZE) {
    throw new RegexSizeError(
      `${pattern.length > 80 ? `${pattern.slice(0, 80)}…` : pattern} is too large a regex: its repeats and length would compile to more than ${MAX_PROGRAM_SIZE} instructions`,
    );
  }
  chargeWork(estimate * COMPILE_WORK_PER_INSTRUCTION);
  let re: RE2JS;
  try {
    re = RE2JS.compile(toRe2Syntax(pattern, flags.includes('s')), bits);
  } catch (error) {
    throw new JqEvaluateError(
      `${pattern} (at offset 0) is not a valid regex: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const programSize = Math.max(1, re.programSize());
  const result = {
    size: programSize,
    re,
    global: flags.includes('g'),
    // RE2's slowest path costs about 11ns per character per instruction,
    // a quarter of a work unit.
    cost: (length: number) => Math.ceil(((length + 1) * programSize) / 4),
  };
  if (programSize <= MAX_CACHED_SIZE / 4) {
    while (
      compiled.size >= MAX_CACHED ||
      cachedSize + programSize > MAX_CACHED_SIZE
    ) {
      const [oldest, entry] = compiled.entries().next().value!;
      compiled.delete(oldest);
      cachedSize -= entry.size;
    }
    compiled.set(key, result);
    cachedSize += programSize;
  }
  return result;
}

export interface RegexMatch {
  start: number;
  end: number;
  /** Each capture group's span, or `undefined` for one that didn't take part. */
  groups: ([number, number] | undefined)[];
}

/**
 * The matches of `regex` in `str`: the first only, or every one for a global
 * pattern, in the order JavaScript's `matchAll` reports them — an empty match
 * advances one code unit, and a match may start where the previous one ended.
 *
 * A search over the whole string is charged before the first one runs, so no
 * single search can cost more than was charged. Each later search is charged
 * for the stretch up to its match, which keeps a pattern that matches
 * thousands of times in proportion to the string rather than to its square.
 * RE2 can scan past the match before it settles on it, so a later search can
 * cost more than its charge, and the clock is checked after every one.
 */
export function* regexMatches(
  regex: CompiledRegex,
  str: string,
): Generator<RegexMatch> {
  const matcher = regex.re.matcher(str);
  const groupCount = regex.re.groupCount();
  chargeWork(regex.cost(str.length));
  let position = 0;
  while (position <= str.length) {
    const scannedFrom = position;
    if (!matcher.find(position)) return;
    checkRuntimeClock();
    const start = matcher.start();
    const end = matcher.end();
    if (scannedFrom > 0) chargeWork(regex.cost(end - scannedFrom));
    const groups: RegexMatch['groups'] = [];
    for (let group = 1; group <= groupCount; group++) {
      const groupStart = matcher.start(group);
      groups.push(
        groupStart < 0 ? undefined : [groupStart, matcher.end(group)],
      );
    }
    yield { start, end, groups };
    if (!regex.global) return;
    position = end === start ? end + 1 : end;
  }
}

/** Whether `regex` matches anywhere in `str`, charged like one search. */
export function regexTest(regex: CompiledRegex, str: string): boolean {
  chargeWork(regex.cost(str.length));
  return regex.re.matcher(str).find();
}
