import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  RELEASE_SYNC,
} from 'quickjs-emscripten';

import { describeError } from '@cardstack/runtime-common/describe-error';
import {
  describeScriptError,
  REALM_RUNNER_SCRIPT_FILE_NAME,
  REALM_RUNNER_WRAPPER_LINES,
  wrapRealmRunnerScript,
} from '@cardstack/runtime-common/realm-runner-script';

import {
  FOUND_CARD_SHAPE,
  MAX_MILESTONE_CHARS,
  MAX_MILESTONES,
  MAX_TASK_CHARS,
  MAX_RUN_NOTIFICATION_CHARS,
  MAX_RUN_NOTIFICATIONS,
  NOTIFY_METHODS,
  sandboxMemoryBytes,
  surfaceMethods,
} from './surfaces';

import type {
  RealmScriptErrorInfo,
  RealmScriptLocation,
  RealmRunnerCallMethod,
  RealmRunnerRequest,
  RealmRunnerResponse,
} from './types';
import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSWASMModule,
} from 'quickjs-emscripten';

// The script's file name as a pattern, for finding its frames in a stack.
const SCRIPT_FILE_PATTERN = REALM_RUNNER_SCRIPT_FILE_NAME.replace(
  /[.*+?^${}()|[\]\\]/g,
  '\\$&',
);

const worker = globalThis as unknown as {
  onmessage: ((event: MessageEvent<RealmRunnerRequest>) => void) | null;
  postMessage(message: RealmRunnerResponse): void;
};

// The host posts `run` as soon as it creates the worker, so loading QuickJS
// here costs no more than loading it at startup. Announcing `ready` lets the
// caller time the submitted script alone; startup can take seconds on a cold
// cache and is not the script's cost to bear.
async function loadQuickJS(wasmURL: string): Promise<QuickJSWASMModule> {
  try {
    let QuickJS = await newQuickJSWASMModuleFromVariant(
      newVariant(RELEASE_SYNC, { wasmLocation: wasmURL }),
    );
    worker.postMessage({ type: 'ready' });
    return QuickJS;
  } catch (error) {
    throw new Error(
      `Realm runner failed to load QuickJS: ${describeError(error)}`,
      { cause: error },
    );
  }
}

