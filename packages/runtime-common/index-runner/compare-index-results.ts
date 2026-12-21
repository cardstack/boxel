import type { BrokenLinkSummary } from '../index.ts';

// How one URL's two index results compare. The shadow job and the row-parity
// test helper share this one comparison: the browser producer's result is the
// reference, and the Node producer's is checked against it.
//
//   match       every column agrees, apart from allowed differences
//   mismatch    some difference has no allowed-difference code
//   superseded  the two results weren't built from the same inputs: the
//               source content hashes differ, the Node result read outside
//               the snapshot, or it read a card in another realm whose row
//               is newer than the browser's row
//   timeout     the Node producer ran out of time
//   rejected    the Node producer refused the card's definition
export type IndexResultVerdict =
  | 'match'
  | 'mismatch'
  | 'superseded'
  | 'timeout'
  | 'rejected';

// The intended differences between the producers. Each is reported on its
// difference and never folded silently into a match.
export type AllowedDifferenceCode =
  // The Node result is `null` where a JavaScript try/catch returned fallback
  // text.
  | 'fallback-null'
  // The Node result is `null` where the browser render failed on a computed
  // cycle.
  | 'computed-cycle'
  // A module in the browser's `deps` that the Node `deps` leaves out and its
  // `relationship_deps` covers.
  | 'narrower-index-edge'
  // A broken link the Node producer found in a link the render never loaded.
  | 'extra-broken-links'
  // A module in the browser's `deps` that no definition the card reaches,
  // its linked cards' included, imports statically: a bug in today's
  // dependency tracking rather than a mismatch.
  | 'browser-overcapture'
  // A difference in a computed field translated from JavaScript whose value
  // a read reached that JavaScript sees as `undefined` and BXL as `null`: a
  // field the card's file omits, optional chaining through an empty link or
  // compound field, or an index past the end of a list. The two coerce it
  // differently: `price + tax` is `NaN`, stored as `null`, where BXL gives
  // `price`, and a template literal prints "undefined" where BXL prints
  // "null". BXL has no `undefined`, and adding one would change the value
  // model every formula sees.
  | 'undefined-read'
  // A difference in a result that read outside the snapshot.
  | 'off-snapshot-read'
  // A difference in a result that read a card in another realm on this
  // server whose row was written after the browser's row. A pass re-indexes
  // only its own realm, so the browser's row may have been built from an
  // older version of that card.
  | 'stale-cross-realm-read';

export type IndexResultColumn =
  | 'pristine_doc'
  | 'search_doc'
  | 'types'
  | 'display_names'
  | 'deps'
  | 'relationship_deps'
  | 'diagnostics.brokenLinks'
  | 'error_doc'
  | 'source_content_hash';

// One difference between the two results. It says where the results differ,
// never what either holds there, so differences are safe to log and store.
export interface IndexResultDifference {
  column: IndexResultColumn;
  // Where in the column, as a JSON path such as
  // `data.attributes.items[1].name`, or '' for the column as a whole. For
  // `diagnostics.brokenLinks`, the broken link's field name.
  path: string;
  // The dependency the difference is about, for `deps` and
  // `relationship_deps`, or the broken link's reference: a module or card
  // URL, never a field value.
  url?: string;
  code?: AllowedDifferenceCode;
  // The key holds `null` on one side and is absent on the other. No query
  // tells the two apart, but it is still a mismatch: it means a producer took
  // a stored field from somewhere other than the file.
  nullVersusAbsent?: true;
}

export interface IndexResultComparison {
  verdict: IndexResultVerdict;
  differences: IndexResultDifference[];
}

