// Live queries as rules.
//
// A tab that holds a live search asks the realm to hold its query. The query
// is put in one canonical form, its literal values are lifted out as named
// parameters, and what is left, the shape, is hashed. The shape is one rule,
// lowered by `rules.ts`, matched by `match.ts` and refreshed by `refresh.ts`.
// Each set of values bound to the shape's parameters is a stand-in record: a
// row of `lattice_live_queries` that owns one watch of that rule, as a card
// owns the watch of each of its derived fields, with the values as its fields.
// The watch's value is the page of ids and the total count. However many tabs
// hold one query, there is one watch; tabs whose queries differ only in a
// value share the rule and differ in key, as owners of one derived field do.
//
// Only a query whose every part the kernel tests the way the realm's search
// does is held. Anything else is refused with a reason, and the tab keeps the
// search it runs today.

import type { ResolvedCodeRef } from '../code-ref.ts';
import type { Definition } from '../definitions.ts';
import { baseRRI } from '../constants.ts';
import { rri } from '../realm-identifiers.ts';
import { param, type Expression } from '../expression.ts';
import type { Filter as SearchFilter, Query } from '../query.ts';
import { captureDerivedDeclaration } from './capture.ts';
import type { Filter, RuleQuery } from './kernel.ts';
import {
  digest,
  lowerRealmRules,
  resolveRuleType,
  ruleTypeKey,
  stableJSON,
  type LowerOptions,
  type RefusedRule,
  type RuleType,
  type DerivedFieldRule,
} from './rules.ts';
import type { Run } from './watches.ts';

// Where a realm's stand-in records live, below the realm's URL. Nothing is
// served from a file there.
export const LIVE_QUERY_PATH = '_live-query/';
// The one field of a stand-in record: the page.
export const PAGE_FIELD = 'page';

// What a live query's watch holds.
export interface StoredPage {
  ids: string[];
  total: number;
}

// A stand-in record's URL: the shape's hash, then the hash of the values.
// What a holder is given as the query's hash is the part after the path.
export function standInUrl(realmURL: string, hash: string): string {
  return `${realmURL}${LIVE_QUERY_PATH}${hash}`;
}

// The owner type of a shape's rule: every stand-in record of the shape is
// one of it.
export function shapeType(realmURL: string, shapeHash: string): string {
  return `${realmURL}${LIVE_QUERY_PATH}${shapeHash}`;
}

export function isStandIn(url: string): boolean {
  return url.includes(`/${LIVE_QUERY_PATH}`);
}

export function hashOfStandIn(url: string): string | undefined {
  let at = url.lastIndexOf(`/${LIVE_QUERY_PATH}`);
  return at < 0 ? undefined : url.slice(at + LIVE_QUERY_PATH.length + 1);
}

export interface LiveQueryRefusal {
  refused: string;
  message: string;
}

const refuse = (refused: string, message: string): LiveQueryRefusal => ({
  refused,
  message,
});

const QUERY_KEYS = new Set(['filter', 'sort', 'page']);

function isRef(ref: unknown): ref is { module: string; name: string } {
  return (
    ref !== null &&
    typeof ref === 'object' &&
    typeof (ref as any).module === 'string' &&
    typeof (ref as any).name === 'string'
  );
}

