import { registerDestructor } from '@ember/destroyable';
import type Owner from '@ember/owner';
import { getOwner } from '@ember/owner';
import type RouterService from '@ember/routing/router-service';
import { debounce } from '@ember/runloop';
import Service, { service } from '@ember/service';
import { buildWaiter } from '@ember/test-waiters';
import { isTesting } from '@embroider/macros';
import { cached, tracked } from '@glimmer/tracking';

import {
  didCancel,
  dropTask,
  rawTimeout,
  restartableTask,
  task,
  timeout,
} from 'ember-concurrency';
import window from 'ember-window-mock';
import { cloneDeep } from 'lodash-es';

import { Filter } from 'matrix-js-sdk';
import {
  type SlidingSync,
  type MSC3575List,
  SlidingSyncEvent,
  SlidingSyncState,
  type MSC3575SlidingSyncResponse,
} from 'matrix-js-sdk/lib/sliding-sync';
import stringify from 'safe-stable-stringify';
import { TrackedMap } from 'tracked-built-ins';
import { v4 as uuidv4 } from 'uuid';

import type {
  LooseCardResource,
  ResolvedCodeRef,
} from '@cardstack/runtime-common';
import {
  aiBotUsername,
  getMatrixServerName,
  submissionBotUsername,
  logger,
  Deferred,
  ri,
  isCardErrorJSONAPI,
  stringifyErrorForLog,
} from '@cardstack/runtime-common';

import { getPromptParts } from '@cardstack/runtime-common/ai';
import { restoreExternalFields } from '@cardstack/runtime-common/ai/external-fields';
import { fetchMatrixMedia } from '@cardstack/runtime-common/ai/matrix-utils';
import {
  type AppBoxelDashboardContent,
  type DashboardAgent,
  dashboardContentKey,
  mergeDashboardContent,
  parseDashboardContent,
} from '@cardstack/runtime-common/dashboard-state';
import { getMatrixUsername } from '@cardstack/runtime-common/matrix-client';

import {
  APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
  APP_BOXEL_TOOL_RESULT_REL_TYPE,
  APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
  APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
  APP_BOXEL_MESSAGE_MSGTYPE,
  APP_BOXEL_ORIGINATING_DEVICE_ID_KEY,
  APP_BOXEL_RESPONSE_STREAM_EVENT_TYPE,
  type AppBoxelResponseStreamContent,
  APP_BOXEL_REALM_EVENT_TYPE,
  APP_BOXEL_REALM_SERVER_EVENT_MSGTYPE,
  APP_BOXEL_REALMS_EVENT_TYPE,
  APP_BOXEL_REALM_EVENT_ROOM_TYPE,
  APP_BOXEL_REALM_SERVERS_EVENT_TYPE,
  REALMS_LIST_UPDATED_EVENT_TYPE,
  APP_BOXEL_WORKSPACE_FAVORITES_EVENT_TYPE,
  APP_BOXEL_CATALOG_REALMS_EVENT_TYPE,
  APP_BOXEL_DASHBOARD_EVENT_TYPE,
  APP_BOXEL_ACTIVE_LLM,
  APP_BOXEL_LLM_MODE,
  DEFAULT_FALLBACK_MODELS,
  APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
  APP_BOXEL_STOP_GENERATING_EVENT_TYPE,
  INITIAL_SLIDING_SYNC_LIST_TIMELINE_LIMIT,
  SLIDING_SYNC_AI_ROOM_LIST_NAME,
  SLIDING_SYNC_AI_ROOM_TIMELINE_LIMIT,
  SLIDING_SYNC_AUTH_ROOM_LIST_NAME,
  SLIDING_SYNC_AUTH_ROOM_TIMELINE_LIMIT,
  SLIDING_SYNC_LIST_RANGE_END,
  SLIDING_SYNC_REALM_EVENT_ROOM_LIST_NAME,
  SLIDING_SYNC_REALM_EVENT_ROOM_LIST_RANGE,
  SLIDING_SYNC_TIMEOUT,
  type LLMMode,
  getToolRequests,
  APP_BOXEL_SYSTEM_CARD_EVENT_TYPE,
} from '@cardstack/runtime-common/matrix-constants';

import { Submodes } from '@cardstack/host/components/submode-switcher';
import ENV from '@cardstack/host/config/environment';

import type IndexController from '@cardstack/host/controllers/index';

import type { TempEvent } from '@cardstack/host/lib/matrix-classes/room';
import Room from '@cardstack/host/lib/matrix-classes/room';
import {
  getRandomBackgroundURL,
  iconURLFor,
  PERSONAL_REALM_ENDPOINT,
} from '@cardstack/host/lib/utils';
import { getMatrixProfile } from '@cardstack/host/resources/matrix-profile';
import { stopWorkerAuthorizingThisTab } from '@cardstack/host/utils/auth-service-worker-registration';
import {
  clearLocalStorage,
  RealmServerSessionLocalStorageKey,
  SessionLocalStorageKey,
} from '@cardstack/host/utils/local-storage-keys';
import type { LoginHandoff } from '@cardstack/host/utils/login-token';
import {
  areSharedSessionsHeld,
  holdSharedSessions,
  releaseSharedSessions,
} from '@cardstack/host/utils/realm-sessions';

// The login type an account switch signs in with (ADR 061).
const HANDOFF_LOGIN_TYPE = 'ai.boxel.login.handoff';

import { isSkillCard } from '../lib/file-def-manager';
import { isMatrixError } from '../lib/matrix-utils';
import { pickableModelIds, usedLLMsFromEvents } from '../lib/pickable-models';
import { decideRoomInvite } from '../lib/room-invite-policy';
import {
  appRootURL,
  clearRedirectGuard,
  framing,
  secureAddAccountURL,
  secureSignOutURL,
  secureSwitchAccountURL,
} from '../lib/secure-sign-in';
import { getSkillSourceTools, loadSkillSource } from '../lib/skill-tools';
import { getUniqueValidToolDefinitions } from '../lib/tool-definitions';
import { skillsIndexId } from '../lib/utils';
import { withTimeout } from '../lib/with-timeout';
import { importResource } from '../resources/import';

import { getRoom } from '../resources/room';

import type { RoomResource } from '../resources/room';
import type CardService from './card-service';
import type ClientTelemetryService from './client-telemetry';
import type LoaderService from './loader-service';
import type LocalPersistenceService from './local-persistence-service';
import type {
  PendingSendStatus,
  StoredPendingFile,
} from './local-persistence-service';
import type LoggerService from './logger-service';
import type MatrixSDKLoader from './matrix-sdk-loader';
import type { ExtendedClient, ExtendedMatrixSDK } from './matrix-sdk-loader';
import type MessageService from './message-service';
import type NetworkService from './network';
import type { SerializedState as OperatorModeSerializedState } from './operator-mode-state-service';
import type RealmService from './realm';
import type RealmServerService from './realm-server';
import type SessionService from './session';
import type StoreService from './store';
import type ToolService from './tool-service';
import type * as CardAPI from '@cardstack/base/card-api';
import type { BaseDef, CardDef } from '@cardstack/base/card-api';
import type {
  CardForAttachmentCard,
  FileForAttachmentCard,
} from '@cardstack/base/command';
import type { FileDef } from '@cardstack/base/file-api';
import type * as FileAPI from '@cardstack/base/file-api';
import type {
  ActiveLLMEvent,
  BoxelContext,
  BotTriggerContent,
  CardMessageContent,
  MatrixEvent as DiscreteMatrixEvent,
  ToolResultWithNoOutputContent,
  ToolResultWithOutputContent,
  RealmEventContent,
  ToolResultStatus,
} from '@cardstack/base/matrix-event';
import type * as SkillModule from '@cardstack/base/skill';
import type { SystemCard } from '@cardstack/base/system-card';
import type { MatrixClient } from 'matrix-js-sdk';
import type {
  LoginResponse,
  MatrixEvent,
  RoomMember,
  EmittedEvents,
} from 'matrix-js-sdk';

import type * as MatrixSDK from 'matrix-js-sdk';

const { matrixURL } = ENV;

// Where the homeserver serves room media: the authenticated endpoint uploads
// resolve to, and the legacy one.
const ROOM_MEDIA_DOWNLOAD_PATHS = [
  '/_matrix/client/v1/media/download/',
  '/_matrix/media/v3/download/',
];
const STATE_EVENTS_OF_INTEREST = ['m.room.create', 'm.room.name'];
// Backoff for retrying trusted servers that were unreachable at boot. Bounded
// so a persistently-down server doesn't spin forever.
const UNREACHABLE_RETRY_INTERVAL_MS = 10_000;
const MAX_UNREACHABLE_RETRY_ATTEMPTS = 6;
// How long logout waits for pending card saves before signing out anyway.
const LOGOUT_SAVE_FLUSH_TIMEOUT_MS = 5_000;
// How long an interrupted boot waits before booting again. Long enough for a
// page that is being left to be gone by then.
const INTERRUPTED_BOOT_RETRY_MS = 5_000;

// Whether a request failed because no server answered it, which says nothing
// about the session. The Matrix SDK wraps that failure in a `ConnectionError`.
// The app's own requests reject with `fetch`'s TypeError, which only its
// message, in Chromium's, Firefox's and Safari's words, tells from a bug's.
function isUnansweredRequest(e: unknown): boolean {
  return (
    e instanceof Error &&
    (e.name === 'ConnectionError' ||
      (e.name === 'TypeError' &&
        /^(Failed to fetch|NetworkError when attempting|Load failed)/.test(
          e.message,
        )))
  );
}
// How long a room state read or write may take. It holds the room's lock, so
// one that never answers would block every later write to the room. Giving up on
// a write doesn't cancel it on the server: it can still land after a newer one,
// and the room then stays on the older value.
const STATE_EVENT_TIMEOUT_MS = 10_000;

// Whether Get started's steps are open, and if so minimized.
type GetStartedSteps = Pick<
  AppBoxelDashboardContent,
  'onboardingOpen' | 'onboardingMinimized'
>;

const realmEventsLogger = logger('realm:events');

// A sign-in is the stretch of app work `settled()` is most likely to resolve in
// the middle of. The sign-in button performs an ember-concurrency task and
// ember-concurrency carries no `@ember/test-waiters` integration, so the task
// itself is invisible; and the boot that task awaits is only held in stretches,
// because the matrix client is built without a `fetchFn` and its calls
// therefore bypass the `fetcher` waiter that covers the app's own requests.
// This waiter spans those gaps, from the credential exchange through to the
// router refresh that ends the boot. Compiles to a no-op outside a debug build.
const signInWaiter = buildWaiter('matrix-service:sign-in');
// Timeline events are drained on a debounce, which the run loop holds, but the
// drain itself is async: it decrypts each event, adds it to its room, and
// queues tool requests for the tool service. This waiter holds `settled()`
// across that body, so a test that delivers an event and settles sees the
// room with it. It ends in a `finally`, whether the drain succeeds or throws.
const timelineDrainWaiter = buildWaiter('matrix-service:timeline-drain');
// The boot doesn't wait for the AI system card. Code that acts on the card
// waits through `systemCardReady`, and this waiter holds `settled()` until each
// load of the card ends, so a test that settles sees the card too.
const systemCardWaiter = buildWaiter('matrix-service:system-card');

// Bound on the test-only `postLoginCompleted` transition record below. A boot
// records one →true and a teardown one →false, so a handful of entries covers
// even a re-entrant boot; keeping the most recent dozen is ample.
const MAX_POST_LOGIN_TRANSITIONS = 12;

// Thrown by switchAccount so the caller can tell a non-destructive redemption
// failure (the outgoing account is untouched) from a boot failure that happens
// after this browser has dropped the outgoing account's session.
export class AccountSwitchError extends Error {
  constructor(
    readonly phase: 'redeem' | 'boot',
    readonly originalError: unknown,
  ) {
    super(`account switch failed during ${phase}`);
  }
}

