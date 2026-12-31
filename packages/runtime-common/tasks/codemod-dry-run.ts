import type * as JSONTypes from 'json-typescript';
import { findLast } from 'lodash-es';

import type { ConvertedFile } from '../codemod/convert-realm.ts';
import { mayBeConverted } from '../codemod-notices.ts';
import type { FieldReport, RealmReport } from '../codemod/realm-report.ts';
import { computeContentHash } from '../content-hash.ts';
import {
  fetchRealmOwnerUserId,
  getMatrixUsername,
  hasExecutableExtension,
  jobIdentity,
  param,
  query,
  RealmPaths,
  rri,
  type DBAdapter,
} from '../index.ts';
import { codemodVersion } from '../indexer-version.ts';
import {
  enqueueCodemodDryRuns,
  type CodemodDryRunArgs,
} from '../jobs/codemod-dry-run.ts';
import { PUT_BACKS_NOT_RECORDED } from '../jobs/codemod-batch.ts';
import { limiter } from '../limiter.ts';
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
  // Null when nothing was stored: the realm no longer exists, or a run that
  // read it later stored its outcome first.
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
    let readAt = Date.now();
    let outcome = await dryRunRealm(realmURL, taskArgs, () => {
      throwIfJobReleased(jobInfo?.reservationId);
      heartbeatJob(jobInfo?.reservationId);
    });
    // A run that was cancelled or timed out during its last read stores
    // nothing: a newer run may have stored its report already.
    throwIfJobReleased(jobInfo?.reservationId);
    let translatorVersion = codemodVersion();
    let state =
      outcome &&
      (await storeDryRun(dbAdapter, realmURL, {
        ...outcome,
        readAt,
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
        dryRunMs: Date.now() - readAt,
      });
    } else {
      log.info(
        `${jobIdentity(jobInfo)} no codemod dry run stored: ${realmURL} no longer exists, or was read again since`,
      );
    }
    reportStatus(jobInfo, 'finish');
    return { realmURL, state: state ?? null };
  };

interface Outcome {
  skipReason: CodemodSkipReason | null;
  report: RealmReport | null;
  // The paths of the files whose owner put back what the codemod converted.
  reverted: string[];
}

interface ChangedFile {
  path: string;
  from: string;
  to: string;
  // Set while what the file holds comes from before this commit, because
  // somebody put it back.
  putBack?: true;
  // The last write to the file, after this commit and before the codemod's next
  // one to it, that left what a commit changed the file from or to. `seq` is the
  // write's place in the change journal.
  lastWrite?: { contentHash: string; seq: number };
}

// One commit the codemod made to a realm: an entry of the realm's `applied`.
export interface AppliedCodemod {
  // The correlation id of the commit's revision.
  id: string;
  // In epoch milliseconds.
  at: number;
  jobId: number | null;
  translatorVersion: string;
  // The revision the commit was recorded as, and the one before it, which is
  // what `boxel realm revert` takes to undo the commit. realm-historian records
  // a commit after the fact, so both are null at first.
  revision: string | null;
  previousRevision: string | null;
  // The files it changed, with the content hashes it changed them from and to.
  files: ChangedFile[];
  // The fields it converted. `module` is a path.
  fields: {
    module: string;
    definition: string;
    field: string;
    differsWhenEmpty: FieldReport['differsWhenEmpty'];
  }[];
  // Set on a commit that only added helpers, for the fields of this other realm.
  forRealm?: string;
  // Set when an operator waived the notice period and it wasn't over.
  noticeWaived?: true;
}

// Reads the realm and runs the codemod over it. Undefined when the realm
// doesn't exist.
export async function dryRunRealm(
  realmURL: string,
  taskArgs: TaskArgs,
  beforeEach: () => void,
): Promise<Outcome | undefined> {
  let realm = await openCodemodRealm(realmURL, taskArgs, beforeEach);
  if (!realm) {
    return undefined;
  }
  if (typeof realm === 'string') {
    return { skipReason: realm, report: null, reverted: [] };
  }
  let reverted = await realm.recordPutBacks();
  let { report } = await realm.convert({ leave: new Set(reverted) });
  return { skipReason: null, report, reverted };
}

