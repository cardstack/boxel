import type { Command } from 'commander';
import { readFileSync, writeFileSync } from 'fs';
import {
  getProfileManager,
  NO_ACTIVE_PROFILE_ERROR,
  type ProfileManager,
} from '../../lib/profile-manager.ts';
import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';
import { SupportedMimeType } from '@cardstack/runtime-common/supported-mime-type';
import { FG_GREEN, FG_RED, FG_YELLOW, DIM, RESET } from '../../lib/colors.ts';
import { cliLog } from '../../lib/cli-log.ts';
import {
  checkDefinitions,
  withCheckedDefinitions,
} from '../../lib/definition-check.ts';
import {
  definitionsNotCheckedNote,
  fixableMark,
  fixableNote,
  importsNotCheckedNote,
} from '../../lib/definition-problem-text.ts';
import {
  requestLint,
  type LintMessage,
  type LintResult,
} from '../../lib/lint-request.ts';
import { resolveRealmIdentifier } from '../../lib/resolve-realm-identifier.ts';
import { write } from './write.ts';

export type { LintMessage, LintResult };

export interface LintCommandOptions {
  profileManager?: ProfileManager;
}

/**
 * Lint a single file's source code via the realm's `_lint` endpoint, which
 * fixes and formats it first: `output` is the text that leaves, and each
 * message is at its line there.
 *
 * Uses the per-realm JWT via `ProfileManager.authedRealmFetch`.
 */
export async function lint(
  realmUrl: string,
  source: string,
  filename: string,
  options?: LintCommandOptions,
): Promise<LintResult> {
  let target = await lintTarget(realmUrl, options);
  return target.ok
    ? await requestLint(target.pm, target.realmUrl, source, filename)
    : target;
}

/**
 * Like {@link lint}, for a caller that leaves the source as it is: definition
 * problems are at the source's own lines, and include those a fix would repair.
 */
export async function lintAsWritten(
  realmUrl: string,
  source: string,
  filename: string,
  options?: LintCommandOptions,
): Promise<LintResult> {
  let target = await lintTarget(realmUrl, options);
  if (!target.ok) {
    return target;
  }
  let result = await requestLint(target.pm, target.realmUrl, source, filename);
  if (!result.ok) {
    return result;
  }
  let check = await checkDefinitions(target.pm, target.realmUrl, [
    { path: filename, source },
  ]);
  let { messages, importsNotChecked, notChecked } = withCheckedDefinitions(
    result,
    filename,
    check,
  );
  return {
    ...result,
    messages,
    importsNotChecked,
    ...(check.stage ? { stage: check.stage } : {}),
    ...(notChecked ? { definitionsNotChecked: notChecked } : {}),
  };
}

async function lintTarget(
  realmUrl: string,
  options?: LintCommandOptions,
): Promise<
  | { ok: true; pm: ProfileManager; realmUrl: string }
  | { ok: false; error: string }
> {
  let pm = options?.profileManager ?? getProfileManager();
  if (!pm.getActiveProfile()) {
    return { ok: false, error: NO_ACTIVE_PROFILE_ERROR };
  }
  let resolvedRealm = await resolveRealmIdentifier(realmUrl, {
    profileManager: pm,
  });
  return resolvedRealm.ok
    ? { ok: true, pm, realmUrl: resolvedRealm.url }
    : resolvedRealm;
}

interface LintCliOptions {
  realm: string;
  file?: string;
  json?: boolean;
  fix?: boolean;
}

