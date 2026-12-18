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
  CHECK_NEXT,
  CHECK_RESULTS,
  checkWrites,
  type CheckedWrite,
  type WriteCheck,
} from '../write-check.ts';

export const CHECK_TOOL_NAME = 'boxel_check';

// The time a call checks within, for all its writes together (spec W2).
export const CHECK_BUDGET_MS = 30_000;

// The most writes one call checks.
export const MAX_CHECKED_WRITES = 20;

export const checkTool: McpTool = {
  scope: 'boxel:read',
  definition: {
    name: CHECK_TOOL_NAME,
    title: 'Check writes',
    description:
      'Whether writes this connection made indexed cleanly, by their ' +
      'writeIds. Call it after a write answered `pending`, or to check ' +
      'writes again. It waits up to 30 seconds for indexing, then answers ' +
      '`checks`: `ok`, `errors` (listed in `errors`, including cards that ' +
      'use what was written), `pending` (not indexed yet), `index-failed` ' +
      "(the workspace's indexing failed) or `unavailable` (your access " +
      "can't check it), with the same for each write in `writes`, and what " +
      'to do in `next`. Rules: never write again while a write is ' +
      '`pending`; fix `errors` at most three rounds, then show the user. ' +
      'Read-only, so it is safe to call again. A writeId is known for 24 ' +
      'hours to the connection that made the write. `deep` is not ' +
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
          message: `${unknown.join(', ')} ${unknown.length === 1 ? "isn't a write" : "aren't writes"} this connection made in the last 24 hours.`,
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
    let answer = combined(
      checked as WriteCheck[],
      writeIds,
      deep === true ? { deep: 'unavailable' } : {},
    );
    return answer.errors
      ? boundedResult(
          answer as typeof answer & { errors: JsonApiResource[] },
          'errors',
          report,
          limits,
        )
      : toolResult(answer);
  },
  // The writes were saved; only their check didn't finish.
  timedOut(): CallToolResult {
    return toolResult({
      indexed: false,
      checks: 'pending',
      next: CHECK_NEXT.pending,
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

// The workspaces' checks as one answer: the worst check, each write in the
// order it was asked about, and the findings once each.
function combined(
  checks: WriteCheck[],
  writeIds: string[],
  extra: Record<string, unknown>,
): Record<string, unknown> & { errors?: JsonApiResource[] } {
  let worst =
    CHECK_RESULTS.find((result) =>
      checks.some((check) => check.checks === result),
    ) ?? 'ok';
  // A workspace with writes whose indexing hasn't started words `pending`
  // its own way; any other pending write words it as plain `pending`.
  let worstNexts = checks
    .filter((check) => check.checks === worst)
    .map((check) => check.next);
  let next =
    worstNexts.find((text) => text !== CHECK_NEXT['not-started']) ??
    worstNexts[0] ??
    CHECK_NEXT.ok;
  if (writeIds.length > 1) {
    next = next.replace('this writeId', 'these writeIds');
  }
  let byId = new Map<string, CheckedWrite>();
  for (let check of checks) {
    for (let write of check.writes) {
      byId.set(write.writeId, write);
    }
  }
  let errors = new Map<string, JsonApiResource>();
  for (let check of checks) {
    for (let finding of check.errors ?? []) {
      errors.set(JSON.stringify([finding.type, finding.id]), finding);
    }
  }
  return {
    indexed: checks.every((check) => check.indexed),
    checks: worst,
    next,
    writes: writeIds.map((writeId) => byId.get(writeId)!),
    ...extra,
    ...(errors.size > 0 ? { errors: [...errors.values()] } : {}),
  };
}
