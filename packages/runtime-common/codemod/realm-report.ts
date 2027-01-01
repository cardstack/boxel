import type {
  ConstantRead,
  DifferenceKind,
  ValueDifference,
} from '../translator/translate.ts';
import type { LeftField } from './convert-module.ts';
import type { EmptiedKind } from './emptied-field.ts';
import { messageFor, type ReasonCode } from './reason-messages.ts';

// Why `convertModules` left a field when nothing in the JavaScript is the
// cause, so there is no comment to leave for its author.
type WaitingCode = Exclude<
  LeftField['why'],
  'rejected' | 'import-cycle' | 'class-name-hidden' | 'reads-getter'
>;

export type ReportedCode = ReasonCode | WaitingCode;

export interface ReportedReason {
  code: ReportedCode;
  // The module the reason is in, when it isn't the definition's own: a shared
  // function's, for `table-changed` the one that may change the table, or for
  // `module-not-writable` and `helpers-unwritten`, the one that needs a helper
  // added.
  module?: string;
}

export interface FieldReport {
  field: string;
  // `left` when something in the field is still outside the supported syntax.
  // A converted field can have reasons too, for its other options.
  outcome: 'converted' | 'left';
  reasons: ReportedReason[];
  // The constants whose values the formula, or a helper it calls, was written
  // with. A later edit to one doesn't reach the field.
  inlined: ConstantRead[];
  // How the formula's value can differ from the JavaScript's when the card's
  // JSON omits something it reads that the code doesn't guard. A field that is
  // left has none, whatever its JavaScript would give as a formula.
  differsWhenEmpty: (ValueDifference | BecomesNull)[];
}

// The field's own value is `null` where the JavaScript left the field its empty
// value: an empty list, a new instance of its compound type, or `false`.
export interface BecomesNull {
  kind: EmptiedKind;
  module?: undefined;
}

export type DefinitionOutcome =
  // Nothing in it is left.
  | 'converted'
  | 'partly-converted'
  // Nothing in it was converted, and a comment in the realm says what its
  // author can change.
  | 'commented'
  // Nothing in it was converted, and no comment says why: every reason is in a
  // module that wasn't to be converted or is the codemod's own.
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

// Why a module couldn't be read: its realm has no such file, the codemod wasn't
// told where to find its realm, it doesn't parse, or it is too large or
// nested too deeply for the parser, though it may be valid.
export type Unread =
  | { why: 'missing' }
  | { why: 'unmapped' }
  | { why: 'parse-error'; line: number }
  | { why: 'too-deep' };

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
    // How many comments the codemod leaves on what a person has to change, one
    // above each class member, class or other top-level statement with a reason.
    // Absent in a report stored before reports counted them.
    comments?: number;
  };
  // The definitions with something to convert or change. One that is in the
  // supported syntax already isn't here.
  definitions: DefinitionReport[];
  // The realm's definitions whose cards stop being indexed once every card is
  // indexed in Node, with what the codemod converts converted: those Node
  // rejects, inherited reasons included, and those that hold a value of a type
  // it rejects, or read one through a link in a formula or a searchable route.
  // For a link, the cards that stop are the ones that have it. One that is only
  // stored stops nothing, unless its type's parents can't be followed. Only a card's file says that it holds a subtype of
  // what a field declares, so that isn't known here.
  //
  // Absent when the base realm couldn't be read, without which nothing is known
  // of any definition.
  stopsWorking?: {
    module: string;
    definition: string;
    // The modules to change. `realm` is null for one of another realm that
    // couldn't be read.
    because: { module: string; realm: string | null }[];
  }[];
  // Reasons in code that belongs to no definition.
  outsideDefinitions: { module: string; code: ReportedCode }[];
  // The modules to convert that were left alone, because they can't be read.
  skipped: ({ module: string } & Unread)[];
  // The functions that need a BXL helper before the fields that call them can
  // be converted, in modules that couldn't be written: another realm's, or one
  // of this realm's that wasn't to be converted.
  convertFirst: {
    realm: string;
    modules: { module: string; functions: string[] }[];
  }[];
  // Imports the codemod followed to a realm's module that can't be read. A
  // field that calls something from one is left, as if it came from a package.
  // A `contains` whose type leads to one is missing from `differsWhenEmpty` if
  // the type is compound or a boolean.
  unreadImports: ({ module: string; specifier: string } & Unread)[];
  // Every file the conversion read, those of other realms included. One read
  // only for `stopsWorking`, or for the types of what a field reads, isn't here.
  files: {
    module: string;
    realm: string;
    // The hash of the text it was read with.
    contentHash: string;
    // Whether it was one of the modules to convert.
    listed: boolean;
    changed: boolean;
    // The other changed files whose changes this one's rely on. Unless every
    // one of them is written, and what they need too, this one must not be: it
    // may import a helper that isn't there. Two files can need each other.
    needs: string[];
  }[];
}

