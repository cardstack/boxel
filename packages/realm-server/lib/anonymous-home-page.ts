import type { Realm, ResponseWithNodeStream } from '@cardstack/runtime-common';
import {
  CLIENT_IP_HEADER,
  HostRoutesReadError,
  SupportedMimeType,
  hasExecutableExtension,
  isRedirectRoutingRule,
  isScopedCSSRequest,
} from '@cardstack/runtime-common';
import {
  hostRoutingRuleFor,
  realmHoldsExtensionlessSourceModule,
} from './realm-routing.ts';

// Whether a visitor who isn't signed in can read the card a realm serves at its
// root, and load that card's code from the realm. A realm is fit to be served
// at a host URL only when they can.
//
// The check covers that card and its code, not everything the page shows. The
// cards it links to and the files it shows (images, for example) are not
// checked, so a policy that opens the home card's type but not theirs still
// passes, and the visitor is refused those links and images.
//
// Every answer comes from the realm itself. The check sends the requests such
// a visitor's browser would send, through `realm.handle` and without
// credentials, so the realm's permissions and its policy decide each one
// exactly as they would decide the visitor's. Nothing here evaluates a
// permission or a policy grant of its own.

// The address the check's requests come from. A policy grant that admits
// callers who aren't signed in admits them by address: it refuses a caller
// whose address its blocklist names, counts each address against its rate
// limit, and refuses a caller whose address the server could not work out
// (see `AnonymousAdmission.callerFor`). A request made here never passed
// through the client-address middleware, so it would have no address and be
// refused as a blocked caller, though the realm admits real visitors. It
// carries an address instead, from the range reserved for documentation
// (RFC 5737), which is no real visitor's and which no blocklist written for
// real visitors names. It is an ordinary visitor's address, not one of the
// platform's own: infrastructure is exempt from blocklists, so marking the
// check as infrastructure would pass a grant whose blocklist refuses every
// visitor. Like a visitor's, the check's requests count against the grant's
// rate limit for this address, so a check repeated within one rate-limit
// window can be refused with a 429.
export const ANONYMOUS_HOME_PAGE_CHECK_ADDRESS = '192.0.2.200';

export interface AnonymousHomePageModule {
  // The module's URL, as a browser loading the card requests it.
  url: string;
  // The status the realm answered a visitor who isn't signed in with.
  status: number;
}

export interface AnonymousHomePageReport {
  // The card the realm serves at its root: its index card, or the card a
  // routing rule for `/` names. Undefined when a rule redirects `/`, or when
  // the realm's routes can't be read now (`temporarilyRefused`).
  homeCardId: string | undefined;
  // Where the realm sends a visitor to its root, when a routing rule
  // redirects `/`. The realm itself then serves no home card to check.
  redirectTo?: string;
  // Whether a visitor who isn't signed in may read the home card.
  homeCardReadable: boolean;
  // The status the realm answered that read with. Undefined when there is no
  // home card.
  homeCardStatus: number | undefined;
  // The home card's modules in this realm that a visitor who isn't signed in
  // can't load.
  unloadableModules: AnonymousHomePageModule[];
  // Whether a visitor who isn't signed in can read the home card and load
  // every one of its modules in this realm. The cards and files the home card
  // links to or shows are not checked.
  anonymousCanView: boolean;
  // Whether the realm turned one of the check's reads away for now, with a
  // 429 (a grant's rate limit for the check's address is used up) or a 503
  // (the realm could not count the read). The statuses above then don't say
  // whether a visitor may read the page, and the check is worth running again.
  temporarilyRefused: boolean;
  // How long the realm asked the check to wait, in seconds: the longest
  // `Retry-After` among the reads it turned away for now. Undefined when it
  // named none.
  retryAfterSeconds?: number;
}

// The statuses with which the realm turns a read away for now, rather than
// refusing it.
const TEMPORARY_REFUSALS = new Set([429, 503]);

