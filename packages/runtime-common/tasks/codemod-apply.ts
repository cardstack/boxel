import type * as JSONTypes from 'json-typescript';
import { v4 as uuidv4 } from 'uuid';

import {
  codemodRefusal,
  realmsOpenToHelpers,
  type CodemodRefusal,
} from '../codemod/batch-realms.ts';
import type { RealmReport } from '../codemod/realm-report.ts';
import { computeContentHash } from '../content-hash.ts';
import {
  fetchRealmOwnerUserId,
  getMatrixUsername,
  jobIdentity,
  param,
  query,
  SupportedMimeType,
  type DBAdapter,
  type Querier,
} from '../index.ts';
import { codemodVersion } from '../indexer-version.ts';
import {
  enqueueCodemodApply,
  enqueueCodemodBatchAdvance,
  type CodemodApplyArgs,
} from '../jobs/codemod-batch.ts';
import { emitNodeIndex } from '../node-index-log.ts';
import { heartbeatJob, throwIfJobReleased } from '../queue.ts';
import type { RewriteRealmFilesAnswer } from '../worker-request.ts';
import {
  codemodHistory,
  dryRunRealm,
  openCodemodRealm,
  storeDryRun,
  type AppliedCodemod,
  type CodemodRealm,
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
  // Files left for a later run, by realm, because they kept changing.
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
}

interface BatchRow {
  id: number;
  finished: boolean;
  paused_reason: CodemodPauseReason | null;
  waiting: string[];
  in_flight: InFlight[];
  results: CodemodBatchResult[];
  at_once: number;
  // Null when the operator waived it. Postgres gives a bigint as text.
  notice_period_ms: string | null;
  include_reverted: boolean;
}

const SELECT_BATCH = `SELECT id, finished_at IS NOT NULL AS finished,
  paused_reason, waiting, in_flight, results, at_once, notice_period_ms,
  include_reverted FROM codemod_batches`;

// How many times a realm is converted before the codemod gives up on it,
// because its files change while it runs.
const MAX_ATTEMPTS = 3;

