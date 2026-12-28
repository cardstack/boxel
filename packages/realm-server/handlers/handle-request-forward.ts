import {
  sanitizeLoggingCorrelationId,
  X_BOXEL_LOGGING_CORRELATION_ID_HEADER,
} from '@cardstack/runtime-common';
import type {
  RunRequester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import { fetchRequestFromContext } from '../middleware/index.ts';
import { koaAnswerSink } from '../lib/answer-sink.ts';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { RequestForwardInput } from '../realm-procedures/procedures/request-forward.ts';

// When the route started on each call: stamped as `serve` reads the target,
// ahead of Clear, so the forward's timing line counts run admission as the
// route's own time.
const startedAtOf = new WeakMap<object, number>();

// `_request-forward`'s codec (ADR 055 §1.1), around the procedure
// (`realm-procedures/procedures/request-forward.ts`), which `serve` runs
// once the realm server's Clear admits the caller. It names only its
// caller, hands the work the body's text and the client's response as the
// answer sink the upstream's answer is written to, and encodes nothing more:
// the work has written the answer by the time it returns.
export const requestForwardCodec: ServeCodec<
  RequestForwardInput,
  undefined,
  UserRequester | RunRequester
> = {
  target(ctxt) {
    startedAtOf.set(ctxt, Date.now());
    return callerTarget();
  },
  async input(ctxt) {
    let startedAt = startedAtOf.get(ctxt) ?? Date.now();
    let request = await fetchRequestFromContext(ctxt);
    return {
      body: await request.text(),
      correlationId:
        sanitizeLoggingCorrelationId(
          ctxt.get(X_BOXEL_LOGGING_CORRELATION_ID_HEADER),
        ) ?? undefined,
      startedAt,
      sink: koaAnswerSink(ctxt),
    };
  },
  encode: async () => {},
  failure: {
    answer: 'An error occurred while processing the request',
    log: 'forward the request',
  },
};
