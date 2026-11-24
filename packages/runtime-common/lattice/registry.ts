// A realm's rules, read from its stored definitions. This is the one place
// that knows where rule declarations live. Everything after it works from the
// lowered rules.

import type { DBAdapter, TypeCoercion } from '../db.ts';
import type { Definition } from '../definitions.ts';
import { param, query } from '../expression.ts';
import { ensureTrailingSlash } from '../paths.ts';
import { lowerRealmRules, resolveRuleType, ruleTypeRef } from './rules.ts';
import type { LoweredRealmRules, LowerOptions, RuleType } from './rules.ts';

const coerce: TypeCoercion = Object.freeze({ definitions: 'JSON' });

interface StoredDefinitions {
  [key: string]: { type: string; definition?: Definition };
}

export interface LoadRealmRulesArgs {
  realmURL: string;
  dbAdapter: DBAdapter;
  // The definition of a type no cached module of this realm declares rules
  // on, which a rule queries. May render the module. Undefined when the type
  // cannot be found.
  lookupDefinition: (ref: {
    module: string;
    name: string;
  }) => Promise<Definition | undefined>;
  options?: LowerOptions;
}

// Every type in the realm that declares rules, and every type one of those
// rules queries, lowered together.
//
// A type is found through the definition cache, which holds a module once
// something has asked for it. A card type with instances is always there,
// because indexing an instance asks for its type, and a type with no
// instances owns nothing to refresh.
export async function loadRealmRules({
  realmURL,
  dbAdapter,
  lookupDefinition,
  options,
}: LoadRealmRulesArgs): Promise<LoweredRealmRules> {
  let realm = ensureTrailingSlash(realmURL);
  let rows = (await query(
    dbAdapter,
    [
      `SELECT url, definitions FROM modules WHERE resolved_realm_url =`,
      param(realm),
      `AND definitions IS NOT NULL`,
      `AND CAST(definitions AS TEXT) LIKE '%"latticeRules"%'`,
      `ORDER BY url, cache_scope, auth_user_id`,
    ],
    coerce,
  )) as { url: string; definitions: StoredDefinitions | null }[];

  let types = new Map<string, RuleType>();
  for (let row of rows) {
    for (let [key, entry] of Object.entries(row.definitions ?? {})) {
      let definition = entry?.definition;
      if (
        entry?.type === 'definition' &&
        definition?.latticeRules !== undefined &&
        !types.has(key)
      ) {
        types.set(key, { definition, realm });
      }
    }
  }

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
    [...wanted].map(async (key) => {
      let definition: Definition | undefined;
      try {
        definition = await lookupDefinition(ruleTypeRef(key));
      } catch {
        definition = undefined;
      }
      if (definition) {
        // A type outside the realm is named by its own module, so the kernel
        // sees a different realm and refuses the rule until rules across
        // realms are built.
        types.set(key, {
          definition,
          realm: key.startsWith(realm) ? realm : ruleTypeRef(key).module,
        });
      }
    }),
  );
  return lowerRealmRules(types, options);
}
