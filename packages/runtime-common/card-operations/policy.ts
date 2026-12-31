import stableStringify from 'safe-stable-stringify';

import { isResolvedCodeRef } from '../card-document-shape.ts';
import { now } from '../clock.ts';
import { realmPathRef } from '../constants.ts';
import type { CodeRef, ResolvedCodeRef } from '../code-ref.ts';
import { computeContentHash } from '../content-hash.ts';
import { isFilterRefersToNonexistentTypeError } from '../definition-lookup.ts';
import type { Definition } from '../definitions.ts';
import { codeRefFromInternalKey } from '../index.ts';
import type { IndexedInstanceSource } from '../index-query-engine.ts';
import { logger } from '../log.ts';
import {
  parsePathSpecifier,
  pathLimitOf,
  pathSpecifierMatches,
  pathSpecifiersOverlap,
  type PathSpecifier,
} from '../path-specifier.ts';
import { RealmPaths } from '../paths.ts';
import { PRERENDERED_HTML_FORMATS } from '../prerendered-html-format.ts';
import { filterNestsDeeperThan, MAX_FILTER_DEPTH } from '../query.ts';
import { rri } from '../realm-identifiers.ts';
import { chainType } from './adoption-chain.ts';
import { carriesBuiltIn } from './dispatch.ts';
import {
  resolveDeclaredDirectory,
  type DeclaredDirectory,
} from './create-placement.ts';
import { createLanding } from './executors.ts';
import {
  compilePolicyFilter,
  pathsFilterReads,
  readsPathAlike,
} from './policy-filter.ts';
import {
  ANONYMOUS_ACTOR,
  fixedText,
  namesAnonymous,
  settleActor,
} from './anonymous-actor.ts';
import {
  compileGrantExpression,
  GRANT_EXPRESSION_NAMES,
  type CompiledGrantExpression,
  type GrantExpressionName,
} from './grant-expressions.ts';
import { profileRefusals, type RequestContextCall } from './policy-profile.ts';
import { readsNothingOfTheCard } from './policy-card-independent.ts';
import {
  moduleAccessIssues,
  type ModuleAccessPolicyRule,
} from './policy-module-access.ts';
import { classifyPredicateTiers } from './policy-tiers.ts';
import { elapsedMs, emitPolicyCompile, recordSafely } from './telemetry.ts';
import {
  reachIssues,
  type ReachingGrant,
  type ReadableType,
} from './policy-reach.ts';
import {
  ANONYMOUS_ELIGIBLE_OPERATIONS,
  isDefinitionFreeBaseOperation,
  isRealmPathOperation,
  isWrite,
  linkStrategyOf,
  readLinkStrategyOf,
  policyIssueSeverity,
  unshareableFormatsOf,
  type BaseOperation,
  type OperationQueryFilterTemplate,
  type PolicyIssue,
  type PolicyIssueCode,
} from './types.ts';

// A realm's policy compiled for the gate: the RealmPolicy card that the realm's
// `realm.json` names, with every `where` parsed and canonicalized under BXL's
// `policy` profile, and every grant on a query carrying the search filter its
// predicate compiles to.
//
// Only what compiled is here. A rule or grant that did not compile is left out
// and recorded in `issues`, against the rule or grant that caused it, and the
// rest of the policy applies. So a grant whose predicate failed can never be
// mistaken for a grant that has no condition, and a grant that could only ever
// be refused is not held as though it admitted something.
//
// A policy is only ever compiled from what its card holds now. Nothing falls
// back to an earlier compilation, or to an earlier visit's record of the card,
// when the current one does not compile: that would keep serving a grant an
// administrator had just removed. A card that cannot be read as it stands
// compiles to no rules at all, so it grants nothing.
//
// The compiled policy holds no decision. What a predicate says about one
// caller and one card depends on data that changes without the policy
// changing, so only the policy itself is cached.
export interface CompiledRealmPolicy {
  // The policy card, as the realm's pointer names it.
  card: string;
  // The card's `meta.version`: the fingerprint of the stored source this was
  // compiled from. Absent when the card could not be read, or when what the
  // index holds of it is an earlier visit's, and for a draft, which no card
  // stores.
  version: string | undefined;
  rules: CompiledPolicyRule[];
  issues: PolicyIssue[];
  // Set when the policy as a whole did not compile: its card is not in the
  // index, did not load, is not a RealmPolicy, or holds its rules in no shape
  // a rule can be read from, or the card's latest index visit failed with the
  // failure kept off its row. Such a policy has no rules. The realm names a
  // policy and cannot say what it grants, so the gate refuses every caller it
  // judges exactly as it refuses one when the realm's policy card is missing.
  uncompilable?: true;
  // Set on a draft compiled for an explain (see `compileDraftPolicy`), which
  // no realm holds in force.
  draft?: true;
  // The operations some live grant opens to callers who aren't signed in.
  // Absent when no grant does, which is what lets a realm answer such a caller
  // without judging anything: it reads this, and nothing else of the policy.
  // Of those, the ones whose grants open a write, made as the user the grant's
  // `actingUser` names.
  anonymous?: { operations: string[]; writes: string[] };
  // The policy card's fields as its index visit recorded them, which a grant's
  // expressions read through `policy()`. Absent for a card that couldn't be
  // read.
  fields?: Record<string, unknown>;
  // The shared-key openings the realm holds back from visitors until a person
  // confirms them: grants of the compiled policy that open a `callApi` sending
  // a shared key to callers who aren't signed in, which the policy in force
  // keeps for signed-in callers alone. Absent when none is held.
  withheld?: WithheldSharedKeyOpening[];
}

export interface WithheldSharedKeyOpening {
  // As `sharedKeyOpeningName` names it.
  opening: string;
  targetType: ResolvedCodeRef;
  operation: string;
}

export interface CompiledPolicyRule {
  // The card type the rule governs, resolved against the policy card's URL.
  targetType: ResolvedCodeRef;
  // Where the rule is in the policy card, as a path into its attributes in
  // the form `PolicyIssue.path` takes: `rules[2]`. The author's position, so a
  // rule left out before it does not move it.
  path: string;
  // The realm paths every grant in the rule is limited to: a grant admits a
  // target only where the target's path falls under one of these prefixes
  // and under one of its own. Absent for a rule with no path limit, which is
  // what an absent or empty `paths` means.
  paths?: PathSpecifier;
  grants: CompiledOperationGrant[];
}

export interface CompiledOperationGrant {
  operation: string;
  // Where the grant is in the policy card, as `rules[2].grants[1]`.
  path: string;
  // The realm paths the grant is limited to: it admits a target only where
  // the target's path falls under one of these prefixes. Absent for a grant
  // with no path limit, which is what an absent or empty `paths` means.
  paths?: PathSpecifier;
  // Absent for a grant with no condition.
  where?: CompiledPolicyPredicate;
  // Set on a grant whose `where` names the caller who isn't signed in
  // (`"anonymous"`), which is the only kind of grant that admits one.
  anonymous?: CompiledAnonymousGrant;
  // For a grant on a query, the search filter the grant admits: the cards of
  // the rule's type that its predicate holds for, as a wire filter template
  // whose `{ $ref: 'actor' }` markers a search fills in with the caller. A
  // search the policy scopes composes it into the caller's filter rather than
  // judging each card it finds.
  //
  // Absent on every other grant. A `read` grant never has one: reading a card
  // whose id you were given and enumerating every card of a type are
  // different powers. Absent too on a query grant whose predicate has no
  // filter, which is recorded as a `policy-not-filterable` issue. That grant
  // admits no search, and its predicate is kept as it is. And absent on a
  // query grant whose predicate a search settles, which carries
  // `settledFilter` instead.
  filter?: OperationQueryFilterTemplate;
  // For a query grant whose `where` names the caller who isn't signed in, the
  // filter it admits such a caller's search with: its predicate as it reads
  // for that caller, with `actor()` settled as `"anonymous"` before it is
  // compiled. `filter` is the predicate as it reads for a signed-in caller,
  // for whom `actor() == "anonymous"` never holds. Either is absent where the
  // predicate can never hold for that caller, and the grant admits no search by
  // them.
  anonymousFilter?: OperationQueryFilterTemplate;
  // For a query grant whose `where` reads nothing of the card it judges (see
  // `readsNothingOfTheCard`), the filter it admits a search with where that
  // `where` holds for the search's caller: every card of the rule's type. The
  // predicate holds or fails for every card alike, so a search settles it
  // once, for its caller, before it composes anything, and composes this only
  // where it holds. Such a grant carries no `filter`, so nothing that composes
  // a grant without settling it first can widen a search with this one.
  // `anonymousSettledFilter` is the same for a caller who isn't signed in, on
  // a grant whose `where` names them. Either is absent where the predicate as
  // it reads for that caller is settled when the policy compiles, as
  // `actor() != "anonymous"` is, and the grant then carries `filter` or
  // `anonymousFilter`, or nothing, as any grant does.
  settledFilter?: OperationQueryFilterTemplate;
  anonymousSettledFilter?: OperationQueryFilterTemplate;
  // For a grant carrying a filter, each path it compares that some card of
  // the governed realm reads differently from the rule's type, with the types
  // of those cards: descendants of the rule's type whose own declarations
  // read the path otherwise. `item.on` admits a descendant's cards, and for
  // such a card the index holds what its own type makes of the path, which
  // the predicate never reads. So a search keeps each comparison of the path
  // from judging those cards, and leaves the rest of the filter to. Absent
  // when no card of the realm reads a path differently.
  misreadingTypes?: { path: string; types: MisreadingType[] }[];
}

// How a grant treats the callers who aren't signed in that its `where` admits.
export interface CompiledAnonymousGrant {
  // What the realm counts such a caller's requests through the grant under.
  // It identifies the grant's anonymous-access behavior, so moving an
  // unchanged grant does not reset its budget while grants with different
  // traffic or acting-user controls stay separate.
  id: string;
  // Whether the grant's operation writes.
  writes: boolean;
  // Set where the grant's operation is a `callApi`, which sends a request
  // outside the realm and so travels in the write lane, as a write does,
  // without writing anything.
  sendsOutside?: true;
  // Set where that `callApi` sends a key shared with the realm: such a
  // caller is served only through a share whose key allows anonymous use.
  sendsSharedKey?: true;
  // For a grant on a write: who such a caller's writes are made as. Settled
  // for each write, once the target is known. A write grant without one admits
  // no write by such a caller.
  actingUser?: CompiledGrantExpression;
  // The addresses the grant refuses. Settled once per request, before the
  // target is read.
  blocklist?: CompiledGrantExpression;
  // How many requests one address may make through the grant in a window. A
  // half left out is the platform's.
  rateLimitRequests?: CompiledGrantExpression;
  rateLimitWindowSeconds?: CompiledGrantExpression;
}

// A type whose cards read a path differently from the rule's type.
export interface MisreadingType {
  type: CodeRef;
  // The types descending from it that the governed realm holds cards of and
  // that read the path as the rule's type does, having redeclared it back. A
  // type filter matches a type's descendants too, so these are named for the
  // search to keep. Absent when there are none.
  except?: CodeRef[];
}

export interface CompiledPolicyPredicate {
  // The predicate as the author wrote it.
  source: string;
  // The canonical BXL that the `policy` profile accepted.
  canonical: string;
  // Whether the gate judges the predicate against the snapshot: the target's
  // stored source with its indexed computed values and linked cards' values
  // laid under it. Set where the author annotated the predicate
  // `snapshot: true` and it reads one of those. An annotated predicate that
  // reads the stored source alone is judged against the stored source, and
  // pays no index read.
  snapshot: boolean;
  // Set when the predicate calls `actor()`. Such a predicate is evaluated only
  // for a caller who has one: a signed-in caller's is their user id, and one
  // who isn't signed in has `"anonymous"`.
  readsActor?: true;
}

// Which signed-in callers a compiled predicate could ever admit: whether it
// reads nothing of the card (see `readsNothingOfTheCard`), so it holds or
// fails for a caller whatever the card, and whether it can never hold for a
// signed-in caller, as `actor() == "anonymous"` can't. Kept beside the
// compiled policy rather than in it. Undefined for a predicate this process
// didn't compile, which a caller reads as one that could admit anyone.
export interface PredicateReach {
  cardIndependent: boolean;
  neverSignedIn: boolean;
}

const predicateReaches = new WeakMap<CompiledPolicyPredicate, PredicateReach>();

export function predicateReach(
  where: CompiledPolicyPredicate,
): PredicateReach | undefined {
  return predicateReaches.get(where);
}

// The type every policy card adopts from. It is defined in the catalog realm,
// which a deployment serves under this prefix.
export const realmPolicyRef: ResolvedCodeRef = {
  module: rri('@cardstack/catalog/realm-policy/realm-policy'),
  name: 'RealmPolicy',
};

// What compiling reads and resolves. The realm provides each of these on its
// own authority, never the caller's. A policy card commonly lives in a realm
// the caller cannot read, and reading it under the caller's authority would
// need the policy to be loaded already.
export interface PolicyCompileEnvironment {
  // The policy card's row as its index visit recorded it, read directly and
  // not through any realm's request handling. Its rendering plays no part: a
  // card whose render failed still says what it grants.
  readCard(url: URL): Promise<IndexedInstanceSource | undefined>;
  resolveCodeRef(
    codeRef: { module: string; name: string },
    relativeTo: URL,
  ): ResolvedCodeRef | undefined;
  // A type's definition, with the adoption chain recorded beside it: the type
  // itself and every type it descends from, each keyed as `typeKey` keys it.
  lookupDefinitionEntry(
    codeRef: ResolvedCodeRef,
  ): Promise<{ definition: Definition; types: string[] }>;
  // The URL a module identifier names. A module in a prefix-mapped realm is
  // identified in prefix form, and this resolves it to the URL of the realm
  // that serves it.
  toURL(identifier: string): URL;
  // Whether an adoption chain, as the index or the definition cache records
  // one, makes a card or a type a RealmPolicy. The gate asks the same of every
  // card a grant would reach, so the two agree on what a policy card is.
  isPolicyCard(types: string[]): boolean;
  // The key a type is recorded under in an adoption chain, the index's and
  // the definition cache's alike.
  typeKey(codeRef: ResolvedCodeRef): string;
  // The realm the policy governs, whose cards a search it scopes runs over.
  realmURL: string;
  // The types the governed realm holds cards of that descend from `codeRef`,
  // as the first key of each row's adoption chain, sorted. Read on the
  // realm's own authority, like everything here. It reads every card of the
  // type, so it is asked again only once `instanceTypeKeys` changes.
  instanceTypesUnder(codeRef: ResolvedCodeRef): Promise<string[]>;
  // The types the governed realm holds cards of, as the first key of each
  // row's adoption chain, sorted: the realm's own summary of its cards, one
  // small read. Which of them descend from a type changes only when this
  // does, so while it reads the same, `instanceTypesUnder` would answer as it
  // did. An edit to a card leaves it as it was.
  instanceTypeKeys(): Promise<string[]>;
  // Set for a published realm: the policy keeps only its grants on a
  // `callApi` whose every credential slot takes a key shared with the realm.
  sharedKeyCallsOnly?: boolean;
  // The governed realm's settings, as `realmConfig()` reads them, which say
  // where a declared create stores its cards. They follow the index pass of
  // the realm's `realm.json`. Without it, no grant is checked against a
  // declared create's directory.
  realmSettings?(): Promise<Record<string, unknown>>;
}