// What the realm's row says was applied to it, and which files were reverted.
export async function codemodHistory(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<{ applied: AppliedCodemod[]; reverted: string[] }> {
  let [row] = (await query(dbAdapter, [
    'SELECT applied, reverted FROM realm_codemods WHERE realm_url =',
    param(realmURL),
  ])) as unknown as { applied: AppliedCodemod[]; reverted: string[] }[];
  return row ?? { applied: [], reverted: [] };
}

// Records which of the codemod's commits to a realm somebody has undone, or
// brought back, file by file, and answers every file the codemod leaves alone
// for it, by path. A commit that converts one of them again hides from the
// journal what was written before it, so this has to come before that commit.
//
// A file can be put back without a write the journal has, such as while its
// realm's history was turned off. `read` holds files as they were read, when
// the realm had `commits` entries in `applied`, each with the `seq` of the last
// write the journal had for it by then.
export async function recordPutBacks(
  dbAdapter: DBAdapter,
  realmURL: string,
  read: {
    files: { path: string; contentHash: string; seq: number }[];
    commits: number;
  } = { files: [], commits: 0 },
): Promise<string[]> {
  return await dbAdapter.withTransaction(async (txQuery) => {
    // No commit is recorded while the row is locked.
    let [row] = (await txQuery([
      `SELECT applied, applying->'entry' AS applying, reverted
         FROM realm_codemods WHERE realm_url =`,
      param(realmURL),
      'FOR UPDATE',
    ])) as unknown as {
      applied: AppliedCodemod[];
      applying: AppliedCodemod | null;
      reverted: string[];
    }[];
    if (!row) {
      return [];
    }
    let { applied, applying } = row;
    let journaled = (await txQuery([
      `SELECT path, content_hash, seq FROM (${PUT_BACKS_NOT_RECORDED}) AS found
        WHERE realm_url =`,
      param(realmURL),
    ])) as { path: string; content_hash: string; seq: number | string }[];
    let changesTo = (path: string) =>
      applied.flatMap(({ files }) =>
        files.filter((file) => file.path === path),
      );
    let written = new Set<string>();
    for (let { path, content_hash, seq } of journaled) {
      changesTo(path).at(-1)!.lastWrite = {
        contentHash: content_hash,
        seq: Number(seq),
      };
      written.add(path);
    }
    // What the codemod wrote to these since they were read may not be in
    // `applied` yet.
    let changedSince = new Set(
      [...applied.slice(read.commits), ...(applying ? [applying] : [])]
        .flatMap(({ files }) => files)
        .map(({ path }) => path),
    );
    for (let { path, contentHash, seq } of read.files) {
      let changes = changesTo(path);
      let last = changes.at(-1);
      if (
        !last ||
        changedSince.has(path) ||
        contentHash === (last.lastWrite?.contentHash ?? last.to) ||
        !changes.some(({ from, to }) => [from, to].includes(contentHash))
      ) {
        continue;
      }
      let recorded = last.lastWrite?.seq ?? 0;
      if (written.has(path) && recorded > seq) {
        continue;
      }
      last.lastWrite = { contentHash, seq: Math.max(recorded, seq) };
      written.add(path);
    }
    if (written.size === 0) {
      return row.reverted;
    }
    let reverted = new Set(row.reverted);
    for (let path of written) {
      let changes = changesTo(path);
      let standing = standingChanges(changes);
      for (let change of changes) {
        if (standing.has(change)) {
          delete change.putBack;
        } else {
          change.putBack = true;
        }
      }
      if (standing.has(changes.at(-1)!)) {
        reverted.delete(path);
      } else {
        reverted.add(path);
      }
    }
    let paths = [...reverted].sort();
    await txQuery([
      'UPDATE realm_codemods SET applied =',
      param(JSON.stringify(applied)),
      '::jsonb, reverted =',
      param(JSON.stringify(paths)),
      '::jsonb WHERE realm_url =',
      param(realmURL),
    ]);
    return paths;
  });
}

// The codemod's changes to a file that what it holds now comes from. `changes`
// has all of them, oldest first. Each builds on the change the file came from
// at the time, which isn't the one before it when somebody had put that back.
function standingChanges(changes: ChangedFile[]): Set<ChangedFile> {
  let builtOn = new Map<ChangedFile, ChangedFile | undefined>();
  let current: ChangedFile | undefined;
  changes.forEach((change, index) => {
    builtOn.set(change, current);
    current = change;
    let written = change.lastWrite?.contentHash;
    if (written === undefined) {
      return;
    }
    let match = findLast(changes.slice(0, index + 1), ({ from, to }) =>
      [from, to].includes(written),
    );
    // Content one commit wrote and a later one converted counts as written: the
    // codemod can itself bring a file back to what it once was, by removing a
    // comment it no longer has a reason for.
    if (match) {
      current = match.to === written ? match : builtOn.get(match);
    }
  });
  let standing = new Set<ChangedFile>();
  for (let change = current; change; change = builtOn.get(change)) {
    standing.add(change);
  }
  return standing;
}

// A realm the codemod can run over, read as the realm's owner.
export interface CodemodRealm {
  // Runs the codemod over the realm's files as they are now. `leave` names, by
  // path, files that are read and never changed. `canWriteRealm` answers for
  // another realm's URL.
  convert(opts: {
    leave: Set<string>;
    canWriteRealm?: (realmURL: string) => boolean;
  }): Promise<{ files: FileToWrite[]; report: RealmReport }>;
  // The content hash of a module as it is now, or undefined when it's gone. It
  // is one of this realm's unless another's URL is given.
  hashOf(path: string, inRealm?: string): Promise<string | undefined>;
  // Records the files that are back at the content a commit converted them from,
  // or have been since, whatever they hold now, unless what the commit wrote was
  // restored after that. Answers every file the codemod leaves alone for that,
  // by path.
  recordPutBacks(): Promise<string[]>;
  // The URL of the realm a module in a report belongs to, and its path there.
  locate(module: string, realm: string): { realmURL: string; path: string };
}

// A file as it was read.
export interface FileRead {
  realmURL: string;
  path: string;
  contentHash: string;
}

export interface FileToWrite {
  realmURL: string;
  path: string;
  content: string;
  baseContentHash: string;
  // The other files it was converted from, of any realm but the repo-backed
  // ones, whose files change only in a deploy.
  reliesOn: FileRead[];
}

// Undefined when the realm doesn't exist, or why the codemod doesn't run over
// it.
export async function openCodemodRealm(
  realmURL: string,
  taskArgs: TaskArgs,
  // Called ahead of each read. It throws to end the run.
  beforeEach: () => void,
): Promise<CodemodRealm | CodemodSkipReason | undefined> {
  let {
    dbAdapter,
    matrixServerName,
    virtualNetwork,
    getAuthedFetch,
    getReader,
  } = taskArgs;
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
    return 'repo-backed';
  }
  if (realm.archived) {
    return 'archived';
  }
  let fetchedOwner = await fetchRealmOwnerUserId(
    dbAdapter,
    realmURL,
    matrixServerName,
  );
  // A worker names the user it reads as by localpart, which would name another
  // account for an owner on another homeserver.
  if (!fetchedOwner || !isUserOfMatrixServer(fetchedOwner, matrixServerName)) {
    return 'no-local-owner';
  }
  let owner = fetchedOwner;

  let reader = getReader(
    await getAuthedFetch({
      realmURL,
      realmUsername: getMatrixUsername(owner),
    }),
    realmURL,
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
  let modules = new RealmModules(taskArgs, {
    maxCachedIRs: MAX_CACHED_IRS,
  });
  let limit = limiter(MAX_CONCURRENT_READS);
  let paths = new RealmPaths(new URL(realmURL));
  // The URL of each realm a module was read from, by the realm's identifier.
  let realmURLs = new Map([
    [virtualNetwork.unresolveURL(realmURL) as string, realmURL],
  ]);
  let read = (identifier: string) =>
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
      if (typeof found === 'string') {
        return found;
      }
      let foundIn = virtualNetwork.unresolveURL(found.realmURL);
      realmURLs.set(foundIn, found.realmURL);
      return {
        moduleURL: virtualNetwork.unresolveURL(found.url),
        realm: foundIn,
        source: found.source,
      };
    });
  let locate = (module: string, realm: string) => {
    let holder = realmURLs.get(realm)!;
    return {
      realmURL: holder,
      path: new RealmPaths(new URL(holder)).local(virtualNetwork.toURL(module)),
    };
  };
  let hashOf = async (path: string, inRealm = realmURL) => {
    let url = new RealmPaths(new URL(inRealm)).fileURL(path).href;
    let found = await read(virtualNetwork.unresolveURL(url));
    // An import finds a module without its extension, so a file that is gone
    // can have another found in its place.
    return typeof found === 'string' ||
      locate(found.moduleURL, found.realm).path !== path
      ? undefined
      : computeContentHash(found.source);
  };
  return {
    locate,
    hashOf,
    async recordPutBacks() {
      let { applied } = await codemodHistory(dbAdapter, realmURL);
      let changed = [
        ...new Set(applied.flatMap(({ files }) => files.map((f) => f.path))),
      ];
      // Before the files are read, so that a write made meanwhile counts as
      // later than what was read.
      let journaled = (await query(dbAdapter, [
        `SELECT p.path, MAX(p.seq) AS seq FROM realm_change_event_paths p
           JOIN realm_registry r ON r.id = p.realm_id
          WHERE p.path IN (SELECT jsonb_array_elements_text(`,
        param(JSON.stringify(changed)),
        '::jsonb)) AND r.url =',
        param(realmURL),
        'GROUP BY p.path',
      ])) as { path: string; seq: number | string }[];
      let seqs = new Map(journaled.map(({ path, seq }) => [path, Number(seq)]));
      let files = await Promise.all(
        changed.map(async (path) => {
          let contentHash = await hashOf(path);
          return contentHash === undefined
            ? []
            : [{ path, contentHash, seq: seqs.get(path) ?? 0 }];
        }),
      );
      return await recordPutBacks(dbAdapter, realmURL, {
        files: files.flat(),
        commits: applied.length,
      });
    },
    async convert({ leave, canWriteRealm }) {
      let urls = Object.keys(
        await reader.mtimes({ throwOnFailure: true }),
      ).filter(
        (url) =>
          hasExecutableExtension(url) && !leave.has(paths.local(new URL(url))),
      );
      let { files, report } = await convertRealm({
        realm: virtualNetwork.unresolveURL(realmURL),
        modules: urls.map((url) => virtualNetwork.unresolveURL(url)),
        lookupModule: read,
        ...(canWriteRealm
          ? {
              canWriteRealm: (realm) => canWriteRealm(realmURLs.get(realm)!),
            }
          : {}),
      });
      let hashes = new Map(
        report.files.map(({ module, contentHash }) => [module, contentHash]),
      );
      let edited = new Set(
        (
          (await query(dbAdapter, [
            `SELECT url FROM realm_registry
              WHERE kind <> 'bootstrap' AND url IN
                (SELECT jsonb_array_elements_text(`,
            param(JSON.stringify([...realmURLs.values()])),
            '::jsonb))',
          ])) as { url: string }[]
        ).map(({ url }) => url),
      );
      return {
        report,
        files: neededFirst(files, report).map(
          ({ moduleURL, realm, source, reliesOn }) => ({
            ...locate(moduleURL, realm),
            content: source,
            baseContentHash: hashes.get(moduleURL)!,
            reliesOn: reliesOn
              .filter(({ realm }) => edited.has(realmURLs.get(realm)!))
              .map(({ moduleURL, realm, contentHash }) => ({
                ...locate(moduleURL, realm),
                contentHash,
              })),
          }),
        ),
      };
    },
  };
}

