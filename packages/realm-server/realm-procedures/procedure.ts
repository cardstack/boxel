import type {
  BaseDescriptor,
  Procedure,
  ProcedureRun,
  ProcedureServer,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type {
  Requester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import type { ServerClearance, Target, TargetKind } from './clearance.ts';

// A realm-server route's work with HTTP taken out: the one `ProcedureRun`
// shape (`runtime-common/realm-procedures/contract.ts`) a realm route's
// procedure has too, run under the clearance the realm server's Clear
// granted (`clear.ts`). The collaborators it works with are its last
// argument, a host, so it is a free function a test calls with no server
// mounted.
//
// It reads no credential, seeks no clearance, builds no response and throws
// no refusal: a refusal is returned as a value (ADR 055 §1.3). What fails
// rather than refuses (the Matrix server or the database can't be read)
// throws, and the adapter words it as the route does.
//
// `R` is the requester the procedure's posture admits: a user, unless the
// posture opens the route to callers with no credential.
export type ServerProcedureRun<
  I,
  O,
  H,
  R extends Requester = UserRequester,
> = ProcedureRun<I, O, ServerClearance<R>, H>;

// A realm-server procedure, as `executeProcedure` runs it: its descriptor,
// the target its input names, and its work.
export type ServerProcedure<
  I extends T,
  T,
  O,
  H,
  R extends Requester = UserRequester,
> = Procedure<I, T, O, ServerClearance<R>, ServerDescriptor, Target, H>;

// The realm server, as its procedures see it (`realmServerProcedures`).
// `R` is the requester the procedure run against it admits.
export type RealmServerProcedureServer<
  H,
  R extends Requester = Requester,
> = ProcedureServer<ServerClearance<R>, ServerDescriptor, Target, H>;

// How a realm-server route wants Clear to judge its caller, beside the level
// it asks at. A route sets only the options it needs.
export interface ServerPosture {
  // Who may call at all: a user (the default), or a user or a caller who
  // presented no credential, judged by the target's `*` row.
  callers?: 'user' | 'user-or-anonymous';
  // The credential must be the user's own session: no OAuth token, no tab
  // token, no delegated, diagnostic or capture session, and no session that
  // renders under a realm's authority (ADR 021 §1.6).
  ownSessionOnly?: true;
  // The session must have been signed in on the secure origin and still be
  // live (ADR 005 §1.2).
  requiresSecureSession?: true;
  // The call takes something on in a person's name in its target realm: the
  // caller must be a direct writer there, a person with a `write` row of
  // their own, never a bot.
  asPerson?: true;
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
    archived?: (realm: string) => string;
  };
}

// What a realm-server procedure declares beside its code: the name, level
// and posture every descriptor has (`BaseDescriptor`), and what kind of
// target it names. Its registration reads all four from here (ADR 055 §1.2).
export interface ServerDescriptor extends BaseDescriptor<ServerPosture> {
  target: TargetKind;
}
