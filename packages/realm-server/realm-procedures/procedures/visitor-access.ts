// `visitorAccess`: what the Host URLs dialog could open to visitors who
// aren't signed in, and what each choice would show them, as a procedure. The
// work of `GET /_host-urls/visitor-access`, which the route's adapter
// (`handlers/handle-host-urls.ts`) and any caller in the process call alike.
//
// The report names the realm's cards, its policy card and the rules its
// policy holds, so only someone who administers the realm may read it, as
// only they may change its host URLs.

import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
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

// What the procedure reads: the database, and the realms it mounts the
// target realm from.
type Reads = Pick<RealmServerDeps, 'dbAdapter' | 'reconciler'>;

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

// The found types to open, by type key, or undefined for the ones the
// dialog's saved rules open (see `lib/visitor-access.ts`).
export interface VisitorAccessProcedureInput {
  found?: string[];
}

export const visitorAccess: ServerProcedure<
  VisitorAccessProcedureInput,
  VisitorAccessOutcome,
  'user',
  Reads
> = defineProcedure(visitorAccessDescriptor, visitorAccessRun);

async function visitorAccessRun(
  input: VisitorAccessProcedureInput,
  clearance: ServerClearance<AdmittedRequester<'user'>>,
  { dbAdapter, reconciler }: Reads,
): Promise<VisitorAccessOutcome> {
  if (clearance.subject.kind !== 'realm') {
    throw new Error(
      'visitorAccess was cleared for something other than a realm',
    );
  }
  let realmURL = clearance.subject.realm;
  let realm = await reconciler.lookupOrMount(realmURL);
  if (!realm) {
    return { notMounted: realmURL };
  }
  return await readVisitorAccess(realm, dbAdapter, input.found);
}