// The guest sees only `realm`, and on surfaces that have them, `room` and
// `console`. Each method is a thin wrapper that hands its arguments to the
// host and parses the host's JSON answer; the host does the work and the
// checks, so nothing here is trusted. Every method is defined here, and the
// surface's list (`__methods`) keeps those it names: a group left with no
// method, such as `room` on the automation surface, is not defined at all.
//
// Progress and console methods are one-way (`__hostNotify`): they return
// nothing, so a script needn't await them, and a run doesn't fail for a
// `console.log` it didn't await. Their arguments are checked here, where a
// bad one can still throw in the script.
const BOOTSTRAP = `
  (() => {
    const hostCall = globalThis.__hostCall;
    const hostNotify = globalThis.__hostNotify;
    const allowed = new Set(JSON.parse(globalThis.__methods));
    const automation =
      globalThis.__automation === undefined
        ? undefined
        : JSON.parse(globalThis.__automation);
    const realmURL = globalThis.__realmURL;
    for (const name of [
      '__hostCall',
      '__hostNotify',
      '__methods',
      '__automation',
      '__realmURL',
    ]) {
      delete globalThis[name];
    }
    const call = async (method, args) =>
      JSON.parse(await hostCall(method, JSON.stringify(args)));
    const notify = (method, args) => {
      hostNotify(method, JSON.stringify(args));
    };
    const deepFreeze = (value) => {
      if (value !== null && typeof value === 'object') {
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
      }
      return value;
    };
    // A card that realm.cards.get or realm.cards.search answers is the card
    // itself, with its fields at the top level, not the document of its
    // .json file. Reading .data from one throws and names the shape, where it
    // would otherwise be undefined and the card would read as missing. The
    // getter is on the card's prototype, not the card, so the card's own keys
    // are its fields alone: it serializes, spreads, copies and goes back into
    // a realm call without .data, and it has no own property named data.
    const cardPrototype = (answers) =>
      Object.freeze(
        Object.create(Object.prototype, {
          data: {
            get() {
              throw new TypeError(
                answers +
                  ': ${FOUND_CARD_SHAPE}. There is no .data; read its fields from .attributes and its links from .relationships',
              );
            },
          },
        }),
      );
    const gotCard = cardPrototype('realm.cards.get returns the card itself');
    const foundCard = cardPrototype(
      'realm.cards.search returns each card itself',
    );
    const withoutData = (card, prototype) => {
      if (card !== null && typeof card === 'object') {
        Object.setPrototypeOf(card, prototype);
      }
      return card;
    };
    const onSurface = (methods, prefix) => {
      const kept = {};
      for (const [key, value] of Object.entries(methods)) {
        const name = prefix + key;
        if (typeof value === 'function') {
          if (allowed.has(name)) {
            // A method may carry methods of its own, each kept only when its
            // own name is on the surface.
            const own = Object.entries(value);
            if (own.length === 0) {
              kept[key] = value;
            } else {
              const method = (...args) => value(...args);
              for (const [subKey, sub] of own) {
                if (typeof sub === 'function' && allowed.has(name + '.' + subKey)) {
                  method[subKey] = sub;
                }
              }
              kept[key] = Object.freeze(method);
            }
          }
        } else {
          const group = onSurface(value, name + '.');
          if (Object.keys(group).length > 0) {
            kept[key] = group;
          }
        }
      }
      return Object.freeze(kept);
    };
    const milestoneName = (name, method) => {
      if (typeof name !== 'string' || !name.trim() || name.length > ${MAX_MILESTONE_CHARS}) {
        throw new TypeError(
          'realm.progress.' + method + ' expects milestone names of 1 to ${MAX_MILESTONE_CHARS} characters',
        );
      }
      return name.trim();
    };
    const taskText = (text) => {
      if (typeof text !== 'string' || !text.trim() || text.length > ${MAX_TASK_CHARS}) {
        throw new TypeError(
          'realm.progress.task expects a task of 1 to ${MAX_TASK_CHARS} characters',
        );
      }
      return text.trim();
    };
    // A task belongs to the milestone the script is in, so the script marks
    // one first. realm.progress.count records nothing: a run says once in
    // its log that tasks take its place, and the script runs on.
    let inMilestone = false;
    let countRetired = false;
    // The script's own line that made the call: the first frame of the
    // script in the stack, less the line the wrapper adds above it.
    const scriptLine = () => {
      const found = /${SCRIPT_FILE_PATTERN}:(\\d+)/.exec(new Error().stack ?? '');
      return found ? Number(found[1]) - ${REALM_RUNNER_WRAPPER_LINES} : null;
    };
    const show = (value) => {
      if (typeof value === 'string') {
        return value;
      }
      if (value instanceof Error) {
        return value.name + ': ' + value.message;
      }
      try {
        const text = JSON.stringify(value);
        return text === undefined ? String(value) : text;
      } catch {
        return String(value);
      }
    };
    const log = (level) => (...values) => {
      notify('console.' + level, [values.map(show).join(' '), scriptLine()]);
    };
    globalThis.realm = Object.freeze({
      current: deepFreeze({
        url: realmURL,
        ...(automation === undefined ? {} : { automation }),
      }),
      ...onSurface(
        {
          fs: {
            readText: (path) => call('fs.readText', [path]),
            exists: (path) => call('fs.exists', [path]),
            list: (path) => call('fs.list', [path]),
            replace: (path, search, replacement) =>
              call('fs.replace', [path, search, replacement]),
            writeText: (path, content) => call('fs.writeText', [path, content]),
            copy: (fromPath, toPath) => call('fs.copy', [fromPath, toPath]),
            writeBytes: (path, base64) => call('fs.writeBytes', [path, base64]),
            delete: (path) => call('fs.delete', [path]),
            download: (sourceUrl, path) =>
              call('fs.download', [sourceUrl, path]),
          },
          cards: {
            search: async (query) => {
              const found = await call('cards.search', [query]);
              for (const card of found?.cards ?? []) {
                withoutData(card, foundCard);
              }
              return found;
            },
            get: async (path) =>
              withoutData(await call('cards.get', [path]), gotCard),
            update: (path, attributes) =>
              call('cards.update', [path, attributes]),
          },
          operations: {
            invoke: (path, name, payload, options) =>
              call('operations.invoke', [path, name, payload, options]),
            invokeBatchOperation: (entries) => call('operations.invokeBatchOperation', [entries]),
            capabilities: (checks) => call('operations.capabilities', [checks]),
          },
          entries: {
            search: (query, options) =>
              call('entries.search', [query, options ?? {}]),
          },
          capture: (path, options) => call('capture', [path, options ?? {}]),
          images: {
            generate: (options) => call('images.generate', [options ?? {}]),
          },
          workspaces: {
            create: (options) => call('workspaces.create', [options ?? {}]),
            delete: (url) => call('workspaces.delete', [url]),
          },
          hostURLs: {
            mount: (options) => call('hostURLs.mount', [options ?? {}]),
            unmount: (url) => call('hostURLs.unmount', [url]),
          },
          automations: {
            estimate: (path) => call('automations.estimate', [path]),
            preview: (path) => call('automations.preview', [path]),
            runNow: (path) => call('automations.runNow', [path]),
            switchOn: (path) => call('automations.switchOn', [path]),
            readRun: (run) => call('automations.readRun', [run]),
            readPreviewFile: (run, path, realm) =>
              call(
                'automations.readPreviewFile',
                realm === undefined ? [run, path] : [run, path, realm],
              ),
          },
          ui: {
            switchSubmode: (submode) => call('ui.switchSubmode', [submode]),
            openFile: (path) => call('ui.openFile', [path]),
            previewFormat: (path, format) =>
              call('ui.previewFormat', [path, format]),
            openWorkspace: () => call('ui.openWorkspace', []),
          },
          index: {
            invalidate: (paths) => call('index.invalidate', [paths]),
            reindex: () => call('index.reindex', []),
            fullReindex: () => call('index.fullReindex', []),
            cancelJob: () => call('index.cancelJob', []),
          },
          web: {
            search: (query, options) =>
              call('web.search', [query, options ?? {}]),
            read: (url, options) => call('web.read', [url, options ?? {}]),
          },
          resolve: (request) => call('resolve', [request ?? {}]),
          transform: (input, source, options) =>
            call('transform', [input ?? null, source, options ?? {}]),
          activity: (details) => call('activity', [details ?? {}]),
          plan: (steps) => call('plan', [steps]),
          ask: (request) => call('ask', [request ?? {}]),
          progress: {
            plan: (names) => {
              if (
                !Array.isArray(names) ||
                names.length === 0 ||
                names.length > ${MAX_MILESTONES}
              ) {
                throw new TypeError(
                  'realm.progress.plan expects 1 to ${MAX_MILESTONES} milestone names',
                );
              }
              notify('progress.plan', [
                names.map((name) => milestoneName(name, 'plan')),
              ]);
            },
            milestone: (name) => {
              notify('progress.milestone', [milestoneName(name, 'milestone')]);
              inMilestone = true;
            },
            task: (text) => {
              const task = taskText(text);
              if (!inMilestone) {
                throw new TypeError(
                  'realm.progress.task reports a task inside a milestone: call realm.progress.milestone first',
                );
              }
              notify('progress.task', [task]);
            },
            count: () => {
              if (!countRetired) {
                countRetired = true;
                notify('console.warn', [
                  'realm.progress.count records nothing. Report each notable task inside a milestone with realm.progress.task instead.',
                  scriptLine(),
                ]);
              }
            },
          },
        },
        '',
      ),
    });
    const room = onSurface(
      {
        enableSkills: (ids) => call('room.enableSkills', [ids]),
        disableSkills: (ids) => call('room.disableSkills', [ids]),
        setModel: (model) => call('room.setModel', [model]),
        credits: () => call('room.credits', []),
      },
      'room.',
    );
    if (Object.keys(room).length > 0) {
      globalThis.room = room;
    }
    const console = onSurface(
      {
        log: log('log'),
        info: log('info'),
        warn: log('warn'),
        error: log('error'),
      },
      'console.',
    );
    if (Object.keys(console).length > 0) {
      globalThis.console = console;
    }
  })();
`;

