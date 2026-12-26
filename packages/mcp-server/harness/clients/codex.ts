// Codex, run headless: `codex exec --json` with a Codex home of the run's
// own, so none of the user's config, MCP servers or plugins load. The arm's
// plugins are installed into that home from a local marketplace before the
// session starts, since Codex has no flag that loads a plugin for one session.
//
// Codex refuses a home under the system temporary directory, so the run puts
// it in its results folder.

import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ToolCall, Transcript } from '../types.ts';
import { jsonLines } from './claude.ts';

// The Codex home's config. It holds no token: the harness proxy it points at
// adds the token to each request. The commands the model runs can't write or
// reach the network, can't read the sign-in file, and get only the core
// environment variables, so none of the harness's secrets (an API key, the
// database password, the sign-in's refresh token) reach a command's output
// and the transcript. A profile replaces `sandbox_mode`, which turns profiles
// off.
export function codexConfig(mcpUrl: string, authFile?: string): string {
  return [
    '# Written by the scripted harness for one session.',
    'approval_policy = "never"',
    'default_permissions = "harness"',
    '',
    '[permissions.harness]',
    'extends = ":read-only"',
    '',
    '[permissions.harness.filesystem]',
    // The real file: the sandbox can't deny the link to it in the home.
    ...(authFile ? [`${JSON.stringify(realpathSync(authFile))} = "deny"`] : []),
    '',
    '[shell_environment_policy]',
    'inherit = "core"',
    'ignore_default_excludes = false',
    '',
    '[mcp_servers.boxel]',
    `url = ${JSON.stringify(mcpUrl)}`,
    // Nobody is there to approve a tool call.
    'default_tools_approval_mode = "approve"',
    '',
  ].join('\n');
}

export function codexArgs({
  prompt,
  model,
}: {
  prompt: string;
  model: string;
}): string[] {
  return [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--ephemeral',
    '--model',
    model,
    prompt,
  ];
}

// The local marketplace a Codex arm installs its plugins from: one entry per
// plugin, each a folder under the marketplace's root.
export function codexMarketplace(names: readonly string[]): string {
  return JSON.stringify({
    name: 'harness',
    interface: { displayName: 'Scripted harness' },
    plugins: names.map((name) => ({
      name,
      source: { source: 'local', path: `./${name}` },
      description: name,
      policy: {
        installation: 'AVAILABLE',
        authentication: 'ON_INSTALL',
        products: ['CODEX'],
      },
      category: 'Developer Tools',
    })),
  });
}

// How the session signs in: the user's Codex sign-in file, linked into the
// run's home, or an API key in the environment. Undefined when there is
// neither.
export function codexSignIn(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): { authFile?: string } | undefined {
  let authFile = join(env.CODEX_HOME ?? join(home, '.codex'), 'auth.json');
  if (existsSync(authFile)) {
    return { authFile };
  }
  if (env.OPENAI_API_KEY || env.CODEX_API_KEY) {
    return {};
  }
  return undefined;
}

interface CodexItem {
  type: string;
  tool?: string;
  server?: string;
  arguments?: unknown;
  result?: {
    content?: { type?: string; text?: string }[];
    structured_content?: unknown;
  } | null;
  error?: { message?: string } | null;
  status?: string;
  text?: string;
}

interface CodexEvent {
  type: string;
  item?: CodexItem;
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
  message?: string;
}

// Reads `codex exec --json`'s events.
export function parseCodexTranscript(stdout: string): Transcript {
  let toolCalls: ToolCall[] = [];
  let transcript: Transcript = {
    toolCalls,
    finalAnswer: '',
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  let finished = false;
  for (let event of jsonLines<CodexEvent>(stdout)) {
    let item = event.item;
    if (event.type === 'item.completed' && item) {
      if (item.type === 'mcp_tool_call' && item.server === 'boxel') {
        toolCalls.push({
          tool: item.tool ?? '',
          input: parseArguments(item.arguments),
          result:
            item.result?.content
              ?.map((part) => (part.type === 'text' ? (part.text ?? '') : ''))
              .join('') ?? item.error?.message,
          isError: item.status === 'failed' || Boolean(item.error),
        });
      } else if (item.type === 'agent_message') {
        transcript.finalAnswer = item.text ?? '';
      }
    } else if (event.type === 'turn.completed') {
      finished = true;
      transcript.turns! += 1;
      transcript.inputTokens! += event.usage?.input_tokens ?? 0;
      transcript.outputTokens! += event.usage?.output_tokens ?? 0;
    } else if (event.type === 'turn.failed' || event.type === 'error') {
      transcript.error = event.error?.message ?? event.message ?? event.type;
    }
  }
  if (!finished) {
    transcript.error ??= 'the session ended without finishing a turn';
  }
  return transcript;
}

function parseArguments(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
