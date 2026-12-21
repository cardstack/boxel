// An automation approval matches on the automation's scope and its caps
// (ADR 039): the scope is the payer, the declared operations and the webhook
// path of each webhook trigger. The script and the params are no longer part
// of what an approval matches on: an edit to them stays within the requests,
// keys and caps the key's owner approved, so the automation runs on without
// asking the owner again.
//
// `automation_key_approvals` gains `scope_key`, the SHA-256 of the scope,
// and `automation_runs` gains `version_scope_key` for the version a run's
// attempt read. Each approval already recorded gets its scope key, computed
// from its recorded `version` exactly as `scopeKeyOf` in
// `runtime-common/automation-key-approval.ts` computes it, so every
// approval that matches today keeps matching, except those of automations
// that wait for key approval or are paused (see below). A run already recorded gets
// none, and its next attempt records it again.
//
// `capability_key` and `version_capability_key` are still written, since the
// previous release matches on them; a later removal migration drops them.
//
// The tables are server-only, and excluded from the SQLite schema dump.

const { createHash } = require('crypto');

function scopeKeyOf(version) {
  let webhookPaths = [
    ...new Set(
      (version.triggers ?? [])
        .map(({ webhookPath }) => webhookPath)
        .filter((path) => typeof path === 'string'),
    ),
  ].sort();
  return createHash('sha256')
    .update(JSON.stringify([version.payer, version.operations, webhookPaths]))
    .digest('hex');
}

exports.up = async (pgm) => {
  await pgm.db.query(`
    ALTER TABLE automation_key_approvals
      ADD COLUMN IF NOT EXISTS scope_key text
  `);
  await pgm.db.query(`
    ALTER TABLE automation_runs
      ADD COLUMN IF NOT EXISTS version_scope_key text
  `);
  // An automation that waits for key approval, or is paused, may hold an
  // approval that stopped matching because its script or params changed.
  // Given a scope key, that approval would match again and the automation
  // would run without the approval its owner was asked for. Those approvals
  // keep no scope key, so the owner is asked once more, under the new terms.
  let { rows } = await pgm.db.query(`
    SELECT a.automation_id, a.binding_id, a.version
      FROM automation_key_approvals a
      LEFT JOIN automations m ON m.automation_id = a.automation_id
     WHERE a.scope_key IS NULL
       AND (m.state IS NULL
            OR m.state NOT IN ('waiting-for-key-approval', 'paused'))
  `);
  for (let row of rows) {
    let version =
      typeof row.version === 'string' ? JSON.parse(row.version) : row.version;
    await pgm.db.query(
      `UPDATE automation_key_approvals SET scope_key = $1
        WHERE automation_id = $2 AND binding_id = $3`,
      [scopeKeyOf(version), row.automation_id, row.binding_id],
    );
  }
  // The previous release writes approvals without `scope_key`. An insert of
  // its leaves the key null, which matches nothing, so the key's owner is
  // asked again. An update of its that moves the approval to a version with
  // another payer, other operations or other webhooks would leave the old
  // scope key matching a scope nobody approved, so this clears it. An update
  // that keeps the scope keeps a key that is still right. The webhook paths
  // compare as `scopeKeyOf` reads them: the distinct strings, in order, so a
  // trigger with no webhook path, or a reordering, changes no scope.
  await pgm.db.query(`
    CREATE OR REPLACE FUNCTION automation_key_approval_webhook_paths(version jsonb)
    RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
      SELECT coalesce(array_agg(DISTINCT path #>> '{}' ORDER BY path #>> '{}'), '{}')
        FROM jsonb_path_query(
          version, '$.triggers[*].webhookPath ? (@.type() == "string")'
        ) AS path
    $$
  `);
  await pgm.db.query(`
    CREATE OR REPLACE FUNCTION automation_key_approvals_scope_follows_version()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.scope_key IS NOT DISTINCT FROM OLD.scope_key AND (
           NEW.version->'payer' IS DISTINCT FROM OLD.version->'payer'
        OR NEW.version->'operations' IS DISTINCT FROM OLD.version->'operations'
        OR automation_key_approval_webhook_paths(NEW.version)
             IS DISTINCT FROM
           automation_key_approval_webhook_paths(OLD.version)
      ) THEN
        NEW.scope_key := NULL;
      END IF;
      RETURN NEW;
    END $$
  `);
  await pgm.db.query(`
    DROP TRIGGER IF EXISTS automation_key_approvals_scope_follows_version
      ON automation_key_approvals
  `);
  await pgm.db.query(`
    CREATE TRIGGER automation_key_approvals_scope_follows_version
      BEFORE UPDATE ON automation_key_approvals
      FOR EACH ROW
      EXECUTE FUNCTION automation_key_approvals_scope_follows_version()
  `);
};

exports.scopeKeyOf = scopeKeyOf;

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS automation_key_approvals_scope_follows_version
      ON automation_key_approvals;
    DROP FUNCTION IF EXISTS automation_key_approvals_scope_follows_version();
    DROP FUNCTION IF EXISTS automation_key_approval_webhook_paths(jsonb);
  `);
  pgm.sql(`
    ALTER TABLE automation_key_approvals DROP COLUMN IF EXISTS scope_key
  `);
  pgm.sql(`
    ALTER TABLE automation_runs DROP COLUMN IF EXISTS version_scope_key
  `);
};