export function registerLintCommand(parent: Command): void {
  parent
    .command('lint')
    .description('Lint a file in a realm using the realm lint endpoint')
    .argument('<path>', 'Realm-relative file path to lint (e.g., my-card.gts)')
    .requiredOption('--realm <realm-url>', 'The realm URL to lint against')
    .option(
      '--file <local-filepath>',
      'Read source from a local file instead of fetching from the realm',
    )
    .option('--json', 'Output raw JSON response')
    .option('--fix', 'Write auto-fixed output back to the source')
    .action(async (filePath: string, opts: LintCliOptions) => {
      let pm = getProfileManager();
      let active = pm.getActiveProfile();
      if (!active) {
        console.error(`${FG_RED}Error:${RESET} ${NO_ACTIVE_PROFILE_ERROR}`);
        process.exit(1);
      }

      let source: string;

      if (opts.file) {
        try {
          source = readFileSync(opts.file, 'utf-8');
        } catch (err) {
          console.error(
            `${FG_RED}Error:${RESET} Could not read local file: ${err instanceof Error ? err.message : String(err)}`,
          );
          process.exit(1);
        }
      } else {
        let readUrl = new URL(filePath, ensureTrailingSlash(opts.realm)).href;
        try {
          let response = await pm.authedRealmFetch(readUrl, {
            method: 'GET',
            headers: { Accept: SupportedMimeType.CardSource },
          });
          if (!response.ok) {
            let body = await response.text().catch(() => '(no body)');
            console.error(
              `${FG_RED}Error:${RESET} Could not read file from realm: HTTP ${response.status}: ${body.slice(0, 300)}`,
            );
            process.exit(1);
          }
          source = await response.text();
        } catch (err) {
          console.error(
            `${FG_RED}Error:${RESET} ${err instanceof Error ? err.message : String(err)}`,
          );
          process.exit(1);
        }
      }

      let result: LintResult;
      try {
        // `--fix` saves the text the lint returns, so its lines are right. With
        // `--json` nothing is saved.
        let run = opts.fix && !opts.json ? lint : lintAsWritten;
        result = await run(opts.realm, source, filePath, {
          profileManager: pm,
        });
      } catch (err) {
        console.error(
          `${FG_RED}Error:${RESET} ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(1);
      }

      if (opts.json) {
        cliLog.output(JSON.stringify(result, null, 2));
        if (!result.ok) {
          process.exit(1);
        }
        return;
      }

      if (!result.ok) {
        console.error(`${FG_RED}Error:${RESET} ${result.error}`);
        process.exit(1);
      }

      // Handle --fix: write fixed output back to the source
      if (opts.fix && result.fixed && result.output) {
        if (opts.file) {
          writeFileSync(opts.file, result.output, 'utf-8');
          console.log(`${FG_GREEN}Fixed:${RESET} ${opts.file}`);
        } else {
          let writeResult = await write(opts.realm, filePath, result.output, {
            profileManager: pm,
          });
          if (!writeResult.ok) {
            console.error(
              `${FG_RED}Error:${RESET} Could not write fixed file: ${writeResult.error}`,
            );
            process.exit(1);
          }
          console.log(
            `${FG_GREEN}Fixed:${RESET} ${filePath} ${DIM}→${RESET} ${opts.realm}`,
          );
        }
      }

      let messages = result.messages ?? [];
      let errors = messages.filter((m) => m.severity === 2);
      let warnings = messages.filter((m) => m.severity === 1);

      if (result.definitionsNotChecked) {
        let notChecked = definitionsNotCheckedNote(
          filePath,
          result.definitionsNotChecked,
          messages,
        );
        if (notChecked) {
          console.error(notChecked);
        }
      }
      if (result.importsNotChecked) {
        console.error(
          importsNotCheckedNote(filePath, result.importsNotChecked),
        );
      }

      if (messages.length === 0) {
        console.log(`${DIM}No lint issues found.${RESET}`);
        return;
      }

      for (let msg of messages) {
        let color = msg.severity === 2 ? FG_RED : FG_YELLOW;
        let level = msg.severity === 2 ? 'error' : 'warning';
        let rule = msg.ruleId ? ` (${msg.ruleId})` : '';
        console.log(
          `${color}${level}${RESET} ${msg.line}:${msg.column} ${msg.message}${DIM}${rule}${fixableMark(msg)}${RESET}`,
        );
      }

      console.log(
        `\n${DIM}${errors.length} error(s), ${warnings.length} warning(s)${RESET}`,
      );
      let note = fixableNote(messages, {
        realm: opts.realm,
        path: filePath,
        localFile: opts.file,
      });
      if (note) {
        console.log(note);
      }

      if (errors.length > 0) {
        process.exit(1);
      }
    });
}
