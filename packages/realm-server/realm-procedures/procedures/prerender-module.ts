// `prerenderModule`: the module check, as a procedure. The work of
// `POST /_prerender-module`, which the route's adapter
// (`handlers/handle-prerender-proxy.ts`) and the connector's `RealmAccess`
// call alike: load one module in a warm tab of its realm, as the caller, and
// answer whether it evaluates, with the definitions it exports or the error.
//
// The tab reads the realm under a session minted for the caller with what
// Clear found they may do there, so the module, which the caller chose, runs
// with all of it. Code the caller chose may run in a render only under a tab
// token, which holds it to an OAuth grant (ADR 021 §1.5), and this path has
// none: the descriptor's posture (`rendersCallersCode`) has Clear refuse every
// credential with a ceiling, so an OAuth caller never gets here.

import {
  readRealmLoaderEpoch,
  type ModuleRenderResponse,
  type RenderRouteOptions,
} from '@cardstack/runtime-common';
import { RealmPaths } from '@cardstack/runtime-common/paths';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { invalidInput } from '../work-refusals.ts';

export interface PrerenderModuleInput {
  // The module to load, in the target realm.
  url: string;
  // The caller's render options, which the work passes on without the ones a
  // caller may never set (`clearCache`, `loaderEpoch`).
  renderOptions?: RenderRouteOptions;
}

// What the procedure reads: the prerenderer (unset, the server has no
// prerender proxy), the database, for the realm's loader epoch, and how a
// tab's sessions are minted.
type Reads = Pick<
  RealmServerDeps,
  'prerenderer' | 'dbAdapter' | 'createPrerenderAuth'
>;

// One realm, read by anyone it lets read, but never with a credential that
// has a ceiling. The refusal for a caller the realm doesn't let read keeps
// the route's wording. A call through `/mcp` takes from the prerender pool's
// `prerender-module` bucket too; the route's Limits step holds no bucket.
export const prerenderModuleDescriptor: ServerDescriptor<'user'> = {
  name: 'prerenderModule',
  level: 'read',
  target: 'realm',
  limits: { bucket: 'prerender-module' },
  posture: {
    callers: 'user',
    rendersCallersCode: true,
    messages: {
      forbidden: (user, realm) =>
        `${user} does not have permissions in ${realm}`,
    },
  },
};

// A failure the work didn't word, worded to the caller and named in the log
// line, by the route and the connector alike.
export const PRERENDER_MODULE_FAILURE = {
  answer: 'The module could not be checked. Try again.',
  log: 'check a module',
};

// The document a module check answers with, on the route and through the
// connector.
export function prerenderModuleDocument(
  url: string,
  response: ModuleRenderResponse,
) {
  return {
    data: {
      type: 'prerender-module-result',
      id: url,
      attributes: { ...response },
    },
  };
}

export const prerenderModule: ServerProcedure<
  PrerenderModuleInput,
  ModuleRenderResponse,
  'user',
  Reads
> = defineProcedure(prerenderModuleDescriptor, prerenderModuleRun);

async function prerenderModuleRun(
  { url, renderOptions }: PrerenderModuleInput,
  clearance: ServerClearance<UserRequester>,
  { prerenderer, dbAdapter, createPrerenderAuth }: Reads,
): Promise<ModuleRenderResponse | Refusal> {
  if (!prerenderer) {
    throw new ProcedureFailure(
      500,
      'Prerender proxy is not configured on this realm server',
    );
  }
  let { subject, requester } = clearance;
  if (subject.kind !== 'realm') {
    throw new Error(`prerenderModule was cleared for a ${subject.kind}`);
  }
  let { realm, actions } = subject;
  // The tab loads the module under a session for this realm alone, so the
  // module must be one of the realm's: a URL anywhere else would run under
  // this realm's session. A caller naming a realm and a module outside it
  // sent input that contradicts itself.
  let moduleURL: URL;
  try {
    moduleURL = new URL(url);
  } catch {
    return invalidInput(requester, `Invalid url: ${url} is not a URL`);
  }
  if (!new RealmPaths(new URL(realm)).inRealm(moduleURL)) {
    return invalidInput(requester, `${url} is not in realm ${realm}`);
  }
  // The effective set the realm itself enforces, which Clear read: its
  // `users` and `*` grants unioned with the caller's own row. A session whose
  // permissions claim differs from that union is rejected by the realm, so
  // the caller's row alone is not a mintable set.
  let auth = createPrerenderAuth(requester.bearer, { [realm]: actions });
  // A user's module check must never force the prerenderer to clear its warm
  // loader, so a caller's `clearCache` is dropped. A caller's `loaderEpoch` is
  // dropped too: the tab resets its loader whenever the epoch it is given
  // differs from the one it holds, so alternating epochs would wipe it on
  // every request.
  //
  // The realm's own epoch, from the database, is sent instead. It changes
  // whenever one of the realm's modules is written or reindexed, so a module
  // checked, rewritten and checked again is evaluated again rather than kept
  // from its first evaluation for as long as the tab is reused. It is the
  // committed epoch, the one capture renders send too. The uncommitted epochs
  // an index pass sends go to tabs under the realm's authority session, a
  // different affinity from this caller's, so the two series don't alternate
  // on one tab.
  //
  // A module that fails to evaluate is a result (`status: 'error'`), not a
  // throw. What throws here is the prerenderer or the database failing, which
  // the caller's transport answers and reports as the procedure's failure.
  let loaderEpoch = await readRealmLoaderEpoch(dbAdapter, realm);
  return await prerenderer.prerenderModule({
    affinityType: 'realm',
    affinityValue: realm,
    realm,
    url,
    auth,
    renderOptions: {
      ...(renderOptions ? { ...renderOptions, clearCache: undefined } : {}),
      loaderEpoch,
    },
  });
}
