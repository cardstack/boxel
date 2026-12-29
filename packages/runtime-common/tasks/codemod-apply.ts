import type * as JSONTypes from 'json-typescript';
import { uniqBy } from 'lodash-es';
import { v4 as uuidv4 } from 'uuid';

import {
  codemodRefusal,
  hasHadNotice,
  realmsOpenToHelpers,
  type CodemodRefusal,
  type Notice,
} from '../codemod-batch-realms.ts';
import type { RealmReport } from '../codemod/realm-report.ts';
import { computeContentHash } from '../content-hash.ts';
import {
  fetchRealmOwnerUserId,
  getMatrixUsername,
  jobIdentity,
  param,
  query,
  SupportedMimeType,
  type PgPrimitive,
  type DBAdapter,
  type Querier,
} from '../index.ts';
import { effectiveHasError, prerenderedJoin } from '../index-query-engine.ts';
import { codemodVersion } from '../indexer-version.ts';
import {
  COMMITS_WITHOUT_REVISION,
  enqueueCodemodApply,
  enqueueCodemodBatchAdvance,
  REVERTS_NOT_LISTED,
  type CodemodApplyArgs,
} from '../jobs/codemod-batch.ts';
import { indexJobsLeftBy } from '../jobs/indexing.ts';
import { emitNodeIndex } from '../node-index-log.ts';
import {
  heartbeatJob,
  JobReleasedError,
  throwIfJobReleased,
} from '../queue.ts';
import type { RewriteRealmFilesAnswer } from '../worker-request.ts';
import {
  codemodHistory,
  dryRunRealm,
  openCodemodRealm,
  storeDryRun,
  type AppliedCodemod,
  type CodemodRealm,
  type FileRead,
  type FileToWrite,
} from './codemod-dry-run.ts';
import { stillInFlight } from './full-reindex.ts';
import type { Task, TaskArgs } from './index.ts';

export { codemodApply, codemodBatchAdvance };

export type CodemodOutcome =
  | 'converted'
  | 'nothing-to-convert'
  | 'refused'
  // Its files kept changing while it was being converted.
  | 'conflicts'
  | 'failed';

// Why a batch starts no more realms.
export type CodemodPauseReason =
  | 'operator'
  // An operator ended it. It starts nothing more, and finishes once the realms
  // it had started have.
  | 'canceled'
  // A realm's conversion failed.
  | 'failed'
  // A commit's index pass failed.
  | 'index-failed'
  // Files that indexed cleanly before a commit have error rows after it.
  | 'new-error-rows'
  // A commit didn't show in its realm's history.
  | 'revision-missing';

// A commit whose indexing and revision the batch waits for.
interface WatchedCommit {
  realmURL: string;
  // The `id` of the commit's entry in the realm's `applied`.
  id: string;
  at: number;
  // The index passes queued for it.
  passes: number[];
  // The files that had error rows before it.
  erroredBefore: string[];
}

interface Ended {
  outcome: CodemodOutcome;
  refusal?: CodemodRefusal;
  // Files that kept changing, by realm. They were left for a later run, with
  // the files that rely on them.
  leftOut?: Record<string, string[]>;
  message?: string;
}

// A realm the batch has started.
interface InFlight {
  realmURL: string;
  jobId: number;
  commits: WatchedCommit[];
  // Absent until the job ends.
  ended?: Ended;
}

export interface CodemodBatchResult extends Ended {
  realmURL: string;
  // The files its commits gave error rows.
  newErrors?: string[];
  // The converted fields that give another value than their JavaScript did when
  // an input is unset.
  valuesChange?: AppliedCodemod['fields'];
}

interface BatchRow {
  id: number;
  finished: boolean;
  paused_reason: CodemodPauseReason | null;
  waiting: string[];
  in_flight: InFlight[];
  results: CodemodBatchResult[];
  at_once: number;
  // Postgres gives a bigint as text.
  notice_period_ms: string;
  notice_waived: boolean;
  include_reverted: boolean;
}

const SELECT_BATCH = `SELECT id, finished_at IS NOT NULL AS finished,
  paused_reason, waiting, in_flight, results, at_once, notice_period_ms,
  notice_waived, include_reverted FROM codemod_batches`;

// How many times a realm is converted before the codemod gives up on it,
// because its files change while it runs.
const MAX_ATTEMPTS = 3;

// How long to wait before each new try at sending a commit that got no answer.
// One that failed partway is finished by sending it again, so it is worth
// waiting out a realm server's restart.
const RESEND_DELAYS_MS = [1_000, 5_000, 15_000, 30_000, 60_000, 120_000];

// How long a batch waits for realm-historian to record a commit.
const REVISION_WAIT_MS = 10 * 60 * 1000;

// The indexing queue is behind when an index pass has waited this long for a
// worker.
const DEFAULT_MAX_INDEX_QUEUE_WAIT_SEC = 120;

function maxIndexQueueWaitSec(): number {
  let configured = Number(
    (
      globalThis as {
        process?: { env?: Record<string, string | undefined> };
      }
    ).process?.env?.CODEMOD_MAX_INDEX_QUEUE_WAIT_SEC,
  );
  return configured > 0 ? configured : DEFAULT_MAX_INDEX_QUEUE_WAIT_SEC;
}

