exports.shorthands = undefined;

// `operations_hash` is a hash of the operations in the Node builder's
// definition when its verdict was checked. Operations say who may do what, such
// as an operation no policy may grant, so an edit that changes them takes the
// definition's trust away until the shadow checks it. Null when the Node
// builder has no such definition, and on verdicts checked before it was
// recorded, which aren't trusted until they are checked again.
exports.up = (pgm) => {
  pgm.addColumns('shadow_definitions', {
    operations_hash: { type: 'varchar' },
  });
};

exports.down = (pgm) => {
  pgm.dropColumns('shadow_definitions', ['operations_hash']);
};
