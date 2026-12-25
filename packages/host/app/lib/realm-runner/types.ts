import type { AutomationCaps } from '@cardstack/runtime-common/automation-declaration';

// The guest's `realm.*`, `room.*` and `console.*` calls leave the sandbox as
// `call` messages. The host does the work and answers with `callResult`; the
// value is JSON-encoded so it crosses into QuickJS as one string. Which of
// these a script can make depends on its surface (`surfaces.ts`).
export type RealmRunnerCallMethod =
  | 'fs.readText'
  | 'fs.exists'
  | 'fs.list'
  | 'fs.replace'
  | 'fs.writeText'
  | 'fs.copy'
  | 'fs.writeBytes'
  | 'fs.download'
  | 'cards.search'
  | 'cards.get'
  | 'cards.update'
  | 'operations.invoke'
  | 'operations.invokeBatchOperation'
  | 'operations.capabilities'
  | 'entries.search'
  | 'fs.delete'
  | 'capture'
  | 'images.generate'
  | 'workspaces.create'
  | 'workspaces.delete'
  | 'hostURLs.mount'
  | 'hostURLs.unmount'
  | 'automations.estimate'
  | 'automations.preview'
  | 'automations.runNow'
  | 'automations.switchOn'
  | 'automations.readRun'
  | 'automations.readPreviewFile'
  | 'room.enableSkills'
  | 'room.disableSkills'
  | 'room.setModel'
  | 'room.credits'
  | 'ui.switchSubmode'
  | 'ui.openFile'
  | 'ui.previewFormat'
  | 'ui.openWorkspace'
  | 'index.invalidate'
  | 'index.reindex'
  | 'index.fullReindex'
  | 'index.cancelJob'
  | 'web.search'
  | 'web.read'
  | 'resolve'
  | 'transform'
  | 'activity'
  | 'plan'
  | 'ask'
  | 'progress.plan'
  | 'progress.milestone'
  | 'progress.task'
  | 'progress.count'
  | 'console.log'
  | 'console.info'
  | 'console.warn'
  | 'console.error';

// The interactive surface serves the assistant's scripts in a chat room; the
// automation surface serves an automation's runs, with no person and no room.
// Both run on the same engine, with the same names for the methods they share.
export type RealmRunnerSurface = 'interactive' | 'automation';

// What an automation run tells its script about itself, as
// `realm.current.automation`. Times are ISO 8601 strings.
export interface AutomationRunContext {
  // The URL of the automation card.
  url: string;
  // The trigger that started the run. A run started by hand (Preview, Run
  // now) has kind `manual`.
  trigger: {
    label?: string;
    kind: 'cron' | 'once' | 'webhook' | 'manual';
  };
  // When the trigger was due; for a run started by hand, when it was asked
  // for.
  scheduledAt: string;
  // When the automation's last complete run started, if it has had one.
  lastSuccessAt?: string;
  // The automation card's params. A trigger carries none of its own.
  params: Record<string, string>;
  // The delivery's JSON body, for a run a webhook started.
  webhookPayload?: unknown;
  // True for a Preview: the run's writes are shown and then discarded.
  dryRun: boolean;
  // The limits the run is held to, by the names the automation card gives
  // its caps. `seconds` is the run's whole time limit; a run that has waited
  // on a batch has spent part of it in its earlier passes.
  caps: AutomationCaps;
}

export type RealmRunnerCallHandler = (
  method: RealmRunnerCallMethod,
  args: unknown[],
) => Promise<unknown>;

// An error the script itself threw or failed to compile with, as opposed to
// one from a realm call or the time limit. `phase` is 'compile' for a script
// QuickJS could not parse, and 'run' for one that threw while it ran.
export interface RealmScriptErrorInfo {
  name: string;
  message: string;
  line?: number;
  phase: 'compile' | 'run';
}

export interface RealmScriptLocation {
  line?: number;
  stack?: string;
}

export interface RealmRunnerResult {
  scriptResult: string;
}

export type RealmRunnerRequest =
  | {
      type: 'run';
      code: string;
      realmURL: string;
      timeoutMs: number;
      // The interactive surface when absent.
      surface?: RealmRunnerSurface;
      // Given only on the automation surface.
      automation?: AutomationRunContext;
      // Milliseconds added to the script's clock: a later pass of a run
      // reads the time its first pass started, plus the time it has spent
      // itself (see `run-journal.ts`). None when absent.
      clockOffsetMs?: number;
      // Absolute URL of QuickJS's WASM file. The host resolves it because the
      // worker cannot: started from a `blob:` URL, it has no base to resolve
      // a root-relative asset path against.
      wasmURL: string;
    }
  | {
      type: 'callResult';
      id: number;
      value?: string;
      error?: string;
      // the call waited this long on a person (realm.ask): the script's
      // deadline moves out by as much
      extendMs?: number;
    };

export type RealmRunnerResponse =
  // `ready` arrives once the worker has loaded QuickJS. It separates the cost
  // of starting the sandbox from the time the submitted script is allowed.
  | { type: 'ready' }
  | {
      type: 'call';
      id: number;
      method: RealmRunnerCallMethod;
      args: unknown[];
      // How many `callResult` messages the worker had handed the script when
      // it made this call: a later pass replaying its journal tells from it
      // whether the script made the call before it had every journaled
      // answer (ADR 030 §1.6).
      settled: number;
    }
  // A one-way call (progress, console) that waits for no answer, with the
  // worker's `settled` count as a `call` carries it.
  | {
      type: 'notify';
      method: RealmRunnerCallMethod;
      args: unknown[];
      settled: number;
    }
  // How many one-way calls the run has dropped past its limit so far.
  | { type: 'dropped'; count: number }
  // The script ran until it could go no further without an answer: the ids
  // of the calls it is waiting on, after QuickJS ran every job it could.
  | { type: 'idle'; waiting: number[] }
  | { type: 'success'; result: RealmRunnerResult }
  | {
      type: 'error';
      error: string;
      scriptError?: RealmScriptErrorInfo;
      // Where in the script an error the script threw came from, for any
      // error: its line and its stack, each frame mapped to the script's
      // own lines.
      scriptLocation?: RealmScriptLocation;
      // The error is a realm call's that the script let through.
      realmCallFailed?: boolean;
    };

// A user's Stop, as a stopped run's error begins: the transcript reads it as
// stopped, never as failed.
export const STOPPED_BY_USER = 'Stopped by you';
