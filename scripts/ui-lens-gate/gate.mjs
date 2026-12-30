// Decides whether a review may be posted. Everything outside the decision
// (git, GitHub, runs, the question) is passed in.

import { readReview } from './commands.mjs';
import { reviewActions } from './targets.mjs';

export const POST_WITHOUT = 'Post without the lens';
export const TRY_AGAIN = 'Try the lens again';

const SAYS_NOT_RUN =
  /\bui[- ]lens (?:did not|didn['’]t|could not|couldn['’]t) (?:run|complete)\b/i;

const READABLE_FORM =
  'Write the directory and pull request number out in full, as in `gh pr review 123 --repo cardstack/boxel --comment --body-file review.md`, run from a checkout.';

const NOT_RUN_SENTENCE = 'The ui-lens did not run on this change.';

// How an agent waits for a run in Amp, through the plugin's tool.
function waitWithTool(lens) {
  return `Call the \`ui_lens\` tool with ${JSON.stringify(lens)} to wait for it, use its findings in the review, then retry.`;
}

// A refusal as a string, `{ confirm }` for a call the person has to approve
// before it runs, or undefined to let it run. A caller with no `ask` (Claude
// Code's hook, which can't ask in the middle of a call) gets `confirm` where
// Amp would ask, and saves no answer: the person approves each post.
async function decide(action, diff, deps) {
  let { cwd: directory, pr, repo, key, files } = diff;
  let lens = { directory, pull_request: pr, repository: repo };
  let scope = files.length === 1 ? files[0] : `${files.length} UI files`;
  let wait = (deps.howToWait ?? waitWithTool)(lens);
  // Asked before the result is read, so a run that ends in between is seen.
  if (await deps.isRunning(key)) {
    return `The UI lens is still running on this diff (${scope}). ${wait}`;
  }
  let saved = await deps.savedRun(key);
  if (saved?.complete) {
    return undefined;
  }
  if (!saved) {
    await deps.startRun(diff);
    return `A review of this change needs a full UI lens run on its UI diff (${scope}), and one has just started. ${wait}`;
  }
  if (deps.ask && !(await deps.savedSkip(key))) {
    let { answer, person } = await deps.ask(saved.reason);
    if (answer === TRY_AGAIN) {
      await deps.startRun(diff);
      return `The person asked to try the UI lens again, and a run has started. ${wait}`;
    }
    if (answer !== POST_WITHOUT) {
      return `The UI lens couldn't complete on this diff: ${saved.reason}. Posting without it takes a person choosing that when asked, and nobody did, so don't post the review.`;
    }
    if (!person) {
      return "Amp couldn't tell which person chose to post without the lens, so the review stays refused. Tell them.";
    }
    await deps.saveSkip(diff, person);
  }
  // A pending review, and a comment added to one, publish nothing yet: the
  // person is asked when the call that submits it runs.
  if (!deps.ask && !action.publishes) {
    return undefined;
  }
  let confirm = deps.ask
    ? undefined
    : {
        confirm: `The UI lens couldn't complete on this diff (${scope}): ${saved.reason}. Yes posts this without the lens, and the review says the ui-lens did not run. No stops it, and you can tell the agent to try the lens again.`,
      };
  if (action.kind !== 'review') {
    return confirm;
  }
  // Only a call that publishes the review has a body to check.
  let { body, unread } = readReview(action.input, action);
  if (body === undefined && !unread) {
    return undefined;
  }
  if (SAYS_NOT_RUN.test(body ?? '')) {
    return confirm;
  }
  if (!deps.ask) {
    return `The UI lens couldn't complete on this diff (${scope}): ${saved.reason}. Ask the person whether to try the lens again or to post without it, and wait for their answer. To try again, ${deps.howToRetry(lens)}. To post without it, add the sentence "${NOT_RUN_SENTENCE}" to the review's body, pass the body with \`--body-file\` from a file that exists before the command runs, and retry: the person then confirms the post.`;
  }
  return `The person chose to post without the UI lens, and the review has to say so. Add the sentence "${NOT_RUN_SENTENCE}" to its body, pass the body with \`--body-file\` from a file that exists before the command runs, then retry.`;
}

// What to do with a tool call: `deny` with the reason to refuse it, `confirm`
// with what to ask the person before it runs, or neither to let it run.
export async function decision(input, deps) {
  let reasons = new Set();
  let confirms = new Set();
  // Diffs already refused, so one call never asks the person twice.
  let refused = new Set();
  for (let action of reviewActions(input)) {
    let reason;
    try {
      if (action.unreadable) {
        throw new Error("it can't tell which pull request this reviews");
      }
      let diff = await deps.reviewDiff(action);
      if (!diff?.key || refused.has(diff.key)) {
        continue;
      }
      reason = await decide(action, diff, deps);
      if (reason?.confirm) {
        confirms.add(reason.confirm);
        reason = undefined;
      } else if (reason) {
        refused.add(diff.key);
      }
    } catch (error) {
      // Never in the way of a repository the gate doesn't cover.
      if (await deps.inGatedRepo(action)) {
        let detail = `The UI lens gate couldn't check this review: ${String(error.message).slice(0, 300)}.`;
        reason = action.unreadable
          ? `${detail} ${READABLE_FORM}`
          : `${detail} Tell the person, then retry once it's fixed.`;
      }
    }
    if (reason) {
      reasons.add(reason);
    }
  }
  if (reasons.size) {
    return { deny: [...reasons].join('\n\n') };
  }
  return confirms.size ? { confirm: [...confirms].join('\n\n') } : {};
}

// The reason to refuse a tool call, or undefined to let it run.
export async function refusal(input, deps) {
  return (await decision(input, deps)).deny;
}
