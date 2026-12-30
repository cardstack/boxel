---
status: accepted
date: 2026-11-10
scope:
  - packages/runtime-common/realm.ts
  - packages/runtime-common/**/*run-token*
  - packages/realm-server/**/*run-token*
  - packages/realm-server/handlers/handle-ai-batches.ts
  - packages/realm-server/realm-procedures/procedures/ai-batches.ts
  - packages/runtime-common/**/*run-overlay*
  - packages/realm-server/**/*run-overlay*
  - packages/realm-server/lib/key-bindings.ts
  - packages/realm-server/lib/key-uses.ts
  - packages/runtime-common/card-operations/call-api.ts
  - packages/runtime-common/automation-run-limits.ts
  - packages/runtime-common/tasks/run-automation.ts
  - packages/runtime-common/automations.ts
  - packages/realm-server/handlers/handle-request-forward.ts
  - packages/realm-server/realm-procedures/procedures/request-forward.ts
  - packages/realm-server/middleware/index.ts
  - packages/realm-server/middleware/identify-federated-caller.ts
  - packages/realm-server/prerender/render-runner.ts
  - packages/realm-server/prerender/affinity.ts
  - packages/runtime-common/in-memory-sessions.ts
  - packages/runtime-common/realm-auth-client.ts
  - packages/host/app/utils/realm-sessions.ts
  - packages/host/app/utils/auth-service-worker-registration.ts
  - packages/host/app/routes/command-runner.ts
  - packages/host/app/services/realm.ts
  - packages/host/app/tools/run-automation.ts
  - packages/host/app/tools/run-realm-code.ts
  - packages/runtime-common/automation-admission.ts
  - packages/runtime-common/automation-read-realms.ts
  - packages/runtime-common/automation-reader-list.ts
  - packages/realm-server/handlers/handle-archive-realm.ts
  - packages/realm-server/realm-procedures/procedures/archive-realm.ts
  - packages/realm-server/handlers/handle-delete-realm.ts
  - packages/realm-server/realm-procedures/procedures/delete-realm.ts
  - packages/realm-server/handlers/realm-destruction-utils.ts
---

# 026. Give an automation run a token for its realm alone, and act as a person through `Realm.handleAutomation`

An automation's script runs with nobody watching, in a prerender tab that the
server doesn't trust. So the realm server, not the tab, decides what
each of a run's calls may do. A run gets a token of its own that reaches only
its automation's realm, and the other realms its automation's card names,
each for the access the card names. Every call with that token goes through
`Realm.handleAutomation`, which checks it against the run and the
automation's declaration. Each call also takes the full permission check as
the person the run acts as, never as the realm's own user. A realm the card
names is reached only while the payer administers it. This ADR builds on
ADR 006 and ADR 024 §1.3.

## 1. Decision

### 1.1. The run's identity

A run MUST act as one person, the run's identity: the payer for a scheduled
run (cron, one-time or webhook), and the person who clicked for Preview and
Run now. A run that a pause held acts, from the resume on, as the person who
resumed the automation (ADR 030 §1.5). The payer MUST be the direct writer
who switched the automation on or last resumed it.

### 1.2. One token per run, for its realm alone

Each run MUST get a token minted for that run, for the run's identity, that
names the run. The token MUST admit read and write in the automation's realm,
read in the base and catalog realms, and the access §1.6 allows in the realms
the automation's card names, and no access in any other realm. The
realm-server routes that serve a run (§1.3) also admit it. Every call the
script makes MUST carry that token. The host MUST keep the token outside
QuickJS and add it to the run's requests. It MUST NOT write the token
anywhere the tab keeps state, such as `localStorage` or a cookie.

Other code in the tab can still reach the token, so a tab that runs a run
MUST NOT hold any session or token except the tokens of runs with the same
realm and the same identity. It MUST NOT hold the run identity's ordinary
realm session, or the prerender auth that `prepareRunCommand` mints for an
ordinary `run-command`.

