// Retire the legacy error-filtered GIN index on upgraded databases.
// The live index includes rows with a null deletion flag.

exports.up = (pgm) => {
  pgm.sql(`DROP INDEX IF EXISTS boxel_index_live_search_doc_path_ops_idx`);
};

exports.down = (pgm) => {
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS boxel_index_live_search_doc_path_ops_idx
      ON boxel_index USING gin (search_doc jsonb_path_ops)
      WITH (gin_pending_list_limit = '256')
      WHERE type = 'instance' AND is_deleted IS NOT TRUE AND error_doc IS NULL
  `);
};
