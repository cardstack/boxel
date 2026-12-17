import type Koa from 'koa';
import type { RealmInfo } from '@cardstack/runtime-common';
import { SupportedMimeType } from '@cardstack/runtime-common';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import { setContextResponse } from '../middleware/index.ts';
import type { ServeCodec } from '../realm-procedures/http.ts';
import type {
  FederatedReadInput,
  PublicFederatedRead,
  RealmInfoEntry,
} from '../realm-procedures/procedures/federated-reads.ts';
import {
  federatedReadInput,
  federatedRealmsTarget,
  type FederatedTargetDeps,
  publicReadableHeaders,
} from './federated-read-codec.ts';

// `/_federated-info`: the route's codec around `readRealmInfo`
// (`realm-procedures/procedures/federated-reads.ts`), which `serve` runs. It
// answers each realm's detailed info as a JSON:API resource, and names the
// realms anyone may read in `x-boxel-realms-public-readable`.
export const realmInfoCodec: ServeCodec<
  FederatedReadInput,
  PublicFederatedRead<RealmInfoEntry>,
  Requester,
  FederatedTargetDeps
> = {
  target: federatedRealmsTarget,
  input: async (ctxt) => federatedReadInput(ctxt),
  async encode(ctxt: Koa.Context, { entries, publicReadableRealms }) {
    let data: { id: string; type: 'realm-info'; attributes: RealmInfo }[] =
      entries.map(({ realm, info }) => ({
        id: realm,
        type: 'realm-info',
        attributes: info,
      }));
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify({ data }, null, 2), {
        headers: publicReadableHeaders(
          SupportedMimeType.RealmInfo,
          publicReadableRealms,
        ),
      }),
    );
  },
};
