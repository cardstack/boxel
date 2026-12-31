// The declared captures of a card's publicly readable prerender: each
// `static captures` slot drawn in the render made as a visitor who isn't
// signed in, in the same shape as `captures`, the manifest of the slots drawn
// with the realm's own access. A caller who isn't signed in is served a card's
// declared capture of a realm with a host URL only from this manifest, and
// only while the row's `publicly_readable_prerender_epoch` is the realm's.
//
// Nullable with no default, so adding it is a catalog edit and instant
// whatever the table holds. `prerendered_html_pending` gets it too, since a
// commit copies every production column out of the pending row.

exports.shorthands = undefined;

const TABLES = ['prerendered_html', 'prerendered_html_pending'];

const COLUMNS = {
  publicly_readable_prerender_captures: { type: 'jsonb' },
};

exports.up = (pgm) => {
  for (let table of TABLES) {
    pgm.addColumn(table, COLUMNS, { ifNotExists: true });
  }
};

exports.down = (pgm) => {
  for (let table of TABLES) {
    pgm.dropColumns(table, Object.keys(COLUMNS), { ifExists: true });
  }
};
