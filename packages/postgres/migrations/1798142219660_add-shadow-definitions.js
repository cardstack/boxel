exports.shorthands = undefined;

// The shadow's definition verdicts: how the definition the Node builder
// resolves for each export compares with the one a prerender tab builds. One
// row per definition, replaced each time a `shadow_index` job checks it, so a
// row is the latest verdict. Nothing reads this table to serve a request.
//
// - `realm_url` is the realm that holds the module, `module_url` the module's
//   URL without its extension (as `modules.file_alias` spells it), and `name`
//   the export.
// - `verdict` is `match`, `mismatch` or `rejected`, and `reasons` its reason
//   codes: what differs, or why the definition can't be indexed in Node.
// - `differences` lists each path that differs, with its reason code. Paths
//   and codes only, never what either definition holds there.
// - `translation` is the resolved definition's own `translation`: its status,
//   with the translated fields or the reasons it is rejected. Null when the
//   Node builder has no such definition.
// - `indexer_version` is the Node indexer's build hash, and `node_built_at`
//   the `created_at` of the `modules` entry it built. While that entry
//   is still in `modules`, no module it reaches in its own realm has changed.
//   An edit in another realm drops nothing, so it can outdate a verdict.
//
// Times are epoch milliseconds.
exports.up = (pgm) => {
  pgm.createTable('shadow_definitions', {
    realm_url: { type: 'varchar', notNull: true, primaryKey: true },
    module_url: { type: 'varchar', notNull: true, primaryKey: true },
    name: { type: 'varchar', notNull: true, primaryKey: true },
    verdict: { type: 'varchar', notNull: true },
    reasons: { type: 'jsonb', notNull: true },
    differences: { type: 'jsonb', notNull: true },
    translation: { type: 'jsonb' },
    indexer_version: { type: 'varchar', notNull: true },
    node_built_at: { type: 'bigint', notNull: true },
    job_id: { type: 'integer' },
    checked_at: { type: 'bigint', notNull: true },
  });
};

exports.down = (pgm) => {
  pgm.dropTable('shadow_definitions');
};
