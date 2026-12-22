import type { CodeRef } from '../code-ref.ts';
import {
  parsePathPrefix,
  pathPrefixContains,
  pathPrefixMatches,
  pathSpecifierMatches,
  type PathKind,
  type PathPrefix,
  type PathSpecifier,
} from '../path-specifier.ts';
import { ANONYMOUS_ACTOR } from './anonymous-actor.ts';
import type { AnonymousRequest } from './anonymous-request.ts';
import {
  isBaseOperation,
  localPathFor,
  pathsFor,
  type OperationCore,
} from './dispatch.ts';
import {
  actingUserResolver,
  authorizationCardIds,
  fileDefKeyFor,
  isRealmPathRef,
  matchingGrants,
  moduleChainAsGated,
  nonGrantableInChain,
  reachesPolicyCard,
  realmPathTypeKeys,
  settleForSearch,
  storedCardChain,
  type MatchedGrant,
} from './gate.ts';
import {
  opensToAnonymous,
  predicateReach,
  type CompiledRealmPolicy,
} from './policy.ts';
import type { LocalPath } from '../paths.ts';
import {
  isDefinitionFreeBaseOperation,
  isRealmPathOperation,
  isWrite,
  unresolvableAsUndefined,
  type OperationDefinition,
} from './types.ts';

// ============================================================================
// Which paths a caller is granted for an operation on a type (spec D8, D9,
// D13).
//
// The gate judges one target at a time. An operation that reads many paths at
// once, such as a history read, needs the answer for every path at once, so it
// can pass it on as one query's filters: `git log` path filters, or a prefix
// test in SQL. This answers that question from the same policy rules and
// grants the gate matches: the rules whose type is the type asked about or one
// it descends from, and their grants that name the operation. Each grant
// covers the paths under both its rule's path specifier and its own, and the
// answer is the union of what every admitting grant covers.
//
// A grant whose `where` reads the target is left out, since there is no single
// target to read. One whose `where` reads only `actor()`, `realmConfig()` or
// `policy()` is settled once, for the caller, as a search settles it. So the
// answer is what the policy grants the caller whatever the target, and the
// gate's answer for one target stays the final one: a grant left out here can
// still admit some targets.
//
// It fails closed, as the gate does. A realm with no policy, a policy that
// won't load or didn't compile, an operation no policy may grant, and a type
// the realm can't resolve all answer no paths. A predicate that throws leaves
// its grant out, and is logged as the gate logs it.
//
// "No paths" is its own answer, never an empty list: an empty path specifier
// means no path limit.
//
// This answers only what the policy grants. A caller the realm's permissions
// already allow the operation isn't judged by the policy, and a caller of this
// asks it only for one they don't.
// ============================================================================

export type GrantedPaths =
  // No grant admits the caller anywhere.
  | { kind: 'none' }
  // Some grant with no path limit, in a rule with none, admits the caller.
  | { kind: 'every'; outOfReach: readonly string[] }
  // The caller is admitted under these prefixes. Never empty, and no prefix
  // contains another, so a consumer can pass them on as they are.
  | {
      kind: 'prefixes';
      prefixes: readonly PathPrefix[];
      outOfReach: readonly string[];
    };

const NONE: GrantedPaths = Object.freeze({ kind: 'none' as const });

// The prefix `/`, which covers every path in the realm, its root included.
const REALM_ROOT = (() => {
  let parsed = parsePathPrefix('/');
  if (!parsed.ok) {
    throw new Error('`/` is a valid path prefix');
  }
  return parsed.prefix;
})();

// What a caller of `grantedPaths` asks: an operation on a type, for a caller
// named by their user id, or `ANONYMOUS_ACTOR` for one who isn't signed in.
// For such a caller, `anonymousRequest` is the admission their request
// passed, which names the grants their address may be admitted through.
// Without it, every grant that opens anything to such callers may admit them.
export interface GrantedPathsQuestion {
  operation: string;
  type: CodeRef;
  actor: string;
  anonymousRequest?: AnonymousRequest;
}

