import type Owner from '@ember/owner';
import Service, { service } from '@ember/service';
import { tracked } from '@glimmer/tracking';

import window from 'ember-window-mock';

import {
  ensureTrailingSlash,
  isExternalRedirectTarget,
  isRedirectRoutingRule,
  hostRoutingMapFromRoutes,
  logger,
  normalizeRoutingPath,
  resolveHostRoute,
  resolveRedirectTarget,
  resolveRRIReference,
  rri,
  sanitizeHeadHTML,
  type CardErrorJSONAPI,
  type HostRoute,
  type HostRoutingRule,
} from '@cardstack/runtime-common';

import config from '@cardstack/host/config/environment';
import { visitorHostRouteLookups } from '@cardstack/host/lib/host-route-lookups';

const log = logger('host-mode-service');

const DEFAULT_HEAD_HTML = '<title>Boxel</title>';

function headContainsTitle(html: string): boolean {
  return /<title[\s>]/.test(html);
}

function ensureSingleTitle(headHTML: string): string {
  return headContainsTitle(headHTML)
    ? headHTML
    : `${DEFAULT_HEAD_HTML}\n${headHTML}`;
}

import type BoxelConnectService from '@cardstack/host/services/boxel-connect';
import type HostModeStateService from '@cardstack/host/services/host-mode-state-service';
import type HostURLService from '@cardstack/host/services/host-url-service';
import type NetworkService from '@cardstack/host/services/network';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type RealmService from '@cardstack/host/services/realm';
import type RealmServerService from '@cardstack/host/services/realm-server';
import type SessionService from '@cardstack/host/services/session';
import type StoreService from '@cardstack/host/services/store';

// The routing realm's validated routes, the whole tree, as the realm server
// injects them next to the fixed routing map, for a realm with any routes.
// `realmURL` is the URL the realm is served at, ending with `/`.
export interface HostDynamicRoutes {
  realmURL: string;
  routes: readonly HostRoute[];
}

// What a path no fixed rule matches resolves to through the dynamic routes.
// `card` serves the card at `cardHref`; `redirect` navigates to
// `redirectTo`, which is host-scoped like a fixed redirect rule's target;
// `error` is a lookup that failed or was refused.
export type DynamicRoutedPath =
  | { kind: 'card'; cardHref: string }
  | { kind: 'redirect'; redirectTo: string }
  | { kind: 'error'; error: unknown };

// A path as a followed link and the index route compare it: canonical, with
// its percent-escapes decoded. A link's path is the browser's percent-encoded
// form, and the router may give its own path in either form, so a path with
// a non-ASCII or escaped character compares the same both ways. An escape
// that decodes to a reserved character, such as `%2F`, stays as it is.
function comparablePath(path: string): string {
  let pathname = path.startsWith('/') ? path : `/${path}`;
  let decoded = pathname;
  try {
    decoded = decodeURI(pathname);
  } catch {
    // A malformed escape: compared as it is.
  }
  return normalizeRoutingPath(decoded);
}

function parsesAsURL(value: string): boolean {
  try {
    return new URL(value).href.length > 0;
  } catch {
    return false;
  }
}

interface PublishedRealmMetadata {
  urlString: string;
  publishedAt: number;
  currentCardUrlString: string | undefined;
}

// A host URL the Open Site button can open: `href` is the host URL with the
// path of the card on screen.
export interface OpenSiteHostURL {
  url: string;
  href: string;
  isCanonical: boolean;
}

export default class HostModeService extends Service {
  @service declare hostModeStateService: HostModeStateService;
  @service declare private hostUrlService: HostURLService;
  @service declare operatorModeStateService: OperatorModeStateService;
  @service declare realm: RealmService;
  @service declare realmServer: RealmServerService;
  @service declare session: SessionService;
  @service declare private store: StoreService;
  @service declare private network: NetworkService;
  @service('boxel-connect') declare private boxelConnect: BoxelConnectService;

  // The card the dynamic routes resolved the current page to, by canonical
  // path, so a change to the stack, which refreshes the route on the same
  // page, runs no lookup again. Only the current page is kept, and only the
  // index route writes it, once its transition is known to be the current
  // one: a visitor who moves to another path, through a dynamic or a fixed
  // route, or comes back to this one, gets a fresh lookup, so a slug or
  // route the author changed is never served from memory.
  private currentDynamicRoutedPath:
    | { path: string; result: DynamicRoutedPath }
    | undefined;