// The environment the cache needs beyond compiling: which card the realm's
// pointer names right now, and a way to have that card indexed again.
export interface RealmPolicyCacheEnvironment extends PolicyCompileEnvironment {
  policyCard(): Promise<string | undefined>;
  // Runs the card's index visit again: an index of `file`, the file the card
  // is stored in, in the realm at `realmURL` that holds it, which need not be
  // the realm the policy governs. Resolves once that visit has settled,
  // whether or not it succeeded. Asked only of a card whose latest visit was
  // withheld.
  revisitCard(file: string, realmURL: string): Promise<void>;
  // The policy as the realm puts it in force, from the policy as compiled:
  // with the shared-key openings the realm hasn't accepted held back from
  // visitors (`withholdSharedKeyOpenings`). Asked on every refresh, since what
  // the realm accepted can change while the policy doesn't. Absent for a realm
  // that holds nothing back. `current` answers whether this refresh still
  // stands: once a later move or rescreen supersedes it, the screen records
  // nothing, so it can't undo what a newer screen recorded.
  screen?(
    compiled: CompiledRealmPolicy,
    current: () => boolean,
  ): Promise<CompiledRealmPolicy>;
}

// The per-realm compiled-policy cache.
//
// An entry answers every read from memory until an index moves under one of
// its inputs. Its inputs are the policy card, and the module of every type its
// rules name. After such a move, the next read revalidates the entry: it reads
// the card's `meta.version` again and looks up those definitions again. The
// policy is recompiled only when one of them changed. So an edit to an
// unrelated card in the same realm costs a revalidation, and no compile. A
// renamed field changes its type's definition, and that recompiles.
//
// A move also starts that revalidation in the background. So in steady state
// the next read finds the entry warm, and the compile happens at index time
// rather than on the request that follows it. A read that finds the cache cold
// compiles on demand.
//
// An entry is never answered once it has gone `MAX_UNVALIDATED_MS` without a
// revalidation. The signals below are best-effort, and a move that never
// reaches this process would otherwise leave the entry answered as it is for
// good, including a grant that has since been removed. The bound makes a lost
// signal cost one revalidation rather than an unending stale policy. A read
// that finds the entry past `REFRESH_AHEAD_MS` starts that revalidation in the
// background and is answered from memory, so reads that keep coming never wait
// for it.
//
// Moves reach the cache from `noteRealmIndexMoved`. The realm calls it for its
// own index swaps. The realm server calls it for the swaps of realms it has not
// mounted. A policy card or a type's module usually lives in a realm other than
// the one it governs, so this is what reaches an entry when that realm's index
// moves.
//
// A card whose latest index visit was withheld compiles to no rules, and
// nothing else would visit it again. Its row reads as healthy, so no error on
// it asks for a reindex, and it stays as it is until the card, a module it
// depends on, or its realm is next indexed. So the cache asks for that visit
// itself, whenever it reads such a row (see `#revisitWithheld`). The visit's
// commit moves the index of the realm holding the card, which reaches the
// cache as any move does, and the refresh that follows compiles what the card
// holds now.
// What a realm's policy opens to callers who aren't signed in: the operations
// its live grants open to them, which of those write, made as the user the
// grant's `actingUser` names, and the grants that open them, whose blocklists
// and rate limits the realm judges such a caller by. A capability check asks
// about a write lane, which a named write opens as much as a base one does.
export interface AnonymousOpenings {
  operations: ReadonlySet<string>;
  writes: ReadonlySet<string>;
  // In the order the policy card holds them.
  grants: readonly CompiledOperationGrant[];
  // The policy card's fields, which a grant's expressions read as `policy()`.
  fields: Record<string, unknown>;
}

const NO_OPERATIONS: AnonymousOpenings = {
  operations: new Set(),
  writes: new Set(),
  grants: [],
  fields: {},
};

// Whether any grant in a policy card's attributes, as stored, could name the
// caller who isn't signed in: whether its `where` holds the text `anonymous`,
// or a string escape that could spell it. A card where none does opens
// nothing to such callers however it compiles, so this answers for it without
// compiling. One where some grant might is compiled to find out what that
// grant opens.
function opensAnythingToAnonymous(attributes: unknown): boolean {
  let policyRules = (attributes as { rules?: unknown } | undefined)?.rules;
  return (
    Array.isArray(policyRules) &&
    policyRules.some(
      (policyRule) =>
        Array.isArray(policyRule?.grants) &&
        policyRule.grants.some((grant: unknown) => {
          let where = (grant as { where?: unknown } | null)?.where;
          let source =
            typeof where === 'string'
              ? where
              : (where as { bxl?: unknown } | null)?.bxl;
          return (
            typeof source === 'string' &&
            (source.includes(ANONYMOUS_ACTOR) || source.includes('\\'))
          );
        }),
    )
  );
}

export class RealmPolicyCache {
  #env: RealmPolicyCacheEnvironment;
  #current: Compilation | undefined;
  // `#current`'s policy as the realm puts it in force (`screen`).
  #screened: CompiledRealmPolicy | undefined;
  // Set when an index under one of `#current`'s inputs has moved since it was
  // last validated.
  #stale = false;
  // Refreshes in flight. Each is told about every move that lands while it
  // runs, so a refresh that read an input before that input moved is not kept.
  #inFlight = new Set<Refresh>();
  // The refresh a read may join: the latest one, while no move has landed
  // under an input it is known to read.
  #joinable:
    | { refresh: Refresh; promise: Promise<CompiledRealmPolicy> }
    | undefined;
  #registered = false;
  // When `#current` was last known to match the index: the moment the read
  // that built or revalidated it began.
  #validatedAt = 0;
  // When a request last read the policy, and the revalidation scheduled to
  // run ahead of the staleness bound while requests keep reading it.
  #lastReadAt = 0;
  #previousReadAt = 0;
  #keepWarmTimer: ReturnType<typeof setTimeout> | undefined;
  // The latest visit this cache asked for of a card whose visit was withheld.
  // `settledAt` is unset while the visit runs.
  #revisit: { card: string; settledAt?: number } | undefined;
  // How often compiling, revalidating and asking for a card's visit actually
  // happen, for tests that assert on it rather than on the result alone.
  readonly stats = { compiles: 0, revalidations: 0, revisits: 0, peeks: 0 };
  // Whether the policy card, as the index last held it, opts any grant in to
  // callers who aren't signed in (see `anonymousAdmission`). Kept as long as
  // a compiled policy is, and dropped when the card's realm is indexed.
  #anonymousPeek:
    | { card: string; opensAnything: boolean; readAt: number }
    | undefined;
  // Bumped whenever an index moves, so a read that began before then doesn't
  // keep what it read.
  #peekGeneration = 0;

  constructor(env: RealmPolicyCacheEnvironment) {
    this.#env = env;
  }

  // The realm's compiled policy, or undefined for a realm that has no policy.
  async get(): Promise<CompiledRealmPolicy | undefined> {
    this.#previousReadAt = this.#lastReadAt;
    this.#lastReadAt = now();
    return await this.#load();
  }