export async function grantedPaths(
  core: OperationCore,
  { operation, type, actor, anonymousRequest }: GrantedPathsQuestion,
): Promise<GrantedPaths> {
  if (!core.policy) {
    return NONE;
  }
  let policy: CompiledRealmPolicy | undefined;
  try {
    policy = await core.policy.compiledPolicy();
  } catch {
    return NONE;
  }
  if (!policy || policy.uncompilable) {
    return NONE;
  }
  let resolved = core.resolveCodeRef(type, new URL(core.realmURL));
  let entry = resolved
    ? await unresolvableAsUndefined(() =>
        core.definitionLookup.lookupDefinitionEntry(resolved),
      )
    : undefined;
  let chain = entry?.types;
  if (!chain) {
    return NONE;
  }
  // A module type is matched on its code types alone, as the gate matches a
  // module's bytes, so a rule on `FileDef` grants no module here either.
  let types = await moduleChainAsGated(core, chain, new URL(core.realmURL));
  if (!types) {
    return NONE;
  }
  // `RealmPath` is no card, so it records no adoption chain, and a history
  // operation is matched on the keys the gate matches it on.
  if (
    isRealmPathOperation(operation) &&
    types.length === 0 &&
    resolved &&
    (await isRealmPathRef(core.policy, resolved))
  ) {
    types = await realmPathTypeKeys(core.policy);
  }
  // What `operation` resolves to on the type: its own declaration, or the
  // built-in behavior of that name. A name that is neither resolves to
  // nothing, and nothing grants it.
  let declared = ownDeclaration(entry?.definition?.operations, operation);
  // Declared, but it couldn't be lowered, so invoking it fails whatever the
  // policy says.
  if (declared?.invalid) {
    return NONE;
  }
  let definition: OperationDefinition | undefined =
    declared ??
    (isBaseOperation(operation)
      ? { base: operation, deterministic: true }
      : undefined);
  if (!definition) {
    return NONE;
  }
  // Granted nowhere, as the gate refuses them before matching any rule.
  if (
    definition.nonGrantable ||
    definition.base === 'explain' ||
    definition.base === 'validate'
  ) {
    return NONE;
  }
  // The gate grants a file only the read of its stored bytes and the update
  // that replaces them, so any other operation on a file type is granted
  // nowhere.
  let fileType = await isFileType(core, chain);
  if (
    fileType &&
    definition.base !== 'readSource' &&
    definition.base !== 'update'
  ) {
    return NONE;
  }
  let anonymous = actor === ANONYMOUS_ACTOR;
  // An operation that reads `actor()` has no actor to read for a caller who
  // isn't signed in, so the realm refuses it to them whatever a grant says.
  if (anonymous && definition.readsActor) {
    return NONE;
  }
  let matched = await matchingGrants(policy, types, operation, core.policy);
  // A caller who isn't signed in is admitted only by a grant whose `where`
  // names them, and, as the gate admits them, only by one whose blocklist lets
  // their address in. A grant whose rate limit they have used up stays, as
  // the gate keeps it eligible.
  if (anonymous) {
    matched = matched.filter(
      ({ grant }) =>
        opensToAnonymous(grant) && (anonymousRequest?.admits(grant) ?? true),
    );
    // Such a caller's write is made as the user its grant names, so a grant
    // whose acting user doesn't resolve to one who may write the realm admits
    // nothing. One whose acting user reads the target is left out, as a
    // `where` that reads it is.
    if (isWrite(definition.base)) {
      matched = await withResolvedActingUsers(core, matched);
    }
  }
  // A file's update changes no card for a `where` to read, so the gate admits
  // one only through a grant with no `where`.
  if (fileType && isWrite(definition.base)) {
    matched = matched.filter(({ grant }) => !grant.where);
  }
  let covered: (readonly PathPrefix[] | 'every')[] = [];
  for (let candidate of matched) {
    let paths = coveredBy(candidate);
    if (paths !== 'every' && paths.length === 0) {
      // Its paths share none with its rule's, so it admits nothing.
      continue;
    }
    if (!(await admitsWhateverTheTarget(core, candidate, actor, operation))) {
      continue;
    }
    covered.push(paths);
  }
  if (covered.length === 0) {
    return NONE;
  }
  // As the gate refuses them, once some grant would admit the caller, so a
  // question nothing grants pays no definition reads.
  if (
    !isDefinitionFreeBaseOperation(operation) &&
    (await nonGrantableInChain(
      core,
      types,
      operation,
      entry?.definition ? 1 : 0,
    ))
  ) {
    return NONE;
  }
  if (await reachesPolicyCard(core, core.policy, types, definition)) {
    return NONE;
  }
  let outOfReach = await outOfReachPaths(core);
  if (covered.includes('every')) {
    return { kind: 'every', outOfReach };
  }
  return {
    kind: 'prefixes',
    prefixes: outermost((covered as (readonly PathPrefix[])[]).flat()),
    outOfReach,
  };
}

