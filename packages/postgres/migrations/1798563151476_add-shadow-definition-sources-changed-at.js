exports.shorthands = undefined;

// `sources_changed_at` is when the sources of a definition that had matched
// first changed: the `created_at` of the first Node entry found to be built
// from other sources than those checked, in epoch milliseconds. The definition
// stays trusted through the change, so when a check finds a difference, it says
// which cards were indexed from a definition nothing had checked. A match sets
// it to null.
exports.up = (pgm) => {
  pgm.addColumns('shadow_definitions', {
    sources_changed_at: { type: 'bigint' },
  });
};

exports.down = (pgm) => {
  pgm.dropColumns('shadow_definitions', ['sources_changed_at']);
};