// A card result as compared: the `boxel_index` columns a producer's result
// becomes.
export interface ComparedCardResult {
  kind: 'card';
  // Hash of the bytes the result was built from; null when unknown.
  sourceContentHash: string | null;
  serialized: unknown;
  searchDoc: unknown;
  types: string[] | null;
  displayNames: string[] | null;
  deps: string[];
  // The links part of `relationship_deps`, as the worker extracts them from
  // the serialized document. Compared when either side supplies them.
  relationshipLinks?: string[];
  brokenLinks: BrokenLinkSummary[];
  // On the browser's result, when the visit wrote its committed row: the
  // row's `diagnostics.indexedAt`, not its `indexed_at` column, which a
  // render-only restamp moves without a new visit. Absent when unknown, and
  // then every cross-realm read counts as newer.
  writtenAt?: number;
}

export interface ComparedCardError {
  kind: 'error';
  sourceContentHash: string | null;
  // The error's kind. Its message may differ between producers. `code` is a
  // typed marker that says how it failed, such as `stack-overflow`.
  error: { type: string; status: number; code?: string };
  deps: string[];
  // See `ComparedCardResult.writtenAt`.
  writtenAt?: number;
}

// What only the Node producer reports.
export interface NodeIndexResultFacts {
  // The module part of the Node row's `relationship_deps`: the static import
  // graph of the definitions the card reaches.
  renderEdgeModules?: string[];
  // Fields that evaluated to `null` for a reason row parity allows, by field
  // path as the search doc spells it, such as `address.city`.
  nulledFields?: {
    field: string;
    reason: 'fallback-null' | 'computed-cycle';
  }[];
  // Computed fields translated from JavaScript whose value a read reached
  // that JavaScript sees as `undefined` and BXL as `null` (see
  // `undefined-read`), by field path as the search doc spells it, with no
  // array indices: `items.total` for a computed in each `containsMany`
  // element. Such a read reaches a value when a `js_*` conversion or
  // operator took it, which treats `undefined` and `null` differently, or
  // when the body returned it, directly or through another computed field; a
  // read only through `??`, `||` or a truthiness test doesn't. A difference
  // at such a field, or inside its value, is `undefined-read` when its values
  // differ the way `undefined` and `null` make them differ
  // (`isUndefinedReadDivergence`).
  undefinedReads?: string[];
  // Cards read from outside the snapshot, such as from another server.
  offSnapshotReads?: string[];
  // Cards read from the committed rows of another realm on this server, each
  // with when its row became visible to other realms, on the clock of the
  // browser result's `writtenAt`. Null when the card has no row, which the
  // browser can't have read an older version of either.
  crossRealmReads?: readonly { id: string; writtenAt: number | null }[];
}

export type BrowserIndexResult = ComparedCardResult | ComparedCardError;

export type NodeIndexResult =
  | ((ComparedCardResult | ComparedCardError) & NodeIndexResultFacts)
  | { kind: 'timeout' }
  | { kind: 'rejected' };

export interface CompareIndexResultsOptions {
  // Every module reachable through the static import graph of any definition
  // the card reaches, its linked cards' included. A module the browser loaded
  // that isn't in it is `browser-overcapture`. It must hold every module in
  // the Node result's render edge, which is a part of it.
  staticImportGraph: ReadonlySet<string>;
  // Whether a dependency names a module rather than a card or a file. A dep's
  // spelling can't settle it: a card in another realm is spelled without an
  // extension, as a module is.
  isModule(dep: string): boolean;
}