const WAITING_MESSAGES: Record<WaitingCode, string> = {
  'module-not-writable':
    "These fields call a function that needs a BXL version first, in a file the codemod wasn't allowed to change.",
  'read-back-failed':
    "The codemod couldn't write these fields correctly, so it left their files as they were. This is a bug in the codemod.",
  'module-unchanged':
    "These fields can be converted, but another field in the same file couldn't be written correctly.",
  'helpers-unwritten':
    "These fields call a function whose file the codemod couldn't write correctly.",
};

// The heading of each kind of difference that gives a wrong value.
const WRONG_VALUE_TITLES: Record<Exclude<DifferenceKind, 'text'>, string> = {
  comparison: 'Comparisons',
  date: 'Dates',
  number: 'Numbers',
  sort: 'Sort orders',
};

// The heading of each kind of empty value that becomes `null`.
const BECOMES_NULL_TITLES: Record<EmptiedKind, string> = {
  list: 'Lists',
  compound: 'Compound values',
  boolean: 'Booleans',
};

// What each kind of difference gives, and how to guard against it.
const DIFFERENCE_MESSAGES: Record<DifferenceKind | EmptiedKind, string> = {
  date: 'JavaScript gives an invalid date, and the formula gives 1970. Return first, as in `if (!this.due) { return null; }`.',
  number:
    'JavaScript gives `NaN`, and the formula counts the empty value as 0. Write `this.price ?? 0`. Where `+` joins text, they say "undefined" and "null", so write `this.first ?? \'\'`.',
  comparison:
    'JavaScript gives `false`, and the formula compares the empty value as 0. Write `this.price ?? 0`, or test for the value first.',
  sort: 'JavaScript leaves an item with an empty key out of order, and the formula sorts the key as 0. Write `(a.rank ?? 0) - (b.rank ?? 0)`.',
  text: "Write `this.note ?? ''`.",
  list: 'The JavaScript gives an empty list. Write `this.friend?.pets ?? []`, and `return [];` in place of a bare `return;`.',
  compound:
    "The JavaScript gives a new instance of the field's type. Write `this.friend?.price ?? new Money()`, with the field's own type, and `return new Money();` in place of a bare `return;`.",
  boolean:
    'The JavaScript gives `false`. Write `this.friend?.active ?? false`, and `return false;` in place of a bare `return;`.',
};

// The same, for a field that is a formula already.
export const FORMULA_DIFFERENCE_MESSAGES: Record<
  FieldReport['differsWhenEmpty'][number]['kind'],
  string
> = {
  date: 'The formula gives 1970 for an empty date. To give nothing instead, test for the date first, as in `if .due == null then null else … end`.',
  number:
    'The formula counts an empty number as 0, and joins an empty text as "null". For another value, give the empty one a fallback, as in `(.first // "")`.',
  comparison:
    'The formula compares an empty value as 0. To give nothing instead, test for the value first, as in `if .price == null then null else … end`.',
  sort: 'The formula sorts an item with an empty key as 0. To put the item somewhere else, give the key a fallback, as in `($a.rank // 1000)`.',
  text: 'The formula writes "null" for an empty value. To write nothing, give the value a fallback, as in `(.note // "")`.',
  list: 'The formula gives `null` for an empty list, and a template or another field that loops over the list can then fail. To give an empty list, write a fallback, as in `(.friend.pets // [])`.',
  compound:
    "The formula gives `null` for an empty value, and a template or another field that reads a property of the value can then fail. To give a new instance, write a fallback and name the field's own type, as in ``bxl(jq`.friend.price // {}`, { as: Money })``.",
  boolean:
    'The formula gives `null` for an empty value, and a search for `false` no longer finds the card. To give `false`, write a fallback, as in `(.friend.active // false)`.',
};

function isWaiting(code: ReportedCode): code is WaitingCode {
  return Object.hasOwn(WAITING_MESSAGES, code);
}

// What a reason says to a person who can change the realm, and the authoring
// reference's entry on it when it has one.
export function reasonText(code: ReportedCode): {
  text: string;
  link?: string;
} {
  return isWaiting(code) ? { text: WAITING_MESSAGES[code] } : messageFor(code);
}

// What a formula gives when a card leaves something out, and how to write the
// code so that it gives something else.
export function differenceText(
  kind: FieldReport['differsWhenEmpty'][number]['kind'],
): string {
  let message = DIFFERENCE_MESSAGES[kind];
  if (kind === 'text') {
    return `JavaScript writes "undefined" in the text, and the formula writes "null". To write neither, give the value a fallback. ${message}`;
  }
  return Object.hasOwn(BECOMES_NULL_TITLES, kind)
    ? `The formula gives \`null\`, and a template, a search or another field that uses the value can then go wrong. ${message}`
    : message;
}

