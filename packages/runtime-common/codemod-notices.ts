// What a realm's administrators are told of the BXL codemod: the report on
// their realm, and the notice that says there is one. Both come from the
// realm's `realm_codemods` row, and neither exists for them until an operator
// releases the realm's notice.

import {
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
// `POST`, with `{ "realm": "<realm URL>", "reason": "<the notice's reason>" }`:
// ends that notice for the signed-in user.
export const CODEMOD_NOTICE_DISMISS_PATH = '/_codemod-notices/dismiss';
export const CODEMOD_NOTICE_RESOURCE_TYPE = 'codemod-notice';

export const CODEMOD_NOTICE_REASONS = [
  // The codemod will change files in the realm.
  'about-to-be-converted',
  // The codemod has nothing to change in the realm, and the report lists things
  // only a person can.
  'report-waiting',
  // The realm was converted, and things only a person can change are left.
  'converted-with-work-left',
] as const;

export type CodemodNoticeReason = (typeof CODEMOD_NOTICE_REASONS)[number];

export interface CodemodNotice {
  reason: CodemodNoticeReason;
  // ISO 8601. The notice period before the conversion counts from it.
  releasedAt: string;
  // How many things in the report only a person can change.
  workLeft: number;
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
  // Set when the commit only added helpers that another realm's fields call.
  forRealm?: string;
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
  // The module the cause is in, when it isn't the one that holds this.
  because: string | null;
  // Whether a person can fix it in this realm. The codemod leaves a comment in
  // the code for each of these.
  needsPerson: boolean;
}

export interface CodemodDefinition {
  module: string;
  definition: string;
  // The fields the codemod rewrites as formulas.
  converts: Pick<FieldReport, 'field' | 'inlined' | 'differsWhenEmpty'>[];
  left: CodemodLeftover[];
  // Whether the definition's cards, and those of any definition that depends on
  // it, stop being indexed once every card is indexed in Node (stage 3), if
  // nothing else changes.
  stopsWorking: boolean;
}

export interface CodemodConversion {
  // ISO 8601.
  at: string | null;
  revision: string | null;
  // The revision `boxel realm revert` takes to undo the conversion. It restores
  // the whole realm, so it undoes later edits too.
  revertTo: string | null;
}

export interface CodemodReport {
  releasedAt: string;
  // When the realm's files were read for this report, ISO 8601.
  reportedAt: string;
  // The newest conversion of the realm. Null before the first.
  conversion: CodemodConversion | null;
  definitions: CodemodDefinition[];
  // Leftovers in code that belongs to no definition.
  outsideDefinitions: ({ module: string } & CodemodLeftover)[];
  // The realm's files the codemod couldn't read, and so left alone.
  unread: ({ module: string } & Unread)[];
}

// What a `realm_codemods` row holds of a realm whose notice is out.
export interface ReleasedCodemod {
  report: RealmReport;
  applied: AppliedCodemod[];
  releasedAt: number;
  dryRunAt: number;
}

export function codemodReport({
  report,
  applied,
  releasedAt,
  dryRunAt,
}: ReleasedCodemod): CodemodReport {
  let own = new Set(
    report.files.filter((f) => f.listed).map(({ module }) => module),
  );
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
      because: reason.module ?? null,
      needsPerson: isCommented(reason, (module) => own.has(module)),
    };
  };
  let newest = applied.filter(({ forRealm }) => !forRealm).at(-1);
  return {
    releasedAt: new Date(releasedAt).toISOString(),
    reportedAt: new Date(dryRunAt).toISOString(),
    conversion: newest
      ? {
          at: newest.at ? new Date(newest.at).toISOString() : null,
          revision: newest.revision ?? null,
          revertTo: newest.previousRevision ?? null,
        }
      : null,
    definitions: report.definitions.map(
      ({ module, definition, outcome, fields, reasons }) => ({
        module,
        definition,
        converts: fields
          .filter((field) => field.outcome === 'converted')
          .map(({ field, inlined, differsWhenEmpty }) => ({
            field,
            inlined,
            differsWhenEmpty,
          })),
        left: [
          ...reasons.map((reason) => leftover(reason, null)),
          ...fields.flatMap(({ field, reasons }) =>
            reasons.map((reason) => leftover(reason, field)),
          ),
        ],
        stopsWorking: outcome !== 'converted',
      }),
    ),
    outsideDefinitions: report.outsideDefinitions.map(({ module, code }) => ({
      module,
      ...leftover({ code }, null),
    })),
    unread: report.skipped,
  };
}

// The notice a realm's administrators get, or undefined when there is nothing
// to tell them. A realm that was converted gets no second notice that it will
// be: a person's later edits, or their revert, can leave the codemod something
// to change.
export function codemodNotice(
  released: ReleasedCodemod,
): CodemodNotice | undefined {
  let { conversion, definitions, outsideDefinitions, unread, releasedAt } =
    codemodReport(released);
  let workLeft =
    definitions.filter(({ left }) => left.some((l) => l.needsPerson)).length +
    outsideDefinitions.filter((l) => l.needsPerson).length +
    unread.length;
  let reason: CodemodNoticeReason | undefined;
  if (!conversion && released.report.files.some(({ changed }) => changed)) {
    reason = 'about-to-be-converted';
  } else if (workLeft > 0) {
    reason = conversion ? 'converted-with-work-left' : 'report-waiting';
  }
  return reason && { reason, releasedAt, workLeft };
}
