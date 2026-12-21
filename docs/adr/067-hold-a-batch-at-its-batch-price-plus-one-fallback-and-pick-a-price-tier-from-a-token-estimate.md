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

### 1.2. A run's minimum balance counts its AI spending cap once

A run's minimum balance and the estimate shown at switch-on MUST count the
AI spending cap once, whether or not the automation batches AI. The cap
already bounds every batch and fallback by §1.1.

### 1.3. A run isn't held to its own batches twice

The admission of a run's pass MUST NOT count the run's own unsettled batches
against its payer's balance or its automation's credit caps, since its
minimum balance covers its AI spending cap and the cap counts those batches.
A run's credit hold MUST be reduced by what the ledger has charged it for AI,
plain and batched.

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
copies, one at each price, cover a batch and its fallback. Doubling the cap
again in the minimum balance covered the case of a run admitted while its own
batch still held, which §1.3 removes. In production, these together held over
a hundred thousand credits for runs that cost a few hundred, and refused runs
after they had paid for their batches.

## 3. Considered options

- **The chosen rules.** Each keeps a bound the payer can't exceed: the cap
  still covers both prices of every batch, and the minimum balance still
  covers the cap.
- **Keep a token per byte as the tier test.** A strict bound, but it prices
  nearly every long request at the higher tier.
- **Count the input itself at the token estimate.** Lowers the bound below
  what a dense prompt can cost, for little gain: on long requests the output
  limit dominates the bound.
- **Size the hold from a tighter per-run estimate than the AI spending cap.**
  Nothing before a run starts says which requests it will make. The cap is
  the bound the author sets (ADR 029 §1.5).
- **Stop checking the balance once a run has started.** A pass after a missed
  deadline sends new requests at the normal price, so its admission still has
  to check that the balance covers them.

## 4. Remediation

Known gaps are listed in [remediation/067.md](remediation/067.md).
