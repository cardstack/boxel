import type { SerializedError } from '../error.ts';
import type { BrokenLinkSummary, Diagnostics } from '../index.ts';
import { isBundledModule } from '../node-indexer/bundled-modules.ts';
import type { LinkCheck } from './linked-card-reader.ts';
import {
  isPrefixForm,
  resolveRRIReference,
  rri,
} from '../realm-identifiers.ts';
import { maybeRelativeReference } from '../url.ts';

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
  // The Node result is `null`, or its search doc has no value, where a
  // JavaScript try/catch returned fallback text.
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
  // A broken link the Node producer found in a link the render never loaded, or
  // the Node dep on its target, which re-indexes the card once that is mended.
  | 'extra-broken-links'
  // A module in the browser's `deps` that no definition the card reaches,
  // its linked cards' included, imports statically: a bug in today's
  // dependency tracking rather than a mismatch. A module reached only
  // through a dynamic `import()` whose target isn't a literal is in no static
  // graph either, so it is counted here too, and so is one that a package on
  // another server, such as `https://esm.sh/three`, imports; a literal target
  // is in the caller's graph, so dropping it is a mismatch.
  | 'browser-overcapture'
  // A difference in a computed field translated from JavaScript whose value
  // a read reached that JavaScript sees as `undefined` and BXL as `null`: a
  // field the card's file omits, optional chaining through an empty link or
  // compound field, or an index past the end of a list. The two coerce it
  // differently: `price + tax` is `NaN`, stored as `null`, where BXL gives
  // `price`, and a template literal prints "undefined" where BXL prints
  // "null", or "NaN" where BXL prints a number. BXL has no `undefined`, and adding one would change the value
  // model every formula sees.
  | 'undefined-read'
  // A link in the serialized document that both results point at the same card,
  // spelled as the card's file has it in the Node result and by the loaded
  // target's own id in the browser's. The browser rewrites only the links the
  // tab had loaded, so neither spelling is the one it always gives. The same
  // goes for the `{ id }` a search doc holds for a link it doesn't expand, at
  // the paths in `unexpandedLinks`.
  | 'loaded-link-spelling'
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
  | 'unreadable-under-policy'
  // A difference that traces to a card or file whose row is an error. The Node
  // producer takes that row as a broken link of kind `error`, where the browser
  // loads the target's file, which can still give it a card, or fail another
  // way. The target stays that way until someone mends it, so a difference
  // anywhere else in the result is still a mismatch.
  | 'error-row-read';

export type IndexResultColumn =
  | 'pristine_doc'
  | 'search_doc'
  | 'types'
  | 'display_names'
  | 'deps'
  | 'relationship_deps'
  | 'diagnostics.brokenLinks'
  // The file row's frontmatter findings.
  | 'diagnostics'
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

// A difference as text: where it is and its code, never a value.
export function describeDifference(d: IndexResultDifference): string {
  return (
    `${d.row === 'file' ? 'file row ' : ''}${d.column} ${d.path || '(whole column)'}` +
    (d.url ? ` ${d.url}` : '') +
    (d.code ? ` [${d.code}]` : '') +
    (d.nullVersusAbsent ? ' (null versus absent)' : '')
  );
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
  // `diagnostics.visitStartedAt`. Absent when unknown, and then every cross-realm read counts as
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
  // Computed fields whose value an `undefined` reached: one a body translated
  // from JavaScript read, which BXL reads as `null` (see `undefined-read`).
  // The body is the field's own or that of a computed field it reads. Each is
  // a field path as the search doc spells it, with no array indices:
  // `items.total` for a computed in each `containsMany` element. An
  // `undefined` reaches a value when a `js_*` conversion or operator took it,
  // which treats it and `null` differently, or when the body returned it. One
  // read only through `??`, `||` or a truthiness test doesn't. A difference
  // at such a field, or inside its value, is `undefined-read` when its values
  // differ the way `undefined` and `null` make them differ
  // (`isUndefinedReadDivergence`).
  undefinedReads?: string[];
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
  // Cards and files read whose committed row is an error.
  errorRowReads?: readonly ErrorRowRead[];
  // The targets of the card's links that nothing read, found or not. The row
  // takes only the status of the link from them, so what one was read from can
  // explain a difference in the broken links and the deps, and nowhere else.
  linkChecks?: readonly UnreadLinkCheck[];
  // The links the search doc holds as `{ id }`, by field path with item indexes,
  // as in `nulledFields`: `stops[1]` or `leg.guide`. Other data can have the
  // same shape, so `loaded-link-spelling` is allowed there only at these.
  unexpandedLinks?: readonly string[];
}

