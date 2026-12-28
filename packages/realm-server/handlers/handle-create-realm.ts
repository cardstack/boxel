// `POST /_create-realm`: the route's adapter over the `createWorkspace`
// procedure (`realm-procedures/procedures/create-workspace.ts`), served
// through `serve`, so the realm server's Clear admits the caller at `write`
// and the connector's `RealmAccess.createWorkspace` gets the same answer
// for the same caller.
//
// The codec reads the body, a realm's JSON:API document, only once Clear
// admits the call, and answers the workspace made `202` with that document's
// attributes, the realm's info and `status: 'pending'`. What the procedure
// refuses is answered by the realm server's mapper: an endpoint that exists,
// and an input it can't take, as the route's `400`.

import type Koa from 'koa';
import {
  createResponse,
  DEFAULT_PERMISSIONS,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import { withDisclosure } from '@cardstack/runtime-common/realm-procedures/disclose';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  fetchRequestFromContext,
  sendResponseForSystemError,
  setContextResponse,
} from '../middleware/index.ts';
import {
  callerTarget,
  serve,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import {
  createdWorkspaceDocument,
  createWorkspace,
  type CreatedWorkspace,
  type CreateWorkspaceInput,
} from '../realm-procedures/procedures/create-workspace.ts';
import type { RealmServerDeps } from '../realm-procedures/server.ts';
import { guardOf, tagGuard } from '../lib/route-guards.ts';
import { assertIsRealmCreationJSON } from './create-realm.ts';

export default function handleCreateRealmRequest(
  server: RealmServerDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let codec: ServeCodec<CreateWorkspaceInput, CreatedWorkspace, UserRequester> =
    {
      target: callerTarget,
      input: createWorkspaceInput,
      async encode(ctxt, created, clearance) {
        // Mounted on this instance by the work, so this finds it.
        let realm = await server.reconciler.lookupOrMount(created.url);
        if (!realm) {
          throw new Error(
            `expected realm ${created.url} to be mounted after createRealm — registry row missing or mount failed`,
          );
        }
        await setContextResponse(
          ctxt,
          createResponse({
            body: JSON.stringify(createdWorkspaceDocument(created), null, 2),
            init: {
              status: 202,
              headers: { 'content-type': SupportedMimeType.JSONAPI },
            },
            requestContext: withDisclosure({
              realm,
              permissions: {
                [clearance.requester.bearer]: DEFAULT_PERMISSIONS,
              },
            }),
          }),
        );
      },
    };
  let served = serve(createWorkspace, server, codec);
  // A failure no one worded for the caller (the database or the disk didn't
  // answer) is answered with the route's own error: a `500` naming it, or a
  // `503` with `Retry-After` for a write lock that timed out. The handler
  // carries `serve`'s `cleared` tag, so the refusal matrix lists the route
  // by the posture its descriptor declares.
  let handler = async function (ctxt: Koa.Context, next: Koa.Next) {
    try {
      await served(ctxt, next);
    } catch (e: any) {
      await sendResponseForSystemError(ctxt, `${e.message}: at ${e.stack}`, e);
    }
  };
  let guard = guardOf(served);
  if (!guard) {
    throw new Error('serve() returned a handler without its guard tag');
  }
  return tagGuard(handler, guard);
}

// The body's attributes, or why the body is no realm's JSON:API document,
// refused `invalid-input` in the route's words.
async function createWorkspaceInput(
  ctxt: Koa.Context,
): Promise<CreateWorkspaceInput | Refusal> {
  let request = await fetchRequestFromContext(ctxt);
  let body = await request.text();
  let json: Record<string, any>;
  try {
    json = JSON.parse(body);
  } catch (e) {
    return targetRefusal(
      ctxt,
      { code: 'invalid-input' },
      'Request body is not valid JSON-API - invalid JSON',
    );
  }
  try {
    assertIsRealmCreationJSON(json);
  } catch (e: any) {
    return targetRefusal(
      ctxt,
      { code: 'invalid-input' },
      `Request body is not valid JSON-API - ${e.message}`,
    );
  }
  return json.data.attributes;
}
