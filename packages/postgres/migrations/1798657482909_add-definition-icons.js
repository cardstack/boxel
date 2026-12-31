exports.shorthands = undefined;

// Each type's rendered icon, stored once for its definition (ADR 079). It is
// a table of its own because `modules`, the definition cache, is cleared by a
// server start, a deploy and a full reindex, and each would render every icon
// again.
//
// `type_key` is the `internalKeyFor` spelling `boxel_index.types` stores, so a
// row's own type addresses its icon directly. `realm_url` is the realm that
// holds the definition's module, which decides who may be shown the icon, and
// `module_url` is that module's file URL as `boxel_index.url` spells it, which
// is how deleting the module finds its icons.
//
// The (realm_url, rendered_at) index covers the fingerprint a search folds
// into its cache key, which seeks on each realm whose icons it may show.
exports.up = (pgm) => {
  pgm.createTable('definition_icons', {
    type_key: { type: 'varchar', notNull: true },
    realm_url: { type: 'varchar', notNull: true },
    module_url: { type: 'varchar', notNull: true },
    icon_html: { type: 'varchar', notNull: true },
    // The hash of the source the icon was rendered from: the definition's
    // module, and each module it inherits the icon through.
    source_hash: { type: 'varchar', notNull: true },
    // When this markup was first stored, in epoch milliseconds. Storing the
    // same markup for newer source keeps it.
    rendered_at: { type: 'bigint', notNull: true },
  });
  pgm.addConstraint('definition_icons', 'definition_icons_pkey', {
    primaryKey: ['type_key'],
  });
  // `realm_url` decides who may be shown the icon, so a row can't name a realm
  // its module is outside of.
  pgm.addConstraint(
    'definition_icons',
    'definition_icons_module_in_realm_check',
    { check: 'starts_with(module_url, realm_url)' },
  );
  pgm.createIndex('definition_icons', ['realm_url', 'rendered_at']);
};

exports.down = (pgm) => {
  pgm.dropTable('definition_icons');
};
