---
name: oauth-provider
description: Operate and diagnose Boxel as an OAuth provider — outside apps (an MCP client such as Claude, a CLI, a connector) signing in to Boxel and calling it with a Boxel access token. Boxel signing in to outside vendors is the other direction, in the `oauth-connections` skill. Covers the provider's routes under `/_oauth-provider` and the discovery documents, its tables (`oauth_provider_dynamic_clients`, `oauth_provider_objects`, `oauth_provider_grants`, `oauth_provider_tokens`, `users.oauth_grants_revoked_at`) and which values are stored only as a hash, the `BOXEL_OAUTH_PROVIDER_ENABLED` flag and its `pre-registered` mode, `BOXEL_OAUTH_CONFIG` (`cookieKeys`, `jwks`), the three rate-limit settings and the daily cleanup, every line on the `boxel:oauth-provider` log channel and what to do about it, tracing a connection that failed at registration, authorize, consent, finish, token, refresh or a call, ending a user's connections (the Connected apps routes, the operator's session revocation, or one grant by hand), and rotating `cookieKeys` and `jwks`. Use when a user reports an app that can't connect to Boxel or stopped working, a "Something went wrong" on the authorize page, an OAuth token a resource refused, an alert from the provider's rate limits, a boxel-cli sign-in refused for coming from another network (`BOXEL_OAUTH_LOOPBACK_NETWORK_CHECK`), when turning the provider on or the network check to `enforce` in an environment, or when changing anything in `packages/realm-server/lib/oauth-provider/`.
---

# Boxel's OAuth provider (operators)

Boxel runs an OAuth 2.1 authorization server inside the realm server, so an
outside app can act for a Boxel user with a token the user approved. ADR 021
is the design and its requirements (`docs/adr/021-…`); its remediation file
lists what isn't built yet. Code is in `packages/realm-server/lib/oauth-provider/`,
built on the `oidc-provider` library, with every endpoint going through
Boxel's own checks first (`serve.ts` says which).

This is the opposite direction from `oauth-connections`, where Boxel is the
OAuth client of GitHub, Google and others. Nothing is shared between the two
but the word: different tables, routes, log channel and tokens.

## Where it runs

The provider is on only where `BOXEL_OAUTH_PROVIDER_ENABLED` is `true` or
`pre-registered`, exactly; any other value is off. Off, the realm server reads
none of its settings and serves none of its routes, discovery documents
included.

- `true` serves everything: `/mcp` and the Boxel API, and open registration
  (client ID metadata documents and dynamic client registration). Staging and
  development stacks run this.
- `pre-registered` serves only the Boxel API, only to the clients Boxel
  registers in code (boxel-cli). `/mcp`, its protected-resource document and
  `/_oauth-provider/reg` aren't served, so each goes on to the realm server's
  own routing as an unknown route; discovery lists no `registration_endpoint`;
  a client ID metadata document or a client that registered itself earlier is
  refused as `unknown-client`. Production runs this mode. When `/mcp` and
  open registration launch in production, its flag becomes `true` and the
  `pre-registered` value is removed from the code.

On, the server also needs:

- `BOXEL_OAUTH_CONFIG`: JSON `{"cookieKeys": [...], "jwks": {"keys": [...]}}`.
  Missing or malformed stops the server at start with a message naming what
  is wrong, never the value (`config.ts`).
- A secure origin (`secureOriginURL`): the authorize page and its error page
  are served there (the `secure-origin` skill), and so is the Connected apps
  page.

A development stack turns it on by default (`mise-tasks/services/realm-server`;
`BOXEL_DEV_OAUTH_PROVIDER=false` turns it off) with keys made once by
`scripts/oauth-provider-dev-config.ts` and kept in the gitignored
`packages/realm-server/.oauth-provider-dev-config.json`; delete that file for
new keys. A deployed server takes both variables from its task definition in
the infra repo. The realm server logs `OAuth provider on: issuer <url>,
resources <ids>` at start when it is on, `OAuth provider on (pre-registered
clients only): …` in the `pre-registered` mode: no such line means it is off.

### Turning it on in an environment

In `cardstack/infra`, `configs/boxel-realm-server/base/main.tf` lists
`BOXEL_OAUTH_PROVIDER_ENABLED` among the realm server's `feature_flags`: a
Parameter Store value at `/<env>/boxel/BOXEL_OAUTH_PROVIDER_ENABLED`, seeded
`false`, that an apply never overwrites. `BOXEL_OAUTH_CONFIG` reaches only an
environment whose own `main.tf` names it in `additional_ecs_secrets`, read from
`/<env>/boxel/BOXEL_OAUTH_CONFIG`.

1. Make the environment's keys and store them, in one pipe, so they never
   land in a file, the terminal or shell history:

   ```sh
   node packages/realm-server/scripts/oauth-provider-dev-config.ts --new --kid <env>-<yyyy-mm> |
     aws ssm put-parameter --name /<env>/boxel/BOXEL_OAUTH_CONFIG \
       --type SecureString --value file:///dev/stdin
   ```

   Use the default `aws/ssm` key (no `--key-id`): the task's execution role
   reads the realm server's other secrets the same way. Add `--overwrite`
   only when replacing keys, and read Rotating keys first.

2. Apply the environment's realm-server config, if it doesn't name the
   parameter yet. Its plan fails until step 1 is done.
3. Write `true` (or `pre-registered`) to
   `/<env>/boxel/BOXEL_OAUTH_PROVIDER_ENABLED` and force a new deployment of
   `boxel-realm-server-<env>`. A task reads its environment only when it
   starts.
4. Check: the `OAuth provider on` line at start, and on the realm server's
   origin `/.well-known/oauth-authorization-server` and
   `/.well-known/oauth-protected-resource` (the Boxel API's) answering 200.
   With `true`, `/.well-known/oauth-protected-resource/mcp` answers 200 too;
   with `pre-registered` it answers 404, and the authorization server's
   document has no `registration_endpoint`.

Turning it off is writing `false` and redeploying. The rows stay; nothing
reads them while it is off, and every live grant works again when it comes
back on, unless it expired meanwhile.

The issuer is the realm server's own origin. Every route answers only on the
issuer's host; the same path on a published site's host goes on to realm
routing.

## Clients

An app is known to the provider in one of three ways: pre-registered in code,
by a client ID metadata document, or by dynamic registration. Boxel's own
apps are pre-registered in `pre-registered-clients.ts`: a fixed client ID, no
row anywhere, and consent names them by the name listed there. The first is
boxel-cli (`boxel-cli`, a native client redirecting to
`http://127.0.0.1/callback` on any port). A pre-registered app on the user's
computer must send `boxel_confirmation_code` (two groups of four consonants,
such as `WDJB-MJHT`) with each flow, and consent shows it for the user to
check against the one the app printed (`security/confirmation-code.js` in
`packages/secure-origin`, which both packages read); a flow without it, or
any other client's flow with one, is refused as `confirmation-code`. Nothing proves a request comes from the app the client
ID names, so "Boxel CLI" on consent means a program, on any computer, that
says it is Boxel CLI: the loopback redirect keeps only its code on this one.
A user who allowed Boxel CLI without starting it was most likely sent a link
and asked to paste back the address they landed on.

For such an app, the finish step records the network of the browser that
allowed the flow (its IPv4 /24 or IPv6 /48, as the rate limits group callers),
for about two minutes, and the code exchange compares its own network with it
(`network-binding.ts`, ADR 021 §1.7). A paste attack shows as
`network other`, the exchange coming from the attacker's network.

`BOXEL_OAUTH_LOOPBACK_NETWORK_CHECK`, read only when the provider is on,
decides what `other` does. `log` (the default, and the value when unset) only
logs it, on the `token issued` line. `enforce` refuses the exchange: 400
`invalid_grant` with `boxel_reason: "network"`, the grant ended (`network`),
and one failure counted against the token endpoint's limit (Rate limits). Any
other value stops the server. `other-family` and `unknown` are never refused.
boxel-cli tells a refused user that the browser was on another network, most
likely a VPN or proxy covering only the browser, and to sign in with a code
instead (`boxel profile add --no-browser`, Device sign-in), which has no such
check. An environment that sets it does so in `cardstack/infra`, as a
Parameter Store value like `BOXEL_OAUTH_PROVIDER_ENABLED`; unset, it is
`log`.

Before setting `enforce`, count the outcomes over about two weeks: `other`
should be about 1% of exchanges or less. The dashboard's "boxel-cli code
exchanges, by network" panel shows the share over hours. For two weeks, use
Logs Insights on `ecs-boxel-realm-server-<env>` rather than Loki
(`packages/observability/README.md`, query cost):

```text
fields @message
| filter @message like /token-(issued|refused)/ and @message like /networkMatch/
| parse @message /networkMatch\W+(?<networkMatch>[a-z-]+)/
| stats count(*) by networkMatch
```

Under `enforce`, each retry of a refused code is refused and counted again,
so these count exchange attempts, not sign-ins. Every environment's realm
server is reached over IPv4 only today, so `other-family` never happens. If
its load balancer accepts IPv6, an attacker can pick the other address family
than the user's browser, land in `other-family`, and not be refused.

### Device sign-in

A pre-registered client whose grant types list
`urn:ietf:params:oauth:grant-type:device_code` (boxel-cli) may also sign in
with a code (RFC 8628, `device.ts`), for a computer with no browser: over SSH,
on a server, in a cloud agent. `boxel profile add --no-browser` asks
for it where the realm server offers OAuth sign-in, and the CLI switches to
it by itself over SSH or when no browser opens. The CLI asks for a device code, prints the secure origin's `device`
page and a user code (two groups of four consonants, as a confirmation code),
and polls the token endpoint. The user opens the page on any device, signs in
there, types the code, and sees the same consent as `authorize`; Allow
creates the grant and writes it into the device code, which the next poll
exchanges. Any other client is refused (`unauthorized_client`), and
registration drops the grant type, refusing a client that lists no grant type
Boxel serves it.

Someone can start a sign-in and send its code to a victim, who would sign the
sender's CLI in as themselves. So a code lasts 10 minutes, entering codes is
limited per user and per address, the provider never offers an address with
the code already in it (`verification_uri_complete`), the page reads the code
only from what is typed, and both the page and its consent tell the user to
enter only a code their own terminal shows. The library's own pages for
entering a code are never served: `/_oauth-provider/device` is not a route.

## Routes

| Route                                                  | Who calls it       | What it does                                                                                                                                                                     |
| ------------------------------------------------------ | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /.well-known/oauth-authorization-server`          | an app             | The authorization server's metadata (RFC 8414)                                                                                                                                   |
| `GET /.well-known/oauth-protected-resource/<path>`     | an app             | A resource's metadata (RFC 9728), named in its 401 challenge                                                                                                                     |
| `POST /_oauth-provider/reg`                            | an app             | Dynamic client registration (RFC 7591); no client secret is ever issued. Not served in the `pre-registered` mode                                                                 |
| `GET /_oauth-provider/auth`                            | the user's browser | Starts a flow; on success sends the browser to the interaction route, on a refusal to the authorize page with an error reference                                                 |
| `GET /_oauth-provider/interaction/:uid`                | the user's browser | Sends the browser to the secure origin's authorize page                                                                                                                          |
| `GET`/`POST /_oauth-provider/consent/:uid`             | the authorize page | The flow's details, and the user's Allow or Deny (answers a ticket); secure window session only. An answer it can't read ends the flow, with an error reference                  |
| `GET /_oauth-provider/interaction/:uid/finish?ticket=` | the user's browser | Finishes a decided flow, then the library's resume (`/_oauth-provider/auth/:uid`) sends the code                                                                                 |
| `GET /_oauth-provider/error/:reference`                | the authorize page | What went wrong with a flow that was refused; readable again until the reference expires (10 minutes)                                                                            |
| `GET /_oauth-provider/error/:reference/return`         | the user's browser | The error page's "Return to …": sends the error to the app's redirect URI and spends the reference                                                                               |
| `POST /_oauth-provider/device/auth`                    | an app (boxel-cli) | Device sign-in's start: answers a device code, a user code and the `device` page's address                                                                                       |
| `POST /_oauth-provider/device/lookup`                  | the device page    | The consent for the sign-in a user code names; secure window session only                                                                                                        |
| `POST /_oauth-provider/device/decision`                | the device page    | The user's Allow or Deny for a user code; secure window session only                                                                                                             |
| `POST /_oauth-provider/token`                          | an app             | Code exchange, device-code poll, and refresh                                                                                                                                     |
| `POST /_oauth-provider/token/revocation`               | an app             | Revocation (RFC 7009); either token of a grant ends the whole grant                                                                                                              |
| `GET /_oauth-provider/connections`                     | Connected apps     | The user's live grants whose code was exchanged; secure window session only                                                                                                      |
| `DELETE /_oauth-provider/connections/:grantId`         | Connected apps     | Ends one of the user's live grants; secure window session only                                                                                                                   |
| `POST /mcp`                                            | an MCP client      | Not served in the `pre-registered` mode. The MCP server (`@cardstack/mcp-server`), behind its controller; a tool outside the token's scopes is answered `403 insufficient_scope` |
| `GET`/`DELETE /mcp`                                    | an MCP client      | `405`: the MCP server is stateless, with no event stream and no session; no token is looked at                                                                                   |

The resources an access token may be used at are listed in `registry.ts`:
the MCP endpoint, `<issuer>/mcp`, and the Boxel API, identified by the issuer
itself. A resource's routes check the token through its controller, which
calls the one lookup (`lookup.ts`) and the one route-map check (`admitsRoute`).
A scope maps routes by name, never by method and path: a route that serves a
procedure by its descriptor's name, any other by the name `nameRoute` tags it
with (`lib/route-guards.ts`), each as a realm or a server route. The
controller matches the name of the route the router selected.
`tests/oauth-provider-route-reach.json` lists every registered route each
scope reaches; re-record it with `OAUTH_ROUTE_REACH_RECORD=1` after a
deliberate change and review its diff.
Both MCP scopes map `POST /mcp`, so a token with either reaches it. There the
MCP server (`@cardstack/mcp-server`, mounted by `handlers/handle-mcp.ts`)
checks each tool against the token's scopes (ADR 021 §1.3): it is told only
the caller's scopes, lists only the tools whose scope the token holds, and
refuses a request calling any other tool, which the realm server answers
`403 insufficient_scope` and logs as the controller does. That challenge
names the scopes the token holds plus the tool's, since a client signs in
again for exactly those and a new grant never adds to an old one. It is stateless,
with plain JSON, takes one JSON-RPC message per request (a batch is answered
`400`), and is served wherever the provider serves every resource, on
the issuer's host only. The Boxel API takes only pre-registered
clients, and its controllers are the realm server's session checks
(`jwtMiddleware`, `identifyFederatedCaller`) and each realm's request
authentication: its scopes map the realm and realm-server routes boxel-cli
calls, and every other route refuses its tokens as unknown. `boxel:read` also
maps the realm's automation views (`_automation-status`, `_automation-runs`,
`_automations`, `_automations-reading`, `_automation-webhooks`), and so does
what a tab token may read, since a card reads them while it renders: a direct
writer of the realm gets the answer, and any other caller the realm lets read
`meta.directWriter: false`. The realm server's automation routes
(`/_automation-run-log`, `/_automation-run-now` and the rest) stay unmapped.
`/_run-command` (`boxel:write`) and `/_capture` with its former names
(`boxel:read`) run code the app chose in a prerender tab, so for an OAuth
caller that tab holds tab tokens bound to the grant, never the user's sessions
(ADR 021 §1.5). An OAuth capture is published as a `capture-oauth` job, kept under the reader
`oauth:<user>`, and answered with its bytes and no URL: the GET `_capture/`
route stays unmapped. `/_prerender-module` stays unmapped too; the
connector's module check (`boxel_check` with `deep`) reaches its procedure in
process and renders under read-only `module-check` tab tokens its `/mcp` grant
bounds. `boxel:spend-credit` maps only the routes that spend
the user's AI credits, `/_request-forward` and `/_openrouter/chat/completions`,
which forward with a system key and charge the grant's user; no other scope
reaches them, and it reaches nothing else. boxel-cli asks for it only with
`--allow-ai-credits`. A command's tab token reaches those two routes too, when
its grant holds the scope; a capture's or a module check's never does. A call already upstream
when the grant ends finishes and is charged. `boxel:sign-in-as-you` maps only
`POST /_oauth-sign-in-token` (`handleOAuthSignInToken`), which answers an OAuth
token alone, never a session or a tab token: `{"for": "browser"}` gets a
single-use Matrix login token for the grant's user (one a minute per user, the
Matrix server's limit, refused as 429 `rate-limited`), `{"for": "session"}` a
realm-server session for the grant's user, which the realm server mints at the
default lifetime, a day; an app never gets a Matrix access token. Either signs
in as the user with everything the user can do, so consent marks the scope
with caution, and says that what it signs in outlives the grant: a browser
stays signed in until signed out there, and a session lasts until it expires
(ADR 021 §1.6). A grant whose user has no Matrix or Boxel account is answered
401 `signed-out`. boxel-cli asks for it on every sign-in where
discovery lists it. The `realm-auth` skill covers how those controllers judge
the caller, tab tokens included.

Lifetimes (`provider.ts`, `grants.ts`): an interaction and the library's
session last 10 minutes, a code 60 seconds. A grant lasts 30 days if the user
chose to keep the connection (renewing), else 60 minutes. An access token
lasts 10 minutes on a renewing grant and 60 on one that isn't, never past the
grant. Only a renewing grant gets a refresh token (and only for a client
registered for the `refresh_token` grant); it lasts as long as its grant, and
is rotated on every use. A used refresh token may be presented again within 30 seconds of its
first use (an app that retried), as long as no token its use issued has been
used yet; any other second use ends the grant (`reuse`).

## Tables

| Table                            | One row per                                                                                                                                   | Found by                         | Read-only role | Notes                                                                                                                                                                                                                                   |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `oauth_provider_dynamic_clients` | client that registered itself                                                                                                                 | `client_id`                      | yes            | `metadata` is its redirect URIs, grant types and name. A client ID metadata document is never stored; pre-registered clients are in code                                                                                                |
| `oauth_provider_objects`         | interaction, library session, authorization code, device code and its user code, consent decision and ticket, error reference, finish network | `kind`, SHA-256 of the value     | no             | Minutes long. The value is never stored, only its hash                                                                                                                                                                                  |
| `oauth_provider_grants`          | consent                                                                                                                                       | `id`                             | yes            | `user_id` (internal, not the Matrix ID), `client_id`, `resources` (resource to scopes approved), `renewing`, `expires_at`, `redirect_uri`, `exchanged_at`, `last_used_at` (written at most every 5 minutes), `ended_at`, `ended_reason` |
| `oauth_provider_tokens`          | access or refresh token                                                                                                                       | SHA-256 of the token (`id_hash`) | yes            | `kind`, `grant_id`, `resource`, `scope`, `expires_at`; a refresh token's `rotation`, `consumed_at`, `revoked_at`. Deleted when its grant ends                                                                                           |

`users.oauth_grants_revoked_at` is when the user's OAuth grants were last
revoked: a grant created at or before it is refused whether or not its row
was ended.

No row holds a token, code, verifier, ticket, interaction ID or error
reference readable (ADR 021 §1.2), and neither the request log, the
provider's channel nor Sentry names one. A grant ID, a user or a network
appears only as an event's pseudonym (The log channel).
`tests/oauth-provider-secrecy-test.ts` drives two whole connections with
known values and checks every `oauth_provider_*` table at each step, the
`realm:requests` and `boxel:oauth-provider` lines at info level, and Sentry.

So a value a user pastes can't be looked up as itself. Hash it on your own
machine, never in SQL, where it would land in shell history and, with
statement logging on, in Postgres's log: `read -rs t; printf %s "$t" |
sha256sum`, then `WHERE id_hash = decode('<hex>', 'hex')`. Ask for a value
only when nothing else will do, and treat a token a user pasted anywhere (a
support channel, say) as exposed: end its grant (below).

`ended_reason` is `user` (the user disconnected it, through the Connected
apps route), `client` (the app revoked a token), `reuse` (a code or a rotated
refresh token was used again, which ends the grant as a precaution),
`sessions-revoked` (the user's sessions were revoked, or their password
changed), `network` (its boxel-cli code was exchanged from another network
than the browser that allowed it, under `enforce`), or `operator` (ended by
hand, below). `operator` isn't one of the
code's `GrantEndReason` values: nothing reads `ended_reason` as a fixed set
today, but code that branches on it must allow for rows ended by hand.

A grant that ended or expired is kept 90 days, then the daily
`oauth-provider-cleanup` job deletes it with its tokens. It also deletes
expired objects and tokens, and a self-registered client 7 days after it
registered if it never connected, or 30 days after its last connection
ended; such a client must register again. Nothing depends on the cleanup
for correctness: an expired or ended row already reads as missing.
`OAUTH_PROVIDER_CLEANUP_CRON_SCHEDULE` (default `15 3 * * *`) and
`OAUTH_PROVIDER_CLEANUP_CRON_TZ` (default `America/New_York`) set when it
runs, in the worker's environment.

## Rate limits

Four limits, each read only when the provider is on; a value that doesn't
parse stops the server.

| Setting                                | Guards                                                         | Default                                                                                                    |
| -------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `BOXEL_OAUTH_CLIENT_RATE_LIMIT`        | registration, and a flow naming a new metadata-document client | `address=20/3600,network=100/3600,all=2000/3600,alert=500`                                                 |
| `BOXEL_OAUTH_AUTHORIZATION_RATE_LIMIT` | starting a flow, device sign-in's start included               | `address=30/600,network=150/600,all=2000/600,alert=1000`                                                   |
| `BOXEL_OAUTH_DEVICE_CODE_RATE_LIMIT`   | entering a user code on the device page (lookup and decision)  | `user=20/600,address=30/600,network=150/600,all=2000/600,alert=1000`                                       |
| `BOXEL_OAUTH_TOKEN_RATE_LIMIT`         | the token and revocation endpoints                             | `grant=60/60,address=60/600,network=300/600,all=3000/600,alert=1500` (all but `grant` count failures only) |

Each part is optional and `requests/windowSeconds`. `address` is the caller's
IPv4 address or IPv6 /64, `network` its IPv4 /24 or IPv6 /48 (`caller-limit.ts`),
and `user` the secure session's user. A device-code poll for a code nobody
has decided counts against that code, not as a failure: one poll each 5
seconds, and a faster one is answered `slow_down`. Past `alert` in the window, the server warns once a
while on the log channel and to Sentry, before the limit is reached.

## The log channel

Every line is on the `boxel:oauth-provider` logger. Most are plain text,
whose channel name is not part of the line, so in Loki you filter on the
line's own text (the `tail-logs` skill). The lines operators chart and
alert on are events instead (Events, below): one JSON line each, carrying
the channel name, the event's fields, and `message`, the same sentence a
plain line would have, so a text search still finds them. The channel name
is what `LOG_LEVELS` takes, e.g.
`LOG_LEVELS="boxel:oauth-provider=debug"` to also log each accepted token.
Request log lines (`realm:requests`) show the provider's paths with every
interaction ID, error reference and grant ID replaced by a label
(`/_oauth-provider/interaction/:uid`, `…/connections/:grantId`), and Sentry
gets the same.

A client is named by its ID, with one difference for a client ID metadata
document: the authorization, consent, revocation and `grant ended` lines name
it `metadata document on <host>`, while the token, `flow finished`, `flow
cancelled` and resource lines give its client ID URL in full. Some lines name
no client: `flow not finished`, `resume refused`, `token refused: <reason>,
resource …`, `grants ended` and the reuse lines. A token is never named; a
user, grant or network only by an event's pseudonym.

| Line                                                                                                                                                                                   | Level | Means                                                                                                                                                                                                                                                                                                                                                                   | Next                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OAuth provider on: issuer …, resources …` / `OAuth provider on (pre-registered clients only): …`                                                                                      | info  | Started with the provider on                                                                                                                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                                                                                                   |
| `client metadata document: outcome=… reason=… host=…`                                                                                                                                  | info  | A metadata-document client's document was downloaded, or failed to be                                                                                                                                                                                                                                                                                                   | `reason` says why; the `outbound-guard` skill for refused hosts                                                                                                                                                                                                                                                                     |
| `authorization started: resources …, client …`                                                                                                                                         | info  | A flow passed every check                                                                                                                                                                                                                                                                                                                                               | —                                                                                                                                                                                                                                                                                                                                   |
| `authorization given its resource from its scopes, client …`                                                                                                                           | info  | The app named no `resource`; the flow took it from the scopes                                                                                                                                                                                                                                                                                                           | —                                                                                                                                                                                                                                                                                                                                   |
| `authorization refused: <reason> (<error>), client …`                                                                                                                                  | info  | A flow was refused; the browser went to the authorize page's error, never the app's redirect (ADR 021 §1.8)                                                                                                                                                                                                                                                             | `reason` names the check (`authorization.ts`); fix the app's request. `unsupported-parameter` adds the parameters or prompts refused after a colon: a real client that needs one goes in `ACCEPTED_PARAMETERS` or `ACCEPTED_PROMPTS`, with a test                                                                                   |
| `authorization error from the library kept from the client: <error>, client …`                                                                                                         | warn  | The library raised an error on the authorization route that Boxel's checks didn't catch; it went to the error page (reason `library`) instead of the app's redirect                                                                                                                                                                                                     | Boxel's checks miss something the library refuses: add the check to `checkAuthorizationRequest`, with a test                                                                                                                                                                                                                        |
| `authorization refused by the limit: <reason>` / `…by the new-client limit`                                                                                                            | info  | Over a rate limit                                                                                                                                                                                                                                                                                                                                                       | Rate limits above                                                                                                                                                                                                                                                                                                                   |
| `authorization error returned to the client: <reason>, client …`                                                                                                                       | info  | An error was sent to the app's own redirect URI                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                                                                   |
| `resume refused (<error>)`                                                                                                                                                             | info  | The library's resume was asked for a flow Boxel hadn't finished                                                                                                                                                                                                                                                                                                         | A browser reloaded or replayed a step; the user starts over                                                                                                                                                                                                                                                                         |
| `consent shown: …` / `consent allowed: …, renew …` / `consent denied: …`                                                                                                               | info  | The authorize page read the flow, and the user's decision                                                                                                                                                                                                                                                                                                               | —                                                                                                                                                                                                                                                                                                                                   |
| `consent details unavailable: the account lookup failed: …`                                                                                                                            | error | Matrix couldn't answer who the user is; the page shows an error                                                                                                                                                                                                                                                                                                         | Synapse health                                                                                                                                                                                                                                                                                                                      |
| `consent refused: unreadable decision, flow ended: …`                                                                                                                                  | info  | The authorize page sent an answer the provider couldn't read; the flow was ended, and the page's "Return" sends the app `server_error`                                                                                                                                                                                                                                  | The page and the realm server disagree on the decision's shape: check that both were deployed from the same revision                                                                                                                                                                                                                |
| `flow finished: allowed, client …, renewing …` / `flow finished: denied, client …`                                                                                                     | info  | The browser came back with its ticket, and the app was sent its code or `access_denied`                                                                                                                                                                                                                                                                                 | —                                                                                                                                                                                                                                                                                                                                   |
| `flow not finished: <reason>` / `flow cancelled: client …`                                                                                                                             | info  | The finish step refused, and the browser got the expired-request page; or the user cancelled (`?cancel=1`)                                                                                                                                                                                                                                                              | `no-interaction`: over 10 minutes, or another browser. `no-ticket`/`ticket-mismatch`: a spent or wrong ticket. `deleted-client`: the cleanup deleted the client mid-flow. Others in `finish.ts`                                                                                                                                     |
| `device authorization started: resource …, client …` / `device authorization refused: <reason>, client …`                                                                              | info  | Device sign-in's start passed Boxel's checks, or was refused (`unsupported-parameter`, `client-not-allowed`, `unknown-resource`, `missing-scope`, `unknown-scope`); `client` is named only when pre-registered                                                                                                                                                          | Fix the app's request                                                                                                                                                                                                                                                                                                               |
| `device code entered: …` / `device consent allowed: …, renew …` / `device consent denied: …`                                                                                           | info  | The device page looked a code up, and the user's decision                                                                                                                                                                                                                                                                                                               | —                                                                                                                                                                                                                                                                                                                                   |
| `device consent unavailable: the account lookup failed: …`                                                                                                                             | error | Matrix couldn't answer who the user is when the device page looked a code up; the page shows an error                                                                                                                                                                                                                                                                   | Synapse health                                                                                                                                                                                                                                                                                                                      |
| `device code refused: <state>`                                                                                                                                                         | info  | A typed code was `unknown`, `expired` or already `decided`                                                                                                                                                                                                                                                                                                              | Many `unknown` from one user: someone guessing; the limit holds them                                                                                                                                                                                                                                                                |
| `device code refused by the limit: <reason>` / `device authorization refused by the limit: <reason>`                                                                                   | info  | Over the device-code entry limit, or the authorization limit                                                                                                                                                                                                                                                                                                            | Rate limits above                                                                                                                                                                                                                                                                                                                   |
| `device code reused, client …` / `token refused: slow_down, client …`                                                                                                                  | info  | A device code was exchanged again (its grant is ended, `reuse`), or an app polled faster than every 5 seconds                                                                                                                                                                                                                                                           | —                                                                                                                                                                                                                                                                                                                                   |
| `token issued: client …` / `token refreshed: client …`                                                                                                                                 | info  | A code exchange or refresh succeeded. A pre-registered app on the user's computer adds `network <match>` to its exchange: `same` (the network whose browser allowed the flow), `other` (another network of the same address family), `other-family` (IPv4 against IPv6, which says nothing either way), or `unknown` (nothing recorded, or an address couldn't be read) | `network other` where the user didn't start the sign-in: the paste attack. End the grant (Ending connections below). Where they did, a VPN or proxy covering only one of the browser and the app, or the app on another machine than the browser (a development container, a cloud workspace, SSH with the callback port forwarded) |
| `token refused: <error>, client …`                                                                                                                                                     | info  | The token endpoint refused an exchange or refresh (`invalid_grant`, `invalid_client`, …). `, network other` after it: a boxel-cli code exchanged from another network than the browser that allowed it, refused under `enforce` (Clients)                                                                                                                               | `invalid_grant` after a while: the grant ended or expired; read the grant row                                                                                                                                                                                                                                                       |
| `token not stored: grant ended`                                                                                                                                                        | info  | A token was being issued as its grant ended; the request fails                                                                                                                                                                                                                                                                                                          | —                                                                                                                                                                                                                                                                                                                                   |
| `token refreshed: grace window`                                                                                                                                                        | info  | A used refresh token was presented again within its 30-second grace                                                                                                                                                                                                                                                                                                     | Normal for an app that retried                                                                                                                                                                                                                                                                                                      |
| `authorization code reused, client …` / `refresh token reused, client …`                                                                                                               | info  | A spent code, or a used refresh token outside its grace, came back: the grant is ended (`reuse`)                                                                                                                                                                                                                                                                        | The app mishandles tokens, or a token leaked; the user connects again                                                                                                                                                                                                                                                               |
| `revocation refused: <error>, client …`                                                                                                                                                | info  | The revocation endpoint refused the request                                                                                                                                                                                                                                                                                                                             | —                                                                                                                                                                                                                                                                                                                                   |
| `grant ended: <reason>, client …`                                                                                                                                                      | info  | One grant ended: `user`, `client`, `reuse`, `network` (a boxel-cli code exchanged from another network, under `enforce`), or `sessions-revoked` when a lookup ends a grant a revocation covered                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                                                                   |
| `grants ended: sessions-revoked, <count>`                                                                                                                                              | info  | A session revocation or password change ended the user's grants                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                                                                   |
| `token accepted: resource …, client …, <ms>ms`                                                                                                                                         | debug | A resource accepted a token                                                                                                                                                                                                                                                                                                                                             | —                                                                                                                                                                                                                                                                                                                                   |
| `token refused: <reason>, resource …, <ms>ms`                                                                                                                                          | info  | A resource refused a token: `unknown`, `expired`, `wrong-resource`, `revoked`                                                                                                                                                                                                                                                                                           | Tracing below                                                                                                                                                                                                                                                                                                                       |
| `token refused: not in the header, resource …`                                                                                                                                         | info  | A token sent in the query string or a form body, answered 400 `invalid_request`. A request with no token at all logs nothing (401 with the challenge)                                                                                                                                                                                                                   | The app must send `Authorization: Bearer`                                                                                                                                                                                                                                                                                           |
| `token refused: route not mapped, …` / `token refused: insufficient scope, …` / `token refused: insufficient scope for tool <tool>, …`                                                 | info  | A route no scope maps (401, as an unknown token), or a scope the grant lacks (403 `insufficient_scope`)                                                                                                                                                                                                                                                                 | `insufficient scope`: the user consents again for the scopes the challenge names, which are the token's plus the ones that would admit the route, so the new grant keeps what the old one had; a challenge naming none means no sign-in can help. A refused tool is also a `tool-call` line on `boxel:mcp`                          |
| `token refused: not in the header, Boxel API` / `token refused: route not mapped, Boxel API, <route>, client …` / `token refused: insufficient scope, Boxel API, <route>, client …`    | info  | The same refusals at a realm-server route behind `jwtMiddleware` or `identifyFederatedCaller`                                                                                                                                                                                                                                                                           | `route not mapped`: the app called a route the Boxel API doesn't cover, which is by design for keys, secure sessions, token minting and permissions                                                                                                                                                                                 |
| `OAuth token refused for <method> <url>, client …: <why>`                                                                                                                              | info  | A realm refused a Boxel API token: `not in the header` (400), `route not mapped` (401), `insufficient scope` or `requires <permission>, scopes allow …` (403), `it can't assume another user` (401)                                                                                                                                                                     | As above; a lookup refusal logs `token refused: <reason>` first                                                                                                                                                                                                                                                                     |
| `tab token accepted: resource …, client …, <ms>ms`                                                                                                                                     | debug | A Boxel API controller accepted a tab token after checking its grant                                                                                                                                                                                                                                                                                                    | Nothing to do                                                                                                                                                                                                                                                                                                                       |
| `tab token refused: <reason>, resource …, <ms>ms`                                                                                                                                      | info  | A tab token's grant failed the grant checks: `unknown` (no such grant, or one for another user) or `revoked` (ended, expired, covered by a revocation of the user's grants, or not holding the resource the token names)                                                                                                                                                | The app was disconnected while its command or capture ran; the command fails on its next call                                                                                                                                                                                                                                       |
| `tab token refused: expired`/`invalid`, Boxel API (`realm-server:multi-realm-authorization`) and `OAuth tab token not accepted for <method> <url>, judged as a session: <why>` (realm) | info  | A tab token that wasn't admitted. Federated: past its lifetime, or signed under another key. Realm: `expired`, `did not verify`, `malformed`, `minted for another realm`, `names a resource this realm doesn't admit tab tokens for` or `its grant was refused`; the request is then judged as one whose session doesn't verify                                         | `expired` on a long command: it ran past one prerender request's time limit                                                                                                                                                                                                                                                         |
| `tab token refused: a capture tab token on a route that spends credits, <resource>` (`Boxel API`, or another resource's URL), or `a module-check tab token`                            | info  | A capture's or module check's tab token reached `/_request-forward` or the OpenRouter passthrough, which admit only a command's                                                                                                                                                                                                                                         | A card rendered in a capture, or a module loaded by a module check, tried to spend credits; nothing to do                                                                                                                                                                                                                           |
| `tab token refused: names resource …, which no tab token may name`                                                                                                                     | info  | A tab token that verified but names a resource the registry doesn't declare                                                                                                                                                                                                                                                                                             | Shouldn't happen: only this server mints tab tokens. A realm server whose registry differs from the one that minted it (a deploy mid-way, `pre-registered` mode refusing an `/mcp` tab token)                                                                                                                                       |
| `request refused: form body over … bytes, resource …`                                                                                                                                  | info  | A form body too large for the controller to read a token from (413)                                                                                                                                                                                                                                                                                                     | —                                                                                                                                                                                                                                                                                                                                   |
| `<endpoint> request refused: rate limit, …` / `…unknown address`                                                                                                                       | info  | Token or revocation endpoint over its limit (429), or the caller's address couldn't be read (403)                                                                                                                                                                                                                                                                       | `unknown address` for every caller: check the realm server's client-address settings against the load balancer                                                                                                                                                                                                                      |
| `<endpoint> request refused: rate limit unavailable`                                                                                                                                   | warn  | The rate-limit store failed; requests are answered 503 `temporarily_unavailable`                                                                                                                                                                                                                                                                                        | The `rate-limit-store` skill                                                                                                                                                                                                                                                                                                        |
| a limit's alert (names the limit and its window)                                                                                                                                       | warn  | Traffic past `alert`; also sent to Sentry                                                                                                                                                                                                                                                                                                                               | Look for one client or network behind it                                                                                                                                                                                                                                                                                            |
| `failed to record a flow's network: …` / `failed to read a flow's network: …`                                                                                                          | error | The finish or the exchange couldn't write or read the finish network; the flow or exchange went on, logged as `network unknown`                                                                                                                                                                                                                                         | Database health                                                                                                                                                                                                                                                                                                                     |
| `failed to mark a grant exchanged: …`                                                                                                                                                  | error | The code exchange succeeded but `exchanged_at` wasn't written; the token was stored, and the cleanup counts a grant with tokens as exchanged                                                                                                                                                                                                                            | Database health                                                                                                                                                                                                                                                                                                                     |
| `OAuth provider error`                                                                                                                                                                 | error | The library raised something Boxel didn't handle                                                                                                                                                                                                                                                                                                                        | The Sentry event                                                                                                                                                                                                                                                                                                                    |

### Events

`lib/oauth-provider/events.ts` (`logOAuthEvent`). Each event line is
`{"channel":"boxel:oauth-provider","event":…, …fields, "message":…}`, and
the table above gives each one's `message`.

| `event`                            | Logged by                                                                                                                            | Fields                                                                                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorization-refused`            | `authorization refused: …`, `device authorization refused: …`                                                                        | `reason`, `error`, `client`, `network`, `flow` `device` for device sign-in, and `confirmationCode` on a `confirmation-code` refusal (below) |
| `consent`                          | `consent allowed` / `consent denied`, `device consent allowed` / `device consent denied`                                             | `outcome`, `client`, `user`, `network`, `renew`, `flow` `device` for device sign-in                                                         |
| `device-code-refused`              | `device code refused: <state>`                                                                                                       | `reason` (`unknown`, `expired`, `decided`), `user`, `network`                                                                               |
| `token-issued` / `token-refreshed` | `token issued` / `token refreshed`                                                                                                   | `client`, `grant`, `networkMatch` (below), and `user` on `token-issued`                                                                     |
| `token-refused`                    | `token refused: <error>, client …` (the token endpoint), `slow_down` included                                                        | `error`, `client`, `network`, and on a network refusal `networkMatch` with the `grant` it ended and its `user`                              |
| `reuse`                            | `authorization code reused, client …`, `device code reused, client …`, `refresh token reused, client …`                              | `what`, `grant`, the grant's `client` and `user`, `network` when known                                                                      |
| `grant-ended`                      | `grant ended: …`                                                                                                                     | `reason`, `client`, `grant`, `user`                                                                                                         |
| `grants-ended`                     | `grants ended: sessions-revoked, …`                                                                                                  | `reason`, `count`, `user`                                                                                                                   |
| `resource-refused`                 | `token refused: <reason>, resource …`, route-not-mapped and insufficient-scope refusals, and a realm's refusals of a verified caller | `reason`, `resource`, and for a verified caller `client`, `grant`, `user`, `route`                                                          |
| `rate-limit-alert`                 | a limit's alert                                                                                                                      | `limit`, `alertMark`, `refusedAt`, and `windowSeconds` for a limit that refills (below)                                                     |

