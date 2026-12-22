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
  // The same, where the browser's fallback wasn't a literal the Node producer
  // could report, so the browser's value can't be checked against it.
  | 'fallback-null-unverified'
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
  // dependency tracking rather than a mismatch. A module reached only
  // through a dynamic `import()` whose target isn't a literal is in no static
  // graph either, so it is counted here too; a literal target is in the
  // caller's graph, so dropping it is a mismatch.
  | 'browser-overcapture'
  // A difference in a result that read outside the snapshot.
  | 'off-snapshot-read'
  // A difference in a result that read a card in another realm on this
  // server whose row became visible after the browser's visit started. A
  // pass re-indexes
  // only its own realm, so the browser's row may have been built from an
  // older version of that card.
  | 'stale-cross-realm-read'
  // A difference in a result that read a card in its own realm whose row is
  // at a later generation than the browser's row, or at another generation
  // and written after it. A commit that keeps meeting peer commits can leave
  // rows stale for a follow-up job.
  | 'stale-same-realm-read'
  // A difference in a result that read a card it may not read in a realm
  // with a policy, where the browser's anonymous read may have been served.
  | 'unreadable-under-policy';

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
  // Set for a difference in the file row; absent for the card's instance row.
  row?: 'file';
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
  // On the browser's result, when the visit that built its committed row
  // started, before it read any linked card: the row's
  // `diagnostics.indexedAt` less the visit's elapsed time. Not the
  // `indexed_at` column, which a render-only restamp moves without a new
  // visit. Absent when unknown, and then every cross-realm read counts as
  // newer.
  visitStartedAt?: number;
  // On the browser's result, its committed row's generation. Absent when
  // unknown, and then every same-realm read counts as newer.
  generation?: number;
  // On the browser's result, when its committed row was written: the row's
  // `diagnostics.indexedAt`. Absent when unknown, and then every same-realm
  // read at another generation counts as newer.
  indexedAt?: number;
}

export interface ComparedCardError {
  kind: 'error';
  sourceContentHash: string | null;
  // The error's kind. Its message may differ between producers. `code` is a
  // typed marker that says how it failed, such as `stack-overflow`.
  error: { type: string; status: number; code?: string };
  deps: string[];
  // The type chain of a partial result, when the producer got that far.
  types?: string[] | null;
  // See `ComparedCardResult.visitStartedAt`, `generation` and `indexedAt`.
  visitStartedAt?: number;
  generation?: number;
  indexedAt?: number;
}

// What only the Node producer reports.
export interface NodeIndexResultFacts {
  // The module part of the Node row's `relationship_deps`: the static import
  // graph of the definitions the card reaches.
  renderEdgeModules?: string[];
  // Fields that evaluated to `null` for a reason row parity allows, by field
  // path as the search doc spells it: field names joined by dots, with an
  // item of a `containsMany` field by its index in brackets, such as
  // `address.city` or `items[0].title`.
  // For `fallback-null`, `fallback` is the text the JavaScript's `catch`
  // returned when it was a literal; absent otherwise.
  nulledFields?: {
    field: string;
    reason: 'fallback-null' | 'computed-cycle';
    fallback?: string;
  }[];
  // Cards read from outside the snapshot, such as from another server.
  offSnapshotReads?: string[];
  // Cards read from the committed rows of another realm on this server, each
  // with when its row became visible to other realms, on the clock of the
  // browser result's `visitStartedAt`. Null when the card has no row, which the
  // browser can't have read an older version of either.
  crossRealmReads?: readonly { id: string; writtenAt: number | null }[];
  // Cards read from the committed rows of the card's own realm, each with its
  // row's generation and, as for `crossRealmReads`, when it was written. Both
  // null when the card has no row.
  sameRealmReads?: readonly {
    id: string;
    generation: number | null;
    writtenAt: number | null;
  }[];
  // Cards the reader couldn't read in a realm that names a policy.
  unreadableUnderPolicyReads?: readonly string[];
}

export type BrowserIndexResult = ComparedCardResult | ComparedCardError;

export type NodeIndexResult =
  | ((ComparedCardResult | ComparedCardError) & NodeIndexResultFacts)
  | { kind: 'timeout' }
  | { kind: 'rejected' };

