import type * as JSONTypes from 'json-typescript';
import type { Task, TaskArgs } from './index.ts';
import {
  addExplicitParens,
  fetchRealmOwnerUserId,
  getMatrixUsername,
  jobIdentity,
  param,
  query,
  rri,
  separatedByCommas,
  type DBAdapter,
  type Expression,
  type JobInfo,
} from '../index.ts';
import type { ResolvedCodeRef } from '../code-ref.ts';
import {
  describeDifference,
  type IndexResultVerdict,
} from '../index-runner/compare-index-results.ts';
import { internalKeyOf } from '../internal-key.ts';
import { isUserOfMatrixServer } from '../matrix-server-name.ts';
import {
  heartbeatJob,
  jobReleased,
  registerQueueJobDefinition,
  type QueueCoalesceContext,
  type QueueCoalesceDecision,
} from '../queue.ts';
import {
  parseSpawningIndexPasses,
  type SpawningIndexPass,
} from '../jobs/prerender-html.ts';
import {
  MAX_SHADOW_INDEX_PASSES,
  MAX_SHADOW_INDEX_URLS,
  mergeShadowIndexUrls,
} from '../jobs/shadow-index.ts';
import { awaitSpawningPasses } from '../index-runner/prerender-html-visit.ts';
import { isObjectLike } from './indexer.ts';
import { emitNodeIndex } from '../node-index-log.ts';
import {
  checkDefinitionParity,
  deleteVerdictsOfMissingModules,
  type DefinitionParityChecked,
} from '../node-definitions/definition-parity.ts';
import {
  definitionTrust,
  readVerdicts,
  type UntrustedReason,
} from '../node-definitions/definition-trust.ts';
import { DefinitionRoutes } from '../node-definitions/definition-route.ts';
import type { NodeDefinitions } from '../node-definitions/node-definitions.ts';
import { deleteFailuresOfMissingCards } from '../node-definitions/row-history.ts';
import type {
  EarlyReads,
  NodeVisitSettings,
  RowCheck,
  RowCheckContext,
} from '../shadow-index/check-rows.ts';
import {
  hasExecutableExtension,
  trimExecutableExtension,
} from '../executable-extensions.ts';

export { shadowIndex };

export interface ShadowIndexArgs extends JSONTypes.Object {
  realmURL: string;
  // The URLs the spawning passes indexed, never a render-only dependent.
  // Merged across coalesced publishes.
  urls: string[];
  // The index passes whose commits the job checks after. It waits until each
  // is on the `realm_index_commits` ledger, or its job has stopped running
  // without committing it, as a prerender_html job does (see
  // `PrerenderHtmlArgs.spawningIndexPasses`). Empty for a pass run without a
  // queue job, which checks against whatever is committed.
  spawningIndexPasses: SpawningIndexPass[];
  // How many publishes were merged into this job while it sat pending, or
  // null for none. Log correlation only.
  coalescedPublishes: number | null;
  // URLs left out because the job would have carried more than
  // `MAX_SHADOW_INDEX_URLS`, on enqueue or on a merge, or null for none.
  droppedUrls: number | null;
}

export interface ShadowIndexResult extends JSONTypes.Object {
  // URLs the job was given, and how many it recorded a verdict for. A URL
  // whose committed row is gone (a later pass deleted it) is not recorded.
  urls: number;
  recorded: number;
  // How long the job waited for its spawning passes to commit.
  spawnGateMs: number;
  // Why the wait stopped on a pass it never saw commit, one line per pass.
  uncommitted: string[];
}

// The reason every URL is `rejected` with in a process that runs no Node
// indexer, because its environment builds no Node definitions.
export const NODE_PRODUCER_UNAVAILABLE = 'node-producer-unavailable';

// How long a realm's `shadow_index` rows are kept: twice the two weeks of
// matching traffic a definition needs before it is indexed in Node. What they
// say of a definition is kept after them (`node-definitions/row-history.ts`).
export const SHADOW_INDEX_RETENTION_MS = 28 * 24 * 60 * 60 * 1000;

