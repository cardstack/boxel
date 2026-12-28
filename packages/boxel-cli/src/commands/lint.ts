import type { Command } from 'commander';
import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';
import { SupportedMimeType } from '@cardstack/runtime-common/supported-mime-type';
import {
  getProfileManager,
  NO_ACTIVE_PROFILE_ERROR,
  type ProfileManager,
} from '../lib/profile-manager.ts';
import { FG_RED, FG_YELLOW, DIM, RESET } from '../lib/colors.ts';
import { cliLog } from '../lib/cli-log.ts';
import { validateRealmRelativePath } from '../lib/realm-relative-path.ts';
import { lint as lintSingleFile, type LintMessage } from './file/lint.ts';
import { listFiles } from './file/list.ts';
import {
  checkDefinitions,
  withCheckedDefinitions,
  type LintFindings,
} from '../lib/definition-check.ts';
import {
  definitionsNotCheckedNote,
  fixableMark,
  fixableNote,
  importsNotCheckedNote,
} from '../lib/definition-problem-text.ts';
import { resolveRealmIdentifier } from '../lib/resolve-realm-identifier.ts';

const LINTABLE_EXTENSIONS = ['.gts', '.gjs', '.ts', '.js'] as const;

export interface LintRealmViolation {
  rule: string | null;
  file: string;
  line: number;
  column: number;
  message: string;
  severity: 'error' | 'warning';
  /** A definition problem's reason code, which `message` also ends with. */
  code?: string;
  /** The reason code's entry in the authoring reference. */
  url?: string;
  /** Whether `boxel file lint --fix` repairs this. */
  fixable?: boolean;
}

export interface LintRealmResult {
  status: 'passed' | 'failed' | 'error';
  filesChecked: number;
  filesWithErrors: number;
  errorCount: number;
  warningCount: number;
  durationMs: number;
  lintableFiles: string[];
  violations: LintRealmViolation[];
  errorMessage?: string;
  /**
   * The indexing rollout stage the definitions were checked at: `shadow` when
   * the rule is off. Absent when no file was checked: the realm server doesn't
   * have that check, every check failed (see `definitionsNotChecked`), or there
   * was nothing to check.
   */
  stage?: string;
  /**
   * Files whose definitions couldn't be checked as written, and why. Any
   * definition problem listed for one is at its line in the text after autofix.
   */
  definitionsNotChecked?: { file: string; reason: string }[];
  /**
   * Files whose definitions were checked without the modules they import, and
   * why, so a problem that only those show isn't listed. Linting again may
   * work.
   */
  importsNotChecked?: { file: string; reason: string }[];
}

export interface LintRealmOptions {
  /** Optional realm-relative path. When set, lints only that file. */
  path?: string;
  profileManager?: ProfileManager;
}

/**
 * Lint every lintable file (`.gts`, `.gjs`, `.ts`, `.js`) in a realm,
 * or a single file when `options.path` is set. Source is fetched from
 * the realm; the realm's `_lint` endpoint runs ESLint + Prettier with
 * the `@cardstack/boxel` rules. Definition problems come from a check of the
 * source as written, so their lines are the file's own.
 */