// A value the kernel's equality and the realm's search compare alike: a
// string, a finite number or a boolean. Null and objects are left to the
// search.
function plainValue(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

// The one canonical form of a query, as the kernel's rule query, or why it
// cannot be held. Two spellings of one query come out alike: refs resolved to
// one type key, every `eq` and `in` split to one field a clause, `in` values
// sorted and deduplicated, the parts of an `every` or `any` flattened, sorted
// and deduplicated, and the sort's direction written out. This is the one
// place a query's spelling is decided, so a later query form replaces this
// function alone.
//
// Held: a type, and `eq`, `in`, `every` and `any` over plain values; one
// sort field; a page size with no page number. Refused: everything else,
// among them `not`, `range`, `contains` and `matches`, whose tests in the
// kernel and in the search are not shown to agree.
export function canonicalLiveQuery(
  query: Query,
  realmURL: string,
): { query: RuleQuery } | LiveQueryRefusal {
  if (query === null || typeof query !== 'object') {
    return refuse('query-form', 'the query is not an object');
  }
  for (let key of Object.keys(query)) {
    if (!QUERY_KEYS.has(key)) {
      return refuse('query-form', `a live query has no "${key}"`);
    }
  }
  let types = new Set<string>();
  let typeOf = (ref: unknown): string | undefined => {
    if (!isRef(ref)) {
      return undefined;
    }
    let key = resolveRuleType(ref, `${realmURL}${LIVE_QUERY_PATH}query`);
    if (key) {
      types.add(key);
    }
    return key;
  };
  let failure: LiveQueryRefusal | undefined;
  let lower = (filter: SearchFilter): Filter[] | undefined => {
    let node = filter as unknown as Record<string, unknown>;
    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      failure ??= refuse('filter-form', 'a filter node is not an object');
      return undefined;
    }
    if ('on' in node && !typeOf(node.on)) {
      failure ??= refuse('filter-form', 'an "on" names no type');
      return undefined;
    }
    let keys = Object.keys(node).filter((key) => key !== 'on');
    if (keys.length !== 1) {
      failure ??= refuse(
        'filter-form',
        `a filter node has one operator, and this one has ${keys.join(', ') || 'none'}`,
      );
      return undefined;
    }
    let [operator] = keys;
    let inner = node[operator];
    if (operator === 'type') {
      if (typeOf(inner)) {
        return [];
      }
      failure ??= refuse('filter-form', '"type" names no type');
      return undefined;
    }
    if (operator === 'eq' || operator === 'in') {
      if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) {
        failure ??= refuse('filter-form', `"${operator}" takes field paths`);
        return undefined;
      }
      let clauses: Filter[] = [];
      for (let [path, value] of Object.entries(inner)) {
        if (operator === 'eq') {
          if (!plainValue(value)) {
            failure ??= refuse(
              'filter-value',
              `"eq" on ${path} is held only for a string, number or boolean`,
            );
            return undefined;
          }
          clauses.push({ eq: { [path]: value } });
        } else {
          // A string that begins with `$` would read as a binding.
          if (
            !Array.isArray(value) ||
            !value.every(plainValue) ||
            value.some((v) => typeof v === 'string' && v.startsWith('$'))
          ) {
            failure ??= refuse(
              'filter-value',
              `"in" on ${path} is held only for a list of strings, numbers or booleans`,
            );
            return undefined;
          }
          let values = [...new Set(value.map((v) => JSON.stringify(v)))]
            .sort()
            .map((v) => JSON.parse(v));
          clauses.push({ in: { [path]: values } });
        }
      }
      return clauses;
    }
    if (operator === 'every' || operator === 'any') {
      if (!Array.isArray(inner)) {
        failure ??= refuse('filter-form', `"${operator}" takes a list`);
        return undefined;
      }
      let parts: Filter[] = [];
      for (let part of inner) {
        let lowered = lower(part as SearchFilter);
        if (!lowered) {
          return undefined;
        }
        if (operator === 'any' && lowered.length === 0) {
          // A part that is the type alone makes the whole `any` the type,
          // and an `any` with an empty part is not spelled one way.
          failure ??= refuse(
            'filter-form',
            'an "any" with a part that is only a type',
          );
          return undefined;
        }
        let one = lowered.length === 1 ? lowered[0] : { every: lowered };
        if (operator === 'every' && 'every' in one) {
          parts.push(...one.every);
        } else if (operator === 'any' && 'any' in one) {
          parts.push(...one.any);
        } else if (lowered.length > 0) {
          parts.push(one);
        }
      }
      let sorted = sortedUnique(parts);
      if (operator === 'every') {
        return sorted;
      }
      return sorted.length === 1 ? sorted : [{ any: sorted }];
    }
    failure ??= refuse(
      'filter-form',
      `"${operator}" is not held: only a type, eq, in, every and any are`,
    );
    return undefined;
  };

  let clauses = query.filter ? lower(query.filter) : undefined;
  if (failure) {
    return failure;
  }
  if (!query.filter || !clauses) {
    return refuse('type', 'a live query names the type it searches');
  }
  let filter: Filter | undefined =
    clauses.length === 0
      ? undefined
      : clauses.length === 1
        ? clauses[0]
        : { every: clauses };

  let sort: RuleQuery['sort'];
  if (query.sort !== undefined) {
    if (!Array.isArray(query.sort) || query.sort.length > 1) {
      return refuse('sort', 'a live query is sorted by one field at most');
    }
    let [by] = query.sort as Record<string, unknown>[];
    if (by) {
      let extra = Object.keys(by).filter(
        (key) => !['by', 'on', 'direction'].includes(key),
      );
      if (typeof by.by !== 'string' || extra.length > 0) {
        return refuse(
          'sort',
          'a sort is a field path, its type and a direction',
        );
      }
      if (by.on !== undefined && !typeOf(by.on)) {
        return refuse('sort', 'the sort names no type');
      }
      if (
        by.direction !== undefined &&
        by.direction !== 'asc' &&
        by.direction !== 'desc'
      ) {
        return refuse('sort', 'a sort direction is "asc" or "desc"');
      }
      sort = {
        by: by.by,
        direction: (by.direction as 'asc' | 'desc' | undefined) ?? 'asc',
      };
    }
  }
  if (types.size !== 1) {
    return refuse(
      'type',
      types.size === 0
        ? 'a live query names the type it searches'
        : 'a live query searches one type',
    );
  }

  let limit: number | undefined;
  if (query.page !== undefined) {
    let page = query.page as Record<string, unknown>;
    let extra = Object.keys(page).filter(
      (key) => key !== 'size' && key !== 'number',
    );
    let size = page.size === undefined ? undefined : Number(page.size);
    let number = page.number === undefined ? 0 : Number(page.number);
    if (
      extra.length > 0 ||
      number !== 0 ||
      (size !== undefined && (!Number.isInteger(size) || size < 1))
    ) {
      return refuse('page', 'a live query is the first page, of a whole size');
    }
    limit = size;
  }
  return {
    query: {
      type: [...types][0],
      ...(filter ? { filter } : {}),
      ...(sort ? { sort } : {}),
      ...(limit !== undefined ? { limit } : {}),
    },
  };
}

