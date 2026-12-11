// The realm server, as its procedures see it: one value, `RealmServerDeps`,
// that every procedure's host is a `Pick` of (ADR 055 §1.3), and `execute`,
// which runs a procedure for a call through `executeProcedure` with the
// realm server's Clear (`clear.ts`). Every caller of a realm-server
// procedure, the route's adapter (`serve`, `http.ts`) and the connector's
// `RealmAccess` alike, runs it here (ADR 055 §1.5), so one Clear decides for
// both.

import type { OAuthScope } from '@cardstack/runtime-common/oauth-route-admission';
import {
  executeProcedure,
  type Executed,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { ChallengeWording } from '@cardstack/runtime-common/realm-procedures/http';
import type {
  Requester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import type { CreateRoutesArgs } from '../routes.ts';
import { clear, type ClearHost } from './clear.ts';
import type { ServerClearance } from './clearance.ts';
import type { ServerCall, ServerProcedure } from './procedure.ts';

// What the realm server's procedures and its Clear read of it, built once
// for its routes (`createRoutes`) and once for `/mcp`'s in-process access.
// It holds what Clear reads (`ClearHost`) beside what the routes are built
// from.
export type RealmServerDeps = CreateRoutesArgs & {
  // The paired homeserver's name (`matrixClient.serverName`).
  matrixServerName: string;
  // The OAuth resource the callers it serves present tokens for, where the
  // provider is on: its scopes, which a ceiling refusal names the step-up
  // scopes from, and its challenge, which an OAuth refusal is worded with.
  oauthResource?: {
    scopes: readonly OAuthScope[];
    challenge: ChallengeWording;
  };
};

// Runs a realm-server procedure for a call: cleared by the realm server's
// Clear over `server`, run over `server` as the procedure's host. `server`
// holds at least what Clear reads and what the procedure declares; the
// routes and `/mcp` hand the whole `RealmServerDeps`. `R` is the requester
// the procedure's posture admits, which Clear guarantees.
export async function execute<
  I,
  O,
  R extends Requester = UserRequester,
  H extends Partial<RealmServerDeps> = RealmServerDeps,
>(
  server: ClearHost & NoInfer<H>,
  procedure: ServerProcedure<I, O, R, H>,
  call: ServerCall<I>,
): Promise<Executed<O, ServerClearance<R>>> {
  return await executeProcedure(
    procedure,
    call,
    (requester, descriptor, target, transport) =>
      clear<R>(requester, descriptor, target, server, transport),
    server,
  );
}
