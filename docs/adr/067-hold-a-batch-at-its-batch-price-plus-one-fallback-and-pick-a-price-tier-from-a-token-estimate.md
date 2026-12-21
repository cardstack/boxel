---
status: proposed
date: 2026-12-21
scope:
  - packages/runtime-common/automation-ai-cost.ts
  - packages/runtime-common/ai-batches.ts
  - packages/runtime-common/automation-runs.ts
  - packages/realm-server/lib/ai-batch-estimate.ts
  - packages/realm-server/lib/automation-estimate.ts
  - packages/realm-server/lib/automation-spending.ts
  - packages/realm-server/realm-procedures/procedures/ai-batches.ts
supersedes:
  - 029
  - 030
---

# 067. Hold a batch at its batch price plus one fallback, and pick a price tier from a token estimate

Boxel bounds an automation run's AI spending before each request is sent, and
holds that bound against the payer's balance while the run goes on. The bound
for batched AI had grown to hundreds of times what runs cost. A request was
priced at a rate tier its prompt never reached, then counted twice in its
batch, and the run's minimum balance counted the AI spending cap twice again.
A run resuming after its own batch was also held to that batch on top of its
minimum. This ADR replaces two rules: the last paragraph of ADR 030 §1.4, and,
in ADR 029 §1.5, how a request's worst case picks a rate tier. The rest of
both ADRs stands.

## 1. Decision

### 1.1. A batch reserves its batch price plus one fallback

A batch MUST reserve on its run's AI spending cap its requests' worst case at
the model's batch price plus their worst case at the model's listed price:
the first for the batch, the second for the same requests sent at the normal
price after a missed deadline (ADR 030 §1.3). A model with no batch price
MUST be priced at its listed price for both. When the run's next pass sends
the requests at the normal price, the batch MUST keep no more than its worst
case at the batch price, since the requests reserve their own. The
reservation bounds spending and MUST NOT be charged.

### 1.2. A run holds a pessimistic estimate of its AI, not its AI spending cap

A run's admission MUST hold, for its AI, a pessimistic estimate from its
automation's history: `AI_HOLD_FACTOR` (2) times the most any of the
automation's last `AI_HOLD_HISTORY_RUNS` (20) finished runs spent on AI,
whoever started them, and no more than its AI spending cap, or 0 when none
of them spent anything. Its minimum balance MUST be that estimate plus the
most its compute and network can cost, never below the floor. The run MUST
record the estimate.

While what the run has spent and reserved on AI is within its estimate, its
hold MUST NOT grow with what its AI requests and batches reserve, and its
unsettled batches together MUST hold no more than the estimate. An AI
request or batch whose reservation takes the run's spending and
reservations past its estimate MUST, under the cost lock of the person the
run acts as, read the run and check that their balance, less what their
runs in flight and unsettled batches hold, covers the part past the
estimate, and MUST be refused when it doesn't. The run's hold MUST count
what it has spent and reserved past the estimate, and its batches MUST then
hold their whole reservations. A later pass of the run MUST hold at least
what the run has already spent and reserved on AI, less what the ledger has
charged it, even when its estimate is lower.

A run's hold MUST be reduced by what the ledger has charged it for AI, plain
and batched. A run admitted before runs recorded an estimate MUST keep the
hold it was admitted with, which covers its AI spending cap, with no balance
check on its reservations. The AI spending cap still bounds what a run's AI
may cost. The switch-on estimate MUST price each run's AI at the same
estimate, or at the cap before any run has spent on AI.

### 1.3. A run's own batches hold once

The admission of a run's pass MUST NOT count the run's own unsettled batches
against its payer's balance, since the pass holds at least what the run has
spent and reserved, its batches' reservations included.

The admission MUST NOT count those batches against its automation's daily
and monthly credit caps. The cap check counts what other runs hold, not the
run being admitted, so a run's own batches are part of the run that check
already let start. Counting them would refuse a run partway through, after
it had paid for its batches, for spending its first pass was admitted to do.

