// Counts the file system traffic each automation run causes, which the person
// the run acts as is charged for once a day (ADR 072).
//
// Files sit on a network file system that meters every operation, and one that
// moves few bytes is metered at a minimum: a lookup, a listing or a rename as
// 4 KiB, a read or a write of a file's contents as 32 KiB. So what a run costs
// follows how many operations it makes more than how large its files are, and
// this counts operations, each at what the file system meters it as.
//
// `countFilesFor` names the run that work is for, and every operation the work
// goes on to start is counted for that run, however many calls away. An
// operation no run caused, such as a person's request, is counted for none.
//
// It counts what this process asks for. The kernel answers some lookups from
// its own cache, and makes requests of its own, such as closing a file and
// reading ahead, so a run's count is near what the file system meters for it
// and not equal to it.

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  logger,
  param,
  query,
  type DBAdapter,
} from '@cardstack/runtime-common';
import { MANUAL_RUN_TRIGGER } from '@cardstack/runtime-common/automation-declaration';
import { BYTES_PER_GB } from '@cardstack/runtime-common/metered-charges';
import { exactMeteredCredits } from './metered-charge.ts';
import { currentPricing, type Pricing } from './pricing.ts';

const log = logger('realm-server:file-traffic');

const KIB = 1024;
const METADATA_MINIMUM_BYTES = 4 * KIB;
const DATA_MINIMUM_BYTES = 32 * KIB;

export type TrafficDirection = 'read' | 'written';

interface Traffic {
  read: number;
  written: number;
}

const runs = new AsyncLocalStorage<string | undefined>();

// The traffic counted and not yet recorded, by `<UTC day> <run id>`.
let unrecorded = new Map<string, Traffic>();

export function countFilesFor<T>(runId: string | undefined, work: () => T): T {
  return runs.run(runId, work);
}

// The run operations started now are counted for. A stream keeps it from when
// it was created, since whoever reads the stream drives its operations.
export function runCounted(): string | undefined {
  return runs.getStore();
}

// Counts an operation on names or attributes, moving `bytes` of them.
export function countMetadata(
  direction: TrafficDirection,
  { bytes = 0, run = runCounted() }: { bytes?: number; run?: string } = {},
): void {
  count(direction, bytes, METADATA_MINIMUM_BYTES, run);
}

// Counts a read or a write of `bytes` of a file's contents.
export function countData(
  direction: TrafficDirection,
  bytes: number,
  run: string | undefined = runCounted(),
): void {
  count(direction, bytes, DATA_MINIMUM_BYTES, run);
}

function count(
  direction: TrafficDirection,
  bytes: number,
  minimum: number,
  run: string | undefined,
) {
  if (!run) {
    return;
  }
  add(`${new Date().toISOString().slice(0, 10)} ${run}`, {
    read: 0,
    written: 0,
    [direction]: Math.max(minimum, Math.ceil(bytes / KIB) * KIB),
  });
}

function add(key: string, { read, written }: Traffic) {
  let traffic = unrecorded.get(key);
  if (traffic) {
    traffic.read += read;
    traffic.written += written;
  } else {
    unrecorded.set(key, { read, written });
  }
}

// Adds what was counted since the last call to the day's row for each run's
// automation and the person the run acts as, who is charged for the run: the
// automation's payer for its own runs, and whoever clicked for a Preview or a
// Run now (`by_hand`). `credits` is what the traffic costs at `pricing`, which
// the credit caps and the person's balance count until it is charged.
export async function recordFileTraffic(
  dbAdapter: DBAdapter,
  pricing: Pricing | undefined = currentPricing(),
): Promise<void> {
  let counted = unrecorded;
  unrecorded = new Map();
  for (let [key, traffic] of counted) {
    let [day, runId] = key.split(' ');
    let credits = pricing
      ? exactMeteredCredits(
          {
            file_read_gb: traffic.read / BYTES_PER_GB,
            file_written_gb: traffic.written / BYTES_PER_GB,
          },
          pricing,
        )
      : 0;
    try {
      await query(dbAdapter, [
        `INSERT INTO automation_file_traffic_days AS t
           (automation_id, day, payer, by_hand, realm, read_bytes,
            written_bytes, credits)
         SELECT r.automation_id,`,
        param(day),
        '::date, r.acts_as, r.trigger =',
        param(MANUAL_RUN_TRIGGER),
        ', r.realm,',
        param(traffic.read),
        '::bigint,',
        param(traffic.written),
        '::bigint,',
        param(credits),
        '::numeric FROM automation_runs r WHERE r.id =',
        param(runId),
        `ON CONFLICT (automation_id, day, payer, by_hand) DO UPDATE SET
           read_bytes = t.read_bytes + EXCLUDED.read_bytes,
           written_bytes = t.written_bytes + EXCLUDED.written_bytes,
           credits = t.credits + EXCLUDED.credits`,
      ]);
    } catch (error: unknown) {
      // Counted again with the next.
      add(key, traffic);
      log.warn(`could not record the file traffic of run ${runId}`, error);
    }
  }
}

const RECORD_INTERVAL_MS = 10_000;

// Records what this process counts every few seconds, so a credit cap sees a
// run's traffic soon after it happens. Returns what stops it and records the
// rest.
export function startRecordingFileTraffic(
  dbAdapter: DBAdapter,
): () => Promise<void> {
  let recording = Promise.resolve();
  let record = () => {
    recording = recording.then(() => recordFileTraffic(dbAdapter));
    return recording;
  };
  let timer = setInterval(() => void record(), RECORD_INTERVAL_MS);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await record();
  };
}
