// The resources the OAuth provider issues tokens for. Each is an API named by
// one URL, the audience of its tokens. The list is code, so adding a resource
// is a reviewed change: every resource also needs a controller that checks
// its tokens. Each scope maps the routes it admits, and a controller refuses
// an OAuth token on any route its scopes don't map (ADR 021 §1.3). Tests add
// a resource of their own through the realm server's test-only option;
// nothing in production can.

import { SupportedMimeType } from '@cardstack/runtime-common/supported-mime-type';
import type { OAuthProviderMode } from './config.ts';
import { MCP_RESOURCE_PATH } from '../request-telemetry.ts';
import type {
  OAuthRoute,
  OAuthRouteMethod,
  OAuthScope,
} from '@cardstack/runtime-common/oauth-route-admission';

// The route map's types and its check live in runtime-common, where a realm
// can reach them too (ADR 021 §1.3).
export type {
  OAuthRoute,
  OAuthRouteMethod,
  OAuthScope,
} from '@cardstack/runtime-common/oauth-route-admission';

export type OAuthClientKinds =
  // Any client: one identified by a client ID metadata document, or one that
  // registers itself.
  | 'open'
  // Only the clients Boxel registers in code.
  | 'pre-registered';

// A resource as declared, before the server's URL is known.
export interface OAuthResourceDefinition {
  // Appended to the issuer to make the resource's identifier. Empty for a
  // resource identified by the issuer itself.
  path: string;
  name: string;
  description: string;
  // One sentence consent shows, saying what a grant reaches.
  coverage: string;
  scopes: readonly OAuthScope[];
  clients: OAuthClientKinds;
}

export interface OAuthResource extends Omit<OAuthResourceDefinition, 'path'> {
  // The resource's URL: the `resource` a client asks for, and the audience
  // of its tokens. Clients compare it as a string, so it never ends in a
  // slash.
  id: string;
  // Set on a resource a test added, which the realm server serves a
  // test-only route for (`serve.ts`). Never set outside tests.
  testOnly?: true;
}

export { MCP_RESOURCE_PATH };

// The Boxel API: the realm and realm-server routes Boxel's own apps call,
// starting with boxel-cli. Its controllers are `jwtMiddleware`, the
// federated routes' Identify (`identifyFederatedCaller`) and
// `Realm.#admitOAuthToken` (ADR 021 §1.5).
//
// A scope maps only what boxel-cli calls and a realm's reads; every
// other route refuses its tokens, so a route added later refuses them until
// it is mapped here (§1.3). None of key management, a secure-session route,
// a route that mints a token or a signed URL, or a realm's permissions is
// mapped, nor may ever be (§1.6), but for `/_oauth-sign-in-token`, behind its
// own scope (below): the realm's `_session`, `_permissions` and
// `_sign-capture-urls`, and the realm server's `_server-session`,
// `_realm-auth`, `_delegate-session`, key, secure-session, secure-window and
// `_oauth` routes. `/_run-command` and `/_capture` run code the caller
// chooses in a prerender tab, so for an OAuth caller that tab holds tab tokens
// its grant bounds, never the user's sessions (§1.5,
// `runtime-common/oauth-tab-token.ts`). A capture's served URL stays
// unmapped: the GET `_capture/` route answers from no router route, and its
// answer to an OAuth caller carries the capture's bytes instead.
// `oauth-provider-boxel-api-test.ts` checks the map against both routers.
const ROUTE_METHODS_READ: readonly OAuthRouteMethod[] = ['GET', 'QUERY'];

function realm(
  method: OAuthRouteMethod,
  path: string,
  mimeType: SupportedMimeType | '*',
): OAuthRoute {
  return { on: 'realm', method, path, mimeType };
}

function server(method: OAuthRouteMethod, path: string): OAuthRoute {
  return { on: 'server', method, path };
}

