// The run overlay (ADR 027 §1.2): the files an automation run has written,
// staged on the realm server instead of in the realm. A run's writes don't
// reach the realm until the run commits, and the run's own reads read
// through the overlay, so the run sees what it wrote and nobody else does.
//
// The overlay lives in Postgres (`run_overlay_files`), so every realm-server
// instance reads the same one, whichever instance a run's call lands on. A
// row is one staged file: the run, the attempt that staged it, the file's
// realm-local path and its bytes, inline. Binary content is stored inline
// like text: a run writes at most its `writes` cap of files, each within the
// realm's limit for its kind, so a run's overlay holds at most that many
// files of that size, and the overlay is gone when the run ends.
//
// A row can stage a removal instead (`removed`): it holds no bytes, the run's
// reads find nothing at its path, and the run's commit removes the file. A
// removal counts against the `writes` cap as a write does. Staging a write at
// a path the run removed replaces the removal, as staging a removal replaces
// a write.
//
// A run that may write another realm its card names (ADR 026 §1.6) stages
// those writes in the same overlay, each row naming the realm it is for
// (`granted_realm`, '' for the automation's own realm). Each realm reads and
// commits only its own rows, as one batch in that realm, but the `writes` cap
// and the byte bound count every row the attempt staged, in every realm. Each
// realm's commit is claimed apart (`automation_run_realm_commits`), the
// automation's own realm last.
//
// An overlay is per attempt. A retry that takes the run over starts from an
// empty overlay, so writes the replaced attempt staged never reach the
// newer attempt's commit, and the run row's start drops them. Every way a run
// ends (finished, canceled, abandoned) discards its overlay in the same
// statement that ends it (`automation-runs.ts`); a Preview that finishes
// complete copies its attempt's files out first, as the batch it shows.
// Deleting the run row deletes its overlay with it.
//
// The table is server-only and excluded from the SQLite schema dump.

import type { DBAdapter } from './db.ts';
import { param, query, type Querier } from './expression.ts';

// The realm route a run commits its overlay at: a `POST` carrying the
// worker's commit token for the run, with no body, to the automation's own
// realm or to another realm the run may write. The token the run's tab holds
// is refused here, so page code in the tab holds no token that commits
// (ADR 025 §1.4). Each commits the files the run staged for it. It answers the
// files it saved, or a refusal that says why nothing was saved.
export const RUN_COMMIT_PATH = '/_run-commit';

// The realm route the worker asks, with the same `POST` and token, whether the
// realm would commit the run's files now. It answers the files the realm
// would save, or the refusal the commit would give, and writes and claims
// nothing. A run that writes other realms asks every realm it commits in
// before any of them commits.
export const RUN_COMMIT_CHECK_PATH = '/_run-commit-check';

// The attempt of a run whose overlay is read or written, and the realm whose
// files are meant: the token's run and attempt, and `grantedRealm`, the URL
// another realm the run writes is served at, or '' for the automation's own
// realm.
export interface RunOverlayKey {
  runId: string;
  attempt: number;
  grantedRealm: string;
}

// The overlay key of the automation's own realm, for a run's attempt.
export function ownRealmOverlay(runId: string, attempt: number): RunOverlayKey {
  return { runId, attempt, grantedRealm: '' };
}

export type RunOverlayStageResult =
  // The file is staged. `created` is false when it replaced a file the
  // attempt had already staged at the same path.
  | { kind: 'staged'; created: boolean }
  // Staging another file would pass the run's `writes` cap.
  | { kind: 'over-cap'; cap: number }
  // The attempt's staged files would come to more than
  // `RUN_OVERLAY_MAX_BYTES`.
  | { kind: 'over-bytes'; limit: number }
  // The run isn't running, another attempt owns it, or its commit is claimed.
  | { kind: 'not-running' }
  // `path` and the staged `clash` would be a file and a directory at once,
  // which no realm can hold.
  | { kind: 'path-clash'; path: string; clash: string };

// What the attempt staged at one path: a file's bytes, or the file's
// removal.
export type RunOverlayEntry =
  | { kind: 'file'; content: Uint8Array<ArrayBuffer> }
  | { kind: 'removed' };