// URLs recorded per statement, which bounds the statement's bind parameters.
const RECORD_CHUNK_SIZE = 500;

// How many of a check's differences its log line lists. Its row has them all.
const MAX_LOGGED_DIFFERENCES = 20;

function parseShadowIndexArgs(args: unknown): ShadowIndexArgs | undefined {
  if (!isObjectLike(args)) {
    return undefined;
  }
  let { realmURL, urls, spawningIndexPasses, coalescedPublishes, droppedUrls } =
    args;
  if (typeof realmURL !== 'string' || !Array.isArray(urls)) {
    return undefined;
  }
  return {
    realmURL,
    urls: urls.filter((url): url is string => typeof url === 'string'),
    spawningIndexPasses: parseSpawningIndexPasses(spawningIndexPasses) ?? [],
    coalescedPublishes:
      typeof coalescedPublishes === 'number' ? coalescedPublishes : null,
    droppedUrls: typeof droppedUrls === 'number' ? droppedUrls : null,
  };
}

function unionPasses(
  a: SpawningIndexPass[],
  b: SpawningIndexPass[],
): SpawningIndexPass[] {
  let byPassId = new Map<string, SpawningIndexPass>();
  for (let pass of [...a, ...b]) {
    byPassId.set(pass.passId, pass);
  }
  return [...byPassId.values()];
}

// Pending jobs of one realm coalesce: a publish joins the realm's queued
// `shadow_index` job by merging its URLs and the passes it waits on, so the
// merged job checks every URL after every pass that invalidated one has
// committed. A publish never joins a running job, whose args its worker
// already holds; it queues behind it in the realm's group instead.
export function chooseShadowIndexCoalesceDecision(
  context: QueueCoalesceContext,
): QueueCoalesceDecision {
  let incoming = parseShadowIndexArgs(context.incoming.args);
  if (!incoming) {
    return { type: 'insert' };
  }
  for (let candidate of context.candidates) {
    if (candidate.jobType !== 'shadow_index') {
      continue;
    }
    let existing = parseShadowIndexArgs(candidate.args);
    if (!existing || existing.realmURL !== incoming.realmURL) {
      continue;
    }
    let urls = mergeShadowIndexUrls(existing.urls, incoming.urls);
    let dropped = Math.max(0, urls.length - MAX_SHADOW_INDEX_URLS);
    let merged: ShadowIndexArgs = {
      realmURL: existing.realmURL,
      urls: urls.slice(0, MAX_SHADOW_INDEX_URLS),
      spawningIndexPasses: unionPasses(
        existing.spawningIndexPasses,
        incoming.spawningIndexPasses,
      ).slice(-MAX_SHADOW_INDEX_PASSES),
      coalescedPublishes: (existing.coalescedPublishes ?? 0) + 1,
      droppedUrls: (existing.droppedUrls ?? 0) + dropped || null,
    };
    return {
      type: 'join',
      jobId: candidate.id,
      update: {
        args: merged,
        timeout: Math.max(candidate.timeout, context.incoming.timeout),
      },
    };
  }
  return { type: 'insert' };
}

registerQueueJobDefinition({
  jobType: 'shadow_index',
  coalesce: chooseShadowIndexCoalesceDecision,
});

