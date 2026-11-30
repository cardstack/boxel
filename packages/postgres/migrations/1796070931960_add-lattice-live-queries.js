// The live queries tabs hold, as Lattice's stand-in records. Each row is one
// query a tab holds: its shape (the query with its values lifted out as named
// parameters), the shape's hash, and the values bound to the parameters. The
// row is the owner of the query's watch in `invalidation_watches`, under its
// `owner_url`, as a card is the owner of the watches of its derived fields.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS lattice_live_queries (
      owner_url text PRIMARY KEY,
      realm_url text NOT NULL,
      query_hash text NOT NULL,
      query jsonb NOT NULL,
      params jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS lattice_live_queries_realm_hash
      ON lattice_live_queries (realm_url, query_hash)
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS lattice_live_queries`);
};
