import type { Command } from 'commander';
import {
  getProfileManager,
  NO_ACTIVE_PROFILE_ERROR,
  type ProfileManager,
} from '../../lib/profile-manager.ts';
import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';
import { SupportedMimeType } from '@cardstack/runtime-common/supported-mime-type';
import { FG_GREEN, FG_RED, FG_YELLOW, RESET } from '../../lib/colors.ts';
import { cliLog } from '../../lib/cli-log.ts';
import { resolveRealmIdentifier } from '../../lib/resolve-realm-identifier.ts';

export interface IndexingErrorsCommandOptions {
  profileManager?: ProfileManager;
  /**
   * The client request id of one write (`boxel file write` prints it). The
   * report then covers only the index rows that write's indexing rewrote,
   * its dependents' included, and says how its indexing went in
   * `meta.write`.
   */
  touchedBy?: string;
  /**
   * How long the realm waits for that write's indexing to finish, in
   * milliseconds, from 0 to `MAX_WAIT_SECONDS` seconds. Only with
   * `touchedBy`; the realm's default wait applies without it.
   */
  waitMs?: number;
}

// The longest `--wait` the realm takes (its `MAX_WRITE_WAIT_MS`).
export const MAX_WAIT_SECONDS = 50;

// Resource for a row with `has_error = TRUE`: render/extract failed and
// the persisted SerializedError carries the cause.
export interface IndexingErrorEntry {
  type: 'indexing-error';
  id: string;
  attributes: {
    url: string;
    entryType: string;
    errorDoc: SerializedErrorLike | null;
    diagnostics: Record<string, unknown> | null;
    brokenLinks?: BrokenLinkLike[];
  };
}

// Resource for a row that indexed cleanly but holds broken
// linksTo / linksToMany targets surfaced via `diagnostics.brokenLinks`.
export interface BrokenLinkEntry {
  type: 'broken-link';
  id: string;
  attributes: {
    url: string;
    entryType: string;
    diagnostics: Record<string, unknown> | null;
    brokenLinks: BrokenLinkLike[];
  };
}

// Resource for a row that indexed cleanly but whose YAML frontmatter wouldn't
// parse, surfaced via `diagnostics.frontmatterParseError`. The file indexes
// body-only; anything the frontmatter declared (e.g. a skill's commands) was
// dropped.
export interface FrontmatterErrorEntry {
  type: 'frontmatter-error';
  id: string;
  attributes: {
    url: string;
    entryType: string;
    diagnostics: Record<string, unknown> | null;
    frontmatterParseError: FrontmatterParseErrorLike;
  };
}

// Resource for a skill row that indexed cleanly but where one or more
// frontmatter tools failed schema generation, surfaced via
// `diagnostics.toolSchemaErrors`. The skill's instructions (and remaining
// tools) index; the failed tools won't be callable until fixed.
export interface ToolSchemaErrorEntry {
  type: 'tool-schema-error';
  id: string;
  attributes: {
    url: string;
    entryType: string;
    diagnostics: Record<string, unknown> | null;
    toolSchemaErrors: ToolSchemaErrorLike[];
  };
}

// Resource for a row or rendering whose render kept failing transiently (it
// timed out, or its prerender request failed) through every retry. It keeps
// its last good content, so it reads as healthy; this is where that shows.
// `channel` says which: the index row ('index') or the rendering ('html').
export interface TransientRenderRetriesExhaustedEntry {
  type: 'transient-render-retries-exhausted';
  id: string;
  attributes: {
    url: string;
    entryType: string;
    channel: 'index' | 'html';
    failedRenders: number | null;
    transientRenderError: SerializedErrorLike | null;
    diagnostics?: Record<string, unknown> | null;
  };
}

export type IndexingErrorsEntry =
  | IndexingErrorEntry
  | BrokenLinkEntry
  | FrontmatterErrorEntry
  | ToolSchemaErrorEntry
  | TransientRenderRetriesExhaustedEntry;

export interface IndexingErrorsDocument {
  data: IndexingErrorsEntry[];
  meta?: {
    // Set when the realm answered while indexing was still in flight, so a
    // finding may yet appear or clear.
    indexPending?: boolean;
    // How many of `data` are transient-render-retries-exhausted findings.
    transientRenderRetriesExhausted?: number;
    // Present when the report is on one write (`touchedBy`).
    write?: WriteReportLike;
  };
}

