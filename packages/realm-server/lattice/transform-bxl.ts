// A rule's transform as BXL: the check a source must pass when its rule is
// lowered, the owner fields it reads, and the evaluation itself. The worker
// thread and the realm server's own thread both load this file. Only the
// worker evaluates.

import { parseBxlAst, validateBxlAst } from '@cardstack/bxl';
import {
  isBxlTransformError,
  prepareBxlTransform,
  type PreparedBxlTransform,
} from '@cardstack/bxl/transform';
import {
  TRANSFORM_OUTPUT_LIMIT_BYTES,
  TRANSFORM_TIME_LIMIT_MS,
  transformProgram,
} from '@cardstack/runtime-common/lattice/transform';

// A program that passes is one the evaluator can stop: every loop it can
// write goes through the evaluator's own step and time counting.
//
// Two of BXL's profiles are asked, and a finding from either refuses. The
// `transform` profile refuses `def` (so no recursion), `reduce` and `foreach`,
// assignment, `try`, `input`, `env` and anything with a side effect. The
// `derive` profile adds what a stored value must not depend on: the clock
// (`now`, `TODAY()`) and the request (`actor()`, `params()`).
//
// `$this` is read as `$this.field` and no other way, so the fields a program
// depends on can be listed without running it.
export interface TransformFindings {
  issues: string[];
  ownerReads: string[];
}

const findings = new Map<string, TransformFindings>();

export function inspectTransform(source: string): TransformFindings {
  let known = findings.get(source);
  if (known) {
    return known;
  }
  let found = inspect(source);
  // Lowering asks about the same few sources again and again.
  if (findings.size >= 1000) {
    findings.clear();
  }
  findings.set(source, found);
  return found;
}

function inspect(source: string): TransformFindings {
  let program;
  try {
    program = parseBxlAst(transformProgram(source), { readableSyntax: true });
  } catch (error) {
    return {
      issues: [`parse: ${(error as Error)?.message ?? error}`],
      ownerReads: [],
    };
  }
  let issues = new Set<string>();
  for (let profile of ['transform', 'derive'] as const) {
    for (let issue of validateBxlAst(program, { profile })) {
      if (issue.severity === 'error') {
        issues.add(`${issue.code}: ${issue.message}`);
      }
    }
  }
  let reads = new Set<string>();
  // The wrapper's own binding is the one place `$this` is named that is not
  // a read, and the walk starts below it.
  let body = (program.body as any)?.next;
  walk(body, false, reads, issues);
  return { issues: [...issues], ownerReads: [...reads].sort() };
}

// Finds each `$this.field`, and refuses `$this` used whole or bound again.
function walk(
  node: unknown,
  indexed: boolean,
  reads: Set<string>,
  issues: Set<string>,
): void {
  if (Array.isArray(node)) {
    for (let item of node) {
      walk(item, false, reads, issues);
    }
    return;
  }
  if (node === null || typeof node !== 'object') {
    return;
  }
  let n = node as Record<string, any>;
  if (n.type === 'variable' && n.name === '$this' && !indexed) {
    issues.add('this-whole: `$this` is read one field at a time');
    return;
  }
  if (n.type === 'binding' && (n.names ?? []).includes('$this')) {
    issues.add('this-bound: `$this` is the owner and cannot be bound again');
  }
  let field =
    n.type === 'index' && n.expr?.type === 'variable' && n.expr.name === '$this'
      ? typeof n.index === 'string'
        ? n.index
        : n.index?.type === 'literal' && typeof n.index.value === 'string'
          ? n.index.value
          : undefined
      : undefined;
  if (field !== undefined) {
    reads.add(field);
  }
  for (let [key, value] of Object.entries(n)) {
    walk(value, key === 'expr' && field !== undefined, reads, issues);
  }
}

export function checkTransform(source: string): boolean {
  return inspectTransform(source).issues.length === 0;
}

export function ownerReads(source: string): string[] {
  return inspectTransform(source).ownerReads;
}

// Why a transform gave no value: `limit` when it was too large or ran too
// long, `profile` when the source is not a program a transform may be, and
// `evaluate` when it failed on the rows it was handed.
export type TransformFailure = {
  ok: false;
  phase: 'limit' | 'parse' | 'profile' | 'evaluate';
  message: string;
};
export type TransformResult = { ok: true; value: unknown } | TransformFailure;

const prepared = new Map<string, PreparedBxlTransform>();

// Runs one transform on the calling thread. The evaluator counts steps and
// time as it goes and stops itself at the limit. What it cannot count, such
// as one long regular expression match, is what the pool's own timer is for.
export function evaluateTransform(
  source: string,
  rows: unknown[],
  self: unknown,
): TransformResult {
  let found = inspectTransform(source);
  if (found.issues.length > 0) {
    return { ok: false, phase: 'profile', message: found.issues.join('\n') };
  }
  try {
    let program = prepared.get(source);
    if (!program) {
      program = prepareBxlTransform(transformProgram(source), {
        syntax: 'readable',
        runtimeLimits: {
          maxMillis: TRANSFORM_TIME_LIMIT_MS,
          // Far more steps than a second holds, so time is the limit that
          // is met and a program is not stopped early for being thorough.
          maxSteps: 50_000_000,
          maxOutputs: 1,
          maxOutputBytes: TRANSFORM_OUTPUT_LIMIT_BYTES,
        },
      });
      if (prepared.size >= 1000) {
        prepared.clear();
      }
      prepared.set(source, program);
    }
    return { ok: true, value: program.run({ rows, this: self }) ?? null };
  } catch (error) {
    let message = String((error as Error)?.message ?? error);
    let phase = isBxlTransformError(error) ? error.phase : 'evaluate';
    return {
      ok: false,
      phase: /limit|exceeded|budget|timed? ?out/i.test(message)
        ? 'limit'
        : phase,
      message,
    };
  }
}