// Converts one realm of a batch, as one commit, and records in the batch what
// became of it.
const codemodApply: Task<CodemodApplyArgs, JSONTypes.Object> = (taskArgs) =>
  async function ({ batchId, realmURL, jobInfo }) {
    let { dbAdapter, queuePublisher, reportStatus } = taskArgs;
    reportStatus(jobInfo, 'start');
    let startedAt = Date.now();
    let jobId = jobInfo?.jobId ?? 0;
    let ended: Ended | undefined;
    try {
      // This can be a second run, of a job whose first one died.
      await settleCommitsOf(jobId, { batchId, jobId }, taskArgs);
      let batch = await claimRealm(dbAdapter, batchId, jobId);
      if (batch) {
        ended = await new Conversion(realmURL, batch, jobId, taskArgs, () => {
          throwIfJobReleased(jobInfo?.reservationId);
          heartbeatJob(jobInfo?.reservationId);
        }).run();
      }
    } catch (error) {
      // How a released job ended is the queue's to say. It may be running again.
      if (!(error instanceof JobReleasedError)) {
        ended = {
          outcome: 'failed',
          message: (error as Error)?.message ?? String(error),
        };
      }
      throw error;
    } finally {
      if (ended) {
        await updateInFlight(dbAdapter, batchId, jobId, { ended });
        emitNodeIndex({
          event: 'codemod-apply',
          realmURL,
          jobId,
          batchId,
          outcome: ended.outcome,
          ...(ended.refusal ? { refusal: ended.refusal } : {}),
          filesLeftOut: Object.values(ended.leftOut ?? {}).flat().length,
          translatorVersion: codemodVersion(),
          applyMs: Date.now() - startedAt,
        });
      }
      await enqueueCodemodBatchAdvance(queuePublisher);
    }
    reportStatus(jobInfo, 'finish');
    return { realmURL, outcome: ended?.outcome ?? null };
  };

// The batch, when it still wants this job to convert its realm. A paused batch
// takes the realm back, and a canceled one drops it, unless the job is a second
// run of one that had written to it.
//
// The lock waits for the advance that queued the job to record it.
async function claimRealm(
  dbAdapter: DBAdapter,
  batchId: number,
  jobId: number,
): Promise<BatchRow | undefined> {
  return await dbAdapter.withTransaction(async (txQuery) => {
    let batch = await lockBatch(txQuery, batchId);
    let mine = batch?.in_flight.find((realm) => realm.jobId === jobId);
    if (!batch || !mine || mine.ended) {
      return undefined;
    }
    if (batch.paused_reason && mine.commits.length === 0) {
      await saveBatch(txQuery, {
        ...batch,
        waiting:
          batch.paused_reason === 'canceled'
            ? batch.waiting
            : [mine.realmURL, ...batch.waiting],
        in_flight: batch.in_flight.filter((realm) => realm !== mine),
      });
      return undefined;
    }
    return batch;
  });
}

async function lockBatch(
  txQuery: Querier,
  batchId: number,
): Promise<BatchRow | undefined> {
  let [batch] = (await txQuery([
    `${SELECT_BATCH} WHERE id =`,
    param(batchId),
    'FOR UPDATE',
  ])) as unknown as BatchRow[];
  return batch;
}

async function saveBatch(
  txQuery: Querier,
  { id, finished, paused_reason, waiting, in_flight, results }: BatchRow,
): Promise<void> {
  await txQuery([
    'UPDATE codemod_batches SET paused_reason =',
    param(paused_reason),
    ', waiting =',
    param(JSON.stringify(waiting)),
    '::jsonb, in_flight =',
    param(JSON.stringify(in_flight)),
    '::jsonb, results =',
    param(JSON.stringify(results)),
    `::jsonb, finished_at = ${finished ? 'now()' : 'NULL'} WHERE id =`,
    param(id),
  ]);
}

async function updateInFlight(
  dbAdapter: DBAdapter,
  batchId: number,
  jobId: number,
  { ended, commit }: { ended?: Ended; commit?: WatchedCommit },
): Promise<void> {
  let withCommit = (commits: WatchedCommit[]) =>
    commit && !commits.some(({ id }) => id === commit.id)
      ? [...commits, commit]
      : commits;
  await dbAdapter.withTransaction(async (txQuery) => {
    let batch = await lockBatch(txQuery, batchId);
    if (batch) {
      await saveBatch(txQuery, {
        ...batch,
        in_flight: batch.in_flight.map((realm) =>
          realm.jobId === jobId
            ? {
                ...realm,
                ...(ended ? { ended } : {}),
                commits: withCommit(realm.commits),
              }
            : realm,
        ),
      });
    }
  });
}

// What a realm's `applying` holds while a commit is made.
interface Applying {
  entry: AppliedCodemod;
  erroredBefore: string[];
}

// The batch's entry in `in_flight` that watches a commit.
interface Watcher {
  batchId: number;
  jobId: number;
}