`resource-refused` reasons are the lookup's (`unknown`, `expired`, `revoked`,
`wrong-resource`) and a verified caller's (`route-not-mapped`,
`insufficient-scope`, `assume-user`). A realm reports its refusals through
`RealmOAuthResource.refused`, so they appear here with `resource` `Boxel
API`, beside the realm's own `OAuth token refused for …` line with the URL. A
tab token from another resource's grant (an `/mcp` capture's) is refused under
that resource's URL instead, in this event and in `token refused: …` lines.

A verified caller's refusal names the route it was refused at in `route`
(`refusedRoute` in `events.ts`): the method and the path pattern its router
registered, never the URL. A realm-server route is `GET /_user`, a realm
route is `GET <realm>/_automation-runs` (the realm's own pattern, as
registered, after `<realm>`: the card routes are regular expressions such as
`POST <realm>/.*`, and the fallback serve is `<realm>*`), an `/mcp` tool is
`MCP <tool>`, and a call that reached no router route is `<method> (no
route)`, or `<method> <realm> (no route)` in a realm (a tab token at a
capture). A realm route is named without its MIME type, so the realm routes
that share a pattern count as one route. The lookup's refusals come before
any route is judged and carry no `route`.

A `confirmation-code` refusal's `confirmationCode` says what was wrong with
the code, never the code: `missing` from boxel-cli on the user's computer,
which must send one (a boxel-cli older than the code), `malformed`, or
`unexpected` from any other app, which never sends one.

