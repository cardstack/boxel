exports.shorthands = undefined;

// Whether a from-scratch index pass has ever committed for the realm. Every
// pass advances `current_generation`, including an incremental pass that
// indexes only the files a write named, so the generation alone cannot say
// whether the whole realm was ever indexed. Readiness reads this to report a
// realm whose boot index failed as `index-failed` until a full pass lands.
//
// A realm that already has a committed generation is taken as built: that is
// what readiness read before this column existed, so existing realms keep the
// answer they had.
exports.up = (pgm) => {
  pgm.addColumn('realm_generations', {
    full_index_built: { type: 'boolean', notNull: true, default: false },
  });
  pgm.sql(
    'UPDATE realm_generations SET full_index_built = true WHERE current_generation > 0',
  );
};

exports.down = (pgm) => {
  pgm.dropColumn('realm_generations', 'full_index_built');
};
