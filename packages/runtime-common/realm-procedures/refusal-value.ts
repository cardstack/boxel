// A refusal as a value, and how to tell one from a result (ADR 055 §1.3,
// ADR 056 §1.2). This module imports no values, so a module that needs only
// `isRefusal` (the shared contract, `contract.ts`) can be loaded first
// without loading the realm through `router.ts`.

import type { OperationError } from '../card-operations/types.ts';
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
// refusals the realm's permission check makes; the next seven are the OAuth
// admission's refusals in the order they are checked (lookup, route map,
// scope, ceiling, assume-user); then a target that is malformed or not there;
// then the three a procedure's work refuses of what the call asked, a card
// write's own refusal, and an atomic batch's; then the three that end a call for want of something the realm needs, not for want
// of permission: its index, and the anonymous budget; then the two a search
// makes of the query it was sent, and the one a capability check makes of
// its questions. A reason is always the decision's own:
// what the caller is shown of it is Disclose's
// (`Refusal.shown`).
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
  // An automation run asked to remove a file in a realm it may only read,
  // which has no overlay to stage the removal in. Nothing was staged.
  | { code: 'run-write-not-staged' }
  // A call to a route only an automation run may call
  // (`RouteOptions.admitsOnlyRuns`) that is no such run. `title` is the
  // error's title where the route's answer carries one.
  | { code: 'not-a-run'; title?: string }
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
  // 400 by each server's own wording. `id` and `lid` name the card the
  // malformed part belongs to, where the answer carries them.
  | { code: 'invalid-input'; id?: string; lid?: string }
  // What the call named is not there: a realm this server doesn't serve, a
  // directory the realm doesn't hold. Answered 404 by each server's own
  // wording; `id` names what wasn't found, where the answer carries it.
  | { code: 'not-found'; id?: string }
  // What the call asked conflicts with what is already there: a run that
  // has submitted all the batches it may, or whose last batch no pass has
  // read. Answered 409.
  | { code: 'conflict' }
  // What the call asked to create is already there: a workspace at an
  // endpoint that exists. `id` names what exists. A retry whose first
  // attempt landed is refused so, which is what makes it safe. Answered by
  // each server's own wording: the realm server's `400`, a realm's `409`.
  | { code: 'already-exists'; id: string }
  // What the call asked is well formed but can't be done as asked: a batch
  // whose cost can't be estimated, a request over a run's caps. Answered
  // 422.
  | { code: 'unprocessable' }
  // What the call asked for isn't ready yet, and asking again later may
  // find it: a batch still being answered before its deadline. Answered
  // 425.
  | { code: 'too-early' }
  // A card write the realm refused, as the write decided it: the policy
  // gate's "not permitted", a conditional write whose card moved, a policy
  // audit's conflict, a document the card's type can't take, a path that
  // holds no card. `error` is the refusal at the status the write chose,
  // naming the card it is about: the one written, or the side-loaded card
  // (`included`) the refusal is about.
  | { code: 'card-write-refused'; error: CardWriteError }
  // A file's verbatim write (`writeSource`, `writeBinary`) the realm refused,
  // as the write decided it: the policy gate's "not permitted", bytes over
  // the realm's size limit for the file's kind, a policy audit's conflict, an
  // automation run's write that the run's commit would refuse. `error` is
  // the refusal at the status the write chose, in the form the route
  // answers it in.
  | { code: 'file-write-refused'; error: FileWriteError }
  // An atomic batch the realm refused, as the batch decided it: a path an
  // `add` found already holding a file, an `update` of a path holding none, a
  // reserved path, a malformed batch, the policy gate's refusal, a card the
  // write couldn't store. Nothing in the batch was written.
  | { code: 'atomic-write-refused'; refused: AtomicWriteRefusal }
  // An automation run asked for a report on the whole realm from the index
  // after staging files there (ADR 027 §1.3): the index holds only what the
  // realm made from its committed files, so the report would describe files
  // the run no longer sees. Answered 406; `id` is the URL the call named.
  | { code: 'run-staged'; id: string }
  // The realm's index is not available, so nothing it would answer from it
  // can be answered.
  | { code: 'index-unavailable' }
  // A caller the realm admitted without a session whose address has used up
  // the realm's anonymous budget for now, or a connection through `/mcp`
  // that has used up its rate bucket. `retryAfterSeconds` is when it may try
  // again.
  | { code: 'rate-limited'; retryAfterSeconds: number }
  // A caller the realm admitted without a session whose budget could not be
  // read, so the call was not counted and not run. Also a call through
  // `/mcp` whose connection's rate bucket could not be read.
  | { code: 'count-unavailable' }
  // The server is running as many searches as it may, and none finished in
  // time for this one to start: it was shed, and may try again after
  // `retryAfterSeconds`. The caller is not at fault.
  | { code: 'overloaded'; retryAfterSeconds: number }
  // A named query's own refusal, as the operation worded it: the declaration
  // names no such operation, its parameters are wrong, it needs a signed-in
  // caller. Answered as the JSON:API error it is, at its status, so a client
  // reads its `code`.
  | { code: 'operation-refused'; error: OperationError }
  // An operations batch's own refusal, as the batch worded it: a malformed
  // envelope, an entry no grant admits, an entry refused while staging or at
  // the write lock, a write in a read-only batch. Answered as the errors
  // document the operations envelope answers with, at its status, never
  // cached, and saying when to come back for a limit.
  | { code: 'operations-refused'; error: OperationError }
  // A search whose query or rendering is malformed, answered with the search
  // error body and the refusal's message.
  | { code: 'invalid-query' }
  // A capability check whose questions are malformed or past the cap,
  // refused whole: answered at the error's status with the error, as the
  // capability check route words its own answers.
  | { code: 'invalid-capability-check'; error: OperationError }
  // A lint whose source is empty, or only whitespace: there is nothing to
  // lint. Answered 400, as the lint route words its own answers.
  | { code: 'empty-lint-source' }
  // An automation view's query that names no automation, or names one
  // badly. Answered 400 with the message, as the automation views word
  // their own answers.
  | { code: 'invalid-automation-query' }
  // A run route's own refusal of what the run asked, once Clear admitted
  // it: a commit the realm won't take, a log request too large or
  // malformed. Answered as the JSON:API error it is, at its status.
  | { code: 'run-refused'; error: RunRefusal }
  // A connect session (ADR 052) the realm no longer accepts. `connectStatus`
  // tells the site whether the visitor signs in again or is signed out.
  | {
      code: 'connect-session-dead';
      connectStatus: 'sign-in-again' | 'signed-out';
    }
  // The call would run code the caller chose in a render, under a session
  // holding the user's permissions, and the caller's credential has a
  // ceiling (an OAuth grant, a connect session) that nothing on this path
  // could hold that code to: only a tab token bounds such code (ADR 021
  // §1.5), and the path has none. Final. Answered 403.
  | { code: 'render-credential-unavailable' };

