exports.shorthands = undefined;

// `types` is the adoption chain the Node builder recorded beside a definition
// when its verdict was checked: the type and each type it descends from, in
// order, keyed as an index row's `types` is. Operation-permission policies decide which rules apply from
// that chain, so an edit that changes it takes the definition's trust away
// until the shadow checks the new chain. Null when the Node builder has no
// such definition, and on verdicts checked before it was recorded, which
// aren't trusted until they are checked again.
exports.up = (pgm) => {
  pgm.addColumns('shadow_definitions', {
    types: { type: 'jsonb' },
  });
};

exports.down = (pgm) => {
  pgm.dropColumns('shadow_definitions', ['types']);
};
