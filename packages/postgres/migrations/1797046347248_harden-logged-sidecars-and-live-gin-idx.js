// Convert Query 2.2 sidecar tables to LOGGED so Postgres crash recovery and
// primary failover never silently truncate them to 0 rows, and add a partial
// `jsonb_path_ops` GIN index matching `IndexQueryEngine._search`'s exact
// `type = 'instance' AND is_deleted IS NOT TRUE` predicate.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relname = 'card_meta' AND c.relpersistence = 'u'
      ) THEN
        ALTER TABLE card_meta SET LOGGED;
      END IF;
      IF EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relname = 'card_links' AND c.relpersistence = 'u'
      ) THEN
        ALTER TABLE card_links SET LOGGED;
      END IF;
      IF EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relname = 'card_field_types' AND c.relpersistence = 'u'
      ) THEN
        ALTER TABLE card_field_types SET LOGGED;
      END IF;
    END $$;
  `);

  pgm.sql(
    `DROP INDEX CONCURRENTLY IF EXISTS boxel_index_live_not_deleted_search_doc_path_ops_idx`,
  );
  pgm.sql(`
    CREATE INDEX CONCURRENTLY boxel_index_live_not_deleted_search_doc_path_ops_idx
      ON boxel_index USING gin (search_doc jsonb_path_ops)
      WITH (gin_pending_list_limit = 256)
      WHERE type = 'instance' AND is_deleted IS NOT TRUE
  `);
};

exports.down = (pgm) => {
  pgm.noTransaction();
  pgm.sql(
    `DROP INDEX CONCURRENTLY IF EXISTS boxel_index_live_not_deleted_search_doc_path_ops_idx`,
  );
};