// How long to wait before each new try at sending a commit that got no answer.
// One that failed partway leaves files that import what files it didn't reach
// would add, and sending it again writes the rest, so it is worth waiting out a
// realm server's restart.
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
    let batch = await claimRealm(dbAdapter, batchId, jobId);
    let ended: Ended | undefined;
    try {
      if (batch) {
        ended = await new Conversion(realmURL, batch, jobId, taskArgs, () => {
          throwIfJobReleased(jobInfo?.reservationId);
          heartbeatJob(jobInfo?.reservationId);
        }).run();
      }
    } catch (error) {
      ended = {
        outcome: 'failed',
        message: (error as Error)?.message ?? String(error),
      };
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
                commits: [...realm.commits, ...(commit ? [commit] : [])],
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

// The conversion of one realm.
class Conversion {
  #realmURL: string;
  #batch: BatchRow;
  #jobId: number;
  #taskArgs: TaskArgs;
  // Called as the conversion goes on. It throws to end it.
  #onProgress: () => void;
  #noticePeriodMs: number | null;

  constructor(
    realmURL: string,
    batch: BatchRow,
    jobId: number,
    taskArgs: TaskArgs,
    onProgress: () => void,
  ) {
    this.#realmURL = realmURL;
    this.#batch = batch;
    this.#jobId = jobId;
    this.#taskArgs = taskArgs;
    this.#onProgress = onProgress;
    this.#noticePeriodMs =
      batch.notice_period_ms === null ? null : Number(batch.notice_period_ms);
  }

  async run(): Promise<Ended> {
    let { dbAdapter } = this.#taskArgs;
    let refusal = await codemodRefusal(
      dbAdapter,
      this.#realmURL,
      this.#noticePeriodMs,
    );
    if (refusal) {
      return { outcome: 'refused', refusal };
    }
    let realm = await this.#open(this.#realmURL);
    if (typeof realm === 'string') {
      return { outcome: 'refused', refusal: realm };
    }
    await this.#settleApplying(this.#realmURL);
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
    let { dbAdapter } = this.#taskArgs;
    let { applied, reverted } = await codemodHistory(dbAdapter, this.#realmURL);
    let leftAlone = this.#batch.include_reverted
      ? []
      : await realm.revertedFiles(applied, reverted);
    // The files that changed as they were about to be written, by realm.
    let conflicts: Record<string, string[]> = {};
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      // The last attempt does without those files. A field whose helper would
      // go in one of them then stays JavaScript, since the codemod only reads a
      // file it isn't given to convert.
      let leftOut = attempt === MAX_ATTEMPTS ? conflicts : {};
      let ended = (outcome: CodemodOutcome): Ended => ({
        outcome,
        ...(Object.keys(leftOut).length > 0 ? { leftOut } : {}),
      });
      let open = await realmsOpenToHelpers(
        dbAdapter,
        this.#realmURL,
        this.#noticePeriodMs,
      );
      let { files, report } = await realm.convert({
        leave: new Set([...leftAlone, ...(leftOut[this.#realmURL] ?? [])]),
        canWriteRealm: (other) => open.has(other) && !leftOut[other],
      });
      if (files.length === 0) {
        return ended('nothing-to-convert');
      }
      // This realm's files import the helpers that go in the others.
      let targets = new Set(files.map(({ realmURL }) => realmURL));
      targets.delete(this.#realmURL);
      targets.add(this.#realmURL);
      let hasConflict = false;
      for (let target of targets) {
        let changed = await this.#commit(
          target,
          files.filter(({ realmURL }) => realmURL === target),
          target === this.#realmURL ? convertedFields(realm, report) : [],
        );
        if (changed.length > 0) {
          conflicts[target] = [
            ...new Set([...(conflicts[target] ?? []), ...changed]),
          ];
          hasConflict = true;
          break;
        }
      }
      if (!hasConflict) {
        return ended('converted');
      }
    }
    return { outcome: 'conflicts', leftOut: conflicts };
  }

  // Writes files of one realm as one commit, and records it. When any of them
  // has changed since it was read, or is one its owner put back, it writes
  // nothing and answers those.
  async #commit(
    realmURL: string,
    files: FileToWrite[],
    fields: AppliedCodemod['fields'],
  ): Promise<string[]> {
    if (files.length === 0) {
      return [];
    }
    let { dbAdapter } = this.#taskArgs;
    await this.#settleApplying(realmURL);
    if (realmURL !== this.#realmURL) {
      let reverted = await this.#revertedIn(realmURL);
      if (reverted.length > 0) {
        return reverted;
      }
    }
    let entry: AppliedCodemod = {
      id: uuidv4(),
      at: Date.now(),
      jobId: this.#jobId || null,
      translatorVersion: codemodVersion(),
      revision: null,
      previousRevision: null,
      files: files.map(({ path, content, baseContentHash }) => ({
        path,
        from: baseContentHash,
        to: computeContentHash(content),
      })),
      fields,
      ...(realmURL === this.#realmURL ? {} : { forRealm: this.#realmURL }),
      ...(this.#noticePeriodMs === null ? { noticeWaived: true } : {}),
    };
    let applying: Applying = {
      entry,
      erroredBefore: await erroredFiles(dbAdapter, realmURL),
    };
    await query(dbAdapter, [
      'UPDATE realm_codemods SET applying =',
      param(JSON.stringify(applying)),
      '::jsonb WHERE realm_url =',
      param(realmURL),
    ]);
    let answer = await this.#send(realmURL, files, entry.id);
    if (answer.kind === 'refused') {
      await this.#settleApplying(realmURL);
      throw new Error(
        `the realm server refused to rewrite ${realmURL} (${answer.code}): ${answer.message}`,
      );
    }
    if (answer.conflicts.length > 0) {
      await this.#settleApplying(realmURL);
      return answer.conflicts.map(({ path }) => path);
    }
    await this.#recordCommit(realmURL, applying);
    return [];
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
    for (let delay of [...RESEND_DELAYS_MS, undefined]) {
      this.#onProgress();
      try {
        return await rewriteRealmFiles(realmURL, rewrites, { correlationId });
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

  // Finds out what became of a commit whose answer never came, because its job
  // died or every try at it failed, and records the part of it that landed.
  // Conversions never overlap, so one that is there isn't being made.
  async #settleApplying(realmURL: string): Promise<void> {
    let { dbAdapter } = this.#taskArgs;
    let [row] = (await query(dbAdapter, [
      'SELECT applying FROM realm_codemods WHERE realm_url =',
      param(realmURL),
    ])) as { applying: Applying | null }[];
    if (!row?.applying) {
      return;
    }
    let { entry, erroredBefore } = row.applying;
    let realm = await this.#open(realmURL);
    if (typeof realm === 'string') {
      return;
    }
    let { hashOf } = realm;
    let now = new Map(
      await Promise.all(
        entry.files.map(
          async ({ path }) => [path, await hashOf(path)] as const,
        ),
      ),
    );
    let landed = entry.files.filter(({ path, to }) => now.get(path) === to);
    if (landed.length === 0) {
      await query(dbAdapter, [
        'UPDATE realm_codemods SET applying = NULL WHERE realm_url =',
        param(realmURL),
      ]);
      return;
    }
    let paths = new Set(landed.map(({ path }) => path));
    await this.#recordCommit(realmURL, {
      entry: {
        ...entry,
        files: landed,
        fields: entry.fields.filter(({ module }) => paths.has(module)),
      },
      erroredBefore,
    });
    let unwritten = entry.files.filter(
      ({ path, from }) => now.get(path) === from,
    );
    if (unwritten.length > 0) {
      throw new Error(
        `an earlier commit to ${realmURL} wrote only some of its files, and the ones it wrote can rely on the others: ${unwritten
          .map(({ path }) => path)
          .join(', ')} were not written`,
      );
    }
  }

  async #recordCommit(
    realmURL: string,
    { entry, erroredBefore }: Applying,
  ): Promise<void> {
    let { dbAdapter } = this.#taskArgs;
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
    await updateInFlight(dbAdapter, this.#batch.id, this.#jobId, {
      commit: {
        realmURL,
        id: entry.id,
        at: entry.at,
        passes: passes.map(({ id }) => Number(id)),
        erroredBefore,
      },
    });
    await query(dbAdapter, [
      'UPDATE realm_codemods SET applying = NULL, applied = applied ||',
      param(JSON.stringify([entry])),
      '::jsonb WHERE realm_url =',
      param(realmURL),
    ]);
  }

  // Replaces the realm's report with what is left in it now.
  async #storeReport(): Promise<void> {
    let { dbAdapter } = this.#taskArgs;
    if (this.#batch.include_reverted) {
      // Any that are still as their owner left them are found again.
      await query(dbAdapter, [
        `UPDATE realm_codemods SET reverted = '[]'::jsonb WHERE realm_url =`,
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
        jobId: this.#jobId || null,
      });
    }
  }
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

async function erroredFiles(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<string[]> {
  let rows = (await query(dbAdapter, [
    `SELECT DISTINCT url FROM boxel_index
      WHERE has_error AND is_deleted IS NOT TRUE AND realm_url =`,
    param(realmURL),
    'ORDER BY url',
  ])) as { url: string }[];
  return rows.map(({ url }) => url);
}

// Moves the open batch forward: records what became of the realms it started,
// once what they caused has landed, pauses it when something went wrong, and
// otherwise starts the next realms.
const codemodBatchAdvance: Task<JSONTypes.Object, JSONTypes.Object> = (
  taskArgs,
) =>
  async function ({ jobInfo }) {
    let { dbAdapter, queuePublisher, log, reportStatus } = taskArgs;
    reportStatus(jobInfo, 'start');
    let [open] = (await query(dbAdapter, [
      `${SELECT_BATCH} WHERE finished_at IS NULL`,
    ])) as unknown as BatchRow[];
    if (!open) {
      reportStatus(jobInfo, 'finish');
      return { batchId: null };
    }
    // Read outside the transaction, since it asks the realm server.
    let commits = open.in_flight.flatMap(({ commits }) => commits);
    let landed = new Map<string, Landed | undefined>();
    for (let commit of commits) {
      landed.set(commit.id, await landingOf(commit, taskArgs));
    }
    let progress = await dbAdapter.withTransaction(async (txQuery) => {
      let batch = await lockBatch(txQuery, open.id);
      if (!batch || batch.finished) {
        return undefined;
      }
      let inFlight: InFlight[] = [];
      for (let realm of batch.in_flight) {
        let ended = realm.ended ?? (await endedByQueue(txQuery, realm.jobId));
        if (!ended || realm.commits.some(({ id }) => !landed.get(id))) {
          inFlight.push(realm);
          continue;
        }
        let all = realm.commits.map(({ id }) => landed.get(id)!);
        let newErrors = all.flatMap(({ newErrors }) => newErrors);
        batch.results.push({
          realmURL: realm.realmURL,
          ...ended,
          ...(newErrors.length > 0 ? { newErrors } : {}),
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

// How a realm's job ended when the job itself never got to say.
async function endedByQueue(
  txQuery: Querier,
  jobId: number,
): Promise<Ended | undefined> {
  let [job] = (await txQuery([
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
  problem?: CodemodPauseReason;
}

// What a commit led to, or undefined while its files are still being indexed or
// rendered, or its revision is still to come.
async function landingOf(
  { realmURL, id, at, passes, erroredBefore }: WatchedCommit,
  taskArgs: TaskArgs,
): Promise<Landed | undefined> {
  let { dbAdapter, log } = taskArgs;
  let querier: Querier = (expression) => query(dbAdapter, expression);
  if ((await stillInFlight(querier, passes, [])).length > 0) {
    return undefined;
  }
  let isRecorded = false;
  try {
    isRecorded = await recordRevision(realmURL, id, taskArgs);
  } catch (error) {
    log.warn(
      `can't read the history of ${realmURL} for the codemod's revision: ${(error as Error)?.message}`,
    );
  }
  if (!isRecorded && Date.now() - at < REVISION_WAIT_MS) {
    return undefined;
  }
  let [{ failed }] = (await query(dbAdapter, [
    `SELECT count(*)::int AS failed FROM jobs
      WHERE status = 'rejected' AND id = ANY(`,
    param(`{${passes.join(',')}}`),
    '::integer[])',
  ])) as { failed: number }[];
  let before = new Set(erroredBefore);
  let newErrors = (await erroredFiles(dbAdapter, realmURL)).filter(
    (url) => !before.has(url),
  );
  let problem: CodemodPauseReason | undefined =
    failed > 0
      ? 'index-failed'
      : newErrors.length > 0
        ? 'new-error-rows'
        : isRecorded
          ? undefined
          : 'revision-missing';
  return { newErrors, ...(problem ? { problem } : {}) };
}

// Finds the revision realm-historian recorded a commit as, and stores it with
// the one before it on the commit's `applied` entry. Answers whether the entry
// has it.
async function recordRevision(
  realmURL: string,
  id: string,
  taskArgs: TaskArgs,
): Promise<boolean> {
  let { dbAdapter, getAuthedFetch, matrixServerName } = taskArgs;
  let { applied } = await codemodHistory(dbAdapter, realmURL);
  if (applied.find((entry) => entry.id === id)?.revision) {
    return true;
  }
  let owner = await fetchRealmOwnerUserId(
    dbAdapter,
    realmURL,
    matrixServerName,
  );
  if (!owner) {
    return false;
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
    return false;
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
  return true;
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
