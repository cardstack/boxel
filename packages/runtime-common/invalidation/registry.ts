// A realm's rules. This is the one place that knows where rule declarations
// live: on the definitions of the card types the realm's index holds
// instances of. Everything after it works from the lowered rules.

import type { DBAdapter, TypeCoercion } from '../db.ts';
import type { Definition } from '../definitions.ts';
import { param, query } from '../expression.ts';
import { ensureTrailingSlash } from '../paths.ts';
import { pause, pausing } from './jitter.ts';
import { LIVE_QUERY_PATH } from './live-queries.ts';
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
  DerivedFieldRule,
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
  // A live query's stand-in record is no card type to look up.
  let realm = ensureTrailingSlash(realmURL);
  let rows = (await query(dbAdapter, [
    `SELECT DISTINCT rule_id FROM invalidation_watches WHERE realm_url =`,
    param(realm),
    `AND owner_url NOT LIKE`,
    param(`${realm}${LIVE_QUERY_PATH}%`),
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
// not held up by it, and the result says it is `degraded` whenever any type
// is missing, so the registry looks again until it is found. A type from
// another realm counts too: a card here may be of a type declared elsewhere,
// and its derived fields are this realm's to fill. A lookup made while that
// module was being re-indexed would otherwise stay missing until the realm
// changed.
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
  return {
    ...lowerRealmRules(types, lowerOptions),
    unresolved,
    types: indexed,
    degraded: unresolved.length > 0,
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

// One look at a realm's rules, shared by every caller that comes while it
// runs: the generation of the definitions it read, the types it found, and
// its result.
interface HeldLook {
  generation: number | undefined;
  types: string;
  rules: Promise<LoweredRealmRules>;
}

const FIRST_RETRY_MS = 500;
const LONGEST_RETRY_MS = 30_000;

export class RuleRegistry {
  #args: RuleRegistryArgs;
  #retries = 0;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #held: HeldLook | undefined;
  #check: 'types' | 'modules' | undefined;
  #stopped = false;
  // The last result handed out, for what a degraded look carries forward.
  #last: LoweredRealmRules | undefined;
  #degraded = false;
  // Types writes have named that the index did not list when last read.
  #extra = new Set<string>();
  // What the database keeps of each rule's last good version, by rule id, as
  // its fingerprint: read once, then kept in step with what this writes.
  #kept: Promise<Map<string, string>> | undefined;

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
  // and the last good version of each rule an edit made refused. Answers the
  // refused rules it had no earlier version of: the database may keep one.
  #carry(found: LoweredRealmRules): string[] {
    let before = this.#last;
    if (before && found.degraded) {
      this.#carryMissing(found, before);
    }
    // An edit that is refused keeps the rule that was running: its fields
    // go on being refreshed as before, and the refusal is listed beside it so
    // the reason shows. The fields of a rule that was never good have no
    // such rule and keep the values they hold. The last good version is kept
    // in the database too, so a process that starts with the edit already
    // refused finds it there.
    let unknown: string[] = [];
    for (let refusal of found.refused) {
      if (found.rules.has(refusal.id)) {
        continue;
      }
      let kept = before?.rules.get(refusal.id);
      if (kept) {
        found.rules.set(refusal.id, kept);
      } else {
        unknown.push(refusal.id);
      }
    }
    return unknown;
  }

  // The last good versions the database keeps of refused rules this process
  // has no version of, put back as `#carry` puts back its own.
  async #carryKept(found: LoweredRealmRules, ids: string[]): Promise<void> {
    for (let [id, rule] of await keptRules(
      this.#args.dbAdapter,
      this.#args.realmURL,
      ids,
    )) {
      found.rules.set(id, rule);
    }
  }

  // Keeps in the database the last good version of each rule this look
  // lowered, and forgets the rules no declaration names any more. A degraded
  // look does not know every type's rules, so it forgets nothing.
  async #keep(found: LoweredRealmRules, lowered: Set<string>): Promise<void> {
    let { dbAdapter, realmURL } = this.#args;
    if (dbAdapter.kind !== 'pg') {
      return;
    }
    this.#kept ??= keptFingerprints(dbAdapter, realmURL);
    let kept = await this.#kept;
    let changed = [...lowered]
      .map((id) => found.rules.get(id)!)
      .filter((rule) => kept.get(rule.id) !== rule.fingerprint);
    let named = new Set([
      ...found.rules.keys(),
      ...found.refused.map((refusal) => refusal.id),
    ]);
    let gone = found.degraded
      ? []
      : [...kept.keys()].filter((id) => !named.has(id));
    if (changed.length === 0 && gone.length === 0) {
      return;
    }
    await storeKeptRules(dbAdapter, realmURL, changed, gone);
    for (let rule of changed) {
      kept.set(rule.id, rule.fingerprint);
    }
    for (let id of gone) {
      kept.delete(id);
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
            if (this.#stopped) {
              return;
            }
            if (signatureOf(again) !== signature) {
              this.#args.onRetry?.();
            }
          },
          (error: unknown) => {
            // A look that was under way when the realm stopped fails on the
            // database it closed, and there is nothing left to tell.
            if (this.#stopped) {
              return;
            }
            this.#args.logError?.(
              `Derived fields could not read the rules of ${realm} again`,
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
    // Every caller of this look, the one that began it and the ones that
    // share it, is handed the look finished: the kept versions of refused
    // rules put back, and the realm told when its rules are all known again.
    // A caller handed the rules any sooner could see a realm whose rules are
    // all known while the catch-up that calls for has not begun, so nothing
    // it waits for (`derivedFieldsSettled()`, a fresh read) counts that catch-up.
    let holding: HeldLook = {
      generation,
      types: '',
      rules: Promise.resolve(undefined as never),
    };
    this.#held = holding;
    holding.rules = this.#look(
      holding,
      loadRealmRules({ ...this.#args, extraTypes: this.#extra }),
    );
    try {
      return await holding.rules;
    } catch (error) {
      if (this.#held === holding) {
        this.#held = undefined;
      }
      throw error;
    }
  }

  async #look(
    holding: HeldLook,
    rules: Promise<LoweredRealmRules>,
  ): Promise<LoweredRealmRules> {
    let { realmURL } = this.#args;
    let loaded = await rules;
    if (pausing()) {
      await pause('rules.lowered', { degraded: loaded.degraded === true });
    }
    holding.types = (loaded.types ?? []).join('\n');
    let later = this.#held;
    if (later !== holding) {
      // A later look began while this one was reading. Its result is the
      // one that is kept and acted on, so it is the one handed out.
      return later ? await later.rules : loaded;
    }
    let lowered = new Set(loaded.rules.keys());
    let unknown = this.#carry(loaded);
    if (unknown.length > 0) {
      await this.#carryKept(loaded, unknown);
    }
    this.#last = loaded;
    let recovered = this.#degraded && !loaded.degraded;
    this.#degraded = loaded.degraded === true;
    this.#retryLater(loaded);
    if (recovered) {
      this.#args.onRecovered?.();
    }
    try {
      await this.#keep(loaded, lowered);
    } catch (error) {
      // The rules still run; only a later process could not find the
      // last good ones.
      this.#args.logError?.(
        `Derived fields could not keep the rules of ${realmURL} in the database`,
        error,
      );
    }
    return loaded;
  }
}

// The last good version of each of these rules the database keeps.
async function keptRules(
  dbAdapter: DBAdapter,
  realmURL: string,
  ids: string[],
): Promise<Map<string, DerivedFieldRule>> {
  if (dbAdapter.kind !== 'pg' || ids.length === 0) {
    return new Map();
  }
  let rows = (await query(
    dbAdapter,
    [
      `SELECT rule_id, rule FROM derived_field_accepted_rules WHERE realm_url =`,
      param(ensureTrailingSlash(realmURL)),
      `AND rule_id IN (SELECT jsonb_array_elements_text(`,
      param(JSON.stringify(ids)),
      `::jsonb))`,
    ],
    coerce,
  )) as unknown as { rule_id: string; rule: DerivedFieldRule }[];
  return new Map(rows.map((row) => [row.rule_id, row.rule]));
}

async function keptFingerprints(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<Map<string, string>> {
  let rows = (await query(dbAdapter, [
    `SELECT rule_id, fingerprint FROM derived_field_accepted_rules WHERE realm_url =`,
    param(ensureTrailingSlash(realmURL)),
  ])) as unknown as { rule_id: string; fingerprint: string }[];
  return new Map(rows.map((row) => [row.rule_id, row.fingerprint]));
}

async function storeKeptRules(
  dbAdapter: DBAdapter,
  realmURL: string,
  rules: DerivedFieldRule[],
  gone: string[],
): Promise<void> {
  let realm = ensureTrailingSlash(realmURL);
  if (rules.length > 0) {
    await query(dbAdapter, [
      `INSERT INTO derived_field_accepted_rules (realm_url, rule_id, fingerprint, rule, kept_at)
       SELECT`,
      param(realm),
      `, r.rule_id, r.fingerprint, r.rule, now()
       FROM jsonb_to_recordset(`,
      param(
        JSON.stringify(
          rules.map((rule) => ({
            rule_id: rule.id,
            fingerprint: rule.fingerprint,
            rule,
          })),
        ),
      ),
      `::jsonb) AS r(rule_id text, fingerprint text, rule jsonb)
       ON CONFLICT (realm_url, rule_id) DO UPDATE
         SET fingerprint = EXCLUDED.fingerprint, rule = EXCLUDED.rule,
             kept_at = EXCLUDED.kept_at`,
    ]);
  }
  if (gone.length > 0) {
    await query(dbAdapter, [
      `DELETE FROM derived_field_accepted_rules WHERE realm_url =`,
      param(realm),
      `AND rule_id IN (SELECT jsonb_array_elements_text(`,
      param(JSON.stringify(gone)),
      `::jsonb))`,
    ]);
  }
}
