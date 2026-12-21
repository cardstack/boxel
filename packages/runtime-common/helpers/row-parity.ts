import type { SerializedError } from '../error.ts';
import {
  compareIndexResults,
  type BrowserIndexResult,
  type IndexResultComparison,
  type NodeIndexResult,
} from '../index-runner/compare-index-results.ts';
import type { IndexVisitOutput } from '../index-runner/index-visit-producer.ts';

export interface RowParityOptions {
  // Every module reachable through the static import graph of any definition
  // the card reaches, its linked cards' included.
  staticImportGraph: ReadonlySet<string>;
}

// Asserts that two producers' results for the same card agree as row parity
// requires: a `match`, allowed differences included. Indexing tests call it
// on their fixtures, so a parity gap fails in CI before the shadow sees it.
// The failure message lists each difference's column, path and code, never a
// value. Returns the comparison, so a test can assert the allowed
// differences it expects.
export function assertRowParity(
  assert: Assert,
  browser: IndexVisitOutput,
  node: IndexVisitOutput,
  options: RowParityOptions,
): IndexResultComparison {
  let comparison = compareIndexResults(
    comparedResult(browser, 'browser'),
    comparedResult(node, 'node'),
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
): BrowserIndexResult & NodeIndexResult {
  let card = output.card;
  let error = card?.error?.error ?? output.pageUnusableError?.error;
  if (error) {
    return {
      kind: 'error',
      sourceContentHash: card?.sourceContentHash ?? null,
      error: errorKind(error),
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
    types: card.types ?? [],
    displayNames: card.displayNames ?? [],
    deps: card.deps ?? [],
    brokenLinks: output.diagnostics?.brokenLinks ?? [],
  };
}

// An error's kind is its status and the typed marker, if any, that says how
// it failed. Its message may differ between producers.
function errorKind(error: SerializedError): { status: number; code?: string } {
  let code = (
    [
      'renderTimeout',
      'rendererCrashed',
      'gatewayFailure',
      'visitRequestFailure',
    ] as const
  ).find((marker) => error[marker]);
  return code ? { status: error.status, code } : { status: error.status };
}
