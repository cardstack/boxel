import { SupportedMimeType } from '@cardstack/runtime-common';
import { setContextResponse } from '../middleware/index.ts';
import { serverTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { QueueStatus } from '../realm-procedures/procedures/queue-status.ts';
import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';

// `GET /_queue-status`: the codec `serve` runs `readQueueStatus` with, once
// `monitoringAuthorization` has identified the monitor. It answers the count
// as a JSON:API resource.
export const queueStatusCodec: ServeCodec<
  Record<string, never>,
  QueueStatus,
  ServiceRequester
> = {
  target: serverTarget,
  input: async () => ({}),
  async encode(ctxt, { pending }) {
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          data: {
            type: 'queue-status',
            id: 'queue-status',
            attributes: { pending },
          },
        }),
        {
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        },
      ),
    );
  },
};
