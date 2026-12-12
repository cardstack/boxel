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
  - packages/realm-server/handlers/**
  - packages/realm-server/routes.ts
  - packages/realm-server/utils/jwt.ts
---

# 056. Admit or refuse a realm call only in Clear

A realm decides whether a call may run in one function, **Clear**
(`clearRealmCall`), which runs every admission check in one fixed order and
answers with the `Clearance` the call runs under, or a `Refusal` as a
value. Nothing before Clear refuses a call, and nothing after
it verifies a credential or repeats a check; a route that needs the answer
at another level asks the clearance it holds. So the connector and every
other in-process caller get the same decision a route gets, from the same
code, and a reader of the realm has one place to look for who may do what.
The realm server has a Clear of its own, a free function that judges the
target a call names and stops short of any realm's policy (§1.5).

## 1. Decision

### 1.1. One place

A realm MUST admit or refuse a call only in its Clear, `clearRealmCall`
(`realm-procedures/clear.ts`), a free function over the realm
(`RealmClearHost`), which the realm builds for one call (`Realm.#clearHost`).
Clear MUST take the caller as their transport identified them, a
`Requester`; the descriptor of what the call runs, whose posture Clear treats
its answer by; the call's target (`RealmTarget`), the URL it names and
nothing else; and the transport. The scopes of the OAuth resource a token was
issued for, which set its ceiling, are the requester's
(`UserRequester.oauth.resourceScopes`), set by every Identify that builds an
OAuth requester. Clear MUST NOT read a credential or a `Request`. What only an
HTTP call has, the HTTP side reads into values before Clear (`HttpCallFacts`
in `realm.ts`: how its log lines name it, whether it carries a run token, its
in-process search) and hands to Clear through its host, never through the
call; `/mcp` has none. What Clear leaves for the side that cleared the call
(the context it opened, the dispatch it bound) is that side's to hold, not
the call's. The OAuth caller's token is removed from the request by the HTTP
side, once Clear has judged the call. Three steps still read the request
through functions the HTTP side binds to it in `HttpCallFacts`: the run
token's admission, the route's dispatch, and anonymous admission by address;
narrowing them to values is a known gap (remediation).

Each transport identifies its caller before Clear and does nothing else: HTTP
with the builders in `realm-procedures/requester.ts` (`requesterFromRequest`,
over one builder per credential family), `/mcp` in its controller. A
capture-URL token is identified as a `capture` requester, beside the caller
its other credential identifies. Identify MUST NOT refuse: a credential that
does not verify is an `unidentified` requester that says why, and Clear
decides what that means for the call. Identify checks only what the
credential is (a signature, an expiry, an OAuth token's provider lookup);
revocation, the permission-claim match and assume-user are decisions, made in
Clear.

Every check that admits or refuses a call MUST run inside Clear, in this
order: run admission as one unit; OAuth admission (a token Identify could not
take, then the route map for an HTTP call, scope, ceiling, assume-user);
the run-write gate; the capture-URL token or the realm ACL, whose decision is
recorded; the archived seal for a caller the ACL allowed; policy and
anonymous admission for a caller the ACL declined, then the seal for one they
admit; a non-reader's `HEAD`; the index being available; and the anonymous
budget. A new check MUST be added inside Clear, at its place in that order,
and MUST NOT be added to a route or to an entry point. Two refusals carry out
a decision Clear made, at a point only the route knows, and are not admission
checks: the seal Clear defers to a route that applies it itself
(`Clearance.seal`), and the anonymous budget counted once the call's cost is
known (`AnonymousAdmission.count`, `commitOptions`) or settled once it has run
(`AnonymousAdmission.charge`), which MAY replace the answer when the budget is
spent.

### 1.2. A value, never a response

Clear MUST return a clearance or a `Refusal` (`ClearOutcome`,
`realm-procedures/contract.ts`; a realm's is `Outcome`). The realm's HTTP side
wraps that answer with the dispatch and the request context its routes read
(`Cleared`, from `Realm.clearRequest`); the wrapper is not Clear's answer.
Each package's lint keeps `clearanceFrom` and `clearRealmCall`, beside
`mint`, to the modules ADR 055 §1.3 names. A
`Clearance` and the realm server's `ServerClearance` (§1.5) MUST both extend
`BaseClearance` (`realm-procedures/contract.ts`): the requester, the user the
call acts as, the level and the transport. Only a Clear makes one (ADR 055
§1.3). A clearance's requester MUST be the requester Clear was given, with
what Clear resolved about it (a run's automation card, an OAuth ceiling), not
one rebuilt from what a request context records. A field both servers'
clearances carry MUST be declared there, once, with one meaning. A field only
one server's clearance carries MUST NOT be: it stays on that server's type.
The user the call acts as is the requester's bearer, except where the server
that cleared the call honours assume-user; only a realm does. Clear MUST NOT
return an HTTP response. A refusal MUST name the requester it refused and the
user the call acted as. A refusal SHOULD have a reason of its own. A check
that still words its refusal as a response MUST carry that response inside a
`Refusal` whose reason is `http` (`wordedRefusal`), with the kind the decision
had. A refusal's kind records the decision the check made (`unauthenticated`,
`insufficient` or `final`), which the mapper and the refusal matrix read; it
does not say whether a later check could still admit the call, since none can.

### 1.3. Nothing after Clear decides again

After Clear, a route, a handler or a dispatch MUST NOT verify a credential and
MUST NOT run a check Clear ran. A route that needs the ACL's answer at another
level or posture (a `HEAD` that answers a read, the capabilities check, a byte
serve a grant may reach) MAY ask the clearance it holds again, and MUST do so
through the clearance (`Clearance.ask`), not by running the permission check
anew. A re-ask MUST decide from the requester Identify found when the call
reached Clear, and MUST NOT verify its credential again. The policy gate
judges an operation under the clearance's inputs (`Clearance.gateInputs`); it
is not a second admission.

### 1.4. The OAuth ceiling is Clear's

The ceiling an OAuth token's scopes set on what its user may do MUST be
checked inside Clear, before the realm's policy and before any public-read
shortcut, and its refusal MUST be final: neither the policy nor anonymous
admission is asked about a token the ceiling refused, on a public realm as on
any other.

### 1.5. The realm server's Clear

The realm server MUST admit or refuse a call only in its own Clear, `clear`
(`packages/realm-server/realm-procedures/clear.ts`), a free function of the
caller's requester, the operation's descriptor, the target the call names (its
caller, one realm, several realms, or the server itself) and a host of
collaborators. It also takes the call's transport, which it records on the
clearance. It MUST return a `ServerClearance`, which extends `BaseClearance`
(§1.2), or a `Refusal`, and §1.2 and §1.3 hold for it as for a realm's Clear.
It MUST run its checks in this order: who may call; what the credential itself
allows; a secure session, where the route's posture asks for one; the OAuth
ceiling against the level; the target's ACL decision; the archived seal. The
seal MUST apply only where the route's posture asks for it, and never at
`administer`, since restoring a realm has to reach it: routes answer an
archived realm differently. Its steps do not include a run's admission, which
the routes a run's token reaches still make themselves (Remediation). It MUST
NOT ask a realm's policy: a realm-server call that a policy could admit
reaches the realm, which judges it. A route reaches it through `execute`
(`packages/realm-server/realm-procedures/server.ts`), which runs
`executeProcedure` with it over the realm server's deps (`RealmServerDeps`),
served by `serve`
(`packages/realm-server/realm-procedures/http.ts`); a route not yet served
admits its caller itself and is a gap (remediation). Before Clear, only two
steps MAY answer a call: the middleware that verifies the credential, for a
credential that fails to verify or a route the OAuth route map doesn't admit
(ADR 021 §1.3); and the reading of the target, for a realm that is malformed
or not registered, which the codec refuses as a value (`invalid-input`,
`not-found`) that `serve` answers as the route's own 400 or 404.

### 1.6. What Clear records

The realm's access decision, which Clear and a re-ask both run, MUST be
`decideAccess` (`realm-procedures/access-decision.ts`): a function of the
requester, the level, the realm's permission rows, the call and a host for
its lookups, which answers the decision, what it records about the caller and
the lines it logs, as a value. It MUST NOT throw a refusal and MUST NOT write
to a request context; the realm maps a refusal to the class it throws only
where it calls `decideAccess`. Its unit tests
(`packages/runtime-common/tests/access-decision-test.ts`) are the decision's
specification: a change to what a requester may do at a level is a change
there first. Each of Clear's steps MUST record what it
learns about the caller on the call's draft (`ClearanceDraft`), and the
clearance MUST be minted from that draft. The request context a route not yet
served from a procedure reads MUST be filled from what Clear recorded
(`contextOf`), and never the draft from the context.

## 2. Rationale

The realm's checks were spread through one long method, some refusing by
throwing a class and some by returning a finished response, with the route
and the handler call in between. Whether a given call would be refused, and
by which check first, could only be read by following that method end to
end, and could only be tested through HTTP. The connector (`/mcp`) needs the
same decision without an HTTP request, and each check or re-ask added to the
realm needs one known place to go. One function with one return type is that
place. A refusal as a value is what a test can assert the caller of, and what
an in-process caller can act on; the bytes stay the HTTP mapper's (ADR 055
§1.4).

The order is fixed because it is observable: which refusal a caller gets when
several checks would refuse is part of what the realm promises (the refusal
matrix records it), and a check moved earlier or later changes it.

The realm server needs the same one place, for its own reasons. Its routes
each checked the caller by hand, a realm at a time, in their own words, and
the connector calls its procedures without HTTP. Its calls differ from a
realm's in two ways that shape its Clear: a call names what it is about,
rather than being about the realm that serves it, and no realm-server route
asks a realm's policy, so its clearance stops at the coarse decision. It has
no object whose private state the checks read, so a free function with a
host (the database, the homeserver's name, the OAuth resource) is the plain
shape, as `authorizeRealms` already was.

## 3. Considered options

- **A free function over a host the transport builds for each call
  (chosen).** The host names what the checks read of the realm, and the
  transport binds what they read of the call to it, so the connector gets the
  realm's decision without an HTTP entry, and a test runs Clear against a
  fake host.
- **One public method on `Realm`.** Rejected after it was built: it took how
  the call came in (a request, or an `/mcp` entry) and chose and bound the
  route itself, so every in-process caller had to take the HTTP shape (an
  `/mcp` call carried a dispatch that threw if run), and its steps could be
  tested only through a realm.
- **Keep the checks in the pipeline and extract only the mapping.** Rejected:
  the connector could then get the realm's decision only by sending a
  request, which ADR 055 §3 rejected, and a new check could still land in a
  route.
- **Make the policy gate the one decision point, with the ACL as an input.**
  Rejected: the gate judges only callers the ACL declined (ADR 006 §1.3);
  moving the ACL into it would ask the policy about callers the ACL already
  admits, and would move the OAuth and run admissions, which no policy may
  override, into a place built to override.

- **For the realm server, widen the realm's `Clearance` with a target, one
  type for both servers.** Rejected: the policy gate's inputs, the deferred
  seal and the admitted anonymous caller would be empty for every
  realm-server call, and no procedure runs on both servers.
- **Clear's steps write the request context, and the clearance is read back
  from it.** Rejected: the context records less than Clear learns (under
  assume-user only the assumed user, a delegated session as a session), so a
  clearance read from it named a different requester from the one Clear
  judged.
- **Two unrelated clearance types.** Rejected after it was built: the
  requester, the user the call acts as and the level were declared twice,
  and a procedure had two shapes, which ADR 055 §1.1 set out to avoid.
- **A base type that each server's clearance extends (chosen).** The three
  fields every clearance carries are declared once. Each server adds its own,
  so neither type holds a field that is always empty, and a procedure still
  names the one clearance its server grants.
- **For a call about one realm, ask that realm's own Clear.** Rejected: it
  mounts every realm a call names, an archived realm must be administered
  without being served, and administering a realm is not a realm route.

## 4. Remediation

Known gaps are listed in [remediation/056.md](remediation/056.md).