export async function checkAnonymousHomePage(
  realm: Realm,
): Promise<AnonymousHomePageReport> {
  let home: Awaited<ReturnType<typeof homePage>>;
  try {
    home = await homePage(realm);
  } catch (e) {
    if (!(e instanceof HostRoutesReadError)) {
      throw e;
    }
    // The realm's host routes can't be read now, so its home page isn't
    // known. The check is worth running again.
    return {
      homeCardId: undefined,
      homeCardReadable: false,
      homeCardStatus: undefined,
      unloadableModules: [],
      anonymousCanView: false,
      temporarilyRefused: true,
    };
  }
  if ('redirectTo' in home) {
    return {
      homeCardId: undefined,
      redirectTo: home.redirectTo,
      homeCardReadable: false,
      homeCardStatus: undefined,
      unloadableModules: [],
      anonymousCanView: false,
      temporarilyRefused: false,
    };
  }
  let homeCardId = home.cardId;
  let temporarilyRefused = false;
  let retryAfterSeconds: number | undefined;
  let read = async (url: string, accept: string) => {
    let { status, retryAfter } = await anonymousRead(realm, url, accept);
    if (TEMPORARY_REFUSALS.has(status)) {
      temporarilyRefused = true;
      if (retryAfter !== undefined) {
        retryAfterSeconds = Math.max(retryAfterSeconds ?? 0, retryAfter);
      }
    }
    return status;
  };

  let homeCardStatus = await read(homeCardId, SupportedMimeType.CardJson);

  let unloadableModules: AnonymousHomePageModule[] = [];
  for (let url of await cardModules(realm, homeCardId)) {
    // A browser loading a card imports its modules with a plain `fetch`,
    // which asks for `*/*`: the realm's module serve answers it, and a
    // `readSource` grant is what opens that serve to a visitor who isn't
    // signed in.
    let status = await read(url, SupportedMimeType.All);
    if (status !== 200) {
      unloadableModules.push({ url, status });
    }
  }

  let homeCardReadable = homeCardStatus === 200;
  return {
    homeCardId,
    homeCardReadable,
    homeCardStatus,
    unloadableModules,
    anonymousCanView: homeCardReadable && unloadableModules.length === 0,
    temporarilyRefused,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

// What the realm serves at its root, decided as the host-mode index serve
// decides it (`serveIndex`): the routing rule for `/`, where the realm's
// routing map has one, and otherwise the realm's index card. Routing rules
// only ever name cards in the realm they belong to. The routing map holds only
// the fixed rules, but no dynamic route can answer `/`: each has a `:name`
// segment, and a `:name` segment matches one non-empty path segment.
export async function homePage(
  realm: Realm,
): Promise<{ cardId: string } | { redirectTo: string }> {
  let rule = hostRoutingRuleFor(await realm.getHostRoutingMap(), '/');
  if (rule) {
    return isRedirectRoutingRule(rule)
      ? { redirectTo: rule.redirectTo }
      : { cardId: rule.id };
  }
  return { cardId: new URL('index', realm.url).href };
}

// The modules in this realm that rendering the card loads, as URLs.
//
// They come from the card's dependencies on both index channels. The index
// visit's `deps` hold the module the card adopts from, every module that
// module imports in turn, and the modules of the fields and linked cards its
// search doc reads. The HTML renders' deps add what only rendering loads, such
// as a linked card the search doc doesn't follow. Reading the card's
// `adoptsFrom` alone would miss all but the first. Deps also list the cards
// and files the card read, and scoped CSS, which are not modules, so a dep
// counts as a module only where the realm holds a module file for it. The
// cards and files are left out, as the check covers only the home card and its
// code. Deps in other realms are left out too: their own realm's access
// decides them.
export async function cardModules(
  realm: Realm,
  cardId: string,
): Promise<string[]> {
  let cardURL = new URL(cardId);
  let entry = await realm.realmIndexQueryEngine.instance(cardURL);
  if (!entry) {
    return [];
  }
  let deps = [
    ...(entry.deps ?? []),
    ...(await realm.realmIndexQueryEngine.instanceRenderDeps(cardURL)),
  ];
  let modules = new Set<string>();
  for (let dep of deps) {
    if (isScopedCSSRequest(dep)) {
      continue;
    }
    let url: URL;
    try {
      url = realm.virtualNetwork.toURL(dep);
    } catch {
      continue;
    }
    if (!realm.paths.inRealm(url)) {
      continue;
    }
    let isModule = hasExecutableExtension(url.pathname)
      ? true
      : realmHoldsExtensionlessSourceModule(realm, url);
    if (isModule) {
      modules.add(url.href);
    }
  }
  return [...modules];
}

// The status the realm answers a visitor who isn't signed in with, for a
// `GET` of `url` asking for `accept`, and the `Retry-After` it sent, in
// seconds, when it sent one. The request carries no credentials.
// `addressHeaders` are the client-address headers it carries, so the realm
// admits, limits and refuses it as it would a request from that address. By
// default it comes from the check's own address.
export async function anonymousRead(
  realm: Realm,
  url: string,
  accept: string,
  addressHeaders: Record<string, string> = {
    [CLIENT_IP_HEADER]: ANONYMOUS_HOME_PAGE_CHECK_ADDRESS,
  },
): Promise<{ status: number; retryAfter?: number }> {
  let response: ResponseWithNodeStream | null = await realm.handle(
    new Request(url, {
      headers: {
        ...addressHeaders,
        Accept: accept,
      },
    }),
  );
  if (!response) {
    return { status: 404 };
  }
  // Only the status matters, so release the body rather than read it.
  response.nodeStream?.destroy();
  await response.body?.cancel().catch(() => undefined);
  let retryAfter = Number(response.headers.get('Retry-After'));
  return {
    status: response.status,
    ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfter } : {}),
  };
}

// The status alone, for a caller that has no use for `Retry-After`.
export async function anonymousStatus(
  realm: Realm,
  url: string,
  accept: string,
  addressHeaders?: Record<string, string>,
): Promise<number> {
  return (await anonymousRead(realm, url, accept, addressHeaders)).status;
}