  // Whether the policy is in use: read at least twice, the latest read within
  // `KEEP_WARM_MS` of now and of the one before. A single read keeps nothing
  // warm, so a policy read only now and then pays one revalidation per read,
  // as it always has, rather than one every `REFRESH_AHEAD_MS` for half a
  // minute.
  #inUse(): boolean {
    return (
      this.#previousReadAt > 0 &&
      this.#lastReadAt - this.#previousReadAt < KEEP_WARM_MS &&
      now() - this.#lastReadAt < KEEP_WARM_MS
    );
  }

  async #load(): Promise<CompiledRealmPolicy | undefined> {
    let card = await this.#env.policyCard();
    if (!card) {
      this.#current = undefined;
      this.#screened = undefined;
      this.#stale = false;
      return undefined;
    }
    let current = this.#current;
    let screened = this.#screened;
    let age = now() - this.#validatedAt;
    if (
      current &&
      screened &&
      current.compiled.card === card &&
      !this.#stale &&
      age < MAX_UNVALIDATED_MS
    ) {
      if (age >= REFRESH_AHEAD_MS) {
        this.#refreshAhead(card);
      } else {
        this.#keepWarm();
      }
      return screened;
    }
    return await this.#refresh(card);
  }

  #refreshAhead(card: string): void {
    this.#refresh(card).catch((e: unknown) => {
      log.warn(
        `revalidating the compiled policy ${card} ahead of its staleness bound failed: ${e}`,
      );
    });
  }

  // Schedules the next revalidation ahead of the staleness bound, while the
  // policy is in use (see `#inUse`). Each refresh that keeps its result
  // schedules the next, so the entry stays inside the bound for as long as
  // reads keep coming, however far apart they land in this process. A refresh
  // that fails schedules none, so the next read past the bound waits for one,
  // and fails as it does.
  //
  // The timer loads the policy as a read does, short of counting as one, so it
  // reads the realm's pointer again and follows it to another card.
  #keepWarm(): void {
    if (this.#keepWarmTimer !== undefined || !this.#current || !this.#inUse()) {
      return;
    }
    let timer = setTimeout(
      () => {
        this.#keepWarmTimer = undefined;
        // A stale entry has a refresh in flight already, started by the move
        // that made it stale, and that refresh schedules the next.
        if (!this.#current || this.#stale || !this.#inUse()) {
          return;
        }
        this.#load().catch((e: unknown) => {
          log.warn(
            `revalidating the compiled policy ahead of its staleness bound failed: ${e}`,
          );
        });
      },
      Math.max(0, this.#validatedAt + REFRESH_AHEAD_MS - now()),
    );
    // Never what keeps a Node process alive.
    (timer as { unref?(): void }).unref?.();
    this.#keepWarmTimer = timer;
  }

  // Which operations this realm's policy lets unauthenticated callers run.
  // Empty if none. Reading this is cheap: it never loads a card or runs a
  // predicate. If the policy fails to compile, the answer is "none", so an
  // unauthenticated caller gets the same 401 they'd get from any realm and
  // can't tell that this one has a policy at all.
  //
  // Cost matters here because this runs for every request the ACL rejects
  // for missing credentials, and the realm's own renders send such requests
  // while it indexes. So before compiling anything, we read the raw policy
  // card from the index and look for a grant whose `where` could name the
  // caller who isn't signed in (`opensAnythingToAnonymous`), and remember the
  // answer as long as a compile is kept. If there isn't one, we
  // return "none" without compiling. If a fresh compile is already cached, we
  // skip that check and use it directly.
  async anonymousAdmission(): Promise<AnonymousOpenings> {
    let compiled: CompiledRealmPolicy | undefined;
    try {
      let card = await this.#env.policyCard();
      if (!card) {
        return NO_OPERATIONS;
      }
      let current = this.#current;
      let warm =
        current &&
        current.compiled.card === card &&
        !this.#stale &&
        now() - this.#validatedAt < MAX_UNVALIDATED_MS;
      if (!warm && !(await this.#opensAnythingToAnonymous(card))) {
        return NO_OPERATIONS;
      }
      compiled = await this.get();
    } catch (e: unknown) {
      log.warn(
        `could not read the realm's policy to answer a caller who isn't signed in, so it opens nothing to them: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
      return NO_OPERATIONS;
    }
    if (compiled?.uncompilable || !compiled?.anonymous) {
      return NO_OPERATIONS;
    }
    return {
      operations: new Set(compiled.anonymous.operations),
      writes: new Set(compiled.anonymous.writes),
      grants: compiled.rules.flatMap((policyRule) =>
        policyRule.grants.filter(opensToAnonymous),
      ),
      fields: structuredClone(compiled.fields ?? {}),
    };
  }

  async #opensAnythingToAnonymous(card: string): Promise<boolean> {
    let peek = this.#anonymousPeek;
    if (
      peek &&
      peek.card === card &&
      now() - peek.readAt < MAX_UNVALIDATED_MS
    ) {
      return peek.opensAnything;
    }
    this.stats.peeks++;
    let readAt = now();
    let generation = this.#peekGeneration;
    let row = await this.#env.readCard(new URL(card));
    let opensAnything = opensAnythingToAnonymous(row?.instance?.attributes);
    if (generation === this.#peekGeneration) {
      this.#anonymousPeek = { card, opensAnything, readAt };
    }
    return opensAnything;
  }

  // The index of the realm at `realmURL` has moved.
  indexMoved(realmURL: string): void {
    this.#peekGeneration++;
    if (this.#anonymousPeek?.card.startsWith(realmURL)) {
      this.#anonymousPeek = undefined;
    }
    for (let refresh of this.#inFlight) {
      refresh.moved.push(realmURL);
    }
    let joinable = this.#joinable;
    if (joinable && readsFrom(joinable.refresh.inputs, realmURL)) {
      this.#joinable = undefined;
    }
    let current = this.#current;
    if (!current || !readsFrom(current.inputs, realmURL)) {
      return;
    }
    this.#stale = true;
    this.#load().catch((e: unknown) => {
      log.warn(
        `refreshing the compiled policy ${current.compiled.card} after ${realmURL} was indexed failed: ${e}`,
      );
    });
  }

  // What the realm accepted of its policy's openings has changed, so the next
  // read screens the policy again.
  rescreen(): void {
    this.#stale = true;
    this.#joinable = undefined;
    for (let refresh of this.#inFlight) {
      refresh.rescreened = true;
    }
  }

  // Drops the cached compilation and zeroes the counts, so a test starts from
  // a cold cache.
  clear(): void {
    this.#anonymousPeek = undefined;
    this.#peekGeneration++;
    this.#current = undefined;
    this.#screened = undefined;
    this.#stale = false;
    this.#joinable = undefined;
    this.#revisit = undefined;
    this.#lastReadAt = 0;
    this.#previousReadAt = 0;
    clearTimeout(this.#keepWarmTimer);
    this.#keepWarmTimer = undefined;
    this.stats.compiles = 0;
    this.stats.revalidations = 0;
    this.stats.revisits = 0;
    this.stats.peeks = 0;
  }

  #refresh(card: string): Promise<CompiledRealmPolicy> {
    // Joined only while the refresh began within the staleness bound, so a
    // read is never answered from a card read older than the bound allows.
    let joinable = this.#joinable;
    if (
      joinable &&
      joinable.refresh.card === card &&
      now() - joinable.refresh.startedAt < MAX_UNVALIDATED_MS
    ) {
      return joinable.promise;
    }
    if (!this.#registered) {
      this.#registered = true;
      policyCaches.add(new WeakRefConstructor(this));
    }
    let current = this.#current;
    let refresh: Refresh = {
      card,
      startedAt: now(),
      inputs: current?.compiled.card === card ? [...current.inputs] : [card],
      moved: [],
    };
    this.#inFlight.add(refresh);
    let promise = this.#run(refresh).finally(() => {
      this.#inFlight.delete(refresh);
      if (this.#joinable?.refresh === refresh) {
        this.#joinable = undefined;
      }
    });
    this.#joinable = { refresh, promise };
    return promise;
  }

  async #run(refresh: Refresh): Promise<CompiledRealmPolicy> {
    let { card, startedAt } = refresh;
    let started = performance.now();
    let row = await this.#env.readCard(new URL(card));
    let current = this.#current;
    let compilation: Compilation | undefined;
    if (current && current.compiled.card === card) {
      if (await stillCurrent(current, row, this.#env)) {
        this.stats.revalidations++;
        compilation = current;
      }
    }
    if (!compilation) {
      this.stats.compiles++;
      compilation = await compilePolicy(card, row, this.#env, (url) =>
        refresh.inputs.push(url),
      );
      logIssues(card, compilation.compiled.issues);
    }
    let { compiled } = compilation;
    recordSafely('policy-compile', () =>
      emitPolicyCompile({
        kind: 'policy-compile',
        realmURL: this.#env.realmURL,
        card,
        outcome: compilation === current ? 'revalidated' : 'compiled',
        uncompilable: compiled.uncompilable === true,
        rules: compiled.rules.length,
        grants: compiled.rules.reduce(
          (n, policyRule) => n + policyRule.grants.length,
          0,
        ),
        issues: compiled.issues.length,
        durationMs: elapsedMs(started),
      }),
    );
    if (row?.failureWithheld) {
      this.#revisitWithheld(card, row);
    }
    // Kept only when no move landed under one of its inputs while this ran. A
    // kept entry is answered from memory until the next move, so keeping one
    // built from a read that a later move superseded would keep serving what
    // that move replaced. Nor is one kept over an entry a later refresh
    // already validated, which a refresh too old to join can leave behind.
    // Answered either way: it is the policy as this read found it.
    let inputs = compilation.inputs;
    let stands = () =>
      !refresh.rescreened &&
      !refresh.moved.some((moved) => readsFrom(inputs, moved)) &&
      startedAt >= this.#validatedAt;
    let screened = this.#env.screen
      ? await this.#env.screen(compiled, stands)
      : compiled;
    if (stands()) {
      this.#current = compilation;
      this.#screened = screened;
      this.#stale = false;
      this.#validatedAt = startedAt;
      this.#keepWarm();
    }
    return screened;
  }

  // Asks for a visit of `card`, whose latest index visit was withheld. Not
  // awaited: the read that found the row is answered with the refusal it
  // compiled to, and the visit's outcome reaches the cache as an index move.
  //
  // One visit at a time, so a read landing while one runs asks for none. And
  // once one settles, none is asked for again until
  // `WITHHELD_REVISIT_COOLDOWN_MS` has passed. A visit that is withheld again
  // moves the index too, and the refresh that move starts would otherwise ask
  // for the next visit at once, and so on for as long as the cause lasts.
  #revisitWithheld(card: string, row: IndexedInstanceSource): void {
    let last = this.#revisit;
    if (
      last?.card === card &&
      (last.settledAt === undefined ||
        now() - last.settledAt < WITHHELD_REVISIT_COOLDOWN_MS)
    ) {
      return;
    }
    let revisit: { card: string; settledAt?: number } = { card };
    this.#revisit = revisit;
    this.stats.revisits++;
    this.#env
      .revisitCard(row.url, row.realmURL)
      .catch((e: unknown) => {
        log.warn(
          `the policy card ${card} could not be indexed again after its latest visit was withheld: ${e}`,
        );
      })
      .finally(() => {
        revisit.settledAt = now();
      });
  }
}

// How long after a visit the cache asked for settles before it asks for
// another, while the card's visit is still withheld.
//
// The first is asked for as soon as the row is read: a gateway failure has
// usually passed by the time its row is written, so a visit made then usually
// succeeds. A visit that is withheld again met a cause that outlasted it, such
// as a stale host shell, which lasts as long as a deploy overlap. Asking at the
// rate the cache revalidates would spend a visit every few seconds for every
// realm the card governs, in every process, for as long as that lasts. This
// asks about once a minute while the cache is read or its inputs move, so once
// the cause clears the policy is back within about a minute, plus however long
// the visit waits in the queue and runs. An ask that joins a pass which had
// already visited the card settles having visited nothing, and waits the same
// minute (see `Realm#revisitPolicyCard`).
const WITHHELD_REVISIT_COOLDOWN_MS = 60_000;

// A problem a lower layer describes as a clause, written as a sentence of its
// own: its first letter capitalized, and a full stop where it has no closing
// punctuation and doesn't end in a list.
function asSentence(clause: string): string {
  let sentence = clause.charAt(0).toUpperCase() + clause.slice(1);
  let lastLine = sentence.slice(sentence.lastIndexOf('\n') + 1);
  return lastLine.startsWith('- ') || /[.!?]$/.test(sentence)
    ? sentence
    : `${sentence}.`;
}

// One line per compile for the issues that left part of the policy admitting
// nothing, which is an operator's problem as much as an author's, and a
// quieter line for the warnings on grants that stay live. A policy with
// deliberate reach records those on every compile, and at `warn` they would
// read as a policy that is broken.
//
// Each issue is named by where it is and its code, and not by its message. A
// message can quote the policy's predicates, and an unloadable card's quotes
// the card's index error, so no line carries card content or predicate
// source. The messages are what a validate of the policy answers.
function logIssues(card: string, issues: PolicyIssue[]): void {
  let describe = (issue: PolicyIssue) =>
    `${issue.path || '(card)'}: ${issue.code}`;
  let inactive = issues.filter((issue) => issue.severity === 'inactive');
  let warnings = issues.filter((issue) => issue.severity === 'warning');
  if (inactive.length > 0) {
    log.warn(
      `the policy ${card} compiled with issues that leave part of it inactive: ${inactive
        .map(describe)
        .join('; ')}`,
    );
  }
  if (warnings.length > 0) {
    log.info(
      `the policy ${card} compiled with warnings on grants that stay live: ${warnings
        .map(describe)
        .join('; ')}`,
    );
  }
}

// How long an entry is answered from memory without a revalidation, however
// quiet the signals are. It is the same five seconds the live search cache
// allows a result whose dependency it cannot see, for the same reason: it is
// the staleness bound for what the signals miss. A revalidation is one narrow
// index read plus the definition lookups, and, for a policy whose query
// grants' filters read a field, a read of the governed realm's summary of the
// types it holds cards of. Only when that has changed does it also read the
// types the realm holds under each such rule's type, which reads every card
// of the type.
const MAX_UNVALIDATED_MS = 5_000;

// How old an entry is when it is revalidated in the background, while reads
// are still answered from memory. A read that finds it this old starts the
// revalidation, and so does the timer `#keepWarm` sets.
const REFRESH_AHEAD_MS = MAX_UNVALIDATED_MS / 2;

// How long after the last read the entry is kept revalidated ahead of the
// bound. A realm server runs several tasks behind one load balancer, so a
// client polling every couple of seconds reaches each task only every few
// polls, often more than `MAX_UNVALIDATED_MS` apart. Keeping the entry warm
// between those reads means none of them waits for a revalidation. Only a
// read after a quieter spell than this, or after a background revalidation
// failed, waits for one. Kept warm, an entry costs one revalidation every
// `REFRESH_AHEAD_MS`, off the request path. It takes two reads within this
// long to start, so a policy read only now and then pays nothing extra.
const KEEP_WARM_MS = 30_000;

// Every realm's policy cache in this process. A move in one realm has to
// reach a cache held by another realm, and a realm server mounts realms
// lazily, so the realm whose index moved may not be mounted here at all. Held
// weakly, so a cache goes when its realm does. A cache registers when it
// first compiles, so a realm with no policy is never here.
const policyCaches = new Set<WeakHandle<RealmPolicyCache>>();

// `WeakRef`, reached without naming its type. `packages/postgres` typechecks
// the realm, and so this module, under a `lib` that predates it. Every runtime
// the realm runs in has it.
interface WeakHandle<T> {
  deref(): T | undefined;
}
const WeakRefConstructor = (
  globalThis as unknown as {
    WeakRef: new <T extends object>(target: T) => WeakHandle<T>;
  }
).WeakRef;

// The index of the realm at `realmURL` has moved: its index swapped, here or on
// a peer. Every compiled policy in the process that reads from that realm is
// revalidated.
export function noteRealmIndexMoved(realmURL: string): void {
  for (let ref of policyCaches) {
    let cache = ref.deref();
    if (!cache) {
      policyCaches.delete(ref);
      continue;
    }
    cache.indexMoved(realmURL);
  }
}

interface Compilation {
  compiled: CompiledRealmPolicy;
  // What the card's row was when this was compiled, in the terms
  // `rowIdentity` states it.
  row: string;
  // Fingerprints of the definition entries compiling read, keyed by code ref.
  // A missing fingerprint marks a type with no definition.
  definitions: Map<string, DefinitionInput>;
  // URLs whose realm's index moving could change what this compiles to.
  inputs: string[];
  // What the governed realm held under each rule type compiling read it for:
  // a type whose grants' filters read a field, which a grant's
  // `misreadingTypes` were chosen from, a type whose grants on a create were
  // checked against the directories its descendants declare, and a type the
  // realm doesn't define whose `read` or `query` grants the code check judged
  // by the realm's own types under it (`module-not-granted`).
  subtypes: { targetType: ResolvedCodeRef; keys: string[] }[];
  // The realm settings compiling read, each as `stableStringify` writes its
  // value (`undefined` where the realm doesn't set it), to check a grant on a
  // declared create against the directory the setting names. A revalidation
  // that finds any of them changed compiles again.
  settings?: Map<string, string | undefined>;
  // The realm's `instanceTypeKeys`, read before `subtypes` was. A
  // revalidation that finds them unchanged skips reading `subtypes` again,
  // and one that reads it again and finds it unchanged records the keys it
  // read.
  heldTypes?: string;
  // Set where the code check would have judged a rule by the realm's own
  // types under it, and the realm's `instanceTypeKeys` held no type it
  // defines, so nothing under the rule was read. A revalidation that finds
  // the realm holding a card of a type it defines compiles again.
  awaitingLocalType?: true;
}

interface DefinitionInput {
  codeRef: ResolvedCodeRef;
  fingerprint?: string;
  // Set for a type only the reach check read. Such a type decides no grant, so
  // a lookup of it that fails is recorded as `UNREADABLE` rather than failing
  // the read.
  diagnostic?: true;
}

// The fingerprint of a diagnostic type whose lookup failed. It matches no
// entry, so the revalidation after the type can be read again recompiles, and
// it matches itself, so revalidating while the lookup still fails does not.
const UNREADABLE = 'unreadable';

interface Refresh {
  card: string;
  // When it began, which is when the entry it keeps was last known to match
  // the index.
  startedAt: number;
  // The URLs this refresh is known to read so far. The modules its rules
  // name are learned as it compiles.
  inputs: string[];
  // Every realm whose index moved while this ran.
  moved: string[];
  // Set when what the realm accepted of its policy's openings changed while
  // this ran, so its screen may be out of date.
  rescreened?: true;
}

// Where a declared create stores a card for a caller who can't read the
// realm, described for an issue, with which of the rule's and the grant's
// paths don't cover it; or undefined where both do, or where the realm's
// settings name no directory a create can use, which refuses every such
// create anyway. A create that names the type it mints lands its card where
// the create itself places it, `<directory>/<type directory>/`, worked out
// with the same path math. One that doesn't lands it under the type the
// caller's document adopts, which may be any type under the rule's, so its
// paths miss only where they share no path with `<directory>/`.
async function missedDeclaredDirectory(
  declared: DeclaredDirectory,
  mints: CodeRef | undefined,
  specifiers: { rule?: PathSpecifier; grant?: PathSpecifier },
  settings: Record<string, unknown> | undefined,
  env: PolicyCompileEnvironment,
): Promise<{ where: string; rule: boolean; grant: boolean } | undefined> {
  if (!settings) {
    return undefined;
  }
  let resolved = resolveDeclaredDirectory(declared, settings);
  if (!resolved.ok) {
    return undefined;
  }
  let misses: (specifier: PathSpecifier | undefined) => boolean;
  let directory: string;
  if (mints) {
    let landing = createLanding(
      mints,
      undefined,
      resolved.directory,
      new RealmPaths(new URL(env.realmURL)),
      { mintIds: true },
    );
    if (!landing) {
      return undefined;
    }
    let typeDirectory = landing.directory;
    directory = typeDirectory;
    misses = (specifier) =>
      !!specifier &&
      !pathSpecifierMatches(specifier, typeDirectory, 'directory');
  } else {
    directory = `${resolved.directory}/`;
    let parsed = parsePathSpecifier([directory]);
    if (!parsed.ok) {
      return undefined;
    }
    let under = parsed.specifier;
    misses = (specifier) =>
      !!specifier && !pathSpecifiersOverlap(specifier, under);
  }
  let rule = misses(specifiers.rule);
  let grant = misses(specifiers.grant);
  if (!rule && !grant) {
    return undefined;
  }
  let where = `\`${directory}\``;
  return {
    where: resolved.fromSetting
      ? `${where}, from the realm setting \`${declared.setting}\``
      : `${where}, from its default directory, since the realm doesn't set \`${declared.setting}\``,
    rule,
    grant,
  };
}

// The descendants that declare a create, as an issue names them: "Survey
// declares it", "Survey and Poll declare it". A name two of them share is
// told apart by its module.
function declaredByList(types: ResolvedCodeRef[]): string {
  let names = types.map(({ module, name }) =>
    types.filter((other) => other.name === name).length > 1
      ? `${name} from ${module}`
      : name,
  );
  let listed =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${listed} ${names.length === 1 ? 'declares' : 'declare'} it`;
}

// A realm setting's value as a compilation records it.
function settingValue(
  settings: Record<string, unknown>,
  setting: string,
): string | undefined {
  return Object.prototype.hasOwnProperty.call(settings, setting)
    ? stableStringify(settings[setting])
    : undefined;
}

function readsFrom(inputs: string[], realmURL: string): boolean {
  return inputs.some((input) => input.startsWith(realmURL));
}

// Everything in a policy card's row that compiling reads, as one fingerprint.
// The source fingerprint alone is not enough: a row reindexed from unchanged
// bytes keeps its `meta.version`, yet a changed card definition can change the
// adoption chain the row records and the attributes it serialized. Either one
// changes what the policy compiles to. So does a visit whose failure the index
// kept off the row, which leaves the rest of the row exactly as it was.
function rowIdentity(row: IndexedInstanceSource | undefined): string {
  if (!row) {
    return 'missing';
  }
  return computeContentHash(
    stableStringify({
      version: row.sourceContentHash,
      error: row.error?.message,
      withheld: row.failureWithheld,
      types: row.types,
      rules: (row.instance?.attributes as { rules?: unknown } | undefined)
        ?.rules,
    }) ?? '',
  );
}

async function stillCurrent(
  compilation: Compilation,
  row: IndexedInstanceSource | undefined,
  env: PolicyCompileEnvironment,
): Promise<boolean> {
  if (rowIdentity(row) !== compilation.row) {
    return false;
  }
  for (let {
    codeRef,
    fingerprint,
    diagnostic,
  } of compilation.definitions.values()) {
    let current = diagnostic
      ? await fingerprintedEntry(codeRef, env).then(
          (found) => found?.fingerprint,
          () => UNREADABLE,
        )
      : (await fingerprintedEntry(codeRef, env))?.fingerprint;
    if (current !== fingerprint) {
      return false;
    }
  }
  if (compilation.settings && env.realmSettings) {
    let settings = await env.realmSettings();
    for (let [setting, value] of compilation.settings) {
      if (settingValue(settings, setting) !== value) {
        return false;
      }
    }
  }
  if (
    compilation.awaitingLocalType &&
    (await env.instanceTypeKeys()).some(
      (key) => localModuleOf(key, env) !== undefined,
    )
  ) {
    return false;
  }
  if (compilation.subtypes.length > 0) {
    // Read before the types under each rule, so a card of a new type landing
    // between the reads leaves the recorded keys behind, and the next
    // revalidation reads the types again.
    let heldTypes = (await env.instanceTypeKeys()).join('\n');
    if (heldTypes !== compilation.heldTypes) {
      for (let { targetType, keys } of compilation.subtypes) {
        let held = await env.instanceTypesUnder(targetType);
        if (held.join('\n') !== keys.join('\n')) {
          return false;
        }
      }
      compilation.heldTypes = heldTypes;
    }
  }
  return true;
}

// A type's definition entry and its fingerprint, or undefined when the type
// has no definition. The fingerprint covers the adoption chain as well as the
// definition, since which types a rule's type descends from decides what the
// rule may grant.
//
// Only the lookup's own "no such type" counts as having no definition. Any
// other failure, a database or network error, is thrown: the read fails and
// nothing is kept, so the next read tries again. Kept as a missing type, it
// would drop the rule until something next moved in that type's realm.
async function fingerprintedEntry(
  codeRef: ResolvedCodeRef,
  env: PolicyCompileEnvironment,
): Promise<
  { definition: Definition; types: string[]; fingerprint: string } | undefined
> {
  let entry: { definition: Definition; types: string[] };
  try {
    entry = await env.lookupDefinitionEntry(codeRef);
  } catch (e: unknown) {
    if (isFilterRefersToNonexistentTypeError(e)) {
      return undefined;
    }
    throw e;
  }
  let { definition, types } = entry;
  return {
    definition,
    types,
    fingerprint: computeContentHash(
      stableStringify({ definition, types }) ?? '',
    ),
  };
}

// The policy card at `card` compiled as it stands, the way a realm naming it
// compiles it, for a caller that wants to know what the card puts in force
// without putting it in force: the validate operation. Nothing is cached, and
// no realm's compiled policy is touched.
//
// Answered with every URL compiling read: the card itself, and the module of
// every type whose definition it looked up. What compiling reports turns on
// each of them.
export async function compilePolicyCard(
  card: string,
  env: PolicyCompileEnvironment,
): Promise<CompiledPolicyCard> {
  let row = await env.readCard(new URL(card));
  let { compiled, inputs } = await compilePolicy(
    card,
    row,
    env,
    () => undefined,
  );
  return { compiled, reads: inputs };
}

export interface CompiledPolicyCard {
  compiled: CompiledRealmPolicy;
  reads: string[];
}

async function compilePolicy(
  card: string,
  row: IndexedInstanceSource | undefined,
  env: PolicyCompileEnvironment,
  onInput: (url: string) => void,
): Promise<Compilation> {
  // An error row carries the last good visit's fingerprint forward, as a row
  // whose failure was withheld carries everything forward, so only a row that
  // holds the card's current document says which bytes it describes.
  let version =
    row?.instance && !row.failureWithheld
      ? (row.sourceContentHash ?? undefined)
      : undefined;
  // The card holds no document a rule can be read from, for the reason
  // recorded, so the policy as a whole did not compile. It has no rules.
  let unreadable = (code: PolicyIssueCode, message: string): Compilation => ({
    compiled: {
      card,
      version,
      rules: [],
      issues: [
        { code, path: '', message, severity: policyIssueSeverity(code) },
      ],
      uncompilable: true,
    },
    row: rowIdentity(row),
    definitions: new Map(),
    inputs: [card],
    subtypes: [],
  });

  if (!row) {
    return unreadable(
      'policy-card-missing',
      `the realm's policy card ${card} can't be found in the realm's search index`,
    );
  }
  // Refused until a visit of the card succeeds. The row holds what an earlier
  // visit read, and nothing on it says whether the card has changed since, so
  // compiling it could serve a grant an administrator has just removed. The
  // cache that reads such a row asks for the card to be visited again, and
  // the policy stays refused until a visit succeeds.
  if (row.failureWithheld) {
    return unreadable(
      'policy-card-unloadable',
      `the realm's policy card ${card} couldn't be indexed this time, for a reason outside the card itself.\n\nThe index still has an earlier copy, which may be out of date, so it isn't used.\n\nThe realm tries again on its own, and editing the card or reindexing the realm tries again right away.`,
    );
  }
  if (!row.instance) {
    return unreadable(
      'policy-card-unloadable',
      `the realm's policy card ${card} couldn't be loaded: ${row.error?.message}`,
    );
  }
  if (!attempt(() => env.isPolicyCard(row.types ?? []))) {
    return unreadable(
      'not-a-policy',
      `the card the realm uses as its policy, ${card}, is not a RealmPolicy card`,
    );
  }
  let compiled = await compileDocument(
    card,
    row.instance.attributes,
    env,
    onInput,
  );
  return {
    ...compiled,
    compiled: { ...compiled.compiled, version },
    row: rowIdentity(row),
  };
}

// A draft of the policy the realm's key names: a document holding what a
// RealmPolicy card's attributes hold, compiled as the realm would compile that
// card were it to hold the document instead. So a relative `targetType` module
// resolves against the card the draft stands in for, and a draft copied from
// the card's own document means what it means there.
//
// Nothing is kept. The compile reads what compiling the card would, on the
// realm's own authority, and the result goes to the caller alone: no cache
// holds it, and no realm is told it exists. A document with no rule that can
// be read compiles to a policy that is uncompilable as a whole, as the card
// would.
//
// What it read is returned beside it: the card, and the module of every type
// whose definition compiling looked up. What the result says describes those
// definitions, so whoever reports it judges the caller by them.
export async function compileDraftPolicy(
  card: string,
  document: Record<string, any>,
  env: PolicyCompileEnvironment,
): Promise<{ compiled: CompiledRealmPolicy; reads: string[] }> {
  let { compiled, inputs } = await compileDocument(
    card,
    document,
    env,
    () => {},
  );
  return { compiled: { ...compiled, draft: true }, reads: inputs };
}

// The rules a policy card's attributes hold, compiled.
async function compileDocument(
  card: string,
  attributes: Record<string, any> | undefined,
  env: PolicyCompileEnvironment,
  onInput: (url: string) => void,
): Promise<Omit<Compilation, 'row'>> {
  let issues: PolicyIssue[] = [];
  let definitions: Compilation['definitions'] = new Map();
  let inputs = [card];
  let subtypes: Compilation['subtypes'] = [];
  let heldTypes: string | undefined;
  let awaitingLocalType: true | undefined;
  let settings: Compilation['settings'];
  let policyRules: CompiledPolicyRule[] = [];
  // The paths of the grants whose `where` can never hold for a signed-in
  // caller, as `actor() == "anonymous"` can't.
  let neverSignedIn = new Set<string>();
  // The paths of the grants whose own paths share none with their rule's, so
  // they admit nothing and hand nothing over.
  let outsidePolicyRulePaths = new Set<string>();
  let cardURL = new URL(card);
  // An issue's message is read on the policy card and in a `validate` answer.
  // It marks identifiers as code with backticks, separates one idea from the
  // next with a blank line, and writes a set of alternatives as a list, one
  // per line beginning `- `; the policy card lays those out.
  let issue = (code: PolicyIssueCode, path: string, message: string) =>
    issues.push({ code, path, message, severity: policyIssueSeverity(code) });
  let compiled = (): Omit<Compilation, 'row'> => ({
    compiled: {
      card,
      version: undefined,
      rules: policyRules,
      issues,
      ...anonymousSummary(policyRules),
      ...(attributes ? { fields: structuredClone(attributes) } : {}),
    },
    definitions,
    inputs,
    subtypes,
    heldTypes,
    ...(awaitingLocalType ? { awaitingLocalType } : {}),
    ...(settings ? { settings } : {}),
  });
  // The policy as a whole did not compile, for the reason recorded. It has no
  // rules.
  let uncompilable = (
    code: PolicyIssueCode,
    path: string,
    message: string,
  ): Omit<Compilation, 'row'> => {
    issue(code, path, message);
    return {
      compiled: {
        card,
        version: undefined,
        rules: [],
        issues,
        uncompilable: true,
      },
      definitions,
      inputs,
      subtypes,
    };
  };

  // The governed realm's settings, read once, the first time a grant needs
  // one. Recorded as an input, so the governed realm's index moving, as it
  // does when `realm.json` changes, has the compilation checked again, and
  // each setting a grant reads is recorded with its value.
  let realmSettings: Promise<Record<string, unknown>> | undefined;
  let readSetting = async (setting: string) => {
    if (!env.realmSettings) {
      return undefined;
    }
    if (!realmSettings) {
      let configURL = new URL('realm.json', env.realmURL).href;
      if (!inputs.includes(configURL)) {
        inputs.push(configURL);
        onInput(configURL);
      }
      realmSettings = env.realmSettings();
    }
    let all = await realmSettings;
    settings ??= new Map();
    settings.set(setting, settingValue(all, setting));
    return all;
  };

  // The types the governed realm holds cards of that descend from `codeRef`,
  // read once per type. The realm's rows are an input from the first read,
  // since a card of a new descendant can change what the policy compiles to.
  let typesHeldUnder = async (codeRef: ResolvedCodeRef) => {
    let read = subtypes.find(
      ({ targetType }) => env.typeKey(targetType) === env.typeKey(codeRef),
    );
    if (read) {
      return read.keys;
    }
    if (!inputs.includes(env.realmURL)) {
      inputs.push(env.realmURL);
      onInput(env.realmURL);
    }
    // Read before the types under any rule, as a revalidation reads them.
    heldTypes ??= (await env.instanceTypeKeys()).join('\n');
    let keys = await env.instanceTypesUnder(codeRef);
    subtypes.push({ targetType: codeRef, keys });
    return keys;
  };

  // A type's definition entry, recorded as an input of this compilation: a
  // change to the entry, or to the realm whose module defines the type, is a
  // change to what the policy compiles to. The types a rule names are read
  // here, and the types they descend from, and every type a search filter's
  // field path crosses into. Each is read once however many grants ask.
  let entries = new Map<
    string,
    Promise<{ definition: Definition; types: string[] } | undefined>
  >();
  let readType = (
    codeRef: ResolvedCodeRef,
  ): Promise<{ definition: Definition; types: string[] } | undefined> => {
    let key = `${codeRef.module}#${codeRef.name}`;
    let read = entries.get(key);
    if (!read) {
      let moduleURL = safeURL(codeRef.module, env);
      if (moduleURL && !inputs.includes(moduleURL)) {
        inputs.push(moduleURL);
        onInput(moduleURL);
      }
      read = fingerprintedEntry(codeRef, env).then((found) => {
        definitions.set(key, { codeRef, fingerprint: found?.fingerprint });
        return found;
      });
      entries.set(key, read);
    }
    return read;
  };
  let readDefinition = async (
    codeRef: ResolvedCodeRef,
  ): Promise<Definition | undefined> => (await readType(codeRef))?.definition;
  // A type the reach check reads, recorded as an input like every other. The
  // types a closure crosses decide no grant, so one that cannot be read leaves
  // its branch of the closure unwalked rather than failing the whole policy.
  // Only a type nothing else read is recorded as diagnostic: one a rule or a
  // filter read already decides a grant, and fails the read as it would have.
  // A diagnostic read is kept apart from `entries`, so a rule or a filter that
  // reads the same type later reads it again, and fails on a lookup that
  // throws rather than taking the diagnostic read's undefined.
  let reached = new Map<
    string,
    Promise<{ definition: Definition; types: string[] } | undefined>
  >();
  let readReachedType = (
    codeRef: ResolvedCodeRef,
  ): Promise<{ definition: Definition; types: string[] } | undefined> => {
    let key = `${codeRef.module}#${codeRef.name}`;
    if (entries.has(key)) {
      return readType(codeRef);
    }
    let earlier = reached.get(key);
    if (earlier) {
      return earlier;
    }
    let moduleURL = safeURL(codeRef.module, env);
    if (moduleURL && !inputs.includes(moduleURL)) {
      inputs.push(moduleURL);
      onInput(moduleURL);
    }
    let read = fingerprintedEntry(codeRef, env).then(
      (found) => {
        if (!entries.has(key)) {
          definitions.set(key, {
            codeRef,
            fingerprint: found?.fingerprint,
            diagnostic: true,
          });
        }
        return found;
      },
      () => {
        if (!entries.has(key)) {
          definitions.set(key, {
            codeRef,
            fingerprint: UNREADABLE,
            diagnostic: true,
          });
        }
        return undefined;
      },
    );
    reached.set(key, read);
    return read;
  };
  // A grant on a query carries the search filter its predicate compiles to,
  // or has none and records why. A grant whose predicate reads nothing of the
  // card carries, for each kind of caller it can hold for, the filter a search
  // composes once it has settled the predicate for its caller. No other grant
  // carries one.
  let withFilter = async (
    grant: CompiledOperationGrant,
    base: BaseOperation,
    predicate: { body: unknown; snapshot: boolean } | undefined,
    targetType: ResolvedCodeRef,
    definition: Definition,
  ): Promise<CompiledOperationGrant> => {
    if (base !== 'query') {
      return grant;
    }
    let parser = await loadBxl();
    let compileFor = async (body: unknown) =>
      await compilePolicyFilter(
        targetType,
        definition,
        body === true || !predicate
          ? undefined
          : { body, snapshot: predicate.snapshot },
        {
          lookupDefinition: readDefinition,
          validateBxlAst: (node, options) =>
            parser.validateBxlAst(node, options),
        },
      );
    // A search knows which kind of caller it is serving before it composes
    // the grant, and a signed-in caller is never `"anonymous"`, so what that
    // settles is folded away before the predicate is compiled, as a guard
    // such as `actor() != "anonymous"` is. A grant that names the caller who
    // isn't signed in reads differently for such a caller, so that reading is
    // settled and compiled on its own too, and a part of the predicate that
    // can never hold for one of them is no part of that one's filter.
    let readings: { caller: 'signed-in' | 'anonymous'; body: unknown }[] =
      predicate
        ? [
            {
              caller: 'signed-in',
              body: settleActor(predicate.body, 'signed-in'),
            },
            ...(grant.anonymous
              ? [
                  {
                    caller: 'anonymous' as const,
                    body: settleActor(predicate.body, 'anonymous'),
                  },
                ]
              : []),
          ]
        : [{ caller: 'signed-in', body: true }];
    // A predicate that reads nothing of the card has no field to compile a
    // filter over, and needs none: it holds or fails for every card alike. A
    // search settles it for its caller by running the predicate as written,
    // which for each kind of caller answers as that caller's reading does.
    let cardIndependent =
      predicate !== undefined && readsNothingOfTheCard(predicate.body);
    let compiled = { ...grant };
    for (let { caller, body } of readings) {
      if (body === false) {
        continue;
      }
      // A reading a search settles admits, where it holds, every card of the
      // rule's type, the filter a grant with no condition compiles to.
      let settled = cardIndependent && body !== true;
      let outcome = await compileFor(settled ? true : body);
      if ('problem' in outcome) {
        issue(
          'policy-not-filterable',
          `${grant.path}.where`,
          `this grant is for a search, so its \`where\` condition has to work as a search filter${
            grant.anonymous
              ? caller === 'anonymous'
                ? " for a caller who isn't signed in"
                : ' for a signed-in caller'
              : ''
          }, and it can't.\n\n${asSentence(outcome.problem)}`,
        );
        continue;
      }
      // A search refuses a filter nested deeper than `MAX_FILTER_DEPTH`, and
      // would refuse every search this grant scopes, so the grant is left out
      // here, where its author sees why.
      if (filterNestsDeeperThan(outcome.filter, MAX_FILTER_DEPTH)) {
        issue(
          'policy-not-filterable',
          `${grant.path}.where`,
          `this grant is for a search, so its \`where\` condition has to work as a search filter, and it compiles to one nested more than ${MAX_FILTER_DEPTH} levels deep, deeper than a search accepts.\n\nNest fewer \`and\`, \`or\` and \`not\` inside one another.`,
        );
        continue;
      }
      if (settled) {
        if (caller === 'anonymous') {
          compiled.anonymousSettledFilter = outcome.filter;
        } else {
          compiled.settledFilter = outcome.filter;
        }
      } else if (caller === 'anonymous') {
        compiled.anonymousFilter = outcome.filter;
      } else {
        compiled.filter = outcome.filter;
      }
    }
    return compiled;
  };
  // A grant's expressions, compiled, or undefined where one can't be used,
  // which leaves the grant out.
  let compileExpressions = async (
    grant: Record<string, unknown> | undefined,
    grantPath: string,
  ): Promise<
    Partial<Record<GrantExpressionName, CompiledGrantExpression>> | undefined
  > => {
    let compiled: Partial<
      Record<GrantExpressionName, CompiledGrantExpression>
    > = {};
    for (let name of GRANT_EXPRESSION_NAMES) {
      let source = grant?.[name];
      if (source == null || (typeof source === 'string' && !source.trim())) {
        continue;
      }
      if (typeof source !== 'string') {
        issue(
          'invalid-grant-expression',
          `${grantPath}.${name}`,
          `\`${name}\` should be BXL text`,
        );
        return undefined;
      }
      let outcome = compileGrantExpression(await loadBxl(), name, source);
      if ('problem' in outcome) {
        issue(outcome.code, `${grantPath}.${name}`, outcome.problem);
        if (outcome.code !== 'grant-expression-wrong-type') {
          return undefined;
        }
        // An expression of the wrong kind is kept: it settles as one that
        // produced nothing usable would.
        if (outcome.compiled) {
          compiled[name] = outcome.compiled;
        }
        continue;
      }
      compiled[name] = outcome;
    }
    return compiled;
  };
  // What in `chain`, a rule's type and the types it descends from, keeps
  // `name` out of every policy's reach, if anything does, judged as the gate
  // judges it. A declaration a subclass writes takes the place of the one it
  // inherits, flag and all, so a type's own entry is not enough: the gate
  // refuses a name any type in the chain flags. It refuses one as well where a
  // type in the chain has no definition it can read, since that type might be
  // the one holding the flag. The rule's own type was read from its entry
  // already. A flag is the more exact reason, so it is the one reported when
  // the chain holds both.
  let readChainDefinition = async (codeRef: ResolvedCodeRef) => {
    let resolved = attempt(() => env.resolveCodeRef(codeRef, cardURL));
    return resolved ? await readDefinition(resolved) : undefined;
  };
  let keptOutOfReach = async (
    chain: string[],
    name: string,
  ): Promise<{ declaredOn: string } | { unreadable: string } | undefined> => {
    let unreadable: string | undefined;
    for (let index = 1; index < chain.length; index++) {
      let type = await chainType(chain, index, readChainDefinition);
      if (!type) {
        unreadable ??= chain[index];
      } else if (ownOperation(type.definition, name)?.nonGrantable) {
        return { declaredOn: type.codeRef.name };
      }
    }
    return unreadable ? { unreadable } : undefined;
  };

  // For a grant on `operation` under a rule on `ruleType`, each directory a
  // declared create of that name stores a caller's card in that the paths
  // don't cover. The rule admits creating a card of any type under its own,
  // and each such type answers `operation` with its own declaration, so the
  // rule's type is read, and then every type under it the governed realm holds
  // cards of. A declaration the rule's type makes is reported once, with no
  // type named; one a descendant makes differently is reported with every
  // type that makes it.
  //
  // The types under the rule's are read only where the rule's type declares
  // `operation` itself. A grant on a create the rule's type only carries, as
  // every card carries `create`, would otherwise read every type the realm
  // holds cards of under a broad type, and fingerprint each again whenever the
  // realm's index moves. Those types decide no grant, so each is read as the
  // reach check reads one, and one that can't be read is left unchecked.
  let missedDeclaredDirectories = async (
    ruleType: ResolvedCodeRef,
    ruleEntry: { definition: Definition; types: string[] },
    operation: string,
    specifiers: { rule?: PathSpecifier; grant?: PathSpecifier },
  ): Promise<
    {
      missed: { where: string; rule: boolean; grant: boolean };
      setting: string;
      declaredBy: ResolvedCodeRef[];
    }[]
  > => {
    // A create that declares where it stores its cards, and doesn't let a
    // caller choose: the one whose grants' paths must cover that directory.
    let declaredDirectoryOf = (definition: Definition) => {
      let declared = ownOperation(definition, operation);
      return declared?.base === 'create' &&
        declared.directory &&
        !declared.allowCreationPath
        ? { directory: declared.directory, of: declared.of }
        : undefined;
    };
    let declarations = new Map<
      string,
      {
        declared: NonNullable<ReturnType<typeof declaredDirectoryOf>>;
        declaredBy: ResolvedCodeRef[];
      }
    >();
    let own = declaredDirectoryOf(ruleEntry.definition);
    let ownKey = own ? stableStringify(own) : undefined;
    if (own && ownKey) {
      declarations.set(ownKey, { declared: own, declaredBy: [] });
    }
    let ownTypes = new Set([env.typeKey(ruleType), ruleEntry.types[0]]);
    let descendants = ownOperation(ruleEntry.definition, operation)
      ? await typesHeldUnder(ruleType)
      : [];
    for (let key of descendants) {
      if (ownTypes.has(key)) {
        continue;
      }
      let named = codeRefFromInternalKey(key);
      let descendant = named
        ? attempt(() => env.resolveCodeRef(named, cardURL))
        : undefined;
      let descendantEntry = descendant
        ? await readReachedType(descendant)
        : undefined;
      let declared = descendantEntry
        ? declaredDirectoryOf(descendantEntry.definition)
        : undefined;
      let declarationKey = declared ? stableStringify(declared) : undefined;
      if (!descendant || !declared || !declarationKey) {
        continue;
      }
      if (declarationKey === ownKey) {
        continue;
      }
      let found = declarations.get(declarationKey);
      if (found) {
        found.declaredBy.push(descendant);
      } else {
        declarations.set(declarationKey, {
          declared,
          declaredBy: [descendant],
        });
      }
    }
    let misses = [];
    for (let { declared, declaredBy } of declarations.values()) {
      let missed = await missedDeclaredDirectory(
        declared.directory,
        declared.of,
        specifiers,
        await readSetting(declared.directory.setting),
        env,
      );
      if (missed) {
        misses.push({
          missed,
          setting: declared.directory.setting,
          declaredBy,
        });
      }
    }
    return misses;
  };

  let authored = attributes?.rules;
  if (authored != null && !Array.isArray(authored)) {
    return uncompilable('invalid-rule', 'rules', '`rules` should be a list');
  }
  for (let [policyRuleIndex, policyRule] of (authored ?? []).entries()) {
    let policyRulePath = `rules[${policyRuleIndex}]`;
    let targetType = asCodeRef(policyRule?.targetType);
    if (!targetType) {
      issue(
        'invalid-rule',
        `${policyRulePath}.targetType`,
        '`targetType` needs the type this rule governs: a `module` and the `name` it exports the type under, such as module `./post` and name `Post`',
      );
      continue;
    }
    let resolved = attempt(() => env.resolveCodeRef(targetType, cardURL));
    if (!resolved) {
      issue(
        'unresolved-type',
        `${policyRulePath}.targetType`,
        `\`targetType\` names ${targetType.name} from ${targetType.module}, which can't be located from this policy card`,
      );
      continue;
    }
    let entry = await readType(resolved);
    if (!entry) {
      issue(
        'unresolved-type',
        `${policyRulePath}.targetType`,
        `${resolved.name} wasn't found in ${resolved.module}`,
      );
      continue;
    }
    let policyRulePaths = readPaths(
      policyRule?.paths,
      policyRulePath,
      'policyRule',
      issue,
    );
    if (policyRulePaths === 'invalid') {
      continue;
    }
    let { definition, types: chain } = entry;
    // A chain that cannot be judged counts as a policy type's, so its grants
    // are recorded rather than kept.
    let isPolicyType = attempt(() => env.isPolicyCard(chain)) ?? true;

    let grants: CompiledOperationGrant[] = [];
    let authoredGrants = policyRule?.grants ?? [];
    if (!Array.isArray(authoredGrants)) {
      issue(
        'invalid-rule',
        `${policyRulePath}.grants`,
        '`grants` should be a list',
      );
      continue;
    }
    for (let [grantIndex, grant] of authoredGrants.entries()) {
      let grantPath = `${policyRulePath}.grants[${grantIndex}]`;
      let operation = grant?.operation;
      if (typeof operation !== 'string' || operation.length === 0) {
        issue(
          'invalid-grant',
          `${grantPath}.operation`,
          "this grant doesn't name an operation",
        );
        continue;
      }
      // A grant is matched on the name a caller invokes, so a name the type
      // does not answer would match no invocation of it. Recorded, so a
      // misspelled operation is not a grant that silently never admits.
      let granted = grantedOperation(
        definition,
        operation,
        env.typeKey(resolved) === env.typeKey(realmPathRef),
      );
      if (!granted) {
        issue(
          'unknown-operation',
          `${grantPath}.operation`,
          `${resolved.name} has no \`${operation}\` operation, so this grant never applies`,
        );
        continue;
      }
      // An operation that failed to lower is refused for every caller who
      // invokes it, so a grant of one would admit nothing. Recorded, so the
      // author learns it here and not only from the type's definition.
      if (granted.invalid) {
        issue(
          'grants-invalid-operation',
          `${grantPath}.operation`,
          `${resolved.name}'s \`${operation}\` has a mistake in how it's declared, so nobody can use it and this grant does nothing.\n\n${resolved.name}'s definition says what the mistake is.`,
        );
        continue;
      }
      // A published realm is a read-only snapshot, so of its policy it keeps
      // only the grants that let a caller use a key shared with its source:
      // each a `callApi` whose every credential slot takes a shared key. Such
      // a call sends a request outside the realm and writes nothing in it.
      // Every other grant is left out without an issue, since the source's
      // own copy of the policy is where its author reads them.
      if (env.sharedKeyCallsOnly && !sendsOnlySharedKeys(granted)) {
        continue;
      }
      // Authorization infrastructure is outside the grant model, and the gate
      // refuses it whatever a compiled policy holds: an operation flagged
      // non-grantable, and any operation on a policy card. So a grant of either
      // is recorded rather than kept as though it admitted something.
      let keptOut = granted.nonGrantable
        ? { declaredOn: resolved.name }
        : isDefinitionFreeBaseOperation(operation)
          ? undefined
          : await keptOutOfReach(chain, operation);
      if (keptOut && 'declaredOn' in keptOut) {
        issue(
          'grants-authorization-infrastructure',
          `${grantPath}.operation`,
          `\`${operation}\` is marked non-grantable on ${keptOut.declaredOn}, so only people the realm's own permissions allow can use it`,
        );
        continue;
      }
      if (keptOut) {
        issue(
          'unresolved-type',
          `${grantPath}.operation`,
          `${resolved.name} is based on ${keptOut.unreadable}, whose definition can't be found (a class that its module doesn't export has none).\n\nThat type might mark \`${operation}\` non-grantable, so \`${operation}\` is refused whatever a policy grants.`,
        );
        continue;
      }
      // A query is authorized on the search engine rather than at the gate,
      // and one left here would contribute a filter that lists policy cards,
      // so a rule naming a policy type keeps none of its grants.
      if (isPolicyType) {
        issue(
          'grants-authorization-infrastructure',
          `${grantPath}.operation`,
          `${resolved.name} is a RealmPolicy, and a rule can't grant anything on a policy card.\n\nAnyone who could edit one could change what the policy allows, and anyone who could read one could see every rule.`,
        );
        continue;
      }
      let paths = readPaths(grant?.paths, grantPath, 'grant', issue);
      if (paths === 'invalid') {
        continue;
      }
      // A target has to be under both the rule's paths and the grant's, so a
      // grant whose paths share none with its rule's admits nothing. It is
      // kept, since leaving it out would admit nothing either, and recorded,
      // so the author learns that here and not from a refusal.
      if (
        policyRulePaths &&
        paths &&
        !pathSpecifiersOverlap(policyRulePaths, paths)
      ) {
        issue(
          'grant-paths-outside-rule',
          `${grantPath}.paths`,
          `This grant's paths share no path with its rule's (${listedPrefixes(
            policyRulePaths,
          )}), and a target has to be under both, so this grant never applies`,
        );
        outsidePolicyRulePaths.add(grantPath);
      } else if (
        (policyRulePaths || paths) &&
        granted.base === 'create' &&
        !isDefinitionFreeBaseOperation(operation)
      ) {
        for (let {
          missed,
          setting,
          declaredBy,
        } of await missedDeclaredDirectories(resolved, entry, operation, {
          rule: policyRulePaths,
          grant: paths,
        })) {
          // The paths to change are the ones that miss: a grant's paths can't
          // widen past its rule's, so where only the rule's miss, the fix is
          // on the rule. The issue stays on the grant, so whatever reads a
          // grant's issues, as explain and validate do, finds it there.
          let [path, whose, fix] = !missed.grant
            ? [
                `${grantPath}.operation`,
                `This grant's rule's paths don't`,
                `Change the rule's paths`,
              ]
            : missed.rule
              ? [
                  `${grantPath}.paths`,
                  `Neither this grant's paths nor its rule's`,
                  `Change the paths here and on the rule`,
                ]
              : [
                  `${grantPath}.paths`,
                  `This grant's paths don't`,
                  `Change the paths here`,
                ];
          issue(
            'grant-misses-declared-directory',
            path,
            `\`${operation}\`${
              declaredBy.length > 0 ? `, as ${declaredByList(declaredBy)},` : ''
            } stores the cards of callers who can't read the realm in ${missed.where}. ${whose} cover it, so such a caller can never create through this grant.\n\n${fix}, or the realm setting \`${setting}\` on the realm's config card, so they agree`,
          );
        }
      }
      let where = readPredicate(grant?.where);
      if (where === 'malformed') {
        issue(
          'invalid-grant',
          `${grantPath}.where`,
          '`where` should be either BXL text or `{ bxl, snapshot }`',
        );
        continue;
      }
      let outcome = where ? await compilePredicate(where.source) : undefined;
      if (outcome && 'problem' in outcome) {
        issue(outcome.code, `${grantPath}.where`, outcome.problem);
        continue;
      }
      // A path has nothing for a condition to read: a history operation's
      // grant is judged on the caller, the realm's settings and the policy
      // card alone.
      if (
        outcome &&
        isRealmPathOperation(granted.base) &&
        !readsNothingOfTheCard(outcome.body)
      ) {
        issue(
          'path-grant-reads-target',
          `${grantPath}.where`,
          `\`${operation}\` reads a path in the realm, which has no fields for \`where\` to read, so this grant is left out.\n\nA condition on it can use only \`actor()\`, \`realmConfig()\` and \`policy()\`.`,
        );
        continue;
      }
      // Only a grant whose `where` names the caller who isn't signed in admits
      // one, so a grant written for signed-in callers never starts admitting
      // anyone, whatever its `where` would say for one.
      let opensToAnonymous = outcome?.namesAnonymous ?? false;
      // Set where the grant names such a caller but its operation can't run
      // for one: it reads `actor()`, or it sends the invoking user's own key.
      // The grant opens nothing to them for that reason alone, so what it
      // says about them is reported once, against the operation.
      let operationRefusesAnonymous = false;
      if (opensToAnonymous) {
        // A named query runs a stored query on the search lane, where a
        // grant's filter is all that scopes it, so it stays a contract for
        // signed-in callers. A `callApi` is eligible on its own terms, below.
        // Every other operation is one invocation of its base, and is
        // eligible when its base is.
        if (
          (granted.base === 'query' && operation !== 'query') ||
          (granted.base !== 'callApi' &&
            !ANONYMOUS_ELIGIBLE_OPERATIONS.includes(granted.base))
        ) {
          issue(
            'anonymous-not-base-operation',
            `${grantPath}.where`,
            `\`${operation}\` can't be opened to callers who aren't signed in: only ${ANONYMOUS_ELIGIBLE_OPERATIONS.map(
              (name) => `\`${name}\``,
            ).join(
              ', ',
            )} can, and an operation a type declares on one of them, but a named query can't`,
          );
          continue;
        }
        // An operation whose program, template or output reads `actor()` is
        // refused to a caller who isn't signed in before it runs, so this
        // grant admits none. It still applies to signed-in callers.
        if (granted.readsActor) {
          issue(
            'anonymous-grant-reads-actor',
            `${grantPath}.operation`,
            `this grant's \`where\` names \`"anonymous"\`, but ${resolved.name}'s \`${operation}\` uses \`actor()\`, which a caller who isn't signed in can't run, so it never admits one. It still applies to signed-in callers. To open it to anyone, declare an operation that doesn't read \`actor()\`; a write such a caller makes is made as the user \`actingUser\` names`,
          );
          opensToAnonymous = false;
          operationRefusesAnonymous = true;
        } else if (granted.sendsUserKey) {
          // A `callApi` sends only keys whose owners approved it. A
          // `{{userKey}}` slot is filled with the invoking user's own key, and
          // a caller who isn't signed in has none, so the realm refuses them
          // before anything is sent. A shared key (`{{apiKey}}`) can serve
          // them, where its owner allowed anonymous use of it.
          issue(
            'anonymous-grant-user-key',
            `${grantPath}.operation`,
            `this grant's \`where\` names \`"anonymous"\`, but ${resolved.name}'s \`${operation}\` sends the invoking user's own key (\`{{userKey}}\`), which a caller who isn't signed in doesn't have, so it never admits one. It still applies to signed-in callers. To open it to anyone, send a key shared with the realm (\`{{apiKey}}\`), from a key whose owner allows anonymous use`,
          );
          opensToAnonymous = false;
          operationRefusesAnonymous = true;
        }
      }
      let expressions = await compileExpressions(grant, grantPath);
      if (!expressions) {
        continue;
      }
      let anonymous: CompiledAnonymousGrant | undefined;
      if (opensToAnonymous) {
        if (isWrite(granted.base) && !expressions.actingUser) {
          issue(
            'anonymous-write-without-acting-user',
            `${grantPath}.actingUser`,
            `\`${operation}\` writes, and this grant's \`where\` names \`"anonymous"\`, so it needs an \`actingUser\` saying which user those writes are made as, such as \`realmConfig("publicWriter")\`. Without one it admits no write by a caller who isn't signed in. It still applies to signed-in callers`,
          );
        }
        anonymous = {
          id: computeContentHash(
            stableStringify([
              card,
              resolved,
              operation,
              outcome?.canonical ?? null,
              Object.fromEntries(
                GRANT_EXPRESSION_NAMES.map((name) => [
                  name,
                  expressions[name]?.canonical ?? null,
                ]),
              ),
              // A grant's paths, and its rule's, decide which requests it
              // counts, so grants that differ only there are counted apart.
              // A grant and rule with no path limit add nothing, so the
              // count is the same either way.
              ...(paths ? [paths.prefixes.map((prefix) => prefix.path)] : []),
              ...(policyRulePaths
                ? [
                    {
                      rule: policyRulePaths.prefixes.map(
                        (prefix) => prefix.path,
                      ),
                    },
                  ]
                : []),
            ]) ?? '',
          ),
          writes: isWrite(granted.base),
          ...(granted.base === 'callApi'
            ? { sendsOutside: true as const }
            : {}),
          ...(granted.sendsSharedKey ? { sendsSharedKey: true as const } : {}),
          ...(isWrite(granted.base) && expressions.actingUser
            ? { actingUser: expressions.actingUser }
            : {}),
          ...(expressions.blocklist
            ? { blocklist: expressions.blocklist }
            : {}),
          ...(expressions.rateLimitRequests
            ? { rateLimitRequests: expressions.rateLimitRequests }
            : {}),
          ...(expressions.rateLimitWindowSeconds
            ? { rateLimitWindowSeconds: expressions.rateLimitWindowSeconds }
            : {}),
        };
      }
      if (
        expressions.actingUser &&
        !operationRefusesAnonymous &&
        !(anonymous?.actingUser && isWrite(granted.base))
      ) {
        issue(
          'acting-user-never-used',
          `${grantPath}.actingUser`,
          isWrite(granted.base)
            ? `\`actingUser\` is used only for a write by a caller who isn't signed in, and this grant's \`where\` never names \`"anonymous"\`, so it admits no such caller. A signed-in caller's writes are made as themselves.\n\nTo admit callers who aren't signed in, name them in \`where\`, such as \`actor() == "anonymous"\``
            : `\`actingUser\` is used only for a write by a caller who isn't signed in, and \`${operation}\` doesn't write`,
        );
      }
      if (anonymous?.actingUser?.readsInstance && granted.base === 'create') {
        issue(
          'acting-user-from-submitted-card',
          `${grantPath}.actingUser`,
          `\`actingUser\` reads \`instance()\`, and on a create that is the card the caller sends, so a caller who isn't signed in chooses who the card is created as: any user who may write the realm.\n\nTo make every such write as one user, read them from somewhere the caller can't set, such as \`realmConfig("publicWriter")\` or a field on the policy card`,
        );
      }
      if (!where || !outcome) {
        grants.push(
          await withFilter(
            {
              operation,
              path: grantPath,
              ...(paths ? { paths } : {}),
              ...(anonymous ? { anonymous } : {}),
            },
            granted.base,
            undefined,
            resolved,
            definition,
          ),
        );
        continue;
      }
      // Which tier the predicate reads is settled here, from the rule's type,
      // and ahead of the search filter: a predicate that reads the index
      // without saying so is inactive in both lanes, not a query grant that
      // happens to have no filter.
      let tiers = await classifyPredicateTiers(outcome.body, definition, {
        lookupDefinition: readDefinition,
      });
      if (tiers.unheld) {
        issue(
          'unsnapshotted-policy-read',
          `${grantPath}.where`,
          `\`where\` uses \`.${tiers.unheld.path}\` in a way that neither the saved card nor the search index's copy of it can answer, so \`snapshot: true\` can't help.\n\n${asSentence(tiers.unheld.reason)}`,
        );
        continue;
      }
      if (tiers.snapshot && !where.snapshot) {
        issue(
          'unsnapshotted-policy-read',
          `${grantPath}.where`,
          `\`where\` uses \`.${tiers.snapshot.path}\`, and ${tiers.snapshot.reason}, so only the search index's copy of the card has it.\n\nA condition checks the saved card unless it's written as \`{ bxl, snapshot: true }\`, which checks the index's copy instead and keeps using that copy's value until the card is indexed again.\n\nIf the grant has to stop applying as soon as the card changes, use a field the saved card holds.`,
        );
        continue;
      }
      let snapshot = where.snapshot && tiers.snapshot !== undefined;
      // A plain create is judged by the card it would mint, which has no
      // index row until it is written, so a grant judged against the
      // snapshot would never admit one.
      if (snapshot && tiers.snapshot && operation === 'create') {
        issue(
          'unsnapshotted-policy-read',
          `${grantPath}.where`,
          `\`where\` uses \`.${tiers.snapshot.path}\`, which only the search index's copy of a card has.\n\nA card being created isn't in the index until it's saved, so this can't be checked for \`create\`.`,
        );
        continue;
      }
      let closedToSignedIn = settleActor(outcome.body, 'signed-in') === false;
      if (closedToSignedIn) {
        neverSignedIn.add(grantPath);
      }
      let compiledGrant = await withFilter(
        {
          operation,
          path: grantPath,
          ...(paths ? { paths } : {}),
          where: {
            source: where.source,
            canonical: outcome.canonical,
            snapshot,
            ...(outcome.readsActor ? { readsActor: true as const } : {}),
          },
          ...(anonymous ? { anonymous } : {}),
        },
        granted.base,
        { body: outcome.body, snapshot },
        resolved,
        definition,
      );
      if (compiledGrant.where) {
        predicateReaches.set(compiledGrant.where, {
          cardIndependent: readsNothingOfTheCard(outcome.body),
          neverSignedIn: closedToSignedIn,
        });
      }
      grants.push(compiledGrant);
    }
    policyRules.push({
      targetType: resolved,
      path: policyRulePath,
      ...(policyRulePaths ? { paths: policyRulePaths } : {}),
      grants,
    });
  }

  // A filter is compiled against its rule's type, and `item.on` admits every
  // type descending from it as well. For each path a grant's filter compares,
  // the grant records the descendants the governed realm holds cards of that
  // read the path differently. The realm's rows are an input from here on,
  // since a card of a new descendant can change what a grant records.
  for (let policyRule of policyRules) {
    let reading = new Map<CompiledOperationGrant, string[]>();
    for (let grant of policyRule.grants) {
      let paths = grant.filter ? pathsFilterReads(grant.filter) : [];
      if (paths.length > 0) {
        reading.set(grant, paths);
      }
    }
    if (reading.size === 0) {
      continue;
    }
    let targetTypeEntry = await readType(policyRule.targetType);
    if (!targetTypeEntry) {
      continue;
    }
    let keys = await typesHeldUnder(policyRule.targetType);
    let own = new Set([
      env.typeKey(policyRule.targetType),
      targetTypeEntry.types[0],
    ]);
    let held: HeldType[] = [];
    let unnamed: string[] = [];
    for (let key of keys) {
      if (own.has(key)) {
        continue;
      }
      let named = codeRefFromInternalKey(key);
      let ref = named ?? heldTypeRef(key);
      if (!ref) {
        unnamed.push(key);
        continue;
      }
      // A type whose key names it only in a shape `codeRefFromInternalKey`
      // refuses has no definition read here, and one whose definition cannot
      // be read has none either. Neither can be shown to read a path alike.
      let resolved = named
        ? attempt(() => env.resolveCodeRef(named, cardURL))
        : undefined;
      let entry = resolved ? await readType(resolved) : undefined;
      held.push({ key, ref: resolved ?? ref, entry });
    }
    let grants: CompiledOperationGrant[] = [];
    for (let grant of policyRule.grants) {
      let paths = reading.get(grant);
      if (!paths) {
        grants.push(grant);
        continue;
      }
      // A type no filter can name cannot be kept from a comparison, so a
      // grant whose filter compares a field scopes no search at all.
      if (unnamed.length > 0) {
        issue(
          'policy-not-filterable',
          `${grant.path}.where`,
          `this grant is for a search, and the realm has cards of ${unnamed.join(', ')}, which are based on ${policyRule.targetType.name} but can't be named in a search filter.\n\nThe filter could read their fields wrongly, so this grant finds nothing.`,
        );
        let { filter: _filter, ...unfiltered } = grant;
        grants.push(unfiltered);
        continue;
      }
      let snapshot = grant.where?.snapshot ?? false;
      let misreadingTypes: { path: string; types: MisreadingType[] }[] = [];
      for (let path of paths) {
        let misreading: HeldType[] = [];
        for (let type of held) {
          if (
            !type.entry ||
            !(await readsPathAlike(
              targetTypeEntry.definition,
              type.entry.definition,
              path,
              snapshot,
              readDefinition,
            ))
          ) {
            misreading.push(type);
          }
        }
        if (misreading.length === 0) {
          continue;
        }
        let misreads = new Set(misreading.map(({ key }) => key));
        misreadingTypes.push({
          path,
          types: misreading.map(({ key, ref }) => {
            let except = held
              .filter(
                (other) =>
                  !misreads.has(other.key) && other.entry?.types.includes(key),
              )
              .map((other) => other.ref);
            return except.length > 0 ? { type: ref, except } : { type: ref };
          }),
        });
      }
      grants.push(
        misreadingTypes.length > 0 ? { ...grant, misreadingTypes } : grant,
      );
    }
    policyRule.grants = grants;
  }

  // What each live grant hands over beyond the cards it names. Read once every
  // rule has compiled and every filter is settled, since whether a reached
  // type is granted is a question about the whole policy, and a query grant
  // left with no filter above admits nothing.
  let reaching: ReachingGrant[] = [];
  let readable: ReadableType[] = [];
  for (let policyRule of policyRules) {
    let entry = await readType(policyRule.targetType);
    if (!entry) {
      continue;
    }
    let { definition } = entry;
    for (let grant of policyRule.grants) {
      let lane = outsidePolicyRulePaths.has(grant.path)
        ? undefined
        : reachLane(definition, grant);
      if (lane) {
        reaching.push({ policyRule, grant, definition, ...lane });
      }
    }
    // A grant limited to some paths, by its own or its rule's, admits only the
    // cards under them, so it doesn't make a type readable: a card of the type
    // that a granted card links to can be anywhere (ADR 038 §1.7).
    if (
      !policyRule.paths &&
      policyRule.grants.some(
        (grant) => !grant.paths && letsCallerRead(definition, grant),
      )
    ) {
      readable.push({
        codeRef: policyRule.targetType,
        definedAs: isResolvedCodeRef(definition.codeRef)
          ? definition.codeRef
          : undefined,
      });
    }
  }
  for (let found of await reachIssues(reaching, readable, {
    readType: readReachedType,
    typeKey: (codeRef) => env.typeKey(codeRef),
    isPolicyCard: (types) => env.isPolicyCard(types),
  })) {
    issue(found.code, found.path, found.message);
  }

  // Whether the callers a `read` or `query` grant admits can load the code
  // that renders the cards. The types the realm holds cards of under a rule's
  // type are read only where the realm's summary of its cards holds a type the
  // realm defines, and are an input from the moment they are read, as for a
  // filter's misreading types. A summary holding none is recorded instead, and
  // the realm is an input either way, so the realm's first card of a type it
  // defines compiles the policy again.
  let localModule = (key: string) => localModuleOf(key, env);
  let summary: Promise<string[]> | undefined;
  let modulePolicyRules: ModuleAccessPolicyRule[] = [];
  for (let policyRule of policyRules) {
    let entry = await readType(policyRule.targetType);
    if (!entry) {
      continue;
    }
    let { definition, types } = entry;
    modulePolicyRules.push({
      policyRule,
      types,
      grants: policyRule.grants.map((grant) => ({
        grant,
        base: outsidePolicyRulePaths.has(grant.path)
          ? undefined
          : admittingBase(definition, grant),
        opensToSignedIn: !neverSignedIn.has(grant.path),
        opensToAnonymous: opensToAnonymous(grant),
      })),
    });
  }
  for (let found of await moduleAccessIssues(modulePolicyRules, {
    typeKey: (codeRef) => env.typeKey(codeRef),
    heldTypesUnder: async (codeRef) => {
      let read = subtypes.some(
        ({ targetType }) => env.typeKey(targetType) === env.typeKey(codeRef),
      );
      if (!read) {
        if (!inputs.includes(env.realmURL)) {
          inputs.push(env.realmURL);
          onInput(env.realmURL);
        }
        summary ??= env.instanceTypeKeys();
        let held = await summary;
        if (!held.some((key) => localModule(key) !== undefined)) {
          awaitingLocalType = true;
          return [];
        }
        heldTypes ??= held.join('\n');
      }
      return await typesHeldUnder(codeRef);
    },
    localModule,
  })) {
    issue(found.code, found.path, found.message);
  }
  return compiled();
}

