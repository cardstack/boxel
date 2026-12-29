// `waitingAutomationApprovals`: the switched-on automations in a realm that
// wait for key approvals the caller can give, as a procedure. The work of
// `GET /_key-bindings/waiting`, which the assistant, the CLI and the realm
// config's Automations section read before they open the secure window: each
// automation's title, its version and what changed since the caller last
// approved it, and the summary of those changes with its digest and code
// (`batchChanges`), which the approve page shows again.
//
// The digest and code cover the exact automations in the batch, so a caller
// that opens the approve page for one automation names it here, and is
// answered with the batch the page opens on for that automation alone.
//
// It names no key or share and approves nothing, so it is asked with the
// app's session. Only a direct writer of the realm may ask, since every key
// owner an automation waits on is one; a realm the caller isn't one of is
// answered as one that isn't there. A session that renders under a realm's
// authority is refused, as every key route refuses it.

import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  isDirectWriter,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';
import {
  approvalBatch,
  type ApprovalBatch,
  type AutomationBatchRequest,
} from '../../lib/key-binding-batch.ts';
import { automationsWaitingForKeyApproval } from '../../lib/automation-key-approvals.ts';
import { findRealm } from '../../lib/realm-routing.ts';
import { UserKeyError } from '../../lib/user-keys.ts';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import {
  forbidden,
  invalidInput,
  notFound,
  refusalOrFailure,
  refuseOrFail,
} from '../work-refusals.ts';
import { normalizeRealmURL } from '../../utils/realm-url.ts';

// The realm, as its URL; empty when the call named none.
export interface WaitingAutomationApprovalsInput {
  realm: string;
  // The one automation to ask about, by its card's URL; every waiting
  // automation of the realm when absent.
  automation?: string;
}

// The batch the approve page opens on for the waiting automations, or
// undefined when none waits on anything the caller can give.
export interface WaitingAutomationApprovals {
  realm: string;
  batch: ApprovalBatch | undefined;
}

export const waitingAutomationApprovalsDescriptor = {
  name: 'waitingAutomationApprovals',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user' },
} as const satisfies ServerDescriptor<'user'>;

type Reads = Pick<
  RealmServerDeps,
  | 'dbAdapter'
  | 'matrixClient'
  | 'realms'
  | 'reconciler'
  | 'definitionLookup'
  | 'virtualNetwork'
>;

export const waitingAutomationApprovals: ServerProcedure<
  WaitingAutomationApprovalsInput,
  WaitingAutomationApprovals,
  'user',
  Reads
> = defineProcedure(
  waitingAutomationApprovalsDescriptor,
  waitingAutomationApprovalsRun,
);

async function waitingAutomationApprovalsRun(
  { realm, automation }: WaitingAutomationApprovalsInput,
  clearance: ServerClearance<UserRequester>,
  host: Reads,
): Promise<WaitingAutomationApprovals | Refusal> {
  let { requester } = clearance;
  if (requester.limits.realmAuthority) {
    return forbidden(
      requester,
      'keys are managed only in their owner’s own session',
    );
  }
  if (realm === '') {
    return invalidInput(requester, 'realm names the workspace to ask about');
  }
  let realmURL = normalizeRealmURL(realm);
  if (
    !realmURL ||
    !(await isDirectWriter(
      host.dbAdapter,
      realmURL,
      requester.bearer,
      host.matrixClient.serverName,
    ))
  ) {
    return notFound(requester, 'no workspace by that name');
  }
  let { dbAdapter, realms, reconciler, definitionLookup, virtualNetwork } =
    host;
  let request: AutomationBatchRequest;
  if (automation) {
    request = { automations: [automation] };
  } else {
    let waiting = await automationsWaitingForKeyApproval(
      dbAdapter,
      realmURL,
      host,
    );
    if (waiting.length === 0) {
      return { realm: realmURL.href, batch: undefined };
    }
    // Every waiting automation is named: the batch leaves out the ones whose
    // card or script can't be read, then takes the most one confirmation
    // does from the ones the caller has something to give.
    request = {
      automations: waiting.map((id: RealmResourceIdentifier) =>
        virtualNetwork.toURLHref(id),
      ),
      waiting: true,
    };
  }
  let batch: ApprovalBatch;
  try {
    batch = await approvalBatch(
      {
        dbAdapter,
        matrixServerName: host.matrixClient.serverName,
        findRealm: (url) => findRealm(url, { realms, reconciler, dbAdapter }),
        definitionLookup,
        virtualNetwork,
      },
      requester.bearer,
      request,
    );
  } catch (e) {
    if (e instanceof UserKeyError && e.status === 404) {
      // None of them could be read, or the one named isn't switched on.
      return { realm: realmURL.href, batch: undefined };
    }
    if (e instanceof UserKeyError) {
      return refuseOrFail(refusalOrFailure(requester, e.status, e.message));
    }
    throw e;
  }
  // The caller is checked as a writer of the realm asked about, so an
  // automation of another realm is answered as one that isn't in it.
  if (batch.realm.url !== realmURL.href) {
    return { realm: realmURL.href, batch: undefined };
  }
  // A batch with no operation has nothing for the caller to give.
  let operations = batch.groups.flatMap((g) => g.operations);
  return {
    realm: realmURL.href,
    batch: operations.length > 0 ? batch : undefined,
  };
}
