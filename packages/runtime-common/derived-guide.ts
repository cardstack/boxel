// A derived field's state in the words a Guide uses.
//
// A derived field is one the realm server fills from a query over other
// cards. How it stands (due, its cadence, a failed refresh, written over,
// never computed) arrives as the field's `derived` annotation. A Guide needs
// that in two forms, and both are here as pure functions for whatever
// resolves a Guide to call:
//
// - `derivedContextFor` is the object an expression evaluator is handed as
//   the context root `.@derived`, so an expression can read
//   `.@derived.total.pending` and is evaluated again when it changes;
// - `derivedGuideEntries` is what a field's evaluated guide shows for the
//   state: a pill, and entries among the field's constraint results. A
//   template that already draws pills and constraint results draws these.
//
// Nothing here evaluates an expression or draws anything.

import { annotationsFor, type DerivedAnnotation } from './annotations.ts';

// One derived field as an expression reads it. Every member is always
// there, so an expression never has to ask whether one is.
export interface DerivedFieldState {
  // The field is due a refresh the realm will run by itself, so its value
  // may be behind until it lands.
  pending: boolean;
  // Its value is out of date until somebody reads it fresh: it is due and
  // only a fresh read refreshes it, or a field it reads, at some depth, is.
  behind: boolean;
  // Its cadence, as an author writes it: 'immediate', a period such as
  // '5s', 'with-reader' or 'on-read'.
  lag: string;
  // Why the last refresh failed, or null. The field keeps its value.
  error: string | null;
  // A save wrote the value over the computed one, and it is not filled.
  overridden: boolean;
  // Nothing has been computed for the field yet.
  neverComputed: boolean;
}

export type DerivedContext = Readonly<Record<string, DerivedFieldState>>;

const NO_DERIVED: DerivedContext = Object.freeze({});

export function derivedFieldState(
  derived: DerivedAnnotation,
): DerivedFieldState {
  return Object.freeze({
    pending: Boolean(derived.pending),
    behind: Boolean(derived.behind),
    lag: String(derived.lag),
    error: derived.error ?? null,
    overridden: Boolean(derived.overridden),
    neverComputed: Boolean(derived.neverComputed),
  });
}

// The state of each derived field of a card, by field name: what an
// evaluator receives as `.@derived`. A card with no derived field gets an
// empty object. Reading it is tracked through the annotations it reads, so
// whatever read it runs again when a field's state changes, when a field
// gains a state, and when one loses it.
export function derivedContextFor(cardId: string | undefined): DerivedContext {
  let fields = annotationsFor(cardId).fields.having.derived ?? [];
  if (fields.length === 0) {
    return NO_DERIVED;
  }
  let context: Record<string, DerivedFieldState> = {};
  for (let field of fields) {
    let derived = annotationsFor(cardId, field).derived;
    if (derived) {
      context[field] = derivedFieldState(derived);
    }
  }
  return Object.freeze(context);
}

// A pill beside a field.
export interface GuidePill {
  label: string;
  tone: 'pending' | 'neutral';
}

// One entry among a field's constraint results. These never pass: each says
// something is not right with the value shown.
export interface GuideConstraintResult {
  severity: 'error' | 'warning' | 'info';
  passed: false;
  error: { code: string; message: string };
  // The result was evaluated on a value that is due a refresh.
  pending?: true;
}

export interface DerivedGuideEntries {
  pills: GuidePill[];
  constraints: GuideConstraintResult[];
}

// A cadence as a pill says it.
function cadence(lag: string): string {
  switch (lag) {
    case 'immediate':
      return 'live';
    case 'with-reader':
      return 'with its reader';
    case 'on-read':
      return 'on read';
    default:
      return `every ${lag}`;
  }
}

// What a field's evaluated guide shows for a derived field's state:
//
// - a pill, `updating` while the field is due and otherwise its cadence. A
//   field a save wrote over has no cadence, since it is not being filled,
//   and gets no pill;
// - after a failed refresh, a warning with code `#CALC!` and the reason. The
//   field still shows its last good value;
// - for a field never computed, an info entry with code `#N/A`.
//
// Undefined state (a field that is not derived) gives nothing.
export function derivedGuideEntries(
  state: DerivedFieldState | DerivedAnnotation | undefined,
): DerivedGuideEntries {
  let pills: GuidePill[] = [];
  let constraints: GuideConstraintResult[] = [];
  if (!state) {
    return { pills, constraints };
  }
  if (state.pending) {
    pills.push({ label: 'updating', tone: 'pending' });
  } else if (state.behind) {
    // Due, or reading a field that is, and waiting for a fresh read.
    pills.push({ label: 'behind', tone: 'pending' });
  } else if (!state.overridden) {
    pills.push({ label: cadence(state.lag), tone: 'neutral' });
  }
  if (state.error) {
    constraints.push({
      severity: 'warning',
      passed: false,
      error: { code: '#CALC!', message: state.error },
    });
  }
  if (state.neverComputed) {
    constraints.push({
      severity: 'info',
      passed: false,
      error: { code: '#N/A', message: 'This value has not been computed yet.' },
    });
  }
  return { pills, constraints };
}

// A constraint's result, marked `pending` when a field its expression read
// is due: it was evaluated on the value shown, which may be behind, and a
// form holds back the error of such a result. `reads` are the card's fields
// the expression read. A result that read nothing due is handed back as it
// was.
export function pendingWhereDue<Result extends object>(
  result: Result,
  reads: Iterable<string>,
  derived: DerivedContext,
): Result | (Result & { pending: true }) {
  for (let field of reads) {
    if (derived[field]?.pending || derived[field]?.behind) {
      return { ...result, pending: true };
    }
  }
  return result;
}
