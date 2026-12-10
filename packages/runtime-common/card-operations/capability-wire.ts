import type { ResolvedCodeRef } from '../code-ref.ts';
import type { OperationErrorCode } from './types.ts';

// ============================================================================
// What a capability check says on the wire.
//
// Kept apart from the check itself so both ends can read it. The decision runs
// in the realm and reaches the operation core (and through it bxl); a card
// module asking `@context.canInvoke` or `@context.keyReadiness` only ever holds
// these shapes, and has to
// be able to import them from the barrel without taking that typecheck program
// on.
// ============================================================================

// The most questions one request may carry: its `checks` pairs and its
// `grantedPaths` questions together. A request over it is refused whole with a
// 400. A fixed part of the contract rather
// than a deployment knob, because an uncapped check is an enumeration
// primitive and a caller has to be able to know where the boundary is.
//
// Sized off what a view asks: a default search page holds 100 cards, and a
// template gating a handful of controls on each of them coalesces into one
// request under this ceiling. A view larger than that sends more than one,
// which is the client's business and costs the realm nothing extra — the work
// is bounded per request either way, which is the point of the cap.
export const CAPABILITY_CHECK_CAP = 100;

// One question: may this caller invoke this operation on this target?
//
// A target names either a stored card, by URL, or a type, by code ref — the
// second being what a "New Classroom" button asks about, where the card it
// would create does not exist yet.
//
// A pair that also asks for `readiness` is asked whether the call would get
// the credentials it sends, and what would fix it if not (`KeyReadiness`).
//
// A pair about a type may say where the card it would create goes, as a create
// does: `directory`, the realm-relative directory the create is aimed at, as a
// `POST` to that directory is, or `creationPath`, the path the card would be
// stored at. A grant's paths are matched against where the card lands. A pair
// that names neither is judged where a create that names neither lands: in
// the directory its declaration names, or at the realm's root.
export interface CapabilityCheck {
  target: string | ResolvedCodeRef;
  operation: string;
  readiness?: true;
  directory?: string;
  creationPath?: string;
}

// Whether a `callApi` would have the credentials it sends when this caller
// invokes it from a card, and if not, what would fix it. It names what to show
// rather than why: a reader is never told who owns a share, a budget or the
// names of a realm's shares, so none of those is in an answer.
//
// - `ready`: every slot would be filled. An operation that sends no key, or
//   that is not a `callApi`, is ready as far as keys go.
// - `needs-connect`: a `{{userKey}}` slot has no approval, and none of the
//   caller's keys has a grant covering the operation's destination.
// - `needs-approval`: the caller has a key that could fill it, but the
//   operation isn't approved here, or not for interactive use.
// - `needs-reapproval`: what the operation sends changed since it was
//   approved.
// - `needs-admin`: a slot the realm fills from a share has no share approved
//   for it, or one that is suspended or not approved for this use, and the
//   caller isn't the one who could approve it; or the OAuth client a slot's
//   key mints its tokens through is broken, deleted, unshared or suspended,
//   which only that client's administrator can fix.
// - `needs-sign-in`: the caller isn't signed in, and a slot takes their own
//   key.
// - `rate-limited`, `over-budget`, `credential-rejected`: the caller's limit,
//   the share's budget, or the vendor refusing the key.
export type KeyReadiness =
  | 'ready'
  | 'needs-connect'
  | 'needs-approval'
  | 'needs-reapproval'
  | 'needs-admin'
  | 'needs-sign-in'
  | 'rate-limited'
  | 'over-budget'
  | 'credential-rejected';

// One answer, in the position its question was asked in.
export interface CapabilityAnswer {
  // Echoed from the question, so an answer read on its own says what it is
  // about and a client that reorders its own list cannot misread one.
  operation: string;
  target: string | ResolvedCodeRef;
  directory?: string;
  creationPath?: string;
  // Whether the gate would admit the invocation. For a caller who may not read
  // the realm this is the whole answer.
  allowed: boolean;
  // Set where a grant matched but its predicate has still to run against a
  // document this check does not hold: the card a create against a type would
  // mint. The control is worth rendering and the call may still be refused.
  // Never set for a stored card, whose predicate is judged against the card as
  // it is stored now. Never set for a caller who may not read the realm, who
  // is told `allowed` alone.
  conditional?: true;
  // Why the gate refused, as the code the invocation itself would carry.
  // Withheld from a caller who may not read the realm, for whom every refusal
  // reads the same.
  reason?: OperationErrorCode;
  // For a pair that asked for it, where `allowed` is true: a caller the realm
  // won't let invoke the operation has no credentials to be ready with. The
  // one refusal that carries it is `actor-required` to a caller who may read
  // the realm, since signing in is what would fix it, and what they would
  // need after that is what the card shows. Absent where the realm can't
  // tell, such as one that sends no request to an outside service.
  readiness?: KeyReadiness;
}

// One question about paths: under which paths may this caller invoke this
// operation on cards of this type? The host asks it about a path the caller
// chooses, such as where a create lands or the path a history read reads.
//
// The paths are the ones the gate matches (ADR 038 §1.4): for a create, where
// the card lands, not the directory the create is aimed at. A create aimed at
// `D` lands at `D/<type directory>/<id>.json`, so a grant on `Post/` comes
// back as `Post/`, which admits a create of a `Post` aimed at the root, and a
// grant on one file comes back as that file. A client offering directories to
// aim a create at derives them from these with the type's directory.
//
// Counted with the request's pairs against `CAPABILITY_CHECK_CAP`.
export interface GrantedPathsCheck {
  type: ResolvedCodeRef;
  operation: string;
}

// One answer, in the position its question was asked in. `paths` is `'none'`
// where the caller may invoke the operation nowhere, `'every'` where they may
// anywhere their permissions or the policy reach, and otherwise the
// realm-relative paths they may invoke it under, decoded as the realm resolves
// a path: a directory ends in `/`, and a file doesn't. A grant whose `where`
// reads the card it judges is in none of them, so a pair asked about one
// target in `checks` stays the final answer for that target.
//
// A create from a caller whose writes the realm declines outright, such as
// one who isn't signed in, answers `'none'`: the realm picks where their card
// lands, so no path is theirs to choose, and their `checks` pair for the type
// says whether they may create it at all.
//
// Answered only to a caller whose permissions let them read the realm, who
// can already see every directory it holds. A response to anyone else carries
// no `grantedPaths` at all, since a directory's name can be sensitive.
export interface GrantedPathsAnswer {
  type: ResolvedCodeRef;
  operation: string;
  paths: 'none' | 'every' | string[];
}
