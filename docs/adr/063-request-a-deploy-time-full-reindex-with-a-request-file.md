---
status: proposed
date: 2026-12-17
scope:
  - reindex-requests/**
  - packages/realm-server/lib/reindex-requests.ts
  - packages/realm-server/handlers/handle-post-deployment.ts
  - packages/realm-server/realm-procedures/procedures/post-deployment.ts
  - scripts/check-reindex-requests.mts
---

# 063. Request a deploy-time full reindex with a request file

A card's prerendered HTML and indexed data are stored when the card is indexed
and served until it is indexed again. A change to base, the host, or the Pret UI
host bundles reaches them only when the affected cards are indexed again. A
change that would leave cards indexed before its deploy wrong or broken adds a
request file to `reindex-requests/`, and the post-deployment hook queues one
full reindex in each environment for the requests that environment hasn't seen.
The mechanism stands until stale cards are reindexed automatically.

## 1. Decision

### 1.1. One file per request

A request MUST be a Markdown file in `reindex-requests/` at the repository root,
other than its `README.md`. Its name MUST NOT be one any earlier request had. A
change MUST NOT edit or rename another change's request to ask for a reindex.
Reverting a change that added a request MUST add a new request.

### 1.2. One job per deploy

The post-deployment hook MUST queue at most one full-reindex job per deploy.
That job MUST cover every request the environment hasn't seen and a changed
boxel-ui checksum together.

### 1.3. Recorded after the queue accepts the job

The hook MUST record a request as seen only after `queue.publish` accepts the
job that covers it. A name MUST stay recorded after its file is removed, so
removing a request triggers nothing.

### 1.4. Missing record

An environment with no record of seen requests MUST treat every request in the
folder as new.

### 1.5. Only for output that would be wrong

A change SHOULD add a request only when the prerendered HTML or indexed data of
cards indexed before its deploy would be wrong or broken for users, such as a
field no longer rendered, changed data, a layout that breaks, or changed search
docs. A change whose stale output is only cosmetic SHOULD NOT add one.

### 1.6. A read or write error doesn't fail the release

When the hook can't read the requests or the record, it MUST still queue the
reindex a changed boxel-ui checksum asks for. The hook MUST write the new record
before it queues the job, and put it in place only after the queue accepts the
job. When it can't write the record, the requests MUST wait for a later deploy,
as they do when it can't read them. It MUST report a read or write error to
Sentry and in its response. The error MUST NOT by itself make the hook answer an
error status.

## 2. Rationale

The boxel-ui checksum detects only boxel-ui's build changing. Changes to base
templates, host-bundled Pret UI, or what the indexer records leave stored HTML
or indexed data stale with no signal the deploy can read. Until a deploy can
tell which cards are stale, the author of the change is the one who knows a
reindex is needed, so the request comes from the change itself.

Separate files keep two changes' requests apart: two PRs that each bump a shared
value would merge into one bump, and the second deploy would see nothing new.
Recording after the queue accepts the job, as the checksum does, means a failed
publish leaves the request for the next deploy. Treating a missing record as
empty means a request merged before an environment's first deploy of the
mechanism still gets its reindex; the folder starts holding only its README, so
introducing the mechanism queues nothing.

Each request reindexes every unarchived realm in every environment, and base
templates change often, so requesting one for every rendering change would run a
full reindex on most deploys. Cosmetic stale output can wait until each card is
indexed again. Wrong or broken output harms users until then, so only that earns
a request.

A failed post-deployment job fails the release, and in production that skips the
jobs that wait on it, such as the observability apply and the catalog deploy
after the release. An unreadable record would repeat that on every deploy, so
the hook reports the error instead of failing. A record that can be read but not
written would queue a full reindex on every deploy, because nothing ever records
the requests, so the hook writes the record before it queues the job and holds
the requests back when it can't. The cost is that a broken record holds back
every request in that environment until someone repairs it, so the deploy
workflow shows the error as a warning on the run's summary. When the record is
written but can't be put in place after the job is queued, the next deploy
queues those requests once more.

## 3. Considered options

- **A request file per change.** Chosen for the reasons above.
- **A counter or version string in one file.** Two changes that bump it between
  deploys collapse into one value, and every bump conflicts with the others.
- **Detect stale output from a checksum of base and host.** Any edit to either
  would reindex every realm, including changes that touch no rendered output,
  and a full reindex's cost grows with customer count.
- **A request for every change to rendered output.** Most deploys would run a
  full reindex, including for cosmetic changes that can wait.
- **Cap how often production acts on requests.** Keeps the wide rule but adds
  state and timing to the hook, and a request held back by the cap leaves wrong
  output in place.
- **Answer 500 when the requests can't be read.** Fails every deploy's release
  until someone repairs the record.
- **Queue the requests when the record can't be written.** Their reindex runs,
  but nothing records them, so every later deploy queues another full reindex
  until someone repairs the record.
- **Record existing requests as a baseline on first run.** A request merged
  before an environment's first deploy of the mechanism would be recorded
  without its reindex.

## 4. Remediation

Known gaps are listed in [remediation/063.md](remediation/063.md).