// What a prerender tab reads with a tab token (`oauth-tab-token.ts`): a
// realm's reads, and the federated reads a tab makes across realms. Every resource whose grants may start a tab's
// work maps them, so its tab tokens meet its own route map (ADR 021 §1.5).
const TAB_READ_ROUTES: readonly OAuthRoute[] = [
  // Realm reads.
  ...ROUTE_METHODS_READ.map((method) =>
    realm(method, '/_info', SupportedMimeType.RealmInfo),
  ),
  realm('GET', '/_readiness-check', SupportedMimeType.RealmInfo),
  realm('QUERY', '/_lint', SupportedMimeType.JSON),
  realm('GET', '/_mtimes', SupportedMimeType.Mtimes),
  ...ROUTE_METHODS_READ.map((method) =>
    realm(method, '/_search', SupportedMimeType.CardJson),
  ),
  realm('HEAD', '/_search', SupportedMimeType.CardJson),
  realm('GET', '/_types', SupportedMimeType.CardTypeSummary),
  realm('GET', '/_dependencies', SupportedMimeType.JSONAPI),
  realm('GET', '/_publishability', SupportedMimeType.JSONAPI),
  realm('GET', '/_indexing-errors', SupportedMimeType.JSONAPI),
  realm('GET', '/_card-dependencies', SupportedMimeType.CardDependencies),
  // A `POST` that only reads: the realm requires `read` of it.
  realm('POST', '/_capabilities', SupportedMimeType.JSON),
  realm('QUERY', '/_operations', SupportedMimeType.BoxelOperations),
  realm('QUERY', '/_operations', SupportedMimeType.JSONAPI),
  // The automation views: what an Automation card's view, its editor and the
  // realm config read while they render. Each only reads, and shows what it
  // serves only to a direct writer of the realm, telling any other caller the
  // realm lets read that they aren't one, so a token sees there no more than
  // its user does. A refusal would fail the card's render. The status's key
  // approvals (`keyApprovals=true`) come with it: they name each slot's share
  // and its state but no key, which is not key management (§1.6).
  ...[
    '/_automation-status',
    '/_automation-runs',
    '/_automations',
    '/_automations-reading',
    '/_automation-webhooks',
  ].map((path) => realm('GET', path, SupportedMimeType.JSON)),
  // A run as its read-only card, which the same views open. It answers a
  // direct writer of the realm alone, as the run list does.
  realm('GET', '/_automation-runs/[^/]+', SupportedMimeType.CardJson),
  ...[
    SupportedMimeType.CardJson,
    SupportedMimeType.CardHtml,
    SupportedMimeType.FileMetaHtml,
    SupportedMimeType.Markdown,
    SupportedMimeType.FileMeta,
    SupportedMimeType.CardSource,
  ].map((mimeType) => realm('GET', '/.*', mimeType)),
  realm('HEAD', '/.*', SupportedMimeType.CardJson),
  realm('HEAD', '/.*', SupportedMimeType.CardSource),
  realm('GET', '.*/', SupportedMimeType.DirectoryListing),
  // Realm discovery: a `HEAD` in every other bucket answers with the realm's
  // identity alone, and the health probe's `HEAD` is the same answer.
  ...Object.values(SupportedMimeType)
    .filter(
      (mimeType) =>
        mimeType !== SupportedMimeType.CardJson &&
        mimeType !== SupportedMimeType.CardSource,
    )
    .flatMap((mimeType) => [
      realm('HEAD', '/_readiness-check', mimeType),
      realm('HEAD', '/.*', mimeType),
    ]),
  // The file and module serve, for whatever no router route claimed.
  realm('GET', '*', '*'),
  realm('HEAD', '*', '*'),
  // The federated reads.
  ...[
    '/_federated-search',
    '/_federated-info',
    '/_federated-index-counts',
    '/_federated-types',
  ].flatMap((path) =>
    (['GET', 'QUERY', 'POST'] as const).map((method) => server(method, path)),
  ),
];

