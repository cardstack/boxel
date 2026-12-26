import { MCP_TOOLS } from '@cardstack/mcp-server/src/tools';
import type { McpResource, McpTool } from '@cardstack/mcp-server/src/types';
import { withMcpProbe } from '../mcp-probe.ts';
import type { RealmServerMcpCaller } from '../mcp-telemetry.ts';
import type Koa from 'koa';
import * as Sentry from '@sentry/node';
import Provider, { errors, interactionPolicy } from 'oidc-provider';
import type {
  AdapterFactory,
  Configuration,
  KoaContextWithOIDC,
} from 'oidc-provider';
import {
  DBRateLimitStore,
  logger,
  type DBAdapter,
  type RateLimitStore,
} from '@cardstack/runtime-common';
import {
  OAUTH_DISCOVERY_PATH,
  OAUTH_PROVIDER_PATH,
} from '../request-telemetry.ts';
import { oauthProviderAdapter } from './adapter.ts';
import { newDynamicClientId } from './dynamic-client-id.ts';
import type { CallerLimit } from './caller-limit.ts';
import {
  authorizationHandler,
  keepAuthorizationErrorsOnBoxelsPage,
  DEFAULT_AUTHORIZATION_LIMIT,
  devicePageURL,
  errorDetailsHandler,
  errorReturnHandler,
  interactionHandler,
  OAUTH_AUTHORIZATION_PATH,
  OAUTH_INTERACTION_PATH,
  renderLibraryError,
} from './authorization.ts';
import { OAuthProviderConfigError } from './config.ts';
import {
  DEFAULT_DEVICE_CODE_LIMIT,
  deviceAuthorizationHandler,
  deviceHandlers,
  type DeviceCodeLimit,
} from './device.ts';
import {
  consentDecisionHandler,
  consentDetailsHandler,
  type AccountContactLookup,
} from './consent.ts';
import { openRegistration, type OAuthProviderConfig } from './config.ts';
import { finishHandler, resumeHandler, userExists } from './finish.ts';
import {
  DEFAULT_LOOPBACK_NETWORK_CHECK,
  networkMatchOf,
  type LoopbackNetworkCheck,
} from './network-binding.ts';
import {
  NON_RENEWING_GRANT_TTL_SECONDS,
  readGrantTerms,
  type GrantTerms,
} from './grants.ts';
import {
  clientIdForLogs,
  clientMetadataDocuments,
  DOCUMENT_CACHE_SECONDS,
  EXTRA_CLIENT_PROPERTIES,
  MAX_DOCUMENT_BYTES,
  type ClientMetadataDocuments,
} from './client-metadata-document.ts';
import {
  DEFAULT_NEW_CLIENT_LIMIT,
  type NewClientLimit,
} from './new-client-limit.ts';
import { CONFIRMATION_CODE_PARAM } from '@cardstack/secure-origin/security/confirmation-code.js';
import {
  DEVICE_CODE_GRANT_TYPE,
  libraryClients,
  PRE_REGISTERED_CLIENTS,
  type PreRegisteredClients,
} from './pre-registered-clients.ts';
import {
  logOAuthEvent,
  networkOf,
  pseudonym,
  setNetworkPseudonymKey,
} from './events.ts';
import { boxelHosts } from './redirect-uris.ts';
import { revocationHandler } from './revocation.ts';
import { browserOriginAllowed } from './client-cors.ts';
import { registrationHandler } from './registration.ts';
import {
  DEFAULT_UNCONNECTED_CLIENT_CAP,
  unconnectedClientCapWarning,
} from './unconnected-client-cap.ts';
import { longestOAuthProviderCleanupGapSeconds } from '../oauth-provider-cleanup-config.ts';
import {
  connectionsDisconnectHandler,
  connectionsListHandler,
} from './connections.ts';
import { oauthResourceController } from './resource.ts';
import {
  DEFAULT_TOKEN_LIMIT,
  failureAlert,
  tokenHandler,
  type TokenLimit,
} from './token-limit.ts';
import type { OAuthResource, OAuthResourceDefinition } from './registry.ts';
import { buildRegistry, oauthIssuer, registryScopes } from './registry.ts';

export const log = logger('boxel:oauth-provider');

// Every endpoint of the provider is beneath this prefix, which request telemetry
// strips of its query strings and bodies.
export const OAUTH_PROVIDER_PATH_PREFIX = OAUTH_PROVIDER_PATH;
export { OAUTH_DISCOVERY_PATH };
export const OAUTH_REGISTRATION_PATH = `${OAUTH_PROVIDER_PATH_PREFIX}/reg`;
export const OAUTH_TOKEN_PATH = `${OAUTH_PROVIDER_PATH_PREFIX}/token`;
export const OAUTH_REVOCATION_PATH = `${OAUTH_TOKEN_PATH}/revocation`;
// Device sign-in (RFC 8628): where an app asks for a device code. The page the
// user enters its user code on is the secure origin's `device` page, never a
// route here (`device.ts`).
export const OAUTH_DEVICE_AUTHORIZATION_PATH = `${OAUTH_PROVIDER_PATH_PREFIX}/device/auth`;
// The library's own page for entering a user code, which is never served.
const OAUTH_CODE_VERIFICATION_PATH = `${OAUTH_PROVIDER_PATH_PREFIX}/device`;

