import type { CallerLimit } from './lib/oauth-provider/caller-limit.ts';
import { bearerChallenge } from './lib/oauth-provider/resource.ts';
import { findOrMountRealm } from './lib/realm-routing.ts';
import type {
  ChangeJournal,
  DBAdapter,
  DefinitionLookup,
  MediaCacheAdapter,
  QueuePublisher,
  Realm,
  VirtualNetwork,
  Prerenderer,
  LinkShapePolicy,
} from '@cardstack/runtime-common';
import type { AccountStanding } from '@cardstack/runtime-common/automation-admission';
import { DBRateLimitStore } from '@cardstack/runtime-common';
import { AuthenticationErrorMessages } from '@cardstack/runtime-common/router';
import type { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import Router from '@koa/router';
import { serverSessionCodec } from './handlers/handle-create-session.ts';
import { createServerSession } from './realm-procedures/procedures/create-server-session.ts';
import type { CreateRealmDeps } from './handlers/create-realm.ts';
import handleCreateRealmRequest from './handlers/handle-create-realm.ts';
import handleDeleteRealm from './handlers/handle-delete-realm.ts';
import {
  editWorkspacesCodec,
  userDisplayNameCodec,
  workspaceListCodec,
} from './handlers/handle-workspace-list.ts';
import { serve } from './realm-procedures/http.ts';
import type { RealmServerDeps } from './realm-procedures/server.ts';
import { listWorkspaces } from './realm-procedures/procedures/list-workspaces.ts';
import { editWorkspaces } from './realm-procedures/procedures/edit-workspaces.ts';
import { readUserDisplayName } from './realm-procedures/procedures/user-display-name.ts';
import { createUser, fetchUser } from './realm-procedures/procedures/user.ts';
import { capture } from './realm-procedures/procedures/capture.ts';
import { connectStatus } from './realm-procedures/procedures/connect-status.ts';
import { visitorAccess } from './realm-procedures/procedures/visitor-access.ts';
import { connectPreview } from './realm-procedures/procedures/connect-preview.ts';
import { connectCode } from './realm-procedures/procedures/connect-code.ts';
import {
  dataKeyResealCodec,
  dataKeyStatusCodec,
} from './handlers/handle-data-keys.ts';
import {
  readDataKeyStatus,
  startReseal,
} from './realm-procedures/procedures/data-keys.ts';
import {
  changeCodemodBatchCodec,
  startCodemodBatchCodec,
  startCodemodDryRunsCodec,
} from './handlers/handle-codemod.ts';
import {
  changeCodemodBatch,
  startCodemodBatch,
  startCodemodDryRuns,
} from './realm-procedures/procedures/codemod.ts';
import {
  codemodNoticesCodec,
  codemodReportCodec,
  dismissCodemodNoticeCodec,
  releaseCodemodNoticesCodec,
} from './handlers/handle-codemod-notices.ts';
import {
  dismissCodemodNotice,
  listCodemodNotices,
  readCodemodReport,
  releaseCodemodNotices,
} from './realm-procedures/procedures/codemod-notices.ts';
import {
  CODEMOD_NOTICE_DISMISS_PATH,
  CODEMOD_NOTICES_PATH,
  CODEMOD_REPORT_PATH,
} from '@cardstack/runtime-common/codemod-notices';
import {
  addSystemKeyCodec,
  listSystemKeysCodec,
  showSystemKeyCodec,
  systemKeyChangeCodec,
} from './handlers/handle-system-keys.ts';
import {
  addSystemKey,
  deleteSystemKey,
  listSystemKeys,
  replaceSystemKey,
  setSystemKeyResponseCap,
  showSystemKey,
} from './realm-procedures/procedures/system-keys.ts';
import {
  handleDeletePlatformSecret,
  handleListPlatformSecrets,
  handleSetPlatformSecret,
  handleShowPlatformSecret,
} from './handlers/handle-platform-secrets.ts';
import { diagnosticRenderTokenCodec } from './handlers/handle-diagnostic-render-token.ts';
import { mintDiagnosticSessions } from './realm-procedures/procedures/mint-diagnostic-sessions.ts';
import { catalogRealmsCodec } from './handlers/handle-fetch-catalog-realms.ts';
import handlePrefixRealmsRequest from './handlers/handle-prefix-realms.ts';
import { publicRealmsCodec } from './handlers/handle-fetch-public-realms.ts';
import {
  listCatalogRealms,
  listPublicRealms,
} from './realm-procedures/procedures/realm-lists.ts';
import { fetchUserCodec } from './handlers/handle-fetch-user.ts';
import { stripeWebhookCodec } from './handlers/handle-stripe-webhook.ts';
import { applyStripeEvent } from './realm-procedures/procedures/stripe-webhook.ts';
import handlePublishRealm from './handlers/handle-publish-realm.ts';
import handlePublishProgress from './handlers/handle-publish-progress.ts';
import handleUnpublishRealm from './handlers/handle-unpublish-realm.ts';
import {
  archiveRealmCodec,
  unarchiveRealmCodec,
} from './handlers/handle-archive-realm.ts';
import { archivedRealmsCodec } from './handlers/handle-archived-realms.ts';
import {
  archiveRealm,
  unarchiveRealm,
} from './realm-procedures/procedures/archive-realm.ts';
import { listArchivedRealms } from './realm-procedures/procedures/archived-realms.ts';
import {
  healthCheck,
  identifiesAnyone,
  jwtMiddleware as userTokenMiddleware,
  notARun,
  runTokenMiddleware,
  grafanaAuthorization,
  operatorAuthorization,
} from './middleware/index.ts';
import type Koa from 'koa';
import { checksItself, nameOnlyFor, nameRoute } from './lib/route-guards.ts';
import {
  FEDERATED_READ_METHODS,
  OAUTH_SIGN_IN_TOKEN_ROUTE_NAME,
  OPENROUTER_PASSTHROUGH_ROUTE_NAME,
} from './lib/oauth-provider/registry.ts';
import { createUserCodec } from './handlers/handle-create-user.ts';
import { clientTelemetryCodec } from './handlers/handle-client-telemetry.ts';
import { recordClientTelemetry } from './realm-procedures/procedures/client-telemetry.ts';
import { queueStatusCodec } from './handlers/handle-queue-status.ts';
import { readQueueStatus } from './realm-procedures/procedures/queue-status.ts';
import { skillValidationCodec } from './handlers/handle-skill-validation.ts';
import {
  skillValidations,
  validateSkills,
} from './realm-procedures/procedures/validate-skills.ts';
import {
  hostAppShellCodec,
  onlyForHostAppPage,
} from './handlers/handle-standby.ts';
import { readHostAppShell } from './realm-procedures/procedures/host-app-shell.ts';
import type { ServeIndexHandlers } from './handlers/serve-index.ts';
import {
  deployAuthorization,
  homeserverAuthorization,
  identifiesTelemetrySender,
  monitoringAuthorization,
  stripeAuthorization,
  incomingWebhookAuthorization,
  workerRequestAuthorization,
} from './middleware/service-callers.ts';
import handleReindex from './handlers/handle-reindex.ts';
import handleFullReindex from './handlers/handle-full-reindex.ts';
import handleRemoveJob from './handlers/handle-remove-job.ts';
import handleAddCredit from './handlers/handle-add-credit.ts';
import {
  handleBillAIBatch,
  handleRecordAIBatch,
  handleWriteOffAIBatch,
} from './handlers/handle-ai-batch-operator.ts';
import handleUpsertRealmUserPermission from './handlers/handle-upsert-realm-user-permission.ts';
import handleRemoveRealmUserPermission from './handlers/handle-remove-realm-user-permission.ts';
import handleRevokeUserSessions from './handlers/handle-revoke-user-sessions.ts';
import handleHandoffRedeem from './handlers/handle-handoff-token.ts';
import {
  INVITE_CHECK_UNCONFIGURED,
  inviteCheckCodec,
} from './handlers/handle-invite-check.ts';
import { checkInvite } from './realm-procedures/procedures/invite-check.ts';
import { handleCreateStripeSessionRequest } from './handlers/handle-create-stripe-session.ts';
import { requestForwardCodec } from './handlers/handle-request-forward.ts';
import { requestForward } from './realm-procedures/procedures/request-forward.ts';
import {
  readAIBatchCodec,
  readRunJournalCodec,
  submitAIBatchCodec,
} from './handlers/handle-ai-batches.ts';
import {
  INVALID_BATCH_RUN_TOKEN,
  readAIBatch,
  readRunJournal,
  submitAIBatch,
} from './realm-procedures/procedures/ai-batches.ts';
import { handleAIBatchCallback } from './handlers/handle-ai-batch-callback.ts';
import { waitingAutomationApprovals } from './realm-procedures/procedures/waiting-automation-approvals.ts';
import {
  allowHeldSharedKeyOpenings,
  listHeldSharedKeyOpenings,
} from './realm-procedures/procedures/policy-held-openings.ts';
import {
  AI_BATCHES_PATH,
  AI_BATCH_CALLBACK_PATH,
} from './lib/openrouter-batches.ts';
import { RUN_JOURNAL_PATH } from '@cardstack/runtime-common/automation-run-journal';
import handleOpenRouterPassthrough from './handlers/handle-openrouter-passthrough.ts';
import { postDeploymentCodec } from './handlers/handle-post-deployment.ts';
import { runPostDeployment } from './realm-procedures/procedures/post-deployment.ts';
import { handleCheckBoxelDomainAvailabilityRequest } from './handlers/handle-check-boxel-domain-availability.ts';
import { realmAuthCodec } from './handlers/handle-realm-auth.ts';
import { mintRealmSessions } from './realm-procedures/procedures/mint-realm-sessions.ts';
import { editablePublishedRealmsCodec } from './handlers/handle-editable-published-realms.ts';
import { openEditablePublishedRealms } from './realm-procedures/procedures/editable-published-realms.ts';
import { realmEventRoomsCodec } from './handlers/handle-realm-event-rooms.ts';
import { findRealmEventRooms } from './realm-procedures/procedures/realm-event-rooms.ts';
import { addNotificationRoutes } from './handlers/handle-notifications.ts';
import type { Notifications } from './lib/notifications/index.ts';
import handleSetRealmCatalog from './handlers/handle-set-realm-catalog.ts';
import { delegateSessionCodec } from './handlers/handle-delegate-session.ts';
import { mintDelegatedSession } from './realm-procedures/procedures/mint-delegated-session.ts';
import { aiBotDelegationAuthorization } from './middleware/ai-bot-delegation.ts';
import {
  connectCodeCodec,
  connectPreviewCodec,
} from './handlers/handle-connect.ts';
import {
  rewritesRealmFiles,
  workerRequestCodec,
} from './handlers/handle-worker-request.ts';
import { runWorkerRequest } from './realm-procedures/procedures/worker-request.ts';
import handleGetBoxelClaimedDomainRequest from './handlers/handle-get-boxel-claimed-domain.ts';
import handleClaimBoxelDomainRequest from './handlers/handle-claim-boxel-domain.ts';
import handleDeleteBoxelClaimedDomainRequest from './handlers/handle-delete-boxel-claimed-domain.ts';
import {
  handleHostURLHomePageCheck,
  visitorAccessCodec,
  handleListHostURLs,
  handleTakeOverLegacyAddress,
  handleMountHostURL,
  handleUnmountHostURL,
  handleUpdateHostURL,
  connectStatusCodec,
} from './handlers/handle-host-urls.ts';
import handleUnlistedRealmPathRequest from './handlers/handle-unlisted-realm-path.ts';
import {
  prerenderModuleCodec,
  prerenderVisitCodec,
} from './handlers/handle-prerender-proxy.ts';
import { prerenderModule } from './realm-procedures/procedures/prerender-module.ts';
import {
  prerenderCard,
  prerenderFileExtract,
} from './realm-procedures/procedures/prerender-visit.ts';
import searchCodec from './handlers/handle-search.ts';
import type { JobScopedSearchCache } from './job-scoped-search-cache.ts';
import type { LiveSearchCache } from './live-search-cache.ts';
import { realmIndexCountsCodec } from './handlers/handle-realm-index-counts.ts';
import { realmInfoCodec } from './handlers/handle-realm-info.ts';
import { cardTypeSummariesCodec } from './handlers/handle-federated-types.ts';
import { identifyFederatedCaller } from './middleware/identify-federated-caller.ts';
import { federatedRealms } from './lib/federated-realms.ts';
import { searchEntries } from './realm-procedures/procedures/search-entries.ts';
import {
  readCardTypeSummaries,
  readRealmIndexCounts,
  readRealmInfo,
} from './realm-procedures/procedures/federated-reads.ts';
import handleDownloadRealm, {
  identifyDownloadCaller,
} from './handlers/handle-download-realm.ts';
import {
  listBotRegistrationsCodec,
  registerBotCodec,
  unregisterBotCodec,
} from './handlers/handle-bot-registration.ts';
import {
  listBotRegistrations,
  registerBot,
  unregisterBot,
} from './realm-procedures/procedures/bot-registrations.ts';
import {
  addBotCommandCodec,
  deleteBotCommandCodec,
  listBotCommandsCodec,
} from './handlers/handle-bot-commands.ts';
import {
  addBotCommand,
  deleteBotCommand,
  listBotCommands,
} from './realm-procedures/procedures/bot-commands.ts';
import {
  createIncomingWebhookCodec,
  deleteIncomingWebhookCodec,
  listIncomingWebhooksCodec,
  rotateIncomingWebhookSecretCodec,
} from './handlers/handle-incoming-webhook.ts';
import {
  createIncomingWebhook,
  deleteIncomingWebhook,
  listIncomingWebhooks,
  rotateIncomingWebhookSecret,
} from './realm-procedures/procedures/incoming-webhooks.ts';
import {
  addWebhookCommandCodec,
  deleteWebhookCommandCodec,
  listWebhookCommandsCodec,
} from './handlers/handle-webhook-commands.ts';
import {
  addWebhookCommand,
  deleteWebhookCommand,
  listWebhookCommands,
} from './realm-procedures/procedures/webhook-commands.ts';
import { webhookDeliveryCodec } from './handlers/handle-webhook-receiver.ts';
import { receiveWebhookDelivery } from './realm-procedures/procedures/webhook-delivery.ts';
import { runCommandCodec } from './handlers/handle-run-command.ts';
import { runCommand } from './realm-procedures/procedures/run-command.ts';
import { captureCodec } from './handlers/handle-capture.ts';
import { buildCreatePrerenderAuth } from './prerender/auth.ts';
import { buildCreateOAuthTabAuth } from './lib/oauth-tab-token.ts';
import type { RealmRegistryReconciler } from './lib/realm-registry-reconciler.ts';
import type { HostURLResolver } from './lib/realm-host-urls.ts';
import { translateFederatedSearchAtHostURLs } from './lib/realm-host-urls-boundary.ts';
import type { HostURLDomains } from './lib/realm-host-urls-domains.ts';
import {
  KEY_APPROVAL_NOTICES_PATH,
  KEY_BINDINGS_PATH,
  KEY_LIMIT_NOTICES_PATH,
  KEY_POLICY_NOTICES_PATH,
  POLICY_HELD_OPENINGS_PATH,
  KEY_SHARE_NOTICES_PATH,
  KEY_SHARES_PATH,
  HANDOFF_REDEEM_PATH,
  KEY_WRITE_TICKETS_PATH,
  OAUTH_PATH,
  OAUTH_SIGN_IN_TOKEN_PATH,
  OPENROUTER_PASSTHROUGH_PATH,
  PLATFORM_OAUTH_CLIENTS_PATH,
  PLATFORM_SECRETS_PATH,
  REQUEST_FORWARD_PATH,
  SECURE_SESSION_PATH,
  SECURE_SESSIONS_PATH,
  SECURE_WINDOW_PATH,
  USER_KEY_GRANTS_PATH,
  USER_KEYS_PATH,
} from './lib/request-telemetry.ts';
import {
  accountContactLookup,
  handleCheckSecureSession,
  handleEndSecureSession,
  handleEndWindowSessions,
  handleGoogleSignIn,
  handleGoogleSignInStart,
  handleMintLoginToken,
  handleMintHandoffToken,
  handleOAuthSignInToken,
  handleRenewSecureSession,
  handlePasswordChange,
  handlePasswordSignIn,
  secureOriginInfoCodec,
  resumePasswordChangeDeviceSweeps,
} from './handlers/handle-secure-session.ts';
import { readSecureOriginInfo } from './realm-procedures/procedures/secure-origin-info.ts';
import { SignInLimiter } from './lib/sign-in-limiter.ts';
import { SECURE_SESSION_TTL_SECONDS } from './lib/secure-session.ts';
import { PREFIX_REALMS_ENDPOINT } from '@cardstack/runtime-common/prefix-realm-network';
import type { GoogleSignInConfig } from './lib/google-sign-in.ts';
import type { OAuthProviderService } from './lib/oauth-provider/provider.ts';
import { registerOAuthProviderRoutes } from './lib/oauth-provider/serve.ts';
import { boxelApi as createBoxelApi } from './lib/oauth-provider/boxel-api.ts';
import {
  handleAddUserKey,
  handleDeleteUserKey,
  handleListUserKeys,
  handleMintKeyWriteTicket,
  handleReplaceUserKey,
  handleShowUserKey,
} from './handlers/handle-user-keys.ts';
import {
  handleCreateUserKeyGrant,
  handleRemoveUserKeyGrant,
} from './handlers/handle-user-key-grants.ts';
import {
  handleApproveKeyBindings,
  handleListKeyBindings,
  handlePreviewKeyBindings,
  handleKeyBindingBatch,
  waitingAutomationApprovalsCodec,
  handleRevokeKeyBinding,
} from './handlers/handle-key-bindings.ts';
import {
  allowHeldSharedKeyOpeningsCodec,
  handleDeclineKeyPolicyNotice,
  listHeldSharedKeyOpeningsCodec,
  handleListKeyPolicyNotices,
  handleListKeyShareNotices,
  handleListKeyShares,
  handleMarkKeyPolicyNoticesRead,
  handleResumeKeyShare,
  handleShareKey,
  handleSuspendKeyShare,
  handleSwapKeyIntoShare,
  handleUnshareKey,
} from './handlers/handle-key-shares.ts';
import {
  handleAutomationEstimate,
  handleAutomationPause,
  handleAutomationPreview,
  handleAutomationNotices,
  handleAutomationPreviewFile,
  handleAutomationRemove,
  handleAutomationResume,
  handleAutomationRunCancel,
  handleAutomationRunLog,
  handleAutomationRunNow,
  handleAutomationRunReport,
  handleAutomationStorage,
  handleAutomationCost,
  handleAutomationSwitchOn,
} from './handlers/handle-automations.ts';
import {
  AUTOMATION_NOTICES_PATH,
  AUTOMATION_PAUSE_PATH,
  AUTOMATION_PREVIEW_FILE_PATH,
  AUTOMATION_PREVIEW_PATH,
  AUTOMATION_REMOVE_PATH,
  AUTOMATION_RESUME_PATH,
  AUTOMATION_RUN_CANCEL_PATH,
  AUTOMATION_RUN_LOG_PATH,
  AUTOMATION_RUN_NOW_PATH,
  AUTOMATION_RUN_REPORT_PATH,
  AUTOMATION_STORAGE_PATH,
  AUTOMATION_COST_PATH,
  AUTOMATION_SWITCH_ON_PATH,
} from '@cardstack/runtime-common/automation-routes';
import {
  handleListKeyApprovalNotices,
  handleMarkKeyApprovalNoticesRead,
} from './handlers/handle-key-approval-notices.ts';
import {
  handleListKeyLimitNotices,
  handleMarkKeyLimitNoticesRead,
  handleSetKeyShareLimits,
  handleSetUserKeyLimits,
  handleSetUserKeyAnonymousUse,
} from './handlers/handle-key-limits.ts';
import {
  handleKeyShareUsage,
  handleUserKeyUsage,
} from './handlers/handle-key-usage.ts';
import {
  handleSecureWindowContext,
  handleSecureWindowRealms,
  handleSecureWindowCards,
} from './handlers/handle-secure-window.ts';
import {
  handleAddPlatformClient,
  handleCompleteConnect,
  handleDeletePlatformClient,
  handleListConnectableClients,
  handleListPlatformClients,
  handleOAuthCallback,
  handleReplacePlatformClient,
  handleShowPlatformClient,
  handleStartConnect,
} from './handlers/handle-oauth.ts';
import type { GrafanaIdentityVerifier } from './lib/grafana-identity.ts';
import { realmServerRunChangeReporter } from './lib/run-change-reporter.ts';

export type CreateRoutesArgs = {
  // Users' notifications. Absent where the server has them off, and then so
  // are their routes.
  notifications?: Notifications;
  serverURL: string;
  dbAdapter: DBAdapter;
  definitionLookup: DefinitionLookup;
  // MediaCache object store; absent means the POST capture endpoint
  // captures without persisting (and returns no served URL).
  mediaCacheAdapter?: MediaCacheAdapter;
  // The change journal create-realm appends a new realm's `scan` event to,
  // and delete-realm a deleted realm's `delete-realm` event; absent, the
  // server records no history.
  changeJournal?: ChangeJournal;
  // Bounded sync-wait budget for the POST capture endpoint. Defaults to
  // CAPTURE_SYNC_WAIT_BUDGET_MS; tests shrink it to exercise the
  // 503 + Retry-After path without holding real time.
  captureSyncWaitMs?: number;
  matrixClient: MatrixClient;
  realmServerSecretSeed: string;
  grafanaSecret: string;
  // Verifies the Grafana ID token on operator actions that come through the
  // Grafana datasource proxy. Absent when GRAFANA_URL isn't configured, and
  // then those requests are refused.
  grafanaIdentity?: GrafanaIdentityVerifier;
  realmSecretSeed: string;
  // Shared secret authenticating ai-bot's delegation requests (CS-11552).
  // Optional: when unset, the /_delegate-session endpoint responds 503 rather
  // than minting tokens, so the feature stays inert until a secret is
  // provisioned.
  aiBotDelegationSecret?: string;
  // Shared secret the homeserver's Boxel modules present to `/_invite-check`
  // (ADR 011 §1.6) and `/_handoff-redeem` (ADR 061 §1.4). Optional: when unset
  // those endpoints respond 503, which the modules treat as a denial, so an
  // unconfigured homeserver admits no invite between end users rather than
  // every one, and signs no one in with a hand-off token.
  matrixModuleSecret?: string;
  // Keeps other accounts on the secure origin and switches between them
  // (`ACCOUNT_SWITCHER_ENABLED`). Off, hand-off tokens aren't minted.
  accountSwitcherEnabled?: boolean;
  virtualNetwork: VirtualNetwork;
  queue: QueuePublisher;
  realms: Realm[];
  reconciler: RealmRegistryReconciler;
  realmsRootPath: string;
  getMatrixRegistrationSecret: () => Promise<string>;
  // Synapse admin credentials. Optional at the top: when both are unset the
  // grafana upsert handler falls back to a localhost-only default so local
  // dev / tests don't need to thread env vars through. When provided they
  // are used as-is for any environment (staging, prod).
  matrixAdminUsername?: string;
  matrixAdminPassword?: string;
  // Asks the Matrix server about an account, for the resume route's
  // admission of its new payer. Absent, every resume is refused as
  // `account-unverifiable`.
  automationAccountStanding?: (user: string) => Promise<AccountStanding>;
  serveHostApp: (ctxt: Koa.Context, next: Koa.Next) => Promise<any>;
  hostAppShell: ServeIndexHandlers['hostAppShell'];
  serveIndex: (ctxt: Koa.Context, next: Koa.Next) => Promise<any>;
  serveFromRealm: (ctxt: Koa.Context, next: Koa.Next) => Promise<any>;
  sendEvent: (
    user: string,
    eventType: string,
    data?: Record<string, any>,
  ) => Promise<void>;
  domainsForPublishedRealms?: {
    boxelSpace?: string;
    boxelSite?: string;
  };
  // The domains a host URL can be on, and this process's cache of host URLs.
  hostURLDomains: HostURLDomains;
  hostURLResolver: HostURLResolver;
  assetsURL: URL;
  // The host app's origin, where the render route is served.
  hostURL: URL;
  prerenderer?: Prerenderer;
  // Reports the current host-shell token to the prerender manager. The
  // post-deployment hook calls it so the fleet's recycle signal is refreshed
  // once the new code is live and the service is stable.
  reportHostShell?: () => Promise<void>;
  searchCache: JobScopedSearchCache;
  // Per-process coalescing + short-TTL cache for live `_federated-search`
  // traffic. Injectable so a test can supply one configured with `ttlMs: 0`
  // (coalescing on, retention off) to force each caller to compute; when
  // unset the handler constructs its own with production defaults.
  liveSearchCache?: LiveSearchCache;
  // Decides how much of each result's link graph a live search carries.
  linkShapePolicy?: LinkShapePolicy;
  // The secure origin's shell URL, when this server serves one. Signing in on
  // the secure origin is answered only for requests from its origin, and key
  // write tickets are minted for requests from its origin and for the CLI.
  secureOriginURL?: URL;
  // The caller limit on first-time account setups. Unset, `ACCOUNT_SETUP_LIMIT`.
  accountSetupCallerLimit?: CallerLimit;
  // The Google client the secure window signs in with. Unset, the secure
  // window offers only a password.
  googleSignIn?: GoogleSignInConfig;
  // Boxel's OAuth provider (see `lib/oauth-provider/`). Unset, the provider
  // is off and none of its routes are served.
  oauthProvider?: OAuthProviderService;
  // Boxel Connect (`lib/boxel-connect.ts`). Unset, a host URL's Connect switch
  // can't be turned on and no site reports Connect as available.
  connectEnabled?: boolean;
};

export function createRoutes(args: CreateRoutesArgs) {
  let createPrerenderAuth = buildCreatePrerenderAuth(
    args.realmSecretSeed,
    args.serverURL,
  );
  let createOAuthTabAuth = buildCreateOAuthTabAuth(args.realmSecretSeed, {
    realmServerURL: args.serverURL,
  });
  let router = new Router();
  // One job-scoped search cache per realm-server process, created by the
  // composition root (main.ts) and shared with the JobsFinishedListener so a
  // `jobs_finished` NOTIFY can evict a finished job's entries immediately. An
  // age-based janitor reclaims any entries a job leaves behind on a missed
  // NOTIFY.
  let searchCache = args.searchCache;

  let createRealmDeps: CreateRealmDeps = {
    serverURL: new URL(args.serverURL),
    realms: args.realms,
    dbAdapter: args.dbAdapter,
    virtualNetwork: args.virtualNetwork,
    realmsRootPath: args.realmsRootPath,
    reconciler: args.reconciler,
    ...(args.changeJournal ? { changeJournal: args.changeJournal } : {}),
  };

  // Every route behind a user's own token is also a controller of the Boxel
  // API's OAuth tokens (ADR 021 §1.5), and admits one only where a Boxel API
  // scope maps it (`lib/oauth-provider/registry.ts`). Every other route
  // answers an OAuth token `401 invalid_token`.
  let boxelApi = args.oauthProvider
    ? createBoxelApi(args.dbAdapter, args.oauthProvider)
    : undefined;
  let jwtMiddleware = (
    secretSeed: string,
    dbAdapter: DBAdapter,
    opts: {
      expiredWithinSeconds?: number;
      admitsCommandTabTokens?: boolean;
    } = {},
  ) => userTokenMiddleware(secretSeed, dbAdapter, { ...opts, boxelApi });
  let federatedDeps = { ...args, boxelApi };
  // The realm server as its procedures and its Clear read it, for the
  // routes served from a procedure (`serve`), with the Boxel API's scopes and
  // challenge for an OAuth caller Clear refuses. A run's change is reported
  // in the background, so the call that made it isn't held up by it.
  let server: RealmServerDeps = {
    ...args,
    matrixServerName: args.matrixClient.serverName,
    federatedRealms: federatedRealms(args),
    createPrerenderAuth,
    createOAuthTabAuth,
    telemetryRateLimitStore: new DBRateLimitStore(args.dbAdapter),
    skillValidations: skillValidations(args),
    reportRunChange: realmServerRunChangeReporter({
      ...args,
      background: true,
    }),
    oauthResource: boxelApi
      ? {
          id: boxelApi.resource.id,
          scopes: boxelApi.resource.scopes,
          challenge: (options) =>
            bearerChallenge(boxelApi.issuer, boxelApi.resource, options),
        }
      : undefined,
  };

  if (args.oauthProvider) {
    registerOAuthProviderRoutes(router, args.oauthProvider, {
      realmSecretSeed: args.realmSecretSeed,
      accountContact: accountContactLookup(args),
      server,
      realmFor: (url) =>
        findOrMountRealm(url, {
          realms: args.realms,
          reconciler: args.reconciler,
          dbAdapter: args.dbAdapter,
        }),
    });
  }

  router.get(
    '/',
    checksItself('no credential', healthCheck),
    args.serveIndex,
    args.serveHostApp,
    args.serveFromRealm,
  );
  // A prerender tab's first load, which boots the host app before it has
  // anything to render: the host app's page, from its procedure. A request
  // for anything but the page is the realm's to serve.
  router.get(
    '/_standby',
    checksItself('no credential', healthCheck),
    identifiesAnyone(),
    onlyForHostAppPage(serve(readHostAppShell, server, hostAppShellCodec)),
    args.serveFromRealm,
  );
  // Signing in: the Matrix OpenID token in the body is what the procedure
  // exchanges, so the route reads no credential and admits anyone.
  router.post(
    '/_server-session',
    identifiesAnyone(),
    serve(createServerSession, server, serverSessionCodec),
  );
  router.post(
    '/_create-realm',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleCreateRealmRequest(server),
  );
  router.delete(
    '/_delete-realm',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleDeleteRealm(server),
  );
  router.get(
    '/_catalog-realms',
    identifiesAnyone(),
    serve(listCatalogRealms, server, catalogRealmsCodec),
  );
  router.get(
    `/${PREFIX_REALMS_ENDPOINT}`,
    checksItself('no credential', handlePrefixRealmsRequest(args)),
  );
  router.get(
    '/_public-realms',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(listPublicRealms, server, publicRealmsCodec),
  );
  router.get(
    '/_queue-status',
    monitoringAuthorization(args.realmServerSecretSeed),
    serve(readQueueStatus, server, queueStatusCodec),
  );
  // Monitoring endpoint validating that every skill's command codeRefs
  // resolve in the deployed host. Only the monitor reaches it, as
  // /_queue-status.
  router.get(
    '/_skill-validation',
    monitoringAuthorization(args.realmServerSecretSeed),
    serve(validateSkills, server, skillValidationCodec),
  );
  router.post(
    '/_run-command',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(runCommand, server, runCommandCodec),
  );
  router.post(
    '/_stripe-webhook',
    stripeAuthorization(),
    serve(applyStripeEvent, server, stripeWebhookCodec),
  );
  router.post(
    '/_stripe-session',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleCreateStripeSessionRequest(server),
  );
  router.get(
    '/_user',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(fetchUser, server, fetchUserCodec),
  );
  router.get(
    '/_user-realms',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(listWorkspaces, server, workspaceListCodec),
  );
  router.patch(
    '/_user-realms',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(editWorkspaces, server, editWorkspacesCodec),
  );
  router.get(
    '/_user-display-name',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(readUserDisplayName, server, userDisplayNameCodec),
  );
  router.post(
    '/_user',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(createUser, server, createUserCodec),
  );
  router.get(
    '/_secure-origin',
    identifiesAnyone(),
    serve(readSecureOriginInfo, server, secureOriginInfoCodec),
  );
  router.post(
    SECURE_SESSION_PATH,
    checksItself(
      'password',
      handlePasswordSignIn(args, createRealmDeps, new SignInLimiter()),
    ),
  );
  router.get(
    `${SECURE_SESSION_PATH}/google`,
    checksItself('secure origin page', handleGoogleSignInStart(args)),
  );
  router.post(
    `${SECURE_SESSION_PATH}/google`,
    checksItself('Google ID token', handleGoogleSignIn(args, createRealmDeps)),
  );
  router.get(
    SECURE_SESSION_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleCheckSecureSession(args),
  );
  router.delete(
    SECURE_SESSION_PATH,
    // Signing out only ends a session, and a window's session bound to an
    // app device outlives its token, so any expired token is taken here too.
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter, {
      expiredWithinSeconds: Number.POSITIVE_INFINITY,
    }),
    handleEndSecureSession(args),
  );
  // Boxel Connect (ADR 052): the secure window's consent for a site, asked
  // with the window's own session, which the realm server's Clear checks.
  router.post(
    '/_connect-preview',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(connectPreview, server, connectPreviewCodec(args)),
  );
  router.post(
    '/_connect-code',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(
      connectCode,
      { ...server, rateLimitStore: new DBRateLimitStore(args.dbAdapter) },
      connectCodeCodec(args),
    ),
  );
  router.post(
    `${SECURE_SESSION_PATH}/login-token`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleMintLoginToken(args),
  );
  router.post(
    `${SECURE_SESSION_PATH}/handoff-token`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleMintHandoffToken(args),
  );
  // Only an OAuth token reaches this: `boxel:sign-in-as-you` maps it.
  router.post(
    OAUTH_SIGN_IN_TOKEN_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    nameRoute(handleOAuthSignInToken(args), {
      name: OAUTH_SIGN_IN_TOKEN_ROUTE_NAME,
    }),
  );
  router.post(
    `${SECURE_SESSION_PATH}/renewal`,
    // A window's session outlives its token while the app device it is bound
    // to exists, so any expired token is taken here; the row it names decides.
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter, {
      expiredWithinSeconds: Number.POSITIVE_INFINITY,
    }),
    handleRenewSecureSession(args),
  );
  router.delete(
    SECURE_SESSIONS_PATH,
    // The app asks for this as it signs out, with whatever session it holds,
    // which may have expired while a refresh was due (a slept laptop). A
    // session that expired no longer ago than a secure session lasts is still
    // the user's, and all this route can do is sign them out.
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter, {
      expiredWithinSeconds: SECURE_SESSION_TTL_SECONDS,
    }),
    handleEndWindowSessions(args),
  );
  router.post(
    `${SECURE_SESSIONS_PATH}/password-change`,
    checksItself('Matrix access token', handlePasswordChange(args)),
  );
  resumePasswordChangeDeviceSweeps(args);
  router.post(
    KEY_WRITE_TICKETS_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleMintKeyWriteTicket(args),
  );
  router.get(
    USER_KEYS_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleListUserKeys(args),
  );
  router.post(
    USER_KEYS_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleAddUserKey(args),
  );
  router.get(
    `${USER_KEYS_PATH}/:keyId`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleShowUserKey(args),
  );
  router.patch(
    `${USER_KEYS_PATH}/:keyId`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleReplaceUserKey(args),
  );
  router.delete(
    `${USER_KEYS_PATH}/:keyId`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleDeleteUserKey(args),
  );
  router.put(
    `${USER_KEYS_PATH}/:keyId/limits`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleSetUserKeyLimits(args),
  );
  router.get(
    `${USER_KEYS_PATH}/:keyId/usage`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleUserKeyUsage(args),
  );
  router.put(
    `${USER_KEYS_PATH}/:keyId/anonymous-use`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleSetUserKeyAnonymousUse(args),
  );
  router.post(
    USER_KEY_GRANTS_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleCreateUserKeyGrant(args),
  );
  router.delete(
    `${USER_KEY_GRANTS_PATH}/:grantId`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleRemoveUserKeyGrant(args),
  );
  router.get(
    KEY_BINDINGS_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleListKeyBindings(args),
  );
  router.get(
    `${KEY_BINDINGS_PATH}/preview`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handlePreviewKeyBindings(args),
  );
  router.post(
    KEY_BINDINGS_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleApproveKeyBindings(args),
  );
  router.get(
    `${KEY_BINDINGS_PATH}/waiting`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(
      waitingAutomationApprovals,
      server,
      waitingAutomationApprovalsCodec(args),
    ),
  );
  router.post(
    `${KEY_BINDINGS_PATH}/batch`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleKeyBindingBatch(args),
  );
  router.delete(
    `${KEY_BINDINGS_PATH}/:bindingId`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleRevokeKeyBinding(args),
  );
  router.get(
    KEY_SHARES_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleListKeyShares(args),
  );
  router.post(
    KEY_SHARES_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleShareKey(args),
  );
  router.delete(
    `${KEY_SHARES_PATH}/:shareId`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleUnshareKey(args),
  );
  router.post(
    `${KEY_SHARES_PATH}/:shareId/suspend`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleSuspendKeyShare(args),
  );
  router.post(
    `${KEY_SHARES_PATH}/:shareId/resume`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleResumeKeyShare(args),
  );
  router.post(
    `${KEY_SHARES_PATH}/:shareId/swap`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleSwapKeyIntoShare(args),
  );
  router.put(
    `${KEY_SHARES_PATH}/:shareId/limits`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleSetKeyShareLimits(args),
  );
  router.get(
    `${KEY_SHARES_PATH}/:shareId/usage`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleKeyShareUsage(args),
  );
  router.get(
    KEY_SHARE_NOTICES_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleListKeyShareNotices(args),
  );
  router.get(
    KEY_POLICY_NOTICES_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleListKeyPolicyNotices(args),
  );
  router.post(
    `${KEY_POLICY_NOTICES_PATH}/read`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleMarkKeyPolicyNoticesRead(args),
  );
  router.post(
    `${KEY_POLICY_NOTICES_PATH}/:id/decline`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleDeclineKeyPolicyNotice(args),
  );
  router.get(
    POLICY_HELD_OPENINGS_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(listHeldSharedKeyOpenings, server, listHeldSharedKeyOpeningsCodec),
  );
  router.post(
    POLICY_HELD_OPENINGS_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(allowHeldSharedKeyOpenings, server, allowHeldSharedKeyOpeningsCodec),
  );
  router.get(
    KEY_LIMIT_NOTICES_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleListKeyLimitNotices(args),
  );
  router.post(
    `${KEY_LIMIT_NOTICES_PATH}/read`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleMarkKeyLimitNoticesRead(args),
  );
  router.get(
    KEY_APPROVAL_NOTICES_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleListKeyApprovalNotices(args),
  );
  router.post(
    `${KEY_APPROVAL_NOTICES_PATH}/read`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleMarkKeyApprovalNoticesRead(args),
  );
  router.get(
    `${OAUTH_PATH}/clients`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleListConnectableClients(args),
  );
  router.post(
    `${OAUTH_PATH}/connections`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleStartConnect(args),
  );
  router.post(
    `${OAUTH_PATH}/connections/complete`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleCompleteConnect(args),
  );
  // The vendor sends the person here with no Boxel session; it only hands
  // the code on to the secure window, which finishes under its own session.
  router.get(
    `${OAUTH_PATH}/callback`,
    checksItself('no credential', handleOAuthCallback(args)),
  );
  router.post(
    `${SECURE_WINDOW_PATH}/context`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleSecureWindowContext(args),
  );
  router.get(
    `${SECURE_WINDOW_PATH}/realms`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleSecureWindowRealms(args),
  );
  router.post(
    `${SECURE_WINDOW_PATH}/cards`,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleSecureWindowCards(args),
  );
  // A request carrying an automation run's token skips the session check,
  // which refuses it on its signature: its own signature is verified here,
  // so a bearer that only looks like a run token is refused before anything
  // is read, and the realm server's Clear admits the run it names.
  //
  // The route spends the user's AI credits, so a command an OAuth app runs may reach
  // it from its tab with a tab token whose grant holds `boxel:spend-credit`.
  router.post(
    REQUEST_FORWARD_PATH,
    runTokenMiddleware(args.realmSecretSeed, {
      invalid: AuthenticationErrorMessages.TokenInvalid,
      otherwise: jwtMiddleware(args.realmSecretSeed, args.dbAdapter, {
        admitsCommandTabTokens: true,
      }),
    }),
    serve(requestForward, server, requestForwardCodec),
  );
  // An automation run's calls to OpenRouter's Batch API, and its journal
  // read. Only a run calls them: its token is verified here, and the realm
  // server's Clear admits the run it names, refusing anyone else.
  let runOnly = runTokenMiddleware(args.realmSecretSeed, {
    invalid: INVALID_BATCH_RUN_TOKEN,
    otherwise: notARun,
  });
  router.post(
    AI_BATCHES_PATH,
    runOnly,
    serve(submitAIBatch, server, submitAIBatchCodec),
  );
  // OpenRouter's completion webhook for a batch submitted with this server's
  // `callback_url`. It carries no session: the handler verifies the
  // delivery's signature with the webhook signing secret.
  router.post(
    AI_BATCH_CALLBACK_PATH,
    checksItself(
      'OpenRouter webhook signature',
      handleAIBatchCallback({
        dbAdapter: args.dbAdapter,
        queue: args.queue,
        virtualNetwork: args.virtualNetwork,
        reportRunChange: realmServerRunChangeReporter({
          ...args,
          background: true,
        }),
      }),
    ),
  );
  // A later pass of a run that waited on a batch reads the run's journal,
  // with the batch's results or its requests to send at the normal price,
  // before its script runs.
  router.get(
    RUN_JOURNAL_PATH,
    runOnly,
    serve(readRunJournal, server, readRunJournalCodec),
  );
  router.get(
    `${AI_BATCHES_PATH}/:batchId`,
    runOnly,
    serve(readAIBatch, server, readAIBatchCodec),
  );
  // Batched client performance beacons. The host sends its server session
  // token as `Authorization: Bearer <token>`, and the secure origin's pages
  // their window's own session once they have one. A beacon without one is
  // accepted too (rate limited, and attributed to nobody), so its Identify
  // never refuses one for its credential.
  router.post(
    '/_client-telemetry',
    identifiesTelemetrySender(args),
    serve(recordClientTelemetry, server, clientTelemetryCodec),
  );
  router.post(
    OPENROUTER_PASSTHROUGH_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter, {
      admitsCommandTabTokens: true,
    }),
    nameRoute(
      handleOpenRouterPassthrough({
        dbAdapter: args.dbAdapter,
      }),
      { name: OPENROUTER_PASSTHROUGH_ROUTE_NAME },
    ),
  );
  // The federated search, served from its procedure: the realms it names,
  // each host URL among them translated to its realm's URL first, are
  // Clear's `realms` target, read by the codec (`federatedRealmsTarget`)
  // once `identifyFederatedCaller` has verified the credential. Each
  // federated read answers every method, and is named, for an OAuth token's
  // route map, only for the ones a client reads it with.
  router.all(
    '/_federated-search',
    translateFederatedSearchAtHostURLs(args.hostURLResolver),
    identifyFederatedCaller(federatedDeps),
    nameOnlyFor(
      FEDERATED_READ_METHODS,
      serve(
        searchEntries,
        server,
        searchCodec({
          reconciler: args.reconciler,
          searchCache,
          dbAdapter: args.dbAdapter,
          virtualNetwork: args.virtualNetwork,
          liveSearchCache: args.liveSearchCache,
        }),
      ),
    ),
  );
  // The other federated reads, each served from its procedure the same way:
  // the realms they name are Clear's `realms` target, which refuses a realm
  // the caller can't read.
  router.all(
    '/_federated-info',
    identifyFederatedCaller(federatedDeps),
    nameOnlyFor(
      FEDERATED_READ_METHODS,
      serve(readRealmInfo, server, realmInfoCodec),
    ),
  );
  router.all(
    '/_federated-index-counts',
    identifyFederatedCaller(federatedDeps),
    nameOnlyFor(
      FEDERATED_READ_METHODS,
      serve(readRealmIndexCounts, server, realmIndexCountsCodec),
    ),
  );
  router.all(
    '/_federated-types',
    identifyFederatedCaller(federatedDeps),
    nameOnlyFor(
      FEDERATED_READ_METHODS,
      serve(readCardTypeSummaries, server, cardTypeSummariesCodec),
    ),
  );
  // The card render, the module check and the file extract: procedures whose
  // Clear refuses every credential with a ceiling, since the code each runs
  // in its tab is the caller's choice (ADR 021 §1.5).
  router.post(
    '/_prerender-card',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(prerenderCard, server, prerenderVisitCodec('card')),
  );
  router.post(
    '/_prerender-module',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(prerenderModule, server, prerenderModuleCodec),
  );
  router.post(
    '/_prerender-file-extract',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(prerenderFileExtract, server, prerenderVisitCodec('file-extract')),
  );
  // Captures a card or a file in a realm (the `capture` procedure). The
  // endpoint's former names answer through the same procedure: `boxel-cli` is
  // installed and pinned independently of this server, and a host tab can run
  // an older build than the server it talks to, so released clients post
  // there for as long as those versions are in use.
  for (let path of ['/_capture', '/_capture-card', '/_screenshot-card']) {
    router.post(
      path,
      jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
      serve(capture, server, captureCodec),
    );
  }
  router.post(
    '/_publish-realm',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handlePublishRealm(server),
  );
  router.get(
    '/_publish-progress',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handlePublishProgress(server),
  );
  router.post(
    '/_unpublish-realm',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleUnpublishRealm(server),
  );
  router.post(
    '/_archive-realm',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(archiveRealm, server, archiveRealmCodec),
  );
  router.post(
    '/_unarchive-realm',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(unarchiveRealm, server, unarchiveRealmCodec),
  );
  router.get(
    '/_archived-realms',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(listArchivedRealms, server, archivedRealmsCodec),
  );

  // A direct writer switching an automation on, running it by hand, pausing,
  // resuming or removing it, canceling one of its runs, and reading a run's
  // log and what the console shows. Each answers only a direct writer of the realm the request
  // names, acting as the session's own user (see
  // `handlers/handle-automations.ts`).
  for (let [path, handler] of [
    [AUTOMATION_SWITCH_ON_PATH, handleAutomationEstimate],
    [AUTOMATION_RUN_LOG_PATH, handleAutomationRunLog],
    [AUTOMATION_RUN_REPORT_PATH, handleAutomationRunReport],
    [AUTOMATION_PREVIEW_FILE_PATH, handleAutomationPreviewFile],
    [AUTOMATION_STORAGE_PATH, handleAutomationStorage],
    [AUTOMATION_COST_PATH, handleAutomationCost],
    [AUTOMATION_NOTICES_PATH, handleAutomationNotices],
  ] as const) {
    router.get(
      path,
      jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
      handler(args),
    );
  }
  for (let [path, handler] of [
    [AUTOMATION_SWITCH_ON_PATH, handleAutomationSwitchOn],
    [AUTOMATION_PREVIEW_PATH, handleAutomationPreview],
    [AUTOMATION_RUN_NOW_PATH, handleAutomationRunNow],
    [AUTOMATION_PAUSE_PATH, handleAutomationPause],
    [AUTOMATION_RESUME_PATH, handleAutomationResume],
    [AUTOMATION_REMOVE_PATH, handleAutomationRemove],
    [AUTOMATION_RUN_CANCEL_PATH, handleAutomationRunCancel],
  ] as const) {
    router.post(
      path,
      jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
      handler(args),
    );
  }

  // Rotating the data key that seals stored secrets. Only an operator token
  // signed with the realm secret seed reaches these.
  router.get(
    '/_data-keys',
    operatorAuthorization(args.realmSecretSeed, 'data-keys', args.serverURL),
    serve(readDataKeyStatus, server, dataKeyStatusCodec),
  );
  router.post(
    '/_data-keys/reseal',
    operatorAuthorization(args.realmSecretSeed, 'data-keys', args.serverURL),
    serve(startReseal, server, dataKeyResealCodec),
  );

  // Starting the BXL codemod's dry run on one realm or on all of them, and
  // starting, pausing, resuming and canceling a batch that applies it. Only an
  // operator token for `codemod` reaches these.
  router.post(
    '/_codemod/dry-runs',
    operatorAuthorization(args.realmSecretSeed, 'codemod', args.serverURL),
    serve(startCodemodDryRuns, server, startCodemodDryRunsCodec),
  );
  router.post(
    '/_codemod/batches',
    operatorAuthorization(args.realmSecretSeed, 'codemod', args.serverURL),
    serve(startCodemodBatch, server, startCodemodBatchCodec),
  );
  router.patch(
    '/_codemod/batches/open',
    operatorAuthorization(args.realmSecretSeed, 'codemod', args.serverURL),
    serve(changeCodemodBatch, server, changeCodemodBatchCodec),
  );
  // Letting realms' administrators see what the codemod reported, which starts
  // their notice period. Only an operator token for `codemod` reaches it.
  router.post(
    '/_codemod/notice-releases',
    operatorAuthorization(args.realmSecretSeed, 'codemod', args.serverURL),
    serve(releaseCodemodNotices, server, releaseCodemodNoticesCodec),
  );
  // The codemod's report on a realm, and the notices that say there is one,
  // for the people who administer the realm.
  router.get(
    CODEMOD_REPORT_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(readCodemodReport, server, codemodReportCodec),
  );
  router.get(
    CODEMOD_NOTICES_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(listCodemodNotices, server, codemodNoticesCodec),
  );
  router.post(
    CODEMOD_NOTICE_DISMISS_PATH,
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(dismissCodemodNotice, server, dismissCodemodNoticeCodec),
  );

  // System keys: the platform's own vendor keys that `_request-forward`
  // attaches. Only an operator token for `system-keys` reaches these, and
  // none of them answers with a value.
  let systemKeysAuthorization = operatorAuthorization(
    args.realmSecretSeed,
    'system-keys',
    args.serverURL,
  );
  router.get(
    '/_system-keys',
    systemKeysAuthorization,
    serve(listSystemKeys, server, listSystemKeysCodec),
  );
  router.post(
    '/_system-keys',
    systemKeysAuthorization,
    serve(addSystemKey, server, addSystemKeyCodec),
  );
  router.get(
    '/_system-keys/:id',
    systemKeysAuthorization,
    serve(showSystemKey, server, showSystemKeyCodec),
  );
  router.patch(
    '/_system-keys/:id',
    systemKeysAuthorization,
    serve(replaceSystemKey, server, systemKeyChangeCodec),
  );
  router.delete(
    '/_system-keys/:id',
    systemKeysAuthorization,
    serve(deleteSystemKey, server, systemKeyChangeCodec),
  );
  router.put(
    '/_system-keys/:id/response-size-cap',
    systemKeysAuthorization,
    serve(setSystemKeyResponseCap, server, systemKeyChangeCodec),
  );
  // The OAuth clients Boxel registers itself, which connect mode offers
  // everyone. The same operator token as system keys reaches these.
  router.get(
    PLATFORM_OAUTH_CLIENTS_PATH,
    systemKeysAuthorization,
    handleListPlatformClients(args),
  );
  router.post(
    PLATFORM_OAUTH_CLIENTS_PATH,
    systemKeysAuthorization,
    handleAddPlatformClient(args),
  );
  router.get(
    `${PLATFORM_OAUTH_CLIENTS_PATH}/:name`,
    systemKeysAuthorization,
    handleShowPlatformClient(args),
  );
  router.patch(
    `${PLATFORM_OAUTH_CLIENTS_PATH}/:name`,
    systemKeysAuthorization,
    handleReplacePlatformClient(args),
  );
  router.delete(
    `${PLATFORM_OAUTH_CLIENTS_PATH}/:name`,
    systemKeysAuthorization,
    handleDeletePlatformClient(args),
  );

  // Platform secrets: secrets the platform keeps and only reads, such as the
  // secret that verifies a vendor's signed webhook. Only an operator token
  // for `platform-secrets` reaches these, and none of them answers with a
  // value.
  let platformSecretsAuthorization = operatorAuthorization(
    args.realmSecretSeed,
    'platform-secrets',
    args.serverURL,
  );
  router.get(
    PLATFORM_SECRETS_PATH,
    platformSecretsAuthorization,
    handleListPlatformSecrets(args),
  );
  router.get(
    `${PLATFORM_SECRETS_PATH}/:name`,
    platformSecretsAuthorization,
    handleShowPlatformSecret(args),
  );
  router.put(
    `${PLATFORM_SECRETS_PATH}/:name`,
    platformSecretsAuthorization,
    handleSetPlatformSecret(args),
  );
  router.delete(
    `${PLATFORM_SECRETS_PATH}/:name`,
    platformSecretsAuthorization,
    handleDeletePlatformSecret(args),
  );

  // Diagnostic sessions: what an operator renders a live card under to see it
  // as the indexer does. Only an operator token for `diagnostic-render`
  // reaches this.
  router.post(
    '/_diagnostic-render-token',
    operatorAuthorization(
      args.realmSecretSeed,
      'diagnostic-render',
      args.serverURL,
    ),
    serve(mintDiagnosticSessions, server, diagnosticRenderTokenCodec),
  );

  // Grafana operator-action endpoints. All POST-only with
  // `Authorization: Bearer <token>` against the shared `grafanaSecret`, which
  // the Grafana datasource proxy attaches (see `grafanaAuthorization`).
  // Handlers read params from `ctxt.URL.searchParams` (Grafana button
  // panels POST with the params on the querystring, not in a JSON body).
  let registerGrafanaEndpoint = (path: string, handler: Koa.Middleware) => {
    router.post(
      path,
      grafanaAuthorization(args.grafanaSecret, args.grafanaIdentity),
      handler,
    );
  };
  registerGrafanaEndpoint('/_grafana-reindex', handleReindex(args));
  registerGrafanaEndpoint('/_grafana-complete-job', handleRemoveJob(args));
  registerGrafanaEndpoint('/_grafana-add-credit', handleAddCredit(args));
  registerGrafanaEndpoint('/_grafana-bill-ai-batch', handleBillAIBatch(args));
  registerGrafanaEndpoint(
    '/_grafana-write-off-ai-batch',
    handleWriteOffAIBatch(args),
  );
  registerGrafanaEndpoint(
    '/_grafana-record-ai-batch',
    handleRecordAIBatch(args),
  );
  registerGrafanaEndpoint('/_grafana-full-reindex', handleFullReindex(args));
  registerGrafanaEndpoint(
    '/_grafana-upsert-realm-user-permission',
    handleUpsertRealmUserPermission(args),
  );
  registerGrafanaEndpoint(
    '/_grafana-remove-realm-user-permission',
    handleRemoveRealmUserPermission(args),
  );
  registerGrafanaEndpoint(
    '/_grafana-revoke-user-sessions',
    handleRevokeUserSessions(args),
  );
  registerGrafanaEndpoint(
    '/_grafana-set-realm-catalog',
    handleSetRealmCatalog(args),
  );
  router.post(
    '/_post-deployment',
    deployAuthorization(args.realmServerSecretSeed),
    serve(runPostDeployment, server, postDeploymentCodec),
  );
  router.get(
    '/_invite-check',
    homeserverAuthorization(args.matrixModuleSecret, INVITE_CHECK_UNCONFIGURED),
    serve(checkInvite, server, inviteCheckCodec),
  );
  // Authenticated inside the handler by the Synapse module secret, which also
  // answers 503 while no secret is configured.
  router.post(
    HANDOFF_REDEEM_PATH,
    checksItself('Synapse module secret', handleHandoffRedeem(args)),
  );
  router.post(
    '/_realm-auth',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(mintRealmSessions, server, realmAuthCodec),
  );
  router.post(
    '/_editable-published-realms',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(openEditablePublishedRealms, server, editablePublishedRealmsCodec),
  );
  router.post(
    '/_realm-event-rooms',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(findRealmEventRooms, server, realmEventRoomsCodec),
  );
  if (args.notifications) {
    addNotificationRoutes(router, server);
  }
  // ai-bot signs the body and a timestamp; its Identify verifies the
  // signature, and Clear admits only ai-bot here.
  router.post(
    '/_delegate-session',
    aiBotDelegationAuthorization(args.aiBotDelegationSecret),
    serve(mintDelegatedSession, server, delegateSessionCodec),
  );
  // Handles a request from a worker container, which signs with the secret it
  // shares with the realm server, dispatched on its `type`. Shared-secret authenticated (HMAC over body +
  // timestamp), which `workerRequestAuthorization` checks.
  router.post(
    '/_worker-request',
    workerRequestAuthorization(args.realmSecretSeed),
    rewritesRealmFiles(server),
    serve(runWorkerRequest, server, workerRequestCodec),
  );
  router.get(
    '/_check-boxel-domain-availability',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleCheckBoxelDomainAvailabilityRequest(server),
  );
  router.get(
    '/_boxel-claimed-domains',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleGetBoxelClaimedDomainRequest(server),
  );
  router.post(
    '/_boxel-claimed-domains',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleClaimBoxelDomainRequest(server),
  );
  router.delete(
    '/_boxel-claimed-domains/:claimedDomainId',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleDeleteBoxelClaimedDomainRequest(server),
  );
  // A realm's host URLs: the addresses it is served at besides its own URL
  // (ADR 033). See `handlers/handle-host-urls.ts`.
  router.get(
    '/_host-urls',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleListHostURLs(server),
  );
  router.get(
    '/_host-urls/home-page-check',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleHostURLHomePageCheck(server),
  );
  router.get(
    '/_host-urls/visitor-access',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(visitorAccess, server, visitorAccessCodec),
  );
  router.post(
    '/_host-urls',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleMountHostURL(server),
  );
  router.post(
    '/_host-urls/take-over-legacy-address',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleTakeOverLegacyAddress(server),
  );
  router.patch(
    '/_host-urls/:id',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleUpdateHostURL(server),
  );
  router.delete(
    '/_host-urls/:id',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleUnmountHostURL(server),
  );
  // Whether Boxel Connect is available on a site (`lib/boxel-connect.ts`).
  router.get(
    '/_connect-status',
    identifiesAnyone(),
    serve(connectStatus, server, connectStatusCodec),
  );
  router.post(
    '/_unlisted-realm-path',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    handleUnlistedRealmPathRequest(server),
  );
  router.get(
    '/_download-realm',
    identifyDownloadCaller(server),
    handleDownloadRealm(server),
  );
  router.post(
    '/_bot-registration',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(registerBot, server, registerBotCodec),
  );
  router.get(
    '/_bot-registrations',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(listBotRegistrations, server, listBotRegistrationsCodec),
  );
  router.delete(
    '/_bot-registration',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(unregisterBot, server, unregisterBotCodec),
  );
  router.post(
    '/_bot-commands',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(addBotCommand, server, addBotCommandCodec),
  );
  router.get(
    '/_bot-commands',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(listBotCommands, server, listBotCommandsCodec),
  );
  router.delete(
    '/_bot-commands',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(deleteBotCommand, server, deleteBotCommandCodec),
  );
  router.post(
    '/_incoming-webhooks',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(createIncomingWebhook, server, createIncomingWebhookCodec),
  );
  router.get(
    '/_incoming-webhooks',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(listIncomingWebhooks, server, listIncomingWebhooksCodec),
  );
  router.delete(
    '/_incoming-webhooks',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(deleteIncomingWebhook, server, deleteIncomingWebhookCodec),
  );
  router.post(
    '/_incoming-webhooks/rotate-signing-secret',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(
      rotateIncomingWebhookSecret,
      server,
      rotateIncomingWebhookSecretCodec,
    ),
  );
  router.post(
    '/_webhook-commands',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(addWebhookCommand, server, addWebhookCommandCodec),
  );
  router.get(
    '/_webhook-commands',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(listWebhookCommands, server, listWebhookCommandsCodec),
  );
  router.delete(
    '/_webhook-commands',
    jwtMiddleware(args.realmSecretSeed, args.dbAdapter),
    serve(deleteWebhookCommand, server, deleteWebhookCommandCodec),
  );
  router.post(
    '/_webhooks/:webhookPath',
    incomingWebhookAuthorization(args.dbAdapter),
    serve(receiveWebhookDelivery, server, webhookDeliveryCodec),
  );

  return router;
}
