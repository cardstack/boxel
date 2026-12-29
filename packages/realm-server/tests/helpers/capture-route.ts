import { param, query, VirtualNetwork } from '@cardstack/runtime-common';
import type { DBAdapter, QueuePublisher } from '@cardstack/runtime-common';
import type { MediaCacheAdapter } from '@cardstack/runtime-common/media-cache';
import { captureCodec } from '../../handlers/handle-capture.ts';
import { serve } from '../../realm-procedures/http.ts';
import { capture } from '../../realm-procedures/procedures/capture.ts';
import type { RealmServerDeps } from '../../realm-procedures/server.ts';

// `POST /_capture` as the routes serve it, over what a test hands it: the
// `capture` procedure, cleared by the realm server's Clear, answered by its
// codec. Mount it behind `jwtMiddleware`, or behind a middleware that puts
// the requester on the request as the Boxel API's controller does.
export function captureRoute(deps: {
  dbAdapter: DBAdapter;
  queue: QueuePublisher;
  mediaCacheAdapter?: MediaCacheAdapter;
  captureSyncWaitMs?: number;
  oauthResource?: RealmServerDeps['oauthResource'];
}) {
  return serve(
    capture,
    {
      matrixServerName: 'localhost',
      serverURL: 'http://localhost:4201/',
      virtualNetwork: new VirtualNetwork(),
      ...deps,
    },
    captureCodec,
  );
}

// Registers `realmURL` as a realm this server holds, as the server does for
// every realm it serves, so a call naming it reaches Clear. A test realm built
// up front has no registry row of its own.
export async function registerServedRealm(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<void> {
  await query(dbAdapter, [
    `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
    param(realmURL),
    `, 'source', `,
    param(`served-${new URL(realmURL).host}${new URL(realmURL).pathname}`),
    `, 'test-owner') ON CONFLICT (url) DO NOTHING`,
  ]);
}
