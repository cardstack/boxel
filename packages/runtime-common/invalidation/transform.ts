// What a rule's transform is, and how the realm gets something to run one.
//
// A transform is a BXL program. Its input (`.`) is the rows the rule's query
// selected: a list of objects, each holding the row's `url` and the fields the
// rule's `select` names, in the query's order. `$this` holds the owner's own
// fields. `$today` holds the day the refresh runs on, as the number of days
// since 1970-01-01 in UTC: the same number `$today` in the rule's filter is
// bound to, so a filter and its transform never disagree about the date. A
// transform has no clock. Its one output is the field's value:
//
//   map(.amount) | add                           a sum
//   { open: (map(select(.done | not)) | length),
//     total: length }                            one object
//   sort_by(.points) | reverse | .[:3]           the top three rows
//   SUM(map(.amount)) * $this.rate               reading the owner
//   map(select(.due < $today)) | length          reading the date
//
// BXL has no `$this` or `$today` of its own. The program that runs is the
// author's source inside `transformProgram`, which binds both as ordinary
// variables.
//
// This file has no BXL in it, so the browser's copy of the realm code does
// not load an evaluator it never runs. The process that refreshes rules (the
// realm server) installs what does the work.

import type { Ctx, Doc, Json } from './kernel.ts';
import type { InspectExpression, RunExpressions } from './expressions.ts';
import type { LowerOptions } from './rules.ts';

// How long one owner's transform may run.
export const TRANSFORM_TIME_LIMIT_MS = 1000;
// How large one owner's rows and fields may be, as JSON, and how large the
// value may be.
export const TRANSFORM_INPUT_LIMIT_BYTES = 1_000_000;
export const TRANSFORM_OUTPUT_LIMIT_BYTES = 1_000_000;

// Runs one transform for one owner. It may answer later, which is what lets
// the work happen off the thread that serves requests.
export type RuleTransformRunner = (
  source: string,
  rows: Doc[],
  self: Doc,
  ctx: Ctx,
) => Json | Promise<Json>;

// What runs transforms, with the checks that go with it: a rule is lowered
// against the same thing that will later run it.
export interface RuleTransforms {
  run: RuleTransformRunner;
  // Whether a source is a program this runner accepts.
  checkTransform: NonNullable<LowerOptions['checkTransform']>;
  // The owner fields the source reads through `$this`.
  ownerReads: NonNullable<LowerOptions['ownerReads']>;
  // Whether the source reads `$today`.
  readsToday?: NonNullable<LowerOptions['readsToday']>;
  // A card's same-card expressions (expressions.ts): what a program reads,
  // and the evaluation. A runner without these computes none, and each such
  // field is left to the render.
  inspectExpression?: InspectExpression;
  runExpressions?: RunExpressions;
}

// The program a transform source runs as. The input handed to it is
// `{ rows, this, today }`. The source goes on lines of its own so a comment on
// its last line cannot swallow the closing bracket.
export function transformProgram(source: string): string {
  return `.this as $this | .today as $today | .rows | (\n${source}\n)`;
}

// Whether a transform source names `$today`, for a runner that cannot say
// more exactly. A mention in a string or a comment counts too, which costs
// that field one more refresh a day and nothing else.
const TODAY_MENTION = /\$today\b/;
export function mentionsToday(source: string): boolean {
  return TODAY_MENTION.test(source);
}

let installed: RuleTransforms | undefined;

// Called once by a process that can run transforms. Passing undefined takes
// it away again.
export function installRuleTransforms(
  transforms: RuleTransforms | undefined,
): void {
  installed = transforms;
}

// What this process runs transforms with, when a realm was given nothing of
// its own.
export function ruleTransforms(): RuleTransforms | undefined {
  return installed;
}