The worker MUST commit a run's writes with a token of its own, which it
never hands to the tab, minted with the run token so a revocation that
refuses one refuses the other. Once the run's commit is decided (§1.6), the
worker MAY finish it with a token of its own that admits only the realm's
commit route, minted for each try rather than with the run token, since a
decided commit is never undone. A realm's commit routes MUST admit only a
token the worker holds, and MUST refuse the token the run's tab holds
(ADR 025 §1.4). The worker's commit token MUST NOT admit any other call.

A run, and switching an automation on, MUST NOT be refused because of the
realms the modules its cards load come from, or because a policy grant gives
write to a module in the automation's realm that the run loads.

### 1.3. Every call goes through `Realm.handleAutomation`

The realm server MUST handle each request to a realm that carries a run
token through `Realm.handleAutomation`, and through no other entry point.
`Realm.handleAutomation` MUST refuse a call unless the run's row says the run
is still running, its time limit has not passed, its caps are not spent, and
the run's identity is a direct writer of the automation's realm (§1.5). The
worker's token that finishes a decided commit (§1.2) is the one exception: it
reaches only the realm's commit route, and is admitted while that realm's
batch hasn't landed and the run's identity is a direct writer. A cancel or a
pause MUST stop the run's next call, except that a run whose commit was
claimed finishes it. A pause MUST also let a pass that ADR 030 §1.5 lets
finish finish, and, when it pauses for a card that no longer reads as a
declaration, let a running run finish.

A realm-server route that serves a run's requests to no realm, such as
forwarding its AI requests or the batch path (ADR 030), MUST make the same
checks against the run's row before it acts: the token verifies under the
run-token key, its identity's sessions were not revoked after it was minted,
the run is running and owned by the token's attempt, the run's identity is a
direct writer of the automation's realm, and the caps that bound what the
route does are not spent. Every other realm-server route MUST NOT admit a run
token as a credential: a route that takes a session MUST refuse one, and a
route that takes no credential, or checks one of its own, MUST answer a
request that carries one as it answers a request that carries none.

Only a run token MUST reach automation mode. The server MUST treat a request
as an automation call because it carries a run token, and for no other
reason. A binding approved only for automations MUST NOT admit a request
without one.

### 1.4. The server enforces the declaration

A `callApi` entry in a run's call MUST be an automation call, admitted
through `automationAdmission` for the run's identity. It MUST be refused when
the automation does not declare its operation. A write MUST target only the
automation's realm. A run MUST NOT write the realm's `realm.json`, the card
its `policy` names, any `RealmPolicy` card, or any automation card. The
server MUST read the declaration from the indexed automation card, as data,
and MUST NOT run card code to learn it.

The server MUST meter a run's counts (`callApi` calls, response bytes,
`resolve` calls, writes) where it does the work, and MUST NOT take a count
from the tab. Each automation call whose slots a share or a personal key
fills MUST be recorded in `key_uses` with `mode = 'automation'` and the run's
id.

### 1.5. Act as a person, never as the realm

Every call and write of a run MUST take the full permission check as the
run's identity (ADR 006). The run's identity MUST be a direct writer of the
automation's realm when the run is admitted and at each of the run's calls,
and a call that finds it is not MUST stop the run: end it, or hold a run
that has waited on a batch as ADR 030 §1.5 says. That MUST be confirmed
again just before the run's writes commit. A run MUST NOT act as the realm's own
user, as a service identity, or through `assume-user`. A policy grant MUST
NOT make a user a payer or a run's identity.

### 1.6. Other realms a run reaches

An automation's card MAY name other realms for its runs to reach, each with
an access of `read` or `write`. A named realm MUST be served by the realm
server that serves the automation's realm, and switching on and resuming MUST
refuse one it doesn't serve or that is archived. The realm registry, not a
permission row, MUST decide whether the server serves a realm. A named realm MUST NOT be the automation's own
realm, the base realm or the catalog realm, and the card MUST NOT name a
realm twice. The server MUST read the named realms from the indexed card, as
data, like the rest of the declaration (§1.4).

