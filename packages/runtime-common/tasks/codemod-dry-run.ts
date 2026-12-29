import type * as JSONTypes from 'json-typescript';

import { mayBeConverted } from '../codemod-notices.ts';
import type { RealmReport } from '../codemod/realm-report.ts';
import {
  fetchRealmOwnerUserId,
  getMatrixUsername,
  hasExecutableExtension,
  jobIdentity,
  param,
  query,
  rri,
  type DBAdapter,
} from '../index.ts';
import { codemodVersion } from '../indexer-version.ts';
import {
  enqueueCodemodDryRuns,
  type CodemodDryRunArgs,
} from '../jobs/codemod-dry-run.ts';
import { isUserOfMatrixServer } from '../matrix-server-name.ts';
import { emitNodeIndex } from '../node-index-log.ts';
import { heartbeatJob, throwIfJobReleased } from '../queue.ts';
import type { Task, TaskArgs } from './index.ts';

export { codemodDryRun };

// Where a realm stands with the codemod, the `state` of its `realm_codemods`
// row.
export type CodemodState =
  // The report has something to convert, or something only an author can.
  | 'reported'
  // The codemod was applied, and nothing in the realm is left for it or for an
  // author to change.
  | 'converted'
  // The codemod was applied, and what is left it can't convert.
  | 'partly-converted'
  | 'nothing-to-do'
  // The dry run didn't read the realm. `skip_reason` says why.
  | 'skipped';

export type CodemodSkipReason =
  // The realm's files come from a repo, so they are converted there. A deploy
  // would overwrite a change made in place.
  | 'repo-backed'
  // An archived realm serves no files.
  | 'archived'
  // No account on this server owns the realm, so there is none to read it as.
  | 'no-local-owner';

export interface CodemodDryRunResult extends JSONTypes.Object {
  realmURL: string | null;
  // Null when the realm no longer exists.
  state: CodemodState | null;
}

// How many of a realm's modules are read from the realm server at once.
const MAX_CONCURRENT_READS = 10;

// The IRs `RealmModules` keeps. The codemod parses for itself, and reads only
// source through it.
const MAX_CACHED_IRS = 0;

// Runs the codemod over one realm without writing to it, and stores the report
// in the realm's `realm_codemods` row.
const codemodDryRun: Task<CodemodDryRunArgs, CodemodDryRunResult> = (
  taskArgs,
) =>
  async function ({ realmURLs, jobInfo }) {
    let { dbAdapter, queuePublisher, log, reportStatus } = taskArgs;
    let [realmURL, ...rest] = realmURLs;
    if (!realmURL) {
      return { realmURL: null, state: null };
    }
    reportStatus(jobInfo, 'start');
    // Queued before the realm is read, so that a realm whose run fails, or
    // whose worker dies, doesn't end the slot's run. The queue holds the job
    // until this one ends.
    if (rest.length > 0) {
      await enqueueCodemodDryRuns(queuePublisher, rest);
    }
    let startedAt = Date.now();
    let outcome = await dryRun(realmURL, taskArgs, () => {
      throwIfJobReleased(jobInfo?.reservationId);
      heartbeatJob(jobInfo?.reservationId);
    });
    // A run that was cancelled or timed out during its last read stores
    // nothing: a newer run may have stored its report already.
    throwIfJobReleased(jobInfo?.reservationId);
    let translatorVersion = codemodVersion();
    let state =
      outcome &&
      (await store(dbAdapter, realmURL, {
        ...outcome,
        translatorVersion,
        jobId: jobInfo?.jobId ?? null,
      }));
    if (outcome && state) {
      let { skipReason, report } = outcome;
      emitNodeIndex({
        event: 'codemod-dry-run',
        realmURL,
        jobId: jobInfo?.jobId ?? null,
        state,
        ...(skipReason ? { skipReason } : {}),
        ...(report
          ? {
              definitionsConverted: report.summary.definitions.converted,
              definitionsPartlyConverted:
                report.summary.definitions['partly-converted'],
              definitionsCommented: report.summary.definitions.commented,
              definitionsNotConverted:
                report.summary.definitions['not-converted'],
              fieldsConverted: report.summary.fields.converted,
              fieldsLeft: report.summary.fields.left,
              reasons: report.summary.reasons,
              filesToChange: report.files.filter(({ changed }) => changed)
                .length,
              filesUnread: report.skipped.length,
            }
          : {}),
        translatorVersion,
        dryRunMs: Date.now() - startedAt,
      });
    } else {
      log.info(
        `${jobIdentity(jobInfo)} no codemod dry run stored: ${realmURL} no longer exists`,
      );
    }
    reportStatus(jobInfo, 'finish');
    return { realmURL, state: state ?? null };
  };

interface Outcome {
  skipReason: CodemodSkipReason | null;
  report: RealmReport | null;
}