const BOXEL_API_READ_ROUTES: readonly OAuthRoute[] = [
  ...TAB_READ_ROUTES,
  // Realm-server reads.
  server('GET', '/_archived-realms'),
  server('GET', '/_publish-progress'),
  // The caller's own workspace list and display name.
  server('GET', '/_user-realms'),
  server('GET', '/_user-display-name'),
  // A realm's host URLs, which only its administrators may list, whether a
  // site name is free, and the caller's own site name claims. See the writes
  // below.
  server('GET', '/_host-urls'),
  server('GET', '/_host-urls/home-page-check'),
  server('GET', '/_host-urls/visitor-access'),
  server('GET', '/_boxel-claimed-domains'),
  server('GET', '/_check-boxel-domain-availability'),
  // A capture only reads: its tab tokens allow reading whatever the grant
  // allows. The endpoint's former names are what released clients post to.
  server('POST', '/_capture'),
  server('POST', '/_capture-card'),
  server('POST', '/_screenshot-card'),
];

const BOXEL_API_WRITE_ROUTES: readonly OAuthRoute[] = [
  ...BOXEL_API_READ_ROUTES,
  // Realm writes, `realm.json` and the realm's policy card included (§1.6).
  realm('POST', '/_atomic', SupportedMimeType.JSONAPI),
  realm('POST', '/_operations', SupportedMimeType.BoxelOperations),
  realm('POST', '/_operations', SupportedMimeType.JSONAPI),
  realm('POST', '(/|/.+/)', SupportedMimeType.CardJson),
  realm('PATCH', '/.+(?<!.json)', SupportedMimeType.CardJson),
  realm('DELETE', '/|/.+(?<!.json)', SupportedMimeType.CardJson),
  realm('POST', '/.*', SupportedMimeType.CardSource),
  realm('POST', '/.*', SupportedMimeType.OctetStream),
  realm('DELETE', '/.+', SupportedMimeType.CardSource),
  realm('POST', '/_cancel-indexing-job', SupportedMimeType.JSON),
  realm('POST', '/_reindex', SupportedMimeType.JSON),
  realm('POST', '/_full-reindex', SupportedMimeType.JSON),
  // Realm-server writes: what boxel-cli does with a user's workspaces.
  // Creating a workspace writes only its caller's own owner row, on a realm
  // that didn't exist, and publishing writes read for everyone only on the
  // published copy, never on the realm published from, so neither changes
  // who can reach an existing realm of the user's (§1.6). Creating and
  // deleting a workspace with one of these tokens also edit the caller's own
  // workspace list, which names realms and grants nothing, and so does
  // editing that list directly.
  server('POST', '/_create-realm'),
  server('PATCH', '/_user-realms'),
  server('DELETE', '/_delete-realm'),
  server('POST', '/_publish-realm'),
  server('POST', '/_unpublish-realm'),
  server('POST', '/_archive-realm'),
  server('POST', '/_unarchive-realm'),
  // Mounting a realm at a host URL, marking one canonical, unmounting it,
  // taking over the address of a site the realm published (which removes that
  // copy, as `/_unpublish-realm` does, and keeps its files in a new workspace
  // of the caller's alone, as `/_create-realm` makes one), and claiming or
  // releasing a site name to mount at. None changes who can reach an existing
  // realm or mints anything (§1.6), and ADR 033 §1.6 admits a mount only of a
  // realm whose home page is already public, and only by its administrator. A
  // claim only holds a site name for its user, and serves nothing until an
  // administrator mounts a realm there.
  server('POST', '/_host-urls'),
  server('POST', '/_host-urls/take-over-legacy-address'),
  server('PATCH', '/_host-urls/:id'),
  server('DELETE', '/_host-urls/:id'),
  server('POST', '/_boxel-claimed-domains'),
  server('DELETE', '/_boxel-claimed-domains/:claimedDomainId'),
  // A command runs as the user, held to the grant's scopes, with tab tokens
  // in its tab.
  server('POST', '/_run-command'),
];

