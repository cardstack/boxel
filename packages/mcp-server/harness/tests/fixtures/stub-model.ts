#!/usr/bin/env node
// Stands in for `claude` and `codex` in the harness's tests: records how it
// was started, then prints a canned transcript in the client's format. No
// model, no network.
//
//   STUB_RECORD  a file each invocation appends its argv, cwd and
//                CODEX_HOME to, as one JSON line
//   STUB_SLEEP   milliseconds to wait before printing, to test time limits

import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (process.env.STUB_RECORD) {
  appendFileSync(
    process.env.STUB_RECORD,
    JSON.stringify({
      args,
      cwd: process.cwd(),
      codexHome: process.env.CODEX_HOME,
    }) + '\n',
  );
}
if (process.env.STUB_SLEEP) {
  await new Promise((resolve) =>
    setTimeout(resolve, Number(process.env.STUB_SLEEP)),
  );
}

const lines =
  args[0] === 'exec'
    ? [
        { type: 'thread.started', thread_id: 't1' },
        {
          type: 'item.completed',
          item: {
            type: 'mcp_tool_call',
            server: 'boxel',
            tool: 'boxel_list_workspaces',
            arguments: {},
            result: { content: [{ type: 'text', text: '{"workspaces":[]}' }] },
            status: 'completed',
          },
        },
        {
          type: 'item.completed',
          item: { type: 'agent_message', text: 'You have no workspaces.' },
        },
        {
          type: 'turn.completed',
          usage: { input_tokens: 100, output_tokens: 20 },
        },
      ]
    : args[0] === 'plugin'
      ? []
      : [
          {
            type: 'system',
            subtype: 'init',
            plugins: [{ name: 'cc-builtin', path: 'builtin' }],
          },
          {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'u1',
                  name: 'mcp__boxel__boxel_list_workspaces',
                  input: {},
                },
              ],
            },
          },
          {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'u1',
                  content: [{ type: 'text', text: '{"workspaces":[]}' }],
                },
              ],
            },
          },
          {
            type: 'result',
            subtype: 'success',
            result: 'You have no workspaces.',
            num_turns: 2,
            total_cost_usd: 0.001,
          },
        ];
for (const line of lines) {
  process.stdout.write(JSON.stringify(line) + '\n');
}
