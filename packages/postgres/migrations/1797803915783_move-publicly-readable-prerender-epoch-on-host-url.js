// Moves a realm's publicly readable prerender epoch when it gets a host URL.
//
// Nothing moves the epoch while a realm has no host URL: the index visits make
// no copies, and the indexer reads only realms with a host URL for the changes
// that move it. So a change to what a visitor who isn't signed in may read that
// lands while the realm has none leaves the copies made before it at the
// realm's epoch, and they would be served as current once the realm gets a host
// URL again. Moving the epoch as the host URL is added retires them, and the
// reconcile sweep renders the realm's copies again (ADR 062 §1.3). A realm
// getting its first host URL has no copies, so the move costs it nothing.
//
// A host URL moved to another realm is added to that realm, so it moves that
// realm's epoch too.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    CREATE OR REPLACE FUNCTION publicly_readable_prerender_epoch_on_host_url()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.realm_id IS NOT DISTINCT FROM NEW.realm_id THEN
        RETURN NULL;
      END IF;
      PERFORM bump_publicly_readable_prerender_epoch(r.url)
        FROM realm_registry r
       WHERE r.id = NEW.realm_id;
      RETURN NULL;
    END
    $$
  `);
  pgm.sql(`
    DROP TRIGGER IF EXISTS publicly_readable_prerender_epoch_follows_host_urls
      ON realm_host_urls
  `);
  pgm.sql(`
    CREATE TRIGGER publicly_readable_prerender_epoch_follows_host_urls
      AFTER INSERT OR UPDATE OF realm_id ON realm_host_urls
      FOR EACH ROW EXECUTE FUNCTION publicly_readable_prerender_epoch_on_host_url()
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS publicly_readable_prerender_epoch_follows_host_urls
      ON realm_host_urls
  `);
  pgm.sql(
    `DROP FUNCTION IF EXISTS publicly_readable_prerender_epoch_on_host_url()`,
  );
};