export function compareIndexResults(
  browser: BrowserIndexResult,
  node: NodeIndexResult,
  options: CompareIndexResultsOptions,
): IndexResultComparison {
  if (node.kind === 'timeout' || node.kind === 'rejected') {
    return { verdict: node.kind, differences: [] };
  }
  let outsideGraph = (node.renderEdgeModules ?? []).filter(
    (module) => !options.staticImportGraph.has(module),
  );
  if (outsideGraph.length > 0) {
    throw new Error(
      `compareIndexResults: staticImportGraph is missing modules the Node render edge holds: ${outsideGraph.join(', ')}`,
    );
  }
  // An error result has no source behind it, so only two card results must
  // both carry the hash.
  let bothCards = browser.kind === 'card' && node.kind === 'card';
  if (
    (bothCards ||
      (browser.sourceContentHash != null && node.sourceContentHash != null)) &&
    browser.sourceContentHash !== node.sourceContentHash
  ) {
    return {
      verdict: 'superseded',
      differences: [{ column: 'source_content_hash', path: '' }],
    };
  }

  let differences: IndexResultDifference[] = [];
  if (browser.kind === 'card' && node.kind === 'card') {
    let allowances: FieldAllowances = {
      fallbacks: new Set(
        (node.nulledFields ?? [])
          .filter(({ reason }) => reason === 'fallback-null')
          .flatMap(({ field }) => documentPaths(field)),
      ),
      undefinedReads: (node.undefinedReads ?? []).flatMap(documentPaths),
    };
    let diff = (column: IndexResultColumn, a: unknown, b: unknown) =>
      diffJSON(column, '', '', a, b, allowances, differences);
    diff('pristine_doc', browser.serialized, node.serialized);
    diff('search_doc', browser.searchDoc, node.searchDoc);
    diff('types', browser.types, node.types);
    diff('display_names', browser.displayNames, node.displayNames);
    differences.push(
      ...compareDeps(browser.deps, node, options),
      ...compareRelationshipLinks(browser, node),
      ...compareBrokenLinks(browser.brokenLinks, node.brokenLinks),
    );
  } else {
    differences.push(...compareErrors(browser, node));
    if (browser.kind === 'error' && node.kind === 'error') {
      differences.push(...compareDeps(browser.deps, node, options));
    }
  }

  // The Node producer reports which reads it made, not which values they
  // fed, so every difference in a result with such a read traces to it.
  let readCode = readCodeFor(browser.writtenAt, node);
  if (readCode) {
    for (let difference of differences) {
      difference.code ??= readCode;
    }
  }

  return { verdict: verdictFor(differences), differences };
}

// Where a field, given by its search-doc path, sits in each compared document.
function documentPaths(field: string): string[] {
  let segments = field.split('.');
  return [
    `search_doc:${segments.reduce(joinKey, '')}`,
    `pristine_doc:${segments.reduce(joinKey, 'data.attributes')}`,
  ];
}

function readCodeFor(
  rowWrittenAt: number | undefined,
  node: NodeIndexResultFacts,
): AllowedDifferenceCode | undefined {
  if (node.offSnapshotReads?.length) {
    return 'off-snapshot-read';
  }
  let stale = node.crossRealmReads?.some(
    ({ writtenAt }) =>
      writtenAt !== null &&
      (rowWrittenAt === undefined || writtenAt > rowWrittenAt),
  );
  return stale ? 'stale-cross-realm-read' : undefined;
}

function verdictFor(differences: IndexResultDifference[]): IndexResultVerdict {
  if (
    differences.some(
      (d) =>
        d.code === 'off-snapshot-read' || d.code === 'stale-cross-realm-read',
    )
  ) {
    return 'superseded';
  }
  return differences.some((d) => !d.code) ? 'mismatch' : 'match';
}

function compareErrors(
  browser: BrowserIndexResult,
  node: (ComparedCardResult | ComparedCardError) & NodeIndexResultFacts,
): IndexResultDifference[] {
  if (browser.kind === 'error' && node.kind === 'error') {
    let { type, status, code } = browser.error;
    return type === node.error.type &&
      status === node.error.status &&
      code === node.error.code
      ? []
      : [{ column: 'error_doc', path: '' }];
  }
  // Today's render recurses through a computed cycle until the stack
  // overflows, where the Node producer nulls the field in the cycle.
  if (
    browser.kind === 'error' &&
    browser.error.code === 'stack-overflow' &&
    node.kind === 'card' &&
    node.nulledFields?.some(
      ({ field, reason }) =>
        reason === 'computed-cycle' &&
        valueAt(node.searchDoc, field.split('.')) === null,
    )
  ) {
    return [{ column: 'error_doc', path: '', code: 'computed-cycle' }];
  }
  return [{ column: 'error_doc', path: '' }];
}