// One path to stage, as `stageRunOverlayFiles` takes it: the file's new
// bytes, or `removed` to stage the file's removal.
export type RunOverlayChange =
  | { path: string; content: Uint8Array; removed?: undefined }
  | { path: string; removed: true; content?: undefined };

// One staged path, as the overlay holds it. A staged removal has `removed`
// set and empty `content`.
export interface RunOverlayFile {
  path: string;
  content: Uint8Array<ArrayBuffer>;
  removed: boolean;
  // The MD5 of the content, as Postgres computes it, or `removed` for a
  // staged removal, which a commit's claim compares to the files it read.
  md5: string;
}

// The hash a commit's claim compares a staged path by. A removal and an empty
// file hold the same bytes, so a removal hashes apart from any content.
const STAGED_HASH = "CASE WHEN removed THEN 'removed' ELSE md5(content) END";

// The most bytes an attempt's overlay holds, all its staged files together.
// The overlay is stored inline and its commit reads every staged file into
// memory at once, so this bound is one the server can hold, whatever a run's
// `writes` cap and the realm's per-file limits allow.
export const RUN_OVERLAY_MAX_BYTES = 100 * 1024 * 1024;

// Stages `content` at `path` in the attempt's overlay. The run's row is
// locked for the check, so two calls racing to stage the run's last file
// under its cap can't both win, and the call is refused once the run has
// stopped running or another attempt owns it. Rewriting a path the attempt
// already staged replaces it and doesn't count against the cap again: the cap
// counts files written, not writes made. The overlay's bytes, with this file
// in place of any the attempt staged at its path, stay within `maxBytes`.
export async function stageRunOverlayFile(
  dbAdapter: DBAdapter,
  key: RunOverlayKey,
  path: string,
  content: Uint8Array,
  writesCap: number,
  maxBytes = RUN_OVERLAY_MAX_BYTES,
): Promise<RunOverlayStageResult> {
  let result = await stageRunOverlayFiles(
    dbAdapter,
    key,
    [{ path, content }],
    writesCap,
    maxBytes,
  );
  return result.kind === 'staged'
    ? { kind: 'staged', created: result.created.length > 0 }
    : result;
}

export type RunOverlayStageFilesResult =
  // Every file is staged. `created` names the paths the attempt had not
  // staged before.
  | { kind: 'staged'; created: string[] }
  | Exclude<RunOverlayStageResult, { kind: 'staged' }>;

