// The worker's `BxlEvaluator`: evaluates each card's computed fields in a pool
// of worker threads, with a per-card time and memory budget, so a runaway
// formula fails its own card instead of stalling the index pass (ADR 064
// §1.4). The Node indexer core calls it through the
// `BxlEvaluator` interface in runtime-common and doesn't know it runs in
// threads.
//
// BXL stops a runaway formula itself (ADR 064 §1.4): its runtime limits
// meter time, work, regular expressions and allocation on the thread that
// runs it. The pool's budgets are a second layer over those. They bound a
// card's time across all its fields, and a heap that the memos of a long
// pass fill rather than one formula, and the pool can terminate a thread
// where BXL can only stop at the next check.
//
// - **Time.** A card may compute for `timeBudgetMs`, measured as its thread's
//   own event-loop active time (`eventLoopUtilization`), not wall time. The
//   thread is idle while it waits on the linked-card reader, which runs on
//   this thread and reads the database, so a slow database never fails a
//   card; and a stall on this thread never counts against a card that has
//   already finished. When the budget runs out the card's evaluation answers
//   `bxl-time-budget`, and the thread is terminated and replaced. A formula
//   run that outlasts BXL's own `maxMillis` answers the same reason without
//   costing the thread, and one that grows the heap past BXL's
//   `maxHeapGrowth` answers `bxl-memory-budget`.
// - **Memory.** A thread may use `heapLimitMb` of heap, garbage not yet
//   collected included. The pool samples each working thread's heap every few
//   milliseconds, and terminates and replaces a thread it finds over the
//   limit. V8's own heap limit can't be the budget. When one allocation
//   overshoots it by more than the 16 MB Node adds as the limit is reached, V8
//   aborts the whole process, not the thread. And a process started with
//   `--max-old-space-size`, as the deployed workers are, gives that limit to
//   its threads in place of theirs.
//
//   Sampling doesn't contain everything. A stall on this thread delays it, and
//   a native call that allocates hundreds of megabytes at once, such as
//   `split("")` on a huge string, can't be stopped partway, so it can abort the
//   process even after its card was answered.
//
//   The memos of the passes a thread holds live in the same heap and grow with
//   every card a pass reads, so a large pass can fill the heap under an
//   ordinary card. The card that was running then gets one more try on a fresh
//   thread, whose memos are empty, and answers `bxl-memory-budget` only if it
//   runs out there too.
//
// A thread runs one card at a time, so terminating it fails only the card
// that ran out of budget. Each thread keeps one memo per index pass, so a pass
// spread over several threads shares its memo within each thread.
//
// Telemetry goes to the `boxel:node-index` channel as JSON lines: one
// `bxl-over-budget` line per card stopped, and a `bxl-pool` summary per
// `reportIntervalMs` window in which anything ran, with queue wait, busy
// threads and over-budget evaluations by definition. Each card's
// own queue wait and evaluation time come back in its result, for the row's
// diagnostics.

import { Worker } from 'node:worker_threads';
import type { EventLoopUtilization } from 'node:perf_hooks';

import { logger } from '@cardstack/runtime-common';
import type {
  BxlCardEvaluation,
  BxlCardEvaluationRequest,
  BxlEvaluationPass,
  BxlEvaluator,
  BxlOverBudgetReason,
} from '@cardstack/runtime-common/bxl-evaluator';
import type { BuiltinLibraryName, LinkedCardReader } from '@cardstack/bxl';

import type {
  BxlThreadData,
  BxlThreadRequest,
  BxlThreadResponse,
} from './bxl-evaluation-thread.ts';

export const NODE_INDEX_CHANNEL = 'boxel:node-index';

// Two threads keep one runaway card from halving a worker's evaluation
// throughput while its replacement starts. The worker's CPU sizing decides
// the real number once the Node indexer runs.
export const BXL_POOL_DEFAULT_THREADS = 2;

// A card's formulas take well under a millisecond in the common case (the
// spike measured 0.068 ms median, 0.156 ms p95 for a whole row), so a second
// of compute is only ever spent by a formula that won't finish.
export const BXL_CARD_TIME_BUDGET_MS = 1_000;

// A thread holds about 17 MB once BXL has loaded and evaluated a formula,
// which leaves about 110 MB for one card's evaluation and the memos of the
// passes the thread holds.
export const BXL_THREAD_HEAP_LIMIT_MB = 128;

// V8's own limit on a thread's heap, which only backs up the sampling. It sits
// far above `heapLimitMb`, because reaching it can abort the process.
const BXL_THREAD_V8_HEAP_LIMIT_MB = 1024;