// The module a type key names, as a path in the governed realm, where that
// realm defines it. Undefined for a module another realm serves.
function localModuleOf(
  key: string,
  env: Pick<PolicyCompileEnvironment, 'toURL' | 'realmURL'>,
): string | undefined {
  let module = heldTypeModule(key);
  let url = module ? attempt(() => env.toURL(module)) : undefined;
  let governed = new RealmPaths(new URL(env.realmURL));
  return url && governed.inRealm(url) ? governed.local(url) : undefined;
}

// The module a type key names: the module that defines the type, which for an
// unexported class is the module its key names it through.
function heldTypeModule(key: string): string | undefined {
  let ancestor = '/ancestor';
  return splitTypeKey(
    key.endsWith(ancestor) ? key.slice(0, -ancestor.length) : key,
  )?.module;
}

// How a grant hands its rows over: the document it serves under the link
// strategy that governs it, and whether it serves their prerendered HTML. A
// `read` grant's strategy is the declaration it invokes, the granted type's
// own `read` or a named operation built on it. A named query's is the query's.
// An ad-hoc `query` has no declaration, so nothing narrows what it serves.
// A named query whose `html` declares every format unshareable serves its
// rows data-only, so it serves no rendering. A query's `html` cannot say
// which of the formats it shares draw a linked card, so sharing any format
// counts as serving a rendering.
//
// Undefined for a grant that serves no rows' closure: one on any other base,
// since a write's echo is the card and a stored-bytes read serves bytes, and a
// grant that admits nothing.
function reachLane(
  definition: Definition,
  grant: CompiledOperationGrant,
): Pick<ReachingGrant, 'governedBy' | 'links' | 'rendered'> | undefined {
  let base = admittingBase(definition, grant);
  let declared = isDefinitionFreeBaseOperation(grant.operation)
    ? undefined
    : ownOperation(definition, grant.operation);
  if (base === 'read') {
    return {
      governedBy: 'read',
      links: readLinkStrategyOf(declared?.links),
      rendered: false,
    };
  }
  if (base === 'query') {
    return declared
      ? {
          governedBy: 'named-query',
          links: linkStrategyOf(declared.links),
          rendered:
            unshareableFormatsOf(declared.html).length <
            PRERENDERED_HTML_FORMATS.length,
        }
      : { governedBy: 'ad-hoc-query', links: 'full', rendered: true };
  }
  return undefined;
}

