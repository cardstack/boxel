// Whether the run's current pass has sent anything out of the realm that the
// run's journal doesn't hold: a `callApi` call or an AI request since the
// run last went to waiting or a batch submit last kept its journal. A later
// pass replays only that journal, so a pass that is held after sending one
// would send it again (ADR 030 §1.6). A refusal mid-pass holds only a pass
// that hasn't, and ends any other.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.addColumn('automation_runs', {
    pass_sent_out: { type: 'boolean', notNull: true, default: false },
  });
};

exports.down = (pgm) => {
  pgm.dropColumn('automation_runs', 'pass_sent_out');
};
