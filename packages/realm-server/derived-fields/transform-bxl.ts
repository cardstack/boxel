// A rule's transform as BXL: the check a source must pass when its rule is
// lowered, the owner fields it reads, and the evaluation itself. The worker
// thread and the realm server's own thread both load this file. Only the
// worker evaluates.

import {
  parseBxlAst,
  prepareBxl,
  validateBxlAst,
  type PreparedBxl,
} from '@cardstack/bxl';
import {
  isBxlTransformError,
  prepareBxlTransform,
  type PreparedBxlTransform,
} from '@cardstack/bxl/transform';
import {
  TRANSFORM_OUTPUT_LIMIT_BYTES,
  TRANSFORM_TIME_LIMIT_MS,
  transformProgram,
} from '@cardstack/runtime-common/invalidation/transform';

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
  // The program reads `$today`, so its value can change when the day does.
  readsToday: boolean;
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
      readsToday: false,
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
  let today = { read: false };
  // The wrapper's own bindings are the one place `$this` and `$today` are
  // named that is not a read, and the walk starts below them.
  let body = (program.body as any)?.next?.next;
  walk(body, false, reads, issues, today);
  return {
    issues: [...issues],
    ownerReads: [...reads].sort(),
    readsToday: today.read,
  };
}

// Finds each `$this.field`, and refuses `$this` used whole or bound again.
function walk(
  node: unknown,
  indexed: boolean,
  reads: Set<string>,
  issues: Set<string>,
  today: { read: boolean },
): void {
  if (Array.isArray(node)) {
    for (let item of node) {
      walk(item, false, reads, issues, today);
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
  if (n.type === 'binding' && (n.names ?? []).includes('$today')) {
    issues.add('today-bound: `$today` is the date and cannot be bound again');
  }
  if (n.type === 'variable' && n.name === '$today') {
    today.read = true;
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
    walk(value, key === 'expr' && field !== undefined, reads, issues, today);
  }
}

export function checkTransform(source: string): boolean {
  return inspectTransform(source).issues.length === 0;
}

export function ownerReads(source: string): string[] {
  return inspectTransform(source).ownerReads;
}

export function readsToday(source: string): boolean {
  return inspectTransform(source).readsToday;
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
  today: number,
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
    return {
      ok: true,
      value: program.run({ rows, this: self, today }) ?? null,
    };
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

// -- a card's own expressions ------------------------------------------------

// What a same-card expression reads, or undefined for one the server leaves
// to the render.
//
// The program is the compiled form its compute function carries, which is
// plain jq whichever spelling the author wrote. It is held to the `derive`
// profile, the one `expression()` itself holds a computed to, so nothing here
// reads the clock or the request. It must also name each field of the card
// it reads: the server hands it the card's stored and derived fields, not the
// card a render sees, so a program that reads the card whole (`keys`,
// `to_entries`, `. as $card`) could tell the two apart.
const expressionReads = new Map<string, { reads: string[] } | undefined>();

export function inspectExpression(
  compiled: string,
): { reads: string[] } | undefined {
  if (expressionReads.has(compiled)) {
    return expressionReads.get(compiled);
  }
  let found: { reads: string[] } | undefined;
  try {
    let program = parseBxlAst(compiled, {
      readableSyntax: false,
      profile: 'derive',
      attachment: 'formula',
    });
    let refused = [
      ...program.profileIssues,
      ...validateBxlAst(program, { profile: 'derive' }),
    ].some((issue) => issue.severity === 'error');
    let reads = new Set<string>();
    if (!refused && cardReads(program.body, true, reads)) {
      // A program the evaluator will not prepare here, such as one written
      // against a library of the author's own, is not one the server runs.
      preparedExpression(compiled);
      found = { reads: [...reads].sort() };
    }
  } catch {
    found = undefined;
  }
  if (expressionReads.size >= 1000) {
    expressionReads.clear();
  }
  expressionReads.set(compiled, found);
  return found;
}

// Collects the fields of the card a program reads, and answers false when it
// reads the card some other way. `atCard` says whether `.` is the card at
// this node: it is at the top, and stops being so to the right of a pipe.
function cardReads(
  node: unknown,
  atCard: boolean,
  reads: Set<string>,
): boolean {
  if (Array.isArray(node)) {
    return node.every((item) => cardReads(item, atCard, reads));
  }
  if (node === null || typeof node !== 'object') {
    return true;
  }
  let n = node as Record<string, any>;
  if (!atCard) {
    return true;
  }
  if (n.type === 'path' && n.root === 'current') {
    let first = n.parts?.[0];
    if (first?.type !== 'field' || typeof first.key !== 'string') {
      return false;
    }
    reads.add(first.key);
    // What follows the field (an index expression, say) is still written
    // where `.` is the card.
    return cardReads(n.parts.slice(1), atCard, reads);
  }
  if (n.type === 'binary' && n.operator === '|') {
    let whole =
      n.left?.type === 'path' &&
      n.left.root === 'current' &&
      (n.left.parts ?? []).length === 0;
    // `. | f` hands the card on, so `f` is judged as if it stood alone.
    return whole
      ? cardReads(n.right, true, reads)
      : cardReads(n.left, true, reads) && cardReads(n.right, false, reads);
  }
  if (n.type === 'call') {
    // A spreadsheet function works on its arguments alone. Any other
    // function works on its input, which here is the card.
    if (!/^[A-Z][A-Z0-9_.]*$/.test(String(n.name))) {
      return false;
    }
    return cardReads(n.args, atCard, reads);
  }
  if (n.type === 'object') {
    for (let entry of n.entries ?? []) {
      // `{name}` is short for `{name: .name}`.
      if (typeof entry?.key === 'string' && entry.value === undefined) {
        if (!entry.key.startsWith('$')) {
          reads.add(entry.key);
        }
      }
    }
  }
  // Every other kind of node is judged by its parts, each still at the card.
  // That refuses more than it must (the body of a `reduce`, say) and never
  // less.
  return Object.entries(n).every(
    ([key, value]) => key === 'type' || cardReads(value, atCard, reads),
  );
}

const preparedExpressions = new Map<string, PreparedBxl>();

function preparedExpression(compiled: string): PreparedBxl {
  let program = preparedExpressions.get(compiled);
  if (!program) {
    program = prepareBxl(compiled, {
      readableSyntax: false,
      runtimeLimits: {
        maxMillis: TRANSFORM_TIME_LIMIT_MS,
        maxSteps: 50_000_000,
        maxOutputBytes: TRANSFORM_OUTPUT_LIMIT_BYTES,
      },
    });
    if (preparedExpressions.size >= 1000) {
      preparedExpressions.clear();
    }
    preparedExpressions.set(compiled, program);
  }
  return program;
}

// The values a spreadsheet gives for a formula that has no answer. A render
// shows the field empty for one, and so does this.
const NO_ANSWER = [
  '#NULL!',
  '#DIV/0!',
  '#VALUE!',
  '#REF!',
  '#NAME?',
  '#NUM!',
  '#N/A',
  '#ERROR!',
  '#GETTING_DATA',
];

export type ExpressionAnswer = { value: unknown } | { error: string };

// Runs a card's expressions on the calling thread, in the order given. Each
// value is put into the input under its field's name, so a later expression
// reads it as a render would. One that fails is reported and its field stays
// out of the input.
export function evaluateExpressions(
  programs: { field: string; source: string }[],
  input: Record<string, unknown>,
): Record<string, ExpressionAnswer> {
  let card = { ...input };
  let answers: Record<string, ExpressionAnswer> = {};
  for (let { field, source } of programs) {
    if (!inspectExpression(source)) {
      answers[field] = { error: 'not an expression the server runs' };
      continue;
    }
    try {
      let value = preparedExpression(source).evaluate(card).value ?? null;
      answers[field] = { value };
      card[field] = value;
    } catch (error) {
      let message = String((error as Error)?.message ?? error);
      if (
        !message.includes('BXL input materialization exceeded') &&
        NO_ANSWER.some((sentinel) => message.includes(sentinel))
      ) {
        answers[field] = { value: null };
        card[field] = null;
      } else {
        answers[field] = { error: message };
      }
    }
  }
  return answers;
}
