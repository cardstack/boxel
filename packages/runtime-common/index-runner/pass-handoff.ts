import { param, query } from '../expression.ts';
import type { DBAdapter } from '../db.ts';
import type { QueuePublisher } from '../queue.ts';
import type { JobInfo } from '../worker.ts';
import { jobIdentity } from '../utils.ts';

// A running incremental pass and the queued pass behind it in the same lane
// can do much the same work. When one writer saves a module while a pass that
// reaches the same cards is running — a pass over an earlier save of that
// module, or over another module those cards import — the save queues a
// second pass. It can't join the running pass: that pass may have read the
// module before the save (see `IncrementalArgs.announcesOwnWrite`), and its
// args, which the worker already holds, can't take a file it wasn't given.
// Left alone, the running pass finishes re-indexing cards against code that
// is already out of date, and the queued pass re-indexes them again.
//
// A handoff ends the running pass early instead. Its changes are merged into
// the queued pass, by the same coalesce rule that merges a publish into a
// pending pass, and it stops at the next visit boundary without committing.
// The queued pass then indexes the union of both change sets against the
// newest code, and everyone waiting on the running pass is moved to the
// queued one (see `QueuePublisher.handOff`).
//
// Nothing the running pass did is committed: its staged rows are left for the
// janitor, like those of any pass that ends without committing. That is what
// keeps the handoff simple to reason about: the realm's generation, its
// commit ledger and its rows only ever move by a pass that ran to its commit.
// The queued pass re-visits everything the running pass visited, since the
// running pass's changes are now among its own.

// Whether running passes hand their work off at all. Off unless the worker
// turns it on (`INDEX_PASS_HANDOFF=true`). A handed-off job resolves with
// `{ handedOffTo }`, which a realm server only understands once its queue
// publisher follows such a job to its successor; one that doesn't reads it
// as a failed pass and fails the write waiting on it. Workers deploy ahead
// of realm servers, so the switch is turned on once every realm server
// publishing index jobs follows a handoff.
let handOffEnabled = false;

export function enableIndexPassHandoff(enabled: boolean): void {
  handOffEnabled = enabled;
}

// What a running pass decided about the queued pass it compared itself with.
export interface HandoffComparison {
  fromJobId: number;
  toJobId: number;
  handedOff: boolean;
}

// Told when a pass starts watching its lane, and of every comparison a
// running pass completes, so a caller can know what a pass did rather than
// wait and infer it. A pass starts watching before its first visit, so one
// that has made a visit without reporting `watching` never hands off. A check
// that fails before deciding reports no comparison.
export interface HandoffObserver {
  watching?(jobId: number): void;
  compared?(comparison: HandoffComparison): void;
}

let observer: HandoffObserver | undefined;

export function observeIndexPassHandoffs(
  handoffObserver: HandoffObserver | undefined,
): void {
  observer = handoffObserver;
}

// How often a running pass looks for a queued pass to hand its work to. One
// indexed read of the lane's next pending job, so it costs little; the
// fan-out comparison runs only when that job's changes differ from the last
// ones compared.
export const PASS_HANDOFF_CHECK_INTERVAL_MS = 2_000;

// What a handoff needs to know about the running pass.
export interface RunningPass {
  // Every URL the pass visits, its own changes among them.
  visits(): readonly string[];
  // How many of those visits it has yet to run.
  remaining(): number;
  // The URLs a pass over `urls` would visit (see `Batch.reach`).
  reach(urls: string[]): Promise<Set<string>>;
}

