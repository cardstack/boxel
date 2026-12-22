// What an automation was charged over a span of time, across every charge
// kind that names the automation. The credit caps an automation's runs are
// admitted under count it (the realm server's spending check), and the
// realm's automation list shows it as the automation's spend this month, so
// the figure a direct writer reads is the one the monthly cap compares.

import { MANUAL_RUN_TRIGGER } from './automation-declaration.ts';
import type { RealmIdentifier } from './realm-identifiers.ts';
import {
  addExplicitParens,
  param,
  separatedByCommas,
  type Expression,
  type Querier,
} from './expression.ts';

// How long before a charge the usage it pays for can have started. A run's
// own charges land within its time limit and its index pass of its end, and
// a day's storage is charged after the day ends. Two days covers both, so
// those charges since a day or month began come from runs created, and
// storage days that began, at most this long before it. A batch's charge has
// no such bound (the settle job bills it once OpenRouter reports its cost,
// which can wait on the platform's OpenRouter balance, or on the batch's
// results being deleted 30 days after submit), so batched AI is counted by
// when the batch was billed, not by when its run was created.
const CHARGE_LAG_SECONDS = 2 * 24 * 60 * 60;

// The part of a storage charge `l` that paid for file traffic: the traffic's
// share of what the charge's usage costs at the charge's pricing version, or
// none when either wasn't recorded.
//
// Traffic can cost most of an automation's day, and its charge is written the
// day after, so it counts on the day it happened, from what the realm servers
// counted (`automation_file_traffic_days`). The storage charge that later pays
// for it counts without it, or a day of heavy traffic would use up the next
// day's cap as well.
const STORAGE_TRAFFIC_SHARE = `LEFT JOIN LATERAL (
  SELECT COALESCE(
    SUM(u.quantity * p.usd_per_unit)
      FILTER (WHERE u.unit IN ('file_read_gb', 'file_written_gb'))
    / NULLIF(SUM(u.quantity * p.usd_per_unit), 0), 0) AS share
  FROM credit_charge_usage u JOIN pricing_version_rates p
    ON p.pricing_version = l.pricing_version AND p.unit = u.unit
  WHERE u.charge_id = l.charge_id
) traffic ON true`;
const STORAGE_WITHOUT_TRAFFIC =
  'COALESCE(-SUM(l.credit_amount * (1 - traffic.share)), 0)';

// The UTC day `since` (unix seconds) falls in.
function utcDate(since: number): Expression {
  return ['(to_timestamp(', param(since), ") AT TIME ZONE 'UTC')::date"];
}

// What the automation was charged since `since` (unix seconds), across every
// charge kind that names it: everything its runs were charged, leaving out
// Previews and Run nows, plus its batches, its storage, and what the file
// traffic of every run, charged so far or not, costs from the UTC day `since`
// falls in.
export async function automationCreditsSince(
  querier: Querier,
  automationId: string,
  since: number,
): Promise<number> {
  return (
    (await automationCreditsSinceFor(querier, [automationId], since)).get(
      automationId,
    ) ?? 0
  );
}

