// What a realm's administrators are told of the BXL codemod: the report on
// their realm, and the notice that says there is one. Both come from the
// realm's `realm_codemods` row, and neither exists for them until an operator
// releases it.

import { md5 } from 'super-fast-md5';

import {
  FORMULA_DIFFERENCE_MESSAGES,
  differenceText,
  isCommented,
  reasonText,
  type FieldReport,
  type RealmReport,
  type ReportedCode,
  type ReportedReason,
  type Unread,
} from './codemod/realm-report.ts';

// `GET /_codemod-report?realm=<realm URL>`: the released report on one realm,
// for a caller who administers it.
export const CODEMOD_REPORT_PATH = '/_codemod-report';
export const CODEMOD_REPORT_REALM_PARAM = 'realm';
export const CODEMOD_REPORT_RESOURCE_TYPE = 'codemod-report';

// `GET /_codemod-notices`: the signed-in user's notices, across the realms they
// administer. Each resource's `id` is the realm's URL; `meta.total` counts
// them.
export const CODEMOD_NOTICES_PATH = '/_codemod-notices';
// `POST`, with `{ "realm": "<realm URL>", "version": "<the notice's version>" }`:
// ends that notice for the signed-in user.
export const CODEMOD_NOTICE_DISMISS_PATH = '/_codemod-notices/dismiss';
export const CODEMOD_NOTICE_RESOURCE_TYPE = 'codemod-notice';

export const CODEMOD_NOTICE_REASONS = [
  // The codemod will change files in the realm, if only to add comments on what
  // a person has to change, or it will once a function in another realm has a
  // BXL version. An operator has started the realm's notice period.
  'about-to-be-converted',
  // The report lists something for a person to change, or definitions that will
  // stop working, and the realm's notice period hasn't started.
  'report-waiting',
  // The same, in a realm that was converted.
  'converted-with-work-left',
] as const;

export type CodemodNoticeReason = (typeof CODEMOD_NOTICE_REASONS)[number];

export interface CodemodNotice {
  reason: CodemodNoticeReason;
  // ISO 8601. For `about-to-be-converted`, when the notice period before the
  // conversion started. For the others, when the report was released.
  releasedAt: string;
  // How many of the report's leftovers have `needsPerson`, and how many files
  // it lists as `unread`. A cause that several fields share counts for each.
  workLeft: number;
  // How many definitions the report lists as `stopsWorking`.
  stopsWorking: number;
  // How many of the fields the report lists in `converts` have a
  // `differsWhenEmpty`: once converted, they can give other values.
  valuesChange: number;
  // Changes when the notice does, or anything it counts: another field to fix
  // in place of one that was fixed changes it, though the counts stay the same.
  // A dismissal names it, so it covers only what the person was told.
  version: string;
}

// What is read here of an entry of `realm_codemods.applied`, one commit the
// codemod made in the realm.
export interface AppliedCodemod {
  // Epoch milliseconds.
  at?: number;
  // The realm's revision that holds the commit, and the one before it. Null
  // until the realm's history has recorded the commit, and always in a realm
  // that records none.
  revision?: string | null;
  previousRevision?: string | null;
  // The files the commit changed, by path. Some only gained a comment.
  // `putBack` is set on one that somebody has put back since to what it held
  // before this commit or an earlier one.
  files?: { path: string; putBack?: true }[];
  // The fields it converted. `module` is a path.
  fields?: ({
    module: string;
    definition: string;
  } & Pick<FieldReport, 'field' | 'differsWhenEmpty'>)[];
  // Set when the commit only added helpers that another realm's fields call.
  forRealm?: string;
}

// A module that holds a cause. Null for one in a realm the caller can't read,
// or that the codemod couldn't.
export interface CodemodCause {
  module: string | null;
}

// Something the codemod couldn't convert.
export interface CodemodLeftover {
  // Null when it is about the definition itself, or belongs to none.
  field: string | null;
  code: ReportedCode;
  // Why, and what to write instead.
  message: string;
  // The authoring reference, where the reason has an entry.
  link: string | null;
  // Where the cause is, when it isn't in the module that holds this.
  because: CodemodCause | null;
  // Whether a person can fix it in this realm. The codemod leaves a comment in
  // the code for each of these.
  needsPerson: boolean;
}

