// `indexingErrors`: what is wrong in a realm's index, as a procedure (ADR 055
// §1.1, §1.3). The work of the indexing errors route (`GET _indexing-errors`
// with `application/vnd.api+json`). The route serves it through
// `Realm.serve`, and `/mcp`'s in-process access runs it through
// `Realm.execute`, each under the clearance the realm's Clear granted the
// call, so both give one answer for one requester (ADR 057 §1.1).
//
// The report covers the whole realm: every index row that failed to index or
// carries a finding (broken links, unparseable frontmatter, tool schemas that
// failed, transient render failures that used up their retries), and every
// rendering whose transient render failures used up theirs. It waits first,
// bounded, on the indexing a caller is most likely asking about (see
// `RealmProcedureHost.drainForIndexReport`), and says when indexing was still
// in flight as it answered.
//
// Given a write's client request id (`touchedBy`), the report is on that one
// write instead: it finds the write's index jobs in the jobs table, waits for
// them up to `waitMs`, and reports only the findings on the index rows they
// rewrote, which includes the written files' dependents. It reads the jobs
// table rather than this replica's in-flight passes, so it answers the same
// whichever replica took the write. `meta.write` says how the write's
// indexing went (`WriteReport`). Given a list of ids, the report is on each
// of those writes, within one wait: `meta.writes` says how each went, in the
// list's order, and `data` lists each finding on what any of them rewrote
// once.
//
// A run that has staged a file or a removal in the realm is refused the report
// (`run-staged`, ADR 027 §1.3): the index holds only what the realm made from
// its committed files, so the report would describe files the run no longer
// sees.
//
// The stored error documents keep their stacks here. Whether a caller is shown
// them is the HTTP adapter's disclosure rule (`Disclosure.withholdStacks`).

import type { SerializedError } from '../../error.ts';
import { transientRenderRetriesExhausted } from '../../error.ts';
import { withoutQueueClaim } from '../../jobs/queue-claim.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import { invalidInput, workRefusal } from '../work-refusal.ts';
import type { Refusal } from '../refusal-value.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

export interface IndexingErrorsInput {
  // The URL the call named, which a refusal names.
  url: string;
  // Answer from the index as it stands, without waiting on indexing: a
  // request that asks not to wait, or one from inside a render.
  skipIndexWait: boolean;
  // The client request id of the write to report on, alone, or the ids of
  // the writes to report on together (1 to `MAX_REPORTED_WRITES`). Absent,
  // the report covers the whole realm.
  touchedBy?: string | string[];
  // How long to wait for those writes' indexing to finish, in milliseconds,
  // from 0 to `MAX_WRITE_WAIT_MS`. Absent, `DEFAULT_WRITE_WAIT_MS`. Only
  // with `touchedBy`. `skipIndexWait` makes it 0.
  waitMs?: number;
}

// The longest wait a report on one write takes: inside the connector's limit
// on one tool call (55 s, ADR 057 §1.5), with room left for the report's own
// queries, so a tool that passes it through still answers within that limit.
export const MAX_WRITE_WAIT_MS = 50_000;

// The wait a report on one write takes when the caller names none: the read
// budget a report on the whole realm waits within.
export const DEFAULT_WRITE_WAIT_MS = 10_000;

// The most writes one report is on: each one still pending is read again
// whenever an index job finishes while the report waits.
export const MAX_REPORTED_WRITES = 20;

// How the indexing of the write a report is on went.
//
// - `clean`: indexed, and no finding on any row its indexing rewrote.
// - `errors`: indexed, and `data` lists the findings. A rendering whose
//   transient render failures used up their retries is one of them: it kept
//   an older render, so the write is not known to be good.
// - `incomplete`: its indexing took more index jobs than one report follows,
//   and no finding is on any row the jobs it followed rewrote. The jobs left
//   out may not have finished, so the write is not known to be good: the
//   report on the whole realm (without `touchedBy`) covers the rest.
// - `pending`: its indexing had not finished when the wait ran out. Ask
//   again.
// - `index-failed`: one of its index jobs was rejected; `failure` says why.
// - `no-index-pass`: no index job of this realm carries the id (see
//   `WriteIndexOutcome`).
export type WriteOutcome =
  | 'clean'
  | 'errors'
  | 'incomplete'
  | 'pending'
  | 'index-failed'
  | 'no-index-pass';

