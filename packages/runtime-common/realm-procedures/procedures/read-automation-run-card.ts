// `readAutomationRunCard`: one run of an automation as a read-only
// AutomationRun card, as a procedure (ADR 055 §1.1, §1.3). The work of the
// run card route (`GET <realm>_automation-runs/<run id>` with
// `application/vnd.card+json`). The route serves it through `Realm.serve`,
// and an in-process caller runs it through `Realm.execute`, each under the
// clearance the realm's Clear granted the call.
//
// The card is built from the run's server row rather than from the index
// (see `answerAutomationRunCard`), and only a direct writer of the realm is
// shown it, as only a direct writer is listed the runs. Anyone else, a run of
// another realm, no such run and an id that isn't a run's are all told there
// is no such card, never refused with a 401 or 403: the host fails whatever
// else it is rendering on those.

import type { LooseSingleCardDocument } from '../../index.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type { Refusal } from '../refusal-value.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import { AUTOMATION_VIEW, automationViewer } from './automation-views.ts';

export interface ReadAutomationRunCardInput {
  // The URL the call named, which a refusal names.
  url: string;
  // The run's id, from the path.
  runId: string;
}

// The automation views' posture (`AUTOMATION_VIEW`): a caller who isn't a
// direct writer is told there is no such card rather than refused.
export const READ_AUTOMATION_RUN_CARD: RealmDescriptor = {
  name: 'automation-run-card.read',
  level: 'read',
  posture: AUTOMATION_VIEW,
};

// What the procedure reads of the realm.
type Reads = Pick<RealmProcedureHost, 'automationRunCard'>;

export const readAutomationRunCard: RealmProcedure<
  ReadAutomationRunCardInput,
  LooseSingleCardDocument,
  Reads
> = defineProcedure(READ_AUTOMATION_RUN_CARD, read);

async function read(
  { url, runId }: ReadAutomationRunCardInput,
  clearance: Clearance,
  host: Reads,
): Promise<LooseSingleCardDocument | Refusal> {
  // A run's own call reads as the run, which is shown no run's card.
  let viewer =
    clearance.requester.kind === 'user'
      ? automationViewer(clearance)
      : undefined;
  let answer = viewer ? await host.automationRunCard(runId, viewer) : undefined;
  if (!answer) {
    return {
      refusal: true,
      kind: 'final',
      reason: { code: 'not-found', id: url },
      requester: clearance.requester,
      ...(clearance.effectiveUser
        ? { effectiveUser: clearance.effectiveUser }
        : {}),
      message: `${url} not found`,
    };
  }
  return answer;
}