  // The card a link the visitor followed is known to open, by canonical
  // path: the link was made for that card, or the link's path was resolved
  // before the navigation began. The index route's next decision for that
  // path uses it and runs no lookup. It is dropped when that decision is
  // made, and when the navigation ends without one.
  private followedLink: { path: string; result: DynamicRoutedPath } | undefined;

  // How many routing decisions this app has made. The serve rule the server
  // adds for a dynamically routed page it served counts only for the first
  // one: the render of that page.
  private routingDecisions = 0;

  // increasing token to ignore stale async head fetches
  private headUpdateRequestId = 0;

  // tracks whether the current head template contains a title tag
  @tracked headTemplateContainsTitle = false;

  // The workspace host mode's publish dialog is open for. Host mode shows it
  // only for that workspace.
  @tracked publishDialogRealm: string | undefined;

  constructor(owner: Owner) {
    super(owner);
    this.session.register(this);
  }

  resetState() {
    this.headUpdateRequestId = 0;
    this.headTemplateContainsTitle = false;
    this.publishDialogRealm = undefined;
    this.currentDynamicRoutedPath = undefined;
    this.followedLink = undefined;
    this.routingDecisions = 0;
  }

  // `index.html`'s boot script makes the same decision before the app loads,
  // to paint the app's boot and leave a published realm's page plain. A change
  // here is made there too.
  get isActive() {
    if (this.simulatingHostMode) {
      return true;
    }

    return (
      !config.hostsOwnAssets &&
      this.isRealmServerDomain === false &&
      this.originIsNotMatrixTests
    );
  }

  get isRealmServerDomain() {
    if (this.simulatingHostMode) {
      return false;
    }

    if (config.realmServerURL) {
      let realmServerDomain = new URL(config.realmServerURL).hostname;
      let currentHost = window.location.hostname;

      return (
        currentHost.endsWith(realmServerDomain) &&
        // Using a submdomain of localhost indicates host mode
        !currentHost.endsWith('.localhost')
      );
    }

    return false;
  }

  get simulatingHostMode() {
    return new URLSearchParams(window.location.search).has('hostModeOrigin');
  }

  get hostModeOrigin() {
    if (this.simulatingHostMode) {
      return new URLSearchParams(window.location.search).get('hostModeOrigin');
    }

    return window.location.origin;
  }

  get originIsNotMatrixTests() {
    // Realm-server speaks https locally now (see infra:ensure-dev-cert);
    // test-realms and the matrix-test realm share the same cert and
    // bind their respective ports.
    return (
      this.hostModeOrigin !== 'http://localhost:4202' &&
      this.hostModeOrigin !== 'https://localhost:4202' &&
      this.hostModeOrigin !== 'http://localhost:4205' &&
      this.hostModeOrigin !== 'https://localhost:4205'
    );
  }

  get realmURL() {
    return this.operatorModeStateService.realmURL;
  }

  // CS-10055: routing rules from the realm config card. The realm-server
  // merges this into the @cardstack/host/config/environment meta tag
  // per-request when the request hits a realm whose config card has
  // hostRoutingRules — so the first-render decision in the index route
  // is synchronous and the field is part of the typed config surface
  // rather than a window global. The rules arrive host-scoped — every
  // path, and any realm-relative redirect target, already carries the
  // realm's mount pathname — so a target can go straight to a location
  // change without the SPA knowing where the realm is mounted.
  get hostRoutingMap(): HostRoutingRule[] {
    let map = (config as { hostRoutingMap?: unknown }).hostRoutingMap;
    return Array.isArray(map) ? (map as HostRoutingRule[]) : [];
  }

  // Returns the routing rule matching `path`, else null. A serve rule
  // carries the target card `id` to render; a redirect rule carries the
  // `redirectTo` target the SPA should navigate to instead of rendering
  // anything (see `redirectTo` below).
  // `path` is the URL pathname on the host (what Ember's `/*path` catch-all
  // route delivers — e.g. `<user>/<realm>/whitepaper` for a request to
  // `https://host/<user>/<realm>/whitepaper`); a leading slash is added if
  // absent so the index path is matchable as either '' or '/'. The
  // server prefixes each rule's `path` with the realm's mount pathname
  // before injecting the map, so the two sides line up as direct equality
  // — except for the trailing-slash variance at the realm root. A `/`
  // rule's injected key is the realm's mount pathname WITH trailing
  // slash (e.g. `/progressive-cheetah/`), but Ember's catch-all strips
  // it (`params.path === 'progressive-cheetah'` for either visit form).
  // Canonicalize both sides with the shared `normalizeRoutingPath` (strips
  // trailing slashes, preserves the root `/`) before comparing, so
  // `/realm` ↔ `/realm/` resolve and the client agrees with how the server
  // map builder and the editor normalize.
  //
  // A serve rule the server added for a dynamically routed page it served
  // (`isBootstrapRoutingRule`) is not a fixed route: it is left to
  // `resolveDynamicRoutedPath`, which uses it for that page's first render
  // only.
  resolveRoutedPath(path: string): HostRoutingRule | null {
    this.routingDecisions++;
    return this.fixedRoutingRule(path);
  }

