// A fleet sweep's progress: the realms it reindexes in order, how far it has
// got, and the from-scratch jobs it queued whose work may still be running.
// The sweep queues a few realms at a time rather than all of them at once, so
// other system-tier work waits behind those few instead of the whole fleet
// (see `advanceFullReindexSweeps`). At most one sweep per `realm_events` value
// is open at a time; a sweep started while one is open merges into it.
exports.up = (pgm) => {
  pgm.createTable('full_reindex_sweeps', {
    id: 'id',
    created_at: {
      type: 'timestamp',
      notNull: true,
      default: pgm.func('current_timestamp'),
    },
    finished_at: { type: 'timestamp' },
    realm_urls: { type: 'text[]', notNull: true, default: '{}' },
    next_index: { type: 'integer', notNull: true, default: 0 },
    in_flight: { type: 'integer[]', notNull: true, default: '{}' },
    realm_events: { type: 'boolean', notNull: true },
  });
  pgm.createIndex('full_reindex_sweeps', 'realm_events', {
    name: 'full_reindex_sweeps_one_open',
    unique: true,
    where: 'finished_at IS NULL',
  });
};

exports.down = (pgm) => {
  pgm.dropTable('full_reindex_sweeps', { ifExists: true });
};