A `rate-limit-alert`'s `limit` names the limit that warned:
`flows-started` (`BOXEL_OAUTH_AUTHORIZATION_RATE_LIMIT`, browser and device
sign-ins alike), `device-codes-entered` (`BOXEL_OAUTH_DEVICE_CODE_RATE_LIMIT`),
`failed-token-requests` (`BOXEL_OAUTH_TOKEN_RATE_LIMIT`), `new-clients`
(`BOXEL_OAUTH_CLIENT_RATE_LIMIT`), `unconnected-clients` (the cap on
registered clients that never connected), `account-setups`
(`BOXEL_ACCOUNT_SETUP_LIMIT`, Boxel accounts set up for the first time) or
`realm-downloads` (`ANONYMOUS_DOWNLOADS` in `handlers/handle-download-realm.ts`,
realms downloaded without signing in). `alertMark` is where it warns and
`refusedAt` where it refuses everyone, or for `realm-downloads` everyone who
isn't signed in.

`networkMatch` is how a boxel-cli code exchange's network compares with the
network of the browser that consented (`network-binding.ts`): `same`,
`other`, `other-family` or `unknown`. Only a code exchange by a
pre-registered app on the user's computer carries it; a refresh, or another
client's exchange, has none. Under `enforce`, an exchange with `other` is
refused instead, as a `token-refused` event with `error` `invalid_grant` and
`networkMatch` `other`. The event names neither network.

