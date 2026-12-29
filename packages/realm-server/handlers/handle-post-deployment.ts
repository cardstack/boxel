import { SupportedMimeType } from '@cardstack/runtime-common';
import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { setContextResponse } from '../middleware/index.ts';
import { serverTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { PostDeployment } from '../realm-procedures/procedures/post-deployment.ts';

// `POST /_post-deployment`: the codec `serve` runs `runPostDeployment` with,
// once `deployAuthorization` has identified the deploy. It answers what the
// hook did as pretty-printed JSON, always 200: a failed hook fails the whole
// release (ADR 063 §1.6).
export const postDeploymentCodec: ServeCodec<
  Record<string, never>,
  PostDeployment,
  ServiceRequester
> = {
  target: serverTarget,
  input: async () => ({}),
  async encode(ctxt, result) {
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify(result, null, 2), {
        headers: { 'content-type': SupportedMimeType.JSON },
      }),
    );
  },
};
