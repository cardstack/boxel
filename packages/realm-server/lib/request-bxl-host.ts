// Entry point of a request BXL pool process (`request-bxl-pool.ts`).
//
// The process runs one program at a time on one worker thread
// (`request-bxl-thread.ts`), and its own main thread does nothing but enforce
// the program's time budget and carry messages between the thread and the
// realm server. Because this main thread never runs a program, its timers
// fire on time, and it can stop a runaway program by terminating the thread.
//
// The program runs in its own process so that running out of memory can end
// only this process. A worker thread has a heap limit, but V8 aborts the whole
// process when one allocation overshoots it, so a thread inside the realm
// server could take the realm server down with it.
//
// Messages from the realm server: `job`, a program to run, and `resolved`,
// the answer to a link the program asked to resolve. Messages to it: `ready`
// once a thread has loaded BXL and can take a program, the thread's own
// `resolve`, `result` and `error`, and `over-budget` when this process stopped
// the program. After `over-budget` the process starts another thread and
// posts `ready` again. When the realm server goes away, so does the process.
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';

import { RequestBxlClock } from './request-bxl-clock.ts';
import type {
  RequestBxlResolveAnswer,
  RequestBxlThreadData,
  RequestBxlThreadRequest,
  RequestBxlThreadResponse,
} from './request-bxl-thread.ts';

export interface RequestBxlHostOptions {
  timeBudgetMs: number;
  heapLimitMb: number;
}

export type RequestBxlHostRequest =
  | { type: 'job'; job: RequestBxlThreadRequest }
  | { type: 'resolved'; jobId: number; answer: RequestBxlResolveAnswer };

export type RequestBxlHostResponse =
  | RequestBxlThreadResponse
  | {
      type: 'over-budget';
      jobId: number;
      reason: 'bxl-time-budget' | 'bxl-memory-budget';
    };

interface Thread {
  worker: Worker;
  port: MessagePort;
  flags: Int32Array;
  times: Float64Array;
  jobId?: number;
  timer?: ReturnType<typeof setTimeout>;
}

const { timeBudgetMs, heapLimitMb } = JSON.parse(
  process.argv[2],
) as RequestBxlHostOptions;

function send(response: RequestBxlHostResponse) {
  if (process.connected) {
    process.send!(response);
  }
}

let thread = start();

function start(): Thread {
  let signal = new SharedArrayBuffer(RequestBxlClock.bytes);
  let flags = new Int32Array(signal, 0, 3);
  Atomics.store(flags, RequestBxlClock.job, -1);
  let { port1, port2 } = new MessageChannel();
  let worker = new Worker(new URL('./request-bxl-thread.ts', import.meta.url), {
    workerData: { signal, port: port2 } satisfies RequestBxlThreadData,
    transferList: [port2],
    resourceLimits: { maxOldGenerationSizeMb: heapLimitMb },
    execArgv: [],
  });
  let started: Thread = {
    worker,
    port: port1,
    flags,
    times: new Float64Array(signal, RequestBxlClock.float64Offset, 3),
  };
  worker.on('message', (response: RequestBxlThreadResponse) => {
    if (started !== thread) {
      return;
    }
    if (response.type === 'result' || response.type === 'error') {
      clearTimeout(started.timer);
      started.jobId = undefined;
    }
    send(response);
  });
  worker.on('error', (e: Error & { code?: string }) => {
    if (started !== thread) {
      return;
    }
    if (e.code === 'ERR_WORKER_OUT_OF_MEMORY' && started.jobId !== undefined) {
      stop(started, 'bxl-memory-budget');
    } else {
      // Anything else is this process's own failure, which the realm server
      // reads from its exit.
      process.exit(1);
    }
  });
  worker.on('exit', () => {
    if (started === thread) {
      process.exit(1);
    }
  });
  return started;
}

// Stops the running program, reports why, and starts a thread for the next.
function stop(
  stopped: Thread,
  reason: 'bxl-time-budget' | 'bxl-memory-budget',
) {
  let jobId = stopped.jobId!;
  clearTimeout(stopped.timer);
  thread = start();
  void stopped.worker.terminate();
  stopped.port.close();
  send({ type: 'over-budget', jobId, reason });
}

// Charges the job for the time its thread has spent on it, and stops it once
// that reaches the budget. The time the thread waits on the realm server to
// resolve a link is not charged.
function checkTime(running: Thread, jobId: number) {
  if (running !== thread || running.jobId !== jobId) {
    return;
  }
  let { flags, times } = running;
  let charged = 0;
  if (Atomics.load(flags, RequestBxlClock.job) === jobId) {
    let state = Atomics.load(flags, RequestBxlClock.state);
    if (state === RequestBxlClock.done) {
      // The thread has answered; its message settles the job.
      return;
    }
    let now = Date.now();
    charged =
      now - times[RequestBxlClock.startedAt] - times[RequestBxlClock.waited];
    if (state === RequestBxlClock.waiting) {
      charged -= now - times[RequestBxlClock.waitingSince];
    }
  }
  if (charged >= timeBudgetMs) {
    stop(running, 'bxl-time-budget');
  } else {
    running.timer = setTimeout(
      () => checkTime(running, jobId),
      Math.max(1, timeBudgetMs - charged),
    );
  }
}

process.on('message', (request: RequestBxlHostRequest) => {
  switch (request.type) {
    case 'job': {
      let { jobId } = request.job;
      let running = thread;
      running.jobId = jobId;
      running.worker.postMessage(request.job);
      running.timer = setTimeout(() => checkTime(running, jobId), timeBudgetMs);
      return;
    }
    case 'resolved': {
      if (thread.jobId !== request.jobId) {
        return;
      }
      thread.port.postMessage(request.answer);
      Atomics.store(thread.flags, RequestBxlClock.answered, 1);
      Atomics.notify(thread.flags, RequestBxlClock.answered);
      return;
    }
  }
});

process.on('disconnect', () => process.exit(0));
