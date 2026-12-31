---
status: proposed
date: 2026-11-06
scope:
  - packages/realm-server/realm-procedures/requester.ts
  - packages/realm-server/lib/oauth-provider/**
  - packages/realm-server/handlers/handle-oauth-provider-*.ts
  - packages/realm-server/handlers/handle-mcp.ts
  - packages/realm-server/handlers/handle-request-forward.ts
  - packages/realm-server/realm-procedures/procedures/request-forward.ts
  - packages/realm-server/handlers/handle-openrouter-passthrough.ts
  - packages/realm-server/middleware/index.ts
  - packages/realm-server/middleware/identify-federated-caller.ts
  - packages/realm-server/routes.ts
  - packages/realm-server/lib/request-telemetry.ts
  - packages/realm-server/tests/oauth-provider-*
  - packages/realm-server/lib/secure-session.ts
  - packages/realm-server/handlers/handle-secure-session.ts
  - packages/realm-server/handlers/handle-revoke-user-sessions.ts
  - packages/runtime-common/realm.ts
  - packages/runtime-common/oauth-tab-token.ts
  - packages/realm-server/lib/oauth-tab-token.ts
  - packages/realm-server/handlers/handle-run-command.ts
  - packages/realm-server/realm-procedures/procedures/run-command.ts
  - packages/realm-server/handlers/handle-capture.ts
  - packages/realm-server/realm-procedures/procedures/capture.ts
  - packages/realm-server/realm-procedures/procedures/prerender-module.ts
  - packages/realm-server/handlers/handle-search.ts
  - packages/realm-server/realm-procedures/procedures/search-entries.ts
  - packages/runtime-common/jobs/capture.ts
  - packages/runtime-common/tasks/capture.ts
  - packages/host/app/utils/realm-sessions.ts
  - packages/host/app/services/realm-server.ts
  - packages/host/app/utils/auth-service-worker-registration.ts
  - packages/host/public/auth-service-worker.js
  - packages/realm-server/prerender/affinity.ts
  - packages/realm-server/prerender/auth.ts
  - packages/realm-server/prerender/page-pool.ts
  - packages/realm-server/prerender/render-runner.ts
  - packages/postgres/migrations/*oauth-provider*
  - packages/secure-origin/src/shell/pages.js
  - packages/secure-origin/src/shell/authorize/**
  - packages/secure-origin/src/shell/connected-apps/**
  - packages/secure-origin/src/shell/device/**
  - packages/secure-origin/src/security/oauth-provider*
  - packages/secure-origin/src/security/oauth-error*
  - packages/secure-origin/src/security/confirmation-code.js
---

# 021. Run Boxel's OAuth provider in the realm server, with opaque tokens bound to one resource

Outside apps, such as AI assistants connecting to Boxel's MCP server and
Boxel's own CLI, act for a user through OAuth. Boxel is its own authorization
server. It runs in the realm server, and its pages run on the secure origin.
Its access tokens are opaque, each bound to one resource and looked up on
every request, so a disconnect or a revoked session applies from the next
call. A resource checks a token only through one shared lookup, and the realm
and realm-server routes come out of it with the same user a session token
gives. Consent needs a secure session, is shown on every flow, and finishes
only in the browser that started it. This ADR records those rules and the
designs they replaced. The provider is separate from `lib/oauth.ts`, where
Boxel is the client of other services' OAuth.

## 1. Decision

In this ADR, a _resource_ is an API protected by OAuth, named by one URL that
is the audience of its tokens. It may be one endpoint, such as `/mcp`, or many
routes, such as the Boxel API (the realm and realm-server routes its registry
entry maps, §1.3). An _OAuth grant_ is the stored result of one consent. A
resource's _controller_ is the code that reads its OAuth tokens. A _verified
caller_ is what a controller builds from a token.

### 1.1. The provider

The provider MUST be `oidc-provider`, running in the realm server. The issuer
MUST be the realm server's public URL, with no path and no trailing slash, and
the provider's endpoints and discovery documents MUST be realm-server routes,
since the secure origin serves only its pages (ADR 019 §1.1). Every URL the
provider publishes MUST be built from the issuer, never from the request, and
discovery MUST list only what the realm server serves. The provider's routes
MUST answer only on the issuer's host. Its pages (sign-in, consent, device-code
entry, connected apps and its error pages) MUST be pages of the secure
origin's app.

The provider MUST allow only the authorization code flow with S256 PKCE, and
the device authorization grant (§1.4). Each library feature MUST be set
explicitly in the configuration, including a feature whose default is the
setting wanted. The library's development login and consent pages
(`devInteractions`) MUST be off. The provider is an OAuth authorization
server, not an OpenID provider: it MUST NOT issue ID tokens or answer
`userinfo`. A client learns about the user only through the resources it was
granted.

### 1.2. Tokens and storage

An access token MUST be opaque, and MUST be bound to exactly one resource. A
resource MUST look its token up on every request, and MUST NOT cache the
result past the request.

Every bearer secret the provider issues (access and refresh tokens,
authorization codes, device codes, and the tickets and error references of
§1.7 and §1.8) MUST be stored and found only by the SHA-256 hash of its
value. A stored row MUST NOT hold the value itself. Provider rows SHOULD NOT
be sealed with the secrets-at-rest envelope: they hold no other secret.

### 1.3. Resources and OAuth grants

Resources MUST be declared in a registry in code, which the provider reads
through `oidc-provider`'s `getResourceServerInfo` on every authorization and
token request. The registry MUST NOT change at run time. Each entry MUST name
its scopes, what consent says for each, the kinds of client it accepts
(§1.4), and, for each scope, the routes it admits. A resource's identifier
MUST be the issuer followed by the resource's path, with no trailing slash.

A controller MUST refuse an OAuth token on a route its entry doesn't map to
one of the token's scopes, so a route added later under a name of its own
refuses OAuth tokens until an entry maps it. A route registered under a name
an entry already maps is admitted with it, so a test MUST list every
registered route each scope reaches, and a change to that list MUST be
reviewed with the change that causes it. An entry MUST name a route by the name its router
registers it under, and say whether the realm or the realm server registers
it: a route that serves a procedure by its descriptor's name (ADR 055 §1.2),
and any other route by the name it is declared with. A controller MUST match
the name of the route its router selected for the request, after any method
override, and never the request's URL against an entry. A variant of a route
that answers some of its paths MUST answer under the name of the route that
carries it. A route registered for every method MAY carry its name for only
the methods its call answers; on any other method it has no name, and no
entry admits it. An entry MUST NOT name a route that no router registers. The
realm server MUST hand each realm the part of the map that names realm routes,
since the realm can't read the registry. The check against the map MUST be
one shared function, which each controller calls right after the lookup, and
besides the map it MUST take only the verified caller and the route its
router selected, never the request. A route that checks its caller another way, by an
operator token, a shared secret, or a session token it verifies itself, never
reaches a controller, and so refuses OAuth tokens. `/mcp` is one route for
every tool, so the MCP server at `/mcp` MUST admit a tool call only when the
tool, where it is defined, names a scope the token holds or a scope one it
holds includes, and MUST refuse any other with `403 insufficient_scope`,
logged as the controller logs that refusal. A scope whose realm permission is
`write` includes each scope whose realm permission is `read`, since a `write`
ceiling reads as well; no other scope includes another. A tool that names no scope MUST NOT be served. A
`403 insufficient_scope` challenge MUST name the scopes the token holds as
well as the ones that would admit the route. When no scope would admit the
route, or the token's own purpose is what refused it, the challenge MUST name
none.

A resource that needs more than its scopes describe MUST be a new entry, not a
wider scope. Letting a `boxel:write` token change a realm's policy (§1.6) is
not a wider scope: the scope's ceiling is the user's write permission, which
reaches the policy for a realm's administrators (ADR 024 §1.3). A grant made
before §1.6 allowed it MAY change policy without its user consenting again.
Each resource MUST publish protected-resource metadata (RFC 9728) naming the
issuer and its scopes.

Each consent MUST create a new OAuth grant, holding exactly the scopes the
user approved at each resource the flow named, with its own expiry. A consent
MUST NOT merge into, widen or replace an earlier grant. A flow MAY name
several resources. A token request names one of the grant's resources, or
none when the grant holds only one, and the access token MUST be bound to that
one resource.

### 1.4. Clients

A client MUST be either pre-registered in code, with a fixed client ID and no
registration endpoint or table, or registered openly, by a client ID metadata
document (CIMD) or by dynamic client registration (DCR). Each registry entry
MUST say whether it accepts open registration or only pre-registered clients.
The Boxel API's entry MUST accept only pre-registered clients. A flow that names a resource the client isn't accepted at MUST be refused
whole, before consent. The device authorization grant MUST be allowed only
for pre-registered clients. A client registered openly MUST be a public client
(`token_endpoint_auth_method: none`).

A redirect URI MUST be HTTPS or an HTTP loopback address, and MUST match a
registered one exactly, except for the port of a loopback address (RFC 8252
§7.3). A CIMD client ID or a redirect URI MUST NOT be on a host where Boxel
serves its own pages or users' files: the realm server, the secure origin, the
published-site domains, and every app origin the realm server lists for the
deployment (ADR 005 §1.7), other than a loopback address. A CIMD client ID
MUST NOT be under the registrable domain of any of those hosts either, since
consent names a CIMD client by that domain and any Boxel host may serve JSON
an account holder controls. A CIMD client ID's scheme MUST be written
`https://` in lower case, the form consent recognizes as a CIMD client.

Consent MUST take what the access means (each resource's name, what it covers
and what each scope allows) from the registry. Consent MUST name a CIMD client
by its client ID's registrable domain, and a DCR client as unverified, beside
its redirect URI's registrable domain. It MUST name a pre-registered client by
the name its entry in code gives. It MUST NOT show a client's logo or
website link.

A pre-registered client that runs on the user's computer MUST send a
confirmation code with each authorization request, which it shows the user
where they started signing in, and a flow from it without one MUST be refused.
A flow from any other client that sends one MUST be refused. Its consent MUST
show the code, and MUST tell the user to allow only a sign-in they started
themselves. In the device authorization grant the user code, which the user
reads from the app and types in, stands in for the confirmation code. The
provider MUST NOT offer a verification address with the user code already in
it (`verification_uri_complete`, RFC 8628 §5.4), and a device code MUST expire
within 10 minutes.

The endpoints that need no sign-in (registration, authorization, token,
revocation and device-code entry) MUST be rate-limited. The token endpoint's limit MUST NOT
be keyed on the caller's address alone, since a hosted client refreshes every
user's tokens from a few addresses. A client registered by DCR SHOULD be
deleted once it has gone unused for a set period.

A DCR client has never connected while it has no record of a connection and
none of its grants has had its code exchanged. Registration MUST be refused
while the provider holds a set number of such clients, until some are deleted
or connect. The count MAY be approximate, so registrations admitted together
can take the provider a little past that number. The provider MUST NOT delete
a client to make room. The number SHOULD sit above what the registration rate
limit can admit while the cleanup keeps a client that never connected, so a
flood within the limit can't reach it.

### 1.5. Validating a token

A resource MUST check an OAuth token only through the provider's shared
lookup. Only its controller MAY call the lookup, and it MUST call it at most
once per request. `/mcp`'s controller is its entry point. The Boxel API's
controllers are `Realm.#admitOAuthToken`, `identifyFederatedCaller` and
`jwtMiddleware`. A route that checks a session token itself, such as
`/_download-realm`, MUST refuse an OAuth token. The lookup MUST be called from
the controller itself, not from a helper that such a route and the controller
share. A
controller MUST read an OAuth token only from the
`Authorization: Bearer` header, and MUST answer one sent anywhere else with
`400` without looking it up. The token MUST NOT leave the controller: it MUST
NOT be forwarded to another service or route, or logged.

The lookup MUST refuse a token that is unknown or expired, whose audience is
another resource, whose OAuth grant has ended, expired or no longer holds the
resource, or whose grant was created before the user's OAuth grants were
last revoked. The token endpoint MUST apply the same grant checks on every code and
refresh exchange.

A verified caller MUST hold exactly the user, the OAuth grant, the OAuth
client, the token's scopes and the time the grant was created, and nothing
taken from the request. The Boxel API's controllers MUST come out of an OAuth
token with the same user a session token gives, so every permission check after them is unchanged. A
token's scopes MUST only narrow what its caller may do: the
user's current realm permissions MUST still decide each call, and a scope MUST
NOT grant what they don't (ADR 006). An OAuth token MUST NOT be exchanged for a
realm-server session, a realm session, a delegated session or a Matrix login,
except for what `boxel:sign-in-as-you` hands out (§1.6).
A session the realm server mints in process for work a route starts, such as
publishing a realm, is not an exchange when it never reaches the caller, nor
any code the caller chose, and acts only for that work. A route that runs code
the caller chose, such as running a command, capturing a card or checking a
module, MUST hand
that code no credential but tab tokens, and MUST NOT be mapped otherwise. A
realm's own render of code a caller may have written, such as indexing it,
MUST hold only read-only render sessions in a tab that never changes hands
(ADR 051).

A tab token names the user, the OAuth grant and the resource the grant was
checked against when the work started, never the OAuth token or its
hash. It MUST be signed under a key no other verifier accepts, and MUST expire
when the work it was minted for is given up on. Each call that carries one
MUST be judged as the OAuth caller its grant names, after the lookup's grant
checks against the resource it names, read on that call. It MUST then meet
that resource's route map and scope ceiling, and §1.6, as an OAuth token
does. The Boxel API's controllers MUST be the controllers of a tab token,
whatever resource it names. A resource whose grants may start a tab's work
MUST map the routes the tab reaches; where no controller of those routes looks
up that resource's access tokens, only its tab tokens reach them. A realm MUST
judge a tab token it can't admit as a session that doesn't verify: one it
can't verify (such as one another realm server minted), one naming a resource
the realm has no map for, or one whose grant fails the grant checks there. Such
a token gains nothing a request with no credential lacks. A tab token for work that only reads, such as
a capture or a module check, MUST allow reading only, whatever its grant allows. A realm-server
route MUST refuse a tab token, except the federated reads a tab makes through
`identifyFederatedCaller`, and the routes that spend AI credits (§1.6), which
MUST refuse the tab token of work that only reads and judge a command's as
above. The tab MUST hold nothing but its tab tokens,
and those only in memory. It MAY give one to its browser context's auth
service worker for the one request the worker asks about, so its images draw,
and the worker MUST NOT keep it. The tab MUST NOT share a browser context with
any other render's tab. Its tab, page and browser context MUST NOT pass to a
render under another grant or another credential, nor be taken from one, even
when the prerender pool has no fresh tab to give. Renders of one grant's
read-only work on one realm, its captures and module checks, MAY share a tab,
since each holds the same read-only tab tokens and reaches nothing the others
can't.

### 1.6. What an OAuth token never reaches

A verified caller MUST NOT carry `secureSession` (ADR 005 §1.2). An entry
MUST NOT map a scope to key management, reads included, to a route that needs a
secure session, to a route that mints a token or a signed URL other than the
Matrix sign-in route below, or to a route that changes a realm's permissions.
Reading the state of an automation's key approvals, which a realm's
`_automation-status` shows only to a direct writer (each slot's share label,
key owner, suspension and approval, never a key's value), is not key
management: it changes no key or share, and shows the token no more than its
user sees on the automation's card. Creating a realm, which writes only its
creator's own permissions on a realm that didn't exist, doesn't change a
realm's permissions. Nor does publishing one: it writes read for everyone
only on the published copy, a separate read-only realm it creates, and the
realm published from keeps the permissions it had. Nor does mounting a realm at
a host URL: it writes no permission, and ADR 033 §1.6 admits a mount only of a
realm whose home page is already public. Each of these refusals MUST be tested on
the realm server, and each that names a realm route in the realm too.

A route that signs an app in as the grant's user MUST be mapped only by
`boxel:sign-in-as-you`, a scope which no other scope implies and which admits
nothing else, and only by an entry that accepts only pre-registered clients.
Consent MUST say on that scope's line that it lets the app do anything the user
can do. The route MUST answer only an OAuth token, never a session or a tab
token. It MUST hand out either a single-use Matrix login token, which reaches a
browser only as ADR 005 §1.7 allows, or a realm-server session it mints itself
at the default lifetime, a day. It MUST NOT hand out a Matrix access token, a
realm-server session of any longer lifetime, or a secure session (ADR 005
§1.3). A browser that redeems such a login token keeps its session when the
grant ends, and a realm-server session lasts until it expires. Consent MUST say
on the scope's line that what it signs in outlives disconnecting the app.

A route that spends the user's AI credits MUST be mapped only by a scope of its
own, which no other scope implies and which admits nothing else, and only by an
entry that accepts only pre-registered clients. Forwarding a call with a
system key the caller never sees is not key management. A call already sent
upstream when its grant ends MUST be let finish and charged to the grant's
user, since the AI provider charges for it either way.

An OAuth token MAY change what a realm's policy admits (ADR 006 §1.3), as its
user may: the realm MUST judge its writes to `realm.json`, to the
`RealmPolicy` card `policy` names and to the modules that card is built from
as it judges the same user's writes, and MUST NOT refuse one for changing the
policy. Consent MUST say, on each scope that writes, that the app can change
who can open a workspace, including letting in people who aren't signed in. A
write whose policy opens shared keys to people who aren't signed in is still
refused until it carries the confirmation of that list
(`policy-share-audit.ts`): a Boxel API caller MAY send it, and `/mcp` MUST
NOT. The confirmation tells the caller which keys would open; it doesn't prove
that a person agreed. A write the realm can't judge that way, such as one to a
module the policy card is built from, or to a card a computed `rules` reads,
MUST NOT open shared keys to people who aren't signed in on its own: when the
compiled policy opens such a call that a shared key's binding reaches and no
direct writer has allowed, the realm MUST hold it back, refusing those people
as before, until a direct writer allows it in the app under a session. An
OAuth token MUST NOT allow it. A policy grant that reads the card
it guards gives that part of the decision to anyone who can write the card,
OAuth tokens included.

A named query's unshareable formats MUST be withheld from an OAuth caller's
search, whatever it says about being a render.

### 1.7. Consent

An OAuth grant MUST be created only under a secure session (ADR 005 §1.1). The
app's session and a Matrix token MUST NOT be enough. Consent MUST be shown on
every flow, including when the user has approved the same client before. The
provider MUST NOT keep a login of its own between flows: each flow takes its
account from the secure session that decides it. The routes that read a flow's
details and take its decision MUST answer only a request whose `Origin` is the
secure origin's. The consent page MUST render only what the realm server
returns for the flow, never the client's request itself.

In the authorization code flow, a consent decision MUST finish the flow only
in the browser that started it. The flow MUST finish on a realm-server route,
reached by a top-level GET navigation, that sees the interaction cookie the
provider set when the flow started. It MUST finish only when that cookie, the
route's interaction and a single-use ticket returned by the decision all name
the same interaction. A ticket MUST be spent on its first presentation,
whether or not the flow finishes.

When a flow of a pre-registered app on the user's computer finishes with
Allow, the provider MUST record the network of the browser that finished it,
as the IPv4 /24 or IPv6 /48 its address is in (the grouping of the rate
limits' `network` limit), and the exchange of its code MUST compare its own
network with that record. Every exchange of such a code that the library
could accept MUST be compared, however it names its redirect URI. Where the
check is `log`, the default, the comparison MUST NOT refuse anything. Where
the environment sets it to `enforce`, an exchange from another network of the
same address family MUST be refused with `invalid_grant`. Such a refusal MUST
end its grant. It MUST count as a failed token request. It SHOULD carry
`boxel_reason` `network`, so the app can tell the user what to change. An
exchange from the other address family, or with no record to compare, MUST
NOT be refused for its network. The record MUST expire within a few minutes of the
finish. An exchange the provider refuses MUST NOT spend the record, so the
exchange that follows compares against it too. The provider MUST NOT log
either network or send it to error reporting: it logs how they compared, and
MUST name a network in a log line, here or anywhere else, only by a pseudonym
keyed with a secret only the server holds. It MUST NOT send the address of the
finish or of the exchange to error reporting either.

In the device authorization grant, the user MUST enter the user code on the
secure origin's device page, under a secure session, and see the same consent.
The page MUST take the code only from what the user types, never from its
address, and MUST tell the user to enter only a code their own terminal shows.
The routes that look a user code up and take its decision MUST meet the rules
above for a flow's details and decision. Allowing MUST create the grant and
record it on the device code, which the app's next poll exchanges; the
library's own pages for entering and confirming a code MUST NOT be served.

### 1.8. Errors

The provider MUST NOT redirect an authorization error to a redirect URI before
Boxel has validated the client and that URI. A request Boxel refuses MUST be
refused before the library handles it, and that refusal, and an error the
library renders, MUST go to the secure origin's error page. A link from that
page back to the client MUST go through a realm-server route that reads the
redirect URI it stored with the error. The secure origin MUST NOT receive a
redirect address. A user who denies consent MAY be returned to the client at
once. Boxel's checks MUST refuse every authorization parameter Boxel doesn't
accept, and every value the library would refuse. An error the library raises
on the authorization endpoint MUST go to the error page, even for a request
Boxel has already checked.

### 1.9. Renewal and revocation

A refresh token MUST be issued only on an OAuth grant the user chose, on the
consent page, to keep. Refresh tokens MUST rotate on every use, and presenting
a used refresh token again MUST end its grant, with one exception. Within 30
seconds of a refresh token's first use, measured from that use and recorded
atomically, presenting it again MUST rotate it again, but only while no
refresh token issued from it has been used. Otherwise, presenting it again
MUST end the grant as reuse does. The refresh tokens issued from one token are
siblings: once one of them is used, the others MUST be revoked, and presenting
a revoked sibling MUST end the grant.

A renewing grant MUST expire 30 days after its consent at most, and a refresh
MUST NOT succeed past its grant's expiry. By default, an access token SHOULD
last 10 minutes on a renewing grant and 60 minutes on a non-renewing one, and
a non-renewing grant SHOULD expire 60 minutes after its consent. A registry
entry MAY shorten a lifetime, and MUST NOT lengthen one. Revoking any token of
an OAuth grant MUST end the whole grant.

An operator's revocation of a user's sessions, and the first revocation after
a password change (ADR 005 §1.6), MUST also revoke the user's OAuth grants.
The later revocation that covers Matrix OpenID tokens MUST NOT, since an
OpenID token can't create a grant (§1.7).

A grant is live while it passes the grant checks of §1.5: it hasn't ended or
expired, and no revocation of the user's grants covers it. A user MUST be able
to see their live grants whose code has been exchanged, and end any one of
their live grants, from the secure origin's Connected apps page. The routes
that list and end them MUST answer only a request whose `Origin` is the secure
origin's, under the secure window's own session, as consent's routes do
(§1.7). Ending one grant MUST NOT end another, including another grant of the
same client. Ending a grant of the signed-in user's that is no longer live
SHOULD be answered as done, so that a repeated request succeeds, and MUST
change nothing. A grant ID that doesn't name a grant of the signed-in user's
MUST be answered as unknown, and MUST change nothing.

## 2. Rationale

Card code can carry the app's session and Matrix token out of the browser, so
neither can prove that the user approved an outside app (ADR 005). Consent
therefore runs on the secure origin, under a secure session. The issuer stays
on the realm server, because the secure origin serves only its own pages
(ADR 019 §1.1).

Every other token Boxel accepts is a signed JWT that stays valid until it
expires. An outside app's access should end when the user disconnects it, and
when an operator revokes the user's sessions. An opaque token costs one indexed
lookup per request, which already replaces the revocation read a session
token's request makes, and buys revocation from the next call.

boxel-cli calls realm and realm-server routes directly, so the Boxel API's
controllers accept OAuth tokens where they accept session tokens. Coming out
with the same user keeps realm permissions the only source of authority (ADR
006). Binding each token to one resource bounds what a stolen token reaches:
an `/mcp` access token is refused on every realm route, and only Boxel's own apps get
a token for the whole API.

The resources ship with the provider, and each needs a controller in code that
validates its tokens. A resource added without code would protect nothing, so
the registry is code, reviewed like any other change. Each scope admits only
the routes its entry maps, because many routes check nothing a scope could
narrow: a route that deletes a realm checks ownership, not what the token
allows. The map puts everything a scope reaches in one place, beside the text
consent shows for it. A list of refused routes would fail open: a route added
later would accept OAuth tokens until someone listed it. A rule on the HTTP
method would fail both ways: `_capabilities` is a `POST` that only reads, a
`QUERY` may arrive as a `POST` with a method override, and a `QUERY` can mint
a signed URL. An entry names the route its router selected, not a pattern
over URLs, because realm routes share paths: every card document is read
through one pattern, and a URL pattern broad enough for card paths would also
match `_sign-capture-urls`. It names the route by its descriptor's name rather
than its method, MIME type and path, because the name says what the call does
whichever registration reached it: one name covers the operations read in both
media types it is served in, a search by `GET` and by `QUERY`, and a capture at
each of its paths, so a scope can't admit one registration and miss another,
and a route's path can change without its scopes changing. The check reads
only who is calling and which route was selected, never how the credential
arrived, so how a token reached the server can't change what it admits, and
one shared function keeps the check in one place.

A refusal's challenge names the token's scopes beside the ones that would
admit the route because a client steps up by signing in again for exactly the
scopes the challenge names, and a new grant never adds to an older one
(§1.3): a challenge naming only the route's scopes would trade the old grant
for one that holds less. A challenge naming none says that no sign-in can
help, as at a route that needs the realm's administer permission, or for a
capture's or a module check's token, which never writes whatever its grant
holds.

The library builds the URLs it publishes, and sets its cookies, from whatever
host a request names. The realm server also answers for published sites,
whose pages users write, so a flow started there would set its cookies on a
host a user controls. Clients compare the issuer and resource identifiers as
strings, and grants hold them, so their form is fixed here.

An outside app acts on content the user didn't write, so changing a realm's
permissions stays with the user in Boxel itself. A realm's policy is a card in
the realm, which can be built from modules in realms the user can write, and
an app that
may write them may change it as the user may. Refusing that would need the
realm to refuse an app's write to any module a policy imports, and to render
policy cards apart from every other card, while boxel-cli, which pushes a
realm's policy with the rest of its files, would still have to change it.
Consent says instead that the app can change who can open a workspace. The
connector at `/mcp` is still kept from deleting, archiving and publishing a
realm (ADR 056 §1.5), and that difference is deliberate: those act on the
realm as a whole and reach past what any `/mcp` scope describes, while a
policy is a card the user can write, changed under a scope whose consent
names what the change can do.

Reading and changing workspaces costs the user nothing, and spending AI
credits costs them money, so consent names spending on a line of its own and
a stolen token that may change workspaces can't drain the balance. Only Boxel's
own apps may ask for it, since an openly registered app is named on consent
only by its domain. A command an OAuth app runs may spend through its tab,
since the app could spend directly with the same grant, but a capture or a
module check only
reads.

Some of what Boxel's own apps do needs the user's Matrix sign-in: opening the
app in a browser already signed in, which an agent needs to switch between
accounts, and the calls only a realm-server session can make, such as listing
every realm the user can reach.
`boxel:sign-in-as-you` lets an app the user trusts that much get one when it
needs it, rather than storing a Matrix token that never expires. It sits on a
consent line of its own, saying plainly that it lifts every other limit, so a
grant without it keeps its scopes' ceiling. A browser can only be handed a
sign-in in a URL, which outlives the navigation in history and logs, so it gets
a login token that works once. The app's own calls get a realm-server session
the realm server mints at a day, never a Matrix access token: any Matrix access
token can mint a realm-server session of a week, or a login token that makes a
Matrix device which never expires, so an access token that expires on its own
would bound nothing. Ending the grant can't end the browser's session, which
has its own Matrix device, so a user who disconnects the app signs that browser
out themselves. Nor can it end the realm-server session, which is stateless;
the day it lasts bounds that. A grant with this scope holds what the user's own sessions hold,
so the reasons below for keeping those sessions out of a prerender tab don't
protect it: a capture its app asks for with such a session renders with it.

Running a command, capturing a card or checking a module renders in a
prerender tab, which runs
code the caller may have written, so whatever the tab holds can reach the
caller. With the user's sessions there, an OAuth token would buy a day-long
session that administers every realm the user can reach and that
disconnecting the app doesn't end. A tab token reaches no further than the
grant behind it: the same scopes and realm permissions, on the routes its
resource maps, ended by the same disconnect. What code in the tab can do
until it expires, the grant's own resource already lets the caller do or
read. A render's search is served markup a live
caller isn't, because that markup becomes stored HTML the embedding card's
own declarations govern. A tab marks every request it sends as a render's,
and an access token's caller sets their own headers, so neither is trusted
to say so.

A password change revokes the user's sessions twice. The second revocation,
about an hour later, ends sessions a signed-out Matrix device could still mint
with an OpenID token it obtained before. A grant needs a secure session, which
no OpenID token can give, so grants keep their own cutoff. Otherwise a user who
reconnects their apps right after the change would lose them again an hour
later.

MCP clients are written by other companies, and a user connects any of them
by its server URL, so they can't be listed in code ahead of time. Open
registration lets them connect, and lets anyone register under any name. So
consent names a client by what can be checked, its domain, and a redirect or
client ID on one of Boxel's own hosts is refused, since anyone can serve a page
there. Every outside client is public, and a loopback redirect matches any
port, so any program on the user's machine that knows a client ID can start a
flow. RFC 8252 §8.6 rules out skipping consent for such clients even when the
user has approved them before.

Pre-registration names Boxel's own apps plainly, but proves nothing about the
program asking: anyone can send a pre-registered client's ID. The loopback
redirect and PKCE keep the code on the computer that consented. What remains
is an attacker who starts a flow as Boxel's app, so holds its verifier, sends
the user the link, and talks them into allowing it and pasting back the
loopback address their browser lands on, code included. Consent that names
Boxel's own app makes that more convincing, not less. The confirmation code
gives the user something concrete to check: a user who never started signing
in has nothing that shows it. It is friction, not proof, since whoever starts
the flow picks the code. The attacker exchanges the code from their own
network, though, not the one whose browser finished the flow, so comparing
the two is the one check that fails the attack itself. A browser and an app
on one computer can still leave by different routes (IPv6 for one and IPv4
for the other, a VPN that covers only the browser, a proxy). The app can also
run on another machine than the browser, as in a development container, a
cloud workspace, or over SSH with its callback port forwarded, and its
exchange then always comes from another network. A user refused in either
case can't fix it by retrying. So the comparison only logs by default, and an
environment enforces it once its outcomes show how often a real sign-in
differs. A refused user is pointed to the device sign-in, which has no such
check: its user approves on another device by design. The refusal ends the
grant, because in the attack the exchange is the attacker's, and the user's
app never held the code, so nobody honest is left to retry it. It counts as a
failure so that refusals cost the attacker as guesses do. `invalid_grant`
alone can't tell it apart from an expired or spent code, and an app that
can't tell them apart can't say what to change, so the refusal adds
`boxel_reason`; matching the error's description instead would break
silently when it is reworded. An exchange with no record isn't refused: the
record is written best-effort, and refusing its absence would turn a database
error into a lockout. A per-user opt-out was rejected in favour of the device
sign-in, which every user already has. The other address family isn't
refused either, since a browser and an app on one computer often differ in
it; that holds only while the realm server is reached over IPv4 alone, since
where it accepts IPv6 an attacker can pick the family their exchange uses. The
record is never sent to error reporting, and neither is the caller's address,
since the network can be worked out from it.

A network's pseudonym lets the alerts on the provider's events count refusals
and denied consents per network without the logs naming one. It is keyed
because there are few enough IPv4 /24s to hash every one, so a plain hash
would name the network to anyone who reads the logs. The key derives from the
realm server's secret seed, so whoever holds the seed can still reverse a
pseudonym by hashing every network; reading the logs is not enough.

The library binds a flow to its browser only through its own cookie, which
the secure origin's pages never send, so Boxel adds the ticket check itself.
Without it, a user sent an attacker's consent link could approve a flow that
finishes in the attacker's browser. The finish route is a GET navigation,
because the secure origin's pages post forms only to themselves (ADR 005
§1.4).
The ticket travels in its URL, but it is spent on first presentation, so one
that reaches a log is already dead. With open registration, error redirects
would let anyone use Boxel's domain as a redirect to their own site (RFC 9700
§4.11.2). A redirect URI the client registered doesn't prevent it: anyone can
register a client whose redirect URI is their own site.

A refresh can fail on the way back: the client's request is used, but the
response is lost, or the client refreshes twice at once. The grace window
keeps that connection instead of ending it as reuse. The window admits a
retry only before any child is used, which stops a thief who refreshes and
then refreshes again. Revoking siblings once one is used stops a thief whose
child is still unused. Either way one live chain remains, and the side that
refreshes second ends the grant.

The library's defaults suit a general OpenID provider. Its development
interactions are on by default and sign in any account ID typed into them, so
no feature is left to its default. Each bearer secret but the device user code
is a long random value, so its hash is enough to find it, and a database
reader can't use what it reads. The user code is short by design, so its entry
is rate-limited and it expires in minutes. The envelope would protect nothing
more.

Registration needs no sign-in, so anyone can make the provider store a
client. The rate limit bounds how fast clients arrive and the cleanup how long
an unused one stays, but how many are kept then depends on the cleanup running
and the limit staying as set. The cap bounds it without either. Refusing at
the cap shuts out every new app until the cleanup frees room, which can take
days, so the cap sits where only a stopped cleanup or a raised limit reaches
it, and the provider warns before it does.

## 3. Considered options

- **`oidc-provider` in the realm server (chosen).** It is the only option
  where consent runs on the secure origin under a secure session and the grant
  read on each request is Boxel's own row.
- **The Matrix Authentication Service.** It binds no audience to its tokens, so
  a resource's token would also be a full Matrix token, and it runs consent on
  its own domain. Adopting it changes how every Boxel client signs in, by
  migrating every account.
- **A hosted identity provider.** It adds a second user directory beside
  Matrix, runs consent on the vendor's domain, and issues JWTs, so revocation
  would still need a Boxel grant row.
- **Other libraries.** Cloudflare's `workers-oauth-provider` runs only on
  Workers. The MCP SDK's auth router leaves storage, consent and rotation to
  the app.
- **A separate provider deployment.** It needs a secure origin of its own,
  and a database account, Matrix credential and data key shared with the realm
  server.
- **The secure origin as issuer.** It would serve endpoints beside its pages.
- **Signed JWT access tokens.** A disconnect or a revoked permission would
  wait out the token's lifetime.
- **A token proxy that trades the OAuth token for a Matrix login, then a realm
  session, on each call.** Three Matrix round trips per call, a Matrix admin
  credential able to act as any user, and read-only access enforced only at
  the proxy.
- **Exchanging the OAuth token for a realm session.** A realm session is
  stateless and outlives the grant, so revoking one grant would mean revoking
  every session the user has. This is about every OAuth token buying a
  session: only `boxel:sign-in-as-you`, which consent marks as lifting every
  limit, gets one, a day long, and its consent line says it outlives the
  grant (§1.6).
- **Handing an app under `boxel:sign-in-as-you` a Matrix access token that
  expires on its own.** The token can mint a realm-server session of a week,
  or a login token whose Matrix device never expires, so its expiry bounds
  nothing; it also hands the app the user's Matrix rooms, which no Boxel API
  call needs.
- **Handing the tab the OAuth access token.** It may outlive the work, it
  identifies the caller's token, and code in the tab could present it at the
  token and revocation endpoints.
- **Running OAuth callers' commands on the automation run token (ADR 026).**
  A run token is checked against an automation run's row, reaches one realm,
  and puts every call in automation mode, which a command with no run,
  declaration or caps would fail. Nothing ties it to an OAuth grant, so
  disconnecting the app wouldn't end it.
- **One tab token for every realm.** The host looks up a session by realm, and
  a token for any realm would be sent to any URL the tab takes for a realm,
  including realms on other servers.
- **A tab token that names no resource, admitted on any resource its grant
  holds.** Which route map and ceiling apply would depend on what the grant
  holds rather than on the work that minted the token, and a grant holding
  two resources would reach the wider of the two.
- **Judging every tab token by the Boxel API's route map.** An `/mcp` grant's
  tab would reach whatever the Boxel API's scope of the same name maps, by a
  coincidence of scope names, not by what `/mcp`'s consent describes.
- **Entries naming each route by its method, path pattern and, in the realm,
  MIME type.** A call registered for several media types, methods or paths
  needed one entry for each, and the map had to change whenever a route's
  path did. The descriptor's name is already what the route's level and
  posture are read from (ADR 055).
- **Only `/mcp` accepts OAuth tokens.** boxel-cli could not sign in with
  OAuth, since it calls realm and realm-server routes directly.
- **One resource derived from the server's URL.** A second resource would need
  a new consent model and a migration of grants.
- **A registry edited at run time.** It would add a way to create an audience,
  or widen a scope, without review, for resources whose controllers ship in
  code anyway.
- **A stance on each route where it is registered, and a permission ceiling
  in the realm.** What a scope reaches would be spread over every registration
  on the realm server and in the realm, with no one place to review it, and
  the ceiling alone admits a realm route that needs only `read` but mints a
  signed URL.
- **A list of routes that refuse a resource's tokens, or admitting a token by
  HTTP method.** A refusal list fails open: a route added later accepts OAuth
  tokens until someone lists it, and a scope can't narrow a route that checks
  nothing a scope describes. The method fails both ways: `_capabilities` is a
  `POST` that reads, a `QUERY` may arrive as a `POST` with a method override,
  and `_sign-capture-urls` is a `QUERY` that mints.
- **Grants that share the session-revocation cutoff.** The follow-up
  revocation after a password change would end grants made in the hour after
  it, though nothing it covers can create one.
- **Pre-registered clients only.** Outside MCP clients could not connect.
- **Letting the library redirect its own errors once Boxel has checked the
  client and its redirect URI.** With open registration that redirect URI is
  anyone's, so a parameter only the library refuses, such as a request
  object, would still send a browser from Boxel's domain to any site.
- **Boxel's own apps registered by DCR or CIMD.** DCR shows them as
  unverified, which teaches users to click through the label. CIMD needs a
  client ID off Boxel's own hosts.
- **No confirmation code for Boxel's own apps.** Consent would vouch for the
  name of whatever program sent the client ID, with nothing for the user to
  check it against.
- **A code Boxel generates and the user types into the app.** The attacker in
  the paste attack asks for that code along with the address, so it adds a
  step for every user and stops no one the shown code doesn't.
- **Private-use redirect schemes, such as `cursor://`.** Any app on the device
  can claim a scheme (RFC 8252 §8.1), so the redirect proves nothing about the
  client. A client that offers only such a scheme can't connect.
- **One grant per user and client, merged or replaced on each consent.**
  Merged, a scope stays until the user disconnects, and two machines running
  the same client can't be disconnected apart. Replaced, the latest consent on
  any machine decides for every machine.
- **Skipping consent when a grant already holds the scopes asked for.** Any
  local program that knows the client ID would get a code unseen. Narrowing
  the skip to HTTPS-only clients with unchanged redirects saves a click only
  on rare reconnects.
- **Strict refresh rotation, with no grace window.** A lost response would end
  the connection, and the user would have to connect the app again.
- **A grace window that keeps every token it issues.** A stolen refresh token
  and the real one would each keep a live chain, so reuse would never be seen.
- **Deleting the oldest never-connected client to make room at the cap.**
  Someone registering clients in a loop could delete a real app between its
  registration and its user's consent.
- **A cap below what the rate limit admits while the cleanup keeps a client.**
  A day-long flood within the limit would fill it, and registration would stay
  refused for everyone for up to the cleanup's retention.
- **Spending AI credits under `boxel:write`.** Every app that may change
  workspaces could also drain the user's balance, which costs money where a
  write costs none.
- **Spending AI credits through `/mcp`.** MCP clients bring their own model,
  and `/mcp` takes openly registered clients, so any app that registers could
  ask to spend.
- **Storing a Matrix access token beside the OAuth tokens in boxel-cli.** It
  never expires, can't be ended from Connected apps, and makes the OAuth
  grant's scopes meaningless for whoever reads the file.
- **Handing a browser a Matrix access token in its URL.** A copy left in
  history or a transcript would sign anyone in until the token expires, and a
  short-lived one would sign the user out mid-work.
- **Mapping the sign-in route under `boxel:write`.** Every app that may change
  workspaces would also get the user's whole account.
- **A spending cap on each grant.** A stolen token is already held to the
  user's balance and to the calls one user may have in flight, and a cap needs
  each charge to name its grant, a cap chosen at consent, and settlement
  against a running total.
- **A long-lived OAuth token, or a server session, for a client that can't
  refresh, such as an AI SDK with a fixed `Authorization` header.** A longer
  lifetime breaks §1.9, and a session is an exchange (§1.5). Such a client
  calls through a local forwarder of the app, which refreshes.
- **Refusing an OAuth token's change to a realm's policy, with a guard on the
  modules a policy card is built from.** The realm refused an OAuth caller's
  change to `realm.json`'s policy and config and to the policy card, but an
  app could still rewrite the module the card is built from. Closing that
  needed a refusal of every app write to a module a policy imports and a fresh
  tab for each policy render, and boxel-cli, which pushes a realm's policy
  with its other files, still needed to change it.
- **Refusing it, and compiling the policy from its stored source.** Compiling
  the policy card's stored attributes rather than its render, with a guard on
  the card the pointer names, closes the same gap without a module guard. It
  stops computed fields on policy and config cards from counting, and leaves
  every policy realm closed until its policy card is indexed again, for the
  same refusal of boxel-cli's push.

## 4. Sources

- The proof of concept and its draft ADR: #6846, at `ee8bc0488f`.
- [A review of #6846](https://github.com/cardstack/boxel/pull/6846#pullrequestreview-5589144640).
- RFC 6749, RFC 7009, RFC 7591, RFC 8252, RFC 8414, RFC 8628, RFC 8707,
  RFC 9700 and RFC 9728.

## 5. Remediation

Known gaps are listed in [remediation/021.md](remediation/021.md).
