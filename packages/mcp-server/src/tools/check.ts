// `boxel_check`: whether writes this connection made indexed cleanly. A thin
// wrapper over `RealmAccess.indexingErrors` (ADR 057 §1.1), through
// `checkWrites`: the realm finds each write's indexing by its writeId and
// reports how it went, the write's dependents included, and the tool passes
// that on, or the realm's refusal (ADR 057 §1.2).

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpTool } from '../types.ts';
import type { JsonApiResource, RealmRefusal } from '../realm-access.ts';
import { isRealmRefusal } from '../realm-access.ts';
import { boundedResult } from '../limits.ts';
import { refusedResult, toolResult } from '../tool-results.ts';
import {
  checkWrites,
  combinedChecks,
  type WriteCheck,
} from '../write-check.ts';
import { WRITE_LOG_TTL_MS } from '../write-log.ts';

export const CHECK_TOOL_NAME = 'boxel_check';

// The time a call checks within, for all its writes together.
export const CHECK_BUDGET_MS = 30_000;

// The most writes one call checks.
export const MAX_CHECKED_WRITES = 20;

const BUDGET_SECONDS = CHECK_BUDGET_MS / 1000;
const KEPT_HOURS = WRITE_LOG_TTL_MS / (60 * 60 * 1000);

export const checkTool: McpTool = {
  scope: 'boxel:read',
  definition: {
    name: CHECK_TOOL_NAME,
    title: 'Check writes',
    description:
      'Whether writes this connection made indexed cleanly, by their ' +
      'writeIds. Call it after a write answered `pending`, or to check ' +
      `writes again. It waits up to ${BUDGET_SECONDS} seconds for indexing, then answers ` +
      '`checks`: `ok`, `errors` (listed in `errors`, including cards that ' +
      'use what was written), `pending` (not indexed yet), `index-failed` ' +
      "(the workspace's indexing failed) or `unavailable` (your access " +
      "can't check it), with the same for each write in `writes`, and what " +
      'to do in `next`. Rules: never write again while a write is ' +
      '`pending`; fix `errors` at most three rounds, then show the user. ' +
      'Read-only, so it is safe to call again. A writeId is known only to ' +
      `the connection that made the write, for ${KEPT_HOURS} hours, on the ` +
      'server that took the write until it restarts. `deep` is not ' +
      'available yet.',
    inputSchema: {
      type: 'object',
      properties: {
        writeIds: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          minItems: 1,
          maxItems: MAX_CHECKED_WRITES,
          description: 'The writeIds the writes answered with.',
        },
        deep: {
          type: 'boolean',
          description: 'A deeper check. Not available yet.',
        },
      },
      required: ['writeIds'],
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
  async call(args, caller, report, { realmAccess, writes, limits }) {
    let input = inputOf(args);
    if (isRealmRefusal(input)) {
      return refusedResult(input, report);
    }
    let { writeIds, deep } = input;
    let found = writes.find(caller, writeIds);
    let unknown = writeIds.filter((writeId) => !found.has(writeId));
    if (unknown.length > 0) {
      return refusedResult(
        {
          refused: 'not-found',
          message: `${unknown.join(', ')} ${unknown.length === 1 ? "isn't a write" : "aren't writes"} this connection made in the last ${KEPT_HOURS} hours.`,
          next: 'Check only writeIds your own writes answered with.',
        },
        report,
      );
    }
    // The writes to each workspace are checked together, every workspace at
    // once, so the call takes the one budget however many it wrote.
    let byWorkspace = new Map<string, string[]>();
    for (let writeId of writeIds) {
      let { workspace } = found.get(writeId)!;
      byWorkspace.set(workspace, [
        ...(byWorkspace.get(workspace) ?? []),
        writeId,
      ]);
    }
    let checked = await Promise.all(
      [...byWorkspace].map(([workspace, ids]) =>
        checkWrites(
          realmAccess,
          caller,
          { workspace, writeIds: ids },
          { budgetMs: CHECK_BUDGET_MS },
        ),
      ),
    );
    let refusal = checked.find(isRealmRefusal);
    if (refusal) {
      return refusedResult(refusal, report);
    }
    // The findings go last, so a list cut to the size limit is cut at the
    // end of the answer.
    let { errors, ...rest } = combinedChecks(checked as WriteCheck[], writeIds);
    let answer = {
      ...rest,
      ...(deep === true ? { deep: 'unavailable' } : {}),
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
): { writeIds: string[]; deep?: boolean } | RealmRefusal {
  let { writeIds, deep, ...rest } = args;
  let invalid = (message: string): RealmRefusal => ({
    refused: 'invalid-input',
    message,
  });
  if (Object.keys(rest).length > 0) {
    return invalid(`Unknown arguments: ${Object.keys(rest).join(', ')}.`);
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
  if (deep !== undefined && typeof deep !== 'boolean') {
    return invalid('deep must be true or false.');
  }
  return {
    writeIds: [...new Set(writeIds as string[])],
    ...(deep !== undefined ? { deep } : {}),
  };
}
