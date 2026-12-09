// Every automation approval carries a capability key and caps, which is all
// an approval is matched on (ADR 039 §1): an approval with no capability key
// matches no version.
//
// Each approval with no capability key gets one, computed from its recorded
// `version` exactly as `capabilityKeyOf` in
// `runtime-common/automation-key-approval.ts` computes it, and caps, each
// taken from the first of these that names it:
//
// - the approved `call_api_calls`, for `callApiCalls`;
// - its automation's caps snapshot (the caps its payer last agreed to);
// - the held caps of the automation's latest admitted run, which are the
//   card's caps, lowered to the snapshot where it names them: its per-run
//   caps at the top level, and the credit caps its script was told under
//   `scriptCreditCaps`;
// - the platform's default: the longest run the platform allows for
//   `seconds`, and no limit for `dailyCredits` and `monthlyCredits`, which is
//   what a card that leaves either unset asks for.
//
// An approval left with a cap none of those names keeps no capability: a
// ceiling it never recorded would otherwise read as no limit. Its
// automation's next run is refused `key-approval-ended` and the automation
// waits for key approval; its key's owner is asked once a realm server
// checks the automation.
//
// Both triggers that clear a capability its row's version doesn't describe
// are dropped first. The approvals trigger clears an approval's
// capability on any write of a `version` with no `caps`, which every
// approval this backfills has, so it would undo the backfill. The runs
// trigger clears a run's capability when its `version_key` is cleared, and
// every write that sets or clears a run's `version_key` writes its
// capability columns too.
//
// The tables are server-only, and excluded from the SQLite schema dump.

const {
  capabilityKeyOf,
} = require('./1796652020017_add-automation-key-approval-capability.js');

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

// `MAX_RUN_SECONDS` in `runtime-common/automation-declaration.ts`.
const PLATFORM_DEFAULT_CAPS = {
  seconds: 20 * 60,
  dailyCredits: null,
  monthlyCredits: null,
};

function jsonValue(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function jsonObject(value) {
  let parsed = jsonValue(value);
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed
    : {};
}

exports.up = async (pgm) => {
  await pgm.db.query(`
    DROP TRIGGER IF EXISTS automation_key_approvals_capability_follows_version
      ON automation_key_approvals;
    DROP FUNCTION IF EXISTS automation_key_approvals_capability_follows_version();
    DROP TRIGGER IF EXISTS automation_runs_capability_follows_version
      ON automation_runs;
    DROP FUNCTION IF EXISTS automation_runs_capability_follows_version();
  `);
  let { rows } = await pgm.db.query(`
    SELECT a.automation_id, a.binding_id, a.version, a.call_api_calls,
           au.caps_snapshot,
           (SELECT r.held_caps FROM automation_runs r
             WHERE r.automation_id = a.automation_id
               AND r.held_caps IS NOT NULL
             ORDER BY r.created_at DESC
             LIMIT 1) AS held_caps
      FROM automation_key_approvals a
      LEFT JOIN automations au ON au.automation_id = a.automation_id
     WHERE a.capability_key IS NULL
  `);
  for (let row of rows) {
    let snapshot = jsonObject(row.caps_snapshot);
    let heldCaps = jsonObject(row.held_caps);
    let held = { ...heldCaps, ...jsonObject(heldCaps.scriptCreditCaps) };
    let caps = {};
    for (let name of CAP_NAMES) {
      if (name === 'callApiCalls' && row.call_api_calls != null) {
        caps[name] = Number(row.call_api_calls);
      } else if (name in snapshot) {
        caps[name] = snapshot[name];
      } else if (name in held) {
        caps[name] = held[name];
      } else if (name in PLATFORM_DEFAULT_CAPS) {
        caps[name] = PLATFORM_DEFAULT_CAPS[name];
      }
    }
    if (CAP_NAMES.some((name) => !(name in caps))) {
      continue;
    }
    await pgm.db.query(
      `UPDATE automation_key_approvals
          SET capability_key = $1, caps = $2::jsonb
        WHERE automation_id = $3 AND binding_id = $4
          AND capability_key IS NULL`,
      [
        capabilityKeyOf(jsonValue(row.version)),
        JSON.stringify(caps),
        row.automation_id,
        row.binding_id,
      ],
    );
  }
};

exports.down = async (pgm) => {
  await pgm.db.query(`
    CREATE OR REPLACE FUNCTION automation_key_approvals_capability_follows_version()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NOT (NEW.version ? 'caps') THEN
        NEW.capability_key := NULL;
        NEW.caps := NULL;
      END IF;
      RETURN NEW;
    END $$
  `);
  await pgm.db.query(`
    DROP TRIGGER IF EXISTS automation_key_approvals_capability_follows_version
      ON automation_key_approvals
  `);
  await pgm.db.query(`
    CREATE TRIGGER automation_key_approvals_capability_follows_version
      BEFORE INSERT OR UPDATE ON automation_key_approvals
      FOR EACH ROW
      EXECUTE FUNCTION automation_key_approvals_capability_follows_version()
  `);
  await pgm.db.query(`
    CREATE OR REPLACE FUNCTION automation_runs_capability_follows_version()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.version_key IS NULL THEN
        NEW.version_capability_key := NULL;
        NEW.version_caps := NULL;
      END IF;
      RETURN NEW;
    END $$
  `);
  await pgm.db.query(`
    DROP TRIGGER IF EXISTS automation_runs_capability_follows_version
      ON automation_runs
  `);
  await pgm.db.query(`
    CREATE TRIGGER automation_runs_capability_follows_version
      BEFORE UPDATE OF version_key ON automation_runs
      FOR EACH ROW
      EXECUTE FUNCTION automation_runs_capability_follows_version()
  `);
};
