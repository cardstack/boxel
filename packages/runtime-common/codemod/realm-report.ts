import type { LeftField } from './convert-module.ts';
import { messageFor, type ReasonCode } from './reason-messages.ts';

// Why `convertModules` left a field when nothing in the JavaScript is the
// cause, so there is no comment to leave for its author.
type WaitingCode = Exclude<LeftField['why'], 'rejected' | 'import-cycle'>;

export type ReportedCode = ReasonCode | WaitingCode;

export interface ReportedReason {
  code: ReportedCode;
  // The module the reason is in, when it isn't the definition's own: a shared
  // function's, or for `realm-not-writable` and `helpers-unwritten`, the
  // module that needs a helper added.
  module?: string;
}

export interface FieldReport {
  field: string;
  // `left` when something in the field is still outside the supported syntax.
  // A converted field can have reasons too, for its other options.
  outcome: 'converted' | 'left';
  reasons: ReportedReason[];
}

export type DefinitionOutcome =
  // Nothing in it is left.
  | 'converted'
  | 'partly-converted'
  // Nothing in it was converted, and a comment in the realm says what its
  // author can change.
  | 'commented'
  // Nothing in it was converted, and no comment says why: every reason is in
  // another realm or is the codemod's own.
  | 'not-converted';

export interface DefinitionReport {
  module: string;
  // The class's name in the module, `ClassIR.local`.
  definition: string;
  outcome: DefinitionOutcome;
  // The fields that were converted or have a reason, in source order.
  fields: FieldReport[];
  // The reasons that are in no field, such as a computed `displayName`.
  reasons: ReportedReason[];
}

// What the codemod did in one realm. It is plain data, stored and printed as
// JSON as it is, and holds names, module URLs, codes, counts and hashes, never
// source text or a card's values. Every list is sorted, so the same modules
// give the same report.
export interface RealmReport {
  realm: string;
  summary: {
    definitions: Record<DefinitionOutcome, number>;
    fields: Record<FieldReport['outcome'], number>;
    // How many definitions have each reason.
    reasons: Partial<Record<ReportedCode, number>>;
  };
  // The definitions with something to convert or change. One that is in the
  // supported syntax already isn't here.
  definitions: DefinitionReport[];
  // Reasons in code that belongs to no definition.
  outsideDefinitions: { module: string; code: ReportedCode }[];
  // The realm's modules that were left alone, because they don't parse or
  // because the reader has no such file.
  skipped: (
    | { module: string; why: 'parse-error'; line: number }
    | { module: string; why: 'missing' }
  )[];
  // The other realms that need helpers added to these modules before this
  // realm's fields that call them can be written.
  convertFirst: { realm: string; modules: string[] }[];
  // Imports the codemod followed to a realm whose reader had no such module.
  // A field that calls something from one is left, as if it came from a
  // package.
  missingImports: { module: string; specifier: string }[];
  // Every module read, those of other realms included, with the hash of the
  // text it was converted from.
  files: {
    module: string;
    realm: string;
    contentHash: string;
    changed: boolean;
  }[];
}

const WAITING_MESSAGES: Record<WaitingCode, string> = {
  'realm-not-writable':
    'These fields call a function in another workspace, which needs a BXL version of it first.',
  'read-back-failed':
    "The codemod couldn't write these fields correctly, so it left their files as they were. This is a bug in the codemod.",
  'module-unchanged':
    "These fields can be converted, but another field in the same file couldn't be written correctly.",
  'helpers-unwritten':
    "These fields call a function whose file the codemod couldn't write correctly.",
};

function isWaiting(code: ReportedCode): code is WaitingCode {
  return Object.hasOwn(WAITING_MESSAGES, code);
}

// Whether the codemod leaves a comment for a reason. `isOwn` tells the realm's
// own modules from other realms'.
export function isCommented(
  { code, module }: ReportedReason,
  isOwn: (module: string) => boolean,
): boolean {
  return !isWaiting(code) && (module === undefined || isOwn(module));
}

