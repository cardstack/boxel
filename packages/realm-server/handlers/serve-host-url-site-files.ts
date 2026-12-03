import type Koa from 'koa';
import { createHash } from 'crypto';
import {
  defaultRobotsTxt,
  hostRouteSitemap,
  HOST_ROUTES_RETRY_AFTER_SECONDS,
  HostRoutesReadError,
  logger,
  type HostRouteSitemapEntry,
} from '@cardstack/runtime-common';
import { fullRequestURL } from '../middleware/index.ts';
import { requestHostURL } from '../lib/realm-host-urls.ts';
import {
  findOrMountRealm,
  hasPublicPermissions,
  isRealmFilePath,
  type RealmRoutingDeps,
} from '../lib/realm-routing.ts';
import {
  HostRouteLookupError,
  visitorHostRouteLookups,
} from '../lib/host-route-lookups.ts';
import { ifNoneMatchMatches } from './serve-index.ts';

const log = logger('realm-server:host-routes');

// The files a crawler asks a site for, on a host URL: `sitemap.xml` and
// `robots.txt` at the host URL's root. A file the realm holds under either
// name is served as the realm serves it. Otherwise:
//
// - `sitemap.xml` lists each card the realm's host routes serve that a
//   visitor who isn't signed in can read, once, at its canonical address on
//   the realm's canonical host URL, whichever host URL the request came in
//   on (ADR 033 §1.4). The cards and their addresses come from the index,
//   as that visitor (`hostRouteSitemap`). A card the realm lets the visitor
//   read but not find with a search is listed only by a fixed route.
// - `robots.txt` allows every crawler and names the sitemap on the
//   canonical host URL, the one whose addresses are all on its own host.
//
// Both are answered on every host URL, also one under a path prefix, where
// a crawler doesn't look for a robots.txt.
export function createServeHostURLSiteFiles(
  deps: RealmRoutingDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function serveHostURLSiteFiles(ctxt, next) {
    let hostURL = requestHostURL(ctxt);
    if (!hostURL || (ctxt.method !== 'GET' && ctxt.method !== 'HEAD')) {
      return next();
    }
    let requestURL = fullRequestURL(ctxt);
    let realmPath = new URL(hostURL.realmURL).pathname;
    let file = requestURL.pathname.startsWith(realmPath)
      ? requestURL.pathname.slice(realmPath.length)
      : undefined;
    if (file !== 'sitemap.xml' && file !== 'robots.txt') {
      return next();
    }
    if (await isRealmFilePath(requestURL, deps)) {
      return next();
    }
    let siteURL = hostURL.canonicalHostURL ?? hostURL.hostURL;

    if (file === 'robots.txt') {
      ctxt.type = 'text/plain; charset=utf-8';
      ctxt.body = defaultRobotsTxt(`${siteURL}sitemap.xml`);
      return;
    }

    let realm = await findOrMountRealm(requestURL, deps);
    if (!realm) {
      return next();
    }
    let entries: HostRouteSitemapEntry[];
    try {
      let { routes } = await realm.getHostRoutes();
      let lookups = visitorHostRouteLookups({
        realm,
        visitorHeaders: ctxt.req.headers,
      });
      let sitemap = await hostRouteSitemap({
        routes,
        realmURL: new URL(realm.url),
        ...lookups,
        // A realm can let a visitor read cards and still refuse them a
        // search. The visitor can't list those cards then, so neither does
        // the sitemap: the refusal isn't an error that passes when tried
        // again.
        listCards: async (request) => {
          try {
            return await lookups.listCards(request);
          } catch (error) {
            if (error instanceof HostRouteLookupError && error.refused) {
              return { cards: [], complete: true };
            }
            throw error;
          }
        },
      });
      if (!sitemap.complete) {
        log.warn(
          `the sitemap of ${realm.url} lists ${sitemap.entries.length} addresses and leaves out the rest`,
        );
      }
      entries = sitemap.entries;
    } catch (error) {
      if (error instanceof HostRouteLookupError) {
        log.warn(`${ctxt.href} answers ${error.status}: ${error.message}`);
        ctxt.status = error.status;
        if (error.retryAfter) {
          ctxt.set('Retry-After', error.retryAfter);
        }
      } else if (error instanceof HostRoutesReadError) {
        log.warn(`${ctxt.href} answers 503: ${error.message}`);
        ctxt.status = 503;
        ctxt.set('Retry-After', HOST_ROUTES_RETRY_AFTER_SECONDS);
      } else {
        throw error;
      }
      ctxt.type = 'text';
      ctxt.body =
        ctxt.status === 429 ? 'Too Many Requests' : 'Service Unavailable';
      return;
    }

    let xml = sitemapXML(siteURL, entries);
    // The sitemap is validated by a hash of its body. It has no
    // Last-Modified: the newest card it lists can be removed, which would
    // move the time back, and a cache that compared dates would keep the
    // old sitemap.
    let etag = `"${createHash('sha256')
      .update(xml)
      .digest('base64url')
      .slice(0, 27)}"`;
    // A realm without public read can open its cards to visitors by
    // address, so two visitors can be listed different cards.
    let shared = await hasPublicPermissions(realm, deps);
    ctxt.set('ETag', etag);
    ctxt.set(
      'Cache-Control',
      `${shared ? 'public' : 'private'}, max-age=0, must-revalidate`,
    );
    if (ifNoneMatchMatches(ctxt.get('If-None-Match'), etag)) {
      ctxt.status = 304;
      return;
    }
    ctxt.type = 'application/xml; charset=utf-8';
    ctxt.body = xml;
  };
}

function sitemapXML(
  siteURL: string,
  entries: readonly HostRouteSitemapEntry[],
): string {
  let urls = entries.map(({ address, lastModified }) => {
    let loc = `<loc>${escapeXML(`${siteURL}${address.slice(1)}`)}</loc>`;
    let lastmod =
      lastModified !== undefined
        ? `<lastmod>${new Date(lastModified * 1000).toISOString()}</lastmod>`
        : '';
    return `  <url>${loc}${lastmod}</url>\n`;
  });
  return [
    `<?xml version="1.0" encoding="UTF-8"?>\n`,
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`,
    ...urls,
    `</urlset>\n`,
  ].join('');
}

function escapeXML(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
