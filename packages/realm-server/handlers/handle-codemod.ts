import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { serverTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { StartCodemodDryRunsInput } from '../realm-procedures/procedures/codemod.ts';
import type { OperatorAnswer } from '../realm-procedures/procedures/system-keys.ts';
import {
  readBoundedBody,
  respondOperatorAnswer,
} from './handle-system-keys.ts';

// `POST /_codemod/dry-runs`, which `serve` runs `startCodemodDryRuns` with once
// `operatorAuthorization` has identified an operator with a `codemod` token.
export const startCodemodDryRunsCodec: ServeCodec<
  StartCodemodDryRunsInput,
  OperatorAnswer,
  ServiceRequester
> = {
  target: serverTarget,
  input: async (ctxt) => ({ body: await readBoundedBody(ctxt) }),
  encode: respondOperatorAnswer,
};