// Mirror of WriteOutcome from runtime-common's indexing-errors procedure:
// how the indexing of the write a report is on went.
export type WriteOutcomeLike =
  | 'clean'
  | 'errors'
  | 'incomplete'
  | 'pending'
  | 'index-failed'
  | 'no-index-pass';

// Mirror of WriteReport from the same procedure.
export interface WriteReportLike {
  touchedBy: string;
  outcome: WriteOutcomeLike;
  // The index rows the write's indexing rewrote, its dependents' included.
  indexedURLs?: string[];
  // False when the report followed only part of the write's indexing.
  complete?: false;
  // The rejected index job's message (`index-failed`).
  failure?: string;
}

// Mirror of BrokenLinkSummary from @cardstack/runtime-common, kept local
// to avoid pulling the runtime-common barrel into the CLI bundle.
export interface BrokenLinkLike {
  fieldName: string;
  reference: string;
  kind: 'error' | 'not-found';
}

// Mirror of FrontmatterParseError from @cardstack/runtime-common, kept local
// for the same reason.
export interface FrontmatterParseErrorLike {
  message: string;
  line?: number;
  column?: number;
}

// Mirror of ToolSchemaError from @cardstack/runtime-common, kept local for
// the same reason.
export interface ToolSchemaErrorLike {
  module: string;
  name: string;
  message: string;
}

export interface IndexingErrorsResult {
  ok: boolean;
  document?: IndexingErrorsDocument;
  error?: string;
}

// Subset of SerializedError from @cardstack/runtime-common/error. Kept local
// so the CLI doesn't import the full error module just for a type.
interface SerializedErrorLike {
  message?: string;
  title?: string;
  status?: number;
  [key: string]: unknown;
}

interface IndexingErrorsCliOptions {
  realm: string;
  json?: boolean;
  touchedBy?: string;
  wait?: string;
}

const SHORT_MESSAGE_MAX = 100;