// `automationCreditsSince` for each of `automationIds` at once, keyed by
// automation id; an automation charged nothing is absent. It reads only the
// automations' recent runs, the batches settled since `since`, and recent
// storage days, each through an index (the runs' `(automation_id,
// created_at)` index then the ledger's `run_id` index; the batches'
// `(automation_id, settled_at)` index then the ledger's charge-once index;
// and the charge-once index for storage), so it grows with neither the
// automations' history nor the ledger.
//
// A batch's charge is written before the batch is recorded as settled, so a
// charge whose batch the settle job hasn't yet recorded as settled is left
// out here. The spending check holds that batch as unsettled
// (`creditsHeldByUnsettledAIBatches`) until it is, so a cap still counts it.
export async function automationCreditsSinceFor(
  querier: Querier,
  automationIds: string[],
  since: number,
): Promise<Map<string, number>> {
  let spent = new Map<string, number>();
  if (automationIds.length === 0) {
    return spent;
  }
  let ids = addExplicitParens(
    separatedByCommas(automationIds.map((id) => [param(id)])),
  ) as Expression;
  let earliest = since - CHARGE_LAG_SECONDS;
  let runs = (await querier([
    'SELECT r.automation_id, COALESCE(-SUM(l.credit_amount), 0) AS spent',
    'FROM automation_runs r JOIN credits_ledger l ON l.run_id = r.id',
    'WHERE r.automation_id IN',
    ...ids,
    'AND r.created_at >= to_timestamp(',
    param(earliest),
    ') AND r.trigger <>',
    param(MANUAL_RUN_TRIGGER),
    'AND l.created_at >=',
    param(since),
    "AND l.charge_kind IS DISTINCT FROM 'batched_ai'",
    'GROUP BY r.automation_id',
  ] as Expression)) as { automation_id: string; spent: unknown }[];
  // A batch's charge names its run and its batch, and is written once per
  // credit bucket, so it is read by the charge-once index's leading columns.
  // Run nows' batches are left out, as their runs are above.
  let batches = (await querier([
    'SELECT b.automation_id, COALESCE(-SUM(l.credit_amount), 0) AS spent FROM ai_batches b',
    "JOIN credits_ledger l ON l.charge_kind = 'batched_ai' AND l.run_id = b.run_id AND l.batch_id = b.batch_id",
    'LEFT JOIN automation_runs r ON r.id = b.run_id',
    'WHERE b.automation_id IN',
    ...ids,
    'AND b.settled_at >= to_timestamp(',
    param(since),
    ') AND l.created_at >=',
    param(since),
    'AND r.trigger IS DISTINCT FROM',
    param(MANUAL_RUN_TRIGGER),
    'GROUP BY b.automation_id',
  ] as Expression)) as { automation_id: string; spent: unknown }[];
  // The literal kind and the null references match the charge-once index's
  // partial predicate and leading columns, so the planner can use it.
  let storage = (await querier([
    `SELECT l.automation_id, ${STORAGE_WITHOUT_TRAFFIC} AS spent FROM credits_ledger l`,
    STORAGE_TRAFFIC_SHARE,
    "WHERE l.charge_kind = 'storage' AND l.run_id IS NULL AND l.batch_id IS NULL",
    'AND l.automation_id IN',
    ...ids,
    'AND l.charge_day >= to_timestamp(',
    param(earliest),
    ')::date AND l.created_at >=',
    param(since),
    'GROUP BY l.automation_id',
  ] as Expression)) as { automation_id: string; spent: unknown }[];
  let traffic = (await querier([
    'SELECT automation_id, SUM(credits) AS spent FROM automation_file_traffic_days',
    'WHERE automation_id IN',
    ...ids,
    'AND day >=',
    ...utcDate(since),
    'GROUP BY automation_id',
  ] as Expression)) as { automation_id: string; spent: unknown }[];
  for (let row of [...runs, ...batches, ...storage, ...traffic]) {
    spent.set(
      row.automation_id,
      (spent.get(row.automation_id) ?? 0) + Number(row.spent ?? 0),
    );
  }
  return spent;
}

// A credit figure in a message a person reads, with its unit: whole credits
// with thousands separators ("3,828 credits"), as the Automation card shows
// credits. Charges and holds carry fractions of a credit; `roundUp` states a
// most-it-could-cost figure without understating it.
// The figure with its unit as a limit is named: "3,000 Boxel credits".
export function boxelCreditsText(credits: number): string {
  return creditsText(credits).replace(/credits?$/, 'Boxel $&');
}

export function creditsText(
  credits: number,
  { roundUp = false }: { roundUp?: boolean } = {},
): string {
  // The epsilon keeps a float sum such as 2.0000000000000004 from rounding
  // up to the next credit.
  // `|| 0` turns -0 (from a total of 0 rounded up, or a slightly negative
  // one rounded) into 0.
  let whole = (roundUp ? Math.ceil(credits - 1e-9) : Math.round(credits)) || 0;
  return `${whole.toLocaleString('en-US')} ${whole === 1 ? 'credit' : 'credits'}`;
}

// Unix seconds: the start of the UTC day `now` (unix seconds) falls in, the
// day a daily credit cap counts.
export function utcDayStart(now: number): number {
  let date = new Date(now * 1000);
  return (
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) /
    1000
  );
}

// Unix seconds: the start of the UTC month `now` (unix seconds) falls in, the
// month a monthly credit cap counts.
export function utcMonthStart(now: number): number {
  let date = new Date(now * 1000);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000;
}

// The kinds an automation's cost is split into for a reader: its AI requests
// (batched or not), its runs' prerender-tab time, the data its runs' outside
// calls downloaded, the indexing its runs' saved files caused, its storage,
// and the file system traffic its runs caused, which the ledger charges with
// its storage. A charge of a kind the ledger gains later reads as `other`.
export const AUTOMATION_COST_KINDS = [
  'ai',
  'runTime',
  'outsideCalls',
  'indexing',
  'storage',
  'fileTraffic',
] as const;
export type AutomationCostKind =
  | (typeof AUTOMATION_COST_KINDS)[number]
  | 'other';