const shadowIndex: Task<ShadowIndexArgs, ShadowIndexResult> = (taskArgs) =>
  async function (args) {
    let { log, dbAdapter, nodeDefinitions, nodeVisitSettings } = taskArgs;
    let { jobInfo, realmURL } = args;
    let urls = [...new Set(args.urls)];
    let spawningIndexPasses = args.spawningIndexPasses ?? [];
    // A job the queue didn't run (no `jobInfo`) has no reservation to
    // heartbeat while it waits, and checks against what is committed.
    let gate =
      spawningIndexPasses.length > 0 && jobInfo
        ? await awaitSpawningPasses({
            dbAdapter,
            realmURL: new URL(realmURL),
            spawningIndexPasses,
            // Read only when there are no spawning passes, which never
            // reaches here.
            generation: 0,
            spawningJobId: null,
            jobInfo,
          })
        : { waitMs: 0, uncommitted: [] };
    for (let reason of gate.uncommitted) {
      log.warn(
        `${jobIdentity(jobInfo)} shadow_index for ${realmURL}: ${reason}`,
      );
    }
    let lastCommittedAt =
      'lastCommittedAt' in gate ? gate.lastCommittedAt : undefined;
    let beforeEach = () => {
      heartbeatJob(jobInfo?.reservationId);
      return !jobReleased(jobInfo?.reservationId);
    };

    let startedAt = Date.now();
    let definitions = await nodeDefinitions?.build(
      urls.filter((url) => hasExecutableExtension(url)),
      { notBefore: lastCommittedAt, beforeEach },
    );
    let builtAt = Date.now();
    let parity = nodeDefinitions
      ? new JobDefinitionParity({
          dbAdapter,
          nodeDefinitions,
          tabLookup: taskArgs.definitionLookup,
          jobId: jobInfo?.jobId ?? null,
          beforeEach,
        })
      : undefined;
    if (definitions) {
      await parity?.check(definitions.modules);
    }

    let rows =
      parity && nodeDefinitions && nodeVisitSettings && jobInfo
        ? await checkAndRecordRows(urls, {
            taskArgs: { ...taskArgs, nodeDefinitions },
            settings: nodeVisitSettings,
            realmURL,
            jobInfo,
            parity,
            beforeEach,
          })
        : undefined;
    let recorded = rows ? rows.recorded : 0;
    if (!rows) {
      for (let chunk of chunksOf(urls, RECORD_CHUNK_SIZE)) {
        if (!beforeEach()) {
          break;
        }
        recorded += await recordRejected({
          dbAdapter,
          realmURL,
          urls: chunk,
          jobId: jobInfo?.jobId ?? null,
        });
      }
    }
    let recordedAt = Date.now();

    if (nodeDefinitions) {
      await nodeDefinitions.deleteOtherVersions(realmURL);
      await deleteVerdictsOfMissingModules(dbAdapter, realmURL);
      await deleteFailuresOfMissingCards(dbAdapter, realmURL);
    }

    await query(dbAdapter, [
      'DELETE FROM shadow_index WHERE realm_url =',
      param(realmURL),
      'AND checked_at <',
      param(Date.now() - SHADOW_INDEX_RETENTION_MS),
    ]);

    emitNodeIndex({
      event: 'shadow-job',
      realmURL,
      jobId: jobInfo?.jobId ?? null,
      urls: urls.length,
      recorded,
      ...(rows
        ? {
            matches: rows.verdicts.match,
            mismatches: rows.verdicts.mismatch,
            superseded: rows.verdicts.superseded,
            timeouts: rows.verdicts.timeout,
            rejected: rows.verdicts.rejected,
            failedChecks: rows.failed,
            overBudgetFormulas: rows.overBudget,
            rowsMs: rows.checkMs,
          }
        : { rejected: recorded, reason: NODE_PRODUCER_UNAVAILABLE }),
      spawningPasses: spawningIndexPasses.length,
      uncommittedPasses: gate.uncommitted.length,
      coalescedPublishes: args.coalescedPublishes ?? 0,
      droppedUrls: args.droppedUrls ?? 0,
      spawnGateMs: gate.waitMs,
      ...(lastCommittedAt !== undefined
        ? { lagMs: recordedAt - lastCommittedAt }
        : {}),
      ...(definitions
        ? {
            definitions: definitions.modules.length,
            definitionErrors: definitions.errors,
            definitionsFailed: definitions.failed,
            definitionsMs: builtAt - startedAt,
          }
        : {}),
      ...(parity
        ? {
            definitionMatches: parity.checked.verdicts.match,
            definitionMismatches: parity.checked.verdicts.mismatch,
            definitionRejections: parity.checked.verdicts.rejected,
            definitionsCurrent: parity.checked.current,
            definitionsUnchecked: parity.checked.unchecked,
            parityMs: parity.elapsedMs,
          }
        : {}),
      ...(rows ? { routesMs: rows.routesMs } : {}),
    });

    return {
      urls: urls.length,
      recorded,
      spawnGateMs: gate.waitMs,
      uncommitted: gate.uncommitted,
    };
  };