// The parts of an `every` or `any`, deduplicated and in one order: by their
// shape, the part with its values left out, and then by the values, so two
// queries that differ only in values put their parts in the same order and
// lift the same parameter names. Query V2's ADR 041 holds that the order of
// an `every` or `any`, of an `in` list and of an object's members never
// changes a query's answer, so sorting them changes nothing a search returns.
function sortedUnique(filters: Filter[]): Filter[] {
  let byText = new Map(filters.map((filter) => [stableJSON(filter), filter]));
  return [...byText.values()]
    .map((filter) => ({
      filter,
      shape: stableJSON(withoutValues(filter)),
      text: stableJSON(filter),
    }))
    .sort((a, b) =>
      a.shape < b.shape
        ? -1
        : a.shape > b.shape
          ? 1
          : a.text < b.text
            ? -1
            : a.text > b.text
              ? 1
              : 0,
    )
    .map(({ filter }) => filter);
}

function withoutValues(filter: Filter): unknown {
  if ('every' in filter) {
    return { every: filter.every.map(withoutValues) };
  }
  if ('any' in filter) {
    return { any: filter.any.map(withoutValues) };
  }
  if ('eq' in filter) {
    return { eq: Object.keys(filter.eq) };
  }
  return filter;
}

// Parameters -------------------------------------------------------------------

