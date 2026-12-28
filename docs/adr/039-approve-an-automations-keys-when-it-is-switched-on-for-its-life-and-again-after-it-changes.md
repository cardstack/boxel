---
status: proposed
date: 2026-11-18
scope:
  - packages/runtime-common/automations.ts
  - packages/runtime-common/automation-index-hook.ts
  - packages/runtime-common/automation-admission.ts
  - packages/runtime-common/automation-admission-route.ts
  - packages/runtime-common/automation-manual-runs.ts
  - packages/runtime-common/automation-tick.ts
  - packages/runtime-common/automation-reconcile.ts
  - packages/runtime-common/automation-routes.ts
  - packages/runtime-common/tasks/run-automation.ts
  - packages/runtime-common/**/*automation-key-approval*
  - packages/realm-server/handlers/handle-automations.ts
  - packages/realm-server/handlers/handle-key-bindings.ts
  - packages/realm-server/lib/key-bindings.ts
  - packages/realm-server/lib/key-binding-batch.ts
  - packages/realm-server/lib/key-binding-revocation.ts
  - packages/realm-server/**/*automation-key-approval*
  - packages/realm-server/realm-procedures/procedures/waiting-automation-approvals.ts
  - packages/postgres/migrations/*automation*
  - packages/postgres/migrations/*key-binding*
  - packages/secure-origin/src/shell/keys/approve-page.gts
  - packages/secure-origin/src/shell/keys/approval-batch.ts
  - packages/secure-origin/src/shell/keys/key-approval-notices.gts
  - packages/base/realm-automations.gts
  - packages/boxel-cli/src/commands/automations.ts
  - packages/host/app/tools/open-secure-window.ts
  - packages/host/app/tools/list-waiting-automation-approvals.ts
  - packages/host/app/tools/run-realm-code.ts
  - packages/host/app/services/key-notices.ts
  - packages/host/app/lib/key-notices.ts
---

# 039. Approve an automation's keys when it is switched on, for its life, and again after it changes

An automation spends keys while nobody watches, and some of those keys belong
to people other than its payer. So every key approval an automation needs is
asked for when it is switched on, not discovered when a run comes due. Until
every approval lands, the automation waits and runs nothing. An approval
belongs to the automation and lasts for its life, so no run asks again. The
approval records the version the key's owner approved: who pays, the automation's
declared operations, the webhooks that can start it, its caps, its script and
its params. A change to who pays, the operations or the webhooks, or a raised
cap, asks the key's owner again. An edit to the script or the params keeps the
automation running without asking or telling anyone. The schedule is never asked about. One confirmation approves every
automation of a realm that waits on the same key owner, and shows what changed
in a few short lines on the approve page itself, beside a code that matches
the one shown where the approval was started: the AI assistant, the CLI, the
automation's card or Workspace settings. The code proves only that the
opener read the same summary, so the page shows the lines rather than relying
on how the opener described them. This ADR builds on
ADR 005 (approvals happen only in the secure window or the CLI), ADR 011
(whom a notice may name), ADR 026 (whom a run acts as) and ADR 028 (the card
holds the definition, and a server row holds the payer and the state).

## 1. Decision

In this ADR, a _binding_ is the API Keys record of a key owner's approval for
one `callApi` operation in one realm to send a chosen key in one credential
slot. An _automation approval_ is a key owner's approval for one automation,
named by its card, to use one binding. An automation's _capability_ is its
payer, its declared operations, and the webhook each webhook trigger names;
its _scope key_ is the SHA-256 hash of the capability. Its _version_ is the
capability, its caps, the SHA-256 hash of its script file's content, its
params, and its schedule (each trigger's label, timing and run count). An
approval _matches_ when the automation's scope key equals the approval's and
no cap is above the approved one; a cap with no limit is above any limit. The
script, the params and the schedule MUST NOT be part of what an approval
matches on. An approval MAY show them.

### 1.1. Switching on asks for every approval

Switching an automation on, and resuming it, MUST check every declared
operation against a matching approval. An automation with an approval missing
or not matching MUST be in the state _waiting for key approval_. The server
MUST NOT start a run of the automation's triggers in that state: the tick
MUST NOT enqueue one, reconcile MUST NOT make one up, and admission MUST
refuse one enqueued before the automation began waiting. When every approval
matches, the server MUST move the automation to the state its schedule gives
(active or _done_), computed from that moment, and MUST tell the payer. A
slot that passed while the automation waited MUST NOT run.

A pause (ADR 028 §1.3) takes precedence over waiting. An automation that is
_waiting for credits_ or _done_ MUST move to _waiting for key approval_ when
an approval stops matching.

### 1.2. An automation approval lives beside its binding

An automation approval MUST be a record in the API Keys tables, one for each
binding the automation uses. It MUST name the automation's card, the binding
and the key's owner, and MUST record the version it approved. It MUST NOT be
a field of the automation's row or of its card. Removing the automation or
deleting its card MUST delete its approvals.

An approval MUST follow its binding. Revoking or removing the binding MUST
end the approval. Suspending the binding MUST suspend the approval, and the
binding's resuming MUST resume it. When an `{{apiKey}}` binding comes to send
a different share or key, every approval of it MUST end, unless the
confirmation that changes the binding also approves those automations.

A binding with no matching automation approval MUST NOT serve a run of an
automation's triggers, even when the binding is approved for automations.

Ending or deleting an approval only takes a use away from a key. It MUST NOT
need a secure session when it follows from the automation's own changes or
from its binding (ADR 005 §1.1 governs giving an approval). A key owner's own
revocation of an approval MUST need one, as revoking a binding does.

### 1.3. One step when the payer owns every key

When the payer owns every key the missing approvals need, the switch-on flow
MUST show what the approval covers and its code, and offer to open the secure
window in approve mode for those approvals. A
`{{userKey}}` slot needs the payer's own key. An `{{apiKey}}` slot needs a
share in the realm. The payer owns that share when the payer owns the key it
holds. One confirmation in the secure window MUST write the bindings it needs
and the automation approvals. The app page MUST NOT write an approval itself
(ADR 005 §1.1). When the payer closes the window without confirming, the
automation MUST stay in _waiting for key approval_.

Every confirmation MUST name the capability and caps it showed, and MUST be
refused when either differs when the confirmation lands.

One confirmation MAY approve several automations of one realm. It MUST list
each automation with the version it showed. The page SHOULD lead with what
changed in them since the key's owner last approved them, in a few short
lines, and SHOULD show the automations, their calls and their keys only on
request, unless the key's owner has a key to choose. The realm server MUST
compute that summary, one wording for every surface, and the confirmation
MUST name it by its digest; a confirmation whose digest differs from the
summary of the automations when it lands MUST be refused. The page MUST show
a short code derived from the digest. Every surface that opens the page for an
automation MUST show the same lines and the same code before it opens the
page, so the person can tell that the page shows what that surface described:
the AI assistant, the CLI, the automation's card and Workspace settings. A
surface MUST ask for the lines and the code of exactly the automations it opens
the page for, since the digest covers that set. A surface that can't read them
MUST NOT open the page. The API Keys page, which lists the approvals itself on
the secure origin, opens the page with no code to compare. The AI assistant and
the CLI MUST NOT approve on a person's word in the chat or the terminal: only
the confirmation in the secure window approves (ADR 005 §1.1). The summary
MUST NOT name an operation on a card type the key's owner can't read.

### 1.4. A notice for every key owner who must approve

Each key owner other than the payer whose approval is missing MUST get a key
approval notice. The app's API Keys badge MUST count it, and it MUST link to
the secure window's approve page. The notice MUST name the realm, the
automation, and each operation with its destination. It MUST NOT name the
payer to the key's owner except as ADR 011 §1.2 allows. When an `{{apiKey}}`
slot has no share in the realm, the realm's other direct writers MUST get a
notice to share a key. A notice MUST end when the approval it asks for
matches or the automation is removed. The payer MUST learn that the
automation is waiting, and on whom, through the automation's own notice
rather than a key approval notice; §1.3 is the switch-on shortcut for the
payer's own approvals.

An approval that is missing, ended or suspended MUST NOT fail a run. The
server MUST move the automation to _waiting for key approval_ and send these
notices as soon as it learns of it.

### 1.5. An approval lasts for the life of the automation

A run of the automation's triggers MUST use a matching automation approval
with no further approval. An automation approval MUST end only when its
binding ends or changes (§1.2), or when the automation is removed. A version
change doesn't end an approval: the approval stops matching, and matches
again if the version returns to the approved one.

### 1.6. A change to the capability or a raised cap asks again

When the index sees an edit to the automation's card or to its script file,
the server MUST compare the automation's version with each approval's. When
one stops matching, the server MUST move the automation to _waiting for key
approval_ at once, never at its next run, and MUST send the notices of §1.4.
When every approval matches again, §1.1 applies. A card that doesn't read as
a declaration has no version, and MUST leave the automation as it is. A
resume that changes the payer changes the version, so it asks again too.

When an approval still matches but the script or the params differ from the
version it recorded, the automation MUST keep running, and the server MUST
NOT ask or notify the approval's key owner.

An approval given before this rule, on a page that said a script or params
edit asks again, carries over: it matches later script and params edits like
any other. An approval of an automation that waited for key approval or was
paused when the rule arrived may already have stopped matching, and MUST NOT
match again on its own: the key's owner is asked once more, under this rule.

A change to the vendor request an operation sends is a change to the binding,
not to the automation. It follows the API Keys rules, which move the binding
to `needs-reapproval`. The server learns of that only at a call, so that run
is refused, and §1.7 applies.

### 1.7. Admission checks every run

Admission MUST check each run of the automation's triggers against the
automation's approvals, and against the version computed from the card and
the script that the attempt reads. A run MUST be refused when an approval it
needs has ended or doesn't match that version. Such a refusal means that an
approval ended or the automation changed after it was approved, or that the
binding needs re-approval. It never means that the approval was not asked
for. Such a refusal MUST NOT count toward the run of failures that pauses an
automation. When the server learns of it, the server MUST move the automation
to _waiting for key approval_ and send the notices of §1.4.

Preview and Run now act as the direct writer who starts them (ADR 026 §1.1).
Each slot they fill MUST use a key that person owns, a binding approved for
interactive use, or a binding with an automation approval that matches the
card's current version with that person as payer.

## 2. Rationale

A binding approved for automations lets any run in the realm use the key, and
that includes an automation the key's owner never saw. Anyone who can edit
the card or the script file can change what that run does. So the approval
has to name the automation and the version the owner agreed to. Then an edit
that changes what the key is spent on goes back to the owner.

The capability and the caps hold what the key's owner can judge when approving: how much of
the key is spent, through which requests, and for whom. The operations fix
each vendor request, and the script and the params decide how the run fills
it. A webhook lets someone outside start runs, so it is part of the
capability too. The payer is in it because a run acts as, and is paid for
by, the payer (ADR 026 §1.1), and a key owner agrees to that person's use.

The caps bound what the key can be spent on: calls and data per run, run
time, saves, AI spending, and credits a day and a month. Each one is a
ceiling, so raising any of them asks again and lowering one spends less and
doesn't.

The schedule decides how often runs happen. Each run's calls with the key
stay within the per-run caps the owner approved, and the payer's daily and
monthly credit caps bound how many runs the automation can afford, since
every run costs credits. They don't bound the calls made with the key
directly: a schedule that runs twelve times as often can make twelve times
as many calls a day, up to what those credits pay for. That is the accepted
trade-off. A schedule is the part people correct most, often right after
switching an automation on, and asking every key owner again for each
correction would keep a key owner approving all day, including for a change
that halves the calls.

The version leaves out the realm data the script reads. A writer who edits a
card the script reads, such as a list of places to look up, changes the
inputs of a call. Those inputs stay inside requests the owner approved, at a
rate the triggers and the cap bound, so they don't ask again.

A version change only stops an approval matching. The card saves itself while
someone edits it, so an approval that ended on every save would cost each
key owner a fresh approval for a half-typed edit. A reverted edit matches
again, with no one asked.

The approval is asked for at switch-on because that is when the automation's
row and payer come to exist. Afterwards, a missing or ended approval would
surface only as a failed run, possibly hours later and possibly unseen. A
waiting state shows the problem in the console at once, and it costs nothing
while it lasts.

The record lives beside the binding because the key's owner, not the payer,
controls it. Revocation, share suspension, key deletion and grant removal
already reach bindings, so an approval beside its binding follows them with
no second path to keep in step. An automation can also need approvals from
several owners, each on a different version, which one row can't hold.

Removing an automation or editing its card ends or idles approvals under the
app's session. That is safe because it only takes a use away from a key, and
the worst card code can do with it is make an automation wait. Giving an
approval is what spends a key, so that stays in the secure window.

Preview and Run now happen while a person watches, but that person may not
own the key. Limiting them to keys the person owns, to interactive bindings,
which that person could already invoke in the browser, or to a matching
approval keeps the edit-then-run path from spending someone else's key.

## 3. Considered options

- **Approval at switch-on, recorded per automation and version, matched on
  its capability and caps (chosen).**
- **Approval per run.** This is too onerous for the key's owner. A scheduled
  run would stall until someone answered.
- **Ask again on an edit to the script or the params.** Each tweak to an
  automation's logic would ask every key owner of every automation that runs
  the script, and a key owner asked that often stops reading what they
  approve. The calls, the keys and the ceilings bound what an edit can spend.
- **Tell the key's owner of an edit to the script or the params afterwards,
  with a way to revoke.** Notices for edits that need no decision pile up on
  the key's page and train the owner to dismiss them unread, the same habit
  that asking again builds. The owner can still revoke the approval
  (§1.2).
- **Let the AI assistant or the CLI approve when the person agrees in the
  chat.** Card code and a compromised assistant can type into the chat, so
  only a click in the secure window approves (ADR 005 §1.1). The approve page
  shows the changes itself, with a code the assistant quoted, so the person
  compares what the page says with what the assistant said.
- **Show every call of every automation in full on the approve page.** A page
  that long reads like a licence agreement, and people learn to approve it
  unread. Leading with what changed keeps the decision in view, and the full
  list stays one click away.
- **Approval per realm operation only, as interactive use works.** An edit to
  the script, the caps or the params would change what the key's owner
  agreed to without asking.
- **Match on the schedule too.** It would bound the calls a day the key
  makes, but every schedule correction would ask every key owner again. The
  per-run caps and the payer's credit caps bound the extra runs a correction
  or a renamed trigger (which restarts its run count, ADR 028 §1.4) can
  add.
- **Only the `callApiCalls` cap in the version.** Raising run time, data,
  saves or the credit limits would spend more of the key without asking its
  owner.
- **Discover a missing approval at the first run.** The automation would
  silently fail its first runs.
- **Ask only the payer, never the key's owner.** The automation would spend
  someone else's key without consent.
- **Keep the approval on the automation's row.** The key's owner controls the
  approval, and the row has room for only one payer's view. Revoking a
  binding would also need a second path to reach the row.
- **End an approval on any version change.** Every intermediate save would
  ask every key owner again.
- **Let Preview and Run now use any binding approved for automations.** Any
  direct writer could edit the script and spend another owner's key at once.
- **Include the realm data the script reads in the version.** What a run
  reads is known only once it runs, so no approval could name it in advance,
  and every ordinary edit to the realm would ask every key owner again.

## 4. Remediation

Known gaps are listed in [remediation/039.md](remediation/039.md).
