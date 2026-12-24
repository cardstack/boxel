// `POST /_unlisted-realm-path`: the codec and adapter of the route served from
// the `allocateUnlistedRealmPath` procedure (`realm-procedures/procedures/
// unlisted-realm-path.ts`). The codec reads the source realm from the body
// before Clear.

import type Koa from 'koa';
import {
  ensureTrailingSlash,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  fetchRequestFromContext,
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
  allocateUnlistedRealmPath,
  type UnlistedRealmPath,
  type UnlistedRealmPathInput,
} from '../realm-procedures/procedures/unlisted-realm-path.ts';
import type { RealmServerDeps } from '../realm-procedures/server.ts';

// What the body asks for, or the 400 that says what is wrong with it.
async function requestedPath(
  ctxt: Koa.Context,
): Promise<UnlistedRealmPathInput | { invalid: string }> {
  let request = await fetchRequestFromContext(ctxt);
  let body = await request.text();
  let json: Record<string, any>;
  try {
    json = JSON.parse(body);
  } catch (_error) {
    return { invalid: 'Request body is not valid JSON' };
  }
  if (!json.sourceRealmURL) {
    return { invalid: 'sourceRealmURL is required' };
  }
  return {
    sourceRealmURL: ensureTrailingSlash(json.sourceRealmURL),
    regenerate: json.regenerate === true,
  };
}

export const unlistedRealmPathCodec: ServeCodec<
  UnlistedRealmPathInput,
  UnlistedRealmPath,
  UserRequester
> = {
  // The source realm. One the registry doesn't list has no permission rows,
  // so Clear refuses it as one the caller doesn't administer.
  async target(ctxt, { dbAdapter }) {
    let requested = await requestedPath(ctxt);
    if ('invalid' in requested) {
      return targetRefusal(ctxt, { code: 'invalid-input' }, requested.invalid);
    }
    let realm = new URL(requested.sourceRealmURL).href;
    return (
      (await registeredRealmTarget(dbAdapter, realm)) ?? {
        kind: 'realm',
        realm,
        registry: { id: realm, diskId: '', kind: 'unregistered' },
      }
    );
  },
  async input(ctxt) {
    return (await requestedPath(ctxt)) as UnlistedRealmPathInput;
  },
  async encode(ctxt, { sourceRealmURL, slug }) {
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          data: {
            type: 'unlisted-realm-path',
            attributes: { sourceRealmURL, slug },
          },
        }),
        {
          status: 200,
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        },
      ),
    );
  },
};

// Any failure, including a source realm that is no URL, is answered 500, as
// the route always has.
export default function handleUnlistedRealmPathRequest(
  server: RealmServerDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return answeringFailures(
    serve(allocateUnlistedRealmPath, server, unlistedRealmPathCodec),
    async (ctxt, error) => {
      console.error('Error allocating unlisted realm path:', error);
      await sendResponseForSystemError(ctxt, 'Internal server error');
    },
  );
}
