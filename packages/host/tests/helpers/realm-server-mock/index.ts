import { getService } from '@universal-ember/test-support';

import {
  ensureTrailingSlash,
  testRealmURL,
  type RealmAction,
} from '@cardstack/runtime-common';

import type NetworkService from '@cardstack/host/services/network';
import type RealmServerService from '@cardstack/host/services/realm-server';

import {
  getRealmServerRoute,
  registerDefaultRoutes,
  resetCatalogRealmURL,
  setCatalogRealmURL,
} from './routes';

export { resetCatalogRealmURL, setCatalogRealmURL };

import type { EnsureSessionRoom, RealmServerMockState } from './types';

const realmServerHandlerStateSymbol = Symbol('test-realm-server-handler-state');
let sessionRoomEnsurer: EnsureSessionRoom | undefined;

registerDefaultRoutes();

async function handleRealmServerMockRequest(
  req: Request,
  state: RealmServerMockState,
): Promise<Response | null> {
  let url = new URL(req.url);
  let route = getRealmServerRoute(url);
  if (!route) {
    return null;
  }
  return route.handler(req, url, state);
}

function ensureRealmServerMockState(
  network: NetworkService,
): RealmServerMockState {
  let state = (network as any)[realmServerHandlerStateSymbol] as
    | RealmServerMockState
    | undefined;
  if (!state) {
    let realmPermissions = new Map<string, RealmAction[]>();
    let handler = async (req: Request) => {
      let currentState = (network as any)[realmServerHandlerStateSymbol] as
        | RealmServerMockState
        | undefined;
      if (!currentState) {
        return null;
      }
      return handleRealmServerMockRequest(req, currentState);
    };
    state = {
      realmPermissions,
      publicReadableRealms: new Map<string, { name: string | null }>(),
      archivedRealms: new Map<string, { archivedAt: string }>(),
      editablePublishedRealms: new Map<string, { sourceRealmURL: string }>(),
      realmsNamingPolicy: new Set<string>(),
      realmEventRooms: new Map<string, string>(),
      handler,
      ensureSessionRoom: sessionRoomEnsurer,
    };
    (network as any)[realmServerHandlerStateSymbol] = state;
  }
  if (state.mountedVirtualNetwork !== network.virtualNetwork) {
    network.mount(state.handler, { prepend: true });
    state.mountedVirtualNetwork = network.virtualNetwork;
  }
  return state;
}

export function setupAuthEndpoints(
  realmPermissions: Record<string, RealmAction[]> = {
    [testRealmURL]: ['read', 'write'],
  },
) {
  let network = getService('network') as NetworkService;
  let state = ensureRealmServerMockState(network);
  let realmServer = getService('realm-server') as RealmServerService;
  void realmServer.fetchCatalogRealms();

  for (let [realmURL, permissions] of Object.entries(realmPermissions)) {
    state.realmPermissions.set(
      ensureTrailingSlash(realmURL),
      permissions as RealmAction[],
    );
  }
}

// Make realms readable by everyone without giving the test user a permission
// row of their own for them, so they're reachable but not the user's own. A
// realm given as `{ url, name }` carries that display name in
// `/_public-realms`.
export function setupPublicReadableRealms(
  realms: (string | { url: string; name: string })[],
) {
  let network = getService('network') as NetworkService;
  let state = ensureRealmServerMockState(network);
  for (let realm of realms) {
    let { url, name } =
      typeof realm === 'string' ? { url: realm, name: null } : realm;
    state.publicReadableRealms.set(ensureTrailingSlash(url), { name });
  }
}

// Leave a realm out of the sessions the signed-in user is handed, so the app
// learns of it only by looking it up, as it does a realm it meets in a link.
// Requests to the realm are still answered.
export function withholdRealmSession(realmURL: string) {
  let network = getService('network') as NetworkService;
  let state = ensureRealmServerMockState(network);
  state.realmPermissions.delete(ensureTrailingSlash(realmURL));
}

// Simulate a realm being archived or unarchived out of band (another tab, the
// CLI, an AI agent): flip its membership in the archived set that the mock's
// `_realm-auth` (active list) and `_archived-realms` endpoints read from,
// without the current session performing the mutation. Mirrors what
// handleArchiveToggle does when the POST endpoints are hit directly.
export function setRealmArchived(realmURL: string, archived: boolean) {
  let network = getService('network') as NetworkService;
  let state = ensureRealmServerMockState(network);
  let normalizedRealmURL = ensureTrailingSlash(realmURL);
  if (archived) {
    state.archivedRealms.set(normalizedRealmURL, {
      archivedAt: new Date().toISOString(),
    });
  } else {
    state.archivedRealms.delete(normalizedRealmURL);
  }
}

// Makes a realm a published copy of `sourceRealmURL` that the test user may
// edit: `/_editable-published-realms` lists it, and `/_realm-auth` doesn't.
export function setEditablePublishedRealm(
  realmURL: string,
  sourceRealmURL: string,
) {
  let network = getService('network') as NetworkService;
  let state = ensureRealmServerMockState(network);
  let url = ensureTrailingSlash(realmURL);
  state.realmPermissions.delete(url);
  state.publicReadableRealms.set(url, { name: null });
  state.editablePublishedRealms.set(url, {
    sourceRealmURL: ensureTrailingSlash(sourceRealmURL),
  });
}

// Whether the sessions `_realm-auth` hands out for `realmURL` carry the
// `policy` claim, as a realm that names a policy mints them.
export function setRealmAuthNamesPolicy(
  realmURL: string,
  namesPolicy: boolean,
) {
  let network = getService('network') as NetworkService;
  let state = ensureRealmServerMockState(network);
  let normalizedRealmURL = ensureTrailingSlash(realmURL);
  if (namesPolicy) {
    state.realmsNamingPolicy.add(normalizedRealmURL);
  } else {
    state.realmsNamingPolicy.delete(normalizedRealmURL);
  }
}

// Simulate a trusted realm server going unreachable (or recovering) at its
// `_realm-auth` endpoint, so boot-assembly graceful-degradation and retry can
// be exercised deterministically.
// Makes `/_realm-event-rooms` answer for the given private realm with
// the given room, the one the host should join for its realm events.
export function setRealmEventRoom(realmURL: string, roomId: string) {
  let network = getService('network') as NetworkService;
  let state = ensureRealmServerMockState(network);
  state.realmEventRooms.set(ensureTrailingSlash(realmURL), roomId);
}

export function setRealmAuthFailure(shouldFail: boolean) {
  let network = getService('network') as NetworkService;
  let state = ensureRealmServerMockState(network);
  state.failRealmAuth = shouldFail;
}

export function registerRealmAuthSessionRoomEnsurer(
  callback: EnsureSessionRoom,
) {
  sessionRoomEnsurer = callback;
  let network = getService('network') as NetworkService;
  let state = (network as any)[realmServerHandlerStateSymbol] as
    | RealmServerMockState
    | undefined;
  if (state) {
    state.ensureSessionRoom = callback;
  }
}