// What an automation was charged on one UTC day, the day a daily credit cap
// counts: `credits` by kind, and how many runs were created that day and
// started. Which runs depends on the reader: `automationCreditsByDay` counts
// the automation's own runs (not Previews or Run nows), and
// `automationByHandCreditsByDay` counts its Previews and Run nows.
export interface AutomationDayCredits {
  credits: Partial<Record<AutomationCostKind, number>>;
  runs: number;
}

// What the automation was charged on each UTC day since `since` (unix
// seconds, the start of a UTC day), keyed by the day as `YYYY-MM-DD`. A day
// with no charge and no run is absent. Each charge counts on the day the
// ledger wrote it, except file traffic, which counts on the day it happened,
// charged so far or not, and the charges counted are exactly the ones
// `automationCreditsSince` counts, so a day's credits summed over its kinds
// is what that function answers for the span of the day.
//
// A run's charge prices two units: its prerender-tab seconds and the data
// its outside calls downloaded. The charge is split between `runTime` and
// `outsideCalls` in the proportion the two units cost at the charge's
// pricing version. A charge whose pricing version or usage wasn't recorded
// counts as `runTime` whole.
export async function automationCreditsByDay(
  querier: Querier,
  automationId: string,
  since: number,
): Promise<Map<string, AutomationDayCredits>> {
  return await creditsByDay(querier, automationId, since, { counted: true });
}

// What the automation's Previews and Run nows in `realm` were charged on each
// UTC day since `since`, keyed and split by kind as `automationCreditsByDay`
// keys and splits the charges the caps count, with `runs` counting the
// Previews and Run nows created that day that started. Boxel charges a
// Preview or a Run now to whoever clicked, so no cap counts these charges
// and `automationCreditsByDay` leaves them out. A charge counts on the day
// the ledger wrote it, so a Run now's batched AI, billed once the provider
// reports the batch's cost, can land on a later day than its run.
//
// `realm` is the realm the runs were made in: an automation id under one
// realm's URL can belong to another realm mounted beneath it, and each run
// records the realm its clicker directly writes.
export async function automationByHandCreditsByDay(
  querier: Querier,
  automationId: string,
  realm: RealmIdentifier,
  since: number,
): Promise<Map<string, AutomationDayCredits>> {
  return await creditsByDay(querier, automationId, since, {
    counted: false,
    realm,
  });
}

// The charges the caps count (`counted`), or the Previews' and Run nows' in
// one realm.
type CreditsScope =
  | { counted: true }
  | { counted: false; realm: RealmIdentifier };