export interface WriteReport {
  touchedBy: string;
  outcome: WriteOutcome;
  // The index rows the write's indexing rewrote (`clean`, `errors` and
  // `incomplete`): for `incomplete`, those its followed jobs rewrote.
  indexedURLs?: string[];
  // False when the report followed only part of the write's indexing
  // (`incomplete`, or `errors` found in that part).
  complete?: false;
  // The rejected job's message (`index-failed`).
  failure?: string;
}

// An index row the report reads: one that failed to index or carries a
// finding.
export interface IndexingErrorRow {
  url: string;
  type: string;
  has_error: boolean | null;
  error_doc: SerializedError | null;
  diagnostics: Record<string, unknown> | null;
}

// A rendering whose transient render failures used up their retries.
export interface StaleRenderingRow {
  url: string;
  type: string;
  diagnostics: Record<string, unknown> | null;
}

export type IndexingFindingType =
  | 'indexing-error'
  | 'broken-link'
  | 'frontmatter-error'
  | 'tool-schema-error'
  | 'transient-render-retries-exhausted';

// One finding, as a JSON:API resource.
export interface IndexingFinding {
  type: IndexingFindingType;
  id: string;
  attributes: Record<string, unknown>;
}

// The report, as the route's JSON:API document.
export interface IndexingErrorsReport {
  data: IndexingFinding[];
  meta: {
    // Present when the report answered while indexing was still in flight,
    // so rows a pending pass rewrites may still change.
    indexPending?: true;
    // How many index rows and renderings are stale because their transient
    // render failures used up their retries.
    transientRenderRetriesExhausted: number;
    // Present when the report is on one write (`touchedBy` names one id).
    write?: WriteReport;
    // Present when the report is on a list of writes (`touchedBy` is a
    // list): one report per distinct id, in the list's order.
    writes?: WriteReport[];
  };
}

// The report reads the index alone, which no policy grant opens, so the
// realm ACL alone decides who may read it (`RouteOptions.aclOnly`).
export const INDEXING_ERRORS: RealmDescriptor = {
  name: 'indexing-errors.read',
  level: 'read',
  posture: { aclOnly: true },
};

// What the procedure reads of the realm.
type Reads = Pick<
  RealmProcedureHost,
  | 'runHasStaged'
  | 'drainForIndexReport'
  | 'writeIndexOutcomes'
  | 'indexingErrorRows'
  | 'staleRenderingRows'
>;

export const indexingErrors: RealmProcedure<
  IndexingErrorsInput,
  IndexingErrorsReport,
  Reads
> = defineProcedure(INDEXING_ERRORS, report);

// The words a report on the whole realm from the index refuses a run that has
// staged files with.
export function runStagedMessage(representation: string): string {
  return `${representation} unavailable: this run has staged files, and the index holds only what the realm made from the committed ones`;
}

// The refusal a run that has staged files in the realm is given for a report
// on the whole realm from the index, naming the URL the call named.
export function runStagedRefusal(
  clearance: Clearance,
  url: string,
  representation: string,
): Refusal {
  return workRefusal(
    clearance,
    { code: 'run-staged', id: url },
    runStagedMessage(representation),
  );
}

async function report(
  { url, skipIndexWait, touchedBy, waitMs }: IndexingErrorsInput,
  clearance: Clearance,
  host: Reads,
): Promise<IndexingErrorsReport | Refusal> {
  let invalid = invalidWriteFilter(touchedBy, waitMs);
  if (invalid) {
    return invalidInput(clearance, invalid);
  }
  let { run } = clearance;
  if (run && (await host.runHasStaged(run))) {
    return runStagedRefusal(clearance, url, 'indexing errors');
  }
  if (touchedBy !== undefined) {
    let wait = skipIndexWait ? 0 : (waitMs ?? DEFAULT_WRITE_WAIT_MS);
    if (typeof touchedBy === 'string') {
      let { data, writes } = await writeReports([touchedBy], wait, host);
      return {
        data,
        meta: {
          transientRenderRetriesExhausted: retriesExhaustedCount(data),
          write: writes[0],
        },
      };
    }
    let { data, writes } = await writeReports(
      [...new Set(touchedBy)],
      wait,
      host,
    );
    return {
      data,
      meta: {
        transientRenderRetriesExhausted: retriesExhaustedCount(data),
        writes,
      },
    };
  }
  // A caller that pushes a fix and polls the report straight away sees the
  // error the fix cleared go, or a fresh failure from the same write.
  let { indexPending } = await host.drainForIndexReport({
    user: clearance.effectiveUser,
    anonymous: clearance.anonymous === true,
    skipWait: skipIndexWait,
  });
  let data = await findings(host);
  return {
    data,
    meta: {
      ...(indexPending ? { indexPending: true } : {}),
      transientRenderRetriesExhausted: retriesExhaustedCount(data),
    },
  };
}

