import {
  associateDestroyableChild,
  registerDestructor,
} from '@ember/destroyable';
import type Owner from '@ember/owner';
import { setOwner, getOwner } from '@ember/owner';
import Service, { service } from '@ember/service';
import { buildWaiter, waitForPromise } from '@ember/test-waiters';

import { isTesting } from '@embroider/macros';

import { tracked, cached } from '@glimmer/tracking';

import {
  didCancel,
  dropTask,
  task,
  restartableTask,
  rawTimeout,
} from 'ember-concurrency';
import window from 'ember-window-mock';

import {
  TrackedSet,
  TrackedObject,
  TrackedArray,
  TrackedMap,
} from 'tracked-built-ins';

import type {
  Permissions,
  JWTPayload,
  PublishProgress,
  RealmClient,
  RealmIdentifier,
  RealmPermissions,
  RealmResourceIdentifier,
  RefusedRequest,
} from '@cardstack/runtime-common';
import {
  Deferred,
  ensureTrailingSlash,
  fetchPublishabilityReport,
  fetchSettledPublishabilityReport,
  logger,
  nowDate,
  ReadinessTimeoutError,
  ri,
  rri,
  SupportedMimeType,
  type RealmIndexCounts,
  type RealmInfo,
  type VisitRealmInfo,
  RealmPaths,
} from '@cardstack/runtime-common';
import {
  clearInMemorySessions,
  inMemorySessions,
} from '@cardstack/runtime-common/in-memory-sessions';
import { getMatrixUsername } from '@cardstack/runtime-common/matrix-client';

import ENV from '@cardstack/host/config/environment';
import { currentRenderScope } from '@cardstack/host/lib/gc-card-store';
import { realmURLDisplayText } from '@cardstack/host/lib/realm-utils';
import {
  minTokenRefreshIntervalSec,
  TokenRefreshSchedule,
} from '@cardstack/host/lib/token-refresh-schedule';

import { assertNever } from '@cardstack/host/utils/assert-never';

import {
  syncTokenToServiceWorker,
  syncAllTokensToServiceWorker,
  clearServiceWorkerTokens,
} from '../utils/auth-service-worker-registration';
import { SessionLocalStorageKey } from '../utils/local-storage-keys';
import {
  readRealmSessions,
  readRealmSessionsString,
  writeRealmSessions,
} from '../utils/realm-sessions';

import { realmClaimsFromRawToken } from './realm-server';

import type BoxelConnectService from './boxel-connect';
import type HostURLService from './host-url-service';
import type MatrixService from './matrix-service';
import type MessageService from './message-service';
import type NetworkService from './network';
import type RealmServerService from './realm-server';
import type SessionService from './session';
import type {
  IndexRealmEventContent,
  RealmEventContent,
} from '@cardstack/base/matrix-event';

const log = logger('service:realm');

// Reports "pending" while a realm has incremental indexing in flight (between
// the incremental-index-initiation Matrix event and the matching incremental/
// full completion event). Lets `await settled()` automatically wait for
// indexing to finish in tests, which is the primary leverage point for
// fixing the test surface that pre-CS-11003 relied on the synchronous-
// indexing semantic of the +source POST.
const indexingWaiter = buildWaiter('realm:incremental-indexing');
// Held while a realm session login is in flight so `await settled()` (and other
// Ember test helpers) wait for the realm JWT to be minted before proceeding.
// `realm.canWrite` reads the session claims; without this gate a card editor can
// render during the anonymous→logged-in window with its fields disabled, so a
// `fillIn` throws even though nothing is otherwise "pending". No-op outside tests.
const sessionWaiter = buildWaiter('realm:session-login');

// The name returned by `RealmService#info()` when the corresponding realm
// resource hasn't yet resolved its `_info` document. Exported so consumers
// (e.g. SearchResultSection's render-race diagnostic) can detect the
// placeholder without duplicating the literal string.
export const UNKNOWN_REALM_NAME = 'Unknown Workspace';

// How long a realm's refused requests keep their 401, rather than signing in
// again, after signing in to it failed to help: the same shortest wait the
// session refresher keeps between two mints of a session.
export const signInCooldownSec = minTokenRefreshIntervalSec;

// A realm's sign-in while it is in progress. Once it has minted, `minted` is
// true and `session` is what it minted (undefined when it minted none), while
// it subscribes to the realm.
interface Reauthentication {
  done: Promise<string | undefined>;
  minted: boolean;
  session: string | undefined;
}

// A realm's last sign-in: when it finished, the session it minted (undefined
// when it minted none), and whether it was the one more sign-in a session the
// realm refused right after it was minted gets.
interface LastSignIn {
  finishedAt: number;
  session: string | undefined;
  retry: boolean;
}

// How long `loadIndexCounts` waits before re-waking consumers to retry realms
// left stale by a failed/omitted fetch. Long enough that a persistently failing
// realm polls slowly rather than hot-looping; short enough that a transient blip
// recovers without a reload.
const INDEX_COUNTS_RETRY_MS = 5000;

// The publish was accepted and its HTML is still rendering when the readiness
// wait ran out of time, so the site goes live without another publish.
export class PublishPendingError extends Error {
  constructor(options: { cause: unknown }) {
    super(
      'Published, but the site is taking longer than usual to finish rendering. It goes live when rendering finishes.',
      options,
    );
    this.name = 'PublishPendingError';
  }
}

export type EnhancedRealmInfo = RealmInfo & {
  isIndexing: boolean;
  isPublic: boolean;
};

export interface PrivateDependencyReference {
  dependency: string;
  realmURL: string;
  via?: string[];
}

export type PublishabilityWarningType =
  | 'has-private-dependencies'
  | 'has-error-card-documents'
  | 'index-pending';

export type PublishabilityViolation =
  | PrivateDependencyViolation
  | ErrorDocumentViolation;

export interface BasePublishabilityViolation {
  resource: string;
}

export interface PrivateDependencyViolation extends BasePublishabilityViolation {
  kind: 'private-dependency';
  externalDependencies: PrivateDependencyReference[];
}

export interface ErrorDocumentViolation extends BasePublishabilityViolation {
  kind: 'error-document';
  errorDocUrl?: string;
}

export interface RealmPrivateDependencyReport {
  publishable: boolean;
  realmURL: string;
  violations: PublishabilityViolation[];
  warningTypes?: PublishabilityWarningType[];
}

type AuthStatus =
  | { type: 'logged-in'; token: string; claims: JWTPayload }
  | { type: 'anonymous' };

class RealmResource {
  @service declare private matrixService: MatrixService;
  @service declare private network: NetworkService;
  @service declare private messageService: MessageService;
  @service declare private realmServer: RealmServerService;

  @tracked info: EnhancedRealmInfo | undefined;
  @tracked private realmPermissions: RealmPermissions | null | undefined;

  // When realm-side indexing is in flight (incremental-index-initiation
  // received but matching incremental/full event hasn't arrived yet),
  // hold a test-waiter token so `await settled()` and other Ember test
  // helpers wait for the index event before proceeding. This is the
  // primary semaphore for tests that, before CS-11003, relied on the
  // synchronous-indexing semantic of the +source POST and now would
  // race against the deferred indexing chain. No-op outside tests.
  private indexingWaiterToken: unknown | null = null;

  @tracked
  private auth: AuthStatus = { type: 'anonymous' };
  private subscription: { unsubscribe: () => void } | undefined;

  @tracked private _isPublishing = false;
  private _publishingRealms = new TrackedArray<string>();
  // Latest progress reading per in-flight publish target, keyed by the URL the
  // caller asked to publish to (the same key `_publishingRealms` holds) so the
  // UI listing those targets can look a reading up directly. Cleared with the
  // target when its publish settles.
  private _publishProgress = new TrackedMap<string, PublishProgress>();
  private _unPublishingRealms = new TrackedArray<string>();

  // Hassan: in general i'm questioning the usefulness of using Tasks in this
  // class. We seem to be following the pattern of await-ing all the tasks on
  // the outside of the Task.perform(). When we do this it actually casts the
  // Task.perform() into a normal non-cancellable promise. Probably we can get
  // rid of all these tasks and just use normal promises as I don't think the
  // tasks are buying us anything.

  constructor(
    private realmURL: string,
    token: string | undefined,
    private realmService: RealmService,
  ) {
    this.token = token;
    registerDestructor(this, () => {
      if (this.subscription) {
        this.subscription.unsubscribe();
      }
      // Release any held test-waiter token so we don't leak pending state
      // across tests when the resource is torn down with indexing in flight.
      if (this.indexingWaiterToken) {
        indexingWaiter.endAsync(this.indexingWaiterToken);
        this.indexingWaiterToken = null;
      }
    });
  }

  get isLoggedIn() {
    return this.auth.type === 'logged-in';
  }

  get url(): string {
    return this.realmURL;
  }

  get token(): string | undefined {
    if (this.auth.type === 'logged-in') {
      return this.auth.token;
    }
    return undefined;
  }

  set token(value: string | undefined) {
    if (value) {
      this.auth = {
        type: 'logged-in',
        token: value,
        claims: claimsFromRawToken(value),
      };
    } else {
      this.auth = { type: 'anonymous' };
    }
    SessionStorage.persist(this.realmURL, value);
    this.tokenRefresher.perform();
  }

  get isPublic() {
    return this.info?.isPublic;
  }

  get claims(): JWTPayload | undefined {
    if (this.auth.type === 'logged-in') {
      return this.auth.claims;
    }
    return undefined;
  }

  // Adapts this resource's Ember-side auth/config into the portable
  // `RealmClient` the shared realm operations consume. The only operation that
  // uses this client (`fetchPublishabilityReport`) hits the per-realm
  // `_publishability` endpoint, so `authedFetch` always goes through the
  // network's per-realm token middleware. (Realm-server endpoints — published
  // realms live under the same origin, so a URL prefix can't distinguish them —
  // are wrapped via `RealmServerService` instead.)
  private get realmClient(): RealmClient {
    let userId = this.claims?.user;
    return {
      realmServerURL: ensureTrailingSlash(this.realmServer.url.href),
      config: {
        spaceDomain: ENV.publishedRealmBoxelSpaceDomain,
        siteDomain: ENV.publishedRealmBoxelSiteDomain,
      },
      matrixUsername: userId ? getMatrixUsername(userId) : undefined,
      authedFetch: (url, init) => this.network.authedFetch(url, init),
    };
  }