  // The fixed rule for `path`, as `resolveRoutedPath` returns it, without
  // counting as a routing decision: for code that asks where a link leads
  // before anything navigates.
  fixedRoutingRule(path: string): HostRoutingRule | null {
    let rule = this.findRoutingRule(path);
    return rule && !this.isBootstrapRoutingRule(rule) ? rule : null;
  }

  // The URL of the site this page belongs to, ending with `/`: every page
  // of the site has a URL under it. A site is one realm, so this is the URL
  // the server put in the page's config with the dynamic routes, or else
  // the URL of the realm the page's card is in. On a page served on a host
  // URL, both are that host URL: the server translates the realm's URL to
  // the host URL in every response there (ADR 033 §1.5), so the realm's own
  // URL never reaches the page. `undefined` outside host mode and while
  // neither is known.
  //
  // This getter and `sitePath` are the only code that says which URLs are
  // inside the site.
  get siteURL(): string | undefined {
    if (!this.isActive) {
      return undefined;
    }
    let fromConfig = this.hostDynamicRoutes?.realmURL;
    if (fromConfig) {
      return fromConfig;
    }
    let primaryCard = this.hostModeStateService.primaryCard;
    let realm = primaryCard ? this.realm.realmOf(rri(primaryCard)) : undefined;
    if (!realm) {
      return undefined;
    }
    try {
      return ensureTrailingSlash(this.network.virtualNetwork.toURL(realm).href);
    } catch {
      return undefined;
    }
  }

  // The path the index route takes (`resolveRoutedPath`'s `path`, with no
  // leading slash) for a URL inside this site, or `undefined` for a URL
  // outside it. The query string and the fragment are not part of it.
  // On a page served on a host URL, `siteURL` is that host URL, so a link
  // to the realm's own URL is outside the site.
  sitePath(url: URL): string | undefined {
    let siteURL = this.siteURL;
    let origin = this.hostModeOrigin;
    if (!siteURL || !origin || !parsesAsURL(`${origin}/`)) {
      return undefined;
    }
    let site = new URL(siteURL);
    let base = new URL(`${origin}/`);
    // A page that simulates host mode is served on the app's origin, at the
    // path the app gives a site's path (`/<path>`), so a link it resolves
    // against itself, such as a relative one, lands there. It names that
    // path of the site.
    if (
      this.simulatingHostMode &&
      url.origin === window.location.origin &&
      url.origin !== base.origin
    ) {
      url = new URL(`${url.pathname.slice(1)}${url.search}${url.hash}`, base);
    }
    if (
      url.origin !== site.origin ||
      site.origin !== base.origin ||
      !site.pathname.startsWith(base.pathname)
    ) {
      return undefined;
    }
    if (
      !url.pathname.startsWith(site.pathname) &&
      `${url.pathname}/` !== site.pathname
    ) {
      return undefined;
    }
    return url.pathname.slice(base.pathname.length);
  }

  // Tells the index route which card the path of a link the visitor is
  // about to follow opens, so its decision for that path runs no lookup.
  // The caller calls the returned function when the navigation ends.
  followLink(path: string, cardHref: string): () => void {
    let followed = {
      path: comparablePath(path),
      result: { kind: 'card' as const, cardHref },
    };
    this.followedLink = followed;
    return () => {
      if (this.followedLink === followed) {
        this.followedLink = undefined;
      }
    };
  }

  private findRoutingRule(path: string): HostRoutingRule | undefined {
    let normalized = path.startsWith('/') ? path : `/${path}`;
    let canonical = normalizeRoutingPath(normalized);
    return this.hostRoutingMap.find(
      (r) => normalizeRoutingPath(r.path) === canonical,
    );
  }

