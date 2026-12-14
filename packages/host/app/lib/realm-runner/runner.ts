// The worker's QuickJS glue comes from `quickjs-emscripten`, which pins this
// variant package exactly. The glue calls the binary's exports by minified
// name, so the two must be the same version: package.json pins both packages
// exactly, and they move together.
import QuickJSWasmURL from '@jitl/quickjs-wasmfile-release-sync/wasm?url';

import { describeError } from '@cardstack/runtime-common/describe-error';

import { UNJOURNALED_METHODS, type RunJournal } from './run-journal';
import WorkerURL from './worker?worker&url';

import type {
  RealmRunnerCallMethod,
  RealmScriptErrorInfo,
  RealmScriptLocation,
  RealmRunnerCallHandler,
  RealmRunnerRequest,
  RealmRunnerResponse,
  RealmRunnerResult,
} from './types';

// Starting the sandbox means fetching the worker chunk and compiling the
// QuickJS WASM. That is sub-second once anything is cached, but a cold vite dev
// server discovers `quickjs-emscripten` on the first run and pre-bundles it,
// which takes far longer than any script is allowed. Give startup its own
// generous ceiling so a slow start is never charged to the submitted code.
const BOOT_TIMEOUT_MS = 60_000;

// The worker chunk and the QuickJS WASM are served from the host's assets
// origin, which is not the origin serving the page: realm-server serves the
// app HTML from the realm origin and points it at the host assets elsewhere.
// In a build, vite's `renderBuiltUrl` hook already prefixes these URLs with
// the assets origin; in dev they stay root-relative, so resolving them against
// the document would ask the realm origin for a file only the asset origin
// has.
export function resolveAssetURL(assetURL: string): URL {
  let assetsURL = (
    globalThis as typeof globalThis & {
      __boxelAssetsURL?: string;
    }
  ).__boxelAssetsURL;
  let base = assetsURL
    ? new URL(assetsURL, window.location.href)
    : window.location.href;
  return new URL(assetURL, base);
}

// A call's answer that also says how long it waited on a person
// (realm.ask): the script's own clock, and the host's, skip that time.
export class DeadlineExtension {
  constructor(
    readonly value: unknown,
    readonly ms: number,
  ) {}
}

export function makeRealmWorker(absoluteURL: URL): Worker {
  if (absoluteURL.origin === window.location.origin) {
    return new Worker(absoluteURL, { type: 'module' });
  }

  // A worker's own script must be same-origin, so a cross-origin chunk cannot
  // be passed to the constructor. A same-origin Blob module may import it.
  // Inside that worker `self.location` is the `blob:` URL, so the worker
  // cannot resolve its own asset URLs; the `run` request carries the WASM URL
  // resolved here.
  let blob = new Blob([`import ${JSON.stringify(absoluteURL.href)};`], {
    type: 'text/javascript',
  });
  let blobURL = URL.createObjectURL(blob);
  try {
    return new Worker(blobURL, { type: 'module' });
  } finally {
    URL.revokeObjectURL(blobURL);
  }
}

// What a run rejects with when the script itself failed: `scriptError` says
// which error, where, and whether it was a compile error.
export class RealmScriptError extends Error {
  constructor(
    message: string,
    readonly scriptError: RealmScriptErrorInfo,
  ) {
    super(message);
  }
}

// What a run rejects with when a realm call failed and the script let its
// error through: the message is the call's.
export class RealmCallFailure extends Error {}

const scriptLocations = new WeakMap<Error, RealmScriptLocation>();

// Where in the script the error a run rejected with came from, when the
// script threw it: its line and its stack in the script's own lines.
export function scriptLocationOf(
  error: unknown,
): RealmScriptLocation | undefined {
  return error instanceof Error ? scriptLocations.get(error) : undefined;
}

// A call the run held back rather than send (see `RunReplay.hold`).
export interface HeldCall {
  id: number;
  method: RealmRunnerCallMethod;
  args: unknown[];
  // The arguments as JSON, as the journal keys the call.
  argsJSON: string;
}