  get canRead() {
    return !!this.isPublic || !!this.claims?.permissions?.includes('read');
  }

  get canWrite() {
    return !!this.claims?.permissions?.includes('write');
  }

  // Whether the user administers the realm: they hold direct write on it
  // (ADR 024 §1.3). The server checks the user's own permission row, which the
  // claims don't separate from a public `write`, so this is the closest the
  // host can tell.
  get canAdminister() {
    return this.canWrite;
  }

  private loggingIn: Promise<void> | undefined;
  private refreshSchedule = new TokenRefreshSchedule();

  async login(): Promise<void> {
    if (this.auth.type !== 'logged-in') {
      await this.mintSession();
    }
    await this.subscribe();
  }

  // Mints a session for this realm, joining a mint already under way. The only
  // request it sends the realm is the session request, which the
  // authorization middleware never re-authenticates, so a re-authentication
  // waiting on this can't be joined by a request it sent itself.
  async mintSession(): Promise<void> {
    if (!this.loggingIn) {
      this.loggingIn = this.loginTask.perform();
    }
    await this.loggingIn;
  }

  async subscribe() {
    if (this.subscription) {
      return;
    }

    // Avoid deadlocks during reauthentication triggered by a 401 when fetching realm info.
    // If the info is already being fetched, we don't need to call fetchInfo again,
    // since the purpose of await this.fetchInfo() here is only to ensure that the realm has the info loaded.
    if (!this.fetchingInfo) {
      await this.fetchInfo();
    }

    this.subscription = {
      unsubscribe: this.messageService.subscribe(
        this.realmURL,
        (event: RealmEventContent) => {
          if (event.eventName === 'host_urls') {
            // The realm's host URLs changed. The app reads them again from
            // the realm's info (ADR 033 §1.9).
            this.realmService.reloadHostURLs(this.realmURL);
            return;
          }
          if (!this.info) {
            console.warn(
              `No realm info exists for ${this.realmURL} when trying to set indexing status`,
            );
            return;
          }
          if (event.eventName !== 'index') {
            return;
          }
          let data = event as IndexRealmEventContent;
          switch (data.indexType) {
            case 'incremental-index-initiation':
              this.info.isIndexing = true;
              if (!this.indexingWaiterToken) {
                this.indexingWaiterToken = indexingWaiter.beginAsync(
                  undefined,
                  this.realmURL,
                );
              }
              break;
            case 'full':
            case 'incremental':
              this.info.isIndexing = false;
              if (this.indexingWaiterToken) {
                indexingWaiter.endAsync(this.indexingWaiterToken);
                this.indexingWaiterToken = null;
              }
              // Renaming a realm edits its RealmConfig card (realm.json),
              // which surfaces as an incremental re-index that invalidates the
              // config card. Refresh realm info then, so the dashboard's
              // workspace name and index card title update without a reload. Other
              // re-indexes (full, or incremental of unrelated cards) are
              // deliberately left alone — refetching on those would, among
              // other things, clobber client-managed publish state. Instance
              // invalidations carry the card id without `.json`, so the
              // RealmConfig card at `<realm>/realm.json` appears as
              // `<realm>/realm`. A realm-wide incremental names nothing, so
              // the config card may be among what it moved.
              if (
                data.indexType === 'incremental' &&
                ('realmWide' in data ||
                  data.invalidations.includes(`${this.realmURL}realm`))
              ) {
                this.refreshInfo();
              }
              // A write to a source realm advances its `updated_at` server-side
              // (see Realm#touchSourceRealmUpdatedAt), so reflect that in the
              // chooser footer immediately rather than waiting for a reload.
              // Optimistic and client-clock based — no round-trip, so it can't
              // fail, log, or fire a stray request mid-test; the next federated
              // info load reconciles it with the authoritative value. Scoped to
              // incremental indexes: full re-indexes are rebuilds, not user
              // writes, and only source realms actually move (a non-source realm
              // would self-correct on that next load).
              if (data.indexType === 'incremental' && this.info) {
                this.info.updatedAt = nowDate().toISOString();
              }
              // Tile counts derive from the index, so any completed index makes
              // them stale — no need to narrow to the config card as above, and
              // no publish state to clobber. Marked rather than refetched here:
              // the realm server has already dropped its own memo, and whoever
              // is displaying the counts re-requests them on its next render
              // (see `loadIndexCounts`). A realm nobody is looking at costs
              // nothing.
              this.realmService.markIndexCountsStale(this.realmURL);
              break;
            default:
              throw assertNever(data);
          }
        },
      ),
    };
  }

  private loginTask = task(async () => {
    let sessionWaiterToken = sessionWaiter.beginAsync();
    try {
      let token = await this.matrixService.createRealmSession(
        new URL(this.realmURL),
      );
      // Once a workspace has taken over the address of its published copy, a
      // sign-in there answers with a session for that workspace. The app still
      // shows the copy's cards, so it takes no session that would save them
      // into the workspace.
      if (
        this.realmServer.wasLegacyPublishedRealm(this.realmURL) &&
        claimsFromRawToken(token).realm !== this.realmURL
      ) {
        throw new Error(
          `${this.realmURL} was replaced by the workspace it was published from. Reload the page.`,
        );
      }
      this.refreshSchedule.minted(token);
      this.token = token;
    } catch (e: any) {
      console.error(`RealmService - Failed to login to realm: ${e.message}`, e);
      this.token = undefined;
      const event = new CustomEvent('boxel-auth-error', { detail: e });
      globalThis.dispatchEvent(event);
    } finally {
      this.loggingIn = undefined;
      sessionWaiter.endAsync(sessionWaiterToken);
    }
  });

  // Unlike `clearRealmSession`, which re-authentication also calls, signing
  // out starts the next account without this one's refresh backoff.
  logout(): void {
    this.clearRealmSession();
    this.refreshSchedule.reset();
    window.localStorage.removeItem(SessionLocalStorageKey);
    syncTokenToServiceWorker(this.realmURL, undefined);
  }

  clearRealmSession(): void {
    this.auth = { type: 'anonymous' };
    SessionStorage.remove(this.realmURL);
    syncTokenToServiceWorker(this.realmURL, undefined);
    this.loginTask.cancelAll();
    this.tokenRefresher.cancelAll();
    this.loggingIn = undefined;
    this.fetchInfoTask.cancelAll();
    this.fetchingInfo = undefined;
    this.fetchRealmPermissionsTask.cancelAll();
  }

  private fetchingInfo: Promise<void> | undefined;

  async fetchInfo(): Promise<void> {
    if (!this.fetchingInfo) {
      // share the work if there are multiple requests to get the info for a realm
      this.fetchingInfo = this.fetchInfoTask.perform();
    }
    try {
      await this.fetchingInfo;
    } catch (error) {
      // Realm info loading is best-effort during teardown. When the app/test is
      // already being destroyed, callers cannot do anything useful with a
      // cancellation, and surfacing it as a global failure makes normal
      // component unmounts look like test regressions.
      if (!didCancel(error)) {
        throw error;
      }
    }
  }

  private fetchInfoTask = dropTask(async () => {
    try {
      if (this.info) {
        return;
      }
      await this.realmService.waitForBulkInfoIfNeeded();
      if (this.info) {
        return;
      }
      // A realm that wasn't part of the boot-time batch (e.g. a workspace
      // created mid-session) still needs its lifecycle timestamps: the
      // dashboard's menu footer and its catalog order read them, and
      // only the federated `/_info` batch carries them — the per-realm
      // `/_info` fallback below is the lean variant without timestamps. Ask
      // the batch for just this realm first; it populates `this.info` via
      // `applyRealmInfo` when the realm is on our own realm server, and no-ops
      // (falling through here) for a federated realm, or before the matrix
      // client exists — `prefetchRealmInfos` gates on that itself, since the
      // batch needs a realm-server session.
      await this.realmService.prefetchRealmInfos([this.realmURL]);
      if (this.info) {
        return;
      }
      let { info, isPublic } = await this.fetchInfoFromServer();
      if (this.info) {
        return;
      }
      this.info = new TrackedObject({ ...info, isIndexing: false, isPublic });
    } finally {
      this.fetchingInfo = undefined;
    }
  });

