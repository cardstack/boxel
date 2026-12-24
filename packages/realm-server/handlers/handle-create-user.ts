import type Koa from 'koa';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  fetchRequestFromContext,
  setContextResponse,
} from '../middleware/index.ts';
import {
  callerTarget,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import type { CreateUserInput } from '../realm-procedures/procedures/user.ts';

// `POST /_user`: makes the caller's billing account. The route's codec
// around `createUser` (`realm-procedures/procedures/user.ts`), which `serve`
// runs: the body, a JSON:API document naming the registration token in its
// attributes, is read only once Clear admits the call, and the account made
// or found is answered `ok`.
export const createUserCodec: ServeCodec<CreateUserInput, void, UserRequester> =
  {
    target: callerTarget,
    input: createUserInput,
    async encode(ctxt) {
      await setContextResponse(ctxt, new Response('ok'));
    },
  };

// The registration token the body names, or why the body is no JSON. A body
// that is JSON without `data.attributes` throws, which the route answers as
// its own failure.
async function createUserInput(
  ctxt: Koa.Context,
): Promise<CreateUserInput | Refusal> {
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
  return { registrationToken: json.data.attributes.registrationToken };
}