// The name a realm call's error has in the script, so a run can tell a call
// that failed from an error the script threw. `instanceof Error` still holds,
// and its message is the call's.
const REALM_CALL_ERROR_NAME = 'RealmCallError';

// What a realm call's error that the script let through throws out of the
// run, so the host learns the call failed the run.
class RealmCallEscaped extends Error {}

// What a script error throws out of the run, so the host learns which error
// it was, where, and whether the script got to run at all.
class ScriptFailure extends Error {
  constructor(
    message: string,
    readonly info: RealmScriptErrorInfo,
  ) {
    super(message);
  }
}

// Moves the script's clock by `offsetMs`: `Date.now()`, `new Date()` and
// `Date()` read the shifted time, and a Date made from a given time is
// that time. A later pass of a run reads the time its first pass started,
// plus the time it has spent itself (ADR 030 §1.6).
function shiftedClock(offsetMs: number): string {
  return `
    (() => {
      const RealDate = Date;
      const offset = ${Number(offsetMs)};
      const now = () => RealDate.now() + offset;
      function ShiftedDate(...args) {
        if (!new.target) {
          return new RealDate(now()).toString();
        }
        return args.length === 0 ? new RealDate(now()) : new RealDate(...args);
      }
      ShiftedDate.prototype = RealDate.prototype;
      ShiftedDate.now = now;
      ShiftedDate.parse = RealDate.parse;
      ShiftedDate.UTC = RealDate.UTC;
      Object.defineProperty(RealDate.prototype, 'constructor', {
        value: ShiftedDate,
        writable: true,
        configurable: true,
      });
      globalThis.Date = ShiftedDate;
    })();
  `;
}

