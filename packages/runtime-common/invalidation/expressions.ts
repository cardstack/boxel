// A card's same-card expressions, computed where the card is written.
//
// A computed declared with `expression()` reads the card it is on and nothing
// else, and its program is recorded on the field's definition (capture.ts).
// So the server can give it a value when a write lands, with no render: the
// program is run over the card's stored fields and the derived fields kept
// for it, and the result goes into the card's index row with the stored
// fields the write changed. A derived field of another card can then read it
// in its query like any stored field.
//
// Only an expression the server can be sure to compute as a render would is
// planned here: one on a plain string, number or boolean field, that names
// each field it reads, where each of those is a stored plain field, a derived
// field of any shape, or another planned expression. Any other computed is
// left to the render, as it always was.
//
// This file has no evaluator in it. The process that can run one installs it
// (transform.ts), and without one nothing is planned.

import type { Definition, FieldDefinition } from '../definitions.ts';
import {
  isExpressionDefinition,
  isInvalidDerived,
  type DerivedDeclaration,
} from './capture.ts';
import type { Doc } from './kernel.ts';
import { plainTypeOf, type Plain } from './plain-fields.ts';

// What is known of an expression's program without running it: the fields
// of the card it reads. Undefined for a program the server does not run: one
// outside the profile a stored computed is held to, or one that reads the
// card whole, so what it reads cannot be listed.
export type InspectExpression = (
  compiled: string,
) => { reads: string[] } | undefined;

// What one expression gave: its value, or why it gave none.
export type ExpressionResult = { value: unknown } | { error: string };

// Runs a card's expressions in the order given, over one input. Each value
// is added to the input under its field's name before the next runs.
export type RunExpressions = (
  programs: { field: string; source: string }[],
  input: Doc,
) => Promise<Record<string, ExpressionResult>>;

export interface PlannedExpression {
  field: string;
  // The program as the evaluator runs it.
  source: string;
  // The card's fields it reads.
  reads: string[];
  kind: Plain;
}

// The declaration of a derived field, or undefined for any other field. A
// definition recorded before `rollupVia` was renamed `deriveVia` carries it
// under the old name.
export function derivedDeclarationOf(
  field: FieldDefinition | undefined,
): DerivedDeclaration | { invalid: string } | undefined {
  return field?.deriveVia ?? field?.rollupVia;
}

function plainContains(field: FieldDefinition): Plain | undefined {
  return field.type === 'contains' && field.isPrimitive
    ? plainTypeOf(field)
    : undefined;
}

const plans = new WeakMap<
  Definition,
  { inspect: InspectExpression; plan: PlannedExpression[] }
>();

// The expressions of a type that the server computes, in an order in which
// each comes after the expressions it reads.
export function expressionPlan(
  definition: Definition | undefined,
  inspect: InspectExpression | undefined,
): PlannedExpression[] {
  if (!definition || !inspect) {
    return [];
  }
  let held = plans.get(definition);
  if (held?.inspect === inspect) {
    return held.plan;
  }
  let fieldOf = (name: string): FieldDefinition | undefined => {
    let id = definition.fields[name];
    return id === undefined ? undefined : definition.fieldDefs[id];
  };
  let candidates = new Map<string, PlannedExpression>();
  for (let name of Object.keys(definition.fields)) {
    let field = fieldOf(name);
    let recorded = field?.computeVia;
    let kind = field ? plainContains(field) : undefined;
    if (!field || !kind || !isExpressionDefinition(recorded)) {
      continue;
    }
    let found = inspect(recorded.compiled);
    if (found) {
      candidates.set(name, {
        field: name,
        source: recorded.compiled,
        reads: [...new Set(found.reads)].sort(),
        kind,
      });
    }
  }
  // An expression stays only while everything it reads is a value the server
  // holds. Dropping one can leave another without what it reads, so this
  // repeats until nothing more is dropped.
  let readable = (name: string): boolean => {
    if (candidates.has(name)) {
      return true;
    }
    let field = fieldOf(name);
    if (!field) {
      return false;
    }
    // A derived field is kept as plain data whatever its shape, so an
    // expression may read into a compound one (`.figures.net`).
    let derived = derivedDeclarationOf(field);
    if (derived) {
      return !isInvalidDerived(derived);
    }
    return plainContains(field) !== undefined && !field.isComputed;
  };
  for (let dropped = true; dropped; ) {
    dropped = false;
    for (let [name, planned] of candidates) {
      if (!planned.reads.every(readable)) {
        candidates.delete(name);
        dropped = true;
      }
    }
  }
  // Each after what it reads. Expressions that read each other in a circle
  // are never placed, and so are left to the render.
  let plan: PlannedExpression[] = [];
  let placed = new Set<string>();
  for (let moved = true; moved; ) {
    moved = false;
    for (let [name, planned] of candidates) {
      if (
        !placed.has(name) &&
        planned.reads.every((read) => !candidates.has(read) || placed.has(read))
      ) {
        plan.push(planned);
        placed.add(name);
        moved = true;
      }
    }
  }
  plans.set(definition, { inspect, plan });
  return plan;
}

