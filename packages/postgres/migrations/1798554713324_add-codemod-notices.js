exports.shorthands = undefined;

// What a realm's administrators have been told of its codemod report.
//
// - `report_released_at` is when an operator let them see the report, in epoch
//   milliseconds. Null until then, while nobody but an operator sees it.
// - `notice_released_at` is when an operator told them that the realm will be
//   converted, in epoch milliseconds. The notice period before that counts from
//   it. Null while there is nothing to convert, even if the report is out: a
//   dry run that finds nothing clears it, unless the realm was converted.
// - `notice_dismissals` maps the Matrix id of each person who dismissed one of
//   the realm's notices to the version of the last one they dismissed, so that
//   a notice that says something else still reaches them.
exports.up = (pgm) => {
  pgm.addColumns(
    'realm_codemods',
    {
      report_released_at: { type: 'bigint' },
      notice_released_at: { type: 'bigint' },
      notice_dismissals: { type: 'jsonb', notNull: true, default: '{}' },
    },
    { ifNotExists: true },
  );
};

exports.down = (pgm) => {
  pgm.dropColumns('realm_codemods', [
    'report_released_at',
    'notice_released_at',
    'notice_dismissals',
  ]);
};
