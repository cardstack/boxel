// What a formula reads and calls, and whether it may be a computed field,
// found without running it or anything it names. It reads the program `bxl()`
// builds and refuses what `bxl()` refuses, and also an unknown name in a
// formula without `with`, which `bxl()` only meets when the formula runs.

import {
  BXL_DERIVE_ISSUE_CODES,
  bxlAstProgramFromNativeParsed,
  validateBxlAst,
  type BxlAstNode,
  type BxlAstProgram,
  type BxlDeriveIssueCode,
} from '../ast/index.ts';
import {
  compileReadableSyntax,
  ReadableSyntaxError,
  tokenizeReadableSyntax,
  type ReadableSchema,
  type ReadableSyntaxToken,
} from '../compiler/readable-syntax.ts';
import {
  NativeJqDialectError,
  parseNativeJqForRuntime,
} from '../bridge/native.ts';
import { JqParseError } from '../../jqtools/errors.ts';
import {
  BxlHelperError,
  callsIn,
  callsOutOfScope,
  parseWithHelpers,
  programUnits,
  type HelperSource,
  type ParsedWithHelpers,
  type ProgramUnits,
} from '../bridge/with-helpers.ts';
import {
  DEFAULT_BUILTIN_LIBRARIES,
  resolveBuiltinRegistry,
} from '../registry/index.ts';
import { readsOf, type FormulaReads } from './reads.ts';

export interface BxlFormulaSource {
  /** `tag` is a bxl`…` formula; `fx` and `jq` are the literal `bxl()` takes. */
  mode: 'tag' | 'fx' | 'jq';
  source: string;
  /** Each helper the formula passes to `bxl.with`, by key. */
  with?: Record<string, HelperSource>;
  /**
   * The keys of helpers the formula passes whose source the caller doesn't
   * have. A violation that such a helper could explain isn't reported, so
   * those that are hold whatever the helpers turn out to be.
   */
  unreadHelpers?: readonly string[];
  /**
   * The field labels the formula is compiled with. Leave it out for a formula
   * that `bxl()` compiles without a schema, as it does every tag. Labels would
   * then resolve names to fields the formula doesn't read.
   */
  schema?: ReadableSchema;
}

/** Every code a violation can have. */
export const BXL_FORMULA_VIOLATION_CODES = [
  'bxl-syntax',
  'helper-not-one-def',
  'helper-shadows-builtin',
  'recursive-helper',
  'unknown-helper',
  'with-key-mismatch',
  ...BXL_DERIVE_ISSUE_CODES,
] as const;

export type BxlFormulaViolationCode =
  (typeof BXL_FORMULA_VIOLATION_CODES)[number];

export interface BxlFormulaViolation {
  code: BxlFormulaViolationCode;
  message: string;
  /** The key of the helper at fault; absent when the formula is. */
  helper?: string;
  /**
   * What the violation is about, as the source spells it: the function a call
   * names, or a form such as `try`.
   */
  name?: string;
  /**
   * Where that is, as UTF-16 offsets into the source of the helper, or of the
   * formula when no helper is at fault. Absent when it can't be told, as for
   * a name inside a string's `\(…)`.
   */
  span?: { start: number; end: number };
}

export interface BxlFormulaAnalysis extends FormulaReads {
  /** Every helper the formula reaches, itself or through other helpers. */
  calls: string[];
  /** The helpers each helper in `with` calls itself. */
  helperCalls: Record<string, string[]>;
  violations: BxlFormulaViolation[];
}

/**
 * Finds the fields a formula reads, the helpers it reaches and the reasons it
 * can't be a computed field.
 *
 * A formula that doesn't parse has no reads or calls, and one whose helpers
 * recurse has no reads. Any other violation leaves both filled in.
 */
