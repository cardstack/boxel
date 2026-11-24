/* eslint-disable */
// Copied unchanged from the Lattice v2 kernel (christse/lattice, branch spec-v2,
// commit d750eb8bd0). Edit it there, where its fuzzer and scenarios run, and
// copy it again. The server lifts the pure functions; it does not run Kernel.

// Lattice v2: the server spec ("Lattice in the realm server") as an executable
// kernel. A query-filled field is declared as data, `{ query, transform, lag }`.
// Its value lives beside the index row, not in the card's file. Everything
// starts when a write lands: the row is patched, a fact is recorded under a
// generation, owners are matched by join key, and each field refreshes by its
// lag. An index pass is a separate, slower actor that rebuilds a row from the
// authored file and must neither erase a value nor revert a newer write.
//
// This file has no imports. v1 (spec/, core/, ref/) is untouched beside it.

export type Json = any;
export type Doc = Record<string, Json>;

export interface Card {
  url: string;
  realm: string;
  type: string;
  fields: Doc;
}

export type Filter =
  | { eq: Record<string, Json> }
  | { in: Record<string, Json[]> }
  | {
      range: Record<
        string,
        // A bound is a number, `$today`, or `$this.<path>`.
        {
          gt?: number | string;
          gte?: number | string;
          lt?: number | string;
          lte?: number | string;
        }
      >;
    }
  | { every: Filter[] }
  | { any: Filter[] }
  | { not: Filter };

export interface RuleQuery {
  /** A card type. Its realm is the type's own. */
  type?: string;
  /** A log linked from the owner: `{ log: '$this.<linkField>' }`. */
  from?: { log: string };
  filter?: Filter;
  select?: string[];
  /** Order the matching rows by one field of the queried type, ties by url. */
  sort?: { by: string; direction?: 'asc' | 'desc' };
  /** Keep only the first `limit` rows of that order. Needs `sort`. */
  limit?: number;
}

export type Lag = 0 | string | 'downstream' | 'read';

export interface RuleDecl {
  query: RuleQuery;
  transform?: string;
  lag?: Lag;
  discloses?: true;
}

export interface Ctx {
  /** Today's date as a day number in the realm's zone. Reading it gives the value a valid-until date. */
  today(): number;
  /** The index row of a linked card. */
  link(url: unknown): Doc | undefined;
}

export interface FieldSpec {
  kind: 'stored' | 'bxl' | 'js' | 'rule';
  /** For a link field: the linked type. */
  link?: string;
  /** A link to a log file. */
  log?: boolean;
  /** A computed: its function and the paths it reads (`field` or `link.field`). */
  compute?: (self: Doc, ctx: Ctx) => Json;
  deps?: string[];
  rule?: RuleDecl;
  /** What a rule fills: one plain value, one object of plain values, or rows of them. */
  value?: 'number' | 'string' | 'boolean' | 'object' | 'rows' | 'other';
}

export interface TypeSpec {
  realm: string;
  fields: Record<string, FieldSpec>;
  /** Not readable by everyone who can read its realm. */
  restricted?: boolean;
}

export type Schema = Record<string, TypeSpec>;

export type TransformRunner = (
  source: string,
  rows: Doc[],
  self: Doc,
  ctx: Ctx,
) => Json;

export interface KernelOptions {
  schema: Schema;
  transforms: TransformRunner;
  /** Says whether a transform source is acceptable (profile check). */
  checkTransform?: (source: string) => boolean;
  /** The owner fields a transform reads through `$this`, found when it is lowered. A change to one re-runs the field. */
  ownerReads?: (source: string) => string[];
  /** `readable[a]` lists the realms realm `a` may read besides itself. */
  readable?: Record<string, string[]>;
  faults?: Partial<Record<Fault, boolean>>;
  onNotice?: (n: Notice) => void;
}

export interface Notice {
  urls: string[];
  types: string[];
  generation: number;
  kind: 'data' | 'code';
}

export const FAULTS = [
  'noOldKeyMatch',
  'noPluralKeyMatch',
  'passErasesValue',
  'passRevertsStoredField',
  'lagDropsLast',
  'lagRefreshesEarly',
  'downstreamRunsAlone',
  'downstreamNeverRuns',
  'readSkipsLowerLevel',
  'readRefreshesUnpending',
  'freezeBeforeRefresh',
  'equalStillWrites',
  'writeAwaitsRefresh',
  'cascadeRepeatsLevel',
  'staleRefreshWins',
  'emptyReadsZero',
  'sweepSkipped',
  'templateRerunsRules',
  'ruleChangeIgnored',
  'failureBlocksOthers',
  'mergeIgnoresFacts',
  'refreshCountsAsConflict',
  'appendNotMatched',
  'crossRealmNotMatched',
  'noticeCarriesValue',
  'refreshRewritesFile',
  'bxlNotAtWrite',
  'linkComputedNotRerun',
  'ownerKeyChangeIgnored',
  'noOwnerCreate',
  'noticeOverwritesUnsaved',
  'behindIgnoresLower',
  'pickNotRerun',
  'interestIgnoresOld',
  'thresholdIgnoresOld',
  'thresholdStale',
  'thresholdSkipsTies',
  'limitNotApplied',
  'thresholdWhilePending',
  'downstreamDoesNotWakeReader',
] as const;
export type Fault = (typeof FAULTS)[number];

export type Refusal =
  | 'nested-field'
  | 'field-type'
  | 'reads-js-computed'
  | 'transform-profile'
  | 'transform-size'
  | 'bad-lag'
  | 'select-required'
  | 'downstream-unread'
  | 'rule-cycle'
  | 'log-not-linked'
  | 'other-realm-unreadable'
  | 'undisclosed-aggregate'
  | 'unknown-type'
  | 'limit-without-sort'
  | 'bad-limit'
  | 'bad-sort';

export interface LoweredRule {
  id: string; // `${ownerType}.${field}`
  ownerType: string;
  ownerRealm: string;
  field: string;
  source: 'cards' | 'log';
  queriedType?: string;
  queriedRealm?: string;
  logField?: string;
  filter?: Filter;
  select: string[];
  sort?: { by: string; direction: 'asc' | 'desc' };
  limit?: number;
  transform?: string;
  lag: { kind: 'zero' | 'period' | 'downstream' | 'read'; ms: number };
  joinKey?: { queriedPath: string; ownerPath: string };
  /** Every top-level equality with the owner. An owner is matched when all of them hold. */
  joinKeys: { queriedPath: string; ownerPath: string }[];
  /** Owner fields the transform reads. */
  ownerReads: string[];
  /** The filter reads today's date through `$today`. */
  usesToday: boolean;
  /** The filter tests a query-filled field, so which rows it matches can itself be behind. */
  filterOnFilled: boolean;
  /** Owner paths the query reads through `$this`. */
  ownerPaths: string[];
  /** Queried paths in the filter, the select and the sort. */
  readsPaths: string[];
  fingerprint: string;
  level: number;
  /** Rules whose fields this rule reads. */
  reads: string[];
}

// ---------------------------------------------------------------------------
// Pure functions: these are what a server implementation lifts.

export const clone = <T>(v: T): T =>
  v === undefined ? v : JSON.parse(JSON.stringify(v));

export function canon(v: Json): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  return `{${Object.keys(v)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)
    .join(',')}}`;
}
export const same = (a: Json, b: Json) => canon(a) === canon(b);

export function get(doc: Doc | undefined, path: string): Json {
  let v: Json = doc;
  for (const part of path.split('.')) {
    if (v == null) return undefined;
    v = Array.isArray(v) ? v.map((x) => x?.[part]) : v[part];
  }
  return v;
}