export interface CompareIndexResultsOptions {
  // Every module reachable through the static import graph of any definition
  // the card reaches, its linked cards' included, with the targets of
  // literal `import('…')` calls, which a parser sees. A module the browser
  // loaded that isn't in it is `browser-overcapture`. It must hold every
  // module in the Node result's render edge, which is a part of it.
  staticImportGraph: ReadonlySet<string>;
  // Whether a module is in the card's schema closure: the definitions the
  // card reaches (ancestors, field types, helper imports). The Node `deps`
  // must hold every such module the browser's do; only modules outside it,
  // such as template-only imports, may be `narrower-index-edge`.
  isSchemaModule(dep: string): boolean;
  // Whether a dependency names a module rather than a card or a file. A dep's
  // spelling can't settle it: a card in another realm is spelled without an
  // extension, as a module is.
  isModule(dep: string): boolean;
  // The forms a link reference takes in `deps`, so a broken link's target
  // can be found among the cards the browser loaded. Defaults to the
  // reference and its `.json` form.
  depFormsForReference?(reference: string): string[];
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
  // Two card results must both carry the same hash; nothing else shows they
  // were built from the same bytes. An error result has no source behind it,
  // so a hash is compared there only when both sides have one.
  let bothCards = browser.kind === 'card' && node.kind === 'card';
  let hashesDiffer = bothCards
    ? browser.sourceContentHash == null ||
      browser.sourceContentHash !== node.sourceContentHash
    : browser.sourceContentHash != null &&
      node.sourceContentHash != null &&
      browser.sourceContentHash !== node.sourceContentHash;
  if (hashesDiffer) {
    return {
      verdict: 'superseded',
      differences: [{ column: 'source_content_hash', path: '' }],
    };
  }

  let differences: IndexResultDifference[] = [];
  if (browser.kind === 'card' && node.kind === 'card') {
    // Each fallback-null field, by column and path, with its fallback text
    // when the Node producer knows it.
    let fallbacks = new Map<string, string | undefined>();
    for (let { field, reason, fallback } of node.nulledFields ?? []) {
      if (reason === 'fallback-null') {
        let segments = fieldSegments(field);
        fallbacks.set(
          `search_doc:${segments.reduce(joinSegment, '')}`,
          fallback,
        );
        fallbacks.set(
          `pristine_doc:${segments.reduce(joinSegment, 'data.attributes')}`,
          fallback,
        );
      }
    }
    let diff = (column: IndexResultColumn, a: unknown, b: unknown) =>
      diffJSON(column, '', a, b, fallbacks, differences);
    diff('pristine_doc', browser.serialized, node.serialized);
    diff('search_doc', browser.searchDoc, node.searchDoc);
    diff('types', browser.types, node.types);
    diff('display_names', browser.displayNames, node.displayNames);
    differences.push(
      ...compareDeps(browser, node, options, 'both-ways'),
      ...compareRelationshipLinks(browser, node),
      ...compareBrokenLinks(browser, node.brokenLinks, options),
    );
  } else {
    let errorDifferences = compareErrors(browser, node);
    differences.push(...errorDifferences);
    if (browser.kind === 'error' && node.kind === 'error') {
      differences.push(...compareDeps(browser, node, options, 'both-ways'));
    } else if (
      browser.kind === 'error' &&
      node.kind === 'card' &&
      errorDifferences.every((d) => d.code === 'computed-cycle')
    ) {
      // A stack overflow can leave the browser's deps and types partial, so
      // the Node result need only cover them.
      differences.push(...compareDeps(browser, node, options, 'one-way'));
      let partialTypes = browser.types ?? [];
      if (partialTypes.some((type, i) => (node.types ?? [])[i] !== type)) {
        differences.push({ column: 'types', path: '' });
      }
    }
  }

  // The Node producer reports which reads it made, not which values they
  // fed, so every difference in a result with such a read traces to it.
  let readCode = readCodeFor(browser, node);
  if (readCode) {
    for (let difference of differences) {
      difference.code ??= readCode;
    }
  }

  return { verdict: verdictFor(differences), differences };
}