`user`, `grant` and `network` are pseudonyms of 16 hex characters. They
count and group without naming anyone. A `user` or `grant` is the start of
the SHA-256 of `users.id` or the grant ID, which are random, so nothing
works back from it. To find the row behind one, in a read-only session:

```sql
SELECT id, matrix_user_id FROM users
 WHERE left(encode(sha256(id::text::bytea), 'hex'), 16) = '<user>';
SELECT id, client_id, created_at, ended_at, ended_reason FROM oauth_provider_grants
 WHERE left(encode(sha256(id::bytea), 'hex'), 16) = '<grant>';
```

Both scan the table; that is fine for an investigation, not for a
dashboard. ADR 021 §1.7 allows a network in a log line only as this keyed
pseudonym. A `network` is an HMAC of the network the rate limits group a
caller by (IPv4 /24, IPv6 /48), keyed from the realm server's secret seed
(`networkPseudonym`): there are few enough /24s to hash every one, so a
plain hash would name the network. Compare a network with the pseudonyms of
other events; only code holding the seed can name one.

## Alerts

The OAuth Provider dashboard (`boxel-oauth-provider`) charts the events:
connections made and ended, consents, refusals by reason, the signs of misuse
below, and active grants by client from `oauth_provider_grants`.
`packages/observability/provisioning/alerting/oauth-provider-group.json`
alerts on them in every environment, each to the Techops contact point. Each
alert's description says what to do; in short:

