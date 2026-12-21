import {
  runJournalChars,
  type RunJournalEntry,
} from '@cardstack/runtime-common/automation-run-journal';

import type { RealmRunnerCallMethod } from './types';

export type { RunJournalEntry };

// A run's journal (ADR 030 §1.6): every call an automation run's passes made
// and what each was answered, so a later pass of the same run answers those
// calls without sending them again and picks up where the last pass stopped.
//
// A call is keyed by its method and its arguments, as the worker sent them.
// Calls alike are answered in the order the script made them, so a script
// that reads the same file twice gets each answer in turn. An answer is the
// JSON text the script got, or the message of the error it got.
//
// A call left out of the journal is one the tab answers without sending
// anything (`UNJOURNALED_METHODS`): replaying it costs nothing and changes
// nothing, and a card update the run saves once its script finishes must be
// made again for the save to hold it.
//
// A request the run sent in a batch and has no answer to yet is in the
// journal with its batch's `customId` and no answer; the next pass fills it
// in before its script runs.
//
// A long `system` text that a run's `realm.resolve` requests share is held
// once: as an entry of its own (`JOURNAL_TEXT_METHOD`, its id as `args` and
// the text as `value`), with each request's arguments naming it by id in
// place of the text. The journal keys, replays and hands back each request
// with its text in place, so only its size and its stored form differ.

// Calls the journal leaves out: the tab answers them itself without sending
// anything. One-way progress and console calls never reach it.
export const UNJOURNALED_METHODS: ReadonlySet<RealmRunnerCallMethod> =
  new Set<RealmRunnerCallMethod>([
    'transform',
    'activity',
    'plan',
    'cards.update',
  ]);

export function journalKey(method: string, args: string): string {
  return `${method}\n${args}`;
}

export const JOURNAL_TEXT_METHOD = 'journal.text';
// The shortest `system` text held once rather than in each request.
const SHARED_TEXT_MIN_CHARS = 1_024;
// What stands in a request's arguments for a text held once. A request with
// an object for its `system` is one `realm.resolve` refuses, so no request
// the script makes looks like this.
const TEXT_REF = 'journalText';

export class RunJournal {
  // Every entry in the order its call was first answered: the entries the
  // journal started with, then those this pass recorded.
  readonly entries: RunJournalEntry[];
  // The entries not yet taken, by key, in order.
  private untaken = new Map<string, RunJournalEntry[]>();
  private untakenCount = 0;
  private chars = 0;
  // Whether the journal still records the calls the pass sends: a pass that
  // can no longer batch keeps no copy of them.
  private recording = true;
  // The texts held once, by id and by text.
  private textById = new Map<string, string>();
  private idByText = new Map<string, string>();

  constructor(entries: RunJournalEntry[] = []) {
    this.entries = [...entries];
    for (let entry of this.entries) {
      this.chars += runJournalChars([entry]);
      if (entry.method === JOURNAL_TEXT_METHOD) {
        if (typeof entry.value === 'string') {
          let text = JSON.parse(entry.value) as string;
          this.textById.set(entry.args, text);
          this.idByText.set(text, entry.args);
        }
        continue;
      }
      let key = journalKey(entry.method, entry.args);
      let list = this.untaken.get(key);
      if (list) {
        list.push(entry);
      } else {
        this.untaken.set(key, [entry]);
      }
      this.untakenCount += 1;
    }
  }

  // The next untaken answer to a call alike, which no later call alike gets.
  take(
    method: RealmRunnerCallMethod,
    args: string,
  ): RunJournalEntry | undefined {
    let key = journalKey(
      method,
      this.compact(method, args, [], { allocate: 'none' }),
    );
    let list = this.untaken.get(key);
    let entry = list?.shift();
    if (!entry) {
      return undefined;
    }
    if (list!.length === 0) {
      this.untaken.delete(key);
    }
    this.untakenCount -= 1;
    return entry;
  }

  // Calls this pass sent and recorded with `reserve`, by key, in the order
  // sent. A call's answer waits here until every call alike sent before it
  // has its answer, so calls alike are recorded in the order the script made
  // them, however their answers arrive.
  private reserved = new Map<
    string,
    { outcome?: { value: string } | { error: string } }[]
  >();

