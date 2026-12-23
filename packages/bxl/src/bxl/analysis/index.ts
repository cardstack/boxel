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
import type { ReadableSchema } from '../compiler/readable-syntax.ts';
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
    parsed = parseWithHelpers(formula.source, formula.with ?? {}, {
      schema: formula.schema,
      readableSyntax: formula.mode !== 'jq',
    });
  } catch (error) {
    return {
      ...nothingRead,
      calls: [],
      helperCalls: {},
      violations: [
        {
          code: error instanceof BxlHelperError ? error.code : 'bxl-syntax',
          message: (error as Error).message,
          ...(error instanceof BxlHelperError ? { helper: error.helper } : {}),
        },
      ],
    };
  }

  const units = programUnits(parsed);
  const { helperCalls, calls } = helperGraph(units);
  const recursion = recursionIn(parsed, units, helperCalls);
  return {
    ...(recursion.length > 0
      ? nothingRead
      : readsOf(
          parsed.ast.expr,
          resolveBuiltinRegistry(DEFAULT_BUILTIN_LIBRARIES),
        )),
    calls,
    helperCalls,
    violations: [
      ...recursion,
      ...profileViolations(units).filter(
        ({ code }) => code !== RECURSIVE_DEF_CODE,
      ),
      // In a cycle, a call to a helper defined later is out of scope too,
      // and the cycle already reports it.
      ...callsOutOfScope(units)
        .filter(
          ({ name }) =>
            recursion.length === 0 || !parsed.helperDefs.includes(name),
        )
        .map(({ helper, message }) => ({
          code: 'unknown-helper' as const,
          message,
          ...(helper ? { helper: keyOf(helper) } : {}),
        })),
    ],
  };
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
    .map(({ code, message }) => ({
      code: code as BxlDeriveIssueCode,
      message,
    }));
}
