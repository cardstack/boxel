// The file a `_lint` caller is linting on behalf of, as its path in the realm.
// The realm reads it to pick a parser (`extname`), to resolve the relative
// imports of BXL helpers, and to reject a name that escapes the lint anchor, so
// the value is advisory — but it still has to survive the wire, and a header
// value is a ByteString. A name carrying anything outside Latin-1 — an emoji, a
// CJK character — cannot be written into one at all: `new Headers` rejects it
// with `Cannot convert argument to a ByteString`, so a file named
// `ai🎉app-card.gts` cannot be named in this header verbatim, and the failure
// lands in the caller before the request is sent. Senders therefore
// percent-encode the name; the realm decodes it back, and tolerates a value
// that arrives unencoded.
export const LINT_FILENAME_HEADER = 'X-Filename';

export function encodeLintFilename(filename: string): string {
  return encodeURIComponent(filename);
}

// Control characters are dropped rather than decoded through. A header can
// never carry a bare CR or LF, but a percent-encoded one decodes into a value
// that can, and the name reaches a log line before the lint task validates it.
// Nothing else about the name is filtered here: the traversal check runs on the
// decoded value, which is the point of decoding before it — `..%2F..%2Fetc` is
// a single innocuous-looking segment until it is decoded.
// The control characters in this range are the whole point of the pattern, so
// the lint that guards against writing one into a regex by accident does not
// apply.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;

// Recovers the name from its percent-encoded form. Also used on the last
// segment of a `URL.pathname`, which carries a file name under the same
// encoding, to get back the name as it is on disk.
//
// A value that isn't encoded is tolerated rather than rejected, so a caller
// that sends the name verbatim still gets the parser it asked for. An ASCII
// name encodes to itself, which leaves only names holding a bare `%` for this
// to be lenient about — there `decodeURIComponent` throws instead of returning
// the name. Falling back to the raw string costs nothing: such a name cannot be
// a realm file in the first place, because `RealmPaths.local` recovers a path
// with `decodeURI`, which throws `URIError` on an escape that isn't valid hex.
export function decodeLintFilename(
  raw: string | null | undefined,
): string | undefined {
  if (typeof raw !== 'string' || raw === '') {
    return undefined;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  return cleanLintFilename(decoded);
}

// A lint's file name with its control characters dropped, however the name
// arrived: from the header, or from a caller that names it directly (`/mcp`).
// A name that was nothing but control characters, or was empty, names no
// file, so it reads the same as an absent name and lets the default stand.
export function cleanLintFilename(
  name: string | undefined,
): string | undefined {
  let stripped = name?.replace(CONTROL_CHARS, '');
  return stripped ? stripped : undefined;
}

// `_lint?check=definitions` checks a module's definitions as written instead of
// fixing, formatting and linting it (`LintArgs.check`). It is a query parameter
// rather than a header because a browser may send one to a realm server that
// doesn't know it: that server lints as it always did, and its answer names no
// `stage`.
export const LINT_CHECK_PARAM = 'check';

export type LintCheck = 'definitions';

// Undefined for any other value, which lints as if nothing was asked for.
export function parseLintCheck(url: string): LintCheck | undefined {
  return new URL(url).searchParams.get(LINT_CHECK_PARAM) === 'definitions'
    ? 'definitions'
    : undefined;
}

// The largest source, in UTF-8 bytes, that `_lint` runs the lint engines on.
// Lint cost grows with the file: ESLint, Prettier and ember-template-lint each
// parse the whole module, and a dense 900 KB card module needs over 600 MB of
// heap on top of the ~200 MB the loaded engines hold. Files at or under this
// size lint well inside the lint thread's heap limit. A larger source is passed
// through unchanged with a warning instead of being linted, so it still saves;
// the code editor reads this to tell the author before they ask for a format.
export const MAX_LINT_SOURCE_BYTES = 300 * 1024;

// The rule ids of the warning a `_lint` result carries when the engines did
// not run on the source: it was over the size limit, or linting it ran out of
// the lint thread's memory. Such a result passes, so a save still goes
// through; a caller that certifies lint (a submission gate) checks for these.
export const LINT_NOT_RUN_RULE_IDS = {
  tooLarge: 'lint-source/too-large',
  outOfMemory: 'lint-source/out-of-memory',
} as const;

// The rule id of the error a `_lint` result carries when the lint itself
// failed (its thread exited, threw, or never started): unlike the ones above
// it doesn't pass, but it says nothing of the source either, so a caller can
// tell it from an error in the code and try again.
export const LINT_FAILED_RULE_ID = 'lint-source/failed';

export function isLintNotRunRuleId(ruleId: string | null | undefined): boolean {
  return (
    ruleId === LINT_NOT_RUN_RULE_IDS.tooLarge ||
    ruleId === LINT_NOT_RUN_RULE_IDS.outOfMemory
  );
}