// Which reads, if any, every difference in the result traces to. Each
// supersedes the comparison: the two producers didn't read the same inputs.
function readCodeFor(
  { visitStartedAt, generation, indexedAt }: BrowserIndexResult,
  node: NodeIndexResultFacts,
): AllowedDifferenceCode | undefined {
  if (node.offSnapshotReads?.length) {
    return 'off-snapshot-read';
  }
  if (node.unreadableUnderPolicyReads?.length) {
    return 'unreadable-under-policy';
  }
  let newer = (target: number | null, since: number | undefined) =>
    target !== null && (since === undefined || target > since);
  if (node.crossRealmReads?.some((r) => newer(r.writtenAt, visitStartedAt))) {
    return 'stale-cross-realm-read';
  }
  // A same-realm target is newer at a higher generation. A pass that gives up
  // on its commit can still commit a card it visited before a peer committed
  // the target, at the pass's own higher generation, so a target at any other
  // generation is newer too when it was written after the browser's row.
  if (
    node.sameRealmReads?.some(
      (r) =>
        newer(r.generation, generation) ||
        (r.generation !== null &&
          r.generation !== generation &&
          newer(r.writtenAt, indexedAt)),
    )
  ) {
    return 'stale-same-realm-read';
  }
  return undefined;
}

const supersedingCodes = new Set<AllowedDifferenceCode | undefined>([
  'off-snapshot-read',
  'unreadable-under-policy',
  'stale-cross-realm-read',
  'stale-same-realm-read',
]);

function verdictFor(differences: IndexResultDifference[]): IndexResultVerdict {
  if (differences.some((d) => supersedingCodes.has(d.code))) {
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
        valueAt(node.searchDoc, fieldSegments(field)) === null,
    )
  ) {
    return [{ column: 'error_doc', path: '', code: 'computed-cycle' }];
  }
  return [{ column: 'error_doc', path: '' }];
}

function valueAt(doc: unknown, path: (string | number)[]): unknown {
  let value = doc;
  for (let key of path) {
    if (typeof key === 'number') {
      if (!Array.isArray(value) || key >= value.length) {
        return undefined;
      }
      value = value[key];
    } else if (isPlainObject(value) && Object.hasOwn(value, key)) {
      value = value[key];
    } else {
      return undefined;
    }
  }
  return value;
}

// A `nulledFields` path's keys and item indexes: `items[0].title` is
// `['items', 0, 'title']`.
function fieldSegments(field: string): (string | number)[] {
  return field.split('.').flatMap((part) => {
    let [, name, indexes] = /^(.*?)((?:\[\d+\])*)$/.exec(part)!;
    return [
      ...(name ? [name] : []),
      ...[...indexes.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])),
    ];
  });
}

function joinSegment(path: string, segment: string | number): string {
  return typeof segment === 'number'
    ? `${path}[${segment}]`
    : joinKey(path, segment);
}

// Deep-compares two JSON documents. Object key order is ignored, arrays are
// compared in order, and strings, `links.self` included, are compared as
// spelled. A key whose value is `undefined` is absent, as it is once stored.
function diffJSON(
  column: IndexResultColumn,
  path: string,
  a: unknown,
  b: unknown,
  fallbacks: Map<string, string | undefined>,
  out: IndexResultDifference[],
): void {
  if (Object.is(a, b)) {
    return;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    let keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (let key of [...keys].sort()) {
      let keyPath = joinKey(path, key);
      let inA = hasValue(a, key);
      let inB = hasValue(b, key);
      if (inA && inB) {
        diffJSON(column, keyPath, a[key], b[key], fallbacks, out);
      } else if (inA || inB) {
        let present = inA ? a[key] : b[key];
        out.push(
          present === null
            ? { column, path: keyPath, nullVersusAbsent: true }
            : { column, path: keyPath },
        );
      }
    }
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      let itemPath = `${path}[${i}]`;
      if (i < a.length && i < b.length) {
        diffJSON(column, itemPath, a[i], b[i], fallbacks, out);
      } else {
        out.push({ column, path: itemPath });
      }
    }
    return;
  }
  // `fallback-null`: the Node producer nulled a field where the browser's
  // JavaScript caught an error and returned fallback text. It is verified
  // only when the browser holds the very text the `catch` returns.
  let key = `${column}:${path}`;
  let code: AllowedDifferenceCode | undefined;
  if (typeof a === 'string' && b === null && fallbacks.has(key)) {
    let fallback = fallbacks.get(key);
    code =
      fallback === undefined
        ? 'fallback-null-unverified'
        : fallback === a
          ? 'fallback-null'
          : undefined;
  }
  out.push(code ? { column, path, code } : { column, path });
}

function hasValue(object: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(object, key) && object[key] !== undefined;
}