const THIS = '$this.';
const isThis = (v: Json): v is string =>
  typeof v === 'string' && v.startsWith(THIS);

export function parseLag(
  lag: Lag | undefined,
  fallback: LoweredRule['lag'],
): LoweredRule['lag'] | null {
  if (lag === undefined) return fallback;
  if (lag === 0) return { kind: 'zero', ms: 0 };
  if (lag === 'downstream') return { kind: 'downstream', ms: 0 };
  if (lag === 'read') return { kind: 'read', ms: 0 };
  const m = typeof lag === 'string' ? /^(\d+)(ms|s|m|h)$/.exec(lag) : null;
  if (!m) return null;
  const ms =
    Number(m[1]) *
    { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] as 'ms' | 's' | 'm' | 'h'];
  return ms === 0 ? { kind: 'zero', ms: 0 } : { kind: 'period', ms };
}

function filterPaths(
  f: Filter | undefined,
  out: { queried: string[]; owner: string[] },
) {
  if (!f) return;
  if ('every' in f) f.every.forEach((x) => filterPaths(x, out));
  else if ('any' in f) f.any.forEach((x) => filterPaths(x, out));
  else if ('not' in f) filterPaths(f.not, out);
  else
    for (const [path, v] of Object.entries(Object.values(f)[0] as Doc)) {
      out.queried.push(path);
      // An equality holds one value, `in` a list, a range an object of bounds.
      const values =
        v !== null && typeof v === 'object' ? Object.values(v) : [v];
      for (const x of values)
        if (isThis(x)) out.owner.push(x.slice(THIS.length));
    }
}

/** The join key: every top-level conjunct `eq: { queriedPath: '$this.ownerPath' }`. */
export function joinKeysOf(f: Filter | undefined): LoweredRule['joinKeys'] {
  const conjuncts = !f ? [] : 'every' in f ? f.every : [f];
  const out: LoweredRule['joinKeys'] = [];
  for (const c of conjuncts)
    if ('eq' in c)
      for (const [queriedPath, v] of Object.entries(c.eq))
        if (isThis(v))
          out.push({ queriedPath, ownerPath: v.slice(THIS.length) });
  return out;
}
export const joinKeyOf = (f: Filter | undefined) => joinKeysOf(f)[0];

export const TODAY = '$today';

export const MAX_TRANSFORM_SOURCE_BYTES = 16 * 1024;

export function lowerRule(
  schema: Schema,
  ownerType: string,
  field: string,
  o: Pick<KernelOptions, 'checkTransform' | 'readable' | 'ownerReads'>,
): LoweredRule | { refused: Refusal } {
  const owner = schema[ownerType];
  const spec = owner.fields[field];
  const decl = spec.rule!;
  if (field.includes('.')) return { refused: 'nested-field' };
  if (!spec.value || spec.value === 'other') return { refused: 'field-type' };
  const q = decl.query;
  const paths = { queried: [] as string[], owner: [] as string[] };
  filterPaths(q.filter, paths);
  const select = q.select ?? [];
  if (q.limit !== undefined) {
    if (!q.sort) return { refused: 'limit-without-sort' };
    if (!Number.isInteger(q.limit) || q.limit < 1)
      return { refused: 'bad-limit' };
  }
  if (
    q.sort &&
    (typeof q.sort.by !== 'string' ||
      !q.sort.by ||
      (q.sort.direction !== undefined &&
        q.sort.direction !== 'asc' &&
        q.sort.direction !== 'desc'))
  )
    return { refused: 'bad-sort' };
  const readsPaths = [
    ...new Set([...paths.queried, ...select, ...(q.sort ? [q.sort.by] : [])]),
  ];
  if (decl.transform !== undefined) {
    if (
      new TextEncoder().encode(decl.transform).length >
      MAX_TRANSFORM_SOURCE_BYTES
    )
      return { refused: 'transform-size' };
    if (o.checkTransform && !o.checkTransform(decl.transform))
      return { refused: 'transform-profile' };
    if (!select.length) return { refused: 'select-required' };
  }
  const base = {
    id: `${ownerType}.${field}`,
    ownerType,
    ownerRealm: owner.realm,
    field,
    filter: q.filter,
    select,
    sort: q.sort
      ? { by: q.sort.by, direction: q.sort.direction ?? ('asc' as const) }
      : undefined,
    limit: q.limit,
    transform: decl.transform,
    ownerPaths: [...new Set(paths.owner)],
    joinKeys: q.from ? [] : joinKeysOf(q.filter),
    ownerReads:
      decl.transform !== undefined && o.ownerReads
        ? o.ownerReads(decl.transform)
        : [],
    usesToday: JSON.stringify(q.filter ?? null).includes(`"${TODAY}"`),
    filterOnFilled: false,
    readsPaths,
    level: 1,
    reads: [] as string[],
  };
  if (q.from) {
    const logField = isThis(q.from.log) ? q.from.log.slice(THIS.length) : '';
    if (!owner.fields[logField]?.log) return { refused: 'log-not-linked' };
    const lag = parseLag(decl.lag, { kind: 'period', ms: 1000 });
    if (!lag) return { refused: 'bad-lag' };
    return finish(
      { ...base, source: 'log', logField, lag, ownerPaths: [logField] },
      decl,
    );
  }
  const queried = q.type ? schema[q.type] : undefined;
  if (!queried) return { refused: 'unknown-type' };
  if (
    queried.realm !== owner.realm &&
    !(o.readable?.[owner.realm] ?? []).includes(queried.realm)
  )
    return { refused: 'other-realm-unreadable' };
  if (queried.restricted && !decl.discloses)
    return { refused: 'undisclosed-aggregate' };
  for (const p of readsPaths) {
    const f = queried.fields[p.split('.')[0]];
    if (f?.kind === 'js') return { refused: 'reads-js-computed' };
  }
  for (const p of base.ownerPaths)
    if (owner.fields[p.split('.')[0]]?.kind === 'js')
      return { refused: 'reads-js-computed' };
  // A sort is by a field the queried row holds: stored, BXL, or query-filled.
  if (q.sort && !queried.fields[q.sort.by.split('.')[0]])
    return { refused: 'bad-sort' };
  const joinKey = joinKeyOf(q.filter);
  const lag = parseLag(
    decl.lag,
    joinKey ? { kind: 'zero', ms: 0 } : { kind: 'period', ms: 1000 },
  );
  if (!lag) return { refused: 'bad-lag' };
  return finish(
    {
      ...base,
      source: 'cards',
      queriedType: q.type,
      queriedRealm: queried.realm,
      lag,
      joinKey,
    },
    decl,
  );
}

function finish(
  r: Omit<LoweredRule, 'fingerprint'>,
  decl: RuleDecl,
): LoweredRule {
  return {
    ...r,
    fingerprint: canon([decl.query, decl.transform ?? null, r.lag]),
  };
}

/** The BXL computeds of a type that read one of its own query-filled fields. */
export function picksOf(schema: Schema, type: string): string[] {
  const fields = schema[type]?.fields ?? {};
  return Object.entries(fields)
    .filter(
      ([, f]) =>
        f.kind === 'bxl' &&
        !!f.compute &&
        (f.deps ?? []).some((d) => fields[d.split('.')[0]]?.kind === 'rule'),
    )
    .map(([name]) => name);
}