  // Fetches the realm's current `_info` from the realm server. Used both for
  // the initial load (fetchInfoTask) and to refresh an already-loaded info
  // when the realm re-indexes (refreshInfo), e.g. after the realm is renamed.
  private async fetchInfoFromServer(): Promise<{
    info: RealmInfo;
    isPublic: boolean;
  }> {
    let headers: Record<string, string> = {
      Accept: SupportedMimeType.RealmInfo,
      ...(this.auth.type === 'logged-in'
        ? { Authorization: `Bearer ${this.token}` }
        : {}),
    };
    let response: Response;
    try {
      response = await this.network.authedFetch(`${this.realmURL}_info`, {
        method: 'QUERY',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ realms: [this.realmURL] }),
      });
    } catch (error) {
      if (isTesting()) {
        console.warn(
          `[realm-service] realm info fetch failed ${JSON.stringify({
            realmURL: this.realmURL,
            error: String(error),
          })}`,
        );
      }
      throw error;
    }
    if (response.status !== 200) {
      let responseText = await response.text();
      if (isTesting()) {
        console.warn(
          `[realm-service] realm info fetch bad status ${JSON.stringify({
            realmURL: this.realmURL,
            status: response.status,
            responseText,
          })}`,
        );
      }
      throw new Error(realmInfoFetchFailure(this.realmURL, response.status));
    }
    let json = await waitForPromise(response.json());
    let realmData = Array.isArray(json.data) ? json.data[0] : json.data;
    let info: RealmInfo = {
      url: realmData.id,
      ...realmData.attributes,
    };
    let isPublic = Boolean(
      response.headers.get('x-boxel-realm-public-readable') ||
      response.headers.get('x-boxel-realms-public-readable'),
    );
    return { info, isPublic };
  }

  // Re-fetches realm info after a re-index and mutates the existing tracked
  // `info` object in place so consumers (the dashboard's workspace name, index
  // card title) reactively pick up changes such as a renamed realm.
  private refreshInfo() {
    return this.refreshInfoTask.perform();
  }

  private refreshInfoTask = restartableTask(async () => {
    if (!this.info) {
      // Nothing loaded yet; the initial fetchInfo will pick up current values.
      await this.fetchInfo();
      return;
    }
    this.updateInfo(await this.fetchInfoFromServer());
  });

  // Brings the realm's info up to date for a caller that waits for it, from
  // `current` when the caller already has it and from the server otherwise.
  // Unlike `refreshInfo`, a later call doesn't cancel an earlier one.
  async reloadInfo(current?: VisitRealmInfo): Promise<void> {
    if (!this.info) {
      if (!current) {
        await this.fetchInfo();
        return;
      }
      this.info = new TrackedObject({
        url: this.realmURL,
        ...current.info,
        isIndexing: false,
        isPublic: current.isPublic,
      });
      return;
    }
    this.updateInfo(current ?? (await this.fetchInfoFromServer()));
  }

  // Mutating in place — rather than replacing the object — keeps the reference
  // stable for `@cached` getters that hold onto it.
  private updateInfo({
    info,
    isPublic,
  }: {
    info: RealmInfo;
    isPublic: boolean;
  }) {
    if (!this.info) {
      return;
    }
    // Assigning onto the existing object keeps the fields only the federated
    // `/_info` batch serves (`createdAt`, `updatedAt`, `hostURLs`), which
    // this realm's own `_info` leaves out. `hostURLs` is kept explicitly as
    // well, because the dashboard counts the realm as hosted from it.
    // Preserve client-managed publish state: publish()/unpublish() own
    // `lastPublishedAt`, and `_info` may not yet reflect a just-published
    // realm, so a rename refresh must not clobber it.
    Object.assign(this.info, info, {
      isPublic,
      lastPublishedAt: this.info.lastPublishedAt,
      hostURLs: this.info.hostURLs,
    });
  }

  async fetchRealmPermissions() {
    return await this.fetchRealmPermissionsTask.perform();
  }

  private fetchRealmPermissionsTask = dropTask(async () => {
    if (this.realmPermissions !== undefined) {
      return this.realmPermissions;
    }
    await this.loginTask.perform();
    let headers: Record<string, string> = {
      Accept: SupportedMimeType.Permissions,
      Authorization: `Bearer ${this.token}`,
    };
    let response = await this.network.authedFetch(
      `${this.realmURL}_permissions`,
      {
        headers,
      },
    );

    if (response.status === 403) {
      // the user doesn't administer this realm, which is a legit scenario
      this.realmPermissions = null;
      return;
    } else if (response.status !== 200) {
      throw new Error(
        `Failed to fetch realm permissions for ${this.realmURL}: ${response.status}`,
      );
    }
    let json = await waitForPromise(response.json());
    this.realmPermissions = json.data.attributes.permissions;
    return this.realmPermissions;
  });

  // Removes the permission that lets everyone, signed in or not, read the
  // realm. Only a direct writer of the realm may change its permissions.
  async revokePublicRead(): Promise<void> {
    await this.loginTask.perform();
    let response = await this.network.authedFetch(
      `${this.realmURL}_permissions`,
      {
        method: 'PATCH',
        headers: {
          Accept: SupportedMimeType.Permissions,
          'Content-Type': SupportedMimeType.Permissions,
          Authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify({
          data: {
            id: this.realmURL,
            type: 'permissions',
            attributes: { permissions: { '*': [] } },
          },
        }),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Failed to stop every visitor reading ${this.realmURL}: ${response.status}`,
      );
    }
    this.realmPermissions = undefined;
    if (this.info) {
      this.info.isPublic = false;
    }
    // Drops a refresh that is under way: it may have asked before the
    // permission was removed.
    try {
      await this.refreshInfo();
    } catch (error) {
      // The permission is gone whether or not the refresh works. A canceled
      // one was replaced by another, which reads the realm as it is now.
      if (!didCancel(error)) {
        log.warn(
          `Failed to read the info of ${this.realmURL} again after everyone's read permission was removed: ${error}`,
        );
      }
    }
  }

  async fetchPrivateDependencyReport(opts?: {
    settleTimeoutMs?: number;
  }): Promise<RealmPrivateDependencyReport> {
    // Ensure the realm token is minted before the operation's authedFetch
    // routes the `_publishability` request through the per-realm token
    // middleware.
    await this.loginTask.perform();
    let input = { realmURL: this.realmURL };
    return waitForPromise(
      opts?.settleTimeoutMs !== undefined
        ? fetchSettledPublishabilityReport(this.realmClient, {
            ...input,
            timeoutMs: opts.settleTimeoutMs,
          })
        : fetchPublishabilityReport(this.realmClient, input),
    );
  }

  // Re-mints the session on the `TokenRefreshSchedule`, which reports a fresh
  // session that arrives too close to expiry to be scheduled from its `exp`.
  private tokenRefresher = restartableTask(async () => {
    if (
      (globalThis as any).__boxelRenderContext ||
      !this.claims ||
      !this.token
    ) {
      return;
    }

    let { exp } = this.claims;
    let refreshMs = this.refreshSchedule.refreshDelayMs(
      this.token,
      exp,
      (delayMs) =>
        console.error(
          `RealmService - the session minted for ${this.realmURL} expires at ${new Date(
            exp * 1000,
          ).toISOString()}, too soon to schedule a refresh; minting again in ${
            delayMs / 1000
          }s`,
        ),
    );

    await this.realmService.waitForTokenRefresh(refreshMs);

    if (!this.loggingIn) {
      this.loggingIn = this.loginTask.perform();
      await this.loggingIn;
    }
  });

  async publish(urls: string[], opts?: { overwriteEdits?: boolean }) {
    if (this._isPublishing) {
      return;
    }

    try {
      this._isPublishing = true;
      // A publish is durable once `_publish-realm` accepts it, so its
      // `lastPublishedAt` holds whatever the readiness wait reports.
      let accepted: Awaited<ReturnType<RealmServerService['publishRealm']>>[] =
        [];
      const publishPromises = urls.map(async (url) => {
        if (this._publishingRealms.includes(url)) {
          return;
        }
        // Set publishing state
        this._publishingRealms.push(url);

        try {
          let result = await this.realmServer.publishRealm(this.url, url, opts);
          accepted.push(result);
          // `_publish-realm` returns 202 before the published realm is
          // indexed. Keep the "Publishing…" state until the realm passes its
          // readiness check so "Open Site" only enables once the page is
          // actually viewable. Poll the URL the server actually published to —
          // a server-side domain override can make that differ from `url`.
          try {
            await this.realmServer.waitForRealmReady(result.publishedRealmURL, {
              onProgress: (progress) =>
                this._publishProgress.set(url, progress),
            });
          } catch (error) {
            if (
              error instanceof ReadinessTimeoutError &&
              error.stage === 'prerender-html' &&
              !error.stalled
            ) {
              throw new PublishPendingError({ cause: error });
            }
            throw error;
          }
          return result;
        } catch (error) {
          console.error(`Error publishing to URL ${url}:`, error);
          throw error; // Re-throw so Promise.allSettled can capture it as rejected
        } finally {
          this._publishingRealms.splice(this._publishingRealms.indexOf(url), 1);
          this._publishProgress.delete(url);
        }
      });

      const results = await Promise.allSettled(publishPromises);
      if (this.info) {
        let lastPublishedAt = Object.fromEntries(
          accepted.map((result) => [
            result.publishedRealmURL,
            result.lastPublishedAt,
          ]),
        );
        this.info = {
          ...this.info,
          lastPublishedAt: {
            ...(this.info.lastPublishedAt &&
            typeof this.info.lastPublishedAt === 'object'
              ? this.info.lastPublishedAt
              : {}),
            ...lastPublishedAt,
          },
        };
      }

      return results;
    } catch (error) {
      console.error(`Error publishing to URLs ${urls}:`, error);
      return;
    } finally {
      this._isPublishing = false;
    }
  }

  get isPublishing() {
    return this._isPublishing;
  }

  get isPublishingToAnyRealms(): boolean {
    return this._publishingRealms.length > 0;
  }

  get publishingRealms(): string[] {
    return this._publishingRealms;
  }

  publishProgress(publishedRealmURL: string): PublishProgress | undefined {
    return this._publishProgress.get(publishedRealmURL);
  }

  async unpublish(url: string) {
    if (this._unPublishingRealms.includes(url)) {
      return;
    }

    try {
      this._unPublishingRealms.push(url);
      await this.realmServer.unpublishRealm(url);
      this.forgetPublishedRealm(url);
    } catch (error) {
      // Log for observability, then propagate so callers (e.g.
      // UnpublishRealmTool) can report the failure.
      console.error(`Error unpublishing from URL ${url}:`, error);
      throw error;
    } finally {
      this._unPublishingRealms.splice(this._unPublishingRealms.indexOf(url), 1);
    }
  }

  // Drops a published copy from the realm's info once the server deleted it.
  forgetPublishedRealm(url: string) {
    if (
      this.info &&
      this.info.lastPublishedAt &&
      typeof this.info.lastPublishedAt === 'object'
    ) {
      delete this.info.lastPublishedAt[url];
      this.info = {
        ...this.info,
      };
    }
  }

  isUnpublishingAnyRealms = (): boolean => {
    return this._unPublishingRealms.length > 0;
  };

  isUnpublishingRealm = (publishedRealmURL: string): boolean => {
    return this._unPublishingRealms.includes(publishedRealmURL);
  };
}

