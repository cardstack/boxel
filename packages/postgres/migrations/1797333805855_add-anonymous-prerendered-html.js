// The second set of prerendered HTML: each card rendered as a visitor who
// isn't signed in, stored on the card's `prerendered_html` row beside the set
// rendered with the realm's own access. A realm with a host URL serves this
// set to such visitors, since nobody signs in on a host URL.
//
//   anonymous_*_html       The card's formats, as the owner set stores them.
//   anonymous_deps         What the anonymous render read, scoped CSS included.
//   anonymous_status       How the anonymous render ended: `rendered`,
//                          `unreadable` (a visitor may not read the card),
//                          `unloadable-code` (a visitor may not load the card's
//                          own code) or `error`. NULL where none was made.
//   anonymous_access_epoch The realm's `realm_anonymous_access.epoch` when the
//                          render started. A copy is served only while the
//                          realm's epoch still equals it.
//   anonymous_diagnostics  Why a render made no copy, and what it couldn't
//                          load.
//
// `realm_anonymous_access` holds one counter per realm, bumped whenever what a
// visitor may read there can have changed: the realm's public permission row
// changes (the trigger below), its `realm.json` or the policy card it names
// is indexed with different content (`policy_fingerprint` records the content
// last seen), or a card a visitor could read stops being readable. Bumping it
// stops every anonymous copy rendered before then from being served at once,
// and the copies are rendered again.
//
// Every column is nullable with no default, so adding it is a catalog edit and
// instant whatever the table holds. `prerendered_html_pending` gets the same
// columns, since a commit copies every production column out of the pending
// row.

exports.shorthands = undefined;

const TABLES = ['prerendered_html', 'prerendered_html_pending'];

const COLUMNS = {
  anonymous_isolated_html: { type: 'text' },
  anonymous_head_html: { type: 'text' },
  anonymous_atom_html: { type: 'text' },
  anonymous_embedded_html: { type: 'jsonb' },
  anonymous_fitted_html: { type: 'jsonb' },
  anonymous_deps: { type: 'jsonb' },
  anonymous_status: { type: 'text' },
  anonymous_access_epoch: { type: 'bigint' },
  anonymous_diagnostics: { type: 'jsonb' },
};

exports.up = (pgm) => {
  for (let table of TABLES) {
    pgm.addColumn(table, COLUMNS, { ifNotExists: true });
  }
  pgm.createTable(
    'realm_anonymous_access',
    {
      realm_url: { type: 'text', primaryKey: true },
      epoch: { type: 'bigint', notNull: true, default: 0 },
      changed_at: { type: 'bigint' },
      policy_fingerprint: { type: 'text' },
    },
    { ifNotExists: true },
  );
  pgm.sql(`
    CREATE OR REPLACE FUNCTION bump_realm_anonymous_access(changed_realm_url text)
    RETURNS void LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO realm_anonymous_access (realm_url, epoch, changed_at)
        VALUES (
          changed_realm_url,
          1,
          (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint
        )
        ON CONFLICT (realm_url) DO UPDATE
          SET epoch = realm_anonymous_access.epoch + 1,
              changed_at = EXCLUDED.changed_at;
    END
    $$
  `);
  pgm.sql(`
    CREATE OR REPLACE FUNCTION realm_anonymous_access_on_permission_change()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      -- An update that leaves the public row's realm and read as they were,
      -- as rewriting a realm's permissions does, changes nothing a visitor
      -- may read.
      IF TG_OP = 'UPDATE'
         AND (OLD.realm_url, OLD.username, OLD.read)
             IS NOT DISTINCT FROM (NEW.realm_url, NEW.username, NEW.read) THEN
        RETURN NULL;
      END IF;
      IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.username = '*' THEN
        PERFORM bump_realm_anonymous_access(OLD.realm_url);
      END IF;
      IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.username = '*' THEN
        PERFORM bump_realm_anonymous_access(NEW.realm_url);
      END IF;
      RETURN NULL;
    END
    $$
  `);
  pgm.sql(`
    DROP TRIGGER IF EXISTS realm_anonymous_access_follows_permissions
      ON realm_user_permissions
  `);
  pgm.sql(`
    CREATE TRIGGER realm_anonymous_access_follows_permissions
      AFTER INSERT OR UPDATE OR DELETE ON realm_user_permissions
      FOR EACH ROW EXECUTE FUNCTION realm_anonymous_access_on_permission_change()
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS realm_anonymous_access_follows_permissions
      ON realm_user_permissions
  `);
  pgm.sql(
    `DROP FUNCTION IF EXISTS realm_anonymous_access_on_permission_change()`,
  );
  pgm.sql(`DROP FUNCTION IF EXISTS bump_realm_anonymous_access(text)`);
  pgm.dropTable('realm_anonymous_access', { ifExists: true });
  for (let table of TABLES) {
    pgm.dropColumns(table, Object.keys(COLUMNS), { ifExists: true });
  }
};
