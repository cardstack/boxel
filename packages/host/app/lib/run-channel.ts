import { RUN_CHANNEL_GLOBAL } from '@cardstack/runtime-common/command-request-storage';

// The prerender server's way into a tab that page code in the tab can't use
// (ADR 025 §1.4). The modules a run's cards load run as page code in the
// tab: they can write any element of the page, read and write its
// localStorage, and import the host tools the loader shims. So neither the
// page nor its storage can tell the prerender server that a run's script
// finished, or hand the host a run's request.
//
// This module offers the channel as a global while the app boots. The
// prerender server takes a handle to it and deletes the global as soon as the
// tab reaches the standby route, before the tab loads any card module, and
// calls it through that handle from then on. The state behind it lives in
// this module, which the loader doesn't shim, so page code reaches neither.
//
// - `deliver` hands the host an automation run's request, which the
//   command-runner route takes in place of a stored request.
// - The route arms the run's tool, and only an armed tool's report counts:
//   page code can construct and run the automation tool itself, and its
//   report reaches nothing.
// - `finished` answers, once, whether the run's script finished and every
//   write it made was staged.

export interface DeliveredRunRequest {
  nonce: string;
  request: unknown;
}

const delivered = new Map<string, DeliveredRunRequest>();
const finished = new Set<string>();
const armed = new WeakMap<object, string>();

const channel = Object.freeze(
  Object.assign(Object.create(null) as object, {
    deliver(requestId: string, nonce: string, request: unknown): void {
      delivered.set(String(requestId), { nonce: String(nonce), request });
    },
    finished(nonce: string): boolean {
      return finished.delete(String(nonce));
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

// Makes `tool` the one whose report says that the run with `nonce` finished.
export function armRunFinish(tool: object, nonce: string): void {
  armed.set(tool, nonce);
}

// Says that the run `tool` was armed for finished its script, with every
// write it made staged. A tool the command-runner route didn't arm reports
// nothing.
export function reportRunFinished(tool: object): void {
  let nonce = armed.get(tool);
  if (nonce === undefined) {
    return;
  }
  armed.delete(tool);
  finished.add(nonce);
}
