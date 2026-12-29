exports.shorthands = undefined;

// What a realm's administrators have been told of its codemod report. A dry
// run leaves these columns as they are.
//
// - `report_released_at` is when an operator let them see the report, in epoch
//   milliseconds. Null until then, while nobody but an operator sees it.
// - `notice_released_at` is when an operator told them that the realm will be
//   converted, in epoch milliseconds. The notice period before that counts from
//   it. Null while there is nothing to convert, even if the report is out.
// - `notice_dismissals` maps the Matrix id of each person who dismissed one of
//   the realm's notices to the reasons of those they dismissed, so that a
//   notice for another reason still reaches them.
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
