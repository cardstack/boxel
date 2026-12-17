// Test-only controls over a running `Historian`, for fault injection. Nothing
// in the process the service runs calls the `__testOnly` functions, so the
// controls they set are only ever present in a test.
//
// * `__testOnlyBefore(historian, step, hook)` runs `hook` before `step` in
//   every recorder the historian starts (`RecorderStep`). A hook that waits
//   holds the recorder at that step; a hook that throws stops the recorder
//   there, which fails the task, as a crash would. A crash is then simulated
//   by discarding the historian and starting a new one from Postgres.
// * `__testOnlyClock(historian, clock)` replaces the time the historian ticks
//   its recorders with, which is what closes a group whose newest event has
//   no later event yet: the quiet period, the maximum age and the push
//   timeout. `clock` is given the database's time and returns the time to
//   tick with. A recorder's clock never goes back, so a clock that holds
//   groups open (returns 0) has to be set before the historian first ticks;
//   returning the database's time, or a time past a limit, closes them.

import type { Historian } from './historian.ts';
import type { RecordedRealm } from './realms.ts';
import type { RecorderStep } from './recorder.ts';

export type StepHook = (
  step: RecorderStep,
  realm: Pick<RecordedRealm, 'id' | 'url'>,
) => Promise<void> | void;

export type TickClock = (databaseTime: number) => number;

export interface TestControls {
  before: Map<RecorderStep, StepHook>;
  clock?: TickClock;
}

const controls = new WeakMap<Historian, TestControls>();

function controlsOf(historian: Historian): TestControls {
  let found = controls.get(historian);
  if (!found) {
    found = { before: new Map() };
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

// Ticks the historian's recorders with `clock`'s time; `undefined` restores
// the database's.
export function __testOnlyClock(
  historian: Historian,
  clock: TickClock | undefined,
): void {
  controlsOf(historian).clock = clock;
}