// Whether a running pass should hand its work to a queued pass whose fan-out
// is `reach`.
//
// The handoff costs the visits of the running pass that the queued pass would
// not have made on its own, since the queued pass now makes them; it saves
// the running pass's remaining visits. It is taken only when it saves more
// than it costs.
//
// It also moves the running pass's callers onto the queued pass, so they wait
// for the queued pass's whole run rather than for the rest of their own. That
// is the point when the queued pass covers the same cards: those callers'
// writes are out of date the moment the queued writes land. It is not when the
// queued pass is far larger: a save of one card followed by an edit to the
// module it adopts from would leave the save waiting for every card built on
// that module. So the queued pass may add at most as many visits as the
// running pass has, which bounds what a caller waits for at about twice what
// its own pass would have taken. A pass that received a handoff doesn't hand
// its work on again (see `IncrementalArgs.receivedHandOff`), so the bound
// holds however fast saves arrive.
export function shouldHandOff({
  visits,
  remaining,
  reach,
}: {
  visits: readonly string[];
  remaining: number;
  reach: Set<string>;
}): boolean {
  if (remaining <= 0) {
    return false;
  }
  let own = new Set(visits);
  let uncovered = 0;
  for (let url of own) {
    if (!reach.has(url)) {
      uncovered++;
    }
  }
  let added = 0;
  for (let url of reach) {
    if (!own.has(url)) {
      added++;
    }
  }
  return uncovered < remaining && added <= own.size;
}

// Thrown out of a running pass at the visit boundary after its work was
// handed off, so the pass ends without committing.
export class PassHandedOff extends Error {
  name = 'PassHandedOff';
  readonly toJobId: number;
  constructor(toJobId: number) {
    super(`the pass handed its work to job ${toJobId}`);
    this.toJobId = toJobId;
  }
}

interface QueuedPass {
  id: number;
  changes: string[];
}

// Watches a running pass's lane for a queued pass to hand its work to, and
// hands it off when `shouldHandOff` says to. The pass asks `handedOffTo` at
// each visit boundary and stops once it is set; it calls `stop()` before its
// commit, after which no handoff starts.
export class PassHandoff {
  #dbAdapter: DBAdapter;
  #handOff: NonNullable<QueuePublisher['handOff']>;
  #jobInfo: JobInfo & { concurrencyGroup: string };
  #log: { info(message: string): void; warn(message: string): void };
  #checkIntervalMs: number;
  #handedOffTo: number | undefined;
  #stopped = false;
  #loop: Promise<void> | undefined;
  #wake: (() => void) | undefined;
  // The queued pass last compared, keyed by id and changes, with its fan-out,
  // so a lane whose queued pass is unchanged is not walked again.
  #compared: { key: string; reach: Set<string> } | undefined;

  // Undefined when the pass can't hand off: handoffs are switched off, or the
  // pass runs outside a queue job, in a job with no lane, or on a queue that
  // can't move a job's waiters.
  static for({
    dbAdapter,
    queuePublisher,
    jobInfo,
    log,
    checkIntervalMs = PASS_HANDOFF_CHECK_INTERVAL_MS,
  }: {
    dbAdapter: DBAdapter;
    queuePublisher: QueuePublisher;
    jobInfo: JobInfo | undefined;
    log: { info(message: string): void; warn(message: string): void };
    checkIntervalMs?: number;
  }): PassHandoff | undefined {
    let handOff = queuePublisher.handOff?.bind(queuePublisher);
    if (
      !handOffEnabled ||
      dbAdapter.kind !== 'pg' ||
      !handOff ||
      !jobInfo ||
      jobInfo.jobId <= 0 ||
      !jobInfo.concurrencyGroup
    ) {
      return undefined;
    }
    return new PassHandoff({
      dbAdapter,
      handOff,
      jobInfo: { ...jobInfo, concurrencyGroup: jobInfo.concurrencyGroup },
      log,
      checkIntervalMs,
    });
  }

  private constructor({
    dbAdapter,
    handOff,
    jobInfo,
    log,
    checkIntervalMs,
  }: {
    dbAdapter: DBAdapter;
    handOff: NonNullable<QueuePublisher['handOff']>;
    jobInfo: JobInfo & { concurrencyGroup: string };
    log: { info(message: string): void; warn(message: string): void };
    checkIntervalMs: number;
  }) {
    this.#dbAdapter = dbAdapter;
    this.#handOff = handOff;
    this.#jobInfo = jobInfo;
    this.#log = log;
    this.#checkIntervalMs = checkIntervalMs;
  }