export async function lintRealm(
  realmUrl: string,
  options?: LintRealmOptions,
): Promise<LintRealmResult> {
  let pm = options?.profileManager ?? getProfileManager();
  let active = pm.getActiveProfile();
  if (!active) {
    return emptyErrorResult(NO_ACTIVE_PROFILE_ERROR);
  }

  let resolvedRealm = await resolveRealmIdentifier(realmUrl, {
    profileManager: pm,
  });
  if (!resolvedRealm.ok) {
    return emptyErrorResult(resolvedRealm.error);
  }
  realmUrl = resolvedRealm.url;

  let normalizedRealmUrl = ensureTrailingSlash(realmUrl);
  let startedAt = Date.now();

  let lintableFiles: string[];
  if (options?.path) {
    let path = options.path;
    let pathError = validateRealmRelativePath(path);
    if (pathError) {
      return emptyErrorResult(pathError);
    }
    if (!LINTABLE_EXTENSIONS.some((ext) => path.endsWith(ext))) {
      return emptyErrorResult(
        `Path "${path}" is not lintable — must end with one of ${LINTABLE_EXTENSIONS.join(', ')}`,
      );
    }
    lintableFiles = [path];
  } else {
    let listResult = await listFiles(normalizedRealmUrl, {
      profileManager: pm,
    });
    if (listResult.error) {
      return emptyErrorResult(
        `Failed to list realm files: ${listResult.error}`,
      );
    }
    lintableFiles = listResult.filenames.filter((f) =>
      LINTABLE_EXTENSIONS.some((ext) => f.endsWith(ext)),
    );
  }

  if (lintableFiles.length === 0) {
    return {
      status: 'passed',
      filesChecked: 0,
      filesWithErrors: 0,
      errorCount: 0,
      warningCount: 0,
      durationMs: Date.now() - startedAt,
      lintableFiles: [],
      violations: [],
    };
  }

  let results: (
    | { file: string; source: string; found: LintFindings }
    | { file: string; error: string }
  )[] = [];
  for (let file of lintableFiles) {
    let source: string;
    try {
      let readUrl = new URL(file, normalizedRealmUrl).href;
      let response = await pm.authedRealmFetch(readUrl, {
        method: 'GET',
        headers: { Accept: SupportedMimeType.CardSource },
      });
      if (!response.ok) {
        let body = await response.text().catch(() => '(no body)');
        results.push({
          file,
          error: `HTTP ${response.status}: ${body.slice(0, 300)}`,
        });
        continue;
      }
      source = await response.text();
    } catch (err) {
      results.push({
        file,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    let result = await lintSingleFile(normalizedRealmUrl, source, file, {
      profileManager: pm,
    });
    results.push(
      result.ok
        ? { file, source, found: result }
        : { file, error: result.error ?? 'lint failed' },
    );
  }

  let check = await checkDefinitions(
    pm,
    normalizedRealmUrl,
    results.flatMap((result) =>
      'error' in result ? [] : [{ path: result.file, source: result.source }],
    ),
  );

  let violations: LintRealmViolation[] = [];
  let definitionsNotChecked: { file: string; reason: string }[] = [];
  let importsNotChecked: { file: string; reason: string }[] = [];
  for (let result of results) {
    let { file } = result;
    if ('error' in result) {
      violations.push({
        rule: 'lint-error',
        file,
        line: 0,
        column: 0,
        message: result.error,
        severity: 'error',
      });
      continue;
    }
    let {
      messages,
      importsNotChecked: withoutImports,
      notChecked,
    } = withCheckedDefinitions(result.found, file, check);
    if (notChecked) {
      definitionsNotChecked.push({ file, reason: notChecked });
    }
    if (withoutImports) {
      importsNotChecked.push({ file, reason: withoutImports });
    }
    for (let msg of messages) {
      violations.push({
        rule: msg.ruleId,
        file,
        line: msg.line,
        column: msg.column,
        message: msg.message,
        severity: msg.severity === 2 ? 'error' : 'warning',
        ...(msg.code
          ? { code: msg.code, url: msg.url, fixable: msg.fixable }
          : {}),
      });
    }
  }
  let errors = violations.filter(({ severity }) => severity === 'error');

  return {
    status: errors.length === 0 ? 'passed' : 'failed',
    filesChecked: lintableFiles.length,
    filesWithErrors: new Set(errors.map(({ file }) => file)).size,
    errorCount: errors.length,
    warningCount: violations.length - errors.length,
    durationMs: Date.now() - startedAt,
    lintableFiles,
    violations,
    ...(check.stage ? { stage: check.stage } : {}),
    ...(definitionsNotChecked.length > 0 ? { definitionsNotChecked } : {}),
    ...(importsNotChecked.length > 0 ? { importsNotChecked } : {}),
  };
}

function emptyErrorResult(message: string): LintRealmResult {
  return {
    status: 'error',
    filesChecked: 0,
    filesWithErrors: 0,
    errorCount: 0,
    warningCount: 0,
    durationMs: 0,
    lintableFiles: [],
    violations: [],
    errorMessage: message,
  };
}

interface LintCliOptions {
  realm: string;
  json?: boolean;
}

export function registerLintCommand(program: Command): void {
  program
    .command('lint')
    .description(
      'Lint every lintable (.gts/.gjs/.ts/.js) file in a realm via the realm lint endpoint. Pass a realm-relative path to lint a single file.',
    )
    .argument(
      '[path]',
      'Optional realm-relative file path. When omitted, lints every lintable file in the realm.',
    )
    .requiredOption('--realm <realm-url>', 'The realm URL to lint against')
    .option('--json', 'Output structured JSON result')
    .action(async (path: string | undefined, opts: LintCliOptions) => {
      let result: LintRealmResult;
      try {
        result = await lintRealm(opts.realm, path ? { path } : {});
      } catch (err) {
        console.error(
          `${FG_RED}Error:${RESET} ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(1);
      }

      if (opts.json) {
        cliLog.output(JSON.stringify(result, null, 2));
        if (result.status !== 'passed') {
          process.exit(1);
        }
        return;
      }

      if (result.errorMessage) {
        console.error(`${FG_RED}Error:${RESET} ${result.errorMessage}`);
        process.exit(1);
      }

      for (let { file, reason } of result.definitionsNotChecked ?? []) {
        let note = definitionsNotCheckedNote(
          file,
          reason,
          result.violations.filter((violation) => violation.file === file),
        );
        if (note) {
          console.error(note);
        }
      }
      for (let { file, reason } of result.importsNotChecked ?? []) {
        console.error(importsNotCheckedNote(file, reason));
      }

      if (result.violations.length === 0) {
        console.log(
          `${DIM}No lint issues found (${result.filesChecked} file(s) checked).${RESET}`,
        );
        return;
      }

      let currentFile: string | undefined;
      for (let v of result.violations) {
        if (v.file !== currentFile) {
          currentFile = v.file;
          console.log(`\n${DIM}${v.file}${RESET}`);
        }
        let color = v.severity === 'error' ? FG_RED : FG_YELLOW;
        let rule = v.rule ? ` (${v.rule})` : '';
        console.log(
          `  ${color}${v.severity}${RESET} ${v.line}:${v.column} ${v.message}${DIM}${rule}${fixableMark(v)}${RESET}`,
        );
      }

      console.log(
        `\n${DIM}${result.errorCount} error(s), ${result.warningCount} warning(s) across ${result.filesChecked} file(s)${RESET}`,
      );
      let note = fixableNote(result.violations, { realm: opts.realm, path });
      if (note) {
        console.log(note);
      }

      if (result.errorCount > 0) {
        process.exit(1);
      }
    });
}

// Re-export for callers that want the type alongside the function.
export type { LintMessage };
