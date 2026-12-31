// The realm's automation views as procedures (ADR 055 §1.1, §1.3): an
// automation card's status, the realm's automations, the automations in
// other realms that read it, an automation's runs, and the webhooks an
// automation may name. Each route (`GET <realm>_automation-status`,
// `_automations`, `_automations-reading`, `_automation-runs`,
// `_automation-webhooks`) serves its procedure through `Realm.serve`, under
// the clearance the realm's Clear granted the call.
//
// Each answers for who is looking (`automationViewer`): only a direct writer
// of the realm is shown anything, and the realm's answer says so to anyone
// else rather than refusing them, so a caller who isn't one learns nothing
// about the realm's automations.

import { ANONYMOUS_AUTOMATION_VIEW } from '../../anonymous-admission.ts';
import type { AutomationListAnswer } from '../../automation-list.ts';
import type { AutomationReaderListDocument } from '../../automation-reader-list.ts';
import type { AutomationRunListAnswer } from '../../automation-run-list.ts';
import type { AutomationStatusAnswer } from '../../automation-status.ts';
import type { AutomationWebhooksAnswer } from '../../automation-webhooks.ts';
import type { RouteOptions } from '../../router.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { Refusal } from '../refusal-value.ts';
import { workRefusal } from '../work-refusal.ts';

// The automation views' posture. The routes consume the realm ACL's outcome,
// so a caller the realm hands to its policy, or one who isn't signed in where
// the policy opens reads to such callers, is shown nothing rather than
// refused, and an answer runs nothing a grant admits, so an archived realm
// gives it as it does while active. Clear vouches for the call's session, so
// a revoked session that a public read let through is no one here.
export const AUTOMATION_VIEW: RouteOptions = {
  consumesCoarseOutcome: true,
  appliesArchivedSeal: true,
  anonymous: ANONYMOUS_AUTOMATION_VIEW,
  vouchesSession: true,
};

// Who is looking, to the automation views: the user Clear vouched for
// (`RouteOptions.vouchesSession`), once the realm ACL admitted the call, or
// the person a run acts as. A caller the ACL declined (one the realm hands to
// its policy), a render's session, which reads with the realm's authority,
// and an operator's diagnostic session are no one here, so they are shown
// nothing.
export function automationViewer(clearance: Clearance): string | undefined {
  let { requester } = clearance;
  if (
    typeof clearance.coarse === 'object' ||
    clearance.realmAuthority ||
    (requester.kind === 'user' && requester.via === 'diagnostic')
  ) {
    return undefined;
  }
  return clearance.principal;
}

// A view's refusal of a query that names no automation, or names one badly.
function invalidQuery(clearance: Clearance, message: string): Refusal {
  return workRefusal(clearance, { code: 'invalid-automation-query' }, message);
}

export interface AutomationStatusInput {
  // The automation card's URL, as the query names it.
  automation: string | null;
  // Whether the caller asked for the automation's key approvals too.
  keyApprovals: boolean;
}

export type AutomationStatusDocument = Extract<
  AutomationStatusAnswer,
  { status: 200 }
>['document'];

export const AUTOMATION_STATUS: RealmDescriptor = {
  name: 'automation-status.read',
  level: 'read',
  posture: AUTOMATION_VIEW,
};

export const automationStatus: RealmProcedure<
  AutomationStatusInput,
  AutomationStatusDocument,
  Pick<RealmProcedureHost, 'automationStatus'>
> = defineProcedure(AUTOMATION_STATUS, async (input, clearance, host) => {
  let answer = await host.automationStatus({
    viewer: automationViewer(clearance),
    ...input,
  });
  return answer.status === 200
    ? answer.document
    : invalidQuery(clearance, answer.message);
});

export const AUTOMATION_LIST: RealmDescriptor = {
  name: 'automations.read',
  level: 'read',
  posture: AUTOMATION_VIEW,
};

export const automationList: RealmProcedure<
  Record<string, never>,
  AutomationListAnswer['document'],
  Pick<RealmProcedureHost, 'automationList'>
> = defineProcedure(AUTOMATION_LIST, async (_input, clearance, host) => {
  let answer = await host.automationList(automationViewer(clearance));
  return answer.document;
});

export const AUTOMATION_READER_LIST: RealmDescriptor = {
  name: 'automations-reading.read',
  level: 'read',
  posture: AUTOMATION_VIEW,
};

export const automationReaderList: RealmProcedure<
  Record<string, never>,
  AutomationReaderListDocument,
  Pick<RealmProcedureHost, 'automationReaderList'>
> = defineProcedure(AUTOMATION_READER_LIST, async (_input, clearance, host) => {
  let answer = await host.automationReaderList(automationViewer(clearance));
  return answer.document;
});

export interface AutomationRunListInput {
  // The automation card's URL, and the page or the run the query names, as
  // the query names them.
  automation: string | null;
  page: string | null;
  limit: string | null;
  run: string | null;
}

export type AutomationRunListDocument = Extract<
  AutomationRunListAnswer,
  { status: 200 }
>['document'];

export const AUTOMATION_RUN_LIST: RealmDescriptor = {
  name: 'automation-runs.read',
  level: 'read',
  posture: AUTOMATION_VIEW,
};

export const automationRunList: RealmProcedure<
  AutomationRunListInput,
  AutomationRunListDocument,
  Pick<RealmProcedureHost, 'automationRunList'>
> = defineProcedure(AUTOMATION_RUN_LIST, async (input, clearance, host) => {
  let answer = await host.automationRunList({
    viewer: automationViewer(clearance),
    ...input,
  });
  return answer.status === 200
    ? answer.document
    : invalidQuery(clearance, answer.message);
});

export const AUTOMATION_WEBHOOKS: RealmDescriptor = {
  name: 'automation-webhooks.read',
  level: 'read',
  posture: AUTOMATION_VIEW,
};

export const automationWebhooks: RealmProcedure<
  Record<string, never>,
  AutomationWebhooksAnswer['document'],
  Pick<RealmProcedureHost, 'automationWebhooks'>
> = defineProcedure(AUTOMATION_WEBHOOKS, async (_input, clearance, host) => {
  let answer = await host.automationWebhooks(automationViewer(clearance));
  return answer.document;
});
