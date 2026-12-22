// The file system traffic automations' runs cause, and the units it is
// charged in.
//
// One `automation_file_traffic_days` row per switched-on automation and UTC
// day: the bytes the file system metered, read and written, for the
// operations its runs caused, as the realm servers counted them. Each server
// adds what it counted every few seconds. The daily storage charge prices the
// bytes of the days it covers. `credits` is what they cost at the prices of
// the servers that counted them, which the automation's credit caps count
// from the moment the traffic happens, a day before the charge. `realm` is the
// automation's realm's canonical identifier, so a deleted realm's rows are
// deleted with it. The table is server-only, and excluded from the SQLite
// schema dump.
//
// The usage unit check is added NOT VALID, so this migration takes the table's
// lock only briefly; the next migration validates it without blocking writes.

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
      realm text NOT NULL,
      read_bytes bigint NOT NULL,
      written_bytes bigint NOT NULL,
      credits numeric NOT NULL,
      PRIMARY KEY (automation_id, day)
    )
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS automation_file_traffic_days_realm_idx
      ON automation_file_traffic_days (realm)
  `);
  pgm.sql(
    unitCheck(
      'credit_charge_usage',
      [...UNITS, ...TRAFFIC_UNITS, ...AI_UNITS],
      'NOT VALID',
    ),
  );
  pgm.sql(unitCheck('pricing_version_rates', [...UNITS, ...TRAFFIC_UNITS]));
};

exports.down = (pgm) => {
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