// How a formula's value can differ from the JavaScript's when a card leaves
// something out.
export interface CodemodDifference {
  kind: FieldReport['differsWhenEmpty'][number]['kind'];
  // What the formula gives, and what to write for it to give something else: in
  // JavaScript for a field the codemod will convert, and in the formula for one
  // it converted.
  message: string;
  // Where the code that differs is, when it isn't in the field's module.
  because: CodemodCause | null;
}

export interface CodemodDefinition {
  module: string;
  definition: string;
  // The fields the codemod rewrites as formulas.
  converts: {
    field: string;
    // Leaves out the constants of a realm the caller can't read.
    inlined: FieldReport['inlined'];
    differsWhenEmpty: CodemodDifference[];
  }[];
  left: CodemodLeftover[];
}

// Everything the codemod changed in the realm, over all its commits there, less
// the files somebody put back.
export interface CodemodConversion {
  // When the newest commit was made, ISO 8601, and the revision that holds it.
  at: string | null;
  revision: string | null;
  // The revision `boxel realm revert` takes to undo the whole conversion: the
  // one before the first conversion that still stands, meaning one with a file
  // that nobody has put back since. It restores the whole realm, so it undoes
  // later edits too. Null until the realm's history has recorded that
  // conversion's commit, and once every file was put back.
  revertTo: string | null;
  // The files it changed, by path. Some only gained a comment. When somebody
  // put every one back, this is empty and `reverted` isn't.
  files: string[];
  // The fields it rewrote as formulas, as they were then: a later edit to a
  // formula isn't seen here. The report no longer lists them in `converts`.
  fields: {
    module: string;
    definition: string;
    field: string;
    differsWhenEmpty: CodemodDifference[];
  }[];
}

export interface CodemodReport {
  // When administrators were first shown a report on the realm, ISO 8601.
  releasedAt: string;
  // When the realm's files were read for this report, ISO 8601.
  reportedAt: string;
  // The end of the notice period of a realm that will be converted, ISO 8601.
  // An operator starts the conversion some time after it, or sooner if they
  // waive the period. Null when the period hasn't started, when the codemod
  // has nothing to change, and once the realm was converted.
  convertsAfter: string | null;
  // Null before the first conversion of the realm.
  conversion: CodemodConversion | null;
  // The files somebody put back after the codemod converted them, by path. The
  // codemod leaves them alone from then on.
  reverted: string[];
  // How many places in the code a person has to change: one for each comment the
  // codemod leaves. Several leftovers can share a comment, and one leftover can
  // have several. The files in `unread` get none.
  commentCount: number;
  // The definitions with something to convert or change.
  definitions: CodemodDefinition[];
  // The definitions whose cards stop being indexed once every card is indexed
  // in Node (stage 3), if nothing but the conversion changes. One can be here
  // for what it inherits or for a type its fields hold, with nothing to convert
  // or change itself. `RealmReport.stopsWorking` says which count.
  stopsWorking: {
    module: string;
    definition: string;
    // The modules to change, its own included.
    because: CodemodCause[];
  }[];
  // Leftovers in code that belongs to no definition.
  outsideDefinitions: ({ module: string } & CodemodLeftover)[];
  // The realm's files the codemod couldn't read, and so left alone.
  unread: ({ module: string } & Unread)[];
  // Imports that led to a module the codemod couldn't read. A field that calls
  // something from one is left with the reason `helper-call`. Leaves out those
  // written in a realm the caller can't read.
  unreadImports: RealmReport['unreadImports'];
  // The functions that need a BXL version before the fields with the reason
  // `module-not-writable` can be converted. Leaves out those in a realm the
  // caller can't read.
  convertFirst: RealmReport['convertFirst'];
}

// What a `realm_codemods` row holds of a realm whose report is out.
export interface ReleasedCodemod {
  report: RealmReport;
  applied: AppliedCodemod[];
  reverted: string[];
  // Epoch milliseconds, all three. `noticeReleasedAt` is null until the realm's
  // administrators are told that it will be converted.
  reportReleasedAt: number;
  noticeReleasedAt: number | null;
  dryRunAt: number;
}

// The other realms a report names a module of, by identifier. Whoever shows the
// report has to ask which of them its reader can read.
export function realmsNamedIn(report: RealmReport): string[] {
  let named = [
    ...report.files,
    ...report.convertFirst,
    ...(report.stopsWorking ?? []).flatMap(({ because }) => because),
  ].flatMap(({ realm }) => realm ?? []);
  return [...new Set(named)].filter((realm) => realm !== report.realm);
}