// Bounds the space V8 allocates new values in, so that it collects garbage
// often. A sample counts garbage, and with V8's default a formula that appends
// to a small list a few thousand times would go over budget on garbage alone.
const BXL_THREAD_YOUNG_GENERATION_MB = 8;

// How often a working thread's heap is sampled. Most cards finish before the
// first sample. A formula that doubles a value takes tens of milliseconds to
// go from the budget to a size that endangers the process.
const BXL_HEAP_SAMPLE_MS = 5;

// How long a thread must have computed since its last sample to be sampled
// again. A sample wakes the thread and so counts a little against its card's
// time budget, which a card waiting on a long read must not be charged for.
const BXL_HEAP_SAMPLE_MIN_COMPUTE_MS = 0.5;

export const BXL_POOL_REPORT_INTERVAL_MS = 60_000;

export interface BxlEvaluationPoolOptions {
  threads?: number;
  timeBudgetMs?: number;
  heapLimitMb?: number;
  libraries?: BuiltinLibraryName[];
  reportIntervalMs?: number;
  // BXL's own runtime limits for each formula run, in place of its defaults.
  // Explicit limits take BXL's streaming route for every formula, so the
  // pool's tests pass them to switch BXL's limits off and reach the pool's
  // budgets.
  runtimeLimits?: BxlThreadData['runtimeLimits'];
}

export interface BxlOverBudgetCount {
  definition: string;
  reason: BxlOverBudgetReason;
  count: number;
}

export interface BxlEvaluationPoolStats {
  // Threads started and not yet stopped, ready or still loading BXL.
  threads: number;
  busyThreads: number;
  queued: number;
  // Cards finished since the pool started: evaluated, over budget, or
  // rejected.
  evaluations: number;
  // Threads replaced after they were terminated or died.
  restarts: number;
  overBudget: BxlOverBudgetCount[];
}

interface PassState {
  id: number;
  reader: LinkedCardReader;
  closed: boolean;
  // Threads holding a memo for this pass, told when it closes.
  threads: Set<Thread>;
}

interface Job {
  id: number;
  pass: PassState;
  request: BxlCardEvaluationRequest;
  queuedAt: number;
  resolve: (evaluation: BxlCardEvaluation) => void;
  reject: (error: Error) => void;
  // Set once a thread picks the job up.
  thread?: Thread;
  startedAt?: number;
  // The thread's event-loop utilization when the job started, which its
  // compute time is measured from.
  startedUtilization?: EventLoopUtilization;
  timer?: ReturnType<typeof setTimeout>;
  // Set once the job ran out of memory and went back on the queue for a
  // fresh thread.
  retriedForMemory?: boolean;
}

interface Thread {
  worker: Worker;
  ready: boolean;
  job?: Job;
  // Set once the thread has run a card, so its memos may hold passes.
  used?: boolean;
  // Whether the thread's heap is being sampled.
  sampling?: boolean;
}

interface ReportWindow {
  startedAt: number;
  evaluations: number;
  queueWaits: number[];
  maxQueued: number;
  maxBusy: number;
  // Busy threads integrated over time, for the window's mean.
  busyThreadMs: number;
  busySince: number;
  restarts: number;
  overBudget: Map<string, BxlOverBudgetCount>;
}

const log = logger(NODE_INDEX_CHANNEL);

export class BxlEvaluationPool implements BxlEvaluator {
  readonly size: number;
  readonly timeBudgetMs: number;
  readonly heapLimitMb: number;
  readonly reportIntervalMs: number;
  #libraries: BuiltinLibraryName[] | undefined;
  #runtimeLimits: BxlThreadData['runtimeLimits'];
  #threads = new Set<Thread>();
  #queue: Job[] = [];
  #passes = new Map<number, PassState>();
  #nextPassId = 0;
  #nextJobId = 0;
  #closed = false;
  #evaluations = 0;
  #restarts = 0;
  #overBudget = new Map<string, BxlOverBudgetCount>();
  #window: ReportWindow;
  #reportTimer: ReturnType<typeof setInterval>;