// The fields discovery copies from the library's document. That document
// also lists every endpoint it mounts, `jwks_uri`, and OpenID Connect
// metadata. Boxel's provider is not an OpenID provider and signs nothing, and
// an endpoint is listed only once the realm server serves it, so the document
// is cut down to these.
//
// An endpoint's field is never copied from the library: it builds endpoint
// URLs from the request's host and path, not from the issuer, so a request
// with another `Host` would publish endpoints on that host. An endpoint's
// field is set from the issuer and its registered route instead.
//
// `grant_types_supported` is listed because a client that finds it missing
// assumes the implicit grant is supported (RFC 8414 §2). It is set, not
// copied, so it lists only the grants the token endpoint serves.
//
// `client_id_metadata_document_supported` is copied: the library sets it
// once client ID metadata documents are on.
//
// `token_endpoint_auth_methods_supported` is listed because a client that
// finds it missing assumes `client_secret_basic` (RFC 8414 §2) and registers
// asking for a secret, which registration refuses. The library lists `none`,
// from `clientAuthMethods`.
//
// `revocation_endpoint_auth_methods_supported` is set, not copied, because
// the library doesn't list it, and a client that finds it missing assumes
// `client_secret_basic` (RFC 8414 §2), which no client here has.
//
// `authorization_response_iss_parameter_supported` says the provider sends
// `iss` with every authorization response (RFC 9207), which lets a client
// tell which server answered it.
const DISCOVERY_FIELDS = [
  'issuer',
  'response_types_supported',
  'code_challenge_methods_supported',
  'token_endpoint_auth_methods_supported',
  'authorization_response_iss_parameter_supported',
  'client_id_metadata_document_supported',
] as const;
const GRANT_TYPES_SERVED = [
  'authorization_code',
  'refresh_token',
  DEVICE_CODE_GRANT_TYPE,
];

// How long the library keeps a flow's interaction, and its own session: long
// enough for a person to sign in and consent, and no longer. The session never
// outlives a flow: Boxel drops it at the start of each (ADR 021 §1.7).
const INTERACTION_TTL_SECONDS = 10 * 60;
const SESSION_TTL_SECONDS = 10 * 60;
// How long an authorization code lasts: long enough for an app to exchange
// it straight away.
const AUTHORIZATION_CODE_TTL_SECONDS = 60;
// How long a device code, and the user code that decides it, lasts: long
// enough to open the `device` page on another device and sign in, and short,
// since a user code is short by design (ADR 021 §2).
export const DEVICE_CODE_TTL_SECONDS = 10 * 60;
// How often an app may poll for a device code's outcome, in seconds (RFC 8628
// §3.2). Polling faster is answered `slow_down` (`token-limit.ts`).
export const DEVICE_CODE_POLL_INTERVAL_SECONDS = 5;
// How long an access token lasts (ADR 021 §1.9): short on a grant that
// renews, since its client can refresh, and as long as the grant itself on
// one that doesn't. Never past its grant's expiry.
export const RENEWING_ACCESS_TOKEN_TTL_SECONDS = 10 * 60;
export const NON_RENEWING_ACCESS_TOKEN_TTL_SECONDS = 60 * 60;

// The terms of the grant each exchange is issuing from, read when the
// library looks the exchange's account up, which it does on every code and
// refresh exchange before it builds a token. The library's lifetime settings
// can't wait on the database, and its grant drops any field it doesn't know,
// so the terms are kept beside the request for them to read.
const exchangeTerms = new WeakMap<object, GrantTerms>();

function secondsUntil(epochSeconds: number): number {
  return Math.max(1, epochSeconds - Math.floor(Date.now() / 1000));
}

// The running provider: the library, and Boxel's handling of the requests that
// run before or beside the library's: registration, the start of a flow, the
// interaction route that hands a flow to the secure origin, the error page's
// details and "Return", a flow's consent, the route that finishes it, and the
// resume route the library continues it on.
export interface OAuthProviderService {
  provider: Provider;
  // Dynamic client registration, only where open registration is on
  // (`openRegistration`): elsewhere its route isn't served.
  handleRegistration: Koa.Middleware | undefined;
  handleAuthorization: Koa.Middleware;
  handleToken: Koa.Middleware;
  handleRevocation: Koa.Middleware;
  handleInteraction: Koa.Middleware;
  handleFinish: Koa.Middleware;
  handleResume: Koa.Middleware;
  handleErrorDetails: Koa.Middleware;
  handleErrorReturn: Koa.Middleware;
  // Device sign-in's start, before the library (`device.ts`).
  handleDeviceAuthorization: Koa.Middleware;
  // The `device` page's lookup and decision, behind the same check as
  // consent.
  deviceHandlers(deps: ConsentRouteDeps): {
    handleDeviceLookup: Koa.Middleware;
    handleDeviceDecision: Koa.Middleware;
  };
  // Consent's details and decision. They verify the secure window's session
  // and look up its account, which the realm server's routes supply.
  consentHandlers(deps: ConsentRouteDeps): {
    handleConsentDetails: Koa.Middleware;
    handleConsentDecision: Koa.Middleware;
  };
  // Connected apps' list and disconnect, behind the same check as consent.
  connectionsHandlers(deps: Pick<ConsentRouteDeps, 'realmSecretSeed'>): {
    handleConnectionsList: Koa.Middleware;
    handleConnectionsDisconnect: Koa.Middleware;
  };
  // The issuer, and the resources it issues tokens for (`registry.ts`).
  issuer: string;
  registry: readonly OAuthResource[];
  // A resource's controller, for a route its scopes map (`resource.ts`).
  resourceController(resource: OAuthResource): Koa.Middleware;
  // The tools the MCP server at `/mcp` serves (`handlers/handle-mcp.ts`).
  mcpTools: readonly McpTool[];
  // The resources it serves, and with them the `resources` capability. Empty
  // unless the probe is on (`lib/mcp-probe.ts`).
  mcpResources: readonly McpResource<RealmServerMcpCaller>[];
}

