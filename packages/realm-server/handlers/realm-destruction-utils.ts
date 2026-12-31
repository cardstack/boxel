import type {
  DBAdapter,
  Expression,
  Querier,
  RealmResourceIdentifier,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  addExplicitParens,
  cancelRunningJobsInLaneFamily,
  dbAdapterQuerier,
  logger,
  param,
  ri,
  separatedByCommas,
} from '@cardstack/runtime-common';
import { removeFileMeta } from '@cardstack/runtime-common/file-meta';
import { forgetDeletedReadRealm } from '@cardstack/runtime-common/automations';
import { forgetDeletedRealmCommits } from '@cardstack/runtime-common/run-overlay';
import { indexingConcurrencyGroup } from '@cardstack/runtime-common/jobs/indexing';
import { prerenderHtmlConcurrencyGroup } from '@cardstack/runtime-common/jobs/prerender-html';
import { shadowIndexConcurrencyGroup } from '@cardstack/runtime-common/jobs/shadow-index';
import { laneFamilyPredicate } from '@cardstack/runtime-common/jobs/lane-family';
import fsExtra from 'fs-extra';
const { pathExistsSync, readdirSync, removeSync } = fsExtra;
import { join, relative } from 'path';

const log = logger('realm-destruction');

// Walk a realm's on-disk directory and return every file's path relative
// to the realm root. Used by the unpublish handler to drive tombstone
// inserts via Realm.deleteAll() before the directory is removed.
export function collectAllFilePaths(realmPath: string): string[] {
  let allPaths: string[] = [];

  function traverseDirectory(currentPath: string, basePath: string) {
    if (!pathExistsSync(currentPath)) {
      return;
    }

    let entries;
    try {
      entries = readdirSync(currentPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (let entry of entries) {
      let fullPath = join(currentPath, entry.name);

      if (entry.isDirectory()) {
        traverseDirectory(fullPath, basePath);
      } else {
        let relativePath = relative(basePath, fullPath).replace(/\\/g, '/');
        if (relativePath) {
          allPaths.push(relativePath);
        }
      }
    }
  }

  traverseDirectory(realmPath, realmPath);
  return allPaths;
}

// Deletes the realm's `module_transpile_cache` and `realm_file_meta` rows for
// files that are no longer in `realmPath`. A republish swaps in the new files
// as a whole, which reports no file as removed, and the full reindex after it
// keeps the realm's rows (see `Realm#dropAllTranspiledModuleCacheEntries`).
//
// A module the new files leave out would keep its compiled code in the table. A
// row for a file that is gone is never served, as no validator is built for it,
// so a plain DELETE is safe here where a changed file needs a tombstone.
//
// A file the new files leave out, such as a card saved to the published copy
// itself, would keep the record of when the realm created it. A pass that
// visits a file recorded as just created re-reads it for a minute before it
// takes it as gone (see `WrittenFileRereads`), and the realm's other passes
// wait behind it.
export async function removeRecordsOfMissingFiles(args: {
  dbAdapter: DBAdapter;
  realmURL: string;
  realmPath: string;
}): Promise<void> {
  let { dbAdapter, realmURL, realmPath } = args;
  let q = dbAdapterQuerier(dbAdapter);
  let paths = collectAllFilePaths(realmPath);

  let presentPaths = new Set(paths);
  let recorded = (await q([
    `SELECT file_path FROM realm_file_meta WHERE realm_url =`,
    param(realmURL),
  ])) as { file_path: string }[];
  await removeFileMeta(
    dbAdapter,
    realmURL,
    recorded
      .map(({ file_path }) => file_path)
      .filter((path) => !presentPaths.has(path)),
  );

  let presentURLs = new Set(paths.map((path) => new URL(path, realmURL).href));
  let rows = (await q([
    `SELECT canonical_path FROM module_transpile_cache WHERE realm_url =`,
    param(realmURL),
  ])) as { canonical_path: string }[];
  let missing = rows
    .map(({ canonical_path }) => canonical_path)
    .filter((path) => !presentURLs.has(path));
  if (missing.length === 0) {
    return;
  }
  await q([
    `DELETE FROM module_transpile_cache WHERE realm_url =`,
    param(realmURL),
    `AND canonical_path IN`,
    ...(addExplicitParens(
      separatedByCommas(missing.map((path) => [param(path)])),
    ) as Expression),
  ]);
}

// Phase 3 PR 2: handlers stop touching mount state. This util is a
// pure FS removal — `rm -rf` against the realm directory. The realm-
// registry DELETE that the caller performs in the same transaction
// emits a realm_registry NOTIFY; the reconciler on every instance
// (including the origin) reacts to that NOTIFY by unmounting the
// realm and unsubscribing it. Handlers no longer need to call
// `virtualNetwork.unmount`, `realms.splice`, or `realm.unsubscribe`.
//
// Per-file `realm.deleteAll(...)` is also gone: the previous
// implementation broadcast Matrix `realm-event:remove` messages for
// each file, but those events were a side-effect of the old
// handler-owned mount lifecycle. Subscribers that care about realm
// removal can listen to the realm_registry NOTIFY directly (or its
// downstream effect — reconciler → virtualNetwork.unmount).
export function removeRealmFiles(realmPath: string): void {
  if (pathExistsSync(realmPath)) {
    removeSync(realmPath);
  }
}

// Deletes how the rows of a realm's cards compared, for a realm that is going:
// their checks, its failing cards, and the history of the definitions it holds.
// The checks go too because the migration that fills the history from them
// (`backfill-shadow-row-history`) can run again after this. The caller has
// deleted the realm's registry row in the same transaction, so a shadow job
// still running adds nothing after this.
export async function deleteRowHistory(
  q: Querier,
  realmURL: string,
): Promise<void> {
  await q([`DELETE FROM shadow_index WHERE realm_url =`, param(realmURL)]);
  await q([
    `DELETE FROM shadow_failing_cards WHERE realm_url =`,
    param(realmURL),
  ]);
  // A definition's history goes with the realm that holds the definition, so
  // that one of the same name in a realm later made at the same URL starts its
  // own. What this realm's cards added to the history of definitions in other
  // realms stays, a realm under this one's URL included. The definitions are
  // found by their keys, since `shadow_definitions` has forgotten those whose
  // module is gone. The rows are locked in the order a shadow job of another
  // realm takes them (`recordChecks`), so that neither can deadlock the other.
  await q([
    `DELETE FROM shadow_row_history WHERE definition IN (
       SELECT h.definition FROM shadow_row_history h
        WHERE starts_with(h.definition,`,
    param(realmURL),
    `) AND NOT EXISTS (
            SELECT 1 FROM realm_registry r
             WHERE r.url <>`,
    param(realmURL),
    `AND starts_with(r.url,`,
    param(realmURL),
    `) AND starts_with(h.definition, r.url))
        ORDER BY h.definition FOR UPDATE OF h)`,
  ]);
}

// Returns the automations in other realms whose runs read this realm, which
// it takes the realm from (`forgetDeletedReadRealm`), for the caller to pause
// once the delete commits.
export async function removeRealmDatabaseArtifacts(args: {
  dbAdapter: DBAdapter;
  realmURL: string;
  querier?: Querier;
  // Spells the realm as automation rows and snapshots name it, which can
  // differ from the URL it is served at.
  virtualNetwork: Pick<VirtualNetwork, 'unresolveURL'>;
}): Promise<RealmResourceIdentifier[]> {
  let { dbAdapter, realmURL, querier, virtualNetwork } = args;
  let realmId = ri(virtualNetwork.unresolveURL(realmURL));
  let q = querier ?? dbAdapterQuerier(dbAdapter);
  // Each of the realm's job lane families must be drained, every lane of
  // each: a surviving prerender_html job would run against whatever realm
  // later occupies this URL and stamp this realm's (higher) generation into
  // its prerendered_html rows, silently pinning them against the monotonic
  // swap guard until the new realm's generation catches up. The realm's
  // shadow_index jobs go too, since nothing is left for them to check.
  for (let laneFamily of [
    indexingConcurrencyGroup(realmURL),
    prerenderHtmlConcurrencyGroup(realmURL),
    shadowIndexConcurrencyGroup(realmURL),
  ]) {
    let cancelled = await cancelRunningJobsInLaneFamily(
      dbAdapter,
      laneFamily,
      q,
    );
    // A cancelled job's handler is not stopped: its worker lets go of it at
    // its next status check (see the queue's RUNNING_JOB_STATUS_CHECK_MS).
    // Naming the jobs here pairs each with that worker's log line.
    if (cancelled.length > 0) {
      log.info(
        `cancelling running job(s) ${cancelled.join(', ')} in ${laneFamily}, since ${realmURL} is being removed`,
      );
    }

    let pendingJobs = (await q([
      `SELECT id FROM jobs WHERE`,
      ...laneFamilyPredicate(laneFamily),
      ` AND status = 'unfulfilled'`,
    ])) as { id: number }[];

    if (pendingJobs.length > 0) {
      let jobIdList: Expression[] = pendingJobs.map(({ id }) => [param(id)]);
      // separatedByCommas/addExplicitParens overload resolution picks the wider
      // CardExpression overload first, so we cast back to Expression for the
      // Querier (which only accepts Expression).
      await q([
        `DELETE FROM job_reservations WHERE job_id IN`,
        ...(addExplicitParens(separatedByCommas(jobIdList)) as Expression),
      ]);
    }

    await q([
      `DELETE FROM jobs WHERE`,
      ...laneFamilyPredicate(laneFamily),
      ` AND status = 'unfulfilled'`,
    ]);
  }
  await q([`DELETE FROM modules WHERE resolved_realm_url =`, param(realmURL)]);
  await q([`DELETE FROM definition_icons WHERE realm_url =`, param(realmURL)]);
  // A full reindex keeps these rows (see
  // `Realm#dropAllTranspiledModuleCacheEntries`), so without this a deleted
  // realm's compiled code would stay in the table.
  await q([
    `DELETE FROM module_transpile_cache WHERE realm_url =`,
    param(realmURL),
  ]);
  await q([
    `DELETE FROM boxel_index_pending WHERE realm_url =`,
    param(realmURL),
  ]);
  await q([`DELETE FROM boxel_index WHERE realm_url =`, param(realmURL)]);
  await q([
    `DELETE FROM prerendered_html_pending WHERE realm_url =`,
    param(realmURL),
  ]);
  await q([`DELETE FROM prerendered_html WHERE realm_url =`, param(realmURL)]);
  // A deleted realm never reindexes, so its interned stylesheets would
  // otherwise never be swept.
  await q([`DELETE FROM scoped_css WHERE realm_url =`, param(realmURL)]);
  await q([`DELETE FROM realm_meta WHERE realm_url =`, param(realmURL)]);
  await q([`DELETE FROM realm_generations WHERE realm_url =`, param(realmURL)]);
  await q([
    `DELETE FROM realm_type_generations WHERE realm_url =`,
    param(realmURL),
  ]);
  await q([
    `DELETE FROM realm_index_commits WHERE realm_url =`,
    param(realmURL),
  ]);
  await deleteRowHistory(q, realmURL);
  await q([
    `DELETE FROM shadow_definitions WHERE realm_url =`,
    param(realmURL),
  ]);
  await q([`DELETE FROM realm_file_meta WHERE realm_url =`, param(realmURL)]);
  await q([`DELETE FROM realm_metadata WHERE url =`, param(realmURL)]);
  // A deleted realm's shares serve no one, and kept, they would resume for a
  // realm later made at the same URL that grants their owner write. Their
  // notices go with them.
  await q([`DELETE FROM key_shares WHERE realm_url =`, param(realmURL)]);
  // Its bindings too, for the same reason: a realm later made at the same URL
  // starts with no operation approved. A share's bindings went with the share.
  await q([`DELETE FROM key_bindings WHERE realm_url =`, param(realmURL)]);
  // Its automation runs too: a run is found by its automation, trigger and
  // slot, so a realm later made at the same URL would otherwise find the
  // deleted realm's finished run where it means to start a new one.
  await q([`DELETE FROM automation_runs WHERE realm =`, param(realmId)]);
  // And its switched-on automations, so a realm later made at the same URL
  // starts with none on, paid for by no one.
  let removedAutomations = (await q([
    `DELETE FROM automations WHERE realm =`,
    param(realmId),
    `RETURNING automation_id`,
  ])) as { automation_id: string }[];
  // And their history of changes, which outlives an automation switched off
  // (see the `automation_changes` migration), so a realm later made at the
  // same URL doesn't chart the deleted realm's pauses and payers.
  if (removedAutomations.length > 0) {
    await q([
      `DELETE FROM automation_changes WHERE automation_id IN`,
      ...(addExplicitParens(
        separatedByCommas(
          removedAutomations.map(({ automation_id }) => [param(automation_id)]),
        ),
      ) as Expression),
    ]);
  }
  // And the record of the files its automations created, whose files went
  // with the realm.
  await q([`DELETE FROM automation_files WHERE realm_url =`, param(realmURL)]);
  await q([
    `DELETE FROM automation_storage_days WHERE realm =`,
    param(realmId),
  ]);
  // And the realm from every decided commit of a run in another realm that
  // hasn't written it yet, with the files those runs staged for it, so the
  // commit's other realms can land. A run that hasn't decided keeps its
  // files, and its commit check, which finds the realm gone, saves nothing.
  await forgetDeletedRealmCommits(q, realmURL);
  // And the realm from the snapshots of the automations in other realms whose
  // runs read it, so a realm later made at the same URL isn't read by an
  // automation whose payer agreed to reading this one.
  return await forgetDeletedReadRealm(q, realmId);
}
