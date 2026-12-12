import {
  ArchivedRealmError,
  AuthenticationError,
  AuthorizationError,
  CoarseAuthenticationRequired,
  RunActsAsNoDirectWriter,
  isCoarseRefusal,
  type CoarseRefusal,
} from '../router.ts';
import type { Level } from './clearance.ts';
import type { RefusalKind, RefusalReason } from './refusal-value.ts';

// A refusal as a value, re-exported for every module that reads it here.
export * from './refusal-value.ts';

// The reason of a refusal raised as one of the refusal classes. The two
// coarse classes are the ACL's own decisions and have their superclass's
// reason; the run's direct-writer refusal is told apart from the other
// authorization errors it is one of, since it is answered differently.
// Undefined for anything that is not a refusal.
export function reasonOfThrown(error: unknown): RefusalReason | undefined {
  if (error instanceof ArchivedRealmError) {
    return { code: 'archived' };
  }
  if (error instanceof RunActsAsNoDirectWriter) {
    return { code: 'not-a-direct-writer' };
  }
  if (error instanceof AuthenticationError) {
    return { code: 'authentication-required' };
  }
  if (error instanceof AuthorizationError) {
    return { code: 'forbidden' };
  }
  return undefined;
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
  if (isCoarseRefusal(error)) {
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