// Whether `answer` admits the file or directory at `path`, which is read as
// `pathSpecifierMatches` reads it: under one of its prefixes, and none of the
// paths no grant reaches. Those are the realm's config card, every policy card
// stored in the realm, and every path the realm ignores, which a grant on `/`
// doesn't reach either. A card is told for a policy card by the type its
// stored document names, and one whose type can't be read is refused, since
// it might be one. A path holding nothing, such as a deleted file a history
// read names, has no stored type to refuse it by.
//
// It checks paths, not types: it answers for an operation on a path, such as
// a history read under `RealmPath`. A consumer acting on the cards at the
// paths judges each card's type through the gate. A consumer that passed the
// prefixes on to narrow a query checks each path the query returns with this.
export async function grantedPathsAdmit(
  core: OperationCore,
  answer: GrantedPaths,
  path: string,
  kind: PathKind,
): Promise<boolean> {
  if (answer.kind === 'none') {
    return false;
  }
  if (
    answer.kind === 'prefixes' &&
    !pathSpecifierMatches({ prefixes: answer.prefixes }, path, kind)
  ) {
    return false;
  }
  // Read as the shared matcher reads a path, which takes the realm's root as
  // a directory and refuses a `.`, `..` or empty segment, so no other
  // spelling of a path out of reach gets past the comparisons below.
  if (!pathPrefixMatches(REALM_ROOT, path, kind)) {
    return false;
  }
  // The path the matcher read: it ignores a leading and a trailing `/`.
  let local = path.replace(/^\/+/, '').replace(/\/$/, '');
  if (kind === 'file' && answer.outOfReach.includes(local)) {
    return false;
  }
  if (await core.isIgnored(pathsFor(core).fileURL(local))) {
    return false;
  }
  if (kind === 'file' && local.endsWith('.json')) {
    let chain = await storedCardChain(core, local as LocalPath);
    if (
      chain !== 'not-a-card' &&
      (!chain || core.policy?.isPolicyCard(chain))
    ) {
      return false;
    }
  }
  return true;
}

// Whether `types`, a type's adoption chain, is a file type's: one that
// descends from `FileDef`.
async function isFileType(
  core: OperationCore,
  types: readonly string[],
): Promise<boolean> {
  let fileDefKey = await fileDefKeyFor(core, new URL(core.realmURL));
  return fileDefKey !== undefined && types.includes(fileDefKey);
}

// The grants among `matched` whose acting user resolves, now, to one who may
// write the realm.
async function withResolvedActingUsers(
  core: OperationCore,
  matched: MatchedGrant[],
): Promise<MatchedGrant[]> {
  let resolve = actingUserResolver(core);
  let kept = await Promise.all(
    matched.map(async ({ grant }) =>
      grant.anonymous?.actingUser?.readsInstance
        ? false
        : 'user' in (await resolve(grant, undefined)),
    ),
  );
  return matched.filter((_candidate, index) => kept[index]);
}

// The prefixes a grant covers: those under both its rule's paths and its own.
// Two prefixes share paths only where one contains the other, and then they
// share exactly the inner one. `'every'` for a grant with no path limit in a
// rule with none, and an empty list for one whose paths share none with its
// rule's.
function coveredBy({
  policyRule,
  grant,
}: MatchedGrant): readonly PathPrefix[] | 'every' {
  let rule = limitOf(policyRule.paths);
  let own = limitOf(grant.paths);
  if (!rule) {
    return own ?? 'every';
  }
  if (!own) {
    return rule;
  }
  let inner: PathPrefix[] = [];
  for (let a of rule) {
    for (let b of own) {
      if (pathPrefixContains(a, b)) {
        inner.push(b);
      } else if (pathPrefixContains(b, a)) {
        inner.push(a);
      }
    }
  }
  return inner;
}

function limitOf(
  paths: PathSpecifier | undefined,
): readonly PathPrefix[] | undefined {
  return paths && paths.prefixes.length > 0 ? paths.prefixes : undefined;
}

// `prefixes` less every one another of them contains, each once, in the order
// they first appear.
function outermost(prefixes: readonly PathPrefix[]): PathPrefix[] {
  let kept: PathPrefix[] = [];
  for (let prefix of prefixes) {
    if (kept.some((other) => pathPrefixContains(other, prefix))) {
      continue;
    }
    kept = kept.filter((other) => !pathPrefixContains(prefix, other));
    kept.push(prefix);
  }
  return kept;
}

// Whether a grant admits the caller whatever the target: it has no `where`,
// or its `where` reads nothing of the target and holds for the caller. A
// `where` this process didn't compile is read as one that reads the target.
async function admitsWhateverTheTarget(
  core: OperationCore,
  matched: MatchedGrant,
  actor: string,
  operation: string,
): Promise<boolean> {
  let { where } = matched.grant;
  if (!where) {
    return true;
  }
  if (where.snapshot || !predicateReach(where)?.cardIndependent) {
    return false;
  }
  return (
    (await settleForSearch(
      core,
      matched,
      actor,
      `the paths granted for ${operation} on ${matched.policyRule.targetType.name}`,
    )) === 'holds'
  );
}

// The stored files of the cards that hold the realm's authorization, as
// realm-relative paths: its config card, and the card its policy key names
// when that card is stored in this realm.
async function outOfReachPaths(core: OperationCore): Promise<string[]> {
  let paths: string[] = [];
  for (let id of await authorizationCardIds(core)) {
    try {
      paths.push(localPathFor(core, new URL(`${id}.json`)));
    } catch {
      // Not this realm's to name.
    }
  }
  return paths;
}

// The operation a type declares under `name` itself, as opposed to a built-in
// behavior of that name nothing declared.
function ownDeclaration(
  operations: Record<string, OperationDefinition> | undefined,
  name: string,
): OperationDefinition | undefined {
  return operations && Object.prototype.hasOwnProperty.call(operations, name)
    ? operations[name]
    : undefined;
}
