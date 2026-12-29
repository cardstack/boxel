// Points a stalled realm's history state at its repo as the repo is now,
// after the repo has been restored from a backup, so recording carries on
// from the restored HEAD.
//
//   node scripts/restore.ts <realm url> --historyRoot=<dir>
//
// A restored repo is older than the realm's `realm_history_state`, which
// still names the HEAD and cursor of the lost repo, and realm-historian loads
// HEAD from that row. In one transaction the script:
//
// - sets `head` to the repo's `refs/heads/main`;
// - moves the cursor back to the furthest journal event the repo's revisions
//   cover, as their `Boxel-Journal-Seq` trailers name it, or to the start of
//   the journal once retention has deleted that event, so the events after
//   it are recorded again;
// - rebuilds `realm_history_path_state` from HEAD's tree;
// - sets `gap_pending`, so the realm's next reconcile pass records, as a gap,
//   whatever the journal no longer holds: the events retention deleted after
//   the cursor had passed them, before the repo was lost;
// - asks for a sweep, which records the edits that bypassed the realm server
//   and that the lost repo's sweeps had recorded;
// - sets `status` back to `ok`;
// - notifies the journal's channel with `restore:` and the realm's id.
//
// Only a stalled realm is restored: its recorder writes nothing to the repo
// and leaves the row alone, so nothing races the script, and no task holds
// the lease for the update. The task that holds the realm's shard takes the
// notification, replaces the realm's recorder and reads the realm's events
// again from the new cursor before it records any of them. A task that
// misses the notification does the same once it loads the realms, or before
// it starts a recorder for the realm (`historian.ts`).
//
// The database comes from the `PG*` environment variables. The script exits
// 0 once the row is restored, 1 when the realm is refused, the repo can't be
// read or the database fails, and 2 on a usage error.

import '../setup-logger.ts';
import { parseArgs } from 'node:util';
import { PgAdapter } from '@cardstack/postgres';
import { param, REALM_CHANGE_EVENTS_CHANNEL } from '@cardstack/runtime-common';
import { HeadTree, pathStateAt, type PathState } from '../src/head-tree.ts';
import {
  isInOtherObjectFormat,
  parseJournalSeq,
  readMain,
  readRevisions,
  repoPath,
} from '../src/repo-format.ts';

// Path state reads every file of HEAD, one git process each, so a realm of
// tens of thousands of files takes minutes on EFS.
const TIMEOUT_MS = 60 * 60_000;
// How many files between progress lines while path state is read, so a
// session that closes when idle, as ECS Exec's does, stays open.
const PROGRESS_EVERY = 1000;

function usage(message: string): never {
  console.error(message);
  console.error(
    'usage: node scripts/restore.ts <realm url> --historyRoot=<dir>',
  );
  process.exit(2);
}

let parsed: ReturnType<typeof parse>;
function parse() {
  return parseArgs({
    options: { historyRoot: { type: 'string' } },
    allowPositionals: true,
    strict: true,
  });
}
try {
  parsed = parse();
} catch (error) {
  usage(String(error));
}
let [realmArg, ...extra] = parsed.positionals;
let historyRoot = parsed.values.historyRoot;
if (!realmArg || extra.length > 0) {
  usage('expected one realm URL');
}
if (!historyRoot) {
  usage('expected --historyRoot');
}
let realmURL: string;
try {
  realmURL = new URL(realmArg).href;
} catch {
  usage(`${realmArg} is not a URL`);
}
if (!realmURL.endsWith('/')) {
  realmURL += '/';
}

setTimeout(() => {
  console.error(`gave up after ${TIMEOUT_MS} ms`);
  process.exit(1);
}, TIMEOUT_MS).unref();

class Refused extends Error {}

let db = new PgAdapter();
let failed = false;