// Why a filter to one write is not well formed, or undefined where it is.
function invalidWriteFilter(
  touchedBy: string | string[] | undefined,
  waitMs: number | undefined,
): string | undefined {
  if (typeof touchedBy === 'string' && touchedBy.length === 0) {
    return 'touchedBy must name a client request id';
  }
  if (
    Array.isArray(touchedBy) &&
    (touchedBy.length === 0 ||
      touchedBy.length > MAX_REPORTED_WRITES ||
      !touchedBy.every((id) => typeof id === 'string' && id.length > 0))
  ) {
    return `touchedBy must name from 1 to ${MAX_REPORTED_WRITES} client request ids`;
  }
  if (waitMs === undefined) {
    return undefined;
  }
  if (touchedBy === undefined) {
    return 'waitMs is only taken with touchedBy';
  }
  if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_WRITE_WAIT_MS) {
    return `waitMs must be a whole number of milliseconds from 0 to ${MAX_WRITE_WAIT_MS}`;
  }
  return undefined;
}

// The reports on the writes `touchedBy` names, in its order, and the
// findings on every row their indexing rewrote, each once.
async function writeReports(
  touchedBy: string[],
  waitMs: number,
  host: Reads,
): Promise<{ data: IndexingFinding[]; writes: WriteReport[] }> {
  let outcomes = await host.writeIndexOutcomes(touchedBy, waitMs);
  let data = await findings(
    host,
    [
      ...new Set(
        outcomes.flatMap((outcome) =>
          outcome.kind === 'indexed' ? outcome.urls : [],
        ),
      ),
    ].sort(),
  );
  let writes = touchedBy.map((id, index): WriteReport => {
    let outcome = outcomes[index];
    if (outcome.kind !== 'indexed') {
      return {
        touchedBy: id,
        outcome: outcome.kind,
        ...(outcome.kind === 'index-failed'
          ? { failure: outcome.message }
          : {}),
      };
    }
    let urls = new Set(outcome.urls);
    let found = data.some((finding) =>
      urls.has(finding.attributes.url as string),
    );
    return {
      touchedBy: id,
      outcome: found ? 'errors' : outcome.complete ? 'clean' : 'incomplete',
      indexedURLs: outcome.urls,
      ...(outcome.complete ? {} : { complete: false as const }),
    };
  });
  return { data, writes };
}

// The findings on the realm's index rows and renderings, or only on those at
// `urls`.
async function findings(
  host: Reads,
  urls?: string[],
): Promise<IndexingFinding[]> {
  let rowFindings = (await host.indexingErrorRows(urls)).flatMap(findingsOf);
  let renderingFindings = (await host.staleRenderingRows(urls)).map(
    (row): IndexingFinding => ({
      type: 'transient-render-retries-exhausted',
      id: `html::${row.type}::${row.url}::transient-render-retries-exhausted`,
      attributes: {
        url: row.url,
        entryType: row.type,
        channel: 'html',
        failedRenders: row.diagnostics?.transientRenderFailureRenders ?? null,
        transientRenderError: row.diagnostics?.transientRenderError ?? null,
      },
    }),
  );
  return [...renderingFindings, ...rowFindings];
}

function retriesExhaustedCount(data: IndexingFinding[]): number {
  return data.filter(
    (finding) => finding.type === 'transient-render-retries-exhausted',
  ).length;
}

