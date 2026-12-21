// The automation command: the one host command an automation run executes
// (ADR 025 §1.3). A `run-command` job that names it runs one attempt of one
// automation run. The worker takes the run through its row, reads the script,
// mints the run's token and hands the script to a prerender tab on the
// automation's run affinity, where the command runs it on Realm Runner's
// automation surface. The worker then commits the run's overlay, or records
// why the run failed, and finishes the run.
//
// This module holds what the worker and the tab agree on: the command's name,
// what the job carries, what the tab is given, and what it answers.

import type * as JSONTypes from 'json-typescript';

import {
  MAX_RUN_SECONDS,
  type AutomationCaps,
} from './automation-declaration.ts';

// The command a run executes, as the command runner resolves it. No other
// path may run it: `prepareRunCommand` refuses it, so it runs only with a
// run's token, in a tab that holds nothing else.
export const AUTOMATION_COMMAND =
  '@cardstack/boxel-host/tools/run-automation/default';

export function isAutomationCommand(command: string): boolean {
  return command.trim() === AUTOMATION_COMMAND;
}

// The `dedupeKey` of a run's job: `automation:<id>:<trigger>:<slot>`, the
// three a run row is unique by. The worker runs a job that names the
// automation command only when its key is its run's, so a `run-command` job
// that some other publisher enqueued (a bot command, a webhook receiver)
// can't start a run by naming its id. Each pass of a run that waits on a
// batch is the same run, so its job carries the same key.
export function automationRunDedupeKey(run: {
  automationId: string;
  trigger: string;
  slot: string;
}): string {
  return `automation:${run.automationId}:${run.trigger}:${run.slot}`;
}

// A webhook run's slot: `delivery:` and the delivery's id. The prefix marks
// the run as a delivery's for good, whatever its card says later: the
// delivery's payload lives only in the run's job, so a webhook run is never
// enqueued again without it (`isWebhookDeliverySlot`), except for a later
// pass of the same run, whose job carries the payload again from the run's
// journal. A cron or one-time slot is an ISO instant, a click's an id, and
// none of those carries the prefix.
const WEBHOOK_DELIVERY_SLOT_PREFIX = 'delivery:';

export function webhookDeliverySlot(deliveryId: string): string {
  return `${WEBHOOK_DELIVERY_SLOT_PREFIX}${deliveryId}`;
}

export function isWebhookDeliverySlot(slot: string): boolean {
  return slot.startsWith(WEBHOOK_DELIVERY_SLOT_PREFIX);
}

// The longest script a run takes, in characters. A script can't import, so
// an automation carries any library it uses in its own text, and the bound
// is set by what a prerender tab can take rather than by the interactive
// surface's 100,000. The script rides the request to the prerender server
// and one localStorage entry in the tab, JSON-encoded beside a webhook
// delivery's body of up to `MAX_WEBHOOK_PAYLOAD_CHARS`
// (`MAX_AUTOMATION_SCRIPT_ENCODED_CHARS` bounds the encoded script, so one
// entry fits the 5 Mi characters Chrome gives an origin). QuickJS compiles a
// script of this size in a few hundred milliseconds. The compiled code
// counts against the runtime's 8 MiB memory limit: a script of this size
// takes about half a MiB of it, and the rest is left for the script's own
// values.
export const MAX_AUTOMATION_SCRIPT_CHARS = 1_000_000;

// The longest a script may be once JSON-encoded, as the tab's localStorage
// entry holds it. Ordinary code grows by its escaped quotes, backslashes and
// newlines, a few percent to a fifth; a control character grows sixfold
// (`\u0001`). Twice the script limit, beside the largest webhook body, keeps
// one entry under Chrome's 5 Mi characters for an origin's localStorage,
// about 3 Mi at most. The bound is per stored request: tabs of one affinity
// can share a browser context, so two runs near the limit storing requests
// at once, or one beside a request a closed tab left behind, don't fit
// together, and the run whose request doesn't fit fails with the tab's
// quota error.
export const MAX_AUTOMATION_SCRIPT_ENCODED_CHARS =
  2 * MAX_AUTOMATION_SCRIPT_CHARS;

