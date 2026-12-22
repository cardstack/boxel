// How the indexer evaluates a card's computed fields as BXL, without knowing
// where the evaluation runs.
//
// The Node indexer core calls a `BxlEvaluator`. The worker supplies one that
// runs each card's evaluation in a thread pool with a per-card time and memory
// budget (`packages/realm-server/lib/bxl-evaluation-pool.ts`), so a runaway
// formula fails its own card instead of stalling the index pass. The host can
// supply the inline evaluator below, or a web-worker version, behind the same
// interface.
//
// This module imports nothing but `@cardstack/bxl`, because each pool thread
// loads it and should load nothing else.

import {
  createLinkedEvaluationPass,
  type BuiltinLibraryName,
  type LinkedCard,
  type LinkedCardReader,
  type LinkedEvaluationPass,
  type LinkedFieldEvaluation,
} from '@cardstack/bxl';

// Why a card's evaluation was stopped before it finished. These codes are
// stable: telemetry and the card's error row carry them.
// - `bxl-time-budget`: the card's evaluation computed for longer than the
//   budget allows. Time spent waiting on the linked-card reader doesn't count.
// - `bxl-memory-budget`: the evaluation's thread used more than its heap limit.
export type BxlOverBudgetReason = 'bxl-time-budget' | 'bxl-memory-budget';

export interface BxlCardEvaluationRequest {
  card: LinkedCard;
  // The computed fields to evaluate, in order.
  fields: string[];
  // The card's definition, as the key its resolved definition is cached
  // under, so telemetry can count over-budget evaluations by definition.
  definition: string;
}

export interface BxlCardEvaluationTimings {
  // From the request to the moment an evaluator started on it.
  queueWaitMs: number;
  // From the start of the evaluation to its end, reads included.
  evaluationMs: number;
}

export type BxlCardEvaluation =
  | {
      status: 'evaluated';
      fields: Record<string, LinkedFieldEvaluation>;
      timings: BxlCardEvaluationTimings;
    }
  | {
      status: 'over-budget';
      reason: BxlOverBudgetReason;
      message: string;
      timings: BxlCardEvaluationTimings;
    };

// One index pass's evaluations. Like `createLinkedEvaluationPass`, a pass
// reads one view of the realm through its reader and shares one memo between
// the cards it evaluates. An evaluator that spreads a pass over several
// threads keeps one memo per thread.
//
// Close a pass in a `finally`: its memos live until it closes, and in the
// pool they share a thread's heap with every card the thread evaluates.
export interface BxlEvaluationPass {
  // Resolves with the card's field values, or with the reason the card went
  // over its budget. Rejects when the reader rejects or the evaluator fails
  // for a reason that says nothing about the card.
  evaluateCard(request: BxlCardEvaluationRequest): Promise<BxlCardEvaluation>;
  // Releases the pass's memo. Evaluations already started still finish.
  close(): void;
}

export interface BxlEvaluator {
  // Time a card spends waiting on `reader` doesn't count against its budget,
  // so the reader bounds its own waits: a read that never settles holds its
  // card, and the thread evaluating it, until it does.
  beginPass(reader: LinkedCardReader): BxlEvaluationPass;
}

export interface InlineBxlEvaluatorOptions {
  libraries?: BuiltinLibraryName[];
}

// Evaluates on the caller's thread. Nothing can stop synchronous code on the
// thread running it, so its only budget is BXL's own runtime limits: it
// answers `bxl-time-budget` when one formula run outlasts BXL's `maxMillis`,
// and never `bxl-memory-budget`.
export function createInlineBxlEvaluator(
  options: InlineBxlEvaluatorOptions = {},
): BxlEvaluator {
  return {
    beginPass(reader) {
      let pass: LinkedEvaluationPass | undefined = createLinkedEvaluationPass(
        reader,
        { libraries: options.libraries },
      );
      return {
        async evaluateCard({ card, fields }) {
          if (!pass) {
            throw new Error('this BXL evaluation pass is closed');
          }
          let startedAt = performance.now();
          let timings = () => ({
            queueWaitMs: 0,
            evaluationMs: performance.now() - startedAt,
          });
          try {
            let values = await evaluateCardFields(pass, card, fields);
            return { status: 'evaluated', fields: values, timings: timings() };
          } catch (e) {
            if (!isBxlClockLimit(e)) {
              throw e;
            }
            return {
              status: 'over-budget',
              reason: 'bxl-time-budget',
              message: e instanceof Error ? e.message : String(e),
              timings: timings(),
            };
          }
        },
        close() {
          pass = undefined;
        },
      };
    },
  };
}

// Evaluates a card's fields one at a time, since a pass runs one formula at a
// time. Exported for the pool's threads, which run it inside their own passes.
export async function evaluateCardFields(
  pass: LinkedEvaluationPass,
  card: LinkedCard,
  fields: string[],
): Promise<Record<string, LinkedFieldEvaluation>> {
  let values: Record<string, LinkedFieldEvaluation> = {};
  for (let field of fields) {
    values[field] = await pass.evaluateField(card, field);
  }
  return values;
}

// Whether a pass rejected because one formula run outlasted BXL's `maxMillis`
// limit, which applies to every run by default. The pass rejects instead of
// keeping a `null`, and wraps the limit error, so it's looked for down the
// `cause` chain. `@cardstack/bxl` doesn't export the error class, so it's
// recognized by its name.
export function isBxlClockLimit(error: unknown): boolean {
  let current = error as { name?: unknown; limit?: unknown; cause?: unknown };
  while (current && typeof current === 'object') {
    if (current.name === 'RuntimeLimitError' && current.limit === 'maxMillis') {
      return true;
    }
    current = current.cause as typeof current;
  }
  return false;
}
