import { SupportedMimeType } from '@cardstack/runtime-common';
import { makeFederatedCardTypeSummaryDoc } from '@cardstack/runtime-common/document-types';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import { setContextResponse } from '../middleware/index.ts';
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
  async input(ctxt) {
    let payload = getSearchRequestPayload(ctxt) as
      | {
          searchKey?: string;
          page?: { number: number; size: number };
        }
      | undefined;
    return {
      ...federatedReadInput(ctxt),
      ...(payload?.searchKey ? { searchKey: payload.searchKey } : {}),
      ...(payload?.page ? { page: payload.page } : {}),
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
