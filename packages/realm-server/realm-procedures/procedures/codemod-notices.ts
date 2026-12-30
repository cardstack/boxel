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
  fetchEffectiveRealmPermissions,
  isBotAccount,
  param,
  query,
  type DBAdapter,
  type Expression,
} from '@cardstack/runtime-common';
import {
  codemodNotice,
  codemodReport,
  realmsNamedIn,
  type AppliedCodemod,
  type CodemodNotice,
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
import { noticePeriodMs } from './codemod.ts';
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

// The call's target names the realm. The report was made with what the realm's
// owner can read, so what it says of other realms is cut to what the caller can.
export const readCodemodReport: ServerProcedure<
  Record<string, never>,
  RealmCodemodReport,
  'user',
  Pick<RealmServerDeps, 'dbAdapter' | 'matrixServerName' | 'virtualNetwork'>
> = defineProcedure(
  readCodemodReportDescriptor,
  async (
    _input,
    { requester, subject },
    { dbAdapter, matrixServerName, virtualNetwork },
  ) => {
    let realm = realmOf(subject);
    let [released] = await releasedCodemods(dbAdapter, [
      'WHERE c.realm_url =',
      param(realm),
    ]);
    if (!released) {
      return notFound(requester, noReport(realm));
    }
    let readable = new Set<string>();
    for (let named of realmsNamedIn(released.report)) {
      let actions = await fetchEffectiveRealmPermissions(
        dbAdapter,
        virtualNetwork.toURL(named),
        requester.bearer,
        matrixServerName,
      );
      if (actions.includes('read')) {
        readable.add(named);
      }
    }
    return {
      realm,
      report: codemodReport(
        released,
        (named) => readable.has(named),
        noticePeriodMs(),
      ),
    };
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
      return notice && dismissals[caller] !== notice.version
        ? [{ realm, ...notice }]
        : [];
    });
  },
);

export interface DismissCodemodNoticeInput {
  // The `version` of the notice the caller saw.
  version: string;
}

export const dismissCodemodNoticeDescriptor: ServerDescriptor<'user'> = {
  name: 'dismissCodemodNotice',
  level: 'write',
  target: 'realm',
  posture: ADMINISTRATORS,
};

// Changes nothing when another notice has replaced the one the caller saw: they
// haven't seen the new one, or have dismissed it already.
export const dismissCodemodNotice: ServerProcedure<
  DismissCodemodNoticeInput,
  { realm: string },
  'user',
  Pick<RealmServerDeps, 'dbAdapter'>
> = defineProcedure(
  dismissCodemodNoticeDescriptor,
  async ({ version }, { requester, subject }, { dbAdapter }) => {
    let realm = realmOf(subject);
    let [released] = await releasedCodemods(dbAdapter, [
      'WHERE c.realm_url =',
      param(realm),
    ]);
    if (!released) {
      return notFound(requester, noReport(realm));
    }
    if (codemodNotice(released)?.version === version) {
      await query(dbAdapter, [
        `UPDATE realm_codemods
            SET notice_dismissals = notice_dismissals || jsonb_build_object(`,
        param(requester.bearer),
        '::text,',
        param(version),
        '::text) WHERE realm_url =',
        param(realm),
      ]);
    }
    return { realm };
  },
);

// One realm, or every realm with something to tell its administrators.
export type ReleaseCodemodNoticesInput = { realmURL: string } | { all: true };