function chunksOf<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );
}

// The definition parity checks of one job, which checks each module once.
class JobDefinitionParity {
  readonly checked: DefinitionParityChecked = {
    verdicts: { match: 0, mismatch: 0, rejected: 0 },
    current: 0,
    unchecked: 0,
  };
  elapsedMs = 0;
  #options: Parameters<typeof checkDefinitionParity>[1];
  // By module, without its extension, the definitions that can't be used and
  // why.
  #untrusted = new Map<string, Map<string, UntrustedReason>>();
  #seen = new Set<string>();

  constructor(options: Parameters<typeof checkDefinitionParity>[1]) {
    this.#options = options;
  }

  async check(modules: string[]): Promise<void> {
    let unseen = modules.filter(
      (module) => !this.#seen.has(trimExecutableExtension(rri(module))),
    );
    if (unseen.length === 0) {
      return;
    }
    let startedAt = Date.now();
    let { verdicts, current, unchecked } = await checkDefinitionParity(
      unseen,
      this.#options,
    );
    this.checked.verdicts.match += verdicts.match;
    this.checked.verdicts.mismatch += verdicts.mismatch;
    this.checked.verdicts.rejected += verdicts.rejected;
    this.checked.current += current;
    this.checked.unchecked += unchecked;
    this.elapsedMs += Date.now() - startedAt;
    for (let module of unseen) {
      this.#seen.add(trimExecutableExtension(rri(module)));
    }
  }

  // Which of the definitions fail definition parity, and why, after checking
  // those the job hasn't. A module that can't be built has no definition to
  // trust. When only the Node builder can't build it, its verdict is a
  // mismatch; when neither can, the rows it leads to are compared.
  async failuresAmong(
    refs: ResolvedCodeRef[],
  ): Promise<{ ref: ResolvedCodeRef; reason: UntrustedReason }[]> {
    let modules = [...new Set(refs.map(({ module }) => module as string))];
    await this.check(modules);
    let { nodeDefinitions, dbAdapter } = this.#options;
    for (let module of modules) {
      if (this.#untrusted.has(module)) {
        continue;
      }
      let untrusted = new Map<string, UntrustedReason>();
      let node = await nodeDefinitions.entryOf(module);
      if (node?.entry.error) {
        for (let [name, stored] of await readVerdicts(dbAdapter, node)) {
          if (stored.reasons.includes('node-error')) {
            untrusted.set(name, 'mismatch');
          } else if (stored.reasons.includes('module-past-limit')) {
            untrusted.set(name, 'rejected');
          }
        }
      } else if (node) {
        let trust = await definitionTrust(
          dbAdapter,
          node,
          nodeDefinitions.indexerVersion,
        );
        for (let [name, answer] of trust) {
          if (!answer.trusted) {
            untrusted.set(name, answer.reason);
          }
        }
      }
      this.#untrusted.set(module, untrusted);
    }
    return refs.flatMap((ref) => {
      let reason = this.#untrusted.get(ref.module)?.get(ref.name);
      return reason ? [{ ref, reason }] : [];
    });
  }
}

