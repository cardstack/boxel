// A run's journal (ADR 030 §1.6): what an automation run's passes asked the
// platform and what each call was answered, so a later pass answers those
// calls from here, without sending them again, and its script picks up where
// the last pass stopped. The tab keeps the journal while a pass runs
// (`run-journal.ts` in the host's realm runner) and hands it to the realm
// server with the batch that ends the pass; the realm server keeps it in
// `automation_run_journals` while the run waits, with what the next pass
// needs to start the script as the first pass did, and hands it to the next
// pass's tab with the batch's answers. A run's journal is dropped with its
// overlay, once the run ends (`automation-runs.ts`).

import type { AutomationJobInput } from './automation-run-command.ts';
import type { DBAdapter } from './db.ts';
import { param, query, type Querier } from './expression.ts';
import type { PgPrimitive } from './index.ts';

export interface RunJournalEntry {
  // The realm call's method, such as `fs.readText` or `resolve`.
  method: string;
  // The call's arguments as JSON, as the script's sandbox sent them.
  args: string;
  // What the call was answered with: the JSON text the script got, or the
  // message of the error it got. Neither, for a request a batch is still
  // answering.
  value?: string;
  error?: string;
  // For a `resolve` request sent in a batch: its id within the batch.
  customId?: string;
}

// The most characters a run's journal holds, all its entries together. Past
// it, a run sends its AI requests at the normal price rather than wait on a
// batch (ADR 030 §1.7).
export const MAX_RUN_JOURNAL_CHARS = 8 * 1024 * 1024;

// The most batches one run submits (ADR 030 §1.7). Past it, the run's AI
// requests go at the normal price, in the pass that made them.
export const MAX_RUN_BATCHES = 5;

export function isRunJournalEntry(value: unknown): value is RunJournalEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  let entry = value as Record<string, unknown>;
  return (
    typeof entry.method === 'string' &&
    typeof entry.args === 'string' &&
    (entry.value === undefined || typeof entry.value === 'string') &&
    (entry.error === undefined || typeof entry.error === 'string') &&
    (entry.customId === undefined || typeof entry.customId === 'string')
  );
}

export function runJournalChars(entries: RunJournalEntry[]): number {
  let chars = 0;
  for (let entry of entries) {
    chars +=
      entry.method.length +
      entry.args.length +
      (entry.value?.length ?? 0) +
      (entry.error?.length ?? 0) +
      (entry.customId?.length ?? 0);
  }
  return chars;
}

export interface RunJournal {
  runId: string;
  entries: RunJournalEntry[];
  // What the run's first pass's job carried, which its next pass's job
  // carries again: a webhook's payload is in nothing else. Null until the
  // run waits (`waitAutomationRun`).
  jobInput: AutomationJobInput | null;
  // The hash of the script the run's passes ran, which a later pass's script
  // must match to replay the journal. Null until the run waits.
  scriptHash: string | null;
  updatedAt: string;
}

// Keeps `entries` as the run's journal, in place of any it had. The job input
// is kept from the run's first wait on.
export async function saveRunJournal(
  querier: Querier,
  runId: string,
  entries: RunJournalEntry[],
): Promise<void> {
  await querier([
    'INSERT INTO automation_run_journals (run_id, entries, chars) VALUES (',
    param(runId),
    ',',
    param(JSON.stringify(entries)),
    '::jsonb,',
    param(runJournalChars(entries)),
    ') ON CONFLICT (run_id) DO UPDATE SET entries = EXCLUDED.entries, chars = EXCLUDED.chars, updated_at = now()',
  ]);
}

export async function getRunJournal(
  dbAdapter: DBAdapter,
  runId: string,
): Promise<RunJournal | undefined> {
  let [row] = await query(dbAdapter, [
    'SELECT run_id, entries, job_input, script_hash, updated_at FROM automation_run_journals WHERE run_id =',
    param(runId),
  ]);
  return row ? journalFromRow(row) : undefined;
}

function journalFromRow(row: Record<string, PgPrimitive>): RunJournal {
  let entries =
    typeof row.entries === 'string' ? JSON.parse(row.entries) : row.entries;
  let jobInput =
    typeof row.job_input === 'string'
      ? JSON.parse(row.job_input)
      : row.job_input;
  return {
    runId: String(row.run_id),
    entries: entries as unknown as RunJournalEntry[],
    jobInput: (jobInput ?? null) as AutomationJobInput | null,
    scriptHash: row.script_hash == null ? null : String(row.script_hash),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}

// The route a run's tab reads its journal at, with the run's token, before a
// later pass's script runs: a `GET` answering `RunJournalRead`.
export const RUN_JOURNAL_PATH = '/_run-journal';

// What a later pass's tab reads before its script runs: the run's journal,
// and the answers of the batch whose requests the journal holds unanswered.
export interface RunJournalRead {
  entries: RunJournalEntry[];
  batch: RunBatchAnswers | null;
}

export interface RunBatchAnswers {
  // OpenRouter's id for the batch.
  id: string;
  // The batch has no results to give, so the pass sends its requests at the
  // normal price (ADR 030 §1.3). Each request then carries its body alone.
  late: boolean;
  // The batch's status as read for this answer, or `gone` when OpenRouter no
  // longer holds it, or `unread` when it couldn't be read.
  state: string;
  // Each request of the batch, by its id within the batch: its body, and the
  // answer the batch gave it or why it has none.
  requests: {
    customId: string;
    body?: Record<string, unknown>;
    answer?: unknown;
    error?: string;
  }[];
}
