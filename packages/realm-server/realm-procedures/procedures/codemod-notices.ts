// What a realm's administrators are told of the BXL codemod
// (`runtime-common/codemod-notices.ts`): reading the released report on one
// realm, listing the caller's notices, dismissing one, and the operator's
// release that makes both visible. The work of `GET /_codemod-report`,
// `GET /_codemod-notices`, `POST /_codemod-notices/dismiss` and
// `POST /_codemod/notice-releases`.
//
// A realm's administrators are the people whose own permission row grants
// `write`. Its owner is told as one of them, since owning a realm admits no one
// (ADR 006 §1.2).

import {
  ensureTrailingSlash,
  isBotAccount,
  param,
  query,
  type DBAdapter,
  type Expression,
} from '@cardstack/runtime-common';
import {
  codemodNotice,
  codemodReport,
  type AppliedCodemod,
  type CodemodNotice,
  type CodemodNoticeReason,
  type CodemodReport,
  type ReleasedCodemod,
} from '@cardstack/runtime-common/codemod-notices';
import type { RealmReport } from '@cardstack/runtime-common/codemod/realm-report';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type {
  ServerDescriptor,
  ServerPosture,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { conflict, notFound } from '../work-refusals.ts';

// The same words whether or not the realm has a report.
const ADMINISTRATORS: ServerPosture<'user'> = {
  callers: 'user',
  asAdministrator: true,
  messages: {
    forbidden: (caller) =>
      `${caller} does not have enough permission to read the codemod's report on this realm`,
  },
};

export interface RealmCodemodReport {
  realm: string;
  report: CodemodReport;
}

export const readCodemodReportDescriptor: ServerDescriptor<'user'> = {
  name: 'readCodemodReport',
  level: 'read',
  target: 'realm',
  posture: ADMINISTRATORS,
};

// The call's target names the realm.
export const readCodemodReport: ServerProcedure<
  Record<string, never>,
  RealmCodemodReport,
  'user',
  Pick<RealmServerDeps, 'dbAdapter'>
> = defineProcedure(
  readCodemodReportDescriptor,
  async (_input, { requester, subject }, { dbAdapter }) => {
    let realm = realmOf(subject);
    let [released] = await releasedCodemods(dbAdapter, [
      'WHERE c.realm_url =',
      param(realm),
    ]);
    return released
      ? { realm, report: codemodReport(released) }
      : notFound(requester, noReport(realm));
  },
);

export interface RealmCodemodNotice extends CodemodNotice {
  realm: string;
}

export const listCodemodNoticesDescriptor: ServerDescriptor<'user'> = {
  name: 'listCodemodNotices',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user' },
};

// An archived realm is left out: nobody can change it, and the codemod skips
// it.
export const listCodemodNotices: ServerProcedure<
  Record<string, never>,
  RealmCodemodNotice[],
  'user',
  Pick<RealmServerDeps, 'dbAdapter' | 'matrixServerName'>
> = defineProcedure(
  listCodemodNoticesDescriptor,
  async (_input, { requester }, { dbAdapter, matrixServerName }) => {
    let caller = requester.bearer;
    if (isBotAccount(caller, matrixServerName)) {
      return [];
    }
    let released = await releasedCodemods(dbAdapter, [
      `JOIN realm_user_permissions p ON p.realm_url = c.realm_url
       LEFT JOIN realm_metadata m ON m.url = c.realm_url
       WHERE p.write AND m.archived_at IS NULL AND p.username =`,
      param(caller),
      'ORDER BY c.realm_url',
    ]);
    return released.flatMap(({ realm, dismissals, ...codemod }) => {
      let notice = codemodNotice(codemod);
      return notice && dismissals[caller] !== notice.reason
        ? [{ realm, ...notice }]
        : [];
    });
  },
);

export interface DismissCodemodNoticeInput {
  // The notice the caller saw, so that one that has replaced it since stays.
  reason: CodemodNoticeReason;
}

export const dismissCodemodNoticeDescriptor: ServerDescriptor<'user'> = {
  name: 'dismissCodemodNotice',
  level: 'write',
  target: 'realm',
  posture: ADMINISTRATORS,
};

export const dismissCodemodNotice: ServerProcedure<
  DismissCodemodNoticeInput,
  { realm: string },
  'user',
  Pick<RealmServerDeps, 'dbAdapter'>
> = defineProcedure(
  dismissCodemodNoticeDescriptor,
  async ({ reason }, { requester, subject }, { dbAdapter }) => {
    let realm = realmOf(subject);
    let dismissed = await query(dbAdapter, [
      `UPDATE realm_codemods
          SET notice_dismissals = notice_dismissals || jsonb_build_object(`,
      param(requester.bearer),
      '::text,',
      param(reason),
      `::text)
        WHERE notice_released_at IS NOT NULL AND realm_url =`,
      param(realm),
      'RETURNING realm_url',
    ]);
    return dismissed.length > 0
      ? { realm }
      : notFound(requester, noReport(realm));
  },
);

// One realm, or every realm with a report to tell its administrators of.
export type ReleaseCodemodNoticesInput = { realmURL: string } | { all: true };

export interface CodemodNoticesReleased {
  // How many realms' notices this call released.
  released: number;
  // How many it named whose notices were out already.
  alreadyReleased: number;
}

export const releaseCodemodNoticesDescriptor: ServerDescriptor<'service'> = {
  name: 'releaseCodemodNotices',
  level: 'write',
  target: 'server',
  posture: {
    callers: 'service',
    service: { name: 'operator', scope: 'codemod' },
  },
};

// Lets the administrators of each realm see its report, and records when. A
// notice that is out keeps the time it was first released, which its notice
// period counts from. A published copy has none of its own: its files come
// from the realm it was published from.
export const releaseCodemodNotices: ServerProcedure<
  ReleaseCodemodNoticesInput,
  CodemodNoticesReleased,
  'service',
  Pick<RealmServerDeps, 'dbAdapter'>
> = defineProcedure(
  releaseCodemodNoticesDescriptor,
  async (input, { requester }, { dbAdapter }) => {
    let named =
      'realmURL' in input ? ensureTrailingSlash(input.realmURL) : undefined;
    let rows = (await query(dbAdapter, [
      `WITH due AS (
         SELECT c.realm_url, c.notice_released_at IS NOT NULL AS is_out
           FROM realm_codemods c JOIN realm_registry r ON r.url = c.realm_url
          WHERE r.kind = 'source' AND c.report IS NOT NULL
            AND (c.notice_released_at IS NOT NULL
                 OR c.state IN ('reported', 'partly-converted'))`,
      ...(named === undefined ? [] : ['AND c.realm_url =', param(named)]),
      `), released AS (
         UPDATE realm_codemods c SET notice_released_at =`,
      param(Date.now()),
      `::bigint FROM due
          WHERE c.realm_url = due.realm_url AND c.notice_released_at IS NULL
         RETURNING c.realm_url
       )
       SELECT (SELECT count(*) FROM released)::integer AS released,
              (SELECT count(*) FROM due WHERE is_out)::integer AS already_released`,
    ])) as { released: number; already_released: number }[];
    let [{ released, already_released: alreadyReleased }] = rows;
    if (named !== undefined && released + alreadyReleased === 0) {
      return conflict(
        requester,
        `${named} has no report to release: it needs a dry run that found something to convert or change, and it can't be a published copy`,
      );
    }
    return { released, alreadyReleased };
  },
);

function realmOf(subject: { kind: string; realm?: string }): string {
  if (subject.kind !== 'realm' || !subject.realm) {
    throw new Error('a call about a realm was cleared without one');
  }
  return subject.realm;
}

function noReport(realm: string): string {
  return `The codemod has no report on ${realm}`;
}

// The `realm_codemods` rows whose notices are out, read as `c`. A realm whose
// last dry run skipped it has no report.
async function releasedCodemods(
  dbAdapter: DBAdapter,
  where: Expression,
): Promise<
  (ReleasedCodemod & {
    realm: string;
    dismissals: Record<string, CodemodNoticeReason>;
  })[]
> {
  let rows = (await query(dbAdapter, [
    `SELECT c.realm_url, c.report, c.applied, c.dry_run_at,
            c.notice_released_at, c.notice_dismissals
       FROM (SELECT * FROM realm_codemods
              WHERE notice_released_at IS NOT NULL AND report IS NOT NULL) c`,
    ...where,
  ])) as unknown as {
    realm_url: string;
    report: RealmReport;
    applied: AppliedCodemod[];
    dry_run_at: string;
    notice_released_at: string;
    notice_dismissals: Record<string, CodemodNoticeReason>;
  }[];
  return rows.map((row) => ({
    realm: row.realm_url,
    report: row.report,
    applied: row.applied,
    dryRunAt: Number(row.dry_run_at),
    releasedAt: Number(row.notice_released_at),
    dismissals: row.notice_dismissals,
  }));
}
