// The prerender proxy routes: a card render and a file extract, each checking
// its caller by hand (ADR 055's remediation lists them), and the module
// check's codec, the route's half of `prerenderModule`
// (`realm-procedures/procedures/prerender-module.ts`), which `serve` runs.

import type Koa from 'koa';
import * as Sentry from '@sentry/node';

import {
  fetchEffectiveRealmPermissions,
  readRealmLoaderEpoch,
  type DBAdapter,
  type RealmAction,
  type RealmPermissions,
  type ModuleRenderResponse,
  type Prerenderer,
  type RenderRouteOptions,
} from '@cardstack/runtime-common';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';

import {
  fetchRequestFromContext,
  requesterOfRequest,
  sendResponseForBadRequest,
  sendResponseForUnauthorizedRequest,
  sendResponseForForbiddenRequest,
  sendResponseForSystemError,
  setContextResponse,
} from '../middleware/index.ts';
import type { RealmServerTokenClaim } from '../utils/jwt.ts';
import { realmTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { PrerenderModuleInput } from '../realm-procedures/procedures/prerender-module.ts';

export default function handlePrerenderProxy({
  kind,
  prerenderer,
  dbAdapter,
  matrixServerName,
  createPrerenderAuth,
}: {
  kind: 'card' | 'file-extract';
  prerenderer?: Prerenderer;
  dbAdapter: DBAdapter;
  // Names the paired homeserver, whose users a realm's `users` grant
  // admits (ADR 004 §1.4).
  matrixServerName: string;
  createPrerenderAuth: (
    userId: string,
    permissions: RealmPermissions,
  ) => string;
}) {
  return async (ctxt: Koa.Context) => {
    if (!prerenderer) {
      await sendResponseForSystemError(
        ctxt,
        'Prerender proxy is not configured on this realm server',
      );
      return;
    }

    if (ctxt.method !== 'POST') {
      await sendResponseForBadRequest(ctxt, 'Only POST is supported');
      return;
    }

    let token = ctxt.state.token as RealmServerTokenClaim | undefined;
    if (!token?.user) {
      await sendResponseForUnauthorizedRequest(
        ctxt,
        'Missing or invalid realm token',
      );
      return;
    }

    let request = await fetchRequestFromContext(ctxt);
    let rawBody = await request.text();
    let json: any;
    try {
      json = rawBody ? JSON.parse(rawBody) : undefined;
    } catch {
      await sendResponseForBadRequest(ctxt, 'Body must be valid JSON');
      return;
    }
    let attrs = json?.data?.attributes;
    if (!attrs) {
      await sendResponseForBadRequest(
        ctxt,
        'Request body must include data.attributes',
      );
      return;
    }
    if (!attrs.url) {
      await sendResponseForBadRequest(ctxt, 'Missing url in attributes');
      return;
    }
    if (!attrs.realm) {
      await sendResponseForBadRequest(ctxt, 'Missing realm in attributes');
      return;
    }

    // The effective set the realm itself enforces: its `users` and `*` grants
    // unioned with the caller's own row. A session token is rejected when its
    // permissions claim differs from that union in either direction, so on a
    // realm that carries a shared grant the caller's row alone is not a
    // mintable set.
    //
    // A lookup that fails is answered through the JSON:API error envelope like
    // every other failure here, rather than falling through to Koa's bare 500
    // or minting a token missing the `users` grant.
    let userPermissions: RealmAction[];
    try {
      userPermissions = await fetchEffectiveRealmPermissions(
        dbAdapter,
        new URL(attrs.realm),
        token.user,
        matrixServerName,
      );
    } catch (err) {
      console.error(
        `Failed to resolve permissions for ${token.user} in ${attrs.realm}:`,
        err,
      );
      Sentry.captureException(err);
      await sendResponseForSystemError(
        ctxt,
        'Error resolving realm permissions',
      );
      return;
    }
    if (!userPermissions.length) {
      await sendResponseForForbiddenRequest(
        ctxt,
        `${token.user} does not have permissions in ${attrs.realm}`,
      );
      return;
    }

    let permissions: RealmPermissions = {
      [attrs.realm]: userPermissions,
    };

    let auth = createPrerenderAuth(token.user, permissions);

    let prerenderResponse;

    // Defense-in-depth (CS-10758 step 3): user-initiated prerenders must
    // never force the prerenderer to clear its warm loader, even if the
    // caller crafts a request with `renderOptions.clearCache: true`. The
    // server-side batch-ownership gate also strips this, but scrubbing at
    // the HTTP boundary means no path from user traffic can reach a
    // warm-loader wipe regardless of whether a batch currently owns the
    // affinity. A caller's `loaderEpoch` is scrubbed for the same reason: the
    // render routes reset the warm loader whenever the epoch they are given
    // differs from the one they hold, so alternating epochs would wipe it on
    // every request.
    let userRenderOptions: typeof attrs.renderOptions = attrs.renderOptions
      ? {
          ...attrs.renderOptions,
          clearCache: undefined,
          loaderEpoch: undefined,
        }
      : undefined;
    // Every kind lands on a warm tab of this realm's affinity under the
    // caller's session, which keeps every module it has already evaluated. The
    // realm's loader epoch changes whenever one of its modules is written or
    // reindexed, and the render routes reset the tab's loader when the epoch
    // they are given differs from the one they last cleared for. Without the
    // epoch, a module that was rendered, then rewritten, keeps its first
    // evaluation for as long as the tab is reused.
    // The epoch comes from the database, never from the caller (see the scrub
    // above).
    //
    // This is the committed epoch, the one capture renders also send. The
    // uncommitted epochs an index pass sends go to tabs under the realm's
    // authority session, a different affinity from this caller's, so the two
    // series do not alternate on one tab. A tab the pool moves from one
    // affinity to the other resets at most once, then follows its new series.
    try {
      let loaderEpoch = await readRealmLoaderEpoch(dbAdapter, attrs.realm);
      let passFlag =
        kind === 'card'
          ? { cardRender: true as const }
          : { fileExtract: true as const };
      let visitResponse = await prerenderer.prerenderVisit({
        affinityType: 'realm',
        affinityValue: attrs.realm,
        realm: attrs.realm,
        url: attrs.url,
        auth,
        renderOptions: {
          ...(userRenderOptions ?? {}),
          ...passFlag,
          loaderEpoch,
        },
      });
      prerenderResponse =
        kind === 'card' ? visitResponse.card : visitResponse.fileExtract;
      if (!prerenderResponse) {
        throw new Error(
          `Prerender visit returned no ${kind} payload${
            visitResponse.pageUnusableError?.error?.message
              ? `: ${visitResponse.pageUnusableError.error.message}`
              : ''
          }`,
        );
      }
    } catch (err) {
      await sendResponseForSystemError(
        ctxt,
        'Error proxying prerender request',
      );
      return;
    }

    let type =
      kind === 'card' ? 'prerender-result' : 'prerender-file-extract-result';

    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          data: {
            type,
            id: attrs.url,
            attributes: prerenderResponse,
          },
        }),
        {
          status: 201,
          headers: { 'content-type': 'application/vnd.api+json' },
        },
      ),
    );
  };
}