interface RowsRecorded {
  recorded: number;
  verdicts: Record<IndexResultVerdict, number>;
  // Files that couldn't be checked, which have no row.
  failed: number;
  // Formulas that went over a limit.
  overBudget: number;
  // Without the definition checks made on the way.
  checkMs: number;
  // Finding the routes of the cards' types.
  routesMs: number;
}

// Checks the rows of each file against the Node producer's, and records a
// verdict for each.
async function checkAndRecordRows(
  urls: string[],
  {
    taskArgs,
    settings,
    realmURL,
    jobInfo,
    parity,
    beforeEach,
  }: {
    taskArgs: TaskArgs & { nodeDefinitions: NodeDefinitions };
    settings: NodeVisitSettings;
    realmURL: string;
    jobInfo: JobInfo;
    parity: JobDefinitionParity;
    beforeEach: () => boolean;
  },
): Promise<RowsRecorded> {
  let { dbAdapter, matrixServerName, nodeDefinitions, virtualNetwork, log } =
    taskArgs;
  let done: RowsRecorded = {
    recorded: 0,
    verdicts: { match: 0, mismatch: 0, superseded: 0, timeout: 0, rejected: 0 },
    failed: 0,
    overBudget: 0,
    checkMs: 0,
    routesMs: 0,
  };
  let types = new Map<string, ResolvedCodeRef>();
  let owner = await fetchRealmOwnerUserId(
    dbAdapter,
    realmURL,
    matrixServerName,
  );
  // A worker names the user it reads as by localpart, which would name another
  // account for an owner on another homeserver.
  if (!owner || !isUserOfMatrixServer(owner, matrixServerName)) {
    log.warn(
      `${jobIdentity(jobInfo)} shadow_index for ${realmURL}: no account on this server owns the realm, so its rows were not checked`,
    );
    return { ...done, failed: urls.length };
  }
  let fetch = await taskArgs.getAuthedFetch({
    realmURL,
    realmUsername: getMatrixUsername(owner),
  });
  // Loaded when a job needs it: it brings the module parser, and it can't be
  // evaluated before the package's index, which loads this file.
  let { batchesToCheck, checkRows, startReading } =
    await import('../shadow-index/check-rows.ts');
  let overHTTP = taskArgs.getReader(fetch, realmURL);
  // Made for each chunk, so that a realm archived while the job runs stops being
  // read from disk (ADR 078 §1.1).
  let makeReader = async () =>
    (await taskArgs.readFromDisk?.(realmURL, overHTTP)) ?? overHTTP;
  let context: Omit<RowCheckContext, 'reader'> = {
    dbAdapter,
    virtualNetwork,
    realmURL,
    realmUserId: owner,
    fetch,
    nodeDefinitions,
    settings,
    jobInfo,
    beforeEach,
    logWarn: (message, error) =>
      log.warn(
        `${jobIdentity(jobInfo)} shadow_index for ${realmURL}: ${message}`,
        error,
      ),
  };
  let chunks = batchesToCheck(urls, { dbAdapter, realmURL });
  let next = chunks.next();
  let nextReads:
    | Promise<{ earlyReads?: EarlyReads; isFromDisk: boolean }>
    | undefined;
  for (;;) {
    let { value: chunk } = await next;
    if (!chunk || !beforeEach()) {
      break;
    }
    let following: typeof next | undefined;
    let startedAt = Date.now();
    let reader = await makeReader();
    let { earlyReads, isFromDisk } = (await nextReads) ?? {};
    nextReads = undefined;
    if (isFromDisk && reader === overHTTP) {
      await earlyReads?.dropAllBut(new Set());
      earlyReads = undefined;
    }
    let { checks, failed } = await checkRows(chunk, {
      ...context,
      reader,
      earlyReads,
      // The next chunk's first files are read while this one's rows are
      // compared, so that its first visit doesn't wait for a whole read.
      onFilesRead() {
        following = chunks.next();
        nextReads = Promise.all([following, makeReader()]).then(
          async ([{ value: urls }, reader]) => ({
            earlyReads:
              urls && (await startReading(urls, { ...context, reader })),
            isFromDisk: reader !== overHTTP,
          }),
        );
        // The next chunk hears of it.
        nextReads.catch(() => {});
      },
    });
    next = following ?? chunks.next();
    // Whatever ends the job first, the next chunk hears of it.
    next.catch(() => {});
    done.checkMs += Date.now() - startedAt;
    done.failed += failed;
    // Made once the snapshot is closed, since it can wait on a tab for minutes.
    let failures = await parity.failuresAmong(
      checks.flatMap(({ definitions }) => definitions),
    );
    let reasons = new Map(
      failures.map(({ ref, reason }) => [internalKeyOf(ref), reason]),
    );
    let recorded = checks.map((check) => againstDefinitions(check, reasons));
    if (!beforeEach()) {
      break;
    }
    await recordChecks({
      dbAdapter,
      realmURL,
      checks: recorded,
      jobId: jobInfo.jobId,
      indexerVersion: nodeDefinitions.indexerVersion,
    });
    for (let check of recorded) {
      done.recorded++;
      done.verdicts[check.verdict]++;
      done.overBudget += check.failedFields.filter(({ limit }) => limit).length;
      emitRowVerdict(realmURL, jobInfo.jobId, check);
      let type = check.definitions.find(
        (ref) => internalKeyOf(ref) === check.type,
      );
      if (type) {
        types.set(check.type!, type);
      }
    }
  }
  let startedAt = Date.now();
  await emitRoutes(types, {
    dbAdapter,
    nodeDefinitions,
    realmURL,
    jobId: jobInfo.jobId,
    beforeEach,
    logWarn: context.logWarn,
  });
  done.routesMs = Date.now() - startedAt;
  return done;
}