// The answers to held calls, by the call's id.
export type HeldCallAnswers = Map<
  number,
  { value: unknown } | { error: string }
>;

// How one pass of an automation run replays what its earlier passes did, and
// holds its AI requests for a batch (ADR 030 §1.6, §1.2):
//
// - A call the journal holds is answered from it, and never reaches
//   `onCall`.
// - A call `hold` says to hold back reaches nothing until the script waits on
//   nothing else. Then `onStuck` hears every held call, and either answers
//   them or ends the pass: the run rejects with `RunPassEnded`.
// - Every other call goes to `onCall`, and its answer is added to the
//   journal, unless the tab answers it without sending anything
//   (`UNJOURNALED_METHODS`).
// - One-way calls, and `activity`, are dropped while the pass replays: until
//   every call the journal started with has been answered from it, or the
//   script makes a call the journal doesn't hold. An earlier pass recorded
//   them already.
export interface RunReplay {
  journal: RunJournal;
  hold?: (method: RealmRunnerCallMethod, args: unknown[]) => boolean;
  onStuck?: (held: HeldCall[]) => Promise<HeldCallAnswers | 'end'>;
  // Told each one-way call the replay drops.
  observe?: (method: RealmRunnerCallMethod, args: unknown[]) => void;
}

// What a run rejects with when its replay's `onStuck` ended the pass.
export class RunPassEnded extends Error {
  constructor() {
    super('The pass ended while its script waits on a batch of AI requests');
  }
}

