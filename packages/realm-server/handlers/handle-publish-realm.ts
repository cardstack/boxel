// `POST /_publish-realm`: the codec and adapter of the route served from the
// `publishRealm` and `publishRealmOverride` procedures (`realm-procedures/
// procedures/publish-realm.ts`). The adapter reads the body before Clear,
// picks the override mode only when the source realm's domain override
// applies to the caller and the published URL, and otherwise checks the
// published URL's domain; the call is then cleared against the source realm.

import type Koa from 'koa';
import {
  ensureTrailingSlash,
  logger,
  PUBLISHED_COPY_EDITED,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import { fetchSessionRoom } from '@cardstack/runtime-common/db-queries/session-room-queries';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { guardOf, tagGuard } from '../lib/route-guards.ts';
import {
  fetchRequestFromContext,
  requesterOfRequest,
  sendResponseForError,
  sendResponseForSystemError,
  sendResponseForUnprocessableEntity,
  setContextResponse,
} from '../middleware/index.ts';
import {
  answeringFailures,
  listedOrNamedRealmTarget,
  serve,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import {
  maybeApplyPublishedRealmOverride,
  publishRealm,
  publishRealmOverride,
  PublishedRealmAtHostURLError,
  PublishedRealmEditedError,
  PublishedRealmURLTakenError,
  type PublishedRealm,
  type PublishRealmInput,
} from '../realm-procedures/procedures/publish-realm.ts';
import type { RealmServerDeps } from '../realm-procedures/server.ts';
import type { RealmServerTokenClaim } from '../utils/jwt.ts';

const log = logger('handle-publish');

const PUBLISH_REQUEST = 'publishRequest';

// What the body asks for and which mode publishes it, or the 400 that says
// what is wrong with it.
type PublishRequest =
  | { input: PublishRealmInput; override: boolean }
  | { invalid: string };

// Read once per request, by the adapter, and kept for the codec.
async function publishRequestOf(
  ctxt: Koa.Context,
  server: RealmServerDeps,
): Promise<PublishRequest> {
  let state = ctxt.state as Record<string, unknown>;
  if (!(PUBLISH_REQUEST in state)) {
    state[PUBLISH_REQUEST] = await readPublishRequest(ctxt, server);
  }
  return state[PUBLISH_REQUEST] as PublishRequest;
}

async function readPublishRequest(
  ctxt: Koa.Context,
  { dbAdapter, matrixClient, domainsForPublishedRealms }: RealmServerDeps,
): Promise<PublishRequest> {
  let request = await fetchRequestFromContext(ctxt);
  let body = await request.text();
  let json: Record<string, any>;
  try {
    json = JSON.parse(body);
  } catch (e) {
    return { invalid: 'Request body is not valid JSON-API - invalid JSON' };
  }
  if (!json.sourceRealmURL) {
    return { invalid: 'sourceRealmURL is required' };
  }
  if (!json.publishedRealmURL) {
    return { invalid: 'publishedRealmURL is required' };
  }

  let sourceRealmURL = ensureTrailingSlash(json.sourceRealmURL);
  let publishedRealmURL = ensureTrailingSlash(json.publishedRealmURL);
  let refuseIfEdited = json.refuseIfEdited === true;

  let requester = requesterOfRequest(ctxt);
  if (requester.kind !== 'user') {
    // Clear refuses a caller who isn't a user; nothing more is read for it.
    return {
      input: {
        sourceRealmURL,
        publishedRealmURL,
        sessionRoom: undefined,
        refuseIfEdited,
      },
      override: false,
    };
  }
  let ownerUserId = requester.bearer;
  // An OAuth caller carries no session claims (ADR 021 §1.5), so its session
  // room is the one the user's account records.
  let sessionRoom =
    (ctxt.state.token as RealmServerTokenClaim | undefined)?.sessionRoom ??
    (await fetchSessionRoom(dbAdapter, ownerUserId)) ??
    undefined;

  let overrideResult = await maybeApplyPublishedRealmOverride(
    dbAdapter,
    ownerUserId,
    matrixClient.serverName,
    sourceRealmURL,
    publishedRealmURL,
  );
  if (overrideResult.applied) {
    log.info(
      `Overriding publishedRealmURL for ${ownerUserId} from ${publishedRealmURL} to ${overrideResult.publishedRealmURL}`,
    );
    return {
      input: {
        sourceRealmURL,
        publishedRealmURL: overrideResult.publishedRealmURL,
        sessionRoom,
        refuseIfEdited,
      },
      override: true,
    };
  }

  let validPublishedRealmDomains = Object.values(
    domainsForPublishedRealms || {},
  );
  try {
    let publishedURL = new URL(publishedRealmURL);
    if (validPublishedRealmDomains.length > 0) {
      let isValidDomain = validPublishedRealmDomains.some(
        (domain) =>
          publishedURL.host.endsWith(domain) ||
          publishedURL.hostname.endsWith(domain),
      );
      if (!isValidDomain) {
        return {
          invalid: `publishedRealmURL must use a valid domain ending with one of: ${validPublishedRealmDomains.join(', ')}`,
        };
      }
    }
  } catch (e) {
    return { invalid: 'publishedRealmURL is not a valid URL' };
  }
  return {
    input: { sourceRealmURL, publishedRealmURL, sessionRoom, refuseIfEdited },
    override: false,
  };
}

function publishRealmCodec(
  server: RealmServerDeps,
): ServeCodec<PublishRealmInput, PublishedRealm, UserRequester> {
  return {
    // The source realm. One the registry doesn't list has no permission rows,
    // so Clear refuses it as one the caller may not publish.
    async target(ctxt, { dbAdapter }) {
      let read = await publishRequestOf(ctxt, server);
      if ('invalid' in read) {
        return targetRefusal(ctxt, { code: 'invalid-input' }, read.invalid);
      }
      let realm = new URL(read.input.sourceRealmURL).href;
      return await listedOrNamedRealmTarget(dbAdapter, realm);
    },
    async input(ctxt) {
      let read = await publishRequestOf(ctxt, server);
      if ('invalid' in read) {
        throw new Error('a publish request with an invalid body was cleared');
      }
      return read.input;
    },
    // Built directly rather than through `createResponse`: the published
    // realm may not be mounted on this instance (a new publish mounts it on
    // its first request), so there is no Realm to read a URL from.
    //
    // `Location` points the client at the status monitor of this accepted
    // but not yet complete request (RFC 9110 §15.3.3): the published realm's
    // readiness check, which resolves once it is indexed and viewable, and
    // `Retry-After` hints the poll interval. `awaitPrerenderHtml` holds that
    // readiness until the rendered HTML is live, not just the index: a
    // published realm's HTML is its deliverable.
    async encode(
      ctxt,
      {
        publishedRealmId,
        sourceRealmURL,
        publishedRealmURL,
        lastPublishedAt,
        publicReadable,
      },
    ) {
      let readinessCheckURL = `${publishedRealmURL}_readiness-check?awaitPrerenderHtml=true`;
      await setContextResponse(
        ctxt,
        new Response(
          JSON.stringify(
            {
              data: {
                type: 'published_realm',
                id: publishedRealmId,
                attributes: {
                  sourceRealmURL,
                  publishedRealmURL,
                  lastPublishedAt,
                  status: 'pending',
                },
              },
            },
            null,
            2,
          ),
          {
            status: 202,
            headers: {
              'content-type': SupportedMimeType.JSONAPI,
              Location: readinessCheckURL,
              'Retry-After': '1',
              'X-Boxel-Realm-Url': publishedRealmURL,
              ...(publicReadable && {
                'X-Boxel-Realm-Public-Readable': 'true',
              }),
            },
          },
        ),
      );
    },
  };
}

// The route as an ordinary caller meets it carries the usual mode's guard
// tag. A URL another realm already publishes is answered 409, and so is a copy
// edited since its last publish when the body asks `refuseIfEdited`, with a
// `code` that tells it apart. Any other failure is answered 500 with its
// message, or 503 when the realm's write lock timed out.
export default function handlePublishRealm(
  server: RealmServerDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let codec = publishRealmCodec(server);
  let usual = serve(publishRealm, server, codec);
  let override = serve(publishRealmOverride, server, codec);
  let guard = guardOf(usual);
  if (!guard) {
    throw new Error('serve() returned a handler without its guard tag');
  }
  let dispatch = tagGuard(async function (ctxt: Koa.Context, next: Koa.Next) {
    let read = await publishRequestOf(ctxt, server);
    if ('override' in read && read.override) {
      await override(ctxt, next);
    } else {
      await usual(ctxt, next);
    }
  }, guard);
  return answeringFailures(dispatch, async (ctxt, error: any) => {
    if (error instanceof PublishedRealmURLTakenError) {
      await sendResponseForError(ctxt, 409, 'Conflict', error.message);
      return;
    }
    // Not a 409, which a client may answer by removing the copy and
    // publishing again.
    if (error instanceof PublishedRealmAtHostURLError) {
      await sendResponseForUnprocessableEntity(ctxt, error.message);
      return;
    }
    if (error instanceof PublishedRealmEditedError) {
      await setContextResponse(
        ctxt,
        new Response(
          JSON.stringify({
            errors: [
              {
                status: 409,
                title: 'Conflict',
                code: PUBLISHED_COPY_EDITED,
                message: error.message,
              },
            ],
          }),
          {
            status: 409,
            statusText: 'Conflict',
            headers: { 'content-type': SupportedMimeType.JSONAPI },
          },
        ),
      );
      return;
    }
    log.error('Error publishing realm:', error);
    await sendResponseForSystemError(ctxt, error.message, error);
  });
}