// The largest webhook delivery body a run takes, in characters of its JSON.
// The body rides the same way the script does, to the prerender server and
// into the tab's storage, so a delivery over this starts a run that ends
// without running the script, saying the body was too large.
export const MAX_WEBHOOK_PAYLOAD_CHARS = 1_000_000;

// The code a run ends with when its delivery's body is over
// `MAX_WEBHOOK_PAYLOAD_CHARS`.
export const WEBHOOK_PAYLOAD_TOO_LARGE_REASON = 'webhook-payload-too-large';

// What starts a run, besides its trigger label: the kind of a run started by
// hand, which no trigger on the card names.
export type AutomationRunTriggerKind = 'cron' | 'once' | 'webhook' | 'manual';

// What a run's `run-command` job carries as its `commandInput`.
export interface AutomationJobInput {
  // The run's `automation_runs` id. The row names the automation, its realm,
  // the trigger and slot, and the identity the run acts as.
  runId: string;
  // When the trigger was due, or when a person asked for the run (ISO 8601).
  scheduledAt: string;
  // A Preview: the run stages its writes and is never committed.
  dryRun: boolean;
  // Set for a run no trigger on the card names: one started by hand
  // (Preview, Run now). Otherwise the kind is the trigger's.
  triggerKind?: 'manual';
  // The delivery's JSON body, for a run a webhook started.
  webhookPayload?: JSONTypes.Value;
  // Set in place of `webhookPayload` when the delivery's body is longer than
  // `MAX_WEBHOOK_PAYLOAD_CHARS`. The run ends without running the script.
  webhookPayloadChars?: number;
}

export function isAutomationJobInput(
  value: unknown,
): value is AutomationJobInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  let input = value as Record<string, unknown>;
  return (
    typeof input.runId === 'string' &&
    input.runId.length > 0 &&
    typeof input.scheduledAt === 'string' &&
    !Number.isNaN(Date.parse(input.scheduledAt)) &&
    typeof input.dryRun === 'boolean' &&
    (input.triggerKind === undefined || input.triggerKind === 'manual') &&
    (input.webhookPayloadChars === undefined ||
      typeof input.webhookPayloadChars === 'number')
  );
}

// What the tab is given: the command's input, as the `json` of the
// `JsonCard` it takes. The run's token is not in it: the tab holds the token
// as its session for the automation's realm.
export interface AutomationScriptInput extends JSONTypes.Object {
  code: string;
  // The URL the automation's realm is served at, ending in a slash.
  realmURL: string;
  // `realm.current.automation`, as the script sees it.
  automation: {
    url: string;
    trigger: { label?: string; kind: AutomationRunTriggerKind };
    scheduledAt: string;
    lastSuccessAt?: string;
    params: Record<string, string>;
    webhookPayload?: JSONTypes.Value;
    dryRun: boolean;
    // The limits the run is held to: the card's per-run caps as the run's
    // first admission read them, which every later pass keeps, with
    // `seconds` the run's whole time limit, at most `MAX_RUN_SECONDS`, and
    // the daily and monthly credit caps admission held the run's first pass
    // to, each the lower of the card's and the payer's agreed one
    // (`lowerCreditCap`), both null for a run started by hand, which no
    // credit cap holds. A later pass is told the first pass's credit caps
    // too, though admission holds it to the card's as they are then. A run
    // that has waited on a batch has spent part of its time already;
    // `secondsCap` and `endsAt` are what this pass has.
    // A mapped copy of `AutomationCaps`, which a JSON object type takes where
    // the interface itself has no index signature.
    caps: { [Cap in keyof AutomationCaps]: AutomationCaps[Cap] };
  };
  // What's left of the run's time limit when the worker sends the script.
  secondsCap: number;
  // When the run's time limit passes, as an ISO date. The script runs no
  // later than this, so time spent waiting for the tab counts against it,
  // and the run's token expires at the same moment.
  endsAt: string;
  // The card's `batchDeadlineMinutes`: how long a batch the pass ends with
  // may take. A tab given none takes `DEFAULT_BATCH_DEADLINE_MINUTES`.
  batchDeadlineMinutes: number;
  // Whether the pass may send the AI requests its script waits on as one
  // batch and end, leaving the run waiting (ADR 030 §1.2): a run, not a
  // Preview, whose automation turns batched AI on and that has batches
  // left.
  batching: boolean;
  // For a later pass of a run that waited on a batch, when the run's first
  // pass started; null for a first pass. The tab reads the run's journal
  // before the script runs and replays it, and the script's clock reads this
  // time plus the time the pass has taken (ADR 030 §1.6).
  replayFrom: string | null;
}

