import type { IncomingMessage } from 'http';
import type { Realm } from '@cardstack/runtime-common';
import type Koa from 'koa';
import type Router from '@koa/router';
import {
  CLIENT_IP_HEADER,
  DBRateLimitStore,
  DEFAULT_AUDIO_SIZE_LIMIT_BYTES,
  DEFAULT_CARD_SIZE_LIMIT_BYTES,
  DEFAULT_FILE_SIZE_LIMIT_BYTES,
  DEFAULT_VIDEO_SIZE_LIMIT_BYTES,
} from '@cardstack/runtime-common';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import { fullRequestURL } from '../../middleware/index.ts';
import { checksItself } from '../route-guards.ts';
import {
  handleMCPMethodNotAllowed,
  mcpHandler,
} from '../../handlers/handle-mcp.ts';
import { inProcessRealmAccess, mcpCallTaker } from '../mcp-realm-access.ts';
import { loadMcpDocs } from '../mcp-docs.ts';
import { mcpDownloads } from '../mcp-downloads.ts';
import type { RealmServerDeps } from '../../realm-procedures/server.ts';
import {
  OAUTH_AUTHORIZATION_PATH,
  OAUTH_ERROR_PATH,
  OAUTH_INTERACTION_PATH,
} from './authorization.ts';
import { inMetadataDocumentRequest } from './client-metadata-document.ts';
import { OAUTH_CONNECTIONS_PATH } from './connections.ts';
import { OAUTH_CONSENT_PATH } from './consent.ts';
import {
  OAUTH_DEVICE_DECISION_PATH,
  OAUTH_DEVICE_LOOKUP_PATH,
} from './device.ts';
import {
  OAUTH_PROTECTED_RESOURCE_PATH,
  bearerChallenge,
  protectedResourceMetadataHandler,
  resourcePath,
} from './resource.ts';
import {
  OAUTH_DEVICE_AUTHORIZATION_PATH,
  OAUTH_DISCOVERY_PATH,
  OAUTH_REGISTRATION_PATH,
  OAUTH_REVOCATION_PATH,
  OAUTH_TOKEN_PATH,
  type ConsentRouteDeps,
  type OAuthProviderService,
} from './provider.ts';
import { MCP_RESOURCE_PATH } from './registry.ts';

// What the provider's routes need of the realm server beyond the provider
// itself: the consent and connections pages' deps, and what the connector's
// tools reach through its in-process `RealmAccess`.
export interface OAuthRouteDeps extends ConsentRouteDeps {
  // The realm server as its procedures and its Clear read it, which the
  // connector's in-process access runs them over, with `/mcp` as its OAuth
  // resource.
  server: RealmServerDeps;
  // The realm this server serves that holds a URL, mounted.
  realmFor: (url: URL) => Promise<Realm | undefined>;
}

