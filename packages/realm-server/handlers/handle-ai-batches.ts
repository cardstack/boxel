import type Koa from 'koa';
import type { RunJournalRead } from '@cardstack/runtime-common/automation-run-journal';
import type { RunRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { fetchRequestFromContext } from '../middleware/index.ts';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type {
  OpenRouterBatchAnswer,
  ReadAIBatchInput,
  SubmitAIBatchInput,
} from '../realm-procedures/procedures/ai-batches.ts';

// The batch routes' codecs (ADR 055 §1.1): what each reads of its request and
// how it writes its answer, around the procedures
// (`realm-procedures/procedures/ai-batches.ts`), which `serve` runs once the
// realm server's Clear admits the run. Each names only its caller. A submit
// hands the work its body's text, which the work parses after the checks
// that need no body; a status read hands it the batch the URL names.

// How a batch call whose work fails outright is answered and logged.
const BATCH_FAILURE = {
  answer: 'The batch call could not be completed. Try again.',
  log: 'complete the batch call',
};

export const submitAIBatchCodec: ServeCodec<
  SubmitAIBatchInput,
  OpenRouterBatchAnswer,
  RunRequester
> = {
  target: callerTarget,
  async input(ctxt) {
    let request = await fetchRequestFromContext(ctxt);
    return { body: await request.text() };
  },
  encode: async (ctxt, { status, text }) => sendJson(ctxt, status, text),
  failure: BATCH_FAILURE,
};

export const readAIBatchCodec: ServeCodec<
  ReadAIBatchInput,
  OpenRouterBatchAnswer,
  RunRequester
> = {
  target: callerTarget,
  input: async (ctxt) => ({ batchId: String(ctxt.params.batchId ?? '') }),
  encode: async (ctxt, { status, text }) => sendJson(ctxt, status, text),
  failure: BATCH_FAILURE,
};

export const readRunJournalCodec: ServeCodec<
  Record<string, never>,
  RunJournalRead,
  RunRequester
> = {
  target: callerTarget,
  input: async () => ({}),
  encode: async (ctxt, answer) => sendJson(ctxt, 200, JSON.stringify(answer)),
  failure: BATCH_FAILURE,
};

function sendJson(ctxt: Koa.Context, status: number, text: string) {
  ctxt.status = status;
  ctxt.type = 'application/json';
  ctxt.body = text;
}