  constructor({
    threads = BXL_POOL_DEFAULT_THREADS,
    timeBudgetMs = BXL_CARD_TIME_BUDGET_MS,
    heapLimitMb = BXL_THREAD_HEAP_LIMIT_MB,
    libraries,
    reportIntervalMs = BXL_POOL_REPORT_INTERVAL_MS,
    runtimeLimits,
  }: BxlEvaluationPoolOptions = {}) {
    if (!(threads >= 1)) {
      throw new Error(`a BXL evaluation pool needs at least one thread`);
    }
    this.size = threads;
    this.timeBudgetMs = timeBudgetMs;
    this.heapLimitMb = heapLimitMb;
    this.reportIntervalMs = reportIntervalMs;
    this.#libraries = libraries;
    this.#runtimeLimits = runtimeLimits;
    this.#window = this.#newWindow();
    this.#reportTimer = setInterval(() => this.report(), reportIntervalMs);
    this.#reportTimer.unref();
  }

  beginPass(reader: LinkedCardReader): BxlEvaluationPass {
    let pass: PassState = {
      id: this.#nextPassId++,
      reader,
      closed: false,
      threads: new Set(),
    };
    this.#passes.set(pass.id, pass);
    return {
      evaluateCard: (request) => this.#enqueue(pass, request),
      close: () => {
        pass.closed = true;
        this.#passes.delete(pass.id);
        for (let thread of pass.threads) {
          if (thread.job?.pass !== pass) {
            this.#post(thread, { type: 'close-pass', passId: pass.id });
            pass.threads.delete(thread);
          }
        }
      },
    };
  }

