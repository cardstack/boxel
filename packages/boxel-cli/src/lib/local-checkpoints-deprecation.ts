import { cliLog } from './cli-log.ts';
import { FG_YELLOW, RESET } from './colors.ts';

// Local checkpoints (`.boxel-history/` in a synced directory) are deprecated:
// the realm's own history sees every change, made in the app, by the AI
// assistant or with anyone's CLI, where a local checkpoint sees only what one
// CLI synced. The realm's history can't hold work that was never pushed,
// though, so the notice says plainly that local recovery of it is going away.

export const LOCAL_CHECKPOINTS_DEPRECATION =
  "Local checkpoints in .boxel-history/ are deprecated and will be removed. The realm's own history replaces them: `boxel realm history`, `boxel realm show` and `boxel realm revert` see every change, including those made in the app and by the AI assistant. It can't recover work that was never pushed, so once local checkpoints are gone, nothing will keep a copy of unpushed local edits.";

// Off until the CLI's entry point turns it on, so a program using
// `BoxelCLIClient`, which can't act on a notice about CLI commands, never
// sees it.
let state: 'off' | 'on' | 'warned' = 'off';

export function enableLocalCheckpointsDeprecationNotice(): void {
  if (state === 'off') {
    state = 'on';
  }
}

// For a command whose checkpoints are incidental, such as the pull after
// `boxel realm revert`.
export function skipLocalCheckpointsDeprecationNotice(): void {
  state = 'warned';
}

/**
 * Print the deprecation notice for local checkpoints, once per process: a
 * command that creates several checkpoints, as `watch start` does, says it
 * once. A warning, so it shows under `--quiet` too.
 */
export function warnLocalCheckpointsDeprecated(): void {
  if (state !== 'on') {
    return;
  }
  state = 'warned';
  cliLog.warn(
    `${FG_YELLOW}Deprecated:${RESET} ${LOCAL_CHECKPOINTS_DEPRECATION}`,
  );
}
