exports.shorthands = undefined;

// What a definition verdict was checked against, so that it outlives the
// `modules` entry it names: a realm server start, a deploy and a full reindex
// clear those without changing any definition.
//
// - `source_hash` hashes the sources the Node build read: the module and every
//   module its definitions reach, each by its content hash, the base realm's
//   aside. A verdict on an export only the tab's entry has records the
//   module's.
// - `definition_hash` hashes what parity compares in the Node builder's
//   definition, its `types` included. Null when the Node builder has no such
//   definition.
// - `builder_changed_version` is the `indexer_version` that built a different
//   definition from the same sources, so the builder changed and the
//   definition isn't trusted until it is checked again. Null otherwise.
// - `indexer_version` then names the newest version known to build what was
//   checked the same way, which a later edit keeps the trust under.
//
// A verdict without hashes isn't trusted until it is checked again.
exports.up = (pgm) => {
  pgm.addColumns('shadow_definitions', {
    source_hash: { type: 'varchar' },
    definition_hash: { type: 'varchar' },
    builder_changed_version: { type: 'varchar' },
  });
};

exports.down = (pgm) => {
  pgm.dropColumns('shadow_definitions', [
    'source_hash',
    'definition_hash',
    'builder_changed_version',
  ]);
};
