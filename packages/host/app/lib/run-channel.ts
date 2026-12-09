import { RUN_CHANNEL_GLOBAL } from '@cardstack/runtime-common/command-request-storage';

// The prerender server's way into a tab that page code in the tab can't use
// (ADR 025 §1.4). The modules a run's cards load run as page code in the
// tab: they can write any element of the page, read and write its
// localStorage, and import the host tools the loader shims. So neither the
// page nor its storage can tell the prerender server how a run's script
// ended, or hand the host a run's request.
//
// This module offers the channel as a global while the app boots. The
// prerender server takes a handle to it and deletes the global as soon as the
// tab reaches the standby route, before the tab loads any card module, and
// calls it through that handle from then on. The state behind it lives in
// this module, which the loader doesn't shim, so page code reaches neither.
//
// - `deliver` hands the host an automation run's request, which the
//   command-runner route takes in place of a stored request. A delivery
//   starts a new run in the tab, so it drops whatever an earlier run left:
//   an untaken request, or a report nobody read.
// - The route arms the run's tool, and only an armed tool's report counts:
//   page code can construct and run the automation tool itself, and its
//   report reaches nothing.
// - `ended` answers, once, how the run's script ended, as its tool reported
//   it: `complete` (the script finished, with every write it made staged),
//   `waiting` (the pass sent its AI requests as a batch, with every write it
//   made staged), or null when the tool reported neither.

export type RunScriptEnd = 'complete' | 'waiting';

export interface DeliveredRunRequest {
  nonce: string;
  request: unknown;
}

const delivered = new Map<string, DeliveredRunRequest>();
const ended = new Map<string, RunScriptEnd>();
const armed = new WeakMap<object, string>();

const channel = Object.freeze(
  Object.assign(Object.create(null) as object, {
    deliver(requestId: string, nonce: string, request: unknown): void {
      delivered.clear();
      ended.clear();
      delivered.set(String(requestId), { nonce: String(nonce), request });
    },
    ended(requestId: string): RunScriptEnd | null {
      let end = ended.get(String(requestId)) ?? null;
      ended.delete(String(requestId));
      return end;
    },
  }),
);

Object.defineProperty(globalThis, RUN_CHANNEL_GLOBAL, {
  value: channel,
  configurable: true,
  enumerable: false,
  writable: false,
});

// The request the prerender server delivered under `requestId`, removed as
// it is taken.
export function takeDeliveredRunRequest(
  requestId: string,
): DeliveredRunRequest | undefined {
  let request = delivered.get(requestId);
  delivered.delete(requestId);
  return request;
}

// Makes `tool` the one whose report says how the run delivered under
// `requestId` ended.
export function armRunEnd(tool: object, requestId: string): void {
  armed.set(tool, requestId);
}

// Says how the script of the run `tool` was armed for ended. A tool the
// command-runner route didn't arm reports nothing, and an armed tool reports
// once.
export function reportRunEnd(tool: object, end: RunScriptEnd): void {
  let requestId = armed.get(tool);
  if (requestId === undefined) {
    return;
  }
  armed.delete(tool);
  ended.set(requestId, end);
}
