exports.shorthands = undefined;

// A definition cache entry is keyed by the builder that produced it (`tab`
// renders the module in a prerender tab; `node` builds it in Node without
// running user code) and by the `indexer_version` of the code that shaped it,
// so entries from each builder and each version sit side by side. Tab entries
// aren't versioned, so their `indexer_version` is the empty string. The key
// keeps `url_hash` rather than `url`, because a long module URL doesn't fit in
// a btree index entry.
exports.up = (pgm) => {
  pgm.addColumns('modules', {
    builder: {
      type: 'varchar',
      notNull: true,
      default: 'tab',
      check: "builder IN ('tab', 'node')",
    },
    indexer_version: { type: 'varchar', notNull: true, default: '' },
  });
  // Lookups pick tab entries by `builder` alone, which is only sound while a
  // module, scope and user have one tab entry.
  pgm.addConstraint('modules', 'modules_tab_unversioned', {
    check: "builder <> 'tab' OR indexer_version = ''",
  });
  pgm.dropConstraint('modules', 'modules_pkey');
  pgm.addConstraint('modules', 'modules_pkey', {
    primaryKey: [
      'url_hash',
      'cache_scope',
      'auth_user_id',
      'builder',
      'indexer_version',
    ],
  });
};

exports.down = (pgm) => {
  // The narrower key can't hold more than one entry per module, scope and
  // user, so only the tab entries survive.
  pgm.sql(
    "DELETE FROM modules WHERE builder <> 'tab' OR indexer_version <> ''",
  );
  pgm.dropConstraint('modules', 'modules_pkey');
  pgm.addConstraint('modules', 'modules_pkey', {
    primaryKey: ['url_hash', 'cache_scope', 'auth_user_id'],
  });
  pgm.dropConstraint('modules', 'modules_tab_unversioned');
  pgm.dropColumns('modules', ['builder', 'indexer_version']);
};
