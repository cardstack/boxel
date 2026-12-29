import type Koa from 'koa';
import { SupportedMimeType } from '@cardstack/runtime-common';
import {
  CODEMOD_NOTICE_REASONS,
  CODEMOD_NOTICE_RESOURCE_TYPE,
  CODEMOD_REPORT_REALM_PARAM,
  CODEMOD_REPORT_RESOURCE_TYPE,
} from '@cardstack/runtime-common/codemod-notices';
import type {
  ServiceRequester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import {
  fetchRequestFromContext,
  setContextResponse,
} from '../middleware/index.ts';
import {
  callerTarget,
  realmTarget,
  serverTarget,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import type {
  CodemodNoticesReleased,
  DismissCodemodNoticeInput,
  RealmCodemodNotice,
  RealmCodemodReport,
  ReleaseCodemodNoticesInput,
} from '../realm-procedures/procedures/codemod-notices.ts';

// The codecs of the codemod's report and notices, around the procedures in
// `realm-procedures/procedures/codemod-notices.ts`.

const FAILURE = {
  answer: "The codemod's report could not be read. Try again.",
  log: "answer a call about the codemod's report",
};

// `GET /_codemod-report?realm=<realm URL>`
export const codemodReportCodec: ServeCodec<
  Record<string, never>,
  RealmCodemodReport,
  UserRequester
> = {
  target: realmTarget((ctxt) => ctxt.query[CODEMOD_REPORT_REALM_PARAM]),
  input: async () => ({}),
  encode: async (ctxt, { realm, report }) =>
    await answer(ctxt, 200, SupportedMimeType.JSONAPI, {
      data: {
        type: CODEMOD_REPORT_RESOURCE_TYPE,
        id: realm,
        attributes: report,
      },
    }),
  failure: FAILURE,
};

// `GET /_codemod-notices`
export const codemodNoticesCodec: ServeCodec<
  Record<string, never>,
  RealmCodemodNotice[],
  UserRequester
> = {
  target: callerTarget,
  input: async () => ({}),
  encode: async (ctxt, notices) =>
    await answer(ctxt, 200, SupportedMimeType.JSONAPI, {
      data: notices.map(({ realm, ...attributes }) => ({
        type: CODEMOD_NOTICE_RESOURCE_TYPE,
        id: realm,
        attributes,
      })),
      meta: { total: notices.length },
    }),
  failure: FAILURE,
};

// `POST /_codemod-notices/dismiss`, with the realm and the notice's reason in
// a JSON body.
export const dismissCodemodNoticeCodec: ServeCodec<
  DismissCodemodNoticeInput,
  { realm: string },
  UserRequester
> = {
  target: realmTarget(async (ctxt) => (await bodyOf(ctxt)).realm),
  async input(ctxt) {
    let { reason } = await bodyOf(ctxt);
    let known = CODEMOD_NOTICE_REASONS.find((r) => r === reason);
    return known
      ? { reason: known }
      : targetRefusal(
          ctxt,
          { code: 'invalid-input' },
          `"reason" must be one of ${CODEMOD_NOTICE_REASONS.join(', ')}`,
        );
  },
  encode: async (ctxt) =>
    await setContextResponse(ctxt, new Response(null, { status: 204 })),
  failure: FAILURE,
};

// `POST /_codemod/notice-releases`, which only an operator with a `codemod`
// token reaches. The body is `{ "realmURL": "…" }` for one realm, or
// `{ "all": true }`.
export const releaseCodemodNoticesCodec: ServeCodec<
  ReleaseCodemodNoticesInput,
  CodemodNoticesReleased,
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
  encode: async (ctxt, released) =>
    await answer(ctxt, 200, SupportedMimeType.JSON, released),
};

// The members of a JSON body, or none for a body that isn't a JSON object.
async function bodyOf(ctxt: Koa.Context): Promise<Record<string, unknown>> {
  let text = await (await fetchRequestFromContext(ctxt)).text();
  try {
    return Object(JSON.parse(text));
  } catch {
    return {};
  }
}

async function answer(
  ctxt: Koa.Context,
  status: number,
  contentType: string,
  body: unknown,
): Promise<void> {
  await setContextResponse(
    ctxt,
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': contentType, 'cache-control': 'no-store' },
    }),
  );
}
