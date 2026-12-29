---
status: accepted
superseded-by: 067
date: 2026-11-10
scope:
  - packages/host/app/lib/realm-runner/research.ts
  - packages/host/app/lib/realm-runner/runner.ts
  - packages/host/app/lib/realm-runner/worker.ts
  - packages/host/app/lib/realm-runner/run-journal.ts
  - packages/host/app/lib/realm-runner/run-batching.ts
  - packages/host/app/tools/run-automation.ts
  - packages/realm-server/handlers/handle-request-forward.ts
  - packages/realm-server/realm-procedures/procedures/request-forward.ts
  - packages/realm-server/lib/allowed-proxy-destinations.ts
  - packages/realm-server/**/*ai-batch*
  - packages/realm-server/**/*openrouter-batch*
  - packages/realm-server/**/*batch-settle*
  - packages/realm-server/lib/credit-strategies.ts
  - packages/billing/ai-billing.ts
  - packages/runtime-common/**/*ai-batch*
  - packages/runtime-common/**/*run-journal*
  - packages/postgres/migrations/*ai-batch*
  - packages/postgres/migrations/*run-journal*
  - packages/runtime-common/automation-admission.ts
  - packages/runtime-common/automations.ts
  - packages/runtime-common/automation-runs.ts
  - packages/runtime-common/automation-run-limits.ts
  - packages/runtime-common/automation-reconcile.ts
  - packages/runtime-common/tasks/run-automation.ts
  - packages/host/app/tools/run-realm-code.ts
---

# 030. Batch AI only when an automation opts in, replay the run once its batch is answered, and bill every batch

OpenRouter's Batch API answers AI requests at about half price, at any time
within 24 hours. An automation may use it only when its card opts in. The
script is the same either way: it calls `realm.resolve`, and the card's
setting decides how Boxel sends the requests. With batching on, a run's
script runs until it is waiting on nothing but AI requests. Boxel sends
those as one batch, stops the script and lets the tab go, and the run waits.
Once the batch is answered, or its deadline passes, Boxel runs the script
again from its start, answering every call the script already made with
what it got the first time, so the script picks up where it stopped. That is
one run, however many times its script runs. A batch can't be canceled, so
every batch is billed, and caps and balances assume the worst case of paying
for the batch and the same requests at the normal price. Pausing an
automation holds its waiting runs until Resume.

In this ADR, a pass is one time a run's script runs in a tab, and the
journal is the record of the calls a run's passes made and what each was
answered.

## 1. Decision

### 1.1. Opt-in, automations only

An automation MUST batch AI requests only when its card turns on
`batchedAI`. The realm server MUST refuse a batch submit from a run whose
automation has not opted in. The interactive surface MUST NOT batch. The
request-forwarding service MUST accept a batch submit or status call only
with a run token. A Preview MUST NOT submit a batch. It sends the requests at
the normal price, in one pass.

The script surface MUST NOT expose batching. A script that calls
`realm.resolve` MUST run unchanged, and to the same result, with `batchedAI`
on and off.

### 1.2. A batch ends the pass, and the run waits

A pass MUST submit a batch only when every call its script is waiting on is
a `realm.resolve` call and the script can make no progress without an answer.
A batch goes to one model: when every such outstanding request names the
same model, the pass MUST submit them all in that one batch. When they name
more than one model, the pass MUST send them at the normal price instead and
go on, and MAY batch the requests it waits on later. When it submits a batch,
the pass then ends: its tab MUST stop the script, and the run MUST NOT commit. A
worker or a tab MUST NOT wait on a batch.

The run MUST then wait, in a state of its own, holding no tab, no time limit
and no credit hold. Its overlay MUST be kept as the pass left it (ADR 027
§1.2). The run MUST NOT be shown as two runs, and the platform MUST NOT start
another run to carry the batch's answers.

The run's next pass MUST start at the batch's deadline, at most 24 hours after
the submit, or earlier when the batch reaches a final state. A run's passes
MUST share its time limit: each pass gets what the earlier passes' tab time
left of it, so a run costs no more than one run's ceiling (ADR 029 §1.5).
The journal a batch carries and the files its pass staged MUST become what
the next pass replays and starts from in one step. The run MUST commit at
most once, after the pass in which its script finishes (ADR 027 §1.4).

OpenRouter's completion webhook MUST start the next pass only after its
`X-OpenRouter-Signature` checks out, and MUST drop a repeat by its
`X-OpenRouter-Idempotency-Key`. The minute tick MUST also check waiting runs'
batches, so that a lost webhook only delays the next pass until its deadline.

### 1.3. A missed deadline falls back to the normal price

If the batch has not completed when the next pass starts, that pass MUST send
the same requests at the normal price before the script runs again. The
platform MUST NOT try to cancel a batch.

### 1.4. Every batch is billed

A submitted batch MUST be billed whether or not its results are used. A
settle job MUST bill each batch once, when it reaches a final state, at the
cost OpenRouter reports, the same as a plain AI call, with no margin. A batch
that ends with no reported cost MUST be billed at the batch price of its
requests, estimated at submit.

A submit counts only once OpenRouter's answer names its batch and the run's
journal is kept. A submit whose outcome is unknown (no answer, a server
error, or an answer with no batch id) MUST count as refused: the pass sends
the requests at the normal price and goes on. The realm server MUST record
each submit before sending it, and MUST report one whose outcome stays
unknown for an operator to look up; a batch an operator records that way is
billed as any batch is.

Wherever the platform bounds a run's AI spending before a request is sent (a
run's caps, its payer's minimum balance and its estimate), each batched
request MUST count at twice the most it can cost at the normal price: once
for the batch and once for its fallback. A request sent at the normal price
counts once. That factor bounds spending and MUST NOT be charged.

### 1.5. Pause holds a waiting run, remove ends it

A waiting run MUST NOT start its next pass while its automation is paused,
and a pause MUST NOT end a run that has submitted a batch. A pause MUST put
such a run whose next pass hasn't started back to waiting, with the overlay
and journal its last batch left, and MUST let a pass that is going finish,
or end on another batch: holding it would send its calls again (§1.6). A
first pass whose batch submit is in flight at the pause MUST be left
running too: if the submit becomes a batch, the run waits and the pause
holds it; if not, the pass MUST be canceled before its commit, as the pause
cancels a first pass that has submitted nothing. A
resume MUST start each run the pause held: at once when its batch has
reached a final state or its deadline has passed, and otherwise as §1.2
says.

A refusal during a later pass for a key approval the script needs, or for
the run's identity losing direct write or its sessions, MUST put the run
back to waiting in the same way, while the
pass's commit is unclaimed and the pass has sent nothing out of the realm
that the run's journal doesn't hold: no `callApi` call and no AI request
since the journal was last kept. A pass that has sent one MUST end, since
its next pass would send it again (§1.6). The run's next pass MUST be admitted as any later pass is, so a
refusal that still stands pauses its automation or ends it. A credential
the vendor rejects MUST still end the run, since admission refuses
`credential-rejected` too and holding the run would only put off its end.

A resume MUST make the person who resumed the automation the identity of each
run it holds, from the resume on: the run's later passes act as that person,
and the run's charge, which covers all its passes, is billed to them. The
resume MUST tell them so before they confirm. Each batch MUST stay billed to
the identity of the run that submitted it (§1.4). A run whose pass was still
going at the resume wasn't held, and keeps its identity through that pass. A
trigger's run MUST then act as the payer from its next pass, since a
trigger's run acts as the payer (ADR 026 §1.1). A Run now run MUST go on
acting as whoever started it.

A pass that starts after its batch's deadline MUST use the batch's results
when the batch has completed and OpenRouter still holds them. Otherwise,
including when OpenRouter has deleted them, it MUST send the same requests at
the normal price, as §1.3 says. Removing an automation MUST end its waiting
runs as canceled. A paused or removed automation's batches MUST still be
settled and billed (§1.4).

### 1.6. A later pass replays the journal

Each pass MUST record in the run's journal every call its script made and
what the call was answered, except one-way progress and console calls and
calls the tab answers without sending anything, such as a transform or a
card update the run saves once its script finishes. A later pass MUST answer
each call the journal holds from the journal, without sending it, matching a
call by its method and arguments and, among calls alike, by the order the
script made them. That covers reads, writes, operations and `callApi` as well
as AI requests: a later pass MUST NOT send again anything an earlier pass
sent, and its reads MUST see what the earlier pass saw, not the overlay that
pass left. A call the journal doesn't hold MUST be sent as any pass sends it.

A later pass MUST NOT record again the progress and console lines an earlier
pass recorded: it MUST drop them until every journaled call has been
answered or the script makes a call the journal doesn't hold. A pass that
ends with journaled calls the script never made MUST end the run as an error
that says the script took another path, and MUST NOT commit. A later pass
whose script isn't the one its earlier passes ran MUST end the run the same
way. A pass stopped by the run's time limit MUST end the run at its time
limit, whatever journaled calls it never reached. The script's clock MUST read the time the run's first pass started, plus the time spent in
the current pass, so a script that names the date in a request asks the same
thing again.

### 1.7. A run's batches are bounded

A run MUST submit at most a fixed number of batches. Past it, and whenever
the journal would pass its size limit, the run's AI requests MUST be sent at
the normal price, in the pass that made them. A pass MUST NOT submit a batch
while the run holds an earlier batch whose answers it has not read.

## 2. Rationale

Automation runs rarely have someone waiting, so many of their AI requests
can take the cheaper, slower path. Most batches finish in minutes, but some
take hours, so the cheaper path is a choice an automation's author makes, not
a default.

How the requests are sent is the platform's business, not the script's. A
script that has to submit its own batch, keep what each request was for in a
file, branch on how it was started and read answers back by position is a
second script, and an author who turns batching on or off has to rewrite it.
With the batching inside `realm.resolve`, the card setting is the only
difference, and a script tested with batching off behaves the same with it
on.

A batch can't be canceled: OpenRouter has no cancel endpoint, and a running
batch can't be deleted. So once submitted, a batch is paid for, and any
design that stops waiting for it must still bill it. Holding a tab while a
batch waits would tie up the scarcest resource the platform has, for up to a
day, and a tab is one run's unit of isolation, so it can't be shared while it
waits. The run's credit hold, overlay commit and time limit are all sized for
minutes, not a day. So the run can't stay in memory: the script has to run
again, and get back what it had.

A pass that is going when a pause comes is left to finish because the
calls it has made since its journal was kept are recorded nowhere: put back
to waiting, the run would replay its last journal and send each of them
again. The run's charge goes to whoever resumes, all its passes together,
since a run carries one charge; the resume says so, and the batches, the
large part of a batched run's cost, stay with whom the run acted as when
they were sent.

Replaying the script from its start with a journal is how a durable
execution engine resumes a function: every call that has an effect or reads
the outside world is answered from the record, so the replay reaches the
point where the pass stopped with the same values in hand, and only then
does anything new. Answering reads from the journal matters as much as
answering `callApi`: the overlay holds everything the earlier pass wrote,
including writes it made after a read, so a replayed read of the overlay
could see the script's own later writes and take another path. Answering a
call twice is the danger a journal exists to remove: a repeated `callApi`
POST is a second order, a second message, a second payment. A script that
takes another path on replay has nothing safe to fall back on, so it fails
and commits nothing, and the next run catches up from the realm (ADR 027
§1.1).

Batching only when the script can make no other progress puts every request
of a `Promise.all` in one batch. A loop that awaits each request in turn
gets one request per batch, so the cap on batches keeps such a script from
waiting a day per request: past it, the requests go at the normal price,
which is what the author would have paid without batching. The journal's
size limit does the same for a script that reads much more than it asks.

A missed deadline pays for the batch and for the same requests at the normal
price. A batch costs at most the normal price: the discount is typically
half, but it varies by model, and web-search calls in a batch bill at the
standard rate. So counting each batched request at twice its most at the
normal price, wherever AI spending is bounded, means a missed deadline can't
overspend. It only reserves headroom; each charge is still the price actually
paid. A batch carries no margin, as a plain AI call carries none, so the
author who opts in keeps the discount. OpenRouter's docs report the cost of a
completed batch. They don't say whether an expired one is charged. Billing it
at the submit estimate means we never pay for work we didn't bill.

A submit whose outcome is unknown isn't held until it is known. The realm
server learns a batch's id only from the submit's answer, so it has nothing
to ask OpenRouter about a submit that got no usable answer, and finding out
takes an operator. Treating it as refused lets the
pass go on at the normal price, which the run's bounds already allow for,
since each batched request counts twice. A batch OpenRouter did accept is
then paid for and unused, which is the same cost as a missed deadline, and
recording each submit before it is sent means an operator can find and bill
it.

A pause is how a person, or the platform for the payer (the payer losing
access, a raised cap or `batchedAI` waiting for the payer to confirm, a run of
failures), stops an automation. A pass writes to the realm when its script
finishes and, after a missed deadline, makes new AI calls at the normal
price, so a pass that ran while paused would spend and write after the
automation was stopped. Holding the run costs little: the batch is billed
either way, and the pass falls back to the normal price only when the pause
outlasts the batch's results, which OpenRouter keeps for 30 days. A resume
starts the held run, since nothing else would. The person who resumes takes
on paying for the automation's runs from then on, so the held run goes on on
their authority too: a submitter who lost access, or whose sessions were
revoked during the pause, can't strand the batch's results, and a
normal-price fallback is never billed to someone who no longer administers
the realm.

The interactive surface has a person waiting for an answer, so a batch there
would only be slower. Limiting batch calls to run tokens keeps them tied to a
run that the platform will bill and replay.

A script can name the model each `realm.resolve` asks, and a provider's batch
holds requests to one model. Sending requests that wait together on different
models at the normal price keeps one batch per pass, so the run waits
on one batch at a time, and a script that names one model, which is the usual
case, batches exactly as one that names none.

## 3. Considered options

- **Opt-in, batch inside `realm.resolve`, replay the run with a journal,
  bill every batch (chosen).**
- **A batch-aware script and a follow-up run.** The script submits its own
  batch with a call of its own as its last step, and a second run of the
  same script gets the answers. The author keeps what each request was for
  in a file, branches on how the run started and moves a cursor in the
  follow-up, so batching changes the script, and the console shows one job
  as two runs.
- **Hold the tab while the batch waits.** A tab is held for up to 24 hours,
  out of a pool of 10–20 per server, and can't take another run meanwhile.
- **Keep the script's memory between passes.** QuickJS's memory could be
  snapshotted and restored, but a snapshot ties the run to one engine build,
  holds megabytes per waiting run, and is lost to every deploy that changes
  the engine.
- **Journal only `callApi` and AI requests, and replay reads against the
  overlay.** The overlay holds the earlier pass's later writes, so a replayed
  read can see a write the script hadn't made yet at that point and take
  another path.
- **Discard the overlay, and send writes again on replay.** A write
  operation can't be told apart from one that calls an API, so either every
  operation runs twice or the journal answers them and the overlay must keep
  their writes.
- **Gather requests across a time window, not only when the script is
  stuck.** A window guesses how long a script needs between requests; a
  script that is stuck needs no guess.
- **Cancel the batch at the deadline.** OpenRouter has no cancel endpoint.
- **Batch interactive calls.** A person is waiting, so a batch only makes
  the answer slower.
- **Bill a batch at its cost times the margin metered charges use.** Plain AI calls
  carry no margin, and at a margin of 2 or more, batching would cost as much
  as not batching, or more.
- **Keep a held run acting as the submitting run's identity after a
  resume.** A submitter who lost access during the pause would have the run
  refused, and its batch's results would never reach the realm.
- **Let a waiting run go on while its automation is paused.** It would spend
  and write after a person, or the platform for the payer, stopped the
  automation, including while a raised cap waits for the payer to confirm.
- **Put a running pass back to waiting at a pause.** Its calls since its
  last batch are in no journal, so the replay would send them again.
- **Hold a run whose submit has an unknown outcome until the outcome is
  known.** The realm server has no batch id to ask OpenRouter about, so
  the run would wait on an operator, past its batch's deadline and for as
  long as no one looks.
- **Give each pass the whole time limit.** A run could then take its
  ceiling once per pass, past what its minimum balance and estimate hold.
- **Bill only completed batches.** An expired or late batch we stopped
  waiting for may still cost us, and we would not recover it.

## 4. Sources

- OpenRouter, [Batch API guide](https://openrouter.ai/docs/guides/features/batch-api):
  batch requests are typically billed at 50% of the standard per-token price,
  each model page shows its batch price, web-search calls in a batch bill at
  standard rates, and `usage.cost` reports the cost of a completed batch.
- OpenRouter, [Batch quickstart](https://openrouter.ai/docs/batch-quickstart):
  there is no cancel endpoint, and a running batch returns `409` to a delete.
  `completion_window` accepts only `24h`. OpenRouter deletes a batch's
  requests and results 30 days after submit, and a `GET` then answers `410`.
  With a `callback_url`, OpenRouter sends one `POST` when a batch reaches a
  final status (`batch.completed`, `batch.failed`, `batch.expired`,
  `batch.cancelled`), signed with `X-OpenRouter-Signature` and keyed by
  `X-OpenRouter-Idempotency-Key`. The event holds only the batch's id.
- OpenRouter, [Batch API announcement](https://openrouter.ai/blog/announcements/batch-api):
  the median batch in the beta finished in 7 minutes.
- Temporal, [Workflow execution](https://docs.temporal.io/workflow-execution):
  a workflow resumes by replaying its code against its event history, and
  its code must be deterministic for the replay to reach the same state.