// Logs the route each type has now that the job has checked its definitions.
async function emitRoutes(
  types: ReadonlyMap<string, ResolvedCodeRef>,
  {
    dbAdapter,
    nodeDefinitions,
    realmURL,
    jobId,
    beforeEach,
    logWarn,
  }: Pick<
    RowCheckContext,
    'dbAdapter' | 'nodeDefinitions' | 'realmURL' | 'beforeEach' | 'logWarn'
  > & { jobId: number },
): Promise<void> {
  let routes = new DefinitionRoutes(dbAdapter, nodeDefinitions);
  for (let [definition, ref] of types) {
    if (!beforeEach()) {
      break;
    }
    try {
      let { route, blocker } = await routes.routeOf(ref);
      emitNodeIndex({
        event: 'definition-route',
        realmURL,
        jobId,
        definition,
        route,
        ...(blocker
          ? {
              blocker: internalKeyOf(blocker.definition),
              cause: blocker.cause,
              reasons: blocker.reasons,
              path: blocker.path.map(({ by, field }) =>
                field ? `${by} ${field}` : by,
              ),
            }
          : {}),
        indexerVersion: nodeDefinitions.indexerVersion,
      });
    } catch (error) {
      logWarn(`could not find the route of ${definition}`, error);
    }
  }
}

type RecordedCheck = RowCheck & {
  // The definition the verdict is about: one that fails definition parity, or
  // the card's own type.
  definition: string | null;
};

// A check whose visit used a definition that fails definition parity is a
// rejection of that definition, whatever its rows held: they were computed from
// a definition known to be wrong, or not known to be right. A check that ran out
// of time, or whose inputs moved, stays as it is.
function againstDefinitions(
  check: RowCheck,
  untrusted: ReadonlyMap<string, UntrustedReason>,
): RecordedCheck {
  let failing = check.definitions
    .map((ref) => internalKeyOf(ref))
    .filter((key) => untrusted.has(key));
  if (check.verdict === 'rejected') {
    let refused = failing.find((key) => untrusted.get(key) === 'rejected');
    return { ...check, definition: refused ?? check.type };
  }
  let [definition] = failing;
  if (
    !definition ||
    check.verdict === 'timeout' ||
    check.verdict === 'superseded'
  ) {
    return { ...check, definition: check.type };
  }
  return {
    ...check,
    verdict: 'rejected',
    reason: `definition-${untrusted.get(definition)}`,
    differences: [],
    definition,
  };
}

