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

/** Says that a file's definitions couldn't be checked as written. */
export function definitionsNotCheckedNote(
  file: string,
  reason: string,
): string {
  return `${FG_YELLOW}Note:${RESET} the card definitions in ${file} couldn't be checked as written, so the line of any problem with them is its line after autofix: ${reason}`;
}
