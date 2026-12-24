// `GET /_publish-progress`: the codec and adapter of the route served from
// the `readPublishProgress` procedure (`realm-procedures/procedures/
// publish-progress.ts`). The codec reads the published realm from the query
// and clears the call against its source realm, and answers the progress
// uncached.

import type Koa from 'koa';
import {
  ensureTrailingSlash,
  param,
  query,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  requesterOfRequest,
  sendResponseForSystemError,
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
  publishProgressForbidden,
  readPublishProgress,
  type PublishProgress,
  type PublishProgressInput,
} from '../realm-procedures/procedures/publish-progress.ts';
import type { RealmServerDeps } from '../realm-procedures/server.ts';

// The published realm the query names, normalized with one trailing slash, or
// the 400 that names what is wrong with it.
function publishedRealmOf(ctxt: Koa.Context): string | { invalid: string } {
  let named = ctxt.query.published_realm_url as string | undefined;
  if (!named) {
    return { invalid: 'published_realm_url query parameter is required' };
  }
  try {
    return ensureTrailingSlash(new URL(named).href);
  } catch (_error) {
    return { invalid: 'published_realm_url is not a valid URL' };
  }
}

// The published realm of a request Clear admitted, whose target step refused
// any request that names none.
function clearedPublishedRealmOf(ctxt: Koa.Context): string {
  let published = publishedRealmOf(ctxt);
  if (typeof published !== 'string') {
    throw new Error('a publish progress request naming no realm was cleared');
  }
  return published;
}

export const publishProgressCodec: ServeCodec<
  PublishProgressInput,
  PublishProgress,
  UserRequester
> = {
  // The call is about the published realm's source. A published realm the
  // registry doesn't know has no source, and is answered the same 403 as one
  // the caller doesn't administer.
  async target(ctxt, { dbAdapter }) {
    let published = publishedRealmOf(ctxt);
    if (typeof published !== 'string') {
      return targetRefusal(ctxt, { code: 'invalid-input' }, published.invalid);
    }
    let [row] = (await query(dbAdapter, [
      `SELECT source_url FROM realm_registry WHERE kind = 'published' AND url =`,
      param(published),
    ])) as { source_url: string | null }[];
    if (!row?.source_url) {
      let requester = requesterOfRequest(ctxt);
      return targetRefusal(
        ctxt,
        { code: 'forbidden' },
        publishProgressForbidden(
          requester.kind === 'user' ? requester.bearer : requester.kind,
        ),
      );
    }
    // The source as the registry lists it, or named by its URL alone: Clear
    // reads only its permission rows.
    let realm = ensureTrailingSlash(new URL(row.source_url).href);
    return await listedOrNamedRealmTarget(dbAdapter, realm);
  },
  async input(ctxt) {
    return { publishedRealmURL: clearedPublishedRealmOf(ctxt) };
  },
  async encode(ctxt, progress) {
    let publishedRealmURL = clearedPublishedRealmOf(ctxt);
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          data: {
            type: 'publish-progress',
            id: publishedRealmURL,
            attributes: progress,
          },
        }),
        {
          status: 200,
          headers: {
            'content-type': SupportedMimeType.JSONAPI,
            // Progress changes every second; a cached answer would freeze the
            // bar at whatever an intermediary happened to store.
            'cache-control': 'no-store',
          },
        },
      ),
    );
  },
};

// A failure to read the registry or the job tables is answered 500.
export default function handlePublishProgress(
  server: RealmServerDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return answeringFailures(
    serve(readPublishProgress, server, publishProgressCodec),
    async (ctxt, error) => {
      console.error('Error reading publish progress:', error);
      await sendResponseForSystemError(ctxt, 'Internal server error');
    },
  );
}
