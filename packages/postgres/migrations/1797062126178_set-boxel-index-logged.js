// Make boxel_index, realm_generations, and the slim value-store tables LOGGED
// so they survive PostgreSQL crash recovery and can be served directly from
// PostgreSQL streaming read replicas.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE IF EXISTS boxel_index SET LOGGED;
    ALTER TABLE IF EXISTS realm_generations SET LOGGED;
    ALTER TABLE IF EXISTS boxel_index_value_realms SET LOGGED;
    ALTER TABLE IF EXISTS boxel_index_value_paths SET LOGGED;
    ALTER TABLE IF EXISTS boxel_index_value_cards SET LOGGED;
    ALTER TABLE IF EXISTS boxel_index_values SET LOGGED;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE IF EXISTS boxel_index SET UNLOGGED;
    ALTER TABLE IF EXISTS realm_generations SET UNLOGGED;
  `);
};
