import type Koa from 'koa';
import { fullRequestURL } from '../middleware/index.ts';
import { guardOf, tagGuard } from '../lib/route-guards.ts';
import { requestHostURL } from '../lib/realm-host-urls.ts';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type { AdmittedRequester } from '../realm-procedures/procedure.ts';
import type { HostAppShellInput } from '../realm-procedures/procedures/host-app-shell.ts';
import {
  answerHostAppShell,
  isHostAppPageRequest,
  type HostAppShell,
} from './serve-index.ts';

// `GET /_standby`: the codec `serve` runs `readHostAppShell` with. It answers
// the host app's page as `serveHostApp` does for any page of the app.
export const hostAppShellCodec: ServeCodec<
  HostAppShellInput,
  HostAppShell,
  AdmittedRequester<'user-or-anonymous'>
> = {
  target: callerTarget,
  async input(ctxt) {
    return { url: fullRequestURL(ctxt), onHostURL: !!requestHostURL(ctxt) };
  },
  async encode(ctxt, shell) {
    answerHostAppShell(ctxt, shell);
  },
};

// Runs `page`, the route's `serve` handler, for a request that asks for the
// host app's page, and passes any other request on (to the realm's own
// serving), as `serveHostApp` does. It carries `page`'s guard tag, so the
// route is listed by the posture its procedure declares.
export function onlyForHostAppPage(
  page: (ctxt: Koa.Context, next: Koa.Next) => Promise<void>,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let handler = async (ctxt: Koa.Context, next: Koa.Next) => {
    if (!isHostAppPageRequest(ctxt)) {
      return next();
    }
    await page(ctxt, next);
  };
  let guard = guardOf(page);
  if (!guard) {
    throw new Error('the host app page handler carries no guard tag');
  }
  return tagGuard(handler, guard);
}