export function analyzeBxlFormula(
  formula: BxlFormulaSource,
): BxlFormulaAnalysis {
  const nothingRead = {
    reads: [],
    wholeReads: [],
    elementReads: [],
    returnedReads: [],
  };
  let parsed: ParsedWithHelpers;
  try {
    parsed = parseFormula(formula);
  } catch (error) {
    if (error === UNDECIDED) {
      return { ...nothingRead, calls: [], helperCalls: {}, violations: [] };
    }
    const { message } = error as Error;
    const helper = error instanceof BxlHelperError ? error.helper : undefined;
    const code = error instanceof BxlHelperError ? error.code : 'bxl-syntax';
    const span =
      code === 'bxl-syntax'
        ? syntaxErrorSpan(formula, helper, message)
        : undefined;
    return {
      ...nothingRead,
      calls: [],
      helperCalls: {},
      violations: [
        {
          code,
          message,
          ...(helper === undefined ? {} : { helper }),
          ...(span ? { span } : {}),
        },
      ],
    };
  }

  const units = programUnits(parsed);
  const { helperCalls, calls } = helperGraph(units);
  const recursion = recursionIn(parsed, units, helperCalls);
  const unread = formula.unreadHelpers ?? [];
  // A readable call to an unread `today` compiles to the Excel function
  // `TODAY`, so case doesn't tell the two apart there.
  const isUnread = (name: string, helper: string | undefined) =>
    sourceOf(formula, helper).mode === 'jq'
      ? unread.includes(name)
      : unread.some((key) => key.toUpperCase() === name.toUpperCase());
  return {
    ...(recursion.length > 0
      ? nothingRead
      : readsOf(
          parsed.ast.expr,
          resolveBuiltinRegistry(DEFAULT_BUILTIN_LIBRARIES),
        )),
    calls,
    helperCalls,
    violations: withSpans(formula, [
      ...recursion,
      ...profileViolations(units).filter(
        ({ code, name, helper }) =>
          code !== RECURSIVE_DEF_CODE &&
          !(code === 'derive-call-banned' && isUnread(name!, helper)),
      ),
      // In a cycle, a call to a helper defined later is out of scope too,
      // and the cycle already reports it. An unread helper can change the
      // order the others are defined in.
      ...callsOutOfScope(units)
        .filter(
          ({ name, helper }) =>
            !isUnread(keyOf(name), helper && keyOf(helper)) &&
            ((recursion.length === 0 && unread.length === 0) ||
              !parsed.helperDefs.includes(name)),
        )
        .map(({ name, helper, message }) => ({
          code: 'unknown-helper' as const,
          message,
          ...(helper ? { helper: keyOf(helper) } : {}),
          name: keyOf(name),
        })),
    ]),
  };
}

// Thrown for a formula with too many unread helpers to say it doesn't parse.
const UNDECIDED = new Error('undecided');
const MAX_UNREAD_TRIED = 6;

