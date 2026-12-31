// `admitRunOperations`: an automation run's admission of the operations its
// automation declares, as a procedure (ADR 055 §1.1, §1.3). The work of
// `GET <realm>_run-admission`, which the worker asks with the run's token
// before the script runs. It reads nothing of the realm's files, and each
// operation is checked as the run's identity, the way that operation's call
// would be (see `Realm.admitRunOperations`).

import type { RunAdmissionAnswer } from '../../automation-admission-route.ts';
import { admittedRun } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

export const RUN_ADMISSION: RealmDescriptor = {
  name: 'run-operations.admit',
  level: 'read',
  posture: {
    aclOnly: true,
    admitsOnlyRuns: {
      from: 'own-realm',
      refusal: {
        title: 'Forbidden',
        detail: "Only an automation run is admitted, in the run's own realm",
      },
    },
  },
};

// The run admitted, and the realm's answer: the first refusal among its
// declared operations, or none.
export interface RunAdmitted {
  runId: string;
  answer: RunAdmissionAnswer;
}

export const admitRunOperations: RealmProcedure<
  Record<string, never>,
  RunAdmitted,
  Pick<RealmProcedureHost, 'admitRunOperations'>
> = defineProcedure(RUN_ADMISSION, async (_input, clearance, host) => {
  let run = admittedRun(clearance);
  return { runId: run.runId, answer: await host.admitRunOperations(run) };
});
