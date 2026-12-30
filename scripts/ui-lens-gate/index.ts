// The Amp plugin. Published as a copy to Cardstack's Workspace Plugins; this
// directory is the source.

import { resolve } from 'node:path';

import type { PluginAPI, PluginUI } from '@ampcode/plugin';

import { checkoutRepo, reviewDiff } from './diff.mjs';
import { POST_WITHOUT, refusal, TRY_AGAIN } from './gate.mjs';
import { inGatedRepo, lensRun } from './lens.mjs';
import { savedRun, stopRuns } from './run.mjs';
import { isRunning, savedSkip, saveSkip, startRun } from './state.mjs';

export const description =
  'Runs the full UI lens before a review of a Boxel UI change is posted.';

// Below the limit a client may put on one tool call.
const TOOL_WAIT = 4 * 60 * 1000;

async function ask(ui: PluginUI, reason: string) {
  let person: string | undefined;
  let answer: string | undefined;
  try {
    answer = await ui.select({
      title: "The UI lens couldn't run on the change under review",
      message: `${reason}\n\nThe review can be posted without it, and then has to say that the UI lens did not run.`,
      options: [TRY_AGAIN, POST_WITHOUT],
      requireHuman: true,
      onAnswered: ({ responder }) => {
        person = responder?.userID;
      },
    });
  } catch {
    // Nobody could be asked, which is not a yes.
  }
  return { answer, person };
}

interface GatedCall {
  tool_name: string;
  tool_input: Record<string, unknown>;
  cwd: string;
}

export default function (amp: PluginAPI) {
  // The plugin's own process runs in the plugin's directory, so a call that
  // names no directory is on the open workspace.
  let root = amp.system.workspaceRoot
    ? amp.helpers.filePathFromURI(amp.system.workspaceRoot)
    : process.cwd();

  // The call in the form the shared parser reads, or undefined for a tool that
  // posts nothing the gate covers.
  let gatedCall = (
    event: Parameters<typeof amp.helpers.shellCommandFromToolCall>[0],
  ): GatedCall | undefined => {
    let shell = amp.helpers.shellCommandFromToolCall(event);
    if (shell) {
      return {
        tool_name: 'Bash',
        tool_input: { command: shell.command },
        cwd: resolve(root, shell.dir ?? ''),
      };
    }
    return event.tool.startsWith('mcp__github__')
      ? { tool_name: event.tool, tool_input: event.input, cwd: root }
      : undefined;
  };

  amp.on('tool.call', async (event, ctx) => {
    let call = gatedCall(event);
    if (!call) {
      return { action: 'allow' };
    }
    let { cwd } = call;
    let message: string | undefined;
    try {
      message = await refusal(call, {
        ask: (reason: string) => ask(ctx.ui, reason),
        inGatedRepo: (action: {
          cwd: string;
          repo?: string;
          selector?: string;
        }) => inGatedRepo(action, cwd),
        isRunning,
        reviewDiff,
        savedRun,
        savedSkip,
        saveSkip,
        startRun,
      });
    } catch (error) {
      ctx.logger.log(`ui-lens-gate: ${error}`);
      if (await checkoutRepo(cwd)) {
        message = `The UI lens gate failed: ${String(error).slice(0, 300)}. Tell the person.`;
      }
    }
    return message
      ? { action: 'reject-and-continue', message }
      : { action: 'allow' };
  });

  amp.onDispose(stopRuns);

  amp.registerTool({
    name: 'ui_lens',
    title: 'Run the UI lens',
    defer: false,
    description:
      'Runs the full UI lens on a Boxel UI change, or waits for the run in progress, and returns its findings. Call it when you start reviewing a pull request that changes .gts, .hbs or .css files, or when a review was refused for want of a run. You can also call it on your own UI work before you push. It reads commits, so commit first. A run takes about four minutes; when it is still going, call again.',
    inputSchema: {
      type: 'object',
      properties: {
        directory: {
          type: 'string',
          description: 'Absolute path of the checkout.',
        },
        pull_request: {
          type: 'number',
          description:
            'The pull request to review. Omit it for the checked-out commit.',
        },
        repository: {
          type: 'string',
          description:
            "The pull request's repository, such as cardstack/boxel-catalog, when it isn't the checkout's.",
        },
        retry: {
          type: 'boolean',
          description: "Run again after a run that couldn't complete.",
        },
      },
      required: ['directory'],
    },
    async execute(args) {
      return lensRun(args, { startRun, timeout: TOOL_WAIT });
    },
  });
}