// A readable formula compiles differently when a name is a helper that takes no
// parameters, and either way can fail to parse where the other doesn't. An
// unread helper could be either, so the formula fails only when it does for
// every combination of those it names.
function parseFormula(formula: BxlFormulaSource): ParsedWithHelpers {
  const parse = (boundHelpers: readonly string[]) =>
    parseWithHelpers(formula.source, formula.with ?? {}, {
      schema: formula.schema,
      readableSyntax: formula.mode !== 'jq',
      boundHelpers,
    });
  const unread = formula.unreadHelpers ?? [];
  try {
    return parse(unread);
  } catch (error) {
    const sources = [formula, ...Object.values(formula.with ?? {})];
    const named = unread.filter((key) =>
      sources.some(({ source }) => source.includes(key)),
    );
    let failure = error;
    if (
      named.length === 0 ||
      (error instanceof BxlHelperError && error.code !== 'bxl-syntax')
    ) {
      throw failure;
    }
    if (named.length > MAX_UNREAD_TRIED) {
      throw UNDECIDED;
    }
    for (let bound = 2 ** named.length - 2; bound >= 0; bound--) {
      try {
        return parse(named.filter((_, i) => bound & (1 << i)));
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  }
}

// The compiled program has no positions in the source, so a violation is found
// there by its name. The source can also use that name for something else, such
// as an object's key, so the places are given only when there are as many as
// there are violations. None are when a string could hold one of them in a
// `\(…)`, where no token is.
function withSpans(
  formula: BxlFormulaSource,
  violations: BxlFormulaViolation[],
): BxlFormulaViolation[] {
  const groups = new Map<string, BxlFormulaViolation[]>();
  for (const violation of violations) {
    const key = JSON.stringify([
      violation.code,
      violation.helper,
      violation.name,
    ]);
    groups.set(key, [...(groups.get(key) ?? []), violation]);
  }
  for (const group of groups.values()) {
    const { helper, name } = group[0];
    const spans =
      name === undefined ? [] : spansOf(name, sourceOf(formula, helper).source);
    if (spans.length === group.length) {
      group.forEach((violation, i) => (violation.span = spans[i]));
    }
  }
  return violations;
}

type Span = NonNullable<BxlFormulaViolation['span']>;

function sourceOf(formula: BxlFormulaSource, helper: string | undefined) {
  return helper === undefined ? formula : formula.with![helper];
}

function spansOf(name: string, source: string): Span[] {
  const tokens = tokensOf(source);
  if (
    tokens.some(
      ({ type, raw }) =>
        type === 'string' &&
        raw?.includes('\\(') &&
        raw.toUpperCase().includes(name.toUpperCase()),
    )
  ) {
    return [];
  }
  return tokens
    .filter(({ type, value }, i) => {
      if (type !== 'ident') {
        return type !== 'string' && value === name;
      }
      // A readable call to an Excel function may be in any case.
      return (
        value.toUpperCase() === name.toUpperCase() &&
        !['.', '?.'].includes(tokens[i - 1]?.value)
      );
    })
    .map(spanOfToken);
}

// Where a formula or helper that doesn't parse goes wrong, which is the token
// the parser stopped at. A readable formula can also fail once it is compiled,
// where the place isn't one in its source. `message` is what went wrong.
function syntaxErrorSpan(
  formula: BxlFormulaSource,
  helper: string | undefined,
  message: string,
): Span | undefined {
  const { mode, source } = sourceOf(formula, helper);
  let position: number | undefined;
  try {
    if (mode === 'jq') {
      // A def alone is a program with nothing to run.
      parseNativeJqForRuntime(helper === undefined ? source : `${source}\n.`, {
        readableSyntax: false,
      });
    } else {
      compileReadableSyntax(source, { schema: formula.schema });
    }
  } catch (error) {
    if (error instanceof ReadableSyntaxError) {
      // Compiled without the formula's helpers, it can fail in another place.
      position = message.endsWith(error.message) ? error.position : undefined;
    } else if (
      error instanceof NativeJqDialectError &&
      error.cause instanceof JqParseError
    ) {
      position = error.cause.position;
    }
  }
  if (position === undefined || position >= source.length) {
    return undefined;
  }
  const at = position;
  const token = tokensOf(source).find(
    ({ start, end }) => start! <= at && at < end!,
  );
  return token ? spanOfToken(token) : { start: at, end: at + 1 };
}

function spanOfToken({ start, end }: ReadableSyntaxToken): Span {
  return { start: start!, end: end! };
}

function tokensOf(source: string): ReadableSyntaxToken[] {
  try {
    return tokenizeReadableSyntax(source);
  } catch {
    return [];
  }
}

const RECURSIVE_DEF_CODE = 'derive-def-recursive';

/** A helper's key, which is its def's name without the arity. */
function keyOf(defName: string): string {
  return defName.slice(0, defName.lastIndexOf('/'));
}

function helperGraph(units: ProgramUnits) {
  const helperCalls = Object.fromEntries(
    units.helpers.map(({ name }) => [keyOf(name), new Set<string>()]),
  );
  const queue: string[] = [];
  const defined = new Set(units.helpers.map(({ name }) => name));
  for (const { name, helper, target } of callsIn(units)) {
    // In a cycle, one helper calls another defined after it, so the call
    // resolves to nothing.
    if (target === 'helper' || (!target && defined.has(name))) {
      if (helper) {
        helperCalls[keyOf(helper)].add(keyOf(name));
      } else {
        queue.push(keyOf(name));
      }
    }
  }
  const calls = new Set<string>();
  for (const key of queue) {
    if (!calls.has(key)) {
      calls.add(key);
      queue.push(...helperCalls[key]);
    }
  }
  return {
    calls: [...calls].sort(),
    helperCalls: Object.fromEntries(
      Object.entries(helperCalls).map(([key, called]) => [
        key,
        [...called].sort(),
      ]),
    ),
  };
}

function recursionIn(
  parsed: ParsedWithHelpers,
  units: ProgramUnits,
  helperCalls: Record<string, string[]>,
): BxlFormulaViolation[] {
  const found = [
    ...helperCycles(helperCalls),
    ...profileViolations(units).filter(
      ({ code }) => code === RECURSIVE_DEF_CODE,
    ),
  ];
  // The profile matches a def to its callers by name alone, so it can also
  // refuse a def in one part of the program that shares a name with another.
  return found.length > 0
    ? found
    : deriveIssues(bxlAstProgramFromNativeParsed(parsed)).filter(
        ({ code }) => code === RECURSIVE_DEF_CODE,
      );
}

function helperCycles(
  helperCalls: Record<string, string[]>,
): BxlFormulaViolation[] {
  const cycles: BxlFormulaViolation[] = [];
  const done = new Set<string>();
  const path: string[] = [];
  const visit = (key: string) => {
    path.push(key);
    for (const callee of helperCalls[key]) {
      const onPath = path.indexOf(callee);
      if (onPath !== -1) {
        cycles.push({
          code: 'recursive-helper',
          message: `helpers can't call back into themselves: ${[...path.slice(onPath), callee].join(' → ')}`,
          helper: callee,
        });
      } else if (!done.has(callee)) {
        visit(callee);
      }
    }
    path.pop();
    done.add(key);
  };
  for (const key of Object.keys(helperCalls)) {
    if (!done.has(key)) {
      visit(key);
    }
  }
  return cycles;
}

function profileViolations({
  helpers,
  formula,
}: ProgramUnits): BxlFormulaViolation[] {
  return [
    ...helpers.flatMap(({ name, def }) =>
      deriveIssues(def.body).map((issue) => ({
        ...issue,
        helper: keyOf(name),
      })),
    ),
    ...(formula ? deriveIssues(formula) : []),
  ];
}

function deriveIssues(root: BxlAstProgram | BxlAstNode): BxlFormulaViolation[] {
  return validateBxlAst(root, { profile: 'derive' })
    .filter(({ severity }) => severity === 'error')
    .map(({ code, message, name }) => ({
      code: code as BxlDeriveIssueCode,
      message,
      ...(name === undefined ? {} : { name }),
    }));
}
