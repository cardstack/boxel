// Starts over the history of every realm recorded in git's SHA-1 object
// format, from before history repos were SHA-256 (ADR 034 §1.1, §1.7).
// realm-historian stalls such a realm with `is not a SHA-256 repo`, and the
// reader answers `history-unavailable` for it, so nothing the old repo holds
// can be read or added to.
//
//   node scripts/reset-sha1-history.ts --historyRoot=<dir> [--apply]
//
// A realm is reset when its repo is not SHA-256, or when its
// `realm_history_state.head` or any of its `realm_history_path_state` object
// ids is a 40-character SHA-1 id, or when an earlier run of this script
// stalled it and didn't finish. A `<realm id>.git` under the history root
// that no state row points to is reset too when it is not SHA-256, since
// enabling its realm later would stall on it. A realm whose repo is SHA-256
// but whose path state holds SHA-1 ids, as when its history was started over
// by hand without clearing those rows, is reset too, and loses the readable
// revisions of that SHA-256 repo: its next sweep would leave out every file
// whose hash matched a stale row. The dry run says so for each such realm.
//
// Without `--apply` the script lists those realms and changes nothing.
// `--apply` refuses to run while any realm-historian task holds a shard
// lease, since a recorder loading a realm while its rows are replaced can
// stall the fresh row. Stop the service first, run the script as a one-off
// task, then start the service again. With `--apply`, for each realm, it:
//
// 1. marks the realm stalled, so a recorder that loads it from now on leaves
//    its repo alone;
// 2. deletes the realm's repo directory;
// 3. deletes its `realm_history_state` and `realm_history_path_state` rows,
//    and creates a fresh state row with recording on when recording was on
//    and the realm is still registered.
//
// The revisions the old repo recorded are lost; the history repo backups
// still hold them, in a format realm-historian no longer reads. Start
// realm-historian again afterwards; it takes each realm's initial snapshot. The database comes from the `PG*` environment variables. The
// script exits 0 when every realm it found was reset (or, without
// `--apply`, listed), 1 when the history root is missing, a realm-historian
// task holds a lease under `--apply`, or a realm failed, and 2 on a usage
// error. A realm that failed stays stalled, and running the script again
// finds it.

