// An automation run's commit of its overlay, and the check that asks
// whether the realm would take it, as procedures (ADR 055 §1.1, §1.3). The
// work of `POST <realm>_run-commit` and `POST <realm>_run-commit-check`. The
// commit is where a run's staged writes reach the realm; the check writes
// nothing, and is asked of every realm a run writes before any of them
// commits (ADR 026 §1.6). Both are answered on the realm ACL alone: a run's
// identity is a direct writer of its realm when its writes commit, and a
// policy grant makes no one a run's identity (ADR 026 §1.5). The realm does
// the work (see `Realm.commitRunOverlay`, `Realm.checkRunCommit`).

import { admittedRun, type Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { Refusal, RunRefusal } from '../refusal-value.ts';
import { workRefusal } from '../work-refusal.ts';

// What the realm answers a run's commit: the paths it saved and removed, or
// why it refuses.
export type RunCommitOutcome =
  | { files: string[]; removed: string[] }
  | { refused: RunRefusal };

// What the realm answers a run's check of its commit: every path the commit
// would send, removals among them, or why it would refuse.
export type RunCommitCheckOutcome =
  | { files: string[] }
  | { refused: RunRefusal };

export const RUN_COMMIT: RealmDescriptor = {
  name: 'run.commit',
  level: 'write',
  posture: {
    aclOnly: true,
    takesRunWrites: true,
    admitsOnlyRuns: {
      from: 'written-realm',
      refusal: {
        title: 'Forbidden',
        detail:
          "Only an automation run commits its overlay, in the run's own realm or in another realm the run writes",
      },
    },
  },
};

export const RUN_COMMIT_CHECK: RealmDescriptor = {
  name: 'run-commit.check',
  level: 'write',
  posture: {
    aclOnly: true,
    takesRunWrites: true,
    admitsOnlyRuns: {
      from: 'written-realm',
      refusal: {
        title: 'Forbidden',
        detail:
          "Only an automation run checks its commit, in the run's own realm or in another realm the run writes",
      },
    },
  },
};

// A refused outcome as the run's refusal; any other with the run it is for.
function answered<T extends object>(
  clearance: Clearance,
  runId: string,
  outcome: T | { refused: RunRefusal },
): (T & { runId: string }) | Refusal {
  return 'refused' in outcome
    ? workRefusal(
        clearance,
        { code: 'run-refused', error: outcome.refused },
        outcome.refused.detail,
      )
    : { runId, ...outcome };
}

export const commitRunOverlay: RealmProcedure<
  Record<string, never>,
  { runId: string; files: string[]; removed: string[] },
  Pick<RealmProcedureHost, 'commitRunOverlay'>
> = defineProcedure(RUN_COMMIT, async (_input, clearance, host) => {
  let run = admittedRun(clearance);
  return answered(clearance, run.runId, await host.commitRunOverlay(run));
});

export const checkRunCommit: RealmProcedure<
  Record<string, never>,
  { runId: string; files: string[] },
  Pick<RealmProcedureHost, 'checkRunCommit'>
> = defineProcedure(RUN_COMMIT_CHECK, async (_input, clearance, host) => {
  let run = admittedRun(clearance);
  return answered(clearance, run.runId, await host.checkRunCommit(run));
});