| Alert                                                 | Fires on                                                                                                                                                                                | One email per                       | First look                                                                                                                                                                                                                                         |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OAuth code or refresh token reused                    | any `reuse` in 5 minutes                                                                                                                                                                | app and what was reused             | The grant is already ended. The email counts the users: one user is most likely a copied token, several users of one app is that app's bug                                                                                                         |
| OAuth flows refused for their confirmation code       | 5 `authorization-refused` `confirmation-code` from one network in 15 minutes                                                                                                            | network, app and `confirmationCode` | `missing`: a boxel-cli older than the code. `malformed`, or `unexpected` from another app: a script imitating boxel-cli's sign-in                                                                                                                  |
| OAuth consents denied in a burst by one user          | 5 denied consents by one user in 15 minutes                                                                                                                                             | user and app                        | Someone sending the user sign-in links they didn't ask for; for boxel-cli, someone else's links (the paste attack)                                                                                                                                 |
| OAuth consents denied in a burst from one network     | 5 denied consents from one network in 15 minutes                                                                                                                                        | network and app                     | Several users: links sent to many people on one network. One user: the by-user alert                                                                                                                                                               |
| boxel-cli codes exchanged from another network        | 3 `token-issued` or `token-refused` with `networkMatch` `other` in 30 minutes                                                                                                           | app                                 | The email counts the users: several is the paste attack, one is their own setup (dev container, SSH, VPN)                                                                                                                                          |
| One OAuth connection probing routes                   | 20 or more `route-not-mapped`, `insufficient-scope` or `assume-user` refusals of one grant in 15 minutes, on 10 different `route`s or on 2 or more `route`s each refused at least twice | grant                               | An app exploring the API, or a stolen token; end the grant. For boxel-cli, first check whether a command or a script using its library calls those routes                                                                                          |
| One OAuth connection refused repeatedly on one route  | 20 such refusals of one grant in 15 minutes, all on one `route` apart from single stray refusals                                                                                        | grant, route and reason             | Follows the reason. `route-not-mapped` or `insufficient-scope`: a route-map gap, a missing scope or an app bug, not misuse (for boxel-cli, fix `registry.ts` or the scopes it asks for; don't end the grant). `assume-user`: misuse; end the grant |
| One user gaining many OAuth grants                    | 10 allowed consents by one user in 30 minutes                                                                                                                                           | user and app                        | boxel-cli: a script re-running `boxel profile add`. Another app: something driving the user through consent                                                                                                                                        |
| OAuth provider traffic past a rate limit's alert mark | any `rate-limit-alert` in 5 minutes                                                                                                                                                     | `limit`                             | The email names the limit and what reaching it means; the settings are in Rate limits above. Also in Sentry                                                                                                                                        |
| OAuth provider error                                  | any `OAuth provider error` line in 5 minutes                                                                                                                                            | —                                   | The Sentry event                                                                                                                                                                                                                                   |

Each alert's email carries only its description, so the description names
what decides the next step (the app, how many users, the route, the
reason, the limit) and gives one verdict for it. A count the description
can't hold, the dashboard lists: the email's link opens a table of the
alert's events ("Codes and refresh tokens reused, by app and user",
"Flows refused for their confirmation code, by network and app", "Consents
denied, by user, network and app", "boxel-cli sign-ins finished from another
network"). For the two route alerts, put the grant from the email in the
dashboard's Grant box: "Connections refused most, by route" and "Routes
refused most" then show only that connection. Without it, "Routes refused
most" shows which routes every connection is refused at, which is where a
route-map gap shows first.

The probing and repeated-route alerts split one connection's refusals
between them: both need 20 or more in 15 minutes, and then 2 or more routes
refused at least twice each, or 10 or more different routes, are probing;
otherwise it is repeated-route, on the one route refused more than once. So
nothing below 20 alerts, every burst of 20 gets one of the two, and one
connection gets one of them at a time. A route refused only once doesn't
count as a second route, so a few stray refusals don't turn a repeated route
into probing, while a sweep of many routes once each still is probing.

The consent and grant-growth alerts fire on the user's or network's total,
and send one email per app. An app with less than the threshold on its own
gets an email saying the burst is across apps, and to ask the user, not one
blaming that app. A
realm route
(`<realm>`) counts once across all realms, so a call tried on many realms is
one route too; the repeated-route email says so.

An event without the field an alert reads (a `reuse` whose grant couldn't
be read has no `client` or `user`; a refusal from code older than `route`
has none) still alerts. The email says the field isn't named and gives the
advice that doesn't need it; a count of users covers only the events that
name one, and says so. A refusal without `route` counts toward the 20 but
never as a route of its own.

The alerts tell our own client from others by its client ID, `boxel-cli`,
written in their text: a client added to `pre-registered-clients.ts` is
added to the rules' descriptions too.

Device sign-in's decisions are `consent` events too, and a reused device
code is a `reuse`, so the consent, grant and reuse alerts count them with the
authorize page's. The thresholds are first guesses, to tune once real traffic
shows what normal looks like. A query Loki fails to run sends the rule's
`DatasourceError` alert to the same place.

## Tracing a failed connection

Ask the user for the app's name, roughly when, and what they saw. Never ask
for a token or the URL they were sent to.

1. **Is the provider on?** `OAuth provider on:` at the last start, and
   `GET /.well-known/oauth-authorization-server` answers 200.
2. **Did the app register?** A pre-registered client (boxel-cli) always is;
   skip to step 3. For a self-registered client, its row in
   `oauth_provider_dynamic_clients` (by `metadata->>'client_name'` and
   `created_at`). A client deleted by the cleanup is refused as unknown until
   it registers again. For a metadata-document client, the
   `client metadata document:` line.
3. **Did the flow start?** `authorization started` or `authorization
refused: <reason>` near the time. The user saw "Something went wrong" on
   the authorize page for a refusal; `reason` is the check.
4. **Did the user decide?** `consent shown`, then `consent allowed`/`denied`.
   Shown but no decision: the user left, or the page failed (the
   `secure-origin` skill).
5. **Did it finish?** `flow finished: allowed`, or `flow not finished:
<reason>`. A finish more than 10 minutes after the start fails: the
   interaction expired.
6. **Did the app exchange the code?** `token issued`, or `token refused:
<error>`. A code lasts 60 seconds, needs the same `redirect_uri` and the
   PKCE verifier that matches the challenge. The grant row has
   `exchanged_at` once it did. For boxel-cli, `network other` on the
   `token issued` line means the code was exchanged from another network than
   the browser that allowed it: ask whether the user started the sign-in.
   Under `enforce`, that exchange is refused instead, as `token refused:
invalid_grant, client boxel-cli, network other` with `grant ended: network`.
   If the user did start it, their browser and boxel-cli leave by different
   networks: they sign in with `boxel profile add --no-browser`.
7. **Does the call fail?** `/mcp` and the Boxel API's routes serve calls (see
   Routes), only where the provider is on. A call either refuses logs `token
refused: <reason>, resource …`. The lookup checks the grant before the
   token:
   - `unknown`: no such token. Usually its grant ended, which deletes its
     tokens: go to step 8. Suspect a token from another environment only
     when the user's grant is live.
   - `revoked`: the grant expired (a grant that isn't renewing does after 60
     minutes), was created at or before the user's revocation cutoff (this
     lookup then ends it), or no longer holds the resource.
   - `expired`: the token passed its own expiry while its grant is live. On
     a renewing grant the app should have refreshed; a grant that isn't
     renewing has no refresh token.
   - `wrong-resource`: the token was issued for another resource (its
     `resource` column).

   A call to `/mcp` the controller admitted is a tool call from there on: a
   refusal, error or slow answer is on its `tool-call` line on `boxel:mcp`,
   which the `mcp-diagnosis` skill follows to the realm's procedures and
   policy.