export function codemodReport(
  {
    report,
    applied,
    reverted,
    reportReleasedAt,
    noticeReleasedAt,
    dryRunAt,
  }: ReleasedCodemod,
  // Whether the report's reader can read another realm, by identifier.
  canRead: (realm: string) => boolean,
  noticePeriodMs: number,
): CodemodReport {
  let isReadable = (realm: string | null | undefined) =>
    realm === report.realm || (realm != null && canRead(realm));
  let realmOf = new Map(report.files.map((f) => [f.module, f.realm]));
  let canSee = (module: string) => isReadable(realmOf.get(module));
  let causeIn = (module: string | undefined): CodemodCause | null =>
    module === undefined ? null : { module: canSee(module) ? module : null };
  let differences = (
    found: FieldReport['differsWhenEmpty'],
    textOf: (kind: CodemodDifference['kind']) => string,
  ): CodemodDifference[] =>
    found.map(({ kind, module }) => ({
      kind,
      message: textOf(kind),
      because: causeIn(module),
    }));
  let isOwn = ownModulesOf(report);
  let leftover = (
    reason: ReportedReason,
    field: string | null,
  ): CodemodLeftover => {
    let { text, link } = reasonText(reason.code);
    return {
      field,
      code: reason.code,
      message: text,
      link: link ?? null,
      because: causeIn(reason.module),
      needsPerson: isCommented(reason, isOwn),
    };
  };
  let conversions = conversionsOf(applied).map(standingPart);
  let newest = conversions.at(-1);
  let firstStanding = conversions.find(
    ({ files }) => !files || files.length > 0,
  );
  // A field that two conversions rewrote counts once.
  let fields = new Map(
    conversions
      .flatMap(({ fields }) => fields ?? [])
      .map((field) => [
        JSON.stringify([field.module, field.definition, field.field]),
        field,
      ]),
  );
  // Stands in for the number of comments in a report from before one had it.
  let commentedReasons = [
    ...report.definitions.flatMap(({ reasons, fields }) => [
      ...reasons,
      ...fields.flatMap(({ reasons }) => reasons),
    ]),
    ...report.outsideDefinitions.map(({ code }) => ({ code })),
  ].filter((reason) => isCommented(reason, isOwn));
  return {
    releasedAt: new Date(reportReleasedAt).toISOString(),
    reportedAt: new Date(dryRunAt).toISOString(),
    convertsAfter:
      !newest && noticeReleasedAt !== null && mayBeConverted(report)
        ? new Date(noticeReleasedAt + noticePeriodMs).toISOString()
        : null,
    conversion: newest
      ? {
          at: newest.at ? new Date(newest.at).toISOString() : null,
          revision: newest.revision ?? null,
          revertTo: firstStanding?.previousRevision ?? null,
          files: [
            ...new Set(
              conversions.flatMap(({ files }) =>
                (files ?? []).map(({ path }) => path),
              ),
            ),
          ],
          fields: [...fields.values()].map(
            ({ module, definition, field, differsWhenEmpty }) => ({
              module: `${report.realm}${module}`,
              definition,
              field,
              differsWhenEmpty: differences(
                differsWhenEmpty,
                (kind) => FORMULA_DIFFERENCE_MESSAGES[kind],
              ),
            }),
          ),
        }
      : null,
    reverted,
    commentCount: report.summary.comments ?? commentedReasons.length,
    definitions: report.definitions.map(
      ({ module, definition, fields, reasons }) => ({
        module,
        definition,
        converts: fields
          .filter((field) => field.outcome === 'converted')
          .map(({ field, inlined, differsWhenEmpty = [] }) => ({
            field,
            inlined: inlined.filter(({ module }) => canSee(module)),
            differsWhenEmpty: differences(differsWhenEmpty, differenceText),
          })),
        left: [
          ...reasons.map((reason) => leftover(reason, null)),
          ...fields.flatMap(({ field, reasons }) =>
            reasons.map((reason) => leftover(reason, field)),
          ),
        ],
      }),
    ),
    stopsWorking: (report.stopsWorking ?? []).map(({ because, ...stops }) => {
      let seen = because.flatMap(({ module, realm }) =>
        isReadable(realm) ? [{ module }] : [],
      );
      return {
        ...stops,
        because:
          seen.length < because.length ? [...seen, { module: null }] : seen,
      };
    }),
    outsideDefinitions: report.outsideDefinitions.map(({ module, code }) => ({
      module,
      ...leftover({ code }, null),
    })),
    unread: report.skipped,
    unreadImports: report.unreadImports.filter(({ module }) => canSee(module)),
    convertFirst: report.convertFirst.filter(({ realm }) => isReadable(realm)),
  };
}

