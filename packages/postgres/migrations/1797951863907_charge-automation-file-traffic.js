// The file system traffic automations' runs cause, the units it is charged in,
// and its kind of ledger charge.
//
// `automation_file_traffic_days` has one row per automation, UTC day, payer
// and `by_hand`: the bytes the file system metered, read and written, for the
// operations the runs caused, as the realm servers counted them. Each server
// adds what it counted every few seconds. `payer` is the person the runs act
// as, and `by_hand` says the runs were Previews and Run nows, which no credit
// cap counts. `credits` is what the bytes cost at the prices of the servers
// that counted them, which the caps and the payer's balance count from the
// moment the traffic happens, a day before the charge. `realm` is the
// automation's realm's canonical identifier. A row outlives its automation and
// its realm, as a ledger entry does, since its payer still owes it. The table
// is server-only, and excluded from the SQLite schema dump.
//
// A `file_traffic` charge names an automation and a day, as a `storage` one
// does. `credit_charge_costs` prices it as it does every metered kind.
//
// The checks on `credit_charge_usage` and `credits_ledger` are added NOT
// VALID, so this migration takes each table's lock only briefly; the next
// migration validates them without blocking writes.

const UNITS = [
  'prerender_tab_seconds',
  'worker_process_seconds',
  'downloaded_gb',
  'file_storage_gb_months',
  'database_storage_gb_months',
];
const AI_UNITS = [
  'ai_provider_usd',
  'ai_estimated_usd',
  'ai_input_tokens',
  'ai_output_tokens',
];
const TRAFFIC_UNITS = ['file_read_gb', 'file_written_gb'];
const KINDS = ['run', 'run_indexing', 'storage', 'ai', 'batched_ai'];