// The planned expressions whose value can move when the named fields do:
// those that read one of them, and those that read one of those.
export function expressionsReading(
  plan: PlannedExpression[],
  changed: Iterable<string>,
): PlannedExpression[] {
  let moved = new Set(changed);
  let reading: PlannedExpression[] = [];
  for (let planned of plan) {
    if (planned.reads.some((read) => moved.has(read))) {
      moved.add(planned.field);
      reading.push(planned);
    }
  }
  return reading;
}

// The computeds of a type that only a render gives a value, and whose value
// may move when the named fields do: a plain function, whose reads nothing
// records, an expression whose reads cannot be listed, and an expression
// outside the plan that reads one of the fields, a planned expression that
// reads one, or another computed listed here.
export function computedsLeftToRender(
  definition: Definition | undefined,
  plan: PlannedExpression[],
  inspect: InspectExpression | undefined,
  changed: Iterable<string>,
): string[] {
  if (!definition) {
    return [];
  }
  let planned = new Set(plan.map(({ field }) => field));
  let moved = new Set([
    ...changed,
    ...expressionsReading(plan, changed).map(({ field }) => field),
  ]);
  let left = new Set<string>();
  let candidates: { name: string; reads: string[] | undefined }[] = [];
  for (let [name, id] of Object.entries(definition.fields)) {
    let field = definition.fieldDefs[id];
    if (
      !field?.isComputed ||
      planned.has(name) ||
      derivedDeclarationOf(field)
    ) {
      continue;
    }
    let recorded = field.computeVia;
    candidates.push({
      name,
      reads: isExpressionDefinition(recorded)
        ? inspect?.(recorded.compiled)?.reads
        : undefined,
    });
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (let { name, reads } of candidates) {
      if (
        !left.has(name) &&
        (!reads || reads.some((read) => moved.has(read) || left.has(read)))
      ) {
        left.add(name);
        grew = true;
      }
    }
  }
  return [...left].sort();
}

// The derived fields of the card that the plan reads, straight or through
// another expression.
export function derivedFieldsRead(
  definition: Definition,
  plan: PlannedExpression[],
  fields?: Iterable<string>,
): string[] {
  let byField = new Map(plan.map((planned) => [planned.field, planned]));
  let seen = new Set<string>();
  let derived = new Set<string>();
  let visit = (name: string) => {
    if (seen.has(name)) {
      return;
    }
    seen.add(name);
    let planned = byField.get(name);
    if (planned) {
      planned.reads.forEach(visit);
    } else if (
      derivedDeclarationOf(definition.fieldDefs[definition.fields[name]])
    ) {
      derived.add(name);
    }
  };
  for (let name of fields ?? byField.keys()) {
    visit(name);
  }
  return [...derived].sort();
}

export interface ExpressionValues {
  // Each expression's value, for those that gave one the field can hold.
  values: Record<string, unknown>;
  // Those that gave none, and why. The card's index pass fills them.
  leftOut: { field: string; reason: string }[];
}

// Runs the whole plan over a card's fields. `fields` holds the card's stored
// plain fields and the derived values kept for it; one it does not hold
// reads as empty.
export async function expressionValues(
  plan: PlannedExpression[],
  fields: Doc,
  run: RunExpressions,
): Promise<ExpressionValues> {
  let out: ExpressionValues = { values: {}, leftOut: [] };
  if (plan.length === 0) {
    return out;
  }
  let input: Doc = {};
  let planned = new Set(plan.map((p) => p.field));
  for (let { reads } of plan) {
    for (let read of reads) {
      if (!planned.has(read)) {
        input[read] = fields[read] ?? null;
      }
    }
  }
  let results: Record<string, ExpressionResult>;
  try {
    results = await run(
      plan.map(({ field, source }) => ({ field, source })),
      input,
    );
  } catch (error) {
    let reason = String((error as Error)?.message ?? error);
    out.leftOut = plan.map(({ field }) => ({ field, reason }));
    return out;
  }
  let failed = new Set<string>();
  for (let { field, kind, reads } of plan) {
    let result = results[field];
    // One that read an expression that gave nothing read an empty field the
    // render would not have, so its value is not kept either.
    let lacking = reads.find((read) => failed.has(read));
    if (lacking !== undefined) {
      failed.add(field);
      out.leftOut.push({ field, reason: `it reads ${lacking}, which failed` });
      continue;
    }
    if (!result || 'error' in result) {
      failed.add(field);
      out.leftOut.push({
        field,
        reason: result ? result.error : 'the expression was not run',
      });
      continue;
    }
    let value = result.value ?? null;
    if (
      value !== null &&
      (typeof value !== kind || (kind === 'number' && !Number.isFinite(value)))
    ) {
      out.leftOut.push({ field, reason: `the expression gave no ${kind}` });
      continue;
    }
    out.values[field] = value;
  }
  return out;
}