// The message a realm resource throws when the realm answers its info request
// with anything but 200. A card that needs the realm's info reports it as its
// error, and the refused card reads a refusal from it (`isRealmInfoRefusal`).
export function realmInfoFetchFailure(realmURL: string, status: number) {
  return `Failed to fetch realm info for ${realmURL}: ${status}`;
}

const REALM_INFO_REFUSAL = /Failed to fetch realm info for \S+: (401|403)\b/;

// Whether a message is `realmInfoFetchFailure`'s for a realm that refused the
// account, with 401 or 403.
export function isRealmInfoRefusal(text: string) {
  return REALM_INFO_REFUSAL.test(text);
}

export default class RealmService extends Service {
  @service declare private realmServer: RealmServerService;
  @service declare private matrixService: MatrixService;
  @service declare private network: NetworkService;
  @service declare private session: SessionService;
  @service('boxel-connect') declare private boxelConnect: BoxelConnectService;
  @service('host-url-service') declare private hostUrlService: HostURLService;

  // This is not a TrackedMap, it's a regular Map. Conceptually, we want it to
  // be tracked, but we're using it as a read-through cache and glimmer/tracking
  // treats that case as a read-then-write assertion failure. So instead we do
  // untracked reads from `realms` and pair them, at the right times, with
  // tracked reads from `currentKnownRealms` to establish dependencies.
  private _realms: Map<string, RealmResource> = this.restoreSessions();
  private currentKnownRealms = new TrackedSet<string>();
  private reauthentications = new Map<string, Reauthentication>();
  // Each realm's last sign-in, which its sign-in cooldown is measured from.
  private lastSignIns = new Map<string, LastSignIn>();
  private bulkInfoPromise: Promise<void> | undefined;
  // The newest read of each realm's host URLs, by realm URL (see
  // `reloadHostURLs`).
  private hostURLsReadIds = new Map<string, number>();
  private lastHostURLsReadId = 0;
  // The `findRealmURLOf` lookups in flight, by lookup URL, so callers asking
  // for the same URL at once share one request.
  private realmLookups = new Map<string, Promise<string | undefined>>();
  // Lazily-loaded tile counts, keyed by trailing-slashed realm URL. A
  // TrackedMap so a tile re-renders when its counts land. `inFlightIndexCounts`
  // dedupes concurrent requests for the same realm — the dashboard can ask on
  // every render pass.
  private indexCountsByRealm = new TrackedMap<string, RealmIndexCounts>();
  private inFlightIndexCounts = new Set<string>();
  // Realms whose displayed counts are known to be behind the index. Values stay
  // in `indexCountsByRealm` so the tile keeps its numbers while a refetch is
  // pending; `indexCountsEpoch` is what wakes the loader up.
  private staleIndexCounts = new Set<string>();
  @tracked private indexCountsEpoch = 0;
  // realmOf runs once per instance added to the store, so its per-call costs
  // multiply by instance count during large renders. RealmPaths is a pure
  // function of the realm URL string (cache entries never go stale), and a
  // resolved id→realm answer stays valid as long as that realm is still
  // known — validated against `realms` on every hit, so realm removal and
  // resetState can't serve a stale answer — and learning a realm evicts the
  // answers for ids inside it, since a realm nested under an answer takes its
  // ids over.
  private realmPathsCache = new Map<string, RealmPaths>();
  private realmOfCache = new Map<string, string>();
  // The authorization middleware reads `token()` on every fetch, and a single
  // render can issue hundreds — each one landing in `restoreSessionsFromStorage`
  // for any realm it hasn't resolved yet. We memoize on the raw storage string
  // so an unchanged blob is never re-parsed or re-walked; a later write (a newly
  // seeded realm session) changes the string and re-runs the walk.
  private lastRestoredSessionsString: string | null = null;

  @tracked private identifyRealmTracker = 0;

  constructor(owner: Owner) {
    super(owner);
    this.session.register(this);
  }

  get realms(): ReadonlyMap<string, RealmResource> {
    return this._realms;
  }

  resetState() {
    this.logout();
    this._realms = new Map();
    this.currentKnownRealms = new TrackedSet();
    this.reauthentications.clear();
    this.lastSignIns.clear();
    this.bulkInfoPromise = undefined;
    this.hostURLsReadIds.clear();
    this.realmLookups.clear();
    this.identifyRealmTracker++;
    this.realmPathsCache.clear();
    this.realmOfCache.clear();
    this.lastRestoredSessionsString = null;
  }

  // A sign-in that failed before the Matrix session started, as one tried
  // while the app boots does, says nothing about one tried now.
  sessionStarted() {
    this.lastSignIns.clear();
  }

  async waitForBulkInfoIfNeeded(): Promise<void> {
    if (this.bulkInfoPromise) {
      await this.bulkInfoPromise;
    }
  }

  async ensureRealmMeta(realmURL: string): Promise<void> {
    let resource = this.getOrCreateRealmResource(realmURL);
    await resource.fetchInfo();
  }

  // The realms whose info was read for the render scope named beside them.
  #renderInfoReads = new Map<string, Promise<void>>();
  #renderInfoScope: string | undefined;

  // Reads a realm's info once per render scope, even when this tab already
  // holds it. A computed field can read the realm's name, and a rename indexes
  // the cards that do, so info from before the scope would give them the old
  // name. An index pass hands its visits the info it read for their scope
  // (`visitInfo`), which takes the place of this tab's own read.
  async ensureRealmMetaForRender(
    realmURL: string,
    visitInfo?: VisitRealmInfo,
  ): Promise<void> {
    let scope = currentRenderScope();
    if (scope !== this.#renderInfoScope) {
      this.forgetRenderRealmMeta();
      this.#renderInfoScope = scope;
    }
    let read = this.#renderInfoReads.get(realmURL);
    if (!read) {
      let resource = this.getOrCreateRealmResource(realmURL);
      // The resource can be that of a realm whose URL contains `realmURL`,
      // which `visitInfo` doesn't describe.
      read = resource.reloadInfo(
        this.registeredRealm(realmURL) === resource ? visitInfo : undefined,
      );
      this.#renderInfoReads.set(realmURL, read);
    }
    try {
      await read;
    } catch (error) {
      // The next card that needs it asks again.
      if (this.#renderInfoReads.get(realmURL) === read) {
        this.#renderInfoReads.delete(realmURL);
      }
      throw error;
    }
  }

  forgetRenderRealmMeta(): void {
    this.#renderInfoReads.clear();
  }

  async login(realmURL: string): Promise<void> {
    let resource = this.getOrCreateRealmResource(realmURL);
    await resource.login();
  }

  async prefetchRealmInfos(realmUrls: string[]): Promise<void> {
    let uniqueRealmUrls = Array.from(new Set(realmUrls));
    if (uniqueRealmUrls.length === 0) {
      return;
    }

    // The federated `/_info` batch authenticates with a realm-server session,
    // which can't be minted until the matrix client exists. On the pre-login
    // path (app boot, anonymous access) this is a no-op and callers fall
    // through to their lean per-realm fetches; the post-login boot re-runs
    // the batch for every available realm.
    if (!this.realmServer.hasClient) {
      return;
    }

    if (this.bulkInfoPromise) {
      await this.bulkInfoPromise;
    }

    // A realm whose info came from its own lean `_info`, as one loaded before
    // sign-in does, is fetched again: only the batch serves its timestamps
    // and host URLs, and the batch always sets `hostURLs`.
    let missingRealmUrls = uniqueRealmUrls.filter((realmURL) => {
      let info = this.knownRealm(realmURL, { tracked: false })?.info;
      return !info || info.hostURLs === undefined;
    });
    if (missingRealmUrls.length === 0) {
      return;
    }

    let bulkPromise = (async () => {
      try {
        let { data, publicReadableRealms } =
          await this.realmServer.fetchRealmInfos(missingRealmUrls);
        let publicReadableSet = new Set(
          Array.from(publicReadableRealms).map((realmURL) =>
            ensureTrailingSlash(realmURL),
          ),
        );
        for (let entry of data) {
          let realmURL = ensureTrailingSlash(entry.id);
          this.applyRealmInfo(
            entry.id,
            entry.attributes,
            publicReadableSet.has(realmURL),
          );
        }
      } catch (error) {
        log.warn(`Failed to prefetch realm info: ${error}`);
      }
    })();

    this.bulkInfoPromise = bulkPromise;
    try {
      await bulkPromise;
    } finally {
      if (this.bulkInfoPromise === bulkPromise) {
        this.bulkInfoPromise = undefined;
      }
    }
  }

  // Reads a realm's host URLs again, after its `host_urls` event says they
  // changed (ADR 033 §1.9). They come from the federated `/_info` batch, the
  // only info that lists them, and replace the ones in the realm's info.
  // Nothing else in the info changes, so state the app manages, such as
  // `lastPublishedAt`, stays. The host URL manager's list is read again too,
  // when it has been read. Only the newest read for a realm writes, so two
  // changes close together can't leave the older list. A failed read is
  // logged; the next event or a reload reads them again.
  reloadHostURLs(realmURL: string): void {
    let key = ensureTrailingSlash(realmURL);
    let readId = ++this.lastHostURLsReadId;
    this.hostURLsReadIds.set(key, readId);
    let managerRead = this.hostUrlService.refreshIfLoaded(key).catch(() => {
      // `refresh` keeps the failure in its state.
    });
    let infoRead = (async () => {
      if (!this.realmServer.hasClient) {
        return;
      }
      try {
        let { data } = await this.realmServer.fetchRealmInfos([key]);
        if (this.hostURLsReadIds.get(key) !== readId) {
          return;
        }
        let entry = data.find(({ id }) => ensureTrailingSlash(id) === key);
        let info = this.realms.get(key)?.info;
        if (!entry || !info) {
          return;
        }
        info.hostURLs = entry.attributes.hostURLs ?? [];
      } catch (error) {
        log.warn(`Failed to read the host URLs of ${key} again: ${error}`);
      }
    })();
    void waitForPromise(Promise.all([managerRead, infoRead]));
  }