// Stages every one of `files` in the attempt's overlay for the key's realm,
// or none of them: one transaction holds the run's row lock for the checks
// and every insert. The checks are `stageRunOverlayFile`'s, applied to the
// overlay as these files leave it: the paths it holds in every realm, these
// included, stay within `writesCap`, and their bytes within `maxBytes`. A
// change with `removed` set stages the file's removal, which holds no bytes.
// A path named twice stages its last change. A path clashes only with a path
// staged for the same realm, a removal included.
export async function stageRunOverlayFiles(
  dbAdapter: DBAdapter,
  key: RunOverlayKey,
  files: RunOverlayChange[],
  writesCap: number,
  maxBytes = RUN_OVERLAY_MAX_BYTES,
): Promise<RunOverlayStageFilesResult> {
  // A removal maps to undefined: it stages no bytes.
  let byPath = new Map<string, Uint8Array | undefined>(
    files.map(({ path, content, removed }) => [
      path,
      removed ? undefined : content,
    ]),
  );
  return await dbAdapter.withTransaction(async (txQuery) => {
    let [run] = await txQuery([
      'SELECT state, attempt, commit_started_at FROM automation_runs WHERE id =',
      param(key.runId),
      'FOR UPDATE',
    ]);
    // A run whose commit is claimed has its files read for the batch; a file
    // staged after that would be acknowledged and never land.
    if (
      !run ||
      run.state !== 'running' ||
      Number(run.attempt) !== key.attempt ||
      run.commit_started_at != null
    ) {
      return { kind: 'not-running' } as const;
    }
    let allRows = (await txQuery([
      'SELECT granted_realm, path, size FROM run_overlay_files WHERE run_id =',
      param(key.runId),
      'AND attempt =',
      param(key.attempt),
    ])) as { granted_realm: string; path: string; size: number | string }[];
    let rows = allRows.filter(
      (row) => String(row.granted_realm) === key.grantedRealm,
    );
    let stagedBefore = new Set(rows.map((row) => String(row.path)));
    // Checked under the run's row lock, so two requests racing to stage a
    // path and a path under it can't both pass.
    let all = new Set([...stagedBefore, ...byPath.keys()]);
    for (let path of byPath.keys()) {
      let clash = [...all].find(
        (other) => other.startsWith(`${path}/`) || path.startsWith(`${other}/`),
      );
      if (clash) {
        return { kind: 'path-clash', path, clash } as const;
      }
    }
    let created = [...byPath.keys()].filter((path) => !stagedBefore.has(path));
    if (created.length > 0 && allRows.length + created.length > writesCap) {
      return { kind: 'over-cap', cap: writesCap } as const;
    }
    let bytes = allRows
      .filter(
        (row) =>
          String(row.granted_realm) !== key.grantedRealm ||
          !byPath.has(String(row.path)),
      )
      .reduce((sum, row) => sum + Number(row.size), 0);
    for (let content of byPath.values()) {
      bytes += content?.byteLength ?? 0;
    }
    if (bytes > maxBytes) {
      return { kind: 'over-bytes', limit: maxBytes } as const;
    }
    for (let [path, content] of byPath) {
      await txQuery([
        'INSERT INTO run_overlay_files (run_id, attempt, granted_realm, path, content, size, removed) VALUES (',
        param(key.runId),
        ',',
        param(key.attempt),
        ',',
        param(key.grantedRealm),
        ',',
        param(path),
        ', decode(',
        param(toBase64(content ?? new Uint8Array())),
        ", 'base64'),",
        param(content?.byteLength ?? 0),
        ',',
        param(content === undefined),
        ') ON CONFLICT (run_id, attempt, granted_realm, path) DO UPDATE SET content = EXCLUDED.content, size = EXCLUDED.size, removed = EXCLUDED.removed, updated_at = now()',
      ]);
    }
    return { kind: 'staged', created } as const;
  });
}

// What the attempt staged at `path` for the key's realm: the file's bytes,
// its removal, or undefined when it staged nothing there. A removal means the
// run reads nothing at `path`, whatever the realm holds there.
export async function readRunOverlayFile(
  dbAdapter: DBAdapter,
  key: RunOverlayKey,
  path: string,
): Promise<RunOverlayEntry | undefined> {
  let [row] = await query(dbAdapter, [
    "SELECT encode(content, 'base64') AS content, removed FROM run_overlay_files WHERE run_id =",
    param(key.runId),
    'AND attempt =',
    param(key.attempt),
    'AND granted_realm =',
    param(key.grantedRealm),
    'AND path =',
    param(path),
  ]);
  if (!row) {
    return undefined;
  }
  return row.removed === true
    ? { kind: 'removed' }
    : { kind: 'file', content: fromBase64(String(row.content)) };
}

// The realm-local paths the attempt staged a file at for the key's realm
// under the directory `dir` (a realm-local path with no leading or trailing
// slash; '' for the realm root), at any depth, in path order. A path it
// staged a removal at isn't among them (see `runOverlayRemovedPathsUnder`).
export async function runOverlayPathsUnder(
  dbAdapter: DBAdapter,
  key: RunOverlayKey,
  dir: string,
): Promise<string[]> {
  return await stagedPathsUnder(dbAdapter, key, dir, false);
}

// The realm-local paths the attempt staged a removal at for the key's realm
// under the directory `dir`, as `runOverlayPathsUnder` reads `dir`.
export async function runOverlayRemovedPathsUnder(
  dbAdapter: DBAdapter,
  key: RunOverlayKey,
  dir: string,
): Promise<string[]> {
  return await stagedPathsUnder(dbAdapter, key, dir, true);
}