export default class MatrixService extends Service {
  @service declare private loaderService: LoaderService;
  @service declare private loggerService: LoggerService;
  @service declare private cardService: CardService;
  @service declare private clientTelemetry: ClientTelemetryService;
  @service declare private toolService: ToolService;
  @service declare private realm: RealmService;
  @service declare private matrixSdkLoader: MatrixSDKLoader;
  @service declare private messageService: MessageService;
  @service declare private realmServer: RealmServerService;
  @service declare private router: RouterService;
  @service declare private session: SessionService;
  @service declare private network: NetworkService;
  @service declare private store: StoreService;
  @service declare private localPersistenceService: LocalPersistenceService;
  @tracked private _client: ExtendedClient | undefined;
  // Set while a sign-out the user asked for is on its way to the secure
  // origin, so the signed-out page says so rather than sending them to sign
  // in.
  @tracked isSigningOutToSecureOrigin = false;
  // The account another tab switched this browser to, once this tab has seen
  // it (ADR 060 §1.3). This tab then acts as nobody, and its UI says so.
  @tracked otherTabAccount: string | undefined;
  // "Post-login boot completed" now lives on SessionService as the single
  // tracked authority (`session.isAuthenticated`). MatrixService is its only
  // writer (via setPostLoginCompleted); everyone else reads it.
  // Test-only provenance for the intermittent cold-boot "operator-mode renders
  // the login form" flake: a bounded record of every `postLoginCompleted`
  // transition (direction + reason + wall-clock + stack). The CI console output
  // is a rolling buffer that evicts the causal reset before the post-timeout
  // diagnostic runs, so this structured record — sampled into that diagnostic
  // (see host tests/helpers/setup.ts) — survives to name which caller flipped
  // the flag and when. Written only under `isTesting()`; never in production.
  #postLoginTransitions: {
    to: boolean;
    reason: string;
    atMs: number;
    stack: string;
  }[] = [];
  // When true, `app.boxel.realm-servers` is the authoritative source of
  // the user's realm list and `app.boxel.realms` events are ignored for
  // `setAvailableRealmIdentifiers`. Set during boot from whether that key
  // has content, and flipped on by the realm-servers listener if the key
  // gains content at runtime. Login-related side effects (`loginToRealms`,
  // `loadMoreAuthRooms`) still run regardless.
  private trustedRealmServersAuthoritative = false;
  // Sticky for the lifetime of this instance once a boot assembles from the
  // legacy `app.boxel.realms` list. Keeps later start() calls on the legacy
  // path even after the lazy migration writes `app.boxel.realm-servers`, so
  // the migration only takes effect on the next fresh session. Reset by
  // resetState() so a logout/login re-evaluates against the persisted key.
  private bootedFromLegacyRealmsList = false;
  @tracked private _currentRoomId: string | undefined;
  @tracked private timelineLoadingState: Map<string, boolean> =
    new TrackedMap();

  @tracked private storage: Storage | undefined;
  @tracked workspaceFavorites: string[] = [];
  @tracked dashboardState: AppBoxelDashboardContent = {};
  @tracked private pendingDashboardAgentPick:
    | { agent: DashboardAgent }
    | undefined;
  private pendingGetStartedSteps: GetStartedSteps | undefined;

  profile = getMatrixProfile(this, () => this.userId);

  private roomDataMap: TrackedMap<string, Room> = new TrackedMap();
  private startedAtTs = -1;

  // TODO This seems very bad. we should not be sharing Resources with anyone that
  // wants one--resources are tied to the lifetime of their owner, who knows
  // which owner made these and who is consuming these. we need to refactor this out..
  roomResourcesCache: TrackedMap<string, RoomResource> = new TrackedMap();
  canceledActionMessageIdByRoom: TrackedMap<string, string> = new TrackedMap();
  messagesToSend: TrackedMap<string, string | undefined> = new TrackedMap();
  cardsToSend: TrackedMap<string, string[] | undefined> = new TrackedMap();
  filesToSend: TrackedMap<string, FileDef[] | undefined> = new TrackedMap();
  failedToolState: TrackedMap<string, Error> = new TrackedMap();
  reasoningExpandedState: TrackedMap<string, boolean> = new TrackedMap();
  flushTimeline: Promise<void> | undefined;
  flushMembership: Promise<void> | undefined;
  flushRoomState: Promise<void> | undefined;
  private roomMembershipQueue: { event: MatrixEvent; member: RoomMember }[] =
    [];
  private timelineQueue: { event: MatrixEvent; oldEventId?: string }[] = [];
  private roomStateQueue: MatrixSDK.RoomState[] = [];
  // The newest `start()`, for an older one it replaced to wait for.
  #latestStart: Deferred<void> | undefined;
  #ready: Promise<void>;
  #clientReadyDeferred = new Deferred<void>();
  #matrixSDK: ExtendedMatrixSDK | undefined;
  #eventBindings: [EmittedEvents, (...arg: any[]) => void][] | undefined;
  // Whether the realm-server `realms-list-updated` subscription has been wired.
  // The subscription lives on RealmServerService and survives logout (see
  // RealmServerService.resetState), so it is wired once per app lifetime and is
  // deliberately not cleared by resetState().
  #realmsListUpdatedSubscribed = false;
  currentUserEventReadReceipts: TrackedMap<string, { readAt: Date }> =
    new TrackedMap();

  private slidingSync: SlidingSync | undefined;
  private aiRoomIds: Set<string> = new Set();
  private restoredDraftRooms = new Set<string>();
  private hydratedPendingSendRooms = new Set<string>();
  // The client ids of the messages this tab sent. Another tab or device of
  // the same user sends as the same author, so the author alone can't tell
  // a message the reader just sent here from one sent elsewhere.
  private sentClientGeneratedIds = new Set<string>();
  @tracked private _isLoadingMoreAIRooms = false;
  private initialSyncCompleted = false;
  private initialSyncCompletedDeferred = new Deferred<void>();
  private roomsWaitingForSync: Map<string, Deferred<void>> = new Map();
  @tracked private _systemCard: SystemCard | undefined;
  @tracked private _systemCardLoadFailed = false;
  private _userChoiceId: string | undefined;
  private _systemCardInvalidationUnsub: (() => void) | undefined;
  // Sticky "the active SystemCard was deleted in-session" signal. Bridges the
  // synchronous failure detection in `onSystemCardInvalidated` with the
  // asynchronous re-entry into `setSystemCard(undefined)` from the matrix
  // account-data echo. Cleared whenever `setSystemCard` resolves a card.
  private _systemCardWasLost = false;
  agentId: string | undefined;

  constructor(owner: Owner) {
    super(owner);
    // MatrixService is the session orchestrator, not a participant: it drives
    // the SessionService broadcasts (notifySessionStarted/notifySessionEnded)
    // rather than registering to receive them. Its own teardown runs via
    // logout()'s `finally { this.resetState() }` and test teardown, so it is
    // never double-reset by the participant registry.
    this.setLoggerLevelFromEnvironment();
    this.setAgentId();
    this.#ready = this.loadState.perform();
    registerDestructor(this, () => this.teardownClient());
    registerDestructor(this, () => releaseSharedSessions());
    if (ENV.featureFlags?.ACCOUNT_SWITCHER) {
      window.addEventListener('storage', this.onStoredAuthChange);
      registerDestructor(this, () => {
        window.removeEventListener('storage', this.onStoredAuthChange);
      });
    }
  }

  // Another tab switched accounts: the session stored in this browser is now
  // another account's, and that tab asked the Matrix server to sign out the
  // device this tab acts with. This tab stops its Matrix client and refuses
  // every request that carries the old account's realm sessions, which it also
  // stops writing over the new account's (`holdSharedSessions`), and the auth
  // service worker stops authorizing its requests, so it makes no further
  // request as the old account. Its UI shows a notice that offers to reload
  // (ADR 060 §1.3). It never reloads on its own, so nothing typed is lost
  // unseen.
  private onStoredAuthChange = (event: StorageEvent) => {
    if (event.key !== 'auth' || !event.newValue) {
      return;
    }
    let user: unknown;
    try {
      user = JSON.parse(event.newValue)?.user_id;
    } catch {
      return;
    }
    if (typeof user !== 'string') {
      return;
    }
    // Already held: the alert names whichever account the browser is on now,
    // this tab's own included, since this tab has stopped its client and still
    // has to reload.
    if (this.otherTabAccount) {
      this.otherTabAccount = user;
      return;
    }
    // Before the Matrix SDK has loaded there is no account to compare with.
    let current = this.loadedUserId;
    if (!current || user === current) {
      return;
    }
    this.holdForOtherAccount(user);
  };

  // Another tab may have switched accounts without this tab having heard of it
  // yet. Holds this tab if so, and says whether it is held.
  private holdIfAccountChanged(): boolean {
    let storedUser = this.persistedUserId;
    if (
      !this.otherTabAccount &&
      storedUser &&
      storedUser !== this.loadedUserId
    ) {
      this.holdForOtherAccount(storedUser);
    }
    return Boolean(this.otherTabAccount);
  }

  private holdForOtherAccount(user: string) {
    holdSharedSessions();
    stopWorkerAuthorizingThisTab();
    this.otherTabAccount = user;
    this.teardownClient();
  }

  setMessageToSend(roomId: string, message: string | undefined) {
    this.ensureMessageDraftRestored(roomId);
    if (message === undefined) {
      this.messagesToSend.delete(roomId);
    } else {
      this.messagesToSend.set(roomId, message);
    }
    this.localPersistenceService.setMessageDraft(roomId, message);
  }

  getMessageToSend(roomId: string) {
    this.ensureMessageDraftRestored(roomId);
    return this.messagesToSend.get(roomId);
  }

  setCardsToSend(roomId: string, cardIds: string[] | undefined) {
    this.ensureMessageDraftRestored(roomId);
    let sanitized = cardIds?.filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
    if (sanitized && sanitized.length > 0) {
      this.cardsToSend.set(roomId, [...new Set(sanitized)]);
    } else {
      this.cardsToSend.delete(roomId);
      sanitized = undefined;
    }
    this.localPersistenceService.setAttachedCardIds(roomId, sanitized);
  }

  getCardsToSend(roomId: string) {
    this.ensureMessageDraftRestored(roomId);
    return this.cardsToSend.get(roomId);
  }

  setFilesToSend(roomId: string, files: FileDef[] | undefined) {
    this.ensureMessageDraftRestored(roomId);
    let nextFiles = files && files.length > 0 ? [...files] : undefined;
    if (nextFiles) {
      this.filesToSend.set(roomId, nextFiles);
    } else {
      this.filesToSend.delete(roomId);
    }
    this.localPersistenceService.setAttachedFiles(
      roomId,
      nextFiles?.map((file) => file.serialize()),
    );
  }

  getFilesToSend(roomId: string) {
    this.ensureMessageDraftRestored(roomId);
    return this.filesToSend.get(roomId);
  }

  private setAgentId() {
    this.agentId = this.localPersistenceService.getAgentId();
  }

  private setLoggerLevelFromEnvironment() {
    // This will pick up the level if it's in LOG_LEVELS
    logger('matrix');
  }

  private addEventReadReceipt(eventId: string, receipt: { readAt: Date }) {
    if (isTesting()) {
      console.log(`[read-receipt-trace] arrived event=${eventId}`);
    }
    this.currentUserEventReadReceipts.set(eventId, receipt);
  }

  get currentRoomId(): string | undefined {
    return this._currentRoomId;
  }

  set currentRoomId(value: string | undefined) {
    this._currentRoomId = value;
    if (value) {
      this.loadAllTimelineEvents(value);
    }

    this.localPersistenceService.setCurrentRoomId(value);
  }

  get ready() {
    return this.#ready;
  }

  private cardAPIModule = importResource(
    this,
    () => '@cardstack/base/card-api',
  );

  private fileAPIModule = importResource(
    this,
    () => '@cardstack/base/file-api',
  );

  private loadState = task(async () => {
    if (isTesting())
      console.warn('[start-phase] loadState:requestStorageAccess');
    await this.requestStorageAccess();
    if (isTesting()) console.warn('[start-phase] loadState:loadSDK');
    await this.loadSDK();
    if (isTesting()) console.warn('[start-phase] loadState:done');
  });

  private get inIframe() {
    return !isTesting() && window.top !== window.self;
  }

  async requestStorageAccess() {
    if (this.inIframe) {
      this.storage = await getStorage();
    } else {
      this.storage = window.localStorage;
    }

    return this.storage;
  }

  // A tab another tab switched away from writes no `auth` over the new
  // account's (`holdSharedSessions`), as when the switch lands while this tab
  // is booting.
  private saveAuth(auth: LoginResponse) {
    if (areSharedSessionsHeld()) {
      return;
    }
    this.storage?.setItem('auth', JSON.stringify(auth));
  }

  private getAuth(): LoginResponse | undefined {
    let auth = this.storage?.getItem('auth');
    if (!auth) {
      return;
    }
    return JSON.parse(auth) as LoginResponse;
  }

  private async loadSDK() {
    await this.cardAPIModule.loaded;
    await this.fileAPIModule.loaded;
    // The matrix SDK is VERY big so we only load it when we need it
    this.#matrixSDK = await this.matrixSdkLoader.load();
    this._client = this.matrixSDK.createClient({
      baseUrl: matrixURL,
    });
    this.#clientReadyDeferred.fulfill();

    // building the event bindings like this so that we can consistently bind
    // and unbind these events programmatically--this way if we add a new event
    // we won't forget to unbind it.

    this.#eventBindings = [
      [this.matrixSDK.RoomMemberEvent.Membership, this.onMembership],
      [this.matrixSDK.RoomEvent.Timeline, this.onTimeline],
      [this.matrixSDK.RoomEvent.LocalEchoUpdated, this.onUpdateEventStatus],
      [this.matrixSDK.RoomEvent.Receipt, this.onReceipt],
      [this.matrixSDK.ClientEvent.ToDeviceEvent, this.onToDeviceEvent],
      [this.matrixSDK.RoomStateEvent.Update, this.onRoomStateUpdate],
      [
        this.matrixSDK.ClientEvent.AccountData,
        async (e) => {
          switch (e.event.type) {
            case APP_BOXEL_REALMS_EVENT_TYPE: {
              let legacyRealms = e.event.content.realms as string[];
              // When `app.boxel.realm-servers` is the source of truth,
              // ignore the realm-list payload here — otherwise the
              // initial-sync re-emission of this event would overwrite the
              // trusted-servers boot result. Side effects below still run
              // so post-login realm authentication isn't dropped.
              if (!this.trustedRealmServersAuthoritative) {
                await this.realmServer.setAvailableRealmIdentifiers(
                  legacyRealms.map(ri),
                );
              }
              // Only do this after we've completed our overall login
              if (this.session.isAuthenticated) {
                await this.loginToRealms();
                await this.loadMoreAuthRooms(legacyRealms);
              }
              break;
            }
            case APP_BOXEL_REALM_SERVERS_EVENT_TYPE: {
              // A session that booted from the legacy `app.boxel.realms` list
              // stays on the legacy path for the lifetime of this instance
              // (see `bootedFromLegacyRealmsList` in start()). The boot-time
              // lazy migration writes `app.boxel.realm-servers`, and that write
              // echoes back here — both synchronously and again when
              // startClient()'s initial sync re-emits account data. Ignoring
              // these keeps the migrated key from re-running trusted-servers
              // assembly mid-boot and overwriting the legacy-assembled realm
              // list; the new key only takes effect on the next fresh session.
              if (this.bootedFromLegacyRealmsList) {
                break;
              }
              let realmServers = e.event.content.realmServers as string[];
              this.trustedRealmServersAuthoritative = realmServers.length > 0;
              if (this.trustedRealmServersAuthoritative) {
                // A server-pushed account-data event must not crash the app:
                // assembly can reject (e.g. fetchUserRealmsFromTrustedServers
                // refuses a list that isn't this user's own realm server) and
                // an async event handler that throws surfaces as an unhandled
                // rejection. The authoritative, fail-loud assembly runs at
                // start(); here we log and leave the available-realms list as
                // it was.
                try {
                  await this.applyTrustedRealmServersAccountData(realmServers);
                } catch (err) {
                  console.error(
                    'Failed to assemble realms from trusted servers in app.boxel.realm-servers account data',
                    err,
                  );
                }
              }
              break;
            }
            case APP_BOXEL_SYSTEM_CARD_EVENT_TYPE:
              await this.setSystemCard(e.event.content.id);
              break;
            // Keeps the Catalogs section in step when another tab or device
            // changes which public realms the user added to it.
            case APP_BOXEL_CATALOG_REALMS_EVENT_TYPE:
              this.realmServer.setUserCatalogRealmIdentifiers(
                (e.event.content.realms as string[] | undefined) ?? [],
              );
              break;
            // Onboarding and agent setup progress follow the user across tabs.
            case APP_BOXEL_DASHBOARD_EVENT_TYPE: {
              // The echo of this tab's own write is already shown. When a
              // later write of this tab has been shown since, the echo is
              // stale and would step the state back until the later echo
              // follows. Anything else is another tab's write.
              let key = dashboardContentKey(e.event.content);
              let index = this.dashboardEchoesPending.indexOf(key);
              if (index >= 0) {
                this.dashboardEchoesPending.splice(0, index + 1);
                if (this.dashboardEchoesPending.length > 0) {
                  break;
                }
              }
              this.dashboardState = parseDashboardContent(e.event.content);
              break;
            }
          }
        },
      ],
    ];
  }

  get isLoggedIn() {
    return this._client?.isLoggedIn() === true && this.session.isAuthenticated;
  }

  // True when there's persisted auth to boot from but the post-login boot never
  // finished (or was undone). `start()` sets `postLoginCompleted`, and the index
  // route only calls `start()` once, so if `postLoginCompleted` is cleared
  // afterward — a `resetState()` racing a re-navigation — nothing re-establishes
  // the session and the route would strand the app on the login form. A route
  // that sees this can re-run `start()` to recover; `start()` re-derives the
  // client from the persisted auth, so it recovers even when `resetState()` left
  // a bare (logged-out) client behind. A genuine logout clears the persisted
  // auth, so this stays false there. The index route reads this on every model
  // refresh, so it only tests for the auth key's presence — the value is never
  // parsed here.
  get needsPostLoginRecovery() {
    return (
      !this.session.isAuthenticated && Boolean(this.storage?.getItem('auth'))
    );
  }

  // Who the persisted auth belongs to, readable without booting a client — so a
  // route outside the authenticated app (e.g. the CLI authorization page) can
  // tell whose account this browser last signed in as. Deliberately narrower
  // than `getAuth()`: knowing the user id shouldn't come with the ability to
  // read the persisted access token.
  get persistedUserId(): string | undefined {
    return this.getAuth()?.user_id;
  }

  // Test-only diagnostic for the intermittent "operator-mode renders the login
  // form" flake: names which precondition of `isLoggedIn` is unmet when a route
  // decides to render <Auth/>, plus a compact tail of the `postLoginCompleted`
  // transitions that got it there. No production caller.
  get loginReadinessDebug() {
    let now = Date.now();
    return {
      authPresent: Boolean(this.getAuth()),
      clientExists: Boolean(this._client),
      clientLoggedIn: this._client?.isLoggedIn() === true,
      postLoginCompleted: this.session.isAuthenticated,
      postLoginTransitions: this.#postLoginTransitions.map(
        (t) =>
          `${t.to ? '→true' : '→false'}(${t.reason}, ${now - t.atMs}ms ago)`,
      ),
    };
  }

  // Full `postLoginCompleted` transition provenance, with stacks, for the
  // eviction-proof timeout diagnostic. `msAgo` is computed at read time so it
  // stays meaningful after a snapshot survives owner teardown. Test-only.
  get postLoginTransitionsDebug() {
    let now = Date.now();
    return this.#postLoginTransitions.map((t) => ({
      to: t.to,
      reason: t.reason,
      msAgo: now - t.atMs,
      stack: t.stack,
    }));
  }

  // Route every `postLoginCompleted` write through here so the transition
  // record above captures which caller flipped it and when. The recording is
  // `isTesting()`-gated, so in production this is just the field assignment —
  // no runtime behavior change.
  private setPostLoginCompleted(value: boolean, reason: string) {
    if (isTesting()) {
      this.#postLoginTransitions.push({
        to: value,
        reason,
        atMs: Date.now(),
        stack: new Error().stack ?? '<no stack>',
      });
      if (this.#postLoginTransitions.length > MAX_POST_LOGIN_TRANSITIONS) {
        this.#postLoginTransitions.shift();
      }
    }
    this.session.isAuthenticated = value;
  }

  // Test-only diagnostic exposing which boot path the current session is on.
  // A legacy-booted session must stay non-authoritative even after the lazy
  // migration writes `app.boxel.realm-servers` and that write echoes back
  // through the AccountData listener. No production caller.
  get bootAssemblyDebug() {
    return {
      trustedRealmServersAuthoritative: this.trustedRealmServersAuthoritative,
      bootedFromLegacyRealmsList: this.bootedFromLegacyRealmsList,
    };
  }

  private get client() {
    if (!this._client) {
      throw new Error(`cannot use matrix client before matrix SDK has loaded`);
    }
    return this._client;
  }

  get userId() {
    return this.client.getUserId();
  }

  // The signed-in user's id, or nothing before the Matrix SDK has loaded:
  // for a template that asks "is this mine?" before there is a client.
  get loadedUserId(): string | undefined {
    return this._client?.getUserId() ?? undefined;
  }

  // Handed to the frame on the secure origin that changes this account's
  // password or email, which makes those requests itself.
  get accessToken(): string | undefined {
    return this.client.getAccessToken() ?? undefined;
  }

  get aiBotUserId() {
    let server = getMatrixServerName(this.userId!);
    return `@${aiBotUsername}:${server}`;
  }

  get submissionBotUserId() {
    let server = getMatrixServerName(this.userId!);
    return `@${submissionBotUsername}:${server}`;
  }

  getFullUserId(username: string) {
    if (username.includes(':')) {
      return username;
    }
    let server = this.userId ? getMatrixServerName(this.userId) : undefined;
    if (!server) {
      throw new Error('Matrix server is unavailable for user id');
    }
    let localpart = username.startsWith('@') ? username.slice(1) : username;
    return `@${localpart}:${server}`;
  }

  async isUserInRoom(roomId: string, userId: string) {
    try {
      let state = await this.getStateEvent(roomId, 'm.room.member', userId);
      return state?.membership === 'invite' || state?.membership === 'join';
    } catch (_error) {
      return false;
    }
  }

  get userName() {
    return this.userId ? getMatrixUsername(this.userId) : null;
  }

  get cardAPI() {
    if (this.cardAPIModule.error) {
      throw new Error(
        `Error loading Card API: ${JSON.stringify(this.cardAPIModule.error)}`,
      );
    }
    if (!this.cardAPIModule.module) {
      throw new Error(
        `bug: Card API has not loaded yet--make sure to await this.loaded before using the api`,
      );
    }
    return this.cardAPIModule.module as typeof CardAPI;
  }

  get fileAPI() {
    if (this.fileAPIModule.error) {
      throw new Error(
        `Error loading File API: ${JSON.stringify(this.fileAPIModule.error)}`,
      );
    }
    if (!this.fileAPIModule.module) {
      throw new Error(
        `bug: File API has not loaded yet--make sure to await this.loaded before using the api`,
      );
    }
    return this.fileAPIModule.module as typeof FileAPI;
  }

  private get matrixSDK() {
    if (!this.#matrixSDK) {
      throw new Error(`cannot use matrix SDK before it has loaded`);
    }
    return this.#matrixSDK;
  }

  get privateChatPreset() {
    return this.matrixSDK.Preset.PrivateChat;
  }

  get aiBotPowerLevel() {
    return 50; // this is required to set the room name
  }

  async waitForInitialSync() {
    await this.initialSyncCompletedDeferred.promise;
  }

  get flushAll() {
    return Promise.all([
      this.flushMembership ?? Promise.resolve(),
      this.flushTimeline ?? Promise.resolve(),
      this.flushRoomState ?? Promise.resolve(),
    ]);
  }

  // `skipIndexTransition` suppresses the index-root transition at the end: the
  // account-switch flow logs out only to immediately establish a new session,
  // so the caller owns the navigation that follows and must not have its
  // in-flight transition aborted (nor the URL's deep-link params overwritten
  // with the workspace-chooser state).
  async logout(opts?: {
    skipIndexTransition?: true;
    // The session to sign out on the Matrix server in place of the live
    // client's. The request is sent, but not waited for: `onError` hears of a
    // failure.
    serverLogout?: { auth: LoginResponse; onError: (e: unknown) => void };
    // An account switch the secure origin marked as one keeps the outgoing
    // account's secure window sessions (ADR 005 §1.6).
    keepSecureWindows?: true;
  }) {
    // Card edits still waiting to be saved are sent while the session can
    // still authenticate them, with a bound so a slow realm can't hold up
    // signing out. Nothing to send keeps logout synchronous up to the network
    // logout below.
    if (this.store.hasUnsavedEdits) {
      await this.store.flushSaves({ timeoutMs: LOGOUT_SAVE_FLUSH_TIMEOUT_MS });
    }
    // Which session to revoke server-side, decoupled from `this._client`. During
    // an account switch the live client has already been rewritten to the
    // incoming account's token by loginWithToken(), and the outgoing account was
    // never booted here — so the only way to log it out server-side is a
    // throwaway client built from its captured auth.
    let client = opts?.serverLogout
      ? this.clientToSignOut(opts.serverLogout.auth)
      : this._client;
    let didResetState = false;
    try {
      // Signing out of the app signs the user out of key management too: the
      // secure windows bound to the outgoing session's Matrix device. Started
      // first, while the realm-server session is still the outgoing
      // account's; it is never awaited, so it can't delay sign-out.
      if (!opts?.keepSecureWindows) {
        this.realmServer.endSecureWindowSessions(
          client?.getDeviceId() ?? undefined,
        );
      }
      // Logout should synchronously move the app into a logged-out state.
      // Waiting on background Matrix flush promises first can leave the
      // authenticated shell visible for an arbitrarily long time.
      this.clearAuth();
      if (isTesting() && this.session.isAuthenticated) {
        console.warn(
          '[login-diag] postLoginCompleted reset to false via logout()\n' +
            new Error().stack,
        );
      }
      this.setPostLoginCompleted(false, 'logout');
      // Logout is the explicit boundary where we forget persisted workspace UI
      // state for the signed-in user. Generic reset paths must stay in-memory
      // only so tests and app reloads do not accidentally wipe durable state.
      // A held tab's logout leaves the shared state, which is the new
      // account's now.
      if (!areSharedSessionsHeld()) {
        clearLocalStorage(window.localStorage);
      }
      this.session.notifySessionEnded();
      this.loaderService.resetSessionBoundary('logout');
      this.unbindEventListeners();
      // Tear down MatrixService's own session state now — synchronously, in the
      // same tick as the participants above — rather than deferring it to the
      // `finally` after the awaited network logout. resetState() stops sliding
      // sync and recreates a fresh anonymous client; deferring it left a window
      // where (a) an in-flight /sync response could run against already-reset
      // participants and (b) a re-login completing during the await would be
      // silently wiped by the deferred reset. The old client is captured in
      // `client` above, so the network logout below is unaffected.
      this.resetState();
      didResetState = true;
      // Sent before the transition below, so a transition that throws can't
      // stop the server-side session from being revoked.
      let serverLogout: Promise<unknown> | undefined = client?.logout(true);
      if (opts?.serverLogout) {
        serverLogout?.catch(opts.serverLogout.onError);
        serverLogout = undefined;
      }
      try {
        if (!opts?.skipIndexTransition) {
          // when user logs out we transition them back to an empty stack with
          // the workspace chooser open. this way we don't inadvertently leak
          // private card id's in the URL
          //
          // This happens before the network logout is awaited. The transition
          // changes route, which renders the login form again from scratch;
          // done after the await, it would clear anything typed into the form
          // that clearAuth() above already put on screen.
          this.router.transitionTo('index-root', {
            queryParams: {
              operatorModeState: stringify({
                stacks: [],
                submode: Submodes.Interact,
                workspaceChooserOpened: true,
              } as OperatorModeSerializedState),
              sid: null,
              clientSecret: null,
            },
          });
        }
      } finally {
        await serverLogout;
      }
    } catch (e) {
      console.log('Error logging out of Matrix', e);
    } finally {
      // Safety net for a synchronous throw before resetState() ran above.
      // Skipped on the normal path so we don't recreate the client twice.
      if (!didResetState) {
        this.resetState();
      }
    }
  }

  // A throwaway client that signs out, on the Matrix server, a session the app
  // isn't running. Plain createClient has no side effects (no
  // setClient/saveAuth) and logout(true) on a never-started client just POSTs
  // /logout. Nothing waits for that request, so `keepalive` lets it finish if
  // the page goes away first.
  private clientToSignOut(auth: LoginResponse) {
    return this.matrixSDK.createClient({
      baseUrl: matrixURL,
      accessToken: auth.access_token,
      userId: auth.user_id,
      deviceId: auth.device_id,
      fetchFn: (resource, init) =>
        globalThis.fetch(resource, { ...init, keepalive: true }),
    });
  }

  // The sign-out the user asks for. The app signs out of its own session
  // first, exactly as `logout()` always does (the service worker's realm
  // tokens included, so the next user's images never carry them), and then
  // sends the user to the secure origin to end its session too. That page
  // goes on to the secure origin's sign-in, which hands the next sign-in back
  // to the app's root. Leaving the app drops any card code that was running.
  //
  // A framed app is never navigated (the secure origin refuses to be framed):
  // it signs out of its own session only, and its signed-out page offers
  // sign-in in a tab of its own.
  //
  // `allAccounts` also signs out of every other account this browser keeps;
  // without it they stay, for the secure origin's sign-in to offer (ADR 005
  // §1.6).
  async signOut({ allAccounts = false }: { allAccounts?: boolean } = {}) {
    if (framing.isFramed()) {
      await this.logout();
      return;
    }
    this.isSigningOutToSecureOrigin = true;
    clearRedirectGuard();
    await this.logout();
    window.location.replace(secureSignOutURL(appRootURL(), { allAccounts }));
  }

  // Sends the user to the secure origin to switch to `user`, one of the
  // accounts this browser keeps, which hands it back to this page in a new
  // page load (ADR 060). Unsaved card edits are sent first, within the time
  // signing out allows. A framed app is never navigated, so it offers no
  // switch.
  async switchToAccount(user: string) {
    await this.leaveForSecureOrigin(secureSwitchAccountURL(user));
  }

  // Sends the user to the secure origin to add another account, which keeps
  // this one there to switch back to.
  async addAccount() {
    await this.leaveForSecureOrigin(
      secureAddAccountURL(this.userId ?? undefined),
    );
  }

  private async leaveForSecureOrigin(url: string) {
    // A tab another tab switched away from only reloads: its unsaved edits
    // can't be sent as the old account, and the account list's frame is a
    // page of its own that the alert can't hold still.
    if (framing.isFramed() || this.otherTabAccount) {
      return;
    }
    if (this.store.hasUnsavedEdits) {
      await this.store.flushSaves({ timeoutMs: LOGOUT_SAVE_FLUSH_TIMEOUT_MS });
    }
    clearRedirectGuard();
    window.location.replace(url);
  }

  // A loginToken next to a session stored in this browser means "switch to the
  // token's account" (`boxel browse --profile B` against a browser signed in as
  // A). Ordered so a bad/expired token is non-destructive:
  //   snapshot A → redeem B (validates the token) → tear down A (sending its
  //   server-side revocation via the snapshot) → boot B.
  // The boot doesn't wait for the revocation's answer, so a slow Matrix server
  // can't hold the switch up (ADR 060 §1.2).
  // Redemption runs first, so a dead token throws before any teardown and the
  // caller stays signed in as A. The snapshot is taken up front because
  // loginWithSsoToken() rewrites the live client's access token in place and
  // logout() clears persisted auth — this is the only point A's session is
  // recoverable for a server-side logout. A token the user confirmed was
  // already redeemed to name its account, so it comes as `redeemed`.
  async switchAccount(
    handoff: LoginHandoff,
    redeemed?: LoginResponse,
  ): Promise<void> {
    await this.ready;
    let previousAuth = this.getAuth();
    if (!previousAuth && redeemed) {
      // Another tab signed out while the user agreed to this account: there
      // is nothing to switch away from, so the session they agreed to boots.
      try {
        await this.start({ auth: redeemed, refreshRoutes: true });
      } catch (e) {
        throw new AccountSwitchError('boot', e);
      }
      return;
    }
    if (!previousAuth) {
      throw new Error(
        `switchAccount requires a persisted session to switch away from`,
      );
    }
    let auth: LoginResponse;
    try {
      auth = redeemed ?? (await this.loginWithSsoToken(handoff));
    } catch (e) {
      // Redemption failed before any teardown, so the current account is still
      // intact and recoverable. Tagged 'redeem' so the caller can show a
      // non-destructive failure page rather than falling to the login form.
      throw new AccountSwitchError('redeem', e);
    }
    if (auth.user_id === previousAuth.user_id) {
      // A token for the account already stored here, as when two tabs signed
      // out together each come back from signing in on the secure origin,
      // switches nothing. The new session boots alongside the stored one,
      // which another tab may be running. Logging the stored one out would
      // sign that tab out, and would end the secure windows this sign-in
      // just came from.
      try {
        await this.start({ auth, refreshRoutes: true });
      } catch (e) {
        throw new AccountSwitchError('boot', e);
      }
      return;
    }
    let bootEnded = new Deferred<void>();
    await this.logout({
      skipIndexTransition: true,
      serverLogout: {
        auth: previousAuth,
        onError: async (e) => {
          if (isMatrixError(e) && e.errcode === 'M_UNKNOWN_TOKEN') {
            // The stored session had already ended.
            return;
          }
          // Client telemetry is off until the new session is up, so an error
          // reported earlier would be lost. When the boot fails, telemetry
          // stays off and the report reaches only the browser console.
          await bootEnded.promise;
          let error = new Error(
            `Could not sign the previous account out of Matrix after an account switch: ${e}`,
          );
          console.error(error);
          this.clientTelemetry.reportCaughtError(error);
        },
      },
      ...(handoff.handoff?.keepWindows
        ? { keepSecureWindows: true as const }
        : {}),
    });
    // logout()/clearLocalStorage leave the outgoing account's realm session
    // tokens; forget them so the incoming account mints its own on boot rather
    // than reusing them and trying to join a session room it was never invited
    // to (a 403 that fails the boot). setClient() during start() re-reads these
    // keys, so clearing them here is enough.
    this.forgetRealmSessionTokens();
    try {
      await this.start({ auth, refreshRoutes: true });
    } catch (e) {
      // Boot failed after the previous account was torn down, so this browser
      // no longer holds its session — tagged 'boot' so the caller falls through
      // to the login form rather than offering "back to your account".
      throw new AccountSwitchError('boot', e);
    } finally {
      bootEnded.fulfill();
    }
  }

  private configureClientWithAuth(auth: LoginResponse) {
    let {
      access_token: accessToken,
      user_id: userId,
      device_id: deviceId,
    } = auth;

    if (!accessToken) {
      throw new Error(
        `Cannot create matrix client from auth that has no access token: ${JSON.stringify(
          auth,
          null,
          2,
        )}`,
      );
    }
    if (!userId) {
      throw new Error(
        `Cannot create matrix client from auth that has no user id: ${JSON.stringify(
          auth,
          null,
          2,
        )}`,
      );
    }
    if (!deviceId) {
      throw new Error(
        `Cannot create matrix client from auth that has no device id: ${JSON.stringify(
          auth,
          null,
          2,
        )}`,
      );
    }

    this._client = this.matrixSDK.createClient({
      baseUrl: matrixURL,
      accessToken,
      userId,
      deviceId,
    });

    this.realm.dropSessionsNotFor(userId);
    this.realmServer.setClient(this.client);
    this.saveAuth(auth);
  }

  public async createPersonalRealmForUser({
    endpoint,
    name,
    iconURL,
    backgroundURL,
  }: {
    endpoint: string;
    name: string;
    iconURL?: string;
    backgroundURL?: string;
  }) {
    let personalRealmURL = await this.realmServer.createRealm({
      endpoint,
      name,
      iconURL,
      backgroundURL,
    });

    await this.appendRealmToAccountData(personalRealmURL.href);
    return personalRealmURL;
  }

  // Whether login auto-provisions a personal workspace for a user who has none.
  // On for any real deployment, off only in tests: `hostedEnvironment` is the
  // realm-server's serve-time environment and is `local` in both the QUnit
  // suite and the matrix e2e host (the realm server only overwrites it when it
  // has a REALM_SENTRY_ENVIRONMENT), so provisioning never fires in tests but
  // does on staging, production, and any self-hosted deployment. A settable
  // field (not a getter) so a test can flip it on and exercise the real
  // start()->provision path.
  autoProvisionPersonalRealm = ENV.hostedEnvironment !== 'local';

  // Fire-and-forget wrapper so boot doesn't block on realm creation and so a
  // re-entrant start() never launches a second one. `dropTask` also lets a test
  // await settled() for the provisioning to finish.
  private ensurePersonalRealmTask = dropTask(async () => {
    await this.ensurePersonalRealmForUserIfMissing();
  });

  // Give the signed-in user a personal workspace when they have none — the case
  // for an account provisioned outside host sign-up (e.g. registered straight
  // on Synapse). Idempotent: `_create-realm` rejects a duplicate with "already
  // exists", which we treat as success.
  async ensurePersonalRealmForUserIfMissing(): Promise<void> {
    // Without a username we can't derive which `/personal/` realm is this
    // user's own, and the server derives ownership from the JWT anyway — skip.
    let username = this.userName;
    if (!username) {
      return;
    }
    // Match the user's *own* personal realm, not anyone's. A `/personal/` realm
    // shared with this user (a grant into someone else's workspace — exactly
    // what this PR's grant machinery enables) must not suppress provisioning.
    // Mirror the server's URL derivation (create-realm.ts): a relative path
    // resolved against the realm server's own (trailing-slash) origin.
    let ownPersonalRealmURL = new URL(
      `${username}/${PERSONAL_REALM_ENDPOINT}/`,
      this.realmServer.url,
    ).href;
    let hasPersonalRealm = this.realmServer.userRealmIdentifiers.some(
      (id) => String(id) === ownPersonalRealmURL,
    );
    if (hasPersonalRealm) {
      return;
    }
    let displayName: string | undefined;
    try {
      displayName = this.userId
        ? (await this.getProfileInfo(this.userId))?.displayname
        : undefined;
    } catch {
      // A profile fetch hiccup must not block provisioning; fall back below.
    }
    let name = displayName ? `${displayName}'s Workspace` : 'My Workspace';
    let iconSeed = displayName ?? 'workspace';
    try {
      await this.createPersonalRealmForUser({
        endpoint: PERSONAL_REALM_ENDPOINT,
        name,
        iconURL: iconURLFor(iconSeed),
        backgroundURL: getRandomBackgroundURL(),
      });
    } catch (e: any) {
      // Idempotency backstop for a race against a concurrent tab or a prior
      // login: `_create-realm` rejects a duplicate endpoint with the phrase
      // "already exists" (realm-server create-realm.ts), which host
      // `createRealm` wraps into the thrown message. The own-URL check above
      // already prevents this in the common case, so this branch is a rarely-
      // hit backstop; treat that one phrase as success and surface anything
      // else.
      if (!String(e?.message ?? '').includes('already exists')) {
        console.error('Failed to provision personal realm on login', e);
      }
    }
  }

  // The realm server edits the list when it keeps one for this user, holding
  // the same lock as its own edits of it, so the two never overlap. Matrix
  // account data has no compare-and-set, so the list written here directly,
  // when the server can't, may still overlap another writer's edit.
  public async appendRealmToAccountData(realmURLString: string) {
    if (
      !(await this.realmServer.editWorkspaceList({ add: [realmURLString] }))
    ) {
      let { realms = [] } =
        ((await this.client.getAccountDataFromServer(
          APP_BOXEL_REALMS_EVENT_TYPE,
        )) as { realms: string[] }) ?? {};

      // A request to the realm server that failed may have added the realm
      // already, so it is added only when it's missing.
      if (!realms.includes(realmURLString)) {
        // Clone the account data instead of using it directly,
        // since mutating the original object would modify the Matrix client’s store
        // and prevent updates from being sent back to the server.
        let newRealms = [...realms, realmURLString];
        await this.client.setAccountData(APP_BOXEL_REALMS_EVENT_TYPE, {
          realms: newRealms,
        });
      }
    }
    // The legacy `app.boxel.realms` write above is persistence only. On a
    // trusted-realm-servers session the in-memory list also holds realms
    // granted via `_realm-auth` that the legacy list never contained, so
    // replacing the list with `newRealms` would drop those realms until the
    // next reload. Merge into the current list instead — prepending, since
    // the list is newest-created-first.
    await this.realmServer.setAvailableRealmIdentifiers([
      ...new Set([
        ri(realmURLString),
        ...this.realmServer.userRealmIdentifiers,
      ]),
    ]);
  }

  // See appendRealmToAccountData for who writes the list.
  public async removeRealmFromAccountData(realmURLString: string) {
    if (
      !(await this.realmServer.editWorkspaceList({ remove: [realmURLString] }))
    ) {
      let { realms = [] } =
        ((await this.client.getAccountDataFromServer(
          APP_BOXEL_REALMS_EVENT_TYPE,
        )) as { realms: string[] }) ?? {};

      let newRealms = realms.filter((realmURL) => realmURL !== realmURLString);
      await this.client.setAccountData(APP_BOXEL_REALMS_EVENT_TYPE, {
        realms: newRealms,
      });
    }
    // Drop only the removed realm from the current in-memory list; see
    // appendRealmToAccountData for why the legacy list can't be used here.
    await this.realmServer.setAvailableRealmIdentifiers(
      this.realmServer.userRealmIdentifiers.filter(
        (realmIdentifier) => realmIdentifier !== ri(realmURLString),
      ),
    );
  }

  public async getRealmServersFromAccountData(): Promise<string[]> {
    let { realmServers = [] } =
      ((await this.client.getAccountDataFromServer(
        APP_BOXEL_REALM_SERVERS_EVENT_TYPE,
      )) as { realmServers: string[] }) ?? {};
    return realmServers;
  }

  public async setRealmServersInAccountData(
    realmServers: string[],
  ): Promise<void> {
    await this.client.setAccountData(APP_BOXEL_REALM_SERVERS_EVENT_TYPE, {
      realmServers,
    });
  }

  public async appendRealmServerToAccountData(
    realmServerURLString: string,
  ): Promise<void> {
    let realmServers = await this.getRealmServersFromAccountData();
    if (realmServers.includes(realmServerURLString)) {
      return;
    }
    await this.setRealmServersInAccountData([
      ...realmServers,
      realmServerURLString,
    ]);
  }

  public async removeRealmServerFromAccountData(
    realmServerURLString: string,
  ): Promise<void> {
    let realmServers = await this.getRealmServersFromAccountData();
    await this.setRealmServersInAccountData(
      realmServers.filter((s) => s !== realmServerURLString),
    );
  }

  public async getWorkspaceFavorites(): Promise<string[]> {
    let { favorites = [] } =
      ((await this.client.getAccountDataFromServer(
        APP_BOXEL_WORKSPACE_FAVORITES_EVENT_TYPE,
      )) as { favorites: string[] }) ?? {};
    return favorites;
  }

  public async addWorkspaceFavorite(realmURL: string): Promise<void> {
    let { favorites = [] } =
      ((await this.client.getAccountDataFromServer(
        APP_BOXEL_WORKSPACE_FAVORITES_EVENT_TYPE,
      )) as { favorites: string[] }) ?? {};

    if (!favorites.includes(realmURL)) {
      let newFavorites = [...favorites, realmURL];
      await this.client.setAccountData(
        APP_BOXEL_WORKSPACE_FAVORITES_EVENT_TYPE,
        { favorites: newFavorites },
      );
      this.workspaceFavorites = newFavorites;
    }
  }

  public async removeWorkspaceFavorite(realmURL: string): Promise<void> {
    let { favorites = [] } =
      ((await this.client.getAccountDataFromServer(
        APP_BOXEL_WORKSPACE_FAVORITES_EVENT_TYPE,
      )) as { favorites: string[] }) ?? {};

    let newFavorites = favorites.filter((url) => url !== realmURL);
    await this.client.setAccountData(APP_BOXEL_WORKSPACE_FAVORITES_EVENT_TYPE, {
      favorites: newFavorites,
    });
    this.workspaceFavorites = newFavorites;
  }

  // Dashboard writes run one at a time, each reading the key from the server,
  // applying its change and writing it back, so a write always sees the one
  // queued before it. They don't go through the sync store or wait for their
  // sync echo, which resolves on any event of the type and never arrives if
  // sync stops. A write from another tab can still be overwritten: account
  // data has no compare-and-set.
  private dashboardWrites: Promise<unknown> = Promise.resolve();
  // Bumped by resetState() so a write queued before logout never lands in
  // the next session.
  private dashboardSession = 0;
  // The content of each write of this tab whose sync echo hasn't arrived, in
  // write order, so the account-data listener can tell a stale echo of an
  // earlier write from another tab's write. An entry is added when its write
  // returns, so a write whose echo arrived first, or never comes because
  // another tab's write superseded it, keeps its entry until the listener
  // matches a later write's echo, or the session ends.
  private dashboardEchoesPending: string[] = [];

  // A failed read must not keep the user from logging in: the state starts
  // empty and the next sync echo or write fills it.
  private async fetchDashboardStateAtBoot(): Promise<unknown> {
    try {
      return await this.client.getAccountDataFromServer(
        APP_BOXEL_DASHBOARD_EVENT_TYPE,
      );
    } catch (e) {
      console.error('Failed to read app.boxel.dashboard account data', e);
      return null;
    }
  }

  // Applies `change` to the stored dashboard state: an object of fields to
  // set, or a function from the stored state to those fields.
  public async updateDashboardState(
    change:
      | Partial<AppBoxelDashboardContent>
      | ((
          stored: AppBoxelDashboardContent,
        ) => Partial<AppBoxelDashboardContent>),
  ): Promise<void> {
    let session = this.dashboardSession;
    let userId = this._client?.getUserId();
    // The client of the session this write was queued in, or nothing once that
    // session has ended: logged out, or switched to another account, which logs
    // in on the same client before logging the old account out. With nobody
    // logged in there is no session, so the write is dropped like one whose
    // session ended.
    let sessionClient = () =>
      userId &&
      session === this.dashboardSession &&
      this._client?.getUserId() === userId
        ? this._client
        : undefined;
    let write = this.dashboardWrites.then(async () => {
      // A write whose session ended is dropped. It resolves rather than
      // rejects, even when the ending cut off its request, since its caller
      // belonged to that session.
      try {
        let client = sessionClient();
        if (!client) {
          return;
        }
        let stored = await client.fetchAccountData(
          APP_BOXEL_DASHBOARD_EVENT_TYPE,
        );
        client = sessionClient();
        if (!client) {
          return;
        }
        let changes =
          typeof change === 'function'
            ? change(parseDashboardContent(stored))
            : change;
        // The ID makes this write's content unique, so its echo can't be
        // mistaken for another tab's write of the same fields, nor the reverse.
        // A tab on a build from before the ID copies it when it writes, so its
        // write that changes nothing can still look like this one's echo.
        let next = {
          ...mergeDashboardContent(stored, changes),
          writeId: uuidv4(),
        };
        await client.setAccountDataRaw(APP_BOXEL_DASHBOARD_EVENT_TYPE, next);
        // Shown right away; the account-data listener then applies whatever
        // syncs after it, including a newer write from another tab.
        if (sessionClient()) {
          this.dashboardEchoesPending.push(dashboardContentKey(next));
          this.dashboardState = parseDashboardContent(next);
        }
      } catch (e) {
        if (sessionClient()) {
          throw e;
        }
      }
    });
    // A failed write must not stall the ones queued behind it; its caller
    // still sees the failure.
    this.dashboardWrites = write.catch(() => undefined);
    return write;
  }

  // The agent the dashboard shows: the latest pick until its save lands, so
  // every picker shows it at once rather than snapping back meanwhile.
  get dashboardAgent(): DashboardAgent | undefined {
    return this.pendingDashboardAgentPick?.agent ?? this.dashboardState.agent;
  }

  // Get started's steps as the dashboard should restore them: this tab's
  // latest choice until its save lands, so a dashboard rendered meanwhile
  // doesn't show the stored state from before the click.
  get getStartedSteps(): GetStartedSteps {
    return (
      this.pendingGetStartedSteps ?? {
        onboardingOpen: this.dashboardState.onboardingOpen,
        onboardingMinimized: this.dashboardState.onboardingMinimized,
      }
    );
  }

  // A dismissal already stored when this write reads the stored state wins,
  // so a choice saved behind it doesn't bring the steps back open after an
  // undo. Account data has no compare-and-set, so another tab's dismissal
  // landing between that read and this write can still be overwritten.
  public async saveGetStartedSteps(steps: GetStartedSteps): Promise<void> {
    let pick = { ...steps };
    this.pendingGetStartedSteps = pick;
    try {
      await this.updateDashboardState((stored) =>
        stored.onboardingDismissed
          ? { onboardingOpen: undefined, onboardingMinimized: undefined }
          : pick,
      );
    } finally {
      if (this.pendingGetStartedSteps === pick) {
        this.pendingGetStartedSteps = undefined;
      }
    }
  }

  // Dismissing closes the steps, whatever choice is still saving.
  public dropPendingGetStartedSteps() {
    this.pendingGetStartedSteps = undefined;
  }

  // Only the latest pick clears the pending one, so an earlier pick's save
  // landing doesn't show that earlier agent again.
  public async pickDashboardAgent(agent: DashboardAgent): Promise<void> {
    let pick = { agent };
    this.pendingDashboardAgentPick = pick;
    try {
      await this.updateDashboardState({ agent });
    } finally {
      if (this.pendingDashboardAgentPick === pick) {
        this.pendingDashboardAgentPick = undefined;
      }
    }
  }

  // Replaces the public realms the user added to the Catalogs section of their
  // dashboard.
  public async setUserCatalogRealms(realmURLs: string[]): Promise<void> {
    await this.client.setAccountData(APP_BOXEL_CATALOG_REALMS_EVENT_TYPE, {
      realms: realmURLs,
    });
    this.realmServer.setUserCatalogRealmIdentifiers(realmURLs);
  }

  // A favorite that no list on the dashboard shows, but that is a public realm,
  // becomes one of the user's catalog picks, so the favorite stays visible.
  // Costs a request only when such a favorite exists.
  public async adoptUnlistedFavoritesAsCatalogs(): Promise<void> {
    let listed = new Set<string>(this.realmServer.availableRealmIdentifiers);
    let unlisted = this.workspaceFavorites.filter((url) => !listed.has(url));
    if (unlisted.length === 0) {
      return;
    }
    let publicRealms = new Set(
      (await this.realmServer.fetchPublicRealms()).map(({ url }) => url),
    );
    let adopted = unlisted.filter((url) => publicRealms.has(url));
    if (adopted.length === 0) {
      return;
    }
    await this.setUserCatalogRealms([
      ...this.realmServer.userCatalogPicks,
      ...adopted,
    ]);
  }

  async setDisplayName(displayName: string) {
    await this.client.setDisplayName(displayName);
  }

  async reloadProfile() {
    await this.profile.load.perform();
  }

  // Every sign-in path — the token hand-off and the boot from persisted auth —
  // converges on the boot below, so holding the waiter here covers all of them
  // whichever one a caller came in through.
  async start(
    opts: {
      auth?: MatrixSDK.LoginResponse;
      refreshRoutes?: true;
    } = {},
  ) {
    // A held tab acts as no account until it loads again (ADR 060 §1.3).
    if (this.otherTabAccount) {
      return;
    }
    let waiterToken = signInWaiter.beginAsync();
    let ended = new Deferred<void>();
    this.#latestStart = ended;
    // Leaving the page aborts its requests, and their failures still reach the
    // boot. Browsers may abort them before `pagehide`, so `beforeunload` is
    // needed too.
    let isLeavingPage = false;
    let onLeave = () => (isLeavingPage = true);
    window.addEventListener('beforeunload', onLeave);
    window.addEventListener('pagehide', onLeave);
    try {
      let outcome = await this.boot(opts, () => isLeavingPage);
      while (outcome === 'interrupted') {
        let client = this._client;
        // Returning here would render the sign-in page, whose redirect
        // replaces the navigation the user started. A page that stays, because
        // the navigation was cancelled or the back/forward cache restored it,
        // boots again.
        await this.waitToBootAgain();
        if (this.isDestroying || this.isDestroyed) {
          return;
        }
        if (this._client !== client) {
          outcome = 'replaced';
          break;
        }
        // Booting would act as the other account in this page (ADR 060 §1.1).
        if (this.holdIfAccountChanged()) {
          return;
        }
        isLeavingPage = false;
        this.teardownClient();
        // From the stored session, which another tab may have ended meanwhile.
        outcome = await this.boot(
          { refreshRoutes: opts.refreshRoutes },
          () => isLeavingPage,
        );
      }
      // The caller takes the end of `start()` to mean that the session is up
      // or that there is none, so it waits for the boot that took over.
      if (outcome === 'replaced' && this.#latestStart !== ended) {
        await this.#latestStart?.promise;
      }
    } finally {
      ended.fulfill();
      window.removeEventListener('beforeunload', onLeave);
      window.removeEventListener('pagehide', onLeave);
      signInWaiter.endAsync(waiterToken);
    }
  }

  // Tests replace it, so they don't wait for real.
  waitToBootAgain(): PromiseLike<void> {
    return rawTimeout(INTERRUPTED_BOOT_RETRY_MS);
  }

  // Resolves to 'interrupted' when the boot failed in a way that says nothing
  // about the session, which is then left as it was, and to 'replaced' when it
  // failed after another boot took over.
  private async boot(
    opts: {
      auth?: MatrixSDK.LoginResponse;
      refreshRoutes?: true;
    },
    isLeavingPage: () => boolean,
  ): Promise<'interrupted' | 'replaced' | void> {
    await this.ready;

    let { auth, refreshRoutes } = opts;
    if (auth) {
      this.chooseLogin(auth);
    }
    if (!auth) {
      auth = this.getAuth();
      if (!auth) {
        if (isTesting()) {
          console.warn('[login-diag] start() aborted: no auth present');
        }
        return;
      }
    }

    this.configureClientWithAuth(auth);
    let client = this._client;

    if (this.client.isLoggedIn()) {
      this.realmServer.setClient(this.client);
      if (isTesting()) console.warn('[start-phase] realmServer.login');
      await this.realmServer.login();
      if (this.holdIfAccountChanged()) {
        return;
      }
      this.subscribeToRealmsListUpdatesOnce();
      // Boots overlap when the index route's model runs again during an account
      // switch. Both then carry on with the newer client, so it is unbound
      // first for its events to be handled once.
      this.unbindEventListeners();
      this.bindEventListeners();

      // Whether *this* start() invocation completed the post-login boot. The
      // catch below keys off this, not the `postLoginCompleted` field, because
      // start() can run again on an already-established session (e.g. the
      // /connect route starts on every visit): the field would still be true
      // from the previous run, so a fresh attempt that fails before completing
      // would wrongly skip logout and leave revoked auth in storage.
      let loginCompletedThisRun = false;

      try {
        let deviceId = this.client.getDeviceId();
        if (deviceId) {
          let { last_seen_ts } = await this.client.getDevice(deviceId);
          if (last_seen_ts) {
            this.startedAtTs = last_seen_ts;
          }
        }
        if (this.startedAtTs === -1) {
          this.startedAtTs = 0;
        }
        if (isTesting())
          console.warn(
            '[start-phase] getAccountData(realm-servers,favorites,catalog-realms,dashboard)',
          );
        // A write queued while this read is in flight has already shown a
        // newer state than the read returns.
        let dashboardStateBeforeRead = this.dashboardState;
        let [
          realmServersData,
          favoritesData,
          catalogRealmsData,
          dashboardData,
        ] = await Promise.all([
          this.client.getAccountDataFromServer(
            APP_BOXEL_REALM_SERVERS_EVENT_TYPE,
          ) as Promise<{ realmServers: string[] } | null>,
          this.client.getAccountDataFromServer(
            APP_BOXEL_WORKSPACE_FAVORITES_EVENT_TYPE,
          ) as Promise<{ favorites: string[] } | null>,
          this.client.getAccountDataFromServer(
            APP_BOXEL_CATALOG_REALMS_EVENT_TYPE,
          ) as Promise<{ realms: string[] } | null>,
          this.fetchDashboardStateAtBoot(),
        ]);
        this.workspaceFavorites = favoritesData?.favorites ?? [];
        if (this.dashboardState === dashboardStateBeforeRead) {
          this.dashboardState = parseDashboardContent(dashboardData);
        }

        // Boot assembles the realm list from trusted servers via
        // `_realm-auth`. The transition fallback below reads the legacy
        // `app.boxel.realms` key when `app.boxel.realm-servers` is absent
        // or empty, so users whose accounts haven't yet been migrated to
        // `app.boxel.realm-servers` still boot. Remove the fallback once
        // the lazy migration that populates `app.boxel.realm-servers` has
        // run on all active accounts.
        let trustedServers = realmServersData?.realmServers ?? [];
        // An account registered straight on Synapse (shared-secret batch
        // creation) never goes through host sign-up, so it has neither
        // account-data key — yet it may already hold realm permissions. With
        // no trusted server to ask, boot would assemble an empty chooser and
        // ignore those permissions. Tentatively assemble from this host's own
        // realm server via `_realm-auth`. Scoped to accounts with no realm list
        // at all: one that already has a legacy `app.boxel.realms` list keeps
        // its existing assembly + lazy-migration path untouched. The seed is
        // only persisted (and the session only flipped to the authoritative
        // trusted path) once `_realm-auth` confirms the account actually holds
        // permissioned realms — see the revert below — so an account with none
        // stays on the legacy path where account-data updates (including
        // foreign realm URLs the trusted path can't serve) still drive its list.
        let seededOwnRealmServer = false;
        if (trustedServers.length === 0) {
          let seedRealmsData = (await this.client.getAccountDataFromServer(
            APP_BOXEL_REALMS_EVENT_TYPE,
          )) as { realms: string[] } | null;
          if ((seedRealmsData?.realms ?? []).length === 0) {
            trustedServers = [this.realmServer.url.href];
            seededOwnRealmServer = true;
          }
        }
        // A session that first assembled from the legacy `app.boxel.realms`
        // list stays on the legacy path for the lifetime of this
        // MatrixService instance. The lazy migration below persists
        // `app.boxel.realm-servers` for the next fresh session; switching
        // this same instance to the trusted path on a later start() (e.g. a
        // test that re-boots to pick up a newly-added realm) would re-derive
        // the realm list from `_realm-auth` for no benefit and drop realms
        // that the trusted servers don't advertise.
        const useTrustedServers =
          trustedServers.length > 0 && !this.bootedFromLegacyRealmsList;
        // The legacy `app.boxel.realms` AccountData event is re-emitted by
        // the matrix sync that runs inside `startClient()` below. Setting
        // this flag here makes that re-emission a no-op for the available-
        // realms list — the realm-servers path is the authoritative source.
        this.trustedRealmServersAuthoritative = useTrustedServers;
        let userRealmURLs: string[] = [];
        if (useTrustedServers) {
          if (isTesting())
            console.warn('[start-phase] fetchUserRealmsFromTrustedServers');
          userRealmURLs =
            await this.realmServer.fetchUserRealmsFromTrustedServers(
              trustedServers,
            );
        }
        if (!useTrustedServers) {
          this.bootedFromLegacyRealmsList = true;
          if (isTesting())
            console.warn('[start-phase] getAccountData(realms-legacy)');
          let legacyRealmsData = (await this.client.getAccountDataFromServer(
            APP_BOXEL_REALMS_EVENT_TYPE,
          )) as { realms: string[] } | null;
          userRealmURLs = legacyRealmsData?.realms ?? [];

          // Lazy migration: this account has no `app.boxel.realm-servers`
          // entry (the key was absent or empty, so boot fell back to the
          // legacy realm list above). Seed the new key with the realm-server
          // backing the user's existing realms so subsequent boots take the
          // authoritative trusted-servers assembly path. We use
          // `getRealmServersForRealms`, which derives the server from each
          // realm's JWT `realmServerURL` claim and falls back to this host's
          // own realm server — never the bare realm-URL origin. That matters
          // because a realm URL's origin can differ from its realm server
          // (e.g. the shared base realm at cardstack.com); persisting such a
          // foreign origin would make the next boot's `assertOwnRealmServer`
          // reject the list and log the user out. The legacy
          // `app.boxel.realms` key is intentionally retained for rollback
          // safety. Gated on `trustedServers` being genuinely empty so a
          // re-boot of this same legacy session (where the key we just wrote
          // is now present) doesn't re-write it. A no-op for an account with
          // no realms. Best-effort: a failure must not break boot.
          if (trustedServers.length === 0 && userRealmURLs.length > 0) {
            try {
              let derivedRealmServers =
                this.realmServer.getRealmServersForRealms(userRealmURLs);
              if (derivedRealmServers.length > 0) {
                if (isTesting())
                  console.warn('[start-phase] migrateRealmServersAccountData');
                // `bootedFromLegacyRealmsList` is already set above, so the
                // AccountData listener ignores both this self-write and the
                // echo from startClient()'s initial sync — no extra guard
                // needed. This session is already assembled from the legacy
                // list; the new key takes effect on the next boot.
                await this.setRealmServersInAccountData(derivedRealmServers);
              }
            } catch (err) {
              console.error(
                'Failed to migrate legacy realms to app.boxel.realm-servers account data',
                err,
              );
            }
          }
        }

        let noRealmsLoggedIn = Array.from(this.realm.realms.entries()).every(
          ([_url, realmResource]) => !realmResource.isLoggedIn,
        );

        if (isTesting())
          console.warn(
            '[start-phase] fetchCatalogRealms+setAvailableRealmIdentifiers',
          );
        await Promise.all([
          this.realmServer.fetchCatalogRealms(),
          this.realmServer.setAvailableRealmIdentifiers(userRealmURLs.map(ri)),
          this.realmServer.fetchLegacyPublishedRealms(),
        ]);
        // After both lists above, so a realm the user added as a catalog that
        // is also a server catalog or one of their own realms is listed once.
        this.realmServer.setUserCatalogRealmIdentifiers(
          catalogRealmsData?.realms ?? [],
        );
        this.adoptUnlistedFavoritesAsCatalogs().catch((err) =>
          console.error(
            'Failed to add favorited public realms to Catalogs',
            err,
          ),
        );

        // Commit or undo the keyless-account seed now that the list is
        // assembled. A non-empty trusted result does NOT by itself mean the
        // account has a workspace of its own: a permission row on the base or a
        // catalog realm dedups into those entries and leaves
        // `userRealmIdentifiers` empty. Only keep the account on the
        // authoritative trusted path (and persist the seed) when it actually
        // has a user realm; otherwise leave it on the legacy
        // `app.boxel.realms` path so account-data updates (including foreign
        // realm URLs the trusted path can't serve) keep driving its list.
        if (seededOwnRealmServer) {
          if (this.realmServer.userRealmIdentifiers.length === 0) {
            this.trustedRealmServersAuthoritative = false;
            this.bootedFromLegacyRealmsList = true;
            if (isTesting())
              console.warn('[start-phase] seed-revert getAccountData(realms)');
            let legacyRealmsData = (await this.client.getAccountDataFromServer(
              APP_BOXEL_REALMS_EVENT_TYPE,
            )) as { realms: string[] } | null;
            userRealmURLs = legacyRealmsData?.realms ?? [];
            await this.realmServer.setAvailableRealmIdentifiers(
              userRealmURLs.map(ri),
            );
          } else {
            // Real user realms found: persist the seed so subsequent boots take
            // the trusted path directly. Best-effort — assembly this boot
            // already used the in-memory list, and the next login re-seeds if
            // this write is lost.
            try {
              await this.setRealmServersInAccountData(trustedServers);
            } catch (err) {
              console.error(
                'Failed to seed app.boxel.realm-servers with own realm server',
                err,
              );
            }
          }
        }

        if (isTesting()) console.warn('[start-phase] prefetchRealmInfos');
        await this.realm.prefetchRealmInfos(
          this.realmServer.availableRealmIdentifiers,
        );
        // Apart from the batch above, which is refused whole when one of its
        // realms is. Only the dashboard shows these, so the boot doesn't wait.
        void this.realm.prefetchRealmInfos(
          this.realmServer.legacyPublishedRealmIdentifiers,
        );

        if (isTesting()) console.warn('[start-phase] initSlidingSync');
        await this.initSlidingSync({ realms: userRealmURLs });
        if (isTesting()) console.warn('[start-phase] startClient');
        await this.client.startClient({ slidingSync: this.slidingSync });
        // Only the AI assistant needs the system card, and its load is a
        // chain of requests, so the boot doesn't wait for it. The assistant's
        // model picker stays disabled until it arrives.
        if (isTesting())
          console.warn('[start-phase] loadSystemCardInBackground');
        this.loadSystemCardInBackground();
        if (noRealmsLoggedIn) {
          // In this case we want to authenticate to all accessible realms in a single request,
          // for performance reasons (otherwise we would make 2 auth requests for
          // each realm, which could be a lot of requests).

          if (isTesting())
            console.warn('[start-phase] authenticateToAllAccessibleRealms');
          try {
            await this.realmServer.authenticateToAllAccessibleRealms();
          } catch (e) {
            // A trusted server being unreachable must not fail boot: assembly
            // recorded it in `unreachableRealmServers`, a retry is scheduled
            // below, and realms from reachable servers still authenticate
            // individually via `loginToRealms`. But only swallow when there's
            // actually an unreachable server to blame — otherwise this is an
            // unrelated auth failure and boot must fail loudly (logout) rather
            // than proceed to `postLoginCompleted` while unauthenticated.
            if (this.realmServer.unreachableRealmServers.length === 0) {
              throw e;
            }
            console.error(
              'Failed to authenticate to all accessible realms because a trusted server is unreachable',
              e,
            );
          }
        }
        // Login here triggers other setup code that needs to happen after
        // otherwise we don't have the realm info.
        // This should be cleaned up as we move to single logins
        if (isTesting()) console.warn('[start-phase] loginToRealms');
        await this.loginToRealms();

        let wasAuthenticated = this.session.isAuthenticated;
        this.setPostLoginCompleted(true, 'start-success');
        loginCompletedThisRun = true;
        if (isTesting()) console.warn('[start-phase] postLoginCompleted=true');
        // Symmetric to logout()'s notifySessionEnded(): tell every session
        // participant a session is now established so they can re-arm the
        // session-scoped state their resetState() tore down. All login paths
        // (boot, token hand-off, /connect) converge here. Fires after
        // loginToRealms so realm auth is established; participants that need
        // rooms (e.g. the AI panel) already tolerate sliding sync not having
        // delivered them yet.
        //
        // Broadcast only on the not-authenticated → authenticated edge. start()
        // re-runs on an already-established session (the /connect route runs it
        // on every visit); re-broadcasting there would re-fire every
        // participant's sessionStarted() with no intervening session end,
        // breaking the "exactly once per established session" contract and
        // duplicating their re-arm work.
        if (!wasAuthenticated) {
          this.session.notifySessionStarted();
        }

        // If any trusted server was unreachable during boot assembly, keep
        // the reachable realms and retry the unreachable ones in the
        // background so they load (and the notice clears) once they recover.
        this.scheduleUnreachableRealmServerRetry();

        // Ensure a personal workspace exists for an account provisioned outside
        // host sign-up (e.g. registered straight on Synapse). Non-blocking, and
        // the new realm surfaces live without a reload by whichever channel this
        // session listens on: a session on the authoritative trusted path picks
        // up the `realms-list-updated` event `_create-realm` emits (via
        // `refreshRealmsList` -> re-run `_realm-auth`); a session on the legacy
        // path (the keyless account with no realms of its own, this feature's
        // primary target) picks up the `app.boxel.realms` write that
        // `createPersonalRealmForUser` appends, via the AccountData listener.
        // Off by default in the test suites (see autoProvisionPersonalRealm).
        if (this.autoProvisionPersonalRealm) {
          this.ensurePersonalRealmTask.perform();
        }
      } catch (e) {
        console.log('Error starting Matrix client', e);
        // Only tear the session down for a failure that happened before this
        // run completed login. A late, post-login rejection must not unwind an
        // already-established session: logout() clears realm state the app has
        // already populated and resets postLoginCompleted, which would strand
        // the index route on the login form.
        if (!loginCompletedThisRun) {
          // This failure is not about the newer boot's session.
          if (this._client !== client) {
            return 'replaced';
          }
          // Signing out would clear the other account's session, and drop the
          // open cards from the address that Reload loads.
          if (this.holdIfAccountChanged()) {
            return;
          }
          // The second covers a page left without a `beforeunload`, which not
          // every mobile browser fires, and one still being left when a retry
          // is aborted.
          if (isLeavingPage() || isUnansweredRequest(e)) {
            return 'interrupted';
          }
          await this.logout();
        }
      }

      let indexController = getOwner(this)!.lookup(
        'controller:index',
      ) as IndexController;

      if (indexController.authRedirect) {
        console.log(
          'authRedirect exists, redirecting to ' + indexController.authRedirect,
        );
        window.location.href = indexController.authRedirect;
      } else if (refreshRoutes) {
        // The index route's model hook redirects when the URL carries no
        // operatorModeState, aborting the refresh that ran it. Expected.
        try {
          await this.router.refresh();
        } catch (error: any) {
          if (
            error?.name !== 'TransitionAborted' &&
            error?.code !== 'TRANSITION_ABORTED'
          ) {
            throw error;
          }
        }
      }
    } else if (isTesting()) {
      // start() did nothing because the client wasn't logged in at this point,
      // so postLoginCompleted is left untouched. The index route's start() is a
      // one-shot, so a no-op here strands it on the login form. Name the unmet
      // precondition so a cold-boot timeout points at the gap.
      console.warn(
        '[login-diag] start() no-op: client not logged in ' +
          JSON.stringify(this.loginReadinessDebug),
      );
    }
  }

  private aiRoomListConfig(timelineLimit: number): MSC3575List {
    return {
      ranges: [[0, SLIDING_SYNC_LIST_RANGE_END]],
      filters: {
        is_dm: false,
        // A private realm's event room isn't a DM either.
        not_room_types: [APP_BOXEL_REALM_EVENT_ROOM_TYPE],
      },
      timeline_limit: timelineLimit,
      required_state: [['*', '*']],
    };
  }

  private async initSlidingSync(accountData?: { realms: string[] } | null) {
    let lists: Map<string, MSC3575List> = new Map();
    lists.set(
      SLIDING_SYNC_AI_ROOM_LIST_NAME,
      this.aiRoomListConfig(INITIAL_SLIDING_SYNC_LIST_TIMELINE_LIMIT),
    );
    lists.set(SLIDING_SYNC_AUTH_ROOM_LIST_NAME, {
      ranges: [[0, accountData?.realms.length ?? SLIDING_SYNC_LIST_RANGE_END]],
      filters: {
        is_dm: true,
      },
      timeline_limit: SLIDING_SYNC_AUTH_ROOM_TIMELINE_LIMIT,
      required_state: [['*', '*']],
    });
    // The rooms private realms send their realm events into. Like the session
    // rooms they aren't AI rooms, so their events are relayed as realm events.
    lists.set(SLIDING_SYNC_REALM_EVENT_ROOM_LIST_NAME, {
      ranges: [SLIDING_SYNC_REALM_EVENT_ROOM_LIST_RANGE],
      filters: {
        room_types: [APP_BOXEL_REALM_EVENT_ROOM_TYPE],
      },
      timeline_limit: SLIDING_SYNC_AUTH_ROOM_TIMELINE_LIMIT,
      // Only the user's own membership, which event handling checks, rather
      // than every member of a room many users share.
      required_state: [['m.room.member', '$ME']],
    });
    this.slidingSync = new this.matrixSdkLoader.SlidingSync(
      this.client.baseUrl,
      lists,
      {
        timeline_limit: INITIAL_SLIDING_SYNC_LIST_TIMELINE_LIMIT,
      },
      this.client as any,
      SLIDING_SYNC_TIMEOUT,
    );

    this.slidingSync.on(
      SlidingSyncEvent.Lifecycle,
      this.onSlidingSyncLifecycle,
    );

    return this.slidingSync;
  }

  onSlidingSyncLifecycle = (
    state: SlidingSyncState,
    resp: MSC3575SlidingSyncResponse | null,
  ) => {
    let list = resp?.lists[SLIDING_SYNC_AI_ROOM_LIST_NAME] as
      | { ops: { room_ids: string[] }[] }
      | undefined;
    let roomIds: string[] = list?.ops?.[0]?.room_ids ?? [];
    switch (state) {
      case SlidingSyncState.Complete:
        if (!this.initialSyncCompleted) {
          Promise.allSettled([
            this.drainRoomState(),
            this.drainMembership(),
            this.drainTimeline(),
          ]).then(() => {
            this.initialSyncCompleted = true;
            this.initialSyncCompletedDeferred.fulfill();
            this.slidingSync?.setList(
              SLIDING_SYNC_AI_ROOM_LIST_NAME,
              this.aiRoomListConfig(SLIDING_SYNC_AI_ROOM_TIMELINE_LIMIT),
            );
          });
        }
        roomIds.forEach((id) => this.roomsWaitingForSync.get(id)?.fulfill());
        break;
      case SlidingSyncState.RequestFinished:
        roomIds.forEach((id) => this.aiRoomIds.add(id));
        break;
    }
  };

  async loginToRealms() {
    // This is where we would actually load user-specific choices out of the
    // user's profile based on this.client.getUserId();
    let activeRealms = this.realmServer.availableRealmIdentifiers;

    await Promise.all(
      activeRealms.map(async (realmURL: string) => {
        try {
          // Our authorization-middleware can login automatically after seeing a
          // 401, but this preemptive login makes it possible to see
          // canWrite===true on realms that are publicly readable.
          await this.realm.login(realmURL);
        } catch (err) {
          console.warn(
            `Unable to establish session with realm ${realmURL}`,
            err,
          );
        }
      }),
    );
  }

  // Wire the realm-server `realms-list-updated` push exactly once per app
  // lifetime. The realm server emits it to the owner's session room whenever
  // their set of accessible realms changes server-side (create/delete/archive/
  // unarchive) — including from another tab, the CLI, or an AI agent — so a
  // session viewing the dashboard updates live. Wired from the
  // post-login path rather than the constructor so merely constructing this
  // service never forces the lazy RealmServerService to instantiate (and fire
  // its boot fetches). The subscription lives on RealmServerService and
  // survives logout, hence the once guard.
  private subscribeToRealmsListUpdatesOnce() {
    if (this.#realmsListUpdatedSubscribed) {
      return;
    }
    this.#realmsListUpdatedSubscribed = true;
    this.realmServer.subscribeEvent(
      REALMS_LIST_UPDATED_EVENT_TYPE,
      this.refreshRealmsList.bind(this),
    );
  }

  // React to a realm-server `realms-list-updated` push: re-derive the
  // available-realms list so a session viewing the dashboard reflects a
  // realm created/deleted/archived/unarchived out of band (another tab, the
  // CLI, an AI agent) without a reload. Only trusted-server sessions need this —
  // their list is assembled authoritatively from `_realm-auth`, so an
  // out-of-band change reaches them through no other channel. Legacy sessions
  // derive the list from `app.boxel.realms` account data, whose Matrix sync
  // already delivers such changes (see the AccountData listener), so they are
  // left to that path. Best-effort: a push must never crash the app, so
  // assembly failures are logged and the current list is left intact.
  //
  // The archived list is a separate list on RealmServerService fed by a
  // different endpoint (`_archived-realms`) that `_realm-auth` never touches, so
  // re-deriving the active list alone would leave "Archived" stale: an
  // out-of-band archive wouldn't appear there, and an out-of-band unarchive
  // would leave the realm showing in both sections. Since one generic signal
  // serves all four mutations, refresh the archived list here too — but only
  // when it's already been fetched, so an owner who never opened "Archived"
  // doesn't pay the fetch.
  private async refreshRealmsList() {
    if (!this.trustedRealmServersAuthoritative) {
      return;
    }
    try {
      let realmServers = await this.getRealmServersFromAccountData();
      if (realmServers.length === 0) {
        // No persisted trusted-servers entry (e.g. the login-time seed write
        // was lost): fall back to this host's own realm server so a live grant
        // still re-assembles from permissions rather than being dropped.
        realmServers = [this.realmServer.url.href];
      }
      await this.applyTrustedRealmServersAccountData(realmServers);
      await this.realmServer.fetchLegacyPublishedRealms();
      if (this.realmServer.isArchivedRealmsFetched) {
        await this.realmServer.fetchArchivedRealms({ force: true });
      }
    } catch (err) {
      console.error(
        'Failed to refresh realms list after realms-list-updated event',
        err,
      );
    }
  }

  // Re-assemble the available-realms list from a runtime
  // `app.boxel.realm-servers` account-data event. Unlike the fail-loud boot
  // assembly, an event-time refresh must be conservative: because
  // `fetchUserRealmsFromTrustedServers` now returns a partial list when a
  // trusted server is unreachable (rather than throwing), replacing the list
  // with that partial result would erase the realms served by a server that's
  // only transiently down. So when any server was unreachable this round we
  // merge (add newly-discovered realms, never remove) and let the retry
  // reconcile; only a fully reachable assembly is authoritative enough to
  // remove realms. Called by the AccountData listener and directly by tests.
  async applyTrustedRealmServersAccountData(realmServers: string[]) {
    let realmURLs =
      await this.realmServer.fetchUserRealmsFromTrustedServers(realmServers);
    if (this.realmServer.unreachableRealmServers.length > 0) {
      await this.realmServer.setAvailableRealmIdentifiers([
        ...new Set([
          ...this.realmServer.userRealmIdentifiers,
          ...realmURLs.map(ri),
        ]),
      ]);
    } else {
      await this.realmServer.setAvailableRealmIdentifiers(realmURLs.map(ri));
    }
    if (this.session.isAuthenticated) {
      await this.loginToRealms();
      await this.loadMoreAuthRooms(realmURLs);
    }
    this.scheduleUnreachableRealmServerRetry();
  }

  // Re-attempt the trusted servers that were unreachable during boot
  // assembly. On success their realms are merged into the available list and
  // authenticated so they appear without a reload; the "couldn't reach
  // <server>" notice clears as `unreachableRealmServers` empties. Returns true
  // once every previously-unreachable server has recovered. Public so tests
  // can drive recovery deterministically rather than waiting on the background
  // timer.
  async retryUnreachableRealmServers(): Promise<boolean> {
    let toRetry = [...this.realmServer.unreachableRealmServers];
    if (toRetry.length === 0) {
      return true;
    }
    let recovered =
      await this.realmServer.fetchUserRealmsFromTrustedServers(toRetry);
    if (recovered.length > 0) {
      let merged = [
        ...new Set([
          ...this.realmServer.userRealmIdentifiers,
          ...recovered.map(ri),
        ]),
      ];
      await this.realmServer.setAvailableRealmIdentifiers(merged);
      await this.loginToRealms();
      await this.loadMoreAuthRooms(recovered);
    }
    return this.realmServer.unreachableRealmServers.length === 0;
  }

  private scheduleUnreachableRealmServerRetry() {
    if (isTesting()) {
      // Tests drive recovery via `retryUnreachableRealmServers()` directly so
      // the assertions are deterministic; skip the background timer loop, which
      // would otherwise keep firing while a stubbed server stays down.
      return;
    }
    if (this.realmServer.unreachableRealmServers.length === 0) {
      return;
    }
    this.retryUnreachableRealmServersTask.perform();
  }

  private retryUnreachableRealmServersTask = restartableTask(async () => {
    for (
      let attempt = 0;
      attempt < MAX_UNREACHABLE_RETRY_ATTEMPTS &&
      this.realmServer.unreachableRealmServers.length > 0;
      attempt++
    ) {
      await rawTimeout(UNREACHABLE_RETRY_INTERVAL_MS);
      if (this.isDestroying || this.isDestroyed) {
        return;
      }
      try {
        await this.retryUnreachableRealmServers();
      } catch (err) {
        console.error('Failed to retry unreachable realm servers', err);
      }
    }
  });

  // Whether the background loop above is still working through its attempts.
  // It is bounded, so a server can remain unreachable after the loop has given
  // up and nothing will try again this session. Surfaces that name the failure
  // read this so they don't keep promising a retry that has stopped.
  get isRetryingUnreachableRealmServers(): boolean {
    return this.retryUnreachableRealmServersTask.isRunning;
  }

  async createRealmSession(realmURL: URL) {
    await this.#clientReadyDeferred.promise;
    return this.client.createRealmSession(realmURL);
  }

  async sendEvent(
    roomId: string,
    eventType: string,
    content:
      | BotTriggerContent
      | CardMessageContent
      | ToolResultWithNoOutputContent
      | ToolResultWithOutputContent,
  ) {
    if ('clientGeneratedId' in content && content.clientGeneratedId) {
      this.sentClientGeneratedIds.add(content.clientGeneratedId);
    }
    let roomData = this.ensureRoomData(roomId);
    return roomData.mutex.dispatch(async () => {
      if ('data' in content) {
        const encodedContent = {
          ...content,
          data: JSON.stringify(content.data),
        };
        return await this.client.sendEvent(roomId, eventType, encodedContent);
      } else {
        return await this.client.sendEvent(roomId, eventType, content);
      }
    });
  }

  wasSentFromThisTab(clientGeneratedId: string | null | undefined): boolean {
    return Boolean(
      clientGeneratedId && this.sentClientGeneratedIds.has(clientGeneratedId),
    );
  }

  async downloadCardFileDef(cardFileDef: FileAPI.SerializedFile) {
    return await this.client.downloadCardFileDef(cardFileDef);
  }

  // A URL the browser can display for room media. Room media is served only
  // to the Matrix session, which an `<img>` request does not carry, so its
  // bytes are downloaded with the session and handed back as an object URL
  // that the caller revokes when done. Any other URL comes back unchanged.
  // Card code can call this with any URL, so the session is used only for
  // the homeserver's media download endpoints, never for the rest of its API.
  loadRoomMedia = async (url: string): Promise<string> => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return url;
    }
    if (
      parsed.origin !== new URL(this.client.baseUrl).origin ||
      !ROOM_MEDIA_DOWNLOAD_PATHS.some((path) =>
        parsed.pathname.startsWith(path),
      )
    ) {
      return url;
    }
    let blob = await this.client.downloadContentAsBlob({
      url,
    } as FileAPI.SerializedFile);
    return URL.createObjectURL(blob);
  };

  // Re-upload skills and commands. FileDefManager's cache will ensure we don't re-upload the same content.
  // If there are new urls and content hashes for skills or commands, The room state will be updated.
  async updateSkillsAndToolsIfNeeded(roomId: string) {
    await this.updateStateEvent(
      roomId,
      APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
      '',
      async (currentSkillsConfig) => {
        let enabledSkillCardFileDefs =
          (currentSkillsConfig?.enabledSkillCards ??
            []) as FileAPI.SerializedFile[];
        let enabledCommandDefinitions: SkillModule.ToolField[] = [];
        // Skill cards re-upload their serialized card content; skill markdown
        // files re-upload their file content. Both contribute commands.
        let skillCardsToReupload: SkillModule.Skill[] = [];
        let markdownSkillFileDefs: FileDef[] = [];
        let unchangedMarkdownSkillFileDefs: FileAPI.SerializedFile[] = [];
        await Promise.all(
          enabledSkillCardFileDefs.map(async (fileDef) => {
            let source = await loadSkillSource(this.store, fileDef.sourceUrl);
            if (!source) {
              return;
            }
            enabledCommandDefinitions = enabledCommandDefinitions.concat(
              getSkillSourceTools(source),
            );
            if (isSkillCard in source) {
              skillCardsToReupload.push(source as SkillModule.Skill);
            } else if (
              isUnchangedMarkdownSkill(source as unknown as FileDef, fileDef)
            ) {
              // Re-uploading a `.md` skill means fetching its source over HTTP
              // first. The realm-indexed file-meta already carries the hash of
              // that content, so when it matches what the room recorded there
              // is nothing to upload — keep the stored fileDef and skip the
              // fetch. This runs on every message send, so without the check
              // each send re-downloads every enabled markdown skill.
              unchangedMarkdownSkillFileDefs.push(fileDef);
            } else {
              markdownSkillFileDefs.push(this.fileAPI.createFileDef(fileDef));
            }
          }),
        );
        let enabledSkillFileDefs = await this.uploadCards(
          skillCardsToReupload as CardDef[],
        );
        let enabledMarkdownSkillFileDefs = markdownSkillFileDefs.length
          ? await this.uploadFiles(markdownSkillFileDefs)
          : [];
        // Re-emit the skills in the order the room already had them. Uploading
        // splits them by kind, so concatenating the two buckets would reorder
        // any room holding both a skill card and a `.md` skill — a rewrite that
        // changes nothing but the sequence, which still writes a new state
        // event on every send. Skills that no longer load drop out, as before.
        let bySourceUrl = new Map<string, FileAPI.SerializedFile>();
        for (let fileDef of [
          ...enabledSkillFileDefs,
          ...enabledMarkdownSkillFileDefs,
        ]) {
          bySourceUrl.set(fileDef.sourceUrl, fileDef.serialize());
        }
        for (let fileDef of unchangedMarkdownSkillFileDefs) {
          bySourceUrl.set(fileDef.sourceUrl, fileDef);
        }
        let orderedSkillFileDefs = enabledSkillCardFileDefs
          .map((fileDef) => bySourceUrl.get(fileDef.sourceUrl))
          .filter((fileDef): fileDef is FileAPI.SerializedFile =>
            Boolean(fileDef),
          );
        // get the unique subset of enabledCommandDefinitions by functionName
        enabledCommandDefinitions = this.getUniqueToolDefinitions(
          enabledCommandDefinitions,
        );
        let enabledCommandDefFileDefs = await this.uploadToolDefinitions(
          enabledCommandDefinitions,
        );
        return {
          enabledSkillCards: orderedSkillFileDefs,
          disabledSkillCards: currentSkillsConfig?.disabledSkillCards ?? [],
          toolDefinitions: enabledCommandDefFileDefs.map((fileDef) =>
            fileDef.serialize(),
          ),
        };
      },
    );
  }

  async downloadAsFileInBrowser(serializedFile: FileAPI.SerializedFile) {
    return await this.client.downloadAsFileInBrowser(serializedFile);
  }

  public getUniqueToolDefinitions(
    toolDefinitionFileDefs: SkillModule.ToolField[],
  ): SkillModule.ToolField[] {
    return getUniqueValidToolDefinitions(toolDefinitionFileDefs);
  }

  async uploadCards(cards: CardDef[]) {
    let cardFileDefs = await this.client.uploadCards(cards);
    return cardFileDefs;
  }

  async uploadToolDefinitions(toolDefinitionFileDefs: SkillModule.ToolField[]) {
    let validCommandDefinitions = getUniqueValidToolDefinitions(
      toolDefinitionFileDefs,
    );
    if (validCommandDefinitions.length === 0) {
      return [];
    }
    let toolFileDefs = await this.client.uploadToolDefinitions(
      validCommandDefinitions,
    );
    return toolFileDefs;
  }

  async cacheContentHashIfNeeded(event: DiscreteMatrixEvent) {
    await this.client.cacheContentHashIfNeeded(event);
  }

  async sendStopGeneratingEvent(roomId: string) {
    return await this.client.sendEvent(
      roomId,
      APP_BOXEL_STOP_GENERATING_EVENT_TYPE,
      {},
    );
  }

  // A reaction on an event: an `m.annotation` keyed by the emoji
  async sendReactionEvent(roomId: string, eventId: string, key: string) {
    let roomData = this.ensureRoomData(roomId);
    return roomData.mutex.dispatch(async () =>
      this.client.sendEvent(
        roomId,
        'm.reaction' as any,
        {
          'm.relates_to': {
            rel_type: 'm.annotation',
            event_id: eventId,
            key,
          },
        } as any,
      ),
    );
  }

  async sendToolResultEvent(params: {
    roomId: string;
    invokedToolFromEventId: string;
    toolCallId: string;
    status: ToolResultStatus;
    resultCard?: CardDef;
    failureReason?: string;
    attachedCards?: CardDef[];
    attachedFiles?: FileDef[];
    context?: BoxelContext;
    // The result answers a call the user asked to go ahead, which lifts a
    // stop they pressed (see runtime-common/ai/stop.ts).
    resumesAssistant?: boolean;
  }) {
    let resultCardFileDef: FileDef | undefined;
    if (params.resultCard) {
      [resultCardFileDef] = await this.client.uploadCards([params.resultCard]);
    }
    let contentData = await this.withContextAndAttachments(
      params.context,
      params.attachedCards || [],
      params.attachedFiles || [],
    );
    if ((params.resultCard as FileForAttachmentCard)?.fileForAttachment) {
      contentData.attachedFiles.push(
        (
          (params.resultCard as FileForAttachmentCard)!
            .fileForAttachment as unknown as FileDef
        ).serialize(),
      );
      resultCardFileDef = undefined; // don't send the card as a result if the file is attached
    }
    if ((params.resultCard as CardForAttachmentCard)?.cardForAttachment) {
      contentData.attachedCards.push(
        (
          (params.resultCard as CardForAttachmentCard)!
            .cardForAttachment as unknown as FileDef
        ).serialize(),
      );
      resultCardFileDef = undefined; // don't send the card as a result if the card is attached
    }
    let content: ToolResultWithNoOutputContent | ToolResultWithOutputContent;
    let resumesAssistant = params.resumesAssistant
      ? { resumesAssistant: true as const }
      : {};
    if (resultCardFileDef === undefined) {
      content = {
        msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
        commandRequestId: params.toolCallId,
        failureReason: params.failureReason,
        ...resumesAssistant,
        'm.relates_to': {
          event_id: params.invokedToolFromEventId,
          key: params.status,
          rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
        },
        data: contentData,
      };
    } else {
      content = {
        msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
        'm.relates_to': {
          event_id: params.invokedToolFromEventId,
          key: params.status,
          rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
        },
        commandRequestId: params.toolCallId,
        failureReason: params.failureReason,
        ...resumesAssistant,
        data: {
          ...contentData,
          card: resultCardFileDef.serialize(),
        },
      };
    }
    let response;
    try {
      response = await this.sendEvent(
        params.roomId,
        APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        content,
      );
    } catch (e) {
      throw new Error(
        `Error sending command result event: ${
          'message' in (e as Error) ? (e as Error).message : e
        }`,
        { cause: e },
      );
    }
    // The result is in the room: a failure to record that must not read as a
    // failed send, which would offer a Retry that sends a second result.
    try {
      this.clientTelemetry.toolCalls.answered(
        params.roomId,
        params.toolCallId,
        params.status,
      );
    } catch {
      // ignore: telemetry loss is acceptable.
    }
    return response;
  }

  async uploadFiles(files: FileDef[]) {
    return await this.client.uploadFiles(files);
  }

  async prefetchFileContent(file: FileDef) {
    return await this.client.prefetchFileContent(file);
  }

  async prefetchLocalFileContent(
    file: FileDef,
    bytes: Uint8Array,
    contentType: string,
  ) {
    return await this.client.prefetchLocalFileContent(file, bytes, contentType);
  }

  // Downloads a Matrix media item with the user's Matrix access token. The URL
  // comes from room content, so it is never fetched as given: only the
  // homeserver's media endpoint for the item it names is requested, and a URL
  // that names no item is refused (see `fetchMatrixMedia`). Throws when the
  // download fails.
  async fetchMatrixHostedFile(matrixFileUrl: string) {
    return await fetchMatrixMedia(this.client, matrixFileUrl);
  }

  // Synthesize a user-message event at click-time and push it into the room's
  // events list so the pending bubble renders without waiting for the pre-send
  // pipeline (skill / command / card / file uploads) or for matrix-js-sdk to
  // emit its native local echo. The synthetic event's id is `local-${cgi}`;
  // when matrix-js-sdk's real local echo eventually arrives in
  // processDecryptedEvent, the cgi→oldEventId bridge there replaces the
  // synthetic in-place so consumers iterating `roomData.events` never see both.
  async addOptimisticEvent(
    roomId: string,
    content: {
      body: string;
      clientGeneratedId: string;
      attachedCardIds: string[];
      attachedFiles: ReturnType<FileDef['serialize']>[];
    },
  ): Promise<number> {
    let userId = this.userId;
    if (!userId) {
      throw new Error('bug: cannot add optimistic event without a userId');
    }
    // Sort just after the tail of the existing timeline rather than using
    // `Date.now()` directly. The matrix-js-sdk and its mocks may use a clock
    // that's offset from the wall clock (mock-matrix's frozen-2024 clock is
    // the common case), and `MessageBuilder.updateMessage` early-returns when
    // the cached message's `created` is later than an incoming event — which
    // would silently drop the status transition from 'sending' to 'sent'.
    this.sentClientGeneratedIds.add(content.clientGeneratedId);
    let originServerTs = this.resolveOptimisticTimestamp(roomId);
    let event: TempEvent = {
      event_id: `local-${content.clientGeneratedId}`,
      room_id: roomId,
      sender: userId,
      type: 'm.room.message',
      origin_server_ts: originServerTs,
      status: 'sending' as MatrixSDK.EventStatus,
      content: {
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        body: content.body,
        format: 'org.matrix.custom.html',
        clientGeneratedId: content.clientGeneratedId,
        // Deliberately omit isStreamingFinished. Setting it to `false` would
        // make `generatingResults` (which reads `!lastMessage.isStreamingFinished`)
        // misclassify the user's own bubble as "AI generating", flashing the
        // status banner over the user's pending message. Omitting the key is
        // just as effective at suppressing processDecryptedEvent's
        // code-patch-processing branch, which gates on a truthy value.
        data: {
          attachedCards: content.attachedCardIds.map((id) => ({
            sourceUrl: id,
            // MessageBuilder.attachedCardIds only reads sourceUrl; the rest of
            // SerializedFile is filled in below so attachedCardsAsFiles still
            // produces a valid FileDef object.
            name: id.split('/').pop() ?? id,
            contentType: 'application/json',
          })),
          attachedFiles: content.attachedFiles,
          context: {
            tools: [],
            functions: [],
          },
        },
      } as unknown as CardMessageContent,
    };
    await this.addRoomEvent(event);
    return originServerTs;
  }

  // Resolve a timestamp that won't trip MessageBuilder.updateMessage's
  // `incoming.created < cached.created` early-return. Prefer the tail of the
  // existing timeline, then the SDK Room's last-active ts (matches the
  // SDK/mock clock), then wall-clock as a last resort.
  private resolveOptimisticTimestamp(roomId: string): number {
    let existingEvents = this.getRoomData(roomId)?.events ?? [];
    let maxTs = 0;
    for (let e of existingEvents) {
      let ts = (e as any).origin_server_ts;
      if (typeof ts === 'number' && ts > maxTs) {
        maxTs = ts;
      }
    }
    if (maxTs > 0) {
      return maxTs + 1;
    }
    let roomLastActive = this.client
      .getRoom?.(roomId)
      ?.getLastActiveTimestamp?.();
    if (typeof roomLastActive === 'number' && roomLastActive > 0) {
      return roomLastActive + 1;
    }
    return Date.now();
  }

  // Patch an in-flight optimistic event's status (and optional error message)
  // Flip an in-flight pending send between 'sending' and 'not_sent' from
  // doSendMessage's catch / retry paths. Updates both the in-memory synthetic
  // event (so the rendered bubble re-runs through MessageBuilder.updateMessage)
  // and the persisted localStorage entry as one operation, so the two sources
  // of truth can't desync.
  patchPendingSend(
    roomId: string,
    clientGeneratedId: string,
    patch: { status: PendingSendStatus; errorMessage?: string },
  ) {
    let syntheticEventId = `local-${clientGeneratedId}`;
    let roomData = this.getRoomData(roomId);
    let existing = roomData?.events.find(
      (e) => e.event_id === syntheticEventId,
    );
    if (existing) {
      let nextContent: Record<string, unknown> = {
        ...(existing.content ?? {}),
      };
      if (patch.status === 'not_sent') {
        nextContent.errorMessage = patch.errorMessage ?? 'Failed to send';
      } else {
        delete nextContent.errorMessage;
      }
      let next: TempEvent = {
        ...existing,
        status: patch.status as MatrixSDK.EventStatus,
        content: nextContent as TempEvent['content'],
      };
      void this.addRoomEvent(next, syntheticEventId);
    }
    this.localPersistenceService.updatePendingSendStatus(
      roomId,
      clientGeneratedId,
      patch,
    );
  }

  async sendMessage(
    roomId: string,
    body: string | undefined,
    attachedCards: CardDef[] = [],
    attachedFiles: FileDef[] = [],
    clientGeneratedId = uuidv4(),
    context?: BoxelContext,
  ): Promise<void> {
    await this.trackMessageSend(roomId, () =>
      this.uploadAndSendMessage(
        roomId,
        body,
        attachedCards,
        attachedFiles,
        clientGeneratedId,
        context,
      ),
    );
  }

  // Counts a message as in flight until the server has it. The Ask/Act toggle
  // is locked meanwhile: a switch saved first would change the mode the message
  // runs in.
  async trackMessageSend<T>(roomId: string, send: () => Promise<T>) {
    let roomData = this.ensureRoomData(roomId);
    roomData.messageSendsInFlight++;
    try {
      return await send();
    } finally {
      roomData.messageSendsInFlight--;
    }
  }

  private async uploadAndSendMessage(
    roomId: string,
    body: string | undefined,
    attachedCards: CardDef[],
    attachedFiles: FileDef[],
    clientGeneratedId: string,
    context: BoxelContext | undefined,
  ): Promise<void> {
    await this.updateSkillsAndToolsIfNeeded(roomId);
    let contentData = await this.withContextAndAttachments(
      context,
      attachedCards,
      attachedFiles,
    );

    let originatingDeviceId = this.client.getDeviceId() ?? undefined;
    await this.sendEvent(roomId, 'm.room.message', {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      body: body || '',
      format: 'org.matrix.custom.html',
      clientGeneratedId,
      ...(originatingDeviceId
        ? { [APP_BOXEL_ORIGINATING_DEVICE_ID_KEY]: originatingDeviceId }
        : {}),
      data: {
        attachedFiles: contentData.attachedFiles,
        attachedCards: contentData.attachedCards,
        context: {
          ...contentData.context,
          // Interactive messages carry no per-card patch tool: a definition
          // generated from the open card's type changes on every card open,
          // switch, or schema edit, and tool definitions render ahead of
          // all message history, so each change re-bills the whole
          // conversation at full input price. Skills route card edits
          // through patch-fields and run-realm-code; the executor
          // still honors patchCardInstance calls (old rooms carry them in
          // history).
          tools: [],
          debug: context?.debug,
          functions: [],
        },
      },
    } as CardMessageContent);
  }

  private async withContextAndAttachments(
    context?: BoxelContext,
    attachedCards: CardDef[] = [],
    attachedFiles: FileDef[] = [],
  ): Promise<{
    context: BoxelContext | undefined;
    attachedCards: ReturnType<FileDef['serialize']>[];
    attachedFiles: ReturnType<FileDef['serialize']>[];
  }> {
    let cardFileDefs = await this.uploadCards(attachedCards);
    // Skip files that were already eagerly uploaded by startFileUpload (url
    // differs from sourceUrl, meaning they already point to Matrix media).
    let filesToUpload = attachedFiles.filter(
      (f) => !f.url || f.url === f.sourceUrl,
    );
    let uploadedBySourceUrl = new Map<string, FileDef>();
    if (filesToUpload.length > 0) {
      let uploaded = await this.uploadFiles(filesToUpload);
      for (let file of uploaded) {
        if (file.sourceUrl) {
          uploadedBySourceUrl.set(file.sourceUrl, file);
        }
      }
    }
    let filesForMessage = attachedFiles.map((file) => {
      let replacement = file.sourceUrl
        ? uploadedBySourceUrl.get(file.sourceUrl)
        : undefined;
      return replacement ?? file;
    });

    return {
      context,
      attachedCards: cardFileDefs.map((file: FileDef) => file.serialize()),
      attachedFiles: filesForMessage.map((file: FileDef) => file.serialize()),
    };
  }

  getLastActiveTimestamp(roomId: string, defaultTimestamp: number) {
    let matrixRoom = this.client.getRoom(roomId);
    let lastMatrixEvent = matrixRoom?.getLastActiveTimestamp();
    // Renaming a session counts as activity and moves it to the top of the
    // past-sessions list. A rename is recorded as an `m.room.name` state event,
    // but `getLastActiveTimestamp()` only inspects the live timeline. After a
    // reload the fresh sync can surface that rename as current room state rather
    // than a timeline event, so the room's last-active time would otherwise
    // regress to its last message and the rename's ordering would be lost. Fold
    // the rename's timestamp in so a renamed session keeps its place.
    let nameEventTimestamp = matrixRoom?.currentState
      ?.getStateEvents('m.room.name', '')
      ?.getTs();
    let candidates = [lastMatrixEvent, nameEventTimestamp].filter(
      (timestamp): timestamp is number => typeof timestamp === 'number',
    );
    if (candidates.length === 0) {
      return defaultTimestamp;
    }
    return Math.max(...candidates);
  }

  async requestChangeEmailToken(
    email: string,
    clientSecret: string,
    sendAttempt: number,
  ) {
    return await this.client.requestEmailToken(
      email,
      clientSecret,
      sendAttempt,
    );
  }

  // Redeems a login token. A hand-off from the secure origin names the device
  // to sign in as, the one the secure window's session is bound to.
  async loginWithSsoToken({ token, deviceId, handoff }: LoginHandoff) {
    let waiterToken = signInWaiter.beginAsync();
    try {
      await this.ready;
      if (handoff && deviceId) {
        // An account switch's hand-off token, which the homeserver's
        // `boxel_handoff` module redeems with the realm server (ADR 061).
        return await this.client.login(HANDOFF_LOGIN_TYPE, {
          identifier: { type: 'm.id.user', user: handoff.userId },
          token,
          device_id: deviceId,
        });
      }
      if (deviceId) {
        return await this.client.login('m.login.token', {
          token,
          device_id: deviceId,
        });
      }
      return await this.client.loginWithToken(token);
    } finally {
      signInWaiter.endAsync(waiterToken);
    }
  }

  // Redeems a login token the app didn't ask for, to name the account it signs
  // in as before the user agrees to it. The session it makes is returned,
  // not signed in with: the live client keeps whatever session it holds.
  async redeemLoginToken({ token }: LoginHandoff): Promise<LoginResponse> {
    let waiterToken = signInWaiter.beginAsync();
    try {
      await this.ready;
      // Sent with the live client, which adds its access token, if any;
      // `/login` ignores it for `m.login.token`.
      let auth = await this.client.loginRequest({
        type: 'm.login.token',
        token,
      });
      // The session lives only in memory until the user chooses, so leaving
      // the page first ends it on the server, or nothing ever could.
      let endOnLeave = () => {
        fetch(`${matrixURL.replace(/\/$/, '')}/_matrix/client/v3/logout`, {
          method: 'POST',
          keepalive: true,
          headers: { Authorization: `Bearer ${auth.access_token}` },
        }).catch(() => undefined);
      };
      window.addEventListener('pagehide', endOnLeave);
      this.unchosenLogins.set(auth.access_token, () =>
        window.removeEventListener('pagehide', endOnLeave),
      );
      return auth;
    } finally {
      signInWaiter.endAsync(waiterToken);
    }
  }

  // Sessions `redeemLoginToken` made that the user hasn't chosen yet, by
  // access token, each with what stops it ending when the page goes away.
  private unchosenLogins = new Map<string, () => void>();

  private chooseLogin(auth: LoginResponse) {
    this.unchosenLogins.get(auth.access_token)?.();
    this.unchosenLogins.delete(auth.access_token);
  }

  // Ends a session `redeemLoginToken` made that the user turned down, on the
  // server, so it doesn't stay behind. The request is sent, but not waited
  // for, so a slow Matrix server can't hold up what the user does next.
  discardLogin(auth: LoginResponse): void {
    this.chooseLogin(auth);
    this.clientToSignOut(auth)
      .logout(true)
      .catch((e) => console.error('Error ending a declined sign-in', e));
  }

  getRoomData(roomId: string) {
    return this.roomDataMap.get(roomId);
  }

  // The model ids the room may switch to: the ones its model picker offers.
  // `roomId` is undefined for a room that does not exist yet. Waits for a
  // system card that is still loading, so that its models are not refused in
  // the meantime. The used models come from the room's events, which exist
  // whether or not the room is rendered.
  async pickableModelIds(roomId: string | undefined): Promise<string[]> {
    let systemCard = await this.systemCardReady();
    let events = roomId ? (this.getRoomData(roomId)?.events ?? []) : [];
    return pickableModelIds(systemCard, usedLLMsFromEvents(events));
  }

  private setRoomData(roomId: string, roomData: Room) {
    this.roomDataMap.set(roomId, roomData);
    if (!this.roomResourcesCache.has(roomId)) {
      this.roomResourcesCache.set(
        roomId,
        getRoom(
          this,
          () => roomId,
          () => {
            let data = this.getRoomData(roomId);
            // Return both _events and _roomState (via hasRoomState) so the
            // resource re-runs when either changes. processRoomTask returns
            // early if the aiBot isn't in memberIds, and memberIds is
            // derived from _roomState (set by drainRoomState) independently
            // from _events (updated by drainTimeline). Encoding both as the
            // returned arg ensures invalidation regardless of whether
            // ember-resources reacts to consumed-but-unreturned tracked deps
            // or only to argument value changes.
            return [data?.events, data?.hasRoomState] as const;
          },
        ),
      );
    }
  }

  // The default skills for a new AI room, as skill ids. When the user's active
  // system card lists any default skills — legacy `Skill` cards, `.md` skill
  // files, or both — those win. Otherwise the room gets the skills index, whose
  // body names everything the model can then pull on demand. Either way the set
  // does not depend on the submode: the index covers coding and runtime work
  // alike, so entering code mode needs no second activation pass. Ids may name
  // a `.md` skill file or a legacy `Skill` card; callers resolve them
  // kind-agnostically via `loadSkillSource`.
  async loadDefaultSkills(): Promise<string[]> {
    let systemCard = await this.systemCardReady();
    let configuredIds = [
      ...(systemCard?.defaultSkillCards ?? []),
      ...(systemCard?.defaultSkillFiles ?? []),
    ]
      .map((skill) => skill?.id)
      .filter((id): id is NonNullable<typeof id> => Boolean(id));
    if (configuredIds.length) {
      return configuredIds;
    }

    return [skillsIndexId];
  }

  @cached
  get roomResources() {
    let resources: TrackedMap<string, RoomResource> = new TrackedMap();
    for (let roomId of this.roomDataMap.keys()) {
      if (!this.roomResourcesCache.get(roomId)) {
        continue;
      }
      resources.set(roomId, this.roomResourcesCache.get(roomId)!);
    }
    return resources;
  }

  resetState() {
    this.teardownClient();
    this.roomDataMap.clear();
    this.roomMembershipQueue = [];
    this.roomStateQueue = [];
    for (let roomResource of this.roomResourcesCache.values()) {
      roomResource.teardown();
    }
    this.roomResourcesCache.clear();
    this.canceledActionMessageIdByRoom.clear();
    this.failedToolState.clear();
    this.reasoningExpandedState.clear();
    this.timelineQueue = [];
    this.flushMembership = undefined;
    this.flushTimeline = undefined;
    this.flushRoomState = undefined;
    this.timelineLoadingState.clear();
    this._client = this.#matrixSDK?.createClient({ baseUrl: matrixURL });
    this.dashboardState = {};
    this.pendingDashboardAgentPick = undefined;
    this.pendingGetStartedSteps = undefined;
    this.dashboardSession++;
    this.dashboardWrites = Promise.resolve();
    this.dashboardEchoesPending = [];
    this._currentRoomId = undefined;
    if (isTesting() && this.session.isAuthenticated) {
      console.warn(
        '[login-diag] postLoginCompleted reset to false via resetState()\n' +
          new Error().stack,
      );
    }
    this.setPostLoginCompleted(false, 'resetState');
    this.bootedFromLegacyRealmsList = false;
    this._isLoadingMoreAIRooms = false;
    this.messagesToSend.clear();
    this.cardsToSend.clear();
    this.filesToSend.clear();
    this.currentUserEventReadReceipts.clear();
    this.restoredDraftRooms = new Set();
    this.hydratedPendingSendRooms = new Set();
    this.sentClientGeneratedIds.clear();
    this.aiRoomIds.clear();
    this.initialSyncCompleted = false;
    this.initialSyncCompletedDeferred = new Deferred<void>();
    this.roomsWaitingForSync.clear();
    this._systemCardInvalidationUnsub?.();
    this._systemCardInvalidationUnsub = undefined;
    this.loadSystemCardTask.cancelAll();
    this._userChoiceId = undefined;
    this._systemCardWasLost = false;
    this._systemCard = undefined;
    this._systemCardLoadFailed = false;
    this.startedAtTs = -1;
    // `#clientReadyDeferred` is deliberately left alone. It gates on "the SDK
    // has loaded and a client exists" — a condition this reset preserves, since
    // the client is recreated synchronously above whenever the SDK is loaded.
    // Replacing it with a fresh deferred would strand every post-logout
    // `createRealmSession()` await: `loadSDK()`, the only fulfiller, runs once
    // at boot and never re-runs.
  }

  private teardownClient() {
    if (this.#eventBindings && this._client) {
      this.unbindEventListeners();
    }
    this.slidingSync?.off?.(
      SlidingSyncEvent.Lifecycle,
      this.onSlidingSyncLifecycle,
    );
    this.slidingSync?.stop?.();
    this.slidingSync = undefined;
    this._client?.stopClient?.();
  }

  markActionAsCanceled(roomId: string, eventId: string) {
    this.canceledActionMessageIdByRoom.set(roomId, eventId);
  }

  getLastCanceledActionEventId(roomId: string): string | undefined {
    return this.canceledActionMessageIdByRoom.get(roomId);
  }

  private bindEventListeners() {
    if (!this.#eventBindings) {
      throw new Error(
        `cannot bind to matrix events before the matrix SDK has loaded`,
      );
    }
    for (let [event, handler] of this.#eventBindings) {
      this.client.on(event, handler);
    }
  }
  private unbindEventListeners() {
    if (!this.#eventBindings) {
      throw new Error(
        `cannot unbind to matrix events before the matrix SDK has loaded`,
      );
    }
    for (let [event, handler] of this.#eventBindings) {
      this.client.off(event, handler);
    }
  }

  async createRoom(opts: MatrixSDK.ICreateRoomOpts) {
    let result = await this.client.createRoom(opts);
    await this.waitForRoomSync(result.room_id);
    return result;
  }

  async waitForRoomSync(roomId: string) {
    let deferred = this.roomsWaitingForSync.get(roomId);
    if (!deferred) {
      deferred = new Deferred<void>();
      this.roomsWaitingForSync.set(roomId, deferred);
    }
    await deferred.promise;
    this.roomsWaitingForSync.delete(roomId);
  }

  async createCard<T extends typeof BaseDef>(
    codeRef: ResolvedCodeRef,
    attr: Record<string, any>,
  ) {
    let data: LooseCardResource = {
      meta: {
        adoptsFrom: codeRef,
      },
      attributes: {
        ...attr,
      },
    };
    let card = await this.cardAPI.createFromSerialized<T>(
      data,
      { data },
      undefined,
    );
    return card;
  }

  async getProfileInfo(userId: string) {
    return await this.client.getProfileInfo(userId);
  }

  async getThreePids() {
    return await this.client.getThreePids();
  }

  async deleteThreePid(medium: string, address: string) {
    return await this.client.deleteThreePid(medium, address);
  }

  async setPowerLevel(roomId: string, userId: string, powerLevel: number) {
    let roomData = this.ensureRoomData(roomId);
    await roomData.mutex.dispatch(async () => {
      return this.client.setPowerLevel(roomId, userId, powerLevel);
    });
  }

  // Applies `decideRoomInvite` (ADR 011 §1.5) to every invite into an
  // existing room, whichever tool or workflow asks for it.
  async inviteUserToRoom(roomId: string, userId: string) {
    let decision = decideRoomInvite(userId, this.userId!);
    if (!decision.allowed) {
      throw new Error(
        `cannot invite: ${decision.reason}. Boxel invites only the AI bot and the submission bot, because a person's Matrix id is shown only to users who share a realm with them (ADR 011 §1.5).`,
      );
    }
    let roomData = this.ensureRoomData(roomId);
    await roomData.mutex.dispatch(async () => {
      return this.client.invite(roomId, userId);
    });
  }

  async getStateEvent(
    roomId: string,
    eventType: string,
    stateKey: string = '',
  ) {
    return this.client.getStateEvent(roomId, eventType, stateKey);
  }

  async getStateEventSafe(
    roomId: string,
    eventType: string,
    stateKey: string = '',
  ) {
    try {
      return await withTimeout(
        this.client.getStateEvent(roomId, eventType, stateKey),
        STATE_EVENT_TIMEOUT_MS,
        `Reading ${eventType}`,
      );
    } catch (e: unknown) {
      if (e instanceof Error && 'errcode' in e && e.errcode === 'M_NOT_FOUND') {
        // this is fine, it just means the state event doesn't exist yet
        return undefined;
      } else {
        throw e;
      }
    }
  }

  // The caller holds the room's lock. `localTimeoutMs` aborts a request that
  // has no headers yet; the SDK stops watching it once they arrive, so the
  // outer limit covers a body that never does.
  private async putStateEvent(
    roomId: string,
    eventType: string,
    content: Record<string, any>,
    stateKey: string,
  ) {
    return await withTimeout(
      this.client.sendStateEvent(roomId, eventType, content, stateKey, {
        localTimeoutMs: STATE_EVENT_TIMEOUT_MS,
      }),
      STATE_EVENT_TIMEOUT_MS,
      `Saving ${eventType}`,
    );
  }

  async sendStateEvent(
    roomId: string,
    eventType: string,
    content: Record<string, any>,
    stateKey: string = '',
  ): Promise<string> {
    let roomData = this.ensureRoomData(roomId);
    return await roomData.mutex.dispatch(async () => {
      let { event_id: eventId } = await this.putStateEvent(
        roomId,
        eventType,
        content,
        stateKey,
      );
      roomData.savedStateEventIds.push(eventId);
      return eventId;
    });
  }

  async updateStateEvent(
    roomId: string,
    eventType: string,
    stateKey: string = '',
    transformContent: (
      content: Record<string, any>,
    ) => Promise<Record<string, any>>,
  ) {
    let roomData = this.ensureRoomData(roomId);
    await roomData.mutex.dispatch(async () => {
      let currentContent = await this.getStateEventSafe(
        roomId,
        eventType,
        stateKey,
      );

      // Store the original content string for comparison
      let currentContentString = stringify(currentContent ?? {});
      let newContent = await transformContent(currentContent ?? {});

      // Skip sending state event if content hasn't changed
      if (currentContentString === stringify(newContent)) {
        return;
      }

      return this.putStateEvent(roomId, eventType, newContent, stateKey);
    });
  }

  async leave(roomId: string) {
    let roomData = this.ensureRoomData(roomId);
    await roomData.mutex.dispatch(async () => {
      return this.client.leave(roomId);
    });
  }

  async forget(roomId: string) {
    let roomData = this.ensureRoomData(roomId);
    await roomData.mutex.dispatch(async () => {
      return this.client.forget(roomId);
    });
  }

  async setRoomName(roomId: string, name: string) {
    let roomData = this.ensureRoomData(roomId);
    await roomData.mutex.dispatch(async () => {
      return this.client.setRoomName(roomId, name);
    });
  }

  // Type of matrixEvent is a partial MatrixEvent because a couple of places
  // where this method is called don't have the full MatrixEvent type available
  async sendReadReceipt(
    matrixEvent: Pick<MatrixEvent, 'getId' | 'getRoomId' | 'getTs'>,
  ) {
    return await this.client.sendReadReceipt(matrixEvent as MatrixEvent);
  }

  private async loadAllTimelineEvents(roomId: string) {
    let roomData = this.ensureRoomData(roomId);
    let room = this.client.getRoom(roomId);
    let roomResource = this.roomResources.get(roomId);

    if (!room || !roomResource) {
      throw new Error(`Cannot find room with id ${roomId}`);
    }

    if (this.timelineLoadingState.get(roomId)) {
      return;
    }

    this.timelineLoadingState.set(roomId, true);
    try {
      // Create a filter that includes all events
      let filter = new Filter(this.client.getUserId()!, 'old_messages');
      filter.setDefinition({
        room: {
          timeline: {
            limit: 100,
            'org.matrix.msc3874.not_rel_types': ['m.replace'],
          },
        },
      });

      // Get or create a filtered timeline set
      let timelineSet = room.getOrCreateFilteredTimelineSet(filter, {
        prepopulateTimeline: true,
        useSyncEvents: true,
      });

      let timeline = timelineSet.getLiveTimeline();
      if (timeline.getPaginationToken('b' as MatrixSDK.Direction) == null) {
        return;
      }

      while (timeline.getPaginationToken('b' as MatrixSDK.Direction) != null) {
        await this.client.paginateEventTimeline(timeline, {
          backwards: true,
        });
      }

      let rs = room.getLiveTimeline().getState('f' as MatrixSDK.Direction);
      if (rs) {
        roomData.notifyRoomStateUpdated(rs);
      }

      // Wait for all events to be loaded in roomResource
      let events = timeline.getEvents();
      this.timelineQueue.push(...events.map((e) => ({ event: e })));
      await this.drainTimeline();
      await this.roomResources.get(roomId)?.processing;
    } finally {
      this.timelineLoadingState.set(roomId, false);
    }
  }

  get isLoadingTimeline() {
    if (!this.currentRoomId) {
      return false;
    }
    return this.timelineLoadingState.get(this.currentRoomId) ?? false;
  }

  // Five-layer resolver guaranteeing defined `toolsSupported` + `inputModalities`
  // on the wire. `reasoningEffort` is a user choice, never auto-filled from
  // the curated fallback or the conservative floor.
  //
  //   1. caller overrides (preserves explicit false / explicit values)
  //   2. SystemCard.modelConfigurations match by modelId, in the card the
  //      caller names or else the active card
  //   3. DEFAULT_FALLBACK_MODELS match by modelId
  //   4. most-recent valid prior app.boxel.active-llm event in this room
  //      for the same model (skips CS-11249-era broken events)
  //   5. conservative floor: tools off, modalities text-only
  //
  // Layer 4 reads in-memory events only; if the timeline isn't paginated yet
  // (rare race) it degrades to layer 5, which is the safe direction.
  resolveActiveLLMConfig(
    roomId: string,
    model: string,
    callerOverrides?: {
      toolsSupported?: boolean;
      inputModalities?: string[];
      reasoningEffort?: string;
    },
    from?: { systemCard: SystemCard | undefined },
  ): {
    toolsSupported: boolean;
    inputModalities: string[];
    reasoningEffort?: string;
  } {
    let toolsSupported: boolean | undefined = callerOverrides?.toolsSupported;
    let inputModalities: string[] | undefined =
      callerOverrides?.inputModalities;
    let reasoningEffort: string | undefined = callerOverrides?.reasoningEffort;

    let systemCard = from ? from.systemCard : this.systemCard;
    let scMatch = systemCard?.modelConfigurations?.find(
      (c) => c.modelId === model,
    );
    if (scMatch) {
      if (
        toolsSupported === undefined &&
        scMatch.toolsSupported !== undefined
      ) {
        toolsSupported = scMatch.toolsSupported;
      }
      if (
        inputModalities === undefined &&
        scMatch.inputModalities !== undefined
      ) {
        inputModalities = scMatch.inputModalities;
      }
      if (
        reasoningEffort === undefined &&
        scMatch.reasoningEffort !== undefined
      ) {
        reasoningEffort = scMatch.reasoningEffort;
      }
    }

    let fb = DEFAULT_FALLBACK_MODELS.find((m) => m.modelId === model);
    if (fb) {
      if (toolsSupported === undefined) {
        toolsSupported = fb.toolsSupported;
      }
      if (inputModalities === undefined) {
        inputModalities = fb.inputModalities;
      }
    }

    if (
      toolsSupported === undefined ||
      inputModalities === undefined ||
      reasoningEffort === undefined
    ) {
      let roomData = this.getRoomData(roomId);
      let mostRecent: ActiveLLMEvent | undefined;
      for (let e of roomData?.events ?? []) {
        if (e.type !== APP_BOXEL_ACTIVE_LLM) continue;
        let candidate = e as ActiveLLMEvent;
        if (
          candidate.content.model !== model ||
          candidate.content.toolsSupported === undefined ||
          candidate.content.inputModalities === undefined
        ) {
          continue;
        }
        if (
          !mostRecent ||
          (candidate.origin_server_ts ?? 0) > (mostRecent.origin_server_ts ?? 0)
        ) {
          mostRecent = candidate;
        }
      }
      if (mostRecent) {
        if (toolsSupported === undefined) {
          toolsSupported = mostRecent.content.toolsSupported;
        }
        if (inputModalities === undefined) {
          inputModalities = mostRecent.content.inputModalities;
        }
        if (
          reasoningEffort === undefined &&
          mostRecent.content.reasoningEffort !== undefined
        ) {
          reasoningEffort = mostRecent.content.reasoningEffort;
        }
      }
    }

    if (toolsSupported === undefined) {
      toolsSupported = false;
    }
    if (inputModalities === undefined) {
      inputModalities = ['text'];
    }

    return { toolsSupported, inputModalities, reasoningEffort };
  }

  async sendActiveLLMEvent(
    roomId: string,
    model: string,
    callerOverrides?: {
      toolsSupported?: boolean;
      inputModalities?: string[];
      reasoningEffort?: string;
    },
    // The card the model was picked from, or no card when it was picked with
    // none active. Without `from`, the model's configuration comes from the
    // active card, once it has loaded.
    from?: { systemCard: SystemCard | undefined },
  ): Promise<string> {
    let systemCard = from ? from.systemCard : await this.systemCardReady();
    let caps = this.resolveActiveLLMConfig(roomId, model, callerOverrides, {
      systemCard,
    });
    return await this.sendStateEvent(roomId, APP_BOXEL_ACTIVE_LLM, {
      model,
      toolsSupported: caps.toolsSupported,
      reasoningEffort: caps.reasoningEffort,
      inputModalities: caps.inputModalities,
    });
  }

  async sendLLMModeEvent(roomId: string, mode: LLMMode): Promise<string> {
    return await this.sendStateEvent(roomId, APP_BOXEL_LLM_MODE, { mode });
  }

  private async addRoomEvent(event: TempEvent, oldEventId?: string) {
    let { room_id: roomId } = event;

    if (!roomId) {
      throw new Error(
        `bug: roomId is undefined for event ${JSON.stringify(event, null, 2)}`,
      );
    }

    //We don't need to store auth room events
    if (!this.aiRoomIds.has(roomId)) {
      return;
    }
    let roomData = this.ensureRoomData(roomId);
    roomData.addEvent(event, oldEventId);
  }

  private ensureRoomData(roomId: string) {
    let roomData = this.getRoomData(roomId);
    if (!roomData) {
      roomData = new Room(roomId);
      this.setRoomData(roomId, roomData);
    }
    return roomData;
  }

  private onMembership = (event: MatrixEvent, member: RoomMember) => {
    this.roomMembershipQueue.push({ event, member });
    debounce(this, this.drainMembership, 100);
  };

  private async drainMembership() {
    await this.flushMembership;

    let eventsDrained: () => void;
    this.flushMembership = new Promise((res) => (eventsDrained = res));

    try {
      let events = [...this.roomMembershipQueue];
      this.roomMembershipQueue = [];

      await Promise.all(
        events.map(({ event: { event, status } }) =>
          this.addRoomEvent({ ...event, status }),
        ),
      );

      // For rooms that we have been invited to we are unable to get the full
      // timeline event yet (it's not available until we join the room), but we
      // still need to get enough room state events to reasonably render the
      // room card.
      for (let {
        event: { event: rawEvent },
        member,
      } of events) {
        let event = rawEvent as DiscreteMatrixEvent;
        let { room_id: roomId } = rawEvent as DiscreteMatrixEvent;
        if (!roomId) {
          throw new Error(
            `bug: roomId is undefined for event ${JSON.stringify(
              event,
              null,
              2,
            )}`,
          );
        }
        let room = this.client.getRoom(roomId);
        if (!room) {
          throw new Error(
            `bug: should never get here--matrix sdk returned a null room for ${roomId}`,
          );
        }

        if (
          member.userId === this.client.getUserId() &&
          event.type === 'm.room.member' &&
          room.getMyMembership() === 'invite'
        ) {
          if (event.content.membership === 'invite') {
            let stateEvents = room
              .getLiveTimeline()
              .getState('f' as MatrixSDK.Direction)?.events;
            if (!stateEvents) {
              throw new Error(
                `bug: cannot get state events for room ${roomId}`,
              );
            }
            for (let eventType of STATE_EVENTS_OF_INTEREST) {
              let events = stateEvents.get(eventType);
              if (!events) {
                continue;
              }
              await Promise.all(
                [...events.values()]
                  .map((e) => ({
                    ...e.event,
                    // annoyingly these events have been stripped of their id's
                    event_id: `${roomId}_${eventType}_${e.localTimestamp}`,
                    status: e.status,
                  }))
                  .map((event) => this.addRoomEvent(event)),
              );
            }
          }
        }
      }
    } finally {
      eventsDrained!();
    }
  }

  private onReceipt = async (e: MatrixEvent) => {
    let userId = this.client.credentials.userId;
    if (userId) {
      let eventIds = Object.keys(e.getContent());
      for (let eventId of eventIds) {
        let receipt = e.getContent()[eventId]['m.read'][userId];
        if (receipt) {
          this.addEventReadReceipt(eventId, { readAt: receipt.ts });
        }
      }
    }
  };

  private onRoomStateUpdate = (rs: MatrixSDK.RoomState) => {
    this.roomStateQueue.push(rs);
    debounce(this, this.drainRoomState, 100);
  };

  private drainRoomState = async () => {
    await this.flushRoomState;

    let roomStateUpdatesDrained: () => void;
    this.flushRoomState = new Promise((res) => (roomStateUpdatesDrained = res));

    let roomStates = [...this.roomStateQueue];
    this.roomStateQueue = [];
    const roomStateMap = new Map<string, MatrixSDK.RoomState>();
    for (const rs of roomStates) {
      roomStateMap.set(rs.roomId, rs);
    }
    roomStates = Array.from(roomStateMap.values());
    for (let rs of roomStates) {
      // The auth rooms are not stored
      // so we don't need to process the state updates
      if (!this.aiRoomIds.has(rs.roomId)) {
        continue;
      }
      let roomData = this.ensureRoomData(rs.roomId);
      roomData.notifyRoomStateUpdated(rs);
    }
    roomStateUpdatesDrained!();
  };

  private onTimeline = (e: MatrixEvent) => {
    this.timelineQueue.push({ event: e });
    debounce(this, this.drainTimeline, 100);
  };

  // ai-bot streams in-flight response previews as `app.boxel.response-stream`
  // to-device messages (see AI_BOT_STREAMING_MODE=to-device). The raw client is
  // private and all its event bindings live here, so we fan the previews out to
  // the RoomResource(s) that registered via `onResponseStreamPreview`; each
  // handler self-filters by roomId.
  #responseStreamPreviewHandlers = new Set<
    (payload: AppBoxelResponseStreamContent) => void
  >();

  private onToDeviceEvent = (e: MatrixEvent) => {
    if (e.getType() !== APP_BOXEL_RESPONSE_STREAM_EVENT_TYPE) {
      return;
    }
    // A to-device message can be sent by any Matrix user directly to a device —
    // room membership isn't required — so, unlike the room-event path (which
    // implicitly trusts in-room ai-bot authorship), verify the sender before
    // hydrating a preview into the assistant's bubble. This also short-circuits
    // the fan-out for unrelated to-device traffic.
    if (e.getSender() !== this.aiBotUserId) {
      return;
    }
    let payload = e.getContent() as AppBoxelResponseStreamContent;
    for (let handler of this.#responseStreamPreviewHandlers) {
      handler(payload);
    }
  };

  onResponseStreamPreview(
    handler: (payload: AppBoxelResponseStreamContent) => void,
  ): () => void {
    this.#responseStreamPreviewHandlers.add(handler);
    return () => {
      this.#responseStreamPreviewHandlers.delete(handler);
    };
  }

  private onUpdateEventStatus = (
    e: MatrixEvent,
    _room: unknown,
    maybeOldEventId?: string,
  ) => {
    this.timelineQueue.push({ event: e, oldEventId: maybeOldEventId });
    debounce(this, this.drainTimeline, 100);
  };

  private buildEventForProcessing(event: MatrixEvent) {
    // Restructure the event, ensuring keys exist
    let restructuredEvent = {
      ...event.event,
      status: event.status,
      content: event.getContent() || undefined,
      error: event.error ?? undefined,
    };
    // Make a deep copy of the event to avoid mutating the original Matrix SDK event
    // This is necessary because the event returned is one we pass in, and this function
    // may run before the event itself is sent.
    // To avoid hard to track down bugs, we make a deep copy of the event here.
    return cloneDeep(restructuredEvent);
  }

  private async drainTimeline() {
    let waiterToken = timelineDrainWaiter.beginAsync();
    let eventsDrained: (() => void) | undefined;
    try {
      await this.flushTimeline;
      this.flushTimeline = new Promise((res) => (eventsDrained = res));
      let events = [...this.timelineQueue];
      this.timelineQueue = [];
      for (let { event, oldEventId } of events) {
        await this.client?.decryptEventIfNeeded(event);
        await this.processDecryptedEvent(
          this.buildEventForProcessing(event),
          oldEventId,
        );
      }
    } finally {
      eventsDrained?.();
      timelineDrainWaiter.endAsync(waiterToken);
    }
  }

  private async processDecryptedEvent(event: TempEvent, oldEventId?: string) {
    // Graceful test teardown: ignore late events after the service is destroyed.
    if (this.isDestroying || this.isDestroyed) {
      return;
    }

    let { room_id: roomId } = event;
    if (!roomId) {
      throw new Error(
        `bug: roomId is undefined for event ${JSON.stringify(event, null, 2)}`,
      );
    }
    let room = this.client.getRoom(roomId);
    if (!room) {
      throw new Error(
        `bug: should never get here--matrix sdk returned a null room for ${roomId}`,
      );
    }

    let userId = this.client.getUserId();
    if (!userId) {
      throw new Error(
        `bug: userId is required for event ${JSON.stringify(event, null, 2)}`,
      );
    }

    // We might still receive events from the rooms that the user has left.
    let member = room.getMember(userId);
    if (!member || member.membership !== 'join') {
      return;
    }

    if (!this.aiRoomIds.has(roomId)) {
      this.processDecryptedEventFromAuthRoom(event);
      return;
    }

    // cgi→oldEventId bridge: if doSendMessage previously injected a synthetic
    // optimistic event with event_id `local-${cgi}`, hand that id to addEvent
    // as oldEventId so Room.addEvent replaces the synthetic in-place. Without
    // this bridge the synthetic and the real echo would both live in
    // roomData.events and every consumer iterating `roomResource.events` (the stop rule,
    // usedLLMs, llmModeEvents, command/code-patch result lookups, MessageBuilder's
    // `events` argument) would double-count.
    let cgi = event.content?.clientGeneratedId as string | undefined;
    if (cgi && !oldEventId) {
      let existing = this.getRoomData(roomId)?.events.find((e) => {
        let eContent = (e as any).content;
        return (
          eContent?.clientGeneratedId === cgi &&
          typeof (e as any).event_id === 'string' &&
          (e as any).event_id.startsWith('local-')
        );
      });
      if (existing) {
        oldEventId = (existing as any).event_id;
      }
    }

    // An event too large for Matrix carries some fields in Matrix media; they
    // are put back before anything reads the event.
    await this.restoreExternalFields(event);
    await this.addRoomEvent(event, oldEventId);

    // Drop the persisted pending entry only once matrix-js-sdk has finalized
    // the send. EventStatus is null/undefined for fully-delivered events (the
    // SDK clears it after the server ack); 'sent' covers the intermediate
    // "echo accepted, awaiting ack" state. Removing earlier (e.g. on the
    // initial 'sending' local echo) would defeat a later patchPendingSend(
    // 'not_sent') because the persisted entry would already be gone, so a
    // failed send wouldn't survive a reload. 'not_sent' / 'cancelled' flow
    // through patchPendingSend instead and keep the entry around so the
    // failed bubble can be restored on reload.
    let isTerminalSent =
      event.status === null ||
      event.status === undefined ||
      (event.status as string) === 'sent';
    if (cgi && isTerminalSent && event.sender === this.userId) {
      this.localPersistenceService.removePendingSend(roomId, cgi);
    }

    if (
      event.type === 'm.room.message' &&
      getToolRequests(event.content)?.length &&
      event.content?.isStreamingFinished
    ) {
      this.toolService.queueEventForToolProcessing(event);
    }
  }

  private async restoreExternalFields(event: TempEvent) {
    let errors = await restoreExternalFields(event.content, async (mxcUrl) => {
      let response = await this.fetchMatrixHostedFile(mxcUrl);
      return await response.text();
    });
    for (let error of errors) {
      console.error(`event ${event.event_id}: ${error}`);
    }
  }

  private async processDecryptedEventFromAuthRoom(event: TempEvent) {
    // patch in any missing room events--this will support dealing with local
    // echoes, migrating older histories as well as handle any matrix syncing gaps
    // that might occur
    if (
      event.type === 'm.room.message' &&
      event.content?.msgtype === APP_BOXEL_REALM_SERVER_EVENT_MSGTYPE
    ) {
      await this.realmServer.handleEvent(event);
    } else if (
      event.type === APP_BOXEL_REALM_EVENT_TYPE &&
      event.sender &&
      event.content
    ) {
      realmEventsLogger.debug('Received realm event', event);
      if (
        this.startedAtTs === -1 ||
        (event.origin_server_ts || 0) < this.startedAtTs
      ) {
        realmEventsLogger.debug(
          'Ignoring realm event because it occurred before the client started',
          event,
        );
        return;
      }

      const content = event.content as RealmEventContent;
      if (!content.realmURL) {
        realmEventsLogger.debug(
          'Ignoring realm event because no realm URL was provided',
          event,
        );
        return;
      }

      (content as any).origin_server_ts = event.origin_server_ts;
      this.messageService.relayRealmEvent(content);
    }
  }

  private clearAuth() {
    if (!areSharedSessionsHeld()) {
      this.storage?.removeItem('auth');
    }
    this.localPersistenceService.setCurrentRoomId(undefined);
  }

  // The realm-server and per-realm session tokens are persisted apart from the
  // Matrix session, and a session-room claim inside the realm-server token is
  // the identity a later realm-auth handshake adopts: leaving a previous
  // account's keys behind hands the next account a session room belonging to
  // that one, which it is not invited to and cannot join. Forget them whenever
  // the persisted account changes.
  private forgetRealmSessionTokens() {
    if (areSharedSessionsHeld()) {
      return;
    }
    window.localStorage.removeItem(RealmServerSessionLocalStorageKey);
    window.localStorage.removeItem(SessionLocalStorageKey);
  }

  loadMoreAIRooms() {
    this.loadMoreAIRoomsTask.perform();
  }

  private loadMoreAIRoomsTask = dropTask(async () => {
    if (!this.slidingSync) {
      throw new Error(
        'To load more AI rooms, sliding sync must be initialized',
      );
    }

    let currentList = this.slidingSync.getListParams(
      SLIDING_SYNC_AI_ROOM_LIST_NAME,
    );
    if (!currentList) return;

    let currentRange = currentList.ranges[0];
    if (!currentRange) return;

    if (this.aiRoomIds.size < currentRange[1] - 1) {
      return;
    }

    let newEndRange = currentRange[1] + 10;

    this._isLoadingMoreAIRooms = true;
    try {
      // Temporarily disable timeout to get immediate response when changing list ranges.
      // Without this, the server would hold the request open for 30 seconds waiting for
      // "new" data, even though we want the expanded range data immediately.
      // This prevents the poor UX of waiting 30 seconds after calling setListRanges.
      // @ts-expect-error bypassing "private readonly" TS annotation
      this.slidingSync.timeoutMS = 0;
      await this.slidingSync.setListRanges(SLIDING_SYNC_AI_ROOM_LIST_NAME, [
        [0, newEndRange],
      ]);
    } finally {
      // Restore normal long-polling timeout for efficient background syncing
      // @ts-expect-error bypassing "private readonly" TS annotation
      this.slidingSync.timeoutMS = SLIDING_SYNC_TIMEOUT;
      await timeout(500); // keep the spinner up a bit longer while the new rooms are rendered
      this._isLoadingMoreAIRooms = false;
    }
  });

  get isLoadingMoreAIRooms() {
    return this._isLoadingMoreAIRooms;
  }

  get systemCard() {
    return this._systemCard;
  }

  // True when the SystemCard chain itself is broken: an env-configured
  // systemCardId failed to load, or the user's choice failed AND no env
  // default is configured. Steady-state "no SystemCard at all" returns false.
  get isUsingFallbackSystemCard(): boolean {
    return this._systemCardLoadFailed;
  }

  // Whether `id` names the environment's default SystemCard. The default is
  // configured by its registered prefix while an id read from account data
  // or a card may spell the same card by URL or by an alias, so both sides
  // are folded to the key the store identifies cards by before they are
  // compared.
  isDefaultSystemCardId(id: string | undefined): boolean {
    let defaultId = ENV.defaultSystemCardId;
    if (!id || !defaultId) {
      return false;
    }
    return this.isSameCardId(id, defaultId);
  }

  private isSameCardId(a: string, b: string): boolean {
    let { virtualNetwork } = this.network;
    return (
      virtualNetwork.keyForIdentifier(a) === virtualNetwork.keyForIdentifier(b)
    );
  }

  private async setSystemCard(userChoiceId: string | undefined) {
    try {
      await this.loadSystemCardTask.perform({ userChoiceId });
    } catch (err) {
      // A newer load, or a sign-out, canceled this one.
      if (!didCancel(err)) {
        throw err;
      }
    }
  }

  // Reads the user's choice of system card from account data and loads it,
  // without making the caller wait.
  private loadSystemCardInBackground() {
    this.loadSystemCardTask
      .perform('from-account-data')
      .catch((err: unknown) => {
        if (!didCancel(err)) {
          console.error('Failed to load the system card', err);
        }
      });
  }

  // The active system card, once the latest load has finished. The boot
  // doesn't wait for the card, so code that acts on it, rather than only
  // showing it, reads it here.
  async systemCardReady(): Promise<SystemCard | undefined> {
    let load = this.loadSystemCardTask.last;
    while (load && !load.isFinished) {
      try {
        await load;
      } catch {
        // Canceled by a newer load or a sign-out, or failed and logged where
        // it was performed.
      }
      load = this.loadSystemCardTask.last;
    }
    return this._systemCard;
  }

  // Whether a system card load is in flight. The model picker's choices come
  // from the card, so it waits for this to clear.
  get isSystemCardLoading(): boolean {
    return this.loadSystemCardTask.isRunning;
  }

  // Loads the user's choice of system card, reading it from account data first
  // when asked to. Each load restarts the one before, and a sign-out or the
  // service's teardown cancels it, so a superseded load stops at its next
  // await, without waiting for its request, and sets no card.
  private loadSystemCardTask = restartableTask(
    async (
      choice: { userChoiceId: string | undefined } | 'from-account-data',
    ) => {
      let waiterToken = systemCardWaiter.beginAsync();
      try {
        let userChoiceId: string | undefined;
        if (choice === 'from-account-data') {
          try {
            let accountData = (await this.client.getAccountDataFromServer(
              APP_BOXEL_SYSTEM_CARD_EVENT_TYPE,
            )) as { id?: string } | null;
            userChoiceId = accountData?.id;
          } catch (err) {
            // A choice that synced in before the read is the latest known.
            userChoiceId = this._userChoiceId;
            console.error(
              `Failed to read the user's system card choice, so the last known choice or the default is used`,
              err,
            );
          }
        } else {
          userChoiceId = choice.userChoiceId;
        }
        this._userChoiceId = userChoiceId;
        let envDefaultId = ENV.defaultSystemCardId;

        if (userChoiceId && userChoiceId === this._systemCard?.id) {
          this._systemCardLoadFailed = false;
          return;
        }

        let loadedCard: SystemCard | undefined;
        let userChoiceFailed = false;
        if (userChoiceId) {
          let result = await this.store.get(userChoiceId);
          if (isCardErrorJSONAPI(result)) {
            console.error(
              `Error loading user-chosen system card: ${stringifyErrorForLog(result)}`,
            );
            userChoiceFailed = true;
          } else {
            loadedCard = result as SystemCard;
          }
        }

        let envDefaultFailed = false;
        if (!loadedCard && envDefaultId) {
          if (
            this._systemCard &&
            this.isSameCardId(envDefaultId, this._systemCard.id)
          ) {
            loadedCard = this._systemCard;
          } else {
            let result = await this.store.get(envDefaultId);
            if (isCardErrorJSONAPI(result)) {
              console.error(
                `Error loading env default system card: ${stringifyErrorForLog(result)}`,
              );
              envDefaultFailed = true;
            } else {
              loadedCard = result as SystemCard;
            }
          }
        }

        // Clear the post-loss signal before deriving the banner state so a
        // successful resolution in this call does not re-trip the third clause.
        if (loadedCard) {
          this._systemCardWasLost = false;
        }
        this._systemCardLoadFailed =
          envDefaultFailed ||
          (userChoiceFailed && !envDefaultId) ||
          (this._systemCardWasLost && !loadedCard);

        if (loadedCard?.id !== this._systemCard?.id) {
          this._systemCardInvalidationUnsub?.();
          this._systemCardInvalidationUnsub = undefined;
          this.store.dropReference(this._systemCard?.id);
          if (loadedCard) {
            this.store.addReference(loadedCard.id);
            // Capture the id in the closure — by the time the callback fires,
            // the store has evicted the card, so we cannot read it off
            // `_systemCard`.
            let subscribedId = loadedCard.id;
            this._systemCardInvalidationUnsub =
              this.store.subscribeToCardInvalidation(subscribedId, () =>
                this.onSystemCardInvalidated(subscribedId),
              );
          }
          this._systemCard = loadedCard;
        }
      } finally {
        systemCardWaiter.endAsync(waiterToken);
      }
    },
  );

  // Fires when the active SystemCard is deleted in the same session (either
  // via the in-tab UI or via a matrix-auth-room invalidation originating
  // elsewhere). Re-evaluate the chain so the fallback banner surfaces or the
  // env-default silently takes over, and clear the matrix preference when the
  // dangling id was the user's own pick so it does not keep being rebroadcast.
  private onSystemCardInvalidated = async (invalidatedId: string) => {
    let wasUserChoice = this._userChoiceId === invalidatedId;
    // Drop the doomed reference so setSystemCard does not take its id-match
    // fast path against the now-evicted instance.
    this._systemCardInvalidationUnsub?.();
    this._systemCardInvalidationUnsub = undefined;
    this.store.dropReference(this._systemCard?.id);
    this._systemCard = undefined;
    // Sticky signal that survives the asynchronous matrix account-data echo
    // below — keeps `_systemCardLoadFailed` true through any re-entry into
    // `setSystemCard(undefined)` until a replacement card actually resolves.
    this._systemCardWasLost = true;
    await this.setSystemCard(this._userChoiceId);
    if (wasUserChoice) {
      await this.setUserSystemCard(undefined);
    }
  };

  async setUserSystemCard(systemCardId: string | undefined) {
    // This sets the users account data for their preferred system card
    // If there is none, we fall back to the default
    await this.client.setAccountData(APP_BOXEL_SYSTEM_CARD_EVENT_TYPE, {
      id: systemCardId,
    });
  }

  async loadMoreAuthRooms(realms: string[]) {
    if (!this.slidingSync) {
      throw new Error(
        'To load more auth rooms, sliding sync must be initialized',
      );
    }

    let currentList = this.slidingSync.getListParams(
      SLIDING_SYNC_AUTH_ROOM_LIST_NAME,
    );
    if (!currentList) return;

    let currentRange = currentList.ranges[0];
    if (!currentRange) return;
    if (realms.length - 1 <= currentRange[1]) {
      return;
    }

    let newEndRange = realms.length - 1;
    await this.slidingSync.setListRanges(SLIDING_SYNC_AUTH_ROOM_LIST_NAME, [
      [0, newEndRange],
    ]);
  }

  private ensureMessageDraftRestored(roomId: string) {
    if (this.restoredDraftRooms.has(roomId)) {
      return;
    }
    this.restoredDraftRooms.add(roomId);

    let draft = this.localPersistenceService.getDraft(roomId);
    if (!draft) {
      return;
    }

    if (typeof draft.message === 'string' && draft.message.length > 0) {
      this.messagesToSend.set(roomId, draft.message);
    }

    if (draft.attachedCardIds && draft.attachedCardIds.length > 0) {
      this.cardsToSend.set(roomId, [...draft.attachedCardIds]);
    }

    if (draft.attachedFiles && draft.attachedFiles.length > 0) {
      let fileDefs = draft.attachedFiles
        .map((file) => this.fileAPI.createFileDef(file))
        .filter(Boolean);
      if (fileDefs.length > 0) {
        this.filesToSend.set(roomId, fileDefs as FileDef[]);
      }
    }
  }

  // Hydrate persisted optimistic sends (from a prior tab/session) into the
  // room's events list before matrix-js-sdk's /sync delivers any real echo.
  // Real echoes that match by clientGeneratedId reconcile through the bridge
  // in processDecryptedEvent; entries left in 'not_sent' surface the retry alert.
  ensurePendingSendsHydrated(roomId: string) {
    if (this.hydratedPendingSendRooms.has(roomId)) {
      return;
    }
    let userId = this.userId;
    if (!userId) {
      // Don't mark the room hydrated — a later call (once login completes)
      // must be free to try again.
      return;
    }
    let entries = this.localPersistenceService.getPendingSends(roomId);
    if (entries.length === 0) {
      this.hydratedPendingSendRooms.add(roomId);
      return;
    }
    this.hydratedPendingSendRooms.add(roomId);
    for (let entry of entries) {
      // Any entry persisted as 'sending' at hydration time is orphaned:
      // matrix-js-sdk has no live pending event for it (a fresh tab/session
      // has an empty in-memory queue), so nothing will ever reconcile it.
      // Flip it to 'not_sent' so the retry alert surfaces and canSend can
      // unblock once the user dismisses or retries.
      let effectiveStatus: PendingSendStatus =
        entry.status === 'sending' ? 'not_sent' : entry.status;
      let effectiveErrorMessage =
        effectiveStatus === 'not_sent'
          ? (entry.errorMessage ?? 'Send interrupted — retry')
          : entry.errorMessage;
      if (effectiveStatus !== entry.status) {
        this.localPersistenceService.updatePendingSendStatus(
          roomId,
          entry.clientGeneratedId,
          { status: effectiveStatus, errorMessage: effectiveErrorMessage },
        );
      }
      let event: TempEvent = {
        event_id: `local-${entry.clientGeneratedId}`,
        room_id: roomId,
        sender: userId,
        type: 'm.room.message',
        origin_server_ts: entry.createdAt || Date.now(),
        status: effectiveStatus as MatrixSDK.EventStatus,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: entry.body,
          format: 'org.matrix.custom.html',
          clientGeneratedId: entry.clientGeneratedId,
          ...(effectiveStatus === 'not_sent' && effectiveErrorMessage
            ? { errorMessage: effectiveErrorMessage }
            : {}),
          data: {
            attachedCards: entry.attachedCardIds.map((id) => ({
              sourceUrl: id,
              name: id.split('/').pop() ?? id,
              contentType: 'application/json',
            })),
            attachedFiles: entry.attachedFiles,
            context: { tools: [], functions: [] },
          },
        } as unknown as CardMessageContent,
      };
      void this.addRoomEvent(event);
    }
  }

  persistOptimisticSend(
    roomId: string,
    entry: {
      clientGeneratedId: string;
      body: string;
      attachedCardIds: string[];
      attachedFiles: ReturnType<FileDef['serialize']>[];
      createdAt: number;
    },
  ) {
    this.localPersistenceService.upsertPendingSend(roomId, {
      clientGeneratedId: entry.clientGeneratedId,
      body: entry.body,
      attachedCardIds: entry.attachedCardIds,
      attachedFiles: entry.attachedFiles.map(serializeFileForPersistence),
      createdAt: entry.createdAt,
      status: 'sending',
    });
  }

  // Look up matrix-js-sdk's view of an outgoing send by clientGeneratedId.
  // Used by doSendMessage's catch block to detect the inverse delivery race
  // (sendEvent succeeded server-side but a downstream throw escaped before the
  // local echo reconciled) — in that case the bubble must stay in 'sending'
  // and let matrix's reconciliation finish, not flash 'not_sent'.
  findPendingMatrixEventStatus(
    roomId: string,
    clientGeneratedId: string,
  ): MatrixSDK.EventStatus | null | undefined {
    let room = this.client.getRoom(roomId);
    if (!room) {
      return undefined;
    }
    // Optional-chained — the mock Room in tests doesn't implement
    // getPendingEvents. The real SDK Room always does.
    let pending = room.getPendingEvents?.() ?? [];
    let matches = pending.filter((e) => {
      let c = e.getContent() as { clientGeneratedId?: string };
      return c?.clientGeneratedId === clientGeneratedId;
    });
    if (matches.length > 0) {
      return matches[matches.length - 1].status ?? null;
    }
    // Not in the SDK's pending list — could be already-sent or never-attempted.
    let live = room
      .getLiveTimeline()
      .getEvents()
      .filter((e) => {
        let c = e.getContent() as { clientGeneratedId?: string };
        return c?.clientGeneratedId === clientGeneratedId;
      });
    if (live.length > 0) {
      return live[live.length - 1].status ?? null;
    }
    return undefined;
  }

  async getPromptParts(roomId: string) {
    const roomResource = this.roomResourcesCache.get(roomId);
    if (!roomResource) {
      throw new Error(`Room ${roomId} not found`);
    }

    const events = roomResource.events;
    if (!events || events.length === 0) {
      throw new Error('No events found in the current room to summarize');
    }

    const promptParts = await getPromptParts(
      events,
      this.aiBotUserId,
      this.client as unknown as MatrixClient,
    );

    return promptParts;
  }
}