// The script location of each error the script threw (see `scriptLocation`).
const locations = new WeakMap<object, RealmScriptLocation>();

function located(error: Error, dumped: unknown, code: string): Error {
  let location = scriptLocation(dumped, code);
  if (location) {
    locations.set(error, location);
  }
  return error;
}

function scriptFailure(
  dumped: unknown,
  code: string,
  phase: RealmScriptErrorInfo['phase'],
): Error {
  let error = (dumped ?? {}) as {
    name?: string;
    message?: string;
    lineNumber?: number;
    stack?: string;
  };
  let message = describeScriptError(dumped, code);
  let name = error.name ?? 'Error';
  // QuickJS's own InternalError is the engine stopping the script (an
  // interrupt at its time limit, memory or stack), and a realm call's error
  // that the script let through is the call failing the run. Neither is
  // something the script threw. Anything else, including an error the script
  // throws itself, is the script's error and keeps its line.
  if (name === REALM_CALL_ERROR_NAME) {
    return new RealmCallEscaped(message);
  }
  if (name === 'InternalError') {
    return new Error(message);
  }
  let line = scriptLineOf(error, code);
  return new ScriptFailure(message, {
    name,
    message:
      typeof error.message === 'string' ? error.message : describeError(dumped),
    ...(line !== undefined ? { line } : {}),
    phase,
  });
}

// The line of its own script an error points at. QuickJS gives an error it
// raises a `lineNumber`, kept as it is. An error the script constructs
// itself carries its line only in its stack, whose frames in the script's
// file include the wrapper's own call to the script: only a frame on one of
// the script's lines counts, and the first such frame is where it was thrown.
function scriptLineOf(
  error: { lineNumber?: number; stack?: string },
  code: string,
): number | undefined {
  let lineCount = code.split('\n').length;
  let onScript = (wrapped: number) => {
    let line = wrapped - REALM_RUNNER_WRAPPER_LINES;
    return line >= 1 && line <= lineCount ? line : undefined;
  };
  if (typeof error.lineNumber === 'number') {
    return error.lineNumber - REALM_RUNNER_WRAPPER_LINES;
  }
  for (let found of (error.stack ?? '').matchAll(
    new RegExp(`${SCRIPT_FILE_PATTERN}:(\\d+)`, 'g'),
  )) {
    let line = onScript(Number(found[1]));
    if (line !== undefined) {
      return line;
    }
  }
  return undefined;
}

