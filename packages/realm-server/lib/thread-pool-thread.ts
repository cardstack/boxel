// The thread's side of a `ThreadPool` (`thread-pool.ts`). A thread's module
// calls `serveJobs` with what it does with a request.
//
// A thread posts `{ ready: true }` once it has loaded its code, which starts
// the clock on its jobs. The pool sends `{ id, request }` and gets back
// `{ id, result }`, or
// `{ id, error }` when the work threw. While it works, a job may send
// `{ id, callId, call }`, which the main thread answers with
// `{ id, callId, reply }` or `{ id, callId, error }`. A thread can hold a job
// waiting for an answer and the job the main thread started to give it, so
// requests are served as they arrive, not one at a time.
import { parentPort } from 'node:worker_threads';

export interface SerializedError {
  message: string;
  stack?: string;
}

export type ToThread =
  | { id: number; request: unknown }
  | { id: number; callId: number; reply: unknown }
  | { id: number; callId: number; error: SerializedError };

export type FromThread =
  | { ready: true }
  | { id: number; result: unknown }
  | { id: number; error: SerializedError }
  | { id: number; callId: number; call: unknown };

// Asks the main thread to do something for the job, and waits for its answer.
export type CallMainThread = (call: unknown) => Promise<unknown>;

export function serveJobs<Request>(
  handle: (request: Request, call: CallMainThread) => Promise<unknown>,
): void {
  let port = parentPort!;
  // The calls each job is waiting on, by job and call.
  let waiting = new Map<
    number,
    Map<
      number,
      { resolve: (reply: unknown) => void; reject: (e: Error) => void }
    >
  >();
  let nextCallId = 0;
  port.on('message', async (message: ToThread) => {
    if ('callId' in message) {
      let calls = waiting.get(message.id);
      let pending = calls?.get(message.callId);
      calls?.delete(message.callId);
      if ('error' in message) {
        pending?.reject(errorFrom(message.error));
      } else {
        pending?.resolve(message.reply);
      }
      return;
    }
    let { id, request } = message;
    let calls = new Map<
      number,
      { resolve: (reply: unknown) => void; reject: (e: Error) => void }
    >();
    waiting.set(id, calls);
    let call: CallMainThread = (payload) =>
      new Promise((resolve, reject) => {
        let callId = nextCallId++;
        calls.set(callId, { resolve, reject });
        port.postMessage({ id, callId, call: payload } satisfies FromThread);
      });
    let response: FromThread;
    try {
      response = { id, result: await handle(request as Request, call) };
    } catch (e) {
      response = { id, error: serializeError(e) };
    }
    // A call still unanswered, such as one a rejected sibling left behind,
    // gets no answer once the job is done.
    waiting.delete(id);
    try {
      port.postMessage(response);
    } catch (e) {
      // A result that can't be copied to the main thread.
      port.postMessage({ id, error: serializeError(e) } satisfies FromThread);
    }
  });
  port.postMessage({ ready: true } satisfies FromThread);
}

export function serializeError(e: unknown): SerializedError {
  let error = e as { message?: string; stack?: string } | undefined;
  return { message: error?.message ?? String(e), stack: error?.stack };
}

export function errorFrom({ message, stack }: SerializedError): Error {
  let error = new Error(message);
  if (stack) {
    error.stack = stack;
  }
  return error;
}
