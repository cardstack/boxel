// The warm tab a user's prerender runs in: the module check
// (`prerender-module.ts`), the card render and the file extract
// (`prerender-visit.ts`) each load what the caller named in a tab of the
// target realm's affinity, under a session minted for the caller with what
// Clear found they may do there. This is the part they share: the arguments
// every one of them sends the prerenderer.

import {
  readRealmLoaderEpoch,
  type RenderRouteOptions,
} from '@cardstack/runtime-common';
import { RealmPaths } from '@cardstack/runtime-common/paths';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { ServerClearance } from '../clearance.ts';
import type { RealmServerDeps } from '../server.ts';
import { invalidInput } from '../work-refusals.ts';

// What a user's prerender is asked for.
export interface PrerenderTabInput {
  // What to load, in the target realm.
  url: string;
  // The caller's render options, which are passed on without the ones a
  // caller may never set (`clearCache`, `loaderEpoch`).
  renderOptions?: RenderRouteOptions;
}

// What the tab's arguments read: the database, for the realm's loader epoch,
// and how a tab's sessions are minted.
export type PrerenderTabReads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'createPrerenderAuth'
>;

// The arguments the prerenderer takes for a tab of the realm's affinity,
// under the caller's session.
export interface PrerenderTabArgs {
  affinityType: 'realm';
  affinityValue: string;
  realm: string;
  url: string;
  auth: string;
  renderOptions: RenderRouteOptions;
}

// The prerenderer's arguments for the call Clear admitted, or the refusal for
// a URL the call can't name. `procedure` names the caller in the error thrown
// for a clearance of the wrong kind, a wiring fault.
export async function prerenderTabArgs(
  procedure: string,
  { url, renderOptions }: PrerenderTabInput,
  { subject, requester }: ServerClearance<UserRequester>,
  { dbAdapter, createPrerenderAuth }: PrerenderTabReads,
): Promise<PrerenderTabArgs | Refusal> {
  if (subject.kind !== 'realm') {
    throw new Error(`${procedure} was cleared for a ${subject.kind}`);
  }
  let { realm, actions } = subject;
  // The tab loads the URL under a session for this realm alone, so it must be
  // one of the realm's: a URL anywhere else would run under this realm's
  // session. A caller naming a realm and a URL outside it sent input that
  // contradicts itself.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return invalidInput(requester, `Invalid url: ${url} is not a URL`);
  }
  if (!new RealmPaths(new URL(realm)).inRealm(parsed)) {
    return invalidInput(requester, `${url} is not in realm ${realm}`);
  }
  // The effective set the realm itself enforces, which Clear read: its
  // `users` and `*` grants unioned with the caller's own row. A session whose
  // permissions claim differs from that union is rejected by the realm, so
  // the caller's row alone is not a mintable set.
  let auth = createPrerenderAuth(requester.bearer, { [realm]: actions });
  // A user's prerender must never force the prerenderer to clear its warm
  // loader, so a caller's `clearCache` is dropped. A caller's `loaderEpoch` is
  // dropped too: the tab resets its loader whenever the epoch it is given
  // differs from the one it holds, so alternating epochs would wipe it on
  // every request.
  //
  // The realm's own epoch, from the database, is sent instead. It changes
  // whenever one of the realm's modules is written or reindexed, so a module
  // loaded, rewritten and loaded again is evaluated again rather than kept
  // from its first evaluation for as long as the tab is reused. It is the
  // committed epoch, the one capture renders send too. The uncommitted epochs
  // an index pass sends go to tabs under the realm's authority session, a
  // different affinity from this caller's, so the two series don't alternate
  // on one tab.
  let loaderEpoch = await readRealmLoaderEpoch(dbAdapter, realm);
  return {
    affinityType: 'realm',
    affinityValue: realm,
    realm,
    url,
    auth,
    renderOptions: {
      ...(renderOptions ? { ...renderOptions, clearCache: undefined } : {}),
      loaderEpoch,
    },
  };
}
