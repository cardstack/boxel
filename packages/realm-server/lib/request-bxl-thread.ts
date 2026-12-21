// Entry point of a request BXL pool thread (`request-bxl-pool.ts`).
//
// The thread posts `ready` once BXL has loaded. The pool then sends it one job
// at a time and the thread answers with `result` or `error`. A job runs
// synchronously from start to finish, so the pool can stop a runaway one only
// by terminating the thread.
//
// A mutation program resolves the links a card stores as it reads them, and
// only the realm on the pool's thread can resolve a link. The thread asks for
// each one with `resolve` and blocks on `Atomics.wait` until the pool posts
// the answer on the thread's own port, which it then reads synchronously.
//
// The thread keeps a clock for the job it is running in shared memory (see
// `RequestBxlClock`), so the pool charges a program only for the time the
// thread spent on it: not the time before the thread took it, not the time
// it waited on the pool's thread for a link, and not the time its answer
// waited for the pool's thread to read it.
import {
  parentPort,
  receiveMessageOnPort,
  workerData,
  type MessagePort,
} from 'node:worker_threads';

import {
  isBxlTransformError,
  prepareBxlTransform,
  type BxlTransformContext,
  type PreparedBxlTransform,
} from '@cardstack/bxl/transform';
import {
  isBxlMutationError,
  mutateBxlCardSource,
  type BxlCardSourceDocument,
  type BxlMutateCardSourceOptions,
  type BxlMutationReadEvent,
} from '@cardstack/bxl/mutation';

import { RequestBxlClock } from './request-bxl-clock.ts';

export interface RequestBxlThreadData {
  // A buffer laid out as `RequestBxlClock` says.
  signal: SharedArrayBuffer;
  port: MessagePort;
}

export type RequestBxlThreadRequest =
  | { type: 'prepare'; jobId: number; source: string }
  | {
      type: 'transform';
      jobId: number;
      source: string;
      input: unknown;
      context: BxlTransformContext;
    }
  | {
      type: 'mutate';
      jobId: number;
      document: BxlCardSourceDocument;
      source: string;
      // Everything but the callbacks, which the thread supplies.
      options: Omit<
        BxlMutateCardSourceOptions,
        'resolveReference' | 'resolveCard' | 'onRead'
      >;
    };

// A program's failure as the thread saw it, rebuilt on the pool's thread as
// the error BXL would have thrown inline.
export type RequestBxlThreadError =
  | {
      kind: 'transform';
      phase: 'parse' | 'profile' | 'evaluate';
      message: string;
    }
  | {
      kind: 'mutation';
      phase: string;
      code: string;
      statement: number;
      details?: Record<string, unknown>;
      message: string;
    }
  | { kind: 'other'; name: string; message: string };

// What a mutation program read and linked to before it finished or failed.
export interface RequestBxlMutationTrail {
  links: string[];
  reads: BxlMutationReadEvent[];
}

export type RequestBxlThreadResponse =
  | { type: 'ready' }
  | { type: 'resolve'; jobId: number; reference: string }
  | {
      type: 'result';
      jobId: number;
      value: unknown;
      trail?: RequestBxlMutationTrail;
    }
  | {
      type: 'error';
      jobId: number;
      error: RequestBxlThreadError;
      trail?: RequestBxlMutationTrail;
    };

export type RequestBxlResolveAnswer = { resolved: string } | { error: string };

const { signal, port } = workerData as RequestBxlThreadData;
const flag = new Int32Array(signal, 0, 3);
const times = new Float64Array(signal, RequestBxlClock.float64Offset, 3);

// Programs this thread has prepared, by source, so a predicate that judges
// many cards is parsed once here. Oldest out first past the cap.
const PREPARED_CAP = 1_000;
const prepared = new Map<string, PreparedBxlTransform>();

function preparedFor(source: string): PreparedBxlTransform {
  let program = prepared.get(source);
  if (program) {
    prepared.delete(source);
  } else {
    program = prepareBxlTransform(source, { syntax: 'solidified' });
    if (prepared.size >= PREPARED_CAP) {
      prepared.delete(prepared.keys().next().value!);
    }
  }
  prepared.set(source, program);
  return program;
}

function post(response: RequestBxlThreadResponse) {
  if (response.type === 'result' || response.type === 'error') {
    Atomics.store(flag, RequestBxlClock.state, RequestBxlClock.done);
  }
  parentPort!.postMessage(response);
}

function describe(e: unknown): RequestBxlThreadError {
  if (isBxlTransformError(e)) {
    return { kind: 'transform', phase: e.phase, message: e.message };
  }
  if (isBxlMutationError(e)) {
    return {
      kind: 'mutation',
      phase: e.phase,
      code: e.code,
      statement: e.statement,
      ...(e.details ? { details: e.details as Record<string, unknown> } : {}),
      message: e.message,
    };
  }
  return e instanceof Error
    ? { kind: 'other', name: e.name, message: e.message }
    : { kind: 'other', name: 'Error', message: String(e) };
}

function resolveOnPool(jobId: number, reference: string): string {
  Atomics.store(flag, RequestBxlClock.answered, 0);
  times[RequestBxlClock.waitingSince] = Date.now();
  Atomics.store(flag, RequestBxlClock.state, RequestBxlClock.waiting);
  post({ type: 'resolve', jobId, reference });
  Atomics.wait(flag, RequestBxlClock.answered, 0);
  times[RequestBxlClock.waited] +=
    Date.now() - times[RequestBxlClock.waitingSince];
  Atomics.store(flag, RequestBxlClock.state, RequestBxlClock.running);
  let answer = receiveMessageOnPort(port)!.message as RequestBxlResolveAnswer;
  if ('error' in answer) {
    throw new Error(answer.error);
  }
  return answer.resolved;
}

function run(request: RequestBxlThreadRequest) {
  let { jobId } = request;
  times[RequestBxlClock.startedAt] = Date.now();
  times[RequestBxlClock.waited] = 0;
  Atomics.store(flag, RequestBxlClock.state, RequestBxlClock.running);
  Atomics.store(flag, RequestBxlClock.job, jobId);
  let trail: RequestBxlMutationTrail | undefined;
  try {
    switch (request.type) {
      case 'prepare':
        preparedFor(request.source);
        post({ type: 'result', jobId, value: null });
        return;
      case 'transform':
        post({
          type: 'result',
          jobId,
          value: preparedFor(request.source).run(
            request.input,
            request.context,
          ),
        });
        return;
      case 'mutate': {
        let mutationTrail: RequestBxlMutationTrail = { links: [], reads: [] };
        trail = mutationTrail;
        let result = mutateBxlCardSource(request.document, request.source, {
          ...request.options,
          resolveReference: (reference) => resolveOnPool(jobId, reference),
          resolveCard: (id) => {
            mutationTrail.links.push(id);
            return { id };
          },
          onRead: (event) => mutationTrail.reads.push(event),
        });
        post({
          type: 'result',
          jobId,
          value: { document: result.document },
          trail: mutationTrail,
        });
        return;
      }
    }
  } catch (e: unknown) {
    post({
      type: 'error',
      jobId,
      error: describe(e),
      ...(trail ? { trail } : {}),
    });
  }
}

parentPort!.on('message', run);
post({ type: 'ready' });
