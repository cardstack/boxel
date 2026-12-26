// `readHostRoutes`: a realm's validated host route tree, as a procedure (ADR
// 055 §1.1, §1.3). The work of the host routes route (`GET _host-routes`),
// which serves it through `Realm.serve`, under the clearance the realm's
// Clear granted the call.
//
// It is the tree the realm's last index validated and stored, as a host page
// gets it in `hostDynamicRoutes`, so a reader resolves a path or works out an
// address without validating anything again, together with the validation's
// warnings: one for every route dropped or in doubt, so whoever wrote the
// routes can be told which of them the realm doesn't serve. When the index
// can't be read the answer is that it is unavailable, never an empty tree: a
// reader would take that for a realm with no routes.
//
// A caller who isn't signed in, where the realm's policy opens `read` or
// `query` to one, is answered the tree too, without its warnings: a render
// made as such a visitor works out the same addresses a host page carries for
// anyone. A signed-in caller the realm ACL declined is answered as a realm
// with no routes. A run that has staged a file or a removal in the realm is
// refused it (`run-staged`, ADR 027 §1.3).

import { ANONYMOUS_REALM_INFO } from '../../anonymous-admission.ts';
import {
  HostRoutesReadError,
  type HostRoutesValidation,
} from '../../host-routes.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type { Refusal } from '../refusal-value.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import { runStagedRefusal } from './indexing-errors.ts';

export interface HostRoutesInput {
  // The URL the call named, which a refusal names.
  url: string;
  // Read the tree from the index rather than the one the realm keeps. A
  // render stores the addresses it works out from the answer, and the kept
  // tree is dropped when this process hears of an index swap, which can be
  // after the swap's HTML job starts to render. A caller asking about a
  // write whose index event it has just seen asks the same, since that event
  // can reach it before this process hears of the swap.
  fresh: boolean;
}

export type HostRoutesRead =
  | {
      kind: 'routes';
      routes: HostRoutesValidation['routes'];
      warnings: HostRoutesValidation['warnings'];
    }
  // A signed-in caller the realm ACL declined.
  | { kind: 'none' }
  // The index couldn't be read.
  | { kind: 'unavailable' };

// A host page carries the routes for anyone as the site's addresses, so a
// caller who isn't signed in is answered them where the policy opens `read`
// or `query` to one, as `_info` answers them: a render made as such a visitor
// reads them to work out its links' addresses (ADR 062). It answers a
// signed-in caller the ACL declined as a realm with no routes, which runs
// nothing a grant admits.
export const HOST_ROUTES: RealmDescriptor = {
  name: 'host-routes.read',
  level: 'read',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    anonymous: ANONYMOUS_REALM_INFO,
  },
};

// What the procedure reads of the realm.
type Reads = Pick<
  RealmProcedureHost,
  'realmURL' | 'warn' | 'runHasStaged' | 'hostRoutes'
>;

export const readHostRoutes: RealmProcedure<
  HostRoutesInput,
  HostRoutesRead,
  Reads
> = defineProcedure(HOST_ROUTES, read);

async function read(
  { url, fresh }: HostRoutesInput,
  clearance: Clearance,
  host: Reads,
): Promise<HostRoutesRead | Refusal> {
  let { run } = clearance;
  if (run && (await host.runHasStaged(run))) {
    return runStagedRefusal(clearance, url, 'host routes');
  }
  let declined = typeof clearance.coarse === 'object';
  if (declined && !clearance.anonymousCaller) {
    return { kind: 'none' };
  }
  let validation: HostRoutesValidation;
  try {
    validation = await host.hostRoutes(fresh);
  } catch (e) {
    if (!(e instanceof HostRoutesReadError)) {
      throw e;
    }
    host.warn(`${host.realmURL}_host-routes answers 503: ${e.message}`);
    return { kind: 'unavailable' };
  }
  return {
    kind: 'routes',
    routes: validation.routes,
    warnings: declined ? [] : validation.warnings,
  };
}