// Settles every commit a job left unrecorded, in the realm it converts or in one
// it gave a helper.
async function settleCommitsOf(
  jobId: number,
  watcher: Watcher,
  taskArgs: TaskArgs,
): Promise<void> {
  let rows = (await query(taskArgs.dbAdapter, [
    `SELECT realm_url FROM realm_codemods
      WHERE (applying->'entry'->>'jobId')::int =`,
    param(jobId),
  ])) as { realm_url: string }[];
  for (let { realm_url } of rows) {
    await settleCommit(realm_url, watcher, taskArgs);
  }
}

// Finds out what became of a commit that was never recorded, because its job
// died or no try at sending it got an answer, and records the part of it that
// landed. Answers whether any did.
//
// The change journal says what landed, whatever became of the files since. A
// realm server that died as it wrote can have left files the journal doesn't
// have, and those still hold what the commit wrote.
async function settleCommit(
  realmURL: string,
  watcher: Watcher,
  taskArgs: TaskArgs,
): Promise<boolean> {
  let { dbAdapter } = taskArgs;
  let [row] = (await query(dbAdapter, [
    'SELECT applying FROM realm_codemods WHERE realm_url =',
    param(realmURL),
  ])) as { applying: Applying | null }[];
  if (!row?.applying) {
    return false;
  }
  let { entry, erroredBefore } = row.applying;
  let journaled = (await query(dbAdapter, [
    `SELECT DISTINCT change->>'path' AS path
       FROM realm_change_events e, jsonb_array_elements(e.changes) AS change
      WHERE e.realm_id = (SELECT id FROM realm_registry WHERE url =`,
    param(realmURL),
    ') AND e.correlation_id =',
    param(entry.id),
  ])) as { path: string }[];
  let landed = new Set(journaled.map(({ path }) => path));
  let others = entry.files.filter(({ path }) => !landed.has(path));
  if (others.length > 0) {
    let realm = await openCodemodRealm(realmURL, taskArgs, () => {});
    if (realm && typeof realm !== 'string') {
      for (let { path, to } of others) {
        if ((await realm.hashOf(path)) === to) {
          landed.add(path);
        }
      }
    } else if (landed.size === 0) {
      // Archived since, say. The realm's next conversion looks again.
      return false;
    }
  }
  if (landed.size === 0) {
    await query(dbAdapter, [
      `UPDATE realm_codemods SET applying = NULL
        WHERE applying->'entry'->>'id' =`,
      param(entry.id),
      'AND realm_url =',
      param(realmURL),
    ]);
    return false;
  }
  await recordCommit(realmURL, watcher, dbAdapter, {
    entry: {
      ...entry,
      files: entry.files.filter(({ path }) => landed.has(path)),
      fields: entry.fields.filter(({ module }) => landed.has(module)),
    },
    erroredBefore,
  });
  return true;
}

// Records a commit that landed. A job the queue released can still get here,
// after another has recorded the same commit or begun one of its own, so a
// commit is recorded once, and only its own note is cleared.
async function recordCommit(
  realmURL: string,
  { batchId, jobId }: Watcher,
  dbAdapter: DBAdapter,
  { entry, erroredBefore }: Applying,
): Promise<void> {
  let passes = (await query(dbAdapter, [
    `SELECT id FROM jobs
      WHERE job_type = 'incremental-index'
        AND initiated_by @> '["boxel-system"]'::jsonb
        AND args->>'realmURL' =`,
    param(realmURL),
    `AND (status = 'unfulfilled' OR created_at >= to_timestamp(`,
    param(entry.at),
    '::bigint / 1000.0))',
  ])) as { id: number }[];
  await updateInFlight(dbAdapter, batchId, jobId, {
    commit: {
      realmURL,
      id: entry.id,
      at: entry.at,
      passes: passes.map(({ id }) => Number(id)),
      erroredBefore,
    },
  });
  await query(dbAdapter, [
    `UPDATE realm_codemods SET
       applying = CASE WHEN applying->'entry'->>'id' =`,
    param(entry.id),
    'THEN NULL ELSE applying END, applied = CASE WHEN applied @>',
    param(JSON.stringify([{ id: entry.id }])),
    '::jsonb THEN applied ELSE applied ||',
    param(JSON.stringify([entry])),
    '::jsonb END WHERE realm_url =',
    param(realmURL),
  ]);
}

type FileInRealm = Pick<FileRead, 'realmURL' | 'path'>;

// Files, by the URL of their realm.
class FilesByRealm {
  #paths = new Map<string, Set<string>>();

  add({ realmURL, path }: FileInRealm) {
    let paths = this.#paths.get(realmURL) ?? new Set();
    this.#paths.set(realmURL, paths.add(path));
  }

  has({ realmURL, path }: FileInRealm): boolean {
    return this.#paths.get(realmURL)?.has(path) ?? false;
  }