/** The rules whose value a queried field shows: the field itself, or the filled fields a computed picks from. */
function filledBehind(schema: Schema, type: string, field: string): string[] {
  const f = schema[type]?.fields[field];
  if (f?.kind === 'rule') return [`${type}.${field}`];
  if (f?.kind === 'bxl')
    return (f.deps ?? [])
      .map((d) => d.split('.')[0])
      .filter((d) => schema[type].fields[d]?.kind === 'rule')
      .map((d) => `${type}.${d}`);
  return [];
}

/** Lower every rule, then apply the checks that need the whole graph: cycles and unread downstream fields. */
export function lowerSchema(
  schema: Schema,
  o: Pick<KernelOptions, 'checkTransform' | 'readable' | 'ownerReads'>,
) {
  const rules = new Map<string, LoweredRule>();
  const refused = new Map<string, Refusal>();
  for (const [type, spec] of Object.entries(schema))
    for (const [field, f] of Object.entries(spec.fields))
      if (f.kind === 'rule') {
        const r = lowerRule(schema, type, field, o);
        if ('refused' in r) refused.set(`${type}.${field}`, r.refused);
        else rules.set(r.id, r);
      }
  // What reads what: rule R reads rule S when R queries S's owner type and names S's field.
  for (const r of rules.values())
    r.reads =
      r.source === 'cards'
        ? [
            ...new Set(
              r.readsPaths.flatMap((p) =>
                filledBehind(schema, r.queriedType!, p.split('.')[0]),
              ),
            ),
          ].filter((id) => rules.has(id))
        : [];
  // Cycles: a rule that can reach itself through what it reads.
  const reaches = (
    from: string,
    to: string,
    seen = new Set<string>(),
  ): boolean =>
    (rules.get(from)?.reads ?? []).some(
      (id) =>
        id === to || (!seen.has(id) && (seen.add(id), reaches(id, to, seen))),
    );
  for (const id of [...rules.keys()].filter((id) => reaches(id, id))) {
    refused.set(id, 'rule-cycle');
    rules.delete(id);
  }
  for (const r of rules.values())
    r.reads = r.reads.filter((id) => rules.has(id));
  for (const r of rules.values()) {
    const tested = { queried: [] as string[], owner: [] as string[] };
    filterPaths(r.filter, tested);
    r.filterOnFilled = tested.queried.some((p) =>
      filledBehind(schema, r.queriedType ?? '', p.split('.')[0]).some((id) =>
        rules.has(id),
      ),
    );
  }
  // A downstream field nothing reads.
  let again = true;
  while (again) {
    again = false;
    for (const r of [...rules.values()])
      if (
        r.lag.kind === 'downstream' &&
        ![...rules.values()].some((x) => x.reads.includes(r.id))
      ) {
        refused.set(r.id, 'downstream-unread');
        rules.delete(r.id);
        for (const x of rules.values())
          x.reads = x.reads.filter((id) => id !== r.id);
        again = true;
      }
  }
  const level = (r: LoweredRule): number =>
    (r.level = 1 + Math.max(0, ...r.reads.map((id) => level(rules.get(id)!))));
  for (const r of rules.values()) level(r);
  return { rules, refused };
}

export function matchesFilter(
  f: Filter | undefined,
  doc: Doc,
  owner: Doc,
  today = 0,
): boolean {
  if (!f) return true;
  if ('every' in f)
    return f.every.every((x) => matchesFilter(x, doc, owner, today));
  if ('any' in f) return f.any.some((x) => matchesFilter(x, doc, owner, today));
  if ('not' in f) return !matchesFilter(f.not, doc, owner, today);
  const bind = (v: Json) =>
    v === TODAY ? today : isThis(v) ? get(owner, v.slice(THIS.length)) : v;
  if ('eq' in f)
    return Object.entries(f.eq).every(([p, v]) => {
      const have = get(doc, p);
      const want = bind(v);
      return Array.isArray(have)
        ? have.some((h) => same(h, want))
        : same(have ?? null, want ?? null);
    });
  if ('in' in f)
    return Object.entries(f.in).every(([p, vs]) => {
      const have = get(doc, p);
      return (Array.isArray(have) ? have : [have]).some((h) =>
        vs.some((v) => same(h, bind(v))),
      );
    });
  return Object.entries(f.range).every(([p, r]) => {
    const n = get(doc, p);
    const b = {
      gt: bind(r.gt),
      gte: bind(r.gte),
      lt: bind(r.lt),
      lte: bind(r.lte),
    };
    return (
      typeof n === 'number' &&
      (b.gt == null || n > b.gt) &&
      (b.gte == null || n >= b.gte) &&
      (b.lt == null || n < b.lt) &&
      (b.lte == null || n <= b.lte)
    );
  });
}

/** The key values a document holds for a rule: one, or each element of a list. */
export function keysOf(
  doc: Doc | undefined,
  path: string,
  plural = true,
): string[] {
  const v = get(doc, path);
  if (v == null) return [];
  return (Array.isArray(v) && plural ? v.flat() : [v])
    .filter((x) => x != null)
    .map((x) => canon(x));
}

/**
 * The order of a sorted query: by value in the given direction, empty values
 * last either way. Numbers before strings before anything else. Negative when
 * `a` comes first.
 */
export function compareSort(
  a: Json,
  b: Json,
  direction: 'asc' | 'desc' = 'asc',
): number {
  const an = a == null;
  const bn = b == null;
  if (an || bn) return an === bn ? 0 : an ? 1 : -1;
  const rank = (v: Json) =>
    typeof v === 'number'
      ? 0
      : typeof v === 'string'
        ? 1
        : typeof v === 'boolean'
          ? 2
          : 3;
  let c = rank(a) - rank(b);
  if (!c) {
    const [x, y] =
      rank(a) === 0 || rank(a) === 2
        ? [Number(a), Number(b)]
        : rank(a) === 1
          ? [a, b]
          : [canon(a), canon(b)];
    c = x < y ? -1 : x > y ? 1 : 0;
  }
  return direction === 'desc' ? -c : c;
}

/** Where a sorted, limited result ends: the sort value of the last row kept, and how many were kept. */
export interface Threshold {
  score: Json;
  members: number;
}

/** Sort rows (already in url order) by the rule's sort, then keep its limit. */
export function pageOf<T extends Doc>(
  rows: T[],
  sort: LoweredRule['sort'],
  limit: number | undefined,
): T[] {
  if (!sort) return rows;
  const out = [...rows].sort(
    (a, b) =>
      compareSort(get(a, sort.by), get(b, sort.by), sort.direction) ||
      (String(a.url) < String(b.url)
        ? -1
        : String(a.url) > String(b.url)
          ? 1
          : 0),
  );
  return limit === undefined ? out : out.slice(0, limit);
}

// ---------------------------------------------------------------------------
// The kernel.

export interface Row {
  url: string;
  realm: string;
  type: string;
  doc: Doc;
  generation: number;
  validUntil: number | null;
}

export interface Watch {
  owner: string;
  rule: string;
  key: string | null;
  value: Json;
  computedGeneration: number;
  fingerprint: string;
  pendingSince: number | null;
  /** The generation at the last mark, so a refresh that read earlier leaves the field pending. */
  dirtyGeneration: number;
  reason: string | null;
  validUntil: number | null;
  error: string | null;
  lastRunAt: number | null;
  /**
   * For a rule with a limit: where its result ended at the last refresh that
   * left it up to date. Null before that, after a failure, and while a change
   * is pending (it may no longer describe the result).
   */
  threshold: Threshold | null;
}

/** Per rule: the (change, owner) pairs that passed the key test, and what became of them. */
export interface AsleepCount {
  woken: number;
  byInterest: number;
  byThreshold: number;
}