// A module in the browser's deps that the Node deps leave out is allowed
// when it is outside the card's schema and the Node render edge holds it, or
// when no definition the card reaches imports it. A card or file dep on one
// side only is a mismatch, and so is a schema module, which the modules of
// the browser's own `types` always are. One way, the Node deps need only
// cover the browser's.
function compareDeps(
  browser: { deps: string[]; types?: string[] | null },
  node: { deps: string[] } & NodeIndexResultFacts,
  { staticImportGraph, isModule, isSchemaModule }: CompareIndexResultsOptions,
  direction: 'both-ways' | 'one-way',
): IndexResultDifference[] {
  let differences: IndexResultDifference[] = [];
  let nodeDeps = new Set(node.deps);
  let browserSet = new Set(browser.deps);
  let renderEdge = new Set(node.renderEdgeModules ?? []);
  let typeModules = new Set(
    (browser.types ?? []).map((type) => type.slice(0, type.lastIndexOf('/'))),
  );
  for (let dep of [...browserSet].sort()) {
    if (nodeDeps.has(dep)) {
      continue;
    }
    if (!isModule(dep) || isSchemaModule(dep) || typeModules.has(dep)) {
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
  for (let dep of direction === 'both-ways' ? [...nodeDeps].sort() : []) {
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
// the card's data, where the render records only the links it loaded. A link
// whose target the browser loaded isn't one the render never loaded, so Node
// calling it broken is a mismatch. A target is in the browser's deps once the
// render tried to load it, so it counts as loaded only when the browser found
// no broken link to it.
function compareBrokenLinks(
  browserResult: ComparedCardResult,
  node: BrokenLinkSummary[],
  {
    depFormsForReference = (reference) => [reference, `${reference}.json`],
  }: CompareIndexResultsOptions,
): IndexResultDifference[] {
  let browser = browserResult.brokenLinks;
  let browserDeps = new Set(browserResult.deps);
  let keyOf = (l: BrokenLinkSummary) =>
    JSON.stringify([l.fieldName, l.reference, l.kind]);
  let browserKeys = new Set(browser.map(keyOf));
  let browserBrokenTargets = new Set(browser.map((l) => l.reference));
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
      let loaded =
        !browserBrokenTargets.has(link.reference) &&
        depFormsForReference(link.reference).some((form) =>
          browserDeps.has(form),
        );
      differences.push({
        column: 'diagnostics.brokenLinks',
        path: link.fieldName,
        url: link.reference,
        ...(loaded ? {} : { code: 'extra-broken-links' as const }),
      });
    }
  }
  return differences;
}

// What a file row is compared on: the base extractors' result, which every
// producer runs the same way.
export interface ComparedFileResult {
  status: 'ready' | 'error';
  // The error's kind, compared as a card error's is.
  error?: ComparedCardError['error'];
  searchDoc: unknown;
  resource: unknown;
  types: string[] | null;
  displayNames: string[] | null;
  deps: string[];
}

// Compares two producers' file rows, which must match exactly: there are no
// allowed differences. `undefined` is a producer that returned no file
// result.
export function compareFileResults(
  browser: ComparedFileResult | undefined,
  node: ComparedFileResult | undefined,
): IndexResultDifference[] {
  if (!browser || !node) {
    return browser === node
      ? []
      : [{ row: 'file', column: 'search_doc', path: '' }];
  }
  if (
    browser.status !== node.status ||
    browser.error?.type !== node.error?.type ||
    browser.error?.status !== node.error?.status ||
    browser.error?.code !== node.error?.code
  ) {
    return [{ row: 'file', column: 'error_doc', path: '' }];
  }
  let differences: IndexResultDifference[] = [];
  let none = new Map<string, string | undefined>();
  let diff = (column: IndexResultColumn, a: unknown, b: unknown) =>
    diffJSON(column, '', a, b, none, differences);
  diff('search_doc', browser.searchDoc, node.searchDoc);
  diff('pristine_doc', browser.resource, node.resource);
  diff('types', browser.types, node.types);
  diff('display_names', browser.displayNames, node.displayNames);
  let browserDeps = new Set(browser.deps);
  let nodeDeps = new Set(node.deps);
  for (let dep of [...new Set([...browserDeps, ...nodeDeps])].sort()) {
    if (browserDeps.has(dep) !== nodeDeps.has(dep)) {
      differences.push({ column: 'deps', path: '', url: dep });
    }
  }
  return differences.map((d) => ({ row: 'file', ...d }));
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
