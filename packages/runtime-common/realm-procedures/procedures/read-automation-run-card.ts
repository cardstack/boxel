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

import { ANONYMOUS_AUTOMATION_VIEW } from '../../anonymous-admission.ts';
import type { LooseSingleCardDocument } from '../../index.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type { Refusal } from '../refusal-value.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

export interface ReadAutomationRunCardInput {
  // The URL the call named, which a refusal names.
  url: string;
  // The run's id, from the path.
  runId: string;
}

// The automation views' posture: the route consumes the realm ACL's outcome,
// so a caller the realm hands to its policy, or one who isn't signed in where
// the policy opens reads to such callers, is told there is no such card
// rather than refused, and the answer runs nothing a grant admits, so an
// archived realm gives it as it does while active.
export const READ_AUTOMATION_RUN_CARD: RealmDescriptor = {
  name: 'automation-run-card.read',
  level: 'read',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    anonymous: ANONYMOUS_AUTOMATION_VIEW,
  },
};

// What the procedure reads of the realm.
type Reads = Pick<RealmProcedureHost, 'automationRunCard' | 'sessionRevoked'>;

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
  let viewer = await viewerOf(clearance, host);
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

// Who the call is to the automation views: the user its own session vouches
// for, once the realm ACL admitted them. A caller the ACL declined (one the
// realm hands to its policy), a render's session, which reads with the
// realm's authority, and an operator's diagnostic session are no one here,
// so they are shown no runs.
async function viewerOf(
  clearance: Clearance,
  host: Reads,
): Promise<string | undefined> {
  let { requester } = clearance;
  if (typeof clearance.coarse === 'object' || requester.kind !== 'user') {
    return undefined;
  }
  if (requester.via === 'diagnostic' || requester.limits.realmAuthority) {
    return undefined;
  }
  if (clearance.principal) {
    return clearance.principal;
  }
  if (requester.via !== 'session') {
    return undefined;
  }
  return requester.issuedAt !== undefined &&
    (await host.sessionRevoked(requester.bearer, requester.issuedAt))
    ? undefined
    : requester.bearer;
}
