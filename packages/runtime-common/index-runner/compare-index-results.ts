import type { BrokenLinkSummary } from '../index.ts';

// How one URL's two index results compare. The shadow job and the row-parity
// test helper share this one comparison: the browser producer's result is the
// reference, and the Node producer's is checked against it.
//
//   match       every column agrees, apart from allowed differences
//   mismatch    some difference has no allowed-difference code
//   superseded  the two results weren't built from the same inputs: the
//               source content hashes differ, or the Node result read outside
//               the snapshot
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
  // A difference in a result that read outside the snapshot.
  | 'off-snapshot-read';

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
  types: string[];
  displayNames: string[];
  deps: string[];
  // The links part of `relationship_deps`, as the worker extracts them from
  // the serialized document. Compared only when both sides supply them.
  relationshipLinks?: string[];
  brokenLinks: BrokenLinkSummary[];
}

export interface ComparedCardError {
  kind: 'error';
  sourceContentHash: string | null;
  // The error's kind. Its message may differ between producers.
  error: { status: number; code?: string };
}

export type BrowserIndexResult = ComparedCardResult | ComparedCardError;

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
  // Cards read from outside the snapshot, such as from another server.
  offSnapshotReads?: string[];
}

export type NodeIndexResult =
  | ((ComparedCardResult | ComparedCardError) & NodeIndexResultFacts)
  | { kind: 'timeout' }
  | { kind: 'rejected' };

export interface CompareIndexResultsOptions {
  // Every module reachable through the static import graph of any definition
  // the card reaches, its linked cards' included. A module the browser loaded
  // that isn't in it is `browser-overcapture`.
  staticImportGraph: ReadonlySet<string>;
}

export function compareIndexResults(
  browser: BrowserIndexResult,
  node: NodeIndexResult,
  { staticImportGraph }: CompareIndexResultsOptions,
): IndexResultComparison {
  if (node.kind === 'timeout' || node.kind === 'rejected') {
    return { verdict: node.kind, differences: [] };
  }
  if (
    browser.sourceContentHash != null &&
    node.sourceContentHash != null &&
    browser.sourceContentHash !== node.sourceContentHash
  ) {
    return {
      verdict: 'superseded',
      differences: [{ column: 'source_content_hash', path: '' }],
    };
  }

  let differences: IndexResultDifference[] = [];
  if (browser.kind === 'error' || node.kind === 'error') {
    differences.push(...compareErrors(browser, node));
  } else {
    let nulled = new Map<string, AllowedDifferenceCode>();
    for (let { field, reason } of node.nulledFields ?? []) {
      nulled.set(`search_doc:${field}`, reason);
      nulled.set(`pristine_doc:data.attributes.${field}`, reason);
    }
    let diff = (column: IndexResultColumn, a: unknown, b: unknown) =>
      diffJSON(column, '', a, b, nulled, differences);
    diff('pristine_doc', browser.serialized, node.serialized);
    diff('search_doc', browser.searchDoc, node.searchDoc);
    diff('types', browser.types, node.types);
    diff('display_names', browser.displayNames, node.displayNames);
    differences.push(
      ...compareDeps(browser, node, staticImportGraph),
      ...compareRelationshipLinks(browser, node),
      ...compareBrokenLinks(browser.brokenLinks, node.brokenLinks),
    );
  }

  // The Node producer reports which reads left the snapshot, not which
  // values they fed, so every difference in such a result traces to them.
  if (node.offSnapshotReads?.length) {
    for (let difference of differences) {
      difference.code ??= 'off-snapshot-read';
    }
  }

  return { verdict: verdictFor(differences), differences };
}

function verdictFor(differences: IndexResultDifference[]): IndexResultVerdict {
  if (differences.some((d) => d.code === 'off-snapshot-read')) {
    return 'superseded';
  }
  return differences.some((d) => !d.code) ? 'mismatch' : 'match';
}

function compareErrors(
  browser: BrowserIndexResult,
  node: (ComparedCardResult | ComparedCardError) & NodeIndexResultFacts,
): IndexResultDifference[] {
  if (browser.kind === 'error' && node.kind === 'error') {
    return browser.error.status === node.error.status &&
      browser.error.code === node.error.code
      ? []
      : [{ column: 'error_doc', path: '' }];
  }
  if (
    browser.kind === 'error' &&
    node.kind === 'card' &&
    node.nulledFields?.some((f) => f.reason === 'computed-cycle')
  ) {
    return [{ column: 'error_doc', path: '', code: 'computed-cycle' }];
  }
  return [{ column: 'error_doc', path: '' }];
}

// Deep-compares two JSON documents. Object key order is ignored, arrays are
// compared in order, and strings, `links.self` included, are compared as
// spelled. A key whose value is `undefined` is absent, as it is once stored.
function diffJSON(
  column: IndexResultColumn,
  path: string,
  a: unknown,
  b: unknown,
  nulled: Map<string, AllowedDifferenceCode>,
  out: IndexResultDifference[],
): void {
  if (Object.is(a, b)) {
    return;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    let keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (let key of [...keys].sort()) {
      let keyPath = joinKey(path, key);
      let inA = a[key] !== undefined;
      let inB = b[key] !== undefined;
      if (inA && inB) {
        diffJSON(column, keyPath, a[key], b[key], nulled, out);
      } else if (inA || inB) {
        let present = inA ? a[key] : b[key];
        out.push(
          withCode(
            {
              column,
              path: keyPath,
              ...(present === null ? { nullVersusAbsent: true as const } : {}),
            },
            b[key],
            nulled,
          ),
        );
      }
    }
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      let itemPath = `${path}[${i}]`;
      if (i < a.length && i < b.length) {
        diffJSON(column, itemPath, a[i], b[i], nulled, out);
      } else {
        out.push({ column, path: itemPath });
      }
    }
    return;
  }
  out.push(withCode({ column, path }, b, nulled));
}

// Codes a difference where the Node side is `null` at a field the Node
// producer reported nulling for an allowed reason.
function withCode(
  difference: IndexResultDifference,
  nodeValue: unknown,
  nulled: Map<string, AllowedDifferenceCode>,
): IndexResultDifference {
  let code =
    nodeValue === null
      ? nulled.get(`${difference.column}:${difference.path}`)
      : undefined;
  return code ? { ...difference, code } : difference;
}

function compareDeps(
  browser: ComparedCardResult,
  node: ComparedCardResult & NodeIndexResultFacts,
  staticImportGraph: ReadonlySet<string>,
): IndexResultDifference[] {
  let differences: IndexResultDifference[] = [];
  let nodeDeps = new Set(node.deps);
  let browserDeps = new Set(browser.deps);
  let renderEdge = new Set(node.renderEdgeModules ?? []);
  for (let dep of [...browserDeps].sort()) {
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
    if (!browserDeps.has(dep)) {
      differences.push({ column: 'deps', path: '', url: dep });
    }
  }
  return differences;
}

// Module deps carry no file extension; card instance and file deps do, such
// as `.json` or `.png`.
function isModule(dep: string): boolean {
  let lastSegment = dep.split(/[?#]/)[0].split('/').pop() ?? '';
  return !lastSegment.includes('.');
}

function compareRelationshipLinks(
  browser: ComparedCardResult,
  node: ComparedCardResult,
): IndexResultDifference[] {
  if (!browser.relationshipLinks || !node.relationshipLinks) {
    return [];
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
