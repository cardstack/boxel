import type { SerializedError } from '../error.ts';
import {
  compareIndexResults,
  type BrowserIndexResult,
  type ComparedCardError,
  type CompareIndexResultsOptions,
  type IndexResultComparison,
  type NodeIndexResultFacts,
} from '../index-runner/compare-index-results.ts';
import type { IndexVisitOutput } from '../index-runner/index-visit-producer.ts';

// Asserts that two producers' results for the same card agree as row parity
// requires: a `match`, allowed differences included. Indexing tests call it
// on their fixtures, so a parity gap fails in CI before the shadow sees it.
// The Node producer's output carries, beside the visit's output, what only
// it reports. Both producers visit the same realm state, so no cross-realm
// read can be stale and the helper takes none. The failure message lists each difference's column, path and
// code, never a value. Returns the comparison, so a test can assert the
// allowed differences it expects.
export function assertRowParity(
  assert: Assert,
  browser: IndexVisitOutput,
  node: IndexVisitOutput & Omit<NodeIndexResultFacts, 'crossRealmReads'>,
  options: CompareIndexResultsOptions,
): IndexResultComparison {
  let { renderEdgeModules, nulledFields, omittedFieldReads, offSnapshotReads } =
    node;
  let comparison = compareIndexResults(
    comparedResult(browser, 'browser'),
    {
      ...comparedResult(node, 'node'),
      renderEdgeModules,
      nulledFields,
      omittedFieldReads,
      offSnapshotReads,
    },
    options,
  );
  let lines = comparison.differences.map(
    (d) =>
      `  ${d.column} ${d.path || '(whole column)'}` +
      (d.url ? ` ${d.url}` : '') +
      (d.code ? ` [${d.code}]` : '') +
      (d.nullVersusAbsent ? ' (null versus absent)' : ''),
  );
  assert.pushResult({
    result: comparison.verdict === 'match',
    actual: comparison.verdict,
    expected: 'match',
    message: [`row parity: ${comparison.verdict}`, ...lines].join('\n'),
  });
  return comparison;
}

// The card result a producer's output becomes, in the shape the comparison
// reads.
function comparedResult(
  output: IndexVisitOutput,
  producer: 'browser' | 'node',
): BrowserIndexResult {
  let card = output.card;
  let errorEntry = card?.error ?? output.pageUnusableError;
  if (errorEntry) {
    return {
      kind: 'error',
      sourceContentHash: card?.sourceContentHash ?? null,
      error: errorKind(errorEntry.type, errorEntry.error),
      deps: errorEntry.error.deps ?? [],
    };
  }
  if (!card) {
    throw new Error(
      `row parity compares card results, and the ${producer} producer returned none`,
    );
  }
  return {
    kind: 'card',
    sourceContentHash: card.sourceContentHash ?? null,
    serialized: card.serialized,
    searchDoc: card.searchDoc,
    types: card.types,
    displayNames: card.displayNames,
    deps: card.deps ?? [],
    brokenLinks: output.diagnostics?.brokenLinks ?? [],
  };
}

// An error's kind is its type, its status and the typed marker, if any, that
// says how it failed. Its message may differ between producers, apart from
// the one a render gets when its stack overflows, which is how today's render
// fails on a computed cycle.
function errorKind(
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
