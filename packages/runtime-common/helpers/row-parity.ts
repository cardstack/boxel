import {
  compareFileResults,
  compareIndexResults,
  describeDifference,
  errorKind,
  type AllowedDifferenceCode,
  type BrowserIndexResult,
  type ComparedFileResult,
  type CompareIndexResultsOptions,
  type IndexResultComparison,
  type NodeIndexResultFacts,
} from '../index-runner/compare-index-results.ts';
import type { IndexVisitOutput } from '../index-runner/index-visit-producer.ts';
import { isScopedCSSRequest } from '../scoped-css.ts';

export interface RowParityOptions extends CompareIndexResultsOptions {
  // The allowed-difference codes this fixture is expected to produce. Any
  // other code fails the assertion, so an allowed difference never passes
  // unnoticed. Defaults to none.
  expectedCodes?: AllowedDifferenceCode[];
}

// Asserts that two producers' results for the same file agree as row parity
// requires: the card's instance row a `match`, with only the allowed
// differences the fixture expects, and the file row exactly equal. Indexing
// tests call it on their fixtures, so a parity gap fails in CI before the
// shadow sees it. The Node producer's output carries, beside the visit's
// output, what only it reports. Both producers visit the same realm state, so
// no read can be stale and the helper takes none. The failure
// message lists each difference's row, column, path and code, never a value.
// Returns the comparison, file-row differences included.
export function assertRowParity(
  assert: Assert,
  browser: IndexVisitOutput,
  node: IndexVisitOutput &
    Omit<NodeIndexResultFacts, 'crossRealmReads' | 'sameRealmReads'>,
  { expectedCodes = [], ...options }: RowParityOptions,
): IndexResultComparison {
  let {
    renderEdgeModules,
    nulledFields,
    undefinedReads,
    offSnapshotReads,
    unreadableUnderPolicyReads,
    errorRowReads,
    linkChecks,
    unexpandedLinks,
  } = node;
  let browserCard = comparedResult(browser);
  let nodeCard = comparedResult(node);
  // Every visited file gets a file result or an error, so two empty outputs
  // mean the fixture was never visited, not that the producers agree.
  if (!browserCard && !nodeCard && !browser.fileExtract && !node.fileExtract) {
    throw new Error(
      'assertRowParity: neither producer returned a result for the file',
    );
  }
  let comparison: IndexResultComparison =
    browserCard && nodeCard
      ? compareIndexResults(
          browserCard,
          {
            ...nodeCard,
            renderEdgeModules,
            nulledFields,
            undefinedReads,
            offSnapshotReads,
            unreadableUnderPolicyReads,
            errorRowReads,
            unexpandedLinks,
            // Without the rows' versions, by which one could be stale.
            linkChecks: linkChecks?.map(({ row: _row, ...check }) => check),
          },
          options,
        )
      : browserCard || nodeCard
        ? // One producer returned a card result and the other none.
          {
            verdict: 'mismatch',
            differences: [{ column: 'pristine_doc', path: '' }],
          }
        : // Neither returned a card result; the file rows decide.
          { verdict: 'match', differences: [] };
  let fileDifferences = compareFileResults(
    comparedFile(browser),
    comparedFile(node),
  );
  let differences = [...comparison.differences, ...fileDifferences];
  let verdict =
    comparison.verdict === 'match' && fileDifferences.length > 0
      ? 'mismatch'
      : comparison.verdict;
  let unexpected = differences.filter(
    (d) => d.code && !expectedCodes.includes(d.code),
  );
  assert.pushResult({
    result: verdict === 'match' && unexpected.length === 0,
    actual: verdict,
    expected: 'match',
    message: [
      `row parity: ${verdict}` +
        (unexpected.length ? ', with allowed differences not expected' : ''),
      ...differences.map((d) => `  ${describeDifference(d)}`),
    ].join('\n'),
  });
  return { verdict, differences };
}

// The card result a producer's output becomes, in the shape the comparison
// reads, or `undefined` when it produced none. A page that died after the
// card pass leaves the card result standing, as the pass keeps it.
function comparedResult(
  output: IndexVisitOutput,
): BrowserIndexResult | undefined {
  let card = output.card;
  let errorEntry = card ? card.error : output.pageUnusableError;
  if (errorEntry) {
    return {
      kind: 'error',
      sourceContentHash: card?.sourceContentHash ?? null,
      error: errorKind(errorEntry.type, errorEntry.error),
      deps: rowDeps(errorEntry.error.deps),
      types: errorEntry.types ?? null,
    };
  }
  if (!card) {
    return undefined;
  }
  return {
    kind: 'card',
    sourceContentHash: card.sourceContentHash ?? null,
    serialized: card.serialized,
    searchDoc: card.searchDoc,
    types: card.types,
    displayNames: card.displayNames,
    deps: rowDeps(card.deps),
    brokenLinks: output.diagnostics?.brokenLinks ?? [],
  };
}

// The deps a row keeps: `boxel_index` holds no stylesheets, and the index writer
// drops the ones a visit reports.
function rowDeps(deps: string[] | null | undefined): string[] {
  return (deps ?? []).filter((dep) => !isScopedCSSRequest(dep));
}

function comparedFile(
  output: IndexVisitOutput,
): ComparedFileResult | undefined {
  let extract = output.fileExtract;
  if (!extract) {
    return undefined;
  }
  return {
    status: extract.status,
    ...(extract.error
      ? { error: errorKind(extract.error.type, extract.error.error) }
      : {}),
    searchDoc: extract.searchDoc,
    resource: extract.resource ?? null,
    types: extract.types ?? null,
    displayNames: extract.displayNames ?? null,
    deps: rowDeps(extract.deps),
    frontmatterDiagnostics: {
      ...extract.frontmatterDiagnostics,
      ...(extract.frontmatterParseError
        ? { frontmatterParseError: extract.frontmatterParseError }
        : {}),
    },
  };
}
