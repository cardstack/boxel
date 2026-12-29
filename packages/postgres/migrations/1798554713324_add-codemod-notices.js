exports.shorthands = undefined;

// What a realm's administrators have been told of its codemod report. A dry
// run leaves both columns as they are.
//
// - `notice_released_at` is when an operator let them see the report, in epoch
//   milliseconds. The notice period before the realm is converted counts from
//   it. Null until then, while nobody but an operator sees the report.
// - `notice_dismissals` maps the Matrix id of each person who dismissed the
//   realm's notice to the reason the notice had, so that a later notice for
//   another reason still reaches them.
exports.up = (pgm) => {
  pgm.addColumns(
    'realm_codemods',
    {
      notice_released_at: { type: 'bigint' },
      notice_dismissals: { type: 'jsonb', notNull: true, default: '{}' },
    },
    { ifNotExists: true },
  );
};

exports.down = (pgm) => {
  pgm.dropColumns('realm_codemods', [
    'notice_released_at',
    'notice_dismissals',
  ]);
};
