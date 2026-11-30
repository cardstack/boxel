---
name: oauth-connections
description: Operate and diagnose Boxel signing in to outside vendors (GitHub, Google and others) as their OAuth client — outside apps signing in to Boxel is the other direction, in the `oauth-provider` skill. Covers OAuth clients and connections — the `oauth-client` and `oauth-connection` key kinds, the `oauth_clients`, `platform_oauth_clients` (and its `platform_oauth_client_history`), `oauth_connections` and `oauth_connect_requests` tables, connecting through a client from the secure window (`/_oauth/connections`, the vendor's redirect back to `/_oauth/callback`), how access tokens are minted and refreshed in memory, and what each refresh error means — `credential-rejected` with `meta.reason` `rejected` (`invalid_grant`), `needs-admin` (`invalid_client`, or a client deleted, unshared or suspended) and `unavailable` (5xx, timeouts, `temporarily_unavailable` after retries). Also how an automation run with nobody online refreshes and retries (`unavailable` asked again after pauses, `rejected` and `needs-admin` ending the run and recording the credential on it, a vendor's 401 to a minted token asked once more) and who is told (`automationCredentialNotices`). Also the platform's own clients (`boxel realm-server keys --kind oauth-client`, `/_platform-oauth-clients`), the Boxel (read-only) GitHub App among them — its GitHub settings, who administers it, rotating its secret and installing it in an organization — and why a token endpoint is never a grant's destination. Use when a user reports a connection that stopped working, a Reconnect they're asked for, a client every teammate's connection broke on, a sign-in that comes back with an error, when adding or rotating a platform client, or when changing `lib/oauth.ts`, `handlers/handle-oauth.ts` or `lib/outbound/token-endpoints.ts`.
---

# OAuth clients and connections (operators)

This skill is Boxel as an OAuth **client**: Boxel signs in to an outside
vendor for a user. Boxel as an OAuth **provider**, where an outside app signs
in to Boxel, is the `oauth-provider` skill; the two share no tables, routes
or tokens.

Many APIs authenticate a person by OAuth. Two kinds of key carry it:

- An **OAuth client** (`oauth-client`) is an app registered with a vendor. Its
  key value is the client secret; `oauth_clients` holds the client id, the
  grant (`authorization_code`, for people to sign in through, or
  `client_credentials`, which mints tokens with no person), the authorization
  and token endpoints, the scopes, how it authenticates at the token endpoint
  (`client_secret_post` or `client_secret_basic`) and the API hosts it serves.
  A client is shared into a realm like any key, so a realm's writer registers
  one app and each teammate connects their own account through it.
- An **OAuth connection** (`oauth-connection`) is one person's sign-in through a
  client. Its key value is the refresh token, or, for a vendor that issues none,
  the access token itself (`oauth_connections.token_kind`). It is a personal
  key: its owner approves operations to use it, and its tokens go only under its
  own grants.

Boxel's own clients — the **platform clients**, such as the read-only GitHub
App — are rows of `platform_oauth_clients`, with their secret sealed on the row
(field `platform_oauth_clients.secret`, bound to the row and its token
endpoint). Connect mode offers them to everyone.

The code is `packages/realm-server/lib/oauth.ts` (clients, connecting, minting)
and `handlers/handle-oauth.ts` (routes). Keys, grants and tickets are as the
`user-keys` skill describes; bindings as the `key-bindings` skill does.

**For GitHub, a client must be a GitHub App, not an OAuth App.** An OAuth App's
only scope that reaches private repositories, `repo`, can also write.

## Connecting

1. The secure window's `connect` page lists the clients a person may use
   (`GET /_oauth/clients?realm=&destination=`): the platform's (each with its
   `name`), the authorization-code clients shared into the realm (to anyone
   who can read it) and their own, each with the scopes it asks for. With a
   destination, only clients whose API hosts cover it. A client's secret and
   owner are never in the answer.
