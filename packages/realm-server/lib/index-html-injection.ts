import type { DBAdapter } from '@cardstack/runtime-common';
import {
  publiclyReadablePrerenderColumn,
  publiclyReadablePrerenderIsCurrent,
  joinedPubliclyReadablePrerenderEpoch,
  query,
} from '@cardstack/runtime-common';
import { indexURLCandidates, pageRowExpressions } from './index-url-utils.ts';

// Prerendered markup read for a page, with the card or file it was read from:
// the candidates a page URL expands to can name more than one card (`foo.json`
// and `foo/index.json`), and whatever governs the markup is that card's.
export interface RetrievedMarkup {
  html: string | null;
  // For a read of the publicly readable prerender, how the page's card's
  // publicly readable prerender ended, when it was made under the realm's
  // current epoch (see `publicly-readable-prerender.ts`).
  publiclyReadablePrerenderStatus?: string | null;
  // The card or file whose row the markup came from; null when no row held
  // any.
  read: PageRead | null;
}

// The card or file a page's markup came from, as it is read: its URL, and
// whether it is read as a card or as a file. The row's type says which, not
// the URL, since a card's id can end in what looks like an extension
// (`/notes/release-2.0`).
export interface PageRead {
  url: URL;
  isCard: boolean;
}

// A card's row is keyed by its `.json` source and the card is read without
// the extension; a file is read by its own URL, extension and all.
export function matchedRead(
  row: { url?: string; type?: string } | undefined,
): PageRead | null {
  if (!row?.url) {
    return null;
  }
  let isCard = row.type === 'instance';
  return {
    url: new URL(isCard ? row.url.replace(/\.json$/, '') : row.url),
    isCard,
  };
}

// The markup of a page served on a host URL comes from the set its card was
// rendered in as a visitor who isn't signed in
// (`usePubliclyReadablePrerender`), since a page request there carries no
// session (see `publicly-readable-prerender.ts`). Only a copy made under the realm's current
// publicly readable prerender epoch is served; without one the page has no
// stored markup and renders in the browser as the visitor.
const PUBLICLY_READABLE_PRERENDER_EPOCH_JOIN = `LEFT JOIN realm_publicly_readable_prerender_epoch AS aa ON aa.realm_url = ph.realm_url`;
const PUBLICLY_READABLE_PRERENDER_EPOCH =
  joinedPubliclyReadablePrerenderEpoch('aa');

export async function retrieveHeadHTML({
  cardURL,
  dbAdapter,
  usePubliclyReadablePrerender = false,
  log,
}: {
  cardURL: URL;
  dbAdapter: DBAdapter;
  usePubliclyReadablePrerender?: boolean;
  log?: {
    debug: (...args: unknown[]) => void;
  };
}): Promise<RetrievedMarkup> {
  let candidates = indexURLCandidates(cardURL);

  log?.debug(
    `Head URL candidates for ${cardURL.href}: ${candidates.join(', ')}`,
  );

  if (candidates.length === 0) {
    log?.debug(`No head candidates for ${cardURL.href}`);
    return { html: null, read: null };
  }

  // The head HTML lives on prerendered_html; the boxel_index join scopes the
  // lookup to a live row serving the page (see `pageRowExpressions`) and
  // supplies the generation for logging.
  let headColumn = usePubliclyReadablePrerender
    ? publiclyReadablePrerenderColumn(
        'ph',
        'head_html',
        PUBLICLY_READABLE_PRERENDER_EPOCH,
      )
    : 'ph.head_html';
  let rows = await query(dbAdapter, [
    `
      SELECT ${headColumn} AS head_html, i.url AS url, i.type AS type, i.generation
      FROM boxel_index AS i
      JOIN prerendered_html AS ph
        ON ph.url = i.url AND ph.realm_url = i.realm_url AND ph.type = i.type
      ${usePubliclyReadablePrerender ? PUBLICLY_READABLE_PRERENDER_EPOCH_JOIN : ''}
      WHERE ${headColumn} IS NOT NULL
       AND i.is_deleted IS NOT TRUE
       AND
    `,
    ...pageRowExpressions(cardURL, 'i'),
    `
      ORDER BY i.generation DESC
      LIMIT 1
    `,
  ]);

  log?.debug('Head query result for %s', cardURL.href, rows);

  let headRow = rows[0] as
    | {
        head_html?: string | null;
        url?: string;
        type?: string;
        generation?: string | number;
      }
    | undefined;

  if (headRow?.head_html != null) {
    log?.debug(
      `Using head HTML from generation ${headRow.generation} for ${cardURL.href}`,
    );
  } else {
    log?.debug(`No head HTML returned from database for ${cardURL.href}`);
  }
  return {
    html: headRow?.head_html ?? null,
    read: matchedRead(headRow),
  };
}