// Where a dumped error came from in the script: its stack's frames in the
// script, each naming the script's own line, and the first of those lines.
// Frames outside the script's own lines (the bootstrap's, and the wrapper's
// call to the script) are left out.
function scriptLocation(
  dumped: unknown,
  code: string,
): RealmScriptLocation | undefined {
  let error = (dumped ?? {}) as { stack?: unknown; lineNumber?: unknown };
  let scriptLines = code.split('\n').length;
  let inScript = (line: number) => line >= 1 && line <= scriptLines;
  let frame = new RegExp(`${SCRIPT_FILE_PATTERN}:(\\d+)(?::\\d+)?`);
  let frames: { text: string; line: number }[] = [];
  if (typeof error.stack === 'string') {
    for (let text of error.stack.split('\n')) {
      let found = frame.exec(text);
      if (!found) {
        continue;
      }
      let line = Number(found[1]) - REALM_RUNNER_WRAPPER_LINES;
      if (inScript(line)) {
        frames.push({
          text: text.replace(frame, `script line ${line}`),
          line,
        });
      }
    }
  }
  let lineNumber =
    typeof error.lineNumber === 'number'
      ? error.lineNumber - REALM_RUNNER_WRAPPER_LINES
      : undefined;
  let line =
    frames[0]?.line ??
    (lineNumber !== undefined && inScript(lineNumber) ? lineNumber : undefined);
  if (line === undefined && frames.length === 0) {
    return undefined;
  }
  return {
    ...(line !== undefined ? { line } : {}),
    ...(frames.length > 0
      ? { stack: frames.map(({ text }) => text).join('\n') }
      : {}),
  };
}

// A worker runs one script. These hold that run's open host calls so a
// `callResult` can settle the guest promise that is waiting for it.
let vm: QuickJSContext | undefined;
let drain: (() => void) | undefined;
let pending = new Map<number, QuickJSDeferredPromise>();
// When the script must stop. Time a call spent waiting on a person
// (realm.ask) does not count: its answer moves this out.
let deadlineAt = 0;
let nextCallId = 1;
// One-way calls posted, the characters of their arguments, and those dropped
// past the run's limit. They are dropped here, before they are posted, so a
// script looping on `console.log` can't fill the tab with messages.
let notified = 0;
let notifiedChars = 0;
let dropped = 0;
// The `callResult` messages handed to the script so far, which each call
// and one-way call reports (`settled`).
let settled = 0;

function reportDropped() {
  if (dropped > 0) {
    worker.postMessage({ type: 'dropped', count: dropped });
  }
}

function settleCall(
  request: Extract<RealmRunnerRequest, { type: 'callResult' }>,
) {
  let deferred = pending.get(request.id);
  if (!deferred || !vm) {
    return;
  }
  pending.delete(request.id);
  if (request.extendMs) {
    deadlineAt += request.extendMs;
  }
  if (request.error !== undefined) {
    let error = vm.newError({
      name: REALM_CALL_ERROR_NAME,
      message: request.error,
    });
    deferred.reject(error);
    error.dispose();
  } else {
    let value = vm.newString(request.value ?? 'null');
    deferred.resolve(value);
    value.dispose();
  }
  deferred.dispose();
  drain?.();
  reportIdle();
}

// Tells the host which calls the script is waiting on, once QuickJS has run
// every job it can: a run whose script waits on nothing but AI requests can
// send them as one batch (ADR 030 §1.2). Messages keep their order, so every
// call the drain made reaches the host before this does.
function reportIdle() {
  if (vm && pending.size > 0) {
    worker.postMessage({ type: 'idle', waiting: [...pending.keys()] });
  }
}