export interface ConsentRouteDeps {
  realmSecretSeed: string;
  accountContact: AccountContactLookup;
}

// Starts the provider for a realm server. Its issuer is the server's URL
// (ADR 021 §1.1), so every resource's identifier and every URL it publishes
// are built from that, never from a request. The hosts a client may not
// redirect to come from the server's own settings: its URL, the secure
// origin, the app origins listed for the secure origin, and the domains users
// publish sites on.
export function startOAuthProvider({
  serverURL,
  config,
  dbAdapter,
  realmSecretSeed,
  secureOriginURL,
  appOrigins = [],
  publishedDomains = [],
  newClientLimit = DEFAULT_NEW_CLIENT_LIMIT,
  unconnectedClientCap = DEFAULT_UNCONNECTED_CLIENT_CAP,
  authorizationLimit = DEFAULT_AUTHORIZATION_LIMIT,
  tokenLimit = DEFAULT_TOKEN_LIMIT,
  deviceCodeLimit = DEFAULT_DEVICE_CODE_LIMIT,
  loopbackNetworkCheck = DEFAULT_LOOPBACK_NETWORK_CHECK,
  rateLimitStore = new DBRateLimitStore(dbAdapter),
  testOnlyResources,
  testOnlyDocumentOrigins,
  testOnlyMcpTools = [],
  mcpProbe,
}: {
  serverURL: URL;
  config: OAuthProviderConfig;
  dbAdapter: DBAdapter;
  // Keys the pseudonyms that name networks in events (`events.ts`).
  realmSecretSeed: string;
  secureOriginURL: URL | undefined;
  appOrigins?: readonly string[];
  publishedDomains?: readonly string[];
  newClientLimit?: NewClientLimit;
  unconnectedClientCap?: number;
  authorizationLimit?: CallerLimit;
  tokenLimit?: TokenLimit;
  deviceCodeLimit?: DeviceCodeLimit;
  loopbackNetworkCheck?: LoopbackNetworkCheck;
  rateLimitStore?: RateLimitStore;
  testOnlyResources?: readonly OAuthResourceDefinition[];
  // See `clientMetadataDocuments`.
  testOnlyDocumentOrigins?: ReadonlyMap<string, string>;
  // Tools a test adds to the MCP server's own.
  testOnlyMcpTools?: readonly McpTool[];
  // Serves the MCP probe at `/mcp` (`lib/mcp-probe.ts`), whose page loads the
  // app's built files from `assetsURL`. Unset, it isn't served.
  mcpProbe?: { assetsURL: URL };
}): OAuthProviderService {
  if (!secureOriginURL) {
    throw new OAuthProviderConfigError(
      `the OAuth provider needs a secure origin for its pages: this realm server has no secureOriginURL`,
    );
  }
  // Discovery is served at the root, which RFC 8414 allows only for an
  // issuer with no path.
  if (serverURL.pathname !== '/') {
    throw new OAuthProviderConfigError(
      `the OAuth provider's issuer is the realm server's URL, which must have no path: ${serverURL.href}`,
    );
  }
  let open = openRegistration(config.mode);
  let capWarning = open
    ? unconnectedClientCapWarning(
        unconnectedClientCap,
        newClientLimit,
        longestOAuthProviderCleanupGapSeconds(),
      )
    : undefined;
  if (capWarning) {
    log.warn(capWarning);
  }
  setNetworkPseudonymKey(realmSecretSeed);
  let issuer = oauthIssuer(serverURL);
  let registry = buildRegistry(issuer, testOnlyResources, {
    mode: config.mode,
  });
  let hosts = boxelHosts({
    serverURL,
    secureOriginURL,
    appOrigins,
    publishedDomains,
  });
  let scopes = registryScopes(registry);
  // Boxel's own apps, listed in code.
  let preRegistered = PRE_REGISTERED_CLIENTS;
  let provider = createOAuthProvider({
    issuer,
    config,
    deviceVerificationURI: devicePageURL(secureOriginURL).href,
    registry,
    preRegistered,
    adapter: oauthProviderAdapter(dbAdapter, {
      interactionResumeURL: (id) =>
        `${issuer}${OAUTH_AUTHORIZATION_PATH}/${id}`,
      dynamicClients: open,
    }),
    renderError: renderLibraryError({ dbAdapter, secureOriginURL }),
    accountExists: (accountId) => userExists(dbAdapter, accountId),
    grantTerms: (grantId, accountId) =>
      readGrantTerms(dbAdapter, grantId, accountId),
    // Without it, a client ID that is a URL is unknown, as any other
    // unregistered ID is.
    metadataDocuments: open
      ? clientMetadataDocuments({
          hosts,
          scopes,
          rateLimitStore,
          newClientLimit,
          testOnlyDocumentOrigins,
        })
      : undefined,
  });
  provider.use(
    keepAuthorizationErrorsOnBoxelsPage({ dbAdapter, secureOriginURL, issuer }),
  );
  // The token and revocation endpoints count failures in the same buckets,
  // so one alert watches both.
  let tokenFailureAlert = failureAlert(tokenLimit);
  let mcpTools = [...MCP_TOOLS, ...testOnlyMcpTools];
  let mcp = mcpProbe
    ? withMcpProbe(mcpTools, {
        serverURL,
        assetsURL: mcpProbe.assetsURL,
        dbAdapter,
      })
    : { tools: mcpTools, resources: [] };
  return {
    provider,
    issuer,
    registry,
    resourceController: (resource) =>
      oauthResourceController({ dbAdapter, issuer, resource }),
    mcpTools: mcp.tools,
    mcpResources: mcp.resources,
    handleAuthorization: authorizationHandler({
      provider,
      registry,
      preRegistered,
      dbAdapter,
      rateLimitStore,
      limit: authorizationLimit,
      secureOriginURL,
    }),
    handleToken: tokenHandler({
      provider,
      dbAdapter,
      rateLimitStore,
      limit: tokenLimit,
      alert: tokenFailureAlert,
      preRegistered,
      networkCheck: loopbackNetworkCheck,
    }),
    handleRevocation: revocationHandler({
      provider,
      dbAdapter,
      rateLimitStore,
      limit: tokenLimit,
      alert: tokenFailureAlert,
    }),
    handleDeviceAuthorization: deviceAuthorizationHandler({
      provider,
      registry,
      preRegistered,
      rateLimitStore,
      limit: authorizationLimit,
    }),
    deviceHandlers: ({ realmSecretSeed, accountContact }) =>
      deviceHandlers({
        provider,
        registry,
        preRegistered,
        dbAdapter,
        rateLimitStore,
        limit: deviceCodeLimit,
        secureOriginURL,
        realmSecretSeed,
        accountContact,
      }),
    handleInteraction: interactionHandler({ secureOriginURL }),
    handleFinish: finishHandler({
      provider,
      dbAdapter,
      secureOriginURL,
      preRegistered,
    }),
    handleResume: resumeHandler({ provider }),
    handleErrorDetails: errorDetailsHandler({
      provider,
      dbAdapter,
      secureOriginURL,
      preRegistered,
    }),
    handleErrorReturn: errorReturnHandler({
      provider,
      dbAdapter,
      secureOriginURL,
    }),
    consentHandlers: ({ realmSecretSeed, accountContact }) => {
      let deps = {
        provider,
        registry,
        preRegistered,
        dbAdapter,
        secureOriginURL,
        realmSecretSeed,
        accountContact,
      };
      return {
        handleConsentDetails: consentDetailsHandler(deps),
        handleConsentDecision: consentDecisionHandler(deps),
      };
    },
    connectionsHandlers: ({ realmSecretSeed }) => {
      let deps = {
        registry,
        preRegistered,
        dbAdapter,
        secureOriginURL,
        realmSecretSeed,
      };
      return {
        handleConnectionsList: connectionsListHandler(deps),
        handleConnectionsDisconnect: connectionsDisconnectHandler(deps),
      };
    },
    handleRegistration: open
      ? registrationHandler({
          hosts,
          scopes,
          dbAdapter,
          rateLimitStore,
          newClientLimit,
          unconnectedClientCap,
        })
      : undefined,
  };
}