8. **Did it stop later?** The user's grants, newest first:

```sql
SELECT g.id, g.client_id, g.created_at, g.expires_at, g.renewing,
       g.exchanged_at, g.last_used_at, g.ended_at, g.ended_reason,
       g.created_at <= u.oauth_grants_revoked_at AS revoked_by_cutoff
  FROM oauth_provider_grants AS g JOIN users AS u ON u.id = g.user_id
 WHERE u.matrix_user_id = '@example-user:example.com'
 ORDER BY g.created_at DESC;
```

An ended or expired grant doesn't come back: the user connects the app
again. A grant that wasn't renewing ends after 60 minutes by design.

A device sign-in has no browser flow to follow in steps 3–6: look for
`device authorization started`, then `device code entered` and `device consent
allowed`/`denied`, then `token issued`. A user code typed more than 10 minutes
after the CLI printed it is refused as `expired`, and the CLI says to start
again. Its grant has no `redirect_uri`.

## Ending connections

- **The user, one app**: the secure origin's Connected apps page, which calls
  `DELETE /_oauth-provider/connections/:grantId`. The route needs the user's
  own secure window session, so an operator can't call it for them.
- **An operator, every app of a user**: revoking the user's sessions
  (`POST /_grafana-revoke-user-sessions?user=<matrix id>`, or the Users
  dashboard's button) also sets `users.oauth_grants_revoked_at` and ends
  every grant with `sessions-revoked`, and so does a password change (the
  `realm-auth` and `secure-session` skills). Grants made afterwards work.
- **An operator, one grant**: by hand, with a database session that can
  write (the read-only role can't). End the grant and delete its tokens,
  as `endGrant` does, in this order:

```sql
UPDATE oauth_provider_grants
   SET ended_at = now(), ended_reason = 'operator'
 WHERE id = '<grant id>' AND ended_at IS NULL;
DELETE FROM oauth_provider_tokens WHERE grant_id = '<grant id>';
```

Ending a grant by hand writes no `grant ended` line. The app's next
refresh shows as `token refused: invalid_grant, client …`, and its next
call as `token refused: unknown, resource …`.

## Rotating keys

**`cookieKeys`** sign the library's cookies, which carry a flow from its
start to its finish (10 minutes at most). The first key signs; every key
verifies. Every replica must hold the same list.

During a rolling deploy, old and new replicas serve together, so a key
must verify everywhere before any replica signs with it:

1. Add the new key at the end of the list, where it only verifies, and
   deploy.
2. Once every replica runs that list, move the new key to the front and
   deploy.
3. Once every replica runs that list and 10 minutes have passed, remove the
   old key and deploy.

Skipping a step only fails flows in progress, those that cross replicas
during the rollout: their users see the authorize page's error and start
again. No connection is affected.

**`jwks`** is the library's own signing key set. Nothing the provider issues
is signed (tokens are opaque) and the library's key route isn't served, so
no app ever sees it: it is set only so the library doesn't fall back to the
development keys it ships. Replace it in one deploy with a new key (an RSA
private JWK with `kid`, `use: "sig"`, `alg: "RS256"`, as
`scripts/oauth-provider-dev-config.ts --new` makes).

Both live in the one `BOXEL_OAUTH_CONFIG` value, so a step above is: write the
whole new value to the environment's parameter, then force a new deployment.
To edit the list of `cookieKeys` without the keys ever being shown, read the
parameter with decryption and pipe it through `jq` back into
`put-parameter --overwrite --value file:///dev/stdin`.

## Tests

All in `packages/realm-server/tests/`, named `oauth-provider-*-test.ts`, one
per endpoint or concern (registration, authorization, consent, finish,
token, token-lookup, revocation, connections, cleanup, discovery, client
checks, client metadata, mock client, mcp). `oauth-provider-mcp-test.ts`
covers `/mcp` end to end, with the MCP SDK's own client and a test-only tool
(`mcpTestTools`). `mintOAuthToken` (`tests/helpers/oauth-provider-flow.ts`)
stores a token without running a flow. `oauth-provider-secrecy-test.ts` is
the whole-connection secrecy check: every table at each step, the
request log and the provider's channel at info level, and Sentry. `tests/helpers/oauth-provider-flow.ts`
drives each step; `tests/helpers/oauth-provider-secrets.ts` captures logs and
Sentry (`telemetryDuring`) and checks values against them
(`assertNoSecrets`). An endpoint test that hands out a new kind of value
adds it to its own secrecy check and to the whole-connection one.
`tests/helpers/oauth-provider-events.ts` reads event lines from captured
logs (`oauthEvents`, `readableMessage`); a test of a new event asserts its
fields through it, and that no grant ID, user ID or Matrix ID is on the
line.
