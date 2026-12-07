import {
  ArchivedRealmError,
  AuthenticationError,
  AuthorizationError,
  CoarseAuthenticationRequired,
  CoarsePermissionInsufficient,
} from '../router.ts';
import type { Requester } from './requester.ts';

// The three kinds of refusal clearance makes, which decide what may still
// happen after it:
// - `unauthenticated`: nobody signed in. The realm's anonymous admission may
//   still admit the call, where the realm's policy opens what it asks for to
//   callers who aren't signed in.
// - `insufficient`: a known user whose permission fell short. The realm's
//   policy may still judge them by who they are.
// - `final`: nothing may override it. An OAuth caller's ceiling, a
//   delegated or diagnostic session asked to write, a run the run's row
//   refuses, a revoked session, administration, and an archived realm's seal
//   are all final.
export type RefusalKind = 'unauthenticated' | 'insufficient' | 'final';

// A refusal as a value. It keeps the requester it refused, so the policy
// can judge a known user by who they are, and so a log or a response names
// the same caller the decision was about.
export interface Refusal {
  kind: RefusalKind;
  requester: Requester;
  message: string;
}

export function refuse(
  kind: RefusalKind,
  requester: Requester,
  message: string,
): Refusal {
  return { kind, requester, message };
}

export function isRefusal(value: unknown): value is Refusal {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    'requester' in value &&
    'message' in value &&
    (value.kind === 'unauthenticated' ||
      value.kind === 'insufficient' ||
      value.kind === 'final')
  );
}

// The kind of a refusal the realm's permission check throws. The two coarse
// classes are the ACL's own decisions, which the realm records and may admit
// past; every other authentication or authorization error, and the archived
// seal, is refused at once. Undefined for anything that is not a refusal.
export function refusalKindOf(error: unknown): RefusalKind | undefined {
  if (error instanceof CoarseAuthenticationRequired) {
    return 'unauthenticated';
  }
  if (error instanceof CoarsePermissionInsufficient) {
    return 'insufficient';
  }
  if (
    error instanceof AuthenticationError ||
    error instanceof AuthorizationError ||
    error instanceof ArchivedRealmError
  ) {
    return 'final';
  }
  return undefined;
}
