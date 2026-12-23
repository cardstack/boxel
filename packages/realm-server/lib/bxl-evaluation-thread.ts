// Entry point of a BXL evaluation pool thread (`bxl-evaluation-pool.ts`).
//
// The thread posts `ready` once BXL has loaded. The pool then sends it one
// `evaluate` at a time. While the evaluation runs, the thread asks the pool
// for each linked card it reads (`read`), since the reader lives on the
// worker's own thread, and finishes with `result` or `error`. The thread keeps
// one evaluation pass per index pass it has seen, until the pool sends
// `close-pass`, so cards of one pass share a memo here.
import { parentPort, workerData } from 'node:worker_threads';

import {
  createLinkedEvaluationPass,
  type BuiltinLibraryName,
  type LinkedCard,
  type LinkedCardRead,
  type LinkedEvaluationPass,
  type LinkedFieldEvaluation,
  type NativeRuntimeLimits,
} from '@cardstack/bxl';
import {
  evaluateCardFields,
  bxlBudgetLimit,
} from '@cardstack/runtime-common/bxl-evaluator';

export type BxlThreadRequest =
  | {
      type: 'evaluate';
      evaluationId: number;
      passId: number;
      card: LinkedCard;
      fields: string[];
    }
  | {
      type: 'read-result';
      evaluationId: number;
      readId: number;
      result: LinkedCardRead;
    }
  | { type: 'read-error'; evaluationId: number; readId: number; error: string }
  | { type: 'close-pass'; passId: number };

export interface BxlThreadData {
  libraries?: BuiltinLibraryName[];
  // Only limits that can be posted to a thread: no clock, signal or heap
  // reader.
  runtimeLimits?: Omit<NativeRuntimeLimits, 'clock' | 'signal' | 'heapUsed'>;
}

export type BxlThreadResponse =
  | { type: 'ready' }
  | { type: 'read'; evaluationId: number; readId: number; id: string }
  | {
      type: 'result';
      evaluationId: number;
      fields: Record<string, LinkedFieldEvaluation>;
    }
  // `limit`: the BXL budget limit that rejected the pass, if one did. The
  // pool reports `maxMillis` as the card's time budget and `maxHeapGrowth`
  // as its memory budget.
  | {
      type: 'error';
      evaluationId: number;
      error: string;
      limit?: 'maxMillis' | 'maxHeapGrowth';
    };

// How deep a field's value may nest. Posting a value clones it, and both
// cloning it back on the worker's thread and serializing it there recurse on
// the stack, so a formula such as `reduce range(0; 4000) as $i (0; [.])`
// would overflow them. A value nested deeper becomes an evaluation error for
// its field, like any other formula failure.
export const MAX_RESULT_DEPTH = 256;

let passes = new Map<number, LinkedEvaluationPass>();
let reads = new Map<
  number,
  { resolve: (r: LinkedCardRead) => void; reject: (e: Error) => void }
>();
let nextReadId = 0;
// The evaluation running now. Reads happen only inside an evaluation, and
// the pool sends one at a time, so every read belongs to it.
let currentEvaluationId: number | undefined;

function nestedDeeperThan(value: unknown, limit: number): boolean {
  let stack: [unknown, number][] = [[value, 0]];
  while (stack.length > 0) {
    let [current, depth] = stack.pop()!;
    if (current === null || typeof current !== 'object') {
      continue;
    }
    if (depth >= limit) {
      return true;
    }
    for (let child of Object.values(current)) {
      stack.push([child, depth + 1]);
    }
  }
  return false;
}

function boundDepth(
  fields: Record<string, LinkedFieldEvaluation>,
): Record<string, LinkedFieldEvaluation> {
  for (let [name, evaluation] of Object.entries(fields)) {
    if (nestedDeeperThan(evaluation.value, MAX_RESULT_DEPTH)) {
      fields[name] = {
        value: null,
        reason: 'evaluation-error',
        error: `the value is nested deeper than ${MAX_RESULT_DEPTH} levels`,
        cardsRead: evaluation.cardsRead,
      };
    }
  }
  return fields;
}

function post(response: BxlThreadResponse) {
  parentPort!.postMessage(response);
}

function passFor(passId: number) {
  let pass = passes.get(passId);
  if (!pass) {
    pass = createLinkedEvaluationPass(
      {
        read(id) {
          let readId = nextReadId++;
          return new Promise<LinkedCardRead>((resolve, reject) => {
            reads.set(readId, { resolve, reject });
            post({
              type: 'read',
              evaluationId: currentEvaluationId!,
              readId,
              id,
            });
          });
        },
      },
      {
        libraries: (workerData as BxlThreadData).libraries,
        runtimeLimits: (workerData as BxlThreadData).runtimeLimits,
      },
    );
    passes.set(passId, pass);
  }
  return pass;
}

parentPort?.on('message', async (request: BxlThreadRequest) => {
  switch (request.type) {
    case 'read-result':
    case 'read-error': {
      let read = reads.get(request.readId);
      reads.delete(request.readId);
      if (request.type === 'read-result') {
        read?.resolve(request.result);
      } else {
        read?.reject(new Error(request.error));
      }
      return;
    }
    case 'close-pass':
      passes.delete(request.passId);
      return;
    case 'evaluate': {
      let { evaluationId, passId, card, fields } = request;
      currentEvaluationId = evaluationId;
      let response: BxlThreadResponse;
      try {
        response = {
          type: 'result',
          evaluationId,
          fields: boundDepth(
            await evaluateCardFields(passFor(passId), card, fields),
          ),
        };
      } catch (e) {
        response = {
          type: 'error',
          evaluationId,
          error: e instanceof Error ? e.message : String(e),
          limit: bxlBudgetLimit(e),
        };
      }
      currentEvaluationId = undefined;
      post(response);
      return;
    }
  }
});

post({ type: 'ready' });
