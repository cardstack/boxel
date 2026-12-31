import type { CaptureManifest } from './capture-spec.ts';
import type { DBAdapter } from './db.ts';
import {
  addExplicitParens,
  param,
  query,
  separatedByCommas,
  type Expression,
} from './expression.ts';

// The second set of prerendered HTML: each card a realm with a host URL holds,
// rendered as a visitor who isn't signed in and stored on the card's
// `prerendered_html` row beside the set rendered with the realm's own access.
// A page on a host URL is requested without a session, even by a visitor
// connected there (ADR 052), whose app sends theirs only with its own requests.
// So a page there, and a search by a caller who isn't signed in, is served this
// set and never the other one (ADR 062).
//
// What such a visitor may read depends on the realm's permissions and policy as
// well as on the card, so each copy records the realm's publicly readable
// prerender epoch it was rendered under
// (`realm_publicly_readable_prerender_epoch.epoch`), and is served only while
// the realm's epoch still equals it. Anything that can change what such a
// visitor may read bumps the epoch: the realm's public permission row changing
// (a database trigger), its policy card or `realm.json` being indexed again,
// and a card such a visitor could read becoming one they can't. So a copy
// rendered before such a change stops being served at once, and the reconcile
// sweep renders the realm's copies again
// (`findStalePubliclyReadablePrerenderRows`).

// How a card's publicly readable prerender ended.
export type PubliclyReadablePrerenderStatus =
  // The copy holds the card as such a visitor sees it.
  | 'rendered'
  // Such a visitor may not read the card, so it has no copy.
  | 'unreadable'
  // Such a visitor may not load the card's own code (its class, or a class
  // it descends from), so it has no copy, and a page of it answers not found.
  | 'unloadable-code'
  // The card's type declares a `read` with an `output`, so such a visitor's
  // read of it is projected, and a render of its stored source would show
  // what the projection leaves out. It has no copy, and a page of it renders
  // in the browser from the projected document.
  | 'projected'
  // The render failed for another reason, so it has no copy.
  | 'error';

// The cache directive a card+json response carries when a declared `output`
// projected its body. The visitor's read the publicly readable prerender makes
// learns from it that the card gets no copy.
//
// `no-store` rather than the ordinary `max-age=0, must-revalidate`, and for a
// reason that holds whether or not the projection reads `actor()`: the
// validator is built from the index row, and a row does not move when a type
// gains, changes or loses an `output`, so a stored copy of the unprojected
// body would keep answering as fresh. `private` says the rest — a projection
// may be per-caller, so no shared cache may hold one either.
//
// The `ETag` is still emitted alongside it. It identifies the card's state for
// a conditional *write*, which is what `If-Match` asks about, and that question
// is about the card rather than about the representation it was read in.
export const PROJECTED_CARD_JSON_CACHE_CONTROL = 'private, no-store';

export interface PubliclyReadablePrerender {
  status: PubliclyReadablePrerenderStatus;
  // Present only for `rendered`.
  isolatedHtml?: string | null;
  headHtml?: string | null;
  atomHtml?: string | null;
  embeddedHtml?: Record<string, string> | null;
  fittedHtml?: Record<string, string> | null;
  deps?: string[];
  // The card's declared captures as the render drew them, which are the only
  // ones a caller who isn't signed in is served. Null where the pass draws no
  // captures (it has no MediaCache to persist them into).
  captures?: CaptureManifest | null;
  // Why there is no copy, or what the copy couldn't load.
  diagnostics?: Record<string, unknown>;
}