// Records each check in `shadow_index`, and what it adds to its definition's
// history (`row-history.ts`), in one statement, so that neither is without the
// other. Jobs of other realms can be writing the same definitions, and each
// takes them in order, so that none waits on another in a circle. A job that
// waited can record its checks after newer ones, so a history keeps the newest
// by time.
//
// A realm can be deleted while its job is still running. The statement locks
// the realm's registry row, which the deletion removes before it touches these
// tables, ahead of any other row. So the two never wait on each other in a
// circle, and a job of a deleted realm records nothing.
async function recordChecks({
  dbAdapter,
  realmURL,
  checks,
  jobId,
  indexerVersion,
}: {
  dbAdapter: DBAdapter;
  realmURL: string;
  checks: RecordedCheck[];
  jobId: number;
  indexerVersion: string;
}): Promise<void> {
  if (checks.length === 0) {
    return;
  }
  let rows = checks.map((check) => ({
    url: check.url,
    pass_id: check.passId,
    browser_generation: check.generation,
    verdict: check.verdict,
    reason: check.reason,
    definition: check.definition,
    node_row: check.nodeRows,
    differences: check.differences,
    browser_cost_ms: check.browserCostMs,
    node_cost_ms: check.nodeVisit?.totalMs ?? null,
    node_visit: check.nodeVisit,
    failed_fields: check.failedFields,
    pass_committed_at: check.passCommittedAt,
  }));
  await query(dbAdapter, [
    `WITH realm AS MATERIALIZED (
     SELECT url FROM realm_registry WHERE url =`,
    param(realmURL),
    `FOR KEY SHARE
     ), checked AS (
     INSERT INTO shadow_index
       (realm_url, job_id, indexer_version, checked_at, url, pass_id,
        browser_generation, verdict, reason, definition, node_row, differences,
        browser_cost_ms, node_cost_ms, node_visit, failed_fields,
        pass_committed_at)
     SELECT`,
    param(realmURL),
    ',',
    param(jobId),
    '::integer,',
    param(indexerVersion),
    ',',
    param(Date.now()),
    `::bigint, c.* FROM jsonb_to_recordset(`,
    param(JSON.stringify(rows)),
    `::jsonb) AS c(url text, pass_id text, browser_generation integer,
                   verdict text, reason text, definition text, node_row jsonb,
                   differences jsonb, browser_cost_ms double precision,
                   node_cost_ms double precision, node_visit jsonb,
                   failed_fields jsonb, pass_committed_at bigint), realm
     RETURNING realm_url, url, definition, verdict = 'match' AS matched,
               verdict IN ('match', 'mismatch', 'timeout') AS counts,
               checked_at, indexer_version
     ), history AS (
     INSERT INTO shadow_row_history AS h
       (definition, first_checked_at, last_matched_at, last_failed_at,
        last_failed_url, last_failed_version)
     SELECT definition, min(checked_at),
            max(checked_at) FILTER (WHERE matched),
            max(checked_at) FILTER (WHERE NOT matched),
            min(url) FILTER (WHERE NOT matched),
            min(indexer_version) FILTER (WHERE NOT matched)
       FROM checked WHERE counts AND definition IS NOT NULL
      GROUP BY definition ORDER BY definition
     ON CONFLICT (definition) DO UPDATE SET
       first_checked_at = least(excluded.first_checked_at, h.first_checked_at),
       last_matched_at = greatest(excluded.last_matched_at, h.last_matched_at),
       last_failed_at = greatest(excluded.last_failed_at, h.last_failed_at),
       last_failed_url =
         CASE WHEN h.last_failed_at IS NULL
                OR excluded.last_failed_at >= h.last_failed_at
              THEN excluded.last_failed_url ELSE h.last_failed_url END,
       last_failed_version =
         CASE WHEN h.last_failed_at IS NULL
                OR excluded.last_failed_at >= h.last_failed_at
              THEN excluded.last_failed_version ELSE h.last_failed_version END
     ), mended AS (
     DELETE FROM shadow_failing_cards f USING checked c
      WHERE c.matched AND c.definition IS NOT NULL
        AND f.realm_url = c.realm_url AND f.url = c.url
     )
     INSERT INTO shadow_failing_cards
       (realm_url, url, definition, failed_at, indexer_version)
     SELECT realm_url, url, definition, checked_at, indexer_version
       FROM checked WHERE counts AND NOT matched AND definition IS NOT NULL
     ON CONFLICT (realm_url, url) DO UPDATE SET
       definition = excluded.definition,
       failed_at = excluded.failed_at,
       indexer_version = excluded.indexer_version`,
  ]);
}

