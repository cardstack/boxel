// What the Host URLs wizard reads, as a procedure: the policy rules that make a
// realm's home page public, and the cards the page links to that visitors
// still can't see (`lib/visitor-access.ts`). The work of
// `GET /_host-urls/visitor-access`, which the route's adapter
// (`handlers/handle-host-urls.ts`) and any caller in the process call alike.
// It writes nothing.
//
// It names the realm's policy card and cards that visitors can't see, so only
// someone who administers the realm may read it, as only they may change its
// host URLs.

import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import {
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
import { unprocessable } from '../work-refusals.ts';

// What the procedure reads: the database, and the realms it mounts the target
// realm from.
type Reads = Pick<RealmServerDeps, 'dbAdapter' | 'reconciler'>;

type Cleared = ServerClearance<AdmittedRequester<'user'>>;

// The realm is registered but this server can't mount it.
export type VisitorAccessOutcome = VisitorAccessReport | { notMounted: string };

// The call names one realm, and its caller must administer it.
export const visitorAccessDescriptor: ServerDescriptor<'user'> = {
  name: 'visitorAccess',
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

function clearedRealmURL({ subject }: Cleared): string {
  if (subject.kind !== 'realm') {
    throw new Error(
      'the visitor access procedure was cleared for something other than a realm',
    );
  }
  return subject.realm;
}
