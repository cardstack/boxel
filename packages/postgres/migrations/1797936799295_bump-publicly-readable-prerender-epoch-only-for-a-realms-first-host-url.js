// Moves a realm's publicly readable prerender epoch only when a host URL is
// the realm's only one, so a realm that gets back a host URL after having none
// retires its copies (ADR 062 §1.3), and a realm that already has one keeps
// them. A second host URL, such as a custom domain beside a boxel.space URL,
// changes nothing a visitor who isn't signed in may read, so its copies stay
// current.
//
// The check is against the realm's other rows when the trigger fires, which
// for a statement that adds several host URLs for the same realm includes the
// others it adds. The host URL routes add one row per statement.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    CREATE OR REPLACE FUNCTION publicly_readable_prerender_epoch_on_host_url()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.realm_id IS NOT DISTINCT FROM NEW.realm_id THEN
        RETURN NULL;
      END IF;
      IF EXISTS (
        SELECT 1 FROM realm_host_urls h
         WHERE h.realm_id = NEW.realm_id AND h.id <> NEW.id
      ) THEN
        RETURN NULL;
      END IF;
      PERFORM bump_publicly_readable_prerender_epoch(r.url)
        FROM realm_registry r
       WHERE r.id = NEW.realm_id;
      RETURN NULL;
    END
    $$
  `);
};

exports.down = (pgm) => {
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
};
