exports.up = (pgm) => {
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS prerendered_html_errored_idx
      ON prerendered_html (realm_url, url, type)
      WHERE error_doc IS NOT NULL;

    CREATE INDEX IF NOT EXISTS card_meta_realm_primary_type_cover_idx
      ON card_meta (realm_url, primary_type, url COLLATE "POSIX")
      INCLUDE (card_type, last_modified, resource_created_at, title_sort, generation)
      WHERE is_deleted = false
        AND type = 'instance'
        AND is_card_instance_file = false
        AND has_error = false;

    CREATE INDEX IF NOT EXISTS card_meta_title_tsv_gin_idx
      ON card_meta USING GIN (to_tsvector('english', COALESCE(title, '')))
      WHERE is_deleted = FALSE;

    CREATE INDEX IF NOT EXISTS card_meta_realm_card_type_cover_idx
      ON card_meta (realm_url, card_type, last_modified DESC NULLS LAST, url COLLATE "POSIX")
      INCLUDE (primary_type, title_sort, resource_created_at)
      WHERE is_deleted = FALSE AND type = 'instance' AND is_card_instance_file = FALSE;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS prerendered_html_errored_idx;

    DROP INDEX IF EXISTS card_meta_realm_primary_type_cover_idx;

    DROP INDEX IF EXISTS card_meta_title_tsv_gin_idx;
    DROP INDEX IF EXISTS card_meta_realm_card_type_cover_idx;
  `);
};