async function creditsByDay(
  querier: Querier,
  automationId: string,
  since: number,
  scope: CreditsScope,
): Promise<Map<string, AutomationDayCredits>> {
  // Which of the automation's runs the scope reads, as a condition on the
  // run `r`. A batch's run is joined with a LEFT JOIN, so the counted scope
  // keeps a batch whose run row is gone.
  let runsInScope = (): Expression =>
    scope.counted
      ? ([
          'r.trigger IS DISTINCT FROM',
          param(MANUAL_RUN_TRIGGER),
        ] as Expression)
      : ([
          'r.trigger =',
          param(MANUAL_RUN_TRIGGER),
          'AND r.realm =',
          param(scope.realm),
        ] as Expression);
  let earliest = since - CHARGE_LAG_SECONDS;
  let day = (column: string) =>
    `to_char(to_timestamp(${column}) AT TIME ZONE 'UTC', 'YYYY-MM-DD')`;
  let runs = (await querier([
    `SELECT ${day('l.created_at')} AS day, l.charge_kind AS kind,`,
    'COALESCE(-SUM(l.credit_amount), 0) AS credits,',
    'COALESCE(-SUM(l.credit_amount * COALESCE(s.outside_share, 0)), 0) AS outside',
    'FROM automation_runs r JOIN credits_ledger l ON l.run_id = r.id',
    'LEFT JOIN LATERAL (',
    "SELECT SUM(u.quantity * p.usd_per_unit) FILTER (WHERE u.unit = 'downloaded_gb')",
    '/ NULLIF(SUM(u.quantity * p.usd_per_unit), 0) AS outside_share',
    'FROM credit_charge_usage u JOIN pricing_version_rates p',
    'ON p.pricing_version = l.pricing_version AND p.unit = u.unit',
    "WHERE l.charge_kind = 'run' AND u.charge_id = l.charge_id",
    ') s ON true',
    'WHERE r.automation_id =',
    param(automationId),
    'AND r.created_at >= to_timestamp(',
    param(earliest),
    ') AND',
    ...runsInScope(),
    'AND l.created_at >=',
    param(since),
    "AND l.charge_kind IS DISTINCT FROM 'batched_ai'",
    'GROUP BY 1, 2',
  ] as Expression)) as {
    day: string;
    kind: string | null;
    credits: unknown;
    outside: unknown;
  }[];
  let batches = (await querier([
    `SELECT ${day('l.created_at')} AS day,`,
    'COALESCE(-SUM(l.credit_amount), 0) AS credits FROM ai_batches b',
    "JOIN credits_ledger l ON l.charge_kind = 'batched_ai' AND l.run_id = b.run_id AND l.batch_id = b.batch_id",
    'LEFT JOIN automation_runs r ON r.id = b.run_id',
    'WHERE b.automation_id =',
    param(automationId),
    'AND b.settled_at >= to_timestamp(',
    param(since),
    ') AND l.created_at >=',
    param(since),
    'AND',
    ...runsInScope(),
    'GROUP BY 1',
  ] as Expression)) as { day: string; credits: unknown }[];
  // Storage and file traffic are the automation's own, charged to its payer,
  // so only the counted scope has any.
  let storage = !scope.counted
    ? []
    : ((await querier([
        `SELECT ${day('l.created_at')} AS day,`,
        `${STORAGE_WITHOUT_TRAFFIC} AS credits FROM credits_ledger l`,
        STORAGE_TRAFFIC_SHARE,
        "WHERE l.charge_kind = 'storage' AND l.run_id IS NULL AND l.batch_id IS NULL",
        'AND l.automation_id =',
        param(automationId),
        'AND l.charge_day >= to_timestamp(',
        param(earliest),
        ')::date AND l.created_at >=',
        param(since),
        'GROUP BY 1',
      ] as Expression)) as { day: string; credits: unknown }[]);
  let traffic = !scope.counted
    ? []
    : ((await querier([
        "SELECT to_char(day, 'YYYY-MM-DD') AS day, credits",
        'FROM automation_file_traffic_days WHERE automation_id =',
        param(automationId),
        'AND day >=',
        ...utcDate(since),
      ] as Expression)) as { day: string; credits: unknown }[]);
  let started = (await querier([
    "SELECT to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,",
    'COUNT(*) AS runs FROM automation_runs r',
    'WHERE r.automation_id =',
    param(automationId),
    'AND r.created_at >= to_timestamp(',
    param(since),
    ') AND',
    ...runsInScope(),
    'AND r.started_at IS NOT NULL',
    'GROUP BY 1',
  ] as Expression)) as { day: string; runs: unknown }[];

  let days = new Map<string, AutomationDayCredits>();
  let dayOf = (key: string) => {
    let entry = days.get(key);
    if (!entry) {
      entry = { credits: {}, runs: 0 };
      days.set(key, entry);
    }
    return entry;
  };
  let add = (key: string, kind: AutomationCostKind, credits: number) => {
    if (credits === 0) {
      return;
    }
    let entry = dayOf(key);
    entry.credits[kind] = (entry.credits[kind] ?? 0) + credits;
  };
  for (let row of runs) {
    let credits = Number(row.credits ?? 0);
    switch (row.kind) {
      case 'run': {
        let outside = Number(row.outside ?? 0);
        add(row.day, 'outsideCalls', outside);
        add(row.day, 'runTime', credits - outside);
        break;
      }
      case 'run_indexing':
        add(row.day, 'indexing', credits);
        break;
      case 'ai':
        add(row.day, 'ai', credits);
        break;
      default:
        add(row.day, 'other', credits);
    }
  }
  for (let row of batches) {
    add(row.day, 'ai', Number(row.credits ?? 0));
  }
  for (let row of storage) {
    add(row.day, 'storage', Number(row.credits ?? 0));
  }
  for (let row of traffic) {
    add(row.day, 'fileTraffic', Number(row.credits ?? 0));
  }
  for (let row of started) {
    dayOf(row.day).runs = Number(row.runs ?? 0);
  }
  return days;
}