// The report as Markdown, for the owner of the realm.
export function realmReportMarkdown(report: RealmReport): string {
  let { realm, summary, definitions } = report;
  let own = new Set(
    report.files.filter((f) => f.realm === realm).map(({ module }) => module),
  );
  let isOwn = (module: string) => own.has(module);
  let name = (module: string) =>
    code(module.startsWith(realm) ? module.slice(realm.length) : module);

  let toChange = new Map<ReportedCode, string[]>();
  let waiting = new Map<ReportedCode, string[]>();
  let add = (reason: ReportedReason, place: string) => {
    let places = isCommented(reason, isOwn) ? toChange : waiting;
    let because = reason.module ? `, because of ${name(reason.module)}` : '';
    places.set(reason.code, [
      ...(places.get(reason.code) ?? []),
      `- ${place}${because}`,
    ]);
  };
  for (let { module, definition, fields, reasons } of definitions) {
    for (let reason of reasons) {
      add(reason, `${code(definition)} in ${name(module)}`);
    }
    for (let { field, reasons } of fields) {
      for (let reason of reasons) {
        add(reason, `${code(`${definition}.${field}`)} in ${name(module)}`);
      }
    }
  }
  for (let { module, code } of report.outsideDefinitions) {
    add({ code }, name(module));
  }
  let byReason = (places: Map<ReportedCode, string[]>) =>
    [...places].sort(byKey).flatMap(([reason, lines]) => {
      let { text, link } = isWaiting(reason)
        ? { text: WAITING_MESSAGES[reason], link: undefined }
        : messageFor(reason);
      return [
        `### ${reason}`,
        link ? `${text} [Read more](${link})` : text,
        lines.join('\n'),
      ];
    });
  let converted = definitions.flatMap(({ module, definition, fields }) => {
    let names = fields.filter(({ outcome }) => outcome === 'converted');
    return names.length === 0
      ? []
      : [
          `- ${code(definition)} in ${name(module)}: ${names
            .map(({ field }) => code(field))
            .join(', ')}`,
        ];
  });
  let section = (title: string, intro: string, body: string[]) =>
    body.length === 0 ? [] : [`## ${title}`, intro, ...body];
  let list = (lines: string[]) => (lines.length ? [lines.join('\n')] : []);

  let { definitions: counts, fields } = summary;
  return (
    [
      '# BXL conversion report',
      `Workspace: ${code(realm)}`,
      'The codemod rewrites computed fields written in JavaScript as BXL formulas. This report lists the fields it can convert, and what is left to change by hand.',
      [
        '| Card and field definitions | Count |',
        '| --- | --- |',
        `| Converted | ${counts.converted} |`,
        `| Partly converted | ${counts['partly-converted']} |`,
        `| Not converted, with a comment on what to change | ${counts.commented} |`,
        `| Not converted, for a cause outside this workspace | ${counts['not-converted']} |`,
      ].join('\n'),
      `Fields converted: ${fields.converted}. Fields left: ${fields.left}.`,
      ...section(
        'What you need to change',
        'The codemod marks each place in the code with a comment that starts with `@boxel-codemod`.',
        byReason(toChange),
      ),
      ...section(
        'Left because of something outside this workspace',
        'The cause is a function in another workspace, or the codemod itself, so no comment marks these. You can write any of them as a BXL formula yourself.',
        byReason(waiting),
      ),
      ...section(
        'Workspaces to convert first',
        'Fields here call functions in these files.',
        list(
          report.convertFirst.map(
            ({ realm, modules }) =>
              `- ${code(realm)}: ${modules.map(name).join(', ')}`,
          ),
        ),
      ),
      ...section(
        'Files left alone',
        "The codemod couldn't read these.",
        list(
          report.skipped.map((skipped) =>
            skipped.why === 'parse-error'
              ? `- ${name(skipped.module)}: syntax error on line ${skipped.line}`
              : `- ${name(skipped.module)}: file not found`,
          ),
        ),
      ),
      ...section(
        'Imports not found',
        'A field that calls something from one of these is left as it was.',
        list(
          report.missingImports.map(
            ({ module, specifier }) =>
              `- ${code(specifier)} in ${name(module)}`,
          ),
        ),
      ),
      ...section(
        'What the codemod converts',
        'These fields become BXL formulas.',
        list(converted),
      ),
    ].join('\n\n') + '\n'
  );
}

// Orders entries by key the same way on every machine.
export function byKey([a]: [string, unknown], [b]: [string, unknown]): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// A code span that holds any text, backticks included.
function code(text: string): string {
  let runs = text.match(/`+/g) ?? [];
  if (runs.length === 0) {
    return `\`${text}\``;
  }
  let fence = '`'.repeat(Math.max(...runs.map((run) => run.length)) + 1);
  return `${fence} ${text} ${fence}`;
}
