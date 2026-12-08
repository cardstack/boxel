import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';

// A realm-server route's work with HTTP taken out, as a realm's `Procedure`
// (`runtime-common/realm-procedures/procedure.ts`) is a realm route's, with
// two differences. It takes the `Requester` the route's middleware built
// rather than a `Clearance`, since the realm server has no clearance step
// yet: what the credential itself limits (an OAuth caller's ceiling, a
// delegated session, a credential bound to one realm) the procedure refuses
// at its own boundary, as the route's middleware refuses it; whether the
// credential is revoked is settled where it is verified, before the
// requester is built. And it takes the collaborators it works with as its
// last argument, a host, as `authorizeRealms` does, so it is a free function
// a test calls with no server mounted.
//
// Like a realm's procedure, it reads no credential, builds no response and
// throws no refusal: a refusal is returned as a value (ADR 055 §1.3). What
// fails rather than refuses (the Matrix server or the database can't be
// read) throws, and the adapter words it as the route does.
//
// Its descriptor is a realm's `OperationDescriptor`, with an empty posture:
// the realm's route options say how the realm ACL's answer is treated, and a
// realm-server route takes no such answer. Nothing registers a realm-server
// route from its descriptor yet (ADR 055 remediation, "The realm server").
export type ServerProcedure<I, O, H> = (
  input: I,
  requester: Requester,
  host: H,
) => Promise<O | Refusal>;
