// realm-historian's telemetry: one JSON object per log line on the
// `boxel:realm-history` channel, the same convention as `boxel:operations`
// and `boxel:capture-perf`. The whole line is one object with an explicit
// `channel` field and a `kind`, so Loki's `| json` parse reads it, and every
// count and duration is a flat top-level number a LogQL query can `unwrap`.
// The Realm History dashboard
// (`packages/observability/grafanactl/resources/dashboards/boxel-status/realm-history.json`)
// reads these; there is no scrape endpoint. Percentiles, rates and counters
// are taken over the lines: a counter is `count_over_time` of the lines that
// carry it, a gauge is the latest sample's value.
//
// The kinds:
//
// * `start`: one line when the task starts, so restarts can be counted.
// * `revision`: one line per revision a recorder commits, with its realm,
//   event range, operation IDs, what it records, how long the commit took,
//   the recording lag and the capture latency. The lost-write rate is the
//   `superseded` count, in paths; unattributed, gap, partial and size-only
//   revisions are counted from their fields.
// * `stalled`: a realm's recorder stalled.
// * `background`: a background job ended, other than by being skipped: its kind (`maintain`, `reconcile`,
//   `sweep`, ...), why it was due, how it ended, how long it ran, and how long
//   it had been due when it started.
// * `maintenance`: one maintenance pass's step durations and object counts,
//   which are also the repo's size sample.
// * `reconcile`: one reconcile pass's mismatches and what it recorded.
// * `sweep`: one walk of a realm directory, for a sweep, scan or snapshot.
// * `retention`: one run of the journal's retention.
// * `sample`: once a minute per task, the visibility horizon's age and the
//   journal backlog of the realms it records; `backlog`, alongside it, one
//   line per realm with unrecorded events; `due`, one line per background
//   kind that has been due on a realm for 5 minutes or more.

import { logger } from '@cardstack/runtime-common';

export const REALM_HISTORY_CHANNEL = 'boxel:realm-history';

export interface StartRecord {
  kind: 'start';
  holder: string;
  pid: number;
  shardCount: number;
  taskCount: number;
}

export interface RevisionRecord {
  kind: 'revision';
  realm: string;
  revision: string;
  // What the revision records: `changes` and `revert` record writes;
  // `unattributed` a write the journal missed or a capture's mismatch;
  // `gap` the difference after recording was turned back on;
  // `unattributed-external` a sweep's, and `initial-snapshot` and `deploy` a
  // scan's or a first snapshot's.
  subject: string;
  // The journal `seq` range it covers; absent for a revision no event made.
  seqFirst?: number;
  seqLast?: number;
  operationIds: string[];
  // The writes it groups.
  events: number;
  // Paths it changes, of those the size-only entries.
  paths: number;
  sizeOnly: number;
  // Paths whose writes it left out because a newer write replaced them
  // before capture (`Boxel-Superseded`), and the superseding revisions it
  // names (`Boxel-Includes-Superseded`).
  superseded: number;
  includesSuperseded: number;
  partial: boolean;
  // Building the trees and the commit, moving HEAD and the cursor.
  commitMs: number;
  // From the group's first write to the revision.
  lagMs?: number;
  // The longest of its events' captures: from the write's `occurred_at` to
  // its bytes being read from disk.
  captureMsMax?: number;
  closedBy?: string;
}

export interface StalledRecord {
  kind: 'stalled';
  realm: string;
  reason: string;
}

export interface BackgroundRecord {
  kind: 'background';
  job: string;
  realm: string;
  // Why the job was due: the realm was loaded, revisions were committed, its
  // interval passed, a job's own result asked again, or something asked.
  dueBy: DueReason;
  outcome: 'ran' | 'skipped' | 'unavailable' | 'failed';
  durationMs: number;
  // How long it had been due when it started.
  dueMs: number;
  error?: string;
}

export type DueReason = 'start' | 'commits' | 'every' | 'again' | 'requested';

export interface MaintenanceRecord {
  kind: 'maintenance';
  realm: string;
  trigger: string;
  outcome: 'done' | 'failed' | 'aborted';
  totalMs?: number;
  repackMs?: number;
  commitGraphMs?: number;
  pruneMs?: number;
  updateServerInfoMs?: number;
  pruned?: number;
  // Whether the repack put every pack into one.
  consolidated?: boolean;
  looseObjects?: number;
  looseBytes?: number;
  packs?: number;
  packBytes?: number;
  // Revisions HEAD reaches that the commit-graph didn't hold before the pass.
  revisionsPastCommitGraph?: number;
  error?: string;
}

export interface ReconcileRecord {
  kind: 'reconcile';
  realm: string;
  durationMs: number;
  mismatches: number;
  read: number;
  recorded: number;
  gap: boolean;
  outcome: 'recorded' | 'unchanged' | 'stale';
}

export interface SweepRecord {
  kind: 'sweep';
  realm: string;
  durationMs: number;
  files: number;
  bytesRead: number;
  // The paths that differ from the path state, before the ones later events
  // change are left out.
  differ: number;
}

export interface RetentionRecord {
  kind: 'retention';
  deleted: number;
  durationMs: number;
}

export interface SampleRecord {
  kind: 'sample';
  holder: string;
  realms: number;
  realmsWithBacklog: number;
  backlogEvents: number;
  // The age of the oldest unrecorded event of the task's realms.
  oldestUnrecordedMs: number;
  // How long the oldest transaction that holds back the visibility horizon
  // has been open; 0 when none does.
  horizonAgeMs: number;
}

export interface BacklogRecord {
  kind: 'backlog';
  realm: string;
  events: number;
  oldestUnrecordedMs: number;
}

export interface DueRecord {
  kind: 'due';
  realm: string;
  job: string;
  dueMs: number;
}

export type RealmHistoryRecord =
  | StartRecord
  | RevisionRecord
  | StalledRecord
  | BackgroundRecord
  | MaintenanceRecord
  | ReconcileRecord
  | SweepRecord
  | RetentionRecord
  | SampleRecord
  | BacklogRecord
  | DueRecord;

let sink: ((record: RealmHistoryRecord) => void) | undefined;

// Sends the records to `sink` instead of the log, for a test.
export function setRealmHistorySink(
  next: ((record: RealmHistoryRecord) => void) | undefined,
): void {
  sink = next;
}

let log: ReturnType<typeof logger> | undefined;
let failureLog: ReturnType<typeof logger> | undefined;

// Writes the record. A record never changes what it describes, so one that
// fails to write is logged and dropped.
export function emitRealmHistory(record: RealmHistoryRecord): void {
  try {
    if (sink) {
      sink(record);
      return;
    }
    (log ??= logger(REALM_HISTORY_CHANNEL)).info(
      JSON.stringify({ channel: REALM_HISTORY_CHANNEL, ...record }),
    );
  } catch (error) {
    (failureLog ??= logger('realm-historian')).warn(
      `could not write a ${record.kind} record on ${REALM_HISTORY_CHANNEL}: ${String(error)}`,
    );
  }
}

// Whole milliseconds since `started`, a `performance.now()` reading.
export function msSince(started: number): number {
  return Math.round(performance.now() - started);
}
