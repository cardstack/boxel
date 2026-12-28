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
  - packages/realm-server/lib/answer-sink.ts
  - packages/realm-server/lib/mcp-limits.ts
---

# 055. Serve every route as an adapter over a procedure that declares its descriptor

Every route is two parts: a **procedure**, the route's work as a value that
declares its **descriptor** (the level it needs and its posture), and an
**adapter**, a codec between the procedure and a transport. Every transport
runs a procedure through one function, `executeProcedure`, which clears the
call once and then runs the work. So anything in the process can call a
route's work without building an HTTP request, and gets the answer the route
gives. The types are in `packages/runtime-common/realm-procedures/`.

## 1. Decision

### 1.1. Two parts

Every realm route and every realm-server route MUST be a procedure plus an
adapter. A procedure MUST be a `Procedure` (`realm-procedures/contract.ts`)
made by `defineProcedure`: its descriptor (§1.2) beside its work, which takes
typed input, the clearance its server's Clear granted and a host of what it
reads, and MUST return its result or a `Refusal`
(`realm-procedures/refusal.ts`). A route reached in two entry modes (a read
and a write of one path) MUST be two procedure values, one per descriptor,
which MAY share one `run`. A realm route runs under a realm's `Clearance`, a
realm-server route under the realm server's `ServerClearance` (ADR 056 §1.5);
both extend `BaseClearance`.

