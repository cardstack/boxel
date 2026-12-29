// `runState`: whether an automation run is still running, as a procedure
// (ADR 055 §1.1, §1.3). The work of `GET <realm>_run-state`, which the run's
// tab asks while its script runs. Clear admits the run's call only while the
// run's row lets its calls through, so a run that was canceled, paused or
// taken over is refused there as on every other call, and its tab stops the
// script. A run Clear admits is running.

import { admittedRun } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

export const RUN_STATE: RealmDescriptor = {
  name: 'run-state.read',
  level: 'read',
  posture: {
    aclOnly: true,
    admitsOnlyRuns: {
      from: 'own-realm',
      refusal: {
        detail:
          "Only an automation run asks whether it is running, in the run's own realm",
      },
    },
  },
};

// The run that asked, which is running.
export const runState: RealmProcedure<
  Record<string, never>,
  { runId: string },
  Pick<RealmProcedureHost, never>
> = defineProcedure(RUN_STATE, async (_input, clearance) => ({
  runId: admittedRun(clearance).runId,
}));