  // Cards / files / definitions for a realm, or `undefined` until they've been
  // loaded. Held apart from `info` because they arrive on their own schedule:
  // `info` is fetched for every realm at boot, while the counts are an
  // aggregate over the realm's whole index and are only requested for realms
  // whose tile actually shows a stats row (see `loadIndexCounts`).
  indexCounts(
    realmURL: RealmResourceIdentifier | string,
  ): RealmIndexCounts | undefined {
    return this.indexCountsByRealm.get(ensureTrailingSlash(String(realmURL)));
  }

  // Bumped whenever a realm's counts go stale. Consumers include this in what
  // their loader reads, so a re-index re-triggers `loadIndexCounts` on the next
  // render — otherwise a loader keyed only on *which* realms it wants would
  // never re-run when the answer for those realms changed.
  get indexCountsRevision(): number {
    return this.indexCountsEpoch;
  }

  // Marks a realm's counts as needing a refetch, without clearing the values:
  // the tile keeps showing the previous numbers until fresh ones land, rather
  // than blanking its stats row on every write. Nothing is fetched here — see
  // `indexCountsRevision`.
  markIndexCountsStale(realmURL: string): void {
    let key = ensureTrailingSlash(realmURL);
    if (
      !this.indexCountsByRealm.has(key) &&
      !this.inFlightIndexCounts.has(key)
    ) {
      // Nobody has asked for this realm's counts, so there's nothing to
      // refresh; a first request will read through to the server anyway. An
      // in-flight request, though, was computed against the pre-swap index, so
      // it still counts as displayed data that just went stale — mark it so
      // `loadIndexCounts` refetches rather than storing that response as fresh.
      return;
    }
    this.staleIndexCounts.add(key);
    this.indexCountsEpoch++;
  }

  // Fetches counts for the given realms, skipping any already loaded-and-fresh
  // or in flight. Fire-and-forget by design: callers render first and let the
  // numbers land, so nothing here should be awaited on a render path.
  loadIndexCounts(realmURLs: string[]): void {
    let wanted = Array.from(
      new Set(realmURLs.map((realmURL) => ensureTrailingSlash(realmURL))),
    ).filter(
      (realmURL) =>
        (!this.indexCountsByRealm.has(realmURL) ||
          this.staleIndexCounts.has(realmURL)) &&
        !this.inFlightIndexCounts.has(realmURL),
    );
    if (wanted.length === 0) {
      return;
    }
    for (let realmURL of wanted) {
      // We're now servicing this realm's staleness. If a fresh index swap
      // marks it stale again while the request is in flight, `markIndexCountsStale`
      // re-adds it below and the retry picks it up — so its pre-swap response
      // isn't stored as if it were current.
      this.staleIndexCounts.delete(realmURL);
      this.inFlightIndexCounts.add(realmURL);
    }
    (async () => {
      try {
        let data = await this.realmServer.fetchRealmIndexCounts(wanted);
        if (this.isDestroyed) {
          return;
        }
        let returned = new Set<string>();
        for (let entry of data) {
          let key = ensureTrailingSlash(entry.id);
          returned.add(key);
          this.indexCountsByRealm.set(key, entry.attributes);
        }
        // A realm we asked for but the server left out couldn't compute its
        // counts (its `getIndexCounts` threw). Mark it stale so a later pass
        // retries rather than leaving the tile blank for the session.
        for (let realmURL of wanted) {
          if (!returned.has(realmURL)) {
            this.staleIndexCounts.add(realmURL);
          }
        }
      } catch (error) {
        // Transient failure (offline, 5xx): keep the tiles as they were and
        // mark every realm we were fetching stale so the retry below tries
        // again rather than the numbers never arriving.
        log.warn(`Failed to fetch realm index counts: ${error}`);
        if (!this.isDestroyed) {
          for (let realmURL of wanted) {
            this.staleIndexCounts.add(realmURL);
          }
        }
      } finally {
        if (!this.isDestroyed) {
          for (let realmURL of wanted) {
            this.inFlightIndexCounts.delete(realmURL);
          }
          // Anything still stale — re-marked mid-flight, omitted by the server,
          // or a failed request — needs another attempt. Wake consumers after a
          // short delay so a persistent failure polls slowly instead of hot-
          // looping the request on every render.
          if (wanted.some((realmURL) => this.staleIndexCounts.has(realmURL))) {
            this.scheduleIndexCountsRetry();
          }
        }
      }
    })();
  }

  private indexCountsRetryTimer: ReturnType<typeof setTimeout> | undefined;

  // Wakes the index-count loaders once, after a delay, so realms left stale by
  // a failed/omitted fetch (or re-marked mid-flight) get another attempt. The
  // delay is what keeps a persistently failing realm to a slow poll rather than
  // a per-render hot loop; a successful retry clears the staleness and the
  // chain stops on its own.
  private scheduleIndexCountsRetry(): void {
    if (this.indexCountsRetryTimer != null || this.isDestroyed) {
      return;
    }
    this.indexCountsRetryTimer = setTimeout(() => {
      this.indexCountsRetryTimer = undefined;
      if (this.isDestroyed || this.staleIndexCounts.size === 0) {
        return;
      }
      this.indexCountsEpoch++;
    }, INDEX_COUNTS_RETRY_MS);
  }

  willDestroy(): void {
    super.willDestroy();
    if (this.indexCountsRetryTimer != null) {
      clearTimeout(this.indexCountsRetryTimer);
      this.indexCountsRetryTimer = undefined;
    }
  }

  private applyRealmInfo(realmURL: string, info: RealmInfo, isPublic: boolean) {
    let resource = this.getOrCreateRealmResource(realmURL);
    if (resource.info) {
      // Loaded already, from the realm's own lean `_info`: fill in only the
      // fields that info lacks, which the batch alone serves. The rest stays,
      // since the app may have changed it since, as publish() does.
      let current = resource.info as Record<string, unknown>;
      for (let [key, value] of Object.entries(info)) {
        if (current[key] === undefined) {
          current[key] = value;
        }
      }
      return;
    }
    resource.info = new TrackedObject({
      url: realmURL,
      ...info,
      isIndexing: false,
      isPublic,
    });
  }

  // `startingVisit` is for the routes each pass of a prerender visit enters
  // through. The prerender server writes the visit's sessions into storage
  // before its first pass, replacing the ones it wrote for the visit before.
  // That visit was this tab's own affinity's, since a tab never serves another,
  // but it may have carried sessions for other realms (the read set a render
  // gets can change between visits). A realm holding a session storage doesn't
  // carry is then dropped rather than kept beside the new ones. A realm left
  // behind keeps answering `knownRealm`, which takes the first realm whose URL
  // prefixes the one asked about: a leftover realm at an origin's root claims
  // every realm under it, and a render of one of their cards fetches the root
  // realm's info instead of its own.
  //
  // The memo doesn't apply to it: an add-only restore — `token()`'s fallback —
  // may have read the visit's sessions first, and that one keeps whatever the
  // tab held. Every pass of a visit re-runs the drop, which finds nothing new
  // after the first because storage only gains sessions within a visit: this
  // service's own writes add or refresh a realm's token, and the one write that
  // clears the others — reauthentication — doesn't run in a prerender tab.
  //
  // Each session is registered under its own realm (`exact`), so a known realm
  // whose URL prefixes a session's realm is never handed that session — and,
  // since assigning a token stores it, never written back into storage as a
  // session this visit carries.
  restoreSessionsFromStorage({
    startingVisit = false,
  }: { startingVisit?: boolean } = {}): void {
    let sessionsString = readRealmSessionsString();
    if (!startingVisit && sessionsString === this.lastRestoredSessionsString) {
      return;
    }
    if (!sessionsString && !startingVisit) {
      this.lastRestoredSessionsString = sessionsString;
      return;
    }
    let tokens = (sessionsString ? JSON.parse(sessionsString) : {}) as Record<
      string,
      string
    >;
    // Record the memo only after a successful parse, so a malformed blob can't
    // poison it and suppress a later retry.
    this.lastRestoredSessionsString = sessionsString;
    if (startingVisit) {
      // A tab handed its sessions in memory must not let the auth service
      // worker add sessions it holds from storage to this visit's requests,
      // so the worker forgets them all.
      if (inMemorySessions()) {
        clearServiceWorkerTokens();
      }
      this.dropSessionsNotCarriedBy(tokens);
    }
    for (let [realmURL, token] of Object.entries(tokens)) {
      let resource = this.getOrCreateRealmResource(realmURL, token, {
        exact: true,
      });
      if (token && resource.token !== token) {
        resource.token = token;
      }
    }
  }

  // Forgets the sessions a tab was handed in memory (a command's, such as an
  // automation run's token, or an OAuth app's tab tokens), and every realm
  // holding one, so none outlives the command's answer. Such a tab holds no other session, so
  // every realm holding a session got it from them. Does nothing in a tab
  // whose sessions are in storage.
  dropInMemorySessions(): void {
    if (!inMemorySessions()) {
      return;
    }
    for (let [realmURL, resource] of [...this._realms]) {
      if (resource.token) {
        this.removeRealm(realmURL);
      }
    }
    clearInMemorySessions();
    this.lastRestoredSessionsString = null;
  }

  // Only realms holding a session go: one this tab identified without a
  // session holds nothing a caller was handed. Compared the way `knownRealm`
  // compares, so a realm filed under one identifier form is not taken for
  // missing because storage names it by another.
  private dropSessionsNotCarriedBy(tokens: Record<string, string>): void {
    let vn = this.network.virtualNetwork;
    let carried = new Set(
      Object.keys(tokens).map((realmURL) => vn.unresolveURL(realmURL)),
    );
    let stale = [...this._realms]
      .filter(
        ([realmURL, resource]) =>
          resource.token && !carried.has(vn.unresolveURL(realmURL)),
      )
      .map(([realmURL]) => realmURL);
    for (let realmURL of stale) {
      this.removeRealm(realmURL);
    }
  }