// Undefined when the realm doesn't exist.
async function dryRun(
  realmURL: string,
  taskArgs: TaskArgs,
  // Called ahead of each read. It throws to end the run.
  beforeEach: () => void,
): Promise<Outcome | undefined> {
  let {
    dbAdapter,
    matrixServerName,
    virtualNetwork,
    getAuthedFetch,
    getReader,
  } = taskArgs;
  let skipped = (skipReason: CodemodSkipReason) => ({
    skipReason,
    report: null,
  });
  let [realm] = (await query(dbAdapter, [
    `SELECT r.kind, m.archived_at IS NOT NULL AS archived
       FROM realm_registry r LEFT JOIN realm_metadata m ON m.url = r.url
      WHERE r.url =`,
    param(realmURL),
  ])) as { kind: string; archived: boolean }[];
  if (!realm) {
    return undefined;
  }
  if (realm.kind === 'bootstrap') {
    return skipped('repo-backed');
  }
  if (realm.archived) {
    return skipped('archived');
  }
  let owner = await fetchRealmOwnerUserId(
    dbAdapter,
    realmURL,
    matrixServerName,
  );
  // A worker names the user it reads as by localpart, which would name another
  // account for an owner on another homeserver.
  if (!owner || !isUserOfMatrixServer(owner, matrixServerName)) {
    return skipped('no-local-owner');
  }

  let reader = getReader(
    await getAuthedFetch({
      realmURL,
      realmUsername: getMatrixUsername(owner),
    }),
    realmURL,
  );
  let urls = Object.keys(await reader.mtimes({ throwOnFailure: true })).filter(
    (url) => hasExecutableExtension(url),
  );
  let archived = new Set(
    (
      (await query(dbAdapter, [
        `SELECT url FROM realm_metadata WHERE archived_at IS NOT NULL`,
      ])) as { url: string }[]
    ).map(({ url }) => url),
  );
  // Loaded when a dry run needs them: they bring the module parser, and
  // `node-definitions.ts` can't be evaluated before the package's index, which
  // loads this file.
  let [{ convertRealm }, { RealmModules }] = await Promise.all([
    import('../codemod/convert-realm.ts'),
    import('../node-definitions/node-definitions.ts'),
  ]);
  let modules = new RealmModules(taskArgs, MAX_CACHED_IRS);
  let limit = limiter(MAX_CONCURRENT_READS);
  let { report } = await convertRealm({
    realm: virtualNetwork.unresolveURL(realmURL),
    modules: urls.map((url) => virtualNetwork.unresolveURL(url)),
    lookupModule: (identifier) =>
      limit(async () => {
        beforeEach();
        // An archived realm refuses every read, its owner's too. A module in
        // one is reported as missing, as one the owner may not read is.
        let url = modules.depFor(identifier);
        let holder = url && (await modules.owningRealm(url));
        if (holder && archived.has(holder.realmURL)) {
          return 'missing';
        }
        let found = await modules.readSource(rri(identifier), owner);
        return typeof found === 'string'
          ? found
          : {
              moduleURL: virtualNetwork.unresolveURL(found.url),
              realm: virtualNetwork.unresolveURL(found.realmURL),
              source: found.source,
            };
      }),
  });
  return { skipReason: null, report };
}

// Runs at most `max` of the functions it is given at once, in the order given.
function limiter(max: number) {
  let running = 0;
  let waiting: (() => void)[] = [];
  return async function <T>(run: () => Promise<T>): Promise<T> {
    if (running >= max) {
      // Whoever ends hands its place over, so `running` stays as it is.
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      running++;
    }
    try {
      return await run();
    } finally {
      let next = waiting.shift();
      if (next) {
        next();
      } else {
        running--;
      }
    }
  };
}

function stateOf(
  { skipReason, report }: Outcome,
  hasApplied: boolean,
): CodemodState {
  if (skipReason || !report) {
    return 'skipped';
  }
  if (report.files.some(({ changed }) => changed)) {
    return 'reported';
  }
  let isAnythingLeft =
    report.definitions.length > 0 ||
    report.outsideDefinitions.length > 0 ||
    report.skipped.length > 0;
  if (hasApplied) {
    return isAnythingLeft ? 'partly-converted' : 'converted';
  }
  return isAnythingLeft ? 'reported' : 'nothing-to-do';
}

// Replaces what the realm's row says of its last dry run, and leaves what it
// says was applied. Answers the realm's state, or undefined when the realm was
// deleted meanwhile, which leaves nothing to store it on. The lock on the
// realm's registry row waits for a deletion in progress, which would otherwise
// fail the insert's foreign key.
//
// A run that finds nothing to convert ends the realm's notice period, so that
// code written later isn't converted on the strength of a notice about other
// code. A converted realm keeps the time of its notice: it gets no second one.
async function store(
  dbAdapter: DBAdapter,
  realmURL: string,
  {
    translatorVersion,
    jobId,
    ...outcome
  }: Outcome & { translatorVersion: string; jobId: number | null },
): Promise<CodemodState | undefined> {
  let [row] = (await query(dbAdapter, [
    `SELECT jsonb_array_length(applied) > 0 AS has_applied
       FROM realm_codemods WHERE realm_url =`,
    param(realmURL),
  ])) as { has_applied: boolean }[];
  let state = stateOf(outcome, row?.has_applied ?? false);
  let { skipReason, report } = outcome;
  let stored = await query(dbAdapter, [
    `INSERT INTO realm_codemods
       (realm_url, state, skip_reason, report, translator_version, job_id,
        dry_run_at)
     SELECT url,`,
    param(state),
    '::varchar,',
    param(skipReason),
    '::varchar,',
    param(report ? JSON.stringify(report) : null),
    '::jsonb,',
    param(translatorVersion),
    '::varchar,',
    param(jobId),
    '::integer,',
    param(Date.now()),
    `::bigint
       FROM realm_registry WHERE url =`,
    param(realmURL),
    `FOR KEY SHARE
     ON CONFLICT (realm_url) DO UPDATE SET
       state = EXCLUDED.state,
       skip_reason = EXCLUDED.skip_reason,
       report = EXCLUDED.report,
       translator_version = EXCLUDED.translator_version,
       job_id = EXCLUDED.job_id,
       dry_run_at = EXCLUDED.dry_run_at,
       notice_released_at = CASE WHEN`,
    param(report !== null && !mayBeConverted(report)),
    `::boolean AND NOT EXISTS (
         SELECT FROM jsonb_array_elements(realm_codemods.applied) AS entry
          WHERE entry->>'forRealm' IS NULL)
         THEN NULL ELSE realm_codemods.notice_released_at END
     RETURNING realm_url`,
  ]);
  return stored.length > 0 ? state : undefined;
}
