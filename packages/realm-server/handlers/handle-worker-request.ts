import { SupportedMimeType } from '@cardstack/runtime-common';
import type { RealmEventContent } from '@cardstack/base/matrix-event';
import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  BROADCAST_REALM_EVENT,
  type WorkerRequestBody,
} from '@cardstack/runtime-common/worker-request';
import {
  fetchRequestFromContext,
  setContextResponse,
} from '../middleware/index.ts';
import {
  serverTarget,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import type { WorkerRequest } from '../realm-procedures/procedures/worker-request.ts';
import { normalizeRealmURL } from '../utils/realm-url.ts';

// `POST /_worker-request`: the codec `serve` runs `runWorkerRequest` with,
// once `workerRequestAuthorization` has checked the body's signature. It
// decodes the body into a typed request, refusing with 400 a body that isn't
// JSON, a type it doesn't know, and a payload that isn't that type's, and
// answers `{ ok: true }`.
export const workerRequestCodec: ServeCodec<
  WorkerRequest,
  { ok: true },
  ServiceRequester
> = {
  target: serverTarget,
  async input(ctxt) {
    let invalid = (message: string) =>
      targetRefusal(ctxt, { code: 'invalid-input' }, message);
    let rawBody = await (await fetchRequestFromContext(ctxt)).text();
    let body: WorkerRequestBody;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return invalid('Request body is not valid JSON');
    }
    switch (body?.type) {
      case BROADCAST_REALM_EVENT: {
        let event = body.payload as RealmEventContent | undefined;
        if (
          !event ||
          typeof event !== 'object' ||
          typeof event.realmURL !== 'string' ||
          event.realmURL.length === 0
        ) {
          return invalid(
            'broadcast-realm-event payload must be a realm event with a non-empty "realmURL"',
          );
        }
        // Registry keys are canonicalized; canonicalize before the
        // exact-match lookup.
        let realm = normalizeRealmURL(event.realmURL);
        if (!realm) {
          return invalid(
            `event realmURL is not a valid URL: ${event.realmURL}`,
          );
        }
        return { type: BROADCAST_REALM_EVENT, event, realm: realm.href };
      }
      default:
        return invalid(
          `Unknown worker request type: ${JSON.stringify(body?.type)}`,
        );
    }
  },
  async encode(ctxt, result) {
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify(result), {
        headers: { 'content-type': SupportedMimeType.JSON },
      }),
    );
  },
};
