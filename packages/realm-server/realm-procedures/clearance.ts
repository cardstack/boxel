// What the realm server's Clear (`clear.ts`) grants a call, and what the call
// is about. It extends the base a realm's `Clearance`
// (`runtime-common/realm-procedures/clearance.ts`) extends too
// (`BaseClearance`, ADR 056 §1.2), and adds only what is the realm server's
// own: a realm's call is about the realm serving it, and its clearance
// carries what the realm's policy gate needs; a realm-server call names what
// it is about, its target, and nothing on the realm server asks a realm's
// policy, so its clearance stops at the coarse decision (ADR 056 §1.5).

import type {
  AutomationRun,
  RealmAction,
  RealmPermissions,
} from '@cardstack/runtime-common';
import type {
  BaseClearance,
  ClearOutcome,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { SecureSessionClient } from '../lib/secure-session.ts';
import type { AnonymousPending, RealmsClearance } from './authorize-realms.ts';

// A realm as `realm_registry` records it: the row a target reader found when
// it resolved the realm the call names, so a procedure reads it from the
// clearance rather than querying again.
export interface RegisteredRealm {
  id: string;
  diskId: string;
  kind: string;
}

// What a realm-server call is about, read from the request before Clear
// runs: nothing but its caller, one realm, several realms, or the server
// itself. A realm is named by its registered URL, with its trailing slash.
export type Target =
  | { kind: 'caller' }
  | { kind: 'realm'; realm: string; registry: RegisteredRealm }
  | { kind: 'realms'; realms: string[] }
  | { kind: 'server' };

export type TargetKind = Target['kind'];

// What Clear decided about the target. A `realm` subject carries the realm's
// permission rows and what the caller may do there, as the ACL grants it
// (the caller's own row, `*`, and `users` for a user with an account); and
// whether the realm is archived, which Clear refuses only where the route
// asks it to. A `realms` subject is what `clearRealms` grants for the realms
// a call names: which it reads, which it reaches only through their policy,
// and which serve it nothing; or, for a caller who presented no credential
// on a route that carries the realms it can't read, the realms still to be
// asked whether their policy admits it, which the work asks
// (`admitAnonymousCallers`), since Clear asks no realm's policy.
export type Subject =
  | { kind: 'caller' }
  | { kind: 'server' }
  | {
      kind: 'realm';
      realm: string;
      registry: RegisteredRealm;
      rows: RealmPermissions;
      actions: RealmAction[];
      archived?: true;
    }
  | ({ kind: 'realms' } & Omit<RealmsClearance, 'requester'>)
  | ({ kind: 'realms' } & Omit<AnonymousPending, 'requester'>);

// What Clear grants a realm-server call: who is calling, at what level, and
// what it decided about the target, plus the live secure session where the
// route needs one. `R` is the requester the route admits: a route for users
// gets a clearance whose requester is a user, with no narrowing in the
// procedure.
//
// The realm server never honours assume-user, so the user the call acts as
// (`effectiveUser`) is always the requester's bearer: for a run, the person
// it acts as. It is unset for a caller who presented no credential.
export interface ServerClearance<
  R extends Requester = Requester,
> extends BaseClearance<R> {
  subject: Subject;
  secureSession?: { id: string; client: SecureSessionClient };
  // The run Clear admitted, set exactly when the requester is a run. Named
  // apart from the realm's `Clearance.run`, which is a different shape.
  admittedRun?: AdmittedRun;
}

// An automation run as Clear admitted it: its row, read for the call, which
// said the run is running, owned by the token's attempt, as the token's
// person; and that attempt.
export interface AdmittedRun {
  row: AutomationRun;
  attempt: number;
}

// What Clear produces for a call: its clearance, or its refusal. Tell them
// apart with `isRefusal`.
export type ServerOutcome<R extends Requester = Requester> = ClearOutcome<
  ServerClearance<R>
>;