export async function indexingErrors(
  realmUrl: string,
  options: IndexingErrorsCommandOptions = {},
): Promise<IndexingErrorsResult> {
  let pm = options.profileManager ?? getProfileManager();
  let active = pm.getActiveProfile();
  if (!active) {
    return { ok: false, error: NO_ACTIVE_PROFILE_ERROR };
  }

  let resolvedRealm = await resolveRealmIdentifier(realmUrl, {
    profileManager: pm,
  });
  if (!resolvedRealm.ok) {
    return { ok: false, error: resolvedRealm.error };
  }
  realmUrl = resolvedRealm.url;

  let endpoint = new URL(`${ensureTrailingSlash(realmUrl)}_indexing-errors`);
  let { touchedBy, waitMs } = options;
  if (waitMs !== undefined && touchedBy === undefined) {
    return { ok: false, error: 'waitMs is only taken with touchedBy' };
  }
  if (touchedBy !== undefined) {
    endpoint.searchParams.set('touchedBy', touchedBy);
    if (waitMs !== undefined) {
      endpoint.searchParams.set('waitMs', String(waitMs));
    }
  }

  try {
    let response = await pm.authedRealmFetch(endpoint, {
      method: 'GET',
      headers: { Accept: SupportedMimeType.JSONAPI },
    });

    if (!response.ok) {
      let body = await response.text().catch(() => '(no body)');
      return {
        ok: false,
        error: `HTTP ${response.status}: ${body.slice(0, 300)}`,
      };
    }

    let document = (await response.json()) as IndexingErrorsDocument;
    // A realm server that predates the filter ignores it and reports on the
    // whole realm, which would read as this write's findings.
    if (touchedBy !== undefined && !document.meta?.write) {
      return {
        ok: false,
        error:
          'The realm server answered without a report on the write, so it may predate --touched-by. Run the command without --touched-by to check the whole realm.',
      };
    }
    return { ok: true, document };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// Collapse internal whitespace and cap at SHORT_MESSAGE_MAX for one-line
// terminal display. Shared by every finding formatter below.
function collapseAndTruncate(raw: string): string {
  let collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= SHORT_MESSAGE_MAX) {
    return collapsed;
  }
  return `${collapsed.slice(0, SHORT_MESSAGE_MAX - 1)}…`;
}

export function shortErrorMessage(
  errorDoc: SerializedErrorLike | null | undefined,
): string {
  if (!errorDoc) {
    return '<no error document>';
  }
  return collapseAndTruncate(
    errorDoc.title ?? errorDoc.message ?? '<no message>',
  );
}

export function registerIndexingErrorsCommand(realm: Command): void {
  realm
    .command('indexing-errors')
    .description(
      'List every card or module in a realm whose latest indexing attempt errored',
    )
    .requiredOption('--realm <realm-url>', 'The realm URL to query')
    .option(
      '--touched-by <client-request-id>',
      "Report on one write only: the client request id `boxel file write` printed. Covers the written file's dependents and says whether its indexing finished",
    )
    .option(
      '--wait <seconds>',
      `With --touched-by, how long to wait for the write's indexing to finish, from 0 to ${MAX_WAIT_SECONDS} (default: 10)`,
    )
    .option('--json', 'Output the full JSON-API document')
    .action(async (opts: IndexingErrorsCliOptions) => {
      let waitMs: number | undefined;
      if (opts.wait !== undefined) {
        let parsed = parseWaitSeconds(opts.wait, opts.touchedBy);
        if (typeof parsed === 'string') {
          console.error(`${FG_RED}Error:${RESET} ${parsed}`);
          process.exit(1);
        }
        waitMs = parsed;
      }
      let result = await indexingErrors(opts.realm, {
        touchedBy: opts.touchedBy,
        waitMs,
      });

      if (opts.json) {
        // Emit a discriminated payload on the error branch so a consumer
        // reading only stdout can tell "request failed" apart from "the
        // realm is healthy". Mirroring the failure on stderr + exit(1)
        // keeps the signal for humans and shell scripts.
        if (!result.ok) {
          cliLog.output(JSON.stringify({ error: result.error }, null, 2));
          console.error(`${FG_RED}Error:${RESET} ${result.error}`);
          process.exit(1);
        }
        cliLog.output(JSON.stringify(result.document ?? { data: [] }, null, 2));
        return;
      }

      if (!result.ok) {
        console.error(`${FG_RED}Error:${RESET} ${result.error}`);
        process.exit(1);
      }

      let write = result.document?.meta?.write;
      if (write) {
        let entries = result.document?.data ?? [];
        console.log(
          `${WRITE_OUTCOME_COLOR[write.outcome] ?? ''}${writeOutcomeSummary(write, entries.length)}${RESET}`,
        );
        for (let entry of entries) {
          console.log(formatEntry(entry));
        }
        return;
      }

      if (result.document?.meta?.indexPending) {
        console.log(
          `${FG_YELLOW}The realm is still indexing, so this list may change. Run the command again once indexing finishes.${RESET}`,
        );
      }
      let entries = result.document?.data ?? [];
      if (entries.length === 0) {
        console.log(`${FG_GREEN}No indexing errors.${RESET}`);
        return;
      }

      console.log(
        `${FG_GREEN}${entries.length} indexing finding${
          entries.length === 1 ? '' : 's'
        } for ${opts.realm}:${RESET}`,
      );
      for (let entry of entries) {
        console.log(formatEntry(entry));
      }
    });
}

// `--wait <seconds>` as the milliseconds the realm takes, or why it can't be.
export function parseWaitSeconds(
  raw: string,
  touchedBy: string | undefined,
): number | string {
  if (touchedBy === undefined) {
    return '--wait is only taken with --touched-by';
  }
  let seconds = /^(\d+(\.\d*)?|\.\d+)$/.test(raw) ? Number(raw) : NaN;
  if (!(seconds <= MAX_WAIT_SECONDS)) {
    return `--wait must be a number of seconds from 0 to ${MAX_WAIT_SECONDS}`;
  }
  return Math.round(seconds * 1000);
}

const WRITE_OUTCOME_COLOR: Record<WriteOutcomeLike, string> = {
  clean: FG_GREEN,
  errors: FG_RED,
  incomplete: FG_YELLOW,
  pending: FG_YELLOW,
  'index-failed': FG_RED,
  'no-index-pass': FG_YELLOW,
};

// The line that says how the indexing of the write a report is on went, and
// what to do next where there is something to do.
export function writeOutcomeSummary(
  write: WriteReportLike,
  findings: number,
): string {
  let id = write.touchedBy;
  switch (write.outcome) {
    case 'clean': {
      let indexed = write.indexedURLs?.length ?? 0;
      return `Write ${id} indexed cleanly (${indexed} file${indexed === 1 ? '' : 's'} indexed, its dependents included).`;
    }
    case 'errors':
      return `${findings} indexing finding${findings === 1 ? '' : 's'} for write ${id}${
        write.complete === false
          ? ', in the part of its indexing this report followed'
          : ''
      }:`;
    case 'incomplete':
      return `No findings in the part of write ${id}'s indexing this report followed, but its indexing took more index jobs than one report follows. Run the command without --touched-by to check the whole realm.`;
    case 'pending':
      return `Write ${id} is still indexing. Run the command again, or wait longer with --wait <seconds>.`;
    case 'index-failed':
      return `Indexing write ${id} failed: ${write.failure ?? '<no reason given>'}`;
    case 'no-index-pass':
      return `No index job in this realm carries client request id ${id}. Check the id and the realm.`;
    default:
      return `Write ${id}: ${String(write.outcome)}`;
  }
}

export function formatEntry(entry: IndexingErrorsEntry): string {
  let prefix = `[${entry.attributes.entryType}]`;
  let url = entry.attributes.url;
  if (entry.type === 'indexing-error') {
    return `${prefix} ${url}  ${shortErrorMessage(entry.attributes.errorDoc)}`;
  }
  if (entry.type === 'frontmatter-error') {
    return `${prefix} ${url}  ${shortFrontmatterError(
      entry.attributes.frontmatterParseError,
    )}`;
  }
  if (entry.type === 'tool-schema-error') {
    return `${prefix} ${url}  ${shortToolSchemaErrors(
      entry.attributes.toolSchemaErrors,
    )}`;
  }
  if (entry.type === 'transient-render-retries-exhausted') {
    return `${prefix} ${url}  ${shortTransientRetriesExhausted(entry)}`;
  }
  return `${prefix} ${url}  ${shortBrokenLinks(entry.attributes.brokenLinks)}`;
}

// One line for a row whose transient render failures used up their retries:
// which channel, how many renders failed, and the last failure's message.
export function shortTransientRetriesExhausted(
  entry: TransientRenderRetriesExhaustedEntry,
): string {
  let { channel, failedRenders, transientRenderError } = entry.attributes;
  let attempts =
    typeof failedRenders === 'number'
      ? `${failedRenders} failed render${failedRenders === 1 ? '' : 's'}`
      : 'failed renders';
  return collapseAndTruncate(
    `stale: ${channel} render kept failing transiently (${attempts}): ${shortErrorMessage(transientRenderError)}`,
  );
}

const TOOL_SCHEMA_ERRORS_MAX_LIST = 3;

export function shortToolSchemaErrors(
  toolSchemaErrors: ToolSchemaErrorLike[] | null | undefined,
): string {
  if (!toolSchemaErrors || toolSchemaErrors.length === 0) {
    return '<no tool schema errors>';
  }
  let preview = toolSchemaErrors
    .slice(0, TOOL_SCHEMA_ERRORS_MAX_LIST)
    .map((toolError) => {
      let message = collapseAndTruncate(toolError.message ?? '<no message>');
      // A malformed tool entry can carry empty coordinates; don't render a
      // bare '#'.
      let ref =
        toolError.module || toolError.name
          ? `${toolError.module}#${toolError.name}`
          : '<tool with no codeRef>';
      return `${ref}: ${message}`;
    })
    .join('; ');
  let suffix =
    toolSchemaErrors.length > TOOL_SCHEMA_ERRORS_MAX_LIST
      ? `; …+${toolSchemaErrors.length - TOOL_SCHEMA_ERRORS_MAX_LIST} more`
      : '';
  return `${toolSchemaErrors.length} tool schema failure${
    toolSchemaErrors.length === 1 ? '' : 's'
  }: ${preview}${suffix}`;
}

export function shortFrontmatterError(
  parseError: FrontmatterParseErrorLike | null | undefined,
): string {
  if (!parseError) {
    return '<no frontmatter error>';
  }
  let where =
    typeof parseError.line === 'number'
      ? ` (line ${parseError.line}${
          typeof parseError.column === 'number' ? `:${parseError.column}` : ''
        })`
      : '';
  let message = collapseAndTruncate(parseError.message ?? '<no message>');
  return `frontmatter parse error${where}: ${message}`;
}

const BROKEN_LINKS_MAX_LIST = 3;

export function shortBrokenLinks(
  brokenLinks: BrokenLinkLike[] | null | undefined,
): string {
  if (!brokenLinks || brokenLinks.length === 0) {
    return '<no broken links>';
  }
  let preview = brokenLinks
    .slice(0, BROKEN_LINKS_MAX_LIST)
    .map((link) => `${link.fieldName}→${link.reference}`)
    .join(', ');
  let suffix =
    brokenLinks.length > BROKEN_LINKS_MAX_LIST
      ? `, …+${brokenLinks.length - BROKEN_LINKS_MAX_LIST} more`
      : '';
  return `${brokenLinks.length} broken: ${preview}${suffix}`;
}