// `onCall` does the work of each `realm.*` call the script makes. Its answer,
// or the message of what it throws, goes back into the sandbox. A one-way
// call (progress, console) reaches `onCall` too, and its answer goes nowhere.
// `onDropped` hears how many one-way calls the worker has dropped past the
// run's limit so far.
// `signal` ends the run from outside: the worker stops and the promise
// rejects with the signal's reason, so a caller with its own deadline is never
// outlived by the run. `replay` answers calls from an automation run's
// journal and holds its AI requests (see `RunReplay`).
export default function runRealmCode(
  request: Omit<
    Extract<RealmRunnerRequest, { type: 'run' }>,
    'type' | 'wasmURL'
  >,
  onCall: RealmRunnerCallHandler,
  signal?: AbortSignal,
  onDropped?: (count: number) => void,
  replay?: RunReplay,
): Promise<RealmRunnerResult> {
  return new Promise((resolve, reject) => {
    let workerURL = resolveAssetURL(WorkerURL);
    let worker = makeRealmWorker(workerURL);
    let timer: number;
    let settled = false;
    let onAbort = () =>
      settle(() =>
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error('Realm code was stopped'),
        ),
      );
    let settle = (finish: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
      finish();
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort);

    timer = window.setTimeout(() => {
      settle(() =>
        reject(
          new Error(
            `Realm runner did not start within ${BOOT_TIMEOUT_MS}ms (${workerURL.href})`,
          ),
        ),
      );
    }, BOOT_TIMEOUT_MS);

    // The `callResult` messages posted to the worker, which hands them to
    // the script in the order they were posted.
    let answersPosted = 0;
    let answer = (message: RealmRunnerRequest) => {
      if (message.type === 'callResult') {
        answersPosted++;
      }
      worker.postMessage(message);
    };
    // The host's backstop for the script's time limit, re-armed when a
    // question to a person paused it.
    let scriptEndsAt = 0;
    let waitingOnPerson = 0;
    let armScriptTimer = () => {
      window.clearTimeout(timer);
      if (waitingOnPerson > 0) {
        return;
      }
      timer = window.setTimeout(
        () => {
          settle(() =>
            reject(
              new Error(
                `Realm code exceeded the ${request.timeoutMs}ms time limit`,
              ),
            ),
          );
        },
        Math.max(0, scriptEndsAt - Date.now()) + 1000,
      );
    };

    let journal = replay?.journal;
    // The pass has made a call its journal doesn't hold, so it is past where
    // the last pass stopped.
    let pastJournal = false;
    // How many answers had been posted when the journal answered its latest
    // call. The script has every journaled answer once the worker has handed
    // it that many (`settled`).
    let journalAnsweredThrough = 0;
    // Whether a call or one-way call the script made with `settled` answers
    // in hand comes before the point the last pass stopped at: the journal
    // holds calls the script hasn't made, or the script hasn't yet been
    // handed every answer the journal gave. A line the script makes in the
    // same turn as its last journaled call is still a replayed one, since it
    // made it before it had that call's answer (ADR 030 §1.6).
    let replaying = (settled: number) =>
      !!journal &&
      !pastJournal &&
      (journal.untakenEntries > 0 || settled < journalAnsweredThrough);
    let held = new Map<number, HeldCall>();
    let stuck = false;
    let answerHeld = (
      id: number,
      outcome: { value: unknown } | { error: string },
    ) => {
      let call = held.get(id);
      if (!call) {
        return;
      }
      held.delete(id);
      if ('error' in outcome) {
        journal?.record({
          method: call.method,
          args: call.argsJSON,
          error: outcome.error,
        });
        answer({ type: 'callResult', id, error: outcome.error });
      } else {
        let value = JSON.stringify(outcome.value ?? null);
        journal?.record({ method: call.method, args: call.argsJSON, value });
        answer({ type: 'callResult', id, value });
      }
    };
    let onIdle = (waiting: number[]) => {
      if (
        stuck ||
        held.size === 0 ||
        !replay?.onStuck ||
        !waiting.every((id) => held.has(id))
      ) {
        return;
      }
      stuck = true;
      let calls = waiting.map((id) => held.get(id)!);
      replay.onStuck(calls).then(
        (outcome) => {
          stuck = false;
          if (outcome === 'end') {
            settle(() => reject(new RunPassEnded()));
            return;
          }
          for (let call of calls) {
            answerHeld(
              call.id,
              outcome.get(call.id) ?? {
                error: 'The run had no answer for this request',
              },
            );
          }
        },
        (error: unknown) => {
          settle(() =>
            reject(
              error instanceof Error ? error : new Error(describeError(error)),
            ),
          );
        },
      );
    };

    worker.onmessage = (event: MessageEvent<RealmRunnerResponse>) => {
      let message = event.data;
      if (message.type === 'idle') {
        onIdle(message.waiting);
        return;
      }
      if (message.type === 'call') {
        let { id, method, args } = message;
        let journaled = !!journal && !UNJOURNALED_METHODS.has(method);
        let argsJSON = journaled ? JSON.stringify(args) : '';
        if (journaled) {
          let entry = journal!.take(method, argsJSON);
          if (
            entry &&
            (entry.value !== undefined || entry.error !== undefined)
          ) {
            answer({
              type: 'callResult',
              id,
              ...(entry.error !== undefined
                ? { error: entry.error }
                : { value: entry.value }),
            });
            journalAnsweredThrough = answersPosted;
            return;
          }
          pastJournal = true;
          if (replay?.hold?.(method, args)) {
            held.set(id, { id, method, args, argsJSON });
            return;
          }
        }
        if (method === 'activity' && replaying(message.settled)) {
          answer({ type: 'callResult', id, value: 'null' });
          return;
        }
        let asksPerson = method === 'ask';
        if (asksPerson) {
          waitingOnPerson++;
          window.clearTimeout(timer);
        }
        let askedAt = Date.now();
        let done = () => {
          if (asksPerson) {
            waitingOnPerson--;
            scriptEndsAt += Date.now() - askedAt;
            if (scriptEndsAt > 0) {
              armScriptTimer();
            }
          }
        };
        onCall(method, args).then(
          (value) => {
            done();
            let extension =
              value instanceof DeadlineExtension ? value : undefined;
            let text = JSON.stringify(
              (extension ? extension.value : value) ?? null,
            );
            if (journaled) {
              journal!.record({ method, args: argsJSON, value: text });
            }
            answer({
              type: 'callResult',
              id,
              value: text,
              extendMs: extension?.ms,
            });
          },
          (error: unknown) => {
            done();
            let text = realmCallFailureText(method, args, error);
            if (journaled) {
              journal!.record({ method, args: argsJSON, error: text });
            }
            answer({
              type: 'callResult',
              id,
              error: text,
              extendMs: asksPerson ? Date.now() - askedAt : undefined,
            });
          },
        );
        return;
      }
      if (message.type === 'notify') {
        if (!replaying(message.settled)) {
          onCall(message.method, message.args).catch(() => undefined);
        } else {
          replay?.observe?.(message.method, message.args);
        }
        return;
      }
      if (message.type === 'dropped') {
        onDropped?.(message.count);
        return;
      }
      if (message.type === 'ready') {
        // The sandbox is up, so the script's own allowance starts here. The
        // extra second covers the message round trip; QuickJS enforces
        // `timeoutMs` on the script itself and reports a clearer error, so
        // this timer should only fire if the worker stops answering.
        scriptEndsAt = Date.now() + request.timeoutMs;
        armScriptTimer();
        return;
      }
      settle(() => {
        if (message.type === 'error') {
          let error = message.scriptError
            ? new RealmScriptError(message.error, message.scriptError)
            : message.realmCallFailed
              ? new RealmCallFailure(message.error)
              : new Error(message.error);
          if (message.scriptLocation) {
            scriptLocations.set(error, message.scriptLocation);
          }
          reject(error);
        } else {
          resolve(message.result);
        }
      });
    };

    worker.onerror = (event) => {
      // A worker that fails to load reports an ErrorEvent the browser has
      // stripped of message, filename and line — naming the URL we asked for
      // is then the only clue to why.
      settle(() =>
        reject(
          new Error(
            event.message ||
              `Realm runner worker failed to load from ${workerURL.href}`,
          ),
        ),
      );
    };

    answer({
      type: 'run',
      ...request,
      wasmURL: resolveAssetURL(QuickJSWasmURL).href,
    });
  });
}