  info = (url: string): EnhancedRealmInfo => {
    url = this.toLookupURL(url);
    let resource = this.knownRealm(url, { tracked: false });
    if (!resource) {
      this.identifyRealm
        .perform(url)
        .catch((error: unknown) =>
          this.swallowBackgroundInfoError(url, 'identify', error),
        );

      this.identifyRealmTracker;

      return {
        name: UNKNOWN_REALM_NAME,
        backgroundURL: null,
        iconURL: null,
        showAsCatalog: null,
        visibility: 'private',
        publishable: null,
        isIndexing: false,
        isPublic: false,
        lastPublishedAt: null,
        createdAt: null,
        updatedAt: null,
      };
    }

    if (!resource.info) {
      resource
        .fetchInfo()
        .catch((error: unknown) =>
          this.swallowBackgroundInfoError(url, 'fetchInfo', error),
        );
      return {
        name: UNKNOWN_REALM_NAME,
        backgroundURL: null,
        iconURL: null,
        showAsCatalog: null,
        visibility: 'private',
        publishable: null,
        isIndexing: false,
        isPublic: false,
        lastPublishedAt: null,
        createdAt: null,
        updatedAt: null,
      };
    } else {
      return resource.info;
    }
  };

  // `info()` returns a placeholder synchronously and kicks off a background
  // load — a realm-identifying HEAD, or an `_info` fetch — to fill in the real
  // values on a later render. Those loads are best-effort: they can reject when
  // the realm isn't reachable (a transient network failure, or — in tests — an
  // in-process realm whose VirtualNetwork handler isn't mounted yet, so the
  // request escapes to the network and rejects with `TypeError: Failed to
  // fetch`). Since nothing awaits them, an unhandled rejection would surface as
  // a global error and fail whatever happens to be running, so it is swallowed
  // here; the placeholder stays and a later render retries. Cancellations
  // (component unmount / teardown) are expected and stay silent.
  private swallowBackgroundInfoError(
    url: string,
    op: 'identify' | 'fetchInfo',
    error: unknown,
  ) {
    if (didCancel(error)) {
      return;
    }
    log.warn(`background realm-info ${op} failed for ${url}: ${error}`);
    // The `fetchInfo` path already surfaces a test-time `[realm-service] realm
    // info fetch …` warning from fetchInfoFromServer(); only the identify HEAD
    // has no such diagnostic, so scope the extra test-time warning to it rather
    // than logging the `fetchInfo` failure twice.
    if (isTesting() && op === 'identify') {
      console.warn(
        `[realm-service] background realm-info load failed ${JSON.stringify({
          realmURL: url,
          op,
          error: String(error),
        })}`,
      );
    }
  }

  async allUsersPermissions(url: string) {
    url = this.toLookupURL(url);
    let resource = this.knownRealm(url);
    if (!resource) {
      await this.identifyRealm.perform(url);
    }
    return await resource?.fetchRealmPermissions();
  }

  async revokePublicRead(url: string): Promise<void> {
    await this.getOrCreateRealmResource(
      ensureTrailingSlash(url),
    ).revokePublicRead();
  }

  removeRealm(url: string) {
    let resource = this._realms.get(url);
    if (resource) {
      resource.clearRealmSession();
    } else {
      SessionStorage.remove(url);
      syncTokenToServiceWorker(url, undefined);
    }
    this._realms.delete(url);
    this.currentKnownRealms.delete(url);
  }

  isPublic = (url: string): boolean => {
    return this.knownRealm(url)?.isPublic ?? false;
  };

  canRead = (url: string): boolean => {
    return this.knownRealm(url)?.canRead ?? false;
  };

  canWrite = (url: string): boolean => {
    return this.knownRealm(url)?.canWrite ?? false;
  };

  canAdminister = (url: string): boolean => {
    return this.knownRealm(url)?.canAdminister ?? false;
  };

  // Whether the realm's info has loaded. Until it has, `info()` answers a
  // placeholder whose name and flags aren't the realm's.
  isInfoLoaded = (realm: RealmIdentifier): boolean => {
    return this.knownRealm(this.toLookupURL(realm))?.info !== undefined;
  };

  // Whether the realm admits the user only through its policy: their session
  // with it gives them neither read nor write, and says the realm's policy
  // judges them (the `policy` claim the realm mints when it names a policy).
  // The claim and the permissions come from the current session, so nothing
  // held from an earlier session or account answers. A realm the host's
  // cached info calls public counts as read, which can only make this false.
  // The realm decides each request such a user makes.
  admitsOnlyThroughPolicy = (realm: RealmIdentifier): boolean => {
    let resource = this.knownRealm(this.toLookupURL(realm));
    return (
      resource?.claims?.policy === true &&
      !resource.canRead &&
      !resource.canWrite
    );
  };

  // Whether the user's session with the realm says the realm names a policy,
  // which judges them wherever their permissions fall short. Fixed when the
  // session is minted, like the claim it reads.
  namesPolicy = (url: string): boolean => {
    return this.knownRealm(url)?.claims?.policy === true;
  };

  url = (url: string): string | undefined => {
    return this.knownRealm(url)?.url;
  };

  permissions = (url: string): Permissions => {
    let self = this;
    return {
      get canRead() {
        return self.canRead(url);
      },
      get canWrite() {
        return self.canWrite(url);
      },
    };
  };

  meta = (url: string) => {
    let self = this;
    return {
      get info() {
        return self.info(url);
      },
      get canWrite() {
        return self.canWrite(url);
      },
    };
  };

  // Every known realm a chooser offers, or a default falls on. A legacy
  // published workspace is left out: it has the name and the cards of the
  // workspace it was made from, and what is saved there is public at once.
  get allRealmsInfo() {
    const realmsMeta: Record<
      string,
      { info: EnhancedRealmInfo; canWrite: boolean }
    > = Object.create(null);
    for (const [url, _resource] of this.realms.entries()) {
      if (this.realmServer.isLegacyPublishedRealm(url)) {
        continue;
      }
      realmsMeta[url] = this.meta(url);
    }
    return realmsMeta;
  }

  // `allRealmsInfo`, and `realmURL` when it is a legacy published workspace:
  // what a chooser opened from inside that workspace offers.
  allRealmsInfoWith(realmURL: string | undefined) {
    let realmsMeta = this.allRealmsInfo;
    if (realmURL && this.realmServer.isLegacyPublishedRealm(realmURL)) {
      let url = ensureTrailingSlash(realmURL);
      realmsMeta[url] = this.meta(url);
    }
    return realmsMeta;
  }

  realmOf(input: RealmResourceIdentifier | URL): RealmIdentifier | undefined {
    let id = input instanceof URL ? rri(input.href) : input;
    let cached = this.realmOfCache.get(id);
    if (cached !== undefined) {
      if (this.realms.has(cached)) {
        return ri(cached);
      }
      // The answer pointed at a realm that is no longer known — evict so a
      // stale id doesn't pay validation + full scan on every call.
      this.realmOfCache.delete(id);
    }
    let best = this.knownRealmKey(id);
    if (best !== undefined) {
      this.realmOfCache.set(id, best);
      return ri(best);
    }
    // Misses are not cached: a realm learned later may claim this id.
    return undefined;
  }

  // The realm a card, file or module URL belongs to: the one `info()` answers
  // for, so a realm's URL always matches the name and icon shown beside it.
  // This doesn't look an unknown realm up itself: `info()` or
  // `findRealmURLOf()` for the same URL does, and the answer updates when
  // that lookup finds it.
  realmURLOf(urlInRealm: string): string | undefined {
    void this.identifyRealmTracker;
    return this.knownRealmKey(this.toLookupURL(urlInRealm));
  }

  // The realm a URL belongs to, looking it up when it isn't known yet:
  // undefined when no realm answers for it. A lookup already in flight for
  // the URL is shared rather than sent again.
  findRealmURLOf(url: string): Promise<string | undefined> {
    let lookupURL = this.toLookupURL(url);
    let known = this.knownRealmKey(lookupURL);
    if (known !== undefined) {
      return Promise.resolve(known);
    }
    let inFlight = this.realmLookups.get(lookupURL);
    if (inFlight) {
      return inFlight;
    }
    let lookup = this.lookUpRealmURL(lookupURL).finally(() => {
      if (this.realmLookups.get(lookupURL) === lookup) {
        this.realmLookups.delete(lookupURL);
      }
    });
    this.realmLookups.set(lookupURL, lookup);
    return lookup;
  }

  private async lookUpRealmURL(lookupURL: string): Promise<string | undefined> {
    try {
      await this.identifyRealm.perform(lookupURL);
    } catch (error) {
      this.swallowBackgroundInfoError(lookupURL, 'identify', error);
    }
    return this.knownRealmKey(lookupURL);
  }

  // That realm's URL as shown beside its name.
  realmURLTextOf = (urlInRealm: string): string | undefined => {
    let realmURL = this.realmURLOf(urlInRealm);
    return realmURL
      ? realmURLDisplayText(this.network.virtualNetwork, realmURL)
      : undefined;
  };

  realmForSessionRoomId(sessionRoomId: string) {
    return Array.from(this.realms.values()).find(
      (r) => r.claims?.sessionRoom === sessionRoomId,
    );
  }

