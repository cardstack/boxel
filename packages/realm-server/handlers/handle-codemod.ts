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
import type {
  CodemodDryRunsStarted,
  StartCodemodDryRunsInput,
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
    let text = await (await fetchRequestFromContext(ctxt)).text();
    let body: { realmURL?: unknown; all?: unknown } | null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    let { realmURL, all } = body ?? {};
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
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify(started), {
        status: 202,
        headers: { 'content-type': SupportedMimeType.JSON },
      }),
    );
  },
};