async function stagedPathsUnder(
  dbAdapter: DBAdapter,
  key: RunOverlayKey,
  dir: string,
  removed: boolean,
): Promise<string[]> {
  let rows = await query(dbAdapter, [
    'SELECT path FROM run_overlay_files WHERE run_id =',
    param(key.runId),
    'AND attempt =',
    param(key.attempt),
    'AND granted_realm =',
    param(key.grantedRealm),
    removed ? 'AND removed' : 'AND NOT removed',
    ...(dir ? ['AND starts_with(path,', param(`${dir}/`), ')'] : []),
    'ORDER BY path',
  ]);
  return rows.map((row) => String(row.path));
}

// Every path the attempt staged for the key's realm, a file or a removal, in
// path order.
export async function runOverlayFiles(
  dbAdapter: DBAdapter,
  key: RunOverlayKey,
): Promise<RunOverlayFile[]> {
  let rows = await query(dbAdapter, [
    `SELECT path, encode(content, 'base64') AS content, removed, ${STAGED_HASH} AS md5 FROM run_overlay_files WHERE run_id =`,
    param(key.runId),
    'AND attempt =',
    param(key.attempt),
    'AND granted_realm =',
    param(key.grantedRealm),
    'ORDER BY path',
  ]);
  return rows.map((row) => ({
    path: String(row.path),
    content: fromBase64(String(row.content)),
    removed: row.removed === true,
    md5: String(row.md5),
  }));
}

export type RunOverlayCommitClaim =
  // The realm's commit is claimed, and the overlay holds exactly the files
  // read for it. `decided` is set for a realm of a commit decided for every
  // realm together (`decideRunCommit`), whose claim stays when its batch
  // doesn't land.
  | { kind: 'claimed'; decided: boolean }
  // The overlay changed since the files were read. Nothing is claimed.
  | { kind: 'overlay-changed' }
  // Another request is writing this realm's batch of a decided commit.
  | { kind: 'applying' }
  // Another realm the run writes, asked to commit with no commit decided
  // for every realm together.
  | { kind: 'not-decided' }
  // Another realm's batch hasn't landed: one that claimed and didn't land,
  // which stops every later realm, or, for the automation's own realm, which
  // commits last, any other realm the attempt staged files for. Nothing is
  // claimed.
  | { kind: 'earlier-commit-unfinished'; realms: string[] }
  // The run isn't running under this attempt, or this realm's commit was
  // claimed before. `committed` says whether that earlier claim's batch
  // landed.
  | { kind: 'refused'; committed: boolean; claimedByThisAttempt: boolean };

// The number of files the attempt staged, in every realm. The run's `writes`
// cap holds them all together.
export async function countRunOverlayFiles(
  dbAdapter: DBAdapter,
  key: Pick<RunOverlayKey, 'runId' | 'attempt'>,
): Promise<number> {
  let [row] = await query(dbAdapter, [
    'SELECT COUNT(*) AS files FROM run_overlay_files WHERE run_id =',
    param(key.runId),
    'AND attempt =',
    param(key.attempt),
  ]);
  return Number(row?.files ?? 0);
}

