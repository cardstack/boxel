import type Owner from '@ember/owner';
import { getOwner } from '@ember/owner';
import Service from '@ember/service';
import { service } from '@ember/service';

import { isTesting } from '@embroider/macros';

import { cached } from '@glimmer/tracking';

import { dropTask, restartableTask, rawTimeout, task } from 'ember-concurrency';

import window from 'ember-window-mock';

import { TrackedArray } from 'tracked-built-ins';

import {
  baseRealm,
  ensureTrailingSlash,
  publishRealm as publishRealmOperation,
  SupportedMimeType,
  Deferred,
  fetcher,
  realmServerAuthorizationMiddleware,
  ri,
  testRealmOrigin,
  unpublishRealm as unpublishRealmOperation,
  waitForReady as waitForReadyOperation,
  type FetcherMiddlewareHandler,
  type PublishProgress,
  type RealmClient,
  type RealmOperation,
  type RealmIdentifier,
  type RealmIndexCounts,
  type RealmInfo,
  type JWTPayload,
  type PublicRealmSummary,
  type RealmServerTokenSource,
} from '@cardstack/runtime-common';
import { REALMS_LIST_UPDATED_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';
import {
  joinDMRoom,
  RealmAuthClient,
} from '@cardstack/runtime-common/realm-auth-client';
import {
  checkHostURLHomePage as checkHostURLHomePageOperation,
  listHostURLs as listHostURLsOperation,
  mountHostURL as mountHostURLOperation,
  RealmOperationError,
  refusalReason,
  setCanonicalHostURL as setCanonicalHostURLOperation,
  takeOverLegacyAddress as takeOverLegacyAddressOperation,
  unmountHostURL as unmountHostURLOperation,
  visitorAccess as visitorAccessOperation,
  type HostURL,
  type HostURLHomePage,
  type HostURLList,
  type VisitorAccessReport,
} from '@cardstack/runtime-common/realm-operations';

import ENV from '@cardstack/host/config/environment';
import { resolvedRealmURLHref } from '@cardstack/host/lib/realm-utils';
import { TokenRefreshSchedule } from '@cardstack/host/lib/token-refresh-schedule';
import { expiredSessionEventMiddleware } from '@cardstack/host/utils/auth-error-guard';
import { RealmServerSessionLocalStorageKey } from '@cardstack/host/utils/local-storage-keys';
import {
  areSharedSessionsHeld,
  heldOAuthTabTokens,
  readRealmSessions,
} from '@cardstack/host/utils/realm-sessions';

import { createServerRequestTimingMiddleware } from './client-telemetry';

import type { ExtendedClient } from './matrix-sdk-loader';
import type MessageService from './message-service';
import type NetworkService from './network';
import type RealmService from './realm';
import type SessionService from './session';
import type { IEvent } from 'matrix-js-sdk';

const { hostsOwnAssets, resolvedBaseRealmURL } = ENV;

const REALM_EVENT_ROOMS_FIRST_RETRY_MS = 2_000;
const REALM_EVENT_ROOMS_MAX_RETRY_MS = 60_000;
// The most realms `/_realm-event-rooms` answers for in one request.
const REALM_EVENT_ROOMS_PER_REQUEST = 100;
// How often a watched realm's watch is renewed, well inside the ten minutes
// the realm server keeps one.
const REALM_EVENT_WATCH_RENEW_MS = 4 * 60_000;

export interface RealmServerTokenClaims {
  user: string;
  sessionRoom: string;
}

export interface SubdomainAvailabilityResult {
  available: boolean;
  hostname: string;
  // Validation message when the subdomain is rejected (e.g. punycode); absent
  // when the name is simply already taken.
  error?: string;
  // Names the caller's own workspace that holds the name; absent when someone
  // else holds it.
  reason?: string;
}

export interface ClaimedDomain {
  id: string;
  hostname: string;
  subdomain: string;
  sourceRealmURL: string;
}

// A request to `/_host-urls` or `/_boxel-claimed-domains` that the server
// refused. `message` is the server's reason, which is written for the user.
export class HostURLRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface RealmServerEvent {
  eventType: string;
  data: any;
}

// iat - issued at (seconds since epoch)
// exp - expires at (seconds since epoch)
type RealmServerJWTPayload = RealmServerTokenClaims & {
  iat: number;
  exp: number;
};

type AuthStatus =
  | { type: 'logged-in'; token: string; claims: RealmServerJWTPayload }
  | { type: 'anonymous' };

interface AvailableRealm {
  url: string;
  // `catalog` realms are the ones the realm server lists for every user;
  // `user-catalog` realms are public realms this user added to their own
  // Catalogs section.
  type: 'base' | 'catalog' | 'user' | 'user-catalog';
}

export type { PublicRealmSummary };

// Display metadata for an archived realm, as returned by the administrator-only
// `GET /_archived-realms` endpoint. Archived realms are sealed (their `_info`
// / session endpoints answer 403), so the chooser renders their tiles from
// this metadata rather than mounting each realm.
export interface ArchivedRealmInfo {
  url: string;
  name: string;
  iconURL: string | null;
  backgroundURL: string | null;
  archivedAt: string | null;
}

type RealmServerEventSubscriber = (data: any) => Promise<void>;

export default class RealmServerService
  extends Service
  implements RealmServerTokenSource
{
  @service declare private messageService: MessageService;
  @service declare private network: NetworkService;
  @service declare private session: SessionService;
  @service declare private realm: RealmService;
  @service declare private realmServer: RealmServerService;
  private auth: AuthStatus = { type: 'anonymous' };
  private client: ExtendedClient | undefined;
  private availableRealms = new TrackedArray<AvailableRealm>([
    { type: 'base', url: baseRealm.url },
  ]);
  // The public realms this user added to their Catalogs section, as stored.
  // `availableRealms` lists each as a `user-catalog` entry unless another list
  // already shows it, and the entries are rebuilt from here whenever those
  // lists change, so a pick hidden by an overlap comes back when it ends.
  private userCatalogPickList = new TrackedArray<string>([]);
  private archivedRealmsList = new TrackedArray<ArchivedRealmInfo>([]);
  private archivedRealmsFetched = false;
  // The published copies of workspaces that the user may edit (see
  // `legacyPublishedRealmIdentifiers`).
  private legacyPublishedRealmList = new TrackedArray<string>([]);
  // Every copy that list has held since the user signed in (see
  // `wasLegacyPublishedRealm`).
  private legacyPublishedRealmsSeen = new Set<string>();
  // Trusted servers whose `_realm-auth` call failed at boot assembly (network
  // error, timeout, or non-2xx). Tracked so the UI can surface an unobtrusive
  // "couldn't reach <server>" notice; entries clear as a retry recovers each
  // server.
  private unreachableRealmServersList = new TrackedArray<string>([]);
  private _ready = new Deferred<void>();
  private eventSubscribers: Map<string, RealmServerEventSubscriber[]> =
    new Map();
  // A private realm sends its realm events into a room of its own, whose
  // members are the users its grants name; the host joins it when something
  // first subscribes to the realm (see
  // `joinRealmEventRoom`). The realms still to be asked about, and every realm
  // asked about this session.
  private realmEventRoomsPending = new Set<string>();
  private realmEventRoomsRequested = new Set<string>();
  // How long to wait before asking again about realms whose rooms could not
  // be provided. Doubles on each failure up to a minute; reset on success.
  private realmEventRoomsRetryMs = REALM_EVENT_ROOMS_FIRST_RETRY_MS;
  // Realms the user reaches only through their policy, whose events the
  // realm server sends to the session room while the user watches them, and
  // those a watch was refused for only because a limit was reached. A watch
  // lapses on the server unless renewed, so these are asked about again
  // while they stay open (see `renewRealmEventWatchesTask`).
  private watchedRealms = new Set<string>();

  constructor(owner: Owner) {
    super(owner);
    this.session.register(this);
    // Nothing else handles this promise's rejection, and an unhandled one
    // fails whichever card a prerender tab is rendering. After a failure,
    // `ready` stays pending until a later `fetchCatalogRealms` succeeds.
    this.fetchCatalogRealms().catch((e) =>
      console.error('Failed to load the catalog realm list', e),
    );
    this.messageService.onFirstSubscription((realm) =>
      this.joinRealmEventRoom(realm),
    );
    // A change to which realms the user can read can also change whether a
    // realm they have open names them, or is world-readable, and so which
    // room its events arrive in. Ask again about every realm that has a
    // subscriber.
    this.subscribeEvent(REALMS_LIST_UPDATED_EVENT_TYPE, async () => {
      this.reaskRealmEventRooms();
    });
  }

  get ready() {
    return this._ready.promise;
  }

  get canFetch(): boolean {
    return this.client !== undefined || this.auth.type === 'logged-in';
  }

  resetState() {
    let catalogRealms = this.availableRealms.filter(
      (realm) => realm.type === 'catalog',
    );
    this.logout();
    this.availableRealms = new TrackedArray([
      { type: 'base', url: baseRealm.url },
      ...catalogRealms,
    ]);
    // Clear in place rather than reassigning: the `archivedRealms` @cached
    // getter tracks this array's tag, so mutating it (not swapping the
    // reference) is what makes the getter recompute to the empty list.
    this.archivedRealmsList.splice(0, this.archivedRealmsList.length);
    this.archivedRealmsFetched = false;
    this.legacyPublishedRealmList.splice(
      0,
      this.legacyPublishedRealmList.length,
    );
    this.legacyPublishedRealmsSeen.clear();
    this.unreachableRealmServersList.splice(
      0,
      this.unreachableRealmServersList.length,
    );
    // A run in flight belongs to the session that is ending; it must not put
    // that session's realms back in line for the next one.
    this.joinRealmEventRoomsTask.cancelAll();
    this.retryRealmEventRoomsTask.cancelAll();
    this.renewRealmEventWatchesTask.cancelAll();
    this.watchedRealms.clear();
    this.realmEventRoomsPending.clear();
    this.realmEventRoomsRequested.clear();
    this.realmEventRoomsRetryMs = REALM_EVENT_ROOMS_FIRST_RETRY_MS;
    // Do NOT clear eventSubscribers here: subscriber *wiring* is app-scoped.
    // Services (e.g. BillingService) call subscribeEvent() once in their
    // constructor, for the app's lifetime. Logout is an in-app reset, not a
    // page reload, so those constructors never re-run — wiping the map here
    // would silently drop billing-notification (and any future) push updates
    // for the rest of the page's life after a re-login.
    this._ready = new Deferred<void>();
    this._ready.fulfill();
  }

  // Whether a matrix client has been handed to this service yet. Until it
  // has, `login()` (and everything that needs a realm-server session) cannot
  // succeed, so pre-login callers can check this instead of attempting a
  // doomed login.
  get hasClient(): boolean {
    return Boolean(this.client);
  }

  // The stored session is the browser's, not the account's: one minted for a
  // different Matrix user than `client` is discarded, so the next login mints
  // a session for this user instead of acting as the previous one.
  setClient(client: ExtendedClient) {
    this.client = client;
    let stored =
      window.localStorage.getItem(sessionLocalStorageKey) || undefined;
    let storedUser = stored ? realmClaimsFromRawToken(stored)?.user : undefined;
    let userId = client.getUserId();
    if (stored && userId && storedUser !== userId) {
      stored = undefined;
    }
    this.token = stored;
  }

  async createStripeSession(email: string) {
    let url = new URL(`${this.url.href}_stripe-session`);
    url.searchParams.set('email', email);

    let response = await this.network.fetch(url.href, {
      method: 'POST',
      headers: {
        Accept: SupportedMimeType.JSONAPI,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.token}`,
      },
    });

    if (!response.ok) {
      let err = `Could not create Stripe session: ${response.status} - ${await response.text()}`;
      console.error(err);
      throw new Error(err);
    }

    return response;
  }

  async createRealm(args: {
    endpoint: string;
    name: string;
    iconURL?: string;
    backgroundURL?: string;
  }) {
    await this.login();

    let response = await this.network.fetch(`${this.url.href}_create-realm`, {
      method: 'POST',
      headers: {
        Accept: SupportedMimeType.JSONAPI,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({
        data: { type: 'realm', attributes: args },
      }),
    });
    if (!response.ok) {
      let err = `Could not create realm with endpoint '${args.endpoint}': ${
        response.status
      } - ${await response.text()}`;
      console.error(err);
      throw new Error(err);
    }
    let {
      data: { id: realmURL },
    } = (await response.json()) as { data: { id: string } };
    return new URL(realmURL);
  }

  // Asks this realm server to add realms to the user's workspace list
  // (`app.boxel.realms`) and remove realms from it. The server makes the edit
  // holding the user's account-data lock, so it never overlaps an edit the
  // server makes itself, as a write of the list straight to Matrix could.
  // True when the server made the edit. False when the caller should write
  // the list itself: the server keeps no list for this user (404, a user of
  // another homeserver), or the request failed. A failed request may still
  // have made the edit, so a caller that writes the list after one adds a
  // realm only when it's missing.
  async editWorkspaceList(edit: {
    add?: string[];
    remove?: string[];
  }): Promise<boolean> {
    // With no session and no matrix client to mint one, a login can't
    // succeed, and attempting it reports its failure as uncaught.
    if (!this.canFetch) {
      return false;
    }
    try {
      await this.login();
      let response = await this.network.fetch(`${this.url.href}_user-realms`, {
        method: 'PATCH',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify({
          data: { type: 'user-realms', attributes: edit },
        }),
      });
      if (response.ok) {
        return true;
      }
      if (response.status !== 404) {
        console.warn(
          `The realm server could not edit the workspace list, so the app writes it itself: ${
            response.status
          } - ${await response.text()}`,
        );
      }
    } catch (e) {
      console.warn(
        'The realm server could not be asked to edit the workspace list, so the app writes it itself',
        e,
      );
    }
    return false;
  }

  async deleteRealm(realmURL: string) {
    await this.login();

    let response = await this.network.fetch(`${this.url.href}_delete-realm`, {
      method: 'DELETE',
      headers: {
        Accept: SupportedMimeType.JSONAPI,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({
        data: {
          type: 'realm',
          id: realmURL,
        },
      }),
    });

    if (!response.ok) {
      let err = `Could not delete realm '${realmURL}': ${
        response.status
      } - ${await response.text()}`;
      console.error(err);
      throw new Error(err);
    }
    // The realm's published copies are deleted with it.
    if (this.legacyPublishedRealmList.length > 0) {
      await this.fetchLegacyPublishedRealms();
    }
  }

  // Archive a realm via the administrator-only `POST /_archive-realm` endpoint. On
  // success the realm leaves the active "Your Workspaces" list and joins the
  // archived list, so the chooser reflects the new state without a reload.
  async archiveRealm(realmURL: string) {
    await this.login();

    let response = await this.network.fetch(`${this.url.href}_archive-realm`, {
      method: 'POST',
      headers: {
        Accept: SupportedMimeType.JSONAPI,
        'Content-Type': SupportedMimeType.JSONAPI,
        Authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({
        data: {
          type: 'realm',
          id: realmURL,
        },
      }),
    });

    if (!response.ok) {
      let err = `Could not archive realm '${realmURL}': ${
        response.status
      } - ${await response.text()}`;
      console.error(err);
      throw new Error(err);
    }

    let identifier = ri(realmURL);
    await this.setAvailableRealmIdentifiers(
      this.userRealmIdentifiers.filter((url) => url !== identifier),
    );
    // The realm is archived by now, so a failed refresh of the archived list
    // doesn't fail the archive: callers still have to leave the sealed realm.
    try {
      await this.fetchArchivedRealms({ force: true });
    } catch (err) {
      console.error(`Failed to refresh archived realms after archiving`, err);
    }
  }

  // Restore an archived realm via the administrator-only `POST /_unarchive-realm`
  // endpoint. On success the realm leaves the archived list and returns to the
  // active "Your Workspaces" list.
  async unarchiveRealm(realmURL: string) {
    await this.login();

    let response = await this.network.fetch(
      `${this.url.href}_unarchive-realm`,
      {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          'Content-Type': SupportedMimeType.JSONAPI,
          Authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify({
          data: {
            type: 'realm',
            id: realmURL,
          },
        }),
      },
    );

    if (!response.ok) {
      let err = `Could not restore realm '${realmURL}': ${
        response.status
      } - ${await response.text()}`;
      console.error(err);
      throw new Error(err);
    }

    let identifier = ri(realmURL);
    let index = this.archivedRealmsList.findIndex(
      (realm) => ri(realm.url) === identifier,
    );
    if (index >= 0) {
      this.archivedRealmsList.splice(index, 1);
    }
    // Prepend: the list is newest-created-first and the restored realm should
    // be visible where the user is looking. It settles into its created_at
    // slot on the next reload.
    await this.setAvailableRealmIdentifiers([
      identifier,
      ...this.userRealmIdentifiers,
    ]);
  }

  // Signs the user's secure windows out, as part of signing out of the app.
  // The app page can neither read the window's storage nor reach the window,
  // so the realm server ends its session. `deviceId` is the Matrix device the
  // outgoing session signed in as. The windows bound to it end (the ones that
  // handed their sign-in to this app session), and so do the windows bound to
  // no device, in any browser; the user's windows bound to the app sessions of
  // other browsers, which stay signed in, are left.
  // Best effort, under the session held when it's called: it is never
  // awaited, so a failing or slow server can't hold sign-out up, and a
  // failure is only logged.
  endSecureWindowSessions(deviceId: string | undefined): void {
    let token = this.token;
    if (!token) {
      return;
    }
    let url = new URL('_secure-sessions', this.url);
    url.searchParams.set('client', 'window');
    if (deviceId) {
      url.searchParams.set('device', deviceId);
    }
    this.network
      .fetch(url.href, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
        keepalive: true,
        signal: AbortSignal.timeout(secureWindowSignOutTimeoutMs),
      })
      .then((response) => {
        if (!response.ok) {
          console.warn(
            `Could not sign the secure window out: ${response.status}`,
          );
        }
      })
      .catch((e) => {
        console.warn(`Could not sign the secure window out: ${e}`);
      });
  }

  logout(): void {
    this.loginTask.cancelAll();
    this.tokenRefresher.cancelAll();
    this.refreshSchedule.reset();
    this.token = undefined;
    this.client = undefined;
    this.loggingIn = undefined;
    // An in-flight mint outlives the logout otherwise, and would hand the next
    // account's session to a request the previous one issued.
    this.reauthenticating = undefined;
    this.auth = { type: 'anonymous' };
    this.availableRealms.splice(0, this.availableRealms.length, {
      type: 'base',
      url: baseRealm.url,
    });
    this.userCatalogPickList.splice(0, this.userCatalogPickList.length);
    this.legacyPublishedRealmList.splice(
      0,
      this.legacyPublishedRealmList.length,
    );
    this.legacyPublishedRealmsSeen.clear();
    this.unreachableRealmServersList.splice(
      0,
      this.unreachableRealmServersList.length,
    );
    window.localStorage.removeItem(sessionLocalStorageKey);
  }

  async fetchTokensForAccessibleRealms() {
    await this.login();
    let response = await this.network.fetch(
      `${this.url.href}_realm-auth?include-public=true`,
      {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.token}`,
        },
      },
    );

    if (!response.ok) {
      let responseText = await response.text();

      // Temporary development instruction to help with user setup
      let isDevelopment = ENV.environment === 'development';
      if (isDevelopment && responseText.includes('User in JWT not found')) {
        console.error(
          '\x1b[1m\x1b[31m%s\x1b[0m',
          'Failed to login to realms due to missing entry in the users table. It is likely the user setup is incomplete - run pnpm register-all in matrix package',
        );
      }

      throw new Error(
        `Failed to fetch tokens for accessible realms: ${response.status} - ${responseText}`,
      );
    }

    return response.json();
  }

  // Boot assembly reads `app.boxel.realm-servers` and asks each trusted
  // server (via `_realm-auth`) which realms the current user has. Returns
  // the union of realm URLs across all trusted servers. assertOwnRealmServer()
  // keeps the single-server invariant — it rejects any list that includes a
  // server other than the user's own until multi-realm-server federation
  // ships.
  async fetchUserRealmsFromTrustedServers(
    trustedServerURLs: string[],
  ): Promise<string[]> {
    if (trustedServerURLs.length === 0) {
      return [];
    }
    // TODO: remove once multi-realm-server federation lands.
    this.assertOwnRealmServer(trustedServerURLs);
    await this.login();
    // A trusted server that's unreachable (network error, timeout, or a
    // non-2xx `_realm-auth`) must never block boot or hide the realms served
    // by the servers that *are* reachable. `allSettled` lets us assemble from
    // the reachable servers, record the unreachable ones so a notice can name
    // them, and (via matrix-service) schedule a retry.
    let results = await Promise.allSettled(
      trustedServerURLs.map((serverURL) =>
        this.fetchUserRealmsFromServer(serverURL),
      ),
    );
    let realmURLs: string[] = [];
    results.forEach((result, index) => {
      let normalizedServerURL = ensureTrailingSlash(trustedServerURLs[index]);
      if (result.status === 'fulfilled') {
        realmURLs.push(...result.value);
        this.markRealmServerReachable(normalizedServerURL);
      } else {
        this.markRealmServerUnreachable(normalizedServerURL);
        console.error(
          `Failed to fetch user realms from trusted server ${normalizedServerURL}`,
          result.reason,
        );
      }
    });
    return [...new Set(realmURLs)];
  }

  private async fetchUserRealmsFromServer(
    serverURL: string,
  ): Promise<string[]> {
    let normalizedServerURL = ensureTrailingSlash(serverURL);
    // Only the realms the user has a permission row of their own for: public
    // realms reach the dashboard through the Catalogs section instead.
    let response = await this.network.fetch(
      `${normalizedServerURL}_realm-auth?include-public=false`,
      {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.token}`,
        },
      },
    );
    if (!response.ok) {
      let responseText = await response.text();
      throw new Error(
        `Failed to fetch user realms from trusted server ${normalizedServerURL}: ${response.status} - ${responseText}`,
      );
    }
    let tokens = (await response.json()) as Record<string, string>;
    return Object.keys(tokens);
  }

  @cached
  get unreachableRealmServers(): string[] {
    return [...this.unreachableRealmServersList];
  }

  private markRealmServerUnreachable(serverURL: string) {
    if (!this.unreachableRealmServersList.includes(serverURL)) {
      this.unreachableRealmServersList.push(serverURL);
    }
  }

  private markRealmServerReachable(serverURL: string) {
    let index = this.unreachableRealmServersList.indexOf(serverURL);
    if (index >= 0) {
      this.unreachableRealmServersList.splice(index, 1);
    }
  }

  @cached
  get availableRealmIdentifiers(): RealmIdentifier[] {
    return this.availableRealms.map((r) => ri(r.url));
  }

  assertOwnRealmServer(realmServerURLs: string[]): void {
    let normalizedOwnRealmServerURL = this.normalizeRealmServerURL(
      this.realmServer.url.href,
    );
    let normalizedRealmServerURLs = [
      ...new Set(
        realmServerURLs.map((url) => this.normalizeRealmServerURL(url)),
      ),
    ];
    if (realmServerURLs.length === 0) {
      throw new Error(`Unable to determine realm server to use`);
    }
    if (
      normalizedRealmServerURLs.length > 1 ||
      normalizedRealmServerURLs[0] !== normalizedOwnRealmServerURL
    ) {
      throw new Error(
        `Multi-realm server support is not yet implemented: don't know how to provide auth token for different realm servers: ${normalizedRealmServerURLs.join()} (own realm server: ${normalizedOwnRealmServerURL})`,
      );
    }
  }

  getRealmServersForRealms(realms: string[]) {
    let sessionTokens = this.readSessionTokens();

    let realmServerURLs = new Set<string>();

    for (let realmURL of realms) {
      let normalizedRealmURL = ensureTrailingSlash(realmURL);
      // A realm identifier may be a registered prefix, which carries no origin
      // to compare, so the skip below asks in resolved URL form.
      let resolvedRealmURL = resolvedRealmURLHref(
        this.network.virtualNetwork,
        normalizedRealmURL,
      );
      // Anything resolving to the test realm's origin is served by the test
      // realm server and skipped.
      if (isTesting() && new URL(resolvedRealmURL).origin === testRealmOrigin) {
        continue;
      }
      // Missing the token does not fail loudly: the loop would `continue`,
      // and a realm that is the only entry would leave the set empty and
      // answer with this realm server instead of the realm's.
      // An expired token still names the realm server that issued it, which
      // is all this reads, so the first one found will do.
      let [token] = this.sessionTokensFor(sessionTokens, realmURL);
      if (!token) {
        continue;
      }

      let claims = realmClaimsFromRawToken(token);
      if (claims?.realmServerURL) {
        realmServerURLs.add(
          this.normalizeRealmServerURL(claims.realmServerURL),
        );
      }
    }

    if (realmServerURLs.size === 0) {
      realmServerURLs.add(this.normalizeRealmServerURL(this.url.href));
    }

    return [...realmServerURLs];
  }

  private readSessionTokens(): Record<string, string> {
    try {
      return readRealmSessions() ?? {};
    } catch {
      return {};
    }
  }

  private normalizeRealmServerURL(url: string): string {
    let normalizedURL = ensureTrailingSlash(url);
    if (isTesting()) {
      // In tests, realm URLs are often rooted at the test realm origin but
      // are served by the base realm server; remap to the base origin so
      // federated requests hit the active test server.
      if (new URL(normalizedURL).origin === testRealmOrigin) {
        return ensureTrailingSlash(new URL(resolvedBaseRealmURL).origin);
      }
    }
    return normalizedURL;
  }

  @cached
  get userRealmIdentifiers(): RealmIdentifier[] {
    return this.availableRealms
      .filter((r) => r.type === 'user')
      .map((r) => ri(r.url));
  }

  @cached
  get catalogRealmIdentifiers(): RealmIdentifier[] {
    return this.availableRealms
      .filter((r) => r.type === 'catalog')
      .map((r) => ri(r.url));
  }

  // Every public realm the user added to their Catalogs section, including
  // any that another list shows instead.
  get userCatalogPicks(): string[] {
    return [...this.userCatalogPickList];
  }

  @cached
  get userCatalogRealmIdentifiers(): RealmIdentifier[] {
    return this.availableRealms
      .filter((r) => r.type === 'user-catalog')
      .map((r) => ri(r.url));
  }

  // The realms the dashboard's Catalogs section shows: the server's catalogs,
  // then the ones this user added.
  @cached
  get displayedCatalogRealmIdentifiers(): RealmIdentifier[] {
    return [
      ...this.catalogRealmIdentifiers,
      ...this.userCatalogRealmIdentifiers,
    ];
  }

  @cached
  get archivedRealms(): ArchivedRealmInfo[] {
    return [...this.archivedRealmsList];
  }

  // Whether the archived-realms list has been fetched (i.e. the owner has
  // expanded the "Archived" section at least once). Lets callers refresh that
  // list only when it's actually being shown, rather than paying the fetch for
  // an owner who never opened it.
  get isArchivedRealmsFetched(): boolean {
    return this.archivedRealmsFetched;
  }

  // The published copies of workspaces that the user may edit, most recently
  // published first. Each is a realm of its own, whose URL is its site's
  // address. The dashboard lists them as legacy published workspaces. They
  // aren't in `availableRealmIdentifiers`, so that no search or default offers
  // one beside the workspace it was made from, which has the same name and the
  // same cards (ADR 033 §1.10).
  @cached
  get legacyPublishedRealmIdentifiers(): RealmIdentifier[] {
    return this.legacyPublishedRealmList.map(ri);
  }

  isLegacyPublishedRealm(realmURL: string): boolean {
    return this.legacyPublishedRealmList.includes(
      ensureTrailingSlash(realmURL),
    );
  }

  // Whether the URL was a published copy's at some time since the user signed
  // in. Its cards can still be open in this tab once the copy is gone.
  wasLegacyPublishedRealm(realmURL: string): boolean {
    return this.legacyPublishedRealmsSeen.has(ensureTrailingSlash(realmURL));
  }

  // The index cards of every realm the user can open as a workspace.
  @cached
  get availableRealmIndexCardIds() {
    return [
      ...this.availableRealmIdentifiers,
      ...this.legacyPublishedRealmIdentifiers,
    ].map((url) => `${url}index`);
  }

  async authenticateToAllAccessibleRealms() {
    let tokens = (await this.fetchTokensForAccessibleRealms()) as {
      [realmURL: string]: string;
    };

    await this.ensureJoinedSessionRoom(tokens);
    for (let [realmURL, token] of Object.entries(tokens)) {
      this.realm.getOrCreateRealmResource(realmURL, token);
    }
    // Realms subscribed to before there was a session to join with.
    void this.joinRealmEventRoomsTask.perform();
  }

  // Joins the room the given realm sends its realm events into, when it is a
  // private realm on this realm server whose grants name the user; the realm
  // server invites the user before it answers. Other realms' events arrive in
  // the user's session room. Joining once is enough: the host stays in the
  // room until a revoked grant removes it, and catches up on what it missed
  // through sync. Realms asked for in the same turn are asked about together.
  private joinRealmEventRoom(realmIdentifier: string) {
    let realmURL = this.realmEventRoomKey(realmIdentifier);
    if (this.realmEventRoomsRequested.has(realmURL)) {
      return;
    }
    this.realmEventRoomsRequested.add(realmURL);
    this.realmEventRoomsPending.add(realmURL);
    void this.joinRealmEventRoomsTask.perform();
  }

  private realmEventRoomKey(realmIdentifier: string): string {
    return ensureTrailingSlash(
      resolvedRealmURLHref(this.network.virtualNetwork, realmIdentifier),
    );
  }

  private reaskRealmEventRooms() {
    this.realmEventRoomsRequested.clear();
    for (let realm of this.messageService.subscribedRealms()) {
      this.joinRealmEventRoom(realm);
    }
  }

  private joinRealmEventRoomsTask = task({ keepLatest: true }, async () => {
    await rawTimeout(0);
    // Without a matrix client there's no session to join with. Signing in
    // runs this again (see `authenticateToAllAccessibleRealms`).
    let client = this.client;
    if (!client || this.realmEventRoomsPending.size === 0) {
      return;
    }
    // Asked about a request's worth at a time; the rest wait for the next run,
    // started below once this one succeeds.
    let realms = [...this.realmEventRoomsPending].slice(
      0,
      REALM_EVENT_ROOMS_PER_REQUEST,
    );
    for (let realm of realms) {
      this.realmEventRoomsPending.delete(realm);
    }
    try {
      await this.login();
      // TODO(ADR 004 §1.7–1.9): every realm is asked about at the home realm
      // server, which answers only for its own realms. That holds while the
      // host serves realms from its home server alone (see
      // `assertOwnRealmServer`). Once realms come from several servers, ask
      // each server about its own realms with that server's session, and
      // join the rooms through that server's homeserver.
      let response = await this.network.fetch(
        `${this.url.href}_realm-event-rooms`,
        {
          method: 'POST',
          headers: {
            Accept: SupportedMimeType.JSON,
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.token}`,
          },
          body: JSON.stringify({ realms }),
        },
      );
      // A 503 still carries the rooms the server could provide; the rest are
      // asked about again below.
      let { rooms, watched, capped } = (
        response.ok || response.status === 503 ? await response.json() : {}
      ) as {
        rooms?: Record<string, string>;
        watched?: string[];
        capped?: string[];
      };
      // A watched realm's events arrive in the session room, which the host
      // has joined already; all that is left is keeping the watch alive. A
      // realm refused only because a limit was reached is asked about again
      // on the same interval, by when a place may have come free.
      if (response.ok || response.status === 503) {
        let watchedNow = new Set([...(watched ?? []), ...(capped ?? [])]);
        for (let realm of realms) {
          if (watchedNow.has(realm)) {
            this.watchedRealms.add(realm);
          } else {
            this.watchedRealms.delete(realm);
          }
        }
        if (this.watchedRealms.size > 0) {
          void this.renewRealmEventWatchesTask.perform();
        }
      }
      // Joining a room the user is already in changes nothing, and the SDK
      // answers it locally once sync has the room.
      for (let roomId of new Set(Object.values(rooms ?? {}))) {
        await client.joinRoom(roomId);
      }
      if (!response.ok) {
        throw new Error(`${response.status} from _realm-event-rooms`);
      }
      this.realmEventRoomsRetryMs = REALM_EVENT_ROOMS_FIRST_RETRY_MS;
      if (this.realmEventRoomsPending.size > 0) {
        void this.joinRealmEventRoomsTask.perform();
      }
    } catch (e) {
      // Asked about again after a pause, and again on the next subscription.
      for (let realm of realms) {
        this.realmEventRoomsPending.add(realm);
      }
      console.warn(`Unable to join the realm event rooms of ${realms}`, e);
      let retryMs = this.realmEventRoomsRetryMs;
      this.realmEventRoomsRetryMs = Math.min(
        retryMs * 2,
        REALM_EVENT_ROOMS_MAX_RETRY_MS,
      );
      void this.retryRealmEventRoomsTask.perform(retryMs);
    }
  });

  private retryRealmEventRoomsTask = restartableTask(async (ms: number) => {
    await rawTimeout(ms);
    void this.joinRealmEventRoomsTask.perform();
  });

  // Asks about each watched realm again while it has a subscriber, which
  // renews its watch, and forgets one that no longer does, whose watch then
  // lapses on the server, so opening it again asks about it afresh. Ends once
  // nothing is watched.
  private renewRealmEventWatchesTask = dropTask(async () => {
    while (this.watchedRealms.size > 0) {
      await rawTimeout(REALM_EVENT_WATCH_RENEW_MS);
      let open = new Set(
        this.messageService
          .subscribedRealms()
          .map((realm) => this.realmEventRoomKey(realm)),
      );
      for (let realm of [...this.watchedRealms]) {
        if (open.has(realm)) {
          this.realmEventRoomsPending.add(realm);
        } else {
          this.watchedRealms.delete(realm);
          this.realmEventRoomsRequested.delete(realm);
        }
      }
      void this.joinRealmEventRoomsTask.perform();
    }
  });

  private async ensureJoinedSessionRoom(tokens: {
    [realmUrl: string]: string;
  }) {
    if (!this.client) {
      throw new Error(`Cannot check joined rooms without matrix client`);
    }
    let { joined_rooms } = await this.client.getJoinedRooms();
    let joinedRoomSet = new Set(joined_rooms ?? []);
    for (let [_realmURL, token] of Object.entries(tokens)) {
      let { sessionRoom } = claimsFromRawToken(token);
      if (!joinedRoomSet.has(sessionRoom)) {
        await joinDMRoom(this.client, sessionRoom);
        joinedRoomSet.add(sessionRoom);
      }
    }
  }

  async setAvailableRealmIdentifiers(userRealmIdentifiers: RealmIdentifier[]) {
    await this._ready.promise;
    // Rebuild the user-type entries in the given order — the workspace
    // chooser renders this list as-is, and `_realm-auth` hands it to us
    // newest-created-first. Non-user entries (base, catalog) keep their
    // positions; a url already present as a non-user entry is not added
    // again as a user entry.
    // A realm the user added as a catalog that is also one of their own
    // realms is listed with their own realms.
    this.removeEntries('user', 'user-catalog');
    userRealmIdentifiers.forEach((userRealmIdentifier) => {
      if (!this.availableRealms.find((r) => r.url === userRealmIdentifier)) {
        this.availableRealms.push({
          type: 'user',
          url: userRealmIdentifier,
        });
      }
    });
    this.addUserCatalogEntries();
  }

  // Replaces the public realms this user added to their Catalogs section. A
  // realm already listed some other way (a server catalog, one of the user's
  // own realms) isn't added a second time.
  setUserCatalogRealmIdentifiers(userCatalogRealmIdentifiers: string[]) {
    this.userCatalogPickList.splice(
      0,
      this.userCatalogPickList.length,
      ...userCatalogRealmIdentifiers,
    );
    this.removeEntries('user-catalog');
    this.addUserCatalogEntries();
  }

  private removeEntries(...types: AvailableRealm['type'][]) {
    for (let i = this.availableRealms.length - 1; i >= 0; i--) {
      if (types.includes(this.availableRealms[i].type)) {
        this.availableRealms.splice(i, 1);
      }
    }
  }

  private addUserCatalogEntries() {
    for (let url of this.userCatalogPickList) {
      if (!this.availableRealms.find((r) => r.url === url)) {
        this.availableRealms.push({ type: 'user-catalog', url });
      }
    }
  }

  // The public realms on this realm server that the user can add to their
  // Catalogs section.
  async fetchPublicRealms(): Promise<PublicRealmSummary[]> {
    await this.login();
    let response = await this.network.fetch(`${this.url.href}_public-realms`, {
      headers: {
        Accept: SupportedMimeType.JSONAPI,
        Authorization: `Bearer ${this.token}`,
      },
    });
    if (!response.ok) {
      throw new Error(
        `Failed to fetch public realms for realm server ${this.url.origin}: ${response.status}`,
      );
    }
    let { data } = (await response.json()) as {
      data: {
        id: string;
        attributes: Omit<PublicRealmSummary, 'url'>;
      }[];
    };
    return data.map(({ id, attributes }) => ({ url: id, ...attributes }));
  }

  async fetchCatalogRealms() {
    if (this.catalogRealmIdentifiers.length > 0) {
      return;
    }
    let response = await this.network.fetch(
      `${this.url.origin}/_catalog-realms`,
    );
    if (response.status !== 200) {
      throw new Error(
        `Failed to fetch public realms for realm server ${this.url.origin}: ${response.status}`,
      );
    }

    let { data } = await response.json();

    // A server catalog that the user also added is listed as the server's.
    this.removeEntries('user-catalog');
    data.forEach((publicRealm: { id: string }) => {
      if (!this.availableRealms.find((r) => r.url === publicRealm.id)) {
        this.availableRealms.push({
          type: 'catalog',
          url: publicRealm.id,
        });
      }
    });
    this.addUserCatalogEntries();

    this._ready.fulfill();
  }

  // Fetch the caller's archived realms from the administrator-only
  // `GET /_archived-realms` endpoint. The endpoint is scoped server-side to
  // realms the caller administers, so anyone else receives an empty list. Cached after
  // the first fetch; pass `{ force: true }` to refresh after an
  // archive/restore.
  async fetchArchivedRealms(opts?: { force?: boolean }) {
    if (this.archivedRealmsFetched && !opts?.force) {
      return;
    }
    await this.login();

    let response = await this.network.fetch(
      `${this.url.origin}/_archived-realms`,
      {
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          Authorization: `Bearer ${this.token}`,
        },
      },
    );
    if (!response.ok) {
      throw new Error(
        `Failed to fetch archived realms for realm server ${this.url.origin}: ${response.status}`,
      );
    }

    let { data } = (await response.json()) as {
      data?: Array<{
        id?: string;
        attributes?: {
          name?: string;
          iconURL?: string | null;
          backgroundURL?: string | null;
          archivedAt?: string | null;
        };
      }>;
    };

    let archived: ArchivedRealmInfo[] = (data ?? [])
      .filter((entry): entry is { id: string; attributes?: any } =>
        Boolean(entry?.id),
      )
      .map((entry) => ({
        url: ensureTrailingSlash(entry.id),
        name: entry.attributes?.name ?? entry.id,
        iconURL: entry.attributes?.iconURL ?? null,
        backgroundURL: entry.attributes?.backgroundURL ?? null,
        archivedAt: entry.attributes?.archivedAt ?? null,
      }));

    this.archivedRealmsList.splice(
      0,
      this.archivedRealmsList.length,
      ...archived,
    );
    this.archivedRealmsFetched = true;
  }

  // Reads the list of published copies the user may edit, and takes up the
  // session that writes each. A copy that left the list, as an unpublished one
  // does, leaves the app too, its session with it.
  // Best effort: the rest of the app works without the list, so a failure is
  // logged and the list stays as it was.
  async fetchLegacyPublishedRealms(): Promise<void> {
    try {
      await this.login();
      let user = this.signedInUser;
      let response = await this.network.fetch(
        `${this.url.href}_editable-published-realms`,
        {
          method: 'POST',
          headers: {
            Accept: SupportedMimeType.JSONAPI,
            Authorization: `Bearer ${this.token}`,
          },
        },
      );
      if (!response.ok) {
        throw new Error(`${response.status} - ${await response.text()}`);
      }
      let { data } = (await response.json()) as {
        data: { id: string; attributes: { session: string } }[];
      };
      // The answer is for the user who asked. They may have signed out since.
      if (!user || this.signedInUser !== user) {
        return;
      }
      let listed = data.map(({ id }) => ensureTrailingSlash(id));
      let left = this.legacyPublishedRealmList.filter(
        (url) => !listed.includes(url),
      );
      this.legacyPublishedRealmList.splice(
        0,
        this.legacyPublishedRealmList.length,
        ...listed,
      );
      for (let url of listed) {
        this.legacyPublishedRealmsSeen.add(url);
      }
      for (let url of left) {
        this.realm.removeRealm(url);
      }
      for (let { id, attributes } of data) {
        let resource = this.realm.getOrCreateRealmResource(
          ensureTrailingSlash(id),
          attributes.session,
          { exact: true },
        );
        // A session minted before the user could write the copy is refused.
        if (resource.token !== attributes.session) {
          resource.token = attributes.session;
        }
      }
    } catch (error) {
      console.warn(`Failed to fetch legacy published workspaces: ${error}`);
    }
  }

  private get signedInUser(): string | undefined {
    return this.auth.type === 'logged-in' ? this.auth.claims.user : undefined;
  }

  async fetchRealmInfos(realmUrls: string[]): Promise<{
    data: { id: string; type: 'realm-info'; attributes: RealmInfo }[];
    publicReadableRealms: Set<string>;
  }> {
    if (realmUrls.length === 0) {
      return { data: [], publicReadableRealms: new Set() };
    }

    let uniqueRealmUrls = Array.from(new Set(realmUrls));
    let realmServerURLs = this.getRealmServersForRealms(uniqueRealmUrls);
    // TODO remove this assertion after multi-realm server/federated identity is supported
    this.assertOwnRealmServer(realmServerURLs);
    let [realmServerURL] = realmServerURLs;

    await this.login();

    let infoURL = new URL('_federated-info', realmServerURL);

    let response = await this.authedFetch(infoURL.href, {
      method: 'QUERY',
      headers: {
        Accept: SupportedMimeType.RealmInfo,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ realms: uniqueRealmUrls }),
    });

    if (!response.ok) {
      let responseText = await response.text();
      throw new Error(
        `Failed to fetch federated realm info: ${response.status} - ${responseText}`,
      );
    }

    let publicReadableRealms = new Set<string>();
    let publicReadableHeader = response.headers.get(
      'x-boxel-realms-public-readable',
    );
    if (publicReadableHeader) {
      for (let value of publicReadableHeader.split(',')) {
        let trimmed = value.trim();
        if (trimmed) {
          publicReadableRealms.add(ensureTrailingSlash(trimmed));
        }
      }
    }

    let json = (await response.json()) as {
      data: { id: string; type: 'realm-info'; attributes: RealmInfo }[];
    };
    return { data: json.data ?? [], publicReadableRealms };
  }

  // Cards / files / definitions per realm, for the dashboard's favorite
  // desks. Deliberately separate from `fetchRealmInfos`: the counts are an
  // aggregate over every index row in a realm, and only a favorited realm's
  // tile renders them, so callers ask for the handful they need instead of
  // paying it for every realm at boot.
  async fetchRealmIndexCounts(
    realmUrls: string[],
  ): Promise<{ id: string; attributes: RealmIndexCounts }[]> {
    if (realmUrls.length === 0) {
      return [];
    }

    let uniqueRealmUrls = Array.from(new Set(realmUrls));
    let realmServerURLs = this.getRealmServersForRealms(uniqueRealmUrls);
    // TODO remove this assertion after multi-realm server/federated identity is supported
    this.assertOwnRealmServer(realmServerURLs);
    let [realmServerURL] = realmServerURLs;

    await this.login();

    let countsURL = new URL('_federated-index-counts', realmServerURL);
    let response = await this.authedFetch(countsURL.href, {
      method: 'QUERY',
      headers: {
        Accept: SupportedMimeType.JSONAPI,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ realms: uniqueRealmUrls }),
    });

    if (!response.ok) {
      let responseText = await response.text();
      throw new Error(
        `Failed to fetch realm index counts: ${response.status} - ${responseText}`,
      );
    }

    let json = (await response.json()) as {
      data: { id: string; attributes: RealmIndexCounts }[];
    };
    return json.data ?? [];
  }

  async fetchCardTypeSummaries(
    realmUrls: string[],
    options?: {
      searchKey?: string;
      page?: { number: number; size: number };
    },
  ): Promise<{
    data: {
      id: string;
      type: 'card-type-summary';
      attributes: {
        displayName: string;
        total: number;
        iconHTML: string;
        // The federated `_types` response now stamps `kind` on every
        // entry. Keeping it in the declared return type — not just the
        // local `json` cast — means callers see the discriminator and
        // can partition card vs file summaries instead of conflating
        // them. `?` for back-compat with the still-supported legacy
        // response shape (no kind, treated as 'instance').
        kind?: 'instance' | 'file';
      };
      meta?: { realmURL: string };
    }[];
    meta: { page: { total: number } };
  }> {
    if (realmUrls.length === 0) {
      return { data: [], meta: { page: { total: 0 } } };
    }

    let uniqueRealmUrls = Array.from(new Set(realmUrls));
    let realmServerURLs = this.getRealmServersForRealms(uniqueRealmUrls);
    // TODO remove this assertion after multi-realm server/federated identity is supported
    this.assertOwnRealmServer(realmServerURLs);
    let [realmServerURL] = realmServerURLs;

    await this.login();

    let typesURL = new URL('_federated-types', realmServerURL);

    let body: Record<string, unknown> = { realms: uniqueRealmUrls };
    if (options?.searchKey) {
      body.searchKey = options.searchKey;
    }
    if (options?.page) {
      body.page = options.page;
    }

    let response = await this.authedFetch(typesURL.href, {
      method: 'QUERY',
      headers: {
        Accept: SupportedMimeType.CardTypeSummary,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      let responseText = await response.text();
      throw new Error(
        `Failed to fetch federated card type summaries: ${response.status} - ${responseText}`,
      );
    }

    let json = (await response.json()) as {
      data: {
        id: string;
        type: 'card-type-summary';
        attributes: {
          displayName: string;
          total: number;
          iconHTML: string;
          kind?: 'instance' | 'file';
        };
        meta?: { realmURL: string };
      }[];
      meta: { page: { total: number } };
    };
    return { data: json.data ?? [], meta: json.meta ?? { page: { total: 0 } } };
  }

  async handleEvent(event: Partial<IEvent>) {
    let claims = await this.getClaims();
    if (event.room_id !== claims.sessionRoom || !event.content) {
      return;
    }

    let realmServerEvent = JSON.parse(event.content.body) as RealmServerEvent;
    let subscribers = this.eventSubscribers.get(realmServerEvent.eventType);
    // Await the subscribers so callers that `await handleEvent(...)` observe the
    // subscriber work as complete — a `forEach(async ...)` returns before any
    // subscriber settles. Each subscriber is isolated so one that rejects is
    // logged rather than failing its siblings or the event-processing caller,
    // preserving the best-effort dispatch this always had.
    if (subscribers) {
      await Promise.all(
        subscribers.map(async (subscriber) => {
          try {
            await subscriber(realmServerEvent.data);
          } catch (err) {
            console.error(
              `realm-server event subscriber for ${realmServerEvent.eventType} failed`,
              err,
            );
          }
        }),
      );
    }
  }

  subscribeEvent(eventType: string, subscriber: RealmServerEventSubscriber) {
    if (!this.eventSubscribers.has(eventType)) {
      this.eventSubscribers.set(eventType, []);
    }

    this.eventSubscribers.get(eventType)!.push(subscriber);
  }

  get url() {
    if (isTesting()) {
      return new URL(ENV.realmServerURL);
    }

    let url;
    if (hostsOwnAssets) {
      url = new URL(resolvedBaseRealmURL).origin;
    } else {
      // The realm server that serves this page writes its own URL here. The
      // page's origin is not always it: on a site-name host URL the realm is
      // mounted at `/`, so `/_catalog-realms` there names a file in the realm.
      url = new URL(ENV.realmServerURL).origin;
    }

    return new URL(url);
  }

  private async getClaims() {
    if (!this.claims) {
      await this.login();
    }

    if (!this.claims) {
      throw new Error('Failed to get realm server token claims');
    }

    return this.claims;
  }

  private get claims(): RealmServerJWTPayload | undefined {
    if (this.auth.type === 'logged-in') {
      return this.auth.claims;
    }
    return undefined;
  }

  get token(): string | undefined {
    if (this.auth.type === 'logged-in') {
      return this.auth.token;
    }
    return undefined;
  }

  private set token(value: string | undefined) {
    if (value) {
      this.auth = {
        type: 'logged-in',
        token: value,
        claims: claimsFromRawToken(value),
      };
    } else {
      this.auth = { type: 'anonymous' };
    }
    if (!areSharedSessionsHeld()) {
      window.localStorage.setItem(sessionLocalStorageKey, value ?? '');
    }
    this.tokenRefresher.perform();
  }

  // Re-mints the session on the `TokenRefreshSchedule`, which reports a fresh
  // session that arrives too close to expiry to be scheduled from its `exp`.
  private tokenRefresher = restartableTask(async () => {
    if (!this.claims || !this.token) {
      return;
    }

    let { exp } = this.claims;
    let refreshMs = this.refreshSchedule.refreshDelayMs(
      this.token,
      exp,
      (delayMs) =>
        console.error(
          `RealmServerService - the session minted by ${this.url.href} expires at ${new Date(
            exp * 1000,
          ).toISOString()}, too soon to schedule a refresh; minting again in ${
            delayMs / 1000
          }s`,
        ),
    );

    await this.waitForTokenRefresh(refreshMs);
    if (!this.loggingIn) {
      this.loggingIn = this.loginTask.perform();
      await this.loggingIn;
    }
  });

  // How the token refresher waits for its next mint. Tests replace it to run
  // the refresher against a virtual clock. Not `async`, for the reason given on
  // `RealmService.waitForTokenRefresh`.
  waitForTokenRefresh(ms: number): PromiseLike<void> {
    return rawTimeout(ms);
  }

  private refreshSchedule = new TokenRefreshSchedule();
  private loggingIn: Promise<void> | undefined;
  async login(): Promise<void> {
    if (this.auth.type === 'logged-in') {
      return;
    }
    if (!this.loggingIn) {
      this.loggingIn = this.loginTask.perform();
    }
    await this.loggingIn;
  }

  private loginTask = task(async () => {
    // `loggingIn` must be cleared on every exit — including the no-client
    // throw — or each later `login()` call awaits this already-rejected
    // instance instead of performing a fresh attempt, and login stays broken
    // even once the client exists.
    try {
      if (!this.client) {
        throw new Error(`Cannot login to realm server without matrix client`);
      }
      let realmAuthClient = new RealmAuthClient(
        this.url,
        this.client,
        this.network.authedFetch.bind(this.network),
        {
          authWithRealmServer: true,
        },
      );
      let token = await realmAuthClient.getJWT();
      this.refreshSchedule.minted(token);
      this.token = token;
    } catch (e: any) {
      if (!this.client) {
        // Precondition failure rather than an auth failure: the caller ran
        // ahead of `setClient`. Propagate it so the caller hears about it —
        // there is no session to fall back to.
        throw e;
      }
      console.error(
        `RealmServerService - failed to login to realm: ${e.message}`,
        e,
      );
      this.token = undefined;
    } finally {
      this.loggingIn = undefined;
    }
  });

  async authedFetch(url: string, options: RequestInit = {}) {
    const headers = new Headers(options.headers);
    headers.set('Authorization', `Bearer ${await this.getToken()}`);

    let response = await this.network.fetch(url, {
      ...options,
      headers,
    });

    return response;
  }

  maybeAuthedFetch(url: string, options: RequestInit = {}) {
    const headers = new Headers(options.headers);
    if (this.token) {
      headers.set('Authorization', `Bearer ${this.token}`);
    }
    return this.network.fetch(url, {
      ...options,
      headers,
    });
  }

  // A realm-server request that names a set of realms — the federated
  // endpoints, of which `_federated-search` is the high-volume one. It is
  // issued through a middleware stack rather than bare, so a 401 is
  // reauthenticated and replayed once, and the request carries a correlation id
  // joining the client's `server-request` telemetry to the server's
  // `realm:search-timing` and `realm:requests` lines for the same request.
  maybeAuthedFetchForRealms(
    url: string,
    realms: string[],
    options: RequestInit = {},
  ) {
    return this.fetcherForRealms(realms)(url, options);
  }

  // Only the authorization middleware varies per call — it needs this
  // request's realm list to choose its fallback token — so the timing
  // middleware, which is realm-independent, is built once per service rather
  // than once per search.
  //
  // `authErrorEventMiddleware` — which the per-realm `authedFetch` stack
  // carries — is deliberately absent. Its `boxel-auth-error` event is listened
  // for only by the prerender render routes, which race it against the render
  // to fail fast; a federated search answers 401 for the whole request when any
  // one of its realms is unreadable, so routing that through the event would
  // abort a whole render over a single query field the card can render without.
  // `expiredSessionEventMiddleware` reports the one case that is about the
  // render rather than the realms: its session expired or was revoked, so the
  // search is refused, or answered with only the rows open to a caller who
  // isn't signed in, and the card would be stored with rows missing (ADR 051
  // §1.1).
  private fetcherForRealms(realms: string[]): typeof globalThis.fetch {
    return fetcher(
      this.network.fetch,
      [
        // Outermost, so it sees the answer left once reauthentication is done.
        expiredSessionEventMiddleware(() =>
          this.holdsOnlyExpiredSessions(realms),
        ),
        realmServerAuthorizationMiddleware(this, realms),
        // Innermost, so it wraps each real network attempt: an auth-retry is
        // recorded as its own retried-flagged attempt rather than folded into
        // the first attempt's duration.
        this.timingMiddleware(),
      ],
      this.network.virtualNetwork,
    );
  }

  private timingMiddleware(): FetcherMiddlewareHandler {
    return (this.serverRequestTimingMiddleware ??=
      createServerRequestTimingMiddleware(getOwner(this)!));
  }

  private serverRequestTimingMiddleware: FetcherMiddlewareHandler | undefined;

  // A request-forward call carries its own bearer token, so it needs no
  // authorization middleware, only the timing one: the call is recorded as a
  // `server-request` event for `_request-forward`, and its correlation id
  // reaches the realm server's `realm:requests` line and its `billable call`
  // line, which splits the server's time into waiting for the user's cost
  // lock and in-flight slots, the upstream call, and the server's own work.
  private get timedFetch(): typeof globalThis.fetch {
    return fetcher(
      this.network.fetch,
      [this.timingMiddleware()],
      this.network.virtualNetwork,
    );
  }

  // `RealmServerTokenSource`. The realm-server session token is what the
  // federated endpoints validate. The per-realm token is the fallback for a
  // caller holding realm sessions but no realm-server session yet — at app
  // boot, before the matrix client lands — and authenticates because the
  // endpoint reads only the `user` claim, which both token families carry.
  //
  // Both families are checked for expiry, for the reason given on
  // `getRealmTokenForRealms`: an expired token can only be rejected, so
  // sending one spends a round trip to learn what its own `exp` claim already
  // says. The session token can outlive its expiry when `tokenRefresher`'s
  // timer fires late — a slept laptop, a throttled background tab.
  tokenForRealms(realms: string[]): string | undefined {
    let sessionToken = this.token;
    if (sessionToken && !isTokenExpired(sessionToken)) {
      return sessionToken;
    }
    return this.getRealmTokenForRealms(realms);
  }

  // Whether `tokenForRealms` sends nothing because every session it could have
  // sent has expired, rather than because there is none.
  private holdsOnlyExpiredSessions(realms: string[]): boolean {
    if (this.tokenForRealms(realms)) {
      return false;
    }
    let sessionTokens = this.readSessionTokens();
    return (
      Boolean(this.token) ||
      realms.some(
        (realm) => this.sessionTokensFor(sessionTokens, realm).length > 0,
      )
    );
  }

  // `RealmServerTokenSource`. A burst of searches failing against the same
  // rejected session shares one mint rather than each driving its own login.
  //
  // `rejectedToken` is the token the refused request actually carried. It is
  // what separates "this session is stale" from "this request was in flight
  // while someone else replaced the session" — the service's *current* token
  // cannot tell those apart, since a 401 for a token sent seconds ago can
  // arrive after a concurrent mint or the token refresher has already moved on.
  async reauthenticateRealmServer(
    rejectedToken?: string,
  ): Promise<string | undefined> {
    if (this.reauthenticating) {
      return this.reauthenticating;
    }
    // The session has already moved past the one that was refused, so that
    // newer session is what the replay should carry. Minting again would
    // discard a session nothing has rejected.
    if (rejectedToken && this.token && this.token !== rejectedToken) {
      return this.token;
    }
    // No matrix client means no session can be minted, and `login()` throws
    // that precondition rather than returning — so the 401 stands.
    if (!this.hasClient) {
      return undefined;
    }
    this.reauthenticating = (async () => {
      try {
        // Minted through the login task rather than `login()`, which
        // short-circuits on the logged-in state. Clearing the token to defeat
        // that short-circuit is what the obvious version does, and it would
        // publish an anonymous auth state — and an empty persisted session —
        // to every other consumer of this service for the length of the round
        // trip. An in-flight login is joined rather than duplicated.
        if (!this.loggingIn) {
          this.loggingIn = this.loginTask.perform();
        }
        await this.loggingIn;
        return this.token;
      } catch (e: any) {
        console.error(
          `RealmServerService - failed to reauthenticate to realm server: ${e.message}`,
          e,
        );
        return undefined;
      } finally {
        this.reauthenticating = undefined;
      }
    })();
    return this.reauthenticating;
  }

  private reauthenticating: Promise<string | undefined> | undefined;

  // In the tab of a command an OAuth app runs, which holds tab tokens in
  // memory and no realm-server session, the call carries the tab token this
  // realm server minted: the realm server judges it as the app's OAuth
  // grant, and admits it only where that grant may spend AI credits. Such a
  // tab never sends anything else, so it can't fall back to a session it
  // might find in storage, and it never hands one server's tab token to
  // another. Undefined in every other tab.
  private oauthTabTokenForThisServer(): string | undefined {
    let tokens = heldOAuthTabTokens();
    if (!tokens) {
      return undefined;
    }
    let forThisServer = Object.values(tokens).find(
      (token) => tabTokenRealmServerURL(token) === this.url.href,
    );
    if (!forThisServer) {
      throw new Error(
        `This tab holds no tab token for ${this.url.href}, so it can't call it.`,
      );
    }
    return forThisServer;
  }

  // The forwarded fields are `RequestForwardBody` in
  // realm-server/handlers/handle-request-forward. `timeoutMs` is not one of
  // them — it is the caller's budget for the call, spent here rather than
  // sent.
  //
  // Abandoning the wait is not enough to honour a budget: the realm server
  // holds a per-user lock across replicas for the whole life of the upstream
  // call, so a model call nobody is reading any more still delays that user's
  // next one. Aborting the request is what releases it, hence a real signal on
  // the fetch rather than a race against a timer. Omitting `timeoutMs` sends
  // no deadline and waits indefinitely. A caller's `signal` aborts the request
  // too, including the read of the response body.
  async requestForward(args: {
    url: string;
    method: string;
    requestBody: string;
    headers?: Record<string, string>;
    multipart?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }) {
    let bearer = this.oauthTabTokenForThisServer();
    if (!bearer) {
      await this.login();
      bearer = this.token;
    }

    let { timeoutMs, signal: callerSignal, ...forwardedRequest } = args;
    let deadline: AbortController | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs != null && timeoutMs > 0) {
      deadline = new AbortController();
      deadlineTimer = setTimeout(() => deadline!.abort(), timeoutMs);
    }
    let signal =
      deadline && callerSignal
        ? AbortSignal.any([deadline.signal, callerSignal])
        : (deadline?.signal ?? callerSignal);

    let responded = false;
    try {
      const response = await this.timedFetch(
        `${this.url.href}_request-forward`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bearer}`,
          },
          body: JSON.stringify(forwardedRequest),
          signal,
        },
      );
      // The budget covers time-to-response, so it stops the moment a response
      // is in hand — here rather than on the way out, because the error path
      // below reads the body while the timer would still be armed. A firing
      // during that read aborts a body the server did answer with.
      responded = true;
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(
          `Request forward failed: ${response.status} - ${errorText}`,
        );
      }

      return response;
    } catch (e) {
      // The abort surfaces as a generic `AbortError` from whichever layer
      // noticed it first; the controller is the only thing that knows the
      // deadline was the reason, so name it here.
      // Only a deadline that fired before any response is a timeout. Once the
      // server has answered, a later failure is that failure — reporting it as
      // a timeout would discard the status and body that did arrive.
      if (!responded && deadline?.signal.aborted) {
        throw new Error(`Request forward timed out after ${timeoutMs}ms`, {
          cause: e,
        });
      }
      throw e;
    } finally {
      // Already cleared on the responded path; this covers a fetch that threw.
      clearTimeout(deadlineTimer);
    }
  }

  async registerBot(username: string) {
    await this.login();

    let response = await this.network.fetch(
      `${this.url.href}_bot-registration`,
      {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          'Content-Type': 'application/vnd.api+json',
          Authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify({
          data: {
            type: 'bot-registration',
            attributes: {
              username,
            },
          },
        }),
      },
    );

    if (!response.ok) {
      let err = `Could not register bot: ${response.status} - ${await response.text()}`;
      console.error(err);
      throw new Error(err);
    }

    let body = (await response.json()) as {
      data: {
        id: string;
        attributes: {
          username: string;
          createdAt: string;
        };
      };
    };

    return {
      botRegistrationId: body.data.id,
    };
  }

  async unregisterBot(botRegistrationId: string) {
    await this.login();

    if (!botRegistrationId) {
      throw new Error('botRegistrationId is required');
    }

    let response = await this.network.fetch(
      `${this.url.href}_bot-registration`,
      {
        method: 'DELETE',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          'Content-Type': 'application/vnd.api+json',
          Authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify({
          data: {
            type: 'bot-registration',
            id: botRegistrationId,
          },
        }),
      },
    );

    if (!response.ok) {
      let err = `Could not unregister bot: ${response.status} - ${await response.text()}`;
      console.error(err);
      throw new Error(err);
    }

    return;
  }

  async getBotRegistrations() {
    await this.login();

    let response = await this.network.fetch(
      `${this.url.href}_bot-registrations`,
      {
        method: 'GET',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          Authorization: `Bearer ${this.token}`,
        },
      },
    );

    if (!response.ok) {
      let err = `Could not fetch bot registrations: ${response.status} - ${await response.text()}`;
      console.error(err);
      throw new Error(err);
    }

    let body = (await response.json()) as {
      data: Array<{
        id: string;
        attributes: {
          username: string;
          createdAt: string;
        };
      }>;
    };

    let registrations = body.data.map((entry) => ({
      botRegistrationId: entry.id,
      username: entry.attributes.username,
      createdAt: entry.attributes.createdAt,
    }));

    return registrations;
  }

  // Adapts this service's realm-server auth/config into the portable
  // `RealmClient` the shared realm operations consume. Operations issued here
  // only hit realm-server endpoints, so a single `authedFetch` carrying the
  // realm-server token suffices.
  private get realmClient(): RealmClient {
    return {
      realmServerURL: ensureTrailingSlash(this.url.href),
      config: {
        spaceDomain: ENV.publishedRealmBoxelSpaceDomain,
        siteDomain: ENV.publishedRealmBoxelSiteDomain,
      },
      authedFetch: (url, init) => this.authedFetch(url, init),
    };
  }

  // Refused with `PublishedCopyEditedError` when the published copy was edited
  // after its last publish, unless `overwriteEdits` is set.
  async publishRealm(
    sourceRealmURL: string,
    publishedRealmURL: string,
    { overwriteEdits = false }: { overwriteEdits?: boolean } = {},
  ) {
    await this.login();
    let published = await publishRealmOperation(this.realmClient, {
      sourceRealmURL,
      publishedRealmURL,
      refuseIfEdited: !overwriteEdits,
    });
    await this.fetchLegacyPublishedRealms();
    return published;
  }

  async unpublishRealm(publishedRealmURL: string) {
    await this.login();
    let unpublished = await unpublishRealmOperation(this.realmClient, {
      publishedRealmURL,
    });
    await this.fetchLegacyPublishedRealms();
    return unpublished;
  }

  // Polls <publishedRealmURL>_readiness-check until the published realm is
  // indexed and viewable. `_publish-realm` returns 202 before indexing
  // finishes, so callers that need the realm ready wait here — the Publish UI
  // keeps its "Publishing…" state until this resolves.
  async waitForRealmReady(
    publishedRealmURL: string,
    opts?: {
      timeoutMs?: number;
      pollIntervalMs?: number;
      onProgress?: (progress: PublishProgress) => void;
    },
  ) {
    await this.login();
    return waitForReadyOperation(this.realmClient, {
      publishedRealmURL,
      timeoutMs: opts?.timeoutMs,
      pollIntervalMs: opts?.pollIntervalMs,
      onProgress: opts?.onProgress,
      // A published realm's rendered HTML is its deliverable, so hold the
      // Publish UI's "Publishing…" state until the HTML is live, not just the
      // index.
      awaitPrerenderHtml: true,
    });
  }

  async checkDomainAvailability(
    subdomain: string,
  ): Promise<SubdomainAvailabilityResult> {
    await this.login();

    let url = new URL(`${this.url.href}_check-boxel-domain-availability`);
    url.searchParams.set('subdomain', subdomain);

    let response = await this.realmServer.authedFetch(url.href, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      let errorText = await response.text();
      throw new Error(
        `Check site name availability failed: ${response.status} - ${errorText}`,
      );
    }

    return (await response.json()) as SubdomainAvailabilityResult;
  }

  // The realm's host URLs, and the Boxel Space URL it can be mounted at,
  // which is in the realm owner's Space, not the signed-in user's.
  async listHostURLs(realmURL: string): Promise<HostURLList> {
    return this.hostURLOperation(listHostURLsOperation, { realmURL });
  }

  async mountHostURL(realmURL: string, hostURL: string): Promise<HostURL> {
    return this.hostURLOperation(mountHostURLOperation, {
      realmURL,
      url: hostURL,
    });
  }

  async takeOverLegacyAddress(
    realmURL: string,
    publishedRealmURL: string,
  ): Promise<{ hostURL: HostURL; keptBy?: string }> {
    let takenOver = await this.hostURLOperation(
      takeOverLegacyAddressOperation,
      {
        realmURL,
        publishedRealmURL,
      },
    );
    await this.fetchLegacyPublishedRealms();
    return takenOver;
  }

  async setCanonicalHostURL(id: string): Promise<HostURL> {
    return this.hostURLOperation(setCanonicalHostURLOperation, { id });
  }

  async unmountHostURL(id: string): Promise<void> {
    await this.hostURLOperation(unmountHostURLOperation, { id });
  }

  async checkHomePage(realmURL: string): Promise<HostURLHomePage> {
    return this.hostURLOperation(checkHostURLHomePageOperation, { realmURL });
  }

  async visitorAccess(realmURL: string): Promise<VisitorAccessReport> {
    return this.hostURLOperation(visitorAccessOperation, { realmURL });
  }

  // Runs a shared host URL operation with the realm-server token. A refusal
  // throws a `HostURLRequestError` with the server's reason.
  private async hostURLOperation<In, Out>(
    operation: RealmOperation<In, Out>,
    input: In,
  ): Promise<Out> {
    await this.login();
    try {
      return await operation(this.realmClient, input);
    } catch (error) {
      if (error instanceof RealmOperationError && error.status !== undefined) {
        throw new HostURLRequestError(error.status, error.message);
      }
      throw error;
    }
  }

  async fetchBoxelClaimedDomain(
    sourceRealmURL: string,
  ): Promise<ClaimedDomain | null> {
    await this.login();

    let url = new URL(`${this.url.href}_boxel-claimed-domains`);
    url.searchParams.set('source_realm_url', sourceRealmURL);

    let response = await this.authedFetch(url.href, {
      method: 'GET',
      headers: {
        Accept: SupportedMimeType.JSONAPI,
      },
    });

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      let errorText = await response.text();
      throw new Error(
        `Fetch claimed domain failed: ${response.status} - ${errorText}`,
      );
    }

    let {
      data: { id, attributes },
    } = (await response.json()) as {
      data: {
        id: string;
        attributes: {
          hostname: string;
          subdomain: string;
          sourceRealmURL: string;
        };
      };
    };

    return {
      id,
      hostname: attributes.hostname,
      subdomain: attributes.subdomain,
      sourceRealmURL: attributes.sourceRealmURL,
    };
  }

  // Asks the server for this realm's unlisted-link path segment, allocating a
  // fresh server-generated one when none exists (or when `regenerate` is set).
  // The slug is always determined by the server so it can't be hand-picked.
  async allocateUnlistedPath(
    sourceRealmURL: string,
    options: { regenerate?: boolean } = {},
  ): Promise<{ sourceRealmURL: string; slug: string }> {
    await this.login();

    let response = await this.authedFetch(
      `${this.url.href}_unlisted-realm-path`,
      {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sourceRealmURL,
          regenerate: options.regenerate ?? false,
        }),
      },
    );

    if (!response.ok) {
      let errorText = await response.text();
      throw new Error(
        `Allocate unlisted link failed: ${response.status} - ${errorText}`,
      );
    }

    let {
      data: { attributes },
    } = (await response.json()) as {
      data: { attributes: { sourceRealmURL: string; slug: string } };
    };
    return { sourceRealmURL: attributes.sourceRealmURL, slug: attributes.slug };
  }

  async deleteBoxelClaimedDomain(claimedDomainId: string): Promise<void> {
    await this.login();

    let response = await this.authedFetch(
      `${this.url.href}_boxel-claimed-domains/${claimedDomainId}`,
      {
        method: 'DELETE',
      },
    );

    if (response.status === 204) {
      return;
    }

    if (!response.ok) {
      let errorText = await response.text();
      throw new Error(
        `Delete claimed domain failed: ${response.status} - ${errorText}`,
      );
    }
  }

  async claimBoxelDomain(sourceRealmURL: string, hostname: string) {
    const requestBody = {
      data: {
        type: 'claimed-domain',
        attributes: {
          source_realm_url: sourceRealmURL,
          hostname,
        },
      },
    };

    const response = await this.realmServer.authedFetch(
      `${this.url.href}_boxel-claimed-domains`,
      {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      },
    );

    if (!response.ok) {
      throw new HostURLRequestError(
        response.status,
        refusalReason(await response.text()),
      );
    }

    return response.json();
  }

  private async getToken() {
    if (!this.token) {
      await this.login();
    }

    if (!this.token) {
      throw new Error('Failed to get realm server token');
    }

    return this.token;
  }

  // Every token filed for a realm, in the order its spellings are tried. A
  // token is filed under the realm resource's own url, which is whatever
  // spelling created the resource: a registered prefix, the URL it is served
  // from, or its alias (`equivalentURLForms` yields all three). A realm
  // reached under two spellings across visits can hold a token under each,
  // and a refresh rewrites only one of them, so one may be stale.
  private sessionTokensFor(
    sessionTokens: Record<string, string>,
    realm: string,
  ): string[] {
    let { virtualNetwork } = this.network;
    let normalized = ensureTrailingSlash(realm);
    let spellings = new Set([
      normalized,
      realm,
      ...virtualNetwork.equivalentURLForms(
        resolvedRealmURLHref(virtualNetwork, normalized),
      ),
    ]);
    return [
      ...new Set(
        [...spellings]
          .map((spelling) => sessionTokens[spelling])
          .filter((token): token is string => Boolean(token)),
      ),
    ];
  }

  private getRealmTokenForRealms(realms: string[]): string | undefined {
    let sessionTokens = this.readSessionTokens();
    for (let realmURL of realms) {
      // An expired token buys nothing: the server rejects it, so sending it
      // spends a round trip to learn what its own `exp` claim already says.
      // Skipping it lets a publicly-readable realm answer the unauthenticated
      // request, and leaves the 401 path to mint a realm-server session. A
      // stale token under one spelling does not hide a live one under another.
      let token = this.sessionTokensFor(sessionTokens, realmURL).find(
        (candidate) => !isTokenExpired(candidate),
      );
      if (token) {
        return token;
      }
    }
    return undefined;
  }
}

const sessionLocalStorageKey = RealmServerSessionLocalStorageKey;
// How long signing the secure window out may take before it is abandoned.
const secureWindowSignOutTimeoutMs = 10_000;

function claimsFromRawToken(rawToken: string): RealmServerJWTPayload {
  let [_header, payload] = rawToken.split('.');
  return JSON.parse(atob(payload)) as RealmServerJWTPayload;
}

// `exp` is unix seconds. A token whose claims will not parse — or whose `exp`
// is absent, or is not a finite number — is treated as expired, since nothing
// usable can be said about it. Comparing a non-finite `exp` would answer
// "not expired" and send the token anyway, which is the opposite of what an
// unreadable claim should buy.
function isTokenExpired(rawToken: string): boolean {
  let exp = realmClaimsFromRawToken(rawToken)?.exp;
  return !Number.isFinite(exp) || (exp as number) * 1000 <= Date.now();
}

// The `realmServerURL` claim of a tab token, read without verifying it: it
// only chooses which server a token is sent to. A JWT's payload is base64url,
// which `atob` doesn't read as it stands.
function tabTokenRealmServerURL(token: string): string | undefined {
  try {
    let payload = token.split('.')[1] ?? '';
    let claims = JSON.parse(
      atob(payload.replace(/-/g, '+').replace(/_/g, '/')),
    ) as { realmServerURL?: unknown };
    return typeof claims.realmServerURL === 'string'
      ? claims.realmServerURL
      : undefined;
  } catch {
    return undefined;
  }
}

export function realmClaimsFromRawToken(
  rawToken: string,
): JWTPayload | undefined {
  try {
    let [_header, payload] = rawToken.split('.');
    return JSON.parse(atob(payload)) as JWTPayload;
  } catch {
    return undefined;
  }
}

declare module '@ember/service' {
  interface Registry {
    'realm-server': RealmServerService;
  }
}
