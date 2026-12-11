---
status: proposed
date: 2026-12-07
scope:
  - packages/realm-server/realm-procedures/**
  - packages/runtime-common/realm.ts
  - packages/runtime-common/router.ts
  - packages/runtime-common/realm-procedures/**
  - packages/realm-server/routes.ts
  - packages/realm-server/server.ts
  - packages/realm-server/middleware/index.ts
  - packages/realm-server/handlers/**
  - packages/realm-server/lib/oauth-provider/serve.ts
---

# 055. Serve every route as an adapter over a procedure that declares its descriptor

Every route is two parts: a **procedure**, the route's work as a value that
declares its **descriptor** (the level it needs and its posture) beside the
work itself, which takes typed input and the clearance its server's Clear
granted and returns a result or a `Refusal` value; and an **adapter**, a
codec that reads the call from its transport and writes the answer back. Every
transport runs a procedure through one function, `executeProcedure`, which
clears the call once and then runs the work, and the route's registration
reads the level and the posture from the descriptor instead of deriving the
level from the HTTP method. So anything in the process can call a route's work
without building an HTTP request, and gets the answer the route gives. Every
existing route, one method that parses, checks, works and responds, is a
known gap, moved one at a time. The types are in
`packages/runtime-common/realm-procedures/`.

## 1. Decision

### 1.1. Two parts

Every realm route and every realm-server route MUST be a procedure plus an
adapter. A procedure MUST be a value of the one shape `Procedure`
(`realm-procedures/contract.ts`), made by `defineProcedure`: its descriptor
(§1.2) beside its work, which takes typed input, the clearance its server's
Clear granted and a host of the collaborators it reads, and MUST return its
result or a `Refusal` (`realm-procedures/refusal.ts`). A route reached in two entry modes (a read
and a write of one path) MUST be two procedure values, one per descriptor,
which MAY share one `run`. The clearance is a realm's `Clearance`
(`realm-procedures/clearance.ts`) for a realm route, and the realm server's
`ServerClearance` (`packages/realm-server/realm-procedures/clearance.ts`, ADR
056 §1.5) for a realm-server route. Both extend `BaseClearance` (ADR 056
§1.2).

The adapter is a codec. It MUST read what the call names (its target, of the
type its server's Clear judges: a realm's URL, a realm-server `Target`) from
the transport, MUST hand the call to `executeProcedure` (§1.5) with the rest
of its input decoded only once Clear admits the call, and MUST encode the
result or the refusal as the transport's answer. A target that is malformed or
missing is a refusal (`invalid-input`, `not-found`), and an input that is
malformed is a refusal too, never a throw. A realm route's adapter is
`Realm.serve`, a realm-server route's is `serve`
(`packages/realm-server/realm-procedures/http.ts`), and `/mcp`'s in-process
access (`packages/realm-server/lib/mcp-realm-access.ts`) is one for each call
it serves. What stays HTTP-shaped (a redirect by extension, `If-None-Match`
and `304`, the response cache, the headers) belongs to the adapter. A route
that only carries another protocol (the connector's `/mcp` transport, whose
tools call procedures) or serves the worker manager's own page does no realm
work of its own and is not bound.

### 1.2. The descriptor

A procedure MUST declare a `RealmDescriptor`
(`realm-procedures/procedure.ts`), or for a realm-server route a
`ServerDescriptor` (`packages/realm-server/realm-procedures/procedure.ts`),
which also names the kind of target the call names. A descriptor holds the
procedure's name, the level it needs (`read`, `write` or `administer`) and its
posture, which is the set of options that say how Clear's answer is treated.
Both extend `BaseDescriptor` (`realm-procedures/contract.ts`), which holds the
name, the level and the posture. The two servers' posture vocabularies (the
realm's `RouteOptions`, the realm server's `ServerPosture`) stay separate:
what only one server declares stays on that server's descriptor. A
descriptor's posture MUST be a plain value. A posture that depends on what the
call names (a path that is a file or a directory) MUST be a second procedure
value, as a second entry mode is (§1.1), each with its own descriptor. The
route's
registration MUST take the level and the posture from the descriptor, and MUST
NOT derive the level from the HTTP method. The level is the permission the
call requires (ADR 006 §1.1), not a stored permission level (ADR 006 §1.2):
`administer` names what a `write` row of one's own grants. A descriptor is not
named an operation's: that word is the card operations' own
(`card-operations/`).

### 1.3. What a procedure never does

A procedure MUST NOT read a credential, seek clearance, build an HTTP
response, or throw a refusal. A refusal the policy gate throws while the
procedure works MUST be caught at the procedure's boundary and returned as a
`Refusal`. Nothing but a server's Clear MAY make a clearance. A clearance
carries a brand (`Minted`) that only `mint` (`realm-procedures/contract.ts`)
sets, and `mint`, like `clearanceFrom`, which mints a realm's clearance from
what Clear's steps recorded, MUST be imported only where a Clear is written
(`packages/runtime-common/realm-procedures/clear.ts` and `clearance.ts`,
`packages/realm-server/realm-procedures/clear.ts`) and in tests. A server's
Clear MUST be run only by its server: a realm's, `clearRealmCall`, by
`realm.ts`; the realm server's, `clear`, by its runner
(`packages/realm-server/realm-procedures/server.ts`) and its adapter
(`http.ts`). Each package's lint holds these rules (`no-restricted-imports`),
since the brand alone stops only a literal written by accident. A procedure's
host MUST be a `Pick` of its server's one host interface: a realm's
`RealmProcedureHost` (`realm-procedures/procedure.ts`), which `Realm.execute`
hands every procedure, or the realm server's `RealmServerDeps`
(`packages/realm-server/realm-procedures/server.ts`), which its `execute`
hands. So the procedure states what it reads, and is tested without its
server. A procedure MUST NOT import `Realm`, which the lint holds for the
realm's procedures (`packages/runtime-common/realm-procedures/procedures/`).

### 1.4. The clearance an adapter hands over

The procedure MUST run under the clearance its server's Clear granted that
call, as `executeProcedure` hands it over. An adapter MUST NOT build one or
reuse one granted another call (§1.3). A realm route not yet served from a
procedure reads the call's request context, which the realm fills from what
its Clear recorded (`contextOf`, ADR 056 §1.6), never the reverse. An adapter
MUST answer a refusal the procedure returns with the response the route gave
before it moved.

### 1.5. One runner

Every transport MUST run a procedure through
`executeProcedure(procedure, call, clear, host)`
(`realm-procedures/contract.ts`), with its server's Clear and its server's
host. A procedure's work is reachable only through it: `defineProcedure`
keeps the work in a table only `executeProcedure` reads, so the value a
procedure module exports has no `run` to call (a module-private `WeakMap`,
chosen over a `run` member that only the lint would keep from being called).
`executeProcedure` clears the call once, with the requester, the
descriptor, the target the codec read and the transport (`http` or `mcp`,
which Clear records on the clearance as `transport`); then decodes the input;
then runs the procedure over the host. It answers
`Executed`: the result beside the clearance it ran under, which an HTTP
encoder may read, or a refusal. A failure of Clear itself MUST surface as
`ClearFailed`, so an adapter words it apart from a failure in the work, with
the wording the route gave each before it moved. On the realm server, a route
not yet served admits its caller in its own middleware chain or handler, and
is a gap (remediation).

## 2. Rationale

The connector (`/mcp`) calls the realm in process and must get the same
answer a route gives, with the same checks. A procedure is the one
implementation both can call. Declaring the level beside the work, instead of
deriving it from the HTTP method, lets an in-process caller ask at the right
level, and lets a test pin that the route's derived level equals the
declared one (ADR 006 §1.1). A refusal as a value is what an in-process
caller can act on; an HTTP response is not. Decoding the body after clearance
keeps a malformed body from an unauthenticated caller a `401`, not a `400`.
One runner is what makes those three hold for every transport at once: a
transport that cleared and ran on its own could decode first or run the
work under a clearance it built, and only the runner's order is tested.

The rule binds every route, not only new ones, so that the state of the
migration is visible where the code is: each existing route is listed as a
gap, and the ticket that moves it removes its entry. A new route meets the
rule from the day it is added, so nothing is built twice. A realm-server
procedure takes the realm server's own clearance rather than a realm's,
since its call names its target instead of being about the realm that
serves it (ADR 056 §1.5); either way, a procedure never admits its caller
itself. The two clearances extend one base, so code that handles any
procedure's clearance or outcome reads the caller, the user the call acts as
and the level in one way.

## 3. Considered options

- **Every route as an adapter over a procedure (chosen).**
- **Only new routes.** Rejected: the existing routes would be invisible to
  `scripts/adr-for.mts`, and nothing would say how far the migration has
  come.
- **Build a `Request` in process and send it through the realm's `handle`.**
  Rejected: permission and policy stay tied to HTTP, in-process code poses as
  a client to itself, and the realm server's routes are not on the virtual
  network.
- **Repeat the checks in the in-process caller.** Rejected: a second copy of
  the checks drifts from the routes and can skip one.
- **Each adapter clears and runs the procedure itself.** Rejected after it
  was built: the realm route, the realm-server route and `/mcp` each wrote the
  same three steps their own way, and `/mcp` held Clear before the procedure
  only by the order of two statements.
- **A posture computed from the input inside the descriptor.** Rejected: the
  registration and the route listing read a descriptor without any input, so
  a posture that depends on what the call names is a second procedure value,
  with a descriptor of its own.
- **A procedure resolves what Clear judges from its input (`callOf`).**
  Rejected after it was built: the target is the server's, the same for
  every procedure it serves, so a second implementation never came; the
  codec reads it, and a posture that depends on it is a second procedure.
- **A brand on the clearance without the import rule.** Rejected: a cast
  still makes one; the brand stops a literal, and the lint keeps `mint` in the
  Clear modules.
- **The procedure takes its server (`Realm`, or the realm server's deps)
  as its host.** Rejected: nothing would state what a procedure reads of its
  server, the realm members procedures read would become public, and a
  procedure could no longer be tested without a realm. A procedure's host is
  a `Pick` of its server's one host interface instead, which costs one line
  per procedure.
- **A method per route on `Realm`.** Rejected: procedures take the realm's
  collaborators as arguments, as `card-operations/` takes `OperationCore`, so
  they can be tested without a realm and moved without growing `Realm`.

## 4. Remediation

Known gaps are listed in [remediation/055.md](remediation/055.md).
