import * as fs from 'fs/promises';
import * as path from 'path';
import { DIM, FG_RED, FG_YELLOW, RESET } from './colors.ts';
import { checkDefinitions } from './definition-check.ts';
import { fixableMark, fixableNote } from './definition-problem-text.ts';
import type { LintMessage } from './lint-request.ts';
import type { RealmAuthenticator } from './realm-authenticator.ts';
import { shellWord } from './shell-word.ts';

const CHECKED_FILES = /\.(gts|ts)$/;

// How long an upload waits for its check. Files that weren't checked by then
// are uploaded all the same.
const CHECK_TIMEOUT_MS = 30_000;

// How long it waits for the first answer, which is all it needs when the rule
// is off. A realm server that hasn't linted for a minute starts a lint thread
// first, which usually takes a few seconds.
const FIRST_ANSWER_TIMEOUT_MS = 10_000;

const PROBLEMS_PRINTED = 20;
const REASONS_PRINTED = 10;

export interface UploadedDefinitions {
  /**
   * The indexing rollout stage the definitions were checked at: `shadow` when
   * the rule is off. Absent when the upload has no `.gts` or `.ts` file, the
   * realm server doesn't have the check, or every check failed.
   */
  stage?: string;
  /** Each problem with its file, at the line of the local copy. */
  definitionProblems: (LintMessage & { file: string })[];
  /** Files that couldn't be checked, and why. */
  definitionsNotChecked?: { file: string; reason: string }[];
  /**
   * Files that were checked without the modules they import, and why, so a
   * problem that only those show isn't listed.
   */
  importsNotChecked?: { file: string; reason: string }[];
}

/** Whether an upload checks the definitions in a file, by its path. */
export function isCheckedFile(file: string): boolean {
  return CHECKED_FILES.test(file);
}

/**
 * Checks the card definitions in the `.gts` and `.ts` files of an upload, given
 * as local paths by realm-relative path. Imports are judged by the modules the
 * realm holds before the upload.
 */
export async function checkUploadedDefinitions(
  authenticator: RealmAuthenticator,
  realmUrl: string,
  uploads: Map<string, string>,
): Promise<UploadedDefinitions> {
  let sources = await Promise.all(
    [...uploads]
      .filter(([file]) => isCheckedFile(file))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(async ([file, localPath]) => ({
        path: file,
        source: await fs.readFile(localPath, 'utf8'),
      })),
  );
  // An empty module defines nothing, and the realm server refuses to lint it.
  let modules = sources.filter(({ source }) => source.trim() !== '');
  let timeout = new AbortController();
  let abortAfter = (ms: number, what: string) =>
    setTimeout(
      () => timeout.abort(new Error(`${what} took over ${ms / 1000} seconds`)),
      ms,
    );
  let timer = abortAfter(CHECK_TIMEOUT_MS, 'the check');
  let firstAnswerTimer = abortAfter(
    FIRST_ANSWER_TIMEOUT_MS,
    "the realm server's first answer",
  );
  try {
    let { stage, problems, notChecked, importsNotChecked } =
      await checkDefinitions(authenticator, realmUrl, modules, {
        signal: timeout.signal,
        onFirstAnswer: () => clearTimeout(firstAnswerTimer),
      });
    return {
      ...(stage ? { stage } : {}),
      definitionProblems: [...problems].flatMap(([file, messages]) =>
        messages.map((message) => ({ file, ...message })),
      ),
      ...(notChecked.size > 0
        ? { definitionsNotChecked: filesWithReasons(notChecked) }
        : {}),
      ...(importsNotChecked.size > 0
        ? { importsNotChecked: filesWithReasons(importsNotChecked) }
        : {}),
    };
  } finally {
    clearTimeout(timer);
    clearTimeout(firstAnswerTimer);
  }
}

function filesWithReasons(
  reasons: Map<string, string>,
): { file: string; reason: string }[] {
  return [...reasons].map(([file, reason]) => ({ file, reason }));
}

/** Prints what a check of an upload found, on stderr. */
export function printUploadedDefinitions(
  {
    definitionProblems: problems,
    definitionsNotChecked = [],
    importsNotChecked = [],
  }: UploadedDefinitions,
  {
    realmUrl,
    localDir,
    dryRun,
  }: { realmUrl: string; localDir: string; dryRun?: boolean },
): void {
  if (problems.length > 0) {
    let files = new Set(problems.map(({ file }) => file));
    console.warn(
      `${FG_YELLOW}Warning:${RESET} ${problems.length} problem(s) in the card definitions of ${files.size} file(s) to upload, which Node indexing can't read. They don't stop the upload.`,
    );
    let currentFile: string | undefined;
    for (let problem of problems.slice(0, PROBLEMS_PRINTED)) {
      if (problem.file !== currentFile) {
        currentFile = problem.file;
        console.warn(`\n${DIM}${currentFile}${RESET}`);
      }
      let severity =
        problem.severity === 2
          ? `${FG_RED}error${RESET}`
          : `${FG_YELLOW}warning${RESET}`;
      console.warn(
        `  ${severity} ${problem.line}:${problem.column} ${problem.message}${DIM}${fixableMark(problem)}${RESET}`,
      );
    }
    console.warn('');
    if (problems.length > PROBLEMS_PRINTED) {
      let realm = `--realm ${shellWord(realmUrl)}`;
      // A dry run leaves the realm with its old copies, which `boxel lint`
      // would list.
      let next = dryRun
        ? `List every problem in a file with: boxel file lint <path> ${realm} --file ${shellWord(path.join(localDir, '<path>'))}`
        : `Once the files are uploaded, list every problem in the realm with: boxel lint ${realm}`;
      console.warn(
        `${problems.length - PROBLEMS_PRINTED} more not shown. ${next}`,
      );
    }
    let [file] = files;
    let note = fixableNote(problems, {
      realm: realmUrl,
      path: files.size === 1 ? file : undefined,
      localFile: path.join(localDir, files.size === 1 ? file : '<path>'),
    });
    if (note) {
      console.warn(note);
    }
  }
  printReasons("couldn't be checked before the upload", definitionsNotChecked);
  printReasons(
    'were checked without the modules they import',
    importsNotChecked,
  );
}

// One line per reason, the reasons that cover most files first.
function printReasons(
  outcome: string,
  files: { file: string; reason: string }[],
): void {
  let filesByReason = new Map<string, string[]>();
  for (let { file, reason } of files) {
    // What a realm server answers a failed request with can span several lines.
    let line = reason.replace(/\s+/g, ' ').trim();
    filesByReason.set(line, [...(filesByReason.get(line) ?? []), file]);
  }
  let reasons = [...filesByReason].sort(([, a], [, b]) => b.length - a.length);
  for (let [reason, [file, ...others]] of reasons.slice(0, REASONS_PRINTED)) {
    let named =
      others.length > 0 ? `${file} and ${others.length} other file(s)` : file;
    console.warn(
      `${FG_YELLOW}Note:${RESET} the card definitions in ${named} ${outcome}: ${reason}`,
    );
  }
  let rest = reasons.slice(REASONS_PRINTED).flatMap(([, named]) => named);
  if (rest.length > 0) {
    console.warn(
      `${FG_YELLOW}Note:${RESET} the card definitions in ${rest.length} more file(s) ${outcome}, for other reasons`,
    );
  }
}
