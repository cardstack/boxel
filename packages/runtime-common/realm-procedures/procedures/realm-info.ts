// `readInfo`: how a realm presents itself, as a procedure (ADR 055 §1.1,
// §1.3). The work of the realm info route (`GET` and `QUERY _info`), which
// serves it through `Realm.serve`, under the clearance the realm's Clear
// granted the call.
//
// It is the plain `RealmInfo`, not the detailed variant with index counts:
// the realm server's `/_catalog-realms` fans out one `_info` per
// publicly-readable realm, drops any realm that doesn't answer 200 and caches
// the list for the life of the process, so the route stays cheap. The
// workspace chooser reads its tile metadata from `/_federated-info`, which
// serves the detailed variant.

import { ANONYMOUS_REALM_INFO } from '../../anonymous-admission.ts';
import type { RealmInfo } from '../../realm.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

// Nothing beyond the URL the request names, which is the call's target.
export type RealmInfoInput = Record<string, never>;

// The realm info, as the route's document.
export interface RealmInfoDocument {
  data: {
    id: string;
    type: 'realm-info';
    attributes: RealmInfo;
  };
}

// The realm info consumes the ACL's outcome: it answers any signed-in caller
// the realm hands to its policy, whether or not a grant reaches them, since it
// asks the gate nothing, and a caller who isn't signed in wherever the policy
// opens `read` or `query` to one. It runs nothing a grant admits, so it never
// applies an archived realm's seal, and an archived realm answers such a
// caller as it does while active.
export const REALM_INFO: RealmDescriptor = {
  name: 'info.read',
  level: 'read',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    anonymous: ANONYMOUS_REALM_INFO,
  },
};

// What the procedure reads of the realm.
type Reads = Pick<RealmProcedureHost, 'realmURL' | 'realmInfo'>;

export const readInfo: RealmProcedure<
  RealmInfoInput,
  RealmInfoDocument,
  Reads
> = defineProcedure(REALM_INFO, read);

async function read(
  _input: RealmInfoInput,
  clearance: Clearance,
  host: Reads,
): Promise<RealmInfoDocument> {
  let info = await host.realmInfo();
  return {
    data: {
      id: host.realmURL,
      type: 'realm-info',
      attributes:
        typeof clearance.coarse === 'object' ? presentation(info) : info,
    },
  };
}

// What a caller the realm ACL declined is shown: how the realm presents
// itself, its name, icon and background, which a view of a card a grant
// admits them to shows, and nothing about how the realm is run: who serves
// it, whom its ACL names, or whether and when it is published. Its visibility
// is given as `private`, which is what the realm is to a caller its ACL names
// nowhere.
function presentation(info: RealmInfo): RealmInfo {
  return {
    name: info.name,
    backgroundURL: info.backgroundURL,
    iconURL: info.iconURL,
    showAsCatalog: null,
    visibility: 'private',
    publishable: null,
    lastPublishedAt: null,
  };
}