worker.onmessage = async (event: MessageEvent<RealmRunnerRequest>) => {
  let request = event.data;
  if (request.type === 'callResult') {
    settled += 1;
    try {
      settleCall(request);
    } catch (error) {
      worker.postMessage({
        type: 'error',
        error: describeError(error),
      });
    }
    return;
  }
  if (request.type !== 'run' || vm) {
    return;
  }

  try {
    let QuickJS = await loadQuickJS(request.wasmURL);
    let runtime = QuickJS.newRuntime();
    let surface = request.surface ?? 'interactive';
    runtime.setMemoryLimit(sandboxMemoryBytes(surface));
    runtime.setMaxStackSize(512 * 1024);
    deadlineAt = Date.now() + request.timeoutMs;
    runtime.setInterruptHandler(() => Date.now() > deadlineAt);
    let context = runtime.newContext();
    vm = context;
    // `resolvePromise` bridges a guest promise to a native one, but QuickJS
    // only moves a promise along when its job queue is drained. Drain after
    // the script starts and after every host answer.
    drain = () => {
      while (runtime.hasPendingJob()) {
        context.unwrapResult(runtime.executePendingJobs());
      }
    };

    let methods = surfaceMethods(surface);
    let hostCall = context.newFunction(
      '__hostCall',
      (methodHandle, argsHandle) => {
        let method = context.getString(methodHandle) as RealmRunnerCallMethod;
        if (!methods.has(method) || NOTIFY_METHODS.has(method)) {
          throw new Error(`Unknown realm call: ${method}`);
        }
        let args = JSON.parse(context.getString(argsHandle)) as unknown[];
        let deferred = context.newPromise();
        let id = nextCallId++;
        pending.set(id, deferred);
        worker.postMessage({ type: 'call', id, method, args, settled });
        return deferred.handle;
      },
    );
    context.setProp(context.global, '__hostCall', hostCall);
    hostCall.dispose();
    let hostNotify = context.newFunction(
      '__hostNotify',
      (methodHandle, argsHandle) => {
        let method = context.getString(methodHandle) as RealmRunnerCallMethod;
        if (!methods.has(method) || !NOTIFY_METHODS.has(method)) {
          throw new Error(`Unknown realm call: ${method}`);
        }
        let argsJSON = context.getString(argsHandle);
        if (
          notified >= MAX_RUN_NOTIFICATIONS ||
          notifiedChars + argsJSON.length > MAX_RUN_NOTIFICATION_CHARS
        ) {
          dropped += 1;
          if (dropped === 1) {
            reportDropped();
          }
          return;
        }
        notified += 1;
        notifiedChars += argsJSON.length;
        let args = JSON.parse(argsJSON) as unknown[];
        worker.postMessage({ type: 'notify', method, args, settled });
      },
    );
    context.setProp(context.global, '__hostNotify', hostNotify);
    hostNotify.dispose();
    for (let [name, value] of Object.entries({
      __realmURL: request.realmURL,
      __methods: JSON.stringify([...methods]),
      ...(surface === 'automation' && request.automation
        ? { __automation: JSON.stringify(request.automation) }
        : {}),
    })) {
      let handle = context.newString(value);
      context.setProp(context.global, name, handle);
      handle.dispose();
    }
    context.unwrapResult(context.evalCode(BOOTSTRAP)).dispose();
    if (request.clockOffsetMs) {
      context
        .unwrapResult(context.evalCode(shiftedClock(request.clockOffsetMs)))
        .dispose();
    }

    let evaluated = context.evalCode(
      wrapRealmRunnerScript(request.code),
      REALM_RUNNER_SCRIPT_FILE_NAME,
    );
    if (evaluated.error) {
      let dumped = context.dump(evaluated.error);
      evaluated.error.dispose();
      throw located(
        scriptFailure(dumped, request.code, 'compile'),
        dumped,
        request.code,
      );
    }
    let promise = evaluated.value;
    let resolvedPromise = context.resolvePromise(promise);
    drain();
    reportIdle();
    let resolved = await resolvedPromise;
    promise.dispose();
    if (resolved.error) {
      let dumped = context.dump(resolved.error);
      resolved.error.dispose();
      throw located(
        scriptFailure(dumped, request.code, 'run'),
        dumped,
        request.code,
      );
    }
    let value = resolved.value;
    let scriptResult = JSON.stringify(context.dump(value)) ?? '';
    value.dispose();
    if (pending.size > 0) {
      // A realm call the script did not await would still be running when the
      // run is reported. Fail the run; the host stops its session, so such a
      // write is not saved behind the report.
      throw new Error(
        'The script returned before all realm calls finished; await every realm call',
      );
    }
    reportDropped();
    worker.postMessage({ type: 'success', result: { scriptResult } });
  } catch (error) {
    reportDropped();
    let location = locations.get(error as object);
    worker.postMessage({
      type: 'error',
      error: describeError(error),
      ...(error instanceof ScriptFailure ? { scriptError: error.info } : {}),
      ...(location ? { scriptLocation: location } : {}),
      ...(error instanceof RealmCallEscaped ? { realmCallFailed: true } : {}),
    });
  }
  // The caller terminates the worker once it has an answer, which frees the
  // runtime with it, so the handles are not disposed one by one here.
};
