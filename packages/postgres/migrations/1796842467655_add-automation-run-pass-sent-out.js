// Whether the run's current pass has sent anything out of the realm since
// the run last went to waiting: a `callApi` call or an AI request at the
// normal price. A later pass replays only the journal its last batch saved,
// so a pass that is held after sending one would send it again (ADR 030
// §1.6). A refusal mid-pass holds only a pass that hasn't, and ends any
// other.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.addColumn('automation_runs', {
    pass_sent_out: { type: 'boolean', notNull: true, default: false },
  });
};

exports.down = (pgm) => {
  pgm.dropColumn('automation_runs', 'pass_sent_out');
};
