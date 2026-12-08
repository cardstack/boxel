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

// The refusal as the tool's answer, recorded on the call's report by its
// code (ADR 054 §1.2).
export function refusedResult(
  refusal: RealmRefusal,
  report: McpCallReport,
): CallToolResult {
  report.refused = refusal.refused;
  let { refused, message } = refusal;
  return {
    isError: true,
    structuredContent: { refused, message },
    content: [{ type: 'text', text: JSON.stringify({ refused, message }) }],
  };
}
