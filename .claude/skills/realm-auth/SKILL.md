---
name: realm-auth
description: Architecture of realm and realm-server authentication — the token families (matrix access token, realm-server session, per-realm session, delegated, prerender, and the OAuth access token outside apps call with), what each verification path actually enforces, the lifetimes and who else reasons about them, and the operator runbook for revoking a user's sessions (deactivate the matrix device FIRST, then revoke, or the client just re-mints). Use when touching any auth path — minting or verifying a JWT, changing a token lifetime or claim, adding an endpoint behind jwtMiddleware / identifyFederatedCaller, editing the permission-match or revocation checks — and when responding to a suspected leaked or misissued session. Triggers on `createJWT`, `verifyJWT`, `retrieveTokenClaim`, `isSessionRevoked`, `SESSION_TOKEN_TTL`, `_server-session`, `_realm-auth`, `_delegate-session`, "revoke sessions", "token expired", "PermissionMismatch", or a 401 whose cause isn't obvious.
---

# Realm auth — token families and their invariants

**The governing fact: every boxel token except the matrix access token and the
OAuth access token is a stateless bearer JWT.** Verification is a signature
check, an expiry check, and a small number of claim comparisons against live
database state. No table holds these JWTs, so none can be looked up, listed, or
counted — only signed and later re-derived. Every design consequence below
follows from that. (A secure window session's JWT names a row of
`secure_sessions`, which its verification checks, but the token itself is
still signed, not stored.)

The OAuth access token that outside apps call with is the exception: an
opaque value, stored by its hash in `oauth_provider_tokens` and looked up there
on every call, so it can be listed and deleted. The paragraph on it below, and
the `oauth-provider` skill, cover it.

Matrix is the root authority. Minting any boxel token requires proving control
of a matrix account (an openid token exchange), and Synapse is the only party
that can genuinely revoke — its access tokens are real server-side sessions.
Boxel tokens are derived credentials with their own, weaker retirement story.

## The token families