export interface CodemodNoticesReleased {
  // How many realms this call released a notice of.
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

// How many realms' reports a release holds in memory at once.
const RELEASE_BATCH = 50;

// Lets the administrators of each realm see its report, and records when. A
// realm that will be converted also has when its administrators were told so,
// which its notice period counts from. One whose report went out before there
// was anything to convert gets that from a later release.
//
// Each time is recorded only while there is a notice for them to see, and a
// release never changes one that is there. A dry run that finds nothing to
// convert ends the notice period, and the next release after one that does
// starts another. A realm is left out when it is archived, when its report has
// nothing to tell them, and when the report lacks `stopsWorking`, which one from
// before the codemod looked for that does. A published copy has none of its own:
// its files come from the realm it was published from.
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
    let now = Date.now();
    let answer: CodemodNoticesReleased = { released: 0, alreadyReleased: 0 };
    let after = '';
    for (;;) {
      let rows = (await query(dbAdapter, [
        `SELECT c.realm_url, c.report, c.applied, c.dry_run_at,
                c.report_released_at, c.notice_released_at
           FROM realm_codemods c JOIN realm_registry r ON r.url = c.realm_url
           LEFT JOIN realm_metadata m ON m.url = c.realm_url
          WHERE r.kind = 'source' AND m.archived_at IS NULL
            AND c.report->'stopsWorking' IS NOT NULL AND c.realm_url >`,
        param(after),
        ...(named === undefined ? [] : ['AND c.realm_url =', param(named)]),
        `ORDER BY c.realm_url LIMIT ${RELEASE_BATCH}`,
      ])) as unknown as CodemodRow[];
      for (let row of rows) {
        after = row.realm_url;
        let notice = codemodNotice({
          report: row.report,
          applied: row.applied,
          reportReleasedAt: now,
          noticeReleasedAt: now,
        });
        if (!notice) {
          continue;
        }
        let startsPeriod = notice.reason === 'about-to-be-converted';
        if (
          startsPeriod
            ? row.notice_released_at !== null
            : row.report_released_at !== null
        ) {
          answer.alreadyReleased++;
          continue;
        }
        // A dry run that ends meanwhile can leave another notice, or none. The
        // next release sees to it.
        let updated = await query(dbAdapter, [
          `UPDATE realm_codemods
              SET report_released_at = COALESCE(report_released_at,`,
          param(now),
          '::bigint)',
          ...(startsPeriod
            ? [', notice_released_at =', param(now), '::bigint']
            : []),
          'WHERE realm_url =',
          param(row.realm_url),
          'AND dry_run_at =',
          param(row.dry_run_at),
          '::bigint RETURNING realm_url',
        ]);
        answer.released += updated.length;
      }
      if (rows.length < RELEASE_BATCH) {
        break;
      }
    }
    if (named !== undefined && answer.released + answer.alreadyReleased === 0) {
      return conflict(
        requester,
        `${named} has no notice to release: it needs a dry run by this version of the codemod that found something to tell its administrators, and it can't be archived or a published copy`,
      );
    }
    return answer;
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

interface CodemodRow {
  realm_url: string;
  report: RealmReport;
  applied: AppliedCodemod[];
  dry_run_at: string;
  report_released_at: string | null;
  notice_released_at: string | null;
}

// The `realm_codemods` rows whose reports are out, read as `c`. A realm whose
// last dry run skipped it has no report.
async function releasedCodemods(
  dbAdapter: DBAdapter,
  where: Expression,
): Promise<
  (ReleasedCodemod & {
    realm: string;
    // The version of the notice each person dismissed last.
    dismissals: Record<string, string>;
  })[]
> {
  let rows = (await query(dbAdapter, [
    `SELECT c.realm_url, c.report, c.applied, c.reverted, c.dry_run_at,
            c.report_released_at, c.notice_released_at, c.notice_dismissals
       FROM (SELECT * FROM realm_codemods
              WHERE report_released_at IS NOT NULL AND report IS NOT NULL) c`,
    ...where,
  ])) as unknown as (CodemodRow & {
    reverted: string[];
    notice_dismissals: Record<string, string>;
  })[];
  return rows.map((row) => ({
    realm: row.realm_url,
    report: row.report,
    applied: row.applied,
    reverted: row.reverted,
    dryRunAt: Number(row.dry_run_at),
    reportReleasedAt: Number(row.report_released_at),
    noticeReleasedAt:
      row.notice_released_at === null ? null : Number(row.notice_released_at),
    dismissals: row.notice_dismissals,
  }));
}
