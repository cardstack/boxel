// The thread a rule's transform runs on. It is handed one job at a time and
// answers each with a value or the reason there is none. It holds nothing
// between jobs but the programs it has already parsed, so the pool can end it
// at any moment and start another.

import { parentPort } from 'node:worker_threads';
import { loadAllFormulaExtensions } from '@cardstack/bxl';
import {
  evaluateExpressions,
  evaluateTransform,
  type TransformResult,
} from './transform-bxl.ts';

// A rule's transform over its rows, or a card's own expressions over its
// fields.
export type TransformJob =
  | {
      id: number;
      source: string;
      rows: unknown[];
      self: unknown;
      // The refresh's day number, bound as `$today`.
      today: number;
    }
  | {
      id: number;
      expressions: { field: string; source: string }[];
      input: Record<string, unknown>;
    };

export type TransformAnswer = { id: number } & TransformResult;

// The formula families BXL loads on demand (financial, statistical and the
// rest) are loaded once here, since a transform is evaluated synchronously
// and could not wait for one.
let ready = loadAllFormulaExtensions().then(() =>
  parentPort!.postMessage('ready'),
);

parentPort!.on('message', async (job: TransformJob) => {
  let result: TransformResult;
  try {
    await ready;
    result =
      'expressions' in job
        ? { ok: true, value: evaluateExpressions(job.expressions, job.input) }
        : evaluateTransform(job.source, job.rows, job.self, job.today);
  } catch (error) {
    result = {
      ok: false,
      phase: 'evaluate',
      message: String((error as Error)?.message ?? error),
    };
  }
  parentPort!.postMessage({ id: job.id, ...result } satisfies TransformAnswer);
});