// The notice a realm's administrators get, or undefined when there is nothing
// to tell them. A realm that was converted gets no second notice that it will
// be: a person's later edits, or their revert, can leave the codemod something
// to change.
export function codemodNotice({
  report,
  applied,
  reportReleasedAt,
  noticeReleasedAt,
}: Omit<ReleasedCodemod, 'dryRunAt' | 'reverted'>): CodemodNotice | undefined {
  let isOwn = ownModulesOf(report);
  let leftIn = (reasons: ReportedReason[], ...place: string[]) =>
    reasons
      .filter((reason) => isCommented(reason, isOwn))
      .map(({ code, module }) => [code, module ?? null, ...place]);
  // What each count is of, one entry for each.
  let workLeft = [
    ...report.definitions.flatMap(({ module, definition, reasons, fields }) => [
      ...leftIn(reasons, module, definition),
      ...fields.flatMap(({ field, reasons }) =>
        leftIn(reasons, module, definition, field),
      ),
    ]),
    ...report.outsideDefinitions.flatMap(({ module, code }) =>
      leftIn([{ code }], module),
    ),
    ...report.skipped.map(({ module, why }) => [why, module]),
  ];
  let stopsWorking = (report.stopsWorking ?? []).map(
    ({ module, definition }) => [module, definition],
  );
  let valuesChange = report.definitions.flatMap(
    ({ module, definition, fields }) =>
      fields
        .filter(({ differsWhenEmpty = [] }) => differsWhenEmpty.length > 0)
        .map(({ field, differsWhenEmpty }) => [
          module,
          definition,
          field,
          ...differsWhenEmpty.map(({ kind }) => kind).sort(),
        ]),
  );
  let notice = (
    reason: CodemodNoticeReason,
    releasedAt: number,
  ): CodemodNotice => ({
    reason,
    releasedAt: new Date(releasedAt).toISOString(),
    workLeft: workLeft.length,
    stopsWorking: stopsWorking.length,
    valuesChange: valuesChange.length,
    version: md5(
      JSON.stringify([
        reason,
        releasedAt,
        ...[workLeft, stopsWorking, valuesChange].map((entries) =>
          entries.map((entry) => JSON.stringify(entry)).sort(),
        ),
      ]),
    ),
  });
  let isConverted = conversionsOf(applied).length > 0;
  if (!isConverted && noticeReleasedAt !== null && mayBeConverted(report)) {
    return notice('about-to-be-converted', noticeReleasedAt);
  }
  return workLeft.length + stopsWorking.length > 0
    ? notice(
        isConverted ? 'converted-with-work-left' : 'report-waiting',
        reportReleasedAt,
      )
    : undefined;
}

// Whether the codemod would change the realm's files, now or once another
// realm's functions have BXL versions.
export function mayBeConverted({
  realm,
  files,
  convertFirst,
}: RealmReport): boolean {
  return (
    files.some(({ changed }) => changed) ||
    convertFirst.some((first) => first.realm !== realm)
  );
}

function conversionsOf(applied: AppliedCodemod[]): AppliedCodemod[] {
  return applied.filter(({ forRealm }) => !forRealm);
}

// A conversion with only the files and fields that nobody has put back since.
function standingPart(conversion: AppliedCodemod): AppliedCodemod {
  let { files, fields } = conversion;
  let isPutBack = (module: string) =>
    files?.some(({ path, putBack }) => path === module && putBack);
  return {
    ...conversion,
    files: files?.filter(({ putBack }) => !putBack),
    fields: fields?.filter(({ module }) => !isPutBack(module)),
  };
}

function ownModulesOf({ files }: RealmReport): (module: string) => boolean {
  let own = new Set(files.filter((f) => f.listed).map(({ module }) => module));
  return (module) => own.has(module);
}
