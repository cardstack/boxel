import type Koa from 'koa';
import { createHash } from 'crypto';
import { JSDOM } from 'jsdom';
import { merge } from 'lodash-es';
import type {
  DBAdapter,
  HostRoute,
  HostRoutesValidation,
  HostRoutingRule,
  PrerenderedHtmlFormat,
  Realm,
} from '@cardstack/runtime-common';
import {
  CAPTURE_SERVING_PREFIXES,
  CLIENT_CLASS_HEADER,
  CLIENT_IP_HEADER,
  PRERENDERED_HTML_FORMATS,
  PREFIX_REALMS,
  RealmPaths,
  SCOPED_CSS_SERVING_PREFIX,
  foreignQueryParams,
  hasExtension,
  hasUnavailableRoutes,
  hostRouteCanonicalAddress,
  HOST_ROUTES_RETRY_AFTER_SECONDS,
  HostRoutesReadError,
  isCaptureServingPath,
  isHashedScopedCSSRequest,
  isRedirectRoutingRule,
  logger,
  param,
  query,
  resolveRedirectTarget,
  sanitizeHeadHTMLToString,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import { CONNECT_RETURN_PATH } from '@cardstack/runtime-common/connect-session';
import type { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import {
  ensureSingleTitle,
  injectHeadHTML,
  injectIsolatedHTML,
  retrieveHeadHTML,
  retrieveIsolatedHTML,
  type PageRead,
} from '../lib/index-html-injection.ts';
import { retrieveScopedCSS } from '../lib/retrieve-scoped-css.ts';
import { fullRequestURL } from '../middleware/index.ts';
import {
  findOrMountRealm,
  getPublishedRealmInfo,
  hasDynamicHostRoutes,
  hasPublicPermissions,
  isCardInstanceInError,
  isIndexedCardInstance,
  isRealmFilePath,
  matchHostRoutingRule,
  resolveDynamicHostRoute,
  unavailableRouteMayAnswerRequest,
  type RealmRoutingDeps,
  type ResolvedHostRoute,
} from '../lib/realm-routing.ts';
import {
  HostRouteLookupError,
  visitorHostRouteLookups,
} from '../lib/host-route-lookups.ts';
import type { RealmRegistryReconciler } from '../lib/realm-registry-reconciler.ts';
import {
  noteFixedHostRoute,
  withHostRouteTelemetry,
} from '../lib/host-route-telemetry.ts';
import {
  canonicalHostAddress,
  hostKey,
  requestHostURL,
} from '../lib/realm-host-urls.ts';
import { redirectToCanonicalHostURL } from '../lib/realm-host-urls-boundary.ts';
import type { HostURLDomains } from '../lib/realm-host-urls-domains.ts';
import { anonymousStatus } from '../lib/anonymous-home-page.ts';
import {
  prefixRealmURLsOf,
  type PrefixRealmSource,
} from '@cardstack/runtime-common/prefix-realm-network';

// The prerendered formats the host-mode page for the card or file at `readURL`
// serves data-only, asked of the realm holding it: the one the request was
// routed to where it holds it, and otherwise the one a routing rule pointed
// into. A card no realm holds is served no markup at all, since nothing can say
// which of its formats its type withholds.
async function unshareableFormatsForPage(
  readURL: URL,
  routedRealm: Realm | undefined,
  routingDeps: RealmRoutingDeps,
): Promise<PrerenderedHtmlFormat[]> {
  let realm = await realmHoldingPage(readURL, routedRealm, routingDeps);
  if (!realm) {
    return [...PRERENDERED_HTML_FORMATS];
  }
  return await realm.unshareableFormatsFor(inRealmSpelling(readURL, realm));
}

// The realm that holds the card or file at `readURL`: the one the request was
// routed to where it holds it, and otherwise the one a routing rule pointed
// into.
async function realmHoldingPage(
  readURL: URL,
  routedRealm: Realm | undefined,
  routingDeps: RealmRoutingDeps,
): Promise<Realm | undefined> {
  if (routedRealm) {
    let realmURL = new URL(routedRealm.url);
    realmURL.protocol = readURL.protocol;
    if (new RealmPaths(realmURL).inRealm(readURL)) {
      return routedRealm;
    }
  }
  return await findOrMountRealm(readURL, routingDeps);
}

// The request may arrive under a different protocol than the realm is mounted
// with, and the realm resolves a URL in its own spelling.
function inRealmSpelling(url: URL, realm: Realm): URL {
  let spelled = new URL(url);
  spelled.protocol = new URL(realm.url).protocol;
  return spelled;
}

// Whether a visitor who isn't signed in may read the card or file `read`
// names, as the realm that holds it answers. Public read in the realm's
// permissions admits every card, since a policy only widens them. Otherwise
// the realm is sent the read such a visitor's browser sends: no credentials,
// and the visitor's address headers, so the realm's policy admits, limits and
// refuses it as it would the visitor's own read. Nothing here evaluates a
// permission or a policy grant of its own.
async function visitorMayReadPage(
  read: PageRead,
  routedRealm: Realm | undefined,
  routingDeps: RealmRoutingDeps,
  visitorHeaders: Record<string, string | string[] | undefined>,
): Promise<boolean> {
  let realm = await realmHoldingPage(read.url, routedRealm, routingDeps);
  if (!realm) {
    return false;
  }
  if (await hasPublicPermissions(realm, routingDeps)) {
    return true;
  }
  let addressHeaders: Record<string, string> = {};
  for (let name of [CLIENT_IP_HEADER, CLIENT_CLASS_HEADER]) {
    let value = visitorHeaders[name];
    if (typeof value === 'string') {
      addressHeaders[name] = value;
    }
  }
  let accept = read.isCard
    ? SupportedMimeType.CardJson
    : SupportedMimeType.FileMeta;
  let status = await anonymousStatus(
    realm,
    inRealmSpelling(read.url, realm).href,
    accept,
    addressHeaders,
  );
  return status === 200;
}

// Whether `html` is the markup the prerenderer stores for a realm's default
// index card when the realm has not opted in to rendering it in full: a
// placeholder the host app replaces once it boots. It is not the page, so a
// host URL does not serve it. The placeholder is the whole markup, a
// prerender section whose one element is the index shell, so a card that
// only mentions or embeds the shell's attribute is still served.
function isDefaultIndexPlaceholder(html: string, doc: Document): boolean {
  let fragment = doc.createRange().createContextualFragment(html);
  let section = fragment.firstElementChild;
  let shell = section?.firstElementChild;
  return (
    fragment.childElementCount === 1 &&
    section?.matches('section[data-prerender]') === true &&
    section.childElementCount === 1 &&
    shell?.matches('div[data-boxel-realm-index]') === true
  );
}

// The Vite dev server injects the host's own stylesheets from JavaScript, so a
// prerendered page links them as one file the dev server serves
// (`devHostStyles` in the host's vite.config.mjs), which a module from the dev
// server removes at its first hot update. Only the dev server's index.html
// loads `/@vite/client`; a built host, served by `vite preview` or in
// production, links its stylesheets from index.html already and gets no link.
export function devHostStylesLinks(
  indexHTML: string,
  assetsURL: URL,
): string[] {
  if (!indexHTML.includes('/@vite/client')) {
    return [];
  }
  return [
    `<link rel="stylesheet" data-boxel-dev-host-styles href="${new URL('_dev-host-styles.css', assetsURL).href}" />`,
  ];
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;');
}

export type ServeIndexDeps = {
  serverURL: URL;
  assetsURL: URL;
  realms: Realm[];
  reconciler: RealmRegistryReconciler;
  dbAdapter: DBAdapter;
  matrixClient: MatrixClient;
  getIndexHTML: () => Promise<string>;
  /**
   * The server's own network, whose realm mappings say where each prefix
   * realm is served. The served index HTML carries that map to the host, and
   * `/_prefix-realms` carries the same map to every other client.
   */
  virtualNetwork: PrefixRealmSource;
  // The domains a host URL can be on, as the host URL resolver reads them.
  hostURLDomains: HostURLDomains;
  cardSizeLimitBytes: number;
  fileSizeLimitBytes: number;
  audioSizeLimitBytes: number;
  videoSizeLimitBytes: number;
};

export type ServeIndexHandlers = {
  serveIndex: (ctxt: Koa.Context, next: Koa.Next) => Promise<void>;
  serveHostApp: (ctxt: Koa.Context, next: Koa.Next) => Promise<void>;
  // The host app's page `serveHostApp` answers, which `/_standby`'s procedure
  // answers too (`realm-procedures/procedures/host-app-shell.ts`).
  hostAppShell: (requestURL: URL, onHostURL: boolean) => Promise<HostAppShell>;
  // Exposed for tests that exercise the index-HTML rewriting in
  // isolation. Same closure backs `serveIndex` / `serveHostApp` so the
  // production cache behaviour is preserved.
  retrieveIndexHTML: () => Promise<string>;
};

const log = logger('realm-server');
const headLog = logger('realm-server:head');
const isolatedLog = logger('realm-server:isolated');
const scopedCSSLog = logger('realm-server:scoped-css');
const hostRoutesLog = logger('realm-server:host-routes');
const hostURLCacheLog = logger('realm-server:host-url-cache');

// Whether an `If-None-Match` header names `etag`, weak or strong.
function ifNoneMatchMatches(ifNoneMatch: string, etag: string): boolean {
  return (
    ifNoneMatch === '*' ||
    ifNoneMatch
      .split(',')
      .some((tag) => tag.trim().replace(/^W\//, '') === etag)
  );
}

const REVALIDATE = 'max-age=0, must-revalidate';

// An <object>/<embed> load advertises text/html in its Accept header (the
// browser issues it as a frame-style navigation), but it is always embedding
// a document, never the app — answering with the shell boots the host app
// recursively inside the preview. Sec-Fetch-Dest is the only place these
// loads are distinguishable from an address-bar navigation (which carries
// `document` and must keep opening the app); browsers stamp it on requests
// to trustworthy origins (HTTPS and localhost). The distinction has to be
// drawn here on the server: service workers are spec-required to pass
// <object>/<embed> loads straight to the network without a fetch event, so
// no client-side layer ever sees these requests.
function isDocumentEmbedRequest(ctxt: Koa.Context): boolean {
  let destination = ctxt.header['sec-fetch-dest'];
  return destination === 'embed' || destination === 'object';
}

// Whether a request asks for the host app's page: a `HEAD`, or a request
// that accepts HTML, unless it is a document embed's load.
export function isHostAppPageRequest(ctxt: Koa.Context): boolean {
  if (isDocumentEmbedRequest(ctxt)) {
    return false;
  }
  return (
    ctxt.method === 'HEAD' ||
    (ctxt.header.accept ?? '').toLowerCase().includes('text/html')
  );
}

// The host app's page, as `hostAppShell` builds it.
export interface HostAppShell {
  html: string;
  // The request is on a host that a host URL could be on, but names neither
  // a host URL nor a realm: the page answers 404, uncached (ADR 033 §1.3).
  noSite: boolean;
}

// Answers the host app's page. The page still carries the app, which shows
// its not-found page where there is no site. That answer isn't stored, so a
// host URL added there later is served at once.
export function answerHostAppShell(
  ctxt: Koa.Context,
  { html, noSite }: HostAppShell,
): void {
  ctxt.type = 'html';
  ctxt.body = html;
  if (noSite) {
    ctxt.status = 404;
    ctxt.set('Cache-Control', 'no-store');
  }
}

// A capture URL — `{realm}_capture/…`, or the legacy `{realm}_screenshot/…`
// a stored URL may still carry — names bytes the realm serves (a
// PNG or a PDF), never a card the app could open. A tab navigation to one (a
// "Download PDF" link opened in a new tab) advertises text/html like any
// navigation, and the shell would boot the app against a URL that is not a
// card; the realm's own route serves the capture whatever the request
// accepts. GET only, matching the realm's dispatch: it serves captures on GET
// alone, so any other method falls through to the ordinary negotiation.
//
// The realm reserves `_capture/` only at its root (`isCaptureServingPath`
// on the realm-local path), so a nested `folder/_capture/card` is an
// ordinary card path that must keep opening the app. The path-segment test
// is a cheap pre-filter; the realm lookup that decides runs only for URLs
// that pass it.
async function isCaptureServingRequest(
  ctxt: Koa.Context,
  requestURL: URL,
  routingDeps: RealmRoutingDeps,
): Promise<boolean> {
  if (
    ctxt.method !== 'GET' ||
    !CAPTURE_SERVING_PREFIXES.some((prefix) =>
      requestURL.pathname.includes(`/${prefix}`),
    )
  ) {
    return false;
  }
  let realm = await findOrMountRealm(requestURL, routingDeps);
  if (!realm) {
    return false;
  }
  // Match on the request's protocol, as findOrMountRealm does: a realm
  // registered as https is still this request's realm behind a
  // TLS-terminating proxy that hands the server http.
  let realmURL = new URL(realm.url);
  realmURL.protocol = requestURL.protocol;
  let paths = new RealmPaths(realmURL);
  return (
    paths.inRealm(requestURL) && isCaptureServingPath(paths.local(requestURL))
  );
}

// A hashed scoped-CSS URL — `{realm}_scoped-css/<file>.md5-<hash>.glimmer-scoped.css`
// — names a stylesheet module the realm serves, never a card the app could
// open, so the shell has nothing to boot against it and the realm's route
// answers whatever the request accepts. Falling through matters beyond that
// tidiness: the realm serves this body with a year-long `immutable`
// `Cache-Control` and no `Vary: Accept`, which is only sound while the URL
// yields one body for every `Accept`. Were the shell to answer a `text/html`
// request for one of these, the same URL would have two bodies and a browser
// cache — which stores one variant per URL — could hold either for a year.
//
// The gate mirrors the realm's own dispatch: GET only, and the `_scoped-css/`
// prefix as well as the hashed filename shape, so a realm file whose name
// merely looks hashed keeps opening the app.
async function isScopedCSSServingRequest(
  ctxt: Koa.Context,
  requestURL: URL,
  routingDeps: RealmRoutingDeps,
): Promise<boolean> {
  if (
    ctxt.method !== 'GET' ||
    !requestURL.pathname.includes(`/${SCOPED_CSS_SERVING_PREFIX}`)
  ) {
    return false;
  }
  let realm = await findOrMountRealm(requestURL, routingDeps);
  if (!realm) {
    return false;
  }
  let realmURL = new URL(realm.url);
  realmURL.protocol = requestURL.protocol;
  let paths = new RealmPaths(realmURL);
  if (!paths.inRealm(requestURL)) {
    return false;
  }
  let localPath = paths.local(requestURL);
  return (
    localPath.startsWith(SCOPED_CSS_SERVING_PREFIX) &&
    isHashedScopedCSSRequest(localPath)
  );
}

export function createServeIndex(deps: ServeIndexDeps): ServeIndexHandlers {
  let {
    serverURL,
    assetsURL,
    dbAdapter,
    matrixClient,
    getIndexHTML,
    virtualNetwork,
    hostURLDomains,
    cardSizeLimitBytes,
    fileSizeLimitBytes,
    audioSizeLimitBytes,
    videoSizeLimitBytes,
  } = deps;

  let routingDeps: RealmRoutingDeps = {
    realms: deps.realms,
    reconciler: deps.reconciler,
    dbAdapter: deps.dbAdapter,
  };

  // Production cache of the rewritten index.html plus a short hash used
  // for ETag invalidation. Dev mode (assetsURL.hostname === 'localhost')
  // bypasses the cache so shell changes are reflected immediately.
  let promiseForIndexHTML: Promise<string> | undefined;
  let indexHTMLHash: string | undefined;

  async function retrieveIndexHTML(): Promise<string> {
    let isDev = assetsURL.hostname === 'localhost';

    if (!isDev && promiseForIndexHTML) {
      return promiseForIndexHTML;
    }

    let rewriteRealmURL = (url?: string) => {
      if (!url) {
        return url;
      }

      let parsed = new URL(url);
      return new URL(
        `${parsed.pathname}${parsed.search}${parsed.hash}`,
        serverURL,
      ).href;
    };

    let work = (async () => {
      let indexHTML = (await getIndexHTML()).replace(
        // Closing matches both HTML5-style `">` and Vite's XHTML-style `" />`
        // so the rewrite runs against both production build and Vite dev HTML.
        /(<meta name="@cardstack\/host\/config\/environment" content=")([^"].*?)("\s*\/?>)/,
        (_match, g1, g2, g3) => {
          let config = JSON.parse(decodeURIComponent(g2));

          if (config.publishedRealmBoxelSpaceDomain === 'localhost:4201') {
            // if this is the default, this needs to be the realm server’s host
            // to work in Matrix tests, since publishedRealmBoxelSpaceDomain is currently
            // the default domain for publishing a realm
            config.publishedRealmBoxelSpaceDomain = serverURL.host;
          }

          if (config.publishedRealmBoxelSiteDomain === 'localhost:4201') {
            // if this is the default, this needs to be the realm server’s host
            // to work in Matrix tests, since publishedRealmBoxelSiteDomain is currently
            // the default domain for publishing a realm
            config.publishedRealmBoxelSiteDomain = serverURL.host;
          }

          config = merge({}, config, {
            hostsOwnAssets: false,
            assetsURL: assetsURL.href,
            matrixURL: matrixClient.matrixURL.href.replace(/\/$/, ''),
            // The configured name of this realm server's Matrix server, which
            // can differ from the homeserver's hostname (ADR 004 §1.2).
            matrixServerName: matrixClient.serverName,
            realmServerURL: serverURL.href,
            // Stamp the deployed environment the host is running in so client
            // telemetry (and anything else) can report it, rather than the
            // Ember build mode. Falls back to whatever the build baked in when
            // this server has no REALM_SENTRY_ENVIRONMENT (e.g. local dev).
            hostedEnvironment:
              process.env.REALM_SENTRY_ENVIRONMENT ||
              config.hostedEnvironment ||
              'local',
            // The realm-list property each prefix realm is named by, rewritten
            // from the one declaration. Hand listing these is how a realm gets
            // added to the declaration and missed here — which ships worse
            // than an absent prefix, because the host keeps the build-time URL
            // while the realm-server serves that realm somewhere else. `merge`
            // ignores undefined sources, so a realm absent from the served
            // config stays absent.
            ...Object.fromEntries(
              PREFIX_REALMS.map(({ hostConfigKey }) => [
                hostConfigKey,
                rewriteRealmURL(
                  (config as Record<string, string | undefined>)[hostConfigKey],
                ),
              ]),
            ),
            cardSizeLimitBytes,
            fileSizeLimitBytes,
            audioSizeLimitBytes,
            videoSizeLimitBytes,
            publishedRealmDomainOverrides:
              process.env.PUBLISHED_REALM_DOMAIN_OVERRIDES ??
              config.publishedRealmDomainOverrides,
          });
          // The served-at map the host registers its prefixes from, read off
          // this server's own network so it is the same map `/_prefix-realms`
          // serves every other client: where this server was told to serve
          // each prefix realm, not where the host's build guessed it would be.
          // Assigned rather than merged: `merge` is deep, and would keep any
          // prefix the build lists and this server does not register, at the
          // build's own origin.
          config.prefixRealmURLs = prefixRealmURLsOf(virtualNetwork);
          return `${g1}${encodeURIComponent(JSON.stringify(config))}${g3}`;
        },
      );

      indexHTML = indexHTML.replace(/(src|href)="\//g, `$1="${assetsURL.href}`);

      // Strip any static favicon/apple-touch-icon links from the base HTML
      // since these are now dynamically injected between the head markers
      indexHTML = indexHTML
        .replace(/<link[^>]*\brel="icon"[^>]*\/?>/gi, '')
        .replace(/<link[^>]*\brel="apple-touch-icon"[^>]*\/?>/gi, '');

      // Recompute the hash in dev mode (where index.html is not cached) so
      // that changes to the shell are reflected in the ETag.
      if (!indexHTMLHash || isDev) {
        let { createHash } = await import('crypto');
        indexHTMLHash = createHash('md5')
          .update(indexHTML)
          .digest('hex')
          .slice(0, 8);
      }

      return indexHTML;
    })();

    if (!isDev) {
      promiseForIndexHTML = work;
      // If the work rejects, clear the cache so the next request retries
      // instead of awaiting a permanently-rejected (or pending) promise.
      work.catch(() => {
        promiseForIndexHTML = undefined;
      });
    }

    return work;
  }

  function defaultIconLinks(): string[] {
    let faviconURL = new URL('boxel-favicon.png', assetsURL).href;
    let webclipURL = new URL('boxel-webclip.png', assetsURL).href;
    return [
      `<link href="${faviconURL}" rel="icon" />`,
      `<link href="${webclipURL}" rel="apple-touch-icon" />`,
    ];
  }

  // Whether a request is on a host that a host URL could be on (a Space
  // subdomain, a site name or a custom domain), but names no host URL. When
  // it names no realm either, the host is no site, and its page answers 404
  // (ADR 033 §1.3). Each caller looks up the realm, since one already has.
  let isOnHostURLDomain = (ctxt: Koa.Context, requestURL: URL) =>
    !requestHostURL(ctxt) &&
    hostURLDomains.mayHaveHostURLs(hostKey(requestURL));

  // The page still carries the app, which shows its not-found page. It isn't
  // stored, so a host URL added there later is served at once.
  let answerNoSite = (ctxt: Koa.Context) => {
    ctxt.status = 404;
    ctxt.set('Cache-Control', 'no-store');
  };

  let serveRoutedIndex = async (ctxt: Koa.Context, next: Koa.Next) => {
    // Derive the request URL via fullRequestURL so the protocol honors
    // `x-forwarded-proto` from a TLS-terminating proxy (ALB/Traefik), matching
    // the rest of the request pipeline. Building it from the raw `ctxt.protocol`
    // yields `http` behind such a proxy, which makes the published-realm module
    // probe (isIndexedCardInstance → hasExtensionlessSourceModule) throw on the
    // http-vs-https mismatch and mis-serve a module URL as the HTML page.
    let requestURL = fullRequestURL(ctxt);

    // The host URL the request came in on, when it came in on one. The realm
    // is then served as a site: its routing rules apply, and each page is
    // server-rendered when a visitor who isn't signed in may read its card
    // (see below). `resolveHostURLs` has already made `requestURL` name the
    // realm's URL, and `translateAtHostURLs` translates the response back.
    let hostURL = requestHostURL(ctxt);

    // Boxel Connect's return page (ADR 052): the site's host app takes the
    // connect code from the address there. It is no card's page, so it is
    // answered with the app itself, never by a route of the realm.
    if (
      hostURL &&
      (ctxt.method === 'GET' || ctxt.method === 'HEAD') &&
      (ctxt.header.accept ?? '').toLowerCase().includes('text/html') &&
      requestURL.href === new URL(CONNECT_RETURN_PATH, hostURL.realmURL).href
    ) {
      ctxt.type = 'html';
      ctxt.set('Cache-Control', 'no-store');
      ctxt.set('Referrer-Policy', 'no-referrer');
      ctxt.body = injectHeadHTML(
        await retrieveIndexHTML(),
        `<title>Boxel</title>\n${defaultIconLinks().join('\n')}`,
      );
      return;
    }

    // The request's route lookups, one set per realm, so the searches the
    // request makes share their definition reads.
    let routeLookups = new Map<
      Realm,
      ReturnType<typeof visitorHostRouteLookups>
    >();
    let lookupsFor = (realm: Realm) => {
      let lookups = routeLookups.get(realm);
      if (!lookups) {
        lookups = visitorHostRouteLookups({
          realm,
          visitorHeaders: ctxt.req.headers,
        });
        routeLookups.set(realm, lookups);
      }
      return lookups;
    };
    // The request's resolution through its realm's dynamic host routes, run
    // at most once: the generic-Accept gate below may need it before the
    // page is built.
    let dynamicResolution: Promise<ResolvedHostRoute | undefined> | undefined;
    let resolveDynamic = (realm: Realm, routes: readonly HostRoute[]) =>
      (dynamicResolution ??= resolveDynamicHostRoute(
        requestURL,
        realm,
        routes,
        lookupsFor(realm),
      ));
    // Whether `url` is a card's own path, or names a file of the realm, as
    // this request may learn it. On a host URL, the index and the realm's
    // directory are not enough: a path counts only where a visitor who isn't
    // signed in may read the card or file there, so that a realm without
    // public read answers a path that holds something the visitor can't read
    // as it answers a path that holds nothing. Each path is checked at most
    // once per request, whatever its query string.
    let visitorMayRead = (read: PageRead) =>
      visitorMayReadPage(read, undefined, routingDeps, ctxt.req.headers);
    let cardPathChecks = new Map<string, Promise<boolean>>();
    let isCardPath = (url: URL) => {
      let key = new URL(url.pathname, url).href;
      let check = cardPathChecks.get(key);
      if (!check) {
        check = (async () =>
          (await isIndexedCardInstance(url, routingDeps)) &&
          (!hostURL || (await visitorMayRead({ url, isCard: true }))))();
        cardPathChecks.set(key, check);
      }
      return check;
    };
    let isFilePath = async (url: URL) =>
      (await isRealmFilePath(url, routingDeps)) &&
      (!hostURL || (await visitorMayRead({ url, isCard: false })));

    // Whether a page on a host URL is the same for every caller, so a shared
    // cache may keep it. It is not when the request is signed in, or when a
    // realm it reads lacks public read: the routed realm's dynamic routes
    // and path checks then run as the visitor, and a policy grant that
    // admits the markup limits and blocks callers by address, so two
    // visitors can get two different pages.
    let sameForEveryCaller = async (
      reads: (PageRead | null)[],
    ): Promise<boolean> => {
      if (ctxt.get('Authorization')) {
        return false;
      }
      let routed = await findOrMountRealm(requestURL, routingDeps);
      if (!(await hasPublicPermissions(routed, routingDeps))) {
        return false;
      }
      for (let read of reads) {
        if (!read) {
          continue;
        }
        let realm = await realmHoldingPage(read.url, routed, routingDeps);
        if (!(await hasPublicPermissions(realm, routingDeps))) {
          return false;
        }
      }
      return true;
    };

    // The realm's host routes for this request, read at most once. They are
    // the tree the realm's last index validated and stored, so reading them
    // never waits for a type's definition.
    let requestHostRoutes: Promise<HostRoutesValidation> | undefined;
    let hostRoutesFor = (realm: Realm) =>
      (requestHostRoutes ??= realm.getHostRoutes());
    // For a generic-Accept request of a path that is no card's own and no
    // fixed route's: whether a dynamic route answers it, with a card, a
    // redirect or an error, so it gets what a browser gets. A path that
    // names a file of the realm (a module import asks for one this way) is
    // left to the realm.
    let dynamicRouteAnswers = async () => {
      let realm = await findOrMountRealm(requestURL, routingDeps);
      if (
        !realm ||
        (!hostURL && !(await hasPublicPermissions(realm, routingDeps)))
      ) {
        return false;
      }
      let validation = await hostRoutesFor(realm);
      let { routes } = validation;
      // A path that only a route dropped for an unreadable type matches gets
      // the 503 a browser gets.
      let unavailableMayAnswer = unavailableRouteMayAnswerRequest(
        requestURL,
        realm,
        validation,
      );
      if (
        (!unavailableMayAnswer && !hasDynamicHostRoutes(routes)) ||
        (await isRealmFilePath(requestURL, routingDeps))
      ) {
        return false;
      }
      if (unavailableMayAnswer) {
        return true;
      }
      let resolution = (await resolveDynamic(realm, routes))?.resolution;
      return !!resolution && resolution.kind !== 'nothing';
    };

    if (
      isDocumentEmbedRequest(ctxt) ||
      (await isCaptureServingRequest(ctxt, requestURL, routingDeps)) ||
      (await isScopedCSSServingRequest(ctxt, requestURL, routingDeps))
    ) {
      // Fall through to the realm, which serves the file's (capture's, or
      // stylesheet's) own bytes and lets its content type decide what the
      // browser renders.
      return next();
    }
    let acceptHeader = ctxt.header.accept ?? '';
    let lowerAcceptHeader = acceptHeader.toLowerCase();
    let includesVndMimeType = lowerAcceptHeader.includes('application/vnd.');
    let includesHtmlMimeType = lowerAcceptHeader.includes('text/html');

    // Track published realm info from routing checks to avoid redundant
    // DB queries in the ETag logic below.
    let publishedRealmInfo: { lastPublishedAt: string | null } | null = null;
    let publishedRealmInfoFetched = false;

    if (includesHtmlMimeType) {
      if (includesVndMimeType) {
        publishedRealmInfo = await getPublishedRealmInfo(
          requestURL,
          routingDeps,
        );
        publishedRealmInfoFetched = true;

        if (publishedRealmInfo || hostURL) {
          return next();
        }
      }
    } else {
      if (includesVndMimeType) {
        return next();
      }

      if (hasExtension(requestURL.pathname)) {
        return next();
      }

      publishedRealmInfo = await getPublishedRealmInfo(requestURL, routingDeps);
      publishedRealmInfoFetched = true;

      if (!publishedRealmInfo && !hostURL) {
        return next();
      }

      // For published realms and host URLs with generic Accept headers (like
      // */*), we need to distinguish card URLs from module URLs. Module
      // imports (e.g., "./person") resolve to URLs without extensions and
      // would incorrectly get HTML served. Only serve HTML if:
      // 1. This is a directory index request (path ends with /), OR
      // 2. The URL corresponds to an indexed card instance
      let isIndexRequest = requestURL.pathname.endsWith('/');
      if (!isIndexRequest) {
        let cardURL = requestURL;
        if (!(await isCardPath(cardURL))) {
          // A bare routed sub-path (e.g. /pricing) is not itself an indexed
          // card instance — its host routing rule maps it to a card that
          // lives elsewhere (e.g. /pages/pricing). Only fall through to the
          // module resolver (→ 404) when the path also matches no routing
          // rule. Without this, the bare form 404s while the trailing-slash
          // form — which skips this gate via isIndexRequest — renders.
          //
          // The rule match is additionally gated on public read: consulting
          // the routing map for a non-public realm would leak which bare
          // paths are configured routes via the 200-vs-404 difference (a real
          // route falls through to the generic 200 shell, a non-route 404s).
          // Requiring public read makes routed and non-routed bare paths
          // behave identically (both next() → 404) on a non-public realm.
          // A host URL serves the realm as a site, whose routes are its
          // addresses, so there the rule match needs no public read.
          let matchedRule = await matchHostRoutingRule(requestURL, routingDeps);
          if (matchedRule) {
            if (
              !hostURL &&
              !(await hasPublicPermissions(matchedRule.realm, routingDeps))
            ) {
              return next();
            }
          } else if (!(await dynamicRouteAnswers())) {
            return next();
          }
        }
      }
    }

    // A page on a host URL that isn't the realm's canonical host URL answers
    // a temporary redirect to the same address on the canonical host URL
    // (ADR 033 §1.4). Stored HTML is rendered against the canonical host URL
    // (§1.8), and a root-relative link in it names the canonical host URL's
    // path prefix, which the response translation can't tell from any other
    // path. Only a page is redirected: a request this handler passes on, for
    // a card's JSON, its source, a module or a search, is served on every
    // host URL. The page's own redirects and routes are left to the
    // canonical host URL, so the visitor is redirected at most once here.
    if (hostURL && (ctxt.method === 'GET' || ctxt.method === 'HEAD')) {
      let canonical = canonicalHostAddress(requestURL, hostURL);
      if (canonical) {
        redirectToCanonicalHostURL(ctxt, canonical);
        return;
      }
    }

    // If this is a /connect iframe request, is the origin a valid published realm?
    let connectMatch = ctxt.request.path.match(/\/connect\/(.+)$/);

    if (connectMatch) {
      try {
        let originParameter = new URL(decodeURIComponent(connectMatch[1])).href;

        let publishedRealms = await query(dbAdapter, [
          `SELECT url FROM realm_registry WHERE kind = 'published' AND url LIKE `,
          param(`${originParameter}%`),
        ]);

        if (publishedRealms.length === 0) {
          ctxt.status = 404;
          ctxt.body = `Not Found: No published realm found for origin ${originParameter}`;

          log.debug(
            `Ignoring /connect request for origin ${originParameter}: no matching published realm`,
          );

          return;
        }

        ctxt.set(
          'Content-Security-Policy',
          `frame-ancestors ${originParameter}`,
        );
      } catch (error) {
        ctxt.status = 400;
        ctxt.body = 'Bad Request';

        log.info(`Error processing /connect request: ${error}`);

        return;
      }
    }

    ctxt.type = 'html';

    // Permit the JS Self-Profiling API so client-telemetry's Tier-2 wedge
    // stack sampling can run. Harmless for documents that never construct a
    // Profiler, and ignored by browsers that don't support the policy.
    ctxt.set('Document-Policy', 'js-profiling');

    // Resolve the realm once and reuse it for the permissions check and the
    // routing-map lookup below. `findOrMountRealm` can fall back to a DB probe
    // when the in-memory registry is cold, so we don't want to pay that cost
    // more than necessary on the hot HTML path.
    let routedRealm = await findOrMountRealm(requestURL, routingDeps);

    let cardURL = requestURL;
    let isIndexRequest = requestURL.pathname.endsWith('/');
    if (isIndexRequest) {
      cardURL = new URL('index', requestURL);
    }

    // Retrieve index HTML early so the shell hash is available for ETag.
    // This is memoized in production, so it's cheap after the first call.
    let indexHTML = await retrieveIndexHTML();

    // For published realms, support HTTP caching via ETag.
    // The ETag includes both last_published_at and a hash of the host app
    // shell, so a deploy that changes index.html invalidates cached responses.
    if (!publishedRealmInfoFetched) {
      publishedRealmInfo = await getPublishedRealmInfo(requestURL, routingDeps);
    }
    // A page on a host URL is validated only by the hash of the page as
    // built (see below), never by this publish-time tag, which would answer
    // a 304 before the page and its access decisions are worked out.
    let lastPublishedAt = hostURL
      ? undefined
      : publishedRealmInfo?.lastPublishedAt;
    let etag =
      lastPublishedAt && indexHTMLHash
        ? `"${lastPublishedAt}-${indexHTMLHash}"`
        : null;

    if (etag) {
      if (ifNoneMatchMatches(ctxt.get('If-None-Match'), etag)) {
        ctxt.status = 304;
        ctxt.set('ETag', etag);
        ctxt.set('Cache-Control', 'public, max-age=0, must-revalidate');
        ctxt.vary('Accept');
        // The shell is withheld from document embeds (see
        // isDocumentEmbedRequest), so a cached copy must not satisfy them.
        ctxt.vary('Sec-Fetch-Dest');
        return;
      }
    }
    // A realm without public read is served the bare shell, and renders in
    // the browser as the visitor. On a host URL the realm is served as a
    // site instead: its routing rules apply whatever its permissions, as
    // they are the site's addresses, and each page's stored markup is
    // served only where a visitor who isn't signed in may read its card.
    if (!hostURL && !(await hasPublicPermissions(routedRealm, routingDeps))) {
      ctxt.body = injectHeadHTML(
        indexHTML,
        `<title>Boxel</title>\n${defaultIconLinks().join('\n')}`,
      );
      if (!routedRealm && isOnHostURLDomain(ctxt, requestURL)) {
        answerNoSite(ctxt);
      }
      return;
    }

    // CS-10055: host routing rules in the realm config can map a bare path
    // (e.g. /whitepaper) to a target card. This runs AFTER the public-
    // permission gate above so a non-public realm never has its routing map
    // consulted — otherwise the canonical redirect below would disclose that
    // a private routed path exists to an unauthenticated caller. A realm on a
    // host URL is the exception the gate makes: its routes are the site's
    // published addresses. The map is
    // also written into the @cardstack/host/config/environment meta tag
    // further down so the SPA can resolve the path post-hydration.
    let routingMap: HostRoutingRule[] = routedRealm
      ? await routedRealm.getHostRoutingMap()
      : [];
    let fixedRouteMatched = false;
    if (routingMap.length > 0) {
      // The match and its canonical form live once, in matchHostRoutingRule.
      let matched = await matchHostRoutingRule(requestURL, routingDeps);
      if (matched) {
        // Recorded here, where the route answers, and not in the
        // generic-Accept gate above, which can match a rule and still pass
        // the request on.
        noteFixedHostRoute(
          matched.realm.url,
          matched.requestPath,
          matched.rule,
        );
        if (isRedirectRoutingRule(matched.rule)) {
          // A declared redirect rule. Redirect straight to the
          // declared target from either trailing-slash form of the
          // matched path — canonicalizing first would cost the client a
          // second hop for no benefit. `resolveRedirectTarget` is shared
          // with the routing map injected further down, so the URL a
          // full-page visitor is sent to and the one an in-app
          // transition resolves cannot drift apart. The request's query
          // string carries over unless the target declares its own —
          // minus the host app's own params, which a redirect has no
          // business handing on: the target may be an external site, and
          // `sid` / `clientSecret` are password-reset tokens. The SPA
          // drops the same list on its in-app navigation.
          let { redirectTo, statusCode } = matched.rule;
          let target = routeRedirectTarget(
            redirectTo,
            matched.realm.url,
            requestURL,
          );
          ctxt.redirect(target.href);
          ctxt.status = statusCode;
          return;
        }
        // Canonicalize the URL. A rule declared as '/pricing' matches both
        // '/pricing' and '/pricing/' (RealmPaths.local strips trailing
        // slashes); the canonical form is the realm mount pathname joined
        // with the rule's declared path — so the realm-root rule '/' keeps
        // its trailing slash while a sub-path rule has none. Redirect any
        // other form with a 308 so bookmarks, shared links and crawlers
        // converge on one URL, and so relative links in the served HTML
        // resolve against a stable document base (a trailing slash shifts
        // that base and breaks './'-relative hrefs in the prerendered page).
        if (requestURL.pathname !== matched.canonicalPathname) {
          ctxt.redirect(
            new URL(matched.canonicalPathname + requestURL.search, requestURL)
              .href,
          );
          ctxt.status = 308;
          return;
        }
        // Rewrite cardURL so the head/isolated/scoped CSS fetched below
        // render the routed target.
        cardURL = new URL(matched.rule.id);
        fixedRouteMatched = true;
      }
    }

    // When no fixed route matches, a realm with dynamic routes (card id
    // templates, field matches, routes and redirects with `:name` segments,
    // child routes) resolves the path through all of its validated routes.
    // The lookups run as the visitor, against the live realm, so a route
    // resolves only to a card the visitor's own card request would get.
    let hostRoutesValidation: HostRoutesValidation | undefined = routedRealm
      ? await hostRoutesFor(routedRealm)
      : undefined;
    let hostRoutes: readonly HostRoute[] = hostRoutesValidation?.routes ?? [];
    let dynamicRoutes = hasDynamicHostRoutes(hostRoutes);
    let notFound = false;
    // Whether a dynamic route matched the path and it resolved to nothing.
    let matchedNothing = false;
    // The serve rule for a path a dynamic route resolved, added to the
    // routing map this response injects. The host app resolves its first
    // render from that map synchronously, so without it the app would load
    // the path as a card URL and replace the served card with a not-found
    // page.
    let dynamicServeRule: { path: string; id: string } | undefined;
    if (!fixedRouteMatched && dynamicRoutes && routedRealm) {
      let resolved = await resolveDynamic(routedRealm, hostRoutes);
      let resolution = resolved?.resolution;
      if (resolved && resolution) {
        hostRoutesLog.debug(
          `resolved ${requestURL.pathname} to ${resolution.kind}: ${JSON.stringify(
            resolution.trace,
          )}`,
        );
      }
      if (resolved && resolution?.kind === 'redirect') {
        // As for a fixed redirect: straight to the target from either
        // trailing-slash form.
        let target = routeRedirectTarget(
          resolution.location,
          routedRealm.url,
          requestURL,
        );
        ctxt.redirect(target.href);
        ctxt.status = resolution.statusCode;
        return;
      }
      // While a route is dropped because its type couldn't be read, the
      // tree may be missing the card's canonical route, and a later route
      // would look canonical, so the alias serves its card at its own path
      // instead of sending the visitor to that route.
      if (
        resolved &&
        resolution?.kind === 'alias' &&
        !hasUnavailableRoutes(hostRoutesValidation!)
      ) {
        let target = await canonicalRedirectTarget({
          from: 'alias',
          requestURL,
          realm: routedRealm,
          routes: hostRoutes,
          cardHref: resolution.cardHref,
          servedPathname: resolved.canonicalPathname,
          lookups: lookupsFor(routedRealm),
        });
        if (target) {
          ctxt.redirect(target.href);
          ctxt.status = resolution.statusCode;
          return;
        }
      }
      let lookupError: { error: unknown } | undefined =
        resolution?.kind === 'error' ? { error: resolution.error } : undefined;
      if (
        resolved &&
        !lookupError &&
        (resolution?.kind === 'card' || resolution?.kind === 'alias')
      ) {
        // An alias whose card has no other address it can be sent to serves
        // its card here.
        if (requestURL.pathname !== resolved.canonicalPathname) {
          ctxt.redirect(
            new URL(resolved.canonicalPathname + requestURL.search, requestURL)
              .href,
          );
          ctxt.status = 308;
          return;
        }
        cardURL = new URL(resolution.cardHref);
        dynamicServeRule = {
          path: resolved.canonicalPathname,
          id: resolution.cardHref,
        };
      }
      if (lookupError) {
        // A failed or refused lookup is never answered as not found, so a
        // crawler keeps the page.
        let { error } = lookupError;
        let status = error instanceof HostRouteLookupError ? error.status : 503;
        hostRoutesLog.warn(
          `host route lookup for ${requestURL.href} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        ctxt.status = status;
        if (error instanceof HostRouteLookupError && error.retryAfter) {
          ctxt.set('Retry-After', error.retryAfter);
        }
        ctxt.type = 'text';
        ctxt.body =
          status === 429 ? 'Too Many Requests' : 'Service Unavailable';
        return;
      }
      if (resolution?.kind === 'nothing' && resolution.trace.length > 0) {
        matchedNothing = true;
      }
    }
    // On a host URL, a card's own path answers 302 to the card's canonical
    // address, so old links and pasted card URLs reach the address the site
    // links to. It is a 302, not a 301, because a browser keeps a 301: the
    // card's own path is stable, but its address moves when a route or a
    // value changes, and a kept redirect would then send the visitor to an
    // address that no longer serves the card. A card no route fits is served
    // at its own path, as is every card off a host URL. The reverse lookup of a card id template or a
    // fixed card route reads only the path; a field match searches for the
    // card only once the path is known to be a card's own, and an address is
    // checked against the card it serves only then too. While a route is
    // dropped because its type couldn't be read, the card is served at its
    // own path, as an alias serves it.
    if (
      hostURL &&
      routedRealm &&
      hostRoutesValidation &&
      hostRoutes.length > 0 &&
      !fixedRouteMatched &&
      !dynamicServeRule &&
      !isIndexRequest &&
      !hasUnavailableRoutes(hostRoutesValidation)
    ) {
      let ownCardURL = new URL(cardURL.pathname, cardURL);
      let isOwnCardPath = () => isCardPath(ownCardURL);
      let lookups = lookupsFor(routedRealm);
      let target = await canonicalRedirectTarget({
        from: 'card path',
        requestURL,
        realm: routedRealm,
        routes: hostRoutes,
        cardHref: ownCardURL.href,
        servedPathname: requestURL.pathname,
        lookups: {
          ...lookups,
          findCard: async (request) =>
            (await isOwnCardPath()) ? lookups.findCard(request) : undefined,
        },
        mayRedirect: isOwnCardPath,
      });
      if (target) {
        ctxt.redirect(target.href);
        ctxt.status = 302;
        return;
      }
    }

    // A path some route matched that resolved to nothing answers 404, unless
    // it is a card's own path or names a file of the realm, which are still
    // served there. A path that a route dropped because its type couldn't
    // be read may answer gets 503 rather than not found, so a crawler or a
    // CDN keeps the page: the realm's next index may route it. A path no
    // route matched at all is served as it was before routes.
    let unavailableMayAnswer =
      !fixedRouteMatched &&
      !dynamicServeRule &&
      !!routedRealm &&
      !!hostRoutesValidation &&
      unavailableRouteMayAnswerRequest(
        requestURL,
        routedRealm,
        hostRoutesValidation,
      );
    if (
      (matchedNothing || unavailableMayAnswer) &&
      !(await isCardPath(cardURL)) &&
      !(await isFilePath(requestURL))
    ) {
      if (unavailableMayAnswer) {
        hostRoutesLog.warn(
          `${requestURL.href} answers 503: a host route that may answer it is dropped because its type could not be read`,
        );
        ctxt.status = 503;
        ctxt.set('Retry-After', HOST_ROUTES_RETRY_AFTER_SECONDS);
        ctxt.type = 'text';
        ctxt.body = 'Service Unavailable';
        return;
      }
      notFound = true;
    }

    // The card the realm's routing rules name as the 404 page (the rule
    // with the path `404`). A not-found page is that card's stored markup,
    // served under the same checks as any page's, with status 404. The host
    // app is told the card on every page of the realm, so a path it finds
    // nothing at shows the same card. A realm that names none gets the app's
    // own not-found page.
    let notFoundCardURL = hostRoutesValidation?.statusCards?.['404'];
    if (notFound && notFoundCardURL) {
      cardURL = new URL(notFoundCardURL);
    }

    let readMarkup = (url: URL) => {
      headLog.debug(`Fetching head HTML for ${url.href}`);
      isolatedLog.debug(`Fetching isolated HTML for ${url.href}`);
      scopedCSSLog.debug(`Fetching scoped CSS for ${url.href}`);
      // A page on a host URL is served the set its card was rendered in as a
      // visitor who isn't signed in, since a page request there carries no
      // session (see `publicly-readable-prerender.ts`).
      let usePubliclyReadablePrerender = Boolean(hostURL);
      return Promise.all([
        retrieveHeadHTML({
          cardURL: url,
          dbAdapter,
          usePubliclyReadablePrerender,
          log: headLog,
        }),
        retrieveIsolatedHTML({
          cardURL: url,
          dbAdapter,
          usePubliclyReadablePrerender,
          log: isolatedLog,
        }),
        retrieveScopedCSS({
          cardURL: url,
          dbAdapter,
          usePubliclyReadablePrerender,
          log: scopedCSSLog,
        }),
      ]);
    };

    // The card the rule with the path `500` names is the page for a card
    // that failed to render. On a host URL, a page whose card is in an error
    // state in the index is that card's stored markup, served under the same
    // checks, with status 500. The failed card counts only where the visitor
    // may read it, so a card the visitor can't read answers as it does
    // without the rule. A realm that names no 500 page is served as before.
    // The check runs beside the read of the page's own markup, so a page
    // that did not fail waits for no extra round trip; only a failed page
    // reads markup a second time, for the 500 page's card.
    let errorCardURL = hostURL
      ? hostRoutesValidation?.statusCards?.['500']
      : undefined;
    let pageCardURL = cardURL;
    let [markup, inError] = await Promise.all([
      readMarkup(pageCardURL),
      errorCardURL && !notFound
        ? isCardInstanceInError(pageCardURL, routingDeps)
        : false,
    ]);
    let failed = false;
    if (
      errorCardURL &&
      inError &&
      (await visitorMayRead({ url: pageCardURL, isCard: true }))
    ) {
      hostRoutesLog.debug(
        `${requestURL.href} answers 500: its card ${pageCardURL.href} is in an error state`,
      );
      failed = true;
      cardURL = new URL(errorCardURL);
      markup = await readMarkup(cardURL);
    }
    // A card whose own code a visitor who isn't signed in may not load has no
    // copy rendered as one, and on a host URL its page answers as not found,
    // as the card does to such a visitor once the app takes over.
    if (
      hostURL &&
      !notFound &&
      !failed &&
      markup[1].publiclyReadablePrerenderStatus === 'unloadable-code'
    ) {
      hostRoutesLog.debug(
        `${requestURL.href} answers 404: a visitor who isn't signed in may not load its card's code`,
      );
      notFound = true;
      if (notFoundCardURL) {
        cardURL = new URL(notFoundCardURL);
        markup = await readMarkup(cardURL);
      }
    }
    // A page that shows a status page's card in place of its own.
    let statusPage = notFound || failed;
    let [headMarkup, isolatedMarkup, scopedCSS] = markup;
    // The page is a read rooted at the card, so a format its type's `read`
    // declares unshareable is served data-only here as on every other route:
    // no markup of it is injected, and the host renders the card from its
    // data once it boots. Each format is judged by the card its markup was
    // read from, which the page URL can resolve to more than one of, and only
    // where some markup was found, so a path naming no card costs no
    // definition lookup.
    let formatsFor = new Map<string, Promise<PrerenderedHtmlFormat[]>>();
    let withheld = async (
      markup: { html: string | null; read: PageRead | null },
      format: PrerenderedHtmlFormat,
    ) => {
      if (markup.html == null || !markup.read) {
        return false;
      }
      let key = markup.read.url.href;
      let formats = formatsFor.get(key);
      if (!formats) {
        formats = unshareableFormatsForPage(
          markup.read.url,
          routedRealm,
          routingDeps,
        );
        formatsFor.set(key, formats);
      }
      return (await formats).includes(format);
    };
    // On a host URL, a card's stored markup was rendered with its owner's
    // authority and goes to every visitor, so it is served only where a
    // visitor who isn't signed in may read the card. Otherwise the page
    // renders in the browser, as the visitor. The card's scoped CSS is
    // judged by the card its row was read from, on its own, since a row can
    // hold scoped CSS where it holds no isolated markup.
    let readableFor = new Map<string, Promise<boolean>>();
    let unreadable = async (markup: {
      html: string | null;
      read: PageRead | null;
    }) => {
      if (!hostURL || markup.html == null || !markup.read) {
        return false;
      }
      let key = `${markup.read.isCard}:${markup.read.url.href}`;
      let readable = readableFor.get(key);
      if (!readable) {
        readable = visitorMayReadPage(
          markup.read,
          routedRealm,
          routingDeps,
          ctxt.req.headers,
        );
        readableFor.set(key, readable);
      }
      return !(await readable);
    };
    let [
      headWithheld,
      isolatedWithheld,
      headUnreadable,
      isolatedUnreadable,
      scopedCSSUnreadable,
    ] = await Promise.all([
      withheld(headMarkup, 'head'),
      withheld(isolatedMarkup, 'isolated'),
      unreadable(headMarkup),
      unreadable(isolatedMarkup),
      unreadable({ html: scopedCSS.css, read: scopedCSS.read }),
    ]);
    let headHTML = headWithheld || headUnreadable ? null : headMarkup.html;
    let isolatedHTML =
      isolatedWithheld || isolatedUnreadable ? null : isolatedMarkup.html;
    let pageScopedCSS =
      isolatedUnreadable || scopedCSSUnreadable ? null : scopedCSS.css;
    let doc = new JSDOM().window.document;
    if (
      hostURL &&
      isolatedHTML != null &&
      isDefaultIndexPlaceholder(isolatedHTML, doc)
    ) {
      isolatedHTML = null;
    }

    if (headHTML != null) {
      let sanitized = sanitizeHeadHTMLToString(headHTML, doc);
      if (sanitized !== null) {
        headHTML = sanitized;
      } else {
        headHTML = null;
      }
    }

    // A status page has no address to name, and the card whose head it
    // shows names its own: the canonical link and og:url of that head would
    // send a link preview of the address to the status page's card.
    if (statusPage && headHTML != null) {
      let container = doc.createElement('div');
      container.innerHTML = headHTML;
      for (let element of container.querySelectorAll(
        'link[rel~="canonical" i], meta[property="og:url" i], meta[name="og:url" i]',
      )) {
        element.remove();
      }
      headHTML = container.innerHTML;
    }

    if (headHTML != null) {
      headLog.debug(
        `Injecting head HTML for ${cardURL.href} (length ${headHTML.length})\n${truncateLogLines(
          headHTML,
        )}`,
      );
    } else {
      headLog.debug(
        `No head HTML found for ${cardURL.href}, serving base index.html`,
      );
    }

    if (pageScopedCSS != null) {
      scopedCSSLog.debug(
        `Using scoped CSS for ${cardURL.href} (length ${pageScopedCSS.length})`,
      );
    } else {
      scopedCSSLog.debug(
        `No scoped CSS returned from database for ${cardURL.href}`,
      );
    }

    let responseHTML = indexHTML;
    let headFragments: string[] = [];

    if (headHTML != null) {
      headFragments.push(ensureSingleTitle(headHTML));
    } else {
      headFragments.push('<title>Boxel</title>');
    }

    if (pageScopedCSS != null) {
      scopedCSSLog.debug(`Injecting scoped CSS for ${cardURL.href}`);
      headFragments.push(
        `<style data-boxel-scoped-css>\n${pageScopedCSS}\n</style>`,
      );
    }

    if (isolatedHTML != null) {
      headFragments.push(...devHostStylesLinks(indexHTML, assetsURL));
    }

    let headFragment =
      headHTML != null
        ? doc.createRange().createContextualFragment(headHTML)
        : undefined;
    let hasFavicon = headFragment?.querySelector('link[rel~="icon"]') != null;
    let hasAppleTouchIcon =
      headFragment?.querySelector('link[rel~="apple-touch-icon"]') != null;
    let faviconURL = new URL('boxel-favicon.png', assetsURL).href;
    let webclipURL = new URL('boxel-webclip.png', assetsURL).href;
    if (!hasFavicon) {
      headFragments.push(`<link href="${faviconURL}" rel="icon" />`);
    }
    if (!hasAppleTouchIcon) {
      headFragments.push(
        `<link href="${webclipURL}" rel="apple-touch-icon" />`,
      );
    }

    // A page on a host URL names its own address as canonical, unless its
    // head names one. The address is written in the realm's URL, and
    // `translateAtHostURLs` puts the canonical host URL in its place, so the
    // page names the same canonical address on every host URL it is served
    // at. A status page has no address to name.
    if (hostURL && routedRealm && !statusPage) {
      let pageURL = escapeAttribute(
        new URL(requestURL.pathname, routedRealm.url).href,
      );
      if (!headFragment?.querySelector('link[rel~="canonical" i]')) {
        headFragments.push(`<link rel="canonical" href="${pageURL}" />`);
      }
      if (
        !headFragment?.querySelector(
          'meta[property="og:url" i], meta[name="og:url" i]',
        )
      ) {
        headFragments.push(`<meta property="og:url" content="${pageURL}" />`);
      }
    }

    if (headFragments.length > 0) {
      responseHTML = injectHeadHTML(responseHTML, headFragments.join('\n'));
    }

    // The per-request fields merged into the already-rewritten config meta
    // tag. The retrieveIndexHTML rewrite is cached process-wide because the
    // fields it touches are global; these are per-realm and per-request, so
    // they can't share that cache. They go on the same typed channel the host
    // already reads for hostsOwnAssets / realmServerURL / matrixURL etc.,
    // rather than through a separate `window` global.
    let configFields: Record<string, unknown> = {};

    if ((routingMap.length > 0 || dynamicServeRule) && routedRealm) {
      // Rules are stored realm-relative ('/whitepaper'). The client sees URL
      // paths that include the realm's mount segment ('/routing/whitepaper'
      // when the realm is mounted at '/routing/' on the published host). For
      // the SPA's path lookup to be a direct equality match, prefix each
      // rule path with the realm's pathname before serializing.
      let realmPathname = new URL(routedRealm.url).pathname;
      let hostScopedMap = routingMap.map((rule) => {
        let path = realmPathname + rule.path.replace(/^\//, '');
        if (isRedirectRoutingRule(rule)) {
          // A redirect rule's realm-relative target is prefixed the same
          // way as its path, so the SPA can hand the value straight to a
          // location change without knowing the realm's mount point.
          // Same helper the `Location` header above goes through.
          return {
            path,
            redirectTo: resolveRedirectTarget(rule.redirectTo, realmPathname),
            statusCode: rule.statusCode,
          };
        }
        return { path, id: rule.id };
      });
      if (dynamicServeRule) {
        // Already host-scoped: the request's own path, with the mount
        // pathname, percent-encoded as it arrived. That is the form the
        // host's `/*path` catch-all receives, since route-recognizer does
        // not decode a star segment.
        hostScopedMap.push(dynamicServeRule);
      }
      configFields.hostRoutingMap = hostScopedMap;
    }

    if (hostRoutes.length > 0 && routedRealm) {
      // The realm's validated routes, the whole tree, fixed routes
      // included, as plain JSON: what the resolver takes, so the host app
      // can resolve a path the way this server does, and what its links
      // get their routed addresses from. So a realm with only fixed routes
      // gets it too. `realmURL` is the URL card id templates are filled
      // under; a request path is resolved relative to its pathname.
      // `hostRoutingMap` above stays the fixed routes the host resolves
      // synchronously.
      configFields.hostDynamicRoutes = {
        realmURL: routedRealm.url,
        routes: hostRoutes,
      };
    }

    if (notFoundCardURL) {
      configFields.hostNotFoundCard = notFoundCardURL;
    }
    if (errorCardURL) {
      configFields.hostErrorCard = errorCardURL;
    }

    if (Object.keys(configFields).length > 0) {
      responseHTML = responseHTML.replace(
        /(<meta name="@cardstack\/host\/config\/environment" content=")([^"]+)("\s*\/?>)/,
        (_match, g1, g2, g3) => {
          let cfg = JSON.parse(decodeURIComponent(g2));
          Object.assign(cfg, configFields);
          return `${g1}${encodeURIComponent(JSON.stringify(cfg))}${g3}`;
        },
      );
    }

    if (isolatedHTML != null) {
      isolatedLog.debug(
        `Injecting isolated HTML for ${cardURL.href} (length ${isolatedHTML.length})\n${truncateLogLines(
          isolatedHTML,
        )}`,
      );
      responseHTML = injectIsolatedHTML(responseHTML, isolatedHTML);
    }

    if (etag && !statusPage) {
      ctxt.set('ETag', etag);
      ctxt.set('Cache-Control', 'public, max-age=0, must-revalidate');
      ctxt.vary('Accept');
      // The shell is withheld from document embeds (see
      // isDocumentEmbedRequest), so a cached copy must not satisfy them.
      ctxt.vary('Sec-Fetch-Dest');
    }

    // A page on a host URL with stored markup in it is validated by a hash
    // of the page as built. Everything it draws on is in that hash: the
    // shell, the stored markup, which the policy decided to serve, content
    // from other realms in that markup, and the routing config. The boundary
    // adds the suffix that names the host URL's translation, so a change to
    // the canonical host URL changes the ETag too. The page is built in full
    // before the comparison, so a 304 saves the bytes, not the build.
    let servedMarkup =
      headHTML != null || isolatedHTML != null || pageScopedCSS != null;
    if (hostURL && !statusPage && servedMarkup) {
      let started = performance.now();
      let hostETag = `"${createHash('sha256')
        .update(responseHTML)
        .digest('base64url')
        .slice(0, 27)}"`;
      hostURLCacheLog.debug(
        `hashed ${responseHTML.length} characters for ${requestURL.href} in ${(
          performance.now() - started
        ).toFixed(2)}ms`,
      );
      let shared = await sameForEveryCaller([
        headMarkup.read,
        isolatedMarkup.read,
        scopedCSS.read,
      ]);
      ctxt.set('ETag', hostETag);
      ctxt.set(
        'Cache-Control',
        `${shared ? 'public' : 'private'}, ${REVALIDATE}`,
      );
      ctxt.vary('Accept');
      // The shell is withheld from document embeds (see
      // isDocumentEmbedRequest), so a cached copy must not satisfy them.
      ctxt.vary('Sec-Fetch-Dest');
      ctxt.vary('Authorization');
      if (ifNoneMatchMatches(ctxt.get('If-None-Match'), hostETag)) {
        ctxt.status = 304;
        return;
      }
    }

    ctxt.body = responseHTML;
    if (notFound) {
      ctxt.status = 404;
    } else if (failed) {
      ctxt.status = 500;
    }
    return;
  };

  // A realm's host routes that can't be read from its index answer 503, for
  // a fixed route or the home page as for any other page: the read may pass
  // when tried again, and a 500 or a page without routes would be wrong.
  let serveIndex = async (ctxt: Koa.Context, next: Koa.Next) => {
    try {
      return await serveRoutedIndex(ctxt, next);
    } catch (error) {
      if (!(error instanceof HostRoutesReadError)) {
        throw error;
      }
      hostRoutesLog.warn(`${ctxt.href} answers 503: ${error.message}`);
      ctxt.status = 503;
      ctxt.set('Retry-After', HOST_ROUTES_RETRY_AFTER_SECONDS);
      ctxt.type = 'text';
      ctxt.body = 'Service Unavailable';
    }
  };

  // The host app's page, with Boxel's own title and icons, for `requestURL`;
  // and whether the request is on a host that is no site (`answerNoSite`).
  // `onHostURL` is whether it came in on a host URL.
  let hostAppShell = async (
    requestURL: URL,
    onHostURL: boolean,
  ): Promise<HostAppShell> => {
    let html = injectHeadHTML(
      await retrieveIndexHTML(),
      `<title>Boxel</title>\n${defaultIconLinks().join('\n')}`,
    );
    let noSite =
      !onHostURL &&
      hostURLDomains.mayHaveHostURLs(hostKey(requestURL)) &&
      !(await findOrMountRealm(requestURL, routingDeps));
    return { html, noSite };
  };

  let serveHostApp = async (ctxt: Koa.Context, next: Koa.Next) => {
    if (!isHostAppPageRequest(ctxt)) {
      return next();
    }
    answerHostAppShell(
      ctxt,
      await hostAppShell(fullRequestURL(ctxt), !!requestHostURL(ctxt)),
    );
  };

  return {
    serveIndex: withHostRouteTelemetry(serveIndex),
    serveHostApp,
    hostAppShell,
    retrieveIndexHTML,
  };
}

// Where a redirect route sends the request: the route's target, resolved
// under the realm's mount path, from either trailing-slash form. The request's
// query string carries over when the target has none, minus the host app's
// own params (`foreignQueryParams`). A request that simulates host mode
// (`?hostModeOrigin=`, as host submode's preview does) keeps simulating it on
// a target of its own origin: without it the app there is operator mode.
function routeRedirectTarget(
  location: string,
  realmURL: string,
  requestURL: URL,
): URL {
  let target = new URL(
    resolveRedirectTarget(location, new URL(realmURL).pathname),
    requestURL,
  );
  if (requestURL.search && !target.search) {
    let forwarded = foreignQueryParams(requestURL.search);
    if (forwarded) {
      target.search = forwarded;
    }
  }
  let hostModeOrigin = requestURL.searchParams.get('hostModeOrigin');
  if (
    hostModeOrigin &&
    target.origin === requestURL.origin &&
    !target.searchParams.has('hostModeOrigin')
  ) {
    target.searchParams.set('hostModeOrigin', hostModeOrigin);
  }
  return target;
}

// Where a request for one of a card's paths that isn't its address (an
// alias, or on a host URL the card's own path) redirects it: the canonical
// address of the card, worked out from the index as the visitor. `routes` is
// the whole validated tree, and `servedPathname` the path the card is served
// at when there is no redirect. `undefined` when the card is served there
// instead, which it is whenever the redirect could be wrong or can't be
// worked out:
// - the card has no canonical address, or it is `servedPathname`;
// - `mayRedirect` says no, which it is asked before the address is checked
//   against the card it serves;
// - the address resolves to another card, which has the same value;
// - a lookup fails or is refused.
async function canonicalRedirectTarget({
  from,
  requestURL,
  realm,
  routes,
  cardHref,
  servedPathname,
  lookups,
  mayRedirect,
}: {
  // Names the request in the log.
  from: 'alias' | 'card path';
  requestURL: URL;
  realm: Realm;
  routes: readonly HostRoute[];
  cardHref: string;
  servedPathname: string;
  lookups: ReturnType<typeof visitorHostRouteLookups>;
  mayRedirect?: () => Promise<boolean>;
}): Promise<URL | undefined> {
  let label = `${from} ${requestURL.pathname}`;
  try {
    let canonical = await hostRouteCanonicalAddress(cardHref, {
      routes,
      realmURL: new URL(realm.url),
      ...lookups,
    });
    if (!canonical) {
      return undefined;
    }
    let target = routeRedirectTarget(canonical.address, realm.url, requestURL);
    // Two dynamic routes can give the same path.
    if (target.pathname === servedPathname) {
      return undefined;
    }
    if (mayRedirect && !(await mayRedirect())) {
      return undefined;
    }
    if (canonical.route.kind !== 'fixed-card') {
      // A field value isn't unique, and the address serves the first card
      // that has it, so the address is checked against the card it serves.
      let served = (
        await resolveDynamicHostRoute(target, realm, routes, lookups)
      )?.resolution;
      if (served?.kind !== 'card' || served.cardHref !== cardHref) {
        hostRoutesLog.warn(
          `${label} serves its card: its canonical address ${target.pathname} serves ${
            served?.kind === 'card'
              ? served.cardHref
              : `no card (${served?.kind})`
          }`,
        );
        return undefined;
      }
    }
    hostRoutesLog.debug(`${label} redirects to ${target.pathname}`);
    return target;
  } catch (error) {
    hostRoutesLog.warn(
      `${label} serves its card: the lookup of its canonical address failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

function truncateLogLines(value: string, maxLines = 3): string {
  let lines = value.split(/\r?\n/);
  if (lines.length <= maxLines) {
    return value;
  }
  let truncated = lines.slice(0, maxLines);
  truncated[maxLines - 1] = `${truncated[maxLines - 1]} ...`;
  return truncated.join('\n');
}