  // The job the pass's work was handed to, once it has been.
  get handedOffTo(): number | undefined {
    return this.#handedOffTo;
  }

  // Starts watching, once the pass knows what it visits.
  watch(pass: RunningPass): void {
    if (this.#loop || this.#stopped) {
      return;
    }
    observer?.watching?.(this.#jobInfo.jobId);
    this.#loop = this.#run(pass);
  }

  // Ends the watch and waits out a check in progress, so a handoff is either
  // done or never starts once this resolves.
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#wake?.();
    await this.#loop;
  }

  async #run(pass: RunningPass): Promise<void> {
    while (!this.#stopped && this.#handedOffTo === undefined) {
      await new Promise<void>((resolve) => {
        let timer = setTimeout(resolve, this.#checkIntervalMs);
        this.#wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.#wake = undefined;
      if (this.#stopped) {
        return;
      }
      try {
        await this.#check(pass);
      } catch (err: unknown) {
        // A failed check leaves the pass running to its end, as it would
        // without a handoff; the next check tries again.
        this.#log.warn(
          `${jobIdentity(this.#jobInfo)} could not check for a queued pass to hand its work to: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  async #check(pass: RunningPass): Promise<void> {
    let queued = await this.#nextQueuedPass();
    if (!queued) {
      return;
    }
    let key = `${queued.id}:${[...queued.changes].sort().join('\n')}`;
    if (this.#compared?.key !== key) {
      this.#compared = { key, reach: await pass.reach(queued.changes) };
    }
    let visits = pass.visits();
    let remaining = pass.remaining();
    if (this.#stopped) {
      return;
    }
    let handedOff =
      shouldHandOff({ visits, remaining, reach: this.#compared.reach }) &&
      (await this.#handOff({
        fromJobId: this.#jobInfo.jobId,
        toJobId: queued.id,
      }));
    if (handedOff) {
      this.#handedOffTo = queued.id;
      this.#log.info(
        `${jobIdentity(this.#jobInfo)} handed its work to job ${queued.id} with ${remaining} of ${visits.length} visits left, which that job's pass of ${this.#compared.reach.size} visits re-runs; stopping without committing`,
      );
    }
    observer?.compared?.({
      fromJobId: this.#jobInfo.jobId,
      toJobId: queued.id,
      handedOff,
    });
  }

  // The pass the lane runs next: its oldest pending incremental pass. A pass
  // indexing an automation run's commit merges with nothing (see
  // `RunIndexing`), so a lane whose next pass is one has nothing to hand to.
  async #nextQueuedPass(): Promise<QueuedPass | undefined> {
    let [row] = (await query(this.#dbAdapter, [
      `SELECT j.id, j.args FROM jobs j
       WHERE j.status = 'unfulfilled'
         AND j.job_type = 'incremental-index'
         AND j.concurrency_group =`,
      param(this.#jobInfo.concurrencyGroup),
      `AND j.id <>`,
      param(this.#jobInfo.jobId),
      `AND NOT EXISTS (
         SELECT 1 FROM job_reservations r
         WHERE r.job_id = j.id
           AND r.locked_until > NOW()
           AND r.completed_at IS NULL
       )
       ORDER BY j.created_at, j.id
       LIMIT 1`,
    ])) as { id: number | string; args: unknown }[];
    if (!row) {
      return undefined;
    }
    let args = row.args as {
      changes?: unknown;
      dependents?: unknown;
      runIndexing?: unknown;
    } | null;
    if (!args || !Array.isArray(args.changes) || args.runIndexing) {
      return undefined;
    }
    // A queued pass visits its dependents as it visits its changes, so its
    // fan-out starts from both.
    let changes = [
      ...args.changes
        .map((change) =>
          change && typeof change === 'object'
            ? (change as { url?: unknown }).url
            : undefined,
        )
        .filter((url): url is string => typeof url === 'string'),
      ...(Array.isArray(args.dependents)
        ? args.dependents.filter(
            (url): url is string => typeof url === 'string',
          )
        : []),
    ];
    return { id: Number(row.id), changes };
  }
}