// A parameter's type, as a shape declares it: the field type of the value
// bound to it. Two queries that bind values of different types to one name
// are different shapes.
export type ParameterType = 'string' | 'number' | 'boolean';

// A query with its values lifted out: the shape, which is hashed and lowered
// once, and the values bound to its parameters.
export interface LiveQueryShape {
  // Each parameter's name and type, as ContractDef declares `params`.
  params: Record<string, ParameterType>;
  // The rule's query, referring to each parameter by name.
  query: RuleQuery;
}

// How a shape refers to a parameter: `$name`, a binding, read the way every
// declaration reads a bound value (see the draft decision record "Refer to a
// value one way"). The value is bound to the name, never spliced into the
// query. This and `kernelQuery` are the only places the spelling is decided.
function parameterReference(name: string): string {
  return `$${name}`;
}

// Names a binding may not take: the reserved ones.
const RESERVED = new Set(['this', 'literal', 'today']);

// A parameter's name, read off the field path it tests, so a shape lifted by
// anyone reads the same: `list` for `list`, `owner_id` for `owner.id`, and a
// second test of one path `list_2`. A reserved name is never taken.
function parameterName(path: string, taken: Set<string>): string {
  let base = path.replace(/[^A-Za-z0-9_]/g, '_') || 'value';
  let name = base;
  for (let n = 2; taken.has(name) || RESERVED.has(name); n++) {
    name = `${base}_${n}`;
  }
  taken.add(name);
  return name;
}

// The shape's query as the kernel lowers it. The stand-in record is the
// rule's owner and its fields are the bound values, so each `$name` the
// shape declares is the kernel's reference to an owner field. Nothing else
// in the query is rewritten: a value that is not a declared name is text.
function kernelQuery(shape: LiveQueryShape): RuleQuery {
  let rewrite = (filter: Filter): Filter => {
    if ('every' in filter) {
      return { every: filter.every.map(rewrite) };
    }
    if ('any' in filter) {
      return { any: filter.any.map(rewrite) };
    }
    if ('eq' in filter) {
      return {
        eq: Object.fromEntries(
          Object.entries(filter.eq).map(([path, value]) => {
            let name =
              typeof value === 'string' && value.startsWith('$')
                ? value.slice(1)
                : undefined;
            return [
              path,
              name !== undefined && name in shape.params
                ? `$this.${name}`
                : value,
            ];
          }),
        ),
      };
    }
    return filter;
  };
  return shape.query.filter
    ? { ...shape.query, filter: rewrite(shape.query.filter) }
    : shape.query;
}

// Lifts the value of each `eq` of a canonical query into a parameter, in the
// query's canonical order. An `in` list keeps its values in the shape.
export function liftParameters(query: RuleQuery): {
  shape: LiveQueryShape;
  values: Record<string, string | number | boolean>;
} {
  let params: Record<string, ParameterType> = {};
  let values: Record<string, string | number | boolean> = {};
  let taken = new Set<string>();
  let lift = (filter: Filter): Filter => {
    if ('every' in filter) {
      return { every: filter.every.map(lift) };
    }
    if ('any' in filter) {
      return { any: filter.any.map(lift) };
    }
    if ('eq' in filter) {
      let [[path, value]] = Object.entries(filter.eq);
      let name = parameterName(path, taken);
      params[name] = typeof value as ParameterType;
      values[name] = value as string | number | boolean;
      return { eq: { [path]: parameterReference(name) } };
    }
    return filter;
  };
  return {
    shape: {
      params,
      query: query.filter ? { ...query, filter: lift(query.filter) } : query,
    },
    values,
  };
}

// Who may read a query's answer, as part of its identity. A realm with no
// policy lets every reader of the realm read every card in it, so all its
// readers share one answer. A realm with a policy is refused before this
// (see the realm's route), so no answer is shared across readers who may see
// different cards.
export const EVERY_READER = 'every-reader-of-the-realm';