// Claims the commit of one realm's files (a row in
// `automation_run_realm_commits` for `realmURL`, the URL the realm is served
// at), only while the run is running, owned by `key.attempt`, hasn't
// committed, and the realm has never claimed its commit before; only while
// every realm that claimed before it has landed, and, for the automation's
// own realm, every other realm the attempt staged files for; and only when
// the attempt's overlay still holds exactly `files` for the key's realm,
// compared by path and staged hash (a removal's apart from any content). The first realm to claim also claims the run's commit
// (`commit_started_at`), which stops the run staging anything else and stops
// a retry taking the run over. The run's row is locked for the checks and
// the claim, so the files read are the files the batch sends.
export async function claimRunOverlayCommit(
  dbAdapter: DBAdapter,
  key: RunOverlayKey,
  realmURL: string,
  files: { path: string; md5: string }[],
): Promise<RunOverlayCommitClaim> {
  return await dbAdapter.withTransaction(async (txQuery) => {
    let [run] = await txQuery([
      'SELECT state, attempt, commit_started_at, committed_at FROM automation_runs WHERE id =',
      param(key.runId),
      'FOR UPDATE',
    ]);
    // A realm of a commit decided for every realm together writes its batch
    // whenever it is asked to, by the run's own attempt or by a later pass
    // that finishes the commit, until the batch has landed. Only one request
    // writes it at a time (`applying_at`), and the overlay can't change once
    // the commit is decided, since staging refuses a run whose commit is
    // claimed.
    let [decided] = await txQuery([
      'SELECT attempt, committed_at, applying_at FROM automation_run_realm_commits WHERE run_id =',
      param(key.runId),
      'AND realm_url =',
      param(realmURL),
      'AND decided_at IS NOT NULL',
    ]);
    if (decided) {
      if (
        !run ||
        run.committed_at != null ||
        decided.committed_at != null ||
        !['running', 'error'].includes(String(run.state)) ||
        Number(decided.attempt) !== key.attempt
      ) {
        return {
          kind: 'refused',
          committed: decided.committed_at != null,
          claimedByThisAttempt: true,
        } as const;
      }
      // The automation's own realm lands last (ADR 026 §1.6), whoever asks.
      if (key.grantedRealm === '') {
        let waiting = await txQuery([
          'SELECT realm_url FROM automation_run_realm_commits WHERE run_id =',
          param(key.runId),
          'AND realm_url <>',
          param(realmURL),
          'AND committed_at IS NULL ORDER BY realm_url',
        ]);
        if (waiting.length > 0) {
          return {
            kind: 'earlier-commit-unfinished',
            realms: waiting.map((row) => String(row.realm_url)),
          } as const;
        }
      }
      let [taken] = await txQuery([
        'UPDATE automation_run_realm_commits SET applying_at = now() WHERE run_id =',
        param(key.runId),
        'AND realm_url =',
        param(realmURL),
        "AND (applying_at IS NULL OR applying_at < now() - interval '10 minutes') RETURNING run_id",
      ]);
      return taken
        ? ({ kind: 'claimed', decided: true } as const)
        : ({ kind: 'applying' } as const);
    }
    // Another realm a run writes commits only as part of a commit decided
    // for every realm together, never on its own.
    if (key.grantedRealm !== '') {
      return { kind: 'not-decided' } as const;
    }
    if (
      !run ||
      run.state !== 'running' ||
      Number(run.attempt) !== key.attempt ||
      run.committed_at != null
    ) {
      return {
        kind: 'refused',
        committed: run?.committed_at != null,
        claimedByThisAttempt:
          run?.commit_started_at != null &&
          Number(run?.attempt) === key.attempt,
      } as const;
    }
    let claims = (await txQuery([
      'SELECT realm_url, committed_at FROM automation_run_realm_commits WHERE run_id =',
      param(key.runId),
    ])) as { realm_url: string; committed_at: string | null }[];
    let mine = claims.find((claim) => String(claim.realm_url) === realmURL);
    // A run whose commit was claimed with no realm's claim recorded was
    // claimed whole, and may have landed in part.
    if (mine || (run.commit_started_at != null && claims.length === 0)) {
      return {
        kind: 'refused',
        committed: mine?.committed_at != null,
        claimedByThisAttempt: true,
      } as const;
    }
    let unfinished = claims
      .filter((claim) => claim.committed_at == null)
      .map((claim) => String(claim.realm_url));
    if (key.grantedRealm === '') {
      // Read under the run's row lock, which staging takes too, so no other
      // realm's write can land in the overlay between this read and the
      // claim.
      let landed = new Set(
        claims
          .filter((claim) => claim.committed_at != null)
          .map((claim) => String(claim.realm_url)),
      );
      let staged = await txQuery([
        "SELECT DISTINCT granted_realm FROM run_overlay_files WHERE granted_realm <> '' AND run_id =",
        param(key.runId),
        'AND attempt =',
        param(key.attempt),
        'ORDER BY granted_realm',
      ]);
      for (let row of staged) {
        let realm = String(row.granted_realm);
        if (!landed.has(realm) && !unfinished.includes(realm)) {
          unfinished.push(realm);
        }
      }
    }
    if (unfinished.length > 0) {
      return {
        kind: 'earlier-commit-unfinished',
        realms: unfinished,
      } as const;
    }
    let rows = await txQuery([
      `SELECT path, ${STAGED_HASH} AS md5 FROM run_overlay_files WHERE run_id =`,
      param(key.runId),
      'AND attempt =',
      param(key.attempt),
      'AND granted_realm =',
      param(key.grantedRealm),
    ]);
    // Compared as maps of path to hash, so no ordering (the database's
    // collation or the script's) can make one set of files read as two.
    let now = new Map(rows.map((r) => [String(r.path), String(r.md5)]));
    let unchanged =
      now.size === files.length &&
      files.every(({ path, md5 }) => now.get(path) === md5);
    if (!unchanged) {
      return { kind: 'overlay-changed' } as const;
    }
    await txQuery([
      'INSERT INTO automation_run_realm_commits (run_id, realm_url) VALUES (',
      param(key.runId),
      ',',
      param(realmURL),
      ')',
    ]);
    await txQuery([
      'UPDATE automation_runs SET commit_started_at = COALESCE(commit_started_at, now()) WHERE id =',
      param(key.runId),
    ]);
    return { kind: 'claimed', decided: false } as const;
  });
}