### 1.4. A prompt-length tier is chosen from a token estimate

A request's worst case MUST count its input at one token per byte of its
body. It MUST be priced at the highest rates among the model's base rates
and each tier the request can reach. A tier set by prompt length is
reachable when the body's bytes, divided by a minimum bytes-per-token figure,
plus the tool-prompt allowance, are more than its threshold. That figure
MUST be below what ordinary text measures on the models automations use, and
SHOULD be checked against a model's reported prompt tokens when one is added
whose tokenizer is denser.

## 2. Rationale

A tier charges every token of a prompt longer than its threshold at a higher
rate, five times the base on some models. Counting a token per byte is a true
bound on the token count, but as the test for a tier it put requests of about
60,000 real tokens past a 100,000-token threshold. Measured on Claude Haiku,
request bodies run about 2.9 bytes per prompt token for English prose and for
Japanese, about 2.0 for numeric JSON, and below 1.5 only for random base64 or
hex. So the figure is 1.5. The input is still counted a token per byte, so a
request's bound only loses its strictness at the tier boundary, and only for
text denser than any ordinary kind measured.

A batch costs at most the listed price, and usually half. Counting it twice
at the listed price held four times the batch-price worst case where two
copies, one at each price, cover a batch and its fallback.

Holding the AI spending cap at admission held the most a run may spend, not
what it will. In production a forecasting automation with a 60,000-credit cap
held 120,021 credits a run, for runs whose AI was charged 129 to 262 credits.
A payer fronted the equivalent of over a hundred dollars for a run that cost
under fifty cents. Each request's worst case doesn't help either: a request
that may write 128,000 tokens is bounded at about 120 credits and costs about
7, so holding a batch's reservations still held twenty times its cost.

So the hold is a pessimistic estimate, not a worst case. An automation's
past runs say what its runs spend, and an author measures that with a Run
now before setting the cap, so the history is there from the first scheduled
run. Twice the most any recent run spent leaves room for a run that does
more than usual. On those forecasting automations it holds 391 to 1,190
credits a run. The estimate covers a run's ordinary requests and batches
without asking the balance about each one's worst case. A run that spends
past it, such as a script stuck in a loop, is checked against the balance
for each request from then on, so it stops at the balance rather than at its
cap. What can go unpaid is bounded by the reservations a run made before its
spending passed its estimate. With no history the estimate is 0, so every
reservation is checked and the first run doesn't front the whole cap.

## 3. Considered options

- **The chosen rules.** The cap still covers both prices of every batch and
  bounds each run. The balance holds what runs are expected to cost, and
  checks each request once a run has spent that. What a run reserved before
  passing its estimate can go unpaid.
- **Hold the estimate and check nothing past it.** Smallest holds, but a run
  could spend to its cap, which has no maximum, with all of it past the
  balance unpaid. The tier test is the one
  rule that isn't strict: a request whose body runs below 1.5 bytes per
  token, such as random base64, can reach a tier its bound doesn't price.
- **Keep a token per byte as the tier test.** A strict bound, but it prices
  nearly every long request at the higher tier.
- **Count the input itself at the token estimate.** Lowers the bound below
  what a dense prompt can cost, for little gain: on long requests the output
  limit dominates the bound.
- **Hold the AI spending cap at admission.** A true bound, but the cap is a
  limit, not an estimate, and it held hundreds of times what runs cost.
- **Hold each reservation as it is made, always.** Nothing goes unpaid, but
  a request's worst case is many times its cost, so a batch still held
  thousands of credits for runs that cost a few hundred.
- **Stop checking the balance once a run has started.** A pass after a missed
  deadline sends new requests at the normal price, so its admission still has
  to check that the balance covers them.

## 4. Remediation

Known gaps are listed in [remediation/067.md](remediation/067.md).
