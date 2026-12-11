// The realm server, as its procedures see it: its Clear (`clear.ts`) over
// the deps Clear asks, and the host its procedures read. Every caller of a
// realm-server procedure, the route's adapter (`serve`, `http.ts`) and the
// connector's `RealmAccess` alike, runs it through `executeProcedure` with
// these (ADR 055 §1.5), so one Clear decides for both.

import type { ClearCall } from '@cardstack/runtime-common/realm-procedures/contract';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import { clear, type ClearHost } from './clear.ts';
import type { ServerClearance, Target } from './clearance.ts';
import type { ServerDescriptor } from './procedure.ts';

// `R` is the requester the procedure run against it admits, which its
// posture guarantees and Clear enforces.
export function realmServerProcedures<
  H extends ClearHost,
  R extends Requester = Requester,
>(
  deps: H,
): {
  clear: ClearCall<ServerClearance<R>, ServerDescriptor, Target>;
  host: H;
} {
  return {
    clear: (requester, descriptor, target, transport) =>
      clear<R>(requester, descriptor, target, deps, transport),
    host: deps,
  };
}
