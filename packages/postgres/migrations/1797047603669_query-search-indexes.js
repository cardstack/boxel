exports.up = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS prerendered_html_markdown_tsv_idx`);
  pgm.sql(`
    CREATE INDEX CONCURRENTLY prerendered_html_markdown_tsv_idx
      ON prerendered_html USING gin (markdown_tsv)
      WITH (gin_pending_list_limit = 256)
      WHERE markdown_tsv IS NOT NULL
  `);
  pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS prerendered_html_errored_idx`);
  pgm.sql(`
    CREATE INDEX CONCURRENTLY prerendered_html_errored_idx
      ON prerendered_html (realm_url, url, type)
      WHERE error_doc IS NOT NULL
  `);
  pgm.sql(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS card_meta_realm_primary_type_cover_idx
      ON card_meta (realm_url, primary_type, url COLLATE "POSIX")
      INCLUDE (card_type, last_modified, resource_created_at, title_sort, generation)
      WHERE is_deleted = false
        AND type = 'instance'
        AND is_card_instance_file = false
        AND has_error = false
  `);
  pgm.sql(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS card_meta_title_tsv_gin_idx
      ON card_meta USING GIN (to_tsvector('english', COALESCE(title, '')))
      WITH (gin_pending_list_limit = 256)
      WHERE is_deleted = FALSE
  `);
  pgm.sql(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS card_meta_realm_card_type_cover_idx
      ON card_meta (realm_url, card_type, last_modified DESC NULLS LAST, url COLLATE "POSIX")
      INCLUDE (primary_type, title_sort, resource_created_at)
      WHERE is_deleted = FALSE AND type = 'instance' AND is_card_instance_file = FALSE
  `);
};

exports.down = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS prerendered_html_markdown_tsv_idx`);
  pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS prerendered_html_errored_idx`);
  pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS card_meta_realm_primary_type_cover_idx`);
  pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS card_meta_title_tsv_gin_idx`);
  pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS card_meta_realm_card_type_cover_idx`);
};