try {
  let [realm] = await db.execute(
    `SELECT registry.id, state.status, state.head,
            state.cursor_xid::text AS cursor_xid,
            state.cursor_seq::text AS cursor_seq
     FROM realm_registry registry
     LEFT JOIN realm_history_state state ON state.realm_id = registry.id
     WHERE registry.url = $1`,
    { bind: [realmURL] },
  );
  if (!realm) {
    throw new Refused(`no realm is registered at ${realmURL}`);
  }
  let realmId = realm.id as string;
  if (realm.status == null) {
    throw new Refused(`${realmURL} (${realmId}) records no history`);
  }
  if (realm.status !== 'stalled') {
    throw new Refused(
      `${realmURL} (${realmId}) isn't stalled, so its recorder may still ` +
        `be writing. Set its realm_history_state.status to 'stalled' and ` +
        `restart realm-historian before restoring its repo.`,
    );
  }

  let gitDir = repoPath(historyRoot, realmId);
  if (await isInOtherObjectFormat(gitDir)) {
    throw new Refused(
      `${gitDir} is a SHA-1 repo, which realm-historian no longer writes to. ` +
        `Restore a recovery point taken after the realm's history was ` +
        `started over as SHA-256.`,
    );
  }
  let head = await readMain(gitDir);
  if (!head) {
    throw new Refused(`${gitDir} has no refs/heads/main`);
  }

  // Reading every file of HEAD proves its tree is whole.
  let tree = await HeadTree.load(gitDir, head);
  let pathStates: PathState[] = [];
  for (let [path, entry] of tree.files) {
    pathStates.push(await pathStateAt(gitDir, tree, path, entry));
    if (pathStates.length % PROGRESS_EVERY === 0) {
      console.log(
        `read ${pathStates.length} of ${tree.files.size} file(s) of HEAD`,
      );
    }
  }

  let lastSeqs = new Set<number>();
  for (let revision of await readRevisions(gitDir, [head])) {
    for (let value of revision.trailers.journalSeq ?? []) {
      let range = parseJournalSeq(value);
      if (range) {
        lastSeqs.add(range.last);
      }
    }
  }
  let maxSeq = lastSeqs.size > 0 ? Math.max(...lastSeqs) : -1;
  // As in the recorder's HEAD check: the furthest, in journal order, of the
  // events that end the revisions' ranges. Overlapping writes commit out of
  // `seq` order, so an event with a lower `seq` than one the repo covers can
  // still come after it and be unrecorded; only an exact match is safe. Once
  // retention has deleted all of those, the cursor goes to the start, and
  // every event the journal holds is recorded again: retention deletes in
  // `seq` order, and only events the cursor had passed, so any event of the
  // realm left in the journal is one the repo doesn't cover.
  let cursor = { xid: '0', seq: 0 };
  if (maxSeq >= 0) {
    let [furthest] = await db.execute(
      `SELECT xid::text AS xid, seq::text AS seq FROM realm_change_events
       WHERE realm_id = $1 AND seq = ANY($2::bigint[])
       ORDER BY realm_change_events.xid DESC, realm_change_events.seq DESC
       LIMIT 1`,
      { bind: [realmId, [...lastSeqs].map(String)] },
    );
    if (furthest) {
      cursor = { xid: furthest.xid as string, seq: Number(furthest.seq) };
    }
  }

  let replay = 0;
  await db.withTransaction(async (query) => {
    let [state] = await query([
      'SELECT status FROM realm_history_state WHERE realm_id =',
      param(realmId),
      'FOR UPDATE',
    ]);
    if (state?.status !== 'stalled') {
      throw new Refused(`${realmURL} stopped being stalled; nothing restored`);
    }
    await query([
      'DELETE FROM realm_history_path_state WHERE realm_id =',
      param(realmId),
    ]);
    if (pathStates.length > 0) {
      await query([
        'INSERT INTO realm_history_path_state',
        '(realm_id, path, content_hash, size, object_id) SELECT',
        param(realmId),
        '::uuid, state.path, state.content_hash, state.size, state.object_id',
        'FROM jsonb_to_recordset(',
        param(
          JSON.stringify(
            pathStates.map((state) => ({
              path: state.path,
              content_hash: state.contentHash,
              size: state.size,
              object_id: state.objectId,
            })),
          ),
        ),
        '::jsonb) AS state(path text, content_hash text, size bigint, object_id text)',
      ]);
    }
    await query([
      'UPDATE realm_history_state SET head =',
      param(head),
      ', cursor_xid =',
      param(cursor.xid),
      '::xid8, cursor_seq =',
      param(cursor.seq),
      ', gap_pending = true, sweep_requested_at = now(),',
      "status = 'ok', stalled_reason = NULL",
      'WHERE realm_id =',
      param(realmId),
    ]);
    // Sent when the transaction commits.
    await query([
      'SELECT pg_notify(',
      param(REALM_CHANGE_EVENTS_CHANNEL),
      ',',
      param(`restore:${realmId}`),
      ')',
    ]);
    let [count] = await query([
      'SELECT count(*)::int AS events FROM realm_change_events WHERE realm_id =',
      param(realmId),
      'AND (xid, seq) > (',
      param(cursor.xid),
      '::xid8,',
      param(cursor.seq),
      '::bigint)',
    ]);
    replay = Number(count.events);
  });

  console.log(
    [
      `restored ${realmURL} (${realmId}) to its repo at ${gitDir}`,
      `  head:   ${realm.head ?? 'none'} -> ${head}`,
      `  cursor: ${realm.cursor_xid}:${realm.cursor_seq} -> ${cursor.xid}:${cursor.seq}` +
        (maxSeq >= 0 ? ` (the revisions cover up to seq ${maxSeq})` : ''),
      `  path state: ${pathStates.length} file(s)`,
      `  events to record again: ${replay}`,
      `  status: stalled -> ok, gap_pending set, sweep requested`,
      `The realm-historian task that holds the realm's shard resumes ` +
        `recording it from the new cursor.`,
    ].join('\n'),
  );
} catch (error: unknown) {
  failed = true;
  if (error instanceof Refused) {
    console.error(error.message);
  } else {
    console.error(`could not restore ${realmURL}`, error);
  }
} finally {
  await db.close();
}
process.exit(failed ? 1 : 0);