| Token                | Minted by                                              | Claims                                                                                                                                                                    | Lifetime                                                                   |
| -------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| matrix access token  | Synapse                                                | n/a                                                                                                                                                                       | no expiry by default                                                       |
| realm-server session | `POST /_server-session`                                | `{user, sessionRoom}`                                                                                                                                                     | `SESSION_TOKEN_TTL` (24h), or `EXTENDED_SESSION_TOKEN_TTL` (7d) on request |
| per-realm session    | `POST /_realm-auth`, and the realm's own session route | `{user, realm, permissions, sessionRoom, realmServerURL}`, plus `policy: true` when the realm names a policy (on `/_realm-auth` only for a session without read or write) | `SESSION_TOKEN_TTL`                                                        |
| delegated            | `POST /_delegate-session`                              | same, plus `delegated: true`, `permissions: ['read']`                                                                                                                     | `DELEGATED_TOKEN_TTL` (30m)                                                |
| prerender service    | `buildCreatePrerenderAuth` (in-process)                | per-realm session shape (a person's own render)                                                                                                                           | `1d`                                                                       |
| command session      | `buildCreatePrerenderAuth` with `commandSession`       | per-realm session shape, plus `commandSession: {realms}`                                                                                                                  | `1d`                                                                       |
| render session       | `buildCreatePrerenderAuth` with `realmAuthority`       | per-realm session shape, plus `realmAuthority: true`, `renderSession: {scope}` (see below)                                                                                | the longest no-progress window plus 5m; a job renews it as it runs         |
| publish-realm        | `handle-publish-realm` (in-process)                    | per-realm session shape                                                                                                                                                   | `1h`                                                                       |
| diagnostic           | `POST /_diagnostic-render-token` (operator token)      | prerender shape, plus `diagnostic: {id, note, card, scope, realm}`, `permissions: ['read']`                                                                               | `DIAGNOSTIC_SESSION_LIFETIME_SEC` (15m)                                    |
| run token            | `mintRunToken` (in-process, one per run attempt)       | `{user, realm, run: {id, attempt, readRealms, writesCap}}`, `permissions: []`                                                                                             | the run's time limit                                                       |
| tab token            | `buildCreateOAuthTabAuth` (in-process, one per realm)  | per-realm session shape, plus `oauthTab: {grant, resource, scopes, purpose}`                                                                                              | one prerender request's time limit plus a minute                           |
| OAuth access token   | `POST /_oauth-provider/token` (Boxel's OAuth provider) | none: an opaque value, looked up by its hash                                                                                                                              | 10m on a renewing grant, 60m otherwise, never past the grant               |

A **diagnostic session** is what an operator renders a live card under to see
it as the indexer does (`boxel realm-server render-token`; the
`indexing-diagnostics` skill has the recipe). The endpoint takes an operator
token for `diagnostic-render`, signed with the seed on the operator's machine,
and mints one session per realm the card's render reads — the owner's read set,
or the card's realm alone with `realmOnly` — each reading as the realm owner
with `realmAuthority`. `diagnostic.scope` is `realm` (the card's realm,
`diagnostic.realm`, alone) or `owner-read-set` (any realm the owner may read
when the session is used). The claim names the scope rather than listing the
realms, so a session's size does not grow with the owner's read set; a list
there would push a large read set past the request-header limit.
`diagnostic.id` is shared by a mint's sessions. The mint and every use log on the
`diagnostic-render` channel with the id and the operator note
(`packages/runtime-common/diagnostic-session.ts` is the leaf module both sides
share).

A prerender session carries `realmAuthority: true` when what it renders is kept
and served to others — indexing, the HTML render, a module's definition render,
skill validation — and not when the result goes back only to whoever asked (a
command, a capture). Such a session is a **render session** (ADR 051;
`packages/runtime-common/render-session.ts`). Realms and routes refuse the
older realm-authority session (an ordinary session for the user, under the
bare seed, that also carries `realmAuthority`) as an invalid token (401): no
render mints one, and nothing but a render session or a diagnostic session
carries `realmAuthority` (below). A render session: the tab runs code anyone
who may write the realm put there, an OAuth app with `boxel:write` among them,
so it only reads. It is signed under `renderSessionSecret(seed)`; a realm
judges its read as the named user's (the realm's own Matrix account reads the
realm its session names, and is judged by its permissions elsewhere), refuses
it for anything more before any assume-user indirection and without
the permission match, and never reads its `permissions` claim, which is only
what the host reads to decide what it shows. `identifyFederatedCaller` accepts
it as its user; every other realm-server route refuses it on its signature, so
it can't be exchanged at `/_realm-auth`. `renderSession.scope` is
`owner-read-set` (any realm the user may read when it is used). It lasts the
longest a job may go without progress, plus five minutes
(`renderSessionLifetimeSeconds` in `prerender/auth.ts`). A job runs for as long
as it makes progress, so it renews its sessions as it visits files
(`renewedRenderSessions`). The tab that holds it never moves to another affinity
(ADR 051 §1.2). `retrieveTokenClaim` refuses a token whose claimed family
(render or diagnostic) isn't the one its key belongs to. Only a render session
and a diagnostic session carry `realmAuthority`: any other session carrying it
is refused as an invalid token, by a realm (`#verifySession`) and by every
realm-server route (`retrieveTokenClaim`), through
`carriesRealmAuthorityOutOfPlace`. That is 401, except on a realm anyone may
read, which answers as if no token were sent, as it does for any token that
fails verification. The
search routes read a request as a realm-authority principal only when its
session carries that claim. `x-boxel-during-prerender`, which a render tab
marks every request with whatever session it holds, never makes one: it changes
how a search is served (cache-only definitions, no included closure, and a
named query's unshareable formats served whole), never who is asking. An
OAuth caller's search is never served a named query's unshareable formats
whole, whatever it carries (ADR 021 §1.6). Such a principal's searches
find what the realm ACL grants it and nothing more — no policy scopes them, and
`policyQueryScope` throws `RealmAuthorityPolicyScopeError` if handed one. The
claim is read on the search paths only: a single-card read is judged by the
gate on its `user` like any other caller's. Both verification paths expose it —
`RequestContext.realmAuthority` on a realm, the `principal` of the `realms`
clearance (`clearRealms`) on the federated endpoints.

The two lifetimes a browser holds live in `packages/runtime-common/session-token.ts`
— a **leaf module with no imports**, so the CLI can read them without pulling the
runtime-common barrel. Keep it that way: the barrel drags in base-realm type
references that other packages can't resolve.

A **command session** is what the tab of a command a user runs holds, one per
realm `prepareRunCommand` gives the command (ADR 026 §1.2;
`packages/runtime-common/command-session.ts`). `commandSession.realms` names
every realm the command was given. A realm admits one only when its `realm`
claim names that realm (`Realm.#commandSessionIsForThisRealm`), and then
judges it as an ordinary session: revocation, the exact permission match.
`identifyFederatedCaller` accepts it as its user (`retrieveCommandSessionClaim`)
for the realms it names, and Clear reads any other realm only as a caller who isn't
signed in would (`commandRealms` in `authorize-realms.ts`): one anyone may
read, never through the user's own rows or a policy. Every other realm-server
route refuses it on its signature, so a command's tab can't exchange a session
at `/_realm-auth` or act as its user elsewhere.

A **tab token** is what the prerender tab of a command, capture or module check
an OAuth app starts holds in place of the user's sessions (ADR 021 §1.5;
`packages/runtime-common/oauth-tab-token.ts` and
`packages/realm-server/lib/oauth-tab-token.ts`). `/_run-command` mints one
for the command's realm and for each realm its caller names in `realms`, the
same realms an ordinary command's sessions cover (`prepareRunCommand`); the
worker's capture task, and the module check (`prerenderModule`) for an `/mcp`
caller, mint one per realm the user's sessions would have covered
(`fetchRenderPermissions`). Each names the user, the OAuth grant and the OAuth resource the grant
was checked against (the Boxel API, or `/mcp` for a connector's), never the
access token. A token naming no resource is the Boxel API's. Its
`permissions` claim is only what the host reads; a realm reads the user's
permissions fresh. A realm (`Realm.#admitOAuthToken`) and
`identifyFederatedCaller` verify it under `oauthTabTokenSecret(seed)`, check
its grant with `resolveOAuthGrant` (the access-token lookup's grant checks, by
grant id, against the resource the token names), and judge the call as the
same `oauthCaller` an access token gives, on that resource's route map and
ceiling (`RealmOAuthResource.tabResources` in a realm, `BoxelApi.tabResources`
on the realm server): route map, scope ceiling (held to `read` for a
capture's or a module check's: only `run-command` may write), §1.6 guard. `/mcp`'s scopes map what a tab reads (realm reads and
the federated reads), which only its tab tokens reach. One a realm can't admit
(another server's, another realm's, expired, naming a resource the realm has
no map for, or whose grant is gone or doesn't hold that resource) is judged
there as a session that doesn't verify: answered as nobody
on a realm anyone may read, refused elsewhere. A tab reads the base realm on
another server that way. `jwtMiddleware` admits a command's tab token on the
routes that spend AI credits (`admitsCommandTabTokens`: `/_request-forward` and
`/_openrouter/chat/completions`), the same way, where the grant must hold
`boxel:spend-credit`; a capture's or a module check's is refused there. Every other realm-server
route refuses it on its signature, so a tab can't reach `_realm-auth`,
`_server-session` or a key route. Like an access token, it is
never asked about `isSessionRevoked`: disconnecting the app or revoking the
user's OAuth grants ends it on its next call. Its tab holds it in memory only,
on an affinity of its own (`<key>#oauth:...`), and the page pool never moves
any tab to another affinity, or gives it another's (ADR 051 §1.2).
The tab answers its auth service worker's ask for a token with one for that
request only (`forThisRequestOnly`), which the worker uses and doesn't keep, so
a private realm's images draw; a run's tab gives the worker nothing.

A **run token** is what an automation run's calls carry (ADR 026;
`packages/runtime-common/run-token.ts` and `packages/realm-server/lib/run-token.ts`).
It names the run and the attempt it was minted for, acts as the run's identity
(`user`), and admits read and write in its own realm (`realm`) and read in
`run.readRealms`. It carries no permissions: every call's are its identity's,
read fresh. A realm routes any request carrying one, from `handle` or
`maybeHandle`, to `Realm.handleAutomation`, which refuses the call unless the
run's row says the run is running and owned by the token's attempt
(`automationRunForCall`), and then checks it as the identity. `handleAutomation`
refuses a request without a run token, so nothing else reaches automation mode.
A realm-server route that serves run tokens verifies one with `verifyRunToken`
and checks the run's row itself. The `automations` skill has how to trace one.

**Every session token above is signed with `REALM_SECRET_SEED`** (the OAuth access token is no JWT, and nothing signs it) — both families,
minted and verified with the same seed — except the diagnostic session, which is
signed under `diagnosticSessionSecret(seed)`, the render session, signed under
`renderSessionSecret(seed)`, the command session, signed under
`commandSessionSecret(seed)`, the run token, signed under
`runTokenSecret(seed)`, and the tab token, signed under
`oauthTabTokenSecret(seed)`, each the seed with a family suffix.
Because of that, every verifier that doesn't ask for one of them by name
refuses it on its signature; a realm (`Realm.#verifySession`) and
`identifyFederatedCaller` pick the key from the token's own `diagnostic`,
`renderSession` or `commandSession` claim, and a token that claims one falsely fails verification. Don't confuse it with
`REALM_SERVER_SECRET_SEED`, a separate env var that signs the monitoring
auth token and no session token.

`REALM_SECRET_SEED` is consumed by realm-server, worker, **and** worker-manager,
so rotating it needs an atomic rollout across all three or prerender auth starts
failing mid-deploy. Rotation is the only way to invalidate every token at once,
and it is almost always disproportionate — see the runbook.

An **OAuth access token** is what an outside app (an MCP client, say) calls
Boxel with after a user approved it on the authorize page (ADR 021;
`packages/realm-server/lib/oauth-provider/`, and the `oauth-provider` skill
for operating it). It is opaque, not a JWT: `oauth_provider_tokens` holds its
SHA-256, the grant it came from, the one resource it is bound to and its
scopes. It is checked in one place, `resolveOAuthAccessToken`
(`lookup.ts`), which reads the token, its grant and the user on every request
and caches nothing, and only a resource's controller (`resource.ts`) calls
it: the token must come in the `Authorization` header, be for that resource,
and carry a scope that maps the route (`admitsRoute`, in
`runtime-common/oauth-route-admission.ts`, shared by every controller). A
token the lookup refuses, or one on a route no scope maps, is answered 401
`invalid_token` whatever the reason; a scope the grant lacks, 403
`insufficient_scope`; a token sent in the query string or a form body, 400; a
form body too large to read, 413. The caller it yields never carries
`secureSession` and is never turned into session claims. Behind `/mcp`'s
controller is the MCP server, whose tool calls run realm procedures as the
OAuth caller, decided by Clear and, where the ACL declines them, by the
realm's policy; the `mcp-diagnosis` skill traces one from its `boxel:mcp`
line.

The **Boxel API** is the resource boxel-cli calls realm and realm-server routes
with. Its identifier is the issuer itself, and only pre-registered clients get
its tokens. Its controllers are the three session checks: `jwtMiddleware`,
`identifyFederatedCaller` and a realm's request authentication
(`Realm.#admitOAuthToken`, with the lookup and the realm-route part of the map
handed to the realm as its `oauth` option). Each tells an OAuth token from a
session JWT by its shape (`isOAuthAccessTokenShaped`: anything that isn't three
dot-separated segments), looks it up once, checks the route its router
selected, removes the `Authorization` header, and carries the caller on
(`ctxt.state.oauthCaller`, read through `requestUser(ctxt)`, or
`RequestContext.oauthCaller`). The caller is then judged as its user, with the
user's effective permissions read fresh, never `isSessionRevoked`, and never
the exact permission match. Its scopes cap what a realm requires of it
(`boxel:read` reads, `boxel:write` reads and writes, nothing administers;
`boxel:spend-credit` admits nothing in a realm and reaches only the two routes
that spend AI credits). In a realm it may change what a policy admits as its
user may, and a write that opens shared keys to people who aren't signed in is
audited as the user's would be, except that `/mcp` can't confirm it (ADR 021
§1.6). The map in
`lib/oauth-provider/registry.ts` lists what each scope reaches; every other
route refuses the token, including every key, secure-session, token-minting
and permissions route. A route that checks a session token itself
(`/_download-realm`, which shares `retrieveUserSessionClaim`) never calls the
lookup and refuses it as an invalid JWT. A `boxel:write` caller can write card
and module code, which the indexer renders on read-only render sessions in a
tab that never changes hands (ADR 051). Its revocation is its grant's: see
"Revoking a user's sessions" below.

## What verification enforces

**Per-realm session** (`packages/runtime-common/realm.ts`, the request-auth
path). In order:

1. `verifyJWT` — signature and `exp`.
2. **Session revocation** — `isSessionRevoked(dbAdapter, token.user, token.iat)`.
   Deliberately placed on the token's _bearer_, before the delegated branch and
   before any `X-Boxel-Assume-User` indirection, so revoking a user also kills
   sessions delegated on their behalf.
3. **Delegated branch** (returns early): the token must name _this_ realm —
   without that check a token minted for realm A replays against realm B
   whenever the bound user can also read B, because delegated tokens are signed
   with the server-wide seed and skip the permission match. Read-only is
   enforced separately.
   A **diagnostic branch** sits beside it and also returns early: the session
   must cover this realm (`acceptedDiagnosticClaim`, which also bounds
   `exp - iat` to the family's lifetime), the request must need `read`
   only (anything else is an `AuthorizationError`, which no policy turns into
   an admission), and the owner it reads as must still have read. On the
   public path, a write presented with a token whose claim says it is a
   diagnostic session is refused before the token is verified and before any
   `X-Boxel-Assume-User` indirection, so it holds for an expired session too
   rather than falling through to an anonymous write; a read there takes the
   owner's identity only once the session passes the claim and revocation
   checks. A diagnostic session sets `RequestContext.diagnosticSession`, and
   `#captureReader` draws such a caller as no one, so a capture or a signed
   capture URL never carries the owner's identity past the session.
   A **render-session branch** follows the diagnostic one and also returns
   early: the request must need `read` only (an `AuthorizationError`
   otherwise, which no policy turns into an admission), and the user it reads
   as must still have read, unless it is the realm's own Matrix account;
   otherwise it is refused as that user's read would be
   (the `acl-insufficient` decline), so a declined search answers with no rows.
   The
   public path refuses a write presented with a render session the same way it
   refuses a diagnostic session's, and never takes one as a principal.
   `#captureReader` draws any realm-authority caller as no one, so a capture a
   render asks for never renders on its user's own sessions, and a capture URL
   it signs comes back unsigned.
4. **Exact permission match**: `JSON.stringify(token.permissions?.sort()) !==
JSON.stringify(userPermissions.sort())` → `PermissionMismatch`.
5. **Stale policy claim**: a session whose effective permissions give neither
   read nor write, carrying `policy: true`, is refused with
   `PermissionMismatch` once the realm names no policy. A session without the
   claim is never refused for lacking it; the host signs in again before it
   refuses a Realm Runner run on such a session's word.

`userPermissions` on that last line is the **effective** set, never the raw
per-username row: `effectiveRealmPermissions` unions the realm's `users` grant,
its `*` grant, and the user's own row. The `users` grant counts only for a user
of the paired homeserver, named by `matrixServerName` (ADR 004 §1.4), who holds
a Boxel account: a row in the realm server's `users` table, written on their
first sign-in and when their sessions are revoked. It is the single derivation —
`RealmPermissionChecker.for` and `fetchEffectiveRealmPermissions` both call it,
each reading the `users` table through `accountCheck`, so it needs only the
database and the configured server name and never asks the homeserver (whose
profile endpoint ADR 011 §1.6 closes to users who share no room with the
subject). **Every mint site must produce that same union.** Minting the bare row
is the standing bug in this area: on a realm with a shared grant it yields a
token that can never match, and the failure is a flat `PermissionMismatch` 401
with nothing pointing at the minter. `fetchUserPermissions` is _not_ a
substitute — its wildcard arm drops the `*` grant for any realm the user has a
row in, and it ignores `users` rows entirely — so a minter that lists realms
with it takes their claims from `fetchEffectivePermissionsByRealm`, as
`mintRealmSessions` does.

**Direct writers** are the opposite question: not "may this request write?" but
"is this person a writer of the realm in their own name?", asked before a realm
takes something on that a person answers for (sharing a key into it, scheduling
an automation they pay for). `isDirectWriter` / `fetchDirectWriters` in
`db-queries/realm-permission-queries.ts` answer it from the user's own row
alone. Wildcard rows (`*`, `users`) are excluded because they grant write to
everyone they match without naming anyone, so no one is accountable through
them. A bot account (`isBotAccount`, which matches the realm-user and
service-writer naming conventions) acts for the platform rather than a person,
and a policy grant admits a write without making its caller a writer of the
realm, so neither counts either. Never answer this question with the effective
set.

**Realm-server session**: `retrieveTokenClaim` (signature + `exp`) plus the same
revocation check, at each of `jwtMiddleware`, `identifyFederatedCaller`, and
`handle-download-realm`. There is **no** permission claim on this token, so the
permission-match invariant does not apply to it at all. A delegated session
verifies here too, since it is signed with the same seed, so each verifier also
decides what it may do. `jwtMiddleware` and `handle-download-realm` act as the
user in full and refuse it outright (401 `TokenInvalid`) through
`retrieveUserSessionClaim`. The realm server's Clear (`clearRealms`) holds it
to the one realm it is bound to. A diagnostic session verifies only at `identifyFederatedCaller`
(`retrieveDiagnosticSessionClaim`), and the realm server's Clear holds it to
what its scope allows: a `realm`-scoped session to a request naming its realm
alone (`clearRealms` refuses any other 401 `TokenInvalid`), an
`owner-read-set` session as the owner, whose unreadable realms are judged as
for any of the owner's sessions. Each use whose scope covers the realms named
is logged on the diagnostic channel with its mint, whether or not Clear then
admits it. Every `jwtMiddleware` route refuses it. A render session verifies only there too
(`retrieveRenderSessionClaim`), as the user it names.

Permissions and revocation state are both read **fresh from Postgres on every
request** — no memoization — because a change made against one replica has to
take effect on the others immediately.

### The permission match is not a revocation mechanism

A tempting incident response is to flip a user's permissions to invalidate their
outstanding tokens. It works only _while_ the live set differs from what the
token carries. Restore the user's access and the old token validates again, and
the vocabulary is only `read | write | realm-owner` — there is no inert flag to
toggle. Any set that blocks the stale token equally blocks the legitimate owner.
Use revocation instead.

## Revoking a user's sessions

`users.sessions_revoked_at` holds an epoch second. Any token whose `iat`
predates it is rejected, which covers **every** family uniformly — including
prerender and delegated — because the check reads `iat` and knows nothing about
lifetime or shape. A token with no `iat` is treated as revoked.

Operator action: `POST /_grafana-revoke-user-sessions?user=<matrix id>`, or the
"Revoke sessions" button on the Users dashboard.

**The order matters, and getting it wrong accomplishes nothing:**

1. **Deactivate the user's matrix device in Synapse.** This removes the ability
   to mint.
2. **Then revoke.** This retires what was already minted.

Revoke first and a client holding a live matrix session simply re-authenticates
and carries on. That is intended — matrix is the authority on whether the person
is still allowed in, and it is what lets a legitimate second device recover
silently instead of being logged out. Against a bearer who copied a JWT and has
**no** matrix session, revocation alone is a permanent cutoff, because minting
requires the openid exchange.

Revocation is per-user and immediate; it is not a sign-out and does not touch
the matrix session.

The operator's revocation also ends the user's OAuth connections (ADR 021
§1.9): `revokeUserOAuthGrants` (`lib/oauth-provider/grants.ts`) records
`users.oauth_grants_revoked_at` and ends every OAuth grant of the user created
until then, with reason `sessions-revoked`. Unlike a session, an OAuth grant
doesn't come back by itself: the app's next refresh fails, and the user must
consent again. Grants keep their own cutoff, not `sessions_revoked_at`,
because the password change's later revocation for OpenID tokens moves that
one and must leave grants alone (see the `secure-session` skill).

## Lifetimes have distant readers

Changing a TTL is not a local edit. Anything that reasons about how much life a
token has left must stay well inside the window:

- The CLI's `SERVER_TOKEN_EXPIRY_SAFETY_MARGIN_SEC` in `profile-manager.ts`. A
  margin **at or above** the TTL makes every freshly minted token look
  already-expired, so the CLI re-mints on every call — and where the matrix
  re-auth path can't run (no TTY, i.e. CI and scripted use) the command fails
  outright rather than using the valid token it holds. This shipped once when the
  server TTL moved to 24h against a 1-day margin.
- Consumers handed the **bare** token via `BoxelCLIClient.getServerToken()`,
  which use it outside any wrapper that could notice a 401. They cannot recover
  from expiry at all, which is why `_server-session` accepts
  `lifetime: "extended"` for a 7-day token. Any authenticated caller can ask, so
  the 24h default is a convention rather than an enforced ceiling; what bounds it
  is that minting still needs a live matrix session and revocation still applies.

When writing a test that asserts near-expiry behavior, **backdate the mint**. A
token inspected in the same second it was signed has exactly the full TTL
remaining, and the comparison is a strict `<`, so the obvious version of the
test passes even against a broken margin.

## Expiry recovery, and where it's thin

Three layers, in decreasing proactivity:

- `getOrRefreshServerToken` re-mints when near **or past** expiry (`exp - now`
  goes negative, which is trivially under any margin) — there is no distinct
  expired case.
- `authedRealmServerFetch` retries once on a 401 after refreshing, covering the
  race where a token lapses between the check and the request landing.
- `authedRealmFetch` (per-realm) has **no** proactive check; it recovers
  reactively on a 401 by clearing _all_ cached realm tokens plus the server token
  and re-fetching. Correct but blunt, and the thinnest of the three.

Re-minting needs a realm-server session, not the realm token, and the CLI
keeps no Matrix token. A password profile signs in to Matrix with
`BOXEL_PASSWORD` (or `MATRIX_PASSWORD`) and signs out straight after
(`ProfileManager.withMatrixAuth`). A profile signed in with OAuth never signs
in to Matrix: its own calls send its access token and need no realm-server
session at all, and where one is needed (`capture --url-only`,
`realm list --hidden`, `getServerToken()`) it asks
`POST /_oauth-sign-in-token` with `{"for": "session"}`, which needs
`boxel:sign-in-as-you`, and the realm server mints it at the 24h default,
never `extended`, since disconnecting the app doesn't end it (ADR 021 §1.6).

## Client-side token storage

Three separate keys persist a browser session, not one:

- `auth` — the matrix `LoginResponse`, including the access token.
- `boxel-session` — a `{realmURL: jwt}` map of per-realm tokens.
- `boxel-realm-server-session` — the single realm-server token.

The host's `logout()` clears all three and calls `client.logout(true)`, which
genuinely revokes the matrix token server-side. It does **not** revoke the realm
JWTs — logout discards the browser's copies, nothing more. A service worker
injects the per-realm token into cross-origin realm requests, and
`RealmService.reauthenticate()` (single-flighted per realm) re-mints on auth
failure, gated on `matrixService.isLoggedIn`.

That gate is the load-bearing security property of the whole recovery story: a
holder of only a copied realm JWT has no matrix session and therefore cannot
re-mint, while a legitimate device recovers without the user noticing.

## When changing any of this

- Add a new endpoint behind `jwtMiddleware` or `identifyFederatedCaller` and the
  revocation check comes with it. It refuses OAuth tokens until a Boxel API
  scope maps its name (its procedure's descriptor's, or the one `nameRoute`
  gives it) in `lib/oauth-provider/registry.ts`; a handler a scope maps
  reads its user through `requestUser(ctxt)`, since an OAuth caller has no
  `ctxt.state.token`. Never map a key, secure-session, token-minting or
  permissions route (ADR 021 §1.6). A handler that verifies its own token and
  acts as the user must call `retrieveUserSessionClaim`, which checks
  revocation and refuses a delegated session — `handle-download-realm` is the
  precedent. Calling `retrieveTokenClaim` alone accepts a delegated session as
  the user in full.
- Match the sync/async shape of any interface you implement exactly. A sync
  method declared async returns a coroutine, and storing its repr as an
  identifier (which embeds a reused heap address) can cross-link one user's
  external identity into another's account. Mocked unit tests cannot catch an
  interface-shape mismatch — assert the shape, or drive the real handler.
- Reads of the `users` row treat a missing row as _not_ revoked. That is safe
  only because `revokeUserSessions` upserts; preserve that pairing.
