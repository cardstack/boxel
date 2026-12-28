import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { serverTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { StartResealInput } from '../realm-procedures/procedures/data-keys.ts';
import type { OperatorAnswer } from '../realm-procedures/procedures/system-keys.ts';
import { respondOperatorAnswer } from './handle-system-keys.ts';

// The data key routes' codecs: `serve` runs the data key procedures
// (`realm-procedures/procedures/data-keys.ts`) with them once
// `operatorAuthorization` has identified an operator with a `data-keys`
// token. Each answers the procedure's answer as the operator routes do.

// `GET /_data-keys`.
export const dataKeyStatusCodec: ServeCodec<
  Record<string, never>,
  OperatorAnswer,
  ServiceRequester
> = {
  target: serverTarget,
  input: async () => ({}),
  encode: respondOperatorAnswer,
};

// `POST /_data-keys/reseal?currentKeyId=…`.
export const dataKeyResealCodec: ServeCodec<
  StartResealInput,
  OperatorAnswer,
  ServiceRequester
> = {
  target: serverTarget,
  input: async (ctxt) => ({
    currentKeyId: ctxt.URL.searchParams.get('currentKeyId'),
  }),
  encode: respondOperatorAnswer,
};