2. The window mints a key write ticket (`add`, or `replace` of the connection
   for a reconnect) and posts `POST /_oauth/connections` with its own secure
   session. The realm server spends the ticket, stores a connect request (the
   SHA-256 of a random `state`, who it is for, the client, the name; 10
   minutes), and answers with the vendor's authorization URL: `client_id`,
   `redirect_uri` (`<realm server>/_oauth/callback`, always the server's own),
   `state`, `scope` and an S256 PKCE challenge. The verifier is derived from
   the state with the realm secret seed, so nothing stored could finish the
   sign-in.
3. The vendor sends the person back to `GET /_oauth/callback?code&state`.
   The callback finishes nothing: it sends the window on to the secure
   origin's `connected` page with the code and `state` in the URL fragment,
   which never reaches a server. That page finishes the sign-in with its own
   secure session (`POST /_oauth/connections/complete`), and the realm server
   spends the request only for **the user who started it**, before it
   expires, then exchanges the code at the client's token endpoint and stores
   the connection. A sign-in link one person started and another approved at
   the vendor therefore never puts the second person's account under the
   first's. **No token ever passes through a browser**; only the one-use code
   does, and it is useless without the PKCE verifier and client secret.

From the terminal, `boxel keys add <name> --kind oauth-client …` adds a
client, `boxel keys clients [--realm]` lists the same connectable clients
(a platform client by its `name`, as `platform:<name>`), and
`boxel keys connect <name> --client …` signs in through one without the
browser holding a session of its own. The CLI listens on a loopback port and
starts the sign-in (step 2) with its own secure session, naming that listener
as `cli: {port, state}` (only a CLI session may name one, 400 otherwise); the
sign-in in progress records it (`oauth_connect_requests.cli_port`,
`cli_state`). In step 3 the callback reads it back by the `state` and adds
`cli_port` and `cli_state` to the `connected` page's fragment. The page then
finishes nothing and needs no session: once the user presses **Continue in
the terminal** it posts the code and `state` (or `oauth_error`) to the
listener, and the CLI finishes the sign-in with
`POST /_oauth/connections/complete` under its own secure session, which the
realm server accepts only for the user who started it. The CLI sees the
one-use code, which is useless without the PKCE verifier and client secret,
and never a token.

The callback's query string carries the authorization code. `/_oauth` is a key
route, so the request log and telemetry keep only its method and path; the load
balancer's access log does record the query string, which is tolerable only
because the code is single-use, PKCE-bound and useless without the client
secret, which only the realm server holds.

| `error`      | Means                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `expired`    | No such sign-in in progress for this user: unknown state, already used, older than 10 minutes, or started by someone else |
| `denied`     | The person (or the vendor) declined: the vendor sent `error=` back to the callback                                        |
| `failed`     | The code exchange failed, or the client is unavailable (see the refresh errors)                                           |
| `name-taken` | The person added a key of that name while signing in                                                                      |

## Minting and refreshing

Access tokens live **only in the realm server's memory**, keyed by the
connection (or the `client_credentials` client). Every use first reads what
the key is now: its state, its client (deleted, unshared, suspended or broken
stops it at once, not at its next refresh), an access-only token's expiry, and
the connection's **refresh generation**. A cached token is reused while it
isn't due (`min(60 s, half its lifetime)` before expiry) and no other process
has refreshed the connection since it was minted; one refresh per key runs at
a time in a process, and callers that arrive meanwhile share its result.

A refresh takes the connection's **refresh lease** (`refreshing_until`, 60 s)
first, so only one process spends a rotating refresh token, and holds no
database connection while the vendor answers (each token request has 15 s).
It stores the rotated refresh token and moves `generation` on together. A
process holding a token of an older generation mints again, since a vendor
such as GitHub revokes the previous access token on refresh; processes
serving one connection at the same moment may each refresh in turn. A lease
whose holder died lapses on its own.

A restart forgets every access token; each connection refreshes once on its
next call.

**A connection is pinned to the client its tokens were issued to.** It
records that client's id and token endpoint when the person signs in, and
mints only through a client that still has both. A share a writer swaps
another app into keeps serving connections only when the new key is the
same app (a rotated secret, or the same app stored by another writer); for
another app, the connections stop minting and their refresh tokens are never
sent, so a client swapped into a share can't collect the refresh tokens
another app was issued. When the new app is for the same service (its token
endpoint on the same origin as the one the connection records), each
connection's owner reconnects through the share, which signs in through the
app the share holds and pins the connection to it: the reconnect lists that
app (`GET /_oauth/clients?reconnect=`) to an owner who still reads the
share's realm, and the key listing gives the connection the status
`app-replaced`, which the key page draws with Reconnect. A reconnect keeps the
connection's grants, which were approved for its service's destinations, and
sending holds a key only to its kind, never to its client's API hosts. So a
share holding another service's app, an app whose API hosts don't cover every
destination the connection has a grant for (two Google apps share a token
endpoint but not their APIs), or a key that isn't a sign-in app offers no
reconnect, and starting one is refused 409: the owner connects a new account
instead. A payer who no longer reads the share's realm can't reconnect
through it either, so a run's notice goes to the realm's direct writers
(`fix-share`) instead of the payer.

**Grants of a minting key hold a marker, not a secret.** A refresh token
rotates on every refresh and only ever goes to a token endpoint, so a grant of
a connection (or a `client_credentials` client) seals a random marker bound to
the grant and its destination. Sending opens the marker under the grant's
destination — proving the grant was made by the realm server — and then
attaches the access token it mints. Reconnecting or rotating a refresh token
re-seals nothing on the grants.

**A token endpoint is the platform's alone.** No key, of any kind, is granted
a destination that covers a token endpoint: the fixed list in
`lib/outbound/token-endpoints.ts`, every platform client's, and the token URL
of the client the key itself mints through. Another person's client is never
consulted, since anyone can store a client naming any URL. A token request
never follows a redirect to another origin, since its body and headers carry
the client secret and refresh token. An authorization-code client is never granted
anything: it only signs people in.

## Refresh errors

A refresh (or a code exchange) the token endpoint refuses is classified once,
and every call through the key is refused **`credential-rejected`, 424**, with
`meta.reason`, `meta.slot` and `meta.destination`. Nothing is sent to the API.

| `meta.reason` | Token endpoint said                                                                                    | What changed                                                                                                  | Who fixes it                                                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rejected`    | `invalid_grant` (revoked, expired, or a refresh token spent elsewhere)                                 | `user_keys.state = 'rejected'`, `oauth_connections.rejected_at`; later calls are refused without asking       | The connection's owner: Reconnect in the secure window (signs in through the client again; same key, grants, bindings)                                                  |
| `needs-admin` | `invalid_client` / `unauthorized_client`, or a bare 401                                                | `oauth_clients.state` (or `platform_oauth_clients.state`) = `broken`; every connection through it is affected | The client's owner replaces its secret (`PATCH /_user-keys/:id`), or an operator replaces a platform client's                                                           |
| `needs-admin` | — (not asked: the client is gone, its share is suspended or unshared, or its share's key was deleted)  | nothing; the connection's client reference is null, or its share isn't active                                 | A direct writer resumes the share, or swaps in a key for the same app (the same client id and token endpoint)                                                           |
| `needs-admin` | — (not asked: the share holds another app than the one the connection's tokens were issued to)         | nothing; the share's key is another client, or a key nobody signs in through                                  | The connection's owner reconnects through the share's app for the same service, or connects through another client when the share holds no sign-in app for that service |
| `unavailable` | 5xx, a timeout, a dropped connection or `temporarily_unavailable`, after the retries (0.5 s, then 2 s) | nothing                                                                                                       | Nobody: the next call tries again                                                                                                                                       |

GitHub answers a refused grant with **200** and an `error` in the body; that is
classified the same way.

### Before a call: admission and readiness

Every call, an automation's admission (`automationAdmission`) and readiness
(`_capabilities`) check a slot's binding the same way (`checkSlots` in
`lib/key-bindings.ts`). For an OAuth connection or a `client_credentials`
client, that check asks the database what the key can mint
(`mintingRefusal` in `lib/oauth.ts`), without opening the key or asking the
vendor. It refuses the slot `credential-rejected` when:

- **`reason: 'rejected'`**: the connection's vendor refused it
  (`user_keys.state = 'rejected'`), or an access-only token is past
  `access_expires_at`;
- **`reason: 'needs-admin'`**: its client is broken, deleted, unshared or
  suspended, or a `client_credentials` client isn't `active`.

So an unattended run whose connection or client can't mint ends at admission
and never starts its script. Readiness answers `credential-rejected` to the
card for `rejected`, and `needs-admin` for `needs-admin`, since the connection
itself is fine and reconnecting goes through the same client. A call refused
here logs `mint-failed` with its reason, as a refusal at the token endpoint
does; admission and readiness log nothing. A token endpoint that is failing at the moment (`unavailable`) can't
be known in advance, so only the call that asks it finds out. A call refused
here is refused before it counts against the key's limits.

The realm server logs on `realm:oauth`: `OAuth connection <id> was refused as
invalid_grant`, `an OAuth client (key <id> | platform <id>) was refused by its
token endpoint as invalid_client …`, and `token request failed: token endpoint
answered <status> <error>`. None carries a token, a secret or the vendor's
`error_description`.

```sql
-- A user's connections, and the client each mints through.
SELECT k.id, k.name, k.state, n.client_kind, n.client_key_id, n.client_share_id,
       n.platform_client_id, n.token_kind, n.rejected_at
FROM user_keys k JOIN oauth_connections n ON n.key_id = k.id
WHERE k.owner = '@someone:boxel.ai';

-- Clients that are broken, theirs and the platform's.
SELECT key_id, client_id, token_url, broken_at FROM oauth_clients WHERE state = 'broken';
SELECT name, client_id, token_url, broken_at FROM platform_oauth_clients WHERE state = 'broken';

-- Every connection a broken client stopped.
SELECT n.key_id FROM oauth_connections n
LEFT JOIN key_shares s ON s.id = n.client_share_id
WHERE n.client_key_id = '<client key id>' OR s.key_id = '<client key id>';
```

The tables are withheld from `readonly_role`, like `user_keys`; query them as
the application role, and select metadata columns only.

## Unattended runs

An automation run that comes due with nobody online mints and refreshes
exactly as above: under the connection's refresh lease, through the same
in-memory cache. What differs is what a refused credential does to the run.
Only a run's calls (`callApiMode: 'automation'`) take these paths; an
interactive call is refused as the tables above say, and is never retried.
The executor is `callApiOperation` in `runtime-common/card-operations/call-api.ts`,
and the run's side is its `CallApiRunMeter` (`automation-run-limits.ts`).

| A run's call is refused, or answered               | What happens                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `credential-rejected`, `unavailable`               | Its slots are filled again after a pause (`DEFAULT_CREDENTIAL_RETRY_DELAYS_MS`: 5 s, 15 s, 45 s), each fill retrying the token request itself as usual, while the run is still running, checked before and after each pause. Each pause logs a `call-api` line ending `asking again in N s`. Once the pauses run out, only the call is refused; the run goes on                                        |
| `credential-rejected`, `rejected` or `needs-admin` | The call is refused and **the run ends** as an error, `error_reason = 'credential-rejected'`, its message the refusal's detail, discarding its overlay, as a cap does. A script can't catch its way past it                                                                                                                                                                                            |
| A vendor's 401 to a stored key                     | Rejects the grant (see the `user-keys` skill's rejected grants) and is refused `credential-rejected` with no reason, which ends the run like `rejected`                                                                                                                                                                                                                                                |
| A vendor's 401 to a minted access token            | Asked once more with the token the key mints then: another process may have just refreshed the connection, which revokes the previous access token at a vendor such as GitHub. The retry is a request like any other: admitted only while the run runs, it counts against `callApiCalls` and `responseBytes` and gets its own `key_uses` row. A second 401 is the vendor's answer, given to the script |

Admission refuses a run whose connection or client can't mint before it
starts (see above). The realm records the credential on the run as it
answers the worker, and the worker ends the run with the same code.

**What the run records.** A run that ended on a credential a person must fix
records `automation_runs.credential_reason` (`rejected` or `needs-admin`)
and the share its refused slot is filled from (`credential_share_id`, for an
`{{apiKey}}` slot) or the personal key that fills it (`credential_key_id`,
for a `{{userKey}}` slot: the payer's connection).

**Who is told.** `automationCredentialNotices` in
`realm-server/lib/automation-credential-notices.ts` reads, for such a run,
the notices that stand, against the key, its client and its share as they
are now (`mintingFix` in `lib/oauth.ts` names the part that is broken):

| Notice          | Stands while                                                                                                                                                                              | Who is told                             | What fixes it                                                                                                                 |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `reconnect`     | The payer's connection is rejected, or its access-only token expired; with `cause: 'app-replaced'`, the share it signed in through holds another working sign-in app for the same service | The payer                               | Reconnect in the secure window, opened with `#reconnect=<key id>` (`reconnectFragment`), through the app the share holds      |
| `connect-again` | The client the payer's connection signed in through was deleted, or (`cause: 'share-holds-no-app'`) its share holds no sign-in app for the same service, so a reconnect can't help        | The payer                               | Connect through a client that exists, from the secure window's connect page, and approve the operation for the new connection |
| `fix-client`    | The client it mints through is broken: the connection's own client, the sign-in app its share holds, or an `{{apiKey}}` share's `client_credentials` client                               | The client key's owner                  | The owner replaces the client's secret                                                                                        |
| `fix-share`     | The share is suspended, unshared or holds no key, or holds a key the vendor refused                                                                                                       | The direct writers of the share's realm | A direct writer resumes the share or swaps a working key in                                                                   |

So a notice ends once what it reports is fixed, with nothing to clear. A
broken platform client tells no one here: an operator replaces it (see
[Platform clients](#platform-clients)). A personal key that isn't a
connection, refused at its destination, already leaves its owner the key's
own notice (`user_key_grant_notices`).

```sql
-- Runs that ended on a credential, and what they record.
SELECT id, automation_id, acts_as, finished_at, credential_reason,
       credential_share_id, credential_key_id, error_message
  FROM automation_runs
 WHERE error_reason = 'credential-rejected'
 ORDER BY finished_at DESC LIMIT 20;
-- A run's retries and its refused call, from its log.
SELECT at, message FROM automation_run_log
 WHERE run_id = '<run id>' AND kind = 'call-api' ORDER BY seq;
```

## Platform clients

Managed with `boxel realm-server keys --kind oauth-client`, which signs an
operator token for `system-keys` with the realm secret seed (see the
`system-keys` skill for the seed, the token and the `--realm-server` URL rules).
The secret is typed at a masked prompt, or read with `--stdin` or
`--key-file`, never taken as an argument. Every `add`, `replace` and `delete`
carries an operator note, prompted for at a terminal or passed with `--note`:

```sh
boxel realm-server keys list    --realm-server <url> --kind oauth-client
boxel realm-server keys show    --realm-server <url> --kind oauth-client --name <name>
boxel realm-server keys add     --realm-server <url> --kind oauth-client --name <name> \
                                --label <label> --client-id <id> \
                                --authorize-url <url> --token-url <url> \
                                --api-host <url> [--api-host <url> …] \
                                [--scopes <scopes>] [--token-auth client_secret_post|client_secret_basic] \
                                [--stdin | --key-file <path>] [--note <text>]
boxel realm-server keys replace --realm-server <url> --kind oauth-client --name <name> \
                                [--stdin | --key-file <path>] [--note <text>]
boxel realm-server keys delete  --realm-server <url> --kind oauth-client --name <name> \
                                [--note <text>] [--yes]
```

The command calls these routes:

| Route                                   | Does                                                                                                                           |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `GET /_platform-oauth-clients`          | List them, without secrets                                                                                                     |
| `GET /_platform-oauth-clients/:name`    | One client and the 20 most recent changes recorded under its name, newest first                                                |
| `POST /_platform-oauth-clients`         | Add: `{name, label, secret, note, oauth: {clientId, authorizeUrl, tokenUrl, scopes, tokenAuth?, apiHosts}}`                    |
| `PATCH /_platform-oauth-clients/:name`  | Replace the secret (`{secret, note}`), which also clears `broken`                                                              |
| `DELETE /_platform-oauth-clients/:name` | Delete (`{note}`); its connections stay and need an administrator, and a client re-added under the name doesn't take them back |

**The operator note and the history.** A platform client's notes follow the
rules system keys' do (see the `system-keys` skill): a change with no note is
refused, as is a note with control characters or line breaks, longer than
1000 characters, or containing the secret being sent or the secret the client
holds. A name in the note is recorded as typed; nothing verifies it.

Each change writes its `platform_oauth_clients` row and a
`platform_oauth_client_history` row in a single statement:

| Column               | Holds                                                                      |
| -------------------- | -------------------------------------------------------------------------- |
| `platform_client_id` | the client's row id (kept after the client is deleted)                     |
| `name`               | its name; a client re-added under a name has a new id and the same name    |
| `client_id`          | the vendor's client id                                                     |
| `action`             | `add`, `replace` or `delete`                                               |
| `note`               | the operator's note                                                        |
| `key_id`             | the data key the secret was sealed under                                   |
| `changed_at`         | when                                                                       |
| `client_address`     | the caller's address, as the load balancer reports it (null when unknown)  |
| `token_issued_at`    | when the operator token was signed, in seconds since the epoch (its `iat`) |

It never holds a secret. `keys show --kind oauth-client` prints the recent
entries; a deleted client's trail, and the full one, are in the table:

```sql
SELECT changed_at, action, name, client_id, note, client_address,
  to_timestamp(token_issued_at) AS token_signed
FROM platform_oauth_client_history
ORDER BY changed_at DESC;
```

Each change is also logged on the `system-keys` channel, with no secret:

```
platform OAuth client replace: github (id …, client id Iv23…, data key kms-…) from 203.0.113.7, token signed 2026-01-01T00:00:00.000Z. Note: "rotating the secret after the incident — <your name>"
```

A platform client's delete shows the client and asks to confirm, since the
connections it leaves behind can't be restored; `--yes` skips that, and is
needed without a terminal. The confirmation comes before the note prompt.

A platform client is always `authorization_code`. Its `apiHosts` decide where
connect mode offers it (`https://api.github.com/` for the GitHub App). A
client's endpoints never change once stored; register a new client to move
them.

**A realm's shared client takes the platform client's place for its
service.** Connect mode lists the realm's active shares of authorization-code
clients first, then each platform client no shared client overlaps (their API
hosts, one covering the other), then the person's own. So a realm that shares a
GitHub App hides Boxel's for GitHub, and a realm that shares only a Linear app
still gets Boxel's for GitHub. With a destination, every list is first narrowed
to the clients serving it. The page starts with a client chosen when it is the
only one, or the only shared or platform client listed.

### Boxel (read-only), the GitHub App

The platform's client for GitHub is a **GitHub App** named **Boxel
(read-only)**, owned by the Cardstack GitHub organization
(`https://github.com/organizations/cardstack/settings/apps/boxel-read-only`).
The organization's owners administer it. Each environment stores it as the
platform client named **`github`**; keep that name in every environment, so
anything that names the platform's GitHub client finds it.

Its settings on GitHub:

- **Permissions**, all **read-only**: the repository permissions Contents,
  Pull requests, Checks, Issues, and Metadata (which GitHub requires), and the
  organization permission Members. Without Members, GitHub hides every team
  from the app: a pull request's review requested from a team comes back with
  no reviewer and a `Resource not accessible by integration` error in the
  answer. No account permissions, and no write access of any kind. A card that
  needs to write registers its own app.
- **Callback URLs**, one per realm server (the `redirect_uri` is always
  `<realm server>/_oauth/callback`): `https://app.boxel.ai/_oauth/callback`,
  `https://realms-staging.stack.cards/_oauth/callback` and
  `https://localhost:4201/_oauth/callback`. A realm server whose URL isn't
  listed (an environment-mode `realm-server.<slug>.localhost`) can't use it;
  use a GitHub App of your own there.
- **Expire user authorization tokens: on**, so a sign-in returns a refresh
  token and an access token that lasts eight hours, which the realm server
  refreshes.
- **Request user authorization (OAuth) during installation: off.** GitHub
  would then send an installer to the callback without a sign-in the realm
  server started, which the callback answers `expired`.
- **Webhook: inactive.** Nothing listens for the app's events.
- **Where it can be installed: any account**, so any organization's owner can
  install it.
- **The listing says** that it reads pull requests, code, checks and issues
  and never writes, that it is used by Boxel cards a person connects their
  GitHub account to, and that **an organization owner's install covers every
  Boxel use of the app**: each person still signs in with their own account
  and sees only what that account can see.

Only the **client id** and **client secret** are stored. A person's sign-in
needs nothing else: their tokens are user-to-server tokens, limited to what
both the person and the app's installations can read. The app's private key
signs installation tokens, which Boxel never mints, so none is generated or
stored; one would be a secret with no use.

GitHub ignores `scope` for a GitHub App (its permissions are the app's), so
the client is stored with no scopes, and connect mode says it asks for no
extra permissions.

To store it in an environment, as one of the organization's owners or a
developer they gave the secret to:

```sh
export BOXEL_REALM_SECRET_SEED=…   # the environment's; or let the command prompt
boxel realm-server keys add --realm-server https://realms-staging.stack.cards \
  --kind oauth-client --name github --label 'Boxel (read-only)' \
  --client-id <the app's client id, Iv23…> \
  --authorize-url https://github.com/login/oauth/authorize \
  --token-url https://github.com/login/oauth/access_token \
  --api-host https://api.github.com/ \
  --note 'registering Boxel (read-only) — <your name>'
```

**Rotating its secret.** Generate a new client secret on the app's settings
page (GitHub keeps both working until the old one is deleted), run
`boxel realm-server keys replace --kind oauth-client --name github` in each
environment (with a note saying who is rotating it and why), and then check the new secret by **signing in again**: connect a
GitHub account through the app (or Reconnect one) in each environment. Neither
`keys show`'s `state: active` nor a `callApi` proves it: `replace` sets the
state to `active` whatever was typed, and a call reuses a cached access token
without reaching GitHub's token endpoint. Only once a fresh sign-in succeeds,
delete the old secret on GitHub. Replacing
it also clears a client marked `broken`, which is what an `invalid_client`
from GitHub leaves behind (see [Refresh errors](#refresh-errors)): every
connection through it resumes at once, with no one signing in again.

### Installing the app

A GitHub App's user token reaches private repositories only on accounts where
the app is installed: a person's own account as much as an organization. So a
person can connect without any install and their public data comes back, but
the private repositories of an account without the install don't: GitHub
answers as if they didn't exist. Both are installed at
`https://github.com/apps/boxel-read-only/installations/new`.

- For their own private repositories, a person installs it on their personal
  account.
- For an organization's, a member picks the organization. Someone who can't
  install it there sees **Request** instead of **Install**, and GitHub sends
  the request to the owners (unless the organization has turned requests off).
- An owner approves it once, choosing all repositories or some. That install
  covers every Boxel use of the app in the organization: every member who
  connects reads what both they and the install can read, with no further
  approval.
- Uninstalling it, or removing a repository from it, takes effect at once for
  every connection; nothing in Boxel changes.

## Tests

- `packages/realm-server/tests/oauth-connections-test.ts` — end to end against
  the stub OAuth vendor (`tests/helpers/stub-oauth-provider.ts`): connect,
  approve, call, refresh near expiry, concurrent refresh minting once,
  `invalid_grant` then reconnect, `invalid_client` then secret rotation,
  retries and `unavailable`, a shared client giving per-user connections and
  following its share, no token in anything the browser sees, no grant of a
  token endpoint, `client_credentials`, a platform client, a sign-in finishing
  only for the person who started it, GitHub's error codes, another person's
  client fencing off nothing, a cached token stopping with its client, minting
  again after another process's refresh, access-only expiry, reconnecting
  through the same client, and fresh grant markers on reconnect. Also an
  automation's admission for each kind of minting key: admitted while it can
  mint, refused `credential-rejected` for a rejected connection, an expired
  access-only token, a broken client or suspended client share
  (`needs-admin`), and a broken `client_credentials` client. And unattended
  runs: a rejected connection and a broken client each end the run and tell
  the payer or the client's owner until fixed, a suspended client share is
  recorded at admission and tells the realm's direct writers, a share swapped
  to another app tells the payer to reconnect through it (or that app's owner
  while it is broken), a share swapped to a key nobody signs in through tells
  the payer to connect again, `unavailable`
  is asked again and then refuses only the call, and a 401 to a minted token
  is asked once more, and only once, and only for a run.
- `packages/realm-server/tests/system-keys-test.ts` — the platform client
  operator routes: each add, secret replace and delete recorded with its note,
  the caller's address and the token's signing time, never the secret; a
  change with no note, or a note holding a secret, refused with nothing
  changed.
