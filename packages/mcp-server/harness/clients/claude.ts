// Claude Code, run headless: `claude -p` with the connector as its only MCP
// server and none of the user's own settings, so the arm's `--plugin-dir`s are
// the only plugins it loads beyond Claude Code's built-in ones.

import type { ToolCall, Transcript } from '../types.ts';

// Claude Code names a tool of the MCP server `boxel` with this prefix.
const TOOL_PREFIX = 'mcp__boxel__';

// The MCP config the session reads. It holds no token: the harness proxy it
// points at adds the token to each request.
export function claudeMcpConfig(mcpUrl: string): string {
  return JSON.stringify({
    mcpServers: { boxel: { type: 'http', url: mcpUrl } },
  });
}

export function claudeArgs({
  prompt,
  model,
  mcpConfigPath,
  pluginDirs,
}: {
  prompt: string;
  model: string;
  mcpConfigPath: string;
  pluginDirs: readonly string[];
}): string[] {
  return [
    '-p',
    prompt,
    '--model',
    model,
    '--mcp-config',
    mcpConfigPath,
    // Only the servers in `--mcp-config`, and no settings, hooks or plugins
    // from the user's, project's or local settings.
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--no-session-persistence',
    '--output-format',
    'stream-json',
    '--verbose',
    ...pluginDirs.flatMap((dir) => ['--plugin-dir', dir]),
    // The connector's tools, and the Skill tool a plugin's skills are read
    // through. Anything else is refused, since nobody is there to approve it.
    '--allowedTools',
    'mcp__boxel',
    'Skill',
  ];
}

interface ContentBlock {
  type: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
  text?: string;
}

interface ClaudeEvent {
  type: string;
  subtype?: string;
  plugins?: { name: string; path?: string }[];
  tools?: string[];
  mcp_servers?: { name: string; status: string }[];
  message?: { content?: ContentBlock[] | string };
  num_turns?: number;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number };
  result?: string;
  is_error?: boolean;
}

// Reads Claude Code's `stream-json` output. Lines that aren't JSON, such as
// a warning printed to stdout, are skipped.
export function parseClaudeTranscript(stdout: string): Transcript {
  let events = jsonLines<ClaudeEvent>(stdout);
  let toolCalls: ToolCall[] = [];
  let byId = new Map<string, ToolCall>();
  let transcript: Transcript = { toolCalls, finalAnswer: '' };
  // The tools the session offers. A call to any other name, such as one the
  // model misspelled, is refused by Claude Code and never reaches `/mcp`.
  let tools: Set<string> | undefined;
  for (let event of events) {
    if (event.type === 'system' && event.subtype === 'init') {
      tools = event.tools ? new Set(event.tools) : undefined;
      transcript.plugins = (event.plugins ?? [])
        .filter((plugin) => plugin.path !== 'builtin')
        .map((plugin) => plugin.name);
      transcript.mcpStatus =
        event.mcp_servers?.find((server) => server.name === 'boxel')?.status ??
        'missing';
    } else if (event.type === 'assistant') {
      for (let block of blocks(event)) {
        if (
          block.type === 'tool_use' &&
          block.name?.startsWith(TOOL_PREFIX) &&
          (!tools || tools.has(block.name))
        ) {
          let call: ToolCall = {
            tool: block.name.slice(TOOL_PREFIX.length),
            input: block.input,
            isError: false,
          };
          toolCalls.push(call);
          if (block.id) {
            byId.set(block.id, call);
          }
        }
      }
    } else if (event.type === 'user') {
      for (let block of blocks(event)) {
        let call =
          block.type === 'tool_result' && block.tool_use_id
            ? byId.get(block.tool_use_id)
            : undefined;
        if (call) {
          call.result = resultText(block.content);
          call.isError = block.is_error === true;
        }
      }
    } else if (event.type === 'result') {
      transcript.finalAnswer = event.result ?? '';
      transcript.turns = event.num_turns;
      transcript.costUsd = event.total_cost_usd;
      transcript.inputTokens = event.usage?.input_tokens;
      transcript.outputTokens = event.usage?.output_tokens;
      if (event.is_error) {
        transcript.error = event.result || event.subtype || 'error';
      }
    }
  }
  if (!events.some((event) => event.type === 'result')) {
    transcript.error ??= 'the session ended without a result';
  }
  return transcript;
}

function blocks(event: ClaudeEvent): ContentBlock[] {
  let content = event.message?.content;
  return Array.isArray(content) ? content : [];
}

function resultText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part: { type?: string; text?: string }) =>
        part.type === 'text' ? (part.text ?? '') : '',
      )
      .join('');
  }
  return '';
}

export function jsonLines<T>(text: string): T[] {
  let out: T[] = [];
  for (let line of text.split('\n')) {
    let trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
      continue;
    }
    try {
      out.push(JSON.parse(trimmed) as T);
    } catch {
      // Not an event.
    }
  }
  return out;
}