import '../setup-logger.ts';
import { readdir, rm, stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { PgAdapter } from '@cardstack/postgres';
import { param } from '@cardstack/runtime-common';
import { isInOtherObjectFormat, repoPath } from '../src/repo-format.ts';

const STALLED_REASON = 'resetting its SHA-1 history repo';
const SHA1_ID = /^[0-9a-f]{40}$/;

function usage(message: string): never {
  console.error(message);
  console.error(
    'usage: node scripts/reset-sha1-history.ts --historyRoot=<dir> [--apply]',
  );
  process.exit(2);
}

let args;
try {
  ({ values: args } = parseArgs({
    options: {
      historyRoot: { type: 'string' },
      apply: { type: 'boolean', default: false },
    },
    strict: true,
  }));
} catch (error: unknown) {
  usage(error instanceof Error ? error.message : String(error));
}
let { historyRoot, apply } = args;
if (!historyRoot) {
  usage('expected --historyRoot');
}

// A history root that isn't there is a wrong path, not a history with no
// repos, and listing nothing for it would read as nothing to reset.
try {
  if (!(await stat(historyRoot)).isDirectory()) {
    throw new Error('not a directory');
  }
} catch (error: unknown) {
  console.error(`${historyRoot} is not a history root: ${String(error)}`);
  process.exit(1);
}

interface Target {
  realmId: string;
  // Undefined for a repo no state row points to.
  url?: string;
  registered: boolean;
  hasState: boolean;
  enabled: boolean;
  why: string;
}

function describe(target: Target): string {
  let name = target.url ? `${target.url} (${target.realmId})` : target.realmId;
  let recording = !target.hasState
    ? 'no state row'
    : !target.registered
      ? 'no longer registered'
      : target.enabled
        ? 'recording on'
        : 'recording off';
  return `${name}: ${target.why}; ${recording}`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

let db = new PgAdapter();
let failed = false;

// Whether a realm-historian task holds an unexpired shard lease, and so may
// be recording.
async function leaseHeld(): Promise<boolean> {
  let rows = await db.execute(
    `SELECT 1 FROM realm_historian_leases WHERE expires_at > now() LIMIT 1`,
  );
  return rows.length > 0;
}

try {
  let targets: Target[] = [];
  let withState = new Set<string>();
  for (let row of await db.execute(
    `SELECT state.realm_id, registry.url, state.enabled, state.head,
            state.status, state.stalled_reason,
            registry.id IS NOT NULL AS registered,
            EXISTS (
              SELECT 1 FROM realm_history_path_state path
              WHERE path.realm_id = state.realm_id
                AND length(path.object_id) = 40
            ) AS sha1_path_state
     FROM realm_history_state state
     LEFT JOIN realm_registry registry ON registry.id = state.realm_id
     ORDER BY registry.url, state.realm_id`,
  )) {
    let realmId = row.realm_id as string;
    withState.add(realmId);
    let gitDir = repoPath(historyRoot, realmId);
    let reasons: string[] = [];
    let otherFormat = await isInOtherObjectFormat(gitDir);
    if (otherFormat) {
      reasons.push('repo is not SHA-256');
    }
    let sha1Head = SHA1_ID.test((row.head as string | null) ?? '');
    if (sha1Head) {
      reasons.push('head is a SHA-1 id');
    }
    if (row.sha1_path_state) {
      reasons.push('path state holds SHA-1 ids');
      if (!otherFormat && !sha1Head && (await exists(gitDir))) {
        reasons.push(
          'its repo is SHA-256, and the revisions it holds will be lost',
        );
      }
    }
    if (row.status === 'stalled' && row.stalled_reason === STALLED_REASON) {
      reasons.push('an earlier reset did not finish');
    }
    if (reasons.length > 0) {
      targets.push({
        realmId,
        url: (row.url as string | null) ?? undefined,
        registered: Boolean(row.registered),
        hasState: true,
        enabled: Boolean(row.enabled),
        why: reasons.join(', '),
      });
    }
  }
  for (let entry of (await readdir(historyRoot)).sort()) {
    if (!entry.endsWith('.git')) {
      continue;
    }
    let realmId = entry.slice(0, -'.git'.length);
    if (
      !withState.has(realmId) &&
      (await isInOtherObjectFormat(repoPath(historyRoot, realmId)))
    ) {
      targets.push({
        realmId,
        registered: false,
        hasState: false,
        enabled: false,
        why: 'repo is not SHA-256',
      });
    }
  }

  if (targets.length === 0) {
    console.log(`no SHA-1 history under ${historyRoot}`);
  } else if (!apply) {
    console.log(
      `${targets.length} realm(s) have SHA-1 history; run again with --apply to reset them:`,
    );
    for (let target of targets) {
      console.log(`  ${describe(target)}`);
    }
  } else if (await leaseHeld()) {
    failed = true;
    console.error(
      `a realm-historian task holds a shard lease, so nothing was reset. ` +
        `Stop realm-historian and run again: a recorder loading a realm ` +
        `while its rows are replaced can stall the fresh row.`,
    );
  } else {
    // Stalled first, every realm in one statement, which marks the realms a
    // run that stops partway leaves behind, so the next run finds them.
    let stalling = targets
      .filter((target) => target.hasState)
      .map((target) => target.realmId);
    if (stalling.length > 0) {
      await db.execute(
        `UPDATE realm_history_state SET status = 'stalled', stalled_reason = $1
         WHERE realm_id = ANY($2::uuid[])`,
        { bind: [STALLED_REASON, stalling] },
      );
    }
    let reset = 0;
    for (let target of targets) {
      try {
        await rm(repoPath(historyRoot, target.realmId), {
          recursive: true,
          force: true,
        });
        if (target.hasState) {
          let enable = target.enabled && target.registered;
          await db.withTransaction(async (query) => {
            await query([
              'DELETE FROM realm_history_path_state WHERE realm_id =',
              param(target.realmId),
            ]);
            await query([
              'DELETE FROM realm_history_state WHERE realm_id =',
              param(target.realmId),
            ]);
            if (enable) {
              await query([
                'INSERT INTO realm_history_state (realm_id, enabled) VALUES (',
                param(target.realmId),
                ', true)',
              ]);
            }
          });
        }
        reset++;
        console.log(`reset ${describe(target)}`);
      } catch (error: unknown) {
        failed = true;
        console.error(
          `could not reset ${describe(target)}; it stays stalled with "${STALLED_REASON}": ${String(error)}`,
        );
      }
    }
    console.log(
      `reset ${reset} of ${targets.length} realm(s). Start realm-historian ` +
        `again; it takes each enabled realm's initial snapshot.`,
    );
  }
} catch (error: unknown) {
  failed = true;
  console.error('could not reset SHA-1 history', error);
} finally {
  await db.close();
}
process.exit(failed ? 1 : 0);
