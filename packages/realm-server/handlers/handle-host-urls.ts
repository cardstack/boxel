import type Koa from 'koa';
import {
  logger,
  param,
  query,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import {
  fetchRequestFromContext,
  requesterOfRequest,
  sendResponseForError,
  sendResponseForNotFound,
  sendResponseForSystemError,
  setContextResponse,
} from '../middleware/index.ts';
import { normalizeRealmURL } from '../utils/realm-url.ts';
import type { AdmittedRequester } from '../realm-procedures/procedure.ts';
import type { Target } from '../realm-procedures/clearance.ts';
import {
  answeringFailures,
  callerTarget,
  realmTarget,
  registeredRealmTarget,
  serve,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import type { RealmServerDeps } from '../realm-procedures/server.ts';
import {
  CONNECT_STATUS_FAILURE,
  type ConnectStatus,
  type ConnectStatusInput,
} from '../realm-procedures/procedures/connect-status.ts';
import {
  checkHostURLHomePage,
  listHostURLs,
  takeOverLegacyAddress,
  mountHostURL,
  unmountHostURL,
  updateHostURL,
  type HomePageCheckOutcome,
  type HomePageCheckUnavailable,
  type HostURL,
  type HostURLList,
  type MountHostURLInput,
  type TakeOverLegacyAddressInput,
  type MountHostURLOutcome,
  type UnmountHostURLInput,
  type UpdateHostURLInput,
} from '../realm-procedures/procedures/host-urls.ts';
import {
  VISITOR_ACCESS_FAILURE,
  type VisitorAccessOutcome,
  type VisitorAccessRules,
} from '../realm-procedures/procedures/visitor-access.ts';
import type { VisitorAccessChoice } from '../lib/visitor-access.ts';

// The endpoints that list, add (mount) and remove (unmount) a realm's host
// URLs, and mark one canonical (ADR 033): the routes' adapters over the host
// URL procedures (`realm-procedures/procedures/host-urls.ts`), which say who
// may use them and what each change does.
//
//   GET    /_host-urls?realm=<realm URL>  the realm's host URLs, with the
//                                         Boxel Space URL it can be mounted
//                                         at as `meta.boxelSpaceURL`, and
//                                         its legacy sites as `meta.legacySites`
//   GET    /_host-urls/home-page-check?realm=<realm URL>
//                                         whether the realm can be mounted
//   GET    /_host-urls/visitor-access?realm=<realm URL>
//                                         the realm's cards, and which of them
//                                         visitors who aren't signed in reach
//                                         and see
//   POST   /_host-urls/visitor-access?realm=<realm URL>
//                                         the policy rules that would open
//                                         exactly the cards the body names
//   POST   /_host-urls                    mount: add a host URL
//   POST   /_host-urls/take-over-legacy-address
//                                         mount the realm at the address of a
//                                         site it published with v1, and
//                                         delete the site's copy
//   PATCH  /_host-urls/:id                mark a host URL canonical, or turn
//                                         its Connect switch on or off
//   DELETE /_host-urls/:id                unmount: remove a host URL
//
// A host URL is a JSON:API resource of type `host-url`:
//
//   { "type": "host-url", "id": "<uuid>",
//     "attributes": { "realmURL": "...", "url": "...",
//                     "kind": "boxel-space" | "site-name" | "custom-domain",
//                     "isCanonical": true, "connect": false } }
//
// Each codec reads, before Clear, what names the realm and everything it
// answers 400 for, so a malformed request is answered 400 whoever sends it;
// a realm the registry doesn't list, or a host URL id it doesn't hold, is
// answered 404. A failure no one worded is logged on this module's channel
// and answered 500, as the routes always answered it.

const log = logger('realm-server:host-urls');

const HOST_URL_TYPE = 'host-url';
const LEGACY_TAKEOVER_TYPE = 'legacy-address-takeover';
const VISITOR_ACCESS_CHOICE_TYPE = 'visitor-access-choice';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Handler = (ctxt: Koa.Context, next: Koa.Next) => Promise<void>;

type UserRequester = AdmittedRequester<'user'>;

// `GET /_host-urls?realm=…`: the realm's host URLs.
export function handleListHostURLs(server: RealmServerDeps): Handler {
  let codec: ServeCodec<Record<string, never>, HostURLList, UserRequester> = {
    target: realmQueryTarget,
    async input() {
      return {};
    },
    async encode(ctxt, { hostURLs, boxelSpaceURL, legacySites }) {
      await sendDocument(ctxt, 200, {
        data: hostURLs.map(resource),
        meta: { ...(boxelSpaceURL ? { boxelSpaceURL } : {}), legacySites },
      });
    },
  };
  return answeringFailures(
    serve(listHostURLs, server, codec),
    answerFailure('Error listing host URLs:'),
  );
}

// `GET /_host-urls/home-page-check?realm=…`: the anonymous home page check
// (`lib/anonymous-home-page.ts`) for a realm, as a `home-page-check` resource
// whose attributes are the check's report.
export function handleHostURLHomePageCheck(server: RealmServerDeps): Handler {
  let codec: ServeCodec<
    Record<string, never>,
    HomePageCheckOutcome,
    UserRequester
  > = {
    target: realmQueryTarget,
    async input() {
      return {};
    },
    async encode(ctxt, outcome, clearance) {
      if ('checkUnavailable' in outcome) {
        await sendCheckUnavailable(ctxt, outcome);
        return;
      }
      await sendDocument(ctxt, 200, {
        data: {
          type: 'home-page-check',
          id: clearance.subject.kind === 'realm' ? clearance.subject.realm : '',
          attributes: outcome.report,
        },
      });
    },
  };
  return answeringFailures(
    serve(checkHostURLHomePage, server, codec),
    answerFailure('Error checking the home page of a realm:'),
  );
}

// `GET /_host-urls/visitor-access?realm=…`: the adapter over the
// `visitorAccess` procedure. The answer is a `visitor-access` resource: the
// realm's cards, how a visitor who isn't signed in would reach each, and
// whether they may see it now (`lib/visitor-access.ts`).
export const visitorAccessCodec: ServeCodec<
  Record<string, never>,
  VisitorAccessOutcome,
  AdmittedRequester<'user'>
> = {
  target: realmTarget((ctxt) => ctxt.query.realm),
  async input() {
    return {};
  },
  async encode(ctxt, outcome, clearance) {
    if ('notMounted' in outcome) {
      await sendResponseForNotFound(
        ctxt,
        `Realm not found: ${outcome.notMounted}`,
      );
      return;
    }
    await sendDocument(ctxt, 200, {
      data: {
        type: 'visitor-access',
        id: clearance.subject.kind === 'realm' ? clearance.subject.realm : '',
        attributes: outcome,
      },
    });
  },
  failure: VISITOR_ACCESS_FAILURE,
};

// `POST /_host-urls/visitor-access?realm=…`: the adapter over the
// `proposeVisitorAccess` procedure. The body is a `visitor-access-choice`
// resource whose attributes `public` and `signedIn` list card ids; every card
// in neither stays private. The answer is a `visitor-access-rules` resource
// with the rules, which the caller writes to the realm's policy card itself.
export const proposeVisitorAccessCodec: ServeCodec<
  VisitorAccessChoice,
  VisitorAccessRules,
  AdmittedRequester<'user'>
> = {
  target: realmTarget((ctxt) => ctxt.query.realm),
  async input(ctxt) {
    let body = await jsonBody(ctxt);
    if ('refused' in body) {
      return body.refused;
    }
    let { public: publicIds, signedIn = [] } =
      resourceAttributes(body.json, VISITOR_ACCESS_CHOICE_TYPE) ?? {};
    if (!isStringList(publicIds) || !isStringList(signedIn)) {
      return invalid(
        ctxt,
        `The request body must be a ${VISITOR_ACCESS_CHOICE_TYPE} resource whose attributes public and signedIn are lists of card ids`,
      );
    }
    return { public: publicIds, signedIn };
  },
  async encode(ctxt, { rules }, clearance) {
    await sendDocument(ctxt, 200, {
      data: {
        type: 'visitor-access-rules',
        id: clearance.subject.kind === 'realm' ? clearance.subject.realm : '',
        attributes: { rules },
      },
    });
  },
  failure: VISITOR_ACCESS_FAILURE,
};

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

// `POST /_host-urls`: mount the realm the body names at a host URL.
export function handleMountHostURL(server: RealmServerDeps): Handler {
  let codec: ServeCodec<MountHostURLInput, MountHostURLOutcome, UserRequester> =
    {
      async target(ctxt, deps) {
        let read = await mountAttributes(ctxt);
        if ('refused' in read) {
          return read.refused;
        }
        return await registeredTarget(ctxt, deps, read.realmURL.href);
      },
      async input(ctxt) {
        let read = await mountAttributes(ctxt);
        return 'refused' in read ? read.refused : { url: read.url };
      },
      async encode(ctxt, outcome) {
        if ('checkUnavailable' in outcome) {
          await sendCheckUnavailable(ctxt, outcome);
          return;
        }
        await sendDocument(ctxt, 201, { data: resource(outcome.mounted) });
      },
    };
  return answeringFailures(
    serve(mountHostURL, server, codec),
    answerFailure('Error mounting a host URL:'),
  );
}

// `POST /_host-urls/take-over-legacy-address`: mount the realm the body names
// at the address of the site it names, which that realm published with v1,
// and delete the site's copy. The body is a `legacy-address-takeover` resource
// with the attributes `realmURL` and `publishedRealmURL`; the answer is the
// host URL, as a mount's is.
export function handleTakeOverLegacyAddress(server: RealmServerDeps): Handler {
  let codec: ServeCodec<
    TakeOverLegacyAddressInput,
    MountHostURLOutcome,
    UserRequester
  > = {
    async target(ctxt, deps) {
      let read = await takeoverAttributes(ctxt);
      if ('refused' in read) {
        return read.refused;
      }
      return await registeredTarget(ctxt, deps, read.realmURL.href);
    },
    async input(ctxt) {
      let read = await takeoverAttributes(ctxt);
      return 'refused' in read
        ? read.refused
        : { publishedRealmURL: read.publishedRealmURL.href };
    },
    async encode(ctxt, outcome) {
      if ('checkUnavailable' in outcome) {
        await sendCheckUnavailable(ctxt, outcome);
        return;
      }
      await sendDocument(ctxt, 201, { data: resource(outcome.mounted) });
    },
  };
  return answeringFailures(
    serve(takeOverLegacyAddress, server, codec),
    answerFailure('Error taking over a legacy address:'),
  );
}

// `PATCH /_host-urls/:id`: mark a host URL canonical (`isCanonical: true`),
// turn its Connect switch on or off (`connect`), or both.
export function handleUpdateHostURL(server: RealmServerDeps): Handler {
  let codec: ServeCodec<UpdateHostURLInput, HostURL, UserRequester> = {
    async target(ctxt, deps) {
      let read = await updateAttributes(ctxt);
      if ('refused' in read) {
        return read.refused;
      }
      return await hostURLTarget(ctxt, deps);
    },
    async input(ctxt) {
      let read = await updateAttributes(ctxt);
      if ('refused' in read) {
        return read.refused;
      }
      return { id: ctxt.params.id as string, ...read.change };
    },
    async encode(ctxt, hostURL) {
      await sendDocument(ctxt, 200, { data: resource(hostURL) });
    },
  };
  return answeringFailures(
    serve(updateHostURL, server, codec),
    answerFailure('Error updating a host URL:'),
  );
}

// `DELETE /_host-urls/:id`: unmount a host URL.
export function handleUnmountHostURL(server: RealmServerDeps): Handler {
  let codec: ServeCodec<UnmountHostURLInput, void, UserRequester> = {
    target: hostURLTarget,
    async input(ctxt) {
      return { id: ctxt.params.id as string };
    },
    async encode(ctxt) {
      await setContextResponse(ctxt, new Response(null, { status: 204 }));
    },
  };
  return answeringFailures(
    serve(unmountHostURL, server, codec),
    answerFailure('Error unmounting a host URL:'),
  );
}

// `GET /_connect-status?site=<origin>`: the codec `serve` runs
// `connectStatus` with (`realm-procedures/procedures/connect-status.ts`). It
// decodes the site and words the answer.
//
//   → { "available": true, "realm": "<realm URL>" } | { "available": false }
export const connectStatusCodec: ServeCodec<
  ConnectStatusInput,
  ConnectStatus,
  AdmittedRequester<'user-or-anonymous'>
> = {
  target: callerTarget,
  async input(ctxt) {
    let site = ctxt.query.site;
    let siteURL: URL | undefined;
    try {
      siteURL = typeof site === 'string' ? new URL(site) : undefined;
    } catch {
      siteURL = undefined;
    }
    if (!siteURL) {
      return {
        refusal: true,
        kind: 'final',
        reason: { code: 'invalid-input' },
        requester: requesterOfRequest(ctxt),
        message: 'The site query parameter must be a URL',
      };
    }
    return { site: siteURL };
  },
  async encode(ctxt, status) {
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify(status), {
        status: 200,
        headers: {
          'content-type': SupportedMimeType.JSON,
          'cache-control': 'no-store',
        },
      }),
    );
  },
  failure: CONNECT_STATUS_FAILURE,
};

