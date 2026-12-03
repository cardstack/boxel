---
status: proposed
date: 2026-11-27
scope:
  - packages/runtime-common/render-session.ts
  - packages/runtime-common/render-read-scope.ts
  - packages/runtime-common/realm.ts
  - packages/runtime-common/definition-lookup.ts
  - packages/runtime-common/tasks/index.ts
  - packages/runtime-common/tasks/indexer.ts
  - packages/runtime-common/tasks/prerender-html.ts
  - packages/realm-server/handlers/handle-skill-validation.ts
  - packages/realm-server/prerender/auth.ts
  - packages/realm-server/prerender/page-pool.ts
  - packages/realm-server/prerender/affinity.ts
  - packages/realm-server/middleware/multi-realm-authorization.ts
  - packages/realm-server/utils/jwt.ts
  - packages/realm-server/tests/render-session-test.ts
---

# 051. Render a realm's own cards on a read-only session, in a tab that never changes hands

A realm renders its own cards and modules (indexing, the HTML it serves, a
module's definition, skill validation) in a pooled prerender tab, and that tab
runs whatever code the realm holds. Anyone who may write the realm can put
code there, an OAuth app with `boxel:write` among them (ADR 021). So the
session such a render holds reads and does nothing else, reads no realm that a
writer of the rendered realm couldn't read, works nowhere but a realm's reads
and the federated reads, and lasts only as long as the job, and a tab never
moves to another affinity, where code an earlier render left in the page would
read what the next one is handed.

## 1. Decision

### 1.1. The render session

A render whose output a realm keeps and serves to others MUST hold only render
sessions (`runtime-common/render-session.ts`), one per realm in its read scope
(§1.3). A render session MUST be signed under `renderSessionSecret`, which no
verifier of any other session accepts. A realm MUST refuse a render session
for anything that needs more than read, before any `X-Boxel-Assume-User`
indirection and without the exact permission match. That refusal MUST NOT be
turned into an admission by a policy. A realm MUST judge a read presented
with it as a read by the user it names, read fresh, except that the realm's own
Matrix account reads the realm its session names. No verifier MAY read its
`permissions` claim, which is only what the host reads to decide what it shows.
A capture it asks for, and a capture URL it signs, MUST be drawn as no one,
since a capture renders on its reader's own sessions. A realm-server route MUST refuse
it, except the federated reads `multiRealmAuthorization` serves. It MUST
expire when the longest job that renders under it would be given up on.

Only a render session and a diagnostic session MAY carry `realmAuthority`. A
realm and every realm-server route MUST refuse any other session that carries
it as an invalid token.

### 1.2. A tab never changes hands

A prerender tab, its page and its BrowserContext MUST serve only the affinity
they were first handed to. The page pool MUST NOT move a tab to another
affinity, nor give a caller another affinity's tab, even when it has no fresh
tab to give: the caller MUST wait for a fresh standby, or fail. Render sessions
scoped to different rendered realms MUST NOT share an affinity.

### 1.3. A render reads only what every writer could

A render session MUST name the realm it renders. Besides that realm, it MUST
read only a realm that its user may read and that every writer of the rendered
realm may read (`runtime-common/render-read-scope.ts`), where the writers are:

- each account whose permission row on the rendered realm grants `write`,
  except an account no person can hold: a published realm's `@realm/…`
  account, or one of the platform's own accounts named exactly. A name that
  merely looks like a service account still counts as a writer;
- for a published realm, the writers of the realm it was published from, whose
  code it runs;
- every signed-in user, when its `users` row grants `write`;
- anyone, when its `*` row grants `write` or its `realm.json` names a policy,
  since a policy can admit writers by a rule that names no one;
- anyone, when no writer can be named, as for a realm with no permission rows
  on this server.

A realm and `multiRealmAuthorization` MUST enforce this on each read. A realm
MUST refuse a read outside the scope outright, before it asks whether the user
may read it, and MUST NOT hand that refusal to its policy: a policy judging it
would admit what the policy grants the user, which those writers may not have.
A render SHOULD be handed sessions only for the realms in this scope.

## 2. Rationale

A day-long session for the realm's owner that carries `realm-owner` and
verifies under the bare realm seed lets code in the tab exchange it for an
ordinary owner session at `/_realm-auth`, and a capture drawn as the owner
renders on the owner's ordinary sessions, in a tab running the captured card's
code. For a person signed in to Boxel that gains nothing, since they can mint
such a session anyway; for an OAuth app it breaks ADR 021 §1.5 and §1.6. A
render never legitimately writes (the host refuses writes from a render), and
its reads travel as `GET` or `QUERY`, so a read-only session costs a render
nothing.

A read-only session still reads, and code a writer put in the realm reads
whatever the session does. Bounding the session by the rendered realm's
writers means code a writer put in the realm reads nothing that writer
couldn't read already, so a person who may write a realm they don't own gains
nothing from the owner's render. A realm one person writes, the common case,
keeps every link it had. A policy's rules decide at request time who they
admit, so a realm that names one is treated as written by anyone, as is one
whose writers can't be told, so that what can't be named fails closed.

The bound covers the rendered realm's writers, not the writers of every realm
whose modules its cards adopt from, though that code runs in the render too.
Adopting from a realm is the owner's choice to run its code, the same trust
they give it when it runs in their own browser on all their sessions.

The session's key alone isn't enough if tabs move between affinities: a pool
that hands an idle tab of one affinity to a caller of another when no standby
is ready lets a timer an app's module left in the page read a person's
sessions, or another realm owner's. ADR 021 §1.5 keeps an OAuth app's own tab
out of that; every tab runs code some writer chose, so the rule holds for all
of them. A fresh standby is ready in about a second, and a tab keeps serving renders of its own affinity,
so warm renders stay warm.

## 3. Considered options

- **A read-only session under its own key, and tabs that never change
  hands, reading what every writer of the realm could.** Chosen: it closes
  the exchange, the cross-affinity reads and the reads a writer couldn't make
  themselves, reuses the shape of the diagnostic session, and changes nothing
  a single-owner realm renders.
- **The owner's whole read set.** A person who may write a realm they don't
  own could read the owner's other private realms through its render.
- **Bound the render's session by the grant that wrote the code**, as a tab
  token is. An index render renders the whole realm, whoever wrote each file,
  and nothing records which grant wrote which module.
- **Narrow the session to the rendered realm and public realms.** Every card
  that links to, or is defined in, another of its owner's private realms would
  lose that link or fail to index, in single-owner realms too, to stop a read
  that only a second writer could exploit.
- **Tabs that hold no credential, with the server making their requests.** The
  host reads each session's `permissions` to decide what it shows, and the
  auth service worker draws images from the sessions in storage, so both would
  change, and intercepting every request changes caching and render speed. With
  the session read-only and bounded by its writers' reads, what code in the tab
  can do with it is what its writer could do already.
- **Hand the sessions to the page in memory instead of `localStorage`.** Once
  a BrowserContext serves one affinity, its storage holds only that
  affinity's sessions, so this adds nothing, and the auth service worker
  could no longer draw images from it.
- **Close the tab after every render.** Adds a tab's boot to every render.

## 4. Remediation

Known gaps are listed in [remediation/051.md](remediation/051.md).