// A card write's refusal (`card-write-refused`): its status, title and
// detail, and the card it names, by URL (`id`) or by the local id the caller
// sent (`lid`). `included` is the side-loaded card's resource where the
// refusal is about that card rather than the one being written.
export interface CardWriteError {
  status: number;
  title?: string;
  detail: string;
  id?: string;
  lid?: string;
  included?: Record<string, unknown>;
}

// A run route's refusal (`run-refused`): its status, the stable `code` a
// run reads, and what it says, with a title where the route's answer carries
// one.
export interface RunRefusal {
  status: number;
  code: string;
  title?: string;
  detail: string;
}

// A file write's refusal (`file-write-refused`), in one of the three forms
// the verbatim write routes answer one in:
// - `error`: the realm's own error at its status, with what it says beside
//   its message (`meta`), answered and logged as a route's thrown error is.
// - `run-error`: an automation run's write that the run's commit would
//   refuse, answered as a JSON:API error naming its `code`, as the commit
//   names it.
// - `text`: a run that is no longer running, answered with `detail` alone.
export type FileWriteError =
  | {
      as: 'error';
      status: number;
      title?: string;
      detail: string;
      meta?: Record<string, unknown>;
    }
  | {
      as: 'run-error';
      status: number;
      title: string;
      detail: string;
      code?: string;
    }
  | { as: 'text'; status: number; detail: string };