// Whether the codemod leaves a comment for a reason. `isOwn` says which modules
// were to be converted.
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
    report.files.filter((f) => f.listed).map(({ module }) => module),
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
      let { text, link } = reasonText(reason);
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
  let copies = new Map<string, string[]>();
  for (let { definition, fields } of definitions) {
    for (let { field, inlined } of fields) {
      for (let { module, name: constant } of inlined) {
        let from = `${code(constant)} in ${name(module)}`;
        copies.set(from, [
          ...(copies.get(from) ?? []),
          code(`${definition}.${field}`),
        ]);
      }
    }
  }
  let differing = new Map<DifferenceKind | EmptiedKind, string[]>();
  for (let { module, definition, fields } of definitions) {
    for (let { field, differsWhenEmpty } of fields) {
      for (let { kind, module: from } of differsWhenEmpty) {
        let because = from ? `, because of ${name(from)}` : '';
        let line = `- ${code(`${definition}.${field}`)} in ${name(module)}${because}`;
        differing.set(kind, [...(differing.get(kind) ?? []), line]);
      }
    }
  }
  let byKind = (
    titles: Partial<Record<DifferenceKind | EmptiedKind, string>>,
  ) =>
    [...differing]
      .sort(byKey)
      .flatMap(([kind, lines]) =>
        titles[kind]
          ? [`### ${titles[kind]}`, DIFFERENCE_MESSAGES[kind], lines.join('\n')]
          : [],
      );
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
        `| Not converted, for a cause outside the converted files | ${counts['not-converted']} |`,
      ].join('\n'),
      `Fields converted: ${fields.converted}. Fields left: ${fields.left}.`,
      ...section(
        'What you need to change',
        'The codemod marks each place in the code with a comment that starts with `@boxel-codemod`.',
        byReason(toChange),
      ),
      ...section(
        'Fields that give a wrong value when an input is empty',
        "When a card leaves the value out, these formulas give a date, a number or an order that looks right, where the JavaScript didn't. Before you use the formulas, give the empty value a fallback in the JavaScript and run the codemod again.",
        byKind(WRONG_VALUE_TITLES),
      ),
      ...section(
        'Fields that become null when an input is empty',
        'When a card leaves the value out, the JavaScript returns `undefined` and the field keeps its empty value. These formulas make the field `null`, and a template or another field that loops over it, or reads a property of it, can then fail. A search for `false` no longer finds the card. Give the empty value a fallback in the JavaScript and run the codemod again.',
        byKind(BECOMES_NULL_TITLES),
      ),
      ...section(
        'Fields that say "null" when an input is empty',
        `When a card leaves the value out, these formulas write "null" where the JavaScript wrote "undefined". To write neither, give it a fallback. ${DIFFERENCE_MESSAGES.text}`,
        list(differing.get('text') ?? []),
      ),
      ...section(
        'Left because of something outside the converted files',
        'The cause is code in another workspace or in a file the codemod was told to leave alone, or the codemod itself, so no comment marks these. You can write any of them as a BXL formula yourself.',
        byReason(waiting),
      ),
      ...section(
        'Functions that need a BXL version first',
        'Fields here call these functions.',
        list(
          report.convertFirst.flatMap(({ modules }) =>
            modules.map(
              ({ module, functions }) =>
                `- ${functions.map(code).join(', ')} in ${name(module)}`,
            ),
          ),
        ),
      ),
      ...section(
        'Files left alone',
        "The codemod couldn't read these.",
        list(
          report.skipped.map(
            (skipped) => `- ${name(skipped.module)}: ${unreadText(skipped)}`,
          ),
        ),
      ),
      ...section(
        'Imports that could not be read',
        "A field that calls something from one of these is left as it was. One whose type comes from one of these may become `null` when an input is empty, and isn't listed above.",
        list(
          report.unreadImports.map(
            (unread) =>
              `- ${code(unread.specifier)} in ${name(unread.module)}: ${unreadText(unread)}`,
          ),
        ),
      ),
      ...section(
        'What the codemod converts',
        'These fields become BXL formulas.',
        list(converted),
      ),
      ...section(
        'Constants copied into formulas',
        'These formulas hold the values the constants had when they were converted. If you change a constant, change them too.',
        list(
          [...copies]
            .sort(byKey)
            .map(([from, fields]) => `- ${from}: ${fields.join(', ')}`),
        ),
      ),
    ].join('\n\n') + '\n'
  );
}

function unreadText(unread: Unread): string {
  switch (unread.why) {
    case 'missing':
      return 'file not found';
    case 'unmapped':
      return "the codemod wasn't given a directory for it";
    case 'parse-error':
      return `syntax error on line ${unread.line}`;
    case 'too-deep':
      return 'code too large or nested too deeply to read';
  }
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