export interface Fact {
  generation: number;
  url: string;
  realm: string;
  type: string;
  kind: 'write' | 'delete' | 'append' | 'refresh' | 'computed' | 'index';
  changed: string[];
  old?: Doc;
  new?: Doc;
}

export interface RefreshEvent {
  watch: string;
  rule: string;
  via: 'due' | 'pull' | 'read' | 'slow';
  now: number;
  pendingSince: number | null;
  reason: string | null;
  drain: number;
  applied: boolean;
}

const DAY = 86_400_000;
const wkey = (owner: string, rule: string) => `${owner}|${rule}`;

export class Kernel {
  schema: Schema;
  rules = new Map<string, LoweredRule>();
  refused = new Map<string, Refusal>();
  files = new Map<string, Card>();
  fileVersions = new Map<string, number>();
  logs = new Map<string, Doc[]>();
  rows = new Map<string, Row>();
  watches = new Map<string, Watch>();
  facts: Fact[] = [];
  generation = 0;
  now = 0;
  day = 0;
  refreshEvents: RefreshEvent[] = [];
  refreshRuns = 0;
  /** The options it was made with, for an oracle that must lower the same schema. */
  options: KernelOptions;
  drains = 0;
  /** By rule id: changes that passed the key test and woke the owner, or were left asleep by the filter or the threshold. */
  asleep: Record<string, AsleepCount> = {};
  #o: KernelOptions;
  #f: Partial<Record<Fault, boolean>>;
  #due = new Set<string>();
  /** Readers due to pull a downstream field they read, by watch, with when they first became so. */
  #pullDue = new Map<string, number>();
  #notices: Notice[] = [];
  /** Only for the `thresholdStale` fault: watches whose threshold was set once. */
  #thresholdSet = new Set<string>();

  constructor(o: KernelOptions) {
    this.#o = o;
    this.options = o;
    this.#f = o.faults ?? {};
    this.schema = o.schema;
    const l = lowerSchema(o.schema, o);
    this.rules = l.rules;
    this.refused = l.refused;
  }

  // -- writes ---------------------------------------------------------------