export function createOAuthProvider({
  issuer,
  config,
  deviceVerificationURI,
  registry,
  adapter,
  renderError,
  accountExists = async () => false,
  grantTerms = async () => undefined,
  metadataDocuments,
  preRegistered = PRE_REGISTERED_CLIENTS,
}: {
  issuer: string;
  config: OAuthProviderConfig;
  // The secure origin's `device` page, which a device code's answer names.
  deviceVerificationURI: string;
  registry: readonly OAuthResource[];
  // Boxel's own apps, which the library finds before any stored client.
  preRegistered?: PreRegisteredClients;
  adapter: AdapterFactory;
  renderError?: Configuration['renderError'];
  // Whether a user ID (`users.id`) names a user. A flow signs in only as
  // the user who decided it, by that ID.
  accountExists?: (accountId: string) => Promise<boolean>;
  // The terms of a user's grant, by its ID: undefined when the grant isn't
  // that user's.
  grantTerms?: (
    grantId: string,
    accountId: string,
  ) => Promise<GrantTerms | undefined>;
  // Boxel's handling of client ID metadata documents. Without it, a client
  // ID that is a URL is unknown, as any other unregistered ID is.
  metadataDocuments?: ClientMetadataDocuments;
}): Provider {
  let scopes = registryScopes(registry);
  let open = openRegistration(config.mode);
  // A client ID metadata document is open registration too. The provider is
  // built from the mode here as well as by its caller, so a closed mode can't
  // download a document whatever the caller passes.
  let documents = open ? metadataDocuments : undefined;
  let configuration: Configuration = {
    adapter,
    clients: libraryClients(preRegistered),
    // The one authorization parameter of Boxel's own that the library keeps
    // with the flow, for consent to show; Boxel checks it before the library
    // sees the request (`authorization.ts`).
    extraParams: [CONFIRMATION_CODE_PARAM],
    cookies: { keys: config.cookieKeys },
    jwks: config.jwks as Configuration['jwks'],
    responseTypes: ['code'],
    // Every client is public (ADR 021 §1.4): it proves itself by its
    // redirect URI and PKCE, never a secret.
    clientAuthMethods: ['none'],
    // What a client that leaves a field out is registered with. Boxel also
    // writes `token_endpoint_auth_method` into every registration itself,
    // since the library decides whether to issue a secret before these apply.
    clientDefaults: {
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      id_token_signed_response_alg: 'RS256',
    },
    // Refresh tokens follow the renewal choice the grant records (ADR 021
    // §1.9), not `offline_access`, which the library's default reads and
    // drops from any request without `prompt=consent`: a grant the user chose
    // to keep issues them, to a client that may use the refresh grant, and
    // one they didn't issues none. Set, too, so a client may register for
    // the refresh grant; the library allows the grant only once this is set
    // or `offline_access` is a scope.
    issueRefreshToken: async (ctx: KoaContextWithOIDC, client) =>
      client.grantTypeAllowed('refresh_token') &&
      exchangeTerms.get(ctx)?.renewing === true,
    // Every refresh rotates its token: the library's default rotates only
    // some clients' (§1.9).
    rotateRefreshToken: true,
    // Revoking any token of a grant revokes the whole grant, which
    // `GrantAdapter` ends rather than deletes (ADR 021 §1.9). Not the
    // library's default, which leaves the grant live when its client revokes
    // an access token. `TokenAdapter.destroy` has already ended it by the
    // time the library gets here on the revocation endpoint.
    revokeGrantPolicy: () => true,
    // The account a flow signs in as: a user's internal ID. The library
    // reads nothing about the user: the provider issues no ID tokens and
    // answers no `userinfo`. On a code or refresh exchange it also reads
    // the terms of the exchange's grant, for the tokens it issues.
    findAccount: async (
      ctx: KoaContextWithOIDC,
      accountId: string,
      token?: { grantId?: string },
    ) => {
      if (token?.grantId) {
        let terms = await grantTerms(token.grantId, accountId);
        if (!terms) {
          return undefined;
        }
        exchangeTerms.set(ctx, terms);
      } else if (!(await accountExists(accountId))) {
        return undefined;
      }
      return { accountId, claims: async () => ({ sub: accountId }) };
    },
    // A browser may call the token and revocation endpoints only from a page
    // on the origin of one of the client's redirect URIs, and only for a
    // public client.
    // The library's default, set so an upgrade can't change it.
    clientBasedCORS: (_ctx: KoaContextWithOIDC, origin: string, client) =>
      browserOriginAllowed(origin, client),
    // Only the grant the flow's finish created, never one the library's
    // session remembers for the client: each consent is its own grant
    // (ADR 021 §1.3).
    loadExistingGrant: async (ctx: KoaContextWithOIDC) => {
      let grantId = ctx.oidc.result?.consent?.grantId;
      return typeof grantId === 'string'
        ? await ctx.oidc.provider.Grant.find(grantId)
        : undefined;
    },
    // A code or token is never tied to the library's session, which lasts
    // only through one flow: its grant's expiry and state govern it.
    expiresWithSession: async () => false,
    // The library accepts only S256 challenges; this makes one required of
    // every client, not just public ones.
    pkce: { required: () => true },
    scopes,
    ttl: {
      Interaction: INTERACTION_TTL_SECONDS,
      Session: SESSION_TTL_SECONDS,
      AuthorizationCode: AUTHORIZATION_CODE_TTL_SECONDS,
      DeviceCode: DEVICE_CODE_TTL_SECONDS,
      AccessToken: (ctx: KoaContextWithOIDC) => {
        let terms = exchangeTerms.get(ctx);
        if (!terms) {
          return RENEWING_ACCESS_TOKEN_TTL_SECONDS;
        }
        return Math.min(
          terms.renewing
            ? RENEWING_ACCESS_TOKEN_TTL_SECONDS
            : NON_RENEWING_ACCESS_TOKEN_TTL_SECONDS,
          secondsUntil(terms.expiresAt),
        );
      },
      // Until the grant expires: the grant's expiry is the connection's end.
      RefreshToken: (ctx: KoaContextWithOIDC) => {
        let terms = exchangeTerms.get(ctx);
        if (!terms) {
          throw new Error(
            'the OAuth provider issues a refresh token only from a grant it has read',
          );
        }
        return secondsUntil(terms.expiresAt);
      },
      // Boxel creates every grant with the expiry its consent chose
      // (`grants.ts`), and the library never saves one. Set all the same, to
      // the shorter of the two, so nothing the library might save outlives
      // a consent that didn't ask to renew.
      Grant: NON_RENEWING_GRANT_TTL_SECONDS,
    },
    interactions: {
      // A realm-server route, so the library's interaction cookie is set for
      // the path the flow finishes beneath (ADR 021 §1.7). Built from the
      // issuer, never the request.
      url: (_ctx: KoaContextWithOIDC, interaction: { uid: string }) =>
        `${issuer}${OAUTH_INTERACTION_PATH}/${interaction.uid}`,
      policy: alwaysPromptingPolicy(),
    },
    ...(renderError ? { renderError } : {}),
    // The only fetch the provider makes: every feature that would fetch
    // another URL is off, and registration drops each field that would name
    // one. Without Boxel's handling there is nothing to fetch.
    ...(documents
      ? {
          fetch: documents.fetch,
          fetchResponseBodyLimits: {
            'client_id metadata document': MAX_DOCUMENT_BYTES,
          },
          // Run for every client the library builds: Boxel's checks apply
          // only to one identified by a metadata document.
          extraClientMetadata: {
            properties: EXTRA_CLIENT_PROPERTIES,
            validator: (
              ctx: KoaContextWithOIDC | undefined,
              key: string,
              value: unknown,
              metadata: object,
            ) =>
              documents.validate(
                ctx,
                key,
                value,
                metadata as Record<string, unknown>,
              ),
          },
        }
      : {}),
    routes: {
      authorization: OAUTH_AUTHORIZATION_PATH,
      backchannel_authentication: `${OAUTH_PROVIDER_PATH_PREFIX}/backchannel`,
      challenge: `${OAUTH_PROVIDER_PATH_PREFIX}/challenge`,
      code_verification: OAUTH_CODE_VERIFICATION_PATH,
      credential: `${OAUTH_PROVIDER_PATH_PREFIX}/credential`,
      device_authorization: OAUTH_DEVICE_AUTHORIZATION_PATH,
      end_session: `${OAUTH_PROVIDER_PATH_PREFIX}/session/end`,
      introspection: `${OAUTH_PROVIDER_PATH_PREFIX}/token/introspection`,
      jwks: `${OAUTH_PROVIDER_PATH_PREFIX}/jwks`,
      pushed_authorization_request: `${OAUTH_PROVIDER_PATH_PREFIX}/request`,
      registration: `${OAUTH_PROVIDER_PATH_PREFIX}/reg`,
      revocation: OAUTH_REVOCATION_PATH,
      token: OAUTH_TOKEN_PATH,
      userinfo: `${OAUTH_PROVIDER_PATH_PREFIX}/me`,
    },
    // Every feature is set here, including those whose default is the
    // setting wanted, so a library upgrade that changes a default changes
    // nothing.
    features: {
      // The library's quick-start login and consent pages, which sign in any
      // account ID typed into them. On by default.
      devInteractions: { enabled: false },
      resourceIndicators: {
        enabled: true,
        // The library's defaults, set so an upgrade can't change them. An
        // authorization request that names no resource is given none, and
        // Boxel's checks before the library decide it. A token request that
        // names none takes the grant's resource, and is refused when the
        // grant holds several (ADR 021 §1.3).
        defaultResource: (
          _ctx: KoaContextWithOIDC,
          _client: unknown,
          oneOf?: readonly string[],
        ) => oneOf,
        useGrantedResource: () => false,
        getResourceServerInfo: (
          _ctx: KoaContextWithOIDC,
          resourceIndicator: string,
        ) => {
          let resource = registry.find(({ id }) => id === resourceIndicator);
          if (!resource) {
            throw new errors.InvalidTarget();
          }
          return {
            scope: resource.scopes.map(({ name }) => name).join(' '),
            audience: resource.id,
            accessTokenFormat: 'opaque',
          };
        },
      },
      // Dynamic client registration, open to any caller (ADR 021 §1.4) and
      // checked by Boxel before the library sees it (`registration.ts`). On
      // only with open registration.
      registration: {
        enabled: open,
        // Open: a client needs no token issued ahead of time to register.
        initialAccessToken: false,
        policies: undefined,
        // A registration can't be read, changed or deleted afterwards, so
        // there is no token to do it with. On by default.
        issueRegistrationAccessToken: false,
        idFactory: newDynamicClientId,
        // No client is ever issued a secret. Should the library ask for one
        // all the same, the registration is refused rather than a secret
        // stored.
        secretFactory: () => {
          throw new Error('the OAuth provider issues no client secrets');
        },
      },
      // A client identified by the URL of a document describing it, which
      // the library downloads through Boxel's `fetch` and keeps in memory
      // (`client-metadata-document.ts`). On only with Boxel's handling.
      clientIdMetadataDocument: documents
        ? {
            enabled: true,
            ack: 'draft-02',
            allowFetch: documents.allowFetch,
            allowClient: documents.allowClient,
            cacheDuration: { ...DOCUMENT_CACHE_SECONDS },
          }
        : { enabled: false },
      // A client ending its own connection (RFC 7009), checked by Boxel
      // before the library sees it (`revocation.ts`).
      revocation: {
        enabled: true,
        // A client may revoke only a token issued to it, and is answered 200
        // either way. The library's default for a public client, set so an
        // upgrade can't change it.
        allowedPolicy: (
          _ctx: KoaContextWithOIDC,
          client: { clientId: string },
          token: { clientId?: string },
        ) => token.clientId === client.clientId,
      },
      // Device sign-in (RFC 8628), for a pre-registered client only, which
      // Boxel checks before the library sees the request (`device.ts`). The
      // user code is two groups of four consonants, the confirmation code's
      // alphabet. The library's pages for entering and confirming a code are
      // never served: the secure origin's `device` page replaces them, and
      // Boxel's own routes decide the code. Should the library ever reach
      // one, it fails rather than render a page on the realm server's
      // origin. Nothing about the app's computer is kept with the code.
      deviceFlow: {
        enabled: true,
        charset: 'base-20',
        mask: '****-****',
        deviceInfo: () => ({}),
        userCodeInputSource: neverServed,
        userCodeConfirmSource: neverServed,
        successSource: neverServed,
      },
      // No ID tokens or OpenID claims: the provider is not an OpenID provider.
      userinfo: { enabled: false },
      jwtUserinfo: { enabled: false },
      claimsParameter: { enabled: false },
      // A second way to start a flow, which Boxel's checks before the
      // library would never see. On by default.
      pushedAuthorizationRequests: { enabled: false },
      // The provider keeps no login to log out of. On by default.
      rpInitiatedLogout: { enabled: false },
      backchannelLogout: { enabled: false },
      // A DPoP-bound token is presented as `DPoP`, which no resource accepts.
      // On by default.
      dPoP: { enabled: false },
      // Not needed.
      introspection: { enabled: false },
      jwtIntrospection: { enabled: false },
      clientCredentials: { enabled: false },
      ciba: { enabled: false },
      mTLS: { enabled: false },
      attestClientAuth: { enabled: false },
      encryption: { enabled: false },
      fapi: { enabled: false },
      jwtResponseModes: { enabled: false },
      registrationManagement: { enabled: false },
      richAuthorizationRequests: { enabled: false },
      requestObjects: { enabled: false },
      rpMetadataChoices: { enabled: false },
      webMessageResponseMode: { enabled: false },
      externalSigningSupport: { enabled: false },
      openid4vci: { enabled: false },
    },
  };

  let provider: Provider;
  try {
    provider = new Provider(issuer, configuration);
  } catch (error) {
    // The library's key check throws with the whole key as the error's
    // cause, private parameters included, and a boot error is printed and
    // sent to Sentry in full. Its message names the key by position and the
    // parameter at fault, never a value, so only the message is kept.
    throw new OAuthProviderConfigError(
      `The OAuth provider refused its configuration: ${
        error instanceof Error ? error.message : 'unknown error'
      }`,
    );
  }
  // In production TLS ends at the load balancer, so the library would take
  // every request for plain HTTP: its cookies would lack `Secure`. It reads
  // the scheme from `X-Forwarded-Proto` instead, which `serve.ts` sets from
  // the issuer before every request, and which nothing else reads from the
  // caller.
  provider.proxy = true;

  // Runs around the library's own routing: after it builds the discovery
  // document, publish only the fields Boxel serves, with the registry's
  // scopes in place of the library's list (which always adds `openid`), and
  // each endpoint built from the issuer.
  provider.use(async (ctx, next) => {
    await next();
    if (ctx.oidc?.route === 'discovery' && isRecord(ctx.body)) {
      let body: Record<string, unknown> = ctx.body;
      let document: Record<string, unknown> = {};
      for (let field of DISCOVERY_FIELDS) {
        document[field] = body[field];
      }
      document.grant_types_supported = GRANT_TYPES_SERVED;
      document.scopes_supported = scopes;
      document.authorization_endpoint = `${issuer}${OAUTH_AUTHORIZATION_PATH}`;
      document.token_endpoint = `${issuer}${OAUTH_TOKEN_PATH}`;
      document.revocation_endpoint = `${issuer}${OAUTH_REVOCATION_PATH}`;
      document.revocation_endpoint_auth_methods_supported = ['none'];
      if (open) {
        document.registration_endpoint = `${issuer}${OAUTH_REGISTRATION_PATH}`;
      } else {
        // The library lists it only with the feature on, which a closed mode
        // never sets; removed all the same, so discovery can't advertise it.
        delete document.client_id_metadata_document_supported;
      }
      document.device_authorization_endpoint = `${issuer}${OAUTH_DEVICE_AUTHORIZATION_PATH}`;
      ctx.body = document;
    }
  });

  // A device code's answer names the secure origin's `device` page, where the
  // user types the user code, never the library's own page on this origin,
  // and says how often to poll. It offers no address with the user code
  // already in it (`verification_uri_complete`): that is the link someone
  // would send a victim to approve their sign-in (RFC 8628 §5.4), so the user
  // always types the code their own terminal shows.
  provider.use(async (ctx, next) => {
    await next();
    if (
      ctx.oidc?.route === 'device_authorization' &&
      ctx.status === 200 &&
      isRecord(ctx.body)
    ) {
      let { verification_uri_complete: _complete, ...body } = ctx.body;
      ctx.body = {
        ...body,
        verification_uri: deviceVerificationURI,
        interval: DEVICE_CODE_POLL_INTERVAL_SECONDS,
      };
    }
  });

  // The token endpoint's outcomes, by fixed labels: never a code, token or
  // verifier. A refused request is named by its OAuth error code alone. A
  // code exchange by a pre-registered app on the user's computer adds how its
  // network compares with the one that finished the flow
  // (`network-binding.ts`), never either network.
  provider.on('grant.success', (ctx: KoaContextWithOIDC) => {
    let refresh = ctx.oidc.params?.grant_type === 'refresh_token';
    let network = refresh ? undefined : networkMatchOf(ctx.req);
    let clientId = ctx.oidc.client?.clientId;
    let grantId = ctx.oidc.entities.Grant?.jti;
    // A code exchange names the grant's user, as its row's `user_id`
    // (`accountId`, `adapter.ts`), so an alert can count the users whose
    // exchanges came from another network. A refresh names none.
    let userId = refresh ? undefined : ctx.oidc.entities.Grant?.accountId;
    logOAuthEvent(
      'info',
      {
        event: refresh ? 'token-refreshed' : 'token-issued',
        client: clientId ? clientIdForLogs(clientId) : 'unknown',
        grant: grantId ? pseudonym(grantId) : undefined,
        user: userId ? pseudonym(userId) : undefined,
        networkMatch: network,
      },
      `token ${refresh ? 'refreshed' : 'issued'}: client ${clientId}${
        network ? `, network ${network}` : ''
      }`,
    );
  });
  provider.on(
    'grant.error',
    (ctx: KoaContextWithOIDC, error: { error?: string }) => {
      let clientId = ctx.oidc?.client?.clientId;
      let code = error.error ?? 'server_error';
      logOAuthEvent(
        'info',
        {
          event: 'token-refused',
          error: code,
          client: clientId ? clientIdForLogs(clientId) : 'unknown',
          network: networkOf(ctx),
        },
        `token refused: ${code}, client ${clientId ?? 'unknown'}`,
      );
    },
  );

  // The revocation endpoint's refusals, by their OAuth error code alone. A
  // revocation that ends a grant is logged where the grant ends
  // (`endGrant`), with its reason.
  provider.on(
    'revocation.error',
    (ctx: KoaContextWithOIDC, error: { error?: string }) => {
      let clientId = ctx.oidc?.client?.clientId;
      log.info(
        `revocation refused: ${error.error ?? 'server_error'}, client ${
          clientId ? clientIdForLogs(clientId) : 'unknown'
        }`,
      );
    },
  );

  // An unexpected error in the library's own handling. The library answers
  // the request itself, so the realm server's error handler never sees it.
  provider.on('server_error', (ctx: KoaContextWithOIDC, error: Error) => {
    log.error('OAuth provider error', error);
    Sentry.withScope((scope) => {
      scope.setSDKProcessingMetadata({ request: ctx.request });
      Sentry.captureException(error);
    });
  });

  log.info(
    `OAuth provider on${
      open ? '' : ' (pre-registered clients only)'
    }: issuer ${issuer}, resources ${registry.map(({ id }) => id).join(', ')}`,
  );
  return provider;
}

