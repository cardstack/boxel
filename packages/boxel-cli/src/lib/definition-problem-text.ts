import { DIM, FG_YELLOW, RESET } from './colors.ts';
import { shellWord } from './shell-word.ts';

/** Follows a problem that `boxel file lint --fix` repairs. */
export function fixableMark({ fixable }: { fixable?: boolean }): string {
  return fixable ? ' [fixable]' : '';
}

/**
 * The command that repairs the problems marked fixable, if there are any.
 * `path` is the file they are in, or undefined when they may be in several.
 */
export function fixableNote(
  problems: { fixable?: boolean }[],
  {
    realm,
    path,
    localFile,
  }: { realm: string; path?: string; localFile?: string },
): string | undefined {
  let count = problems.filter(({ fixable }) => fixable).length;
  if (count === 0) {
    return undefined;
  }
  let command = [
    'boxel file lint',
    path === undefined ? '<path>' : shellWord(path),
    `--realm ${shellWord(realm)}`,
    ...(localFile === undefined ? [] : [`--file ${shellWord(localFile)}`]),
    '--fix',
  ].join(' ');
  return `${DIM}${count} marked [fixable]. To repair and format the file: ${command}${RESET}`;
}

/**
 * Says that a file's definitions couldn't be checked as written. Undefined when
 * `messages`, the file's own, already give the reason: one that stops the
 * ordinary lint too, such as a source that doesn't parse.
 */
export function definitionsNotCheckedNote(
  file: string,
  reason: string,
  messages: { message: string }[],
): string | undefined {
  if (messages.some(({ message }) => message === reason)) {
    return undefined;
  }
  return `${FG_YELLOW}Note:${RESET} the card definitions in ${file} couldn't be checked as written, so the line of any problem with them is its line after autofix: ${reason}`;
}

/** Says that a file's definitions were checked without what they import. */
export function importsNotCheckedNote(file: string, reason: string): string {
  return `${FG_YELLOW}Note:${RESET} the card definitions in ${file} were checked without the modules they import, so a problem that only those show isn't listed: ${reason}. Lint it again in a moment.`;
}
