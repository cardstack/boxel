// `boxel_check`: whether writes to one workspace indexed cleanly. A thin
// wrapper over `RealmAccess.indexingErrors` (ADR 057 §1.1), through
// `checkWrites`: in one call, the realm finds each write's indexing by its
// writeId and reports how it went, the write's dependents included, and the
// tool passes that on, or the realm's refusal (ADR 057 §1.2). With `deep`, it
// also loads each module the writes' indexing rewrote through
// `RealmAccess.prerenderModule`. The call names the workspace with the
// writeIds, so the connector keeps nothing between calls (ADR 057 §1.8).

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpTool } from '../types.ts';
import type { JsonApiResource, RealmRefusal } from '../realm-access.ts';
import { isRealmRefusal } from '../realm-access.ts';
import { boundedResult } from '../limits.ts';
import { refusedResult, toolResult } from '../tool-results.ts';
import { checkReport, checkWrites, MAX_DEEP_MODULES } from '../write-check.ts';

export const CHECK_TOOL_NAME = 'boxel_check';

// The time a call checks within, for all its writes together: the most that
// fits in the call's time limit, as for a source write's own check.
export const CHECK_BUDGET_MS = 40_000;

// The most writes one call checks: the most one report of the realm is on
// (ADR 057 §1.8).
export const MAX_CHECKED_WRITES = 20;

const BUDGET_SECONDS = CHECK_BUDGET_MS / 1000;

export const checkTool: McpTool = {
  scope: 'boxel:read',
  differs:
    "No script call: a script reads the card again until it has indexed. Here, this says how a write's indexing went, by the writeIds the writes answered with.",
  definition: {
    name: CHECK_TOOL_NAME,
    title: 'Check writes',
    description:
      'Whether writes to one workspace indexed cleanly, by the workspace and ' +
      'the writeIds the writes answered with. Call it after a write answered ' +
      '`pending`, or to check ' +
      `writes again. It waits up to ${BUDGET_SECONDS} seconds for indexing, then answers ` +
      '`checks`: `ok`, `errors` (listed in `errors`, including cards that ' +
      'use what was written), `pending` (not indexed yet), `index-failed` ' +
      "(the workspace's indexing failed), `unavailable` (the workspace " +
      "can't report on one write) or `incomplete` (no errors in the part of " +
      'the indexing one check follows, but it went further), with the same ' +
      'for each write in ' +
      '`writes`, and what to do in `next`. Rules: never write again while a ' +
      'write is `pending`; fix `errors` at most three rounds, then show the ' +
      'user. Read-only, so it is safe to call again. Writes to several ' +
      'workspaces take one call per workspace. With `deep: true`, it also ' +
      `loads up to ${MAX_DEEP_MODULES} of the modules the writes' indexing ` +
      'rewrote, dependents included and deleted files left out, once ' +
      'every write has finished, and answers `deep.modules`: each `ok`, ' +
      '`error` (it threw while loading, `message` says what) or ' +
      '`unavailable`, with `deep.skipped` counting the rest. Use it after ' +
      'writing .gts or .ts files.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          minLength: 1,
          description: 'The URL of the workspace the writes went to.',
        },
        writeIds: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          minItems: 1,
          maxItems: MAX_CHECKED_WRITES,
          description: 'The writeIds the writes answered with.',
        },
        deep: {
          type: 'boolean',
          description:
            "Also load the modules the writes' indexing rewrote, to catch " +
            'errors that only show when a module runs.',
        },
      },
      required: ['workspace', 'writeIds'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Check writes',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, { realmAccess, limits }) {
    let input = inputOf(args);
    if (isRealmRefusal(input)) {
      return refusedResult(input, report);
    }
    let { workspace, writeIds, deep } = input;
    let started = performance.now();
    let checked = await checkWrites(
      realmAccess,
      caller,
      { workspace, writeIds },
      { budgetMs: CHECK_BUDGET_MS, deep },
    );
    if (isRealmRefusal(checked)) {
      return refusedResult(checked, report);
    }
    // How the check went, so the record shows how a write the write core
    // left `pending` ended.
    report.write = checkReport(
      checked,
      CHECK_BUDGET_MS,
      Math.round(performance.now() - started),
    );
    // The findings go last, so a list cut to the size limit is cut at the
    // end of the answer.
    let { errors, ...rest } = checked;
    let answer = {
      ...rest,
      ...(errors ? { errors } : {}),
    };
    return answer.errors
      ? boundedResult(
          answer as typeof answer & { errors: JsonApiResource[] },
          'errors',
          report,
          limits,
        )
      : toolResult(answer);
  },
  // The writes were saved; only their check didn't finish. The writeIds
  // aren't on the report, so the answer names none.
  timedOut(): CallToolResult {
    return toolResult({
      indexed: false,
      checks: 'pending',
      next: "Saved. Call `boxel_check` again with the same writeIds; don't write again.",
    });
  },
};

function inputOf(
  args: Record<string, unknown>,
): { workspace: string; writeIds: string[]; deep: boolean } | RealmRefusal {
  let { workspace, writeIds, deep, ...rest } = args;
  let invalid = (message: string): RealmRefusal => ({
    refused: 'invalid-input',
    message,
  });
  if (Object.keys(rest).length > 0) {
    return invalid(`Unknown arguments: ${Object.keys(rest).join(', ')}.`);
  }
  if (typeof workspace !== 'string' || workspace.length === 0) {
    return invalid('workspace must be the URL of the workspace written to.');
  }
  if (
    !Array.isArray(writeIds) ||
    writeIds.length === 0 ||
    writeIds.length > MAX_CHECKED_WRITES ||
    !writeIds.every((id) => typeof id === 'string' && id.length > 0)
  ) {
    return invalid(
      `writeIds must be from 1 to ${MAX_CHECKED_WRITES} writeIds.`,
    );
  }
  if (deep !== undefined && deep !== null && typeof deep !== 'boolean') {
    return invalid('deep must be true or false.');
  }
  return {
    workspace,
    writeIds: [...new Set(writeIds as string[])],
    deep: deep === true,
  };
}