// The other realms the attempt staged files for: the URL each is served at.
export async function stagedRunOverlayRealms(
  dbAdapter: DBAdapter,
  key: Pick<RunOverlayKey, 'runId' | 'attempt'>,
): Promise<string[]> {
  let rows = await query(dbAdapter, [
    "SELECT DISTINCT granted_realm FROM run_overlay_files WHERE granted_realm <> '' AND run_id =",
    param(key.runId),
    'AND attempt =',
    param(key.attempt),
  ]);
  return rows.map((row) => String(row.granted_realm));
}

// Records that the batch of the realm served at `realmURL` landed. Answers
// whether every realm the run's commit claimed has landed now.
export async function recordRunRealmCommitted(
  dbAdapter: DBAdapter,
  runId: string,
  realmURL: string,
): Promise<{ allLanded: boolean }> {
  await query(dbAdapter, [
    'UPDATE automation_run_realm_commits SET committed_at = COALESCE(committed_at, now()), applying_at = NULL WHERE run_id =',
    param(runId),
    'AND realm_url =',
    param(realmURL),
  ]);
  let [pending] = await query(dbAdapter, [
    'SELECT 1 FROM automation_run_realm_commits WHERE run_id =',
    param(runId),
    'AND committed_at IS NULL LIMIT 1',
  ]);
  return { allLanded: !pending };
}

// Records that a decided realm's batch was tried and didn't land, whatever
// refused it, so reconcile passes back off the run for a while.
export async function recordRunRealmTried(
  dbAdapter: DBAdapter,
  runId: string,
  realmURL: string,
): Promise<void> {
  await query(dbAdapter, [
    'UPDATE automation_run_realm_commits SET last_tried_at = now() WHERE run_id =',
    param(runId),
    'AND realm_url =',
    param(realmURL),
    'AND committed_at IS NULL',
  ]);
}

// Lets go of a decided realm's batch that a request was writing and that
// didn't land, so the next request writes it again.
export async function releaseRunRealmApplying(
  dbAdapter: DBAdapter,
  runId: string,
  realmURL: string,
): Promise<void> {
  await query(dbAdapter, [
    'UPDATE automation_run_realm_commits SET applying_at = NULL, last_tried_at = now() WHERE run_id =',
    param(runId),
    'AND realm_url =',
    param(realmURL),
    'AND committed_at IS NULL',
  ]);
}

