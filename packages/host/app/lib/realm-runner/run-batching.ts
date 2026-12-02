import {
  MAX_RUN_JOURNAL_CHARS,
  runJournalChars,
  type RunBatchAnswers,
  type RunJournalEntry,
  type RunJournalRead,
} from '@cardstack/runtime-common/automation-run-journal';

import {
  readResolveAnswer,
  resolveChatBody,
  resolveRequest,
  type ResolveResult,
} from './research';
import { RunJournal } from './run-journal';

import type { HeldCall, HeldCallAnswers, RunReplay } from './runner';

// Batched AI inside `realm.resolve` (ADR 030): how one pass of an automation
// run starts from its journal, and how it hands the AI requests its script
// waits on to one batch.
//
// A pass whose script waits on nothing but `realm.resolve` requests sends
// them all as one batch with the run's journal, and ends: the run waits, and
// its next pass replays the journal with the batch's answers filled in. A
// pass that may not batch (a Preview, a card with batched AI off, a run past
// its batches or its journal's size) sends each request at the normal
// price, as it comes.

// How many of a late batch's requests are sent at the normal price at once:
// as many as the realm server lets one person have in flight.
const LATE_REQUEST_CONCURRENCY = 8;

// One batch of `realm.resolve` requests, as the realm server's batch path
// takes it: each request's chat completion body under its id within the
// batch, how many seconds after the submit the run's next pass starts at the
// latest, the run milestone the pass ends in, and the run's journal, with
// each request in the batch as an entry of its own.
export interface RunBatchSubmit {
  model: string;
  deadlineSeconds: number;
  milestone?: string;
  requests: { customId: string; body: Record<string, unknown> }[];
  journal: RunJournalEntry[];
}

// Submits a batch with the run's token. Answers OpenRouter's id for it.
export type SubmitRunBatch = (
  submit: RunBatchSubmit,
  signal: AbortSignal,
) => Promise<{ id: string }>;