// How the routes answer a failure no one worded: logged on this module's
// channel with the route's own words, and answered 500 (or 503 for a write
// lock that timed out).
function answerFailure(
  line: string,
): (ctxt: Koa.Context, error: unknown) => Promise<void> {
  return async (ctxt, error) => {
    log.error(line, error);
    await sendResponseForSystemError(ctxt, 'Internal server error', error);
  };
}

// The realm the `realm` query parameter names.
async function realmQueryTarget(
  ctxt: Koa.Context,
  deps: Pick<RealmServerDeps, 'dbAdapter'>,
): Promise<Target | Refusal> {
  let rawRealmURL = ctxt.query.realm;
  let realmURL =
    typeof rawRealmURL === 'string' ? normalizeRealmURL(rawRealmURL) : null;
  if (!realmURL) {
    return invalid(ctxt, 'The realm query parameter must be a realm URL');
  }
  return await registeredTarget(ctxt, deps, realmURL.href);
}

// The realm at `realm`, a realm URL in its registered form, as the registry
// records it.
async function registeredTarget(
  ctxt: Koa.Context,
  { dbAdapter }: Pick<RealmServerDeps, 'dbAdapter'>,
  realm: string,
): Promise<Target | Refusal> {
  return (
    (await registeredRealmTarget(dbAdapter, realm)) ??
    targetRefusal(
      ctxt,
      { code: 'not-found', id: realm },
      `Realm not found: ${realm}`,
    )
  );
}