export function isAutomationScriptInput(
  value: unknown,
): value is AutomationScriptInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  let input = value as Record<string, unknown>;
  let automation = input.automation as Record<string, unknown> | undefined;
  let trigger = automation?.trigger as Record<string, unknown> | undefined;
  return (
    typeof input.code === 'string' &&
    typeof input.realmURL === 'string' &&
    typeof input.secondsCap === 'number' &&
    input.secondsCap > 0 &&
    typeof input.endsAt === 'string' &&
    !Number.isNaN(Date.parse(input.endsAt)) &&
    (input.batchDeadlineMinutes === undefined ||
      typeof input.batchDeadlineMinutes === 'number') &&
    (input.replayFrom == null ||
      (typeof input.replayFrom === 'string' &&
        !Number.isNaN(Date.parse(input.replayFrom)))) &&
    !!automation &&
    typeof automation === 'object' &&
    typeof automation.url === 'string' &&
    typeof automation.scheduledAt === 'string' &&
    typeof automation.dryRun === 'boolean' &&
    !!automation.params &&
    typeof automation.params === 'object' &&
    !!trigger &&
    typeof trigger.kind === 'string' &&
    // Absent from a worker built without the caps field; anything else must
    // be the caps object.
    (automation.caps === undefined ||
      (!!automation.caps &&
        typeof automation.caps === 'object' &&
        !Array.isArray(automation.caps)))
  );
}

// What the tab answers, as the `json` of the `JsonCard` the command returns.
// A run whose script throws or runs out of time answers `error`; the command
// itself fails only when it couldn't run the script at all.
export type AutomationScriptOutcome = (
  | { state: 'complete' }
  // The pass ended without finishing the script, and the run waits: on the
  // batch the pass sent (`batchId`), or, when the pass couldn't read the
  // answers of a batch that completed (`batchUnreadable`), on that batch
  // still. Nothing the pass staged is committed (ADR 030 §1.2).
  // A pass whose batch is still being answered and isn't due yet
  // (`batchNotDue`) waits on it again too, as does a pass whose read of the
  // run's journal never got the realm server's answer
  // (`journalUnreachable`).
  | {
      state: 'waiting';
      batchId?: string;
      batchUnreadable?: boolean;
      batchNotDue?: boolean;
      journalUnreachable?: boolean;
    }
  | {
      state: 'error';
      reason: AutomationScriptErrorReason;
      // Redacted: it never carries the run's token or a credential.
      message: string;
      // The script's own line, when the error came from the script.
      line?: number;
    }
) & {
  // When the script started and ended in the tab, in ms since the epoch by
  // the tab's clock, for the run's telemetry. Absent when the script never
  // started.
  timing?: AutomationScriptTiming;
  // The input's `replayFrom`, echoed by a tab that replayed the run's journal.
  // A tab that leaves it out for a later pass never read the journal, so its
  // script ran from the start as a first pass, and the worker puts the run
  // back to waiting for another tab (`run-automation.ts`).
  replayedFrom?: string;
};

export interface AutomationScriptTiming extends JSONTypes.Object {
  startedAt: number;
  endedAt: number;
}