  // Whether a rule in the routing map is the serve rule the server adds for
  // the dynamically routed page it served, rather than a fixed route the
  // realm declares. It lets the page's first render keep the card the
  // server rendered without a lookup; after that the path resolves through
  // the dynamic routes like any other, so the card is never one the server
  // resolved at boot.
  private isBootstrapRoutingRule(rule: HostRoutingRule): boolean {
    let mount = this.dynamicRoutesMount;
    if (!mount || isRedirectRoutingRule(rule)) {
      return false;
    }
    let canonical = normalizeRoutingPath(rule.path);
    return !hostRoutingMapFromRoutes(mount.dynamicRoutes.routes).some(
      (fixed) =>
        normalizeRoutingPath(
          mount.mountPathname + fixed.path.replace(/^\//, ''),
        ) === canonical,
    );
  }

  // The card the realm's config names for a page that is not found, as the
  // realm server injected it on the config meta tag. Undefined when the
  // realm names none, and the app's own not-found page shows.
  get notFoundCardId(): string | undefined {
    let id = (config as { hostNotFoundCard?: unknown }).hostNotFoundCard;
    return typeof id === 'string' && id ? id : undefined;
  }

  // The card the realm's config names for a page whose card failed to
  // render, injected the same way. Undefined when the realm names none, and
  // the app's own error view shows.
  get errorCardId(): string | undefined {
    let id = (config as { hostErrorCard?: unknown }).hostErrorCard;
    return typeof id === 'string' && id ? id : undefined;
  }

  // Whether the store's `error` for a card means the visitor has no such
  // card: it isn't there (404), or the realm refuses it to them (401, 403).
  // Nobody signs in on a host URL, so a refusal can't be lifted there, and a
  // realm with a policy answers a visitor's read of a card that isn't there
  // with 401 too, so that a refused card and a missing one look the same. A
  // page on a host URL answers both as not found (ADR 062), and so does the
  // app once it takes over. Off a host URL only a 404 is.
  isNotFound(error: CardErrorJSONAPI | undefined): boolean {
    if (!error || error.meta?.indexError) {
      return false;
    }
    return this.isActive
      ? [401, 403, 404].includes(error.status)
      : error.status === 404;
  }

  // The card the realm names for the page whose card is `cardId`, where the
  // store read that card as `error`, or loaded it when there is none. The
  // 404 page is for a card the visitor can't have (`isNotFound`). The
  // 500 page is for a card that failed: one whose index row records the
  // error, or one that loads while its current render is recorded as failed,
  // which is what the realm server answers 500 for. Any other error is
  // neither: a read the realm server could not answer for now.
  statusCardIdFor(
    cardId: string | null | undefined,
    error: CardErrorJSONAPI | undefined,
  ): string | undefined {
    if (error) {
      if (error.meta?.indexError) {
        return this.errorCardId;
      }
      return this.isNotFound(error) ? this.notFoundCardId : undefined;
    }
    return cardId && this.errorCardId && this.store.peekRenderError(cardId)
      ? this.errorCardId
      : undefined;
  }

  // The dynamic routes as the realm server injected them on the config meta
  // tag, unchecked.
  get hostDynamicRoutesConfig(): unknown {
    return (config as { hostDynamicRoutes?: unknown }).hostDynamicRoutes;
  }

  // The routing realm's routes, when it has dynamic routes; see
  // `HostDynamicRoutes`. A value that is not one, such as a realm URL that
  // does not parse or lacks its trailing slash, is no dynamic routes, so
  // navigation falls back to loading the path as a card URL.
  get hostDynamicRoutes(): HostDynamicRoutes | undefined {
    let value = this.hostDynamicRoutesConfig;
    if (
      !value ||
      typeof value !== 'object' ||
      typeof (value as HostDynamicRoutes).realmURL !== 'string' ||
      !Array.isArray((value as HostDynamicRoutes).routes)
    ) {
      return undefined;
    }
    let { realmURL } = value as HostDynamicRoutes;
    if (!realmURL.endsWith('/') || !parsesAsURL(realmURL)) {
      return undefined;
    }
    return value as HostDynamicRoutes;
  }

  // The dynamic routes with the realm's mount pathname as the app sees it:
  // the realm URL's pathname taken relative to `hostModeOrigin`, the base
  // the index route resolves a card URL against. Undefined when there are
  // no dynamic routes, or the realm is not under that origin. On a page
  // served on a host URL, the config's realm URL is that host URL, so the
  // mount pathname is the host URL's: `/` for a site name, the site's path
  // for a Boxel Space URL.
  private get dynamicRoutesMount():
    | {
        dynamicRoutes: HostDynamicRoutes;
        realmURL: URL;
        mountPathname: string;
      }
    | undefined {
    let dynamicRoutes = this.hostDynamicRoutes;
    let origin = this.hostModeOrigin;
    if (!dynamicRoutes || !origin || !parsesAsURL(`${origin}/`)) {
      return undefined;
    }
    let realmURL = new URL(dynamicRoutes.realmURL);
    let originPathname = new URL(`${origin}/`).pathname;
    if (!realmURL.pathname.startsWith(originPathname)) {
      return undefined;
    }
    return {
      dynamicRoutes,
      realmURL,
      mountPathname: `/${realmURL.pathname.slice(originPathname.length)}`,
    };
  }

  // Keeps the card a dynamic route resolved the current page to, or forgets
  // the page's entry when `result` is not a card. The index route calls it
  // for every routing decision it acts on, and never for a transition that
  // was aborted, so the entry is always the page the visitor is on.
  rememberDynamicRoutedPath(path: string, result?: DynamicRoutedPath) {
    this.followedLink = undefined;
    let pathname = path.startsWith('/') ? path : `/${path}`;
    this.currentDynamicRoutedPath =
      result?.kind === 'card'
        ? { path: normalizeRoutingPath(pathname), result }
        : undefined;
  }

  // Resolves a path no fixed rule matches through the realm's dynamic
  // routes, the way the realm server resolves a full page load of it, with
  // lookups that run as the visitor. `path` is what `resolveRoutedPath`
  // takes. Resolves to `undefined` when the realm has no dynamic routes,
  // the path is outside the realm, or no route resolves it: the caller then
  // loads the path as a card URL, which is also what the server serves for
  // a card's own path.
  //
  // `path` is relative to `hostModeOrigin`, the same base the caller
  // resolves a card URL against, so the realm's mount pathname is taken
  // relative to it before it is stripped, and a realm-relative redirect
  // target is prefixed with it, as the server prefixes a fixed rule's.
  async resolveDynamicRoutedPath(
    path: string,
  ): Promise<DynamicRoutedPath | undefined> {
    let mount = this.dynamicRoutesMount;
    if (!mount || mount.dynamicRoutes.routes.length === 0) {
      return undefined;
    }
    let pathname = path.startsWith('/') ? path : `/${path}`;
    let canonical = normalizeRoutingPath(pathname);
    if (this.currentDynamicRoutedPath?.path === canonical) {
      return this.currentDynamicRoutedPath.result;
    }
    // A link the visitor followed, whose card is already known.
    if (this.followedLink?.path === comparablePath(pathname)) {
      return this.followedLink.result;
    }
    // The page the server served: its first render keeps the card the
    // server resolved, so the prerendered page is not replaced.
    if (this.routingDecisions <= 1) {
      let rule = this.findRoutingRule(pathname);
      if (
        rule &&
        !isRedirectRoutingRule(rule) &&
        this.isBootstrapRoutingRule(rule)
      ) {
        return { kind: 'card', cardHref: rule.id };
      }
    }
    return await this.lookUpDynamicRoutedPath(path);
  }

  // Resolves a path through the realm's dynamic routes with lookups that
  // run now, whatever the app holds for the path. This is what
  // `resolveDynamicRoutedPath` runs for a path it holds nothing for. It is
  // also for code that asks where a link leads before anything navigates.
  async lookUpDynamicRoutedPath(
    path: string,
  ): Promise<DynamicRoutedPath | undefined> {
    let mount = this.dynamicRoutesMount;
    if (!mount || mount.dynamicRoutes.routes.length === 0) {
      return undefined;
    }
    let { dynamicRoutes, realmURL, mountPathname } = mount;
    let pathname = path.startsWith('/') ? path : `/${path}`;
    let realmRoot = mountPathname.replace(/\/$/, '');
    if (pathname !== realmRoot && !pathname.startsWith(mountPathname)) {
      return undefined;
    }
    let resolution = await resolveHostRoute({
      path: `/${pathname.slice(mountPathname.length)}`,
      routes: dynamicRoutes.routes,
      realmURL,
      ...visitorHostRouteLookups({
        fetch: this.network.authedFetch,
        virtualNetwork: this.network.virtualNetwork,
        realmURL: realmURL.href,
      }),
    });
    switch (resolution.kind) {
      // An alias serves its card for now: redirecting to the card's
      // canonical address needs the reverse lookup from a card to its
      // address.
      case 'card':
      case 'alias':
        return { kind: 'card', cardHref: resolution.cardHref };
      case 'redirect':
        return {
          kind: 'redirect',
          redirectTo: resolveRedirectTarget(resolution.location, mountPathname),
        };
      case 'error':
        log.warn(
          `host route lookup for ${pathname} failed: ${
            resolution.error instanceof Error
              ? resolution.error.message
              : String(resolution.error)
          }`,
        );
        return { kind: 'error', error: resolution.error };
      case 'nothing':
        return undefined;
    }
  }

  // SPA-side counterpart of the server's HTTP redirect for a redirect
  // routing rule: a full-page navigation to matched paths gets the 3xx
  // from serve-index, but an in-app transition never leaves the SPA, so
  // the index route calls this instead. `replace` mirrors an HTTP
  // redirect, which leaves no history entry for the redirecting URL.
  // Goes through ember-window-mock's `window` so tests can intercept the
  // navigation.
  //
  // `queryParams` is the transition target's query, already filtered to
  // the params worth forwarding — NOT `window.location.search`, which
  // with HistoryLocation still shows the URL being navigated away from
  // while the transition is in flight. Matching serve-index's semantics,
  // it carries over only when the redirect target declares no query of
  // its own.
  //
  // A realm-relative target arrives already prefixed with the realm's
  // mount pathname, and resolves against the document's own origin —
  // what a browser does with a `Location: /path` header. Deliberately
  // NOT `hostModeOrigin`: that returns the `?hostModeOrigin=` query
  // param verbatim whenever it is present, which would let a visitor
  // pick the origin this navigates to. The two are the same value in
  // host mode anyway; only the simulation affordance separates them,
  // and a simulated session should stay on the page it is running from.
  redirectTo(target: string, queryParams?: Record<string, unknown>) {
    let url = isExternalRedirectTarget(target)
      ? new URL(target)
      : new URL(target, window.location.origin);
    if (!url.search && queryParams) {
      for (let [key, value] of Object.entries(queryParams)) {
        if (value == null) {
          continue;
        }
        // A repeated query param (`?tag=a&tag=b`) parses to an array;
        // append each value so the target carries `tag=a&tag=b` like the
        // server's verbatim search copy, not a collapsed `tag=a,b`.
        for (let v of Array.isArray(value) ? value : [value]) {
          url.searchParams.append(key, String(v));
        }
      }
    }
    // A page that simulates host mode keeps simulating it on a target of its
    // own origin: without `?hostModeOrigin=` the app there is operator mode.
    if (
      this.simulatingHostMode &&
      url.origin === window.location.origin &&
      !url.searchParams.has('hostModeOrigin')
    ) {
      url.searchParams.set('hostModeOrigin', this.hostModeOrigin ?? '');
    }
    window.location.replace(url.href);
  }

  get currentCardId() {
    if (this.isActive) {
      let stack = this.hostModeStateService.stackItems;

      if (stack.length > 0) {
        return stack[stack.length - 1];
      }
    }

    return this.operatorModeStateService.hostModePrimaryCard ?? undefined;
  }

  get publishedRealmMetadata() {
    let realmInfo = this.operatorModeStateService.currentRealmInfo;
    if (
      !realmInfo?.lastPublishedAt ||
      typeof realmInfo.lastPublishedAt !== 'object'
    ) {
      return [];
    }

    return Object.entries(realmInfo.lastPublishedAt)
      .map(
        ([url, publishedAt]) =>
          ({
            urlString: url,
            publishedAt: this.parsePublishedAt(publishedAt),
            currentCardUrlString: this.fullURL(url),
          }) as PublishedRealmMetadata,
      )
      .sort((a, b) => b.publishedAt - a.publishedAt);
  }

  get publishedRealmURLs() {
    return this.publishedRealmMetadata.map(
      (publishedRealmMetadata) => publishedRealmMetadata.urlString,
    );
  }

  get defaultPublishedRealmURL() {
    return this.publishedRealmURLs[0];
  }

  get defaultPublishedSiteURL() {
    let defaultURL = this.defaultPublishedRealmURL;
    if (!defaultURL) {
      return undefined;
    }

    return this.fullURL(defaultURL);
  }

  get isHostModeV2() {
    return Boolean(config.featureFlags?.hostModeV2);
  }

  // Host Mode v2: the realm whose host URLs the Open Site button opens. None
  // when the flag is off, and none when no card is open, since the realm is
  // then a fallback the user isn't looking at.
  get openSiteRealmURL(): string | undefined {
    if (
      !this.isHostModeV2 ||
      !this.operatorModeStateService.hostModePrimaryCard
    ) {
      return undefined;
    }
    return this.realmURL || undefined;
  }

  // Host Mode v2: the realm's host URLs, canonical first, each with the path
  // of the card on screen. Empty until the host URL service has read them,
  // when there is no `openSiteRealmURL`, and when the last read failed, so the
  // button doesn't open a host URL that may since have been unmounted.
  get openSiteHostURLs(): OpenSiteHostURL[] {
    let realmURL = this.openSiteRealmURL;
    if (!realmURL) {
      return [];
    }
    let state = this.hostUrlService.stateFor(realmURL);
    if (!state || state.loadError) {
      return [];
    }
    return [...state.hostURLs]
      .sort((a, b) => Number(b.isCanonical) - Number(a.isCanonical))
      .map(({ url, isCanonical }) => ({
        url,
        href: this.fullURL(ensureTrailingSlash(url)),
        isCanonical,
      }));
  }

  // What the Open Site button opens: the canonical host URL with Host Mode
  // v2, else the last site published with v1.
  get defaultSiteURL(): string | undefined {
    let canonical = this.openSiteHostURLs.find(
      ({ isCanonical }) => isCanonical,
    );
    return canonical?.href ?? this.defaultPublishedSiteURL;
  }

  fullURL(baseURL: string) {
    let cardId = this.currentCardId;
    if (!cardId) {
      return baseURL;
    }

    let fullURL = baseURL + cardId.replace(this.realmURL, '');

    if (fullURL === `${baseURL}index`) {
      // Strip trailing `/index` for host mode links
      fullURL = baseURL;
    }

    return fullURL;
  }

  lastPublishedTimestamp(url: string) {
    let metadata = this.publishedRealmMetadata.find(
      (entry) => entry.urlString === url,
    );
    return metadata ? metadata.publishedAt : null;
  }

  isPublished(url: string) {
    return this.lastPublishedTimestamp(url) !== null;
  }

  // `statusPage` says the head is that of a realm's 404 or 500 page, shown
  // in place of the page's own card. Such a page has no address to name, so
  // the canonical link and og:url of the status page's card are left out, as
  // the server leaves them out of the page it sends.
  async updateHeadTemplate(
    cardURL?: string | null,
    opts?: { statusPage?: boolean },
  ) {
    if (typeof document === 'undefined') {
      return;
    }

    let normalizedCardURL =
      (cardURL ?? this.currentCardId)?.replace(/\.json$/, '') ?? null;
    let requestId = ++this.headUpdateRequestId;

    if (normalizedCardURL === null) {
      // If there is no card, clear the head content
      this.headTemplateContainsTitle = false;
      this.replaceHeadTemplate(null);
      return;
    }

    let headHTML: string | null;
    try {
      let prerenderedHead = await this.fetchPrerenderedHead(normalizedCardURL);

      if (requestId !== this.headUpdateRequestId) {
        return;
      }

      if (prerenderedHead !== undefined) {
        headHTML = prerenderedHead;
      } else {
        return;
      }
    } catch (_error) {
      return;
    }

    if (requestId !== this.headUpdateRequestId) {
      return;
    }

    if (headHTML !== null && opts?.statusPage) {
      let container = document.createElement('template');
      container.innerHTML = headHTML;
      for (let element of container.content.querySelectorAll(
        'link[rel~="canonical" i], meta[property="og:url" i], meta[name="og:url" i]',
      )) {
        element.remove();
      }
      headHTML = container.innerHTML;
    }

    // Track whether the fetched head HTML contains a title
    this.headTemplateContainsTitle =
      headHTML !== null && headContainsTitle(headHTML);

    this.replaceHeadTemplate(
      headHTML !== null ? ensureSingleTitle(headHTML) : null,
    );
  }

  private async fetchPrerenderedHead(
    cardURL: string,
  ): Promise<string | null | undefined> {
    let card = new URL(cardURL);
    // While the card's realm is not known yet, a card inside the site is in
    // the site's realm. The card's folder is the last guess: it is the realm
    // only for a card at the realm's root, so a site whose realm is not known
    // either (no dynamic routes, and the page's card not resolved yet) still
    // searches a subfolder card's folder.
    let siteRealm = this.siteURL;
    let realmRoot =
      this.realm.realmOf(card) ??
      (siteRealm && this.sitePath(card) !== undefined
        ? siteRealm
        : undefined) ??
      new URL(
        card.pathname.replace(/[^/]+$/, ''),
        `${card.protocol}//${card.host}`,
      ).href;
    // A connected visitor's head is read from the realm itself with their
    // connect session; no realm-server route takes it.
    let ownRealm = this.boxelConnect.searchesOwnRealm([realmRoot]);
    let searchURL: string;
    if (ownRealm) {
      // The realm may be spelled in prefix form, which `new URL` rejects; the
      // network resolves a registered prefix when it sends the request.
      searchURL = resolveRRIReference(
        '_search',
        rri(ensureTrailingSlash(realmRoot)),
      );
    } else {
      let realmServerURLs = this.realmServer.getRealmServersForRealms([
        realmRoot,
      ]);
      // TODO remove this assertion after multi-realm server/federated identity is supported
      this.realmServer.assertOwnRealmServer(realmServerURLs);
      // The search goes to the realm server, never to the host URL: a realm
      // mounted at `/` owns `/_federated-search` there.
      let [realmServerURL] = realmServerURLs;
      searchURL = new URL('_federated-search', realmServerURL).href;
    }
    let cardJsonURL = cardURL.endsWith('.json') ? cardURL : `${cardURL}.json`;
    // The head markup is the `head` rendering of the card's `entry`:
    // an html-only query at `html.format: head`, scoped to the single card.
    // The head HTML rides on the resolved `html` resource in `included`,
    // reached through the entry's `html` relationship.
    let init: RequestInit = {
      method: 'QUERY',
      headers: {
        Accept: 'application/vnd.card+json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...(ownRealm ? {} : { realms: [realmRoot] }),
        cardUrls: [cardJsonURL],
        // `scope: 'cards'` pins the instance row, dropping the card `.json`'s
        // dual-indexed file row that shares the `cardUrls` URL — a by-URL card
        // lookup, so it's exactly the scope's purpose (and immune to the
        // un-restamped-rows window a stamp-based dedup depends on).
        scope: 'cards',
        filter: {
          eq: {
            htmlQuery: { eq: { format: 'head' } },
          },
        },
        fields: { entry: ['html'] },
      }),
    };
    let response = ownRealm
      ? await this.network.authedFetch(searchURL, init)
      : await fetch(searchURL, init);

    if (!response.ok) {
      return undefined;
    }

    let json;
    try {
      json = await response.json();
    } catch (_error) {
      return undefined;
    }
    let htmlRef = json?.data?.[0]?.relationships?.html?.data?.[0];
    let headHTML: unknown;
    if (htmlRef?.id) {
      let htmlResource = (json?.included ?? []).find(
        (resource: { type?: string; id?: string }) =>
          resource?.type === 'html' && resource?.id === htmlRef.id,
      );
      headHTML = htmlResource?.attributes?.html;
    }
    return typeof headHTML === 'string' ? headHTML : null;
  }