// The realm of the host URL `:id` names.
async function hostURLTarget(
  ctxt: Koa.Context,
  deps: Pick<RealmServerDeps, 'dbAdapter'>,
): Promise<Target | Refusal> {
  let id = ctxt.params.id as string | undefined;
  let notFound = () =>
    targetRefusal(
      ctxt,
      { code: 'not-found', id: id ?? '' },
      'Host URL not found',
    );
  if (!id || !UUID_RE.test(id)) {
    return notFound();
  }
  let [row] = (await query(deps.dbAdapter, [
    `SELECT r.url AS realm_url`,
    `FROM realm_host_urls h JOIN realm_registry r ON r.id = h.realm_id`,
    `WHERE h.id =`,
    param(id),
  ])) as unknown as { realm_url: string }[];
  if (!row) {
    return notFound();
  }
  return await registeredTarget(ctxt, deps, row.realm_url);
}

// A mount's body: the realm URL and the host URL it names, or why it names
// none.
async function mountAttributes(
  ctxt: Koa.Context,
): Promise<{ realmURL: URL; url: URL } | { refused: Refusal }> {
  let body = await jsonBody(ctxt);
  if ('refused' in body) {
    return body;
  }
  let attributes = resourceAttributes(body.json);
  if (
    !attributes ||
    typeof attributes.realmURL !== 'string' ||
    typeof attributes.url !== 'string'
  ) {
    return {
      refused: invalid(
        ctxt,
        `The request body must be a ${HOST_URL_TYPE} resource with the attributes realmURL and url`,
      ),
    };
  }
  let realmURL = normalizeRealmURL(attributes.realmURL);
  if (!realmURL) {
    return { refused: invalid(ctxt, 'realmURL is not a valid URL') };
  }
  let url: URL;
  try {
    url = new URL(attributes.url);
  } catch {
    return { refused: invalid(ctxt, 'url is not a valid URL') };
  }
  return { realmURL, url };
}