  // Holds a call's place in the journal when it is sent, and answers the
  // function that records it once its answer arrives.
  reserve(
    method: RealmRunnerCallMethod,
    args: string,
  ): (outcome: { value: string } | { error: string }) => void {
    let key = journalKey(method, args);
    let slots = this.reserved.get(key);
    if (!slots) {
      slots = [];
      this.reserved.set(key, slots);
    }
    let slot: { outcome?: { value: string } | { error: string } } = {};
    slots.push(slot);
    let list = slots;
    return (outcome) => {
      slot.outcome = outcome;
      while (list[0]?.outcome) {
        this.record({ method, args, ...list.shift()!.outcome! });
      }
      if (list.length === 0 && this.reserved.get(key) === list) {
        this.reserved.delete(key);
      }
    };
  }

  // Records a call this pass sent, and what it was answered.
  record(entry: RunJournalEntry): void {
    if (!this.recording) {
      return;
    }
    let added: RunJournalEntry[] = [];
    let args = this.compact(entry.method, entry.args, added);
    for (let stored of [...added, { ...entry, args }]) {
      this.entries.push(stored);
      this.chars += runJournalChars([stored]);
    }
  }

  // The entries a batch carries for calls the pass holds, each with its
  // shared text named by id, and the text entries for the ids the journal
  // doesn't hold, first. The journal itself is left as it is.
  entriesFor(
    calls: { method: string; argsJSON: string; customId: string }[],
  ): RunJournalEntry[] {
    let added: RunJournalEntry[] = [];
    let entries = calls.map(({ method, argsJSON, customId }) => ({
      method,
      args: this.compact(method, argsJSON, added, { allocate: 'pending' }),
      customId,
    }));
    return [...added, ...entries];
  }

  // A journaled call's arguments as the script made them, with any text held
  // once put back in its place.
  expand(method: string, args: string): string {
    if (method !== 'resolve' || !args.includes(`"${TEXT_REF}"`)) {
      return args;
    }
    let parsed = JSON.parse(args) as unknown[];
    let raw = parsed[0] as Record<string, unknown> | undefined;
    let id = (raw?.system as Record<string, unknown> | undefined)?.[TEXT_REF];
    if (typeof id !== 'string' || !this.textById.has(id)) {
      return args;
    }
    return JSON.stringify([
      { ...raw, system: this.textById.get(id) },
      ...parsed.slice(1),
    ]);
  }

  // A call's arguments with a long `system` text named by its id. A text the
  // journal doesn't hold is left in place with `allocate: 'none'`;
  // otherwise it gets an id and an entry, pushed to `added`, which the
  // journal holds from then on with `allocate: 'keep'`. Replacing the text in
  // the parsed arguments keeps every other byte: the arguments are
  // `JSON.stringify`'s output, which parses and prints back the same.
  private compact(
    method: string,
    args: string,
    added: RunJournalEntry[],
    { allocate = 'keep' }: { allocate?: 'keep' | 'pending' | 'none' } = {},
  ): string {
    if (method !== 'resolve') {
      return args;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(args);
    } catch {
      return args;
    }
    let raw = Array.isArray(parsed)
      ? (parsed[0] as Record<string, unknown> | undefined)
      : undefined;
    let text = raw?.system;
    if (typeof text !== 'string' || text.length < SHARED_TEXT_MIN_CHARS) {
      return args;
    }
    let id =
      this.idByText.get(text) ??
      added.find(
        (entry) =>
          entry.method === JOURNAL_TEXT_METHOD &&
          entry.value === JSON.stringify(text),
      )?.args;
    if (!id && allocate === 'none') {
      return args;
    }
    if (!id) {
      id = `t${this.idByText.size + added.length}`;
      added.push({
        method: JOURNAL_TEXT_METHOD,
        args: id,
        value: JSON.stringify(text),
      });
      if (allocate === 'keep') {
        this.textById.set(id, text);
        this.idByText.set(text, id);
      }
    }
    return JSON.stringify([
      { ...raw, system: { [TEXT_REF]: id } },
      ...(parsed as unknown[]).slice(1),
    ]);
  }

  // Stops recording: the pass sends no batch from here on, so no later pass
  // replays what it does next.
  stopRecording(): void {
    this.recording = false;
  }

  // How many of the entries the journal started with no call has taken.
  get untakenEntries(): number {
    return this.untakenCount;
  }

  // The first entry no call took, in the order the calls were answered.
  firstUntaken(): RunJournalEntry | undefined {
    let untaken = new Set([...this.untaken.values()].flat());
    return this.entries.find((entry) => untaken.has(entry));
  }

  // The characters the journal's entries hold together.
  get size(): number {
    return this.chars;
  }
}