// Decides a run's commit for every realm in `realmURLs` together, in one
// transaction (ADR 026 §1.6): only while the run is running under this
// attempt and its commit was never claimed. From here on the commit is never
// undone: each realm writes its batch from the overlay, which the decision
// keeps, until every batch has landed, retried by the attempt and by later
// passes (`pendingDecidedRunCommits`). True when this call decided it.
export async function decideRunCommit(
  dbAdapter: DBAdapter,
  key: Pick<RunOverlayKey, 'runId' | 'attempt'>,
  realmURLs: string[],
): Promise<'decided' | 'not-running' | 'overlay-changed'> {
  return await dbAdapter.withTransaction(async (txQuery) => {
    let [run] = await txQuery([
      'SELECT state, attempt, commit_started_at FROM automation_runs WHERE id =',
      param(key.runId),
      'FOR UPDATE',
    ]);
    if (
      !run ||
      run.state !== 'running' ||
      Number(run.attempt) !== key.attempt ||
      run.commit_started_at != null
    ) {
      return 'not-running';
    }
    // Read under the run's row lock, which staging takes too: a write that
    // landed in a realm after the caller read which realms to commit would
    // otherwise get no decided row, and be discarded.
    let staged = await txQuery([
      "SELECT DISTINCT granted_realm FROM run_overlay_files WHERE granted_realm <> '' AND run_id =",
      param(key.runId),
      'AND attempt =',
      param(key.attempt),
    ]);
    if (staged.some((row) => !realmURLs.includes(String(row.granted_realm)))) {
      return 'overlay-changed';
    }
    for (let realmURL of realmURLs) {
      await txQuery([
        'INSERT INTO automation_run_realm_commits (run_id, realm_url, attempt, decided_at) VALUES (',
        param(key.runId),
        ',',
        param(realmURL),
        ',',
        param(key.attempt),
        ', now())',
      ]);
    }
    await txQuery([
      'UPDATE automation_runs SET commit_started_at = now() WHERE id =',
      param(key.runId),
    ]);
    return 'decided';
  });
}

// A decided commit with a realm whose batch hasn't landed: the run, the
// attempt whose overlay holds the files, and the realms still to write.
export interface PendingRunCommit {
  runId: string;
  attempt: number;
  realmURLs: string[];
}

// The decided commits whose realms haven't all landed, each with every realm
// it still has to write, chosen by run so a run's realms are never split.
// Without `automationId` or `runId` these are the commits a reconcile pass
// finishes: of runs that ended, or whose commit was decided more than
// `olderThanSeconds` ago, so a pass doesn't race the attempt still writing
// them, and with a realm that hasn't failed to land in the last
// `backoffSeconds`, so a realm that keeps refusing doesn't hold every pass.
// With `automationId`, every such commit of that automation's runs, which
// its next attempt finishes before running its script; with `runId`, that
// run's.
export async function pendingDecidedRunCommits(
  dbAdapter: DBAdapter,
  {
    olderThanSeconds = 0,
    backoffSeconds = 0,
    limit,
    automationId,
    runId,
  }: {
    olderThanSeconds?: number;
    backoffSeconds?: number;
    limit: number;
    automationId?: string;
    runId?: string;
  },
): Promise<PendingRunCommit[]> {
  let runs = await query(dbAdapter, [
    'SELECT c.run_id, MIN(c.decided_at) AS decided FROM automation_run_realm_commits c JOIN automation_runs r ON r.id = c.run_id',
    "WHERE c.decided_at IS NOT NULL AND c.committed_at IS NULL AND r.committed_at IS NULL AND r.state IN ('running', 'error')",
    ...(automationId ? ['AND r.automation_id =', param(automationId)] : []),
    ...(runId ? ['AND r.id =', param(runId)] : []),
    ...(automationId || runId
      ? []
      : [
          "AND (r.state = 'error' OR c.decided_at < now() - make_interval(secs =>",
          param(olderThanSeconds),
          '))',
        ]),
    'GROUP BY c.run_id',
    // A run whose realms any pass tried and failed to land lately is left
    // alone for a while, whichever realm failed.
    ...(automationId || runId
      ? []
      : [
          'HAVING bool_and(c.last_tried_at IS NULL OR c.last_tried_at < now() - make_interval(secs =>',
          param(backoffSeconds),
          '))',
        ]),
    'ORDER BY decided, c.run_id LIMIT',
    param(limit),
  ]);
  let commits: PendingRunCommit[] = [];
  for (let { run_id } of runs) {
    let rows = await query(dbAdapter, [
      'SELECT attempt, realm_url FROM automation_run_realm_commits WHERE run_id =',
      param(String(run_id)),
      'AND decided_at IS NOT NULL AND committed_at IS NULL ORDER BY realm_url',
    ]);
    if (rows.length > 0) {
      commits.push({
        runId: String(run_id),
        attempt: Number(rows[0].attempt),
        realmURLs: rows.map((row) => String(row.realm_url)),
      });
    }
  }
  return commits;
}