async function getStorage() {
  let storage;

  try {
    // Chrome requires finer-grained permissions requests
    // @ts-expect-error our Typescript version doesn’t know about this API
    if (document['requestStorageAccessFor']) {
      let requestOptions = {
        localStorage: true,
      };

      storage = // @ts-expect-error nor about passing options and getting a handle back
        (await document.requestStorageAccess(requestOptions)).localStorage;
    } else {
      await document.requestStorageAccess();
      storage = window.localStorage;
    }
  } catch (e) {
    console.error('Error accessing storage', e);
    storage = window.localStorage;
  }

  return storage;
}

// True when a `.md` skill's realm-indexed content matches what the room
// already recorded, so the stored fileDef can be reused as-is. Both hashes come
// from the same content, one via the realm's index and one from the upload that
// wrote the room's copy, so equality means an upload would produce the same
// bytes. A stored def with no uploaded `url` is never reusable.
function isUnchangedMarkdownSkill(
  source: FileDef,
  stored: FileAPI.SerializedFile,
): boolean {
  return Boolean(
    source.contentHash &&
    stored.contentHash &&
    source.contentHash === stored.contentHash &&
    stored.url,
  );
}

function serializeFileForPersistence(
  f: ReturnType<FileDef['serialize']>,
): StoredPendingFile {
  // Conditional spreads avoid emitting `{ name: undefined }` keys, which
  // matters under exactOptionalPropertyTypes — see sanitizePendingFile in
  // local-persistence-service.ts for the symmetric reader.
  return {
    sourceUrl: f.sourceUrl,
    ...(f.name ? { name: f.name } : {}),
    ...(f.url ? { url: f.url } : {}),
    ...(f.contentType ? { contentType: f.contentType } : {}),
    ...(f.contentHash ? { contentHash: f.contentHash } : {}),
    ...(typeof f.contentSize === 'number'
      ? { contentSize: f.contentSize }
      : {}),
  } as StoredPendingFile;
}

declare module '@ember/service' {
  interface Registry {
    'matrix-service': MatrixService;
  }
}
