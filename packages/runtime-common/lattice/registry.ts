// A realm's rules. This is the one place that knows where rule declarations
// live: on the definitions of the card types the realm's index holds
// instances of. Everything after it works from the lowered rules.

import type { DBAdapter, TypeCoercion } from '../db.ts';
import type { Definition } from '../definitions.ts';
import { param, query } from '../expression.ts';
import { ensureTrailingSlash } from '../paths.ts';
import {
  declaresDerivedFields,
  derivedFieldsOf,
  lowerRealmRules,
  resolveRuleType,
  ruleTypeRef,
} from './rules.ts';
import type {
  LoweredRealmRules,
  LowerOptions,
  RuleType,
  UnresolvedType,
} from './rules.ts';

const coerce: TypeCoercion = Object.freeze({ types: 'JSON' });

export interface LoadRealmRulesArgs {
  realmURL: string;
  dbAdapter: DBAdapter;
  // The definition of a card type, through the realm's definition lookup,
  // which answers from its cache and fills it when asked, rendering the
  // module if it must. Undefined, or a rejection, when the type cannot be
  // found.
  lookupDefinition: (ref: {
    module: string;
    name: string;
  }) => Promise<Definition | undefined>;
  // The checks a rule's transform is lowered with, asked for at each
  // lowering because what runs transforms can be given after this is built.
  options?: LowerOptions | (() => LowerOptions | undefined);
  // Types to look at beside the ones the index lists: a write has named
  // them and their rows are not indexed yet.
  extraTypes?: Iterable<string>;
}

