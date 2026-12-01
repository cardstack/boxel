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

  constructor(entries: RunJournalEntry[] = []) {
    this.entries = [...entries];
    for (let entry of this.entries) {
      this.chars += runJournalChars([entry]);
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
    let key = journalKey(method, args);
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

  // Records a call this pass sent, and what it was answered.
  record(entry: RunJournalEntry): void {
    if (!this.recording) {
      return;
    }
    this.entries.push(entry);
    this.chars += runJournalChars([entry]);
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