export async function retrieveIsolatedHTML({
  cardURL,
  dbAdapter,
  usePubliclyReadablePrerender = false,
  log,
}: {
  cardURL: URL;
  dbAdapter: DBAdapter;
  usePubliclyReadablePrerender?: boolean;
  log?: {
    debug: (...args: unknown[]) => void;
  };
}): Promise<RetrievedMarkup> {
  let candidates = indexURLCandidates(cardURL);

  log?.debug(
    `Isolated URL candidates for ${cardURL.href}: ${candidates.join(', ')}`,
  );

  if (candidates.length === 0) {
    log?.debug(`No isolated candidates for ${cardURL.href}`);
    return { html: null, read: null };
  }

  // The isolated HTML lives on prerendered_html; the boxel_index join scopes
  // the lookup to a live row serving the page (see `pageRowExpressions`) and
  // supplies the generation for logging.
  // A read of the publicly readable prerender also reads how the page's
  // card's current publicly readable prerender ended
  // where it made no copy, so a card whose own code a visitor can't load is
  // told apart from one that has no copy yet.
  let isolatedColumn = usePubliclyReadablePrerender
    ? publiclyReadablePrerenderColumn(
        'ph',
        'isolated_html',
        PUBLICLY_READABLE_PRERENDER_EPOCH,
      )
    : 'ph.isolated_html';
  let rows = await query(dbAdapter, [
    `
      SELECT ${isolatedColumn} AS isolated_html, i.url AS url, i.type AS type, i.generation
      ${
        usePubliclyReadablePrerender
          ? `, CASE WHEN ph.type = 'instance' AND ${publiclyReadablePrerenderIsCurrent('ph', PUBLICLY_READABLE_PRERENDER_EPOCH)} THEN ph.publicly_readable_prerender_status END AS publicly_readable_prerender_status`
          : ''
      }
      FROM boxel_index AS i
      JOIN prerendered_html AS ph
        ON ph.url = i.url AND ph.realm_url = i.realm_url AND ph.type = i.type
      ${usePubliclyReadablePrerender ? PUBLICLY_READABLE_PRERENDER_EPOCH_JOIN : ''}
      WHERE ${
        usePubliclyReadablePrerender
          ? `(${isolatedColumn} IS NOT NULL OR (ph.type = 'instance' AND ${publiclyReadablePrerenderIsCurrent('ph', PUBLICLY_READABLE_PRERENDER_EPOCH)}))`
          : 'ph.isolated_html IS NOT NULL'
      }
        AND i.is_deleted IS NOT TRUE
        AND
      `,
    ...pageRowExpressions(cardURL, 'i'),
    `
      ORDER BY i.generation DESC
      LIMIT 1
    `,
  ]);

  log?.debug('Isolated query result for %s', cardURL.href, rows);

  let isolatedRow = rows[0] as
    | {
        isolated_html?: string | null;
        publicly_readable_prerender_status?: string | null;
        url?: string;
        type?: string;
        generation?: string | number;
      }
    | undefined;

  if (isolatedRow?.isolated_html != null) {
    log?.debug(
      `Using isolated HTML from generation ${isolatedRow.generation} for ${cardURL.href}`,
    );
  } else {
    log?.debug(`No isolated HTML returned from database for ${cardURL.href}`);
  }

  return {
    html: isolatedRow?.isolated_html ?? null,
    read: matchedRead(isolatedRow),
    ...(usePubliclyReadablePrerender
      ? {
          publiclyReadablePrerenderStatus:
            isolatedRow?.publicly_readable_prerender_status ?? null,
        }
      : {}),
  };
}

export function injectHeadHTML(indexHTML: string, headHTML: string): string {
  return indexHTML.replace(
    /(<meta[^>]+data-boxel-head-start[^>]*>)([\s\S]*?)(<meta[^>]+data-boxel-head-end[^>]*>)/,
    (_match, start, _content, end) => `${start}\n${headHTML}\n${end}`,
  );
}

export function injectIsolatedHTML(
  indexHTML: string,
  isolatedHTML: string,
): string {
  return indexHTML.replace(
    /(<script[^>]+id="boxel-isolated-start"[^>]*>\s*<\/script>)([\s\S]*?)(<script[^>]+id="boxel-isolated-end"[^>]*>\s*<\/script>)/,
    (_match, start, _content, end) => `${start}\n${isolatedHTML}\n${end}`,
  );
}

export function ensureSingleTitle(headHTML: string): string {
  if (/<title[\s>]/.test(headHTML)) {
    return headHTML;
  }
  return `<title>Boxel</title>\n${headHTML}`;
}
