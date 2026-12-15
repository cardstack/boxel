import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PostgresChangeJournal, type PgAdapter } from '@cardstack/postgres';
import { param, query, type RealmHistory } from '@cardstack/runtime-common';
import { Historian } from '#realm-historian/src/historian';
import { Heartbeat } from '#realm-historian/src/health';
import { DEFAULT_GROUPING_LIMITS } from '#realm-historian/src/grouper';
import { GitRealmHistoryReader } from '#realm-historian/src/reader';

// A test realm that records its history, as a deployed one does: its writes
// append to the change journal, realm-historian runs in-process against the
// test database and commits them to a git repo, and the realm server reads
// that repo back through the history operations.

export interface RecordingHistory {
  // Hand to `startTestRealmServer` as the realm's `history`.
  history: RealmHistory;
  // Registers the realm with recording on. Call once the server is up.
  register(opts: {
    db: PgAdapter;
    realmURL: string;
    realmsRoot: string;
    diskId: string;
  }): Promise<void>;
  start(): void;
  stop(): Promise<void>;
  // Waits until every write the journal holds is recorded.
  recorded(timeoutMs?: number): Promise<void>;
  cleanup(): Promise<void>;
}

export function recordingHistory(): RecordingHistory {
  let historyRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'boxel-cli-history-'),
  );
  let historian: Historian | undefined;
  let db: PgAdapter | undefined;
  let realmsRoot: string | undefined;
  let realmId: string | undefined;

  async function seqs(): Promise<{ cursor: number; last: number }> {
    let [state] = await query(db!, [
      'SELECT cursor_seq FROM realm_history_state WHERE realm_id =',
      param(realmId!),
      '::uuid',
    ]);
    let [events] = await query(db!, [
      'SELECT max(seq) AS seq FROM realm_change_events WHERE realm_id =',
      param(realmId!),
      '::uuid',
    ]);
    return {
      cursor: Number(state?.cursor_seq ?? 0),
      last: Number(events?.seq ?? 0),
    };
  }

  return {
    history: {
      journal: new PostgresChangeJournal(),
      reader: new GitRealmHistoryReader({ historyRoot }),
    },
    async register(opts) {
      db = opts.db;
      realmsRoot = opts.realmsRoot;
      await query(db, [
        'INSERT INTO realm_registry (url, kind, disk_id, owner_username, pinned) VALUES (',
        param(opts.realmURL),
        ", 'source',",
        param(opts.diskId),
        ", 'cli-test', false) ON CONFLICT (url) DO UPDATE SET disk_id = EXCLUDED.disk_id",
      ]);
      let [row] = await query(db, [
        'SELECT id::text AS id FROM realm_registry WHERE url =',
        param(opts.realmURL),
      ]);
      realmId = row.id as string;
      await query(db, [
        'INSERT INTO realm_history_state (realm_id, enabled) VALUES (',
        param(realmId),
        '::uuid, true) ON CONFLICT (realm_id) DO UPDATE SET enabled = true',
      ]);
    },
    start() {
      historian = new Historian({
        db: db!,
        historyRoot,
        realmsRoot: realmsRoot!,
        heartbeat: new Heartbeat(),
        pollMs: 50,
        lease: {
          shardCount: 1,
          taskCount: 1,
          renewMs: 200,
          expiryMs: 5000,
          holder: 'boxel-cli-history-test',
        },
        recording: {
          limits: {
            ...DEFAULT_GROUPING_LIMITS,
            quietPeriodMs: 50,
            maxAgeMs: 200,
            pushTimeoutMs: 2_000,
          },
          clockGraceMs: 0,
        },
      });
      historian.run().catch(() => {});
    },
    async stop() {
      await historian?.stop();
      historian = undefined;
    },
    async recorded(timeoutMs = 20_000) {
      let deadline = Date.now() + timeoutMs;
      for (;;) {
        let { cursor, last } = await seqs();
        if (cursor >= last) {
          return;
        }
        if (Date.now() > deadline) {
          throw new Error(
            `realm-historian recorded through ${cursor} of ${last} journal entries in ${timeoutMs}ms`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    async cleanup() {
      await historian?.stop();
      historian = undefined;
      fs.rmSync(historyRoot, { recursive: true, force: true });
    },
  };
}
