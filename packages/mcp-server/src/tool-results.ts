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

// The refusal as the tool's answer, recorded on the call's report by its
// code (ADR 054 §1.2).
export function refusedResult(
  refusal: RealmRefusal,
  report: McpCallReport,
): CallToolResult {
  report.refused = refusal.refused;
  let { refused, message } = refusal;
  return { isError: true, ...toolResult({ refused, message }) };
}
