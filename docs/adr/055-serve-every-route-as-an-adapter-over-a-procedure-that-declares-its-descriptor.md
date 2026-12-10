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
  - packages/realm-server/middleware/cleared.ts
  - packages/realm-server/handlers/**
  - packages/realm-server/lib/oauth-provider/serve.ts
---

# 055. Serve every route as an adapter over a procedure that declares its descriptor

Every route is two parts: a **procedure**, the route's work as a function of
typed input and a `Clearance`, which returns a result or a `Refusal` value,
and an **adapter**, which decodes the request into that input and encodes the
result. The procedure declares a **descriptor** beside its code, naming the
level it needs and its posture, and the route's registration reads both from
it, instead of deriving the level from the HTTP method. So anything in the
process can call a route's work without building an HTTP request. Every
existing route, one method that parses, checks, works and responds, is a
known gap, moved one at a time. The types are in
`packages/runtime-common/realm-procedures/`.

## 1. Decision

### 1.1. Two parts

Every realm route and every realm-server route MUST be a procedure plus an
adapter. A procedure MUST have the one shape `Procedure`
(`realm-procedures/contract.ts`): it takes typed input, the clearance its
server's Clear granted, and a host of the collaborators it reads, and it MUST
return its result or a `Refusal` (`realm-procedures/refusal.ts`). The
clearance is a realm's `Clearance` (`realm-procedures/clearance.ts`) for a
realm route, and the realm server's `ServerClearance`
(`packages/realm-server/realm-procedures/clearance.ts`, ADR 056 §1.5) for a
realm-server route. Both extend `BaseClearance` (ADR 056 §1.2). The adapter MUST decode the request into the
procedure's input only after clearance (a realm-server route reads the realm
it names before, as its target: ADR 056 §1.5), MUST call the procedure, and MUST
encode the result or the refusal as the response. What stays HTTP-shaped (a
redirect by extension, `If-None-Match` and `304`, the response cache, the
headers) belongs to the adapter. A route that only carries another protocol
(the connector's `/mcp` transport, whose tools call procedures) or serves the
worker manager's own page does no realm work of its own and is not bound.

### 1.2. The descriptor

A procedure MUST declare an `OperationDescriptor`
(`realm-procedures/procedure.ts`), or for a realm-server route a
`ServerOperationDescriptor`
(`packages/realm-server/realm-procedures/procedure.ts`), which also names the
kind of target the call names and whose posture words its refusals by the
target rather than varying with the input, beside its code: its name, the level it
needs (`read`, `write` or `administer`) and its posture, which is the set of
route options that say how clearance's answer is treated. Both descriptors
extend `BaseDescriptor` (`realm-procedures/contract.ts`), which holds the
name, the level and the posture; what only one server declares (the realm
server's target, each server's posture options) stays on that server's
descriptor. A posture that
depends on what the call names MUST be a function of the input. The route's
registration MUST take the level and the posture from the descriptor, and
MUST NOT derive the level from the HTTP method. The level is the permission
the call requires (ADR 006 §1.1), not a stored permission level (ADR 006
§1.2): `administer` names what a `write` row of one's own grants.

### 1.3. What a procedure never does

A procedure MUST NOT read a credential, seek clearance, build an HTTP
response, or throw a refusal. A refusal the policy gate throws while the
procedure works MUST be caught at the procedure's boundary and returned as a
`Refusal`.

### 1.4. The clearance an adapter hands over

An adapter for a realm route MUST hand the procedure the clearance Clear
granted the call (`Cleared.outcome`), which the realm holds for the call's
request context. It MUST NOT build one with `clearanceOf`
(`realm-procedures/clearance.ts`): that is a view of what the context
records, and it cannot be asked again (`Clearance.ask`). An adapter MUST
answer a refusal the procedure returns with the response the route gave
before it moved.

## 2. Rationale

The connector (`/mcp`) calls the realm in process and must get the same
answer a route gives, with the same checks. A procedure is the one
implementation both can call. Declaring the level beside the work, instead of
deriving it from the HTTP method, lets an in-process caller ask at the right
level, and lets a test pin that the route's derived level equals the
declared one (ADR 006 §1.1). A refusal as a value is what an in-process
caller can act on; an HTTP response is not. Decoding the body after clearance
keeps a malformed body from an unauthenticated caller a `401`, not a `400`.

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
- **A method per route on `Realm`.** Rejected: procedures take the realm's
  collaborators as arguments, as `card-operations/` takes `OperationCore`, so
  they can be tested without a realm and moved without growing `Realm`.

## 4. Remediation

Known gaps are listed in [remediation/055.md](remediation/055.md).
