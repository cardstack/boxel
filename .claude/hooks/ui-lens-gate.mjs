#!/usr/bin/env node
// PreToolUse hook: holds a review of a UI pull request until a full UI lens
// run has completed on its UI diff. It shares the Amp plugin's decision,
// runs and saved results (scripts/ui-lens-gate/), so a run in either tool
// counts in the other.
//
// A review with no run starts one and is refused. After a run that couldn't
// complete, the review is refused until it says the ui-lens did not run, and
// then Claude Code asks the person to approve the post: the hook can't ask in
// the middle of a call, so the permission prompt is the person's choice, and
// nobody there to answer it (`claude -p`) refuses the post.
//
// Settings run it with `onFailure: "block"`, so it must exit 0 on every call
// it has no decision for. It loads the gate only for a call that could post a
// review, so a gate that fails to load blocks only those. A call on a
// repository the gate doesn't cover is never refused.

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const CLI = `node ${quote(fileURLToPath(new URL('../../scripts/ui-lens-gate/cli.mjs', import.meta.url)))}`;

// A word the shell reads back unchanged.
function quote(word) {
  return `'${String(word).replaceAll("'", `'\\''`)}'`;
}

function command({ directory, pull_request, repository }, retry = false) {
  let args = [`--directory ${quote(directory)}`];
  if (pull_request) {
    args.push(`--pull-request ${pull_request}`);
  }
  if (repository) {
    args.push(`--repository ${quote(repository)}`);
  }
  if (retry) {
    args.push('--retry');
  }
  return `\`${CLI} ${args.join(' ')}\``;
}

function answer(permissionDecision, reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision,
        permissionDecisionReason: reason,
      },
    }),
  );
}

let input;
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  process.exit(0);
}

// A review is posted with gh or a GitHub MCP review tool.
if (
  input.tool_name === 'Bash'
    ? !/\bgh\b/.test(input.tool_input?.command ?? '')
    : !input.tool_name?.startsWith('mcp__github__')
) {
  process.exit(0);
}

let gate;
try {
  gate = {
    ...(await import('../../scripts/ui-lens-gate/cli.mjs')),
    ...(await import('../../scripts/ui-lens-gate/commands.mjs')),
    ...(await import('../../scripts/ui-lens-gate/diff.mjs')),
    ...(await import('../../scripts/ui-lens-gate/gate.mjs')),
    ...(await import('../../scripts/ui-lens-gate/lens.mjs')),
    ...(await import('../../scripts/ui-lens-gate/run.mjs')),
    ...(await import('../../scripts/ui-lens-gate/state.mjs')),
    ...(await import('../../scripts/ui-lens-gate/targets.mjs')),
  };
} catch (error) {
  answer(
    'deny',
    `The UI lens gate couldn't load (${String(error).slice(0, 300)}), so it can't tell whether this posts a review. Tell the person.`,
  );
  process.exit(0);
}
let {
  checkoutRepo,
  decision,
  inGatedRepo,
  isRunning,
  postsAlone,
  reviewActions,
  reviewDiff,
  savedRun,
  startDetached,
} = gate;

// Most calls post no review, and need no git or GitHub call to say so.
let posts;
try {
  posts = reviewActions(input).length > 0;
} catch {
  posts = false;
}
if (!posts) {
  process.exit(0);
}

let { cwd } = input;
try {
  let { deny, confirm } = await decision(input, {
    inGatedRepo: (action) => inGatedRepo(action, cwd),
    isRunning,
    reviewDiff,
    savedRun,
    startRun: startDetached,
    howToWait: (lens) =>
      `Run ${command(lens)} to wait for it, with a Bash timeout of at least 2 minutes and again while it says it is still running, use its findings in the review, then retry.`,
    howToRetry: (lens) => `run ${command(lens, true)}`,
  });
  if (deny) {
    answer('deny', deny);
  } else if (confirm && postsAlone(input)) {
    answer('ask', confirm);
  } else if (confirm) {
    answer(
      'deny',
      'Posting without the UI lens needs the person to confirm a call that posts the review and does nothing else. Run it as its own command, with no other command, pipe, substitution or redirection, then retry.',
    );
  }
} catch (error) {
  if (await checkoutRepo(cwd).catch(() => undefined)) {
    answer(
      'deny',
      `The UI lens gate failed: ${String(error).slice(0, 300)}. Tell the person.`,
    );
  }
}