  @cached
  get defaultWritableRealm(): { path: string; info: RealmInfo } | null {
    let maybePersonalRealm = `${this.realmServer.url.href}${this.matrixService.userName}/personal/`;
    if (Object.keys(this.allRealmsInfo).find((r) => r === maybePersonalRealm)) {
      return {
        path: maybePersonalRealm,
        info: this.allRealmsInfo[maybePersonalRealm].info,
      };
    }
    let writeableRealms = Object.entries(this.allRealmsInfo)
      .filter(([, i]) => i.canWrite)
      .sort(([, i], [, j]) => i.info.name.localeCompare(j.info.name));

    let first = writeableRealms[0];

    if (!first) {
      log.debug(
        `No writable realms found, known realms and writability: ${Object.keys(
          this.allRealmsInfo,
        )
          .map(
            (realmUrl) =>
              `${realmUrl}: ${this.allRealmsInfo[realmUrl].canWrite}`,
          )
          .join(', ')}`,
      );

      return null;
    }

    return { path: first[0], info: first[1].info };
  }

  @cached
  get defaultReadableRealm(): { path: string; info: RealmInfo } {
    if (this.defaultWritableRealm) {
      return this.defaultWritableRealm;
    }

    let allRealmsInfoEntries = Object.entries(this.allRealmsInfo);

    if (allRealmsInfoEntries.length > 0) {
      let firstMeta = allRealmsInfoEntries[0];
      return { path: firstMeta[0], info: firstMeta[1].info };
    }

    return {
      path: ENV.resolvedBaseRealmURL,
      info: this.info(ENV.resolvedBaseRealmURL),
    };
  }

  token = (url: string): string | undefined => {
    // A site's connect session, for requests to the site's realm alone.
    let connect = this.boxelConnect.tokenFor(url);
    if (connect) {
      return connect;
    }
    let resource = this.knownRealm(url, { tracked: false });
    if (!resource && (globalThis as any).__boxelRenderContext && !isTesting()) {
      // prerender contexts should always reflect the sessions the prerender
      // server handed the tab
      this.restoreSessionsFromStorage();
      resource = this.knownRealm(url, { tracked: false });
    }
    return resource?.token;
  };

  logout() {
    for (let realm of this.realms.values()) {
      realm.logout();
    }
    this.bulkInfoPromise = undefined;
    clearServiceWorkerTokens();
  }

  // Drops every stored realm session that belongs to someone other than
  // `userId`. Sessions are kept per browser rather than per account, so after
  // the browser signs in to a different Matrix account the ones it holds were
  // minted for the previous account, and would read the previous account's
  // realms on this one's behalf.
  dropSessionsNotFor(userId: string): void {
    for (let resource of this.realms.values()) {
      let user = resource.claims?.user;
      if (user && user !== userId) {
        resource.clearRealmSession();
      }
    }
    for (let [realmURL, token] of Object.entries(
      SessionStorage.getAll() ?? {},
    )) {
      let user = token ? realmClaimsFromRawToken(token)?.user : undefined;
      if (user && user !== userId) {
        SessionStorage.remove(realmURL);
        syncTokenToServiceWorker(realmURL, undefined);
      }
    }
    this.lastRestoredSessionsString = null;
  }

  // How a realm's token refresher waits for its next mint. Tests replace it to
  // run refreshers against a virtual clock. A method rather than a field, since
  // the resources restored from storage start refreshing while this service's
  // fields are still being initialized.
  //
  // Not `async`: it returns the yieldable itself, so the refresher task awaits
  // it directly and cancelling the task clears its timer. Wrapped in an async
  // function, the timer keeps running after the task is cancelled, and holds
  // the destroyed resource and its owner until the session's refresh time.
  waitForTokenRefresh(ms: number): PromiseLike<void> {
    return rawTimeout(ms);
  }

  async publish(
    realmURL: string,
    publishedRealmURLs: string[],
    opts?: { overwriteEdits?: boolean },
  ) {
    let resource = this.getOrCreateRealmResource(realmURL);
    return await resource.publish(publishedRealmURLs, opts);
  }

  // With `settleTimeoutMs`, a report answered while the realm is still
  // indexing is asked for again until indexing settles or the time is up.
  async fetchPrivateDependencyReport(
    realmURL: string,
    opts?: { settleTimeoutMs?: number },
  ): Promise<RealmPrivateDependencyReport> {
    let resource = this.getOrCreateRealmResource(realmURL);
    return await resource.fetchPrivateDependencyReport(opts);
  }

  async unpublish(realmURL: string, publishedRealmURL: string) {
    let resource = this.getOrCreateRealmResource(realmURL);
    return await resource.unpublish(publishedRealmURL);
  }

  forgetPublishedRealm(realmURL: string, publishedRealmURL: string) {
    this.getOrCreateRealmResource(
      ensureTrailingSlash(realmURL),
    ).forgetPublishedRealm(publishedRealmURL);
  }

  async cancelIndexingJob(realmURL: string): Promise<void> {
    let normalizedRealmURL = ensureTrailingSlash(realmURL);
    let resource = this.getOrCreateRealmResource(normalizedRealmURL);
    await resource.login();

    let headers = new Headers({
      Accept: SupportedMimeType.JSON,
    });
    if (resource.token) {
      headers.set('Authorization', `Bearer ${resource.token}`);
    }

    let response = await this.network.fetch(
      `${normalizedRealmURL}_cancel-indexing-job`,
      {
        method: 'POST',
        headers,
      },
    );

    if (response.status === 204) {
      return;
    }

    let errorText = await response.text();
    throw new Error(
      `Cancel indexing job failed: ${response.status} - ${errorText}`,
    );
  }

  private beginIndexingAnimation(resource: RealmResource): boolean {
    let wasIndexing = resource.info?.isIndexing ?? false;
    if (resource.info) {
      resource.info.isIndexing = true;
    }
    return wasIndexing;
  }

  private restoreIndexingAnimation(
    resource: RealmResource,
    wasIndexing: boolean,
  ) {
    if (resource.info) {
      resource.info.isIndexing = wasIndexing;
    }
  }

  async reindex(realmURL: string): Promise<void> {
    let normalizedRealmURL = ensureTrailingSlash(realmURL);
    let resource = this.getOrCreateRealmResource(normalizedRealmURL);
    await resource.login();
    await resource.fetchInfo();
    let wasIndexing = this.beginIndexingAnimation(resource);

    try {
      let headers = new Headers({
        Accept: SupportedMimeType.JSON,
      });
      if (resource.token) {
        headers.set('Authorization', `Bearer ${resource.token}`);
      }

      let response = await this.network.fetch(`${normalizedRealmURL}_reindex`, {
        method: 'POST',
        headers,
      });

      if (response.status === 204) {
        return;
      }

      let errorText = await response.text();
      throw new Error(
        `Reindex realm failed: ${response.status} - ${errorText}`,
      );
    } catch (error) {
      this.restoreIndexingAnimation(resource, wasIndexing);
      throw error;
    }
  }

  async fullReindex(realmURL: string): Promise<void> {
    let normalizedRealmURL = ensureTrailingSlash(realmURL);
    let resource = this.getOrCreateRealmResource(normalizedRealmURL);
    await resource.login();
    await resource.fetchInfo();
    let wasIndexing = this.beginIndexingAnimation(resource);

    try {
      let headers = new Headers({
        Accept: SupportedMimeType.JSON,
      });
      if (resource.token) {
        headers.set('Authorization', `Bearer ${resource.token}`);
      }

      let response = await this.network.fetch(
        `${normalizedRealmURL}_full-reindex`,
        {
          method: 'POST',
          headers,
        },
      );

      if (response.status === 204) {
        return;
      }

      let errorText = await response.text();
      throw new Error(
        `Full reindex realm failed: ${response.status} - ${errorText}`,
      );
    } catch (error) {
      this.restoreIndexingAnimation(resource, wasIndexing);
      throw error;
    }
  }

