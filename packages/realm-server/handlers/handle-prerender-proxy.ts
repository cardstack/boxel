// The prerender routes' codecs: the route's half of the module check
// (`prerenderModule`, `realm-procedures/procedures/prerender-module.ts`), and
// of the card render and the file extract (`prerenderCard`,
// `prerenderFileExtract`, `realm-procedures/procedures/prerender-visit.ts`),
// which `serve` runs.

import type Koa from 'koa';

import type {
  ModuleRenderResponse,
  RenderRouteOptions,
} from '@cardstack/runtime-common';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';

import {
  fetchRequestFromContext,
  setContextResponse,
} from '../middleware/index.ts';
import {
  realmTarget,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import {
  PRERENDER_MODULE_FAILURE,
  prerenderModuleDocument,
  type PrerenderModuleInput,
} from '../realm-procedures/procedures/prerender-module.ts';
import {
  prerenderVisitDocument,
  prerenderVisitFailure,
  type PrerenderVisitInput,
  type PrerenderVisitKind,
  type PrerenderVisitResults,
} from '../realm-procedures/procedures/prerender-visit.ts';
import type { PrerenderTabInput } from '../realm-procedures/procedures/prerender-tab.ts';

// What a prerender request's body names, as the target reader found it, for
// `input` and `encode` to read once Clear admits the call.
interface PrerenderAttributes {
  realm: string;
  // As the caller sent them: `input` checks the URL, and the work passes on
  // only the render options a caller may set.
  url?: unknown;
  renderOptions?: RenderRouteOptions;
}

const attributesOf = new WeakMap<Koa.Context, PrerenderAttributes>();

function attributesFor(ctxt: Koa.Context): PrerenderAttributes {
  let attrs = attributesOf.get(ctxt);
  if (!attrs) {
    throw new Error('a prerender request was read before its target');
  }
  return attrs;
}

// The URL, which `input` checked before the work ran.
function answeredURL(ctxt: Koa.Context): string {
  let { url } = attributesFor(ctxt);
  if (typeof url !== 'string') {
    throw new Error('a prerender request was answered without its url');
  }
  return url;
}

// The half every prerender codec shares. The realm the call is about is in
// the JSON:API body, beside the URL to load, so the target reader parses the
// body and reads the realm from it, refusing a body it can't read in the
// route's own words and a realm this server doesn't hold as `realmTarget`
// does. The URL is the rest of the input, checked only once Clear admits the
// call (ADR 055 §1.1).
const prerenderRequest: Pick<
  ServeCodec<PrerenderTabInput, unknown, UserRequester>,
  'target' | 'input'
> = {
  async target(ctxt, deps) {
    let request = await fetchRequestFromContext(ctxt);
    let rawBody = await request.text();
    let json: any;
    try {
      json = rawBody ? JSON.parse(rawBody) : undefined;
    } catch {
      return targetRefusal(
        ctxt,
        { code: 'invalid-input' },
        'Body must be valid JSON',
      );
    }
    let attrs = json?.data?.attributes;
    if (!attrs) {
      return targetRefusal(
        ctxt,
        { code: 'invalid-input' },
        'Request body must include data.attributes',
      );
    }
    if (!attrs.realm) {
      return targetRefusal(
        ctxt,
        { code: 'invalid-input' },
        'Missing realm in attributes',
      );
    }
    attributesOf.set(ctxt, attrs);
    return await realmTarget(() => attrs.realm)(ctxt, deps);
  },
  async input(ctxt) {
    let { url, renderOptions } = attributesFor(ctxt);
    if (!url) {
      return targetRefusal(
        ctxt,
        { code: 'invalid-input' },
        'Missing url in attributes',
      );
    }
    if (typeof url !== 'string') {
      return targetRefusal(
        ctxt,
        { code: 'invalid-input' },
        'url must be a string',
      );
    }
    return { url, ...(renderOptions ? { renderOptions } : {}) };
  },
};

// A JSON:API document, answered `201`.
async function answerCreated(ctxt: Koa.Context, document: unknown) {
  await setContextResponse(
    ctxt,
    new Response(JSON.stringify(document), {
      status: 201,
      headers: { 'content-type': 'application/vnd.api+json' },
    }),
  );
}

// The module check's codec.
export const prerenderModuleCodec: ServeCodec<
  PrerenderModuleInput,
  ModuleRenderResponse,
  UserRequester
> = {
  ...prerenderRequest,
  async encode(ctxt, response) {
    await answerCreated(
      ctxt,
      prerenderModuleDocument(answeredURL(ctxt), response),
    );
  },
  failure: PRERENDER_MODULE_FAILURE,
};

// The codec of the card render (`card`) or the file extract
// (`file-extract`).
export function prerenderVisitCodec<K extends PrerenderVisitKind>(
  kind: K,
): ServeCodec<PrerenderVisitInput, PrerenderVisitResults[K], UserRequester> {
  return {
    ...prerenderRequest,
    async encode(ctxt, response) {
      await answerCreated(
        ctxt,
        prerenderVisitDocument(kind, answeredURL(ctxt), response),
      );
    },
    failure: prerenderVisitFailure(kind),
  };
}
