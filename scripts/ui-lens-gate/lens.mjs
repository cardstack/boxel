// What an agent calls to run the UI lens or wait for a run: Amp's `ui_lens`
// tool and Claude Code's `cli.mjs` both answer with `lensRun`.

import { existsSync } from 'node:fs';

import {
  checkoutRepo,
  localDiff,
  namedRepo,
  REPOS,
  reviewDiff,
} from './diff.mjs';
import { savedRun } from './run.mjs';
import { isRunning, waitForRun } from './state.mjs';

export function report(run) {
  if (!run.complete) {
    return `The UI lens couldn't complete: ${run.reason}. Fix the cause and run it again with retry. Posting a review without it asks the person first.`;
  }
  let { findings, unverified, hits } = run.result;
  let list = (introduced) =>
    findings
      .filter((finding) => finding.introduced === introduced)
      .map(
        ({ file, line, owner, problem, fix }) =>
          `- ${file}:${line} (${owner}) ${problem} Fix: ${fix}`,
      )
      .join('\n') || '- none';
  return [
    `The full UI lens ran on ${run.head.slice(0, 10)} in ${run.seconds} seconds (${run.cli}): ${run.files.length} files, ${hits.length} pattern hits, all steps and domains.`,
    `Findings the change introduced:\n${list(true)}`,
    `Findings that were there before:\n${list(false)}`,
    `Not checked, because it needs a rendered page:\n${unverified.map((item) => `- ${item}`).join('\n') || '- none'}`,
    "Findings don't block. Check each against the code before acting on it. A UI change made after this needs a new run.",
  ].join('\n\n');
}

// Starts a run on the change when it has none (or, with `retry`, only a
// failed one), waits up to `timeout` for it, and returns what to tell the
// agent.
export async function lensRun(
  { directory, pull_request, repository, retry },
  { startRun, timeout },
) {
  let cwd = String(directory);
  let diff = await (pull_request
    ? reviewDiff({ cwd, repo: repository, selector: String(pull_request) })
    : localDiff(cwd));
  if (!diff) {
    return "This isn't a repository the UI lens covers.";
  }
  if (!diff.key) {
    return 'This change has no UI files, so it needs no lens run.';
  }
  let saved = (await isRunning(diff.key))
    ? undefined
    : await savedRun(diff.key);
  if (!saved || (retry && !saved.complete)) {
    await startRun(diff);
  }
  saved = await waitForRun(diff.key, timeout);
  if (saved) {
    return report(saved);
  }
  return (await isRunning(diff.key))
    ? 'The UI lens is still running. Run this again to keep waiting.'
    : "The UI lens ended without saving a result. Tell the person, and don't retry in a loop.";
}

// Whether a call the gate can't fully read is on a repository it covers. A
// directory that is a variable, or doesn't exist yet, falls back to `cwd`.
export async function inGatedRepo(action, cwd) {
  let repo = namedRepo(action);
  if (repo && !/[$`]/.test(repo)) {
    return REPOS.has(repo);
  }
  return Boolean(await checkoutRepo(existsSync(action.cwd) ? action.cwd : cwd));
}
