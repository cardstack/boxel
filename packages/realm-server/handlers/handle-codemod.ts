import type Koa from 'koa';
import { SupportedMimeType } from '@cardstack/runtime-common';
import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  fetchRequestFromContext,
  setContextResponse,
} from '../middleware/index.ts';
import {
  serverTarget,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import {
  CODEMOD_BATCH_ACTIONS,
  type CodemodBatchAction,
  type CodemodBatchChanged,
  type CodemodBatchStarted,
  type CodemodDryRunsStarted,
  type StartCodemodBatchInput,
  type StartCodemodDryRunsInput,
} from '../realm-procedures/procedures/codemod.ts';

// `POST /_codemod/dry-runs`, which `serve` runs `startCodemodDryRuns` with once
// `operatorAuthorization` has identified an operator with a `codemod` token.
// The body is `{ "realmURL": "…" }` for one realm, or `{ "all": true }`.
export const startCodemodDryRunsCodec: ServeCodec<
  StartCodemodDryRunsInput,
  CodemodDryRunsStarted,
  ServiceRequester
> = {
  target: serverTarget,
  async input(ctxt) {
    let { realmURL, all } = await bodyOf(ctxt);
    if (typeof realmURL === 'string' && all === undefined) {
      return { realmURL };
    }
    if (all === true && realmURL === undefined) {
      return { all };
    }
    return targetRefusal(
      ctxt,
      { code: 'invalid-input' },
      'the body must be JSON that names one realm as "realmURL", or has "all": true',
    );
  },
  async encode(ctxt, started) {
    await answer(ctxt, 202, started);
  },
};

// `POST /_codemod/batches`. The body names the realms as `"realmURLs": ["…"]`,
// or has `"next": 10` for that many of the realms that are ready. `"atOnce"` is
// how many to have under way at once, one when absent. `"waiveNotice"` and
// `"includeReverted"` are off when absent.
export const startCodemodBatchCodec: ServeCodec<
  StartCodemodBatchInput,
  CodemodBatchStarted,
  ServiceRequester
> = {
  target: serverTarget,
  async input(ctxt) {
    let {
      realmURLs,
      next,
      atOnce = 1,
      waiveNotice = false,
      includeReverted = false,
    } = await bodyOf(ctxt);
    let isCount = (value: unknown): value is number =>
      Number.isInteger(value) && (value as number) > 0;
    let invalid = (message: string) =>
      targetRefusal(ctxt, { code: 'invalid-input' }, message);
    if (
      !isCount(atOnce) ||
      typeof waiveNotice !== 'boolean' ||
      typeof includeReverted !== 'boolean'
    ) {
      return invalid(
        '"atOnce" must be a whole number above zero, and "waiveNotice" and "includeReverted" true or false',
      );
    }
    let opts = { atOnce, waiveNotice, includeReverted };
    if (
      next === undefined &&
      Array.isArray(realmURLs) &&
      realmURLs.length > 0 &&
      realmURLs.every((url) => typeof url === 'string')
    ) {
      return { realms: realmURLs, ...opts };
    }
    if (realmURLs === undefined && isCount(next)) {
      return includeReverted
        ? invalid('"includeReverted" is only for realms named in "realmURLs"')
        : { realms: { next }, ...opts };
    }
    return invalid(
      'the body must be JSON that names realms as "realmURLs", or says how many to convert as "next"',
    );
  },
  async encode(ctxt, started) {
    await answer(ctxt, 202, started);
  },
};

// `PATCH /_codemod/batches/open`, with the body `{ "action": "pause" }`,
// `"resume"` or `"cancel"`.
export const changeCodemodBatchCodec: ServeCodec<
  CodemodBatchAction,
  CodemodBatchChanged,
  ServiceRequester
> = {
  target: serverTarget,
  async input(ctxt) {
    let { action } = await bodyOf(ctxt);
    return (
      CODEMOD_BATCH_ACTIONS.find((known) => known === action) ??
      targetRefusal(
        ctxt,
        { code: 'invalid-input' },
        `the body must be JSON whose "action" is one of ${CODEMOD_BATCH_ACTIONS.join(', ')}`,
      )
    );
  },
  async encode(ctxt, changed) {
    await answer(ctxt, 200, changed);
  },
};

// The fields of a JSON body, or none when it isn't an object.
async function bodyOf(ctxt: Koa.Context): Promise<Record<string, unknown>> {
  let text = await (await fetchRequestFromContext(ctxt)).text();
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
}

async function answer(
  ctxt: Koa.Context,
  status: number,
  body: unknown,
): Promise<void> {
  await setContextResponse(
    ctxt,
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': SupportedMimeType.JSON },
    }),
  );
}