// What a prerender request's body names, as the target reader found it, for
// `input` to read once Clear admits the call.
interface PrerenderAttributes {
  realm: string;
  url: string;
  renderOptions?: RenderRouteOptions;
}

const attributesOf = new WeakMap<Koa.Context, PrerenderAttributes>();

// A refusal of the request before Clear runs, as the route has always worded
// it.
function bodyRefusal(
  ctxt: Koa.Context,
  code: 'invalid-input' | 'forbidden' | 'authentication-required',
  message: string,
): Refusal {
  let requester = requesterOfRequest(ctxt);
  return {
    refusal: true,
    kind: 'final',
    reason: { code },
    requester,
    ...(requester.kind === 'user' ? { effectiveUser: requester.bearer } : {}),
    message,
  };
}

// The module check's codec. The realm the call is about is in the JSON:API
// body, beside the module's URL, so the target reader reads the whole body,
// in the order and with the words the route has always answered a malformed
// one. A realm this server doesn't hold is answered as one the caller has no
// permission in, as it always was, not as a missing realm.
export const prerenderModuleCodec: ServeCodec<
  PrerenderModuleInput,
  ModuleRenderResponse,
  UserRequester
> = {
  async target(ctxt, deps) {
    let requester = requesterOfRequest(ctxt);
    if (requester.kind !== 'user') {
      return bodyRefusal(
        ctxt,
        'authentication-required',
        'Missing or invalid realm token',
      );
    }
    let request = await fetchRequestFromContext(ctxt);
    let rawBody = await request.text();
    let json: any;
    try {
      json = rawBody ? JSON.parse(rawBody) : undefined;
    } catch {
      return bodyRefusal(ctxt, 'invalid-input', 'Body must be valid JSON');
    }
    let attrs = json?.data?.attributes;
    if (!attrs) {
      return bodyRefusal(
        ctxt,
        'invalid-input',
        'Request body must include data.attributes',
      );
    }
    if (!attrs.url) {
      return bodyRefusal(ctxt, 'invalid-input', 'Missing url in attributes');
    }
    if (!attrs.realm) {
      return bodyRefusal(ctxt, 'invalid-input', 'Missing realm in attributes');
    }
    let target = await realmTarget(() => attrs.realm)(ctxt, deps);
    if (isRefusal(target) && target.reason.code === 'not-found') {
      return bodyRefusal(
        ctxt,
        'forbidden',
        `${requester.bearer} does not have permissions in ${attrs.realm}`,
      );
    }
    attributesOf.set(ctxt, attrs);
    return target;
  },
  async input(ctxt) {
    let attrs = attributesOf.get(ctxt);
    if (!attrs) {
      throw new Error('the module check read its input before its target');
    }
    return {
      url: attrs.url,
      ...(attrs.renderOptions ? { renderOptions: attrs.renderOptions } : {}),
    };
  },
  async encode(ctxt, response) {
    let attrs = attributesOf.get(ctxt)!;
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          data: {
            type: 'prerender-module-result',
            id: attrs.url,
            attributes: response,
          },
        }),
        {
          status: 201,
          headers: { 'content-type': 'application/vnd.api+json' },
        },
      ),
    );
  },
  failure: {
    answer: 'The module could not be checked. Try again.',
    log: 'check a module',
  },
};