// Whether a realm has a host URL, and its publicly readable prerender epoch, as
// one read. Always unhosted on SQLite, which has no host URLs.
export async function readHostedAndEpoch(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<{ hosted: boolean; epoch: number }> {
  if (dbAdapter.kind !== 'pg') {
    return { hosted: false, epoch: 0 };
  }
  let [row] = (await query(dbAdapter, [
    `SELECT EXISTS (
       SELECT 1 FROM realm_host_urls h
         JOIN realm_registry r ON r.id = h.realm_id
        WHERE r.url =`,
    param(realmURL),
    `) AS hosted,
     COALESCE((SELECT epoch FROM realm_publicly_readable_prerender_epoch WHERE realm_url =`,
    param(realmURL),
    `), 0) AS epoch`,
  ])) as { hosted: boolean; epoch: number | string }[];
  return { hosted: Boolean(row?.hosted), epoch: Number(row?.epoch ?? 0) };
}

// Each realm's publicly readable prerender epoch, where it has moved from 0.
// What a caller who isn't signed in is served from a realm changes when its
// epoch moves, so a cache of what such a caller is served keys on these.
export async function readPubliclyReadablePrerenderEpochs(
  dbAdapter: DBAdapter,
  realmURLs: string[],
): Promise<Record<string, number>> {
  if (dbAdapter.kind !== 'pg' || realmURLs.length === 0) {
    return {};
  }
  let realms = addExplicitParens(
    separatedByCommas(realmURLs.map((url) => [param(url)])) as Expression,
  ) as Expression;
  let rows = (await query(dbAdapter, [
    'SELECT realm_url, epoch FROM realm_publicly_readable_prerender_epoch WHERE realm_url IN',
    ...realms,
    'ORDER BY realm_url',
  ])) as { realm_url: string; epoch: number | string }[];
  return Object.fromEntries(
    rows.map((row) => [row.realm_url, Number(row.epoch)]),
  );
}

// Stops every publicly readable prerender of the realm rendered before now from
// being served. The reconcile sweep renders them again.
export async function bumpPubliclyReadablePrerenderEpoch(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<void> {
  if (dbAdapter.kind !== 'pg') {
    return;
  }
  await query(dbAdapter, [
    `SELECT bump_publicly_readable_prerender_epoch(`,
    param(realmURL),
    `)`,
  ]);
}

// A `prerendered_html` HTML column as a caller who isn't signed in is served
// it, for a row aliased `alias` of a realm whose epoch is `epoch` (a number
// this process read, or a SQL expression): an instance row's publicly readable
// prerender while it is current, and nothing otherwise. A file row has only
// the realm's own rendering, which can draw cards the file links to that the
// caller may not read, so it is served nothing and renders in the browser as
// them.
export function publiclyReadablePrerenderColumn(
  alias: string,
  column:
    | 'isolated_html'
    | 'head_html'
    | 'atom_html'
    | 'embedded_html'
    | 'fitted_html'
    | 'deps'
    | 'captures',
  epoch: number | string,
): string {
  // A number is one this process read from the database, so it is written
  // into the statement rather than bound.
  let epochSQL = typeof epoch === 'number' ? String(Math.trunc(epoch)) : epoch;
  return `CASE WHEN ${alias}.type = 'file' THEN NULL WHEN ${publiclyReadablePrerenderIsServable(alias, epochSQL)} THEN ${alias}.publicly_readable_prerender_${column} END`;
}

// Whether the publicly readable prerender of a row aliased `alias` was made
// under the realm's current epoch, whatever it ended in.
export function publiclyReadablePrerenderIsCurrent(
  alias: string,
  epochSQL: string,
) {
  return `${alias}.publicly_readable_prerender_epoch = ${epochSQL}`;
}

function publiclyReadablePrerenderIsServable(alias: string, epochSQL: string) {
  return `${alias}.publicly_readable_prerender_status = 'rendered' AND ${publiclyReadablePrerenderIsCurrent(alias, epochSQL)}`;
}

// The realm's epoch, for a statement that joins
// `realm_publicly_readable_prerender_epoch` as `alias` on the row's realm.
export function joinedPubliclyReadablePrerenderEpoch(alias: string): string {
  return `COALESCE(${alias}.epoch, 0)`;
}

// Records the content of a realm's `realm.json` and of the policy card it
// names, as `fingerprint`, and bumps the realm's epoch when it differs from
// what was last recorded. The first record bumps only where the realm already
// holds publicly readable prerenders, since those were rendered under a policy
// nothing recorded. Returns whether it bumped.
export async function notePubliclyReadablePrerenderPolicyFingerprint(
  dbAdapter: DBAdapter,
  realmURL: string,
  fingerprint: string,
): Promise<boolean> {
  if (dbAdapter.kind !== 'pg') {
    return false;
  }
  let rows = (await query(dbAdapter, [
    `INSERT INTO realm_publicly_readable_prerender_epoch
       (realm_url, epoch, changed_at, policy_fingerprint)
     VALUES (`,
    param(realmURL),
    `, 0, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint,`,
    param(fingerprint),
    `)
     ON CONFLICT (realm_url) DO UPDATE
       SET epoch = realm_publicly_readable_prerender_epoch.epoch + 1,
           changed_at = EXCLUDED.changed_at,
           policy_fingerprint = EXCLUDED.policy_fingerprint
       WHERE realm_publicly_readable_prerender_epoch.policy_fingerprint
             IS DISTINCT FROM EXCLUDED.policy_fingerprint
     RETURNING epoch`,
  ])) as { epoch: number | string }[];
  if (rows.length === 0) {
    return false;
  }
  if (Number(rows[0].epoch) > 0) {
    return true;
  }
  let copies = await query(dbAdapter, [
    `SELECT 1 FROM prerendered_html WHERE realm_url =`,
    param(realmURL),
    `AND publicly_readable_prerender_status IS NOT NULL LIMIT 1`,
  ]);
  if (copies.length === 0) {
    return false;
  }
  await bumpPubliclyReadablePrerenderEpoch(dbAdapter, realmURL);
  return true;
}
