// A realm's rules. This is the one place that knows where rule declarations
// live: on the definitions of the card types the realm's index holds
// instances of. Everything after it works from the lowered rules.

import type { DBAdapter, TypeCoercion } from '../db.ts';
import type { Definition } from '../definitions.ts';
import { param, query } from '../expression.ts';
import { ensureTrailingSlash } from '../paths.ts';
import { lowerRealmRules, resolveRuleType, ruleTypeRef } from './rules.ts';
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

// Every type with instances in the realm that declares rules, and every type
// one of those rules queries, lowered together.
//
// Each indexed type's definition is asked for. One that cannot be had is left
// out and listed in `unresolved`: its rules are not known, and the others'
// are not held up by it.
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

  let indexed = [
    ...new Set([
      ...(await indexedTypes(dbAdapter, realm)),
      ...(extraTypes ?? []),
    ]),
  ].sort();
  let types = new Map<string, RuleType>();
  await Promise.all(
    indexed.map(async (key) => {
      let definition = await definitionOf(key);
      if (definition?.latticeRules !== undefined) {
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
    let declared = definition.latticeRules;
    if (typeof declared !== 'object') {
      continue;
    }
    for (let raw of Object.values(declared)) {
      let type = (raw as any)?.query?.type;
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
  return {
    ...lowerRealmRules(types, lowerOptions),
    unresolved,
    types: indexed,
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
// A type of this realm whose definition could not be had may only be late:
// the module is still being rendered, or the lookup timed out. So the look is
// taken again a few times, further apart each time, and `onRetry` is told
// when one of those finds the rules changed.
export interface RuleRegistryArgs extends LoadRealmRulesArgs {
  // The generation of the definitions, when the lookup keeps one.
  generation: () => number | undefined;
  onRetry?: () => void;
  logError?: (message: string, error: unknown) => void;
}

const RETRY_MS = [500, 1000, 2000, 4000, 8000];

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
  // Types writes have named that the index did not list when last read.
  #extra = new Set<string>();

  constructor(args: RuleRegistryArgs) {
    this.#args = args;
  }

  // Stops a retry that is waiting. For a realm that is shutting down.
  stop(): void {
    clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#retries = RETRY_MS.length;
  }

  // After a look that left a type of this realm unresolved: looks again
  // later, and says so when that look finds different rules.
  #retryLater(found: LoweredRealmRules): void {
    let realm = ensureTrailingSlash(this.#args.realmURL);
    let late = (found.unresolved ?? []).some((u) => u.type.startsWith(realm));
    if (!late) {
      this.#retries = 0;
      return;
    }
    if (this.#retry !== undefined || this.#retries >= RETRY_MS.length) {
      return;
    }
    let signature = signatureOf(found);
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      this.touch('modules');
      this.rules().then(
        (again) => {
          if (signatureOf(again) !== signature) {
            this.#args.onRetry?.();
          }
        },
        (error: unknown) =>
          this.#args.logError?.(
            `Lattice could not read the rules of ${realm} again`,
            error,
          ),
      );
    }, RETRY_MS[this.#retries++]);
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
      this.#retryLater(loaded);
      return loaded;
    } catch (error) {
      if (this.#held === holding) {
        this.#held = undefined;
      }
      throw error;
    }
  }
}