// One line per check that isn't a match. `shadow_index` has them all.
function emitRowVerdict(
  realmURL: string,
  jobId: number,
  check: RecordedCheck,
): void {
  if (check.verdict === 'match' && check.failedFields.length === 0) {
    return;
  }
  emitNodeIndex({
    event: 'row-verdict',
    realmURL,
    jobId,
    url: check.url,
    verdict: check.verdict,
    reason: check.reason,
    definition: check.definition,
    differenceCount: check.differences.length,
    differences: check.differences
      .slice(0, MAX_LOGGED_DIFFERENCES)
      .map(describeDifference),
    failedFields: check.failedFields
      .slice(0, MAX_LOGGED_DIFFERENCES)
      .map(({ field, limit }) => (limit ? `${field} (${limit})` : field)),
    ...(check.browserCostMs !== null
      ? { browserCostMs: check.browserCostMs }
      : {}),
    ...(check.nodeVisit ? { nodeCostMs: check.nodeVisit.totalMs } : {}),
  });
}

// Records `rejected` / `node-producer-unavailable` for each URL that has a
// live committed row, reading the row only: its generation, the browser's
// per-card cost, and the pass that wrote it, with that pass's ledger commit
// time for the shadow lag. A card instance has an `instance` and a `file` row
// under one URL; the `instance` row is the one recorded. Returns how many rows
// it wrote.
async function recordRejected({
  dbAdapter,
  realmURL,
  urls,
  jobId,
}: {
  dbAdapter: Parameters<typeof query>[0];
  realmURL: string;
  urls: string[];
  jobId: number | null;
}): Promise<number> {
  let rows = (await query(dbAdapter, [
    `INSERT INTO shadow_index
       (realm_url, url, job_id, pass_id, browser_generation, verdict, reason,
        browser_cost_ms, pass_committed_at, checked_at)
     SELECT DISTINCT ON (i.url)
       i.realm_url, i.url,`,
    param(jobId),
    `, i.diagnostics->>'passId', i.generation, 'rejected',`,
    param(NODE_PRODUCER_UNAVAILABLE),
    `, (i.diagnostics->'indexVisitClientMs'->>'indexVisit')::double precision,
       c.committed_at,`,
    param(Date.now()),
    `FROM boxel_index i
     LEFT JOIN realm_index_commits c
       ON c.realm_url = i.realm_url AND c.pass_id = i.diagnostics->>'passId'
     WHERE i.realm_url =`,
    param(realmURL),
    `AND i.url IN`,
    ...addExplicitParens(separatedByCommas(urls.map((url) => [param(url)]))),
    `AND i.is_deleted IS NOT TRUE
     ORDER BY i.url, (i.type = 'instance') DESC, i.type
     RETURNING id`,
  ] as Expression)) as { id: number }[];
  return rows.length;
}
