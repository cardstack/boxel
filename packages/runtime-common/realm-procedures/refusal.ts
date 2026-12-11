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
import type { Requester } from './requester.ts';

// The three kinds of refusal clearance makes. A kind records which decision
// the check made (ADR 056 §1.2), which the HTTP mapper and the refusal matrix
// read. Nothing runs after a refusal Clear returns, so a kind never says what
// may still admit the call.
// - `unauthenticated`: nobody signed in, or a credential the realm could not
//   accept, where one it accepts might have been admitted.
// - `insufficient`: a known user whose permission fell short.
// - `final`: a refusal no credential or grant could have changed. An OAuth
//   caller's ceiling, a delegated or diagnostic session asked to write, a run
//   the run's row refuses, a revoked session, administration, and an archived
//   realm's seal are all final.
export const REFUSAL_KINDS = [
  'unauthenticated',
  'insufficient',
  'final',
] as const;
export type RefusalKind = (typeof REFUSAL_KINDS)[number];

// Why a call was refused, as a code precise enough that the HTTP response
// the realm gives for it can be built from it alone (`http.ts`), and that an
// in-process caller can act on without parsing HTTP. The first four are the
// refusals the realm's pipeline raises as classes (`router.ts`); the next
// seven are the OAuth admission's refusals in the order they are checked
// (lookup, route map, scope, ceiling, assume-user); the last is the HTTP
// escape hatch.
export type RefusalReason =
  // A credential the realm cannot accept, or none where one is needed.
  | { code: 'authentication-required' }
  // A caller the realm knows, whose permission falls short, or a credential
  // that may not do this (a read-only session asked to write, a run asked to
  // administer).
  | { code: 'forbidden' }
  // The realm is archived and sealed to this caller.
  | { code: 'archived' }
  // The person an automation run acts as is not a direct writer of the
  // run's realm; the run ends.
  | { code: 'not-a-direct-writer' }
  // An OAuth token sent in the query string or a form body (RFC 6750 §2).
  | { code: 'token-not-in-header' }
  // A form body too large to look through for a token.
  | { code: 'form-body-too-large' }
  // The provider's lookup refused the token: unknown, expired, revoked, or
  // for another resource.
  | { code: 'token-refused' }
  // No scope of the resource maps the route the router selected.
  | { code: 'route-not-mapped' }
  // The token's scopes don't reach the route. `scope` names the scopes that
  // would (any one of them).
  | { code: 'insufficient-scope'; scope: string[] }
  // The token's scopes don't reach the level the call needs. `scope` names
  // the scopes that would (any one of them); empty where none can, as for
  // administering a realm.
  | { code: 'ceiling-exceeded'; scope: string[] }
  // An OAuth caller asked to act as another user, which none may.
  | { code: 'assume-user' }
  // What the call named is not well formed: a URL that is none, a body that
  // isn't JSON. A codec's target reader and a procedure refuse it; answered
  // 400 by each server's own wording.
  | { code: 'invalid-input' }
  // What the call named is not there: a realm this server doesn't serve, a
  // directory the realm doesn't hold. Answered 404 by each server's own
  // wording; `id` names what wasn't found, where the answer carries it.
  | { code: 'not-found'; id?: string }
  // A refusal the realm words as a response rather than as a value (the
  // policy-worded not-found and sign-in answers, a non-reader's `HEAD`, the
  // index being unavailable, and the anonymous budget), carried as that
  // response, which the mapper passes through (ADR 055 §1.3, ADR 056 §1.2).
  | { code: 'http'; response: Response };

export type RefusalReasonCode = RefusalReason['code'];

export const REFUSAL_REASON_CODES = [
  'authentication-required',
  'forbidden',
  'archived',
  'not-a-direct-writer',
  'token-not-in-header',
  'form-body-too-large',
  'token-refused',
  'route-not-mapped',
  'insufficient-scope',
  'ceiling-exceeded',
  'assume-user',
  'invalid-input',
  'not-found',
  'http',
] as const satisfies readonly RefusalReasonCode[];

// Every code of the union is listed above: a code added to `RefusalReason`
// without being listed fails to compile here.
type UnlistedReasonCode = Exclude<
  RefusalReasonCode,
  (typeof REFUSAL_REASON_CODES)[number]
>;
const everyReasonCodeListed: [UnlistedReasonCode] extends [never]
  ? true
  : never = true;
void everyReasonCodeListed;

// A refusal as a value. It keeps the requester it refused and the user the
// call acted as, so the policy can judge that user by who they are, and so a
// log or a response names the same caller the decision was about. The
// `refusal` mark tells it from a result that happens to share its keys.
export interface Refusal {
  refusal: true;
  kind: RefusalKind;
  reason: RefusalReason;
  requester: Requester;
  // The user the call acted as when it was refused: the requester's bearer,
  // or the assumed user under assume-user. The policy judges this user, not
  // the bearer. Unset when the call authenticated nobody.
  effectiveUser?: string;
  message: string;
}

// What a procedure returns: its result, or a refusal as a value (ADR 055
// §1.3). Tell them apart with `isRefusal`.
export type Result<T> = T | Refusal;

export function isRefusal(value: unknown): value is Refusal {
  return (
    typeof value === 'object' &&
    value !== null &&
    'refusal' in value &&
    value.refusal === true &&
    'kind' in value &&
    (REFUSAL_KINDS as readonly unknown[]).includes(value.kind) &&
    'reason' in value &&
    typeof value.reason === 'object' &&
    value.reason !== null &&
    'code' in value.reason &&
    (REFUSAL_REASON_CODES as readonly unknown[]).includes(value.reason.code)
  );
}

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