The payer MUST be a direct writer of every realm the card names, whatever the
access. Switching the automation on and resuming it MUST refuse a card naming
a realm the payer doesn't directly write, and the refusal MUST name the
realm. A run's admission MUST check it again for the run's identity. A
refusal of the payer, in a run of the automation's triggers, MUST pause the
automation. A refused Preview or Run now MUST NOT pause it. `Realm.handleAutomation` on
a named realm MUST refuse a call unless the run's identity is a direct
writer of that realm.

A run's `callApi` calls MUST go only to the automation's own realm, where
they are metered (§1.4). A named realm MUST refuse a run's `callApi`, whatever
the access the card gives it, before the call is counted or sent.

The caps snapshot MUST record the realms the payer agreed to and the access
of each (ADR 028 §1.3). A card edit that names a realm the snapshot lacks, or
asks for `write` where the snapshot holds `read`, MUST pause the automation
until a resume. A card edit that drops a realm or lowers its access MUST NOT
pause it, and the snapshot MUST drop that realm or access too. A token for a
run of the automation's triggers MUST admit only what both the card and the
snapshot name, so an edit the server hasn't yet paused the automation for
reaches nothing the payer didn't agree to. A Preview or Run now acts as the
person who clicked, whom admission finds a direct writer of every realm the
card names, so its token admits what the card names.

A run's script MUST read a named realm only as data: file text, card
documents as the realm serves them, directory listings and search results.
The tab MUST hold no session for a named realm: each call the script makes
to one carries the run token. A module that a run's cards load from a named
realm loads as it would for anyone, with no session (§1.2).

A named realm with `write` access MUST take a run's writes the way the
automation's realm does: staged in the run's overlay, held to the same
refusals (§1.4) and to no deletes, and counted against the one `writes` cap.
A run that writes named realms MUST commit every realm together, all or
nothing. Before any realm writes, every realm MUST confirm it would take the
run's writes (direct write, the `writes` cap, the refusals above), and a
realm that would refuse MUST leave every realm unwritten. The commit MUST
then be decided once, for every realm, in one transaction, and a decided
commit MUST NOT be undone: each realm MUST write its batch from the run's
staged writes, which the decision keeps, and a batch that doesn't land MUST
be written again, by the run and by later passes, until every realm's batch
has landed. A realm whose identity is no longer a direct writer MUST hold
its batch until a later pass finds the identity a direct writer again. The
automation's realm MUST land last. The run MUST become complete only once
every realm's batch has landed, and its log MUST say which realms are still
to land. A named realm MUST commit a run's writes only as part of a decided
commit. While a run's decided commit hasn't landed in every realm, a later
run of the automation MUST NOT run its script: the later run's attempt first
finishes the earlier commit, and leaves its slot when it can't. A named realm
deleted after the decision MUST drop out of the commit, with the writes the
run staged for it, so the commit's other realms can land. Deleting the
automation's own realm MAY drop its runs' decided commits that haven't
landed, since no realm then holds the automation.

Archiving a named realm MUST pause every automation whose snapshot names it.
Deleting a named realm MUST take it out of every snapshot in the transaction
that deletes it, so a realm later made at the same URL is one no payer agreed
to, and MUST then pause those automations. A run's admission that finds a
named realm archived or gone MUST refuse the run, and in a run of the
automation's triggers MUST pause the automation for that reason, not as a
payer who lost access. A pause for a named realm MUST
record and name that realm.

A realm's direct writers MUST be able to see every switched-on automation in
another realm whose runs reach their realm, with its state, the card's title
as the payer last agreed to it and, under ADR 011, its payer. The listing
MUST NOT offer to open a card the viewer can't read.

## 2. Rationale

