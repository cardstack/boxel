import type {
  BaseDescriptor,
  Procedure,
  ProcedureCall,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { AutomationRunCallRefusal } from '@cardstack/runtime-common';
import type {
  AnonymousRequester,
  RunRequester,
  ServiceName,
  ServiceRequester,
  UserRequester,
  WorkerRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import type { SecureSessionClient } from '../lib/secure-session.ts';
import type { OperatorScope } from '../utils/operator-token.ts';
import type { ServerClearance, Target, TargetKind } from './clearance.ts';
import type { RealmServerDeps } from './server.ts';

// A realm-server procedure, as `execute` (`server.ts`) runs it: its
// descriptor and its work, run under the clearance the realm server's Clear
// granted (`clear.ts`). The collaborators the work reads are its last
// argument, a host it declares as a `Pick` of `RealmServerDeps`, so it is a
// free function a test calls with no server mounted.
//
// Its work reads no credential, seeks no clearance, builds no response and
// throws no refusal: a refusal is returned as a value (ADR 055 §1.3). What
// fails rather than refuses throws: a `ProcedureFailure` where the work
// words the failure for its caller, with its status, and anything else (the
// Matrix server or the database can't be read) the adapter words as the
// route does.
//
// `C` is who the procedure's posture admits (`ServerPosture.callers`), so its
// clearance names the requester Clear guarantees (`AdmittedRequester`).
export type ServerProcedure<
  I,
  O,
  C extends ServerCallers = 'user',
  H extends Partial<RealmServerDeps> = RealmServerDeps,
> = Procedure<
  I,
  O,
  ServerClearance<AdmittedRequester<C>>,
  ServerDescriptor<C>,
  H
>;

// Who a realm-server route admits at all: a user; a user or a caller who
// presented no credential, judged by the target's `*` row; an automation
// run, as the person it acts as; a user or a run; a worker job, which acts
// for the platform and no user; or the one service the posture names
// (`ServerPosture.service`).
export type ServerCallers =
  | 'user'
  | 'user-or-anonymous'
  | 'run'
  | 'user-or-run'
  | 'worker'
  | 'service';

// The requester a route that admits `C` runs its work for, which Clear
// guarantees.
export type AdmittedRequester<C extends ServerCallers> = {
  user: UserRequester;
  'user-or-anonymous': UserRequester | AnonymousRequester;
  run: RunRequester;
  'user-or-run': UserRequester | RunRequester;
  worker: WorkerRequester;
  service: ServiceRequester;
}[C];

// A call to a realm-server procedure: the shared `ProcedureCall` whose target
// is what the realm server's Clear judges.
export type ServerCall<I> = ProcedureCall<I, Target>;

// How a realm-server route wants Clear to judge its caller, beside the level
// it asks at. A route sets only the options it needs.
export interface ServerPosture<C extends ServerCallers = ServerCallers> {
  // Who may call at all (`ServerCallers`).
  callers: C;
  // For a route that admits a service: which one, and for an operator, the
  // family of operator endpoints its token must name, which every operator
  // route names (ADR 056 §1.5).
  service?:
    | { name: 'operator'; scope: OperatorScope }
    | { name: Exclude<ServiceName, 'operator'> };
  // The call reaches no realm, so the OAuth ceiling, which holds a caller to
  // what its scopes let it do in a realm, has nothing to hold it to: the
  // Boxel API's route map, which the controller checks before Clear, is what
  // admits an OAuth caller here (ADR 021 §1.3). A route that spends the
  // user's credits and reads or writes no realm sets it.
  reachesNoRealm?: true;
  // The credential must be the user's own session: no OAuth token, no tab
  // token, no delegated, diagnostic or capture session, and no session that
  // renders under a realm's authority (ADR 021 §1.6).
  ownSessionOnly?: true;
  // The call runs code the caller chose in a render (ADR 021 §1.5).
  //
  // - `true`: the render holds a session with the user's permissions in the
  //   realm and has no tab-token path. A credential with a ceiling (an OAuth
  //   access token, a tab token, a connect session) can't hold that code to
  //   its ceiling here, so Clear refuses it `render-credential-unavailable`,
  //   whatever its scopes.
  // - `'under-tab-tokens'`: the work renders an OAuth access token's caller
  //   under tab tokens its grant bounds, so Clear lets that caller through
  //   and still refuses every other credential with a ceiling: a tab token,
  //   whose tab may not start another's work, and a connect session.
  rendersCallersCode?: true | 'under-tab-tokens';
  // The session must have been signed in on the secure origin and still be
  // live (ADR 005 §1.2).
  requiresSecureSession?: true;
  // With `requiresSecureSession`, the secure session must have been signed
  // in for this client: the secure window, say, and not the CLI.
  secureSessionClient?: SecureSessionClient;
  // The call takes something on in a person's name in its target realm: the
  // caller must be a direct writer there, a person with a `write` row of
  // their own, never a bot.
  asPerson?: true;
  // The caller must administer the target realm, as at `administer`, while
  // the OAuth ceiling is held to the route's own level: a route that writes
  // no permission and mints nothing, and that the Boxel API's route map
  // admits OAuth callers to, asks for its realm's administrators at `read`
  // or `write` (ADR 021 §1.6), since no scope reaches `administer`. A
  // connector caller is refused it (ADR 056 §1.5).
  asAdministrator?: true;
  // A connector caller, whose token is for `/mcp`, is refused, whatever its
  // scopes, while a Boxel API token is judged as usual (ADR 056 §1.5). A
  // route that administers a realm or the caller's account, mints a
  // credential, runs a command, or spends what no `/mcp` scope covers sets
  // it, unless it sets `asAdministrator`.
  refusesConnector?: true;
  // For a `realms` target: a realm the caller may not read is carried as
  // reached only through its policy rather than refusing the call, so each
  // realm answers for itself (`UnreadableRealms`). Off by default: the call
  // is refused.
  unreadableRealms?: 'carry';
  // A `read` or `write` call on an archived realm is refused. Off by default:
  // routes answer an archived realm differently, and an `administer` call is
  // never refused for it, since restoring a realm has to reach it.
  refuseArchived?: true;
  // The sentences the route's refusals are worded with, so each route keeps
  // its own. Each has a default.
  messages?: {
    ownSession?: string;
    secureSession?: string;
    // A caller the target realm's ACL, or the direct-writer check, declined.
    forbidden?: (caller: string, realm: string) => string;
    // A caller with no user the target realm's ACL declined.
    unauthenticated?: (realm: string) => string;
    archived?: (realm: string) => string;
    // A caller the route doesn't admit (`callers`): one who presented no
    // credential is refused 401 with `anonymous`, and any other 403 with
    // `notACaller` where the route words it so. Without them, each is a
    // 401 saying a token is required.
    anonymous?: string;
    notACaller?: string;
    // A run whose admission refuses it (`clear.ts`, the run's admission).
    run?: RunRefusalWords;
  };
}

// How a route words a run's refusal, so each keeps its own words and
// statuses. Each has a default, as the realm words the same refusal.
export interface RunRefusalWords {
  // The sessions of the person the run acts as were revoked after the
  // token was minted: a 401.
  revoked?: string;
  // The run's row refuses the call: no such run, a run that isn't running,
  // or one another attempt owns. A 401 unless `forbidden`, then a 403.
  notRunning?: {
    message: (why: AutomationRunCallRefusal, state?: string) => string;
    forbidden?: true;
  };
  // The run's row names another person than the token does: a 401.
  mismatch?: string;
}

// What a realm-server procedure declares beside its code: the name, level
// and posture every descriptor has (`BaseDescriptor`), and what kind of
// target it names. Its registration reads all four from here (ADR 055 §1.2).
export interface ServerDescriptor<
  C extends ServerCallers = ServerCallers,
> extends BaseDescriptor<ServerPosture<C>> {
  target: TargetKind;
}