// The routes that spend the user's AI credits: each forwards a call to an AI
// provider with a system key the caller never sees, and charges its cost to
// the caller's user. Spending money is its own scope, which no other scope
// implies, so a grant that may change workspaces can't also drain the user's
// balance unless the user agreed to that too (ADR 021 §1.6). The AI batches
// routes are left out: only an automation run's token reaches them.
const BOXEL_API_SPEND_CREDIT_ROUTES: readonly OAuthRoute[] = [
  server('POST', '/_request-forward'),
  server('POST', '/_openrouter/chat/completions'),
];

// The scope that lets a token spend the user's AI credits.
export const SPEND_CREDIT_SCOPE = 'boxel:spend-credit';

// The route that signs the app in as the grant's user: a single-use Matrix
// login token for a browser, or a realm-server session that lasts a day
// (`handleOAuthSignInToken`). Either does anything the user can do in Boxel,
// so this is the one route that mints for an OAuth token
// (ADR 021 §1.5, §1.6), behind a scope of its own that no other scope
// implies, on an entry that accepts only pre-registered clients.
const BOXEL_API_SIGN_IN_AS_YOU_ROUTES: readonly OAuthRoute[] = [
  server('POST', '/_oauth-sign-in-token'),
];

// The scope that lets a token sign in to Boxel as its user.
export const SIGN_IN_AS_YOU_SCOPE = 'boxel:sign-in-as-you';

// `/mcp` is one route for every tool, so each scope maps it, and each tool
// names the scope it needs where it is defined (ADR 021 §1.3). Each scope
// also maps what a tab reads, which only a tab token an `/mcp` grant bounds
// reaches: no controller but `/mcp`'s own looks up an `/mcp` access token, so
// one is refused on every other route (§1.5). A capture's tab tokens read
// only, so no write route is mapped.
const MCP_ROUTES: readonly OAuthRoute[] = [
  server('POST', MCP_RESOURCE_PATH),
  ...TAB_READ_ROUTES,
];

const MCP: OAuthResourceDefinition = {
  path: MCP_RESOURCE_PATH,
  name: 'Boxel workspaces',
  description:
    'Lets the app find, read and change cards and files in your workspaces.',
  coverage:
    'This covers every workspace you can open, including shared ones and ones you create later.',
  scopes: [
    {
      name: 'boxel:read',
      description: 'See the cards and files in your workspaces.',
      label: 'Read',
      caution: false,
      routes: MCP_ROUTES,
      realmPermission: 'read',
    },
    {
      name: 'boxel:write',
      // A tool that names this scope may do only what this sentence tells
      // the user, which leaves out archiving, publishing and deleting a
      // workspace. The actions cards offer are their operations, which a
      // call through `/mcp` runs within Boxel: one that would send a request
      // to an outside service (`callApi`) is refused.
      description:
        "Create, change and delete cards and files, upload files, create workspaces, and run actions cards offer. It can also change who can open a workspace, including letting in people who aren't signed in.",
      label: 'Change',
      caution: true,
      routes: MCP_ROUTES,
      realmPermission: 'write',
    },
  ],
  clients: 'open',
};