The tab can reach any address, and a `run-command` job holds a command
session for its `runAs` user in each realm it names, each good in that realm
alone (`prepareRunCommand`). The script's sandbox keeps it away
from both, but a check that ran in the tab would be only as strong as the
tab. So the token is the boundary. It reaches one realm, it names one run, so
the server can tie each call to that run's row and declaration, and the
server counts what costs money next to the work.

The script's sandbox doesn't cover the rest of the tab. A run's cards load
their modules as ordinary page JavaScript, in the same page as the host code
that holds the token, and nothing inside one page stops a module from reading
what the host can read or from wrapping `fetch`. So the token's secrecy
inside the tab is not the boundary. A leak is bounded by what else the tab
holds and by what the token reaches. A tab that held another run's token, or
the identity's wider session, would hand it to any module loaded beside it.
The prerender pool already keeps each affinity's tabs to one session for the
same reason.

A run's cards load their modules from wherever the realm's cards adopt from,
as they do for any visitor. Which realms those are is the administrators'
choice. A module from a public realm already runs in every visitor's
browser, administrators' included, with each visitor's full sessions. A run
token reaches less than those sessions do: the realms the run names, within
the payer's caps, until the run's time limit, with every call checked on the
server. A run does give a module's author something a browser doesn't: a
trigger that runs their code unattended, as a direct writer, on a schedule.
The administrators who adopt the module accept that, as they accept what a
policy-granted module write can do. Refusing those modules in a run would
guard the narrower token more tightly than the platform guards the wider
sessions.

Who can change a realm's own modules is its administrators' decision. A
policy grant that gives write to module source widens who can change the
realm's code, and that code runs wherever the realm's cards are opened: in
every visitor's browser, administrators' included, with that visitor's own
sessions. A run gives the grantee nothing that the grant didn't already give
them. Every run identity is a direct writer, who can read the policy and
remove the grant, and a run's module code spends only within the caps its
payer agreed to. So the administrators who keep the grant accept what that
code can do, in a run as anywhere else, and a run isn't refused for it.

The script file is different (ADR 028 §1.2). Only runs execute it, so
keeping it out of every grant takes nothing from the realm's other users,
while refusing module writes would take a choice away from the realm's
administrators.

Calls from the tab reach the server over the network, like any other
request, so the token is the only thing that can mark one as an
automation's. If anything else could mark it, an ordinary session (the
identity's own browser, or a tab's prerender auth) could use the bindings
approved for automations with no run, caps or declaration behind it.

A person's permissions are the rule every other write in a realm already
follows, so a run's writes need no second permission model. The realm's own
user can write anything in the realm, and a service identity would be a new
principal that no realm permission names. Either would let anyone who can
edit an automation card write with more authority than they hold.
`assume-user` is the realm user's power to act as someone, so it would make
the realm, not the person, the source of the authority.

Direct write is administration (ADR 024 §1.3). A payer spends their own
credit, and a run acts with their authority while nobody watches, so only an
administrator may be one. A policy grant can give write access to many
people. If a grant could make someone a payer, whoever edits the policy could
choose who pays. Permissions change while an automation runs on its
schedule, and while a run runs, so direct write is checked again at each of
the run's calls, which stop spending in the person's name as soon as they
lose it, and just before the writes land.

A direct writer can change `realm.json` and the policy card (ADR 024 §1.3),
and so can a run that acts as one. A run is unattended and handles
third-party data and webhook payloads, so it must not be able to change who
can reach its realm, or widen the declaration that bounds its next run. An
OAuth token, which also acts as a person, may change a realm's policy (ADR
021 §1.6): its user approved the app at consent, which says a policy change
can let other people in, while a run acts with no one present.

A realm server knows who administers only the realms it serves, and a run's
token is checked by the realm server that minted it, so a named realm is one
the automation's realm server serves.