  in(realmURL: string): string[] {
    return [...(this.#paths.get(realmURL) ?? [])];
  }

  get realms(): string[] {
    return [...this.#paths.keys()];
  }

  toJSON(): Record<string, string[]> {
    return Object.fromEntries(
      this.realms.map((realmURL) => [realmURL, this.in(realmURL)]),
    );
  }
}

// The conversion of one realm.
class Conversion {
  #realmURL: string;
  #batch: BatchRow;
  #watcher: Watcher;
  #taskArgs: TaskArgs;
  // Called as the conversion goes on. It throws to end it.
  #onProgress: () => void;
  #notice: Notice;
  // Whether it has made a commit, in an earlier run of the job too.
  #hasCommitted: boolean;

  constructor(
    realmURL: string,
    batch: BatchRow,
    jobId: number,
    taskArgs: TaskArgs,
    onProgress: () => void,
  ) {
    this.#realmURL = realmURL;
    this.#batch = batch;
    this.#watcher = { batchId: batch.id, jobId };
    this.#taskArgs = taskArgs;
    this.#onProgress = onProgress;
    this.#notice = {
      periodMs: Number(batch.notice_period_ms),
      waived: batch.notice_waived,
    };
    this.#hasCommitted = batch.in_flight.some(
      (realm) => realm.jobId === jobId && realm.commits.length > 0,
    );
  }

  async run(): Promise<Ended> {
    let { dbAdapter } = this.#taskArgs;
    let refusal = await codemodRefusal(dbAdapter, this.#realmURL, this.#notice);
    if (refusal) {
      return { outcome: 'refused', refusal };
    }
    let realm = await this.#open(this.#realmURL);
    if (typeof realm === 'string') {
      return { outcome: 'refused', refusal: realm };
    }
    // The advance settles a commit once its job ends, unless the realm couldn't
    // be read then.
    await settleCommit(this.#realmURL, this.#watcher, this.#taskArgs);
    let ended = await this.#convert(realm);
    await this.#storeReport();
    return ended;
  }

  async #open(realmURL: string): Promise<CodemodRealm | CodemodRefusal> {
    return (
      (await openCodemodRealm(realmURL, this.#taskArgs, this.#onProgress)) ??
      'no-such-realm'
    );
  }

  async #convert(realm: CodemodRealm): Promise<Ended> {
    // The files that changed after they were read, ahead of a commit.
    let conflicts = new FilesByRealm();
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let isLast = attempt === MAX_ATTEMPTS;
      let ended = (outcome: CodemodOutcome): Ended => ({
        outcome,
        ...(isLast ? { leftOut: conflicts.toJSON() } : {}),
      });
      let { files, report, putBack } = await this.#read(
        realm,
        isLast ? conflicts : new FilesByRealm(),
      );
      if (files.length === 0) {
        return ended(this.#hasCommitted ? 'converted' : 'nothing-to-convert');
      }
      // This realm's files import the helpers that go in the others.
      let targets = new Set(files.map(({ realmURL }) => realmURL));
      targets.delete(this.#realmURL);
      targets.add(this.#realmURL);
      let written: FileToWrite[] = [];
      let changed: FileInRealm[] = [];
      for (let target of targets) {
        let toWrite = files.filter(({ realmURL }) => realmURL === target);
        changed = await this.#commit(
          realm,
          target,
          toWrite,
          target === this.#realmURL
            ? {
                fields: convertedFields(realm, report),
                reconverted: toWrite.flatMap(({ path }) =>
                  putBack.has(path) ? [path] : [],
                ),
              }
            : { fields: [], reconverted: [] },
          written,
        );
        if (changed.length > 0) {
          break;
        }
        written.push(...toWrite);
      }
      if (changed.length === 0) {
        return ended('converted');
      }
      changed.forEach((file) => conflicts.add(file));
    }
    return { outcome: 'conflicts', leftOut: conflicts.toJSON() };
  }

  // Runs the codemod over the realm's files as they are now, without changing
  // those its owner put back, the `unsettled` ones, or any that relies on an
  // unsettled one. A field whose helper would go in one of them stays
  // JavaScript, since the codemod only reads a file it isn't given to convert.
  //
  // `putBack` in the answer holds the files the owner put back, less those this
  // job has converted again.
  async #read(realm: CodemodRealm, unsettled: FilesByRealm) {
    let { dbAdapter } = this.#taskArgs;
    let { applied, reverted } = await codemodHistory(dbAdapter, this.#realmURL);
    let putBack = await realm.revertedFiles(applied, reverted);
    let leave = new Set([
      ...(this.#batch.include_reverted ? [] : putBack),
      ...unsettled.in(this.#realmURL),
    ]);
    let open = await realmsOpenToHelpers(dbAdapter, this.#realmURL, {
      periodMs: this.#notice.periodMs,
      waivedFor: this.#waivedFor,
    });
    unsettled.realms.forEach((realmURL) => open.delete(realmURL));
    for (;;) {
      let conversion = await realm.convert({
        leave,
        canWriteRealm: (other) => open.has(other),
      });
      let relying = conversion.files.filter(({ reliesOn }) =>
        reliesOn.some((file) => unsettled.has(file)),
      );
      if (relying.length === 0) {
        let written = this.#writtenIn(applied);
        return {
          ...conversion,
          putBack: new Set(putBack.filter((path) => !written.has(path))),
        };
      }
      for (let { realmURL, path } of relying) {
        if (realmURL === this.#realmURL) {
          leave.add(path);
        } else {
          open.delete(realmURL);
        }
      }
    }
  }

  // The realms whose notice period the operator waived: the ones they convert,
  // and not another that one of those needs a helper in.
  get #waivedFor(): string[] {
    let { waiting, in_flight, results } = this.#batch;
    return this.#notice.waived
      ? [
          ...waiting,
          ...[...in_flight, ...results].map(({ realmURL }) => realmURL),
        ]
      : [];
  }

  // Writes files of one realm as one commit, and records it. When any of them,
  // or a file they rely on, has changed since it was read, or one is a file its
  // owner put back, it writes nothing and answers those. `written` holds the
  // files this conversion has written to other realms.
  async #commit(
    realm: CodemodRealm,
    realmURL: string,
    files: FileToWrite[],
    {
      fields,
      reconverted,
    }: { fields: AppliedCodemod['fields']; reconverted: string[] },
    written: FileToWrite[],
  ): Promise<FileInRealm[]> {
    if (files.length === 0) {
      return [];
    }
    let { dbAdapter } = this.#taskArgs;
    await settleCommit(realmURL, this.#watcher, this.#taskArgs);
    if (realmURL !== this.#realmURL) {
      let reverted = await this.#revertedIn(realmURL);
      if (reverted.length > 0) {
        return reverted.map((path) => ({ realmURL, path }));
      }
    }
    let isWaived =
      this.#notice.waived &&
      !(await hasHadNotice(
        dbAdapter,
        realmURL,
        this.#realmURL,
        this.#notice.periodMs,
      ));
    let entry: AppliedCodemod = {
      id: uuidv4(),
      at: Date.now(),
      jobId: this.#watcher.jobId || null,
      translatorVersion: codemodVersion(),
      revision: null,
      previousRevision: null,
      files: files.map(({ path, content, baseContentHash }) => ({
        path,
        from: baseContentHash,
        to: computeContentHash(content),
      })),
      fields,
      ...(reconverted.length > 0 ? { reconverted } : {}),
      ...(realmURL === this.#realmURL ? {} : { forRealm: this.#realmURL }),
      ...(isWaived ? { noticeWaived: true } : {}),
    };
    let applying: Applying = {
      entry,
      erroredBefore: await erroredFiles(dbAdapter, realmURL),
    };
    let reliedOn = filesReliedOn(files);
    // The realm server checks the files of the realm it writes to under the
    // commit's locks. Those of other realms are checked just before.
    let elsewhere = await this.#changedSince(
      realm,
      reliedOn.filter((file) => file.realmURL !== realmURL),
      written,
    );
    if (elsewhere.length > 0) {
      return elsewhere;
    }
    this.#onProgress();
    await query(dbAdapter, [
      'UPDATE realm_codemods SET applying =',
      param(JSON.stringify(applying)),
      '::jsonb WHERE realm_url =',
      param(realmURL),
    ]);
    let answer = await this.#send(
      realmURL,
      files,
      reliedOn.filter((file) => file.realmURL === realmURL),
      entry.id,
    );
    if (answer.kind === 'refused' || answer.conflicts.length > 0) {
      // An earlier try at sending it can have written some of the files.
      this.#hasCommitted =
        (await settleCommit(realmURL, this.#watcher, this.#taskArgs)) ||
        this.#hasCommitted;
      if (answer.kind === 'refused') {
        throw new Error(
          `the realm server refused to rewrite ${realmURL} (${answer.code}): ${answer.message}`,
        );
      }
      return answer.conflicts.map(({ path }) => ({ realmURL, path }));
    }
    await recordCommit(realmURL, this.#watcher, dbAdapter, applying);
    this.#hasCommitted = true;
    return [];
  }

  // Those of the files that no longer hold what they were read with, or what
  // this conversion has written to them since.
  async #changedSince(
    realm: CodemodRealm,
    files: FileRead[],
    written: FileToWrite[],
  ): Promise<FileInRealm[]> {
    let changed = await Promise.all(
      files.map(async ({ realmURL, path, contentHash }) => {
        let rewritten = written.find(
          (file) => file.realmURL === realmURL && file.path === path,
        );
        let expected = rewritten
          ? computeContentHash(rewritten.content)
          : contentHash;
        return (await realm.hashOf(path, realmURL)) !== expected;
      }),
    );
    return files.filter((_file, index) => changed[index]);
  }

  // The files another realm's owner has put back, since its last dry run too.
  async #revertedIn(realmURL: string): Promise<string[]> {
    let { applied, reverted } = await codemodHistory(
      this.#taskArgs.dbAdapter,
      realmURL,
    );
    if (applied.length === 0) {
      return reverted;
    }
    let realm = await this.#open(realmURL);
    return typeof realm === 'string'
      ? reverted
      : await realm.revertedFiles(applied, reverted);
  }

  async #send(
    realmURL: string,
    files: FileToWrite[],
    reliedOn: FileRead[],
    correlationId: string,
  ): Promise<RewriteRealmFilesAnswer> {
    let { rewriteRealmFiles, log } = this.#taskArgs;
    if (!rewriteRealmFiles) {
      throw new Error("this worker can't rewrite a realm's files");
    }
    let rewrites = files.map(({ path, content, baseContentHash }) => ({
      path,
      content,
      baseContentHash,
    }));
    let reliesOn = reliedOn.map(({ path, contentHash }) => ({
      path,
      contentHash,
    }));
    for (let delay of [...RESEND_DELAYS_MS, undefined]) {
      this.#onProgress();
      try {
        return await rewriteRealmFiles(realmURL, rewrites, {
          correlationId,
          reliesOn,
        });
      } catch (error) {
        if (delay === undefined) {
          throw error;
        }
        log.warn(
          `sending the codemod's commit to ${realmURL} again in ${delay} ms: ${(error as Error)?.message}`,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    throw new Error('unreachable');
  }

  // The files of `applied` that this job's own commits changed.
  #writtenIn(applied: AppliedCodemod[]): Set<string> {
    return new Set(
      applied
        .filter(({ jobId }) => jobId === this.#watcher.jobId)
        .flatMap(({ files }) => files.map(({ path }) => path)),
    );
  }

  // Replaces the realm's report with what is left in it now.
  async #storeReport(): Promise<void> {
    let { dbAdapter } = this.#taskArgs;
    if (this.#batch.include_reverted) {
      // The ones it converted again are the codemod's once more. Any it had
      // nothing to convert in stays its owner's.
      let { applied, reverted } = await codemodHistory(
        dbAdapter,
        this.#realmURL,
      );
      let written = this.#writtenIn(applied);
      await query(dbAdapter, [
        'UPDATE realm_codemods SET reverted =',
        param(JSON.stringify(reverted.filter((path) => !written.has(path)))),
        '::jsonb WHERE realm_url =',
        param(this.#realmURL),
      ]);
    }
    let readAt = Date.now();
    let outcome = await dryRunRealm(
      this.#realmURL,
      this.#taskArgs,
      this.#onProgress,
    );
    if (outcome) {
      await storeDryRun(dbAdapter, this.#realmURL, {
        ...outcome,
        readAt,
        translatorVersion: codemodVersion(),
        jobId: this.#watcher.jobId || null,
      });
    }
  }
}

// The files that `files` rely on and that aren't among them.
function filesReliedOn(files: FileToWrite[]): FileRead[] {
  let own = new FilesByRealm();
  files.forEach((file) => own.add(file));
  return uniqBy(
    files.flatMap(({ reliesOn }) => reliesOn),
    ({ realmURL, path }) => JSON.stringify([realmURL, path]),
  ).filter((file) => !own.has(file));
}

function convertedFields(
  realm: CodemodRealm,
  report: RealmReport,
): AppliedCodemod['fields'] {
  return report.definitions.flatMap(({ module, definition, fields }) =>
    fields
      .filter(({ outcome }) => outcome === 'converted')
      .map(({ field, differsWhenEmpty }) => ({
        module: realm.locate(module, report.realm).path,
        definition,
        field,
        differsWhenEmpty,
      })),
  );
}

// The realm's files that don't index, and those that no longer render.
async function erroredFiles(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<string[]> {
  let rows = (await query(dbAdapter, [
    `SELECT DISTINCT i.url FROM boxel_index i ${prerenderedJoin()}
      WHERE ${effectiveHasError()} AND i.is_deleted IS NOT TRUE
        AND i.realm_url =`,
    param(realmURL),
    'ORDER BY i.url',
  ])) as { url: string }[];
  return rows.map(({ url }) => url);
}

// Moves the open batch forward: settles the commits of conversions that died,
// records what became of the realms it started, once what they caused has
// landed, pauses it when something went wrong, and otherwise starts the next
// realms. Whether or not a batch is open, it also finds the revisions of commits
// that have none yet, and lists the files owners have put back.
const codemodBatchAdvance: Task<JSONTypes.Object, JSONTypes.Object> = (
  taskArgs,
) =>
  async function ({ jobInfo }) {
    let { dbAdapter, queuePublisher, log, reportStatus } = taskArgs;
    reportStatus(jobInfo, 'start');
    let openBatch = async () =>
      (
        (await query(dbAdapter, [
          `${SELECT_BATCH} WHERE finished_at IS NULL`,
        ])) as unknown as BatchRow[]
      )[0] as BatchRow | undefined;
    // What asks the realm server is done ahead of the transaction.
    let open = await openBatch();
    let endings = await settleEnded(open, taskArgs);
    await recordRevisions(taskArgs);
    await listReverts(dbAdapter);
    if (!open) {
      reportStatus(jobInfo, 'finish');
      return { batchId: null };
    }
    let commits =
      (await openBatch())?.in_flight.flatMap(({ commits }) => commits) ?? [];
    let landed = new Map<string, Landed | undefined>();
    for (let commit of commits) {
      landed.set(commit.id, await landingOf(commit, dbAdapter));
    }
    let progress = await dbAdapter.withTransaction(async (txQuery) => {
      let batch = await lockBatch(txQuery, open.id);
      if (!batch || batch.finished) {
        return undefined;
      }
      let inFlight: InFlight[] = [];
      for (let realm of batch.in_flight) {
        let ended = endings.get(realm.jobId);
        if (!ended || realm.commits.some(({ id }) => !landed.get(id))) {
          inFlight.push(realm);
          continue;
        }
        let all = realm.commits.map(({ id }) => landed.get(id)!);
        let newErrors = all.flatMap(({ newErrors }) => newErrors);
        let valuesChange = all.flatMap(({ valuesChange }) => valuesChange);
        batch.results.push({
          realmURL: realm.realmURL,
          ...ended,
          ...(newErrors.length > 0 ? { newErrors } : {}),
          ...(valuesChange.length > 0 ? { valuesChange } : {}),
        });
        batch.paused_reason ??=
          (ended.outcome === 'failed' ? 'failed' : undefined) ??
          all.find(({ problem }) => problem)?.problem ??
          null;
      }
      let isBehind =
        batch.waiting.length > 0 && (await isIndexingBehind(txQuery));
      while (
        !batch.paused_reason &&
        !isBehind &&
        inFlight.length < batch.at_once &&
        batch.waiting.length > 0
      ) {
        let realmURL = batch.waiting.shift()!;
        let jobId = await enqueueCodemodApply(queuePublisher, {
          batchId: batch.id,
          realmURL,
        });
        inFlight.push({ realmURL, jobId, commits: [] });
      }
      let finished = inFlight.length === 0 && batch.waiting.length === 0;
      await saveBatch(txQuery, { ...batch, in_flight: inFlight, finished });
      return {
        batchId: batch.id,
        inFlight: inFlight.length,
        waiting: batch.waiting.length,
        pausedReason: batch.paused_reason,
        isBehind,
        finished,
      };
    });
    log.info(
      `${jobIdentity(jobInfo)} codemod batch: ${JSON.stringify(progress ?? null)}`,
    );
    reportStatus(jobInfo, 'finish');
    return progress ?? { batchId: null };
  };

// How each of the batch's jobs that have ended did, by job. A commit one of them
// left unrecorded is recorded first. When that fails the job is left out, for
// the next advance to try again.
async function settleEnded(
  batch: BatchRow | undefined,
  taskArgs: TaskArgs,
): Promise<Map<number, Ended>> {
  let { dbAdapter, log } = taskArgs;
  let endings = new Map<number, Ended>();
  for (let { realmURL, jobId, ended } of batch?.in_flight ?? []) {
    let ending = ended ?? (await endedByQueue(dbAdapter, jobId));
    if (!ending) {
      continue;
    }
    try {
      await settleCommitsOf(jobId, { batchId: batch!.id, jobId }, taskArgs);
      endings.set(jobId, ending);
    } catch (error) {
      log.warn(
        `can't tell yet what became of the codemod's commit for ${realmURL}: ${(error as Error)?.message}`,
      );
    }
  }
  return endings;
}

// How a realm's job ended when the job itself never got to say.
async function endedByQueue(
  dbAdapter: DBAdapter,
  jobId: number,
): Promise<Ended | undefined> {
  let [job] = (await query(dbAdapter, [
    'SELECT status, result FROM jobs WHERE id =',
    param(jobId),
  ])) as { status: string; result: { message?: string } | null }[];
  return job?.status === 'unfulfilled'
    ? undefined
    : {
        outcome: 'failed',
        message: job?.result?.message ?? 'the job ended without an outcome',
      };
}

interface Landed {
  newErrors: string[];
  valuesChange: AppliedCodemod['fields'];
  problem?: CodemodPauseReason;
}

// What a commit led to, or undefined while its files are still being indexed or
// rendered, or its revision is still to come.
async function landingOf(
  { realmURL, id, at, passes, erroredBefore }: WatchedCommit,
  dbAdapter: DBAdapter,
): Promise<Landed | undefined> {
  let jobs = await finishedIndexJobs(dbAdapter, passes);
  let querier: Querier = (expression) => query(dbAdapter, expression);
  if (!jobs || (await stillInFlight(querier, jobs.ids, [])).length > 0) {
    return undefined;
  }
  let { applied } = await codemodHistory(dbAdapter, realmURL);
  let entry = applied.find((entry) => entry.id === id);
  let isRecorded = Boolean(entry?.revision);
  if (!isRecorded && Date.now() - at < REVISION_WAIT_MS) {
    return undefined;
  }
  let before = new Set(erroredBefore);
  let newErrors = (await erroredFiles(dbAdapter, realmURL)).filter(
    (url) => !before.has(url),
  );
  let problem: CodemodPauseReason | undefined = jobs.failed
    ? 'index-failed'
    : newErrors.length > 0
      ? 'new-error-rows'
      : isRecorded
        ? undefined
        : 'revision-missing';
  let valuesChange = (entry?.fields ?? []).filter(
    ({ differsWhenEmpty }) => differsWhenEmpty.length > 0,
  );
  return { newErrors, valuesChange, ...(problem ? { problem } : {}) };
}

// The index jobs `passes` led to, themselves included, and whether one failed.
// Undefined while any is still to finish.
async function finishedIndexJobs(
  dbAdapter: DBAdapter,
  passes: number[],
): Promise<{ ids: number[]; failed: boolean } | undefined> {
  let ids = new Set(passes);
  let failed = false;
  let next = passes;
  while (next.length > 0) {
    let rows = (await query(dbAdapter, [
      'SELECT status, result FROM jobs WHERE id = ANY(',
      param(`{${next.join(',')}}`),
      '::integer[])',
    ])) as { status: string; result: PgPrimitive }[];
    if (rows.some(({ status }) => status === 'unfulfilled')) {
      return undefined;
    }
    failed ||= rows.some(({ status }) => status === 'rejected');
    next = [
      ...new Set(rows.flatMap(({ result }) => indexJobsLeftBy(result))),
    ].filter((id) => !ids.has(id));
    next.forEach((id) => ids.add(id));
  }
  return { ids: [...ids], failed };
}

// Adds the files owners have put back to their realm's `reverted`.
async function listReverts(dbAdapter: DBAdapter): Promise<void> {
  await query(dbAdapter, [
    `WITH found AS (${REVERTS_NOT_LISTED})
     UPDATE realm_codemods c SET reverted =
       (SELECT jsonb_agg(path ORDER BY path) FROM
         (SELECT jsonb_array_elements_text(c.reverted) AS path
           UNION SELECT path FROM found WHERE found.realm_url = c.realm_url)
         AS paths)
      WHERE c.realm_url IN (SELECT realm_url FROM found)`,
  ]);
}

// Finds the revision of each commit that has none yet. One realm-historian
// hasn't recorded, or whose realm can't be asked, waits for the next advance.
async function recordRevisions(taskArgs: TaskArgs): Promise<void> {
  let { dbAdapter, log } = taskArgs;
  let commits = (await query(dbAdapter, [COMMITS_WITHOUT_REVISION])) as {
    realm_url: string;
    id: string;
  }[];
  for (let { realm_url: realmURL, id } of commits) {
    try {
      await recordRevision(realmURL, id, taskArgs);
    } catch (error) {
      log.warn(
        `can't read the history of ${realmURL} for the codemod's revision: ${(error as Error)?.message}`,
      );
    }
  }
}

// Stores the revision realm-historian recorded a commit as, and the one before
// it, on the commit's `applied` entry, once there is one.
async function recordRevision(
  realmURL: string,
  id: string,
  taskArgs: TaskArgs,
): Promise<void> {
  let { dbAdapter, getAuthedFetch, matrixServerName } = taskArgs;
  let owner = await fetchRealmOwnerUserId(
    dbAdapter,
    realmURL,
    matrixServerName,
  );
  if (!owner) {
    return;
  }
  let fetch = await getAuthedFetch({
    realmURL,
    realmUsername: getMatrixUsername(owner),
  });
  let response = await fetch(new URL('_operations', realmURL).href, {
    method: 'POST',
    headers: {
      Accept: SupportedMimeType.BoxelOperations,
      'Content-Type': SupportedMimeType.BoxelOperations,
    },
    body: JSON.stringify({
      'boxel:operations': [
        {
          op: 'invoke',
          'boxel:name': 'readHistory',
          href: realmURL,
          data: { correlationId: id, includeDiffs: false },
        },
      ],
    }),
  });
  let body = await response.text();
  if (!response.ok) {
    throw new Error(`${response.status}: ${body.slice(0, 300)}`);
  }
  let [answer] = (
    JSON.parse(body) as {
      'atomic:results': { revisions?: { id: string; parent?: string }[] }[];
    }
  )['atomic:results'];
  // Newest first. A commit that failed partway and was sent again is more than
  // one revision, and undoing it undoes them all.
  let revisions = answer?.revisions ?? [];
  if (revisions.length === 0) {
    return;
  }
  let found = {
    revision: revisions[0].id,
    previousRevision: revisions.at(-1)!.parent ?? null,
  };
  await query(dbAdapter, [
    `UPDATE realm_codemods SET applied =
       (SELECT jsonb_agg(CASE WHEN entry->>'id' =`,
    param(id),
    'THEN entry ||',
    param(JSON.stringify(found)),
    `::jsonb ELSE entry END ORDER BY position)
          FROM jsonb_array_elements(applied) WITH ORDINALITY AS e(entry, position))
      WHERE realm_url =`,
    param(realmURL),
  ]);
}

// Whether index passes are waiting for a worker for longer than they should.
async function isIndexingBehind(txQuery: Querier): Promise<boolean> {
  let rows = await txQuery([
    `SELECT 1 FROM jobs j
      WHERE j.status = 'unfulfilled'
        AND j.job_type IN ('incremental-index', 'from-scratch-index')
        AND j.created_at < NOW() -`,
    param(maxIndexQueueWaitSec()),
    `* interval '1 second'
        AND NOT EXISTS (SELECT 1 FROM job_reservations r
              WHERE r.job_id = j.id AND r.completed_at IS NULL
                AND r.locked_until > NOW())
      LIMIT 1`,
  ]);
  return rows.length > 0;
}