function valueAt(doc: unknown, path: string[]): unknown {
  let value = doc;
  for (let key of path) {
    if (!isPlainObject(value) || !Object.hasOwn(value, key)) {
      return undefined;
    }
    value = value[key];
  }
  return value;
}

// The fields whose differences may be allowed, each as `column:fieldPath`.
interface FieldAllowances {
  // Fields the Node producer nulled in place of fallback text.
  fallbacks: Set<string>;
  // Computed fields whose value a read JavaScript sees as `undefined` reached.
  undefinedReads: string[];
}

// Deep-compares two JSON documents. Object key order is ignored, arrays are
// compared in order, and strings, `links.self` included, are compared as
// spelled. A key whose value is `undefined` is absent, as it is once stored.
// `path` locates a difference; `fieldPath` is the same path without array
// indices, which is how the Node producer names a field, so a field inside a
// `containsMany` element is named once for every element.
function diffJSON(
  column: IndexResultColumn,
  path: string,
  fieldPath: string,
  a: unknown,
  b: unknown,
  allowances: FieldAllowances,
  out: IndexResultDifference[],
): void {
  if (Object.is(a, b)) {
    return;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    let keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (let key of [...keys].sort()) {
      let keyPath = joinKey(path, key);
      let keyField = joinKey(fieldPath, key);
      let inA = hasValue(a, key);
      let inB = hasValue(b, key);
      if (inA && inB) {
        diffJSON(column, keyPath, keyField, a[key], b[key], allowances, out);
      } else if (inA || inB) {
        let present = inA ? a[key] : b[key];
        let difference: IndexResultDifference =
          present === null
            ? { column, path: keyPath, nullVersusAbsent: true }
            : { column, path: keyPath };
        // A JavaScript computed that returned an `undefined` read gave
        // `undefined`, which the browser leaves out, where BXL gives `null`.
        if (
          inB &&
          present === null &&
          readsUndefined(allowances, `${column}:${keyField}`)
        ) {
          difference.code = 'undefined-read';
        }
        out.push(difference);
      }
    }
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      let itemPath = `${path}[${i}]`;
      if (i < a.length && i < b.length) {
        diffJSON(column, itemPath, fieldPath, a[i], b[i], allowances, out);
      } else {
        out.push({ column, path: itemPath });
      }
    }
    return;
  }
  let field = `${column}:${fieldPath}`;
  // `fallback-null`: the Node producer nulled a field where the browser's
  // JavaScript caught an error and returned fallback text.
  if (typeof a === 'string' && b === null && allowances.fallbacks.has(field)) {
    out.push({ column, path, code: 'fallback-null' });
  } else if (
    readsUndefined(allowances, field) &&
    isUndefinedReadDivergence(a, b)
  ) {
    out.push({ column, path, code: 'undefined-read' });
  } else {
    out.push({ column, path });
  }
}

// Whether a field is, or sits inside the value of, a computed field whose
// value an `undefined` read reached.
function readsUndefined(allowances: FieldAllowances, field: string) {
  return allowances.undefinedReads.some(
    (computed) =>
      field === computed ||
      field.startsWith(`${computed}.`) ||
      field.startsWith(`${computed}[`),
  );
}

// Whether two values differ the way reading `undefined` as `null` makes them
// differ, so a wrong translation of a body that reads one still counts as a
// mismatch:
//
// - JavaScript's arithmetic gave `NaN`, stored as `null`, where BXL's gave a
//   number. Only arithmetic gives `NaN`, so any other BXL value is a
//   mismatch.
// - JavaScript's string building printed "undefined" where BXL's printed
//   "null", and the strings are otherwise equal. Each "undefined" may stay
//   as it is, since the text may have held the word. A `NaN` printed into
//   text can't be told from a wrong number, so it stays a mismatch.
// - JavaScript compared with `undefined`, which is always false, where BXL
//   compared with `null` as `0`.
//
// A comparison that feeds a condition, as in `stock <= 0 ? 'Out' : 'In'`,
// changes which branch runs, and that difference has no shape to check, so
// it stays a mismatch.
function isUndefinedReadDivergence(browser: unknown, node: unknown): boolean {
  if (browser === null || Number.isNaN(browser)) {
    return typeof node === 'number';
  }
  if (typeof browser === 'string' && typeof node === 'string') {
    let pattern = browser
      .split('undefined')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('(?:undefined|null)');
    return new RegExp(`^${pattern}$`).test(node);
  }
  return browser === false && node === true;
}