// The files, each after the ones it needs, so that when only the first of them
// are written those still load. Files that need each other keep their order.
function neededFirst(
  files: ConvertedFile[],
  report: RealmReport,
): ConvertedFile[] {
  let needs = new Map(report.files.map(({ module, needs }) => [module, needs]));
  let byURL = new Map(files.map((file) => [file.moduleURL, file]));
  let ordered = new Set<ConvertedFile>();
  let visiting = new Set<string>();
  let visit = (url: string) => {
    let file = byURL.get(url);
    if (!file || visiting.has(url)) {
      return;
    }
    visiting.add(url);
    needs.get(url)?.forEach(visit);
    ordered.add(file);
  };
  files.forEach(({ moduleURL }) => visit(moduleURL));
  return [...ordered];
}

function stateOf(
  { skipReason, report, reverted }: Outcome,
  hasApplied: boolean,
): CodemodState {
  if (skipReason || !report) {
    return 'skipped';
  }
  if (report.files.some(({ changed }) => changed)) {
    return 'reported';
  }
  let isAnythingLeft =
    reverted.length > 0 ||
    report.definitions.length > 0 ||
    report.outsideDefinitions.length > 0 ||
    report.skipped.length > 0;
  if (hasApplied) {
    return isAnythingLeft ? 'partly-converted' : 'converted';
  }
  return isAnythingLeft ? 'reported' : 'nothing-to-do';
}

