import type Koa from 'koa';
import { SupportedMimeType } from '@cardstack/runtime-common';
import {
  sendResponseForSystemError,
  setContextResponse,
} from '../middleware/index.ts';
import type { CreateRoutesArgs } from '../routes.ts';
import { realmFromQuery } from './handle-reindex.ts';

// An operator's way out for files a realm holds in its endpoint namespace,
// which no request may write or remove (ADR 058 §1.5). Without
// `confirm=true` it only lists them; with it, it removes them and lists what
// it removed.
export default function handleRemoveEndpointNamespaceFiles({
  serverURL,
  reconciler,
}: CreateRoutesArgs): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    let realm = await realmFromQuery(ctxt, serverURL, reconciler);
    if (!realm) {
      return;
    }
    let confirmed = ctxt.URL.searchParams.get('confirm') === 'true';
    let files: string[];
    try {
      files = confirmed
        ? await realm.removeEndpointNamespaceFiles()
        : await realm.endpointNamespaceFiles();
    } catch (e: any) {
      await sendResponseForSystemError(ctxt, e.message);
      return;
    }
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify(
          { realm: realm.url, removed: confirmed, files },
          null,
          2,
        ),
        { headers: { 'content-type': SupportedMimeType.JSON } },
      ),
    );
  };
}