// The hash a shape is held under: the realm, the shape and who may read its
// answer.
export function shapeHash(
  realmURL: string,
  shape: LiveQueryShape,
  access: string = EVERY_READER,
): string {
  return digest(stableJSON({ realm: realmURL, shape, access }));
}

// The hash of the values bound to a shape: the stand-in record's key.
export function valuesHash(
  values: Record<string, string | number | boolean>,
): string {
  return digest(stableJSON(values));
}

// What a holder's query comes to: the canonical form lifted into a shape and
// values, and the hash the holder is given.
export interface HeldForm {
  shape: LiveQueryShape;
  shapeHash: string;
  values: Record<string, string | number | boolean>;
  // `<shape hash>/<values hash>`: names the stand-in record.
  hash: string;
}

export function heldForm(
  query: Query,
  realmURL: string,
): HeldForm | LiveQueryRefusal {
  let canonical = canonicalLiveQuery(query, realmURL);
  if ('refused' in canonical) {
    return canonical;
  }
  let { shape, values } = liftParameters(canonical.query);
  let hashOfShape = shapeHash(realmURL, shape);
  return {
    shape,
    shapeHash: hashOfShape,
    values,
    hash: `${hashOfShape}/${valuesHash(values)}`,
  };
}

const FIELD_OF_TYPE: Record<ParameterType, ResolvedCodeRef> = {
  string: { module: baseRRI('card-api'), name: 'StringField' },
  number: { module: baseRRI('number'), name: 'default' },
  boolean: { module: baseRRI('boolean'), name: 'default' },
};

// A shape as lowering reads a card type: a field for each parameter, and the
// page, declared as a derived field over the shape's query.
function shapeDefinition(
  realmURL: string,
  hash: string,
  shape: LiveQueryShape,
): Definition {
  let names = Object.keys(shape.params).sort();
  let fields: Definition['fields'] = { [PAGE_FIELD]: 'f0' };
  let fieldDefs: Definition['fieldDefs'] = {
    f0: {
      type: 'contains',
      isPrimitive: false,
      isComputed: true,
      fieldOrCard: {
        module: rri(`${realmURL}${LIVE_QUERY_PATH}`),
        name: 'Page',
      },
      rollupVia: captureDerivedDeclaration(
        { query: kernelQuery(shape), lag: 0 },
        () => undefined,
      ),
    },
  };
  names.forEach((name, n) => {
    fields[name] = `p${n}`;
    fieldDefs[`p${n}`] = {
      type: 'contains',
      isPrimitive: true,
      isComputed: false,
      fieldOrCard: FIELD_OF_TYPE[shape.params[name]],
    };
  });
  return {
    type: 'card-def',
    codeRef: { module: rri(`${realmURL}${LIVE_QUERY_PATH}`), name: hash },
    displayName: 'Live query',
    fields,
    fieldDefs,
  };
}

// A shape as the rule the refresh runs, lowered as every derived field is.
// The queried type's realm is taken to be this one: the rule reads this
// realm's index, as the tab's search of this realm does.
export function lowerLiveQuery(
  realmURL: string,
  hash: string,
  shape: LiveQueryShape,
  queried: Definition,
  options: LowerOptions = {},
): DerivedFieldRule | RefusedRule | LiveQueryRefusal {
  let queriedKey = shape.query.type!;
  // A type named through a module that re-exports it is not the key the
  // index stamps its rows with, and no change would match it.
  if (
    ruleTypeKey(queried.codeRef as { module: string; name: string }) !==
    queriedKey
  ) {
    return refuse(
      'type',
      'the query names its type through a module that re-exports it',
    );
  }
  let owner = shapeType(realmURL, hash);
  let types = new Map<string, RuleType>([
    [queriedKey, { definition: queried, realm: realmURL }],
    [
      owner,
      {
        definition: shapeDefinition(realmURL, hash, shape),
        realm: realmURL,
      },
    ],
  ]);
  let lowered = lowerRealmRules(types, options);
  let rule = lowered.rules.get(`${owner}.${PAGE_FIELD}`);
  if (!rule) {
    let refused = lowered.refused.find((r) => r.ownerType === owner);
    return (
      refused ?? refuse('lowering', 'the query could not be lowered to a rule')
    );
  }
  return { ...rule, standIn: true };
}

