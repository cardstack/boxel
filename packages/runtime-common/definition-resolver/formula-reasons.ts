import {
  analyzeBxlFormula,
  type BxlFormulaAnalysis,
  type BxlFormulaViolation,
} from '@cardstack/bxl';

import type {
  FormulaIR,
  HelperIR,
  ModuleIR,
  Span,
} from '../module-ir/types.ts';
import { moduleOf, type ModuleAddress, type Target } from './class-graph.ts';
import { contains } from './reasons.ts';
import type { RejectCode, ResolvedHelper } from './types.ts';

// Why a formula can't be a computed field, from its source and its helpers'.
// The resolver and lint both decide it here. Lint has only the module the
// formula is in, and loads this in its own thread, so nothing here reaches the
// translator.

// A place in a module's source.
export interface Place {
  ir: ModuleAddress;
  span: Span;
}

// A reason a formula rejects the definitions that have it. The span is in the
// formula's module, or a helper's.
export interface FormulaReason extends Place {
  code: RejectCode;
  // Set for a reason the BXL analysis gives.
  violation?: BxlFormulaViolation;
  // The `bxl.with` key whose value isn't one helper.
  key?: string;
}

export type Literal = Pick<FormulaIR, 'mode' | 'source'>;

export interface HelperNode extends Omit<ResolvedHelper, 'calls'> {
  // Where a reason about it points: its own literal, or, for one the
  // translator made, the body that reaches it.
  at: Place;
}

// What a formula passes to `bxl.with` under one key. `helper` is one from a
// module of which the caller has nothing else, and `unread` one the caller
// can't tell anything about.
export type PassedHelper =
  | Target
  | { kind: 'helper'; ir: ModuleAddress; helper: HelperIR }
  | 'unread';

export interface AuthoredFormula {
  reasons: FormulaReason[];
  literal: Literal;
  // The helpers passed to `bxl.with` that are helpers, by key.
  helpers: Map<string, HelperNode>;
  // Undefined when one that isn't, or has the wrong name, keeps the formula
  // from being analyzed.
  analysis?: BxlFormulaAnalysis;
}

// Reads the formula an author wrote in the module `ir`. With an unread helper,
// it gives only the reasons that hold whatever that helper is.
export function readAuthoredFormula(
  formula: FormulaIR,
  ir: ModuleIR,
  passed: Map<string, PassedHelper>,
): AuthoredFormula {
  let literal = { mode: formula.mode, source: formula.source };
  let at = { ir, span: formula.span };
  let reasons: FormulaReason[] = [];
  let helpers = new Map<string, HelperNode>();
  let unread: string[] = [];
  for (let [key, target] of passed) {
    if (target === 'unread') {
      unread.push(key);
      continue;
    }
    let { ir: declaring, helper } =
      target.kind === 'other' || target.kind === 'helper'
        ? target
        : { ir: undefined, helper: undefined };
    if (!declaring || !helper) {
      reasons.push(
        interpolatedHelper(target.kind === 'other' ? target.ir : undefined) ?? {
          code: 'helper-not-one-def',
          key,
          ...at,
        },
      );
      continue;
    }
    helpers.set(key, {
      defined: { module: moduleOf(declaring), name: helper.exported },
      mode: helper.mode,
      source: helper.source,
      at: { ir: declaring, span: helper.span },
    });
    if (helper.exported !== helper.defName) {
      reasons.push({
        code: holdsOneDef(helper)
          ? 'helper-name-mismatch'
          : 'helper-not-one-def',
        key,
        ir: declaring,
        span: helper.span,
      });
    }
  }
  if (reasons.length > 0) {
    // The analysis would report the same helpers again, as unknown names or
    // mismatched keys.
    return { reasons, literal, helpers };
  }
  return { literal, helpers, ...analyzeFormula(literal, helpers, at, unread) };
}

// `at` is where the formula is.
export function analyzeFormula(
  { mode, source }: Literal,
  helpers: Map<string, HelperNode>,
  at: Place,
  unreadHelpers: string[] = [],
): { reasons: FormulaReason[]; analysis: BxlFormulaAnalysis } {
  let analysis = analyzeBxlFormula({
    mode,
    source,
    with: Object.fromEntries(
      [...helpers].map(([key, { mode, source }]) => [key, { mode, source }]),
    ),
    unreadHelpers,
  });
  let reasons = analysis.violations.map((violation) => {
    let { code, helper } = violation;
    // What a helper is called by and what it can call are both up to the
    // formula's `bxl.with`.
    let isFormulas = code === 'with-key-mismatch' || code === 'unknown-helper';
    let node =
      helper === undefined || isFormulas ? undefined : helpers.get(helper);
    return { code, ...(node?.at ?? at), violation };
  });
  return { reasons, analysis };
}

// Whether an exported literal can be a helper. It can also be a whole formula
// that starts with a `def` of its own, whose export may have any name. Passing
// one to `bxl.with` is a `helper-not-one-def`, whatever its name.
export function holdsOneDef({ defName, mode, source }: HelperIR): boolean {
  let { violations } = analyzeBxlFormula({
    mode: 'jq',
    source: '.',
    with: { [defName]: { mode, source } },
  });
  return !violations.some(({ code }) => code === 'helper-not-one-def');
}

// The parser keeps no entry for a helper literal with a `${…}` in it, only the
// marker, which nothing ties to the export's name. So a value that isn't a
// helper is taken for one when its module has such a marker outside every
// class.
export function interpolatedHelper(
  ir: ModuleIR | undefined,
): FormulaReason | undefined {
  let marker = ir?.unread.find(
    ({ reason, span }) =>
      reason === 'bxl-interpolation' &&
      !ir.classes.some((cls) => contains(cls.span, span)),
  );
  return marker && { code: marker.reason, ir: ir!, span: marker.span };
}
