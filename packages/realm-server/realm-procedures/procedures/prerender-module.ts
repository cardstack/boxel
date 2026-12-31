// `prerenderModule`: the module check, as a procedure. The work of
// `POST /_prerender-module`, which the route's adapter
// (`handlers/handle-prerender-proxy.ts`) and the connector's `RealmAccess`
// call alike: load one module in a warm tab of its realm, as the caller, and
// answer whether it evaluates, with the definitions it exports or the error.
//
// A caller with their own session gets a tab that reads the realm under a
// session minted for them with what Clear found they may do there, so the
// module, which the caller chose, runs with all of it. Code the caller chose
// may run in a render only under a tab token, which holds it to an OAuth grant
// (ADR 021 §1.5), so an OAuth caller's tab holds read-only `module-check` tab
// tokens minted from its grant instead, for every realm the render may reach.
// The descriptor's posture (`rendersCallersCode: 'under-tab-tokens'`) has
// Clear refuse every other credential with a ceiling.

import {
  fetchRenderPermissions,
  type ModuleRenderResponse,
} from '@cardstack/runtime-common';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import {
  prerenderTabArgs,
  type MintTabSessions,
  type PrerenderTabInput,
  type PrerenderTabReads,
} from './prerender-tab.ts';

// The module to load, in the target realm, and the caller's render options.
export type PrerenderModuleInput = PrerenderTabInput;

// What the procedure reads: the prerenderer (unset, the server has no
// prerender proxy), what the tab's arguments read, and for an OAuth caller's
// tab tokens, the realms the render may reach and the OAuth resource the
// caller was admitted through.
type Reads = Pick<
  RealmServerDeps,
  'prerenderer' | 'createOAuthTabAuth' | 'matrixServerName'
> &
  PrerenderTabReads &
  Partial<Pick<RealmServerDeps, 'oauthResource'>>;

// One realm, read by anyone it lets read. An OAuth access token's caller is
// let through, to render under tab tokens; every other credential with a
// ceiling is refused. The refusal for a caller the realm doesn't let read
// keeps the route's wording. A call through `/mcp` takes from the prerender
// pool's `prerender-module` bucket too; the route's Limits step holds no
// bucket.
export const prerenderModuleDescriptor: ServerDescriptor<'user'> = {
  name: 'prerenderModule',
  level: 'read',
  target: 'realm',
  limits: { bucket: 'prerender-module' },
  posture: {
    callers: 'user',
    rendersCallersCode: 'under-tab-tokens',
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
  input: PrerenderModuleInput,
  clearance: ServerClearance<UserRequester>,
  { prerenderer, ...reads }: Reads,
): Promise<ModuleRenderResponse | Refusal> {
  if (!prerenderer) {
    throw new ProcedureFailure(
      500,
      'Prerender proxy is not configured on this realm server',
    );
  }
  let args = await prerenderTabArgs(
    prerenderModuleDescriptor.name,
    'none',
    input,
    clearance,
    reads,
    clearance.requester.oauth
      ? oauthTabSessions(clearance.requester, reads)
      : undefined,
  );
  if (isRefusal(args)) {
    return args;
  }
  // A module that fails to evaluate is a result (`status: 'error'`), not a
  // throw. What throws here is the prerenderer or the database failing, which
  // the caller's transport answers and reports as the procedure's failure.
  return await prerenderer.prerenderModule(args);
}

// An OAuth caller's tab sessions: a read-only `module-check` tab token, bound
// to the grant Clear admitted the caller with, for each realm the render may
// reach (`fetchRenderPermissions`), the target realm carrying the actions
// Clear found. The tokens name the OAuth resource the caller was admitted
// through: `/mcp` for the connector. Clear lets an OAuth caller through only
// with the grant it was built from.
function oauthTabSessions(
  requester: UserRequester,
  { createOAuthTabAuth, dbAdapter, matrixServerName, oauthResource }: Reads,
): MintTabSessions {
  let { oauth } = requester;
  if (!oauth?.grant) {
    throw new Error(
      'an OAuth caller reached the module check without the grant its requester was built from',
    );
  }
  let grant = oauth.grant;
  return async (realm, actions) =>
    createOAuthTabAuth({
      userId: requester.bearer,
      permissions: await fetchRenderPermissions(
        dbAdapter,
        requester.bearer,
        matrixServerName,
        { realm, permissions: actions },
      ),
      grantId: grant.id,
      resource: oauthResource?.id,
      scopes: oauth.scopes,
      purpose: 'module-check',
      permissionCeiling: 'read',
    });
}