export interface ErrorRowRead {
  // The target's canonical id.
  id: string;
  // The computed fields and the links whose values were read from it, by path as
  // in `nulledFields`.
  fields: readonly string[];
}

export interface UnreadLinkCheck extends LinkCheck {
  // The target's canonical id.
  id: string;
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
  // A URL in the prefix form of the realm it is in, when that realm has one,
  // which is how the browser spells a loaded target there. Defaults to the URL
  // as it is.
  unresolveURL?(url: string): string;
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
    let allowances: FieldAllowances = {
      fallbacks: new Map(),
      undefinedReads: (node.undefinedReads ?? []).flatMap(documentPaths),
      unexpandedLinks: new Set(
        (node.unexpandedLinks ?? []).map((link) =>
          fieldSegments(link).reduce(joinSegment, ''),
        ),
      ),
      // The search doc holds absolute ids, so the target's own differs from the
      // card's spelling only by a realm's prefix and the `.json`. The browser
      // resolves a link the tab hasn't loaded against the card's URL, and the
      // Node result against its id, which has the prefix.
      isLoadedSpelling: (loaded, stored) => {
        let { unresolveURL = (url: string) => url } = options;
        let target = unresolveURL(stored);
        return (
          loaded === target ||
          `${loaded}.json` === target ||
          (isPrefixForm(stored) && unresolveURL(loaded) === stored)
        );
      },
    };
    // Each fallback-null field, by column and path, with its fallback text
    // when the Node producer knows it.
    for (let { field, reason, fallback } of node.nulledFields ?? []) {
      if (reason === 'fallback-null') {
        let segments = fieldSegments(field);
        allowances.fallbacks.set(
          `search_doc:${segments.reduce(joinSegment, '')}`,
          fallback,
        );
        allowances.fallbacks.set(
          `pristine_doc:${segments.reduce(joinSegment, 'data.attributes')}`,
          fallback,
        );
      }
    }
    let diff = (column: IndexResultColumn, a: unknown, b: unknown) =>
      diffJSON(column, '', '', a, b, allowances, differences);
    diff('pristine_doc', browser.serialized, node.serialized);
    allowLoadedLinkSpellings(browser, node, options, differences);
    diff('search_doc', browser.searchDoc, node.searchDoc);
    diff('types', browser.types, node.types);
    diff('display_names', browser.displayNames, node.displayNames);
    let brokenLinks = compareBrokenLinks(browser, node.brokenLinks, options);
    let deps = compareDeps(browser, node, options, 'both-ways');
    allowExtraBrokenTargets(browser, brokenLinks, options, deps);
    codeTracedDifferences(browser, node, options, [
      ...differences,
      ...deps,
      ...brokenLinks,
    ]);
    differences.push(
      ...deps,
      ...compareRelationshipLinks(browser, node),
      ...brokenLinks,
    );
  } else {
    let errorDifferences = compareErrors(browser, node);
    differences.push(...errorDifferences);
    if (browser.kind === 'error' && node.kind === 'error') {
      // The browser stops at the first module it can't load, so its deps lack
      // those it hadn't got to, and the Node result need only cover them.
      differences.push(...compareDeps(browser, node, options, 'one-way'));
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
    // A target the browser loaded can fail the whole card.
    if (node.errorRowReads?.length) {
      for (let difference of differences) {
        difference.code ??= 'error-row-read';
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

// Gives `loaded-link-spelling` to each link difference in the serialized
// documents where the browser's spelling is the id of the card the Node
// result's link leads to. The Node result's own spelling must be one it can
// write: a prefix-form reference, or a reference relative to the card when both
// are in its realm. The card's file can hold a full URL to a card in a realm
// with a prefix, and the Node result keeps that as it is.
function allowLoadedLinkSpellings(
  browser: ComparedCardResult,
  node: ComparedCardResult,
  { unresolveURL = (url) => url }: CompareIndexResultsOptions,
  differences: IndexResultDifference[],
) {
  let id = valueAt(node.serialized, ['data', 'id']);
  let realmURL = valueAt(node.serialized, ['data', 'meta', 'realmURL']);
  let realm = typeof realmURL === 'string' ? new URL(realmURL) : undefined;
  let links = ['data', 'relationships'];
  let relationships = valueAt(node.serialized, links);
  if (typeof id !== 'string' || !isPlainObject(relationships)) {
    return;
  }
  for (let name of Object.keys(relationships)) {
    let keys = [...links, name, 'links', 'self'];
    let loaded = valueAt(browser.serialized, keys);
    let stored = valueAt(node.serialized, keys);
    if (typeof loaded !== 'string' || typeof stored !== 'string') {
      continue;
    }
    let resolved = rri(resolveRRIReference(stored, rri(id)));
    if (
      !isPrefixForm(stored) &&
      stored !== maybeRelativeReference(resolved, rri(id), realm)
    ) {
      continue;
    }
    // Outside a realm with a prefix, only the `.json` tells the two apart.
    let target = isPrefixForm(loaded) ? unresolveURL(resolved) : stored;
    if (loaded !== target && `${loaded}.json` !== target) {
      continue;
    }
    let path = keys.reduce(joinKey, '');
    let difference = differences.find(
      (d) => d.column === 'pristine_doc' && d.path === path,
    );
    if (difference) {
      difference.code = 'loaded-link-spelling';
    }
  }
}

// Where a field, given by its search-doc path, sits in each compared document.
function documentPaths(field: string): string[] {
  let segments = field.split('.');
  return [
    `search_doc:${segments.reduce(joinKey, '')}`,
    `pristine_doc:${segments.reduce(joinKey, 'data.attributes')}`,
  ];
}

// Which reads, if any, every difference in the result traces to. Each
// supersedes the comparison: the two producers didn't read the same inputs.
function readCodeFor(
  browser: BrowserIndexResult,
  node: NodeIndexResultFacts,
): AllowedDifferenceCode | undefined {
  if (node.offSnapshotReads?.length) {
    return 'off-snapshot-read';
  }
  if (node.unreadableUnderPolicyReads?.length) {
    return 'unreadable-under-policy';
  }
  if (node.crossRealmReads?.some((read) => isNewerCrossRealm(read, browser))) {
    return 'stale-cross-realm-read';
  }
  return node.sameRealmReads?.some((read) => isNewerSameRealm(read, browser))
    ? 'stale-same-realm-read'
    : undefined;
}

function isNewer(target: number | null, since: number | undefined): boolean {
  return target !== null && (since === undefined || target > since);
}

function isNewerCrossRealm(
  { writtenAt }: { writtenAt: number | null },
  { visitStartedAt }: BrowserIndexResult,
): boolean {
  return isNewer(writtenAt, visitStartedAt);
}

// A same-realm target is newer at a higher generation. A pass that gives up
// on its commit can still commit a card it visited before a peer committed
// the target, at the pass's own higher generation, so a target at any other
// generation is newer too when it was written after the browser's row.
function isNewerSameRealm(
  target: { generation: number | null; writtenAt: number | null },
  { generation, indexedAt }: BrowserIndexResult,
): boolean {
  return (
    isNewer(target.generation, generation) ||
    (target.generation !== null &&
      target.generation !== generation &&
      isNewer(target.writtenAt, indexedAt))
  );
}

// Why the browser may have found another status for a link nothing read.
function linkCheckCode(
  { reason, row, offSnapshot }: UnreadLinkCheck,
  browser: BrowserIndexResult,
): AllowedDifferenceCode | undefined {
  if (offSnapshot) {
    return 'off-snapshot-read';
  }
  if (reason === 'unreadable-under-policy') {
    return reason;
  }
  if (row?.inIndexingRealm && isNewerSameRealm(row, browser)) {
    return 'stale-same-realm-read';
  }
  if (row && !row.inIndexingRealm && isNewerCrossRealm(row, browser)) {
    return 'stale-cross-realm-read';
  }
  return reason === 'error-row' ? 'error-row-read' : undefined;
}

// Codes each difference that traces to one target the two producers may have
// read differently: one with an error row, or one only checked. Such a
// difference is about the target itself, in a value read from it, or, for a
// target the Node producer found broken, about something only the browser has: a
// module or another card that loading the target led it to.
function codeTracedDifferences(
  browser: ComparedCardResult,
  node: ComparedCardResult & NodeIndexResultFacts,
  { unresolveURL = (url) => url }: CompareIndexResultsOptions,
  differences: IndexResultDifference[],
) {
  let targets = [
    ...(node.errorRowReads ?? []).map(({ id, fields }) => ({
      id,
      fields,
      isBroken: true,
      code: 'error-row-read' as const,
    })),
    ...(node.linkChecks ?? []).flatMap((check) => {
      let code = linkCheckCode(check, browser);
      return code
        ? [
            {
              id: check.id,
              fields: [],
              isBroken: check.status !== 'found',
              code,
            },
          ]
        : [];
    }),
  ];
  if (targets.length === 0) {
    return;
  }
  let idOf = (url: string) => unresolveURL(url).replace(/\.json$/, '');
  let inNode = new Set([
    ...node.deps,
    ...node.brokenLinks.map(({ reference }) => reference),
  ]);
  for (let difference of differences) {
    let { url } = difference;
    let target =
      url === undefined
        ? targets.find(({ fields }) =>
            fields.some((field) => isWithinField(difference, field)),
          )
        : (targets.find(({ id }) => idOf(id) === idOf(url)) ??
          (inNode.has(url)
            ? undefined
            : targets.find(({ isBroken }) => isBroken)));
    if (target) {
      difference.code ??= target.code;
    }
  }
}

// Whether a difference in either document is at a field, given by its path with
// item indexes, or inside its value.
function isWithinField(
  { column, path }: IndexResultDifference,
  field: string,
): boolean {
  // Relationships and `meta.fields` are keyed by paths such as `items.0.guide`.
  let dotted = (text: string) =>
    text.replace(/\[(?:"([^"]*)"|(\d+))\]/g, '.$1$2');
  let at = dotted(path);
  if (column === 'pristine_doc') {
    let [, inData] =
      /^data\.(?:attributes|relationships|meta\.fields)\.(.*)$/.exec(at) ?? [];
    if (inData === undefined) {
      return false;
    }
    at = inData;
  } else if (column !== 'search_doc') {
    return false;
  }
  return at === dotted(field) || at.startsWith(`${dotted(field)}.`);
}

// The codes of differences that show the two producers read different inputs.
export const supersedingCodes = new Set<AllowedDifferenceCode | undefined>([
  'off-snapshot-read',
  'unreadable-under-policy',
  'stale-cross-realm-read',
  'stale-same-realm-read',
  'error-row-read',
]);

function verdictFor(differences: IndexResultDifference[]): IndexResultVerdict {
  if (differences.some((d) => !d.code)) {
    return 'mismatch';
  }
  return differences.some((d) => supersedingCodes.has(d.code))
    ? 'superseded'
    : 'match';
}

// An error's kind is its type, its status and the typed marker, if any, that
// says how it failed. Its message may differ between producers, apart from
// the one a render gets when its stack overflows, which is how today's render
// fails on a computed cycle.
export function errorKind(
  type: string,
  error: SerializedError,
): ComparedCardError['error'] {
  let code =
    (
      [
        'renderTimeout',
        'rendererCrashed',
        'gatewayFailure',
        'visitRequestFailure',
      ] as const
    ).find((marker) => error[marker]) ??
    (error.message?.includes('Maximum call stack size exceeded')
      ? 'stack-overflow'
      : undefined);
  return code
    ? { type, status: error.status, code }
    : { type, status: error.status };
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

// The differences that may be allowed, by field.
interface FieldAllowances {
  // Fields the Node producer nulled in place of fallback text, each as
  // `column:path` with its item indexes, with the fallback text when the
  // producer knows it.
  fallbacks: Map<string, string | undefined>;
  // Computed fields whose value a read JavaScript sees as `undefined` reached,
  // each as `column:fieldPath`, without item indexes.
  undefinedReads: string[];
  // The links the search doc holds as `{ id }`, by path.
  unexpandedLinks: Set<string>;
  // Whether the first is a spelling the browser can give the card that the
  // second, the Node result's absolute reference, leads to.
  isLoadedSpelling(loaded: string, stored: string): boolean;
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
// spelled (`allowLoadedLinkSpellings` then allows some). A key whose value is
// `undefined` is absent, as it is once stored. `path` locates a difference;
// `fieldPath` is the same path without array indices, which is how the Node
// producer names a field, so a field inside a `containsMany` element is named
// once for every element.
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
    if (
      column === 'search_doc' &&
      allowances.unexpandedLinks.has(path) &&
      isUnexpandedLink(a) &&
      isUnexpandedLink(b) &&
      a.id !== b.id &&
      allowances.isLoadedSpelling(a.id, b.id)
    ) {
      out.push({
        column,
        path: joinKey(path, 'id'),
        code: 'loaded-link-spelling',
      });
      return;
    }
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
        // The search doc leaves out a value that a formula didn't find.
        let code = inA
          ? fallbackCode(allowances, `${column}:${keyPath}`, present)
          : undefined;
        if (code) {
          difference.code = code;
        }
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
  // `fallback-null`: the Node producer nulled a field where the browser's
  // JavaScript caught an error and returned fallback text. It is verified
  // only when the browser holds the very text the `catch` returns.
  let code =
    b === null ? fallbackCode(allowances, `${column}:${path}`, a) : undefined;
  if (
    !code &&
    readsUndefined(allowances, `${column}:${fieldPath}`) &&
    isUndefinedReadDivergence(a, b)
  ) {
    code = 'undefined-read';
  }
  out.push(code ? { column, path, code } : { column, path });
}

// The code for a field that has no value in the Node result and `text` in the
// browser's, when the Node producer reported a fallback there that allows it.
function fallbackCode(
  { fallbacks }: FieldAllowances,
  key: string,
  text: unknown,
): AllowedDifferenceCode | undefined {
  if (typeof text !== 'string' || !fallbacks.has(key)) {
    return undefined;
  }
  let fallback = fallbacks.get(key);
  return fallback === undefined
    ? 'fallback-null-unverified'
    : fallback === text
      ? 'fallback-null'
      : undefined;
}

// What a search doc holds for a link it doesn't expand.
function isUnexpandedLink(
  value: Record<string, unknown>,
): value is Record<string, unknown> & { id: string } {
  return typeof value.id === 'string' && Object.keys(value).length === 1;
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
//   "null", or "NaN" where BXL's printed a number, and the strings are
//   otherwise equal. Each may stay as it is, since the text may have held the
//   word.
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
    return isUndefinedReadText(browser, node);
  }
  return browser === false && node === true;
}

// What BXL's text may hold where JavaScript's holds each word: a number as
// `String`, `toFixed` or `toLocaleString('en-US')` prints it.
const UNDEFINED_READ_WORDS: Record<string, RegExp[]> = {
  undefined: [/undefined/y, /null/y],
  NaN: [
    /NaN/y,
    /-?(?:\d+(?:\.\d+)?(?:e[+-]\d+)?|Infinity|∞)/y,
    /-?\d{1,3}(?:,\d{3})+(?:\.\d+)?/y,
  ],
};

// Whether the texts are equal but for those words. It keeps every offset in
// `node` that the browser's text so far can end at, rather than building one
// pattern: a comma may group digits or separate numbers, so a pattern for a
// long list of them could backtrack without end.
function isUndefinedReadText(browser: string, node: string): boolean {
  let offsets = new Set([0]);
  for (let part of browser.split(/(undefined|NaN)/)) {
    let next = new Set<number>();
    for (let offset of offsets) {
      if (!Object.hasOwn(UNDEFINED_READ_WORDS, part)) {
        if (node.startsWith(part, offset)) {
          next.add(offset + part.length);
        }
        continue;
      }
      for (let word of UNDEFINED_READ_WORDS[part]) {
        word.lastIndex = offset;
        if (word.test(node)) {
          next.add(word.lastIndex);
        }
      }
    }
    offsets = next;
  }
  return offsets.has(node.length);
}

function hasValue(object: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(object, key) && object[key] !== undefined;
}

// A module in the browser's deps that the Node deps leave out is allowed
// when it is outside the card's schema and the Node render edge holds it, or
// when no definition the card reaches imports it. A card or file dep on one
// side only is a mismatch, and so is a schema module, which the modules of
// the browser's own `types` always are, down to the first the host bundles.
// Neither side follows that one to what it extends, so a later one is there for
// another reason, such as a realm module's own import of `field`. One way, the
// Node deps need only cover the browser's.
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
  let ownModules = (browser.types ?? []).map((type) =>
    type.slice(0, type.lastIndexOf('/')),
  );
  let firstBundled = ownModules.findIndex(isBundledModule);
  let typeModules = new Set(
    firstBundled === -1 ? ownModules : ownModules.slice(0, firstBundled + 1),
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
// no broken link to it. A reference's realm may be spelled by its prefix or its
// URL.
function compareBrokenLinks(
  browserResult: ComparedCardResult,
  node: BrokenLinkSummary[],
  {
    depFormsForReference = defaultDepForms,
    unresolveURL = (url) => url,
  }: CompareIndexResultsOptions,
): IndexResultDifference[] {
  let browser = browserResult.brokenLinks;
  let browserDeps = new Set(browserResult.deps);
  let keyOf = (l: BrokenLinkSummary) =>
    JSON.stringify([l.fieldName, unresolveURL(l.reference), l.kind]);
  let browserKeys = new Set(browser.map(keyOf));
  let browserBrokenTargets = new Set(
    browser.map((l) => unresolveURL(l.reference)),
  );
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
        !browserBrokenTargets.has(unresolveURL(link.reference)) &&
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

function defaultDepForms(reference: string): string[] {
  return [reference, `${reference}.json`];
}

// Gives `extra-broken-links` to each dep only the Node result has that is the
// target of a broken link with that code.
function allowExtraBrokenTargets(
  browser: ComparedCardResult,
  brokenLinks: IndexResultDifference[],
  { depFormsForReference = defaultDepForms }: CompareIndexResultsOptions,
  deps: IndexResultDifference[],
) {
  let targets = new Set(
    brokenLinks.flatMap(({ code, url }) =>
      code === 'extra-broken-links' ? depFormsForReference(url!) : [],
    ),
  );
  for (let difference of deps) {
    let { column, url } = difference;
    if (
      column === 'deps' &&
      targets.has(url!) &&
      !browser.deps.includes(url!)
    ) {
      difference.code = 'extra-broken-links';
    }
  }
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
  // What the extract found wrong with the file's frontmatter, as the row's
  // `diagnostics` hold it.
  frontmatterDiagnostics?: Partial<Diagnostics>;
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
  let none: FieldAllowances = {
    fallbacks: new Map(),
    undefinedReads: [],
    unexpandedLinks: new Set(),
    isLoadedSpelling: () => false,
  };
  let diff = (column: IndexResultColumn, a: unknown, b: unknown) =>
    diffJSON(column, '', '', a, b, none, differences);
  diff('search_doc', browser.searchDoc, node.searchDoc);
  diff('pristine_doc', browser.resource, node.resource);
  diff('types', browser.types, node.types);
  diff('display_names', browser.displayNames, node.displayNames);
  diff(
    'diagnostics',
    browser.frontmatterDiagnostics,
    node.frontmatterDiagnostics,
  );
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

// Adds an object key to a JSON path.
export function joinKey(path: string, key: string): string {
  if (/^[A-Za-z_$][\w$]*$/.test(key)) {
    return path ? `${path}.${key}` : key;
  }
  return `${path}[${JSON.stringify(key)}]`;
}