// Whether a grant lets a caller read the cards it admits: a read of the
// card's document, a read of its stored source, or a search. A write or a
// delete hands the caller no card to read.
function letsCallerRead(
  definition: Definition,
  grant: CompiledOperationGrant,
): boolean {
  let base = admittingBase(definition, grant);
  return base === 'read' || base === 'readSource' || base === 'query';
}

// The base a kept grant runs on, where the grant can admit anything at all.
// A query grant admits only through the filter it compiled to, since the gate
// grants no query: one a search composes as it is, or one it composes where
// the grant's predicate holds for its caller.
function admittingBase(
  definition: Definition,
  grant: CompiledOperationGrant,
): BaseOperation | undefined {
  // The compile keeps a history grant only on a rule whose type is
  // `RealmPath`, so a kept one is carried.
  let granted = grantedOperation(
    definition,
    grant.operation,
    isRealmPathOperation(grant.operation),
  );
  if (!granted) {
    return undefined;
  }
  if (granted.base === 'query') {
    return grant.filter !== undefined || grant.settledFilter !== undefined
      ? granted.base
      : undefined;
  }
  return granted.base;
}

// A type the governed realm holds cards of under a rule's type: the key the
// index records it by, the ref a type filter names it by, and its definition
// entry where one could be read.
interface HeldType {
  key: string;
  ref: CodeRef;
  entry?: { definition: Definition; types: string[] };
}