// An atomic batch's refusal (`atomic-write-refused`), in the words the
// `/_atomic` route answers it with:
// - `errors`: a JSON:API errors document at `status`, each error as the batch
//   worded it. `alreadyExists` names the paths an `add` found already
//   holding a file.
// - `card-error`: a card error the write raised, answered as the realm's
//   error document for it (`body`), with its status, title and, for a
//   refusal that says when to come back, `retryAfterSeconds`.
// - `run-not-running`: an automation run whose row no longer lets it write.
export type AtomicWriteRefusal =
  | {
      as: 'errors';
      status: number;
      errors: Record<string, unknown>[];
      alreadyExists?: string[];
    }
  | {
      as: 'card-error';
      status: number;
      title?: string;
      body: Record<string, unknown>;
      retryAfterSeconds?: number;
    }
  | { as: 'run-not-running' };

export type RefusalReasonCode = RefusalReason['code'];

export const REFUSAL_REASON_CODES = [
  'authentication-required',
  'forbidden',
  'archived',
  'not-a-direct-writer',
  'run-write-not-staged',
  'not-a-run',
  'token-not-in-header',
  'form-body-too-large',
  'token-refused',
  'route-not-mapped',
  'insufficient-scope',
  'ceiling-exceeded',
  'assume-user',
  'invalid-input',
  'not-found',
  'conflict',
  'already-exists',
  'unprocessable',
  'too-early',
  'card-write-refused',
  'file-write-refused',
  'atomic-write-refused',
  'run-staged',
  'index-unavailable',
  'rate-limited',
  'count-unavailable',
  'overloaded',
  'operation-refused',
  'operations-refused',
  'invalid-query',
  'invalid-capability-check',
  'empty-lint-source',
  'invalid-automation-query',
  'run-refused',
  'connect-session-dead',
  'render-credential-unavailable',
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

// What a refusal is shown to its caller as, where that is not its reason:
// the mask Disclose puts on it (`disclose.ts`), so the caller learns no more
// than the realm tells anyone the same mask covers. The refusal keeps its
// reason and kind, which logs and in-process readers read.
// - `not-found`: told `id` is not there, as of a card no grant admits and of
//   one that does not exist.
// - `sign-in`: told to authenticate, in the form a route's own refusals take
//   in a realm with a policy (an `actor-required` error).
// - `discovery`: a `HEAD` given the realm-identity answer, which says nothing
//   about the path.
export type ShownAs =
  | { as: 'not-found'; id: string }
  | { as: 'sign-in' }
  | { as: 'discovery' };

export const SHOWN_AS = [
  'not-found',
  'sign-in',
  'discovery',
] as const satisfies readonly ShownAs['as'][];

type UnlistedShownAs = Exclude<ShownAs['as'], (typeof SHOWN_AS)[number]>;
const everyShownAsListed: [UnlistedShownAs] extends [never] ? true : never =
  true;
void everyShownAsListed;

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
  // What the caller is shown in place of the reason, set only by Disclose.
  shown?: ShownAs;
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
    (REFUSAL_REASON_CODES as readonly unknown[]).includes(value.reason.code) &&
    (!('shown' in value) ||
      value.shown === undefined ||
      (typeof value.shown === 'object' &&
        value.shown !== null &&
        'as' in value.shown &&
        (SHOWN_AS as readonly unknown[]).includes(value.shown.as)))
  );
}
