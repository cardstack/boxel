// The daily file traffic charge (ADR 072): each person pays for the file
// system traffic of the automation runs they are charged for, at the rates
// for data read and written. The realm servers count the traffic as it
// happens (`automation_file_traffic_days`, one row per automation, UTC day
// and payer), so what someone owes doesn't change when the automation is
// turned off or someone else becomes its payer.
//
// A charge covers one automation's traffic for one payer on every day since
// their last charge for it, and is written only once those days cost at least
// a whole credit. It is named by its last day, so a retried job writes nothing
// twice. A charge their balance can't draw on at all isn't written, and the
// next day's covers its days.

import type { DBAdapter } from './db.ts';
import { param, query, type Expression, type Querier } from './expression.ts';
import {
  BYTES_PER_GB,
  type MeteredChargeResult,
  type MeteredCharges,
} from './metered-charges.ts';
import type {
  RealmIdentifier,
  RealmResourceIdentifier,
} from './realm-identifiers.ts';

// The traffic rows `t` no charge has covered yet. The literal kind matches the
// partial index `credits_ledger_file_traffic_once_idx`.
const UNCHARGED_TRAFFIC = `automation_file_traffic_days t
  LEFT JOIN users u ON u.matrix_user_id = t.payer
  LEFT JOIN LATERAL (
    SELECT MAX(l.charge_day) AS day FROM credits_ledger l
    WHERE l.charge_kind = 'file_traffic'
      AND l.automation_id = t.automation_id AND l.user_id = u.id
  ) charged ON true
  WHERE (charged.day IS NULL OR t.day > charged.day)`;

export interface FileTrafficCharge {
  automationId: RealmResourceIdentifier;
  payer: string;
  // `under-a-credit`: the days cost less than a credit so far, and a later
  // charge covers them.
  outcome: MeteredChargeResult | 'under-a-credit';
  readGb: number;
  writtenGb: number;
}

// Charges everyone's uncharged file traffic through `day`, a UTC YYYY-MM-DD
// date that has ended. One charge's failure doesn't stop the others; it is
// reported in `failed`, and the next day's charge covers its days.
export async function chargeFileTraffic(
  dbAdapter: DBAdapter,
  meteredCharges: MeteredCharges,
  day: string,
): Promise<{
  charges: FileTrafficCharge[];
  failed: {
    automationId: RealmResourceIdentifier;
    payer: string;
    error: unknown;
  }[];
}> {
  let owed = (await query(dbAdapter, [
    `SELECT t.automation_id, t.payer, MAX(t.realm) AS realm,
       SUM(t.read_bytes) AS read_bytes, SUM(t.written_bytes) AS written_bytes
     FROM ${UNCHARGED_TRAFFIC} AND t.day <=`,
    param(day),
    '::date GROUP BY t.automation_id, t.payer ORDER BY t.automation_id, t.payer',
  ])) as unknown as {
    automation_id: RealmResourceIdentifier;
    payer: string;
    realm: RealmIdentifier;
    read_bytes: string;
    written_bytes: string;
  }[];
  let charges: FileTrafficCharge[] = [];
  let failed: {
    automationId: RealmResourceIdentifier;
    payer: string;
    error: unknown;
  }[] = [];
  for (let row of owed) {
    let { automation_id: automationId, payer, realm } = row;
    let readGb = Number(row.read_bytes) / BYTES_PER_GB;
    let writtenGb = Number(row.written_bytes) / BYTES_PER_GB;
    let usage = { file_read_gb: readGb, file_written_gb: writtenGb };
    try {
      let exactCredits = meteredCharges.exactCredits(usage);
      let outcome: FileTrafficCharge['outcome'];
      if (exactCredits === undefined) {
        outcome = 'no-prices';
      } else if (exactCredits < 1) {
        outcome = 'under-a-credit';
      } else {
        outcome = await meteredCharges.charge({
          payer,
          charge: { kind: 'file_traffic', realm, automationId, day },
          usage,
        });
      }
      charges.push({ automationId, payer, outcome, readGb, writtenGb });
    } catch (error: unknown) {
      failed.push({ automationId, payer, error });
    }
  }
  return { charges, failed };
}

// What `payer`'s uncharged file traffic costs, which is held against their
// balance until it is charged, so they can't spend the credits it will draw.
export async function creditsHeldByUnchargedFileTraffic(
  querier: Querier,
  payer: string,
): Promise<number> {
  let [row] = await querier([
    `SELECT COALESCE(SUM(t.credits), 0) AS held FROM ${UNCHARGED_TRAFFIC} AND t.payer =`,
    param(payer),
  ] as Expression);
  return Number(row?.held ?? 0);
}