// The card types the realm's index holds live instances of, each with every
// type above it, as the rows list them. The index is where a type durably
// shows up: the definition cache is filled lazily, by whichever process asks
// first, and can be empty or behind while the index is complete.
export async function indexedTypes(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<string[]> {
  let rows = (await query(
    dbAdapter,
    [
      `SELECT DISTINCT types FROM boxel_index WHERE realm_url =`,
      param(ensureTrailingSlash(realmURL)),
      `AND type = 'instance' AND is_deleted IS NOT TRUE AND types IS NOT NULL`,
    ],
    coerce,
  )) as { types: string[] | null }[];
  return [...new Set(rows.flatMap((row) => row.types ?? []))].sort();
}

// The owner types the realm's kept values name. A watch row is written only
// for a rule that was lowered, so each of these types declared rules when it
// was last looked up, whatever a lookup says now and whatever the index
// lists.
export async function watchedOwnerTypes(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<string[]> {
  if (dbAdapter.kind !== 'pg') {
    return [];
  }
  let rows = (await query(dbAdapter, [
    `SELECT DISTINCT rule_id FROM lattice_watches WHERE realm_url =`,
    param(ensureTrailingSlash(realmURL)),
  ])) as { rule_id: string }[];
  // A rule's id is its owner type, a dot, and the field it fills.
  return [
    ...new Set(
      rows.map((row) => row.rule_id.slice(0, row.rule_id.lastIndexOf('.'))),
    ),
  ].sort();
}

// Every type with instances in the realm that declares rules, and every type
// one of those rules queries, lowered together.
//
// Each indexed type's definition is asked for, and so is each type the kept
// values name. One that cannot be had, because the lookup failed or answered
// with nothing for it, is left out and listed in `unresolved`. That is not
// the same as a type with no rules: its rules are not known. The others' are
// not held up by it, and the result says it is `degraded` when the missing
// type is one of this realm's, one the kept values name, or one a rule
// queries.
export async function loadRealmRules({
  realmURL,
  dbAdapter,
  lookupDefinition,
  options,
  extraTypes,
}: LoadRealmRulesArgs): Promise<LoweredRealmRules> {
  let realm = ensureTrailingSlash(realmURL);
  let unresolved: UnresolvedType[] = [];
  let realmOf = (key: string) =>
    // A type outside the realm is named by its own module, so the kernel
    // sees a different realm and refuses the rule until rules across realms
    // are built.
    key.startsWith(realm) ? realm : ruleTypeRef(key).module;
  let definitionOf = async (key: string) => {
    try {
      let definition = await lookupDefinition(ruleTypeRef(key));
      if (!definition) {
        unresolved.push({ type: key, message: 'no definition was found' });
      }
      return definition;
    } catch (error) {
      unresolved.push({
        type: key,
        message: String((error as Error)?.message ?? error),
      });
      return undefined;
    }
  };

  let watched = await watchedOwnerTypes(dbAdapter, realm);
  let indexed = [
    ...new Set([
      ...(await indexedTypes(dbAdapter, realm)),
      ...(extraTypes ?? []),
      ...watched,
    ]),
  ].sort();
  let types = new Map<string, RuleType>();
  await Promise.all(
    indexed.map(async (key) => {
      let definition = await definitionOf(key);
      if (definition && declaresDerivedFields(definition)) {
        types.set(key, { definition, realm: realmOf(key) });
      }
    }),
  );
  // In the order the index lists them, whatever order the lookups answered.
  types = new Map([...types].sort(([a], [b]) => a.localeCompare(b)));

  // The types the rules query. Only one step out: a queried type's own rules
  // matter only if it declares some, and then it is already in the map.
  let wanted = new Set<string>();
  for (let [key, { definition }] of types) {
    for (let derived of derivedFieldsOf(definition)) {
      let type = (derived as any)?.query?.type;
      let resolved =
        type === undefined
          ? undefined
          : resolveRuleType(type, ruleTypeRef(key).module);
      if (resolved && !types.has(resolved)) {
        wanted.add(resolved);
      }
    }
  }
  await Promise.all(
    [...wanted].sort().map(async (key) => {
      let definition = await definitionOf(key);
      if (definition) {
        types.set(key, { definition, realm: realmOf(key) });
      }
    }),
  );
  let seen = new Set<string>();
  unresolved = unresolved
    .filter((u) => !seen.has(u.type) && !!seen.add(u.type))
    .sort((a, b) => a.type.localeCompare(b.type));
  let lowerOptions = typeof options === 'function' ? options() : options;
  let named = new Set([...watched, ...wanted]);
  return {
    ...lowerRealmRules(types, lowerOptions),
    unresolved,
    types: indexed,
    degraded: unresolved.some(
      (u) => u.type.startsWith(realm) || named.has(u.type),
    ),
  };
}

function signatureOf(found: LoweredRealmRules): string {
  return [
    ...[...found.rules.values()].map((r) => `${r.id} ${r.fingerprint}`),
    ...found.refused.map((r) => `refused ${r.id} ${r.code}`),
  ]
    .sort()
    .join('\n');
}

// A realm's lowered rules, kept until something says they may have changed.
//
// They are derived again when the definitions' generation moves, when a
// module of the realm changed (`touch('modules')`), and when the set of
// indexed types is found to differ (`touch('types')` asks for that check; a
// write naming a type not seen before asks too). Between those the result is
// kept, so a write costs no statement and no lookup here.
//
// A look that could not learn a type it needed is degraded (see
// `loadRealmRules`). The type may only be late, its module still being
// rendered, or the lookup may be holding a failed render of it. Either way
// the rules it declared are not gone:
//
// - a rule known before, whose owner type or queried type is the missing
//   one, stays in the result, and so does a refusal known before;
// - the look is taken again, further apart each time up to every 30 seconds,
//   for as long as it stays degraded. Before each one the lookup is asked to
//   drop what it holds for the missing types' modules, so they are rendered
//   again and not answered from a kept failure;
// - `onRetry` is told when a later look finds the rules changed, and
//   `onRecovered` when one is no longer degraded. A process that started
//   degraded had no rules for the missing type, so writes made meanwhile
//   were not matched against them: the realm reconciles every watch then.
export interface RuleRegistryArgs extends LoadRealmRulesArgs {
  // The generation of the definitions, when the lookup keeps one.
  generation: () => number | undefined;
  onRetry?: () => void;
  onRecovered?: () => void;
  // Drops what the definition lookup holds for a module.
  invalidate?: (module: string) => Promise<unknown>;
  logError?: (message: string, error: unknown) => void;
}

const FIRST_RETRY_MS = 500;
const LONGEST_RETRY_MS = 30_000;

export class RuleRegistry {
  #args: RuleRegistryArgs;
  #retries = 0;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #held:
    | {
        generation: number | undefined;
        types: string;
        rules: Promise<LoweredRealmRules>;
      }
    | undefined;
  #check: 'types' | 'modules' | undefined;
  #stopped = false;
  // The last result handed out, for what a degraded look carries forward.
  #last: LoweredRealmRules | undefined;
  #degraded = false;
  // Types writes have named that the index did not list when last read.
  #extra = new Set<string>();

  constructor(args: RuleRegistryArgs) {
    this.#args = args;
  }

  // Stops a retry that is waiting. For a realm that is shutting down.
  stop(): void {
    clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#stopped = true;
  }

  // Puts back what was known before for the types this look could not learn,
  // and the last good version of each rule an edit made refused.
  #carry(found: LoweredRealmRules): void {
    let before = this.#last;
    if (!before) {
      return;
    }
    if (found.degraded) {
      this.#carryMissing(found, before);
    }
    // An edit that is refused keeps the rule that was running: its fields
    // go on being refreshed as before, and the refusal is listed beside it so
    // the reason shows. The fields of a rule that was never good have no
    // such rule and keep the values they hold. A process that starts with
    // the edit already refused has no earlier rule to keep.
    for (let refusal of found.refused) {
      let kept = before.rules.get(refusal.id);
      if (kept && !found.rules.has(refusal.id)) {
        found.rules.set(refusal.id, kept);
      }
    }
  }

  // For a degraded look: the rules and refusals known before for the types
  // it could not learn.
  #carryMissing(found: LoweredRealmRules, before: LoweredRealmRules): void {
    let missing = new Set((found.unresolved ?? []).map((u) => u.type));
    for (let [id, rule] of before.rules) {
      if (
        !found.rules.has(id) &&
        (missing.has(rule.ownerType) ||
          (rule.queriedType !== undefined && missing.has(rule.queriedType)))
      ) {
        found.rules.set(id, rule);
        // Lowered now, it could only be refused for the missing type.
        found.refused = found.refused.filter((r) => r.id !== id);
      }
    }
    for (let refused of before.refused) {
      if (found.rules.has(refused.id)) {
        continue;
      }
      let now = found.refused.findIndex((r) => r.id === refused.id);
      if (now < 0) {
        if (missing.has(refused.ownerType)) {
          found.refused.push(refused);
        }
      } else if (found.refused[now].code === 'unknown-type') {
        // Refused now only because the type it queries is the missing one.
        // The reason known before is the one that still holds.
        found.refused[now] = refused;
      }
    }
    found.refused.sort((a, b) => a.id.localeCompare(b.id));
  }

  // After a degraded look: looks again later, and says so when that look
  // finds different rules.
  #retryLater(found: LoweredRealmRules): void {
    let realm = ensureTrailingSlash(this.#args.realmURL);
    if (!found.degraded) {
      this.#retries = 0;
      return;
    }
    if (this.#retry !== undefined || this.#stopped) {
      return;
    }
    let signature = signatureOf(found);
    let modules = [
      ...new Set(
        (found.unresolved ?? [])
          .filter((u) => u.type.startsWith(realm))
          .map((u) => ruleTypeRef(u.type).module),
      ),
    ];
    let look = async () => {
      for (let module of modules) {
        await this.#args.invalidate?.(module);
      }
      this.touch('modules');
      return await this.rules();
    };
    this.#retry = setTimeout(
      () => {
        this.#retry = undefined;
        look().then(
          (again) => {
            if (signatureOf(again) !== signature) {
              this.#args.onRetry?.();
            }
          },
          (error: unknown) => {
            this.#args.logError?.(
              `Lattice could not read the rules of ${realm} again`,
              error,
            );
            // A look that failed outright scheduled nothing, and this does
            // not stop until one succeeds.
            this.#retryLater(found);
          },
        );
      },
      Math.min(FIRST_RETRY_MS * 2 ** this.#retries++, LONGEST_RETRY_MS),
    );
    this.#retry.unref?.();
  }

  // Says what the next read has to look at: whether the set of indexed types
  // moved, or, for a changed module, everything.
  touch(what: 'types' | 'modules'): void {
    if (this.#check !== 'modules') {
      this.#check = what;
    }
  }

  // Takes note of the types of cards being written. One that is new to the
  // realm may declare rules, and its row may not be indexed yet.
  saw(types: Iterable<string | undefined>): void {
    let known = this.#held?.types.split('\n') ?? [];
    for (let type of types) {
      if (type !== undefined && !known.includes(type)) {
        this.#extra.add(type);
        this.touch('types');
      }
    }
  }

  async rules(): Promise<LoweredRealmRules> {
    let generation = this.#args.generation();
    let held = this.#held;
    let check = this.#check;
    this.#check = undefined;
    if (held && check === undefined && held.generation === generation) {
      return await held.rules;
    }
    let { realmURL, dbAdapter } = this.#args;
    if (held && check === 'types' && held.generation === generation) {
      let now = [
        ...new Set([
          ...(await indexedTypes(dbAdapter, realmURL)),
          ...this.#extra,
        ]),
      ].sort();
      if (now.join('\n') === held.types) {
        return await held.rules;
      }
    }
    let rules = loadRealmRules({ ...this.#args, extraTypes: this.#extra });
    let holding = { generation, types: '', rules };
    this.#held = holding;
    try {
      let loaded = await rules;
      holding.types = (loaded.types ?? []).join('\n');
      if (this.#held !== holding) {
        // A later look began while this one was reading. Its result is the
        // one that is kept and acted on.
        return loaded;
      }
      this.#carry(loaded);
      this.#last = loaded;
      let recovered = this.#degraded && !loaded.degraded;
      this.#degraded = loaded.degraded === true;
      this.#retryLater(loaded);
      if (recovered) {
        this.#args.onRecovered?.();
      }
      return loaded;
    } catch (error) {
      if (this.#held === holding) {
        this.#held = undefined;
      }
      throw error;
    }
  }
}
