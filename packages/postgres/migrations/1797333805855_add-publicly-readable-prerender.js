// The second set of prerendered HTML: each card rendered as a visitor who
// isn't signed in, stored on the card's `prerendered_html` row beside the set
// rendered with the realm's own access. A realm with a host URL serves this
// set to such visitors, since nobody signs in on a host URL.
//
//   publicly_readable_prerender_*_html
//     The card's formats, as the owner set stores them.
//   publicly_readable_prerender_deps
//     What the publicly readable prerender read, scoped CSS included.
//   publicly_readable_prerender_status
//     How the publicly readable prerender ended: `rendered`, `unreadable` (a
//     visitor may not read the card), `unloadable-code` (a visitor may not
//     load the card's own code) or `error`. NULL where none was made.
//   publicly_readable_prerender_epoch
//     The realm's `realm_publicly_readable_prerender_epoch.epoch` when the
//     render started. A copy is served only while the realm's epoch still
//     equals it.
//   publicly_readable_prerender_diagnostics
//     Why a render made no copy, and what it couldn't load.
//
// `realm_publicly_readable_prerender_epoch` holds one counter per realm, bumped
// whenever what a visitor may read there can have changed: the realm's public
// permission row changes (the trigger below), its `realm.json` or the policy
// card it names is indexed with different content (`policy_fingerprint` records
// the content last seen), or a card a visitor could read stops being readable.
// Bumping it stops every publicly readable prerender rendered before then from
// being served at once, and the copies are rendered again.
//
// Every column is nullable with no default, so adding it is a catalog edit and
// instant whatever the table holds. `prerendered_html_pending` gets the same
// columns, since a commit copies every production column out of the pending
// row.

exports.shorthands = undefined;

const TABLES = ['prerendered_html', 'prerendered_html_pending'];

const COLUMNS = {
  publicly_readable_prerender_isolated_html: { type: 'text' },
  publicly_readable_prerender_head_html: { type: 'text' },
  publicly_readable_prerender_atom_html: { type: 'text' },
  publicly_readable_prerender_embedded_html: { type: 'jsonb' },
  publicly_readable_prerender_fitted_html: { type: 'jsonb' },
  publicly_readable_prerender_deps: { type: 'jsonb' },
  publicly_readable_prerender_status: { type: 'text' },
  publicly_readable_prerender_epoch: { type: 'bigint' },
  publicly_readable_prerender_diagnostics: { type: 'jsonb' },
};

exports.up = (pgm) => {
  for (let table of TABLES) {
    pgm.addColumn(table, COLUMNS, { ifNotExists: true });
  }
  pgm.createTable(
    'realm_publicly_readable_prerender_epoch',
    {
      realm_url: { type: 'text', primaryKey: true },
      epoch: { type: 'bigint', notNull: true, default: 0 },
      changed_at: { type: 'bigint' },
      policy_fingerprint: { type: 'text' },
    },
    { ifNotExists: true },
  );
  pgm.sql(`
    CREATE OR REPLACE FUNCTION bump_publicly_readable_prerender_epoch(changed_realm_url text)
    RETURNS void LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO realm_publicly_readable_prerender_epoch (realm_url, epoch, changed_at)
        VALUES (
          changed_realm_url,
          1,
          (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint
        )
        ON CONFLICT (realm_url) DO UPDATE
          SET epoch = realm_publicly_readable_prerender_epoch.epoch + 1,
              changed_at = EXCLUDED.changed_at;
    END
    $$
  `);
  pgm.sql(`
    CREATE OR REPLACE FUNCTION publicly_readable_prerender_epoch_on_permission_change()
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
        PERFORM bump_publicly_readable_prerender_epoch(OLD.realm_url);
      END IF;
      IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.username = '*' THEN
        PERFORM bump_publicly_readable_prerender_epoch(NEW.realm_url);
      END IF;
      RETURN NULL;
    END
    $$
  `);
  pgm.sql(`
    DROP TRIGGER IF EXISTS publicly_readable_prerender_epoch_follows_permissions
      ON realm_user_permissions
  `);
  pgm.sql(`
    CREATE TRIGGER publicly_readable_prerender_epoch_follows_permissions
      AFTER INSERT OR UPDATE OR DELETE ON realm_user_permissions
      FOR EACH ROW EXECUTE FUNCTION publicly_readable_prerender_epoch_on_permission_change()
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS publicly_readable_prerender_epoch_follows_permissions
      ON realm_user_permissions
  `);
  pgm.sql(
    `DROP FUNCTION IF EXISTS publicly_readable_prerender_epoch_on_permission_change()`,
  );
  pgm.sql(
    `DROP FUNCTION IF EXISTS bump_publicly_readable_prerender_epoch(text)`,
  );
  pgm.dropTable('realm_publicly_readable_prerender_epoch', { ifExists: true });
  for (let table of TABLES) {
    pgm.dropColumns(table, Object.keys(COLUMNS), { ifExists: true });
  }
};