  async invalidateUrls(realmURL: string, urls: string[]): Promise<void> {
    let normalizedRealmURL = ensureTrailingSlash(realmURL);
    let resource = this.getOrCreateRealmResource(normalizedRealmURL);
    await resource.login();

    let headers = new Headers({
      Accept: SupportedMimeType.JSONAPI,
      'Content-Type': SupportedMimeType.JSONAPI,
    });
    if (resource.token) {
      headers.set('Authorization', `Bearer ${resource.token}`);
    }

    let dedupedUrls = [...new Set(urls)];
    let response = await this.network.fetch(
      `${normalizedRealmURL}_invalidate`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          data: {
            type: 'invalidation-request',
            attributes: {
              urls: dedupedUrls,
            },
          },
        }),
      },
    );

    if (response.status === 204) {
      return;
    }

    let errorText = await response.text();
    throw new Error(
      `Invalidate urls failed: ${response.status} - ${errorText}`,
    );
  }

  isUnpublishingAnyRealms = (realmURL: string): boolean => {
    let resource = this.getOrCreateRealmResource(realmURL);
    return resource.isUnpublishingAnyRealms();
  };

  isUnpublishingRealm = (
    realmURL: string,
    publishedRealmURL: string,
  ): boolean => {
    let resource = this.getOrCreateRealmResource(realmURL);
    return resource.isUnpublishingRealm(publishedRealmURL);
  };

  isPublishing = (realmURL: string): boolean => {
    let resource = this.getOrCreateRealmResource(realmURL);
    return resource.isPublishing;
  };

  publishingRealms = (realmURL: string): string[] => {
    let resource = this.getOrCreateRealmResource(realmURL);
    return resource.publishingRealms;
  };

  publishProgress = (
    realmURL: string,
    publishedRealmURL: string,
  ): PublishProgress | undefined => {
    let resource = this.getOrCreateRealmResource(realmURL);
    return resource.publishProgress(publishedRealmURL);
  };

  // The form realm lookups take a URL in.
  private toLookupURL(url: string): string {
    let vn = this.network.virtualNetwork;
    return vn.isRegisteredPrefix(url) ? vn.toURL(url).href : url;
  }

  // The known realm that owns `id`: the innermost one containing it, so a
  // realm nested under another realm's URL owns its own resources whichever of
  // the two was learned first. `this.realms` is keyed by the form each realm
  // was registered under (typically a virtual alias like
  // `https://cardstack.com/base/`), and `id` may come as that form, the
  // resolved real URL or an RRI prefix, so both sides are compared after
  // `virtualNetwork.unresolveURL` folds them onto one form, and nesting is
  // measured in that form too. Untracked: callers that render the answer pair
  // it with a tracked read.
  private knownRealmKey(id: string): string | undefined {
    let vn = this.network.virtualNetwork;
    let normalizedId = vn.unresolveURL(id);
    let best: string | undefined;
    let bestLength = -1;
    for (let key of this.realms.keys()) {
      let normalizedKey = vn.unresolveURL(key);
      if (
        normalizedKey.length > bestLength &&
        this.contains(normalizedKey, normalizedId)
      ) {
        best = key;
        bestLength = normalizedKey.length;
      }
    }
    return best;
  }

  private contains(realm: string, id: string): boolean {
    let paths = this.realmPathsCache.get(realm);
    if (!paths) {
      // Built from the identifier rather than parsed as a URL: a realm key is
      // whatever form the realm was registered under, and only URL-form keys
      // survive `new URL()`. The string overload ensures the trailing slash
      // the URL constructor would have supplied.
      paths = new RealmPaths(ri(realm));
      this.realmPathsCache.set(realm, paths);
    }
    return paths.inRealm(id as RealmResourceIdentifier);
  }

  // By default, this does a tracked read from currentKnownRealms so that your
  // answer can be invalidated if a new realm is discovered. Internally, we also
  // use it untracked to implement the read-through cache.
  private knownRealm(
    url: string | undefined,
    { tracked = true }: { tracked?: boolean } = {},
  ): RealmResource | undefined {
    if (!url) {
      if (tracked) {
        // consume a tracked property to allow invalidation when realms change
        void this.currentKnownRealms.size;
      }
      return undefined;
    }
    let key = this.knownRealmKey(url);
    if (key) {
      return this.realms.get(key);
    }
    if (tracked) {
      this.currentKnownRealms.has(url);
    }
    return undefined;
  }

  // `refused` is passed for a request the realm refused, by the authorization
  // middleware. A caller that signs in on purpose omits it, and always signs
  // in.
  async reauthenticate(
    realmURL: string,
    refused?: RefusedRequest,
  ): Promise<string | undefined> {
    // A site's connect session is never minted here, and a request it was
    // refused for is never retried another way: it is sent again only with
    // the session a renewal replaced it with.
    if (refused && this.boxelConnect.isConnectToken(refused.token)) {
      return await this.boxelConnect.renewedToken(refused.token!);
    }
    // With no Matrix session, signed in or persisted to sign in from, there
    // is no realm session to mint: the caller gets its 401 at once.
    if (!this.matrixService.isLoggedIn && !this.matrixService.persistedUserId) {
      return undefined;
    }
    let inProgress = this.reauthentications.get(realmURL);
    if (inProgress) {
      // Once the sign-in has minted, it subscribes to the realm, which fetches
      // realm info with the new session. A request the realm refuses with
      // that very session, that realm-info request among them, keeps its 401:
      // waiting for the sign-in would leave it waiting on itself.
      if (
        refused &&
        inProgress.minted &&
        refused.token === inProgress.session
      ) {
        return undefined;
      }
      return inProgress.done;
    }
    let retry = false;
    if (refused) {
      // The realm's session has moved on from the one the request carried,
      // so the request replays with it rather than signing in again.
      let current = this.token(realmURL);
      if (current && current !== refused.token) {
        return current;
      }
      let last = this.lastSignIns.get(realmURL);
      if (
        last &&
        last.session === refused.token &&
        this.signInCooldownClock() - last.finishedAt < signInCooldownSec * 1000
      ) {
        // The realm's last sign-in, moments ago, minted no session, or minted
        // the very session this request was refused with. A refused session
        // gets one more sign-in, since the user's permissions may have just
        // changed. After a sign-in that minted nothing, or a second refusal
        // that quick, signing in again would go the same way: the 401 stands.
        if (last.session === undefined || last.retry) {
          return undefined;
        }
        retry = true;
      }
    }

    let deferred = new Deferred<string | undefined>();
    // Every caller that joins this sign-in awaits the deferred and handles
    // its rejection; this keeps a failure nobody joined from also surfacing
    // as an unhandled rejection.
    deferred.promise.catch(() => {});
    let reauthentication: Reauthentication = {
      done: deferred.promise,
      minted: false,
      session: undefined,
    };
    this.reauthentications.set(realmURL, reauthentication);

    // A sign-in that fails is reported to every caller waiting on it, and
    // clears the in-progress entry as one that succeeds does, so the next
    // call signs in afresh rather than waiting on this one. A sign-in whose
    // realm info the realm refuses fails too.
    try {
      let resource = this.getOrCreateRealmResource(realmURL);
      // Only this realm's session is discarded; every other realm's stays.
      resource.clearRealmSession();
      await resource.mintSession();
      let result = resource.token;
      reauthentication.minted = true;
      reauthentication.session = result;
      // A sign-in that minted no session has nothing to subscribe with.
      if (result) {
        await resource.subscribe();
      }
      deferred.fulfill(result);
      return result;
    } catch (e) {
      deferred.reject(e);
      throw e;
    } finally {
      this.reauthentications.delete(realmURL);
      this.lastSignIns.set(realmURL, {
        finishedAt: this.signInCooldownClock(),
        session: reauthentication.session,
        retry,
      });
    }
  }

  // The clock sign-in cooldowns are measured on. It is the real clock, as
  // timing reads are (ADR 023 §1.3), so the test clock's pin leaves it
  // running; a test replaces it to move past a cooldown.
  signInCooldownClock(): number {
    return Date.now();
  }

  private createRealmResource(
    realmURL: string,
    token: string | undefined,
  ): RealmResource {
    let resource = new RealmResource(realmURL, token, this);
    setOwner(resource, getOwner(this)!);
    associateDestroyableChild(this, resource);
    return resource;
  }

  // `exact` finds only the realm registered under `realmURL` itself, in any of
  // its identifier forms. Without it the lookup is `knownRealm`'s, and a known
  // realm whose URL merely prefixes `realmURL` is returned — and handed
  // `token` — in its place.
  getOrCreateRealmResource(
    realmURL: string,
    token: string | undefined = undefined,
    { exact = false }: { exact?: boolean } = {},
  ): RealmResource {
    // this should be the only place we do the untracked read. It needs to be
    // untracked so our `this._realms.set` below will not be an assertion.
    let resource = exact
      ? this.registeredRealm(realmURL)
      : this.knownRealm(realmURL, { tracked: false });

    if (resource && !resource?.token && token) {
      resource.token = token;
    }

    if (!resource) {
      resource = this.createRealmResource(realmURL, token);
      this._realms.set(realmURL, resource);
      // A cached answer for an id inside the new realm may name a realm that
      // contains it, which the new realm now takes over from.
      let normalizedRealm = this.network.virtualNetwork.unresolveURL(realmURL);
      for (let id of this.realmOfCache.keys()) {
        if (
          this.contains(
            normalizedRealm,
            this.network.virtualNetwork.unresolveURL(id),
          )
        ) {
          this.realmOfCache.delete(id);
        }
      }
      // only after the set has happened can we safely do the tracked read to
      // establish our depenency.
      this.currentKnownRealms.add(realmURL);
    }
    return resource;
  }

  private registeredRealm(realmURL: string): RealmResource | undefined {
    let vn = this.network.virtualNetwork;
    let identity = vn.unresolveURL(realmURL);
    for (let [key, resource] of this._realms) {
      if (key === realmURL || vn.unresolveURL(key) === identity) {
        return resource;
      }
    }
    return undefined;
  }

  private identifyRealm = task(
    { maxConcurrency: 1, enqueue: true },
    async (url: string): Promise<void> => {
      if (this.knownRealm(url, { tracked: false })) {
        // could have already been discovered while we were queued
        return;
      }
      // Asked as a card document so the realm answers it. A request that
      // accepts anything is answered by the host app's page instead — which
      // names no realm — wherever the realm server also serves the app, as it
      // does on a published site. The realm names itself on every response to
      // this, a card's, a module's and a missing path's alike.
      let response = await this.network.authedFetch(url, {
        method: 'HEAD',
        headers: { Accept: SupportedMimeType.CardJson },
      });
      let realmURL = response.headers.get('x-boxel-realm-url');
      if (realmURL) {
        this.getOrCreateRealmResource(realmURL);
        this.identifyRealmTracker = 0;
      }
    },
  );

  private restoreSessions(): Map<string, RealmResource> {
    let sessions: Map<string, RealmResource> = new Map();
    let tokens = SessionStorage.getAll();
    if (tokens) {
      syncAllTokensToServiceWorker(tokens);
      for (let [realmURL, token] of Object.entries(tokens)) {
        let resource = this.createRealmResource(realmURL, token);
        sessions.set(realmURL, resource);
      }
    }
    return sessions;
  }
}

export {
  tokenRefreshPeriodSec,
  minTokenRefreshIntervalSec,
  maxTokenRefreshBackoffSec,
} from '@cardstack/host/lib/token-refresh-schedule';

export function claimsFromRawToken(rawToken: string): JWTPayload {
  let [_header, payload] = rawToken.split('.');
  return JSON.parse(atob(payload)) as JWTPayload;
}

let SessionStorage = {
  getAll(): Record<string, string> | undefined {
    return readRealmSessions();
  },
  persist(realmURL: string, token: string | undefined) {
    let session = { ...(readRealmSessions() ?? {}) };
    if (session[realmURL] !== token) {
      if (token === undefined) {
        delete session[realmURL];
      } else {
        session[realmURL] = token;
      }
      writeRealmSessions(session);
    }
    syncTokenToServiceWorker(realmURL, token);
  },
  remove(realmURL: string) {
    let session = { ...(readRealmSessions() ?? {}) };
    if (realmURL in session) {
      delete session[realmURL];
      writeRealmSessions(session);
    }
  },
};

declare module '@ember/service' {
  interface Registry {
    realm: RealmService;
  }
}