// Registers the provider's routes on the realm server's router. The library
// is a whole Koa app that answers every path it knows (its signing keys, its
// own discovery under the OpenID name, each endpoint of a feature turned on),
// so it is reached only through the exact routes registered here; any other
// path never touches it. The router runs ahead of realm routing, so a realm
// mounted at the server's root can't shadow these. An endpoint is served only
// once it is registered here.
//
// The routes answer only on the issuer's host. The realm server also serves
// published sites on other hosts, whose pages users write, and the library
// sets its flow cookies on whatever host a request names. A request on any
// other host goes on to the realm server's own routing.
//
// A registration, the request that starts a flow, a device authorization, a
// token request, a revocation, and the request that resumes a finished one go
// through Boxel's own handling first, which hands them on to the library only
// once Boxel allows them. The interaction, finish, error, consent, device
// lookup and decision, and connections routes are Boxel's alone, though
// finishing hands the result to the library, which answers the request.
export function registerOAuthProviderRoutes(
  router: Router,
  {
    provider,
    handleRegistration,
    handleAuthorization,
    handleToken,
    handleRevocation,
    handleInteraction,
    handleFinish,
    handleResume,
    handleErrorDetails,
    handleErrorReturn,
    handleDeviceAuthorization,
    deviceHandlers,
    consentHandlers,
    connectionsHandlers,
    issuer,
    registry,
    resourceController,
    mcpTools,
  }: OAuthProviderService,
  { server, realmFor, ...consentDeps }: OAuthRouteDeps,
) {
  let { handleConsentDetails, handleConsentDecision } =
    consentHandlers(consentDeps);
  let { handleConnectionsList, handleConnectionsDisconnect } =
    connectionsHandlers(consentDeps);
  let { handleDeviceLookup, handleDeviceDecision } =
    deviceHandlers(consentDeps);
  let issuerURL = new URL(provider.issuer);
  let issuerHost = issuerURL.host;
  let callback = provider.callback();
  let serve = async (ctxt: Koa.Context) => {
    // The library writes the response itself. Headers already set on it,
    // such as CORS, stay.
    ctxt.respond = false;
    asTheIssuerServes(ctxt.req, issuerURL);
    await callback(ctxt.req, ctxt.res);
  };
  let onIssuerHost =
    (handle: (ctxt: Koa.Context) => Promise<void>): Koa.Middleware =>
    async (ctxt, next) => {
      if (fullRequestURL(ctxt).host !== issuerHost) {
        return next();
      }
      // Boxel's checks and the library may each look up a client identified
      // by a metadata document, and either may download it: both need the
      // caller's address to count the download against.
      let address = ctxt.req.headers[CLIENT_IP_HEADER];
      await inMetadataDocumentRequest(
        typeof address === 'string' ? address : undefined,
        () => handle(ctxt),
      );
    };
  let boxelOnly =
    (handle: Koa.Middleware) =>
    (ctxt: Koa.Context): Promise<void> =>
      Promise.resolve(handle(ctxt, async () => {}));

  router.get(
    OAUTH_DISCOVERY_PATH,
    checksItself('no credential', onIssuerHost(serve)),
  );
  // The MCP server (`handle-mcp.ts`), behind its resource's controller. It is
  // stateless, so `GET` (an event stream) and `DELETE` (a session's end)
  // serve nothing and look at no token. `/mcp` is in the registry only where
  // the provider serves every resource: never in `pre-registered` mode.
  let mcp = registry.find(
    (resource) =>
      !resource.testOnly && resourcePath(resource) === MCP_RESOURCE_PATH,
  );
  if (mcp) {
    let controller = resourceController(mcp);
    // The tools' procedures are hosted here, where the `/mcp` resource is
    // known: Clear's ceiling refusal names its step-up scopes from it.
    let resource = mcp;
    // One configuration for every limit a tool call is held to: the handler
    // applies its size and time limits and takes each call's token from the
    // `call` bucket, and the in-process access the prerender pool's buckets,
    // all counted in the database so every replica shares them. A write's
    // files are held to the realm's own size limits, read as the server
    // reads them, so the connector refuses what the realm would.
    let limits = {
      ...DEFAULT_LIMITS,
      writeBytes: {
        card: Number(
          process.env.CARD_SIZE_LIMIT_BYTES ?? DEFAULT_CARD_SIZE_LIMIT_BYTES,
        ),
        file: Number(
          process.env.FILE_SIZE_LIMIT_BYTES ?? DEFAULT_FILE_SIZE_LIMIT_BYTES,
        ),
        audio: Number(
          process.env.AUDIO_SIZE_LIMIT_BYTES ?? DEFAULT_AUDIO_SIZE_LIMIT_BYTES,
        ),
        video: Number(
          process.env.VIDEO_SIZE_LIMIT_BYTES ?? DEFAULT_VIDEO_SIZE_LIMIT_BYTES,
        ),
      },
    };
    let mcpLimits = {
      rate: limits.rate,
      resultBytes: limits.resultBytes,
      store: new DBRateLimitStore(server.dbAdapter),
    };
    let handleMCP = mcpHandler({
      issuer,
      resource,
      tools: mcpTools,
      limits,
      takeCall: mcpCallTaker(mcpLimits),
      realmAccess: inProcessRealmAccess({
        ...server,
        oauthResource: {
          id: resource.id,
          scopes: resource.scopes,
          challenge: (options) => bearerChallenge(issuer, resource, options),
        },
        realmFor,
        mcpLimits,
      }),
      downloads: mcpDownloads,
      docs: loadMcpDocs(),
    });
    router.post(
      MCP_RESOURCE_PATH,
      checksItself(
        'OAuth access token',
        onIssuerHost((ctxt) =>
          Promise.resolve(controller(ctxt, () => handleMCP(ctxt))),
        ),
      ),
    );
    router.get(
      MCP_RESOURCE_PATH,
      checksItself('no credential', onIssuerHost(handleMCPMethodNotAllowed)),
    );
    router.delete(
      MCP_RESOURCE_PATH,
      checksItself('no credential', onIssuerHost(handleMCPMethodNotAllowed)),
    );
  }
  for (let resource of registry) {
    // Each resource's protected-resource metadata (RFC 9728), which a client
    // reads from the challenge a resource answers without a token.
    router.get(
      `${OAUTH_PROTECTED_RESOURCE_PATH}${resourcePath(resource)}`,
      checksItself(
        'no credential',
        onIssuerHost(protectedResourceMetadataHandler(issuer, resource)),
      ),
    );
    // A resource a test adds has no route of its own, so each server route
    // its scopes map is served here, behind its controller, answering the
    // verified caller and whether the token reached it in any header. So is
    // one route no scope maps, `<resource path>/unmapped`, which the
    // controller refuses. Nothing in production adds a test resource
    // (`registry.ts`).
    if (!resource.testOnly) {
      continue;
    }
    let controller = resourceController(resource);
    let routes = new Map<string, { method: string; path: string }>();
    for (let scope of resource.scopes) {
      for (let route of scope.routes) {
        if (route.on === 'server') {
          routes.set(`${route.method} ${route.path}`, route);
        }
      }
    }
    let unmapped = `${resourcePath(resource)}/unmapped`;
    routes.set(`GET ${unmapped}`, { method: 'GET', path: unmapped });
    for (let { method, path } of routes.values()) {
      router.register(
        path,
        [method],
        [
          checksItself(
            'OAuth access token',
            onIssuerHost((ctxt) =>
              Promise.resolve(
                controller(ctxt, async () => {
                  ctxt.status = 200;
                  ctxt.body = {
                    caller: ctxt.state.oauthCaller,
                    authorization: ctxt.get('Authorization') || null,
                    rawAuthorization: ctxt.req.rawHeaders.filter(
                      (_value, i, raw) =>
                        i % 2 === 1 &&
                        raw[i - 1].toLowerCase() === 'authorization',
                    ),
                  };
                }),
              ),
            ),
          ),
        ],
      );
    }
  }
  // Only where open registration is on: elsewhere the path goes on to the
  // realm server's own routing, as an unknown route.
  if (handleRegistration) {
    router.post(
      OAUTH_REGISTRATION_PATH,
      checksItself(
        'open client registration',
        onIssuerHost((ctxt) => handleRegistration(ctxt, () => serve(ctxt))),
      ),
    );
  }
  router.get(
    OAUTH_AUTHORIZATION_PATH,
    checksItself(
      'OAuth authorization request',
      onIssuerHost((ctxt) => handleAuthorization(ctxt, () => serve(ctxt))),
    ),
  );
  // The token and revocation endpoints answer their own CORS, by the client
  // a request names (`clientBasedCORS`), and their preflights; the realm
  // server's CORS leaves the routes to them.
  router.post(
    OAUTH_TOKEN_PATH,
    checksItself(
      'OAuth client',
      onIssuerHost((ctxt) => handleToken(ctxt, () => serve(ctxt))),
    ),
  );
  router.options(
    OAUTH_TOKEN_PATH,
    checksItself('no credential', onIssuerHost(serve)),
  );
  router.post(
    OAUTH_REVOCATION_PATH,
    checksItself(
      'OAuth client',
      onIssuerHost((ctxt) => handleRevocation(ctxt, () => serve(ctxt))),
    ),
  );
  router.options(
    OAUTH_REVOCATION_PATH,
    checksItself('no credential', onIssuerHost(serve)),
  );
  // Device sign-in (`device.ts`): an app asks for a device code here, and the
  // secure origin's `device` page looks a user code up and decides it. The
  // library's own page for entering a code (`/_oauth-provider/device`) is
  // never registered.
  router.post(
    OAUTH_DEVICE_AUTHORIZATION_PATH,
    checksItself(
      'OAuth client',
      onIssuerHost((ctxt) =>
        handleDeviceAuthorization(ctxt, () => serve(ctxt)),
      ),
    ),
  );
  router.post(
    OAUTH_DEVICE_LOOKUP_PATH,
    checksItself(
      'secure window session',
      onIssuerHost(boxelOnly(handleDeviceLookup)),
    ),
  );
  router.post(
    OAUTH_DEVICE_DECISION_PATH,
    checksItself(
      'secure window session',
      onIssuerHost(boxelOnly(handleDeviceDecision)),
    ),
  );
  router.get(
    `${OAUTH_INTERACTION_PATH}/:uid`,
    checksItself('no credential', onIssuerHost(boxelOnly(handleInteraction))),
  );
  router.get(
    `${OAUTH_INTERACTION_PATH}/:uid/finish`,
    checksItself(
      'OAuth interaction cookie and consent ticket',
      onIssuerHost(boxelOnly(handleFinish)),
    ),
  );
  router.get(
    `${OAUTH_AUTHORIZATION_PATH}/:uid`,
    checksItself(
      'OAuth interaction cookie',
      onIssuerHost((ctxt) => handleResume(ctxt, () => serve(ctxt))),
    ),
  );
  router.get(
    `${OAUTH_ERROR_PATH}/:ref`,
    checksItself(
      'secure origin page',
      onIssuerHost(boxelOnly(handleErrorDetails)),
    ),
  );
  router.get(
    `${OAUTH_ERROR_PATH}/:ref/return`,
    checksItself('no credential', onIssuerHost(boxelOnly(handleErrorReturn))),
  );
  router.get(
    `${OAUTH_CONSENT_PATH}/:uid`,
    checksItself(
      'secure window session',
      onIssuerHost(boxelOnly(handleConsentDetails)),
    ),
  );
  router.post(
    `${OAUTH_CONSENT_PATH}/:uid`,
    checksItself(
      'secure window session',
      onIssuerHost(boxelOnly(handleConsentDecision)),
    ),
  );
  router.get(
    OAUTH_CONNECTIONS_PATH,
    checksItself(
      'secure window session',
      onIssuerHost(boxelOnly(handleConnectionsList)),
    ),
  );
  router.delete(
    `${OAUTH_CONNECTIONS_PATH}/:grantId`,
    checksItself(
      'secure window session',
      onIssuerHost(boxelOnly(handleConnectionsDisconnect)),
    ),
  );
}