const BOXEL_API: OAuthResourceDefinition = {
  path: '',
  name: 'Boxel',
  description:
    'Lets the app work in your Boxel account as you do: read and change your workspaces and their files.',
  coverage:
    "This covers every workspace you can open, including shared ones and ones you create later. It never covers your API keys or your password, and adds or removes a workspace's members only if you let it sign in as you.",
  scopes: [
    {
      name: 'boxel:read',
      description:
        'See your display name, your workspaces, and the cards and files in them.',
      label: 'Read',
      caution: false,
      routes: BOXEL_API_READ_ROUTES,
      realmPermission: 'read',
    },
    {
      name: 'boxel:write',
      description:
        "Create and change cards and files, and create, publish, archive and delete workspaces you own or administer. It can also change who can open a workspace through its rules, including letting in people who aren't signed in.",
      label: 'Change',
      caution: true,
      routes: BOXEL_API_WRITE_ROUTES,
      realmPermission: 'write',
    },
    {
      name: SPEND_CREDIT_SCOPE,
      description:
        'Use your AI credits to call AI models through Boxel. What it spends is charged to your account.',
      label: 'Spend credits',
      caution: true,
      routes: BOXEL_API_SPEND_CREDIT_ROUTES,
      // No realm permission: on its own, it admits nothing in a realm.
    },
    {
      name: SIGN_IN_AS_YOU_SCOPE,
      description:
        "Sign in to Boxel as you, in a browser or in this app. While signed in this way it can do anything you can do in Boxel, beyond the permissions above. Disconnecting the app doesn't end that: anything it signed in stays signed in until you sign out there.",
      label: 'Sign in as you',
      caution: true,
      routes: BOXEL_API_SIGN_IN_AS_YOU_ROUTES,
      // No realm permission: on its own, it admits nothing in a realm.
    },
  ],
  clients: 'pre-registered',
};

// The Boxel API's entry. Its identifier is the issuer itself (`path: ''`),
// and only it is, since `buildRegistry` refuses a duplicate identifier.
export function boxelApiResource(
  registry: readonly OAuthResource[],
  issuer: string,
): OAuthResource {
  let id = oauthIssuer(issuer);
  let found = registry.find((entry) => !entry.testOnly && entry.id === id);
  if (!found) {
    throw new Error('the registry declares no Boxel API resource');
  }
  return found;
}

const RESOURCES: readonly OAuthResourceDefinition[] = [MCP, BOXEL_API];

// The issuer is the realm server's URL, which clients compare as a string
// with the one they derived it from, so it carries no trailing slash.
export function oauthIssuer(serverURL: URL | string): string {
  return String(serverURL).replace(/\/+$/, '');
}

// The registry is frozen, all the way down, since it must not change while
// the server runs (ADR 021 §1.3). In the `pre-registered` mode it holds only
// the resources that accept only pre-registered clients, so a resource that
// accepts open clients (`/mcp`) is absent: not listed, not served, and any
// request naming it refused as for a resource that doesn't exist.
export function buildRegistry(
  issuer: string,
  testOnlyResources: readonly OAuthResourceDefinition[] = [],
  { mode = 'all' }: { mode?: OAuthProviderMode } = {},
): readonly OAuthResource[] {
  let base = oauthIssuer(issuer);
  let registry = [
    ...RESOURCES.map((definition) => ({ definition, testOnly: false })),
    ...testOnlyResources.map((definition) => ({ definition, testOnly: true })),
  ]
    .filter(
      ({ definition }) =>
        mode === 'all' || definition.clients === 'pre-registered',
    )
    .map(
      ({
        definition: { path, scopes, ...resource },
        testOnly,
      }): OAuthResource =>
        Object.freeze({
          ...resource,
          ...(testOnly ? { testOnly: true as const } : {}),
          scopes: Object.freeze(
            scopes.map(({ routes, ...scope }) =>
              Object.freeze({
                ...scope,
                routes: Object.freeze(
                  routes.map((route) => Object.freeze({ ...route })),
                ),
              }),
            ),
          ),
          id: oauthIssuer(`${base}${path}`),
        }),
    );
  let seen = new Set<string>();
  for (let { id } of registry) {
    if (seen.has(id)) {
      throw new Error(`OAuth resource ${id} is declared twice`);
    }
    seen.add(id);
  }
  return Object.freeze(registry);
}

// Every scope any resource declares, each once, in declaration order.
export function registryScopes(registry: readonly OAuthResource[]): string[] {
  return [
    ...new Set(
      registry.flatMap(({ scopes }) => scopes.map(({ name }) => name)),
    ),
  ];
}
