import { SupportedMimeType } from '@cardstack/runtime-common';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import { setContextResponse } from '../middleware/index.ts';
import type { ServeCodec } from '../realm-procedures/http.ts';
import type {
  FederatedRead,
  FederatedReadInput,
  RealmIndexCountsEntry,
} from '../realm-procedures/procedures/federated-reads.ts';
import {
  federatedReadInput,
  federatedRealmsTarget,
  type FederatedTargetDeps,
} from './federated-read-codec.ts';

// `/_federated-index-counts`: the route's codec around
// `readRealmIndexCounts` (`realm-procedures/procedures/federated-reads.ts`),
// which `serve` runs. It answers each realm's cards / files / definitions
// counts as a JSON:API resource.
export const realmIndexCountsCodec: ServeCodec<
  FederatedReadInput,
  FederatedRead<RealmIndexCountsEntry>,
  Requester,
  FederatedTargetDeps
> = {
  target: federatedRealmsTarget,
  input: async (ctxt) => federatedReadInput(ctxt),
  async encode(ctxt, { entries }) {
    let data = entries.map(({ realm, counts }) => ({
      id: realm,
      type: 'realm-index-counts' as const,
      attributes: counts,
    }));
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify({ data }, null, 2), {
        headers: { 'content-type': SupportedMimeType.JSONAPI },
      }),
    );
  },
};
