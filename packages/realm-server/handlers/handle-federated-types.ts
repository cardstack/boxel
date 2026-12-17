import { SupportedMimeType } from '@cardstack/runtime-common';
import { makeFederatedCardTypeSummaryDoc } from '@cardstack/runtime-common/document-types';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import type Koa from 'koa';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import { requesterOfRequest, setContextResponse } from '../middleware/index.ts';
import { getSearchRequestPayload } from '../middleware/identify-federated-caller.ts';
import type { ServeCodec } from '../realm-procedures/http.ts';
import type {
  CardTypeSummaries,
  CardTypeSummariesInput,
} from '../realm-procedures/procedures/federated-reads.ts';
import {
  federatedReadInput,
  federatedRealmsTarget,
  publicReadableHeaders,
} from './federated-read-codec.ts';

// `/_federated-types`: the route's codec around `readCardTypeSummaries`
// (`realm-procedures/procedures/federated-reads.ts`), which `serve` runs. It
// reads the filter and the page from the payload `identifyFederatedCaller`
// parsed, and answers the summaries as a card-type-summary document, naming
// the realms anyone may read in `x-boxel-realms-public-readable`.
export const cardTypeSummariesCodec: ServeCodec<
  CardTypeSummariesInput,
  CardTypeSummaries,
  Requester
> = {
  target: federatedRealmsTarget,
  // The filter and the page are the payload's `searchKey`, a string, and
  // `page`, `{ number, size }` with a whole `number` from 0 and a whole
  // `size` from 1. Either may be left out; one of any other shape is
  // refused, 400.
  async input(ctxt) {
    let payload = getSearchRequestPayload(ctxt) as
      | { searchKey?: unknown; page?: unknown }
      | undefined;
    let searchKey = payload?.searchKey;
    let page = payload?.page;
    if (searchKey != null && typeof searchKey !== 'string') {
      return malformed(ctxt, '`searchKey` must be a string');
    }
    if (page != null && !isPage(page)) {
      return malformed(
        ctxt,
        '`page` must be `{ number, size }`, with a whole `number` from 0 and a whole `size` from 1',
      );
    }
    return {
      ...federatedReadInput(ctxt),
      ...(searchKey ? { searchKey } : {}),
      ...(page ? { page } : {}),
    };
  },
  async encode(ctxt, { entries, total, publicReadableRealms }) {
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify(
          makeFederatedCardTypeSummaryDoc(entries, total),
          null,
          2,
        ),
        {
          headers: publicReadableHeaders(
            SupportedMimeType.CardTypeSummary,
            publicReadableRealms,
          ),
        },
      ),
    );
  },
};

function isPage(value: unknown): value is { number: number; size: number } {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  let { number, size } = value as Record<string, unknown>;
  return (
    Number.isInteger(number) &&
    (number as number) >= 0 &&
    Number.isInteger(size) &&
    (size as number) >= 1
  );
}

function malformed(ctxt: Koa.Context, message: string): Refusal {
  return {
    refusal: true,
    kind: 'final',
    reason: { code: 'invalid-input' },
    requester: requesterOfRequest(ctxt),
    message,
  };
}