  stats(): BxlEvaluationPoolStats {
    return {
      threads: this.#threads.size,
      busyThreads: this.#busyCount(),
      queued: this.#queue.length,
      evaluations: this.#evaluations,
      restarts: this.#restarts,
      overBudget: [...this.#overBudget.values()].map((c) => ({ ...c })),
    };
  }

  // Logs the current window's summary, if anything ran in it, and starts a
  // new window. Runs every `reportIntervalMs`; tests call it directly.
  report(): void {
    let window = this.#window;
    let now = performance.now();
    this.#accrueBusy(now);
    this.#window = this.#newWindow();
    if (window.evaluations === 0 && window.restarts === 0) {
      return;
    }
    let waits = [...window.queueWaits].sort((a, b) => a - b);
    let windowMs = now - window.startedAt;
    log.info(
      JSON.stringify({
        channel: NODE_INDEX_CHANNEL,
        event: 'bxl-pool',
        windowMs: Math.round(windowMs),
        size: this.size,
        threads: this.#threads.size,
        busyThreadsMean: round(window.busyThreadMs / Math.max(windowMs, 1)),
        busyThreadsMax: window.maxBusy,
        queuedMax: window.maxQueued,
        queueWaitMs: {
          p50: round(percentile(waits, 0.5)),
          p95: round(percentile(waits, 0.95)),
          max: round(waits[waits.length - 1] ?? 0),
        },
        evaluations: window.evaluations,
        restarts: window.restarts,
        overBudget: [...window.overBudget.values()],
      }),
    );
  }

  // Stops every thread. Cards still queued or running reject.
  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#reportTimer);
    let error = new Error('the BXL evaluation pool is closed');
    for (let job of this.#queue.splice(0)) {
      job.reject(error);
    }
    let threads = [...this.#threads];
    for (let thread of threads) {
      this.#remove(thread);
      let job = thread.job;
      if (job) {
        this.#settle(job, () => job.reject(error));
      }
    }
    await Promise.all(threads.map((t) => t.worker.terminate()));
  }

  #enqueue(
    pass: PassState,
    request: BxlCardEvaluationRequest,
  ): Promise<BxlCardEvaluation> {
    if (pass.closed) {
      return Promise.reject(new Error('this BXL evaluation pass is closed'));
    }
    if (this.#closed) {
      return Promise.reject(new Error('the BXL evaluation pool is closed'));
    }
    return new Promise((resolve, reject) => {
      this.#queue.push({
        id: this.#nextJobId++,
        pass,
        request,
        queuedAt: performance.now(),
        resolve,
        reject,
      });
      this.#window.maxQueued = Math.max(
        this.#window.maxQueued,
        this.#queue.length,
      );
      this.#dispatch();
    });
  }

  #dispatch() {
    while (this.#queue.length > 0) {
      if (this.#assignOne()) {
        continue;
      }
      // A thread still loading BXL takes the next job once it's ready, so
      // only start another when the starting ones can't cover the queue.
      let starting = [...this.#threads].filter((t) => !t.ready).length;
      if (this.#threads.size < this.size && starting < this.#queue.length) {
        this.#start();
        continue;
      }
      return;
    }
  }

  // Gives the first job an idle, ready thread can take to that thread. A card
  // retried for memory waits for a thread that has run no card yet: an older
  // thread's memos may be what filled the heap, and running the retry there
  // would fail an ordinary card again.
  #assignOne(): boolean {
    for (let thread of this.#threads) {
      if (!thread.ready || thread.job) {
        continue;
      }
      let index = this.#queue.findIndex(
        (job) => !job.retriedForMemory || !thread.used,
      );
      if (index !== -1) {
        let [job] = this.#queue.splice(index, 1);
        this.#run(thread, job);
        return true;
      }
    }
    return false;
  }

  #run(thread: Thread, job: Job) {
    let now = performance.now();
    this.#accrueBusy(now);
    thread.job = job;
    thread.used = true;
    job.thread = thread;
    job.startedAt = now;
    this.#window.queueWaits.push(now - job.queuedAt);
    this.#window.maxBusy = Math.max(this.#window.maxBusy, this.#busyCount());
    job.pass.threads.add(thread);
    // A busy thread holds the process open, or a caller awaiting its result
    // could see the process exit under it; an idle one must not.
    thread.worker.ref();
    job.startedUtilization = thread.worker.performance.eventLoopUtilization();
    try {
      this.#post(thread, {
        type: 'evaluate',
        evaluationId: job.id,
        passId: job.pass.id,
        card: job.request.card,
        fields: job.request.fields,
      });
    } catch (e) {
      // A card that can't be sent to a thread, such as one holding a value
      // that can't be cloned, fails without costing the thread.
      this.#settle(job, () => job.reject(e as Error));
      return;
    }
    this.#checkClockIn(job, this.timeBudgetMs);
    if (!thread.sampling) {
      thread.sampling = true;
      this.#sampleHeap(thread);
    }
  }

  // Samples the thread's heap until a sample finds it idle and within its
  // limit. The last sample comes after the thread's last card, so memos that
  // grow over many cards, each too quick to be sampled, are still caught.
  #sampleHeap(thread: Thread, sampledAt?: EventLoopUtilization) {
    setTimeout(async () => {
      let { performance } = thread.worker;
      if (
        thread.job &&
        sampledAt &&
        performance.eventLoopUtilization(sampledAt).active <
          BXL_HEAP_SAMPLE_MIN_COMPUTE_MS
      ) {
        this.#sampleHeap(thread, sampledAt);
        return;
      }
      sampledAt = performance.eventLoopUtilization();
      let usedBytes: number;
      try {
        usedBytes = (await thread.worker.getHeapStatistics()).used_heap_size;
      } catch {
        return; // the thread has stopped
      }
      if (!this.#threads.has(thread)) {
        return;
      }
      if (usedBytes > this.heapLimitMb * 1024 * 1024) {
        this.#outOfMemory(thread);
      } else if (thread.job) {
        this.#sampleHeap(thread, sampledAt);
      } else {
        thread.sampling = false;
      }
    }, BXL_HEAP_SAMPLE_MS).unref();
  }

  #outOfMemory(thread: Thread) {
    let { job } = thread;
    if (!job) {
      this.#remove(thread);
      void thread.worker.terminate();
      this.#replace();
    } else if (job.retriedForMemory) {
      this.#overBudgetStop(job, 'bxl-memory-budget');
    } else {
      this.#retryOnFreshThread(job);
    }
  }

  #start() {
    let worker = new Worker(
      new URL('./bxl-evaluation-thread.ts', import.meta.url),
      {
        workerData: {
          libraries: this.#libraries,
          runtimeLimits: this.#runtimeLimits,
        } satisfies BxlThreadData,
        resourceLimits: {
          maxOldGenerationSizeMb: BXL_THREAD_V8_HEAP_LIMIT_MB,
          maxYoungGenerationSizeMb: BXL_THREAD_YOUNG_GENERATION_MB,
        },
      },
    );
    worker.unref();
    let thread: Thread = { worker, ready: false };
    this.#threads.add(thread);
    worker.on('message', (response: BxlThreadResponse) =>
      this.#onMessage(thread, response),
    );
    worker.on('error', (e: Error & { code?: string }) => {
      if (e.code === 'ERR_WORKER_OUT_OF_MEMORY' && thread.job) {
        this.#outOfMemory(thread);
      } else {
        this.#die(thread, e);
      }
    });
    // A message this thread can't decode, such as a result nested too deep
    // to clone back, would otherwise leave the card waiting with its thread
    // idle, where the compute clock never reaches the budget. The thread
    // bounds a result's depth before it posts it, so this is a backstop.
    worker.on('messageerror', (e) => {
      void worker.terminate();
      this.#die(thread, e as Error);
    });
    worker.on('exit', (code) => {
      this.#die(thread, new Error(`the BXL thread exited with code ${code}`));
    });
  }

  #onMessage(thread: Thread, response: BxlThreadResponse) {
    if (response.type === 'ready') {
      thread.ready = true;
      // Without this, a replacement that never runs a card holds the process
      // open, although it was unref-ed when it started.
      thread.worker.unref();
      this.#dispatch();
      return;
    }
    let job = thread.job;
    if (!job || job.id !== response.evaluationId) {
      return;
    }
    switch (response.type) {
      case 'read':
        this.#read(thread, job, response.readId, response.id);
        return;
      case 'result':
        this.#settle(job, () =>
          job.resolve({
            status: 'evaluated',
            fields: response.fields,
            timings: timings(job),
          }),
        );
        return;
      case 'error':
        if (response.limit) {
          this.#finishOverBudget(
            job,
            response.limit === 'maxMillis'
              ? 'bxl-time-budget'
              : 'bxl-memory-budget',
            response.error,
            this.#computedMs(job),
          );
        } else {
          this.#settle(job, () => job.reject(new Error(response.error)));
        }
        return;
    }
  }

  // Answers a thread's read even after the job that asked has ended: the
  // thread's pass holds a slot for every read it started, and a later card
  // reading the same card awaits that slot, so an unanswered read would
  // leave the later card waiting until its budget ran out.
  #read(thread: Thread, job: Job, readId: number, id: string) {
    let answer = (message: BxlThreadRequest) => {
      if (!this.#threads.has(thread)) {
        return;
      }
      try {
        this.#post(thread, message);
      } catch (e) {
        this.#post(thread, {
          type: 'read-error',
          evaluationId: job.id,
          readId,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    };
    Promise.resolve()
      .then(() => job.pass.reader.read(id))
      .then(
        (result) =>
          answer({ type: 'read-result', evaluationId: job.id, readId, result }),
        (e) =>
          answer({
            type: 'read-error',
            evaluationId: job.id,
            readId,
            error: e instanceof Error ? e.message : String(e),
          }),
      );
  }

  // Checks the job's compute time after `ms`. The timer runs on this thread,
  // so it can fire late, after a stall here, or early relative to the
  // thread's compute when the thread spent time idle waiting on reads; the
  // check reads the thread's own active time and waits again for whatever
  // budget is left.
  #checkClockIn(job: Job, ms: number) {
    job.timer = setTimeout(() => {
      if (job.thread?.job !== job) {
        return;
      }
      let computedMs = this.#computedMs(job);
      if (computedMs >= this.timeBudgetMs) {
        this.#overBudgetStop(job, 'bxl-time-budget', computedMs);
      } else {
        this.#checkClockIn(job, this.timeBudgetMs - computedMs);
      }
    }, ms);
  }

  #computedMs(job: Job): number {
    return job.thread!.worker.performance.eventLoopUtilization(
      job.startedUtilization,
    ).active;
  }

  // Stops a card that went over budget along with its thread, which may be
  // stuck in code nothing else can interrupt, or already out of memory.
  #overBudgetStop(job: Job, reason: BxlOverBudgetReason, computedMs?: number) {
    let thread = job.thread!;
    // Removed first, so settling the job doesn't hand the thread another.
    this.#remove(thread);
    void thread.worker.terminate();
    this.#finishOverBudget(
      job,
      reason,
      reason === 'bxl-time-budget'
        ? `the card's formulas computed for more than ${this.timeBudgetMs} ms`
        : `the card's evaluation used more than its thread's ${this.heapLimitMb} MB heap limit`,
      computedMs,
    );
    this.#replace();
  }

  // Puts a job whose thread ran out of memory back at the head of the queue,
  // for a fresh thread with no pass memos, so a card that only ran out
  // because the memos filled the heap still evaluates.
  #retryOnFreshThread(job: Job) {
    let thread = job.thread!;
    clearTimeout(job.timer);
    this.#remove(thread);
    void thread.worker.terminate();
    thread.job = undefined;
    job.thread = undefined;
    job.startedAt = undefined;
    job.startedUtilization = undefined;
    job.retriedForMemory = true;
    this.#queue.unshift(job);
    this.#replace();
    this.#dispatch();
  }

  // `computedMs` is the thread's compute time for the card, when it could
  // still be read; a thread that ran out of memory is gone.
  #finishOverBudget(
    job: Job,
    reason: BxlOverBudgetReason,
    message: string,
    computedMs?: number,
  ) {
    this.#settle(job, () => {
      let { definition, card } = job.request;
      let key = `${reason} ${definition}`;
      for (let counts of [this.#overBudget, this.#window.overBudget]) {
        let count = counts.get(key) ?? { definition, reason, count: 0 };
        count.count++;
        counts.set(key, count);
      }
      let jobTimings = timings(job);
      log.info(
        JSON.stringify({
          channel: NODE_INDEX_CHANNEL,
          event: 'bxl-over-budget',
          definition,
          card: card.id,
          reason,
          timeBudgetMs: this.timeBudgetMs,
          heapLimitMb: this.heapLimitMb,
          computedMs: computedMs === undefined ? undefined : round(computedMs),
          ...roundTimings(jobTimings),
        }),
      );
      job.resolve({
        status: 'over-budget',
        reason,
        message,
        timings: jobTimings,
      });
    });
  }

  // Ends a running job: stops its clock, frees its thread and counts it, then
  // answers the caller.
  #settle(job: Job, answer: () => void) {
    clearTimeout(job.timer);
    let thread = job.thread!;
    if (thread.job === job) {
      this.#accrueBusy(performance.now());
      thread.job = undefined;
      thread.worker.unref();
      if (job.pass.closed) {
        this.#post(thread, { type: 'close-pass', passId: job.pass.id });
        job.pass.threads.delete(thread);
      }
    }
    this.#evaluations++;
    this.#window.evaluations++;
    answer();
    this.#dispatch();
  }

  // A thread that died on its own, not because the pool stopped it.
  #die(thread: Thread, error: Error) {
    if (!this.#threads.has(thread)) {
      return;
    }
    let { job, ready } = thread;
    this.#remove(thread);
    if (job) {
      this.#settle(job, () => job.reject(error));
    }
    if (!ready) {
      // A thread that can't start is likely to fail the same way again, so
      // it isn't replaced. When no thread is left to serve them, the cards
      // waiting fail instead of waiting on endless restarts. A card retried
      // for memory runs only on a thread that has run no card yet, so it
      // fails too once no such thread is left.
      if (this.#threads.size === 0) {
        for (let queued of this.#queue.splice(0)) {
          queued.reject(error);
        }
      } else if (![...this.#threads].some((t) => !t.used)) {
        let retried = this.#queue.filter((j) => j.retriedForMemory);
        this.#queue = this.#queue.filter((j) => !j.retriedForMemory);
        for (let queued of retried) {
          queued.reject(error);
        }
      }
      return;
    }
    this.#replace();
  }

  #remove(thread: Thread) {
    this.#accrueBusy(performance.now());
    this.#threads.delete(thread);
    for (let pass of this.#passes.values()) {
      pass.threads.delete(thread);
    }
  }

  #replace() {
    if (this.#closed) {
      return;
    }
    this.#restarts++;
    this.#window.restarts++;
    // Settling the stopped thread's card may already have started one for
    // the queue.
    if (this.#threads.size < this.size) {
      this.#start();
    }
  }

  #post(thread: Thread, request: BxlThreadRequest) {
    thread.worker.postMessage(request);
  }

  #busyCount() {
    let busy = 0;
    for (let thread of this.#threads) {
      if (thread.job) {
        busy++;
      }
    }
    return busy;
  }

  #accrueBusy(now: number) {
    this.#window.busyThreadMs +=
      this.#busyCount() * (now - this.#window.busySince);
    this.#window.busySince = now;
  }

  #newWindow(): ReportWindow {
    let now = performance.now();
    return {
      startedAt: now,
      evaluations: 0,
      queueWaits: [],
      maxQueued: this.#queue.length,
      maxBusy: this.#busyCount(),
      busyThreadMs: 0,
      busySince: now,
      restarts: 0,
      overBudget: new Map(),
    };
  }
}

function timings(job: Job) {
  let startedAt = job.startedAt ?? job.queuedAt;
  return {
    queueWaitMs: startedAt - job.queuedAt,
    evaluationMs: performance.now() - startedAt,
  };
}

function roundTimings(t: { queueWaitMs: number; evaluationMs: number }) {
  return {
    queueWaitMs: round(t.queueWaitMs),
    evaluationMs: round(t.evaluationMs),
  };
}

function round(n: number) {
  return Math.round(n * 100) / 100;
}

function percentile(sorted: number[], p: number) {
  if (sorted.length === 0) {
    return 0;
  }
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}
