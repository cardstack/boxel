---
status: proposed
date: 2026-12-14
scope:
  - packages/runtime-common/connect-session.ts
  - packages/runtime-common/db-queries/connect-session-queries.ts
  - packages/runtime-common/realm.ts
  - packages/realm-server/handlers/handle-connect.ts
  - packages/realm-server/lib/connect-sessions.ts
  - packages/realm-server/lib/boxel-connect.ts
  - packages/postgres/migrations/*connect*
---

# 052. Connect a site's visitor with a session for the site's realm alone

A realm served at a host URL (ADR 033) can let a visitor sign in with their
Boxel account and act in that realm as themselves: an employee opens their
company's attendance site on a phone, connects, and checks in. The site's
pages run the realm's own card code, which the realm's writers control, in
the same page as anything the site holds. So a connected site holds one
session, for the one realm its host URL serves, which the realm checks against
a stored connection on every request and every other verifier refuses. The
site never holds a Matrix login or any other session of the visitor's. The
sign-in and the visitor's consent stay on the secure origin (ADR 005). This
ADR builds on ADR 033, ADR 055 and ADR 056, and amends the statement in
ADR 033 §2 that no one can sign in on a host URL's origin.

## 1. Decision

### 1.1. Which sites may connect

A visitor MAY connect only on a realm's canonical host URL, and only when its
path prefix is `/`, so the site's origin serves that one realm and nothing
else; never on a Boxel Space path. A realm's administrators MUST turn Connect
on for that host URL before a visitor can connect on it, and turning it off
MUST end every connection made on it. Connect MUST be on for the server
(`BOXEL_CONNECT_ENABLED`); while it is off, the consent routes answer 404 and
a realm refuses every connect session.

### 1.2. Consent, a single-use code, and the exchange

The secure origin MUST show the visitor the site's origin and the workspace
it would reach, with what they may do there (`POST /_connect-preview`), and
MUST ask the realm server for a code only once the visitor allows it
(`POST /_connect-code`). Both routes MUST take only the secure window's own
session, from the secure origin.

Allowing MUST record a connection row for the visitor, the realm, the host
URL and the device the site names, keeping the live row when one exists, and
MUST issue a single-use code bound to that row, to the site's origin and to
the hash of a nonce the site keeps. Only the code's hash MUST be stored. The
code MUST expire within a minute.

The site MUST exchange the code at the realm (`POST <realm>_connect-session`)
with the nonce. The realm MUST spend the code on the first attempt, and MUST
mint a session only when the code was issued for this realm, has not
expired, the request's `Origin` is the code's origin, and the nonce hashes to
the stored hash. The session it mints MUST become the row's current session
(`current_jti`), so only the newest session a connection minted is accepted.

### 1.2.1. Remembered consent

Allowing MUST also record the visitor's consent for the site's origin and the
one workspace (`realm_connect_consents`), per visitor and not per device. While
it stands, the secure origin MUST NOT show the consent screen again for that
visitor, site and workspace: the preview (`POST /_connect-preview`) says
`remembered`, and the window asks for the code at once. The visitor MUST still
be signed in on the secure origin, and the code, its nonce, the origin check,
and the switch and listing checks are unchanged. `POST /_connect-code` MUST
issue a code only when the visitor allowed the site in that request or their
consent stands, and MUST otherwise answer 403 `consent-required`.

The consent MUST be cleared when the visitor disconnects, when a session is
reused (§1.5), and when the host URL stops accepting visitors (the switch is
turned off, the canonical mark moves, or the host URL is removed). It MUST NOT
be cleared when a connection merely runs out of renewals (§1.5): the visitor
signs in again on the secure origin and is sent back with no consent screen. A
cleared consent MUST be kept as a row with its clearing time, so whether a
visitor has ever connected to a site stays answerable.

### 1.3. The connect session

A connect session MUST carry only `user`, `realm`, `connection`, `jti`,
`iat` and `exp`, and SHOULD live one hour. It MUST be signed under a key of
its own, derived from the realm secret seed and never the bare seed, so every
realm-server route refuses it on its signature.

A realm MUST admit a connect session in Clear (ADR 056 §1.1), after run
admission and before OAuth admission and every check that judges the caller
by the realm's permissions, and only when Connect is on for the server, the token names this
realm, its row has not ended, its host URL still exists with Connect on, its
`jti` is the row's current one, and the visitor's sessions were not revoked
after it was minted. The realm MUST then judge the call as the visitor under
the realm's permissions and policy, with the requester `via: 'connect'`,
bound to the realm and with a `write` ceiling: a connect session MUST NOT
administer a realm, take `X-Boxel-Assume-User`, or stand as a principal
another realm would accept.

A connect session the realm does not admit MUST be answered 401 with the
code `connect-session-dead` and `meta.connectStatus`: `sign-in-again` when it
merely expired, `signed-out` otherwise. It MUST NOT be answered as a caller
with no session, even on a realm anyone may read.

### 1.4. Disconnecting

`DELETE <realm>_connect-session` with the connect session MUST end its row,
whether or not the session has expired. Ending one connection MUST NOT end
the visitor's other sessions or connections.

### 1.5. Renewing

A site MUST be able to renew its connect session without navigating, by
presenting the session, current or expired by less than 24 hours, at the realm
(`POST <realm>_connect-session/renew`), and the realm MUST answer a new session
while the row is live. Each renewal MUST replace the row's current session, so
the one presented stops working. Renewal follows ADR 021 §1.9's rule for
refresh tokens, and "used" means used to renew: no other request MUST write the
row. Presenting a session that was already renewed MUST end the connection
(`ended_reason` `reused`), with one exception: within 30 seconds of the
renewal, measured from it and recorded atomically, presenting it again MUST be
answered with the session that replaced it, while that session has not itself
been renewed.

A connection MUST renew for at most 30 days after the visitor last signed in on
the secure origin for the site, and after that renewal MUST be refused. Renewal
MUST check the connection row, the visitor's session revocations and the
Connect switches, and MUST NOT check the visitor's sign-in on the secure
origin, so Disconnect, a revocation or turning Connect off stops it at once. A
refusal MUST be the 401 of §1.3: `sign-in-again` when the visitor merely has to
connect again (the session expired more than 24 hours ago, or the 30 days ran
out), `signed-out` otherwise.

## 2. Rationale

A site's pages load the realm's card code as ordinary page JavaScript, beside
whatever the page holds (ADR 026 §2). A Matrix login on the site would hand
the visitor's whole account to whoever can write the realm. A session for the
site's realm alone bounds a leak to what the visitor could already do in the
realm whose code they chose to use.

The canonical, whole-origin host URL keeps one realm per origin, so one
realm's code can't read a session another realm's site stored, as it could on
a Boxel Space path. A host URL is the realm itself under its own permissions
and policy (ADR 033 §1.2), so the session needs no new permission model.

The session never travels in a URL: the address carries only a code that is
useless without the nonce the site kept and the site's own origin, and is
spent on first use. Checking the row on every request makes Disconnect and
the switch take effect at the next request, which a stateless token alone
can't do; the lookup is one indexed row, as the revocation check already is.
Admitting it in Clear keeps one place that admits or refuses a realm call
(ADR 056), and the distinct 401 lets the site tell its visitor whether to sign
in again rather than silently browsing signed out.

## 3. Considered options

- **A session for the realm alone, checked against a connection row, handed
  over by a single-use code.** Chosen for the reasons above.
- **The session itself in the return URL's fragment.** A leaked address
  (history, a screenshot, an extension) would be a working session.
- **A Matrix login on the site, as the app gets from the secure origin.**
  Hands the whole account to the realm's writers (§2).
- **An OAuth grant from the provider (ADR 021).** Its resource covers every
  realm the user can reach, ADR 021 §1.4 forbids redirect URIs on the
  published-site domains, and a per-realm resource would have to be
  registered at run time, which ADR 021 §1.3 forbids.
- **The delegated session, or a per-realm session as `_realm-auth` mints
  it.** Both are signed with the bare seed, so refusals elsewhere rest on
  per-route checks, and neither can be ended one at a time.
- **Connecting on a Boxel Space path or a non-canonical host URL.** Every
  realm in a Space shares the origin; a non-canonical host URL would put the
  same realm's sessions on several origins.

## 7. Remediation

Known gaps are listed in [remediation/052.md](remediation/052.md).
