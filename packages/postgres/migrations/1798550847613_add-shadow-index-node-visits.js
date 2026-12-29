exports.shorthands = undefined;

// What a row check records beside its verdict.
//
// - `definition` is the definition the verdict is about, as `module/name`: the
//   one that fails definition parity on a `rejected` verdict for that reason,
//   and the card's own type otherwise. Null for a file that has no type.
// - `node_visit` is the Node visit's breakdown (`NodeIndexVisitTimings`): the
//   time spent on the file read, definition lookup, formula evaluation, linked
//   cards and the file's extract, with the counts of each. Null when the check
//   ended before the visit.
// - `failed_fields` lists the formulas that failed in Node, each
//   `{ field, limit? }`, where `limit` is the time, memory or regex limit it
//   went over. No message, since one can quote a field value.
exports.up = (pgm) => {
  pgm.addColumns('shadow_index', {
    definition: { type: 'varchar' },
    node_visit: { type: 'jsonb' },
    failed_fields: { type: 'jsonb' },
  });
};

exports.down = (pgm) => {
  pgm.dropColumns('shadow_index', [
    'definition',
    'node_visit',
    'failed_fields',
  ]);
};
