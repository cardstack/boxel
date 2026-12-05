// Who holds each live query, and until when. A holder renews its lease while
// it shows the query's results; a stand-in record in `live_queries`
// whose every lease has lapsed goes, and its watch with it. Nothing listens
// for a holder disconnecting: a lease that is not renewed is the only signal.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS live_query_holders (
      owner_url text NOT NULL,
      holder text NOT NULL,
      expires_at timestamptz NOT NULL,
      PRIMARY KEY (owner_url, holder)
    )
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS live_query_holders_expires
      ON live_query_holders (expires_at)
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS live_query_holders`);
};