A realm the card names is reached by an unattended run, in the payer's
name, for as long as the automation stays on. Direct write is administration
(ADR 024 §1.3), and administering a realm is the standing to decide what
reaches it while nobody watches, the same standing §1.5 asks of the payer in
the automation's own realm. A payer who only reads a realm could otherwise
set a schedule that copies its data into a realm its administrators never
chose, for readers they never chose. So the payer administers every named
realm, and switching on is that administrator's consent. Asking again at each
admission and each call stops a run in the payer's name as soon as the payer
loses that standing, as §1.5 does for the automation's own realm.

A run's script reads a named realm with the run token, so the tab holds no
session there that page code could take. The script needs no module to read
data: the realm serves its card documents with their computed fields, and
its index answers searches. So the script reads a named realm as data.

Realms commit separately, each under its own write lock and index pass, so no
one database transaction covers a run's writes to two realms, and undoing a
realm that already wrote could itself fail and leave the realms apart. So a
run's commit is decided once and then only ever finished: nothing is written
anywhere until every realm has said it would take the writes and the
decision is recorded, and from then on the run's staged writes are kept and
written into each realm, again if need be, until every realm has them. A
reader can see one realm's writes moments before another's, and every realm
reaches the same end. Writing the automation's own realm last keeps its own
records, such as a cursor file, from moving past writes another realm
doesn't have yet.

Administrators of a named realm are its gatekeepers, but the automation's
card lives in another realm they may not be able to read. So their own realm
lists the automations that reach it.

## 3. Considered options

- **A run token for one realm, checked in `Realm.handleAutomation`, acting
  as the run's identity (chosen).**
- **The payer's ordinary realm session.** It reaches every realm the payer
  can, and nothing ties a call to the run, its caps or its declaration.
- **Prerender auth for every realm `runAs` can reach.** It has the same reach,
  and it is held by the tab, which the script runs in.
- **Keep the token secret inside the tab.** Card modules run as page code
  beside the host, so nothing in one page can hide the token from them.
- **Commit with the token the tab holds.** Page code in the tab could commit
  the run's writes while its script still runs.
- **Several identities' or realms' runs in one tab.** Module code loaded for
  one run could use another run's token, for another payer or realm.
- **Load modules only from the automation's realm and the base and catalog
  realms, and refuse switching on a card that loads one from elsewhere.** A
  module from another realm already runs in every visitor's browser with
  their full sessions. Refusing it in a run guards the narrower run token
  more tightly than those sessions, and stops automations whose cards adopt
  from realms their administrators chose.
- **Refuse a run, or switching an automation on, while a policy grant can
  write a module the run loads.** Granting write to module source is the
  realm administrators' choice, and its risk comes with it, runs included.
  A refusal would second-guess that choice, and stop every automation whose
  cards load such a module while the grant stands, without taking from the
  grantee anything the grant gave them.
- **Make module writes non-grantable.** It would take the choice from
  administrators in every realm, including the many that run no automation.
- **Enforcement in the tab.** The tab runs code that the realm doesn't
  trust, and its counts would be reported by the party they bound.
- **A run with its identity's full direct write.** The run could rewrite the
  realm's policy, or widen its own automation's declaration for the next run.
- **Acting as the realm's own user.** Anyone who can edit the card could
  write with the realm's full authority.
- **A service identity per realm.** It is a new principal outside the
  permission model, with the same problem.
- **`assume-user`.** The authority would come from the realm user, not from
  the person.
- **Named realms a payer only reads, approved by one of the realm's
  administrators.** A second approval flow, with notices and a waiting state,
  for consent that a payer who administers the realm gives by switching on.
  A payer who only reads the realm would still hold no standing to decide
  what reaches it unattended.
- **The named realm's `RealmPolicy` admitting the automation.** A policy
  grant governs callers the realm's own permissions decline, and a run acts
  as a person whose permissions it takes (§1.5), so the realm would judge one
  call by two permission models.
- **The payer's ordinary session for the other realms.** It reaches every
  realm the payer can, with nothing tying a call to the run or its
  declaration.
- **One commit across every realm.** No transaction spans realms, which can
  live on different realm servers.
