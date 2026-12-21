// The Connect switch on a host URL: whether visitors signed in to Boxel may
// connect to the realm from that host URL's site. Only a realm's canonical,
// whole-origin host URL can have it on; the realm server enforces that.
//
// Adding a column with a constant default only changes the catalog, so the
// table's lock is held briefly.
//
// The table is server-only, and excluded from the SQLite schema dump.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.addColumn('realm_host_urls', {
    connect_enabled: { type: 'boolean', notNull: true, default: false },
  });
};

exports.down = (pgm) => {
  pgm.dropColumn('realm_host_urls', 'connect_enabled');
};
