import type * as JSONTypes from 'json-typescript';
import type { Task } from './index.ts';
import {
  addExplicitParens,
  jobIdentity,
  param,
  query,
  separatedByCommas,
  type Expression,
} from '../index.ts';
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
} from '../node-definitions/definition-parity.ts';
import { hasExecutableExtension } from '../executable-extensions.ts';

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

// The reason every URL is `rejected` with until the job runs the Node producer:
// stage 1's plumbing records each URL it would check, so it can be observed
// end to end before there is anything to compare.
export const NODE_PRODUCER_UNAVAILABLE = 'node-producer-unavailable';

// How long a realm's `shadow_index` rows are kept: twice the two weeks of
// matching traffic a definition needs before it is indexed in Node.
export const SHADOW_INDEX_RETENTION_MS = 28 * 24 * 60 * 60 * 1000;

// URLs recorded per statement, which bounds the statement's bind parameters.
const RECORD_CHUNK_SIZE = 500;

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

const shadowIndex: Task<ShadowIndexArgs, ShadowIndexResult> = ({
  log,
  dbAdapter,
  definitionLookup,
  nodeDefinitions,
}) =>
  async function (args) {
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

    let recorded = 0;
    for (let start = 0; start < urls.length; start += RECORD_CHUNK_SIZE) {
      if (jobReleased(jobInfo?.reservationId)) {
        break;
      }
      heartbeatJob(jobInfo?.reservationId);
      recorded += await recordRejected({
        dbAdapter,
        realmURL,
        urls: urls.slice(start, start + RECORD_CHUNK_SIZE),
        jobId: jobInfo?.jobId ?? null,
      });
    }

    let recordedAt = Date.now();
    let lastCommittedAt =
      'lastCommittedAt' in gate ? gate.lastCommittedAt : undefined;
    let beforeEach = () => {
      heartbeatJob(jobInfo?.reservationId);
      return !jobReleased(jobInfo?.reservationId);
    };
    let definitions = await nodeDefinitions?.build(
      urls.filter((url) => hasExecutableExtension(url)),
      { notBefore: lastCommittedAt, beforeEach },
    );
    let builtAt = Date.now();
    let parity =
      nodeDefinitions && definitions
        ? await checkDefinitionParity(definitions.modules, {
            dbAdapter,
            nodeDefinitions,
            tabLookup: definitionLookup,
            jobId: jobInfo?.jobId ?? null,
            beforeEach,
          })
        : undefined;
    let parityMs = Date.now() - builtAt;
    if (nodeDefinitions) {
      await nodeDefinitions.deleteOtherVersions(realmURL);
      await deleteVerdictsOfMissingModules(dbAdapter, realmURL);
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
      rejected: recorded,
      reason: NODE_PRODUCER_UNAVAILABLE,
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
            definitionsMs: builtAt - recordedAt,
          }
        : {}),
      ...(parity
        ? {
            definitionMatches: parity.verdicts.match,
            definitionMismatches: parity.verdicts.mismatch,
            definitionRejections: parity.verdicts.rejected,
            definitionsCurrent: parity.current,
            definitionsUnchecked: parity.unchecked,
            parityMs,
          }
        : {}),
    });

    return {
      urls: urls.length,
      recorded,
      spawnGateMs: gate.waitMs,
      uncommitted: gate.uncommitted,
    };
  };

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