// The realm server's CORS, except on the routes where the library answers
// CORS itself, by the client a request names: the token and revocation
// endpoints' `POST` and their preflights, on the issuer's host. The library leaves CORS alone on
// a response that already has it, so the realm server's would let any origin
// call those routes. Every other request keeps the realm server's CORS,
// including one to the same path when the provider is off (`issuer`
// undefined), on another host, or with another method, since the provider
// doesn't serve it and it goes on to the realm server's own routing.
export function leaveCORSToOAuthProvider(
  cors: Koa.Middleware,
  issuer: string | undefined,
): Koa.Middleware {
  let issuerHost = issuer ? new URL(issuer).host : undefined;
  return (ctxt, next) =>
    issuerHost &&
    (ctxt.method === 'POST' || ctxt.method === 'OPTIONS') &&
    isClientCORSPath(ctxt.path) &&
    fullRequestURL(ctxt).host === issuerHost
      ? next()
      : cors(ctxt, next);
}

// Whether a path reaches the token or revocation route. Both the realm
// server's router and the library's match a path in any case and with or
// without a trailing slash, so this does too.
const CLIENT_CORS_PATHS = new Set(
  [OAUTH_TOKEN_PATH, OAUTH_REVOCATION_PATH].map((path) => path.toLowerCase()),
);

function isClientCORSPath(pathname: string): boolean {
  let path = pathname.toLowerCase();
  if (path.length > 1 && path.endsWith('/')) {
    path = path.slice(0, -1);
  }
  return CLIENT_CORS_PATHS.has(path);
}

// The library runs in proxy mode (`provider.ts`), so it reads the request's
// scheme and host from forwarding headers. Before it sees a request, the
// scheme is set to the issuer's, whatever the caller or a load balancer sent,
// so its cookies are `Secure` exactly when the issuer is HTTPS. The forwarded
// host is removed, so the library reads the host from `Host`, which has
// already been checked against the issuer's.
export function asTheIssuerServes(req: IncomingMessage, issuerURL: URL) {
  req.headers['x-forwarded-proto'] = issuerURL.protocol.slice(0, -1);
  delete req.headers['x-forwarded-host'];
}