// The library's interaction policy, with sign-in and consent asked for on
// every flow that starts (ADR 021 §1.7). The library's own checks would also
// ask for them, since Boxel drops its session cookie and each consent makes a
// new grant; this keeps a flow from skipping either should that change. A
// resumed flow is left to the library's checks, which see the decision.
//
// The library's check that every OpenID scope asked for was granted
// (`op_scopes_missing`) is removed. The library counts every scope in its
// `scopes` setting as an OpenID scope, and the registry's scopes are there so
// a registration may name them. Each of them belongs to a resource, so the
// check that every resource scope asked for was granted (`rs_scopes_missing`)
// covers it, and a grant holds scopes only by resource: none for the whole
// provider, which a token naming no resource would carry.
function alwaysPromptingPolicy() {
  let { base, Check } = interactionPolicy;
  let policy = base();
  policy.get('consent')!.checks.remove('op_scopes_missing');
  for (let name of ['login', 'consent']) {
    policy
      .get(name)!
      .checks.add(
        new Check(
          'boxel_every_flow',
          'Boxel asks on every flow',
          (ctx: KoaContextWithOIDC) =>
            ctx.oidc.route === 'authorization'
              ? Check.REQUEST_PROMPT
              : Check.NO_NEED_TO_PROMPT,
        ),
      );
  }
  return policy;
}

// The library's own device pages, which Boxel never serves: the route that
// would render them isn't registered (`serve.ts`).
async function neverServed(): Promise<never> {
  throw new Error(
    `the OAuth provider's own device pages are never served: the secure origin's device page replaces them`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
