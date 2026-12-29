// What the Host URLs wizard reads and proposes, as procedures: the realm's
// cards and which of them its button makes public (`visitorAccess`), and the
// policy rules that make exactly those public (`proposeVisitorAccess`). The
// work of `/_host-urls/visitor-access`, which the route's adapters
// (`handlers/handle-host-urls.ts`) and any caller in the process call alike.
// Neither writes anything.
//
// Both name the realm's cards, its policy card and the rules its policy
// holds, so only someone who administers the realm may read them, as only
// they may change its host URLs.

import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { VisitorAccessRule } from '@cardstack/runtime-common/visitor-rules';
import {
  proposeVisitorAccess as proposeRules,
  visitorAccess as readVisitorAccess,
  type VisitorAccessReport,
} from '../../lib/visitor-access.ts';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { notFound, unprocessable } from '../work-refusals.ts';

// What the procedures read: the database, and the realms they mount the
// target realm from.
type Reads = Pick<RealmServerDeps, 'dbAdapter' | 'reconciler'>;

type Cleared = ServerClearance<AdmittedRequester<'user'>>;

// The realm is registered but this server can't mount it.
export type VisitorAccessOutcome = VisitorAccessReport | { notMounted: string };

// The ids of the cards the caller was shown as the ones to make public.
export interface VisitorAccessInput {
  publicIds: string[];
}

export interface VisitorAccessRules {
  rules: VisitorAccessRule[];
}

// The call names one realm, and its caller must administer it.
const VISITOR_ACCESS: Omit<ServerDescriptor<'user'>, 'name'> = {
  level: 'administer',
  target: 'realm',
  posture: {
    callers: 'user',
    messages: {
      forbidden: (caller) =>
        `${caller} does not have enough permission to manage the host URLs of this realm`,
    },
  },
};

export const visitorAccessDescriptor: ServerDescriptor<'user'> = {
  name: 'visitorAccess',
  ...VISITOR_ACCESS,
};

export const proposeVisitorAccessDescriptor: ServerDescriptor<'user'> = {
  name: 'proposeVisitorAccess',
  ...VISITOR_ACCESS,
};

// A failure to read the realm, worded to the caller and named in the log line.
export const VISITOR_ACCESS_FAILURE = {
  answer: 'What visitors can see in this realm could not be read. Try again.',
  log: 'read what a realm can open to visitors',
};

export const visitorAccess: ServerProcedure<
  Record<string, never>,
  VisitorAccessOutcome,
  'user',
  Reads
> = defineProcedure(visitorAccessDescriptor, visitorAccessRun);

export const proposeVisitorAccess: ServerProcedure<
  VisitorAccessInput,
  VisitorAccessRules,
  'user',
  Reads
> = defineProcedure(proposeVisitorAccessDescriptor, proposeVisitorAccessRun);

async function visitorAccessRun(
  _input: Record<string, never>,
  clearance: Cleared,
  { dbAdapter, reconciler }: Reads,
): Promise<VisitorAccessOutcome | Refusal> {
  let realmURL = clearedRealmURL(clearance);
  let realm = await reconciler.lookupOrMount(realmURL);
  if (!realm) {
    return { notMounted: realmURL };
  }
  let report = await readVisitorAccess(realm, dbAdapter);
  return 'refused' in report
    ? unprocessable(clearance.requester, report.refused)
    : report;
}

async function proposeVisitorAccessRun(
  { publicIds }: VisitorAccessInput,
  clearance: Cleared,
  { dbAdapter, reconciler }: Reads,
): Promise<VisitorAccessRules | Refusal> {
  let { requester } = clearance;
  let realmURL = clearedRealmURL(clearance);
  let realm = await reconciler.lookupOrMount(realmURL);
  if (!realm) {
    return notFound(requester, `Realm not found: ${realmURL}`);
  }
  let proposal = await proposeRules(realm, dbAdapter, publicIds);
  return 'refused' in proposal
    ? unprocessable(requester, proposal.refused)
    : proposal;
}

function clearedRealmURL({ subject }: Cleared): string {
  if (subject.kind !== 'realm') {
    throw new Error(
      'a visitor access procedure was cleared for something other than a realm',
    );
  }
  return subject.realm;
}
