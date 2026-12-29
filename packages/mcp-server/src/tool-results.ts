// How a tool answers: its result as `structuredContent`, with the same JSON
// as a text item, since hosted clients read one and some others show only the
// other; and a refusal the same way, marked `isError`, so the model reads the
// refusal's code and message rather than a bare failure (ADR 057 §1.2).

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpCallReport } from './types.ts';
import type { RealmRefusal } from './realm-access.ts';

export function toolResult(value: Record<string, unknown>): CallToolResult {
  return {
    structuredContent: value,
    content: [{ type: 'text', text: JSON.stringify(value) }],
  };
}

// The answer to a call whose tool threw: `unavailable`, worded for the model,
// and never the thrown text, which may hold content or a service's error body
// (ADR 057 §1.2). It is an error, not a refusal, so the report is left alone
// and the call is recorded as `error`.
export function failedResult(): CallToolResult {
  return {
    isError: true,
    ...toolResult({
      refused: 'unavailable',
      message: 'The tool could not complete the call. Try again.',
    }),
  };
}

// A refusal a tool makes itself, before anything reaches the realm, for a
// reason no realm call has: a code file whose lint found errors autofix
// can't fix (`lint-errors`, which names them), one the lint didn't answer
// for in time or at all (`lint-unavailable`), and one the caller may write
// but the realm won't lint for them (`lint-unavailable-for-access`).
export interface ToolRefusal {
  refused: 'lint-errors' | 'lint-unavailable' | 'lint-unavailable-for-access';
  message: string;
  next?: string;
  errors?: readonly Record<string, unknown>[];
}

// The refusal as the tool's answer, recorded on the call's report by its
// code (ADR 054 §1.2). What it tells the model to do next, when it may call
// again, the errors a tool's own refusal names, and the cards a batch
// found stale, are passed on with it.
export function refusedResult(
  refusal: RealmRefusal | ToolRefusal,
  report: McpCallReport,
): CallToolResult {
  report.refused = refusal.refused;
  let { refused, message, next } = refusal;
  let retryAfterSeconds =
    'retryAfterSeconds' in refusal ? refusal.retryAfterSeconds : undefined;
  let errors = 'errors' in refusal ? refusal.errors : undefined;
  let stale = 'stale' in refusal ? refusal.stale : undefined;
  return {
    isError: true,
    ...toolResult({
      refused,
      message,
      ...(stale !== undefined ? { stale } : {}),
      ...(next !== undefined ? { next } : {}),
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      ...(errors !== undefined ? { errors } : {}),
    }),
  };
}

// The answer to a call the handler's own limits stopped: `timed-out`, for a
// tool that ran past the time limit and said nothing of what it knows; or
// `result-too-large`, for a result still over the size limit of its text or
// of its images (`over`). Each is recorded on the call's report as the
// refusal it is.
export function limitResult(
  refused: 'timed-out' | 'result-too-large',
  report: McpCallReport,
  limit: number,
  over: 'text' | 'images' = 'text',
): CallToolResult {
  report.refused = refused;
  let answer =
    refused === 'timed-out'
      ? {
          refused,
          message: `The call did not finish within ${Math.round(limit / 1000)} seconds. It was not stopped, and anything it was writing may still be saved.`,
          next: 'Check what the call was doing before repeating it, or ask for less.',
        }
      : over === 'images'
        ? {
            refused,
            message: `The result's images were larger than the connector's limit of ${limit} bytes of base64.`,
            next: 'Ask for a smaller image.',
          }
        : {
            refused,
            message: `The result was larger than the connector's limit of ${limit} bytes.`,
            next: 'Ask for less: a narrower query, a smaller page, or fewer fields.',
          };
  return { isError: true, ...toolResult(answer) };
}