function hasValue(object: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(object, key) && object[key] !== undefined;
}

// A module in the browser's deps that the Node deps leave out is allowed
// when the Node render edge holds it, or when no definition the card reaches
// imports it. A card or file dep on one side only is a mismatch.
function compareDeps(
  browserDeps: string[],
  node: { deps: string[] } & NodeIndexResultFacts,
  { staticImportGraph, isModule }: CompareIndexResultsOptions,
): IndexResultDifference[] {
  let differences: IndexResultDifference[] = [];
  let nodeDeps = new Set(node.deps);
  let browserSet = new Set(browserDeps);
  let renderEdge = new Set(node.renderEdgeModules ?? []);
  for (let dep of [...browserSet].sort()) {
    if (nodeDeps.has(dep)) {
      continue;
    }
    if (!isModule(dep)) {
      differences.push({ column: 'deps', path: '', url: dep });
    } else if (renderEdge.has(dep)) {
      differences.push({
        column: 'deps',
        path: '',
        url: dep,
        code: 'narrower-index-edge',
      });
    } else if (!staticImportGraph.has(dep)) {
      differences.push({
        column: 'relationship_deps',
        path: '',
        url: dep,
        code: 'browser-overcapture',
      });
    } else {
      // A module the card's definitions reach that neither Node edge holds,
      // so an edit to it would no longer re-render the card's HTML.
      differences.push({ column: 'relationship_deps', path: '', url: dep });
    }
  }
  for (let dep of [...nodeDeps].sort()) {
    if (!browserSet.has(dep)) {
      differences.push({ column: 'deps', path: '', url: dep });
    }
  }
  return differences;
}

function compareRelationshipLinks(
  browser: ComparedCardResult,
  node: ComparedCardResult,
): IndexResultDifference[] {
  if (!browser.relationshipLinks && !node.relationshipLinks) {
    return [];
  }
  if (!browser.relationshipLinks || !node.relationshipLinks) {
    return [{ column: 'relationship_deps', path: '' }];
  }
  let browserLinks = new Set(browser.relationshipLinks);
  let nodeLinks = new Set(node.relationshipLinks);
  return [...new Set([...browserLinks, ...nodeLinks])]
    .filter((link) => browserLinks.has(link) !== nodeLinks.has(link))
    .sort()
    .map((url) => ({ column: 'relationship_deps' as const, path: '', url }));
}

// The Node list may be a superset of the browser's: it checks every link in
// the card's data, where the render records only the links it loaded.
function compareBrokenLinks(
  browser: BrokenLinkSummary[],
  node: BrokenLinkSummary[],
): IndexResultDifference[] {
  let keyOf = (l: BrokenLinkSummary) =>
    JSON.stringify([l.fieldName, l.reference, l.kind]);
  let browserKeys = new Set(browser.map(keyOf));
  let nodeKeys = new Set(node.map(keyOf));
  let differences: IndexResultDifference[] = [];
  for (let link of browser) {
    if (!nodeKeys.has(keyOf(link))) {
      differences.push({
        column: 'diagnostics.brokenLinks',
        path: link.fieldName,
        url: link.reference,
      });
    }
  }
  for (let link of node) {
    if (!browserKeys.has(keyOf(link))) {
      differences.push({
        column: 'diagnostics.brokenLinks',
        path: link.fieldName,
        url: link.reference,
        code: 'extra-broken-links',
      });
    }
  }
  return differences;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function joinKey(path: string, key: string): string {
  if (/^[A-Za-z_$][\w$]*$/.test(key)) {
    return path ? `${path}.${key}` : key;
  }
  return `${path}[${JSON.stringify(key)}]`;
}