// A takeover's body: the realm URL and the legacy site it names, or why it
// names none.
async function takeoverAttributes(
  ctxt: Koa.Context,
): Promise<{ realmURL: URL; publishedRealmURL: URL } | { refused: Refusal }> {
  let body = await jsonBody(ctxt);
  if ('refused' in body) {
    return body;
  }
  let attributes = resourceAttributes(body.json, LEGACY_TAKEOVER_TYPE);
  let realmURL =
    typeof attributes?.realmURL === 'string'
      ? normalizeRealmURL(attributes.realmURL)
      : null;
  let publishedRealmURL =
    typeof attributes?.publishedRealmURL === 'string'
      ? normalizeRealmURL(attributes.publishedRealmURL)
      : null;
  if (!realmURL || !publishedRealmURL) {
    return {
      refused: invalid(
        ctxt,
        `The request body must be a ${LEGACY_TAKEOVER_TYPE} resource with the URL attributes realmURL and publishedRealmURL`,
      ),
    };
  }
  return { realmURL, publishedRealmURL };
}

// An update's body: what to change, or why it names nothing to change.
async function updateAttributes(
  ctxt: Koa.Context,
): Promise<{ change: Omit<UpdateHostURLInput, 'id'> } | { refused: Refusal }> {
  let body = await jsonBody(ctxt);
  if ('refused' in body) {
    return body;
  }
  let attributes = resourceAttributes(body.json);
  let markCanonical = attributes?.isCanonical === true;
  let connect =
    typeof attributes?.connect === 'boolean' ? attributes.connect : undefined;
  if (
    !attributes ||
    (attributes.isCanonical !== undefined && !markCanonical) ||
    (attributes.connect !== undefined && connect === undefined) ||
    (!markCanonical && connect === undefined)
  ) {
    return {
      refused: invalid(
        ctxt,
        `The request body must be a ${HOST_URL_TYPE} resource with the attribute isCanonical set to true, the boolean attribute connect, or both. To stop a host URL being canonical, mark another one canonical.`,
      ),
    };
  }
  return {
    change: { markCanonical, ...(connect !== undefined ? { connect } : {}) },
  };
}