// The type a held key names, for a key `codeRefFromInternalKey` refuses: one
// with a `fields/` segment, which it cannot tell from a field's key, and one
// ending `/ancestor`, which names an unexported class through the type it
// adopts from. Each is read from the key's shape so that `internalKeyFor`
// turns it back into the key itself, which is what a type filter matches a
// row's adoption chain on: a module and a name split at the last `/`, and an
// `ancestorOf` of the type the rest of the key names. Undefined for a key
// with nothing to split.
function heldTypeRef(key: string): CodeRef | undefined {
  let ancestor = '/ancestor';
  if (key.endsWith(ancestor)) {
    let card = splitTypeKey(key.slice(0, -ancestor.length));
    return card ? { type: 'ancestorOf', card } : undefined;
  }
  return splitTypeKey(key);
}

function splitTypeKey(key: string): ResolvedCodeRef | undefined {
  let lastSlash = key.lastIndexOf('/');
  if (lastSlash <= 0 || lastSlash === key.length - 1) {
    return undefined;
  }
  return {
    module: key.slice(0, lastSlash) as ResolvedCodeRef['module'],
    name: key.slice(lastSlash + 1),
  };
}

// What invoking `name` on an instance of a type reaches: the type's own
// declaration under that name, which it may have inherited, or else the
// built-in behavior its kind carries. Undefined when it reaches neither. A
// stored-bytes read is never a declaration's, since the realm answers it
// before reading any definition.
// `isRealmPath` says whether the rule's type is `RealmPath` itself, judged by
// the key of the type the rule resolved to, since `RealmPath` is no card and
// records no adoption chain. It alone carries the history operations; a type
// of that name in some other module carries none.
function grantedOperation(
  definition: Definition,
  name: string,
  isRealmPath: boolean,
):
  | {
      base: BaseOperation;
      nonGrantable: boolean;
      invalid: boolean;
      readsActor: boolean;
      // A `callApi` with a credential slot for the invoking user's own key.
      sendsUserKey: boolean;
      // A `callApi` with a credential slot for a key shared with the realm.
      sendsSharedKey: boolean;
    }
  | undefined {
  let declared = isDefinitionFreeBaseOperation(name)
    ? undefined
    : ownOperation(definition, name);
  if (declared) {
    return {
      base: declared.base,
      nonGrantable: declared.nonGrantable === true,
      invalid: declared.invalid === true,
      readsActor: declared.readsActor === true,
      sendsUserKey:
        declared.callApi?.slots.some(({ key }) => key === 'userKey') ?? false,
      sendsSharedKey:
        declared.callApi?.slots.some(({ key }) => key !== 'userKey') ?? false,
    };
  }
  let carried = isRealmPathOperation(name)
    ? isRealmPath
    : carriesBuiltIn(definition.type, name);
  return carried
    ? {
        base: name as BaseOperation,
        nonGrantable: false,
        invalid: false,
        readsActor: false,
        sendsUserKey: false,
        sendsSharedKey: false,
      }
    : undefined;
}

