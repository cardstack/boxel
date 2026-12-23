import { RE2JS } from 're2js';
import { JqEvaluateError } from '../../errors.ts';
import { chargeWork } from '../runtimeState.ts';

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
const compiled = new Map<string, CompiledRegex>();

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

// RE2 spells a code point escape `\x{41}`; JavaScript spells it `\u0041` or
// `\u{41}`. An escaped backslash before the `u` is left alone.
const JS_UNICODE_ESCAPE =
  /(?<!\\)((?:\\\\)*)\\u(?:\{([0-9a-fA-F]+)\}|([0-9a-fA-F]{4}))/g;

function toRe2Syntax(pattern: string): string {
  return pattern.includes('\\u')
    ? pattern.replace(
        JS_UNICODE_ESCAPE,
        (_match, backslashes: string, braced?: string, four?: string) =>
          `${backslashes}\\x{${braced ?? four}}`,
      )
    : pattern;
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
  let re: RE2JS;
  try {
    re = RE2JS.compile(toRe2Syntax(pattern), bits);
  } catch (error) {
    throw new JqEvaluateError(
      `${pattern} (at offset 0) is not a valid regex: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const programSize = Math.max(1, re.programSize());
  const result: CompiledRegex = {
    re,
    global: flags.includes('g'),
    // RE2's slowest path costs about 11ns per character per instruction,
    // a quarter of a work unit.
    cost: (length) => Math.ceil(((length + 1) * programSize) / 4),
  };
  if (compiled.size >= MAX_CACHED) {
    compiled.delete(compiled.keys().next().value!);
  }
  compiled.set(key, result);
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
 * for the stretch it actually scanned, which keeps a pattern that matches
 * thousands of times in proportion to the string rather than to its square.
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