// The longest path a failed call's message quotes; the rest is cut.
const MAX_QUOTED_PATH_CHARS = 200;

// What the script reads when a realm call fails: which call, on which path
// for a file call, and why, whatever the call rejected with. A rejection
// that isn't an Error, such as a realm's error document, is described from
// what it holds (`describeError`).
export function realmCallFailureText(
  method: RealmRunnerCallMethod,
  args: unknown[],
  error: unknown,
): string {
  let reason = describeError(error);
  // A reason that names the call already says which call it is, and names
  // its path where that matters.
  if (!method.startsWith('fs.') || namesCall(reason, method)) {
    return reason;
  }
  // `fs.copy` takes two paths; `fs.download` takes a URL to fetch, which can
  // carry a credential in its query, and then the path it saves to.
  let paths = (
    method === 'fs.copy'
      ? args.slice(0, 2)
      : method === 'fs.download'
        ? args.slice(1, 2)
        : args.slice(0, 1)
  )
    .filter((arg): arg is string => typeof arg === 'string')
    .map((path) =>
      JSON.stringify(
        path.length > MAX_QUOTED_PATH_CHARS
          ? `${path.slice(0, MAX_QUOTED_PATH_CHARS)}…`
          : path,
      ),
    );
  return `realm.${method}(${paths.join(', ')}) failed: ${reason}`;
}

// Whether `text` names `realm.<method>` itself, not a longer name it begins
// (`realm.fs.write` in `realm.fs.writeText`).
function namesCall(text: string, method: RealmRunnerCallMethod): boolean {
  let name = `realm.${method}`;
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    if (
      !/^(\w|\.\w)/.test(text.slice(at + name.length, at + name.length + 2))
    ) {
      return true;
    }
  }
  return false;
}
