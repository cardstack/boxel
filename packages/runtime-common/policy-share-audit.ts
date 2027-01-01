import type { LocalPath } from './paths.ts';

// The audit of a policy change against a realm's shares.
//
// Whether people who aren't signed in may use a key is its owner's setting on
// the key, and whether they can use it in a realm is that realm's policy's to
// say: a visitor's call is served only when the policy opens the operation
// and the share's key allows anonymous use. Sharing a key into a realm whose
// policy already opens such calls is refused for a key that doesn't allow
// them, so the sharer agrees knowingly. A policy that comes to open such calls
// after keys were shared into its realm is the other way round, and this
// audit is what makes that change a knowing one too.
//
// A write that would put such a policy in force — the policy card a realm
// names, or the realm's `realm.json` pointing at another one — is audited
// before anything is written. Every share in a governed realm that is bound to
// an operation the new policy opens to visitors with a shared key, and the
// realm's current policy doesn't, is listed. The write is refused with that
// list (`POLICY_OPENS_SHARES_CODE`, 409) unless it carries the list's
// confirmation in `POLICY_AUDIT_CONFIRMATION_HEADER`. A confirmation is the
// fingerprint of the list it was shown, so it confirms exactly that list: a
// share bound, or a key's setting changed, in between makes a new list and a
// new confirmation.
//
// Once a confirmed write lands, each listed share's owner gets a notice:
// visitors now use their key in that realm, or the realm wants visitors to
// use it and they can allow it on the key.
//
// A write is audited from the policy as written, but a policy card's rules
// can be computed by its type's code, from modules, linked cards or search
// results that no write of the card changes. So the realm also screens the
// policy it compiles before putting it in force. Each grant that opens a
// shared-key call to visitors is an opening, named by its rule's type and its
// operation (`sharedKeyOpeningName`). An opening is put in force only once
// the realm has accepted it: a confirmed write that puts it in force accepts
// it, as does a person confirming it once it is held, and the realm accepts
// one on its own where no share bound in the realm is reached by it. Any
// other opening is held: its grant serves signed-in callers as written, and
// visitors not at all, until a person confirms it. A realm that comes to its
// first screen already opening a shared key to visitors holds that opening
// too: nothing records who confirmed it, and whoever times the first screen
// could otherwise slip an opening in. An accepted opening the policy stops
// holding is forgotten, so opening it again asks again, as the same change
// written to the card would. A published realm holds no share of its own:
// it reads what the realm it was published from accepted and binds.
//
// `/mcp` confirms nothing, a write or a held opening alike.

import type { RealmResourceIdentifier } from './realm-identifiers.ts';

// A type as a code ref names it. Spelled out rather than imported, so this
// module stays free of the card API for its non-realm readers (boxel-cli).
interface TypeRef {
  module: RealmResourceIdentifier;
  name: string;
}

export const POLICY_AUDIT_CONFIRMATION_HEADER =
  'x-boxel-policy-audit-confirmation';

export const POLICY_OPENS_SHARES_CODE = 'policy-opens-shares-to-anonymous';

// The title of the refusal a write gets for want of that confirmation, which
// a caller that receives only the status and title tells it apart by.
export const POLICY_OPENS_SHARES_TITLE =
  'Confirm the shared keys this change opens';

// One share the change opens to visitors.
export interface PolicyShareAuditEntry {
  // The realm the share is in, which the policy governs.
  realm: string;
  // The policy card that realm would be governed by.
  policy: string;
  // The share, by id and by its label in the realm, and its owner, a Matrix
  // user id. Null for a saver who can't see the realm's shares, who isn't one
  // of its direct writers: a policy card in one realm can govern another, and
  // only a realm's direct writers see what is shared into it. They are still
  // shown how many keys the change opens there, and to which operations.
  share: string | null;
  label: string | null;
  owner: string | null;
  // Whether the key the share holds allows people who aren't signed in to
  // use it. Visitors start using a key that does as soon as the change is
  // saved; one that doesn't refuses them until its owner allows it.
  keyAllowsAnonymous: boolean;
  // The operations the change opens to visitors that are bound to the share,
  // each as `<module>#<export>.<operation>`, sorted.
  operations: string[];
}

export interface PolicyShareAudit {
  // Sorted by realm, then label.
  entries: PolicyShareAuditEntry[];
  // What the write carries in `POLICY_AUDIT_CONFIRMATION_HEADER` to confirm
  // this list. It is computed from the list in full, so a saver shown it
  // without the share details confirms the same list.
  confirmation: string;
}

// What the realm hands the auditor about one write: the files it changes and
// their content as it will be written.
export interface PolicyWriteAuditRequest {
  realmURL: string;
  paths: LocalPath[];
  // Who is writing: the list is shown to them as they may see it.
  actor: string | null;
  // The content `path` will hold once the write lands, as text.
  contentOf(path: LocalPath): Promise<string>;
  // Whether the card the write puts at `path` is a policy card: its
  // `adoptsFrom`, as written, names RealmPolicy or a type descending from it.
  // Decided from what is written rather than from what is stored, since a
  // realm's pointer can name a card before the card exists.
  writesPolicyCard(path: LocalPath): Promise<boolean>;
}

// The audit of a write that puts shared-key openings in force: every opening
// the policy it puts in force holds in each realm it governs, which the write
// accepts once it lands, and, where it opens shares to visitors that weren't
// open to them, the list of them in full, for the notices, and as the saver is
// shown it.
export interface PolicyWriteAudit {
  audit?: PolicyShareAudit;
  shown?: PolicyShareAudit;
  openings: SharedKeyOpenings[];
}

