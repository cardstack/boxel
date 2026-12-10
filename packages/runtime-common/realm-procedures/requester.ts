import type { OAuthTabPurpose } from '../oauth-tab-token.ts';
import type { RealmResourceIdentifier } from '../realm-identifiers.ts';

// Who is calling a realm or the realm server: one value for every way in,
// built once from whatever credential the call presented. It is total, so
// every credential family maps to one of its states and a credential that
// fails to verify is `unidentified` rather than a refusal: what a failed
// credential means (nobody, on a public read; a final refusal, elsewhere) is
// clearance's decision, made per family. It is lazy, so it carries what
// clearance needs to vouch for a user (when the credential was issued, the
// limits the credential itself sets) and nothing has been checked beyond the
// credential's signature and expiry: revocation, the permission-claim match
// and assume-user run in clearance, only when something needs to know the
// user. It carries no per-realm fact, so one requester serves every realm a
// call reaches.
export type Requester =
  | UserRequester
  | RunRequester
  | UnidentifiedRequester
  | AnonymousRequester
  | RealmInternalRequester;

// How a user's credential came in. A realm session, including the realm's
// own Matrix user's and a render's, is `session`; a read-only session minted
// for ai-bot is `delegated`; an operator's diagnostic session is
// `diagnostic`; a signed capture URL is `capture`; an OAuth access token is
// `oauth`, and the tab token a render holds for an OAuth grant is `tab`.
export type UserVia =
  | 'session'
  | 'delegated'
  | 'diagnostic'
  | 'capture'
  | 'oauth'
  | 'tab';

// What a user's credential itself caps, apart from the user's permissions.
// Set when the requester is built, read by clearance.
export interface RequesterLimits {
  // The most an OAuth caller may do in any realm, from its token's scopes.
  // Only an OAuth caller, or a tab token for its grant, has one. A refusal at
  // the ceiling is final: the realm's policy is never asked about it.
  ceiling?: 'read' | 'write';
  // The one realm the credential is good for: a delegated session's, or the
  // card's realm of a diagnostic session scoped to it.
  boundRealm?: string;
  // The realms a command session's command was given. The credential reads
  // these as its user, and any other realm only as a caller who isn't signed
  // in would.
  commandRealms?: string[];
  // The session is one a realm renders its own cards under: it reads what
  // the realm ACL grants it and reaches no policy grant.
  realmAuthority?: true;
  // What the tab a tab token belongs to is doing.
  tabPurpose?: OAuthTabPurpose;
}

// A call for which a credential names a user.
export interface UserRequester {
  kind: 'user';
  // The user who presented the credential: the session's user, or the OAuth
  // grant's user. The user the call acts as can differ under assume-user,
  // which clearance decides and the clearance records as its effective user.
  bearer: string;
  via: UserVia;
  // When the credential was issued, in epoch seconds, so the operator's
  // revoke-sessions cutoff applies to every session-family credential. For
  // an OAuth caller it is when its grant was created, where the builder
  // knows it; the caller's revocation is its grant's, applied by the
  // provider's lookup on every request, so nothing applies the cutoff to
  // it.
  issuedAt?: number;
  // The OAuth client acting for the user, for an `oauth` or `tab` requester.
  oauth?: {
    clientId: string;
    scopes: readonly string[];
  };
  // The `secure_sessions` row a realm-server session signed in on the secure
  // origin names (ADR 005 §1.2). Set only from a session token that carries
  // the secure-session claim, which only a sign-in on the secure origin
  // mints; never for an OAuth caller or a tab token (ADR 021 §1.6). Whether
  // the row is still live is the realm server's Clear's to ask.
  secureSession?: string;
  limits: RequesterLimits;
}

// A call carrying an automation run's token. The run acts as a person, who
// is the bearer; which realms the run may read or write, and what it may
// write in each, are per realm and so belong to the clearance.
export interface RunRequester {
  kind: 'run';
  bearer: string;
  run: {
    id: string;
    attempt: number;
    // The automation card the run belongs to, from the run's row. Unset on a
    // refusal made before the row is read: the token names the run and whom
    // it acts as, but not its card.
    automationId?: RealmResourceIdentifier;
  };
}

// A call whose credential failed where failing is not final: a token that
// did not verify on a public read, or an assume-user header on the public
// path, which that path cannot honour. Distinct from `anonymous`: nothing is
// known about this caller, so what depends on identity takes the
// conservative answer.
export interface UnidentifiedRequester {
  kind: 'unidentified';
}

// A call that presented no credential at all.
export interface AnonymousRequester {
  kind: 'anonymous';
  // The caller's address, where the realm admitted them by it.
  address?: string;
}

// A call a realm makes to itself from inside the realm server: allowed,
// judged by no ACL, and never sealed.
export interface RealmInternalRequester {
  kind: 'realm-internal';
}