// Whether an operation is a `callApi` every credential slot of which takes a
// key shared with the realm: one that sends a key and none of them the
// invoking user's own.
//
// What a published realm keeps of its policy. A keyless `callApi` writes
// nothing either, and is still left out: every request a published site sends
// is then one a key's owner approved for the realm, counted against that
// share's budgets and the key's caps, whereas a keyless call has no approval
// and no budget behind it, only its grant's rate limit, on a site anyone can
// open.
function sendsOnlySharedKeys(
  granted: NonNullable<ReturnType<typeof grantedOperation>>,
): boolean {
  return (
    granted.base === 'callApi' &&
    granted.sendsSharedKey &&
    !granted.sendsUserKey
  );
}

// The declaration a definition entry holds under `name`. The entry has been
// through JSON, so a name like `constructor` is looked up as the entry's own
// key and never through its prototype.
function ownOperation(definition: Definition, name: string) {
  let { operations } = definition;
  return operations && Object.prototype.hasOwnProperty.call(operations, name)
    ? operations[name]
    : undefined;
}

function asCodeRef(
  value: unknown,
): { module: string; name: string } | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  let { module, name } = value as { module?: unknown; name?: unknown };
  return typeof module === 'string' && typeof name === 'string'
    ? { module, name }
    : undefined;
}

function safeURL(
  identifier: string,
  env: PolicyCompileEnvironment,
): string | undefined {
  return attempt(() => env.toURL(identifier).href);
}

// Whether a compiled grant admits any caller who isn't signed in: its `where`
// names them, a search grant has a filter for them, composed as it is or once
// its predicate holds for them, and a write grant says who their writes are
// made as.
export function opensToAnonymous(grant: CompiledOperationGrant): boolean {
  let anonymous = grant.anonymous;
  return (
    anonymous !== undefined &&
    (grant.operation !== 'query' ||
      grant.anonymousFilter !== undefined ||
      grant.anonymousSettledFilter !== undefined) &&
    (!anonymous.writes || anonymous.actingUser !== undefined)
  );
}