// Replaces what the realm's row says of its last dry run, and leaves what it
// says was applied and put back. Answers the realm's state, or undefined when
// nothing was stored: the realm was deleted meanwhile, which leaves nothing to
// store it on, or the row holds a later reading of the realm, such as one made
// after a commit. The lock on the realm's registry row waits for a deletion in
// progress, which would otherwise fail the insert's foreign key.
//
// A run that finds nothing to convert ends the realm's notice period, so that
// code written later isn't converted on the strength of a notice about other
// code. A converted realm keeps the time of its notice: it gets no second one.
// So does one whose commit has yet to be recorded.
export async function storeDryRun(
  dbAdapter: DBAdapter,
  realmURL: string,
  {
    readAt,
    translatorVersion,
    jobId,
    ...outcome
  }: Outcome & {
    // When the run began to read the realm, in epoch milliseconds.
    readAt: number;
    translatorVersion: string;
    jobId: number | null;
  },
): Promise<CodemodState | undefined> {
  let { applied } = await codemodHistory(dbAdapter, realmURL);
  let state = stateOf(
    outcome,
    applied.some(({ forRealm }) => !forRealm),
  );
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
    param(readAt),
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
    `::boolean AND realm_codemods.applying IS NULL AND NOT EXISTS (
         SELECT FROM jsonb_array_elements(realm_codemods.applied) AS entry
          WHERE entry->>'forRealm' IS NULL)
         THEN NULL ELSE realm_codemods.notice_released_at END
       WHERE realm_codemods.dry_run_at <= EXCLUDED.dry_run_at
     RETURNING realm_url`,
  ]);
  return stored.length > 0 ? state : undefined;
}
