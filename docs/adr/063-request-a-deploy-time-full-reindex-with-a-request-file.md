---
status: proposed
date: 2026-12-17
scope:
  - reindex-requests/**
  - packages/realm-server/lib/reindex-requests.ts
  - packages/realm-server/handlers/handle-post-deployment.ts
---

# 063. Request a deploy-time full reindex with a request file

A card's prerendered HTML is stored when the card is indexed and served until
it is indexed again. A change to base, the host, or the Pret UI host bundles
reaches that HTML only when the affected cards are prerendered again. A change
that must reach cards indexed before its deploy adds a request file to
`reindex-requests/`, and the post-deployment hook queues one full reindex in
each environment for the requests that environment hasn't seen. The
mechanism stands until stale cards are re-rendered automatically.

## 1. Decision

### 1.1. One file per request

A request MUST be a Markdown file in `reindex-requests/` at the repository
root, other than its `README.md`. Its name MUST NOT be one any earlier request
had. A change MUST NOT edit or rename another change's request to ask for a
reindex. Reverting a change that added a request MUST add a new request.

### 1.2. One job per deploy

The post-deployment hook MUST queue at most one full-reindex job per deploy.
That job MUST cover every request the environment hasn't seen and a changed
boxel-ui checksum together.

### 1.3. Recorded after the queue accepts the job

The hook MUST record a request as seen only after `queue.publish` accepts the
job that covers it. A name MUST stay recorded after its file is removed, so
removing a request triggers nothing.

### 1.4. Missing record

An environment with no record of seen requests MUST treat every request in
the folder as new.

## 2. Rationale

The boxel-ui checksum detects only boxel-ui's build changing. Changes to base
templates, host-bundled Pret UI, or what the indexer records leave stored HTML
stale with no signal the deploy can read. Until a deploy can tell which cards
are stale, the author of the change is the one who knows a reindex is needed,
so the request comes from the change itself.

Separate files keep two changes' requests apart: two PRs that each bump a
shared value would merge into one bump, and the second deploy would see
nothing new. Recording after the queue accepts the job, as the checksum does,
means a failed publish leaves the request for the next deploy. Treating a
missing record as empty means a request merged before an environment's first
deploy of the mechanism still gets its reindex; the folder starts holding only
its README, so introducing the mechanism queues nothing.

## 3. Considered options

- **A request file per change.** Chosen for the reasons above.
- **A counter or version string in one file.** Two changes that bump it
  between deploys collapse into one value, and every bump conflicts with the
  others.
- **Detect stale output from a checksum of base and host.** Any edit to either
  would reindex every realm, including changes that touch no rendered output,
  and a full reindex's cost grows with customer count.
- **Record existing requests as a baseline on first run.** A request merged
  before an environment's first deploy of the mechanism would be recorded
  without its reindex.

## 4. Remediation

Known gaps are listed in [remediation/063.md](remediation/063.md).