  private replaceHeadTemplate(headHTML: string | null) {
    if (typeof document === 'undefined') {
      return;
    }

    let markers = this.findHeadMarkers();
    if (!markers) {
      return;
    }

    let [start, end] = markers;
    let parent = start.parentNode;

    if (!parent) {
      return;
    }

    for (let node = start.nextSibling; node && node !== end; ) {
      let next = node.nextSibling;
      parent.removeChild(node);
      node = next;
    }

    if (!headHTML || headHTML.trim().length === 0) {
      let fallback = document
        .createRange()
        .createContextualFragment(DEFAULT_HEAD_HTML);
      parent.insertBefore(fallback, end);
      return;
    }

    let sanitized = sanitizeHeadHTML(headHTML, document);
    if (sanitized) {
      parent.insertBefore(sanitized, end);
    } else {
      let fallback = document
        .createRange()
        .createContextualFragment(DEFAULT_HEAD_HTML);
      parent.insertBefore(fallback, end);
    }
  }

  private findHeadMarkers(): [Element, Element] | null {
    let head = document.head;
    if (!head) {
      return null;
    }

    let start: Element | null = head.querySelector('[data-boxel-head-start]');
    let end: Element | null = head.querySelector('[data-boxel-head-end]');

    return start && end ? [start, end] : null;
  }

  private parsePublishedAt(value: unknown) {
    let publishedAt = Number(value ?? 0);
    return Number.isFinite(publishedAt) ? publishedAt : 0;
  }
}

declare module '@ember/service' {
  interface Registry {
    'host-mode-service': HostModeService;
  }
}
