import {
  compareFileResults,
  compareIndexResults,
  errorKind,
  type BrowserIndexResult,
  type ComparedFileResult,
  type CompareIndexResultsOptions,
  type IndexResultComparison,
  type NodeIndexResultFacts,
} from '../index-runner/compare-index-results.ts';
import type { IndexVisitOutput } from '../index-runner/index-visit-producer.ts';
import { isScopedCSSRequest } from '../scoped-css.ts';

type NodeVisitOutput = IndexVisitOutput &
  Omit<NodeIndexResultFacts, 'crossRealmReads' | 'sameRealmReads'>;

// How two producers' results for the same file compare: the card's instance
// row, and then the file row, whose differences have no allowed code. The Node
// producer's output carries, beside the visit's output, what only it reports.
// Both producers visit the same realm state, so no read can be stale and the
// comparison takes none.
export function compareVisits(
  browser: IndexVisitOutput,
  node: NodeVisitOutput,
  options: CompareIndexResultsOptions,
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
      'row parity: neither producer returned a result for the file',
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
