// The realm server, as its procedures see it (`ProcedureServer`,
// `runtime-common/realm-procedures/contract.ts`): its Clear (`clear.ts`)
// over the deps Clear asks, and the host its procedures read. Every caller
// of a realm-server procedure, the route's adapter (`serve`, `http.ts`) and
// the connector's `RealmAccess` alike, runs it through `executeProcedure`
// against this (ADR 055 §1.5), so one Clear decides for both.

import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import { clear, type ClearHost } from './clear.ts';
import type { RealmServerProcedureServer } from './procedure.ts';

// `R` is the requester the procedure run against it admits, which its
// posture guarantees and Clear enforces.
export function realmServerProcedures<
  H extends ClearHost,
  R extends Requester = Requester,
>(deps: H): RealmServerProcedureServer<H, R> {
  return {
    clear: (requester, descriptor, target, transport) =>
      clear<R>(requester, descriptor, target, deps, transport),
    host: deps,
  };
}