// `script-error`: the script threw an error of its own or didn't compile.
// `timed-out`: the run reached its time limit.
// `call-failed`: a realm call failed and the script didn't catch its error,
// while no request the run made was failed by the platform. The call itself
// was refused or couldn't do what the script asked (a missing file, a
// refused write, a query the realm rejects), so the run fails the same way
// every time the script runs.
// `run-failed`: the runner failed the run, the run got no tab before its time
// limit passed, or a realm call failed while the platform was failing the
// run's requests (a realm or model answered with a server error, or never
// answered).
// `stopped`: the run stopped running while its script ran: a person canceled
// it, a pause or remove canceled it, it ended at a cap, or a newer attempt
// took it over. The tab stopped the script. The run's row already says how
// the run ended, so the worker records nothing over it.
export type AutomationScriptErrorReason =
  | 'script-error'
  | 'timed-out'
  | 'call-failed'
  | 'run-failed'
  | 'stopped';

// A script error's message as the run row keeps it (`error_message`): the
// line of the script the error points at, when known, then the error's own
// message. `scriptErrorLine` reads the two back apart.
export function scriptErrorText(message: string, line?: number): string {
  return line !== undefined ? `line ${line}: ${message}` : message;
}

const SCRIPT_ERROR_LINE = /^line (\d+): ([\s\S]*)$/;

// The script line and message a `script-error` run's `error_message` holds,
// as `scriptErrorText` wrote them; a message with no line comes back whole.
export function scriptErrorLine(text: string): {
  line?: number;
  message: string;
} {
  let match = SCRIPT_ERROR_LINE.exec(text);
  return match
    ? { line: Number(match[1]), message: match[2] }
    : { message: text };
}

export function isAutomationScriptOutcome(
  value: unknown,
): value is AutomationScriptOutcome {
  if (!value || typeof value !== 'object') {
    return false;
  }
  let outcome = value as Record<string, unknown>;
  if (outcome.state === 'complete') {
    return true;
  }
  if (outcome.state === 'waiting') {
    return (
      (typeof outcome.batchId === 'string' && outcome.batchId.length > 0) ||
      outcome.batchUnreadable === true ||
      outcome.batchNotDue === true ||
      outcome.journalUnreachable === true
    );
  }
  return (
    outcome.state === 'error' &&
    (outcome.reason === 'script-error' ||
      outcome.reason === 'timed-out' ||
      outcome.reason === 'call-failed' ||
      outcome.reason === 'run-failed' ||
      outcome.reason === 'stopped') &&
    typeof outcome.message === 'string' &&
    (outcome.line === undefined || typeof outcome.line === 'number')
  );
}

// The realm route a run's tab asks, with the run's token, whether the run is
// still running. It answers 200 while the run's row lets the run's calls
// through, and 401 (`The automation run is not running`) once it doesn't,
// whereupon the tab stops the script. It is how the tab learns of a cancel
// while the script makes no calls of its own.
export const RUN_STATE_PATH = '/_run-state';

// How often a run's tab asks `RUN_STATE_PATH`: the longest a canceled run's
// script keeps running in its tab.
export const RUN_STATE_POLL_MS = 2_000;

// Time the tab is given past the script's own time limit, to send what the
// script staged through `cards.update` and flush its progress before it
// answers. Every layer that carries the command allows for it, even for a
// run at `MAX_RUN_SECONDS`.
export const AUTOMATION_TAB_GRACE_MS = 30_000;

// How long past its time limit a run's job may go before the queue gives up
// on it: the worker's own steps around the script (starting the run, reading
// the declaration and the script, waiting for a tab) and the commit after it.
export const AUTOMATION_JOB_OVERHEAD_SEC = 120;

// The queue timeout of a run's job: the run's time limit, from the
// automation's `seconds` cap held to `MAX_RUN_SECONDS`, plus the overhead.
// It takes the place of `run-command`'s 60-second default for automation
// runs only.
export function automationJobTimeoutSec(secondsCap: number): number {
  if (!Number.isFinite(secondsCap) || secondsCap <= 0) {
    throw new Error(
      `An automation run's seconds cap must be more than 0, not ${secondsCap}`,
    );
  }
  return (
    Math.ceil(Math.min(secondsCap, MAX_RUN_SECONDS)) +
    AUTOMATION_JOB_OVERHEAD_SEC
  );
}
