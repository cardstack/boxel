---
status: proposed
date: 2026-12-08
scope:
  - packages/runtime-common/realm.ts
  - packages/runtime-common/logged-url.ts
  - packages/runtime-common/realm-procedures/**
  - packages/runtime-common/anonymous-admission.ts
  - packages/runtime-common/oauth-route-admission.ts
  - packages/realm-server/realm-procedures/**
  - packages/realm-server/middleware/**
  - packages/realm-server/lib/mcp-realm-access.ts
  - packages/realm-server/lib/anonymous-search-admission.ts
  - packages/realm-server/handlers/**
  - packages/realm-server/routes.ts
  - packages/realm-server/utils/jwt.ts
---

# 056. Admit or refuse a realm call only in Clear

A realm decides whether a call may run in one function, **Clear**
(`clearRealmCall`), which runs every admission check in one fixed order and
answers with the `Clearance` the call runs under, or a `Refusal` as a value.
Nothing before Clear refuses a call, and nothing after it verifies a
credential or repeats a check. So every in-process caller gets the decision a
route gets, from the same code, and a reader has one place to look for who
may do what. The realm server has a Clear of its own (§1.5).

## 1. Decision

### 1.1. One place

A realm MUST admit or refuse a call only in its Clear, `clearRealmCall`
(`realm-procedures/clear.ts`), a free function over a host
(`RealmClearHost`) the realm builds for one call (`Realm.#clearHost`). Clear
MUST take the caller as their transport identified them (a `Requester`), the
descriptor of what the call runs, the call's target (`RealmTarget`, the URL
it names and nothing else) and the transport. An OAuth token's resource
scopes, which set its ceiling, are the requester's. Clear MUST NOT read a
credential or a `Request`. What only an HTTP call has, the HTTP side reads
into values before Clear (`HttpCallFacts`) and hands to Clear through its
host, never through the call. The route that answers reaches Clear as its
facts (`RouteFacts`), and its handler is bound to the request only once Clear
has cleared the call; what anonymous admission reads of the request (whether
it carries credentials, the client's address and class) reaches Clear as an
`AnonymousSource`. What Clear leaves (the context it opened, the route it
judged the call by) is held by the side that cleared the call.

Each transport identifies its caller before Clear and does nothing else: HTTP
with the builders in `realm-procedures/requester.ts`, `/mcp` in its
controller. A capture-URL token is a `capture` requester. Identify MUST NOT
refuse: a credential that does not verify is an `unidentified` requester that
says why, and Clear decides what that means. Identify checks only what the
credential is (a signature, an expiry, an OAuth token's lookup); revocation,
the permission-claim match and assume-user are Clear's decisions.

Every check that admits or refuses a call MUST run inside Clear, in this
order: run admission as one unit; connect-session admission (ADR 052 §1.3),
which a call presenting a connect session meets unless the route that answers
it answers without credentials, as an operational endpoint does, or the call
carries a run token; OAuth admission (a token Identify could not take, then the route map for an HTTP call, scope, ceiling, assume-user); the
run-write gate; the capture-URL token or the realm ACL, whose decision is
recorded; the archived seal for a caller the ACL allowed; policy and anonymous
admission for a caller the ACL declined, then the seal for one they admit; a
non-reader's `HEAD`; the index being available; the read question for a
`HEAD` its route answers with a read's headers; the anonymous budget; for a
route that stages a run's write, the run acting as a direct writer (a run
whose person the ACL declined is refused) or, for a removal, the run being one
that may write; for a route only an automation run may call
(`RouteOptions.admitsOnlyRuns`), any other caller, refused after every other
refusal so that a caller another step refuses hears that step's refusal; the
write lane of a route that asks about writes under a call judged as a read;
and, last, the session of a route that reads who is looking
(`RouteOptions.vouchesSession`), which a public read let through unchecked and
which refuses nothing. A new check MUST be added inside Clear, at its place in that order, and MUST NOT
be added to a route or an entry point. Three refusals carry out a decision Clear
made at a point only the route knows, and are not admission checks: the seal
Clear defers to a route (`Clearance.seal`); the realm ACL's refusal, which a
route that admits a caller only to the report on a write of their own
(`RouteOptions.admitsOnlyOwnWriteReports`) hands back once it reads the
call's input and finds it asks for anything else, since Clear sees only the
call's target; and the anonymous budget counted
once the call's cost is known or settled once it has run (Settle, §1.7),
which MAY replace the answer when the budget is spent. A limit on the
server's load or on a caller's rate across calls (search shedding, a
connection's rate bucket) is not an admission check either: it is refused by
the Limits step that runs after Clear, or, for a connection's own rate, by
its transport before any procedure runs (ADR 055 §1.5), since it decides
whether the server takes the call now, not whether the caller may make it.

### 1.2. A value, never a response

Clear MUST return a clearance or a `Refusal` (`ClearOutcome`). The realm's
HTTP side wraps that answer with the dispatch and request context its routes
read (`Cleared`); the wrapper is not Clear's answer. A `Clearance` and the
realm server's `ServerClearance` (§1.5) MUST both extend `BaseClearance`
(`realm-procedures/contract.ts`): the requester, the user the call acts as,
the level and the transport. A field both servers' clearances carry MUST be
declared there, once, with one meaning; a field only one carries MUST NOT be.
A clearance's requester MUST be the requester Clear was given, with what
Clear resolved about it, not one rebuilt from a request context. The user
the call acts as is the requester's bearer, except under assume-user, which
only a realm honours. Clear MUST NOT return an HTTP response. A refusal MUST
name the requester it refused and the user the call acted as, and SHOULD have
a reason of its own. A refusal MUST NOT carry a response; what a refusal is
shown as is set only by Disclose (§1.7). A refusal's kind
(`unauthenticated`, `insufficient`, `final`) records the decision the check
made, which the mapper and the refusal matrix read.

### 1.3. Nothing after Clear decides again

After Clear, a route, a handler or a dispatch MUST NOT verify a credential and
MUST NOT run a check Clear ran. A route that needs the ACL's answer at another
level or posture (a `HEAD` that answers a read, the capabilities check, a byte
serve a grant may reach) MUST have Clear ask again, as a step its route options
switch on (`RouteOptions.headAsksRead`, `RouteOptions.settlesWriteLane`,
`RouteOptions.vouchesSession`), and
MUST read the answer from Clear's outcome, never ask again itself. A re-ask
MUST decide from the requester Identify found, and MUST NOT verify its
credential again. The policy gate judges an
operation under the clearance's inputs (`Clearance.gateInputs`); it is not a
second admission.

Two procedures MAY verify their credential after Clear, each taking a connect
session as its input: the one that serves `DELETE <realm>_connect-session` (ADR
052 §1.4) and the one that serves `POST <realm>_connect-session/renew` (ADR 052
§1.5). Clear's connect-session admission refuses an expired session as dead, and
is not asked about a route that answers without credentials, so it cannot admit
either call. The disconnect ends the connection of a connect session even once
the session has expired, so that a visitor can always disconnect. The renewal
accepts a session expired within the renewal window, or replaced within the
grace, because a site renews a session that has run out, and judges it against
the connection row. Each procedure MUST verify the session's signature under the
connect key and that it names this realm, MUST accept it expired, and MUST
answer a call that presents none, or one that does not verify, as a session that
is `signed-out`. Each MUST act only on the connection the session names. The
exchange of a connect code (`POST <realm>_connect-session`) is no such
exception: its code and nonce are the procedure's input, not a credential, so
Clear admits it for any caller. The same holds for `POST <realm>_session`: the
Matrix OpenID token it verifies is the procedure's input, not a credential, so
Clear admits it for any caller.

### 1.4. The OAuth ceiling is Clear's

The ceiling an OAuth token's scopes set MUST be checked inside Clear, before
the realm's policy and before any public-read shortcut, and its refusal MUST
be final: neither the policy nor anonymous admission is asked about a token
the ceiling refused, on a public realm as on any other.

### 1.5. The realm server's Clear

The realm server MUST admit or refuse a call only in its own Clear, `clear`
(`packages/realm-server/realm-procedures/clear.ts`), apart from the limits on
load and rate that §1.1 leaves to the Limits step. Clear is a free function of the
requester, the descriptor, the target the call names (its caller, one realm,
several realms, or the server itself), the transport and a host. It MUST
return a `ServerClearance` or a `Refusal`, and §1.2 and §1.3 hold for it. It
MUST run its checks in this order: who may call; what the credential itself
allows; a secure session, where the posture asks for one; the OAuth ceiling
against the level, unless the posture says the call reaches no realm; the
target's ACL decision; the archived seal. Among what the credential allows,
Clear MUST refuse a caller whose OAuth token is for `/mcp`, the connector,
every call whose posture asks for the realm's administrators
(`asAdministrator`) or refuses the connector (`refusesConnector`), whatever
its scopes: deleting, archiving or publishing a realm, managing its host URLs,
claiming a domain, changing the user's bots, commands and incoming webhooks,
minting realm sessions, running a command, downloading a whole realm, and
forwarding a request that spends the user's credits. A procedure added later
that administers a realm or the user's bots, commands or webhooks, mints a
credential, runs a command or spends what no `/mcp` scope covers MUST set
`refusesConnector`, unless it already sets `asAdministrator`. A Boxel API
token on those calls MUST still be judged by its ceiling and the target, since
ADR 021 §1.6 lets boxel-cli make them. Calls on the caller's own account that
grant nothing beyond it (reading or editing the user's record and workspace
list, starting a checkout the user completes themselves) stay admitted to the
connector; no `/mcp` scope maps their routes. The seal MUST apply only where the posture asks for it,
and never at `administer`, since restoring a realm has to reach it. For an automation run, what its credential allows is its admission,
from the run's row on every call: the person it acts as kept their sessions,
the run is running and owned by its token's attempt, as that person, and the
person is a direct writer of its realm (ADR 026 §1.5). Clear MUST stop a run
it refuses because its person is no longer a direct writer, as a realm's Clear
does, and MUST admit a run only for a call whose target is its caller. A
service (an operator token, the monitor, the deploy, Stripe) is identified by
the middleware that verifies its own credential, as a `ServiceRequester`.
Clear MUST admit a service only for a call whose target is the server, and
only on a route whose posture names that service (and, for an operator token,
the scope it names). A worker job, whose signature the realm server verified
before Clear, acts for the platform and names no user. Clear MUST admit one
only where the posture names it as the one caller, and MUST NOT ask the
target's ACL about it; the archived seal applies to it as to any caller. A
call about the server MUST admit nobody but the service or the worker job its
posture names. Clear MUST
NOT ask a realm's policy: a call a policy could admit reaches the realm, which
judges it. So where a call names several realms and its posture carries the
ones the caller can't read, Clear MUST leave a caller with no credential who
can't read one of them still to be admitted, and the work asks those realms'
policies. When none admits the caller, the work refuses them as
`unauthenticated`: the one refusal the realm server's work makes in Clear's
place. A route reaches it through `execute`
(`packages/realm-server/realm-procedures/server.ts`), served by `serve`.
Before Clear, only two steps MAY answer a call: the middleware that verifies
the credential, or the worker-request route that verifies its signature, for a
credential that fails to verify or a route the OAuth route map doesn't admit
(ADR 021 §1.3); and the reading of the target, which
refuses a malformed or unregistered realm as a value that `serve` answers as
the route's own 400 or 404. The Matrix OpenID token that `POST /_server-session`
carries is that procedure's input, not a credential, as a connect code is
(§1.3): the procedure exchanges it with the homeserver for the session it
mints, so Clear admits that call for any caller.

### 1.6. What Clear records

The realm's access decision, which Clear and a re-ask both run, MUST be
`decideAccess` (`realm-procedures/access-decision.ts`): a function of the
requester, the level, the realm's permission rows, the call and a host for its
lookups, which answers the decision, what it records and the lines it logs, as
a value. It MUST NOT throw a refusal and MUST NOT write to a request context.
Its unit tests are the decision's specification: a change to what a requester
may do is a change there first. Each of Clear's steps MUST record what it
learns on the call's draft (`ClearanceDraft`), and the clearance MUST be
minted from that draft. The request context a route not yet served from a
procedure reads MUST be filled from what Clear recorded (`contextOf`), never
the draft from the context.

### 1.7. Disclose and Settle

Where a realm tells a caller less than the refusal it decided, the refusal
MUST keep its kind and reason, and only Disclose (`disclose`,
`realm-procedures/disclose.ts`) MAY set what it is shown as (`Refusal.shown`).
Every transport MUST word a masked refusal by its mask, so no transport tells
a caller more than another. What a response says about the realm (its URL,
whether it is publicly readable, whether error stacks are withheld) MUST be
read from the call's disclosure (`RequestContext.disclosure`), which
`disclosureOf` decides from the realm and what Clear recorded; a response MUST
NOT read the permission rows or the caller's identity for it. Whether a call
is charged against the anonymous budget once it has run MUST be decided only
by Settle (`settle`, `realm-procedures/settle.ts`), once per call: a call the
work answered is charged, and one nothing served is not.

## 2. Rationale

The realm's checks were spread through one long method, some refusing by
throwing and some by returning a finished response. Whether a call would be
refused, and by which check first, could be read only by following that
method end to end, and tested only through HTTP. The connector (`/mcp`) needs
the same decision without a request, and each new check or re-ask needs one
known place to go. One function with one return type is that place, and a
refusal as a value is what a test and an in-process caller can act on; the
bytes stay the HTTP mapper's (ADR 055 §1.4).

The order is fixed because it is observable: which refusal a caller gets when
several checks would refuse is part of what the realm promises, and the
refusal matrix records it.

The realm server needs one place too: its routes each checked the caller by
hand, in their own words, and the connector calls its procedures without
HTTP. Its calls name what they are about rather than being about the realm
that serves them, and none asks a realm's policy, so its clearance stops at
the coarse decision. It has no object whose private state the checks read,
so a free function with a host is the plain shape.

A realm sometimes tells a caller less than it decided: a policy's not-found
for a card the caller may not read, a sign-in prompt, a non-reader's `HEAD`.
Built as finished responses, those answers hid the decision from the logs,
the refusal matrix and `/mcp`, which each had to guess it back from a status.
Kept as the decision with a mask on it, every reader sees the truth and every
transport words the same mask. What a response says about the realm, and the
charge made once a call has run, had the same problem in other places, read
from rows and identity wherever a response was built; one step each gives
them one owner.

## 3. Considered options

- **A free function over a host the transport builds for each call
  (chosen).** The connector gets the realm's decision without an HTTP entry,
  and a test runs Clear against a fake host.
- **One public method on `Realm`.** Rejected: it took the
  call as it came in (a request, or an `/mcp` entry) and chose and bound the
  route itself, so the HTTP shape decided what every in-process caller
  passed, and its steps could be tested only through a realm.
- **Keep the checks in the pipeline and extract only the mapping.** Rejected:
  the connector could get the decision only by sending a request (ADR 055
  §3), and a new check could still land in a route.
- **Make the policy gate the one decision point, with the ACL as an input.**
  Rejected: the gate judges only callers the ACL declined (ADR 006 §1.3), and
  the OAuth and run admissions, which no policy may override, would move into
  a place built to override.
- **One `Clearance` for both servers, widened with a target.** Rejected: the
  gate's inputs, the deferred seal and the admitted anonymous caller would be
  empty for every realm-server call.
- **Two unrelated clearance types.** Rejected: the shared
  fields were declared twice, and a procedure had two shapes.
- **A base type that each server's clearance extends (chosen).**
- **Clear's steps write the request context, and the clearance is read back
  from it.** Rejected: the context records less than Clear learns (under
  assume-user only the assumed user), so the clearance named a different
  requester from the one Clear judged.
- **For a call about one realm, ask that realm's own Clear.** Rejected: it
  mounts every realm a call names, and an archived realm must be administered
  without being served.
- **A refusal that shows less than it decided gets a reason of its own (a
  `not-found` or `sign-in` reason).** Rejected: the reason would then name
  what the caller is told, not what the check decided, and the logs, the
  matrix and `/mcp` would lose the decision again.
- **The true refusal with a mask set by Disclose (chosen).**

## 4. Remediation

Known gaps are listed in [remediation/056.md](remediation/056.md).