function unitCheck(table, units, notValid = '') {
  return `
    ALTER TABLE ${table}
      DROP CONSTRAINT IF EXISTS ${table}_unit_check,
      ADD CONSTRAINT ${table}_unit_check CHECK (
        unit IN (${units.map((unit) => `'${unit}'`).join(', ')})
      ) ${notValid}
  `;
}

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS automation_file_traffic_days (
      automation_id text NOT NULL,
      day date NOT NULL,
      payer text NOT NULL,
      by_hand boolean NOT NULL,
      realm text NOT NULL,
      read_bytes bigint NOT NULL,
      written_bytes bigint NOT NULL,
      credits numeric NOT NULL,
      PRIMARY KEY (automation_id, day, payer, by_hand)
    )
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS automation_file_traffic_days_payer_idx
      ON automation_file_traffic_days (payer)
  `);
  pgm.sql(
    unitCheck(
      'credit_charge_usage',
      [...UNITS, ...TRAFFIC_UNITS, ...AI_UNITS],
      'NOT VALID',
    ),
  );
  pgm.sql(unitCheck('pricing_version_rates', [...UNITS, ...TRAFFIC_UNITS]));
  pgm.sql(chargeReferenceCheck(['storage', 'file_traffic'], 'NOT VALID'));
  pgm.sql(creditChargeCostsView([...KINDS, 'file_traffic']));
};

exports.down = (pgm) => {
  pgm.sql(creditChargeCostsView(KINDS));
  pgm.sql(`DELETE FROM credits_ledger WHERE charge_kind = 'file_traffic'`);
  pgm.sql(chargeReferenceCheck(['storage']));
  for (let [table, units] of [
    ['credit_charge_usage', [...UNITS, ...AI_UNITS]],
    ['pricing_version_rates', UNITS],
  ]) {
    pgm.sql(
      `DELETE FROM ${table} WHERE unit IN ('file_read_gb', 'file_written_gb')`,
    );
    pgm.sql(unitCheck(table, units));
  }
  pgm.sql(`DROP TABLE IF EXISTS automation_file_traffic_days`);
};

// Holds each ledger kind to the reference it needs. `dailyKinds` name an
// automation and a day.
function chargeReferenceCheck(dailyKinds, notValid = '') {
  let run = `
            realm IS NOT NULL AND run_id IS NOT NULL
            AND batch_id IS NULL AND automation_id IS NULL
            AND charge_day IS NULL AND pricing_version IS NOT NULL`;
  let daily = `
            realm IS NOT NULL AND automation_id IS NOT NULL
            AND charge_day IS NOT NULL AND pricing_version IS NOT NULL
            AND run_id IS NULL AND batch_id IS NULL`;
  let none = `
            realm IS NULL AND run_id IS NULL AND batch_id IS NULL
            AND automation_id IS NULL AND charge_day IS NULL`;
  return `
    ALTER TABLE credits_ledger
      DROP CONSTRAINT IF EXISTS credits_ledger_charge_reference_check,
      ADD CONSTRAINT credits_ledger_charge_reference_check CHECK (
        charge_kind IS NULL OR CASE charge_kind
          WHEN 'run' THEN ${run}
          WHEN 'run_indexing' THEN ${run}
          ${dailyKinds.map((kind) => `WHEN '${kind}' THEN ${daily}`).join('\n          ')}
          WHEN 'batched_ai' THEN
            realm IS NOT NULL AND run_id IS NOT NULL AND batch_id IS NOT NULL
            AND automation_id IS NULL AND charge_day IS NULL
          WHEN 'ai' THEN
            batch_id IS NULL AND automation_id IS NULL AND charge_day IS NULL
          WHEN 'grant' THEN ${none}
          WHEN 'purchase' THEN ${none}
          WHEN 'expiry' THEN ${none}
          ELSE false
        END
      ) ${notValid}
  `;
}

// The `credit_charge_costs` view over the consumption charges of `kinds`.
function creditChargeCostsView(kinds) {
  return `
    CREATE OR REPLACE VIEW credit_charge_costs AS
    WITH kinded AS (
      SELECT
        l.*,
        COALESCE(l.charge_kind, CASE l.credit_type
          WHEN 'plan_allowance_used' THEN 'ai'
          WHEN 'extra_credit_used' THEN 'ai'
          WHEN 'daily_credit_used' THEN 'ai'
        END) AS read_charge_kind
      FROM credits_ledger l
    ),
    charges AS (
      SELECT
        COALESCE(charge_id, id) AS charge_id,
        read_charge_kind AS charge_kind,
        pricing_version,
        user_id,
        realm,
        created_at,
        -SUM(credit_amount) AS credits
      FROM kinded
      WHERE read_charge_kind IN (${kinds.map((kind) => `'${kind}'`).join(', ')})
      GROUP BY 1, 2, 3, 4, 5, 6
    ),
    costed AS (
      SELECT
        c.*,
        CASE
          WHEN c.charge_kind IN ('ai', 'batched_ai') THEN COALESCE(ai.usd, estimate.usd)
          WHEN v.version IS NULL OR metered.unpriced_units > 0 THEN NULL
          ELSE metered.usd
        END AS cost_usd,
        CASE
          WHEN c.charge_kind IN ('ai', 'batched_ai') THEN 1
          ELSE v.margin
        END AS margin,
        c.charge_kind IN ('ai', 'batched_ai')
          AND ai.usd IS NULL AND estimate.usd IS NOT NULL AS cost_estimated
      FROM charges c
      LEFT JOIN pricing_versions v ON v.version = c.pricing_version
      LEFT JOIN LATERAL (
        SELECT
          SUM(u.quantity * r.usd_per_unit) AS usd,
          COUNT(*) FILTER (WHERE r.unit IS NULL) AS unpriced_units
        FROM credit_charge_usage u
        LEFT JOIN pricing_version_rates r
          ON r.pricing_version = c.pricing_version AND r.unit = u.unit
        WHERE u.charge_id = c.charge_id
          AND u.unit NOT IN ('ai_provider_usd', 'ai_estimated_usd', 'ai_input_tokens', 'ai_output_tokens')
      ) metered ON true
      LEFT JOIN LATERAL (
        SELECT u.quantity AS usd
        FROM credit_charge_usage u
        WHERE u.charge_id = c.charge_id AND u.unit = 'ai_provider_usd'
      ) ai ON true
      LEFT JOIN LATERAL (
        SELECT u.quantity AS usd
        FROM credit_charge_usage u
        WHERE u.charge_id = c.charge_id AND u.unit = 'ai_estimated_usd'
      ) estimate ON true
    ),
    in_full AS (
      SELECT
        costed.*,
        -- What the charge draws when the balance covers it: a metered
        -- charge rounds its cost at the margin up to a whole credit, an AI
        -- charge rounds its cost to the nearest credit. The small tolerance
        -- keeps a cost the charging process computed as a whole number from
        -- rounding up here.
        CASE
          WHEN cost_usd IS NULL THEN NULL
          WHEN charge_kind IN ('ai', 'batched_ai') THEN ROUND(cost_usd * 1000)
          ELSE CEIL(cost_usd * margin * 1000 - 0.000001)
        END AS full_credits
      FROM costed
    )
    SELECT
      charge_id,
      charge_kind,
      pricing_version,
      user_id,
      realm,
      created_at,
      credits,
      cost_usd,
      margin,
      full_credits,
      GREATEST(full_credits - credits, 0) AS unpaid_credits,
      cost_estimated
    FROM in_full
  `;
}
