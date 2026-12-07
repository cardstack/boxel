// An automation approval matches on the automation's capability and its
// caps (ADR 039): the capability is the payer, the declared operations, the
// script hash, the params and the webhook path of each webhook trigger, and
// every cap is a ceiling a later version may stay at or under. The schedule
// (each trigger's label, timing and run count) isn't part of it.
//
// `automation_key_approvals` gains `capability_key`, the SHA-256 of the
// capability, and `caps`, the caps the key's owner approved, keyed by cap
// name. `automation_runs` gains the same pair for the version a run's attempt
// read (`version_capability_key`, `version_caps`). A row with no capability
// key is compared on `version_key` and `call_api_calls`, which every version
// written still fills, so code that reads only those columns runs unchanged.
//
// Each approval already recorded gets its capability key, computed from its
// recorded `version` exactly as `capabilityKeyOf` in
// `runtime-common/automation-key-approval.ts` computes it, and its caps: its
// automation's caps snapshot (the caps its payer last agreed to), with the
// approved `callApiCalls` cap. A run already recorded keeps comparing on its
// `version_key`.
//
// The tables are server-only, and excluded from the SQLite schema dump.

const { createHash } = require('crypto');

const CAP_NAMES = [
  'callApiCalls',
  'responseBytes',
  'resolveCalls',
  'aiCredits',
  'writes',
  'seconds',
  'dailyCredits',
  'monthlyCredits',
];

function sortedParams(params) {
  return Object.fromEntries(
    Object.entries(params ?? {}).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    ),
  );
}

function capabilityKeyOf(version) {
  let webhookPaths = [
    ...new Set(
      (version.triggers ?? [])
        .map(({ webhookPath }) => webhookPath)
        .filter((path) => typeof path === 'string'),
    ),
  ].sort();
  return createHash('sha256')
    .update(
      JSON.stringify([
        version.payer,
        version.operations,
        version.scriptHash,
        webhookPaths,
        sortedParams(version.params),
      ]),
    )
    .digest('hex');
}

exports.up = async (pgm) => {
  await pgm.db.query(`
    ALTER TABLE automation_key_approvals
      ADD COLUMN IF NOT EXISTS capability_key text,
      ADD COLUMN IF NOT EXISTS caps jsonb
  `);
  await pgm.db.query(`
    ALTER TABLE automation_runs
      ADD COLUMN IF NOT EXISTS version_capability_key text,
      ADD COLUMN IF NOT EXISTS version_caps jsonb
  `);
  let { rows } = await pgm.db.query(`
    SELECT a.automation_id, a.binding_id, a.version, a.call_api_calls,
           au.caps_snapshot
      FROM automation_key_approvals a
      JOIN automations au ON au.automation_id = a.automation_id
     WHERE a.capability_key IS NULL
  `);
  for (let row of rows) {
    let version =
      typeof row.version === 'string' ? JSON.parse(row.version) : row.version;
    let snapshot =
      typeof row.caps_snapshot === 'string'
        ? JSON.parse(row.caps_snapshot)
        : (row.caps_snapshot ?? {});
    let caps = {};
    for (let name of CAP_NAMES) {
      if (name in snapshot) {
        caps[name] = snapshot[name];
      }
    }
    caps.callApiCalls = Number(row.call_api_calls);
    await pgm.db.query(
      `UPDATE automation_key_approvals
          SET capability_key = $1, caps = $2::jsonb
        WHERE automation_id = $3 AND binding_id = $4`,
      [
        capabilityKeyOf(version),
        JSON.stringify(caps),
        row.automation_id,
        row.binding_id,
      ],
    );
  }
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE automation_key_approvals
      DROP COLUMN IF EXISTS capability_key,
      DROP COLUMN IF EXISTS caps
  `);
  pgm.sql(`
    ALTER TABLE automation_runs
      DROP COLUMN IF EXISTS version_capability_key,
      DROP COLUMN IF EXISTS version_caps
  `);
};