// The grants of a policy that open a `callApi` sending a key shared with the
// realm to callers who aren't signed in, each with its rule.
export function sharedKeyOpeningGrants(
  policy: CompiledRealmPolicy,
): { policyRule: CompiledPolicyRule; grant: CompiledOperationGrant }[] {
  return policy.rules.flatMap((policyRule) =>
    policyRule.grants
      .filter(
        (grant) => grant.anonymous?.sendsSharedKey && opensToAnonymous(grant),
      )
      .map((grant) => ({ policyRule, grant })),
  );
}

// The policy with the given openings held back from callers who aren't signed
// in: each grant `held` picks out keeps admitting signed-in callers as it
// was compiled to, and admits no caller who isn't signed in. The policy
// records what it holds back in `withheld`.
export function withholdSharedKeyOpenings(
  policy: CompiledRealmPolicy,
  held: (
    policyRule: CompiledPolicyRule,
    grant: CompiledOperationGrant,
  ) => WithheldSharedKeyOpening | undefined,
): CompiledRealmPolicy {
  let withheld = new Map<string, WithheldSharedKeyOpening>();
  let rules = policy.rules.map((policyRule) => ({
    ...policyRule,
    grants: policyRule.grants.map((grant) => {
      let opening =
        grant.anonymous?.sendsSharedKey && opensToAnonymous(grant)
          ? held(policyRule, grant)
          : undefined;
      if (!opening) {
        return grant;
      }
      withheld.set(opening.opening, opening);
      let { anonymous: _anonymous, ...signedIn } = grant;
      return signedIn;
    }),
  }));
  if (withheld.size === 0) {
    return policy;
  }
  let { anonymous: _anonymous, withheld: _withheld, ...rest } = policy;
  return {
    ...rest,
    rules,
    ...anonymousSummary(rules),
    withheld: [...withheld.values()].sort((a, b) =>
      a.opening.localeCompare(b.opening),
    ),
  };
}

// The operations the policy's live grants open to callers who aren't signed
// in, and which of those write, recorded on the compiled policy when there are
// any.
function anonymousSummary(
  policyRules: CompiledPolicyRule[],
): Pick<CompiledRealmPolicy, 'anonymous'> {
  let operations = new Set<string>();
  let writes = new Set<string>();
  for (let policyRule of policyRules) {
    for (let grant of policyRule.grants) {
      if (opensToAnonymous(grant)) {
        operations.add(grant.operation);
        if (grant.anonymous?.writes) {
          writes.add(grant.operation);
        }
      }
    }
  }
  return operations.size > 0
    ? {
        anonymous: {
          operations: [...operations].sort(),
          writes: [...writes].sort(),
        },
      }
    : {};
}

// What `fn` answers, or undefined when it throws. Compiling records a problem
// with the policy as an issue rather than throwing it, and a value that cannot
// be resolved is a problem with the policy, so the step that needed it counts
// as having found nothing.
function attempt<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

// A `where` as the policy card stores it: a bare string of BXL source, or
// `{ bxl, snapshot: true }` for a predicate that reads a snapshot tier. Absent
// or null means the grant has no condition.
function readPredicate(
  value: unknown,
): { source: string; snapshot: boolean } | undefined | 'malformed' {
  if (value == null) {
    return undefined;
  }
  if (typeof value === 'string') {
    return { source: value, snapshot: false };
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    let { bxl, snapshot } = value as { bxl?: unknown; snapshot?: unknown };
    if (
      typeof bxl === 'string' &&
      (snapshot === undefined || typeof snapshot === 'boolean')
    ) {
      return { source: bxl, snapshot: snapshot === true };
    }
  }
  return 'malformed';
}

// A rule's or a grant's `paths` as the policy card stores it: a list of path
// prefixes (ADR 037). Absent, null, empty, or holding a prefix that names the
// realm's root means no path limit, which is undefined here, as the search
// lowering of the same specifier has none. A value that isn't a list of
// strings, or a list holding a prefix the specifier refuses, is recorded and
// makes the rule or grant `'invalid'`, so the caller leaves the whole of it
// out: a malformed value must never read as absent, which would widen it to
// every path.
function readPaths(
  value: unknown,
  partPath: string,
  part: 'policyRule' | 'grant',
  issue: (code: PolicyIssueCode, path: string, message: string) => void,
): PathSpecifier | undefined | 'invalid' {
  if (value == null) {
    return undefined;
  }
  // The issue message speaks to the card's author, who knows a policy rule as
  // a rule.
  let noun = part === 'policyRule' ? 'rule' : 'grant';
  let consequence =
    part === 'policyRule'
      ? "this rule and its grants do nothing until it's fixed"
      : "this grant does nothing until it's fixed";
  if (!Array.isArray(value) || value.some((p) => typeof p !== 'string')) {
    issue(
      'invalid-paths',
      `${partPath}.paths`,
      `\`paths\` should be a list of path prefixes, such as \`["blog/"]\`, so ${consequence}`,
    );
    return 'invalid';
  }
  let parsed = parsePathSpecifier(value as string[]);
  if (!parsed.ok) {
    for (let error of parsed.errors) {
      issue(
        'invalid-paths',
        `${partPath}.paths[${error.prefixIndex}]`,
        `${error.message}\n\nOne prefix that can't be read leaves the whole ${noun} out, so ${consequence}.`,
      );
    }
    return 'invalid';
  }
  return pathLimitOf(parsed.specifier);
}

// A specifier's prefixes as its author wrote them, for an issue's message:
// `` `blog/`, `news/` ``.
function listedPrefixes(specifier: PathSpecifier): string {
  return specifier.prefixes.map((prefix) => `\`${prefix.source}\``).join(', ');
}

// The request-context calls a policy predicate reads. The `policy` profile
// denies every request-context call, because a request's payload is not an
// authorization input. A predicate is still written against its caller, its
// target, the governed realm's own settings and the policy card's own fields,
// so those are admitted. `params()` is not admitted. It reads the payload, and
// a caller-supplied value must not decide its own authorization.
const PREDICATE_CALLS: readonly RequestContextCall[] = [
  'actor',
  'instance',
  'realmConfig',
  'policy',
];

// The builtins a predicate may not call, because each can hold for a value it
// matches only in part. `.teacherIds | contains([actor()])` holds for the
// caller `@bob:server` when the list holds `@bob:server.org`; a regex, a
// wildcard pattern or a substring search does the same, and a lookup that
// settles for the nearest value holds for whichever id sorts next to a listed
// one. A grant written with one admits callers its author never named, and
// nothing reports it. And a search filter matches whole values, so the query
// lane could never scope a search the way the gate judges a single card.
//
// A name here is refused wherever it appears in a predicate, and not only
// where it reads `actor()`: a partial match on any value that decides access
// is one an author has to reason about for every value that value could hold.
// Names are as BXL resolves them, across every library the gate can resolve,
// the lazily loaded validators included. jq's `index` finds a substring, while
// Excel's `INDEX` reads a position and is not here.
//
// A name that starts with `_` is refused too. Those are jq's internal helpers,
// which the registry keeps out of its public names, and the builtins above are
// built on them: `index` on `_strindices`, `test` on `_match_impl`. Parsing
// never produces one, so only a predicate that names one meets the refusal.
//
// `startswith` and `endswith`, and `ltrimstr`, `rtrimstr` and `trimstr`, are
// refused unless their argument is a fixed string. Anchored at a fixed string
// they are how a namespace is written: a path under `"…/public/"`, an id on
// `":example.org"`. Anchored at anything else, the free end is on a value the
// author did not write: `.teacherIds | any(startswith(actor()))` holds for
// `@bob:server` against `@bob:server.org` just as `contains` does.
//
// Deliberately admitted, though each can come close:
//
// - Splitting and rewriting a string (`split`, `splits`, `sub`, `gsub`,
//   `SUBSTITUTE`, `LEFT` and the rest). They answer no match themselves, and
//   what they produce is compared exactly. A substring test can be built from
//   one, but not by an author reaching for a membership test.
// - Case folding and trimming (`ascii_downcase`, `LOWER`, `TRIM`), which
//   loosen an equality without making it partial.
// - The validators that test the shape of one value (`isEmail`, `isUUID`,
//   `isWhitelisted` and the rest) rather than match it against another.
const PARTIAL_MATCH_BUILTINS: ReadonlyMap<string, string> = new Map([
  ['contains', 'matches part of a text'],
  ['inside', 'matches part of a text, like `contains`'],
  ['index', 'finds part of a text'],
  ['rindex', 'finds part of a text'],
  ['indices', 'finds part of a text'],
  ['FIND', 'finds part of a text'],
  ['SEARCH', 'finds part of a text or a wildcard pattern'],
  ['isIn', 'finds part of a text when given text instead of a list'],
  ['test', 'matches a pattern anywhere in a text'],
  ['match', 'matches a pattern anywhere in a text'],
  ['capture', 'matches a pattern anywhere in a text'],
  ['scan', 'matches a pattern anywhere in a text'],
  ['matches', 'matches a pattern anywhere in a text'],
  ['like', 'matches a wildcard pattern'],
  ['bsearch', 'gives a position even for a value that is not there'],
  ['MATCH', 'can match a nearby value or a wildcard pattern'],
  ['LOOKUP', 'can match a nearby value'],
  ['LOOKUP_BY', 'can match a nearby value'],
  ['VLOOKUP', 'can match a nearby value'],
  ['VLOOKUP_BY', 'can match a nearby value'],
  ['HLOOKUP', 'can match a nearby value'],
  ['XLOOKUP', 'can match a nearby value or a wildcard pattern'],
]);

// Admitted only when anchored at a fixed string; see above.
const ANCHORED_BUILTINS = new Set([
  'startswith',
  'endswith',
  'ltrimstr',
  'rtrimstr',
  'trimstr',
]);

// The partial-match builtins a predicate calls, each named once in the order
// it first appears, with what makes it partial.
function partialMatchCalls(
  bxl: BxlPolicyParser,
  body: unknown,
): Map<string, string> {
  let calls = new Map<string, string>();
  bxl.visitBxlAst(body, (node) => {
    let { type, name, args } = node as {
      type?: unknown;
      name?: unknown;
      args?: unknown;
    };
    if (type !== 'call' || typeof name !== 'string' || calls.has(name)) {
      return;
    }
    let reason = PARTIAL_MATCH_BUILTINS.get(name);
    if (reason) {
      calls.set(name, reason);
    } else if (name.startsWith('_')) {
      calls.set(
        name,
        'is an internal helper that the partial-match functions are built on',
      );
    } else if (
      ANCHORED_BUILTINS.has(name) &&
      !(
        Array.isArray(args) &&
        args.length === 1 &&
        fixedText(args[0]) !== undefined
      )
    ) {
      calls.set(name, 'is given a prefix or suffix that is not fixed text');
    }
  });
  return calls;
}

type PredicateProblem = {
  code: 'invalid-predicate' | 'partial-match';
  problem: string;
};

async function compilePredicate(source: string): Promise<
  | {
      canonical: string;
      body: unknown;
      readsActor: boolean;
      namesAnonymous: boolean;
    }
  | PredicateProblem
> {
  let bxl = await loadBxl();
  let program;
  try {
    program = bxl.parseBxlAst(source, { profile: 'policy' });
  } catch (e: unknown) {
    return {
      code: 'invalid-predicate',
      problem: `\`where\` has a syntax error: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  let refusals = profileRefusals(program.profileIssues, PREDICATE_CALLS);
  // A `where` with nothing in it parses to a program with no body, which the
  // profile has nothing to refuse. It is not a grant with no condition: that
  // is written by leaving `where` out, and an empty one is what an editor
  // leaves behind when the predicate is cleared. Read as unconditional, it
  // would widen access on a slip.
  if (program.body == null) {
    return {
      code: 'invalid-predicate',
      problem:
        '`where` is empty.\n\nFor a grant with no condition, leave `where` out.',
    };
  }
  if (refusals.length > 0) {
    return {
      code: 'invalid-predicate',
      problem: `\`where\` uses something a policy condition can't use:\n${refusals
        .map((issue) => `- ${issue.code}: ${issue.message}`)
        .join('\n')}`,
    };
  }
  let partial = partialMatchCalls(bxl, program.body);
  if (partial.size > 0) {
    let calls = [...partial]
      .map(([name, reason]) => `- \`${name}\` ${reason}`)
      .join('\n');
    return {
      code: 'partial-match',
      problem: `\`where\` matches only part of a value, so it could let in someone the grant doesn't mean to:\n${calls}\n\nInstead:\n- to check whether a list includes the caller, use \`.list | any(. == actor())\`\n- to compare text, use \`==\`, or \`startswith\` or \`endswith\` with a fixed prefix or suffix`,
    };
  }
  return {
    canonical: program.canonicalSource,
    body: program.body,
    readsActor: callsActor(bxl, program.body),
    namesAnonymous: namesAnonymous(bxl, program.body),
  };
}

// Whether a predicate calls `actor()` anywhere in it.
function callsActor(bxl: BxlPolicyParser, body: unknown): boolean {
  let found = false;
  bxl.visitBxlAst(body, (node) => {
    let { type, name } = node as { type?: unknown; name?: unknown };
    if (type === 'call' && name === 'actor') {
      found = true;
    }
  });
  return found;
}

// BXL, and the shape of what this module asks of it.
//
// Stated here rather than imported, and loaded through a specifier TypeScript
// cannot follow, for the reason `transforms.ts` gives: this module is reached
// from `runtime-common/realm`, and reaching for `@cardstack/bxl` statically
// would pull its sources into the typecheck program of every package that
// reaches the realm. `bxl-mirror-check.ts` holds this shape against the real
// one.
export interface BxlPolicyParser {
  parseBxlAst(
    source: string,
    options: { profile: 'policy' },
  ): {
    body: unknown;
    canonicalSource: string;
    profileIssues: {
      code: string;
      severity: 'error' | 'warning';
      message: string;
    }[];
  };
  validateBxlAst(
    node: unknown,
    options: { profile: 'predicate' },
  ): {
    code: string;
    severity: 'error' | 'warning';
    message: string;
  }[];
  visitBxlAst(node: unknown, visitor: (node: unknown) => void): void;
}

let bxl: Promise<BxlPolicyParser> | undefined;

function loadBxl(): Promise<BxlPolicyParser> {
  // The cast is what keeps the specifier opaque to TypeScript; see above.
  bxl ??= import('@cardstack/bxl' as string).then(
    (module) => module as BxlPolicyParser,
  );
  return bxl;
}

const log = logger('realm:policy');
