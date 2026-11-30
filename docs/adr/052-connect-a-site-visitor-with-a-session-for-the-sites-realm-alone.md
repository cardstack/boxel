---
status: proposed
date: 2026-11-30
scope:
  - packages/runtime-common/connect-session.ts
  - packages/runtime-common/realm.ts
  - packages/realm-server/handlers/handle-connect-session.ts
  - packages/realm-server/lib/connect-sessions.ts
  - packages/realm-server/handlers/handle-host-urls.ts
  - packages/postgres/migrations/*connect*
  - packages/secure-origin/src/security/connect.js
  - packages/secure-origin/src/shell/sign-in/**
  - packages/host/app/services/boxel-connect.ts
  - packages/host/app/lib/boxel-connect.ts
---

# 052. Connect a site's visitor with a session for the site's realm alone

A realm served at a host URL (ADR 033) can let a visitor sign in with their
Boxel account and act in that realm as themselves: an employee opens their
company's attendance site on a phone, connects, and checks in. The site's
pages run the realm's own card code, which the realm's writers control, in
the same page as anything the site holds. So a connected site holds one
session, for the one realm its host URL serves, which the server checks
against a stored connection on every request and refuses everywhere else.
The site never holds a Matrix login or any other session of the visitor's.
The sign-in itself stays on the secure origin (ADR 005). This ADR builds on
ADR 006, ADR 026 §1.2 and ADR 033, and amends the statement in ADR 033 §2
that no one can sign in on a host URL's origin.

## 1. Decision

### 1.1. Which sites may connect

A visitor MAY connect only on a host URL whose path prefix is `/`, so that
the host URL's origin serves one realm and nothing else. A connection MUST
be for the realm that host URL serves, and no other. A realm's
administrators (ADR 033 §1.6) MUST turn Connect on for a host URL before a
visitor can connect on it, and turning it off MUST end every connection made
on it. A policy grant MUST NOT admit turning Connect on or off.

### 1.2. One connection, one session, for the realm alone

Connecting MUST create a connection row naming the visitor, the realm's
registry id, the host URL, and the time it was made. The site MUST receive a
connect session: a token that names the connection, the visitor and the
realm. It MUST be signed under a key of its own, derived from the realm
secret seed and never the bare seed, so every verifier of other sessions
refuses it on its signature. It SHOULD live no longer than one hour.

A realm MUST accept a connect session only when the token names that realm,
its connection row exists and is not ended, the connection's host URL still
has Connect on, and the visitor's sessions were not revoked after it was
minted. The realm MUST then judge each request as the visitor, under the
realm's permissions and policy, exactly as for the visitor's own session. A
connect session MUST NOT take `X-Boxel-Assume-User`. Every realm-server
route MUST refuse a connect session.

### 1.3. What the site holds

A page on a host URL MUST NOT hold a Matrix access token, a login token, a
realm-server session, or a session for any realm but the one its host URL
serves. It MAY keep its connect session in its origin's storage, so a reload
stays connected.

### 1.4. The hand-off

The site MUST start a connection by navigating to the secure origin with the
page to come back to and a nonce it keeps in its own `sessionStorage`. The
secure origin MUST sign the visitor in under a secure session, ask the realm
server for a connect session for the host URL that page is on, and navigate
back with the session and the nonce in the URL fragment. The realm server
MUST mint it only when §1.1 allows the page's host URL, and only for a page
served on the realm server's own scheme. The secure origin MUST NOT ask for
a connect session until the visitor has confirmed, on a page that names the
site's host, that they mean to connect it. The site MUST accept
a connect session only when the nonce matches the one it kept, and MUST take
the fragment out of the address before anything else reads it. A request
§1.1 refuses MUST end on the secure origin's error page, and MUST NOT
navigate back to the site.

### 1.5. Disconnecting

Disconnecting, from the site or from the visitor's account, MUST end the
connection row, so the site's next request is refused. Ending one connection
MUST NOT end the visitor's other sessions or connections. An operator's
revocation of the visitor's sessions MUST end their connect sessions too.

## 2. Rationale

A site's pages load the realm's card code as ordinary page JavaScript, beside
whatever the page holds, and nothing in one page keeps a module from reading
it (ADR 026 §2). A Matrix login on the site would hand the visitor's whole
account to whoever can write the realm: their rooms, and a session for every
realm they can reach. A session for the site's realm alone bounds a leak to
what the visitor could already do in the realm whose code they chose to use.

A host URL is the realm itself, under its own permissions and policy
(ADR 033 §1.2), so the session needs no new permission model and nothing is
copied or rerouted: a policy-only visitor reaches exactly what the policy
grants them in the app. Requiring the `/` path prefix keeps one realm per
origin, so one realm's code can't read a session stored by another realm's
site on the same origin, as it could on a Boxel Space path.

Only administrators manage host URLs, and the server checks each one before
storing it, so a host URL already proves that the realm's administrators put
the site there. A lookalike site can mount only its own realm. Connect is
still a separate switch, because a site meant for anonymous browsing should
not start asking visitors to sign in.

Checking a stored connection on every request makes Disconnect and removing
the switch take effect at the next request, which a stateless token alone
can't do. The lookup is one indexed row, as the revocation check already is.

## 3. Considered options

- **A session for the realm alone, checked against a connection row.** Chosen
  for the reasons above.
- **A Matrix login on the site, as the app gets from the secure origin.**
  Hands the whole account to the realm's writers (§2).
- **An OAuth grant from the provider (ADR 021).** Its tokens are bound to a
  resource, and the Boxel API resource covers every realm the user can
  reach. ADR 021 §1.4 also forbids redirect URIs on the published-site
  domains, and §1.7 requires consent on every flow, which rules out the
  silent reconnect a phone needs when a session ends. A per-realm resource
  would have to be registered at run time, which ADR 021 §1.3 forbids.
- **The delegated session (`/_delegate-session`).** Read-only, and signed
  with the bare seed, so its refusals elsewhere rest on per-route checks
  rather than on its signature.
- **A per-realm session as `_realm-auth` mints it.** It is signed with the
  bare seed, can't be ended one at a time, and nothing binds it to its realm
  beyond the permission match.
- **An allow list of site origins on the realm, edited by its owner.** It
  repeats what a host URL already proves, and a site on the list could still
  be on another realm's origin.
- **Connecting on a Boxel Space path.** Every realm in the Space shares the
  origin, so each realm's code could read the others' connect sessions.

## 7. Remediation

Known gaps are listed in [remediation/052.md](remediation/052.md).
