// Test-only controls over a running `Historian`, for fault injection. Nothing
// in the process the service runs calls the `__testOnly` functions, so the
// controls they set are only ever present in a test.
//
// `__testOnlyBefore(historian, step, hook)` runs `hook` before `step` in every
// recorder the historian starts (`RecorderStep`). A hook that waits holds the
// recorder at that step; a hook that throws stops the recorder there, which
// fails the task, as a crash would. A crash is then simulated by discarding
// the historian and starting a new one from Postgres.
//
// `__testOnlyAdvanceClock(historian, ms)` moves the time the historian ticks
// its recorders with `ms` ahead of the database's, so a test can reach a
// grouping deadline, such as the push timeout, without waiting for it.

import type { Historian } from './historian.ts';
import type { RecordedRealm } from './realms.ts';
import type { RecorderStep } from './recorder.ts';

export type StepHook = (
  step: RecorderStep,
  realm: Pick<RecordedRealm, 'id' | 'url'>,
) => Promise<void> | void;

export interface TestControls {
  before: Map<RecorderStep, StepHook>;
  clockOffsetMs: number;
}

const controls = new WeakMap<Historian, TestControls>();

function controlsOf(historian: Historian): TestControls {
  let found = controls.get(historian);
  if (!found) {
    found = { before: new Map(), clockOffsetMs: 0 };
    controls.set(historian, found);
  }
  return found;
}

// The controls a test set on `historian`, or undefined when it set none.
export function testControlsOf(historian: Historian): TestControls | undefined {
  return controls.get(historian);
}

// Runs `hook` before `step` in each of the historian's recorders, in place of
// any hook set before for that step; `undefined` removes it.
export function __testOnlyBefore(
  historian: Historian,
  step: RecorderStep,
  hook: StepHook | undefined,
): void {
  if (hook) {
    controlsOf(historian).before.set(step, hook);
  } else {
    controls.get(historian)?.before.delete(step);
  }
}

// Moves the historian's clock `ms` further ahead of the database's.
export function __testOnlyAdvanceClock(historian: Historian, ms: number): void {
  controlsOf(historian).clockOffsetMs += ms;
}