type JSONBody = { json: Record<string, unknown> } | { refused: Refusal };

// Each request's body, parsed once: a codec's `target` and `input` both read
// it, and a request stream that wasn't cached as text can be read only once.
const jsonBodies = new WeakMap<Koa.Context, Promise<JSONBody>>();

function jsonBody(ctxt: Koa.Context): Promise<JSONBody> {
  let body = jsonBodies.get(ctxt);
  if (!body) {
    body = parseJSONBody(ctxt);
    jsonBodies.set(ctxt, body);
  }
  return body;
}

async function parseJSONBody(ctxt: Koa.Context): Promise<JSONBody> {
  let request = await fetchRequestFromContext(ctxt);
  try {
    let json = JSON.parse(await request.text());
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      return { json };
    }
  } catch {
    // answered below
  }
  return { refused: invalid(ctxt, 'Request body is not valid JSON') };
}

function resourceAttributes(
  body: Record<string, unknown>,
  type = HOST_URL_TYPE,
): Record<string, unknown> | undefined {
  let data = body.data as Record<string, unknown> | undefined;
  if (
    !data ||
    typeof data !== 'object' ||
    data.type !== type ||
    !data.attributes ||
    typeof data.attributes !== 'object'
  ) {
    return undefined;
  }
  return data.attributes as Record<string, unknown>;
}

// Answered 400 with `message`.
function invalid(ctxt: Koa.Context, message: string): Refusal {
  return targetRefusal(ctxt, { code: 'invalid-input' }, message);
}

// The answer when the realm turned the home page check's reads away for now
// (see `temporarilyRefused`): a 503 the client can retry, with the realm's own
// `Retry-After` when it named one, rather than a report that would ask a
// writer to open what the realm may already open.
async function sendCheckUnavailable(
  ctxt: Koa.Context,
  { checkUnavailable: { retryAfterSeconds } }: HomePageCheckUnavailable,
) {
  await sendResponseForError(
    ctxt,
    503,
    'Service Unavailable',
    "The realm turned the home page check away for now, so it can't say whether visitors may read the home page. Try again shortly.",
  );
  if (retryAfterSeconds !== undefined) {
    ctxt.set('Retry-After', String(retryAfterSeconds));
  }
}

function resource({ id, ...attributes }: HostURL) {
  return { type: HOST_URL_TYPE, id, attributes };
}

async function sendDocument(
  ctxt: Koa.Context,
  status: number,
  document: unknown,
): Promise<void> {
  await setContextResponse(
    ctxt,
    new Response(JSON.stringify(document, null, 2), {
      status,
      headers: { 'content-type': SupportedMimeType.JSONAPI },
    }),
  );
}