// Sends a chat completion body at the normal price, as `realm.resolve`
// sends one.
export type ResolveChat = (
  body: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<ResolveResult>;

// A later pass's journal, from what its tab read: the entries, with the
// answers of the batch they wait on filled in. A batch that completed gives
// each request its result, read as `realm.resolve` reads its answer. A late
// batch has its requests sent again at the normal price, a few at a time
// (ADR 030 §1.3). A request that fails keeps its error in its place, which
// the script gets as `realm.resolve`'s error. Answers the line the run's log
// records about the batch, or undefined when the journal waited on none.
export async function journalFromRead(
  read: RunJournalRead,
  resolveChat: ResolveChat,
  signal: AbortSignal,
  sendTimeout: <T>(work: (signal: AbortSignal) => Promise<T>) => Promise<T>,
): Promise<{ journal: RunJournal; line?: string }> {
  let { batch } = read;
  let pending = read.entries.filter(
    (entry) =>
      entry.customId !== undefined &&
      entry.value === undefined &&
      entry.error === undefined,
  );
  if (pending.length === 0) {
    return { journal: new RunJournal(read.entries) };
  }
  let byId = new Map(
    batch?.requests.map((request) => [request.customId, request]),
  );
  // Expands the requests' shared texts for a request sent again.
  let readJournal = new RunJournal(read.entries);
  let answers = new Map<string, { value: string } | { error: string }>();
  let sendLate = async (entry: RunJournalEntry) => {
    let request = byId.get(entry.customId!);
    let body = request?.body ?? bodyOf(entry, readJournal);
    if (!body) {
      throw new Error(
        request?.error ??
          'The run no longer has this request to send at the normal price',
      );
    }
    return await sendTimeout((stop) => resolveChat(body!, stop));
  };
  let answerOf = async (entry: RunJournalEntry) => {
    try {
      let result: ResolveResult;
      if (!batch || batch.late) {
        result = await sendLate(entry);
      } else {
        let request = byId.get(entry.customId!);
        if (!request || request.error !== undefined || !request.body) {
          throw new Error(
            request?.error ?? 'The batch has no answer for this request',
          );
        }
        result = readResolveAnswer(request.body, request.answer);
      }
      answers.set(entry.customId!, { value: JSON.stringify(result) });
    } catch (error) {
      answers.set(entry.customId!, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  if (!batch || batch.late) {
    let next = 0;
    let worker = async () => {
      while (next < pending.length && !signal.aborted) {
        await answerOf(pending[next++]);
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(LATE_REQUEST_CONCURRENCY, pending.length) },
        worker,
      ),
    );
  } else {
    for (let entry of pending) {
      await answerOf(entry);
    }
  }
  let entries = read.entries.map((entry) => {
    let answer =
      entry.customId !== undefined ? answers.get(entry.customId) : undefined;
    if (!answer) {
      return entry;
    }
    let { customId: _customId, ...rest } = entry;
    return { ...rest, ...answer };
  });
  let failed = [...answers.values()].filter(
    (answer) => 'error' in answer,
  ).length;
  let requests = `${pending.length} AI request${pending.length === 1 ? '' : 's'}`;
  let line =
    (!batch || batch.late
      ? `${lateBatchOutcome(batch)}: sent the batch's ${requests} at the normal price`
      : `Batched AI completed: picked up the answers to its ${requests}`) +
    (failed ? `; ${failed} failed` : '');
  return { journal: new RunJournal(entries), line };
}

// What a late batch came to, as the run's log says it: the deadline passed
// with the batch still open, or the batch ended with no results.
function lateBatchOutcome(batch: RunBatchAnswers | null): string {
  switch (batch?.state) {
    case 'failed':
    case 'expired':
      return `Batched AI ${batch.state}`;
    case 'cancelled':
      return 'Batched AI canceled';
    case 'gone':
      return 'Batched AI results deleted';
    case 'unread':
      return "Batched AI couldn't be read";
    case undefined:
      return 'Batched AI not found';
    default:
      return 'Deadline reached';
  }
}

// The chat completion body of a journaled `realm.resolve` request, built
// again from its arguments.
function bodyOf(
  entry: RunJournalEntry,
  journal: RunJournal,
): Record<string, unknown> | undefined {
  try {
    let [raw] = JSON.parse(
      journal.expand(entry.method, entry.args),
    ) as unknown[];
    return resolveChatBody(resolveRequest(raw, { modelOptions: true }));
  } catch {
    return undefined;
  }
}

export interface RunBatchingOptions {
  // Told each one-way call the replay drops, so the pass knows the
  // milestone its script is in.
  observe?: (method: string, args: unknown[]) => void;
  journal: RunJournal;
  // Whether this pass may send its AI requests as a batch: a run (not a
  // Preview) whose card turns batched AI on, with batches left.
  batching: boolean;
  submit: SubmitRunBatch | undefined;
  // Sends one held request as `realm.resolve` sends it, at the normal price.
  resolve: (args: unknown[]) => Promise<unknown>;
  // How long after the submit the run's next pass starts at the latest.
  deadlineSeconds: number;
  // The run milestone the script is in, if any.
  milestone: () => string | undefined;
  // Sends what the run's log holds so far, before the batch goes, so the
  // log keeps one order.
  flush: () => Promise<void>;
  // A line for the run's log.
  note: (line: string) => void;
  signal: AbortSignal;
  // Told the batch's id once the batch is submitted, before the pass ends.
  onSubmitted: (batchId: string) => void;
}

// The replay a pass's script runs under: the journal answers what it holds,
// and, while the pass may batch, each `realm.resolve` request the journal
// doesn't answer is held until the script waits on nothing else, then sent
// with the rest as one batch to the model they name. A batch the realm server
// refuses, or one that would take the journal past its size, is sent at the
// normal price instead, and the pass goes on. A batch goes to one model, so
// requests held together that name different models are sent at the normal
// price, and the pass goes on and may batch the requests it holds next.
export function runReplay(options: RunBatchingOptions): RunReplay {
  let { journal } = options;
  let batching = options.batching && !!options.submit;
  if (!batching) {
    // A pass that can't batch keeps no copy of its calls: no later pass
    // replays them.
    journal.stopRecording();
  }
  return {
    journal,
    observe: options.observe,
    hold: (method, args) => {
      if (!batching || method !== 'resolve') {
        return false;
      }
      try {
        resolveRequest(args[0], { modelOptions: true });
        return true;
      } catch {
        // A request `realm.resolve` refuses goes to it, which says why.
        return false;
      }
    },
    onStuck: async (held) => {
      if (journal.untakenEntries > 0) {
        throw divergedError(journal);
      }
      let parsed = held.map((call) =>
        resolveRequest(call.args[0], { modelOptions: true }),
      );
      let models = [...new Set(parsed.map((request) => request.model))];
      if (models.length > 1) {
        options.note(
          `The run's ${held.length} AI requests waiting together ask ${models.length} models (${models.join(', ')}), and a batch goes to one model, so they go at the normal price`,
        );
        return await sendNow(held, options.resolve);
      }
      let requests = parsed.map((request, index) => ({
        customId: String(index),
        body: resolveChatBody(request),
      }));
      let heldEntries = journal.entriesFor(
        held.map((call, index) => ({
          method: call.method,
          argsJSON: call.argsJSON,
          customId: String(index),
        })),
      );
      let size = journal.size + runJournalChars(heldEntries);
      if (size > MAX_RUN_JOURNAL_CHARS) {
        batching = false;
        journal.stopRecording();
        options.note(
          `The run's journal would pass ${MAX_RUN_JOURNAL_CHARS} characters, so its AI requests go at the normal price from here on`,
        );
        return await sendNow(held, options.resolve);
      }
      await options.flush();
      let id: string;
      try {
        ({ id } = await options.submit!(
          {
            model: models[0],
            deadlineSeconds: options.deadlineSeconds,
            ...(options.milestone() ? { milestone: options.milestone() } : {}),
            requests,
            journal: [...journal.entries, ...heldEntries],
          },
          options.signal,
        ));
      } catch (error) {
        batching = false;
        journal.stopRecording();
        options.note(
          `${error instanceof Error ? error.message : String(error)}; the run's AI requests go at the normal price from here on`,
        );
        return await sendNow(held, options.resolve);
      }
      let due = new Date(
        Date.now() + options.deadlineSeconds * 1000,
      ).toISOString();
      options.note(
        `Sent ${held.length} AI request${held.length === 1 ? '' : 's'} as one batch, answered by ${due}; the run waits for it`,
      );
      options.onSubmitted(id);
      return 'end';
    },
  };
}

async function sendNow(
  held: HeldCall[],
  resolve: (args: unknown[]) => Promise<unknown>,
): Promise<HeldCallAnswers> {
  let answers: HeldCallAnswers = new Map();
  await Promise.all(
    held.map(async (call) => {
      try {
        answers.set(call.id, { value: await resolve(call.args) });
      } catch (error) {
        answers.set(call.id, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }),
  );
  return answers;
}

// The error a pass ends with when its script didn't make every call the
// journal holds: it took another path than the pass before it, so nothing it
// did can be trusted to finish what that pass started (ADR 030 §1.6).
export function divergedError(journal: RunJournal): Error {
  let first = journal.firstUntaken();
  return new Error(
    `The script took another path when the run picked up after its batch: it never made ${journal.untakenEntries} call${journal.untakenEntries === 1 ? '' : 's'} it made before${first ? `, the first realm.${first.method}` : ''}. A script that waits on batched AI must make the same calls when it runs again, so it can't build them from Math.random() or anything else that changes between runs`,
  );
}