export function isLiveQueryRefusal(
  value: DerivedFieldRule | RefusedRule | LiveQueryRefusal,
): value is LiveQueryRefusal | RefusedRule {
  return 'refused' in value || 'code' in value;
}

// The stand-in records ----------------------------------------------------------

// Records a held query's stand-in. Answers false when the shape's hash
// already names a different shape, which the caller refuses to hold rather
// than share an answer between two queries.
export async function recordLiveQuery(
  run: Run,
  realmURL: string,
  form: HeldForm,
): Promise<boolean> {
  let text = stableJSON(form.shape);
  let held = await run([
    `SELECT query FROM lattice_live_queries
      WHERE realm_url =`,
    param(realmURL),
    `AND query_hash =`,
    param(form.shapeHash),
    `LIMIT 1`,
  ] as Expression);
  if (held.length > 0 && stableJSON(held[0].query) !== text) {
    return false;
  }
  await run([
    `INSERT INTO lattice_live_queries
       (realm_url, owner_url, query_hash, query, params)
     VALUES (`,
    param(realmURL),
    `,`,
    param(standInUrl(realmURL, form.hash)),
    `,`,
    param(form.shapeHash),
    `,`,
    param(text),
    `::jsonb,`,
    param(stableJSON(form.values)),
    `::jsonb)
     ON CONFLICT (owner_url) DO NOTHING`,
  ] as Expression);
  return true;
}

export interface HeldShape {
  hash: string;
  shape: LiveQueryShape;
}

// The shapes a realm holds stand-in records of.
export async function heldShapes(
  run: Run,
  realmURL: string,
): Promise<HeldShape[]> {
  let rows = await run([
    `SELECT DISTINCT ON (query_hash) query_hash, query
       FROM lattice_live_queries WHERE realm_url =`,
    param(realmURL),
    `ORDER BY query_hash`,
  ] as Expression);
  return rows.map((row) => ({
    hash: String(row.query_hash),
    shape: row.query as LiveQueryShape,
  }));
}

// Holders --------------------------------------------------------------------

// How long a holder's lease runs. A holder renews it well before it lapses.
export const LIVE_QUERY_LEASE_MS = 60_000;

// Gives a holder a lease on a stand-in record, or renews the one it has.
export async function renewHolder(
  run: Run,
  ownerUrl: string,
  holder: string,
  leaseMs: number,
): Promise<void> {
  await run([
    `INSERT INTO lattice_live_query_holders (owner_url, holder, expires_at)
     VALUES (`,
    param(ownerUrl),
    `,`,
    param(holder),
    `, now() + make_interval(secs =>`,
    param(leaseMs / 1000),
    `))
     ON CONFLICT (owner_url, holder) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
  ] as Expression);
}

// Whether a stand-in record is held.
export async function isRecorded(run: Run, ownerUrl: string): Promise<boolean> {
  let rows = await run([
    `SELECT 1 FROM lattice_live_queries WHERE owner_url =`,
    param(ownerUrl),
  ] as Expression);
  return rows.length > 0;
}

// The page a stand-in record's watch keeps, with the realm generation it was
// read at, or undefined before its first refresh.
export async function keptPage(
  run: Run,
  ownerUrl: string,
): Promise<{ page: StoredPage; generation: number } | undefined> {
  let rows = await run([
    `SELECT value, computed_generation FROM invalidation_watches
      WHERE computed_generation IS NOT NULL AND owner_url =`,
    param(ownerUrl),
    `AND field =`,
    param(PAGE_FIELD),
  ] as Expression);
  let row = rows[0];
  if (!row || !row.value) {
    return undefined;
  }
  return {
    page: row.value as StoredPage,
    generation: Number(row.computed_generation),
  };
}
