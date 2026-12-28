// A partial index over the live instance rows of `prerendered_html` by their
// publicly readable prerender epoch. The prerender-html reconcile reads, every
// minute, each such row of a realm with a host URL whose copy was rendered
// under an earlier epoch than the realm's, or has none
// (`findStalePubliclyReadablePrerenderRows`). In the steady state no row is,
// and this lets that read find so from the index rather than read every row of
// every hosted realm. A row with no copy is keyed below every epoch, so the
// query's one test, `COALESCE(epoch, -1) < realm epoch`, is a range over the
// index. The predicate and the expression are the text that query uses, so
// the planner matches them.
//
// CONCURRENTLY because an ordinary build takes a lock that blocks writes for
// its whole duration, and the previous revision is still writing to the table
// while this runs. It cannot run inside a transaction, hence noTransaction().
// node-pg-migrate logs `#> WARNING: Need to break single transaction! <` when
// applying this migration; that is expected, not a failure.
//
// An interrupted CONCURRENTLY build leaves an INVALID index under the target
// name, which `IF NOT EXISTS` would treat as done, so the CREATE is preceded by
// an unconditional DROP and a retry rebuilds it.
//
// The pending table gets no index: the reconcile reads only production rows.

exports.shorthands = undefined;

const NAME = 'prerendered_html_publicly_readable_prerender_epoch_index';

exports.up = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS ${NAME};`);
  pgm.sql(`
    CREATE INDEX CONCURRENTLY ${NAME}
      ON prerendered_html (
        realm_url,
        (COALESCE(publicly_readable_prerender_epoch, -1))
      )
      WHERE type = 'instance'
        AND is_deleted IS NOT TRUE
        AND error_doc IS NULL;
  `);
};

exports.down = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS ${NAME};`);
};