  /** Create or update a card. Patches its row and records a fact. Refreshes run in `drain`. */
  write(card: Card): { generation: number; changed: string[] } {
    const before = this.refreshRuns;
    const prev = this.files.get(card.url);
    const changed = prev
      ? [
          ...new Set([
            ...Object.keys(prev.fields),
            ...Object.keys(card.fields),
          ]),
        ].filter((k) => !same(prev.fields[k], card.fields[k]))
      : Object.keys(card.fields);
    if (prev && !changed.length)
      return { generation: this.generation, changed };
    this.files.set(card.url, clone(card));
    this.fileVersions.set(card.url, (this.fileVersions.get(card.url) ?? 0) + 1);
    const generation = this.#patchWritten(card.url, changed, !prev);
    if (this.#f.writeAwaitsRefresh) this.drain();
    void before;
    return { generation, changed };
  }

  remove(url: string) {
    const row = this.rows.get(url);
    this.files.delete(url);
    if (!row) return;
    this.rows.delete(url);
    for (const [k, w] of this.watches)
      if (w.owner === url) this.watches.delete(k);
    const generation = ++this.generation;
    const fact: Fact = {
      generation,
      url,
      realm: row.realm,
      type: row.type,
      kind: 'delete',
      changed: Object.keys(row.doc),
      old: row.doc,
    };
    this.facts.push(fact);
    this.#match(fact);
    this.#notify([row], generation);
  }

  append(logUrl: string, line: Doc) {
    const lines = this.logs.get(logUrl) ?? [];
    lines.push(clone(line));
    this.logs.set(logUrl, lines);
    const generation = ++this.generation;
    this.facts.push({
      generation,
      url: logUrl,
      realm: '',
      type: '',
      kind: 'append',
      changed: [],
    });
    if (this.#f.appendNotMatched) return generation;
    for (const w of this.watches.values()) {
      const r = this.rules.get(w.rule);
      if (r?.source === 'log' && w.key === canon(logUrl))
        this.#mark(w, 'append');
    }
    return generation;
  }

  /**
   * A save of some fields, based on a generation. Accepted when none of those
   * fields moved since; otherwise the conflict names the fields.
   */
  save(
    url: string,
    fields: Doc,
    base: number,
  ):
    | { ok: true; generation: number }
    | { ok: false; fields: string[]; current: Doc } {
    const card = this.files.get(url);
    if (!card) return { ok: false, fields: Object.keys(fields), current: {} };
    const moved = new Set<string>();
    if (!this.#f.mergeIgnoresFacts)
      for (const f of this.facts) {
        if (f.url !== url || f.generation <= base) continue;
        const authored =
          f.kind !== 'refresh' && f.kind !== 'index' && f.kind !== 'computed';
        if (authored) f.changed.forEach((c) => moved.add(c));
        // The fault: any movement of the row counts against every field of the save.
        else if (this.#f.refreshCountsAsConflict)
          Object.keys(fields).forEach((c) => moved.add(c));
      }
    const conflict = Object.keys(fields).filter((k) => moved.has(k));
    if (conflict.length)
      return {
        ok: false,
        fields: conflict,
        current: Object.fromEntries(conflict.map((k) => [k, card.fields[k]])),
      };
    return {
      ok: true,
      generation: this.write({
        ...card,
        fields: { ...card.fields, ...clone(fields) },
      }).generation,
    };
  }

  // -- the row patch --------------------------------------------------------

  #ctx(used?: { today: boolean }): Ctx {
    return {
      today: () => {
        if (used) used.today = true;
        return this.day;
      },
      link: (url) =>
        typeof url === 'string' ? this.rows.get(url)?.doc : undefined,
    };
  }

  /** Stored fields plus BXL computeds, from the authored file. JS computeds only when `withJs`. */
  derive(
    card: Card,
    withJs: boolean,
    carry?: Doc,
  ): { doc: Doc; validUntil: number | null } {
    const spec = this.schema[card.type];
    const doc: Doc = clone(card.fields);
    const used = { today: false };
    const ctx = this.#ctx(used);
    for (let pass = 0; pass < 2; pass++)
      for (const [name, f] of Object.entries(spec?.fields ?? {})) {
        if (f.kind === 'bxl' && f.compute && !this.#f.bxlNotAtWrite)
          doc[name] = f.compute(doc, ctx) ?? null;
        else if (f.kind === 'bxl' && carry) doc[name] = carry[name] ?? null;
        if (f.kind === 'js' && f.compute)
          doc[name] = withJs
            ? (f.compute(doc, ctx) ?? null)
            : (carry?.[name] ?? null);
      }
    return { doc, validUntil: used.today ? this.day + 1 : null };
  }

  #overlay(url: string, doc: Doc) {
    for (const w of this.watches.values())
      if (w.owner === url) doc[this.rules.get(w.rule)!.field] = clone(w.value);
    const type = this.files.get(url)?.type;
    if (type) this.#pick(type, doc);
  }

  /**
   * A BXL computed may read a query-filled field of its own card: to pick one
   * figure out of an object, or to combine two. It is computed again whenever
   * that field is filled. Returns the computeds whose value moved.
   */
  #pick(type: string, doc: Doc): string[] {
    const moved: string[] = [];
    for (const name of picksOf(this.schema, type)) {
      const next =
        this.schema[type].fields[name].compute!(doc, this.#ctx()) ?? null;
      if (!same(doc[name] ?? null, next)) moved.push(name);
      doc[name] = next;
    }
    return moved;
  }

  #patchWritten(url: string, changed: string[], created: boolean): number {
    const card = this.files.get(url)!;
    const old = this.rows.get(url);
    const { doc, validUntil } = this.derive(card, false, old?.doc);
    this.#overlay(url, doc);
    const generation = ++this.generation;
    const row: Row = {
      url,
      realm: card.realm,
      type: card.type,
      doc,
      generation,
      validUntil,
    };
    this.rows.set(url, row);
    const all = [
      ...new Set([
        ...changed,
        ...Object.keys(doc).filter((k) => !same(doc[k], old?.doc[k])),
      ]),
    ];
    const fact: Fact = {
      generation,
      url,
      realm: card.realm,
      type: card.type,
      kind: 'write',
      changed: all,
      old: old?.doc,
      new: doc,
    };
    this.facts.push(fact);
    this.#owner(row, old?.doc, created);
    this.#match(fact);
    this.#notify([row], generation);
    return generation;
  }

  /** An owner's key for a rule: the linked log, or its value for each part of the join key. */
  #keyOf(r: LoweredRule, doc: Doc | undefined): string | null {
    if (r.source === 'log') return canon(get(doc, r.logField!) ?? null);
    if (!r.joinKeys.length) return null;
    return r.joinKeys
      .map((k) => canon(get(doc, k.ownerPath) ?? null))
      .join('\u0001');
  }

  /** Owner lifecycle: a watch per rule, re-keyed when the owner's own key moves. */
  #owner(row: Row, old: Doc | undefined, created: boolean) {
    for (const r of this.rules.values()) {
      if (r.ownerType !== row.type) continue;
      const k = wkey(row.url, r.id);
      const key = this.#keyOf(r, row.doc);
      let w = this.watches.get(k);
      if (!w) {
        if (this.#f.noOwnerCreate && created) continue;
        w = {
          owner: row.url,
          rule: r.id,
          key,
          value: null,
          computedGeneration: 0,
          fingerprint: r.fingerprint,
          pendingSince: null,
          dirtyGeneration: 0,
          reason: null,
          validUntil: null,
          error: null,
          lastRunAt: null,
          threshold: null,
        };
        this.watches.set(k, w);
        this.#mark(w, 'owner-created');
        continue;
      }
      if (this.#f.ownerKeyChangeIgnored) continue;
      if (
        [...r.ownerPaths, ...r.ownerReads].some(
          (p) => !same(get(old, p), get(row.doc, p)),
        )
      ) {
        w.key = key;
        this.#mark(w, 'owner-key');
      }
    }
  }

  // -- matching -------------------------------------------------------------

  #mark(w: Watch, reason: string) {
    const r = this.rules.get(w.rule)!;
    if (
      this.#f.lagDropsLast &&
      r.lag.kind === 'period' &&
      w.lastRunAt !== null &&
      this.now - w.lastRunAt < r.lag.ms
    )
      return;
    if (w.pendingSince === null) {
      w.pendingSince = this.now;
      w.reason = reason;
    }
    // A reader already due to pull has been behind since a field beneath it was marked.
    const since = this.#pullDue.get(wkey(w.owner, w.rule));
    if (since !== undefined && since < w.pendingSince) w.pendingSince = since;
    w.dirtyGeneration = this.generation;
    const kind = this.#lagKind(r);
    if (kind === 'zero') this.#due.add(wkey(w.owner, w.rule));
    if (r.lag.kind === 'downstream' && !this.#f.downstreamDoesNotWakeReader)
      this.#markReaders(w);
  }

  /**
   * A downstream field refreshes when its reader is due. So a mark on it makes
   * the readers whose key matches its card due to pull, each by its own lag:
   * an at-once reader now, a period reader when its period has passed since
   * the first such mark, a downstream reader passes it up. A `read` reader is
   * left to the read, which walks beneath it. The reader is not marked: the
   * pulled refresh lands as a fact and wakes it, or not, by its key, interest
   * and threshold like any other change.
   */
  #markReaders(w: Watch) {
    const row = this.rows.get(w.owner);
    if (!row) return;
    for (const x of this.rules.values()) {
      if (
        !x.reads.includes(w.rule) ||
        x.source !== 'cards' ||
        x.queriedType !== row.type ||
        x.lag.kind === 'read'
      )
        continue;
      const sets = x.joinKeys.map(
        (k) => new Set(keysOf(row.doc, k.queriedPath)),
      );
      for (const [rk, rw] of this.watches) {
        if (rw.rule !== x.id) continue;
        if (x.joinKey) {
          if (rw.key === null) continue;
          const parts = rw.key.split('\u0001');
          if (!parts.every((part, i) => sets[i].has(part))) continue;
        }
        const kind = this.#lagKind(x);
        if (kind === 'downstream') this.#markReaders(rw);
        else {
          if (!this.#pullDue.has(rk)) this.#pullDue.set(rk, this.now);
          if (kind === 'zero') this.#due.add(rk);
        }
      }
    }
  }

  #lagKind(r: LoweredRule) {
    if (r.lag.kind === 'period' && this.#f.lagRefreshesEarly) return 'zero';
    if (r.lag.kind === 'downstream' && this.#f.downstreamRunsAlone)
      return 'zero';
    return r.lag.kind;
  }

  #match(fact: Fact) {
    const plural = !this.#f.noPluralKeyMatch;
    for (const r of this.rules.values()) {
      if (r.source !== 'cards' || r.queriedType !== fact.type) continue;
      if (r.ownerRealm !== fact.realm && this.#f.crossRealmNotMatched) continue;
      const touched =
        fact.kind === 'delete' ||
        !fact.old ||
        r.readsPaths.some((p) => fact.changed.includes(p.split('.')[0]));
      if (!touched) continue;
      if (!r.joinKey) {
        for (const w of this.watches.values())
          if (w.rule === r.id)
            this.#wake(r, w, fact, this.#reason(fact, false));
        continue;
      }
      // An owner matches when, for the old document or for the new one, every
      // part of its key is among the values the document holds for that part.
      const sets = (doc: Doc | undefined) =>
        r.joinKeys.map((k) => new Set(keysOf(doc, k.queriedPath, plural)));
      const oldSets = this.#f.noOldKeyMatch ? null : sets(fact.old);
      const newSets = sets(fact.new);
      const moved =
        !!fact.old &&
        !!fact.new &&
        r.joinKeys.some(
          (k) =>
            !same(
              keysOf(fact.old, k.queriedPath, plural),
              keysOf(fact.new, k.queriedPath, plural),
            ),
        );
      const hit = (parts: string[], ss: Set<string>[] | null) =>
        !!ss && parts.every((part, i) => ss[i].has(part));
      for (const w of this.watches.values()) {
        if (w.rule !== r.id || w.key === null) continue;
        const parts = w.key.split('\u0001');
        if (hit(parts, oldSets) || hit(parts, newSets))
          this.#wake(r, w, fact, this.#reason(fact, moved));
      }
    }
    // A BXL computed that reads a linked card re-runs when that card changes a field it reads.
    if (fact.kind === 'delete' || this.#f.linkComputedNotRerun) return;
    for (const [type, spec] of Object.entries(this.schema))
      for (const f of Object.values(spec.fields)) {
        if (f.kind !== 'bxl') continue;
        for (const dep of f.deps ?? []) {
          const [linkField, read] = dep.split('.');
          if (
            !read ||
            spec.fields[linkField]?.link !== fact.type ||
            !fact.changed.includes(read)
          )
            continue;
          for (const row of [...this.rows.values()])
            if (row.type === type && row.doc[linkField] === fact.url)
              this.#recompute(row);
        }
      }
  }

  /**
   * After the key test: mark the watch unless the change cannot affect its
   * result. Interest: the owner's standing scan is the rule's whole filter with
   * its `$this` values bound; a row outside it before and after the change is
   * outside the scan. Threshold: for a rule with a limit whose result is full
   * and up to date, a row whose old and new sort values both come after the
   * last row kept stays outside the page.
   */
  #wake(r: LoweredRule, w: Watch, fact: Fact, reason: string) {
    const count = (this.asleep[r.id] ??= {
      woken: 0,
      byInterest: 0,
      byThreshold: 0,
    });
    const verdict = this.#asleep(r, w, fact);
    if (verdict) {
      count[verdict]++;
      return;
    }
    count.woken++;
    this.#mark(w, reason);
  }

  #asleep(
    r: LoweredRule,
    w: Watch,
    fact: Fact,
  ): 'byInterest' | 'byThreshold' | null {
    const owner = this.rows.get(w.owner)?.doc;
    if (!owner) return null;
    // An owner that reads nothing: as before, every change marks it.
    if (r.ownerPaths.some((p) => get(owner, p) == null)) return null;
    // A filter on the date is only trusted for the day the field was computed on.
    const dated = r.usesToday && w.validUntil !== this.day + 1;
    if (r.filter && !dated) {
      const passes = (doc: Doc | undefined) =>
        !!doc && matchesFilter(r.filter, doc, owner, this.day);
      const before = this.#f.interestIgnoresOld ? false : passes(fact.old);
      if (!before && !passes(fact.new)) return 'byInterest';
    }
    if (r.limit === undefined || !r.sort || !w.threshold) return null;
    // While a change is pending the result may have moved past the threshold.
    if (w.pendingSince !== null && !this.#f.thresholdWhilePending) return null;
    if (w.threshold.members < r.limit) return null;
    const { by, direction } = r.sort;
    const score = w.threshold.score;
    const reaches = (doc: Doc | undefined) => {
      if (!doc) return false;
      const c = compareSort(get(doc, by), score, direction);
      return this.#f.thresholdSkipsTies ? c < 0 : c <= 0;
    };
    const before = this.#f.thresholdIgnoresOld ? false : reaches(fact.old);
    if (!before && !reaches(fact.new)) return 'byThreshold';
    return null;
  }

  #reason(fact: Fact, moved: boolean) {
    if (fact.kind === 'refresh' || fact.kind === 'computed')
      return 'read-field';
    if (fact.kind === 'delete') return 'delete';
    if (!fact.old) return 'create';
    return moved ? 'key-move' : 'read-field';
  }

  /** Re-derive one row's computeds from its file, and patch it if they moved. */
  #recompute(row: Row) {
    const card = this.files.get(row.url);
    if (!card) return;
    const { doc, validUntil } = this.derive(card, false, row.doc);
    this.#overlay(row.url, doc);
    row.validUntil = validUntil;
    const changed = Object.keys(doc).filter((k) => !same(doc[k], row.doc[k]));
    if (!changed.length) return;
    const old = row.doc;
    row.doc = doc;
    row.generation = ++this.generation;
    const fact: Fact = {
      generation: row.generation,
      url: row.url,
      realm: row.realm,
      type: row.type,
      kind: 'computed',
      changed,
      old,
      new: doc,
    };
    this.facts.push(fact);
    this.#owner(row, old, false);
    this.#match(fact);
    this.#notify([row], row.generation);
  }

  // -- refresh --------------------------------------------------------------

  /** What a rule gives for one owner, read from the index rows as they are now. */
  evaluate(
    r: LoweredRule,
    owner: Doc,
  ): { value: Json; usedToday: boolean; threshold?: Threshold } {
    const used = { today: false };
    const ctx = this.#ctx(used);
    if (r.ownerPaths.some((p) => get(owner, p) == null))
      return { value: this.#f.emptyReadsZero ? 0 : null, usedToday: false };
    let rows: Doc[];
    if (r.source === 'log') {
      rows = (this.logs.get(get(owner, r.logField!)) ?? []).filter((l) =>
        matchesFilter(r.filter, l, owner, this.day),
      );
    } else {
      rows = [...this.rows.values()]
        .filter(
          (x) =>
            x.type === r.queriedType &&
            x.realm === r.queriedRealm &&
            matchesFilter(r.filter, x.doc, owner, this.day),
        )
        .sort((a, b) => (a.url < b.url ? -1 : 1))
        .map((x) => ({ url: x.url, ...x.doc }));
    }
    rows = pageOf(rows, r.sort, this.#f.limitNotApplied ? undefined : r.limit);
    const threshold =
      r.limit !== undefined && r.sort
        ? {
            score: rows.length
              ? (get(rows[rows.length - 1], r.sort.by) ?? null)
              : null,
            members: rows.length,
          }
        : undefined;
    if (r.transform === undefined)
      return { value: rows.length, usedToday: r.usesToday, threshold };
    const picked = rows.map((row) =>
      Object.fromEntries([
        ['url', row.url],
        ...r.select.map((p) => [p, get(row, p) ?? null]),
      ]),
    );
    return {
      value: this.#o.transforms(r.transform, picked, owner, ctx) ?? null,
      usedToday: used.today || r.usesToday,
      threshold,
    };
  }

  /** Compute a refresh without applying it. `land` applies it, unless something newer got there first. */
  begin(k: string): {
    key: string;
    readGeneration: number;
    /** The rule as it was when this refresh read, so a threshold from an older rule is not kept. */
    fingerprint: string;
    value?: Json;
    usedToday?: boolean;
    threshold?: Threshold;
    error?: string;
  } | null {
    const w = this.watches.get(k);
    const row = w && this.rows.get(w.owner);
    if (!w || !row) return null;
    const r = this.rules.get(w.rule)!;
    this.refreshRuns++;
    try {
      return {
        key: k,
        readGeneration: this.generation,
        fingerprint: r.fingerprint,
        ...this.evaluate(r, row.doc),
      };
    } catch (e) {
      return {
        key: k,
        readGeneration: this.generation,
        fingerprint: r.fingerprint,
        error: String((e as Error).message ?? e),
      };
    }
  }

  land(
    t: NonNullable<ReturnType<Kernel['begin']>>,
    via: RefreshEvent['via'],
    batch?: Row[],
  ): boolean {
    const w = this.watches.get(t.key);
    const row = w && this.rows.get(w.owner);
    if (!w || !row) return false;
    const r = this.rules.get(w.rule)!;
    const ev: RefreshEvent = {
      watch: t.key,
      rule: r.id,
      via,
      now: this.now,
      pendingSince: w.pendingSince,
      reason: w.reason,
      drain: this.drains,
      applied: false,
    };
    this.refreshEvents.push(ev);
    if (w.computedGeneration > t.readGeneration && !this.#f.staleRefreshWins)
      return false;
    w.lastRunAt = this.now;
    if (t.error !== undefined) {
      w.error = t.error;
      this.#threshold(w, null);
      if (w.dirtyGeneration <= t.readGeneration) w.pendingSince = null;
      return false;
    }
    w.error = null;
    w.validUntil = t.usedToday ? this.day + 1 : null;
    const current =
      w.dirtyGeneration <= t.readGeneration || this.#f.staleRefreshWins;
    if (current) {
      w.pendingSince = null;
      w.reason = null;
    }
    // Kept only from a refresh that leaves the field up to date, under the rule as it is now.
    this.#threshold(
      w,
      current && t.fingerprint === r.fingerprint ? (t.threshold ?? null) : null,
    );
    if (same(w.value, t.value) && !this.#f.equalStillWrites) {
      w.computedGeneration = Math.max(w.computedGeneration, t.readGeneration);
      return false;
    }
    const old = clone(row.doc);
    w.value = clone(t.value);
    row.doc[r.field] = clone(t.value);
    const picked = this.#f.pickNotRerun ? [] : this.#pick(row.type, row.doc);
    const generation = ++this.generation;
    w.computedGeneration = generation;
    row.generation = generation;
    if (this.#f.refreshRewritesFile)
      this.fileVersions.set(row.url, (this.fileVersions.get(row.url) ?? 0) + 1);
    const fact: Fact = {
      generation,
      url: row.url,
      realm: row.realm,
      type: row.type,
      kind: 'refresh',
      changed: [r.field, ...picked],
      old,
      new: clone(row.doc),
    };
    this.facts.push(fact);
    this.#match(fact);
    ev.applied = true;
    if (batch) batch.push(row);
    else this.#notify([row], generation);
    return true;
  }

  #threshold(w: Watch, next: Threshold | null) {
    if (this.#f.thresholdStale) {
      const k = wkey(w.owner, w.rule);
      if (this.#thresholdSet.has(k)) return;
      if (next) this.#thresholdSet.add(k);
    }
    w.threshold = next ? clone(next) : null;
  }

  #run(k: string, via: RefreshEvent['via'], batch?: Row[]) {
    const w = this.watches.get(k);
    if (!w) return;
    const r = this.rules.get(w.rule)!;
    this.#pullDue.delete(k);
    if (via !== 'read' && !this.#f.downstreamNeverRuns) this.#pull(r, batch);
    const t = this.begin(k);
    if (!t) return;
    if (t.error !== undefined && this.#f.failureBlocksOthers)
      throw new Error(t.error);
    this.land(t, via, batch);
  }

  /** Before a reader runs: bring up the pending downstream fields it reads, lowest first. */
  #pull(r: LoweredRule, batch?: Row[]) {
    for (const id of r.reads) {
      const lower = this.rules.get(id)!;
      if (lower.lag.kind !== 'downstream') continue;
      this.#pull(lower, batch);
      for (const [k, w] of this.watches)
        if (w.rule === id && w.pendingSince !== null) {
          const t = this.begin(k);
          if (t) this.land(t, 'pull', batch);
        }
    }
  }

  /**
   * A reader due to pull, with no change of its own: bring up the downstream
   * fields beneath it. If what they land wakes it, it runs in this drain, its
   * change dated from when the pull became due so a period is not served twice.
   */
  #pullOnly(k: string, batch: Row[]) {
    const since = this.#pullDue.get(k)!;
    this.#pullDue.delete(k);
    const w = this.watches.get(k)!;
    const r = this.rules.get(w.rule)!;
    this.#pull(r, batch);
    if (w.pendingSince === null) return;
    w.pendingSince = Math.min(w.pendingSince, since);
    this.#due.add(k);
  }

  /** Run everything that is due, lowest level first, each field once. */
  drain() {
    this.drains++;
    let guard = 0;
    try {
      while (this.#due.size && guard++ < 10_000) {
        const due = [...this.#due].filter((k) => this.watches.has(k));
        this.#due.clear();
        if (!due.length) break;
        const levelOf = (k: string) =>
          this.rules.get(this.watches.get(k)!.rule)!.level;
        const pick = this.#f.cascadeRepeatsLevel
          ? Math.max(...due.map(levelOf))
          : Math.min(...due.map(levelOf));
        const batch: Row[] = [];
        for (const k of due) {
          if (levelOf(k) !== pick) this.#due.add(k);
          else if (this.watches.get(k)!.pendingSince !== null)
            this.#run(k, 'due', batch);
          else if (this.#pullDue.has(k)) this.#pullOnly(k, batch);
        }
        if (batch.length) this.#notify(batch, this.generation);
      }
    } catch {
      this.#due.clear();
    }
  }

  /** Move the clock. Period fields whose oldest pending change is as old as their lag become due. */
  tick(now: number) {
    this.now = now;
    const day = Math.floor(now / DAY);
    if (day !== this.day) {
      this.day = day;
      if (!this.#f.sweepSkipped) this.sweep();
    }
    for (const [k, w] of this.watches) {
      const r = this.rules.get(w.rule)!;
      if (w.pendingSince === null) continue;
      const kind = this.#lagKind(r);
      if (
        kind === 'zero' ||
        (kind === 'period' && w.pendingSince + r.lag.ms <= now)
      )
        this.#due.add(k);
    }
    for (const [k, since] of this.#pullDue) {
      const w = this.watches.get(k);
      if (!w) {
        this.#pullDue.delete(k);
        continue;
      }
      const r = this.rules.get(w.rule)!;
      if (this.#lagKind(r) === 'zero' || since + r.lag.ms <= now)
        this.#due.add(k);
    }
    this.drain();
  }

  /** The daily sweep: re-derive what read the date and has expired. */
  sweep() {
    for (const row of [...this.rows.values()])
      if (row.validUntil !== null && row.validUntil <= this.day)
        this.#recompute(row);
    for (const [k, w] of this.watches)
      if (w.validUntil !== null && w.validUntil <= this.day) {
        this.#mark(w, 'date');
        const kind = this.rules.get(w.rule)!.lag.kind;
        if (kind === 'zero' || kind === 'period') this.#due.add(k);
      }
  }

  /**
   * Refresh on read: bring up every pending field beneath the card's
   * query-filled fields, lowest level first, then those fields.
   */
  readFresh(
    url: string,
    fields?: string[],
  ): { generation: number; ran: number } {
    const before = this.refreshRuns;
    const targets = [...this.watches.values()].filter(
      (w) =>
        w.owner === url &&
        (!fields || fields.includes(this.rules.get(w.rule)!.field)),
    );
    const beneath = new Set<string>();
    const walk = (id: string) => {
      for (const lower of this.rules.get(id)!.reads)
        if (!beneath.has(lower)) {
          beneath.add(lower);
          walk(lower);
        }
    };
    if (!this.#f.readSkipsLowerLevel) targets.forEach((w) => walk(w.rule));
    const batch: Row[] = [];
    const ordered = [...beneath].sort(
      (a, b) => this.rules.get(a)!.level - this.rules.get(b)!.level,
    );
    for (const id of ordered)
      for (const [k, w] of this.watches)
        if (w.rule === id && w.pendingSince !== null)
          this.#run(k, 'read', batch);
    for (const w of targets.sort(
      (a, b) => this.rules.get(a.rule)!.level - this.rules.get(b.rule)!.level,
    ))
      if (w.pendingSince !== null || this.#f.readRefreshesUnpending)
        this.#run(wkey(w.owner, w.rule), 'read', batch);
    if (batch.length) this.#notify(batch, this.generation);
    this.drain();
    return { generation: this.generation, ran: this.refreshRuns - before };
  }

  /** A freezing write: refresh the field on read, then copy its value into a stored field. */
  freeze(url: string, field: string, into: string) {
    if (!this.#f.freezeBeforeRefresh) this.readFresh(url, [field]);
    const card = this.files.get(url);
    const row = this.rows.get(url);
    if (!card || !row) return;
    this.write({
      ...card,
      fields: { ...card.fields, [into]: clone(row.doc[field]) },
    });
  }

  // -- the index pass -------------------------------------------------------

  /** A pass reads the authored file now and commits later. */
  passStart(url: string) {
    const card = this.files.get(url);
    if (!card) return null;
    const { doc, validUntil } = this.derive(card, true);
    const linked = Object.entries(this.schema[card.type]?.fields ?? {})
      .filter(([, f]) => f.link)
      .map(([n]) => card.fields[n])
      .filter((u) => typeof u === 'string');
    return {
      url,
      start: this.generation,
      doc,
      validUntil,
      linked: linked as string[],
    };
  }

  /** Returns 'revisit' when the card, or a card it read, was written after the pass began. */
  passCommit(
    p: NonNullable<ReturnType<Kernel['passStart']>>,
  ): 'revisit' | 'same' | 'written' | 'gone' {
    const row = this.rows.get(p.url);
    if (!row || !this.files.has(p.url)) return 'gone';
    const urls = new Set([p.url, ...p.linked]);
    if (
      !this.#f.passRevertsStoredField &&
      this.facts.some(
        (f) =>
          f.generation > p.start &&
          urls.has(f.url) &&
          (f.kind === 'write' || f.kind === 'computed' || f.kind === 'delete'),
      )
    )
      return 'revisit';
    const doc = clone(p.doc);
    if (!this.#f.passErasesValue) this.#overlay(p.url, doc);
    row.validUntil = p.validUntil;
    if (same(doc, row.doc)) return 'same';
    const old = row.doc;
    row.doc = doc;
    row.generation = ++this.generation;
    const changed = [
      ...new Set([...Object.keys(doc), ...Object.keys(old)]),
    ].filter((k) => !same(doc[k], old[k]));
    const fact: Fact = {
      generation: row.generation,
      url: row.url,
      realm: row.realm,
      type: row.type,
      kind: 'index',
      changed,
      old,
      new: doc,
    };
    this.facts.push(fact);
    this.#match({ ...fact, kind: 'computed' });
    this.#notify([row], row.generation);
    return 'written';
  }

  // -- code -----------------------------------------------------------------

  /** A rule change re-runs its fields. New rules get watches, removed ones lose them. */
  setSchema(schema: Schema) {
    this.schema = schema;
    const l = lowerSchema(schema, this.#o);
    const old = this.rules;
    this.rules = l.rules;
    this.refused = l.refused;
    for (const [k, w] of this.watches) {
      const r = this.rules.get(w.rule);
      if (!r) {
        this.watches.delete(k);
        const row = this.rows.get(w.owner);
        if (row) delete row.doc[old.get(w.rule)!.field];
      } else if (
        r.fingerprint !== w.fingerprint &&
        !this.#f.ruleChangeIgnored
      ) {
        w.fingerprint = r.fingerprint;
        w.key = this.#keyOf(r, this.rows.get(w.owner)?.doc);
        this.#threshold(w, null);
        this.#mark(w, 'rule-change');
      }
    }
    for (const row of this.rows.values()) this.#owner(row, row.doc, true);
    this.#notices.push({
      urls: [],
      types: [...new Set([...l.rules.values()].map((r) => r.ownerType))],
      generation: this.generation,
      kind: 'code',
    });
  }

  /** A template-only edit. Nothing is re-derived. */
  templateChange(type: string) {
    if (this.#f.templateRerunsRules)
      for (const [k, w] of this.watches)
        if (this.rules.get(w.rule)!.ownerType === type) {
          this.#mark(w, 'template');
          this.#due.add(k);
        }
    this.#emit({
      urls: [],
      types: [type],
      generation: this.generation,
      kind: 'code',
    });
  }

  // -- notices and status ---------------------------------------------------

  #notify(rows: Row[], generation: number) {
    const n: Notice = {
      urls: [...new Set(rows.map((r) => r.url))],
      types: [...new Set(rows.map((r) => r.type))],
      generation,
      kind: 'data',
    };
    if (this.#f.noticeCarriesValue)
      (n as Notice & { values: unknown }).values = rows.map((r) => r.doc);
    this.#emit(n);
  }

  #emit(n: Notice) {
    this.#notices.push(n);
    this.#o.onNotice?.(n);
  }

  takeNotices(): Notice[] {
    return this.#notices.splice(0);
  }

  /** What a client reads: the row's document and the generation it is as of. */
  read(url: string): { doc: Doc; generation: number } | null {
    const row = this.rows.get(url);
    return row ? { doc: clone(row.doc), generation: this.generation } : null;
  }

  /**
   * Whether a field may be showing an old answer: it has a change pending, or
   * a query-filled field it reads, on a card its query matches, does. A
   * `read` field over `downstream` totals is behind as soon as one of those
   * totals has a change pending, though nothing has marked the field itself.
   */
  behind(owner: string, field: string, seen = new Set<string>()): boolean {
    const row = this.rows.get(owner);
    const r = row && this.rules.get(`${row.type}.${field}`);
    const w = r && this.watches.get(wkey(owner, r.id));
    if (!row || !r || !w) return false;
    if (w.pendingSince !== null) return true;
    if (this.#f.behindIgnoresLower) return false;
    if (seen.has(w.owner + r.id)) return false;
    seen.add(w.owner + r.id);
    for (const id of r.reads) {
      const lower = this.rules.get(id)!;
      for (const x of this.rows.values())
        if (
          x.type === r.queriedType &&
          x.realm === r.queriedRealm &&
          (r.filterOnFilled ||
            matchesFilter(r.filter, x.doc, row.doc, this.day)) &&
          this.behind(x.url, lower.field, seen)
        )
          return true;
    }
    return false;
  }

  status() {
    return [...this.watches.values()].map((w) => {
      const r = this.rules.get(w.rule)!;
      return {
        owner: w.owner,
        field: r.field,
        lag: r.lag,
        pending: w.pendingSince !== null,
        behind: this.behind(w.owner, r.field),
        pendingSince: w.pendingSince,
        behindMs:
          w.pendingSince !== null && r.lag.kind === 'period'
            ? Math.max(0, this.now - w.pendingSince - r.lag.ms)
            : 0,
        lastRunAt: w.lastRunAt,
        error: w.error,
        generation: w.computedGeneration,
      };
    });
  }
}

/** A tab's copy of a card: unsaved fields keep the user's text through any notice. */
export class ClientCopy {
  url: string;
  doc: Doc;
  base: number;
  unsaved: Doc = {};
  conflict: string[] = [];
  overwrite = false;
  constructor(url: string, doc: Doc, generation: number) {
    this.url = url;
    this.doc = clone(doc);
    this.base = generation;
  }
  edit(field: string, value: Json) {
    this.unsaved[field] = clone(value);
    this.doc[field] = clone(value);
  }
  /** A re-read after a notice: every field but the unsaved ones takes the server's value. */
  apply(doc: Doc, generation: number) {
    const keep = this.overwrite ? {} : this.unsaved;
    this.doc = { ...clone(doc), ...clone(keep) };
    if (this.overwrite) this.unsaved = {};
    if (!Object.keys(this.unsaved).length) this.base = generation;
  }
  save(kernel: Kernel) {
    if (!Object.keys(this.unsaved).length) return null;
    const res = kernel.save(this.url, this.unsaved, this.base);
    if (res.ok) {
      this.unsaved = {};
      this.conflict = [];
      this.base = res.generation;
    } else this.conflict = res.fields;
    return res;
  }
  /** After a conflict: keep mine and save over, or take theirs. */
  resolve(kernel: Kernel, mine: boolean) {
    const now = kernel.read(this.url);
    if (!now) return;
    if (!mine) for (const f of this.conflict) delete this.unsaved[f];
    this.conflict = [];
    this.doc = { ...now.doc, ...clone(this.unsaved) };
    this.base = now.generation;
  }
}
