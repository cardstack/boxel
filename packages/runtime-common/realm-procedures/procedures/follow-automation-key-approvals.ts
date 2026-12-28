// `followAutomationKeyApprovalsOnRequest`: the worker's request, after an index pass
// over the realm, to check its automations' key approvals in full, as a
// procedure (ADR 055 §1.1, §1.3). The route serves it through `Realm.serve`,
// under the clearance the realm's Clear granted the call. It is answered on
// the realm ACL alone: it runs only what the realm's own follow would.

import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import { invalidInput } from '../work-refusal.ts';

// The realm route the worker asks, once an index pass over the realm has
// landed and its index hook has synced the realm's automations, to check
// their key approvals in full, which the worker can't do, as it reads no
// operation definitions. After a from-scratch pass it is a `POST` with no
// body, and the realm checks every automation in it
// (`Realm.followAutomationKeyApprovalsAfterFromScratchPass`). After an
// incremental pass the body names the automations the pass touched
// (`FollowAutomationKeyApprovalsRequest`), and the realm checks those
// (`Realm.followAutomationKeyApprovalsAfterWorkerPass`). Either way it answers
// 202 once the check has started, without waiting for it: the pass's job
// holds the realm's exclusive index lane, so its writers would wait behind
// the check's definition lookups. `Realm.incrementalIndexing()` holds the
// check until it settles. Like every `POST`, it takes a caller the realm ACL
// grants write, which includes the realm's own user (the worker asks as it);
// it doesn't ask `isDirectWriter`, which counts no bot account.
export const FOLLOW_AUTOMATION_KEY_APPROVALS_PATH =
  '/_follow-automation-key-approvals';

// The body of `FOLLOW_AUTOMATION_KEY_APPROVALS_PATH` after an incremental
// pass.
export interface FollowAutomationKeyApprovalsRequest {
  // The automations the pass touched, by id: at least one, as an empty list
  // is refused.
  automationIds: string[];
  // False when the writes behind the pass asked for no realm events: the
  // check moves the rows all the same, and reports nothing. Absent, it
  // reports.
  reportChanges?: boolean;
}

export interface FollowAutomationKeyApprovalsInput {
  // The request's body as text, without surrounding whitespace: empty after
  // a from-scratch pass.
  body: string;
}

export const FOLLOW_AUTOMATION_KEY_APPROVALS: RealmDescriptor = {
  name: 'automation-key-approvals.follow',
  level: 'write',
  posture: { aclOnly: true },
};

// Starts the follow and answers once it has started, with nothing.
export const followAutomationKeyApprovalsOnRequest: RealmProcedure<
  FollowAutomationKeyApprovalsInput,
  void,
  Pick<RealmProcedureHost, 'startKeyApprovalFollow'>
> = defineProcedure(
  FOLLOW_AUTOMATION_KEY_APPROVALS,
  async ({ body }, clearance, host) => {
    if (!body) {
      host.startKeyApprovalFollow(undefined);
      return;
    }
    let touched = parseFollowAutomationKeyApprovalsRequest(body);
    if (!touched) {
      return invalidInput(
        clearance,
        `the body of ${FOLLOW_AUTOMATION_KEY_APPROVALS_PATH} names no automations as { automationIds: string[] (at least one), reportChanges?: boolean }`,
      );
    }
    host.startKeyApprovalFollow(touched);
    return;
  },
);

function parseFollowAutomationKeyApprovalsRequest(
  body: string,
): FollowAutomationKeyApprovalsRequest | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') {
    return undefined;
  }
  let { automationIds, reportChanges } = parsed as Record<string, unknown>;
  if (
    !Array.isArray(automationIds) ||
    automationIds.length === 0 ||
    !automationIds.every((id) => typeof id === 'string') ||
    (reportChanges !== undefined && typeof reportChanges !== 'boolean')
  ) {
    return undefined;
  }
  return {
    automationIds,
    ...(reportChanges !== undefined ? { reportChanges } : {}),
  };
}