// The findings one index row carries. A single row can carry more than one
// independent finding — e.g. a markdown skill with both unparseable
// frontmatter and a broken card reference in its body — and each is its own
// resource, so a consumer filtering by `type` (the JSON CLI, or anyone
// selecting only 'broken-link') never loses a signal just because it
// co-occurs with another.
//
// 'indexing-error' = row.has_error = TRUE (rendered/indexed badly).
//   Any brokenLinks ride along as an attribute since the row's headline is
//   the render failure, not the dead targets.
// 'broken-link' = the index row is healthy but the rendered card has dead
//   linksTo/linksToMany targets surfaced by render.meta.
// 'frontmatter-error' = the index row is healthy but the file's YAML
//   frontmatter wouldn't parse, so anything it declared was dropped.
// 'tool-schema-error' = the index row is healthy but one or more of the
//   skill's frontmatter tools failed schema generation, so those tools won't
//   be callable until fixed.
// 'transient-render-retries-exhausted' = the row kept its last good content
//   because its visit kept failing transiently through every retry.
// All classes share the (entryType, url) key; the discriminator lets
// consumers branch on which attributes to read.
function findingsOf(row: IndexingErrorRow): IndexingFinding[] {
  let brokenLinks =
    row.diagnostics && Array.isArray(row.diagnostics.brokenLinks)
      ? (row.diagnostics.brokenLinks as unknown[])
      : null;
  let frontmatterParseError =
    row.diagnostics &&
    typeof row.diagnostics.frontmatterParseError === 'object' &&
    row.diagnostics.frontmatterParseError !== null
      ? (row.diagnostics.frontmatterParseError as Record<string, unknown>)
      : null;
  let toolSchemaErrors =
    row.diagnostics && Array.isArray(row.diagnostics.toolSchemaErrors)
      ? (row.diagnostics.toolSchemaErrors as unknown[])
      : null;
  // Source of truth is the row's `has_error` column: the query admits rows
  // with `has_error = TRUE` OR diagnostic findings, so a row can arrive here
  // with `has_error = FALSE` but non-empty diagnostics. Branching on
  // `row.error_doc != null` instead would silently drop any row where
  // `has_error = TRUE` but `error_doc` is NULL.
  let hasError = row.has_error === true;
  let baseAttributes = {
    url: row.url,
    entryType: row.type,
    // Any reader of the realm can call this (see `withoutQueueClaim`).
    diagnostics: row.diagnostics
      ? withoutQueueClaim(row.diagnostics)
      : row.diagnostics,
  };
  let findings: {
    type: IndexingFindingType;
    attributes: Record<string, unknown>;
  }[] = [];
  if (hasError) {
    let attributes: Record<string, unknown> = {
      ...baseAttributes,
      errorDoc: row.error_doc,
    };
    if (brokenLinks && brokenLinks.length > 0) {
      attributes.brokenLinks = brokenLinks;
    }
    findings.push({ type: 'indexing-error', attributes });
  } else {
    if (frontmatterParseError) {
      findings.push({
        type: 'frontmatter-error',
        attributes: { ...baseAttributes, frontmatterParseError },
      });
    }
    if (toolSchemaErrors && toolSchemaErrors.length > 0) {
      findings.push({
        type: 'tool-schema-error',
        attributes: { ...baseAttributes, toolSchemaErrors },
      });
    }
    if (brokenLinks && brokenLinks.length > 0) {
      findings.push({
        type: 'broken-link',
        attributes: { ...baseAttributes, brokenLinks },
      });
    }
    if (
      Array.isArray(row.diagnostics?.transientRenderFailure) &&
      transientRenderRetriesExhausted(
        row.diagnostics?.transientRenderFailureRenders as number,
      )
    ) {
      findings.push({
        type: 'transient-render-retries-exhausted',
        attributes: {
          ...baseAttributes,
          channel: 'index',
          failedRenders: row.diagnostics?.transientRenderFailureRenders,
          transientRenderError: row.diagnostics?.transientRenderError,
        },
      });
    }
  }
  return findings.map((finding) => ({
    type: finding.type,
    // `(type, url)` is the boxel_index PK partition; encoding both keeps the
    // JSON:API resource id unique when the same URL fails as both 'instance'
    // and 'file'. When a single row yields more than one finding the finding
    // class is appended too, so the two resources don't collide on a shared
    // id.
    id:
      findings.length > 1
        ? `${row.type}::${row.url}::${finding.type}`
        : `${row.type}::${row.url}`,
    attributes: finding.attributes,
  }));
}