The adapter MUST read what the call names (its target, of the type its
server's Clear judges) from the transport, MUST hand the call to
`executeProcedure` (§1.5) with the rest of its input decoded only once Clear
admits the call, and MUST encode the result or the refusal as the
transport's answer. A malformed or missing target, and a malformed input, is
a refusal (`invalid-input`, `not-found`), never a throw. The adapters are
`Realm.serve`, the realm server's `serve`
(`packages/realm-server/realm-procedures/http.ts`), and `/mcp`'s in-process
access
(`packages/realm-server/lib/mcp-realm-access.ts`). What stays HTTP-shaped (a
redirect by extension, `If-None-Match` and `304`, the response cache, the
headers) belongs to the adapter. A route that only carries another protocol
(`/mcp`'s transport) or serves the worker manager's own page does no realm
work and is not bound.

### 1.2. The descriptor

A procedure MUST declare a `RealmDescriptor` (`realm-procedures/procedure.ts`),
or for a realm-server route a `ServerDescriptor`
(`packages/realm-server/realm-procedures/procedure.ts`), which also names the
kind of target. Both extend `BaseDescriptor`: the procedure's name, the level
it needs (`read`, `write` or `administer`) and its posture, the options that
say how Clear's answer is treated. Each server keeps its own posture
vocabulary. A descriptor's posture MUST be a plain value; a posture that
depends on what the call names MUST be a second procedure value with its own
descriptor. The route's registration MUST take the level and the posture from
the descriptor, and MUST NOT derive the level from the HTTP method. The level
is the permission the call requires (ADR 006 §1.1), not a stored permission
level (ADR 006 §1.2). "Operation" stays the card operations' word
(`card-operations/`).

### 1.3. What a procedure never does

A procedure MUST NOT read a credential, seek clearance, build an HTTP
response, or throw a refusal. A refusal the policy gate throws while the
procedure works MUST be caught at the procedure's boundary and returned as a
`Refusal`. A refusal the work returns MUST name what it refuses by a reason of
its own (`RefusalReason`, `realm-procedures/refusal-value.ts`): what the call
asked conflicts with what is there (`conflict`), would create what is
already there (`already-exists`), can't be done as asked
(`unprocessable`), isn't ready yet (`too-early`), or is a card write, a
file write or an operations batch the work refused at a status of its
choosing (`card-write-refused`, `file-write-refused`,
`operations-refused`), or is an atomic batch the write refused, a malformed
one included (`atomic-write-refused`), beside the reasons Clear gives. A
refusal that carries out a decision Clear deferred to the route (ADR 056
§1.1: the archived seal, or the realm ACL's refusal of a caller asking for
anything but the report on a write of their own) keeps the reason Clear decided. What fails rather than refuses, because the server or an upstream
couldn't serve a call Clear admitted, MUST be thrown, never returned as a
refusal. A failure the work words for its caller is a `ProcedureFailure`
(`realm-procedures/contract.ts`) with its status, a 5xx, which every
transport answers in those words: HTTP at that status, `/mcp` as
`unavailable`. A route that answers such a failure in an error document of
its own MAY word it in its codec (`RealmCodec.failed`) at the same status. The work
reports it where it decides it, so no transport reports it again. Any other
throw is answered as the route's own failure.
Nothing but a server's Clear MAY make a clearance: a clearance carries a brand
(`Minted`) that only `mint` sets, and `mint` and `clearanceFrom` MUST be
imported only where a Clear is written and in tests. A server's Clear MUST be
run only by its server: `clearRealmCall` by `realm.ts`, the realm server's
`clear` by its runner (`packages/realm-server/realm-procedures/server.ts`) and
its adapter. Each package's lint holds these rules, and refuses a cast that
names a clearance type. A procedure's host MUST be a `Pick` of its server's
one host interface (the realm's `RealmProcedureHost`, the realm server's
`RealmServerDeps`), so it states what it reads and is tested without its
server. A procedure MUST NOT import `Realm`. A procedure whose answer goes out
as it arrives, as a forward's does, MUST write it to the answer sink its codec
hands it as input (`AnswerSink`, `packages/realm-server/lib/answer-sink.ts`),
which the transport implements, and never to a response.

### 1.4. The clearance an adapter hands over

The procedure MUST run under the clearance its server's Clear granted that
call, as `executeProcedure` hands it over. An adapter MUST NOT build one or
reuse one granted another call. A realm route not yet served from a procedure
reads the call's request context, which the realm fills from what its Clear
recorded (ADR 056 §1.6), never the reverse. An adapter MUST answer a refusal
the procedure returns with the response the route gave before it moved.

### 1.5. One runner

Every transport MUST run a procedure through
`executeProcedure(procedure, call, clear, limits, host)`
(`realm-procedures/contract.ts`), with its server's Clear and host and the
Limits step its runner applies. The work
is reachable only through it: `defineProcedure` keeps it in a module-private
table, so an exported procedure has no `run` to call. `executeProcedure`
clears the call once (requester, descriptor, target, transport), then holds
it to the Limits step, then decodes the input, then runs the work, and
answers `Executed`: the result beside its clearance, or a refusal. A failure
of Clear itself MUST surface as `ClearFailed`, so an adapter words it apart
from a failure in the work, as the route did before it moved. A refusal class
the work throws despite §1.3 MUST be answered as the refusal it is, on every
transport.

The Limits step (`LimitsStep`) is handed the clearance and the descriptor,
and answers a refusal or lets the call go on. A limit that protects the
server or bounds a caller's rate (load shedding, a rate bucket) MUST be
applied there, never by middleware that matches a route's URL, so a route
and `/mcp` are limited alike. The one exception is a rate keyed by a
connection the transport has already authenticated, which the transport MAY
take once per request before it runs any procedure: `/mcp`'s handler takes
each tool call's token from its connection's `call` bucket (`takeCall`),
whatever the call's procedures are and whether or not Clear admits them.
Each runner passes its own step: a realm serves its routes with `noLimits`,
and `Realm.execute` takes the step from its caller; the realm server's route
adapter sheds a search (`realm-procedures/limits.ts`), and `/mcp` also takes
the prerender pool's bucket a procedure names (`lib/mcp-limits.ts`). A procedure declares what it is held to
beyond its runner's own in its descriptor's `limits` (`shed`, `bucket`). A
step that holds something for the call (a search slot) MUST keep its release
in its own closure, released by the runner that built it, since the work's
result can outlive `executeProcedure`. A limit only the work can tell it meets (a
definition the cache doesn't hold) MUST be taken through the `WorkLimits`
`executeProcedure` hands the work, which reaches the step's `take` under the
call's clearance, and its refusal MUST be the work's answer.

## 2. Rationale

The connector (`/mcp`) calls the realm in process and must get the answer a
route gives, with the same checks. A procedure is the one implementation both
call. Declaring the level beside the work lets an in-process caller ask at
the right level, and lets a test pin it (ADR 006 §1.1). A refusal as a value
is what an in-process caller can act on; a response is not. Decoding after
clearance keeps a malformed body from an unauthenticated caller a `401`, not a
`400`. One runner makes all three hold for every transport at once: a
transport that cleared and ran on its own could decode first or run under a
clearance it built. The Limits step sits after Clear because a limit on the
call itself (a search slot, a render's bucket) is spent only on a call the
caller may make, and before the decode so a call over a limit costs no
decode and no work. A connection's own rate is taken before Clear instead:
`/mcp` knows the OAuth grant before any procedure runs, and counting there
makes a call Clear refuses cost a token, so a connection can't make Clear's
lookups as often as it likes by calling what it can't read, and a tool call
counts once however many procedures it runs.
Middleware keyed by URL runs before anyone is identified and never sees an
in-process call, so `/mcp` would skip it. The cost is that a search shed under load has
already been identified and cleared, which reads its body and, for a
federated search, maps its host URLs: more than the middleware spent before
it, and still far less than the search it stands in for.

The rule binds every route, not only new ones, so the migration's state is
visible where the code is: each existing route is a gap until its ticket
moves it. A realm-server procedure takes the realm server's clearance, since
its call names its target rather than being about the realm that serves it
(ADR 056 §1.5).

## 3. Considered options

- **Every route as an adapter over a procedure (chosen).**
- **Only new routes.** Rejected: the existing routes would be invisible to
  `scripts/adr-for.mts`, and nothing would say how far the migration has come.
- **Build a `Request` in process and send it through the realm's `handle`.**
  Rejected: permission and policy stay tied to HTTP, in-process code poses as
  a client to itself, and the realm server's routes are not on the virtual
  network.
- **Repeat the checks in the in-process caller.** Rejected: a second copy
  drifts and can skip a check.
- **Each adapter clears and runs the procedure itself.** Rejected: each wrote the same three steps its own way, and `/mcp` held
  Clear before the procedure only by the order of two statements.
- **Limits as middleware keyed by the route's URL.** Rejected: it runs
  before the caller is identified, so it can't key by caller, and an
  in-process call never passes through it, so `/mcp` would need a second
  copy of each limit.
- **Limits inside each procedure's work.** Rejected: every procedure would
  repeat them, and a call over a limit would pay for its decode first.
- **A connection's call rate in each procedure's Limits step.** Rejected: a
  call Clear refused took no token, so calls to what the caller can't read
  were never limited, and a tool call that ran two procedures took two.
- **A pre-Clear step in `executeProcedure` for every transport.**
  Rejected: only `/mcp` has a connection to key a rate by, and a tool call
  that ran two procedures would still take two tokens.
- **A release for what the step holds, on `Executed`.** Rejected: every
  adapter would have to remember to call it, and the route's search hands
  its slot back early from its own handler, which the step's closure
  reaches through the request.
- **A posture computed from the input inside the descriptor.** Rejected: the
  registration and the route listing read a descriptor without any input.
- **A procedure resolves what Clear judges from its input (`callOf`).**
  Rejected: the target is the server's, the same for every
  procedure, so the codec reads it.
- **A brand on the clearance without the lint.** Rejected: a cast still makes
  one; the brand stops only a literal.
- **The procedure takes its server as its host.** Rejected: nothing would
  state what it reads, the realm members it reads would become public, and it
  could not be tested without a realm.
- **A method per route on `Realm`.** Rejected: procedures take the realm's
  collaborators as arguments, as `card-operations/` takes `OperationCore`, so
  they are tested without a realm and don't grow `Realm`.

## 4. Remediation

Known gaps are listed in [remediation/055.md](remediation/055.md).
