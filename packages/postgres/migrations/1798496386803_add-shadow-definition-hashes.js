exports.shorthands = undefined;

// What a definition verdict was checked against, so that it outlives the
// `modules` entry it names: a realm server start, a deploy and a full reindex
// clear those without changing any definition.
//
// - `source_hash` hashes the sources the Node build read: the module and every
//   module its definitions reach, each by its content hash, the base realm's
//   aside. A verdict on an export only the tab's entry has records the
//   module's.
// - `platform_hash` hashes the base realm's modules the build read, which change
//   only with a deploy. When only it changed, the definition stays trusted
//   and is due a check, since the tab may build it differently.
// - `definition_hash` hashes what parity compares in the Node builder's
//   definition, its `types` included. Null when the Node builder has no such
//   definition.
// - `builder_changed_version` is the `indexer_version` that built a different
//   definition from the same sources, so the builder changed and the
//   definition isn't trusted until it is checked again. Null otherwise.
// - `confirmed_versions` lists the other `indexer_version`s found to build the
//   checked sources the same way, which a later edit keeps the trust under,
//   as under the one that was checked.
//
// A verdict without hashes isn't trusted until it is checked again.
exports.up = (pgm) => {
  pgm.addColumns('shadow_definitions', {
    source_hash: { type: 'varchar' },
    definition_hash: { type: 'varchar' },
    platform_hash: { type: 'varchar' },
    confirmed_versions: { type: 'jsonb', notNull: true, default: '[]' },
    builder_changed_version: { type: 'varchar' },
  });
};

exports.down = (pgm) => {
  pgm.dropColumns('shadow_definitions', [
    'source_hash',
    'definition_hash',
    'platform_hash',
    'confirmed_versions',
    'builder_changed_version',
  ]);
};
