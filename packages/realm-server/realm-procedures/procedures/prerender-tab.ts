// The warm tab a user's prerender runs in: the module check
// (`prerender-module.ts`), the card render and the file extract
// (`prerender-visit.ts`) each load what the caller named in a tab of the
// target realm's affinity, under a session minted for the caller with what
// Clear found they may do there. This is the part they share: the arguments
// every one of them sends the prerenderer.

import {
  readRealmLoaderEpoch,
  type RealmAction,
  type RenderRouteOptions,
  type ResolvedCodeRef,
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
  // The caller's render options, as the caller sent them: untrusted JSON,
  // which only `callerRenderOptions` turns into options to pass on.
  renderOptions?: unknown;
}

// The render options a caller may set, by what the procedure loads. A card
// render and a module check take none. A file extract takes what names the
// FileDef to extract with and what the extract copies into the resource it
// answers about the file. Every other option is the prerenderer's own: one
// that drops what the warm tab holds (`clearCache`, `resetStore`), the
// realm's loader epoch, which the work reads from the database, a visit pass
// the route never answers, or a render the route doesn't ask for
// (`prerenderDefaultIndex`). A caller's is dropped without an error.
export type CallerOptions = 'none' | 'file';

export function callerRenderOptions(
  allowed: CallerOptions,
  raw: unknown,
): RenderRouteOptions {
  let options: RenderRouteOptions = {};
  if (allowed === 'none' || !raw || typeof raw !== 'object') {
    return options;
  }
  let sent = raw as Record<string, unknown>;
  // A code ref of two strings, and nothing else it carries.
  let ref = sent.fileDefCodeRef as Record<string, unknown> | null | undefined;
  if (
    ref &&
    typeof ref === 'object' &&
    typeof ref.module === 'string' &&
    typeof ref.name === 'string'
  ) {
    options.fileDefCodeRef = {
      module: ref.module as ResolvedCodeRef['module'],
      name: ref.name,
    };
  }
  if (typeof sent.fileContentHash === 'string') {
    options.fileContentHash = sent.fileContentHash;
  }
  for (let key of [
    'fileContentSize',
    'fileLastModified',
    'fileCreatedAt',
  ] as const) {
    let value = sent[key];
    if (typeof value === 'number') {
      options[key] = value;
    }
  }
  return options;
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

// Mints the tab's sessions for the realm Clear admitted the call to, with
// the actions Clear found the caller may take there.
export type MintTabSessions = (
  realm: string,
  actions: RealmAction[],
) => Promise<string>;

// The prerenderer's arguments for the call Clear admitted, or the refusal for
// a URL the call can't name. `procedure` names the caller in the error thrown
// for a clearance of the wrong kind, a wiring fault; `allowed` is which of the
// caller's render options it passes on. The tab's sessions are one session for
// the caller in the target realm, unless `mintSessions` mints others.
export async function prerenderTabArgs(
  procedure: string,
  allowed: CallerOptions,
  { url, renderOptions }: PrerenderTabInput,
  { subject, requester }: ServerClearance<UserRequester>,
  { dbAdapter, createPrerenderAuth }: PrerenderTabReads,
  mintSessions?: MintTabSessions,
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
  let auth = mintSessions
    ? await mintSessions(realm, actions)
    : createPrerenderAuth(requester.bearer, { [realm]: actions });
  // A user's prerender must never force the prerenderer to clear its warm
  // loader or its store, so only the options a caller may set are passed on
  // (`callerRenderOptions`). A caller's `loaderEpoch` is never one of them:
  // the tab resets its loader whenever the epoch it is given differs from the
  // one it holds, so alternating epochs would wipe it on every request.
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
      ...callerRenderOptions(allowed, renderOptions),
      loaderEpoch,
    },
  };
}
