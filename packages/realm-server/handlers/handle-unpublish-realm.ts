// `POST /_unpublish-realm`: the codec and adapter of the route served from the
// `unpublishRealm` procedure (`realm-procedures/procedures/
// unpublish-realm.ts`). The codec reads the published realm from the body and
// clears the call against its source realm, and answers the realm as it was
// published.

import type Koa from 'koa';
import * as Sentry from '@sentry/node';
import {
  createResponse,
  logger,
  SupportedMimeType,
  type Realm,
} from '@cardstack/runtime-common';
import { withDisclosure } from '@cardstack/runtime-common/realm-procedures/disclose';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  fetchRequestFromContext,
  requesterOfRequest,
  sendResponseForSystemError,
  setContextResponse,
} from '../middleware/index.ts';
import {
  answeringFailures,
  registeredRealmTarget,
  serve,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import {
  publishedRealmNotFound,
  publishedRealmRow,
  unpublishRealm,
  unpublishRealmDescriptor,
  type UnpublishedRealm,
  type UnpublishRealmInput,
} from '../realm-procedures/procedures/unpublish-realm.ts';
import type { RealmServerDeps } from '../realm-procedures/server.ts';

const log = logger('handle-unpublish');

// The published realm the body names, with one trailing slash, or the 400
// that says what is wrong with the body.
async function publishedRealmOf(
  ctxt: Koa.Context,
): Promise<string | { invalid: string }> {
  let request = await fetchRequestFromContext(ctxt);
  let body = await request.text();
  let json: Record<string, any>;
  try {
    json = JSON.parse(body);
  } catch (e) {
    return { invalid: 'Request body is not valid JSON-API - invalid JSON' };
  }
  if (!json.publishedRealmURL) {
    return { invalid: 'publishedRealmURL is required' };
  }
  return json.publishedRealmURL.endsWith('/')
    ? json.publishedRealmURL
    : `${json.publishedRealmURL}/`;
}

export const unpublishRealmCodec: ServeCodec<
  UnpublishRealmInput,
  UnpublishedRealm,
  UserRequester
> = {
  // The call is about the published realm's source. A published realm the
  // registry doesn't list is refused 422 before Clear, and a source it
  // doesn't list answers as one the caller doesn't administer.
  async target(ctxt, { dbAdapter }) {
    let published = await publishedRealmOf(ctxt);
    if (typeof published !== 'string') {
      return targetRefusal(ctxt, { code: 'invalid-input' }, published.invalid);
    }
    let row = await publishedRealmRow(dbAdapter, published);
    if (!row) {
      return targetRefusal(
        ctxt,
        { code: 'unprocessable' },
        publishedRealmNotFound(published),
      );
    }
    let source = await registeredRealmTarget(
      dbAdapter,
      new URL(row.source_url).href,
    );
    if (!source) {
      let requester = requesterOfRequest(ctxt);
      return targetRefusal(
        ctxt,
        { code: 'forbidden' },
        unpublishRealmDescriptor.posture.messages.forbidden(
          requester.kind === 'user' ? requester.bearer : requester.kind,
        ),
      );
    }
    return source;
  },
  async input(ctxt) {
    return { publishedRealmURL: (await publishedRealmOf(ctxt)) as string };
  },
  async encode(ctxt, { published, realm }) {
    // The published realm's permissions are gone, so the answer discloses it
    // with none: `createResponse` needs only its URL.
    await setContextResponse(
      ctxt,
      createResponse({
        body: JSON.stringify(
          {
            data: {
              type: 'unpublished_realm',
              id: published.disk_id,
              attributes: {
                sourceRealmURL: published.source_url,
                publishedRealmURL: published.url,
                lastPublishedAt: published.last_published_at,
              },
            },
          },
          null,
          2,
        ),
        init: {
          status: 200,
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        },
        requestContext: withDisclosure({
          realm: realm as Realm,
          permissions: {},
        }),
      }),
    );
  },
};

// A failure of the work is logged and answered 500 with its message, or 503
// when the realm's write lock timed out, as the route always has.
export default function handleUnpublishRealm(
  server: RealmServerDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return answeringFailures(
    serve(unpublishRealm, server, unpublishRealmCodec),
    async (ctxt, error) => {
      let named = await publishedRealmOf(ctxt).catch(() => undefined);
      log.error(
        `Error unpublishing realm ${typeof named === 'string' ? named : ''}:`,
        error,
      );
      Sentry.captureException(error);
      await sendResponseForSystemError(ctxt, error.message, error);
    },
  );
}