// The shared-key openings a policy puts in force in one realm, each with the
// bindings it reaches there, by name (`definition#Export.operation`).
export interface SharedKeyOpenings {
  realm: string;
  policy: string;
  openings: string[];
  bindings: Record<string, string[]>;
}

// A binding a screen or an audit asks about: the operation a share is bound
// to, by name and as the type and operation the policy's grants are matched
// against.
export interface SharedKeyBinding {
  name: string;
  codeRef: TypeRef;
  operation: string;
}

// A grant's opening of a shared-key call to visitors, as a realm records it:
// its rule's type, as an adoption chain keys it, and the operation it grants.
export function sharedKeyOpeningName(typeKey: string, operation: string) {
  return `${typeKey}#${operation}`;
}

// What screening a realm's policy reads about the realm.
export interface SharedKeyOpeningsState {
  // Each accepted opening, with the bindings it was accepted as reaching. An
  // accepted opening that comes to reach another, as when a type's module
  // changes what it descends from, is held again until it is confirmed.
  accepted: Map<string, Set<string>>;
  // The operations a share bound in the realm sends its key for, through a
  // binding that can serve a visitor: active, interactive, on an active share
  // whose key can serve visitors at all.
  bound: SharedKeyBinding[];
}

// Supplied by the server a realm runs in, which knows the realms it serves and
// the shares in them. A realm without one audits nothing.
export interface PolicyWriteAuditor {
  // The audit of a write, or undefined where it puts no shared-key opening
  // in force.
  // Rejects when a realm the write would change the policy of can't be
  // audited, so the write is refused rather than let through unaudited.
  audit(
    request: PolicyWriteAuditRequest,
  ): Promise<PolicyWriteAudit | undefined>;
  // Records the notices a confirmed write owes the owners of the shares it
  // listed. Called once the write has landed.
  notify(audit: PolicyShareAudit, savedBy: string | null): Promise<void>;
  // What screening the realm's policy reads.
  sharedKeyOpenings(realmURL: string): Promise<SharedKeyOpeningsState>;
  // Records openings as accepted in a realm, each as reaching the bindings
  // `bindings` names for it (none where it names none). `acceptedBy` is the
  // person who confirmed them, null where the realm accepts them on its own.
  // `pending` marks openings a write accepted as it landed, which no screen
  // has seen in force yet. An opening accepted again reaches the bindings of
  // both.
  acceptSharedKeyOpenings(
    realmURL: string,
    accepted: {
      policy: string;
      openings: string[];
      bindings?: Record<string, string[]>;
      acceptedBy: string | null;
      pending?: true;
    },
  ): Promise<void>;
  // Forgets the accepted openings of a realm its policy no longer holds,
  // `inForce` being the ones it holds. An opening a write accepted as it
  // landed is kept until a screen sees it in force, or for a while if none
  // does, so a screen of the policy the write replaces doesn't forget it.
  forgetSharedKeyOpenings(realmURL: string, inForce: string[]): Promise<void>;
}

// What a write that may change a policy carries from its request.
export interface PolicyAuditOptions {
  // The confirmation the request sent, if any.
  confirmation: string | null;
  // Who is writing, for the notices.
  actor: string | null;
}

// The confirmation a request's headers carry, if any.
export function policyAuditConfirmation(headers: {
  get(name: string): string | null;
}): string | null {
  return headers.get(POLICY_AUDIT_CONFIRMATION_HEADER)?.trim() || null;
}

// What a write that may change a policy carries, from the confirmation its
// call sent (`policyAuditConfirmation`).
export function policyAuditOptions(
  confirmation: string | null,
  actor: string | null | undefined,
): PolicyAuditOptions {
  return { confirmation, actor: actor ?? null };
}

// The audit a refusal carries, read back from an error document's `meta`, or
// undefined where the error is something else.
export function policyShareAuditFromError(
  error: unknown,
): PolicyShareAudit | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  let meta = (error as { meta?: unknown }).meta;
  if (!meta || typeof meta !== 'object') {
    return undefined;
  }
  let { code, audit } = meta as { code?: unknown; audit?: unknown };
  if (code !== POLICY_OPENS_SHARES_CODE || !isPolicyShareAudit(audit)) {
    return undefined;
  }
  return audit;
}

// The audit a refused response's JSON:API error document carries, or
// undefined where the body is anything else.
export function policyShareAuditFromErrorBody(
  body: unknown,
): PolicyShareAudit | undefined {
  let errors = (body as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors)) {
    return undefined;
  }
  for (let error of errors) {
    let audit = policyShareAuditFromError(error);
    if (audit) {
      return audit;
    }
  }
  return undefined;
}

function isPolicyShareAudit(value: unknown): value is PolicyShareAudit {
  if (!value || typeof value !== 'object') {
    return false;
  }
  let { entries, confirmation } = value as Record<string, unknown>;
  let stringOrNull = (v: unknown) => v === null || typeof v === 'string';
  return (
    typeof confirmation === 'string' &&
    Array.isArray(entries) &&
    entries.every(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        typeof entry.realm === 'string' &&
        typeof entry.policy === 'string' &&
        stringOrNull(entry.share) &&
        stringOrNull(entry.label) &&
        stringOrNull(entry.owner) &&
        typeof entry.keyAllowsAnonymous === 'boolean' &&
        Array.isArray(entry.operations) &&
        entry.operations.every((op: unknown) => typeof op === 'string'),
    )
  );
}
