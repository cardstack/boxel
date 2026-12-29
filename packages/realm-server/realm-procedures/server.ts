// The realm server, as its procedures see it: one value, `RealmServerDeps`,
// that every procedure's host is a `Pick` of (ADR 055 §1.3), and `execute`,
// which runs a procedure for a call through `executeProcedure` with the
// realm server's Clear (`clear.ts`). Every caller of a realm-server
// procedure, the route's adapter (`serve`, `http.ts`) and the connector's
// `RealmAccess` alike, runs it here (ADR 055 §1.5), so one Clear decides for
// both.

import type { OAuthScope } from '@cardstack/runtime-common/oauth-route-admission';
import type { CreateOAuthTabAuth } from '@cardstack/runtime-common/oauth-tab-token';
import type { CreatePrerenderAuth } from '@cardstack/runtime-common/tasks/index';
import {
  executeProcedure,
  type Executed,
  type LimitsStep,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { ProcedureCallFacts } from '@cardstack/runtime-common/realm-procedures/call-telemetry';
import type { ChallengeWording } from '@cardstack/runtime-common/realm-procedures/http';
import type { ReportRunChange } from '@cardstack/runtime-common';
import type { RateLimitStore } from '@cardstack/runtime-common';
import type { CreateRoutesArgs } from '../routes.ts';
import { clear, type ClearHost } from './clear.ts';
import type { FederatedRealms } from './federated-realms.ts';
import type { SkillValidations } from './procedures/validate-skills.ts';
import type { ServerClearance, Target } from './clearance.ts';
import { isAnonymousPending } from './authorize-realms.ts';
import type {
  AdmittedRequester,
  ServerCall,
  ServerCallers,
  ServerDescriptor,
  ServerProcedure,
} from './procedure.ts';

// What the realm server's procedures and its Clear read of it, built once
// for its routes (`createRoutes`) and once for `/mcp`'s in-process access.
// It holds what Clear reads (`ClearHost`) beside what the routes are built
// from.
export type RealmServerDeps = CreateRoutesArgs & {
  // The paired homeserver's name (`matrixClient.serverName`).
  matrixServerName: string;
  // The OAuth resource the callers it serves present tokens for, where the
  // provider is on: its identifier, which a capture's tab tokens name; its
  // scopes, which a ceiling refusal names the step-up scopes from; and its
  // challenge, which an OAuth refusal is worded with.
  oauthResource?: {
    id: string;
    scopes: readonly OAuthScope[];
    challenge: ChallengeWording;
  };
  // Told when a call changes an automation run: Clear stopping a run whose
  // person is no longer a direct writer, or a run's call ending it at a cap.
  reportRunChange?: ReportRunChange;
  // The realms the federated reads read, mounted on demand.
  federatedRealms: FederatedRealms;
  // Mints the sessions a prerender tab reads realms with as a user
  // (`prerender/auth.ts`): one per realm in `permissions`, claiming exactly
  // those permissions, and good only in those realms for a command's tab
  // (`commandSession`).
  createPrerenderAuth: CreatePrerenderAuth;
  // The counters the client telemetry route rate-limits beacons from nobody
  // with (`procedures/client-telemetry.ts`).
  telemetryRateLimitStore: RateLimitStore;
  // What the skill validation route keeps between calls
  // (`procedures/validate-skills.ts`).
  skillValidations: SkillValidations;
  // Mints the tab tokens a prerender tab reads realms with for an OAuth
  // caller (`runtime-common/oauth-tab-token.ts`), bounded by its grant.
  createOAuthTabAuth: CreateOAuthTabAuth;
};

// Runs a realm-server procedure for a call: cleared by the realm server's
// Clear over `server`, held to `limits` (ADR 055 §1.5), run over `server` as
// the procedure's host. Each transport builds its own `limits`: the route's
// adapter sheds a search under load, and `/mcp` also takes the prerender
// pool's bucket a procedure names. `server`
// holds at least what Clear reads and what the procedure declares; the
// routes and `/mcp` hand the whole `RealmServerDeps`. `C` is who the
// procedure's posture admits, so the clearance names the requester Clear
// guarantees.
export async function execute<
  I,
  O,
  C extends ServerCallers = 'user',
  H extends Partial<RealmServerDeps> = RealmServerDeps,
>(
  server: ClearHost & NoInfer<H>,
  procedure: ServerProcedure<I, O, C, H>,
  call: ServerCall<I>,
  limits: LimitsStep<
    ServerClearance<AdmittedRequester<C>>,
    ServerDescriptor<C>
  >,
): Promise<Executed<O, ServerClearance<AdmittedRequester<C>>>> {
  return await executeProcedure(
    procedure,
    call,
    (requester, descriptor, target, transport) =>
      clear(requester, descriptor, target, transport, server),
    limits,
    server,
    SERVER_CALL_FACTS,
  );
}

// What each procedure call's line says of it: the realm or realms its target
// names, and how Clear admitted it. The realm server asks no realm's policy,
// so a call admits a caller through policy only where it names realms the
// caller reaches only through theirs, which the work then asks; and admits a
// caller who isn't signed in only pending those realms' admission.
const SERVER_CALL_FACTS: ProcedureCallFacts<ServerClearance, Target> = {
  realm: (target) => {
    switch (target.kind) {
      case 'realm':
        return target.realm;
      case 'realms':
        return target.realms.join(',');
      default:
        return null;
    }
  },
  admittedAs: ({ subject }) => {
    if (subject.kind !== 'realms') {
      return 'allowed';
    }
    if (isAnonymousPending(subject) || subject.anonymousCallers?.size) {
      return 'anonymous';
    }
    return subject.scoped.length > 0 ? 'policy' : 'allowed';
  },
};
