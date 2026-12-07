import {
  ArchivedRealmError,
  AuthenticationError,
  AuthorizationError,
  CoarseAuthenticationRequired,
  CoarsePermissionInsufficient,
  type CoarseRefusal,
} from '../router.ts';
import type { Level } from './clearance.ts';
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
export const REFUSAL_KINDS = [
  'unauthenticated',
  'insufficient',
  'final',
] as const;
export type RefusalKind = (typeof REFUSAL_KINDS)[number];

// A refusal as a value. It keeps the requester it refused and the user the
// call acted as, so the policy can judge that user by who they are, and so a
// log or a response names the same caller the decision was about.
export interface Refusal {
  kind: RefusalKind;
  requester: Requester;
  // The user the call acted as when it was refused: the requester's bearer,
  // or the assumed user under assume-user. The policy judges this user, not
  // the bearer. Unset when the call authenticated nobody.
  effectiveUser?: string;
  message: string;
}

export function isRefusal(value: unknown): value is Refusal {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    'requester' in value &&
    'message' in value &&
    (REFUSAL_KINDS as readonly unknown[]).includes(value.kind)
  );
}

// The kind of a refusal the realm's permission check throws, for a call at
// `level`. The two coarse classes are the ACL's own decisions, which the
// realm records and may admit past; every other authentication or
// authorization error, and the archived seal, is refused at once. Undefined
// for anything that is not a refusal.
export function refusalKindOf(
  error: unknown,
  level: Level,
): RefusalKind | undefined {
  if (
    error instanceof CoarseAuthenticationRequired ||
    error instanceof CoarsePermissionInsufficient
  ) {
    return coarseRefusalKindOf(error, level);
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

// The kind of one of the ACL's own refusals, for a call at `level`. At
// `administer` it is final whoever asked: administration is the ACL's alone
// to grant, so neither anonymous admission nor the policy is asked about it.
export function coarseRefusalKindOf(
  refusal: CoarseRefusal,
  level: Level,
): RefusalKind {
  if (level === 'administer') {
    return 'final';
  }
  return refusal instanceof CoarseAuthenticationRequired
    ? 'unauthenticated'
    : 'insufficient';
}
