import {
  ArchivedRealmError,
  AuthenticationError,
  AuthorizationError,
  CoarseAuthenticationRequired,
  CoarsePermissionInsufficient,
  RunActsAsNoDirectWriter,
  type RefusedIdentity,
} from '../router.ts';
import type { Level } from './clearance.ts';
import type { RefusalKind, RefusalReason } from './refusal-value.ts';

// A refusal as a value, re-exported for every module that reads it here.
export * from './refusal-value.ts';

// Which decision a check made when it declined a call, before the refusal
// names the caller it was about:
// - `acl-unauthenticated`: the realm ACL found no credential it honors. The
//   ACL's own decision, which the realm records and anonymous admission may
//   still admit past.
// - `acl-insufficient`: the realm ACL found the caller's permission short.
//   The ACL's own decision, which the realm records and its policy may still
//   admit past.
// - `authentication`: a credential the realm cannot accept at all.
// - `authorization`: a credential that may not do this, whatever the ACL
//   says (a read-only run asked to write, a run asked to administer).
// - `archived`: the realm's seal.
// - `not-a-direct-writer`: the person an automation run acts as is not a
//   direct writer of its realm; the run ends.
export type DeclinedAs =
  | 'acl-unauthenticated'
  | 'acl-insufficient'
  | 'authentication'
  | 'authorization'
  | 'archived'
  | 'not-a-direct-writer';

// A check's decline as a value. `refused` names whom it declined where the
// check knew before the request context records it (a run's identity, a
// session Identify verified); otherwise the context names them when the
// decline becomes a refusal (`refusalOf`).
export interface Declined {
  declined: DeclinedAs;
  message: string;
  refused?: RefusedIdentity;
}

// The realm ACL's own decline, which the realm records on the call rather
// than refusing at once (see `coarseAllowed` on `RequestContext`).
export type AclDeclined = Declined & {
  declined: 'acl-unauthenticated' | 'acl-insufficient';
};

export function declined<As extends DeclinedAs>(
  as: As,
  message: string,
  refused?: RefusedIdentity,
): Declined & { declined: As } {
  return { declined: as, message, ...(refused ? { refused } : {}) };
}

export function isAclDeclined(value: Declined): value is AclDeclined {
  return (
    value.declined === 'acl-unauthenticated' ||
    value.declined === 'acl-insufficient'
  );
}

// The reason a decline is refused with. The ACL's two declines have the
// reason of the decision they are (authentication, authorization); the run's
// direct-writer refusal is told apart from the other authorization refusals,
// since it is answered differently.
export function reasonOfDeclined({ declined }: Declined): RefusalReason {
  switch (declined) {
    case 'acl-unauthenticated':
    case 'authentication':
      return { code: 'authentication-required' };
    case 'acl-insufficient':
    case 'authorization':
      return { code: 'forbidden' };
    case 'archived':
      return { code: 'archived' };
    case 'not-a-direct-writer':
      return { code: 'not-a-direct-writer' };
  }
}

// The kind of a decline, for a call at `level`. The ACL's own declines may
// still be admitted past; every other decline, and the seal, is refused at
// once. At `administer` the ACL's decline is final whoever asked:
// administration is the ACL's alone to grant, so neither anonymous admission
// nor the policy is asked about it.
export function kindOfDeclined(value: Declined, level: Level): RefusalKind {
  switch (value.declined) {
    case 'acl-unauthenticated':
      return level === 'administer' ? 'final' : 'unauthenticated';
    case 'acl-insufficient':
      return level === 'administer' ? 'final' : 'insufficient';
    default:
      return 'final';
  }
}

// The decline a refusal class raised describes, for code that still throws
// one: the realm server's own checks, and work that throws despite ADR 055
// §1.3, which the procedure boundary answers as the refusal it is. The two
// coarse classes are the ACL's own declines; the subclass is read before its
// parent. Undefined for anything that is not a refusal.
export function declinedOfThrown(error: unknown): Declined | undefined {
  let as = declinedAsOfThrown(error);
  if (!as) {
    return undefined;
  }
  let refused =
    error instanceof AuthenticationError || error instanceof AuthorizationError
      ? error.refused
      : undefined;
  return declined(as, (error as Error).message, refused);
}

function declinedAsOfThrown(error: unknown): DeclinedAs | undefined {
  if (error instanceof ArchivedRealmError) {
    return 'archived';
  }
  if (error instanceof RunActsAsNoDirectWriter) {
    return 'not-a-direct-writer';
  }
  if (error instanceof CoarseAuthenticationRequired) {
    return 'acl-unauthenticated';
  }
  if (error instanceof CoarsePermissionInsufficient) {
    return 'acl-insufficient';
  }
  if (error instanceof AuthenticationError) {
    return 'authentication';
  }
  if (error instanceof AuthorizationError) {
    return 'authorization';
  }
  return undefined;
}

// The reason of a refusal raised as one of the refusal classes (see
// `declinedOfThrown`). Undefined for anything that is not a refusal.
export function reasonOfThrown(error: unknown): RefusalReason | undefined {
  let value = declinedOfThrown(error);
  return value ? reasonOfDeclined(value) : undefined;
}