// Takes a deleted realm out of every decided commit that hasn't written it,
// in the transaction that deletes the realm, or when writing a decided batch
// finds the realm gone: its decided row and the files those runs staged for
// it go, so the commit's other realms can land (ADR 026 §1.6). A run that
// hasn't decided keeps its files; its commit check finds the realm gone and
// saves nothing anywhere. Returns the runs whose commits it changed.
export async function forgetDeletedRealmCommits(
  querier: Querier,
  realmURL: string,
): Promise<string[]> {
  let rows = await querier([
    'DELETE FROM automation_run_realm_commits WHERE realm_url =',
    param(realmURL),
    'AND committed_at IS NULL AND decided_at IS NOT NULL RETURNING run_id',
  ]);
  let runIds = rows.map((row) => String(row.run_id));
  // Only the decided runs' files: a run that hasn't decided keeps what it
  // staged for the realm, so its commit check, which finds the realm gone,
  // ends it with nothing saved anywhere.
  for (let runId of runIds) {
    await querier([
      'DELETE FROM run_overlay_files WHERE granted_realm =',
      param(realmURL),
      'AND run_id =',
      param(runId),
    ]);
  }
  return runIds;
}

// Whether the run has a decided commit whose realms haven't all landed, so
// its overlay must be kept for the realms still to write.
export async function hasPendingDecidedCommit(
  querier: Querier,
  runId: string,
): Promise<boolean> {
  let [row] = await querier([
    'SELECT 1 FROM automation_run_realm_commits WHERE run_id =',
    param(runId),
    'AND decided_at IS NOT NULL AND committed_at IS NULL LIMIT 1',
  ]);
  return Boolean(row);
}

// Whether the batch of the realm served at `realmURL` landed for the run.
export async function runRealmCommitted(
  dbAdapter: DBAdapter,
  runId: string,
  realmURL: string,
): Promise<boolean> {
  let [row] = await query(dbAdapter, [
    'SELECT committed_at FROM automation_run_realm_commits WHERE run_id =',
    param(runId),
    'AND realm_url =',
    param(realmURL),
  ]);
  return row?.committed_at != null;
}

// Releases a realm's commit claim whose batch is known to have written
// nothing: the batch refused an entry before writing any file. The realm can
// then claim again, and a retry doesn't read the claim as an interrupted
// commit. The run's own claim goes too when no other realm claimed. A claim
// whose batch landed, or may have landed in part, is never released.
export async function releaseRunOverlayCommitClaim(
  dbAdapter: DBAdapter,
  key: RunOverlayKey,
  realmURL: string,
): Promise<void> {
  await dbAdapter.withTransaction(async (txQuery) => {
    let [run] = await txQuery([
      'SELECT state, attempt, committed_at FROM automation_runs WHERE id =',
      param(key.runId),
      'FOR UPDATE',
    ]);
    if (
      !run ||
      run.state !== 'running' ||
      Number(run.attempt) !== key.attempt ||
      run.committed_at != null
    ) {
      return;
    }
    await txQuery([
      'DELETE FROM automation_run_realm_commits WHERE run_id =',
      param(key.runId),
      'AND realm_url =',
      param(realmURL),
      'AND committed_at IS NULL AND decided_at IS NULL',
    ]);
    await txQuery([
      'UPDATE automation_runs SET commit_started_at = NULL WHERE id =',
      param(key.runId),
      'AND NOT EXISTS (SELECT 1 FROM automation_run_realm_commits WHERE run_id =',
      param(key.runId),
      ')',
    ]);
  });
}

// Discards every file any attempt of the run staged. Returns how many were
// discarded.
export async function discardRunOverlay(
  dbAdapter: DBAdapter,
  runId: string,
): Promise<number> {
  let rows = await query(dbAdapter, [
    'DELETE FROM run_overlay_files WHERE run_id =',
    param(runId),
    'RETURNING path',
  ]);
  return rows.length;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

// The bytes of a `bytea` column read with Postgres's `encode(…, 'base64')`.
export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  // Postgres's base64 encoding breaks lines every 76 characters.
  let binary = atob(text.replace(/\s/g, ''));
  let bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
