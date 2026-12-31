---
name: indexing-diagnostics
description: Investigate slow or failing indexing using the per-row diagnostics persisted split by visit — the index visit's breakdown on `boxel_index.diagnostics`, the prerender-html visit's render breakdown (launch/wait/render timings, per-format render timings) on `prerendered_html.diagnostics`, each mirrored onto its table's `error_doc.diagnostics` for error rows, joinable per row via url + the two request ids — plus the matching prerender-server / manager logs. Covers (1) a render inside indexing timed out — classify which part of the prerender pipeline stalled, (2) an incremental or full reindex was slow but didn't fail — attribute time across the invalidation fan-out and find the rows that cost the most, (3) enumerating cards with broken `linksTo` / `linksToMany` targets via `diagnostics.brokenLinks` (those cards index cleanly, so this is the only indexed signal), (4) verifying the module pre-warm phase populates the definition cache under a key the indexer / on-demand prerender reads actually hit — i.e. it isn't a silent no-op — via the `definition-cache-key` hit/miss log channel, and (5) attributing a slow in-render `_search` round-trip to the realm-server's own request→response stages (parse / SQL / loadLinks / serialize / queue) via the `realm:search-timing`, `realm:requests` (`dur=`), and `realm:health` log channels keyed by the `x-boxel-logging-correlation-id` correlation id, and (6) capturing full CPU profiles / CDP traces / heap-allocation profiles to the prerender S3 artifact bucket (`boxel-prerender-artifacts-<env>`) when the summary signals name a hot function but you need the whole call tree, a JS-vs-GC-vs-layout breakdown, or a heap-growth story — the streaming trace is the only capture that survives a fully-wedged renderer; gated behind `PRERENDER_PROFILE_AFFINITY` + per-mode SSM flags and pulled with the `boxel-claude-readonly` S3 read grant, and (7) attributing a slow search-doc build to specific fields and link loads — the settle loop's per-target load timings (`searchDocSettleMs` / `searchDocLinkLoads`) vs the field walk's per-dotted-path evaluation timings (`searchDocMs` / `searchDocFieldsMs`), both on `boxel_index.diagnostics`, and (8) decomposing the between-visit / non-render slice of an index job's wall — the once-per-job phases (invalidation discovery, dependency ordering, module pre-warm, aggregate row writes, the final swap) on `jobs.result.phaseTimings` plus the per-row client overhead (file read / render round-trip transport / post-render bookkeeping) on `boxel_index.diagnostics.indexVisitClientMs` — the wall that runs serially between the server renders and is invisible in the per-row `totalElapsedMs`, and (9) decomposing a trivial card's fixed per-visit floor — the route machinery (the meta / icon / file-extract route transitions, instantiation, and per-visit request plumbing) around the search-doc work — into per-route wall-clock buckets on `boxel_index.diagnostics.indexRoutesMs` (the index-half sibling of the render channel's `renderFormatsMs`), so a floor that isn't the search doc reads as measured route steps rather than an inference from `renderElapsedMs`, and (10) recognizing a batch-level setup-phase failure of an incremental job — N error docs sharing one `error_doc.message` and `job_id`, carrying no visit diagnostics, from a rejected job whose whole batch failed before its visit loop — vs per-row render failures, and the re-push recovery those error docs enable, and (11) explaining a missing declared capture / thumbnail via `prerendered_html.diagnostics.captureErrors` (the row publishes normally — this is the only indexed signal, with per-slot `consecutiveFailures` reporting and the row-level `captureFailureRenders` counter the reconcile sweep's retry cap is enforced against) and attributing slow captures per slot via `captureTimingsMs`, the per-name decomposition of `renderFormatsMs.card.captures`, and (12) attributing a card-instance visit's dominant cost — the parent `render` route's model build, which runs inside whichever route step triggered the parent transition and so sits unbroken-down inside `indexRoutesMs.card.meta` — across `diagnostics.buildModelMs` (`fetchSource` / `deriveType` / `hydrate` / `storeSettle`) with per-module (`moduleEvaluationsMs`), per-field (`hydrateFieldsMs`) and per-load (`storeSettleWaits`) detail under the dominant stage, plus the explicitly measured plumbing residual `unattributedMs`, and (13) reconstructing the order a pass wrote its rows in — `diagnostics.writeSeq` (a per-batch 0-based write counter on both channels; `indexedAt` is millisecond-resolution and a buffered multi-row upsert stamps a whole flush identically, so it cannot order rows within a pass), which separates the URLs a write actually named from the dependents its fan-out discovered (an incremental index pass writes its targets first) and says how far into its plan a stalled job got, and (14) explaining why an index pass re-visited cards at commit because a peer pass of the same realm committed while it ran — the commit-time validation against the `realm_index_commits` ledger, read from `phaseTimings.validationMs` / `validationRounds` / `revisitCount` / `extendCount` / `followUpJobId` and `boxel_index.diagnostics.validationRound` — and finding the follow-up `incremental-index` job a commit enqueues when its peers kept leaving rows stale, and (15) splitting the index visit's `render.meta` step and the worker's pre-render file read into measured sub-steps — the runner's transitions, route wait, settle and payload capture (`metaStepMs`, `metaSettle`, `metaPayloadBytes`), the meta hook's own phases (`metaModelMs`, `routerToModelMs`, `depsUnionMs`, `typesMs`), and the read's HTTP headers/body, re-reads and index lookups (`indexVisitReadMs`) — with reconciliation queries bucketed by deps count, and (16) reading the browser indexer's per-card cost and the indexing outcomes — the index visit's round trip as the pass waits on it (`boxel_index.diagnostics.indexVisitClientMs.indexVisit`, the browser side of the Node indexer's per-card cost ratio), write-to-queryable latency per realm and full-reindex time (`jobs.result.phaseTimings.enqueueToCommitMs` on `incremental-index` / `from-scratch-index` jobs), and the HTML channel's lag behind the index commit (`jobs.result.phaseTimings.indexCommitToHtmlMs` on `prerender_html` jobs), at p50 / p95 by realm and by definition, and (17) reading `indexer_version`, the build's content hash of the code that shapes the Node indexer's output, which keys `builder = 'node'` rows in the `modules` definition cache and is stamped on the `boxel_index` rows Node computed — what it covers, how to tell from it which indexer wrote a row, how to read it from a running realm server or worker (its startup log line), and what two values at once mean, and (18) showing that a change to a local realm's definitions, such as converting its computed fields to BXL, didn't change what its cards index as — recording the realm's card rows before it and comparing them after a reindex with `mise run index-rows`. Use when indexing fails with "Render timeout", when a pull request converts a realm's definitions or must show its cards still index the same, when a user sees a 504, when a reindex took much longer than expected, when an `.gts` edit triggers a surprising amount of re-render work, when investigating prerender-saturation incidents, when a render stalls in `waiting-stability` on a `_search` whose SQL is fast but whose response is slow to come back, when a row's index visit is slow and you need to know which field or link load inside the search doc ate the time, when a trivial-search-doc card still costs far more per visit than its doc justifies and you need to attribute the per-visit floor to a route step, when a card-instance visit's `meta` route bucket dwarfs the search-doc work inside it and you need to know whether the module graph, the hydration, or the link loads carry it, when you need to know what order a pass indexed its rows in or which of them the triggering write actually named, when a pass re-visited cards at commit or an `incremental-index` job appeared that no write published, when asked what a card costs the browser indexer or how long writes take to become searchable, how long a full reindex takes, or whether HTML is falling behind the index, when asked which indexer (browser or Node) wrote an index row, which code built a definition cache entry or which `indexer_version` a process runs, or when asked to list / count cards with broken links in a realm, or to find the index passes and render job an automation run's commit caused and what they measured for its indexing charge. For staging/prod investigations this skill layers on top of `aws-access`, which provides the AWS session and the SSM port-forward path into the in-VPC database (authenticated as `claude_readonly_user`) — read that skill first when the question is about a deployed environment.
allowed-tools: Read, Grep, Glob, Bash
---

# Indexing diagnostics

Every indexer write (`IndexWriter.updateEntry`) persists a diagnostic blob on the row it wrote — the `diagnostics` JSONB column. Most of the blob is about what the prerender pipeline spent its time on and what category of stall (if any) the render was stuck in, but it also records non-timing render findings, notably `brokenLinks`. A row is produced by two visits on two channels, and each visit's diagnostics follow its writes: the index visit's breakdown lands on `boxel_index.diagnostics`, the prerender-html visit's render breakdown lands on `prerendered_html.diagnostics` (see [Two visits, two tables](#two-visits-two-tables--which-timings-live-where)). It's the primary tool for investigating:

- **A render that timed out during indexing** — classify the stall, fix the right layer. (Also applies to user-facing 504s since the UI path goes through the same prerender.)
- **A reindex that was slow but succeeded** — attribute wall-clock across the cards that got re-rendered, find the real culprit in the fan-out.
- **Which cards have broken links** — enumerate cards with a broken `linksTo` / `linksToMany` target straight from the column; those cards index cleanly, so `diagnostics.brokenLinks` is the only indexed signal. See [Mode E](#mode-e--enumerate-cards-with-broken-links).
- **Whether module pre-warm is effective** — confirm the pre-warm phase populates the definition cache under a key the indexer / on-demand reads actually hit (not a silent no-op), using the `definition-cache-key` hit/miss log channel. This one isn't about the `diagnostics` column — it reads the logs. See [Mode F](#mode-f--module-pre-warm-and-definition-cache-hitmiss).
- **Why an in-render `_search` was slow to come back** — when a render stalls in `waiting-stability` waiting on a query-backed `linksTo` / `linksToMany` search (the `boxel_index.diagnostics` shows it client-side as `queryLoadsInFlight` aging) but the SQL is fast, attribute the realm-server's request→response time across its stages (parse / SQL / loadLinks / serialize) and tell handler-time from queued-before-handler / event-loop saturation. Log-based, keyed by the correlation id. See [Mode G](#mode-g--an-in-render-_search-was-slow-server-side-search-timing).
- **A search doc that was slow to build** — attribute a slow index visit inside the search-doc build itself: the settle loop's link loads (`searchDocSettleMs`, per target in `searchDocLinkLoads`) vs the field walk (`searchDocMs`, per dotted field path in `searchDocFieldsMs`). See [Mode J](#mode-j--a-search-doc-was-slow-to-build-per-field--per-link-attribution).
- **The index job's wall didn't add up to its visits** — decompose the between-visit / non-render slice of an index job's wall (invalidation discovery, dependency ordering, module pre-warm, the serial per-visit client overhead, aggregate row writes, the final swap) into measured buckets: the once-per-job phases on `jobs.result.phaseTimings`, and the per-row client overhead on `boxel_index.diagnostics.indexVisitClientMs`. This is the wall that runs _between_ the server renders, so it's invisible in the per-row `totalElapsedMs` the other modes read. See [Mode K](#mode-k--the-index-jobs-between-visit-wall-non-render-overhead).
- **A trivial card still costs a fixed per-visit floor** — a card whose search doc is near-free (`searchDocMs`/`searchDocSettleMs` ~0) still pays a per-visit amount for the route machinery around the work (route transitions, instantiation, per-visit request plumbing). `indexRoutesMs` decomposes that floor into the wall-clock of each index-visit route step — `meta` / `icon` for a card, `fileExtract` / `icon` for a file — so the floor reads as measured buckets rather than being inferred from `renderElapsedMs`. See [Mode L](#mode-l--the-index-visits-per-route-floor-meta--icon--file-extract).
- **A save waited in the queue** — split a save's index wait into the time its pass sat in the queue and the pass's own run, and tell whether it was held behind its own writer's earlier pass or behind someone else's, using the claim every index job records on `jobs.result.queueClaim` and on each row it writes. See [Mode P](#mode-p--a-save-waited-in-the-queue).
- **A card-instance visit's `meta` bucket dwarfs its search doc** — the usual case, and normally where a card's indexing time actually goes. Transitioning into `render.meta` runs the parent `render` route's model build inside the same timer, so `indexRoutesMs.card.meta` contains it. `buildModelMs` splits that build into `fetchSource` / `deriveType` / `hydrate` / `storeSettle`, with per-module (`moduleEvaluationsMs`), per-field (`hydrateFieldsMs`) and per-load (`storeSettleWaits`) detail under the stage that dominates. See [Mode N](#mode-n--the-model-build-inside-a-visit-source--type--hydrate--settle).
- **The `meta` step or the file read doesn't add up** — the parts of a visit no stage above names: inside `indexRoutesMs.card.meta`, the runner's own sub-steps around the host route (the transitions, the route wait, the settle, the payload capture) and the meta hook's phases outside the doc build (router time to the hook, the deps union, the types chain); inside `indexVisitClientMs.read`, the HTTP fetch from the realm split into headers and body, the re-reads, and the index lookups. Each is measured around its own span, so the reconciliation against its bucket tests the split. See [Mode R](#mode-r--inside-the-meta-step-and-the-index-read).
- **What a card costs the browser indexer, and how long indexing takes end to end** — the per-card cost (`indexVisitClientMs.indexVisit`: the index visit's round trip, tab wait included), the time from a write to its pass's commit (`phaseTimings.enqueueToCommitMs` on an `incremental-index` job), a realm's full-reindex time (the same field on a `from-scratch-index` job), and the time from a pass's commit to its HTML rows (`phaseTimings.indexCommitToHtmlMs` on the `prerender_html` job), at p50 / p95 by realm and by definition, charted on the "Indexing speedup" Grafana dashboard. See [Mode S](#mode-s--the-browser-indexers-per-card-cost-and-indexing-outcomes).
- **Whether a change to a realm's definitions changed its cards' index rows** — record a local realm's card rows before the change and compare them after a reindex. See [Mode U](#mode-u--did-a-definition-change-alter-a-realms-index-rows).

The first three read from the same `diagnostics` column; the difference is the query you start with. Modes F and G are log-based.

## Where the diagnostics live

Eight places, all correlated:

1. **`boxel_index.diagnostics` (and `boxel_index_pending.diagnostics`, for rows a pass has staged but not yet committed)** — JSONB column, populated for **every** row the indexer writes, regardless of `has_error`. Source of truth for the **index visit** of a card/file: the `RenderTimeoutDiagnostics` server timings of that visit plus the host-side `PrerenderMetaDiagnostics` block (`serializeMs`, `searchDocMs`, `searchDocSettleMs`/`searchDocSettlePasses`, `searchDocFieldsMs`, `searchDocLinkLoads`, `computedCalls`/`computedCacheHits`), the per-route `indexRoutesMs` breakdown (the index-half sibling of the render channel's `renderFormatsMs` — the wall-clock of each index-visit route step, so the per-visit floor decomposes into `meta` / `icon` / `fileExtract` buckets; see [Mode L](#mode-l--the-index-visits-per-route-floor-meta--icon--file-extract)), and the write-side stamps: `invalidationId`, `passId` (the batch that wrote the row — the id its commit's `realm_index_commits.pass_id` carries, so a committed row joins to the commit that published it), `indexedAt`, `writeSeq` (this row's position in its pass's write order — the only field that orders two rows of the same pass; see [Reconstructing a pass's write order](#reconstructing-a-passs-write-order)), and `requestId`, plus `queueClaim` — how the queue claimed the job that wrote the row (see [Mode P](#mode-p--a-save-waited-in-the-queue)). It also carries an `indexVisitClientMs` block (`read` / `renderRpc` / `bookkeeping`) — the indexer's per-row client-side overhead _outside_ the server render, i.e. this row's slice of the between-visit wall (see [Mode K](#mode-k--the-index-jobs-between-visit-wall-non-render-overhead)) — plus `indexVisit` in the same block, the whole index visit's round trip as the pass waited on it, which is the browser indexer's per-card cost (see [Mode S](#mode-s--the-browser-indexers-per-card-cost-and-indexing-outcomes)) — `visitStartedAt`, when the visit began, in epoch milliseconds (`indexedAt` is when the row's write buffer flushed, which can be many visits later) — and a `brokenLinks` array on any card row whose render found a broken `linksTo` / `linksToMany` target — see [Mode E](#mode-e--enumerate-cards-with-broken-links). Note `brokenLinks` is the one block that isn't about _timing_: a card with broken links still indexes as a clean `type='instance'` (the broken slot renders a placeholder), so it's the only indexed signal that the row has a broken reference. Rows written by a fused single-visit pass (the SQLite in-browser path) carry one **combined** blob covering both visits here instead.
2. **`prerendered_html.diagnostics` (and `prerendered_html_pending.diagnostics`)** — JSONB column, populated for every row the `prerender_html` job writes, success and render-error alike. Source of truth for the **prerender-html visit**: launch/wait timings, `renderElapsedMs`/`totalElapsedMs`, the per-format `renderFormatsMs` breakdown, and the visit's HTTP correlation id under `prerenderHtmlRequestId` (never `requestId` — that name always means an index visit). On instance rows it also carries the declared-capture channel: `captureTimingsMs` (per-slot capture wall-clock) and `captureErrors` (per-slot capture failures with their `consecutiveFailures` retry bookkeeping) — see [Mode M](#mode-m--declared-capture-capture-failures-and-per-slot-timings). It carries the same write-side stamps as the index channel — `invalidationId`, `passId`, `indexedAt`, `writeSeq`, and the `prerender_html` job's own `queueClaim` — on **every** live row, whether or not the render reported timings of its own, so a `prerender_html` job's fan-out groups and orders exactly like an index pass's. **The two channels' `invalidationId`s are different**: the id is scoped to a `Batch`, and an index pass and the `prerender_html` job it spawns are separate batches. Each id groups its own channel; join the channels on `url` (plus `generation`), never on `invalidationId`. See [Two visits, two tables](#two-visits-two-tables--which-timings-live-where).
3. **`modules.diagnostics`** — JSONB column, populated for every row `persistModuleCacheEntry` writes (success and error paths). Source of truth for **module** renders (`prerenderModule` → definition extraction). Same `RenderTimeoutDiagnostics` shape with `requestId` flattened in; none of the write-side stamps — no `invalidationId` and no `writeSeq` (module rows aren't written by a `Batch` at all). The row's existing `created_at` column is the wall-clock stamp for cross-table joins. See [Mode D](#mode-d--a-module-render-was-slow-or-hung) below.
4. **`error_doc.diagnostics`** — derived copy of the same table's `diagnostics`, written only for error rows: an index error's copy rides `boxel_index.error_doc`, a render error's rides `prerendered_html.error_doc` (an instance's effective error is the union of the two). Exists so the existing UI read path (`error_doc` → `CardErrorJSONAPI.meta.diagnostics` via `formattedError`) keeps working without a schema rename. Non-error rows have `error_doc = null`; go to `diagnostics` directly.
5. **Logs** — `prerender-server`, `manager`, and `remote-prerenderer` lines all carry `requestId=…`. `grep requestId=<uuid>` collates one call across all three processes. The same id lands on `boxel_index.diagnostics->>'requestId'` and `modules.diagnostics->>'requestId'` — and, for the render channel, on `prerendered_html.diagnostics->>'prerenderHtmlRequestId'` — so a hung card render and the module renders it triggered (via `getDefinition`) can be joined back to one investigation. For saturation incidents there's also the periodic `prerender-queue-snapshot` line on each prerender server.
6. **Realm-server search-timing logs** — separate from the prerender `requestId` chain above. The realm-server emits, per instrumented `_federated-search`, a `realm:search-timing` line (request→response stage breakdown) and a `realm:requests` `-->` line with `dur=` (total) — both keyed by `corr=<id>`, the `x-boxel-logging-correlation-id` the prerendered host stamps. A periodic `realm:health` line reports event-loop lag + in-flight `_search` count during saturation windows. These are the _server's_ view of the search the card is blocked on; the card's `boxel_index.diagnostics` only has the _client's_ view (`queryLoadsInFlight`). See [Mode G](#mode-g--an-in-render-_search-was-slow-server-side-search-timing).
7. **`jobs.result.phaseTimings`** (and `jobs.result.queueClaim`, see [Mode P](#mode-p--a-save-waited-in-the-queue)) — JSONB, one object per completed index job (on the `from-scratch-index` / `incremental-index` row's `result` column). The **job-level** phase decomposition: the once-per-job phases that surround and interleave the serial visit loop (`setupMs`, `discoverMs`, `orderMs`, `preWarmMs`, `swapMs` with its transaction's `swapAttempts` / `swapRetryMs` and the post-commit `pendingCleanupMs` with the janitor's `janitorRowsCleared` / `janitorStagingsCleared`, and the from-scratch-only `mtimesMs`), plus `visitLoopMs` (the whole serial loop), `writeMs` (the aggregate row-write time — tracked here, not per row, because a row can't time its own INSERT), `totalMs`, and `enqueueToCommitMs` (the job's enqueue to its commit, queue wait included: write-to-queryable on an incremental, full-reindex time on a from-scratch; see [Mode S](#mode-s--the-browser-indexers-per-card-cost-and-indexing-outcomes)). A `prerender_html` job's `phaseTimings` carries `indexCommitToHtmlMs`, the time from its spawning pass's commit to its own. This is the only place the _between-visit_ wall is attributed; the per-row server render lives on `boxel_index.diagnostics.totalElapsedMs` and the per-row client overhead on `boxel_index.diagnostics.indexVisitClientMs`. See [Mode K](#mode-k--the-index-jobs-between-visit-wall-non-render-overhead).
8. **`realm_index_commits`** — one row per committed index swap: the ledger of which pass took each generation of a realm, the URLs its commit promoted, and the committed generation it started from (`base_generation`). `realm_generations` holds only the newest generation; this holds the recent ones, in commit order, kept for seven days. See [Reading the commit ledger](#reading-the-commit-ledger).

For UI triage you'll typically read the JSON error response (which surfaces `error_doc.diagnostics` as `meta.diagnostics`). For operator / SQL triage — especially slow non-failing reindexes — query the `diagnostics` column directly.

## How to actually run these queries

The SQL examples below are environment-agnostic — they work the same against local dev, staging, or prod. What changes is _how you reach the database_:

- **Local dev**: `psql "$DATABASE_URL"` (or whatever your local boxel server uses) directly.
- **Staging / prod**: the RDS instances are private to the cardstack VPC. Use the `aws-access` skill — it covers (a) provisioning a Claude-usable AWS session via `mise run claude-aws <env> <token>`, (b) the SSM port-forward tunnel through the realm-server ECS task to RDS, and (c) connecting via psql as the read-only `claude_readonly_user` (member of `readonly_role`). This skill assumes you've already got that connection working; it doesn't re-document the AWS plumbing.

When wrapping a query below into the staging/prod form, run it through the `psql -h localhost -p <local-port> -A -t` invocation that the `aws-access` skill sets up — same SQL, different transport.

## Start here: which indexer wrote the row

Two indexers can compute a `boxel_index` row: the browser, by rendering the card in a prerender tab, and the Node indexer, which runs no tab. They spend their time in different places, so **ask which one wrote the row before you read its timings**. Two columns answer it, and a row has at most one of them:

| `indexer_version` | `host_shell_generation` | who computed the row                                                                                                      |
| ----------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| set               | null                    | Node, running that version of its code ([Mode T](#mode-t--indexer_version-which-node-indexer-code-an-entry-was-built-by)) |
| null              | set                     | the browser, on that host bundle                                                                                          |
| null              | null                    | not recorded (see below)                                                                                                  |

```sql
-- One card's rows.
SELECT url, type, has_error, indexer_version, host_shell_generation,
       CASE
         WHEN indexer_version IS NOT NULL THEN 'node'
         WHEN host_shell_generation IS NOT NULL THEN 'browser'
         ELSE 'not recorded'
       END AS indexer
FROM boxel_index
WHERE realm_url = '<realmURL>' AND url = '<card URL>.json';

-- A slow pass's rows, by the indexer whose visit their timings describe.
-- Take the id from Mode B, step 1.
SELECT CASE WHEN diagnostics ? 'nodeVisit' THEN 'node' ELSE 'browser or none' END AS visited_by,
       indexer_version AS content_version,
       count(*) AS rows, count(*) FILTER (WHERE has_error) AS errors
FROM boxel_index
WHERE realm_url = '<realmURL>' AND diagnostics->>'invalidationId' = '<uuid>'
  AND is_deleted IS NOT TRUE
GROUP BY 1, 2
ORDER BY rows DESC;
```

- **A browser row:** the modes below apply as written.
- **A Node row:** no tab ran for the index visit, so the modes that split a tab's time (A, J, L, N and the meta step of R) have nothing to split. Its own breakdown is `diagnostics.nodeVisit`: read it with the `node-index-diagnosis` skill, "Where a slow Node row spent its time". [Mode R](#mode-r--inside-the-meta-step-and-the-index-read)'s split of the file read applies too. The job's own phases ([Mode K](#mode-k--the-index-jobs-between-visit-wall-non-render-overhead)) and its queue wait ([Mode P](#mode-p--a-save-waited-in-the-queue)) are measured whichever indexer ran. Its HTML is still rendered in a tab, so `prerendered_html.diagnostics` reads the same for both.
- **Not recorded:** the visit reported no host generation, or the row holds an error recorded without a visit of its file: its read failed, the pass failed before its first visit, or a worker died on a card this one depends on. A card whose own rows a worker died writing carries its version when Node visited it, and neither stamp when the browser did. Rows written before the columns existed read this way too.

No index pass visits files in Node while the Node indexer only shadows the browser's, so until passes do, every row reads `browser` or `not recorded`. The Node indexer's own runs are then in `shadow_index` (the `node-index-diagnosis` skill).

**The stamp names who made the row's content, not who tried last.** A failure withheld to keep the last good content keeps that content's stamp, while the row's `diagnostics` describe the failed visit. So to ask whose timings a row holds, look for `diagnostics.nodeVisit`, which every visit the Node producer returned from has, and not at the stamp. A deleted row also keeps its last stamp. A published error carries the stamp of the visit that failed, even though the rest of the row is carried forward.

## Two visits, two tables — which timings live where

A URL is produced by two prerender visits on two channels, and each visit's diagnostics follow its writes:

| where                          | visit                | what's in it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `boxel_index.diagnostics`      | index visit          | that visit's server timings (`launchMs`, `waits`, `renderElapsedMs`, `totalElapsedMs`), the per-route floor split (`indexRoutesMs` — one number per index-visit route step, split into a `card` block `meta` / `icon` and a `file` block `fileExtract` / `icon`; see [Mode L](#mode-l--the-index-visits-per-route-floor-meta--icon--file-extract)), the search-doc build (`serializeMs`, `searchDocMs`, `searchDocSettleMs`/`searchDocSettlePasses`, the per-field `searchDocFieldsMs` and per-link-load `searchDocLinkLoads` detail, `computedCalls`/`computedCacheHits`), the indexer's own per-row client overhead outside the render (`indexVisitClientMs`: `read` / `renderRpc` / `bookkeeping` — see [Mode K](#mode-k--the-index-jobs-between-visit-wall-non-render-overhead)), `brokenLinks`, and the write-side stamps (`invalidationId`, `indexedAt`, `writeSeq`). HTTP id: `requestId`.                                                                                                                                                                                                      |
| `prerendered_html.diagnostics` | prerender-html visit | that visit's server timings (`launchMs`, `waits`, `renderElapsedMs`, `totalElapsedMs`) plus `renderFormatsMs` — per-format wall-clock, split into a `card` and a `file` block with one number per html-route step (`isolated`, `head`, `atom`, `markdown`, `fitted`, `embedded`; the ancestor-driven `fitted`/`embedded` numbers each cover the whole ancestor chain; `card.captures` is the declared capture step's aggregate, decomposed per slot by `captureTimingsMs`). Instance rows also carry `captureErrors` — per-slot declared-capture failures, the only indexed signal a declared capture is missing (see [Mode M](#mode-m--declared-capture-capture-failures-and-per-slot-timings)). Same write-side stamps as the index channel (`invalidationId`, `indexedAt`, `writeSeq`), scoped to the `prerender_html` job's own batch, plus `stampedFromIndexGeneration` — the live index row generation the row's own generation was read from (see [A prerender_html job's wait on its spawning passes](#a-prerender_html-jobs-wait-on-its-spawning-passes)). HTTP id: `prerenderHtmlRequestId`. |

So "why was indexing this card slow?" and "why was rendering this card slow?" are separately answerable per row: the index cost is `boxel_index.diagnostics`, the render cost is `prerendered_html.diagnostics`. Each side names the sub-step that dominated its channel: on the index side `indexRoutesMs` names the route (a slow `meta` build vs an `icon` render vs `fileExtract`), on the render side `renderFormatsMs` names the format (a slow `isolated` template vs a `fitted` render fanning out across many ancestors).

The field-name → visit mapping is constant across both tables: `requestId` always names an index visit's HTTP request, `prerenderHtmlRequestId` always names a prerender-html visit's. The write-side stamps follow the same rule — they describe the batch that wrote **that** row, so `invalidationId` and `writeSeq` are only comparable within one table's fan-out. A split pipeline's two channels are two batches, and each numbers its own writes from 0; a fused pass (the SQLite in-browser path) is one batch, and a visit's two halves share one `writeSeq` because they are one position, not two.

Join a row's two halves on url (each table keys on `(url, realm_url, type)`), then carry each side's id into the log search:

```sql
SELECT b.url,
       b.diagnostics->>'requestId'                 AS index_visit_request,
       (b.diagnostics->>'totalElapsedMs')::int     AS index_visit_ms,
       (b.diagnostics->>'searchDocMs')::int        AS search_doc_ms,
       p.diagnostics->>'prerenderHtmlRequestId'    AS render_visit_request,
       (p.diagnostics->>'totalElapsedMs')::int     AS render_visit_ms,
       p.diagnostics->'renderFormatsMs'            AS render_formats_ms
FROM boxel_index b
LEFT JOIN prerendered_html p
  ON p.url = b.url AND p.realm_url = b.realm_url AND p.type = b.type
WHERE b.url = '<card-url>'
  AND b.type = 'instance';
```

Caveats:

- Rows written by a fused single-visit pass (the SQLite in-browser path) carry one **combined** blob on `boxel_index.diagnostics` — summed timings across both visits, with the render visit's id under `prerenderHtmlRequestId` alongside `requestId` — and the inline prerendered_html write lands that same combined blob on the `prerendered_html` row.
- One prerender-html visit produces both of a URL's rows (`type='instance'` and `type='file'`), so both carry the same blob; the `card` block of `renderFormatsMs` describes the instance rendering and the `file` block the FileDef rendering.
- The two tables' generations advance independently: `p.rendered_at` / `p.generation` tell you _which_ index generation the persisted render diagnostics belong to (fresh when it equals `b.generation`).
- A `prerender_html` job that never ran (queued, crashed pre-write) leaves no diagnostics — check `jobs` / `job_reservations` for the realm's `prerender_html` lane instead.

## The four stall categories

Every slow or timed-out render falls into one of:

- **Launch stall**: the request waited in the render-semaphore or tab queue and never got a real render attempt. Fix is capacity, not host code.
- **Loader stall**: the render started but was still pulling `.gts` modules when the timer fired. Fix is module graph / network.
- **Data stall**: the render got past module load but is still fetching cards, file-meta, or query-field results. Fix is the host data layer or the backend search. When it's a query-field `_search` (`queryLoadsInFlight` aging), [Mode G](#mode-g--an-in-render-_search-was-slow-server-side-search-timing) attributes the backend search to the realm-server's own request→response stages.
- **Render stall**: the render is in DOM rendering / stability-wait but nothing is in flight. Fix is Glimmer / template side.

If you pick the wrong category you waste a day. The diagnostic fields in the [Classify in one pass](#classify-in-one-pass) table below pick it for you.

## Prerender priorities

A prerender request a worker job spawns carries a numeric `priority` — threaded from that job through the per-tab queue, the per-affinity file-admission semaphore, and the per-server render semaphore (a request with no originating job priority omits the field). The value is the worker-job priority of the job that produced the render, so it splits by both initiator (user vs. system) and job family (indexing vs. prerender-html):

- **`10` — `userInitiatedPriority`**. A user-initiated index visit: the `_reindex` endpoint, ad-hoc card publishes, manual UI-driven reindex actions.
- **`9` — `userInitiatedPrerenderHtmlPriority`**. The HTML render a user-initiated index pass spawns — one tier below the index visit so it stays off the indexing hot path. **Exception:** a render a publish is awaiting (published-realm readiness gates on it) is lifted to `10`, co-equal with indexing, so the prerender server admits it ahead of ordinary user renders.
- **`1` — `systemInitiatedPriority`**. A system-initiated index visit: scheduled full-reindex sweeps, `_full-reindex` runs, the worker's continuous reindex queue. The default worker-job priority for any code path that doesn't explicitly opt in.
- **`0` — `systemInitiatedPrerenderHtmlPriority`**. The HTML render a system-initiated index pass spawns — the background floor only the all-priority worker pool takes.

The two job families land on different diagnostics tables: an index-visit row on `boxel_index.diagnostics` carries 10 or 1; the prerender-html render it spawns, on `prerendered_html.diagnostics`, carries 9 or 0 — one notch below its initiator — except a publish-awaited render, which carries 10. So `priority=10` can show up on either table: an index visit, or a publish's HTML render.

Higher priority dequeues first; FIFO is preserved within a priority bucket. There is **no preemption** — an in-flight lower-priority render runs to completion. The next free slot goes to the highest-priority queued waiter.

Why this matters for triage:

1. **Reading a stuck render**: a user-initiated render (10 on an index visit or a publish-awaited render, 9 on an ordinary user render) is a UX-facing request. If it's stuck on `waits.tabQueueMs` or `waits.semaphoreMs`, that's the saturation event priority routing was designed to mitigate. A system-initiated render (1 or 0) stuck on the same wait is background work — operationally less urgent and often expected during a deliberate reindex burst.

2. **Distinguishing capacity issues from priority misrouting**: a user-priority row that waited >1s in `tabQueueMs` while the affinity's `prerender-queue-snapshot` shows it queued behind same-or-higher-priority work is a **capacity** problem — the user-priority workload exceeded the fleet. The same row queued behind strictly lower-priority (background) work, with manager-side priority routing live in the build, is a **routing** failure — the manager picked the wrong server, or the file render the row was queued behind isn't releasing. These need different fixes.

3. **Confirming priority routing actually fired**: if a known-user `_reindex` shows up in `diagnostics` with a system-tier priority (1 or 0), the producer-side threading (job → IndexRunner → `prerenderVisit`) regressed somewhere. Most-likely place is a new task type that didn't pick up `jobInfo.priority`.

4. **Sharpening the deadlock fingerprint**: `affinitySnapshot.sameAffinityActivity[*].priority` lets you tell a self-referential prerender deadlock apart from priority-driven queuing. Same-priority queued module sub-render on a stuck same-priority file render → deadlock. Higher-priority queued sibling → priority routing working as intended.

5. **Telling batches apart**: several indexing batches on one realm affinity at once is normal — index passes run one per writer lane, and each pass's `prerender_html` job runs beside it — so a stalled render's siblings can belong to other batches. Each `sameAffinityActivity` entry carries the `batchId` of the call that produced it (absent on a module sub-render or an on-demand render, which belong to no batch). A `file` sibling with a different `batchId` is a concurrent batch competing for the affinity's tabs, not part of the stalled render's own work.

The priority value lives on the `diagnostics.priority` field and on every `sameAffinityActivity` entry. The periodic `prerender-queue-snapshot` log line carries per-affinity priority breakdowns. See [Classify in one pass](#classify-in-one-pass) and the field-by-field section below for the exact triage rules.

## Mode A — a render timed out

Pull the diagnostic JSON for the erroring row — from the channel the failure happened on. An index-visit failure (search-doc build, serialization) errors the `boxel_index` row; an html-render failure in the `prerender_html` job errors the `prerendered_html` row. When you don't know which, check both — an instance's effective error is the union:

```sql
SELECT 'index'  AS channel, diagnostics, error_doc IS NOT NULL AS errored
FROM boxel_index
WHERE url = '<errored-card-url>' AND type = 'instance'
UNION ALL
SELECT 'render' AS channel, diagnostics, error_doc IS NOT NULL AS errored
FROM prerendered_html
WHERE url = '<errored-card-url>' AND type = 'instance';
```

(Or read `error_doc.diagnostics` from the JSON:API error response — same shape.)

Walk the fields per [Classify in one pass](#classify-in-one-pass). The _first_ positive signal wins; stop there. On the render channel, `renderFormatsMs` additionally names which format's render ate the time.

## Mode B — an incremental reindex was slow

Every `Batch.invalidate(urls)` call mints a UUID stashed into `diagnostics.invalidationId` for every row written during that fan-out. If a `.gts` edit invalidates 8 rows (one file + seven card instances), all eight carry the same `invalidationId` — so you can look at the whole reindex as a group. `diagnostics.writeSeq` then orders that group; see [Reconstructing a pass's write order](#reconstructing-a-passs-write-order) below.

The same pair works on the render channel, where the `prerender_html` job's own batch id groups its renderings and its own `writeSeq` orders them. The two ids differ — see [Where the diagnostics live](#where-the-diagnostics-live) item 2.

**Step 0 — ask which indexer wrote the rows**, with the queries in [Start here](#start-here-which-indexer-wrote-the-row). The render timings below are a browser visit's.

**Step 1 — find the invalidation you care about.** If you don't already have the ID, discover recent big ones:

```sql
-- Biggest fan-outs in the realm, most recent first
SELECT
  diagnostics->>'invalidationId' AS id,
  count(*)                              AS rows_touched,
  to_timestamp(
    max((diagnostics->>'indexedAt')::bigint) / 1000
  )                                     AS last_indexed_at,
  sum((diagnostics->>'renderElapsedMs')::int)
                                        AS total_render_ms,
  max((diagnostics->>'renderElapsedMs')::int)
                                        AS slowest_ms
FROM boxel_index
WHERE realm_url = 'https://localhost:4201/user/your-realm/'
  AND diagnostics->>'invalidationId' IS NOT NULL
GROUP BY 1
ORDER BY last_indexed_at DESC
LIMIT 20;
```

**Step 2 — walk the fan-out.** Given an `invalidationId`, pull every row it touched, ordered by render cost:

```sql
SELECT
  url,
  type,
  has_error,
  diagnostics->>'renderStage'                  AS stage,
  (diagnostics->>'renderElapsedMs')::int       AS render_ms,
  (diagnostics->>'launchMs')::int              AS launch_ms,
  diagnostics->'waits'                         AS waits,
  jsonb_array_length(
    COALESCE(diagnostics->'queryLoadsInFlight', '[]'::jsonb)
  )                                                   AS queries_stuck,
  jsonb_array_length(
    COALESCE(diagnostics->'inFlightModuleImports', '[]'::jsonb)
  )                                                   AS modules_stuck,
  to_timestamp((diagnostics->>'indexedAt')::bigint / 1000)
                                                      AS indexed_at
FROM boxel_index
WHERE realm_url = 'https://localhost:4201/user/your-realm/'
  AND diagnostics->>'invalidationId' = '<uuid>'
ORDER BY render_ms DESC NULLS LAST;
```

### Reconstructing a pass's write order

`writeSeq` is the pass's own write order — a 0-based counter advanced as each row enters the writer, so it survives the write-behind buffer that gives a whole flush of rows one identical `indexedAt`. **`indexedAt` cannot order rows within a pass** (it resolves to the millisecond and a buffered multi-row upsert stamps them all the same); `writeSeq` is the only field that can. Order by it, not by `indexedAt`:

```sql
SELECT
  (diagnostics->>'writeSeq')::int          AS seq,
  url,
  type,
  has_error,
  (diagnostics->>'renderElapsedMs')::int   AS render_ms
FROM boxel_index
WHERE realm_url = 'https://localhost:4201/user/your-realm/'
  AND diagnostics->>'invalidationId' = '<uuid>'
ORDER BY seq;
```

Two things this tells you:

- **Which URLs the write actually named.** An incremental pass writes its **targets** — the URLs the triggering write named — before the dependents its fan-out discovered, so the lowest sequences in a fan-out are the targets and everything after them is dep closure. This is a guarantee, not a coincidence: `prioritizeWrittenURLs` in `index-runner.ts` ranks the written URLs ahead of the discovered ones and the topological ordering treats that rank as a priority. Exactly two things outrank being a target:
  - **Visit class.** `realm.json` first, then non-`.json` files, then `.json` files — so every module in the fan-out is written before every instance, target or not. An instance whose module has no file entry yet cannot render at all, which is why this is not negotiable.
  - **A recorded dependency.** A URL whose `deps` row names another URL in the same set is written after it. The exception is a dependency **cycle**: no order satisfies one, so the edges inside it are dropped and its members compete on priority like everything else — a target stranded in a cycle still leads.

  So a target appearing after a _module_, or after a URL it declares a dependency on, is expected; a target appearing after an unrelated _instance_ is not, and is worth a second look.

- **Where a stalled pass got to.** See [step 6](#6-reading-partial-progress-from-boxel_index_pending).

A card instance contributes two rows buffered back to back — its `file` row and its `instance` row — so reduce to one position per URL with `min((diagnostics->>'writeSeq')::int) … GROUP BY url` when you want a per-URL order. (A module has only a `file` row, so the reduction is a no-op for it.) A row written twice in one pass keeps the position of its first write and its second consumes none, so a pass's sequences are gapless — a missing position means a row you are not looking at, not a rewrite.

**Step 3 — classify each slow row.** For the top offenders, pull the full `diagnostics` and apply the [Classify in one pass](#classify-in-one-pass) table to each. Common patterns:

- One row dominates (e.g. a dashboard card) and the rest are cheap. The big row is the real target — investigate its `queryLoadsInFlight` / `recentModuleEvaluations` / `cardDocLoadsInFlight`.
- All rows share a large `launchMs`. Capacity contention during the reindex, not the cards' fault.
- The first row written (`writeSeq = 0`) has a large `renderElapsedMs` but the rest are cheap — this is the cold-loader tax paid by whichever card was rendered first after `clearCache: true` fired. Expected on any executable invalidation; only worth chasing if the cold cost is disproportionate to the dep closure.
- The `deps` / `types` columns on the same rows tell you _why_ each row was invalidated — useful for discovering unintentionally-heavy transitive deps (e.g. a dashboard re-renders because one of its metrics modules has a runtime reference to the changed module).

**Other useful queries:**

```sql
-- Slowest single renders in the realm, regardless of error state
SELECT
  url,
  to_timestamp((diagnostics->>'indexedAt')::bigint / 1000) AS indexed_at,
  (diagnostics->>'renderElapsedMs')::int                   AS render_ms,
  diagnostics->>'renderStage'                              AS stage,
  diagnostics->>'invalidationId'                           AS group,
  has_error
FROM boxel_index
WHERE realm_url = 'https://localhost:4201/user/your-realm/'
ORDER BY render_ms DESC NULLS LAST
LIMIT 20;

-- p95 render time by realm
SELECT
  realm_url,
  avg((diagnostics->>'renderElapsedMs')::int) AS avg_ms,
  percentile_cont(0.95) WITHIN GROUP (
    ORDER BY (diagnostics->>'renderElapsedMs')::int
  )                                                   AS p95_ms,
  count(*)                                            AS rows
FROM boxel_index
WHERE diagnostics->>'renderElapsedMs' IS NOT NULL
GROUP BY 1
ORDER BY p95_ms DESC NULLS LAST
LIMIT 20;

-- Rows where the render.meta computed-field traversal dominates the
-- render budget. `computedCalls` + the host-side `searchDocMs` /
-- `serializeMs` are emitted by the host route per row. Use these to
-- find aggregate-style cards that are eating their render budget on
-- compute work rather than data loads or template stalls.
SELECT
  url,
  to_timestamp((diagnostics->>'indexedAt')::bigint / 1000) AS indexed_at,
  (diagnostics->>'computedCalls')::int                     AS calls,
  (diagnostics->>'computedCacheHits')::int                 AS cache_hits,
  (diagnostics->>'serializeMs')::numeric                   AS serialize_ms,
  (diagnostics->>'searchDocMs')::numeric                   AS search_doc_ms,
  (diagnostics->>'searchDocSettleMs')::numeric             AS settle_ms,
  (diagnostics->>'renderElapsedMs')::int                   AS render_ms
FROM boxel_index
WHERE realm_url = 'https://localhost:4201/user/your-realm/'
  AND diagnostics->>'computedCalls' IS NOT NULL
ORDER BY (diagnostics->>'computedCalls')::int DESC NULLS LAST
LIMIT 20;
```

For any row this surfaces, [Mode J](#mode-j--a-search-doc-was-slow-to-build-per-field--per-link-attribution) drills inside its search-doc cost — which field, which link load.

## Mode C — a worker job is stuck or got rejected

Mode A and Mode B both assume `boxel_index` has up-to-date `diagnostics` for the rows you're investigating. That assumption breaks when an indexing job is _in progress_ or got rejected mid-flight: with one exception (next paragraph), nothing has been committed to `boxel_index` yet (the indexer writes to a staging table and only swaps on success — see [Reading partial progress from `boxel_index_pending`](#6-reading-partial-progress-from-boxel_index_pending) below), so the diagnostics column there is stale or null for the affected rows.

**The exception — a batch-level setup-phase failure.** An `incremental-index` job that throws during its setup phase (the invalidation fan-out, dependency ordering, or file-meta prefetch — everything before the per-URL visit loop) still rejects, but a recovery pass first commits a `has_error = TRUE` error row for every URL the job was handed with an `update` operation (`delete` operations are left untouched so a failed delete is never half-applied; see `IndexRunner.#recordSetupPhaseError` in `packages/runtime-common/index-runner.ts`). The signature that distinguishes this from per-row render failures:

- N error rows sharing **one identical `error_doc.message`** and one `job_id`, at one generation — matching the rejected job's `result` error and its `args.changes` URL set.
- The error docs carry **no visit diagnostics** (no render or index visit ever ran for these URLs) — a render failure's error doc carries the visit's timing blocks.
- `realm_meta` at that generation is recomputed from `boxel_index` after the error rows land. An error row keeps the adoption chain of the card it replaces, so type counts do not move for the errored URLs themselves.
- An incremental invalidation event is broadcast for the attempted URLs even though the job rejected, so subscribers re-fetch and see the error state.

Recovery for the errored URLs is any later write touching them (error rows are excluded from job resume and invalidate like any other row — a re-push replaces them with clean content) or the next full reindex.

For everything else in this mode the diagnostic stance flips from "what timed out" (Mode A) or "what was slow" (Mode B) to **"what hasn't happened yet"**. You're reconstructing the work the job _would have done_ from three sources together:

1. **`boxel_index_pending`** — the staging table the indexer writes to as it makes progress, under each attempt's `staging_id` (`job:<job-id>.<reservation-id>`), with the job's `job_id` beside it. On success the pass's rows are copied into `boxel_index` (`Batch.applyBatchUpdates` in `packages/runtime-common/index-writer.ts`) and then deleted. On failure (worker crash, job timeout, manual cancel) they are left behind for the job's retry, which is exactly the bisection signal you want: every row under the job's staging id was already processed by the stuck job.
2. **EFS file mtimes** — reachable via the `aws-access` skill's "Browsing the EFS filesystem" path (the `boxel-claude-fs-readonly-<env>` Fargate task). Combined with `boxel_index.last_modified` (the indexer's view of when each file was last processed) this lets you reconstruct what _would_ have been invalidated by a from-scratch run, _before_ the job staged any rows.
3. **Worker logs** in CloudWatch (`ecs-boxel-worker-<env>`) — confirms the job's start, the file it was on at the freeze point, and any partial completion lines.

### 1. Recognising the situation

You're in Mode C territory if any of these hold:

- The worker log shows a `starting from-scratch indexing` or `starting from incremental indexing` line for the realm but no matching `completed from scratch indexing` / `completed incremental indexing` line in the same `[job: <id>.<rid>]` group (the job-identity prefix is `[job: <jobId>.<reservationId>]`; see `jobIdentity` in `packages/runtime-common/utils.ts`).
- `boxel_index` rows for the realm look stale (`last_modified` predates the file's EFS mtime, or `diagnostics->>'indexedAt'` is older than you'd expect for the last reindex you triggered).
- The job-id appears as `unfulfilled` in `jobs` and has at least one row in `job_reservations` whose `completed_at IS NULL` (in-flight). A `rejected` row in `jobs` with no `completed_at` on its newest reservation means the worker bailed but the worker-finalize transaction may not have run cleanly.
- A subsequent reindex was enqueued and re-reserved the same concurrency group (`indexing:<realm-url>`) — check `job_reservations.created_at` for the same `job_id`.

Job/reservation health (read-only):

```sql
-- Find recent unfinished or rejected indexing jobs for a realm.
SELECT
  j.id                                                AS job_id,
  j.job_type,
  j.status,
  j.created_at,
  j.finished_at,
  j.args->>'realmURL'                                 AS realm_url,
  j.timeout                                           AS timeout_sec,
  j.concurrency_group
FROM jobs j
WHERE j.args->>'realmURL' = '<realm-url>'
  AND j.job_type IN ('from-scratch-index', 'incremental-index')
ORDER BY j.created_at DESC
LIMIT 20;

-- Reservations for one job. completed_at IS NULL with locked_until in the
-- future = a worker is currently holding it. completed_at IS NULL with
-- locked_until in the past = the reservation expired and the row is
-- eligible to be claimed by another worker (i.e. the job will be retried).
SELECT
  id, job_id, worker_id, created_at, locked_until, completed_at,
  locked_until < NOW() AS expired
FROM job_reservations
WHERE job_id = <job-id>
ORDER BY created_at DESC;
```

(See `packages/runtime-common/realm-index-updater.ts::publishFullIndex` and `update`, `packages/runtime-common/jobs/reindex-realm.ts`, and `packages/postgres/pg-queue.ts` for how these tables are populated and what `unfulfilled` / `resolved` / `rejected` mean. The full-reindex path (`enqueueReindexRealmJob` with `clearLastModified: true`) intentionally nulls `boxel_index.last_modified` _before_ enqueuing — relevant to step 3 below.)

### 2. Distinguishing from-scratch vs incremental

Look at the worker log's start line for the job. Both come from `index-runner.ts` at debug level on the `index-runner` logger:

- From-scratch: `[job: <jobId>.<rid>] starting from scratch indexing` (line 156). The wrapping task layer (`tasks/indexer.ts` line 252) also logs `[job: …] starting from-scratch indexing for job: <stringified-args>` on the `worker` logger; this is the line that contains the full args payload (realmURL, realmUsername).
- Incremental: `[job: <jobId>.<rid>] starting from incremental indexing for <comma-separated-urls>` (line 273). The matching `worker`-logger line is `[job: …] starting incremental indexing for job: <stringified-args>` — its `changes` array is the seed set you'll need in step 4.

Both lines are at `debug`. If the worker's `LOG_LEVELS` is `*=info` (the default — see `packages/realm-server/setup-logger.ts`), neither will be in CloudWatch. Check which loggers are on before you try to grep — see [step 7](#7-cross-referencing-with-worker-logs).

The next steps differ by mode:

- From-scratch: the seed isn't in the job args; you have to reconstruct it from EFS mtimes vs `boxel_index.last_modified` (step 3).
- Incremental: the seed is the `changes` array in the job's args (step 4).

### 3. Reconstructing the invalidation graph for a from-scratch job

The from-scratch path lives in `IndexRunner.fromScratch` (`packages/runtime-common/index-runner.ts`). It:

1. Reads every existing row's `(url, type, last_modified, has_error)` from `boxel_index` — this is `Batch.getModifiedTimes` in `index-writer.ts` (line 212):

   ```sql
   SELECT i.url, i.type, i.last_modified, i.has_error
   FROM boxel_index AS i
   WHERE i.realm_url = '<realm-url>';
   ```

2. Walks the realm's filesystem via the `_mtimes` endpoint (`Realm.realmMtimes` in `realm.ts` line 4307) — for the deployed environments you reproduce this walk by browsing EFS via the fs-explorer task in `aws-access`. The endpoint walks `realmsRootPath` recursively, calls `lastModified()` per file, and returns `{ <fileURL>: <epoch-seconds> }`. Skips anything matched by the realm-root `.gitignore` and `.boxelignore` or the realm's hard-coded ignore list (`.git`, `.template-lintrc.js`). The from-scratch pass then applies the same rules again to what it gets back (see below).

3. Builds the seed set in `discoverInvalidations` (`packages/runtime-common/index-runner/discover-invalidations.ts`). A file is in the seed if **any** of:
   - it's not in the index (`!indexEntry`),
   - the index row has `has_error = TRUE` (re-try error rows on every from-scratch),
   - `last_modified IS NULL` in the index (full-reindex with `clearLastModified` zeroed it — that's why `_full-reindex` is destined to invalidate everything),
   - the filesystem mtime differs from the index's `last_modified` (file was edited since last successful index).

   Plus: any URL in `boxel_index` that is **not** present on disk is added as a deletion ("tombstone") seed. From the code (lines 64-90):

   ```ts
   for (let [mtimeUrl, lastModified] of Object.entries(filesystemMtimes)) {
     let indexEntry = indexMtimes.get(mtimeUrl);
     if (
       !indexEntry ||
       indexEntry.hasError ||
       indexEntry.lastModified == null ||
       lastModified !== indexEntry.lastModified
     ) {
       invalidationList.push(mtimeUrl);
     }
   }
   let deletedUrls = [...indexMtimes.keys()].filter(
     (indexedUrl) => !filesystemMtimes[indexedUrl],
   );
   invalidationList.push(...deletedUrls);
   ```

   Reproduce that comparison by hand. To find rows in the index that _would have_ been seeded:

   ```sql
   -- "Stale" rows in boxel_index — anything where the indexer's view of
   -- last_modified is missing, errored, or older than what's on disk is
   -- a from-scratch seed candidate. (Compare against the fs-explorer
   -- mtime listing for the realm; the EFS endpoint reports seconds, the
   -- DB stores seconds in `last_modified`.)
   SELECT
     i.url,
     i.type,
     i.has_error,
     i.last_modified,
     to_timestamp(i.last_modified::bigint) AS index_seen_at
   FROM boxel_index AS i
   WHERE i.realm_url = '<realm-url>'
     AND (
       i.has_error = TRUE
       OR i.last_modified IS NULL
     )
   ORDER BY i.has_error DESC, i.last_modified ASC NULLS FIRST;
   ```

   Then take the EFS listing for the same realm (recursively via the fs-explorer Caddy autoindex — `packages/runtime-common/realm.ts` walks every file under the realm root, skipping `.git` / ignored paths) and join it against `boxel_index.last_modified`. The set of files where filesystem mtime differs from `last_modified` (or the file isn't in `boxel_index` at all) is the from-scratch seed.

4. Once the seed is known, the runner immediately calls `Batch.invalidate(seed)` to grow the seed by consumer fan-out (step 5). The visit loop then iterates over the resulting invalidation list.

If the worker froze before any seed-driven visit ran (no rows in `boxel_index_pending` for the job — see step 6), it's stuck either in the mtime-walk on the realm-server side (slow EFS / many files) or in `Batch.invalidate`'s consumer fan-out. The CloudWatch line that proves we got past mtime-collection is `[job: …] discovering invalidations in dir <realm-url>` — emitted on both `index-runner` and `index-perf` from `discoverInvalidations.ts` line 34/37. Absence of that line on a `*=debug` worker means we're still in the fetch.

### 4. Reconstructing the invalidation graph for an incremental job

The incremental path (`IndexRunner.incremental`) skips the mtime walk entirely. The seed is the `changes` array in the job args, available verbatim in:

- The `jobs.args` JSONB row for `job_type = 'incremental-index'`:

  ```sql
  SELECT id, args->'changes' AS changes
  FROM jobs
  WHERE id = <job-id>;
  ```

- The worker's `starting incremental indexing for job: …` line (worker logger, debug level), which stringifies the entire `args`.
- `IndexRunner.incremental`'s own line (index-runner logger, debug level): `starting from incremental indexing for <comma-separated-urls>` — gives just the URLs, not operations.

Each entry is `{ url: string, operation: 'update' | 'delete' }`. The runner converts that to `URL` objects, calls `Batch.invalidate(urls)` once, and proceeds to visit. Skip directly to the consumer fan-out (step 5) using these URLs as the seed.

### 5. Computing consumers (the fan-out)

The fan-out is **iterative**, not a single recursive CTE. `Batch.invalidate(urls)` (`packages/runtime-common/index-writer.ts` line 826) drives the loop:

1. For each seed URL, collect concrete-URL matches across the pass's own `boxel_index_pending` rows and `boxel_index` (production) — `urlsMatchingSeed`.
2. For each matched URL, call `calculateInvalidations(alias)` (line 1066) which finds rows that reference the alias in their `deps` jsonb array, then recurses into those rows' aliases. Recursion is bounded by a `visited` set per `invalidate()` call — there are no fixed iteration counts, the walk continues until `visited` saturates.
3. The single SQL building block is `itemsThatReference(resolvedPath)`, which on Postgres uses jsonb containment. At runtime it scans `boxel_index` and `prerendered_html` (committed state) plus the pass's **own** staged rows in `boxel_index_pending` (`staging_id` = the pass's), so its own mid-batch writes are visible to later fan-out iterations. It never scans another pass's staging: until that pass commits, its edges are not part of the index this pass works from. For _post-mortem_ reconstruction of a stuck job, prefer `boxel_index` — that gives you the state the runner _started_ with, before its own writes confused the picture. If the job partially advanced, probe its staged rows side-by-side to see what was already redrawn vs. what was still untouched.

   ```sql
   -- One iteration of consumer fan-out, against the committed state
   -- (post-mortem flavour). Returns rows whose deps array contains the
   -- seed URL. Loop in your head: feed each result's file_alias (or url,
   -- per the invalidationTraversalAlias rule) back in as the next
   -- iteration's seed.
   SELECT i.url, i.file_alias, i.type
   FROM boxel_index AS i
   WHERE i.deps @> '["<seed-url>"]'::jsonb
     AND i.realm_url = '<realm-url>'
   LIMIT 1000;

   -- The same iteration over the job's staged rows (the part of what the
   -- runner is walking that is not committed yet). For a stuck job, run
   -- BOTH and diff the URL sets — the difference is what the batch has
   -- already tombstoned or rewritten.
   SELECT i.url, i.file_alias, i.type
   FROM boxel_index_pending AS i
   WHERE i.deps @> '["<seed-url>"]'::jsonb
     AND i.realm_url = '<realm-url>'
     AND i.job_id = <job-id>
   LIMIT 1000;
   ```

   When the seed has a `@cardstack/...` "registered prefix" form (catalog modules, etc.), the runtime also probes the unresolved form — `@>` against `["<unresolved-prefix>/..."]`. Reproduce by-hand only if your seed URL is one of those (look for `unresolveCardReference` in `card-reference-resolver.ts`).

4. The `invalidationTraversalAlias` rule (line 1095) decides what gets fed into the _next_ iteration:
   - For `type = 'instance'` rows: the row's own `url` (the `.json` URL).
   - For executable file rows (`.gts` / `.ts` / `.js` / `.gjs`) with a `file_alias`: the `file_alias` (path with extension trimmed). Executable consumers see the _aliased_ URL in `deps`, not the source file with extension.
   - Otherwise (non-executable file rows): the row's `url`.

5. After the loop converges (no new URLs added to `visited`), `tombstoneEntries(invalidations)` stages an `is_deleted = true` row for every invalidated URL that production holds, under the pass's `staging_id` with `generation = <provisional generation>`, stamped with the batch's current `invalidationId` and `passId`. A staged tombstone carries only the columns a deletion sets (`file_alias`, `generation`, `is_deleted`, `has_error`, `error_doc`, `diagnostics`); the rest of its columns are NULL. The commit applies it to the production row in place, so the deleted row keeps its last content, hidden by `is_deleted`. A visit that re-renders the URL overwrites the tombstone with a full row. **This is the first DB-side write of the batch.** If the worker died before this, the job has no staged rows yet (step 6 will be empty).

To reconstruct the consumer set against the live DB, run the iteration manually:

```sql
-- Iteration 1: direct consumers of one seed URL.
SELECT i.url, i.file_alias, i.type
FROM boxel_index AS i
WHERE i.realm_url = '<realm-url>'
  AND i.deps @> '["<seed-url>"]'::jsonb;

-- Iteration N: feed each previous iteration's traversal alias (per the
-- invalidationTraversalAlias rule above) back into the same query.
-- Stop when the union of unique URLs stops growing.
```

For a quick approximation against a stuck job — a single SQL pass that covers most realms (no transitive recursion, but catches one hop):

```sql
-- All rows in boxel_index that depend on any URL in a seed set.
-- Use this to estimate the size of the fan-out one hop deep.
WITH seeds(url) AS (VALUES
  ('<seed-url-1>'),
  ('<seed-url-2>')
)
SELECT DISTINCT i.url, i.type, i.file_alias
FROM boxel_index AS i, seeds
WHERE i.realm_url = '<realm-url>'
  AND i.deps @> jsonb_build_array(seeds.url);
```

Two-hop fan-out: rerun with the first hop's `(url, file_alias, type)` plugged in via `invalidationTraversalAlias` (instance → use `url`; executable file → use `file_alias`; non-executable file → use `url`). In practice the runtime walk converges in 2-4 hops for typical realms; if you're still discovering new URLs after 5-6 hops, you've hit a tightly-cycled module graph and reconstruction by hand isn't going to be cheap.

### 6. Reading partial progress from `boxel_index_pending`

`boxel_index_pending` holds the rows index passes have staged but not committed, keyed by `(realm_url, staging_id, url, type)`. Every staging read and write a pass makes is scoped to its own `staging_id`, so a pass sees committed state plus its own rows and never another pass's:

- **`job:<job-id>.<reservation-id>`** for a pass that runs as a queue job: one staging per attempt. Two attempts that overlap (a lease that lapsed while its worker was stalled, so the job was claimed again) never read or clear each other's rows. A retry resumes by **copying** its job's earlier attempts' resumable rows (the newest live, unerrored row per URL and type) into its own staging at setup; the earlier attempt's rows stay where they were.
- **`adhoc:<pass id>`** for a batch that runs outside a job (the worker-manager's error-marking batch, in-browser SQLite passes, tests). Nothing else shares it.

The indexer writes there continuously (`Batch.bufferEntry` / `updateEntry`). `Batch.done()` copies the pass's rows into `boxel_index`, restamped with the generation it commits under, and then deletes them (`pendingCleanupMs` on the job result). So a row here is always uncommitted work: a live pass's progress, what a failed attempt left for its job's retry, or an earlier attempt's rows a retry copied from. `prerendered_html_pending` is the render channel's twin — the `prerender_html` job's staged HTML rows (and the fused path's), under the same staging-id scheme.

The next commit to a realm clears what no pass can commit any more (`janitorRowsCleared` / `janitorStagingsCleared` on its job result):

- every staging of a job that has resolved or rejected — an attempt of it still running can't commit either, see below;
- an `adhoc:` staging with no write for 24 hours, a batch that died before its commit.

Rows whose job has no `jobs` row are never removed that way — see [step 9](#9-what-this-mode-cant-tell-you).

**An attempt that has lost its job cannot commit.** The queue can let a handler run on after it lost the job: a deadline that expires marks the job rejected without cancelling it, and a lease that lapses lets another worker claim the job. The first statement of every commit checks that the attempt still holds its job — the job `unfulfilled`, its reservation open, and a lapsed lease not taken by a live one, the same test `attemptJobFinalize` applies to a verdict — and otherwise throws `[job: <id>.<rid>] no longer holds its job (…), so its index pass of <realm> does not commit`. That line in a worker log is a zombie handler being stopped, not a failure of the job; its staged rows are cleared once the job ends.

What is staged in a realm right now, one row per pass:

```sql
SELECT p.staging_id,
       p.job_id,
       j.status                                        AS job_status,
       count(*)                                        AS rows_staged,
       count(*) FILTER (WHERE p.is_deleted)             AS tombstones,
       max((p.diagnostics->>'writeSeq')::int)           AS rows_deep,
       to_timestamp(max((p.diagnostics->>'indexedAt')::bigint) / 1000)
                                                        AS last_write
FROM boxel_index_pending p
LEFT JOIN jobs j ON j.id = p.job_id
WHERE p.realm_url = '<realm-url>'
GROUP BY 1, 2, 3
ORDER BY last_write DESC;
```

A `job_status` of `unfulfilled` is a pass in flight or awaiting its retry. `resolved` / `rejected` means the job ended without its rows being cleared — its commit's cleanup failed, or it died and was not retried — and the next commit to the realm will clear them.

Partial progress for one stuck job:

```sql
-- Rows the in-progress job has already staged, ordered by writeSeq so the
-- bottom row is the file that was being worked on when things froze.
--
-- Order by writeSeq, NOT indexedAt: rows drain through a write-behind
-- buffer that stamps a whole flush with one identical millisecond, so
-- indexedAt cannot separate them and an indexedAt sort silently returns
-- an arbitrary order within each flush.
--
-- The diagnostic projection mirrors Mode B's fan-out query — use
-- diagnostics->>'renderStage' / 'currentlyEvaluatingModule' /
-- 'recentModuleEvaluations[0].url' to identify the specific module the
-- worker stalled on.
SELECT
  (diagnostics->>'writeSeq')::int               AS seq,
  url,
  type,
  has_error,
  is_deleted,
  generation,
  to_timestamp((diagnostics->>'indexedAt')::bigint / 1000)
                                                       AS indexed_at,
  diagnostics->>'invalidationId'                AS invalidation_id,
  diagnostics->>'passId'                        AS pass_id,
  diagnostics->>'renderStage'                   AS render_stage,
  diagnostics->>'currentlyEvaluatingModule'     AS evaluating_module,
  diagnostics->'recentModuleEvaluations'->0->>'url'
                                                       AS slowest_module,
  jsonb_array_length(
    COALESCE(diagnostics->'inFlightModuleImports', '[]'::jsonb)
  )                                                    AS modules_in_flight,
  jsonb_array_length(
    COALESCE(diagnostics->'queryLoadsInFlight', '[]'::jsonb)
  )                                                    AS queries_in_flight
FROM boxel_index_pending
WHERE realm_url = '<realm-url>'
  AND job_id = <job-id>
  AND diagnostics->>'writeSeq' IS NOT NULL
ORDER BY pass_id, seq ASC;
```

`rows_deep` / the bottom `seq` is how far into its write order the pass got. A URL contributes two rows, so it is roughly twice the number of files visited; for the planned total and a files-completed count, read the job's `job_progress` row (`total_files` / `files_completed` — an UNLOGGED table the manager's `IndexingEventSink` upserts from the worker's progress events, debounced, so it can lag the last write by a tick).

**A retried job's rows span its attempts.** Each attempt is its own pass, with its own staging, `passId` and `invalidationId`, each numbered from 0, and a retry's copy of an earlier attempt's row keeps that row's diagnostics — so a retry's staging holds rows naming two passes, and the earlier attempt's staging still holds its originals. Group by `pass_id` (the query above sorts by it) and order each attempt's rows separately — sequences are only comparable within one pass, and `indexedAt` is what puts the attempts in order relative to each other. The resumed rows keep naming the earlier attempt after the retry commits them, so a committed row whose `diagnostics.passId` has no `realm_index_commits` row is one a retry promoted; the ledger row with the same `job_id` is the commit that did.

The bottom row of an attempt (max `writeSeq`) is **the most recently completed file**; the file the worker stalled on is most likely the _next_ one in the planned visit order. That order is: `index-runner.ts::sortInvalidations` (realm config first, then non-`.json` files before the `.json` ones that depend on them, otherwise lexical by href), then `prioritizeWrittenURLs` hoists the URLs the triggering write named ahead of the dependents the fan-out found, then `orderInvalidationsByDependencies` topologically orders the result — treating the position it was handed as a priority, so a dependency edge wins and everything else keeps the order above. Combine three signals to pin it down:

1. The bottom row's `url` (max `writeSeq`) is the last-completed file.
2. The worker log's last `begin fused visit of file <url>` line for the job (visit-file.ts, `index-runner` logger, debug level) names the file the visit _started_ on. If there's no matching `completed fused visit of file <url>` line, that's where the worker froze.
3. The bottom row's `currentlyEvaluatingModule` / `recentModuleEvaluations[0].url` / `inFlightModuleImports[]` say _which_ module inside that visit was the stall point — same field semantics as Mode A.

To read which rows would have been visited next (rows already invalidated but not yet written with content — the tombstones `Batch.invalidate` staged):

```sql
-- Tombstones the job staged but hasn't yet rewritten with content. A
-- tombstone is staged by `invalidate()` before the pass visits anything,
-- so it carries that pass's invalidationId, passId and indexedAt but no
-- writeSeq — it took no position in the write order, and a visited URL's
-- row overwrites it. So a NULL writeSeq is exactly what identifies an
-- un-visited URL here. Sort lexically: it is only an approximation of the
-- planned order (see the three ordering steps above), but the URLs the
-- write named are the ones already gone from this list, so what remains
-- is dep closure.
SELECT url, type, file_alias, is_deleted
FROM boxel_index_pending
WHERE realm_url = '<realm-url>'
  AND staging_id = 'job:<job-id>.<reservation-id>'
  AND is_deleted = TRUE
  AND diagnostics->>'writeSeq' IS NULL
ORDER BY url ASC;
```

If the job has **zero rows** staged, either the worker died before any DB write — see [step 9](#9-what-this-mode-cant-tell-you) — or the job's pass already committed and cleared them: check `realm_index_commits` for a row with the job's `job_id` before concluding it stalled.

### 7. Cross-referencing with worker logs

The worker logs to `ecs-boxel-worker-<env>` (see the `aws-access` skill's CloudWatch table). The relevant logger names:

| Logger                | Defined at                                                                                  | Lines you care about                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worker`              | `packages/runtime-common/worker.ts:80`, `packages/realm-server/worker.ts:22`                | `starting from-scratch indexing for job: <args>` and `starting incremental indexing for job: <args>` (debug). Includes the full job args — use this to recover the seed for incrementals.                                                                                                                                                                                                                                  |
| `realm-index-updater` | `packages/runtime-common/realm-index-updater.ts:29`                                         | `Realm <url> is starting indexing` (info), `Realm <url> has completed indexing in <s>s: <stats>` (info). Always on at `*=info`; coarse but covers job lifecycle.                                                                                                                                                                                                                                                           |
| `index-runner`        | `packages/runtime-common/index-runner.ts:48`                                                | `starting from scratch indexing` / `starting from incremental indexing for <urls>` (debug), `discovering invalidations in dir <url>` (debug), `begin fused visit of file <url>` / `completed fused visit of file <url>` per file (debug, both in `visit-file.ts`), `completed from scratch indexing in <ms>ms` / `completed incremental indexing for <urls> in <ms>ms` (debug). **This is the per-file progress channel.** |
| `index-perf`          | `packages/runtime-common/index-runner.ts:50`, `packages/runtime-common/index-writer.ts:173` | Per-stage perf timings (debug): `time to get file system mtimes <ms>`, `time to invalidate <url> <ms>`, `completed getting index mtimes in <ms>`, `completed invalidations in <ms>`, `completed index visit in <ms>`, `completed index finalization in <ms>`, `inserted invalidated rows for <urls> in <ms>`, `time to determine items that reference <path> <ms>`. Useful to confirm _which_ phase a stuck job is in.     |

`LOG_LEVELS` is read once at process start in `packages/realm-server/setup-logger.ts:4`:

```ts
(globalThis as any)._logDefinitions = makeLogDefinitions(
  process.env.LOG_LEVELS || '*=info',
);
```

Default is `*=info`, which means **none of the per-file or per-phase indexing lines appear** in CloudWatch. To get bisection-grade detail for a worker investigation, set:

```
LOG_LEVELS=*=info,index-runner=debug,index-perf=debug,worker=debug
```

In the deployed environments this is an environment variable on the worker ECS task definition; the task reads it from the same place `setup-logger.ts` reads any other env var. The operator paths to update it:

- **Staging / production**: `LOG_LEVELS` is held in AWS SSM Parameter Store at `/<env>/boxel/LOG_LEVELS` (e.g. `/staging/boxel/LOG_LEVELS`, `/production/boxel/LOG_LEVELS`). The worker ECS task definition references it via `valueFrom`, so the value is injected as the container's `LOG_LEVELS` env var at task start. To adjust levels:
  1. Update the SSM parameter value (AWS Console → Systems Manager → Parameter Store, or `aws ssm put-parameter --name /<env>/boxel/LOG_LEVELS --value '<new-levels>' --overwrite` if you have write access — Claude does not).
  2. Force a new deployment of `boxel-worker-<env>` from the ECS console (Services → boxel-worker-<env> → Update → "Force new deployment"). The new task picks up the updated SSM value at boot.
  3. The realm-server task reads `LOG_LEVELS` for _its own_ logging; in deployed envs the worker is a separate task and only its `LOG_LEVELS` matters for indexing-job logs. If you also want indexing logs that the realm-server emits during invalidation discovery (e.g. for jobs the realm-server queues directly), redeploy `boxel-realm-server-<env>` too.

  Levels apply to subsequently-launched worker processes; a job already in flight keeps the levels it was launched with. So for triage of a _future_ job, update SSM and redeploy first, then trigger the reindex.

- **Locally**: prepend the env var, e.g. `LOG_LEVELS='*=info,index-runner=debug,index-perf=debug' pnpm start-all` — same as the `prerenderer-reproduce=debug` pattern in the [Reproducing a render interactively](#reproducing-a-render-interactively) section.

Sample CloudWatch greps, using `cw` from the `aws-access` skill (substitute `claude-staging` / `claude-prod` and the matching log group):

```sh
# All log lines for a specific job (job id + reservation id make the
# group key). Run AFTER you have job_id from the jobs query in step 1.
cw --profile claude-staging --region us-east-1 tail -b 2h \
  -g '[job: 4271.' \
  ecs-boxel-worker-staging

# Lifecycle lines only (always-on at info).
cw --profile claude-staging --region us-east-1 tail -b 2h \
  -g 'Realm http://realms.example.com/<realm>/' \
  ecs-boxel-worker-staging

# Per-file progress (only useful if index-runner=debug is on).
cw --profile claude-staging --region us-east-1 tail -b 2h \
  -g 'fused visit of file' \
  ecs-boxel-worker-staging

# Phase boundaries (only useful if index-perf=debug is on).
cw --profile claude-staging --region us-east-1 tail -b 2h \
  -g 'completed invalidations\|completed index visit\|completed index finalization' \
  ecs-boxel-worker-staging
```

### 8. Putting it together — confidence levels

A short rubric for the most common shapes:

- **High confidence the stall is at file X**: the bottom row the job staged in `boxel_index_pending` (max `writeSeq` for the attempt's `passId` — not max `indexedAt`, which a single buffered upsert gives a whole flush of rows identically) is X **AND** the worker's last `begin fused visit of file X` line has no matching `completed fused visit of file X` line **AND** the bottom row's `recentModuleEvaluations[0].url` (or `currentlyEvaluatingModule` / `inFlightModuleImports[0]`) is a module under X. Treat the row's `diagnostics` as a Mode A capture and walk the [Classify in one pass](#classify-in-one-pass) table.
- **Medium confidence**: only two of the three signals agree. Most often the worker log is the dropout — debug-level logging wasn't on. Promote `index-runner` to debug and trigger a follow-up reindex to validate.
- **Low confidence — the runner stalled before any per-file work**: `boxel_index_pending` has no rows for the job (no row stamped with the attempt's `passId`, no `is_deleted = TRUE` tombstones), and `realm_index_commits` has no row for the job either. The worker is still in **invalidation discovery** — either the mtime walk (no `discovering invalidations in dir` line yet) or the consumer fan-out (the `discovering` line is there but no per-file visit-start lines). Look at the worker's `index-perf` `time to get file system mtimes` / `time to invalidate` lines — if those are missing too, you're stuck in the realm-server fetch (`reader.mtimes()` → `_mtimes` HTTP call) or in `Batch.invalidate`'s own jsonb-containment SQL (`itemsThatReference`). Then go look at what _should_ have been in the seed but wasn't — cross-check the EFS file listing against the realm's `boxel_index.last_modified` per step 3.
- **Confirm a "rejected" job actually failed cleanly**: `jobs.status = 'rejected'` should pair with the matching reservation's `completed_at IS NOT NULL`. If `completed_at IS NULL`, the worker bailed before its finalize transaction (see `attemptJobFinalize` in `packages/postgres/job-finalize.ts`); the reservation's `locked_until` will eventually expire and another worker can claim it.

  The actual error is in **`jobs.result`** (jsonb). When the worker's `await job.run(...)` throws, `pg-queue.ts` does `result = flattenErrorForJsonb(err); newStatus = 'rejected';` and the finalize UPDATE writes both into the row. Read it directly:

  ```sql
  SELECT id, job_type, status, finished_at,
         args->>'realmURL' AS realm_url,
         result->>'message' AS error_message,
         result->>'name'    AS error_class,
         result->'stack'    AS stack_trace
  FROM jobs
  WHERE id = <job_id>;
  ```

  `result` is the same shape `flattenErrorForJsonb` produces: `{ message, name, stack, ... }`. For triage, `error_message` + `error_class` is usually enough; `stack_trace` is there when you need to find the throw site. Sentry has the same payload (and more breadcrumbs) but you don't need to leave the DB to get the rejection reason.

### 9. What this mode can't tell you

- If the worker died _before_ any DB write — crashed during `discoverInvalidations`, OOM-killed during the mtime walk, or threw inside `Batch.invalidate`'s own SQL — `boxel_index_pending` will have no rows for the job. The `Batch` object mints its `invalidationId` and `passId` in its constructor, but they only land on disk when the first `updateEntry` or `tombstoneEntries` call runs. Until then the only diagnostic signals are the worker log and the EFS state. Mode C cannot reconstruct _which_ file the worker was processing in that case — you need either `index-runner=debug` log output or a Sentry trace.
- The `diagnostics` for partial-progress rows is the **per-render** capture for that row's prerender call. It won't tell you why the _next_ render froze. If the bottom-row's diagnostic is clean (low `renderElapsedMs`, no in-flight loads), the stall is between renders — usually `Batch.invalidate` recursion against a tightly-cycled module graph, or DB contention on the `boxel_index_pending` upsert. The `index-perf` `time to determine items that reference …` lines are the only fingerprints of that loop.
- A `boxel_index` row's `diagnostics` reflects the **last successful** indexing pass, not the in-flight one. Don't confuse a stale `boxel_index` `indexedAt` with the stuck job — always cross-reference against the row the job staged in `boxel_index_pending` (same `(url, type)` and `job_id`) before drawing conclusions.
- Rows staged by a job whose `jobs` row is gone are never removed by the janitor: nothing says that job has stopped. `adhoc:` rows are removed only once they have gone 24 hours without a write, so a batch outside a job that died mid-pass leaves its rows for that long. Neither is read by any other pass, so they cost only space; delete them by `staging_id` if they accumulate.

## Mode D — a module render was slow or hung

Module renders (`prerenderModule`, used by `getDefinition` to convert filter JSON into SQL on `_federated-search`, plus everywhere else a card definition is needed without a card render) go through the same prerender pipeline as card renders, but they land in the `modules` table — not `boxel_index`. The `diagnostics` JSONB column on `modules` carries the same `RenderTimeoutDiagnostics`-with-`requestId` shape, so the field-by-field reading and the [Classify in one pass](#classify-in-one-pass) table apply unchanged. Only the lookup queries differ.

**When to use this mode:** a card render hung waiting on `getDefinition` (Mode A captured `cardDocLoadsInFlight = 0`, `queryLoadsInFlight = 0`, but the realm-server's reply to `_federated-search` itself was slow — and if the stall was on a query-field search rather than a definition lookup, i.e. `queryLoadsInFlight > 0`, use [Mode G](#mode-g--an-in-render-_search-was-slow-server-side-search-timing) instead); an investigation needs to attribute time across both card renders and the module renders they triggered; or you want to find the slowest module renders fleet-wide. Same payload shape, queryable via SQL.

**Step 1 — slowest module renders in a realm.**

```sql
SELECT m.url,
       (m.diagnostics->>'renderElapsedMs')::int AS render_ms,
       m.diagnostics->>'renderStage'            AS stage,
       m.diagnostics->>'requestId'              AS request_id,
       to_timestamp(m.created_at::bigint / 1000)       AS created_at,
       m.error_doc IS NOT NULL                         AS has_error
FROM modules m
WHERE m.resolved_realm_url = '<realm-url>'
  AND m.diagnostics IS NOT NULL
ORDER BY render_ms DESC NULLS LAST
LIMIT 20;
```

**Step 2 — find module renders correlated with a known time window.** Useful when a card render timed out at wall-clock T and you want to know whether a slow module render was happening at the same moment.

```sql
SELECT m.url,
       (m.diagnostics->>'renderElapsedMs')::int AS render_ms,
       m.diagnostics->>'requestId'              AS request_id,
       to_timestamp(m.created_at::bigint / 1000)       AS created_at
FROM modules m
WHERE m.resolved_realm_url = '<realm-url>'
  AND (m.diagnostics->>'renderElapsedMs')::int > 5000
  AND m.created_at BETWEEN <window_start_ms> AND <window_end_ms>
ORDER BY render_ms DESC;
```

`window_start_ms` and `window_end_ms` are epoch milliseconds bracketing the suspect period (e.g. the 90s before and including the hung card render's `indexedAt`).

**Step 3 — join card hang to its triggering module render via `requestId`.** When the realm-server's `getDefinition` round-trip is in scope of a single card render, the `requestId` propagates from card → manager → module-extract round-trip, so both rows carry the same value.

```sql
-- Full diagnostic picture for one requestId — card + module(s) that
-- the same investigation should walk together.
SELECT 'card'   AS kind, url, jsonb_pretty(diagnostics) AS diagnostics
FROM boxel_index
WHERE diagnostics->>'requestId' = '<request-id>'
UNION ALL
SELECT 'module' AS kind, url, jsonb_pretty(diagnostics) AS diagnostics
FROM modules
WHERE diagnostics->>'requestId' = '<request-id>';
```

(In practice the card-side `requestId` is the original outer call. Internal sub-prerenders fired by `CachingDefinitionLookup` typically mint their own `requestId` per `_prerender-module` call, so the time-window join in step 2 is usually the one that catches them. The `requestId` join here works for the rarer in-line case.)

**Step 4 — classify the module render with the same rubric.** Once you have a slow module's `diagnostics`, walk it through the [Classify in one pass](#classify-in-one-pass) table the same way you would a card render. The interpretation is identical: `waiting-stability + queryLoadsInFlight=N` is a data stall on a `_search` (rare for module renders but possible for query-field driven module-extract paths), `model:start + inFlightModuleImports>0` is the loader stall, etc. The only field that's not present on module rows is `invalidationId` (modules don't go through `Batch.invalidate`), so any Mode B-style cross-row grouping has to use `requestId` or `created_at` windows instead.

### What Mode D can't tell you

- **No partial-progress equivalent.** `modules` has no staging-table sibling; the row only lands on `persistModuleCacheEntry` after the prerender returns. If a `prerenderModule` call hangs forever and the worker is killed, no row is written and Mode D has nothing to query. Cross-reference against the prerender server logs for `requestId=…` directly, same as a hung card render before the host's withTimeout fires.
- **No invalidationId, so no Mode B fan-out.** Module renders are independent units; they don't belong to a "batch" that you can group by. If you need to attribute a slow `getDefinition` storm across many concurrent searches, you're stuck doing it via `created_at` time windows + the `#inFlight` dedupe behavior in `CachingDefinitionLookup` — i.e. one slow row may have been the bottleneck for many in-flight callers, but the `modules` table doesn't record those waiters.

## Mode E — enumerate cards with broken links

Unlike Modes A–D, this isn't a perf investigation: it's a realm-health / content-integrity query. A card whose `linksTo` / `linksToMany` target is unreachable (deleted, 404, upstream 5xx, network failure) **still indexes as a clean `type='instance'`** — the broken slot renders the placeholder template and the broken reference is preserved on the wire as `relationships.<field>.links.self`, identical to a not-yet-loaded link. So `has_error` is `false` and `error_doc` is `null`; nothing in the row's _status_ tells you the link is broken.

What records it is `diagnostics.brokenLinks` — an array the host's `render.meta` route builds by running `getBrokenLinks(instance)` on the settled instance and attaching the findings to the diagnostics block. Each finding is the minimal queryable summary:

```jsonc
"brokenLinks": [
  { "fieldName": "author", "reference": "https://realm.example/people/ringo", "kind": "not-found" },
  { "fieldName": "pets",   "reference": "https://realm.example/pets/missing", "kind": "error" }
]
```

- `fieldName` — the declared `linksTo` / `linksToMany` field holding the broken reference. A `linksToMany` field with one broken element produces one finding for that element; present siblings produce none.
- `reference` — the broken target reference, as captured from relationship state.
- `kind` — `'not-found'` for an HTTP 404 (the canonical "target was deleted" case), `'error'` for any other upstream failure (5xx, network, fetch error).
- `errorDoc` is **not** persisted here (it's large) — read it at runtime via `getRelationship(card, fieldName)` or see it inline in the rendered placeholder. The broken target is also carried in the row's `deps`, so if the target later reappears the card is invalidated and re-rendered, clearing the finding.

```sql
-- List every card in a realm with at least one broken link, one row per
-- broken slot. `jsonb_array_elements` fans the array out so you get the
-- field + reference + kind per finding.
SELECT
  i.url,
  bl->>'fieldName' AS field_name,
  bl->>'reference' AS broken_reference,
  bl->>'kind'      AS kind
FROM boxel_index i
CROSS JOIN LATERAL jsonb_array_elements(i.diagnostics->'brokenLinks') AS bl
WHERE i.realm_url = 'https://localhost:4201/user/your-realm/'
  AND i.type = 'instance'
  AND jsonb_typeof(i.diagnostics->'brokenLinks') = 'array'
ORDER BY i.url, field_name;

-- Just the count of affected cards (cheap realm-health gauge).
SELECT count(*) AS cards_with_broken_links
FROM boxel_index
WHERE realm_url = 'https://localhost:4201/user/your-realm/'
  AND type = 'instance'
  AND jsonb_typeof(diagnostics->'brokenLinks') = 'array';

-- Find every card pointing at one specific broken target (e.g. to gauge
-- the blast radius before deleting / after un-deleting a card).
SELECT i.url, bl->>'fieldName' AS field_name, bl->>'kind' AS kind
FROM boxel_index i
CROSS JOIN LATERAL jsonb_array_elements(i.diagnostics->'brokenLinks') AS bl
WHERE bl->>'reference' = 'https://realm.example/people/ringo';
```

Caveats:

- **Older rows predate the scan.** A row last indexed before this capability shipped has no `brokenLinks` key even if its links are broken — it'll only appear after the next reindex. Don't read "absent" as "no broken links" for stale rows; check `indexedAt` if in doubt.
- **`boxel_index_pending` carries it too**, so you can watch broken-link findings accrue mid-reindex the same way as the timing fields (see [Reading partial progress](#6-reading-partial-progress-from-boxel_index_pending)).
- This is the cheap enumeration path the rendered-HTML / `getRelationship` runtime surfaces were too expensive for — querying the column avoids parsing HTML or re-running `getBrokenLinks` per read.

## Mode F — module pre-warm and definition-cache hit/miss

Use this when you're asking _"is the module pre-warm actually populating the definition cache, and are the indexer / prerender reads hitting it — or silently re-computing?"_ This is about **cache effectiveness**, not render timing.

### What pre-warm is

A from-scratch (and incremental) index runs a **pre-warm phase** before the visit phase: `IndexRunner.preWarmModulesTable` walks the realm's modules and calls `definitionLookup.populateDefinitionCacheEntry(...)`, which prerenders each module's definitions and persists them to the `modules` table. The intent is that the subsequent **visit phase** (indexing instances) and **on-demand reads** (the realm-server serving `getDefinition` to prerender tabs) then find those rows already cached instead of re-prerendering them.

The original failure this guards against: a worker pre-warm that ran with a self-resolved _null_ cache context wrote nothing (or wrote under a key nobody reads), so pre-warm was a silent no-op. The diagnostic below tells you definitively whether that's happening.

### The cache key

The `modules` table row is keyed on **`(resolved_realm_url, cache_scope, auth_user_id)`**. The two derivations that MUST agree:

- **Write** (`persistDefinitionCacheEntry`): stores `auth_user_id = cacheScope === 'public' ? '' : userId`.
- **Read** (`buildLookupContext`): looks up with `cacheUserId = isPublic ? '' : prerenderUserId`.

So the key differs by realm visibility:

- **Public realm** → `cache_scope='public'`, `auth_user_id=''` (empty). The realm owner / render identity is **not** part of the key.
- **Private realm** → `cache_scope='realm-auth'`, `auth_user_id=@<owner>:<matrix-domain>`.

If write and read ever derive `auth_user_id` differently for the same module, pre-warm writes a row no reader probes → permanent miss. The hit/miss log is how you catch that.

### Enabling the hit/miss log channel

Category: **`definition-cache-key=debug`** (and `definition-lookup=debug` for the pre-warm warnings/skips). Locally:

```sh
LOG_LEVELS='*=info,definition-cache-key=debug' mise run dev-all
```

Deployed: set `LOG_LEVELS` in the worker's SSM param and redeploy (same mechanics as [Mode C step 7](#7-cross-referencing-with-worker-logs)). It applies to subsequently-launched workers.

Three events are emitted (all via the framework `logger`, so the lines carry **no `[category]` prefix** — grep the message text, not the word `definition-cache-key`):

| Line                                                      | Where                              | Meaning                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WRITE module=<u> scope=<s> user=<id\|(empty)> realm=<r>` | `persistDefinitionCacheEntry`      | A definition was persisted. The `user=` shown is the **normalized stored key** (public → `(empty)`), not the render identity.                                                                                                                                                       |
| `HIT module=<u> scope=<s> user=<…> realm=<r> alias=<a>`   | `readFromDatabaseCache`            | A DB read found the row. Always a real hit (logged at the read choke point, covers worker + realm-server).                                                                                                                                                                          |
| `MISS source=pre-warm\|on-demand module=<u> …`            | `loadDefinitionCacheEntryUncached` | A lookup **exhausted the cache** (primary URL + every alias/extension candidate) and committed to a prerender. Logged **once per logical lookup** — not per alias probe. `source=pre-warm` is the pre-warm phase's own cold probe; `source=on-demand` is a visit-phase / live read. |

> Two logging facts that will mislead you if you don't know them:
>
> 1. **Category overrides only take effect because `setup-logger.ts` calls `reapplyLogLevels()`** after installing `_logDefinitions`. Module-scope `logger()` calls (like this one) are evaluated during the barrel import _before_ `_logDefinitions` exists, so without the re-apply they stay stuck at loglevel's default and `definition-cache-key=debug` silently no-ops. If you add a new module-scope category and it won't emit, this is why.
> 2. A bare `readFromDatabaseCache` returning no rows is **not** a real miss — it's one probe (the reader tries `foo`, `foo.ts`, `foo.js`, `foo.gts`, `foo.gjs`). Counting those as misses inflates the number ~5×. The `MISS source=…` line is the de-duplicated, real signal; trust it over raw DB-read counts.

### The healthy shape

For a cold from-scratch of a single realm, healthy looks like:

- `MISS source=pre-warm` ≈ one per module being warmed. **These are expected** — they _are_ the warming (probe cold → prerender → `WRITE`).
- `MISS source=on-demand` = **0**.
- Realm-server on-demand reads = all HIT, **0 miss**, after the pre-warm phase.

i.e. **misses occur only during the pre-warm phase.** Anything else is a bug.

### The unhealthy shape (what you're hunting)

- **`MISS source=on-demand` > 0 for canonical modules** (the `.gts`/`.ts` form, not an alias probe), or persistent realm-server misses for a module pre-warm already `WRITE`-d → the write key ≠ the read key. Compare the `user=`/`scope=` on the `WRITE` line vs the `MISS`/read line for the same module. The usual culprit is a divergence between `persistDefinitionCacheEntry`'s `auth_user_id` normalization and `buildLookupContext`'s `cacheUserId` (e.g. one resolving the owner where the other uses empty). Public realms are the sensitive case — both paths must collapse the user to `''`.
- **No `WRITE` lines at all during pre-warm** → pre-warm is skipping (context-resolve failure → `definition-lookup` warn line, empty user, browser-test env, or empty candidate set). Check `definition-lookup=debug`.

### Verification protocol (isolated, repeatable)

```sh
# 1. Pick a CLEAN realm (0 error rows). Confirm public vs private from the cache:
#    public realms have cache_scope='public' rows.
SELECT regexp_replace(resolved_realm_url,'^https?://[^/]+/','') realm, cache_scope, count(*)
FROM modules GROUP BY 1,2 ORDER BY 1,2;

# 2. Force a cold pre-warm: delete the realm's module rows.
DELETE FROM modules WHERE resolved_realm_url LIKE '%/<realm-path>/';

# 3. Mark the log offset, trigger a single-realm reindex (see "Triggering a reindex"):
OFF=$(wc -l < /tmp/stack.log)
curl -sk -X POST "https://localhost:4201/_grafana-reindex?realm=<realm-path>" \
  -H "Authorization: Bearer $GRAFANA_SECRET"

# 4. After it settles, split HIT/MISS by process and source:
tail -n +$((OFF+1)) /tmp/stack.log | grep -a '<realm-path>' \
  | grep -aoE 'HIT |MISS source=pre-warm|MISS source=on-demand|WRITE ' | sort | uniq -c
# and the realm-server's on-demand misses specifically:
tail -n +$((OFF+1)) /tmp/stack.log | grep -a 'services:realm-server' | grep -a '<realm-path>' \
  | grep -acE 'MISS source=on-demand'   # expect 0
```

Run it once on a **private** realm and once on a **public** realm — the public case is where a key-derivation divergence hides. Reference numbers from a healthy run (a private 234-file realm): worker `MISS source=pre-warm`=159, `MISS source=on-demand`=0, realm-server on-demand misses=0; pre-warm phase ~8.5s for 86 modules (~99 ms/module), serial.

### Pre-warm concurrency

Pre-warm is **serial by default** (`INDEXER_PREWARM_CONCURRENCY=1`). It's opt-in tunable — a bounded worker pool over `populateDefinitionCacheEntry`. On a cold / shared prerender pool, raising it can be _slower_ (tab materialization cost vs warm-tab reuse), so measure the pre-warm-phase wall-clock (the `modules.created_at` min→max window for the realm) before and after rather than assuming parallel wins. Align the ceiling with the prerender affinity tab budget (`PRERENDER_AFFINITY_TAB_MAX`); beyond that you just queue inside the prerender server.

### What Mode F can't tell you

Pre-warm only populates module **definitions**. A realm whose card-authored modules fail to _evaluate_ (e.g. a circular-dependency TDZ in a bundled module — `Cannot access 'X' before initialization`) will still fail the **visit phase** instance renders regardless of a clean pre-warm; those show up as `boxel_index` error rows, not cache misses. Mode F confirms the cache is keyed and populated correctly; it says nothing about whether the modules themselves render.

## Mode G — an in-render `_search` was slow (server-side search timing)

**When to use this mode.** Mode A classified a timed-out (or slow-but-succeeded) card render as a **data stall on a `_search`**: `renderStage=waiting-stability`, `cardDocLoadsInFlight=0`, and a `queryLoadsInFlight` entry whose `ageMs` is most of the render's wall-clock. The card is blocked waiting for the realm-server to answer a query-backed `linksTo` / `linksToMany` search (e.g. a `policies` getter). The `boxel_index.diagnostics` blob is the **client's** view — it tells you the host waited N ms on query Q, but nothing about where the realm-server spent that time. The decisive tell: if `pg_stat_activity` shows no SQL running longer than ~1s while the host waited tens of seconds, the wait is realm-server _delivery_, not query execution — and that's invisible without this mode. Mode G is the server-side complement that localizes it. (Also the right mode for "a slow `_federated-search` whose SQL is fast" in general, even outside a timeout.)

**The correlation id.** The prerendered host stamps `x-boxel-logging-correlation-id` on each `_federated-search` fetch it issues — prerender-gated, so live SPA / external traffic never stamps it and never emits these lines. The realm-server reads it back out and keys two lines on `corr=<id>`:

- `realm:search-timing` — the request→response stage breakdown.
- `realm:requests` `-->` — the total round-trip `dur=` (includes body read + send, i.e. the outer bound).

It is **not** persisted in `boxel_index.diagnostics` (that's the client side). So bridge a stuck card to its server lines by **job + time window + the query** in `queryLoadsInFlight[].query`, then use `corr=` to tie the server's own lines together once you've found the request.

**The lines.**

```
corr=<id> job=<jobId> handler=Nms parse=… resolveRealms=… sql=… stringify=… coalescedWait=… | results=…    (realm:search-timing)
--> QUERY <accept> <url>: 200 [job: <jobId>] corr=<id> dur=Nms                                                                                            (realm:requests)
eventLoopLagMs(mean/p99/max)=…/…/… inFlightSearch=… searchRequests=… searchLoad=… realmSearchLoadMax=… heapMB=…                                                                                              (realm:health)
```

The `|`-section is the **sequential wall-clock timeline** (these sum to ≈ `handler`).

**Note — a prerender search skips `loadLinks`.** These lines emit only for prerender `_federated-search` (the correlation id is prerender-gated), and a prerender search skips the relationship-assembly pass: the host re-resolves every result from card+source and reads only `data[].id`, so the realm-server returns each result's pristine row (id + attributes + any static-link relationships) + page meta and does not run `populateQueryFields`. The line therefore carries **no `loadLinks` stage and no `busyMs(parallel-sum)` section** (no `populate` / `cacheRead` / `cacheWrite` / `cacheHit` / `cacheMiss`) — those are the per-result umbrella assembly + per-instance wire-format cache, which do not run on this path. The dominant cost on a prerender search is `sql` (or `stringify` for a fat result set, or queue-wait — see branch 4).

Wall-clock timeline stages:

- `parse` — request body → Query parse.
- `resolveRealms` — federated realm resolution / lazy-mount.
- `sql` — the `IndexQueryEngine.searchCards` query (the actual SQL). For a prerender search this is essentially the whole `handler`.
- `stringify` — `JSON.stringify` of the response wire-format (for a prerender search, the pristine result rows + page meta, with no query-field umbrellas or `included[]`).
- `coalescedWait` — this request coalesced onto an already-in-flight identical search (in-flight dedup) and waited for it; the real sql work is on the **leader's** line, not this one.
- `handler=` — handler entry → response assembled (≈ the sum of the wall-clock stages).

**Reading it — the decision tree.**

1. **`sql=` is the bulk of `handler`** → a genuinely slow query. Confirm with `pg_stat_activity` / `EXPLAIN`. Fast SQL but large `sql=` means lock / connection-pool wait inside the query call. (For a prerender search this is the typical shape — the post-SQL assembly doesn't run on that path, so `sql` carries most of the handler.)
2. **`stringify` dominates** → serializing a large federated response. Look at `results=` for a fat result set.
3. **`dur` (realm:requests) ≫ `handler` (realm:search-timing)** → the time is NOT inside the handler. It was spent **queued before the handler ran** (or sending). This is the saturation fingerprint: cross-reference `realm:health` near the same timestamp — if `eventLoopLagMs` spiked into the hundreds/thousands with `inFlightSearch` high, the single-threaded realm-server's event loop was starved, so the request sat unserviced even though, once it ran, the handler was fast. That is the CS-10820 saturation class seen from the server side.
4. **`coalescedWait` dominates** → this follower waited on another in-flight identical search. Find the leader (same job + query, overlapping time); its line carries the real breakdown.

**Getting the logs.** These emit from the **realm-server** process (`handle-search` → `searchRealms`). Reach them with the `tail-logs` skill (Loki, realm-server family) or, for staging/prod CloudWatch, the `aws-access` skill:

```sh
# CloudWatch (staging), via an aws-access session.
# All search-timing lines for the run (corr ids + stage breakdowns):
aws --profile claude-staging logs filter-log-events \
  --log-group-name ecs-boxel-realm-server-staging \
  --filter-pattern 'handler=' --start-time <epoch-ms> \
  --query 'events[*].message' --output text

# Event-loop saturation windows during the same run:
aws --profile claude-staging logs filter-log-events \
  --log-group-name ecs-boxel-realm-server-staging \
  --filter-pattern 'eventLoopLagMs' --start-time <epoch-ms> \
  --query 'events[*].message' --output text
```

The boxel logger does **not** print the namespace, so the on-disk line is the bare `corr=… handler=…` / `eventLoopLagMs=…` text — grep the _content_ (`corr=`, `handler=`, `eventLoopLagMs`, `dur=`), not a `realm:search-timing` prefix. `LOG_LEVELS` unset resolves to `*=info`, so these emit by default.

### What Mode G can't tell you

- It only fires for **prerender / indexer** traffic — the correlation id is prerender-gated. A slow `_search` from a live SPA or external API caller emits nothing, by design, to keep normal traffic silent.
- The correlation id isn't in `boxel_index.diagnostics`, so there's no SQL join from a stuck card row to its server line; bridge by job + time + query as above.
- `realm:health` is sampled and emitted only during saturation windows (lag over threshold OR a search in flight). A quiet period legitimately produces no line — silence means "not saturated," not "no data."

## Mode H — capturing full CPU profiles / traces / heap snapshots

When the summary signals (Mode A's `cpuTopFrames`, Mode D) name a hot or looping function but you need the full picture — the complete call tree, a JS-vs-GC-vs-layout breakdown, or a heap-growth story — capture the heavyweight artifacts. They're far too big for a log line, so they stream to a dedicated S3 bucket instead.

### Two tiers — pick by what you need

| Tier                                | What                                                                                                                                                            | Where it lands                              | Captures the hard wedge?                                                                                          |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1 (always on for targeted realms)   | Top-N self-time **summary**                                                                                                                                     | `prerenderer` log: `affinity CPU profile …` | No — `Profiler.stop` needs the renderer thread                                                                    |
| 2 — `.cpuprofile`                   | Full V8 CPU profile (whole call tree)                                                                                                                           | S3 `…/<ts>.cpuprofile`                      | No — same `Profiler.stop` limit                                                                                   |
| 2 — trace (`.trace.json`)           | CDP/Perfetto trace, **streamed** — separates JS / GC / compile / layout / paint                                                                                 | S3 `…/<ts>.trace.json`                      | **Yes** — buffered on browser threads, drained out-of-band; the one capture that survives a fully-pegged renderer |
| 2 — heap (`.heapprofile`)           | Cumulative allocation-sampling profile, flushed per render                                                                                                      | S3 `…/<ts>.heapprofile`                     | No — `getSamplingProfile` needs the renderer thread                                                               |
| 2 — heap snapshot (`.heapsnapshot`) | Full retention snapshot of the **prerender server's own Node heap** — not a render, not the browser. Answers what the process still holds after renders finish. | S3 `…/<ts>.heapsnapshot`                    | N/A — nothing to do with the renderer; it stops the Node process instead                                          |

The heap snapshot is the odd one out: every other row is per-render and gated on `PRERENDER_PROFILE_AFFINITY`, while this one is per-process, ignores affinity entirely, and fires by itself when the task's heap crosses a threshold. Reach for it when `heapUsedMB` on the _Node heap_ dashboard panel climbs across a task's life and does not come back down — memory the process kept, rather than memory a render used.

Rule of thumb: a render that **completes but is heavy** → `.cpuprofile` (+ heap for allocation growth). A render that **fully wedges** (no `cpuTopFrames`, `scriptBusy=<unknown>`) → the **trace**, which is the only thing that comes back. If the trace returns idle (no hot frame), the wedge isn't CPU-spinning — pivot to "what is it blocked on" (Mode A's `pendingFetches`).

### The knobs (SSM parameters)

All live at `/<env>/boxel/<NAME>` (Systems Manager → Parameter Store). The bucket itself (`PRERENDER_ARTIFACTS_BUCKET`) and the key prefix (`PRERENDER_ARTIFACTS_ENV`) are wired by Terraform — don't set them by hand.

| Parameter                             | Values                                                                             | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PRERENDER_PROFILE_AFFINITY`          | comma-separated affinity keys, e.g. `realm:https://realms.cardstack.com/team/foo/` | **Required to target.** Only renders whose affinity key exactly matches are profiled at all (Tier 1 + Tier 2). Empty / `off` → everything inert.                                                                                                                                                                                                                                                                                                                                                            |
| `PRERENDER_PROFILE_CPUPROFILE`        | `true` / `false`                                                                   | Persist the full `.cpuprofile` for targeted renders.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `PRERENDER_PROFILE_TRACE`             | `true` / `false`                                                                   | Capture the streaming trace for targeted renders.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PRERENDER_PROFILE_HEAP`              | `true` / `false`                                                                   | Capture the heap allocation-sampling profile for targeted renders.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `PRERENDER_PROFILE_MAX_SESSION_BYTES` | positive integer, or `0` for the default                                           | Soft per-process byte budget across all artifacts. `0`/unset → 5 GiB. Once spent, the task declines further uploads (in-flight ones finish, so blobs are never truncated).                                                                                                                                                                                                                                                                                                                                  |
| `PRERENDER_HEAP_SNAPSHOT`             | `true` / `false`                                                                   | Enables the Node heap snapshot: both the `POST /heap-snapshot` route and the automatic capture. **Not affinity-gated, and per-service** — every task in the service arms, and each one stops the world once, on its own, when its heap crosses the threshold below. Terraform seeds it `true` in staging and `false` in production.                                                                                                                                                                         |
| `PRERENDER_HEAP_SNAPSHOT_MB`          | positive integer, or `0` for the default                                           | Heap size at which a task captures itself, once per process. `0`/unset → 1536 MB. Lower it to demonstrate the capture quickly; raise it and the pause grows with the heap.                                                                                                                                                                                                                                                                                                                                  |
| `PRERENDER_V8_PROF`                   | `true` / `false`                                                                   | Arm V8's `--prof` kernel-`SIGPROF` CPU sampler at Chrome launch — **renderer-wide, NOT affinity-gated**. The capture that survives a hard CPU peg that starves the CDP captures above (kernel preemption needs no thread cooperation). On a render timeout the raw log is streamed to the artifacts bucket as a `v8log` (symbolized offline with `node --prof-process`); the timeout line reports the upload. See **Mode I**. Needs a prerender-server task **restart** (not just redeploy) to take effect. |

The mode flags are Terraform-seeded sentinels (default `false` / `0`); `PRERENDER_PROFILE_AFFINITY` is operator-managed and must already exist. The affinity key is `realm:` + the realm's canonical URL **with trailing slash** — the same value Mode A/B logs print as `affinity=…`.

> **The container reads these at task start.** ECS injects SSM values when a task launches, so a change only takes effect on a fresh task. After editing the parameters, force a new deployment of the prerender service so tasks restart with the new env:
>
> ```
> aws ecs update-service --cluster <env> --service boxel-prerender-server-<env> --force-new-deployment
> ```

### Running a capture session

1. **Target the realm.** Set `PRERENDER_PROFILE_AFFINITY` to its affinity key and turn on the mode flag(s) you need (start with `PRERENDER_PROFILE_TRACE` for a wedge, `PRERENDER_PROFILE_CPUPROFILE` for a heavy-but-completing render).
2. **Restart the service** (`--force-new-deployment` above) so the tasks pick up the values.
3. **Generate renders.** Trigger a reindex of the targeted realm (see _Triggering a reindex_ below) — the indexer's per-card visits are what produce artifacts. Confirm captures are happening in the `prerenderer` log: `artifact-sink uploaded <kind> key=… bytes=… sessionBytes=…/…`.
4. **Pull the artifacts** (below).
5. **Turn it off.** Set the mode flags back to `false` (and clear `PRERENDER_PROFILE_AFFINITY` if done), then force one more deployment. Leftover artifacts auto-expire after 14 days regardless.

#### Capturing a Node heap snapshot

Different procedure, because this one is not per-render and not affinity-gated.

1. **Turn it on.** `PRERENDER_HEAP_SNAPSHOT=true` (already `true` in staging). Optionally lower `PRERENDER_HEAP_SNAPSHOT_MB` — a fresh task passes a few hundred MB within minutes, where the 1536 default takes closer to a quarter of an hour under load.
2. **Restart the service** so tasks pick the values up.
3. **Wait.** Each task captures itself once, on an idle tick after its heap crosses the threshold, and logs `heap snapshot starting …`, `heap snapshot written bytes=… writeMs=…`, `heap snapshot uploaded …`. Nothing else is needed — if it never fires, check `heapUsedMB` on the dashboard against the threshold.
4. **Pull it** from the artifacts bucket like any other artifact, and read it per _Reading each artifact_.

To choose the moment instead — a particular heap size, or a task that has already spent its one automatic capture — `POST /heap-snapshot` on the task. The service has no load balancer, so reach it by SSM port-forward; the log line carries everything the target needs (`ecs:<cluster>_<taskId>_<container_id>`, where `container_id` is both the runtime id and prefixed by the task id). The forward's `host` must be the task's private IP, not `localhost`: the SSM agent refuses to forward to loopback addresses, and the prerender server listens on all interfaces. Check the port is free first and tear the tunnel down with both kills, as the `aws-access` skill's "A squatted port is a wrong-environment bug" and "Tearing the tunnel down actually requires two kills" explain:

```
TASK_IP=$(aws --profile <profile> ecs describe-tasks --cluster <cluster> --tasks <taskId> \
  --query 'tasks[0].containers[?name==`boxel-prerender-server`] | [0].networkInterfaces[0].privateIpv4Address' \
  --output text)
if lsof -nP -iTCP:54221 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "port 54221 is already bound — pick another, and find out what is holding it"
else
  aws --profile <profile> ssm start-session \
    --target "ecs:<cluster>_<taskId>_<container_id>" \
    --document-name AWS-StartPortForwardingSessionToRemoteHost \
    --parameters "{\"portNumber\":[\"4221\"],\"localPortNumber\":[\"54221\"],\"host\":[\"$TASK_IP\"]}" &
  TUNNEL_PID=$!
  for _ in $(seq 30); do
    lsof -nP -iTCP:54221 -sTCP:LISTEN >/dev/null 2>&1 && break
    sleep 1
  done
  curl -sS -X POST localhost:54221/heap-snapshot
  kill $TUNNEL_PID
  pkill -f "session-manager-plugin.*localPortNumber.*54221" 2>/dev/null
  unset TUNNEL_PID
  lsof -nP -iTCP:54221 -sTCP:LISTEN && echo "TUNNEL LEAKED — kill the pid above"
fi
```

**What it costs.** The write stops the event loop: measured at 6.9–15.9 s for heaps of 1559–1588 MB on a staging task, producing 198–512 MB files. Cost follows object count rather than bytes, so a heap of the same size with many more, smaller objects is far slower. Two consequences worth knowing before raising the threshold: a pause beyond the manager's **30 s heartbeat** gets the instance swept as stale until it re-registers, and one file can spend a large share of the 5 GiB `PRERENDER_PROFILE_MAX_SESSION_BYTES` budget shared with the profiler artifacts. Capture at 1–2 GB; the retention reads the same and every cost is smaller.

### Pulling the artifacts

The `boxel-claude-readonly` role has `s3:GetObject` + `s3:ListBucket` on `boxel-prerender-artifacts-*`, so use the `aws-access` skill's session (`mise run claude-aws`) and plain S3:

```
aws s3 ls --recursive s3://boxel-prerender-artifacts-<env>/<env>/<realm-segment>/
aws s3 cp s3://boxel-prerender-artifacts-<env>/<key> ./local-name
```

The key schema is `env/realm/jobId/card/step/<timestamp>-<seq>.<suffix>` — every segment sanitized (protocol/host stripped, unsafe characters collapsed to `-`). So one job's artifacts share a `…/<realm>/<jobId>/` prefix, and one render's three artifacts share everything up to the suffix. `jobId` is `no-job` for on-demand (non-indexer) renders.

### Reading each artifact

- **`.cpuprofile`** — Chrome DevTools (Performance panel → _Load profile…_) or [speedscope](https://www.speedscope.app/). Self-time flame graph of the whole render; the summary's top frames are just the peak of this.
- **`.trace.json`** — [Perfetto UI](https://ui.perfetto.dev/) or Chrome DevTools Performance → _Load profile…_. Separate tracks for JS execution, V8 GC, compile, and layout/paint — this is how you tell a JS spin (`v8.execute` saturated) from GC thrash (`v8.gc` saturated) when the summary couldn't say.
- **`.heapprofile`** — Chrome DevTools Memory → _Allocation sampling_ → _Load profile…_. Each upload is the cumulative profile **at that render**, so download two from different points in the session and compare to see which call sites kept allocating.
- **`.heapsnapshot`** — Chrome DevTools Memory → _Load profile…_, which is a **different panel from `.heapprofile`'s allocation-sampling view**: this one shows retention, so sort by _Retained Size_ and follow the _Retainers_ pane from a suspiciously numerous object back to a GC root. The key's `step` segment carries the heap size at capture (`node-heap-1564mb`). Files run to hundreds of MB; they load, but give the tab a moment.

### What Mode H can't tell you

- The `.cpuprofile` and `.heapprofile` need the renderer thread to serialize, so a **fully-wedged** render produces neither — only the streaming trace comes back. That's by design (Tier 1's summary has the same limit); the trace is the wedge tool.
- Browser-wide tracing is **single-flight** — only one trace runs at a time across the whole pool. Concurrent targeted renders skip their trace (logged at `debug`), so don't expect a trace for _every_ render under load; constrain concurrency or accept the gaps. The summary and the cpuprofile/heap captures are per-render and unaffected.
- Captured artifacts are anonymized only at the key level (host stripped). The blobs themselves contain card URLs and code paths — treat them as you would any prerender diagnostic.
- If the renderer is so pegged that even `Debugger.enable` / `Profiler.enable` time out, **all of Mode H is starved** — the cpuprofile, heap, _and_ the trace's sampler setup all need the renderer to service a CDP message. Read that case from the timeout-path `pausedStack` / `--prof` signals instead — **Mode I**.

## Mode I — a render is wedged in a synchronous CPU peg (reading the renderer from outside)

**When to use this mode.** Mode A classified a render as a hard CPU peg (`mainThreadResponsive=false`, `scriptBusy≈1`), or a from-scratch index rejected mid-run on a card that never wrote a row (Mode C), and Mode H's heavyweight captures came back empty / `(idle)`. The renderer's main thread is spinning in a synchronous JS (or native) loop — the worst case for inspection, because a fully-pegged thread can't service the CDP protocol message that _arms_ a debugger or profiler (`Debugger.enable` / `Profiler.enable` time out), so the CDP captures are starved. Two timeout-path signals read it anyway, because neither needs the pegged thread to cooperate. They ride on the same render-timeout log line as `cpuTopFrames`, in the **prerender-server** log.

A healthy render finishes well under 30s; the render-level timeout (`RENDER_TIMEOUT_MS`, default 60s) fires before the request-level abort (render + 60s overhead), so these are captured and logged before the worker gives up on the visit. (If a wedge ever rejects with no timeout line at all, the diagnostic block itself was starved — that is itself the `<debugger-enable-timeout>` signal below.)

The captures behind the timeout line run under a Node-side budget (`RENDER_TIMEOUT_DIAGNOSTICS_BUDGET_MS`, default 20s), because each one asks Chrome for something and the render holds its tab until they finish. A tab that failed the responsiveness probe gets the debugger pause first, then the CPU captures; `--prof` uploads alongside them. Three fields on the line say how the budget went:

- **`diagnosticsMs=`** — how long the captures held the tab past the render timeout. At most the budget.
- **`diagnosticsBudgetExceeded=true`** — the budget ran out with a capture still waiting on Chrome. Fields that capture would have filled are `<unknown>` or missing, and a `v8ProfLog:` of `still uploading at the diagnostics budget` means the upload finishes in the background.
- **`cdpSessionAttachTimedOut=true`** — attaching a CDP session to the tab timed out (`pausedStack: <cdp-session-timeout>`). Also persisted in `diagnostics` as `cdpSessionAttachTimedOut`.

Timeouts on unresponsive tabs also feed the browser-recycle decision. Timed-out attaches in two distinct realms within five minutes, or unresponsive tabs in three distinct realms within five minutes, kill and restart the prerender server's Chrome, at most once every fifteen minutes. Reports count by realm, so one card wedging the indexer's, a user's and an anonymous render of its realm counts once. A recycle also fails any command in flight on the server, and commands are not retried. Look for `Recycling prerender browser (recycle N): <reason>` in the **prerender-server** log. A climbing `N` on one task means the recycles aren't fixing anything: look for a definition shared across realms that pegs every renderer it touches, or for host CPU saturation.

### `pausedStack` — a one-shot debugger pause (always on, can't mask)

```
pausedStack: [depth=N] fn @ url:line:col  <-  caller  <-  …      jsHeapUsedMB=…
```

A single CDP `Debugger.pause` on the timeout path. V8 honors the pause at the next interrupt check (a loop back-edge or call), so it lands _inside_ a synchronous loop without the loop yielding — the same mechanism as the DevTools "pause" button on a hung `while(true)` page. It adds **zero overhead until the one pause**, so unlike a continuous sampler it can't perturb (mask) a timing-sensitive wedge. Three outcomes:

- **A frame list** → the function the loop is in (`fn @ url:line`) and the call chain out to the render driver. `depth` is the live JS stack depth: a huge depth is runaway recursion; a small depth is a tight loop. A bare scriptId for `url` (no path) means the frame is in eval'd / dynamically-built code.
- **`<pause-timeout>`** → the pause was requested but no back-edge honored it in budget. Most likely a long **non-yielding native call** (a catastrophic regex, a native sort) — no JS back-edge to interrupt. Pivot to `--prof`.
- **`<debugger-enable-timeout>`** → the thread is so pegged it couldn't even service `Debugger.enable`. The hardest peg; CDP can't read it at all. Pivot to `--prof`.

### V8 `--prof` log → S3 artifact (gated; the only capture that survives a hard peg)

When `pausedStack` is starved, the kernel-signal sampler is the capture that still works. `--prof` (knob: `PRERENDER_V8_PROF`, Mode H table) arms V8's `SIGPROF`-driven sampler at Chrome **launch**: the kernel timer preempts the pegged thread mid-instruction on a schedule it can't refuse — no protocol message, no back-edge, no cooperation — and a **separate thread** writes the samples to a file. So it records the spinning frame even when CDP is dead, and never needs the thread to serialize at `stop` (the failure mode of the CDP `Profiler`). Renderer-wide, not affinity-gated.

It is **not** symbolized in-container — the log accumulates every render on the isolate since launch (tens of MB), and `node --prof-process` on that blows the render-timeout budget (that's why an in-container summary kept coming back empty). Instead, on the timeout the prerender server **streams the raw log to the prerender S3 artifacts bucket** as a `v8log` artifact, keyed `env/realm/jobId/card/step/<ts>.v8log` — so the wedging task's log is self-identifying (no shelling into the N prerender tasks to find it). Once the upload is durable the server **deletes the local log** (the wedged page is evicted, so its isolate writes no more), keeping these tens-of-MB files from piling up on the container disk. The timeout log line reports the outcome:

- `v8ProfLog: uploaded … (NMB) to artifact bucket (local log removed) …` — success; fetch the artifact (below). If several renderer isolates were active this run the line instead reads `(largest of N this-run logs, runner-up …MB — kept …; re-symbolize another with the helper's --key)` — the largest is a heuristic for the pegged isolate, so if its frames don't look wedged, `--list` the candidates and `--key` a different one.
- `v8ProfLog: <v8 --prof log not persisted …; kept local …>` — sink disabled / budget spent / upload failed, so the local copy is **retained** (not destroyed for a capture you can't fetch).
- `v8ProfLog: <no v8 --prof log from this run; seen: …>` — armed but no log written (e.g. the browser didn't relaunch after the flag flip).

Arm it:

1. Set SSM `/<env>/boxel/PRERENDER_V8_PROF` = `true`.
2. **Restart** the prerender-server tasks — the renderer must relaunch to pick up the `--js-flags=--prof` launch flag (a value flip alone, or a redeploy reusing the running browser, won't arm it): `aws ecs update-service --cluster <env> --service boxel-prerender-server-<env> --force-new-deployment`.
3. Re-run the index. On a wedge, grep the prerender-server log for `v8ProfLog: uploaded` — and pull the artifact (next section).
4. Set it back to `false` + restart when done — it samples **every** render while on.

> **Expect a multi-minute lag between the job rejecting and the `.v8log` landing in S3.** The worker rejects the indexing job at the shorter **request-abort** timeout (`client-aborted after 120000ms` in the manager log), but the `v8log` only uploads when the prerender-server's longer **render-level** timeout (`RENDER_TIMEOUT_MS`) fires — the renderer keeps pegging after the worker gives up — plus the S3 PUT. Observed gap on staging: job rejected at `20:02:33`, `v8ProfLog: uploaded` + artifact in S3 at `20:07:52` (~5 min later). So don't read "job rejected, no artifact yet" as a failed capture — poll the bucket (`symbolize-prerender-wedge.sh … --list`, or `s3api list-objects-v2`) for a few minutes before concluding the capture didn't happen.

**Symbolize offline.** With an aws-access session for the env (`boxel-claude-readonly` has `s3:GetObject`/`ListBucket` on `boxel-prerender-artifacts-*`), the helper fetches the newest matching `.v8log` and runs `node --prof-process` for you:

```sh
packages/realm-server/scripts/symbolize-prerender-wedge.sh --env staging --realm bxl-dependency-order-test
# --key <exact-s3-key> for a specific artifact; --list to just enumerate candidates; --top N for deeper sections
```

It self-documents why this is offline rather than in-container. Under the hood it's just:

```sh
aws s3api list-objects-v2 --bucket boxel-prerender-artifacts-<env> --prefix <env>/ ...   # newest .v8log for the realm
aws s3 cp s3://boxel-prerender-artifacts-<env>/<key> /tmp/wedge.v8log
node --prof-process /tmp/wedge.v8log \
  | sed -n '/\[Summary\]/,+14p; /\[JavaScript\]/,+30p; /\[Bottom up (heavy) profile\]/,+50p'
```

The log self-contains its `code-creation` records, so `--prof-process` names the JS frames from the file alone — no binaries or source maps. Native/Chrome frames stay opaque (that'd need Chrome debug symbols); the JS layer is what names the wedge. The peg dominates the cumulative log (a 60s spin at 1 kHz is ~60k ticks; every other render on the tab is sub-second), so the top self-time frame — and the heaviest `[Bottom up]` path — is the wedge.

**Masking note.** `--prof` samples continuously, but for a _synchronous_ peg that doesn't matter: a sync loop's control flow doesn't depend on timing, so sampling records _where_ it spins without changing _that_ it spins. The heavier CDP profiler / trace masking that's bitten before is the risk for _timing-sensitive async_ work — so confirm `mainThreadResponsive=false` before reaching for it.

### Reading it

- **Frame / top sample** → the function to fix. Follow the chain: a card computed inside a Glimmer `revalidate → rerender → evaluate` chain is a render-invalidation storm (a computed that dirties tracked state during render → re-render → re-evaluate → …), not a data or serialize cost — and not something the field-getter ceiling or a serialize cycle-guard will catch.
- **`jsHeapUsedMB`** (on the `pausedStack` line) → flat across the peg is a tight compute / recursion loop; climbing is a combinatorial re-build of shared subtrees (breadth).
- **Where the memory is**, on the same timeout line. The prerender task's memory can climb by gigabytes during a single pegged render, and the task's ECS `MemoryUtilized` can't say which process holds it. The line carries two readings for that:
  - `tabJsHeapUsedMB` / `tabJsHeapTotalMB` / `tabDomHeapMB` / `tabBuffersMB` split the tab's own `Runtime.getHeapUsage` reading into the V8 heap, Blink's DOM heap and ArrayBuffer backing stores. They need the renderer to answer, so a hard peg often leaves them out.
  - `chromeRendererMaxMB` (+ `chromeRendererMaxPid`), `chromeRendererSumMB`, `chromeBrowserMB`, `chromeGpuMB`, `chromeOtherMB` are each process kind's private (`RssAnon`) memory, read from `/proc`. `cgroupWorkingSetMB` / `cgroupAnonMB` / `cgroupFileMB` describe the container. These never ask Chrome, so they are present on a hard peg too, and they are read before the tab is evicted.

  A renderer's V8 heap can't pass about 4 GB, so `chromeRendererMaxMB` far above that (or above the `tab*` figures) means the growth is off the JS heap: DOM, layout or buffers. A large `cgroupFileMB` beside small process figures is shared memory Chrome passes between its processes (it lives in the temp dir under `--disable-dev-shm-usage`). The `visit prerendered` line carries the same fields for every visit, so a card type whose successful renders already grow memory shows up before one tips a task over. A `prerender-chrome-memory` line every 30 s traces the climb while the render is still running.

### Getting the logs

```sh
aws --profile claude-<env> logs filter-log-events \
  --log-group-name ecs-boxel-prerender-server-<env> \
  --filter-pattern '"<realm-or-card>" "timed out after"' --start-time <epoch-ms> \
  --query 'events[*].message' --output text
```

Lines are FireLens-wrapped (`{"log":"…"}`); pull `.log`. Strip everything after ` DOM:` — the `pausedStack:` / `v8ProfLog:` / discriminators are all before it. The `v8ProfLog:` line carries the S3 key of the uploaded `--prof` log; fetch + symbolize it per the previous section.

### What this mode can't tell you

- If `pausedStack` is starved AND `--prof` shows the time in opaque native frames with no JS attribution, the peg is inside a native builtin — the frame names it, but the _why_ needs reading that builtin's inputs (e.g. a pathological regex / string).
- It's a CPU-peg mode. A render that's idle-waiting (`mainThreadResponsive=true`, `cpuTopFrames (idle)`, a long-pending fetch) is a **data stall** — Mode A's `pendingFetches` / Mode G, not this.

## Mode J — a search doc was slow to build (per-field / per-link attribution)

The index visit's cost is dominated by search-doc assembly. The host produces the doc by walking the card repeatedly until the store's load state is quiescent — the first walk that fires no lazy getter loads is the one whose doc persists — and the diagnostics split the cost along that seam, each side with per-item detail:

1. **The discarded walks and their load drains** (`searchDocSettleMs`, `searchDocSettlePasses`) — the passes re-run because a computed's read of a not-yet-loaded link fired a lazy load the walk couldn't consume. This is where getter-driven link targets load; `searchDocSettlePasses` counts the discarded walks, so a card that settles on its first walk reads `0`. The generator's own `searchable`-route loads are awaited inside whichever walk reaches them (a route's hops resolve within one pass), and every performed load lands in `searchDocLinkLoads` (`{ path, target, ms }`, dotted `linksTo`/`linksToMany` field path + loaded URL). A card's independent routes and plural-field slots load **concurrently**, so the entries overlap in time — read each `ms` as that load's own span, not as a summable slice.
2. **The doc-producing walk** (`searchDocMs`) — the stable walk over the card's fields. It never waits on getter-fired loads (those mark a walk unstable), but it can include targeted `searchable`-route loads it consumed inline — a first-walk-stable card performs all its route loads here, each itemized in `searchDocLinkLoads`. Because those loads overlap each other and sibling evaluation, treat a load-entry-bearing `searchDocMs` as an upper bound on evaluation time — don't subtract the entries out. The per-field breakdown is `searchDocFieldsMs`, keyed by dotted field path with **inclusive** times (a parent includes its children — and a field's own link loads — so the keys read as a drill-down to the slow leaf).

Both detail blocks are bounded — the slowest 20 entries at ≥ 1 ms — so a typical ~1 ms search doc persists neither, and their absence on a slow row is itself a signal (see step 3). Within one indexing job, loaded wire documents are cached job-scoped in the render tab, so a target shared by many cards costs a real load only on the first owner that reaches it — later owners' entries are near-zero and floor-pruned.

**Step 1 — find the rows whose search-doc build dominates.**

```sql
SELECT
  url,
  (diagnostics->>'searchDocSettleMs')::numeric   AS settle_ms,
  (diagnostics->>'searchDocSettlePasses')::int   AS passes,
  (diagnostics->>'searchDocMs')::numeric         AS search_doc_ms,
  (diagnostics->>'serializeMs')::numeric         AS serialize_ms,
  (diagnostics->>'renderElapsedMs')::int         AS render_ms
FROM boxel_index
WHERE realm_url = 'https://localhost:4201/user/your-realm/'
  AND diagnostics->>'searchDocSettleMs' IS NOT NULL
ORDER BY (diagnostics->>'searchDocSettleMs')::numeric
       + (diagnostics->>'searchDocMs')::numeric DESC NULLS LAST
LIMIT 20;
```

`settle_ms + search_doc_ms` ≈ the row's search-doc production cost. Which of the two dominates picks the next step: settle-dominated → step 2 (loads), searchDoc-dominated → step 3 (fields) — but check `searchDocLinkLoads` either way: a searchDoc-dominated row with matching load entries was loading inside the doc-producing walk (a first-walk-stable card's route loads land there), and step 2's load reading applies to it, not step 3's evaluation reading.

**Step 2 — settle-dominated: which link loads were slow.**

```sql
-- Fan out the per-load entries for one row, slowest first.
SELECT
  ll->>'path'           AS field_path,
  ll->>'target'         AS target_url,
  (ll->>'ms')::numeric  AS ms
FROM boxel_index i
CROSS JOIN LATERAL jsonb_array_elements(i.diagnostics->'searchDocLinkLoads') AS ll
WHERE i.url = '<card-url>' AND i.type = 'instance'
ORDER BY ms DESC;

-- Or realm-wide: which TARGETS are slow to load across many owners'
-- search docs (one slow shared card taxes every card that makes it
-- searchable).
SELECT
  ll->>'target'                 AS target_url,
  count(*)                      AS owners,
  max((ll->>'ms')::numeric)     AS worst_ms,
  avg((ll->>'ms')::numeric)     AS avg_ms
FROM boxel_index i
CROSS JOIN LATERAL jsonb_array_elements(i.diagnostics->'searchDocLinkLoads') AS ll
WHERE i.realm_url = 'https://localhost:4201/user/your-realm/'
GROUP BY 1
ORDER BY worst_ms DESC
LIMIT 20;
```

Read the shape: one very slow entry = one slow target (a cross-realm link? a target whose own realm is slow? — Mode G if the load is a `_search`-backed path, the target realm's own logs otherwise); many moderate entries under one `path` = a wide `linksToMany` route fanning out — its slots load concurrently, so the wall cost is nearer the worst entry than the sum, but each load is still work for the serving realm (is that `searchable` depth actually needed?). An entry with an **empty `path`** is a load a field getter fired — a computed reading a link — so the fix target is the computed that reads that URL, not a `searchable` annotation. A high `passes` count means computed-over-link depth: each discarded walk is one wave of getter-fired loads a computed needed before it could produce a value (`searchable`-route hops resolve inside a single walk and don't add passes).

**Step 3 — searchDoc-dominated: which fields were expensive to evaluate.**

```sql
-- Hot fields for one row, slowest first. Keys are dotted paths from the
-- indexed card's root; a parent's time includes its children's, so read
-- the deepest hot key as the culprit and its ancestors as the route to it.
SELECT key AS field_path, value::numeric AS ms
FROM boxel_index i
CROSS JOIN LATERAL jsonb_each_text(i.diagnostics->'searchDocFieldsMs')
WHERE i.url = '<card-url>' AND i.type = 'instance'
ORDER BY value::numeric DESC;
```

Cross-check against `searchDocLinkLoads`: a hot field path **with** a matching load entry was waiting on the load (fix the load); a hot field path **without** one was expensive to compute — a `computeVia` doing real work per read (correlate with `computedCalls`, and see the computed-field-hot-path row in [Classify in one pass](#classify-in-one-pass)).

A large `searchDocMs` with **no** `searchDocFieldsMs` entries means no single field crossed the 1 ms floor — death by a thousand cheap fields (very wide cards, big containsMany arrays) rather than one hot path. That's a card-shape problem, not a single-field bug.

### What Mode J can't tell you

- **Nothing below the field grain.** A hot leaf field's time is one number; profiling inside its `computeVia` is Mode H territory.
- **A row can predate the instrumentation.** A row whose producing host build didn't emit these fields carries none of them; absence means "not measured", not "fast". Check `indexedAt` against when the realm was last reindexed.
- **The bounded lists drop the tail.** Entries below the floor (or beyond the slowest 20) aren't persisted; the aggregates (`searchDocSettleMs`, `searchDocMs`) still carry the total, so the un-itemized remainder is the difference.

## Mode K — the index job's between-visit wall (non-render overhead)

**When to use this mode.** The other modes attribute time _inside_ a file visit — the server render (`totalElapsedMs`) and the search-doc build. But an index job's wall is more than the sum of its visits: it also runs invalidation discovery, dependency ordering, module pre-warm, the per-row client-side overhead the indexer pays around each render, the row writes, and the final swap — all **serial** with the visits, because the job runs one thing at a time. On a benchmark from-scratch, that between-visit slice was ~24% of the wall (Σ visit `totalElapsedMs` accounted for the other 76%). Use this mode when the job wall is much larger than the visit sum and you need to know _which_ non-render phase ate the difference — e.g. deciding whether pipelining the row writes behind the next visit is worth it, or whether discovery / swap dominate instead.

This mode reads **two** sources that together reconstruct the whole wall:

- **`jobs.result.phaseTimings`** — the once-per-job phases. Not attributable to a row, so they live on the job result.
- **`boxel_index.diagnostics.indexVisitClientMs`** — the per-row client overhead the indexer paid around that row's render (`read` before it, `renderRpc` transport, `bookkeeping` after). Summed across the job's rows, this is the per-visit share of the wall that isn't server render and isn't the row write.

### The decomposition identity

For one index job:

```
totalMs  ≈  setupMs + mtimesMs + discoverMs + orderMs + preWarmMs + visitLoopMs + swapMs   (job phases)

visitLoopMs  ≈  Σ totalElapsedMs        (server render — the well-instrumented 76%; per VISIT)
              + Σ read + Σ renderRpc    (indexVisitClientMs, per VISIT)
              + Σ bookkeeping           (indexVisitClientMs, per ROW)
              + writeMs                 (aggregate row writes — the I/O the tab doesn't need)
```

The `≈` covers small un-bucketed residue (loop control, progress events, resumed-row skips). Leave `indexVisitClientMs.indexVisit` out of the sum: it is the whole index visit, server render and transport included, so it overlaps `totalElapsedMs` and `renderRpc` (see [Mode S](#mode-s--the-browser-indexers-per-card-cost-and-indexing-outcomes)). `setupMs` is `createBatch` (generation bump + resumable-row scan); `mtimesMs` / `preWarmMs` are from-scratch-only (incremental omits both). `writeMs` is aggregate on the job, **not** per row — a row can't time its own INSERT, so per-row `indexVisitClientMs` stops at `bookkeeping` (the pre-write window) and the writes roll up here.

**Per-VISIT vs per-ROW — the sum has to respect this.** A card-instance `.json` produces **two** rows (`type='instance'` + `type='file'`) from one visit, and they **share** the visit's blob: the same `totalElapsedMs`, `read`, and `renderRpc` land on both. So those three are per-VISIT — sum them over **one row per URL** (filter to `type='file'`, which exists exactly once per visited file) or you double-count every card `.json`. `bookkeeping` is the exception: the card indexer and the file indexer each stamp their **own** value (card dependency resolution vs file-row construction — distinct work in the same visit), so `bookkeeping` is per-ROW and is summed across **all** rows. Step 2's query does both.

`swapMs` is the `batch.done()` transaction (realm-meta update + pending→main promotion + obsolete-row prune + type-watermark stamps, committed together or not at all) plus the pending-row cleanup after it (`pendingCleanupMs`), and `discoverMs` is the pre-loop invalidation fan-out; both are serial bookends around the visit loop, so they're the _irreducible_ part — the pipelining lever (overlap the write of row N with the visit of N+1, batch row writes) attacks `writeMs` and `bookkeeping`, not these.

### Step 1 — pull the job's phase breakdown

```sql
SELECT id,
       job_type,
       status,
       extract(epoch FROM (finished_at - started_at)) * 1000 AS wall_ms,
       result->>'generation'      AS generation,
       result->>'baseGeneration'  AS base_generation,
       result->'phaseTimings'     AS phase_timings
FROM jobs
WHERE (concurrency_group = 'indexing:<realm-url>'   -- e.g. indexing:https://app.example/team/realm/
       OR lane_family = 'indexing:<realm-url>')     -- every lane of the realm's family, see Mode P
  AND status = 'resolved'
ORDER BY id DESC
LIMIT 5;
```

`phase_timings` is `{ totalMs, setupMs, mtimesMs, discoverMs, orderMs, preWarmMs, visitLoopMs, writeMs, swapMs, swapAttempts, swapRetryMs, commitLockWaitMs, pendingCleanupMs, janitorRowsCleared, janitorStagingsCleared }` (ms, except `swapAttempts` and the two janitor fields, which are counts). A pass whose commit checked peer commits adds `validationMs`, `validationRounds`, `revisitCount`, `extendCount` and, when its rounds ran out, `followUpJobId`. `swapMs` excludes `validationMs`, which also counts toward `totalMs` (see [Mode O](#mode-o--a-pass-re-visited-cards-because-a-peer-committed)). `generation` is the generation the job's swap committed; `base_generation` is the committed generation the job was set up against, so a gap wider than one means another pass of the realm committed while this one ran. Read it against `wall_ms`: `totalMs` should land close to the job's wall; the gap between `visitLoopMs` and the visit render sum (step 2) is the per-visit client overhead + `writeMs`.

### Step 2 — sum the per-row halves for the same job

Correlate rows to the job by the generation it committed (every from-scratch row is stamped with it; an incremental stamps the rows it revisited). The per-VISIT fields (`totalElapsedMs`, `read`, `renderRpc`) are summed over `type='file'` — one row per visited file, so a card `.json`'s shared blob is counted once, not twice — while `bookkeeping` sums over **all** rows (see the per-visit-vs-per-row note above):

```sql
SELECT count(*) FILTER (WHERE type = 'file')                                         AS visits,
       round(sum((diagnostics->>'totalElapsedMs')::numeric)
             FILTER (WHERE type = 'file'))                                           AS server_render_ms,
       round(sum((diagnostics->'indexVisitClientMs'->>'read')::numeric)
             FILTER (WHERE type = 'file'))                                           AS read_ms,
       round(sum((diagnostics->'indexVisitClientMs'->>'renderRpc')::numeric)
             FILTER (WHERE type = 'file'))                                           AS render_rpc_ms,
       round(sum((diagnostics->'indexVisitClientMs'->>'bookkeeping')::numeric))      AS bookkeeping_ms
FROM boxel_index
WHERE realm_url = '<realm-url>'
  AND generation = <generation-from-step-1>;
```

Now `visitLoopMs` (step 1) ≈ `server_render_ms` + `read_ms` + `render_rpc_ms` + `bookkeeping_ms` + `writeMs`. Whatever bucket is largest after `server_render_ms` is where the between-visit wall went — and whether it's worth pipelining.

### Step 3 — find the rows whose overhead dominates

The aggregates say _how much_; this says _which rows_ (a card whose `bookkeeping` is an outlier is doing heavy dependency resolution — many `deps`, a deep relationship fan-out):

```sql
SELECT url,
       (diagnostics->'indexVisitClientMs'->>'bookkeeping')::numeric AS bookkeeping_ms,
       (diagnostics->'indexVisitClientMs'->>'read')::numeric        AS read_ms,
       (diagnostics->'indexVisitClientMs'->>'renderRpc')::numeric   AS render_rpc_ms,
       (diagnostics->>'totalElapsedMs')::numeric                    AS server_render_ms,
       array_length(deps, 1)                                        AS dep_count
FROM boxel_index
WHERE realm_url = '<realm-url>'
  AND generation = <generation>
  AND type = 'instance'
ORDER BY bookkeeping_ms DESC NULLS LAST
LIMIT 20;
```

### Reading each bucket

- **`read`** — the visit's wait on its file read + the file-metadata lookups (`ensureFileCreatedAt`, content hash/size), which the loop runs a few visits ahead, plus building the render options. Usually small; a large `read` fleet-wide means the reads aren't keeping ahead of the renders, which points at a slow realm / reader, not the render. `indexVisitReadMs` splits it into the HTTP fetch (headers vs body), the re-reads and each lookup — see [Mode R](#mode-r--inside-the-meta-step-and-the-index-read).
- **`renderRpc`** — the client-observed prerender round-trip minus the server's own `totalElapsedMs`: serialization + the wire hop to the prerender server + any wait the server doesn't count. Large `renderRpc` with small server render means the transport/queue is the cost, not the render. ~0 on the fused / in-browser path (no wire hop).
- **`bookkeeping`** — dependency resolution + index-entry construction between the render finishing and the write. The per-row cost that varies with a card's dependency shape; the top of step 3 names the heavy cards.
- **`writeMs`** (job-level) — the Σ of the pending-table upserts. This is I/O the render tab doesn't need, so it's the leading pipelining candidate (overlap it with the next visit).
- **`setupMs`** (job-level) — `createBatch`: reading the committed generation the pass starts from, and the scan for rows an earlier attempt of the job staged (the resume), before any visit. Normally small; large `setupMs` is a retry job resuming a large staged set, or DB slowness.
- **`discoverMs` / `swapMs`** (job-level) — the serial bookends. `discoverMs` runs before the first visit, `swapMs` after the last, so neither can overlap a visit; they're the floor the pipelining can't remove.
- **`swapAttempts` / `swapRetryMs`** (job-level) — the swap is one database transaction on one pinned connection. It publishes all of the pass or none of it: a failure part-way through rolls back, and the realm stays exactly as the previous pass left it. On Postgres, a deadlock (`40P01`) or serialization failure (`40001`) against a concurrent commit rolls the swap back and runs it again. `swapAttempts` counts the runs, and `swapRetryMs` is the part of `swapMs` spent on runs that rolled back.
  - Normal value: `swapAttempts` is 1 and `swapRetryMs` is 0.
  - More than 1 means a concurrent transaction deadlocked with the swap on the same rows. The usual one is a `prerender_html` job of the same realm stamping `realm_type_generations`: it runs in its own lane, so it can commit alongside an index swap. Each retry also writes a `pg-adapter` `warn` line naming the SQLSTATE and the realm (`transaction for the index swap of <realm> rolled back on SQLSTATE …`).
  - A value of 1 does not rule out contention. Every commit stamps the type watermarks in the same sorted order, so a concurrent commit on those rows usually makes the swap wait rather than deadlock, and a wait is not a retry. That time shows up in `swapMs` alone. To tell a contended swap from a slow one, look for a `prerender_html` job of the same realm whose swap overlapped this one (compare the two jobs' `finished_at` and `swapMs`).
- **`pendingCleanupMs`, `janitorRowsCleared`, `janitorStagingsCleared`** (job-level) — after the swap commits, the pass deletes the rows it staged in the pending tables, then the janitor removes this realm's pending rows no pass can commit any more: those of jobs that are no longer `unfulfilled`, and `adhoc:` stagings idle for 24 hours. It runs outside the swap's transaction, so it never extends the commit lock; it is part of `swapMs`.
  - Normal value: the janitor counts are 0 on a realm whose jobs run their first attempt through. A retried job's earlier attempt always leaves its staging for the janitor (the retry copied from it rather than taking it over), so expect one per retry. Beyond that, a nonzero count means some pass ended with staged rows still on the table — it died before its commit and was not retried, its commit was refused because it no longer held its job, or its own cleanup failed (a warning on the `index-writer` logger names it). The rows were never read by another pass either way; this is housekeeping, not a correctness signal.
  - `pendingCleanupMs` is absent when the swap never committed, and the janitor counts are absent when the cleanup itself failed.
  - `prerender_html` job results carry the same three swap fields (`swapMs`, `swapAttempts`, `swapRetryMs`) and these three cleanup fields on their `phaseTimings`, alongside `preWarmMs` and `spawnGateMs` (see [A prerender_html job's wait on its spawning passes](#a-prerender_html-jobs-wait-on-its-spawning-passes)).
- **`commitLockWaitMs`** (job-level) — the part of `swapMs` the committing attempt spent waiting for the realm's commit lock. A pass allocates its generation at commit, one past the realm's `current_generation`, while holding a per-realm lock that serializes commits (not passes); the wait is the time another pass of the same realm spent finishing its own commit. Index passes of one realm run side by side, one per writer lane (see [Mode P](#mode-p--a-save-waited-in-the-queue)), but their commits still take turns, so this is the one place on the index path where one writer's pass can still wait on another's. Expect it near 0 on a realm with one active writer, and up to one peer's commit (its swap plus any validation rounds) when two writers' passes finish close together. `prerender_html` jobs take no commit lock and carry no such field.

### Reading the commit ledger

`realm_index_commits` has one row per committed index swap, written inside the swap's transaction, so a row exists exactly when its commit landed. Columns: `generation` (the one the commit took), `base_generation` (the `current_generation` the pass was set up against), `pass_id` (minted per batch, so the attempts of a retried job are distinct), `job_id`, `urls` (the sorted URLs the commit promoted), `render_only_urls` (the sorted render-only dependents it restamped without promoting — together with `urls`, every row the commit moved to its generation), `full_realm`, and `committed_at` (epoch ms). Both URL columns are `NULL` for a full-realm pass (a from-scratch index or a copy) and for a pass that moved more than 2,000 rows; read `NULL` as "every URL in the realm". `full_realm = false` with `NULL` lists is the too-many-to-list case. Each commit prunes its own realm's rows older than seven days.

```sql
-- A realm's recent commits, newest first, with the passes that overlapped a
-- peer's commit flagged.
SELECT generation,
       base_generation,
       generation - base_generation > 1          AS overlapped_a_peer,
       job_id,
       full_realm,
       jsonb_array_length(urls)                  AS url_count,
       jsonb_array_length(render_only_urls)      AS render_only_count,
       to_timestamp(committed_at / 1000.0)       AS committed_at
FROM realm_index_commits
WHERE realm_url = '<realm-url>'
ORDER BY generation DESC
LIMIT 20;
```

- **Which pass published a row.** A row's `boxel_index.generation` is the generation of the commit that last promoted or restamped it; join it to the ledger on `(realm_url, generation)` to get the job, and find the row in `urls` (visited) or `render_only_urls` (restamped only).
- **What committed while a pass ran.** The rows with `generation` above a pass's `base_generation` and below its own `generation` are the peers that committed between its setup and its commit. Their `urls` and `render_only_urls` are what that pass's fan-out could not have seen. When such a peer wrote a URL this pass also wrote, the commit re-reads that URL's adoption chain under the commit lock, so the type the peer moved it into is recomputed in the summary and its watermark moves. An index pass also checks those peers before committing and re-visits what they made stale (see [Mode O](#mode-o--a-pass-re-visited-cards-because-a-peer-committed)).
- **Gaps.** Generations are contiguous per realm, so a missing number inside the retention window means a ledger row was deleted, not a commit skipped.

### A prerender_html job's wait on its spawning passes

An index pass enqueues its `prerender_html` job as soon as its invalidation set is fixed, mid-pass, but it takes its generation only when it commits. So the job's args name each spawning pass as `spawningIndexPasses: [{ jobId, passId, reservationId }]`, where `passId` is the id its batch minted and `reservationId` the attempt that ran it. The job's visits wait until each `passId` has a `realm_index_commits` row, or until that pass's job has stopped running without one (a failed commit, a deleted realm). In that case the job renders against the committed index and logs a `warn` naming the job and pass. While a worker holds the spawning job the wait has no ceiling, however long the pass takes. Once no worker has held any of the spawning jobs for 10 minutes, the job stops waiting and renders against the committed index, with the same `warn`. A dead worker whose reservation nobody closed counts as holding its job until `locked_until` passes, which on a from-scratch pass can be an hour or more after it died, and the 10 minutes start only then.

The wait is keyed on the pass rather than the job because one job id can commit twice: a job whose reservation expires, or whose worker dies between its commit and its resolve, runs again under the same id with a new pass. When every spawning pass was replaced by such a retry, the job renders nothing and logs `rendering nothing: spawning index job <id> runs again without having committed pass <passId>`, because the retry queues its own render. A peer pass's commit never releases the wait either, even though it advances `current_generation`.

A reconcile repair has no spawning passes, and waits on the committed `generation` it was spawned from, which its first probe passes. A job enqueued by a worker predating `spawningIndexPasses` waits for `current_generation` to reach its `generation`. Spawned jobs carry the generation their pass anticipated in `generation` too, but only an older worker reads it.

Once released, the job reads each URL's live `boxel_index.generation` and stamps that onto the URL's `prerendered_html` row (and its declared-capture ledger rows' `source_generation`), recording it as `prerendered_html.diagnostics.stampedFromIndexGeneration`. A URL with no index row of that type takes the realm's committed generation and carries no such field. The job result's `generation` is that committed generation.

The job result records the wait: `spawningIndexJobIds` (the jobs of the passes it waited on, after any coalescing) and `phaseTimings.spawnGateMs`. The pass ids themselves are on the job's `args`.

```sql
-- Recent prerender_html jobs of a realm: how long each waited, and on which
-- commits.
SELECT j.id,
       (j.result->'phaseTimings'->>'spawnGateMs')::int AS spawn_gate_ms,
       j.args->'spawningIndexPasses'                   AS spawning_passes,
       (j.result->>'generation')::int                  AS rendered_against,
       (SELECT jsonb_agg(c.generation ORDER BY c.generation)
          FROM realm_index_commits c
         WHERE c.realm_url = '<realm-url>'
           AND c.pass_id IN (SELECT p->>'passId'
                               FROM jsonb_array_elements(j.args->'spawningIndexPasses') p)
       )                                               AS spawner_commits
FROM jobs j
WHERE j.job_type = 'prerender_html'
  AND (j.concurrency_group = 'prerender-html:<realm-url>'
       OR j.lane_family = 'prerender-html:<realm-url>')
  AND j.status = 'resolved'
ORDER BY j.id DESC
LIMIT 20;
```

- **A long `spawn_gate_ms`** is the job waiting out its spawning pass's remaining runtime, not a slow render. On a from-scratch spawn it can cover most of the index pass, which on a large realm is hours.
- **`spawner_commits` shorter than `spawning_passes`** means a pass never committed. The job rendered against whatever production held, and its log has a `rendering against the committed index: spawning index job <id> stopped running without committing pass <passId>` warning (or `had not committed pass <passId> and no worker held it for 600000 ms`). If the realm's index then commits, the reconcile sweep finds those rows stale and renders them again.
- **A row whose `generation` differs from `stampedFromIndexGeneration`** should not exist; the two are written together.

### What Mode K can't tell you

- **Per-row write time.** Rolled into the job's `writeMs` only — a row can't stamp its own INSERT duration. If you need to know whether one row's write was pathological, that's not captured; the aggregate is.
- **Resumed rows carry no `indexVisitClientMs`.** A row a prior attempt already wrote and this attempt promoted without re-visiting keeps its old diagnostics (no fresh overhead) — so step 2's sums undercount on a resumed job. `phaseTimings` still covers the whole job wall.
- **A job predating the instrumentation** has no `phaseTimings` on its result and no `indexVisitClientMs` on its rows; absence means "not measured", not "zero". Reindex to populate.
- **Inflated `renderRpc` on the fused path.** The in-browser / SQLite prerenderer runs in-process with no server-observed `totalElapsedMs` to subtract, so `renderRpc` there absorbs the whole in-process render wall rather than just transport. Only trust `renderRpc` as "transport" on the split (real prerender-server) path.

## Mode L — the index visit's per-route floor (meta / icon / file-extract)

**When to use this mode.** A card whose search doc is trivial to build — `searchDocMs` and `searchDocSettleMs` both near zero — still costs a fixed per-visit amount. That floor is the route machinery around the work: the transitions into each render route, the instantiation, the per-visit request plumbing. Mode J attributes the _search-doc_ cost inside `render.meta`; this mode sits one level up and attributes the _whole index visit's_ `renderElapsedMs` across its route steps, so a floor that Mode J shows as "not the search doc" gets a name instead of an inference. Use it when a realm's trivial-card types cost far more per visit than their search docs justify, and you need to know which route step (and how much residual plumbing) carries the floor.

The index visit runs at most three route steps, and `indexRoutesMs` records each one's wall-clock, split by the card indexing and the FileDef file indexing (the index-half sibling of the render channel's `renderFormatsMs`):

- **`card.meta`** — the `render.meta` route: instantiate the card, run computeds, build the search doc, and resolve `types` / `displayNames` / `deps`. The types chain is a prototype-chain walk inside this route, not a step of its own — its cost is inside this number. On a card-instance index visit this is the **fused** transition: it also performs the file row's extract, whose share is itemized as `diagnostics.fileExtractMs`. `serializeMs` / `searchDocMs` / `searchDocSettleMs` break the _doc build_ out of it (Mode J); the remainder of `card.meta` net of `fileExtractMs` is the route's own transition + settle.
- **`card.icon`** — the `render.icon` route. Present only when the icon route actually ran; **absent when the per-type icon memo served the icon**, since a memo hit renders nothing and costs ~0 this visit. So across one job's cards of a given type, expect `card.icon` on the first card of the type and none on the rest. The memo belongs to one job: two index passes of a realm running at once (different writers' lanes) each keep their own, so each renders a type's icon once.
- **`file.fileExtract`** — a standalone `render.file-extract` route transition: the file's resource, types, and deps. Present on non-card files (they have no card side to fuse into), on the fallback extract a card render error triggers, and on a prerender-html visit that self-resolves its file resource. **Absent on a card-instance visit's happy path** — there the extract runs inside the fused `card.meta` transition and shows up as `fileExtractMs` instead.
- **`file.icon`** — the file's `render.icon` route, same memo behavior as `card.icon`.

An icon can also be rendered with no visit at all. `POST /prerender-definition-icon` takes a definition's module (`url`) and export (`name`), and the host's `definition-icon` route renders `static icon` from the class, giving the same markup `render.icon` gives for a card of that type. Nothing it does shows in `indexRoutesMs`, since it writes no row and uses no icon memo. It runs as a module render: the `module` queue, the module render's retries and time limit, and a `module-error` on failure whose message starts `encountered error loading definition` or `encountered error rendering the icon of definition` and ends with the reason, with two exceptions: a module that doesn't parse gives its own `Parse Error at …`, and a render that runs out of time gives `Render timed-out after …`. A definition that overrides `getIconComponent` is one of those errors, because that method needs a card. In the prerender server's logs it is `definition icon prerendered <module>/<export>`; its timings are on the response's `meta.diagnostics`.

`meta` and `icon` are the card's routes; `fileExtract` and `icon` are the file's. A card-instance `.json` produces both a `card` block and a `file` block from the same visit: the instance row's payload and the file row's extract both come out of the one fused `card.meta` transition, while `file.icon` still records when the file icon renders.

**The residual is the plumbing.** `indexRoutesMs`'s numbers sum to less than `renderElapsedMs`; the gap is the inter-route machinery (route transitions, instantiation, settle handoffs) — the part of the floor that isn't a route step. On a trivial card that residual, plus `card.meta` net of its (near-zero) doc build, _is_ the floor.

**Step 1 — find rows where the floor dominates (cheap search doc, non-trivial visit).**

```sql
SELECT
  url,
  (diagnostics->>'renderElapsedMs')::int          AS render_ms,
  (diagnostics->>'searchDocMs')::numeric          AS search_doc_ms,
  (diagnostics->>'searchDocSettleMs')::numeric    AS settle_ms,
  (diagnostics->'indexRoutesMs'->'card'->>'meta')::int AS meta_ms,
  (diagnostics->'indexRoutesMs'->'card'->>'icon')::int AS icon_ms
FROM boxel_index
WHERE realm_url = 'https://localhost:4201/user/your-realm/'
  AND type = 'instance'
  AND diagnostics->'indexRoutesMs' IS NOT NULL
  -- cheap doc, but the visit still cost something
  AND COALESCE((diagnostics->>'searchDocMs')::numeric, 0)
    + COALESCE((diagnostics->>'searchDocSettleMs')::numeric, 0) < 5
ORDER BY render_ms DESC NULLS LAST
LIMIT 20;
```

A row here with a large `render_ms`, a near-zero doc cost, and a `meta_ms` that's a fraction of `render_ms` is a floor-bound row: most of its time is `meta`'s route transition + settle plus the un-itemized plumbing residual, not doc work.

**Step 2 — read one row's route split, both sides.**

```sql
SELECT
  diagnostics->'indexRoutesMs'->'card' AS card_routes,   -- {"meta":…, "icon":…}
  diagnostics->'indexRoutesMs'->'file' AS file_routes,   -- {"icon":…} on a card row (extract fused into meta); {"fileExtract":…, "icon":…} where a standalone extract ran
  (diagnostics->>'renderElapsedMs')::int AS render_ms
FROM boxel_index
WHERE url = '<card-url>' AND type = 'instance';
```

`render_ms − (Σ card_routes + Σ file_routes)` is this visit's plumbing residual. A `card` with no `icon` key is a memo hit (the type's icon was rendered on an earlier card in the job).

**Step 3 — attribute the floor across a type (which route carries it).**

```sql
-- Mean per-route cost across a realm's rows, so you can see whether the
-- floor is meta-heavy, icon-heavy (first-of-type only), or mostly the
-- un-itemized plumbing residual.
SELECT
  count(*)                                                          AS rows,
  round(avg((diagnostics->'indexRoutesMs'->'card'->>'meta')::numeric))       AS avg_meta_ms,
  round(avg((diagnostics->'indexRoutesMs'->'card'->>'icon')::numeric))       AS avg_icon_ms_when_rendered,
  count(diagnostics->'indexRoutesMs'->'card'->'icon')              AS icon_renders,
  round(avg((diagnostics->>'renderElapsedMs')::numeric))           AS avg_render_ms,
  round(avg((diagnostics->>'renderElapsedMs')::numeric
    - COALESCE((diagnostics->'indexRoutesMs'->'card'->>'meta')::numeric, 0)
    - COALESCE((diagnostics->'indexRoutesMs'->'card'->>'icon')::numeric, 0))) AS avg_residual_ms
FROM boxel_index
WHERE realm_url = 'https://localhost:4201/user/your-realm/'
  AND type = 'instance'
  AND diagnostics->'indexRoutesMs'->'card' IS NOT NULL;
```

`icon_renders` well below `rows` confirms the memo is doing its job (most cards reuse a type's icon). A large `avg_residual_ms` says the floor is inter-route plumbing rather than any single route's own work — the lever there is collapsing the visit's route transitions, not speeding up a route.

### What Mode L can't tell you

- **The plumbing residual isn't itemized.** `renderElapsedMs − Σ indexRoutesMs` is one number; it lumps every transition and settle handoff together. Which specific transition dominates it isn't captured per row.
- **A memo-hit icon reads as absent, not zero.** An absent `icon` key means either the per-type memo served it (the common case) or the icon route genuinely didn't run; the row alone doesn't distinguish them. The `card icon memo hit` debug log line does.
- **Inside `meta`, the doc build is only part of the story.** `card.meta` minus (`searchDocMs` + `searchDocSettleMs` + `serializeMs`) is mostly the **model build** the parent `render` route runs inside that transition — normally the dominant part of the bucket. [Mode N](#mode-n--the-model-build-inside-a-visit-source--type--hydrate--settle) breaks it into `fetchSource` / `deriveType` / `hydrate` / `storeSettle`, with per-module, per-field and per-load detail under each. What survives both is itemized by [Mode R](#mode-r--inside-the-meta-step-and-the-index-read): the runner's transitions, route wait, settle and capture around the route, and the hook's router time, deps union and types chain.
- **The fused (SQLite in-browser) path carries a combined blob.** A fused single-visit pass records the index routes on the same `boxel_index.diagnostics` as the render formats; the split-pipeline separation of index-vs-render doesn't apply there.

## Mode M — declared capture failures and per-slot timings

**When to use this mode.** A card's declared capture (`static captures`) is missing, `captureURLs.<name>` / `meta.captures.<name>` comes back undefined, a thumbnail unexpectedly fell through its fallback chain, or the prerender-html visit's `renderFormatsMs.card.captures` bucket is large and you need to know which slot ate the time.

**The failure model (the broken-links model).** A declared-capture failure never errors its row: the `prerendered_html` instance row publishes normally (no `error_doc`), the manifest (`prerendered_html.captures`) simply omits the failed name, and `diagnostics.captureErrors` records why — the only indexed signal that a declared capture is missing. The card stays fully served and searchable throughout; thumbnail consumers fall through their chain.

One failure is the visit's instead of the slot's: the render's own session expired or was revoked while a capture rendered, including when the only thing refused was an image the card shows or a file its capture-only component loads, such as a video. The visit then fails with a `sessionExpired` error, which is transient, so the row keeps its last good content and captures and the reconcile sweep retries it. Nothing about it lands in `captureErrors`.

```jsonc
"captureErrors": [
  { "name": "hero",                       // slot name; '*' = the whole capture step failed (roster read error or step timeout)
    "message": "render never painted",
    "captureMs": 15310,                   // wall-clock of the failed render attempt; on '*' the whole step's elapsed;
                                          // absent when nothing rendered (capture-cap overflow, persist-step failure)
    "consecutiveFailures": 2 }            // this slot's run of consecutive failing renders (a name change resets it)
],
"captureFailureRenders": 2      // consecutive renders recording ANY capture failure — the retry cap's term
```

**The retry lane.** The `prerender-html-reconcile` sweep re-renders rows with recorded capture failures the same way it retries `visitRequestFailure` error rows: eligible while the row's `captureFailureRenders` AND some recorded slot's `consecutiveFailures` are below `DECLARED_CAPTURE_RETRY_CAP` (3), and the row's `rendered_at` is at least `DECLARED_CAPTURE_RETRY_MIN_AGE_MS` (45 min) old; a value missing from a legacy row reads as one. The row counter is the convergence bound — a per-slot run resets whenever the failing name changes (a `'*'` step failure alternating with a per-name one, format groups failing on alternating renders), so per-slot runs alone can sit at 1 forever on a struggling row — while the per-slot term stops retrying a stable failure set once every name in it is capped. Once capped, the absence is terminal until the URL's next invalidation. So: `captureFailureRenders` at the cap plus an old `rendered_at` means "the platform has given up on this row's captures — fix the card (or the underlying media) and edit/reindex"; below the cap means a retry is still coming.

**Per-slot timings.** `diagnostics.captureTimingsMs` (`{name → ms}`) decomposes the `renderFormatsMs.card.captures` aggregate per slot, failed attempts included. Two caveats: slots captured from one shared format render (same `format`, no `render` component) each record that render's whole elapsed time, so the entries can sum past the aggregate; carry-forwards (`keyBy: 'file-content'`, unchanged source) record nothing — nothing rendered.

**Enumerate cards with missing captures** (same shape as the Mode E brokenLinks queries; the jsonb operators are Postgres-only):

```sql
SELECT p.url, se->>'name' AS slot, se->>'message' AS why,
       (se->>'consecutiveFailures')::int AS run,
       to_timestamp(p.rendered_at / 1000) AS rendered_at
FROM prerendered_html p
CROSS JOIN LATERAL jsonb_array_elements(p.diagnostics->'captureErrors') AS se
WHERE p.realm_url = '<realm-url>'
  AND jsonb_typeof(p.diagnostics->'captureErrors') = 'array'
ORDER BY run DESC, p.url;
```

**Slowest capture slots in a realm:**

```sql
SELECT p.url, t.key AS slot, t.value::int AS capture_ms
FROM prerendered_html p
CROSS JOIN LATERAL jsonb_each_text(p.diagnostics->'captureTimingsMs') AS t
WHERE p.realm_url = '<realm-url>'
ORDER BY t.value::int DESC
LIMIT 20;
```

### What Mode M can't tell you

- **Why the render failed, beyond the message.** A capture failure records the engine's error text (`render never painted`, an image-paint timeout, a persist failure); for the render-level why, reproduce with the `_capture/` DSL on a dev realm or profile via Mode H.
- **Older rows predate the bookkeeping.** Rows written before `consecutiveFailures` / `captureFailureRenders` shipped carry neither; the sweep and the persist path both read a missing value as one, so those rows get (nearly) the full retry allowance again.
- **A slot that was never declared.** `captureErrors` covers declared slots whose capture failed; a name that was never in the card's merged `static captures` simply doesn't exist anywhere. Check the declaration (and its prototype-chain merge) first.

## Mode N — the model build inside a visit (source / type / hydrate / settle)

**When to use this mode.** A card-instance index visit's `card.meta` bucket is far larger than the search-doc work inside it (`searchDocMs + searchDocSettleMs + serializeMs`), and Mode J has already said the doc isn't the cost. That difference is the **model build** — the four phases the parent `render` route runs before `render.meta` does anything of its own — and `buildModelMs` names them. This is normally where a card-instance visit's time actually goes.

**Why the model build lands inside a route step.** `render.meta` is a child of `render`, so transitioning into it runs the parent's `model()` hook first, and the meta route opens by awaiting the model it produces. The runner's timer brackets the whole transition, so `indexRoutesMs.card.meta` contains the model build on top of the meta route's own work.

**Which bucket to reconcile against depends on the visit shape**, because a model is built once per visit and charged to whichever step triggered the parent transition:

- **Index visit** (no html steps) — `render.meta` is the entry, so everything below is in `indexRoutesMs.card.meta`. Against a fused-capable host that step also performs the file row's extract, so `fileExtractMs` is part of the same bucket and belongs in the reconciliation.
- **Fused visit** (html + index in one pass) — the isolated render triggers the parent transition, so `buildModelMs` and the ready settle it drives land in `renderFormatsMs.card.isolated`. Everything the meta route does itself still runs in the later `meta` step: `cardApiLoadMs`, `searchableLoadMs`, the search-doc timings, `serializeMs`, `fileExtractMs` — and `readySettleMs` reads ~0 there, because the isolated render already paid it. Reconcile the two buckets separately or you will look for the model build in the step that doesn't hold it.

The four stages, in the order they run:

| Stage         | What runs                                                                                                                 | The reading when it dominates                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `fetchSource` | GET the card's source doc from the realm                                                                                  | The realm-server is slow to serve source — not a card problem. Correlate with `realm:requests` for the same correlation id (Mode G's join). |
| `deriveType`  | Resolve `adoptsFrom`: **load** and **evaluate** the card's module graph, then the realm-meta and declared-capture lookups | The module graph — but split it first: `moduleEvaluationTotalMs` is the evaluate half, and the rest is the load half. See step 3.           |
| `hydrate`     | `store.add` — instantiate the card by deserializing its fields                                                            | Deserialization. `hydrateFieldsMs` names the fields; see step 4.                                                                            |
| `storeSettle` | `store.loaded()` — drain the loads hydration fired                                                                        | Link loads / query fields. `storeSettleWaits` names the targets; see step 5.                                                                |

Each detail block is bounded the same way `searchDocFieldsMs` is — the slowest 20 entries at ≥ 1 ms — so a cheap build persists none of them, and their absence on an expensive stage is itself a reading (step 6).

**Three more serial phases sit around the model build**, all inside the same `meta` bucket and none of them part of `buildModelMs`:

- **`cardApiLoadMs`** — loading the `card-api` base module, the route's first await. Per-loader cached, so the first card a tab renders pays it and the rest read ~0.
- **`readySettleMs`** — the meta route awaiting the parent's ready settle (the load-stability loop the parent kicks off and returns from). Near-zero on a card whose graph hydration already resolved, and the phase a link-heavy card pays in. It is a _wait_, so read a large one with `storeSettleWaits` and the card's link graph, not with the module list. On a visit whose html render already drove the settle this is ~0 and the cost is in that render's format bucket instead.
- **`searchableLoadMs`** — loading the `searchable` base module the search-doc generator lives in. Cached the same way, and usually paid by the same first card as `cardApiLoadMs`. A single outlier row with a large value in either and nothing else remarkable is a first-in-tab card and needs no further chasing; large values on _many_ rows mean the loader is being reset between cards (same lead as a flat `deriveType`, step 6).

**Step 1 — find the rows whose model build dominates the visit.**

```sql
SELECT
  url,
  (diagnostics->'indexRoutesMs'->'card'->>'meta')::numeric AS meta_ms,
  (diagnostics->'buildModelMs'->>'fetchSource')::numeric   AS fetch_ms,
  (diagnostics->'buildModelMs'->>'deriveType')::numeric    AS derive_ms,
  (diagnostics->>'moduleEvaluationCount')::int             AS n_modules,
  (diagnostics->>'moduleEvaluationTotalMs')::numeric       AS module_eval_ms,
  (diagnostics->'buildModelMs'->>'hydrate')::numeric       AS hydrate_ms,
  (diagnostics->'buildModelMs'->>'storeSettle')::numeric   AS settle_ms,
  (diagnostics->>'cardApiLoadMs')::numeric                 AS card_api_ms,
  (diagnostics->>'readySettleMs')::numeric                 AS ready_ms,
  (diagnostics->>'searchableLoadMs')::numeric              AS searchable_ms,
  (diagnostics->>'fileExtractMs')::numeric                 AS extract_ms,
  COALESCE((diagnostics->>'searchDocMs')::numeric, 0)
    + COALESCE((diagnostics->>'searchDocSettleMs')::numeric, 0)
    + COALESCE((diagnostics->>'serializeMs')::numeric, 0)  AS doc_ms,
  (diagnostics->>'renderElapsedMs')::int                   AS render_ms
FROM boxel_index
WHERE realm_url = '<realm-url>'
  AND type = 'instance'
  AND diagnostics->'buildModelMs' IS NOT NULL
ORDER BY (
    COALESCE((diagnostics->'buildModelMs'->>'fetchSource')::numeric, 0)
  + COALESCE((diagnostics->'buildModelMs'->>'deriveType')::numeric, 0)
  + COALESCE((diagnostics->'buildModelMs'->>'hydrate')::numeric, 0)
  + COALESCE((diagnostics->'buildModelMs'->>'storeSettle')::numeric, 0)
) DESC NULLS LAST
LIMIT 20;
```

`Σ buildModelMs + card_api_ms + ready_ms + searchable_ms + extract_ms + doc_ms` should account for nearly all of `meta_ms` — remember `extract_ms` (`fileExtractMs`), because a card-instance visit's `meta` is the **fused** transition and performs the file row's extract inside it. What is left is the route transition itself plus the types / displayNames / deps resolution, a cheap prototype-chain walk. The largest phase picks the next step.

**Step 2 — attribute a realm's average visit across the stages.**

```sql
-- Where does this realm's per-instance time go? Run this first when the
-- question is "why is indexing this realm slow" rather than "why is this
-- card slow" — it says which stage to chase before you pick a row.
SELECT
  count(*)                                                            AS rows,
  round(avg((diagnostics->'buildModelMs'->>'fetchSource')::numeric))  AS avg_fetch_ms,
  round(avg((diagnostics->'buildModelMs'->>'deriveType')::numeric))   AS avg_derive_ms,
  round(avg((diagnostics->'buildModelMs'->>'hydrate')::numeric))      AS avg_hydrate_ms,
  round(avg((diagnostics->'buildModelMs'->>'storeSettle')::numeric))  AS avg_settle_ms,
  round(avg((diagnostics->>'cardApiLoadMs')::numeric))                AS avg_card_api_ms,
  round(avg((diagnostics->>'readySettleMs')::numeric))                AS avg_ready_ms,
  round(avg((diagnostics->>'searchableLoadMs')::numeric))             AS avg_searchable_ms,
  round(avg((diagnostics->>'searchDocMs')::numeric
          + (diagnostics->>'searchDocSettleMs')::numeric))            AS avg_doc_ms,
  round(avg((diagnostics->>'unattributedMs')::numeric))               AS avg_plumbing_ms,
  round(avg((diagnostics->>'renderElapsedMs')::numeric))              AS avg_render_ms
FROM boxel_index
WHERE realm_url = '<realm-url>'
  AND type = 'instance'
  AND diagnostics->'buildModelMs' IS NOT NULL;
```

**Step 3 — `deriveType` dominant: split loading from evaluating first.**

`deriveType` covers two different costs, and they have different fixes. `moduleEvaluationTotalMs` is the **evaluate** half — the synchronous body of each module, where Glimmer template compilation lives. Everything left over is the **load** half: fetching and transpiling the modules over the wire.

```sql
SELECT
  url,
  (diagnostics->'buildModelMs'->>'deriveType')::numeric   AS derive_ms,
  (diagnostics->>'moduleEvaluationCount')::int            AS n_modules,
  (diagnostics->>'moduleEvaluationTotalMs')::numeric      AS evaluate_ms,
  round((diagnostics->'buildModelMs'->>'deriveType')::numeric
      - COALESCE((diagnostics->>'moduleEvaluationTotalMs')::numeric, 0)) AS load_ms
FROM boxel_index
WHERE realm_url = '<realm-url>' AND type = 'instance'
  AND (diagnostics->>'moduleEvaluationCount')::int > 0
ORDER BY derive_ms DESC NULLS LAST
LIMIT 20;
```

The split is frequently lopsided toward loading, and the itemized list will not tell you that — a realm card measured locally spent 1365 ms in `deriveType` while evaluating 131 modules in a combined 5 ms. Reading `moduleEvaluationsMs` there would have sent someone after five trivial modules while the whole cost sat in fetching the graph.

- **`load_ms` dominant** — the graph is wide, not slow. The lever is the module pre-warm and the definition cache ([Mode F](#mode-f--module-pre-warm-and-definition-cache-hitmiss)) and the realm-server's module-serving path, not any one `.gts`. `n_modules` is the size of the graph the card pulls; a card type whose ancestry drags in a hundred modules pays this on every cold tab.
- **`evaluate_ms` dominant** — a module's synchronous body is expensive (Glimmer compile, top-level side effects). Now the per-module list is the right next read.

**Step 3a — which modules were evaluated.**

`moduleEvaluationsMs` is the per-module wall-clock of `Loader.evaluate()` — the synchronous body of each module, which is where Glimmer template compilation lives. It is attributed to the visit by diffing the Loader's rolling history across the build, so it names the modules **this** visit paid for. That history is the slowest N for the loader's whole life, so the list is a sample, not a census — `moduleEvaluationCount` and `moduleEvaluationTotalMs` are the complete figures, from monotonic counters that cannot be evicted. Always read the count alongside the list.

```sql
-- One row's module evaluations, slowest first. Check the row's
-- moduleEvaluationCount first — if this returns fewer rows than that count,
-- the rest lost the slowest-N race to an earlier card in the same job.
SELECT me->>'url' AS module_url, (me->>'ms')::numeric AS ms
FROM boxel_index i
CROSS JOIN LATERAL jsonb_array_elements(i.diagnostics->'moduleEvaluationsMs') AS me
WHERE i.url = '<card-url>' AND i.type = 'instance'
ORDER BY ms DESC;

-- Realm-wide: which modules cost the most across all the visits that had
-- to evaluate them. `visits` is the count of rows that paid for the module
-- — a module evaluated once per job and reused shows up on one row.
SELECT
  me->>'url'                AS module_url,
  count(*)                  AS visits,
  max((me->>'ms')::numeric)  AS worst_ms,
  sum((me->>'ms')::numeric)  AS total_ms
FROM boxel_index i
CROSS JOIN LATERAL jsonb_array_elements(i.diagnostics->'moduleEvaluationsMs') AS me
WHERE i.realm_url = '<realm-url>'
GROUP BY 1
ORDER BY total_ms DESC
LIMIT 20;
```

Read the shape:

- **A high `deriveType` with entries, on the first few rows of a job only** — a cold module graph. The tab warms and later cards of the same type pay nothing; the lever is pre-warm (Mode F), not the card.
- **A high `deriveType` with entries on _every_ row** — the graph is being re-evaluated per visit. That means the loader keeps resetting: check `clearCache` retries and the loader-epoch reset (an instance-only pass shouldn't change the epoch), and read Mode F's cache-key hit/miss channel.
- **A high `deriveType` with _no_ entries** — check `moduleEvaluationCount` and the load/evaluate split above before concluding anything. The itemized list comes from diffing the Loader's slowest-N history, which is kept for the loader's whole life and **saturates**: one cold card can fill every slot, after which a later card's modest evaluations are dropped on insert and never appear in the diff. So an empty list on a row with a non-zero `moduleEvaluationCount` means the evaluations happened and lost the slowest-N race to an earlier card in the same job — read `moduleEvaluationTotalMs` for their summed cost and go find them on the job's first rows. Only `moduleEvaluationCount = 0` means the stage genuinely isn't evaluation, in which case it is the fetch/resolve half: many small modules loading over the wire (correlate with the realm-server's request log), or the realm-meta / declared-capture lookups that close the stage.
- **One module dominating everywhere** — a heavy `.gts` in the realm's common ancestry. That single module is the whole realm's tax; it is also the same module a live-app card load pays for (see the cross-reference below).

**Step 4 — `hydrate` dominant: which fields were expensive to deserialize.**

`hydrateFieldsMs` is keyed by dotted field path from the card's root. The path names the field; it is **not** a tree you can add up or drill down. Sibling fields deserialize concurrently, so their spans overlap and don't sum to `hydrate`. And a plural field's items all report under the owning field's path, so a nested key accumulates across items while the owning field's own key is one span over those concurrent items — a child key can exceed its parent's, and the floor can keep a child while pruning the parent out entirely. Read each value as that key's own measured cost.

```sql
SELECT key AS field_path, value::numeric AS ms
FROM boxel_index i
CROSS JOIN LATERAL jsonb_each_text(i.diagnostics->'hydrateFieldsMs')
WHERE i.url = '<card-url>' AND i.type = 'instance'
ORDER BY value::numeric DESC;
```

A hot path here is a field whose deserializer is doing real work: a field whose serializer parses something expensive, or a field override whose `adoptsFrom` pulled another module (that module also shows in `moduleEvaluationsMs`). A hot key under a plural field's path is the per-item cost **summed over the items**, so it reads high on a wide `containsMany` of cheap items as readily as on a few expensive ones — divide by the item count before calling it a slow deserializer. A large `hydrate` with **no** entries is a wide-but-cheap card, which is a card-shape problem, not a single-field bug.

**Step 5 — `storeSettle` dominant: what the settle waited on.**

```sql
SELECT sw->>'kind' AS kind, sw->>'target' AS target, (sw->>'ms')::numeric AS ms
FROM boxel_index i
CROSS JOIN LATERAL jsonb_array_elements(i.diagnostics->'storeSettleWaits') AS sw
WHERE i.url = '<card-url>' AND i.type = 'instance'
ORDER BY ms DESC;
```

`kind` picks the follow-up: `card` / `file` are link-target document loads — one slow entry is one slow target (the target's own realm, or Mode G if it resolves through a `_search`); many moderate entries are a wide fan-out that loads concurrently, so the wall cost is nearer the worst entry than the sum. `kind: 'query'` is a query-backed field resolving during hydration, and `target` names it as `<cardId>#<fieldName>` — those go through `_search`, so Mode G's server-side stage breakdown applies. An **eager** query field is the usual reason a card with no slow links still has a large `storeSettle`.

Loads run concurrently, so entries overlap in time; read each `ms` as that load's own span.

**Step 6 — separate a cold graph from an expensive card.** The same card indexed twice tells you which it is. Within one job, the first card of a type pays `deriveType` for the whole graph and every later card of that type pays almost none; a realm whose _every_ instance carries a large `deriveType` is not paying a cold-start cost. Order a realm's rows by `writeSeq` within one `invalidationId` and read `deriveType` down the list:

```sql
SELECT
  (diagnostics->>'writeSeq')::int                        AS seq,
  url,
  (diagnostics->'buildModelMs'->>'deriveType')::numeric  AS derive_ms
FROM boxel_index
WHERE diagnostics->>'invalidationId' = '<id>'
  AND type = 'instance'
ORDER BY seq;
```

A few large values at the top decaying to near-zero is a warming graph (healthy). A flat line is a graph being rebuilt per visit (Mode F).

### What Mode N can't tell you

- **Nothing below the module or field grain.** A hot module's evaluation is one number; what inside it is slow (template compile vs. top-level side effects) is Mode H territory.
- **The stage a stall is IN is absent, not zero.** A stage's bucket is stamped when the stage closes, so a render that timed out mid-build reports the stages it finished and nothing for the one it was in — `renderStage` and `stageAgeMs` name that one. The two together still account for the whole build.
- **A fused visit's build isn't in the `meta` bucket.** On a fused pass the isolated render triggered the model build, so `buildModelMs` explains `renderFormatsMs.card.isolated`, not `indexRoutesMs.card.meta`. The stage numbers themselves are per-visit and read the same way.
- **A successful split-pipeline html visit reports none of this.** These fields ride out on the `render.meta` payload, and a `prerender-html` visit never runs that route — so a successful one leaves its model build inside `renderFormatsMs.card.isolated` unattributed. Read the same card's `boxel_index` row instead: same module graph, same tab. A **timed-out** html visit is the exception — the timeout capture reads the stages out of the page, so `prerendered_html.diagnostics` does carry `buildModelMs` (and `hydrateFieldsMs`) there.
- **A non-timeout error row carries no build breakdown.** The stages are assembled when the build completes and the timeout capture is the only other producer, so a row that errored some other way has neither.
- **The bounded lists drop the tail.** Entries below the floor (or beyond the slowest 20) aren't persisted; the stage totals still carry it, so the un-itemized remainder is the difference.
- **A row can predate the instrumentation.** Absence means "not measured", not "fast" — check `indexedAt` against when the realm was last reindexed.

### The same module cost shows up in the live app

`deriveType` is the module graph load, and an interactive card load pays for the same graph in the browser. When a realm is slow to index **and** its cards are slow to open, that is one cause with two symptoms, not two problems: the `client-perf-diagnosis` skill reads the browser half (`card-load` settle time and the `server-request` / `deserialize` events under it) from the same modules. Chase the module once — a fix to a heavy `.gts` in the realm's common ancestry moves both numbers.

## Mode O — a pass re-visited cards because a peer committed

**When to use this mode.** An index job's `phaseTimings` carry `validationRounds`, its rows carry `diagnostics.validationRound`, an `incremental-index` job appeared that no write published, or you want to know what two overlapping index passes of one realm did about each other.

**What happens at commit.** A pass computes its fan-out from the committed state it was set up against. A peer pass of the same realm that commits while it runs can leave it stale, so every from-scratch and incremental pass checks its peers before it commits. Under the realm's commit lock, when `realm_generations.current_generation` is past the generation the pass last validated against (its base, at first), it reads the peers' `realm_index_commits` rows since then. Their `urls` are the set the check compares against. A `NULL` list, or a generation with no ledger row inside the range, reads as every URL in the realm.

- **Revisit** is the pass's own URLs that a peer committed, plus the ones whose staged `deps` name something a peer committed. The pass read those against what the peer has since replaced.
- **Extend** is the peer-committed URLs outside the pass whose production `boxel_index.deps` name one of the pass's URLs. The peer rendered them against the pass's pre-commit state. A row that already depended on the pass when it began is in its fan-out already, so what this finds is a dependency the peer's commit introduced.

If either set is non-empty and fewer than 3 rounds have run, the transaction rolls back having written nothing, and the round does four things:

1. It extends the pass to Extend and their dependents, through the same fan-out `invalidate()` runs.
2. It puts every URL it will re-visit back to a tombstone over the row production holds now, so a file a peer deleted stays deleted if the re-visit reads nothing.
3. It picks up any loader epoch minted since the pass read one. A pass that minted its own takes a fresh one instead.
4. It re-visits, then re-announces to the pass's `prerender_html` job every URL it re-visited, as an update, plus the render-only dependents the round added. When the loader epoch moved it re-announces every URL of the pass. A URL the pass deleted and a peer wrote back is re-announced as an update, so the job does not tombstone the live card's HTML.

Each round re-visits under a render scope of its own (`<realm-url>@<job-id>~<round>`). A prerender tab reuses what it read under one scope without reading it again (link documents, resident instances, in-render search results), so a new scope is what makes every tab the round lands on read the peer's commit rather than what the pass cached before it.

Then the commit runs again and checks the peers that committed during the round. After 3 rounds that still find something stale, the commit goes ahead anyway. In the same transaction it inserts a follow-up `incremental-index` job for the URLs still stale, taking the lane (`concurrency_group` and `lane_family`), `priority` and `initiated_by` of the pass's own job row. The follow-up carries no `coalescedCallers`, so no write waits on it, and it announces its own pass when it lands: an incremental index event through the worker's event bridge, and `NOTIFY realm_index_updated`.

Batches that cannot re-visit never check: the setup-phase error recording, the worker's failed-entry marking, a copy, and `prerender_html` jobs. A peer commits during a pass when another writer's pass of the realm, in its own writer lane, finishes first; a pass that no peer committed beside skips the check, and the validation fields are absent from its `phaseTimings`. One writer's own passes in their own lane run in order, so they never validate against each other. A writer's fan-out lane (`…#user:<id>#fan-out`) runs beside it, though: a module pass, or the dependents a data pass left (`dependentsJobId` below), commits there while the writer's next save commits in their own lane, and the two validate against each other as two writers' passes do.

**Where it is recorded.**

- `jobs.result.phaseTimings`, present only when a check ran:
  - `validationMs`: the checks plus every round's extension and re-visit. `swapMs` excludes it.
  - `validationRounds`: how many times the commit rolled back. `0` means peers committed during the pass but touched nothing it read.
  - `revisitCount`: URLs re-visited, summed across rounds.
  - `extendCount`: peer-committed URLs extended to, summed across rounds.
  - `followUpJobId`: present when the rounds ran out.
- `jobs.result.phaseTimings.dependentsJobId` and `leftDependents`, present whether or not a check ran: a pass in a writer's own lane whose change reached more index dependents than `WRITER_PASS_DEPENDENTS_LIMIT` indexed only its changed files, and its commit enqueued `dependentsJobId` in the writer's fan-out lane over the `leftDependents` it left. That job carries them in `args.dependents`, with empty `args.changes`.
- `boxel_index.diagnostics.validationRound` on every row a round wrote, tombstones included, alongside the pass's `passId`.
- The ledger row the pass commits lists the extended URLs in `urls`. `base_generation` stays the generation it was set up against.
- The `index-writer` logger writes one `info` line per round (`commit of <realm> rolled back for N peer commit(s) through generation G: re-visiting …`) and a `warn` when the rounds run out (`… enqueued follow-up job <id> to re-index them`, or `… no follow-up job to re-index them` under SQLite).

```sql
-- Index jobs whose commit checked peer commits, newest first.
SELECT id,
       job_type,
       (result->>'baseGeneration')::int                      AS base_generation,
       (result->>'generation')::int                          AS generation,
       (result->'phaseTimings'->>'validationRounds')::int    AS rounds,
       (result->'phaseTimings'->>'revisitCount')::int        AS revisits,
       (result->'phaseTimings'->>'extendCount')::int         AS extends,
       (result->'phaseTimings'->>'validationMs')::int        AS validation_ms,
       (result->'phaseTimings'->>'followUpJobId')::int       AS follow_up_job
FROM jobs
WHERE (concurrency_group = 'indexing:<realm-url>' OR lane_family = 'indexing:<realm-url>')
  AND job_type IN ('incremental-index', 'from-scratch-index')
  AND result->'phaseTimings' ? 'validationRounds'
ORDER BY id DESC
LIMIT 20;

-- The peers one pass checked against: every commit between its base and its
-- own generation.
SELECT c.generation, c.job_id, c.full_realm, c.urls
FROM realm_index_commits me
JOIN realm_index_commits c
  ON c.realm_url = me.realm_url
 AND c.generation > me.base_generation
 AND c.generation < me.generation
WHERE me.realm_url = '<realm-url>'
  AND me.job_id = <job-id>
ORDER BY c.generation;

-- The rows that pass re-visited, by round. The pass id is on its ledger row.
SELECT url, type, (diagnostics->>'validationRound')::int AS round, is_deleted
FROM boxel_index
WHERE realm_url = '<realm-url>'
  AND diagnostics->>'passId' = '<pass-id>'
  AND diagnostics ? 'validationRound'
ORDER BY round, url;

-- Follow-up jobs: incremental passes that no write published.
SELECT id, status, concurrency_group, lane_family, args->'changes' AS changes, created_at
FROM jobs
WHERE job_type = 'incremental-index'
  AND (concurrency_group = 'indexing:<realm-url>' OR lane_family = 'indexing:<realm-url>')
  AND jsonb_array_length(args->'coalescedCallers') = 0
ORDER BY id DESC
LIMIT 20;
```

**Reading it.**

- **`rounds = 0` with a `validation_ms`**: peers committed during the pass but nothing they committed was read by it. The cost is the check alone, a few queries under the commit lock.
- **`rounds ≥ 1`**: compare `revisits` against the pass's size. A round re-visits only what the peers touched, so a round as large as the pass means a peer's commit listed no URLs (a full-realm pass, or one too wide to list), and the pass read that as touching everything.
- **`rounds = 3` with a follow-up job**: peers kept committing over the same cards for the whole pass. If a follow-up itself reaches the cap and enqueues another, something is rewriting those cards faster than a pass completes.
- **Two `prerender_html` jobs naming the same pass id in `spawningIndexPasses`**: the pass re-announced after a round, and its first job had already been claimed, so the two did not merge. A round re-announces the URLs it re-visited, and every URL of the pass when the loader epoch moved.

### What Mode O can't tell you

- **Query-backed fields.** A query's matches are not recorded in `deps`, so a row whose query results a peer's commit moved is neither re-visited nor extended to. The next pass that reaches the row corrects it. A row a round does re-visit can still read a query's results from before the peer's commit, because the job-scoped search cache keys an in-render `_search` on the job, not on the index state it read.
- **Render-only edges.** Extend reads `boxel_index.deps`, not `prerendered_html.deps`, so a peer row whose HTML, but not its index row, came to depend on the pass is not extended to. The peer's `prerender_html` job waits only on the peer's own pass, so it can render that row against this pass's cards before this pass commits, and the row's HTML stays stale. Neither the check nor the reconcile sweep, which compares the HTML row's generation with the index row's, catches it. The next pass that reaches the row corrects it.
- **Which peer caused which re-visit.** A check reads every peer commit since the last one together. Join the re-visited URLs against the peers' `urls` (the second query) to attribute them.
- **The wall of one round.** `validationMs` is the total across checks and rounds, and the per-round `info` line carries the round's size, not its duration.

## Mode P — a save waited in the queue

**When to use this mode.** A save was slow, and its index wait (`awaitIndex` on the write path) is most of the time. That wait has two parts: how long the save's index pass sat in the queue before a worker claimed it, and how long the pass then ran. They need different fixes. A long run is Mode B / Mode K territory. A long queue wait means something else in the realm's lanes held the pass back, and the question becomes whose work that was: the same writer's earlier pass (self-contention, which coalescing and per-writer lanes do not remove) or another writer's (the case per-writer lanes exist for).

### How a realm's lanes are claimed

A job runs in a lane, its `concurrency_group`. Lanes group into **lane families** (`jobs.lane_family`), and a realm's index lanes are one family named `indexing:<realm-url>`; its prerender-html lanes are another, `prerender-html:<realm-url>`.

- **Exclusive work** runs in the group named for the family. So does every job published without a family (`lane_family IS NULL`), which is how from-scratch and scoped-css-gc are published.
- **Writer lanes** are groups of their own inside the family, and record the family in `lane_family`. Every incremental pass runs in one: `indexing:<realm-url>#user:<matrix-id>` for a write someone made, `indexing:<realm-url>#owner` for work nobody initiated (a file-watcher echo, system work). A platform rewrite is the exception: it names the platform as its writer (see below). One writer's passes share a lane, so they coalesce and run in order; different writers' passes run side by side and are never coalesced.
- **A `prerender_html` job follows the lane of the index pass that spawned it** into the `prerender-html:<realm-url>` family: an incremental pass's render runs in the same writer's `#user:` / `#owner` lane there, and a from-scratch pass's render, like a reconcile repair, is that family's exclusive work. The bulk-write render hold names the writing user's render lane and ends when that writer's own indexing settles, so it delays that writer's renders only.
- **Two render jobs of one realm can render the same card at once.** The swap keeps the higher stamp (the live index generation the job adopted once its spawning passes committed), and a job reuses its spawning pass's render scope only when the ledger shows nothing else committed around that pass. Otherwise it renders under its own scope and reads everything afresh; the `index-perf` debug line `renders under its own scope: the realm moved around spawning job <id> (read <base>, committed <gen>, adopted <gen>)` says which.

**A platform rewrite's passes** (`Realm.rewriteFiles`, which a worker job reaches with a `rewrite-realm-files` worker request) are incremental passes nobody asked for, over files the platform changed. Recognize one by all of these together:

- `jobs.initiated_by` is `["boxel-system"]`, and the lane is `indexing:<realm-url>#user:boxel-system`, or `…#user:boxel-system#fan-out` when the rewrite changed a module. It never coalesces with a person's pass.
- `priority` is `1` (system-initiated), and its `prerender_html` job runs at `0` in the `#user:boxel-system` lane of the `prerender-html:` family. In the base realm the index pass is at `10`, as all of that realm's system-initiated indexing is (`systemInitiatedIndexPriority`), and its render is still at `0`.
- It sends no realm events, so a browser with the card open shows the old render until something else reloads it. That is expected, not a lost event. A code-mode tab with a rewritten file open also keeps its old copy. The realm answers the next save from it with a 412, and the tab asks whether to load the newer version or save over it, so a 412 on a source write after a rewrite is expected too.
- The realm's history has a revision by `boxel-system` on channel `system` at the time the job was created.

Such a pass can wait hours behind a system-tier backlog such as a full reindex. No user write's read gate waits for it beyond its module definition phase, so until it lands an operation's program reads the values its dependents were indexed with before the rewrite. Once claimed, though, it holds one of the realm's two writer slots like any running pass, for the whole fan-out when the rewrite changed a module, so it can lengthen a save's queue wait.

The claim query applies these rules (`PgQueueRunner.processJobs`):

1. One job at a time per lane.
2. Exclusive work runs alone: it waits for every running member of its family, and every member waits for it.
3. Writer lanes of one family run side by side, at most two at once. While an older exclusive job of the family is pending, they run one at a time (the one-lane cap).
4. A writer job does not start ahead of an older pending exclusive job of its family at the writer's priority tier or above (the barrier). The tiers are user-initiated (priority 9 and up) and system (below 9).
5. Below the writer's tier there is no barrier. A high-priority worker never claims a system-tier job, so a user save queued after its realm's system-tier from-scratch pass (or after that pass's own render, in the `prerender-html:` family) is claimed straight past it. The one-lane cap makes the family empty between passes, but the pass starts only if an all-priority worker scans during one of those gaps. A writer's completion wakes idle workers for that. The worker that ran the finished pass, though, is claiming again the moment it commits, and it takes the realm's next queued save. So nothing bounds the pass's wait while the realm keeps saving, and a pause in the realm's saves is what lets it in. A save waits behind an exclusive job only at its own tier; a system-tier from-scratch pass can wait behind a busy realm's saves.

A claim hold (`job_claim_holds`) naming a family holds every lane in it. A hold naming a writer lane holds that lane alone.

Every lane query here selects the family with `concurrency_group = F OR lane_family = F`. Selecting the group alone reads one writer's lane, so the other writers' passes drop out of "who held it" and the realm reads as uncontended.

### Where the numbers live

- **`jobs.result.queueClaim`**: `{ queueWaitMs, concurrencyGroup, laneFamily }` on every index job (`from-scratch-index`, `incremental-index`) and `prerender_html` job the queue claimed. `queueWaitMs` runs from the job's `created_at` to the claim of the attempt that ran, on the database clock. Absent on a job from a worker predating it.
- **`jobs.result.phaseTimings.totalMs`**: the pass's own run.
- **`diagnostics.queueClaim`** on every row the pass wrote, in `boxel_index` and `prerendered_html`: the same object, so a card's row names the wait of the pass that last wrote it without a join to `jobs`. It is on the `diagnostics` column only. An error row's `error_doc.diagnostics` copy leaves it out, because that copy is served to whoever reads the broken card, and a writer lane's group names the user whose pass wrote the row.
- **The worker's `queue` log line** at `info`: `starting job <id> (type=… priority=… group=… family=…) after <n>ms in queue`.
- **The `[indexing-progress]` log lines** at `info`: `event=started` and `event=finished` carry `lane=<concurrency_group>`, so a job's progress lines say whose pass it is without a join to `jobs`.

`queueWaitMs` is measured from the job's creation. A publish that coalesced into a pending job later waited less than that. Read a coalesced caller's own wait from its request log (the `enqueue` / `awaitIndex` split on the write path) instead.

### Step 1: split one save's wait

Start from the card the save wrote:

```sql
SELECT url,
       diagnostics->'queueClaim'                      AS queue_claim,
       (diagnostics->>'indexedAt')::bigint           AS indexed_at,
       diagnostics->>'passId'                        AS pass_id
FROM boxel_index
WHERE url = '<card-url>.json' AND type = 'instance';
```

Then the pass's job, through its ledger row:

```sql
SELECT j.id,
       j.job_type,
       j.initiated_by,
       (j.result->'queueClaim'->>'queueWaitMs')::bigint   AS queue_wait_ms,
       (j.result->'phaseTimings'->>'totalMs')::bigint     AS own_run_ms,
       j.result->'queueClaim'->>'concurrencyGroup'        AS lane,
       j.result->'queueClaim'->>'laneFamily'              AS lane_family
FROM realm_index_commits c
JOIN jobs j ON j.id = c.job_id
WHERE c.realm_url = '<realm-url>' AND c.pass_id = '<pass-id>';
```

A `queue_wait_ms` far above `own_run_ms` says the save paid for the queue, not for its own pass.

### Step 2: who held it — blocked by self or by another writer

For each pass in a window, the jobs of the same family that held a worker while it waited, and whether each shares a writer with it. `initiated_by` is a set, since a pass carries every writer that coalesced into it; a blocker counts as **self** when the two sets share a writer, or when neither names one (both read as the realm owner).

```sql
WITH family_jobs AS (
  SELECT j.id, j.job_type, j.concurrency_group, j.initiated_by, j.created_at,
         COALESCE(j.lane_family, j.concurrency_group)                      AS family,
         (j.lane_family IS NULL OR j.lane_family = j.concurrency_group)  AS exclusive,
         r.created_at                                                     AS claimed_at,
         r.completed_at                                                   AS finished_at
  FROM jobs j
  JOIN LATERAL (
    SELECT created_at, completed_at FROM job_reservations
     WHERE job_id = j.id AND completion_reason = 'completed'
     ORDER BY id DESC LIMIT 1
  ) r ON true
  WHERE (j.concurrency_group = 'indexing:<realm-url>' OR j.lane_family = 'indexing:<realm-url>')
    AND j.created_at > NOW() - INTERVAL '1 day'
),
waits AS (
  SELECT p.id, p.initiated_by, p.concurrency_group,
         EXTRACT(EPOCH FROM (p.claimed_at - p.created_at)) * 1000  AS wait_ms,
         EXTRACT(EPOCH FROM (p.finished_at - p.claimed_at)) * 1000 AS own_run_ms,
         b.id AS blocker_id,
         b.job_type AS blocker_type,
         CASE
           WHEN b.exclusive THEN 'exclusive work'
           WHEN b.concurrency_group = p.concurrency_group THEN 'own lane'
           ELSE 'another writer lane'
         END AS held_by,
         (b.initiated_by IS NULL AND p.initiated_by IS NULL)
           OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(p.initiated_by) u
                       WHERE b.initiated_by ? u.value)                AS same_writer
  FROM family_jobs p
  JOIN family_jobs b
    ON b.family = p.family
   AND b.id <> p.id
   AND b.claimed_at < p.claimed_at      -- the blocker had a worker first
   AND b.finished_at > p.created_at     -- and still held it after this pass was enqueued
  WHERE p.job_type = 'incremental-index'
)
SELECT id,
       round(wait_ms)                                  AS wait_ms,
       round(own_run_ms)                               AS own_run_ms,
       round((wait_ms / NULLIF(own_run_ms, 0))::numeric, 1) AS tax_ratio,
       bool_or(same_writer)                            AS blocked_by_self,
       bool_or(NOT same_writer)                        AS blocked_by_other,
       array_agg(DISTINCT held_by)                     AS held_by,
       array_agg(blocker_id ORDER BY blocker_id)       AS blockers
FROM waits
GROUP BY id, wait_ms, own_run_ms
ORDER BY wait_ms DESC
LIMIT 50;
```

Passes that never waited behind anything have no blocker and drop out of the join. Count them separately (the same `family_jobs` rows with no overlapping blocker) to score what share of passes waited at all.

### Reading it

- **`held_by = {exclusive work}`**: a job in the family's exclusive lane held the pass: a from-scratch, copy or GC job, or the follow-up a from-scratch pass left behind. Exclusive work runs alone, so every writer lane waits for it.
- **`held_by` includes `own lane`**: the same writer's earlier pass, in its own writer lane. A writer's own passes stay serial by design, so read-your-writes holds. Coalescing is what shortens these.
- **`held_by = {another writer lane}`** with two writer lanes running: the family was at its cap of two concurrent writer lanes. With one writer lane running and an exclusive job of the family queued (not running) since before the pass was enqueued: the one-lane cap. The writers took turns so the family could empty for the exclusive job.
- **A long wait with an exclusive job queued, not running, between the pass's enqueue and its claim, and no other writer lane running**: the barrier. The pass was a writer job and waited for an older exclusive job of its family, at the pass's own tier or above, to run first. A user save behind a system-tier from-scratch pass is not held this way. If one waited long with such a pass queued, look for the one-lane cap instead.
- **`tax_ratio`** is the wait as a multiple of the pass's own run. A cheap save with a high ratio is the one a user notices.

### Step 3: score fairness per writer

Fairness asks how much of a writer's index time went to waiting on someone else's pass. A pass is **blocked** when another pass of the family was claimed and unfinished when it was enqueued, and the block is **cross-writer** when that pass shares no writer with it. Fairness = 1 − Σ cross-writer wait ÷ Σ (wait + run), per writer and for the family. 1.0 means no writer's time went to another writer's work.

```sql
WITH family_jobs AS (
  SELECT j.id, j.job_type, j.initiated_by, j.created_at,
         r.created_at   AS claimed_at,
         r.completed_at AS finished_at
  FROM jobs j
  JOIN LATERAL (
    SELECT created_at, completed_at FROM job_reservations
     WHERE job_id = j.id AND completion_reason = 'completed'
     ORDER BY id DESC LIMIT 1
  ) r ON true
  WHERE (j.concurrency_group = 'indexing:<realm-url>' OR j.lane_family = 'indexing:<realm-url>')
    AND j.created_at BETWEEN '<window-start>' AND '<window-end>'
),
passes AS (
  SELECT p.id,
         COALESCE(p.initiated_by::text, '(owner)')                  AS writer,
         EXTRACT(EPOCH FROM (p.claimed_at - p.created_at)) * 1000  AS wait_ms,
         EXTRACT(EPOCH FROM (p.finished_at - p.claimed_at)) * 1000 AS own_run_ms,
         EXISTS (
           SELECT 1 FROM family_jobs b
            WHERE b.id <> p.id
              AND b.claimed_at <= p.created_at   -- claimed at enqueue
              AND b.finished_at > p.created_at   -- and unfinished
              AND NOT ((b.initiated_by IS NULL AND p.initiated_by IS NULL)
                       OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(p.initiated_by) u
                                   WHERE b.initiated_by ? u.value))
         ) AS blocked_by_other
  FROM family_jobs p
  WHERE p.job_type = 'incremental-index'
)
SELECT writer,
       count(*)                                   AS passes,
       count(*) FILTER (WHERE blocked_by_other)   AS blocked_by_other,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY wait_ms)
               FILTER (WHERE blocked_by_other)::numeric)     AS blocked_wait_p50_ms,
       round((1 - COALESCE(sum(wait_ms) FILTER (WHERE blocked_by_other), 0)
                  / NULLIF(sum(wait_ms + own_run_ms), 0))::numeric, 3) AS fairness
FROM passes
GROUP BY ROLLUP (writer)
ORDER BY writer NULLS LAST;
```

The `NULL` writer row is the family as a whole. With writer lanes, a pass enqueued during another writer's pass still counts as blocked, but it is claimed at once, so its wait, and its weight in the score, stay near zero; what remains is its share of the commit lock (see `commitLockWaitMs` in [Mode K](#mode-k--the-index-jobs-between-visit-wall-non-render-overhead)). A cheap writer scoring well below 1 while another writer's long passes run means those passes are holding it: check `held_by` in Step 2 for exclusive work, the two-writer-lane cap, or the one-lane cap a queued exclusive job imposes. Score the `prerender-html:<realm-url>` family the same way to see the render side.

### What Mode P can't tell you

- **A coalesced caller's own wait.** `queueWaitMs` is the job's wait from its creation, and a later publish that merged into it waited less. The request log's `enqueue` / `awaitIndex` split has the caller's.
- **Waits behind other realms.** The query reads one family. A pass whose family was idle but which still waited was held by worker capacity: every worker busy with other realms' work. The `queue` log's starting-job lines across all groups show that.
- **Holds.** A claim hold leaves no row once it is released. A pass held by one waited with no blocker in this query. `job_claim_holds` shows live holds only.

## Mode Q — the indexing an automation run's commit caused

An automation run's writes land as one commit, and that commit's indexing is charged to the run's identity as a `run_indexing` ledger charge (see the `pricing` skill). Every job the commit causes carries the run in its args as `runIndexing`: `{ runId, workerProcessSeconds, prerenderTabSeconds }`, the run's `automation_runs` id and the usage the jobs before it measured. Usually that is one `incremental-index` job and the `prerender_html` job it spawns. A commit that writes a module and then instances runs two index passes, the first for the module alone. The last job the commit causes adds its own measurement and charges the total: the render job, or the index pass when it left nothing to render. A `prerender_html` job with no changes is one the realm enqueued only to charge a run whose passes left nothing to render.

A run's jobs never coalesce with another write's, in either direction, so every row they write belongs to that run's commit. Work a peer's commit causes (Mode O) is left out of the measurement: the validation rounds that re-visit rows a peer left stale (the pass's `phaseTimings.validationMs`, and the renders made in them), and the follow-up pass a commit enqueues for what is still stale, which carries no run. A URL a round adds to the run's render set is rendered by the run's render job and counted there. A run that wrote only files identical to what was stored causes no job and no charge.

### Finding a run's jobs

```sql
-- Every job a run's commit caused, oldest first, with what each was handed.
SELECT j.id, j.job_type, j.status, j.created_at,
       j.args->'runIndexing' AS run_indexing,
       j.result->'chargedRunIndexing' AS charged,
       jsonb_array_length(j.args->'changes') AS changes,
       j.result->'phaseTimings' AS phase_timings
FROM jobs j
WHERE j.args->'runIndexing'->>'runId' = '<run id>'
ORDER BY j.id;
```

The job ids lead to everything else in this skill: the rows each pass wrote (`boxel_index.diagnostics->>'jobId'`, Mode B), its phase breakdown (Mode K) and its queue wait (Mode P). The last job's `charged` is exactly what its charge priced: what it was handed plus what it measured itself. To check it against the charge, read the charge's usage as the `pricing` skill shows: `worker_process_seconds` should exceed the last job's carried `workerProcessSeconds`, and `prerender_tab_seconds` its carried `prerenderTabSeconds`.

### What the measurement covers

- **Worker time** is each job's wall clock from the start of its task to its charge or hand-off, including the wait on its permissions read and, for a render job, the wait on its spawning pass's commit. An index pass leaves out its `validationMs`.
- **Tab time** is each render's own measure, `renderElapsedMs` from the render's diagnostics, summed over every render the job made through its own prerenderer: the card and file visits, and the module renders the pass asks for itself. A render without one counts its `totalElapsedMs` (which includes the wait for a tab), and one without that counts the time its call took.
- **Not counted:** the module renders that fill the shared definition cache when a pass or a render looks up a type it hasn't cached. Those are made by the definition lookup, or by the prerender server for a render in progress, on prerenderers the job doesn't own, and the cache they fill serves every later reader. A run that writes modules is charged for the worker time it spent waiting on them, but not their tab time.

### When a run has no `run_indexing` charge

The worker logs every outcome on the `worker` channel:

Each line starts with the run's tag, `[automation-run] automation=<id> run=<id> …` (just `run <id>` when the run's row couldn't be read for it), and ends with the realm, the payer and the measured seconds:

- `<tag> indexing charged in <realm> for <payer> (…): charged` / `already-charged`: written, or written by an earlier attempt of the job.
- `<tag> indexing charged … : nothing-to-charge`: the payer's balance held nothing to draw on, so no row was written.
- `<tag> indexing could not be charged … : no-prices`: the worker's pricing check failed (see the `pricing` skill); `… : no-payer`: the run's `acts_as` has no `users` row.
- `not charging the indexing of run <id> …: this worker writes no metered charges`: the worker was started without metered charges, so it charges no run.
- `not charging the indexing of run <id> …: the run no longer exists`: the run row was deleted, with its realm, before the commit's indexing finished.
- `failed to charge the indexing of run <id>`: the charge kept throwing through its retries. The index pass is not run again for it. The job's `charged` result still holds the usage, so the run can be charged by hand at the pricing version the worker logged.
- `failed to enqueue deferred prerender_html job … which would have charged the indexing of run <id>` (realm server, `realm` channel): a commit whose index passes left nothing to render couldn't queue the job that charges the run. The line carries the run's measurement.

A run whose last job failed or never ran has no charge either: check the jobs query above for a job that isn't `resolved`.

## Mode R — inside the meta step and the index read

**When to use this mode.** A pass is slow, and Modes J, K, L and N leave a large part of each visit unnamed: `indexRoutesMs.card.meta` is much bigger than everything its host-side fields name, or `indexVisitClientMs.read` is tens of milliseconds while the realm's `realm:requests` line for the file shows a few. Both gaps can grow with a card's dependency count, because the deps list travels in the meta payload. This mode names the pieces of both.

### The meta step, from the prerender server's side

`metaStepMs` splits the `card.meta` bucket into the runner's sub-steps, each timed around its own span:

| Sub-step      | What runs                                                                                                                                                               | Reading when it dominates                                                                                                                                                                                                                                             |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transition`  | The CDP call asking the page to enter `render.meta` with the card's id, nonce and options.                                                                              | The call returns once the router has started the transition synchronously: route recognition and the hooks up to their first `await` run inside it. A large value is a busy main thread or the synchronous part of route resolution.                                  |
| `transition2` | `renderMeta`'s own transition request.                                                                                                                                  | Same as `transition`.                                                                                                                                                                                                                                                 |
| `routeWait`   | Waiting until the page's URL names this render's meta route. The parent model build and the meta hook run here.                                                         | Compare with `routerToModelMs + metaModelMs`. The excess is the time between the hook resolving and the wait noticing it: rendering the payload into the page plus the wait's polling interval. The wait polls on animation frames, which a background tab throttles. |
| `settle`      | The page's load-stability loop after the route resolved. `metaSettle` gives its passes and its two waits, and `gaveUp` when loads were still starting at its last pass. | `metaSettle.frameWaitMs` near `settle` means frame waits; a large `storeLoadMs` means in-flight loads.                                                                                                                                                                |
| `captureWait` | Waiting for `[data-prerender]` to report a terminal status.                                                                                                             | Also polls on animation frames, so read it like the route wait's excess.                                                                                                                                                                                              |
| `captureRead` | The CDP call reading the payload text out of the page.                                                                                                                  | Grows with `metaPayloadBytes`, which the deps list dominates.                                                                                                                                                                                                         |
| `parse`       | `JSON.parse` of the payload on the prerender server.                                                                                                                    | Grows with `metaPayloadBytes`.                                                                                                                                                                                                                                        |

Σ `metaStepMs` against `card.meta` leaves only the runner's own wrapping of the step (the timeout race and step bookkeeping), which should be a millisecond or two.

### The meta step, from the page's side

The meta route reports its own phases. `metaModelMs` is the hook from entry to return, and these sit inside it, each measured on its own: `cardApiLoadMs`, `readySettleMs`, `searchableLoadMs`, `searchDocMs`, `searchDocSettleMs`, `depsUnionMs`, `serializeMs`, `typesMs`, `brokenLinksMs`, `depsUnresolveMs` and, on a fused-capable host, `fileExtractMs`. What `metaModelMs` has left after them is the hook's un-itemized bookkeeping (pruning the timing lists, stripping relationship data), which should be small. `depsUnionMs` and `depsUnresolveMs` grow with `depsCount`.

`routerToModelMs` runs from the prerender server's transition request to the hook starting, read off the page's own clock: the server stamps `__boxelRenderStepStartedAt` in the same CDP call that requests the transition. On an index visit the parent `render` route builds the model in this span, so `routerToModelMs − Σ buildModelMs` is the router's own time to resolve the transition. It is absent when the step's transition carried no stamp.

### The read, from the worker's side

The visit loop reads files ahead of the visit rendering: a window of `INDEX_VISIT_READ_AHEAD` visits (default 6, `0` turns it off), which stops starting reads while the reads it holds unclaimed, in flight or finished, reach `INDEX_VISIT_READ_AHEAD_CHARS` characters of content (default 33,554,432). A read in flight counts the file's size recorded at write time, and its length once it finishes. So the read mostly runs while earlier visits render, and two walls describe it:

- `indexVisitReadMs.readStage` is the read's own wall, from its first request to its last lookup. `readAhead` is how long before the visit asked for the read it had started, and `readWait` is how long the visit then waited on it.
- `indexVisitClientMs.read` is the visit's critical-path wall: from asking for its read to sending the render request, which is `readWait` plus `prep` (building the render options) plus `realmInfoWait`. On a pass where read-ahead keeps up, `readWait` is 0 and `read` is roughly `prep`.
- `indexVisitReadMs.realmInfoWait` is how long the visit waited for the realm's info. The pass reads `_info` once for a round of visits and sends it with each card's source, so only the first visits can wait, for up to 5 s. A large value means the realm was slow to answer `_info`. It is absent for a visit that carries no card source: a file that isn't a card, or a card whose source is too long to send.

Inside `readStage`, `indexVisitReadMs` has the read's serial spans, each measured on its own: `fileRead` (the first read, every URL tried and every retried attempt), `reread` (only when the first read found no file: the re-reads through the realm's stale-view window), `createdAt` (`ensureFileCreatedAt`), `parse` (`JSON.parse` of the file) and `contentMeta` (`getContentMeta`). Their sum against `readStage` leaves the read's un-itemized bookkeeping: the URL setup before the first read, and the synchronous work between `parse` and `contentMeta`. A read made ahead that finds no file stops there and leaves its re-reads to its visit, so the pass's re-read budget is spent one visit at a time. The visit reads the file afresh before any wait, and its `reread` covers that read and any re-reads after it. Such a read's `readStage` also covers the time it sat unclaimed between the miss and the visit.

Inside `fileRead`, `fetchHeaders` and `fetchBody` are summed over the read's `fetches` HTTP requests, and `fetchMetadata` over the requests that served the file. `fetchMetadata` is dating the file from its response: a response with no last-modified header waits there on the realm's modification-time list, which the reader fetches once. `fetchHeaders` runs from the request leaving the worker to the response headers arriving. That covers the hop to the realm (through the load balancer on a deployed environment), any queueing before the realm-server dispatches the request, and the realm's handler up to its first byte. The realm's `realm:requests` `dur=` starts at the request-logging middleware and ends when the response finishes, so it leaves out everything before dispatch. A `fetchHeaders` far larger than the matching `dur=` therefore puts the time on the path to the realm or in the realm-server's event loop, not in the handler.

`loopLag` is how late a zero-delay timer set as the read began fired on the worker. A large value means the worker's own event loop was busy (the previous card's writes draining, for one) and the read waited on it.

### Step 1 — decompose one pass, bucketed by deps count

A job's rows are the `boxel_index` rows whose `indexedAt` falls in the job's run window: from its first reservation's `created_at` to `finished_at` plus a few minutes. `jobs.created_at` and the reservation timestamps are `timestamp without time zone` holding UTC.

```sql
WITH win AS (
  SELECT min(r.created_at) AS start_at, max(j.finished_at) + interval '5 minutes' AS end_at
  FROM jobs j JOIN job_reservations r ON r.job_id = j.id
  WHERE j.id = <job-id>
), rows AS (
  SELECT b.diagnostics AS d, jsonb_array_length(b.deps) AS n_deps
  FROM boxel_index b, win
  WHERE b.realm_url = '<realm-url>'
    AND b.type = 'instance'
    AND to_timestamp((b.diagnostics->>'indexedAt')::bigint / 1000) AT TIME ZONE 'UTC'
        BETWEEN win.start_at AND win.end_at
)
SELECT
  CASE WHEN n_deps < 200 THEN '<200' WHEN n_deps < 400 THEN '200-399' ELSE '400+' END AS deps,
  count(*) AS cards,
  round(avg((d->'indexRoutesMs'->'card'->>'meta')::numeric)) AS meta,
  round(avg(COALESCE((d->'metaStepMs'->>'transition')::numeric, 0)
    + (d->'metaStepMs'->>'transition2')::numeric)) AS transitions,
  round(avg((d->'metaStepMs'->>'routeWait')::numeric)) AS route_wait,
  round(avg((d->>'routerToModelMs')::numeric)) AS router_to_model,
  round(avg((d->>'metaModelMs')::numeric)) AS model_hook,
  round(avg((d->'metaStepMs'->>'settle')::numeric)) AS settle,
  round(avg((d->'metaStepMs'->>'captureWait')::numeric)) AS capture_wait,
  round(avg((d->'metaStepMs'->>'captureRead')::numeric
    + (d->'metaStepMs'->>'parse')::numeric)) AS capture_read_parse,
  round(avg((d->>'metaPayloadBytes')::numeric) / 1024) AS payload_kb,
  round(avg((d->>'depsUnionMs')::numeric + (d->>'depsUnresolveMs')::numeric)) AS deps_ms,
  round(avg((d->'indexVisitClientMs'->>'read')::numeric)) AS read,
  round(avg((d->'indexVisitReadMs'->>'fetchHeaders')::numeric)) AS fetch_headers,
  round(avg((d->'indexVisitReadMs'->>'fetchBody')::numeric)) AS fetch_body,
  round(avg(COALESCE((d->'indexVisitReadMs'->>'createdAt')::numeric, 0)
    + COALESCE((d->'indexVisitReadMs'->>'contentMeta')::numeric, 0))) AS index_lookups,
  round(avg((d->'indexVisitReadMs'->>'loopLag')::numeric)) AS loop_lag
FROM rows
GROUP BY 1
ORDER BY 1;
```

### Step 2 — check the reconciliation

Run with the same `win` and `rows` CTEs as step 1:

```sql
SELECT
  round(avg((d->'indexRoutesMs'->'card'->>'meta')::numeric
    - (SELECT sum(v::numeric) FROM jsonb_each_text(d->'metaStepMs') AS t(k, v)))) AS meta_unexplained,
  round(avg((d->>'metaModelMs')::numeric
    - COALESCE((d->>'cardApiLoadMs')::numeric, 0) - COALESCE((d->>'readySettleMs')::numeric, 0)
    - COALESCE((d->>'searchableLoadMs')::numeric, 0) - COALESCE((d->>'searchDocMs')::numeric, 0)
    - COALESCE((d->>'searchDocSettleMs')::numeric, 0) - COALESCE((d->>'depsUnionMs')::numeric, 0)
    - COALESCE((d->>'serializeMs')::numeric, 0) - COALESCE((d->>'typesMs')::numeric, 0)
    - COALESCE((d->>'brokenLinksMs')::numeric, 0) - COALESCE((d->>'depsUnresolveMs')::numeric, 0)
    - COALESCE((d->>'fileExtractMs')::numeric, 0))) AS hook_unexplained,
  round(avg((d->'indexVisitReadMs'->>'readStage')::numeric
    - (SELECT sum(v::numeric) FROM jsonb_each_text(d->'indexVisitReadMs') AS t(k, v)
       WHERE k IN ('fileRead', 'reread', 'createdAt', 'parse', 'contentMeta')))) AS read_unexplained,
  round(avg((d->'indexVisitClientMs'->>'read')::numeric
    - (d->'indexVisitReadMs'->>'readWait')::numeric
    - (d->'indexVisitReadMs'->>'prep')::numeric
    - COALESCE((d->'indexVisitReadMs'->>'realmInfoWait')::numeric, 0))) AS critical_read_unexplained
FROM rows;
```

Each `*_unexplained` should be a few milliseconds. One that isn't names the span to instrument next.

### What Mode R can't tell you

- **What the route wait's excess is made of.** The excess over `routerToModelMs + metaModelMs` lumps rendering the payload into the page with the wait's polling latency. Compare a foreground tab (a local repro) with the pooled tabs of a deployed prerender server to separate them.
- **Where in the hop `fetchHeaders` goes.** The load balancer's access log (`request_processing_time` vs `target_processing_time`) splits the hop from the realm-server's own time; the worker sees only the total.
- **A row written without these fields.** Absence means "not measured", not "zero"; reindex to populate.

## Mode S — the browser indexer's per-card cost and indexing outcomes

**When to use this mode.** Someone asks what a card costs to index, how long a write takes to become searchable, how long a full reindex takes, or whether HTML is falling behind the index. `indexVisit` is the browser indexer's per-card cost, the side a Node indexer's per-card cost compares against, and the outcomes measure the end-to-end experience. `boxel_index.indexer_version` says which indexer wrote a row (null for the browser's), so leave the rows that have one out of a browser cost.

### Where the numbers live

- **`boxel_index.diagnostics.indexVisitClientMs.indexVisit`**: the index visit's round trip as the pass waited on it, from sending the request to the prerender server to its response, the wait for a tab and the server's render included. One number per visit, shared by a card's `instance` and `file` rows. It covers the index visit alone, so on the split pipeline (Postgres) it equals `totalElapsedMs + indexVisitClientMs.renderRpc` whenever the client saw at least the server's time, and on the fused pipeline (the SQLite index) it leaves out the prerender-html visit that follows. A visit that threw records no row diagnostics, so it has none.
- **`jobs.result.phaseTimings.enqueueToCommitMs`** on `incremental-index` and `from-scratch-index` jobs: from the job's enqueue to the commit that made its rows queryable. It is `queueClaim.queueWaitMs` (database clock, enqueue to the claim of the attempt that ran) plus the task's run from its start to the commit (worker clock), so a retried job counts its failed attempts too. It ends when the commit's transaction completed, on the worker's clock. On an incremental a write published, it is the write's write-to-queryable latency; on a from-scratch it is the realm's full-reindex time, which ends when the realm is searchable on the new index; its HTML follows `indexCommitToHtmlMs` later on the spawned `prerender_html` job. Unlike `totalMs` it counts the queue wait and stops at the commit, before the pending-row cleanup.
- **`jobs.result.phaseTimings.indexCommitToHtmlMs`** on `prerender_html` jobs: from the latest `realm_index_commits.committed_at` among the job's spawning passes to the job's own commit of its HTML rows. The job is enqueued before its spawning pass commits, so this spans whatever ran after that commit: the rest of the queue wait, the rest of the pre-warm, the renders and the swap. The ledger stamps `committed_at` inside the index pass's transaction, before its generation update, so a wait on the realm's `realm_generations` row lands here rather than in the index job's `enqueueToCommitMs`. The two ends come from two workers' clocks, so clock skew shifts it, and a negative difference reads as 0.

Telemetry here carries URLs, type keys, counts and timings, never field values.

### The "Indexing speedup" dashboard

The "Indexing speedup" Grafana dashboard (uid `boxel-indexing-speedup`, in the Boxel Status folder) charts these numbers for the time range, limited by its Realm picker. Its first rows compare the shadow Node indexer (`node-index-diagnosis`); the rows in this table come after them, with the per-card cost last. The panels in the table run the queries in the steps below, so start there for a trend or a ranking, and come back to SQL to filter further or to drill into one job. Each panel answers one question:

| Row                      | Panel                                                | What it answers                                                                                                                        |
| ------------------------ | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Write to queryable       | Write-to-queryable latency (p50 / p95)               | How long a write takes to become searchable, bucketed by when its pass finished (Step 2).                                              |
|                          | Write-to-queryable latency by realm                  | Which realms wait longest, and how much of it is queue wait (`queue_p50`); hand a queue-bound realm to Mode P.                         |
| Full reindex             | Full reindex p50 / p95 (per realm), Realms reindexed | How long a realm's from-scratch pass takes to make it searchable, and how many realms were reindexed (Step 3).                         |
|                          | First enqueue to last commit                         | A fleet reindex's wall time, once the range is narrowed to that one wave.                                                              |
|                          | Full reindexes                                       | Each from-scratch job, slowest first, with its queue wait and visit loop; `job_id` feeds Mode K.                                       |
| Commit to prerender HTML | Commit-to-HTML latency (p50 / p95), by realm         | How far HTML trails the index, and which realms' HTML queues longest (Step 4).                                                         |
| Per-card browser cost    | Per-card cost (p50, p95, Cards measured)             | What one card costs the browser indexer, over the cards whose latest visit ran in the range (Step 1).                                  |
|                          | Per-card cost over time (p50 / p95)                  | Whether that cost is moving since the last full reindex, bucketed by `diagnostics.indexedAt`.                                          |
|                          | Per-card cost by realm                               | Which realms the browser indexer spends its time on: `total` is the sum of their cards' costs, and `errors` counts visits that failed. |
|                          | Per-card cost by definition                          | Which definitions cost the most, by `types->>0`, with the realms each appears in.                                                      |

The per-card panels read `boxel_index`, which keeps only each card's newest row: a card counts once, at its latest visit, and a card re-indexed after the range ends drops out of it. They filter and bucket on `diagnostics.indexedAt`, when that visit ran, because `indexed_at` also moves when a render-only dependent's row is re-stamped without a visit. A visit whose render failed or timed out is counted at the time it took, since the browser paid it; a timeout can move p95 and `total` on its own, so check `errors` first. A full reindex replaces every card's row, so the over-time chart starts at the last one, and visits during it include the fleet's wait for a tab.

### Step 1: per-card cost by realm and by definition

One row per visit: filter to `type = 'instance'` for cards (the `file` row repeats the same number), and to a window by `indexedAt`.

```sql
SELECT realm_url,
       count(*) AS cards,
       percentile_cont(0.5)  WITHIN GROUP (ORDER BY (diagnostics->'indexVisitClientMs'->>'indexVisit')::numeric) AS p50_ms,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY (diagnostics->'indexVisitClientMs'->>'indexVisit')::numeric) AS p95_ms
FROM boxel_index
WHERE type = 'instance'
  AND diagnostics->'indexVisitClientMs' ? 'indexVisit'
  AND (diagnostics->>'indexedAt')::bigint > (extract(epoch FROM now() - interval '1 day') * 1000)
GROUP BY realm_url
ORDER BY p95_ms DESC
LIMIT 20;
```

By definition, group on the card's own type, the first entry of `types`:

```sql
SELECT types->>0 AS definition,
       count(*) AS cards,
       percentile_cont(0.5)  WITHIN GROUP (ORDER BY (diagnostics->'indexVisitClientMs'->>'indexVisit')::numeric) AS p50_ms,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY (diagnostics->'indexVisitClientMs'->>'indexVisit')::numeric) AS p95_ms
FROM boxel_index
WHERE type = 'instance'
  AND diagnostics->'indexVisitClientMs' ? 'indexVisit'
GROUP BY 1
ORDER BY cards DESC
LIMIT 20;
```

A high `indexVisit` with a small `totalElapsedMs` puts the cost in transport and the prerender server's queueing (`renderRpc`); otherwise the render itself dominates, and Modes J, L and N say where inside it.

### Step 2: write-to-queryable latency per realm

Read incrementals that a write published: their result names the publishes in `coalescedCallers`. A commit's follow-up and a writer pass's dependents job carry none, and a pass that handed its work on records no `enqueueToCommitMs`.

```sql
SELECT j.args->>'realmURL' AS realm_url,
       count(*) AS passes,
       percentile_cont(0.5)  WITHIN GROUP (ORDER BY (j.result->'phaseTimings'->>'enqueueToCommitMs')::numeric) AS p50_ms,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY (j.result->'phaseTimings'->>'enqueueToCommitMs')::numeric) AS p95_ms,
       percentile_cont(0.5)  WITHIN GROUP (ORDER BY (j.result->'queueClaim'->>'queueWaitMs')::numeric) AS p50_queue_ms
FROM jobs j
WHERE j.job_type = 'incremental-index'
  AND j.status = 'resolved'
  AND j.result->'phaseTimings' ? 'enqueueToCommitMs'
  AND jsonb_array_length(coalesce(j.result->'coalescedCallers', '[]'::jsonb)) > 0
  AND j.finished_at > now() - interval '1 day'
GROUP BY 1
ORDER BY p95_ms DESC;
```

When the queue wait is most of it, Mode P says who held the pass. Otherwise the pass's own run is the cost, and Mode B / Mode K take over.

### Step 3: full-reindex time

Each realm's from-scratch pass records its own full-reindex time, up to the moment the realm is searchable on the new index. To include the realm's HTML, add the `indexCommitToHtmlMs` of the `prerender_html` job whose `result->'spawningIndexJobIds'` names the from-scratch job. A fleet reindex (a deploy's or `_full-reindex`) is the span from its first enqueue to its last commit:

```sql
SELECT count(*) AS realms,
       max(j.created_at + make_interval(secs => (j.result->'phaseTimings'->>'enqueueToCommitMs')::numeric / 1000))
         - min(j.created_at) AS fleet_wall,
       percentile_cont(0.5)  WITHIN GROUP (ORDER BY (j.result->'phaseTimings'->>'enqueueToCommitMs')::numeric) AS p50_realm_ms,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY (j.result->'phaseTimings'->>'enqueueToCommitMs')::numeric) AS p95_realm_ms
FROM jobs j
WHERE j.job_type = 'from-scratch-index'
  AND j.status = 'resolved'
  AND j.result->'phaseTimings' ? 'enqueueToCommitMs'
  AND j.created_at BETWEEN '<wave start>' AND '<wave end>';
```

### Step 4: the HTML channel's lag behind the index

```sql
SELECT j.args->>'realmURL' AS realm_url,
       count(*) AS jobs,
       percentile_cont(0.5)  WITHIN GROUP (ORDER BY (j.result->'phaseTimings'->>'indexCommitToHtmlMs')::numeric) AS p50_ms,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY (j.result->'phaseTimings'->>'indexCommitToHtmlMs')::numeric) AS p95_ms
FROM jobs j
WHERE j.job_type = 'prerender_html'
  AND j.status = 'resolved'
  AND j.result->'phaseTimings' ? 'indexCommitToHtmlMs'
  AND j.finished_at > now() - interval '1 day'
GROUP BY 1
ORDER BY p95_ms DESC;
```

A rising lag with flat render times (Σ `prerendered_html.diagnostics.totalElapsedMs` over the job's `type = 'file'` rows: a card's instance and file rows share one visit's diagnostics) means HTML jobs queue longer: read the job's `queueClaim` and the prerender-html lane in Mode P.

### Caveats

- **Absent means not measured.** Rows and jobs written before these fields existed have none, and neither does a job no queue claimed (`queueWaitMs` unknown).
- **`enqueueToCommitMs` measures from the job's own enqueue.** A publish that coalesced into the pending job later waited less, so a coalesced pass reports its earliest write. A pass that received a handoff (`args.receivedHandOff`) carries writes enqueued on the job that handed off, so it reports less than they waited.
- **`indexCommitToHtmlMs` measures from the latest spawning commit.** A job that merged several passes' render sets waited on each, and the earlier passes' HTML lagged more than the number shows. A job spawned from committed state (a reconcile repair) has no spawning pass and no number.

## Mode T — `indexer_version`: which Node indexer code an entry was built by

**Applies to:** stage 1 (shadow) of the indexing speedup. The Node definition builder keys its `modules` entries by it, and an index row Node computes carries it.

**What it is.** `indexer_version` is a 16-hex-character content hash of the code that shapes what the Node indexer writes. It covers every file under the paths in `INDEXER_VERSION_INPUTS` (`packages/runtime-common/indexer-version.ts`: today `packages/bxl/src`, the Module IR parser in `packages/runtime-common/module-ir`, the definition resolver in `packages/runtime-common/definition-resolver`, the `computeVia` translator in `packages/runtime-common/translator`, the platform's icon modules in `packages/boxel-icons/src/icons` and `packages/boxel-ui/src/icons`, whose markup resolved definitions hold, the code that shapes a Node entry in `packages/runtime-common/node-definitions/build-entry.ts`, the Node indexer in `packages/runtime-common/node-indexer` with the serializers it runs, and operation lowering with the files it takes its rules from), by repo-relative path and contents, plus the pnpm store entries (version, peers, patch) of the npm packages in `INDEXER_VERSION_PACKAGES` (today what bxl, the parser and the serializers import, such as `jstat`, `@babel/parser`, `ember-source` and `date-fns`) and what they depend on. A realm-server test (`indexer-version-test.ts`) fails when a file under an input imports code outside the inputs or a package not on that list, so the hash can't silently miss code the indexer runs. Operation lowering is the exception: its files are hashed (`INDEXER_VERSION_OPERATION_LOWERING`), but some of what they import isn't, and `INDEXER_VERSION_UNHASHED_IMPORTS` lists it. Nobody bumps it by hand. A deploy changes it only when one of those inputs changed; a deploy that touched none of them keeps it, so the entries keyed by it stay valid. It doesn't cover the code that turns a visit's result into `boxel_index` rows (`packages/runtime-common/index-runner` and `index-writer.ts`), which browser rows go through too: a deploy that changes what that code writes moves neither `indexer_version` nor `host_shell_generation`, and needs a full reindex. A release of `@cardstack/bxl` that only bumps its `package.json` version doesn't change it.

**Where it is stored.**

- **`modules.indexer_version`**, beside `modules.builder`. A `builder = 'tab'` row (built by rendering the module in a prerender tab) always has `''`. A `builder = 'node'` row carries the version of the code that built it. A process reads only entries of its own version, so after a deploy that changes the version each module gets a new entry on its next build (see "Entries the Node builder wrote" below).
- **`shadow_index.indexer_version`**, the version whose rows a shadow job compared with the browser's. The `node-index-diagnosis` skill says why a card's rows mismatched and at which path.
- **`boxel_index.indexer_version`** (and `boxel_index_pending`'s), on every row Node computed, a card's `instance` and `file` rows alike, in place of `host_shell_generation`. It is null on a row the browser rendered; [Start here](#start-here-which-indexer-wrote-the-row) reads the two columns together.

```sql
-- Which code built the definition cache's entries.
SELECT builder, indexer_version, count(*) AS entries
FROM modules
GROUP BY builder, indexer_version
ORDER BY builder, entries DESC;

-- A realm's index rows that another version of the Node indexer computed.
-- Spelled as two ranges because an index can serve them and can't serve `<>`.
SELECT url, type, indexer_version
FROM boxel_index
WHERE realm_url = '<realmURL>'
  AND (indexer_version < '<running indexer_version>'
    OR indexer_version > '<running indexer_version>')
  AND is_deleted IS NOT TRUE;
```

### Entries the Node builder wrote (`builder = 'node'`)

**What they are.** The Node builder compiles a module's definitions from its authored source, without a prerender tab and without running the module. In stage 1 they are shadow entries: every reader (searches, card operations, the indexer) uses the `tab` entries, so a wrong or missing `node` entry breaks nothing a user sees. A module can have a `tab` row and a `node` row with the same `url`, `resolved_realm_url`, `cache_scope` and `auth_user_id`, so **filter on `builder` in any query over `modules`**, or it counts modules twice.

**When they are written.** A `shadow_index` job builds one for each module among the URLs its index pass indexed, and for each module of another realm those reach, stored under that realm's key. This needs `SHADOW_DEFINITIONS=true` on the shadow-index worker, besides what the shadow itself needs (`SHADOW_INDEX=true` and `--shadowIndexCount`; see `node-index-diagnosis`). It is off by default, and read when the worker starts. An entry already in place is used as it is, unless it was built before the index pass the job follows committed. A module that imports an edited one is not among the pass's URLs, so it loses its entry and gets a new one when a job next reaches it. The job then compares each entry with the module's `tab` entry and records a verdict per definition (`node-index-diagnosis`, "Definition verdicts"). It builds a `tab` entry the cache lacks, at priority -1, so with the flag on **a `tab` row can exist for a module no reader asked for**.

**What a row holds.** `definitions` has the shape of a tab entry's, and each definition adds `extends`, `icon`, `route` and `translation`: `authored`; `translated`, with the `fields` whose JavaScript `computeVia` the resolver turned into BXL; or `rejected`, with reason codes. A computed field's formula is in its `fieldDefs` entry, as `computed.source`. For a translated field that is the formula the codemod would write into the module. `deps` names the modules its definitions reach through `extends`, field types, operations and the helpers their computed fields call, JavaScript functions included, so it is shorter than a tab entry's, which names every module the import graph loads. A platform icon's module is not among them: no realm serves it, and `indexer_version` covers its source. `diagnostics` is null: no render ran.

**What removes them.** Whatever removes tab entries, with one exception:

- An edit to a module deletes its rows, whoever built them, and those of its dependents in the realm, when it is written and again when its index pass settles. The second time, `node` rows whose build started after that pass committed (`created_at` at or after its `realm_index_commits.committed_at`) are kept: they are what the pass's shadow job built. Dependents are found separately for each builder, from the `deps` its own rows record, so a `node` row's `deps` never delete a `tab` row.
- A reindex deletes the realm's rows. One the realm runs itself deletes them when it settles, with the same exception. One an operator asks for, and a publish, delete them before the index pass.
- A realm server that starts, and the post-deployment and full-reindex handlers, delete every realm's rows. So **after a deploy there are few `node` rows** until index passes reach the modules again. `REALM_SERVER_SKIP_MODULES_CACHE_CLEAR_ON_STARTUP=true` turns off the one at startup.
- The realm's next shadow job deletes rows of another `indexer_version` once they are a day old.

For a `node` row, `created_at` is when its build started; for a `tab` row, when it was stored.

```sql
-- One module's entries side by side.
SELECT builder, indexer_version, to_timestamp(created_at::bigint / 1000) AS built_at,
       error_doc->'error'->>'message' AS error, deps
FROM modules
WHERE resolved_realm_url = '<realmURL>' AND file_alias = '<module URL without its extension>'
ORDER BY builder;

-- A realm's modules that have a tab entry but no Node entry.
SELECT t.url
FROM modules t
WHERE t.resolved_realm_url = '<realmURL>' AND t.builder = 'tab'
  AND NOT EXISTS (
    SELECT 1 FROM modules n
    WHERE n.url = t.url AND n.builder = 'node'
      AND n.indexer_version = '<running indexer_version>');

-- Node entries that hold an error the tab entry doesn't.
SELECT n.url, n.error_doc->'error'->>'status' AS status,
       n.error_doc->'error'->>'message' AS message
FROM modules n
JOIN modules t ON t.url = n.url AND t.builder = 'tab' AND t.error_doc IS NULL
WHERE n.builder = 'node' AND n.error_doc IS NOT NULL
  AND n.resolved_realm_url = '<realmURL>';

-- Definitions by how their computed fields got their formulas.
SELECT entry->'definition'->'translation'->>'status' AS status, count(*)
FROM modules, jsonb_each(definitions) AS d(key, entry)
WHERE builder = 'node' AND resolved_realm_url = '<realmURL>'
  AND entry->>'type' = 'definition'
GROUP BY 1 ORDER BY 2 DESC;

-- Definitions the resolver rejected, by reason code.
SELECT reason->>'code' AS code, count(*)
FROM modules, jsonb_each(definitions) AS d(key, entry),
     jsonb_array_elements(entry->'definition'->'translation'->'reasons') AS reason
WHERE builder = 'node' AND resolved_realm_url = '<realmURL>'
  AND entry->'definition'->'translation'->>'status' = 'rejected'
GROUP BY 1 ORDER BY 2 DESC;
```

**Reading a reject reason.** A JavaScript `computeVia` never gives `js-compute`, which only lint reports: it is translated, or rejected with the translator's codes, which the `bxl-engine` skill's `references/translator-reasons.md` explains. Three more have no entry in the authoring reference. `reads-getter` is a JavaScript `computeVia` that translates but reads a getter, a method or a plain property, where a formula would read `null`. `converts-undeclared` is one that makes text, a number or a date of a name no class of the type declares, as in `'x' + this.gone`: JavaScript gives "xundefined" for every card, and a formula "xnull". `missing-export` is a field whose type, as in `linksTo(() => Gone)`, its module doesn't export: the browser fails on that definition too, and both build the module's others. Every other code has an entry in `docs/card-definition-syntax.md`. `field` is the definition's field that leads to the reason, and `module` and `span` are where it sits, which for a function the body calls is that function's module.

**Reading an error.** `406` means the module, or one it imports, doesn't parse. `404` means an import doesn't exist, or is in a realm the importing realm's owner may not read; the message names it. `500` most often means a module doesn't export the name asked of it, or a definition's icon isn't one the platform has. A source read that got no answer, or an answer other than the file or a 404, stores no row: the job tries the module once more at its end, then counts it in `definitionsFailed`. An error row is rebuilt by the first job that reaches the module after it expires.

**Reading it from a running process.** The realm server and each worker compute it once when they start (`computeIndexerVersion` in `packages/realm-server/lib/indexer-version.ts`, about 50 ms, most of it reading the icon modules) and log it on the `indexer-version` channel at `info`, as one line: `indexer_version=<hash>`. The line is written only at startup, so search back to when the task started:

```sh
packages/observability/scripts/tail-logs.sh --env staging --service realm-server --filter 'indexer_version=' --since 24h --no-follow
packages/observability/scripts/tail-logs.sh --env staging --service worker --filter 'indexer_version=' --since 24h --no-follow
```

For a checkout, compute it directly:

```sh
cd packages/realm-server && NODE_NO_WARNINGS=1 node --input-type=module \
  -e "console.log((await import('./lib/indexer-version.ts')).computeIndexerVersion())"
```

**Reading a mismatch.** The realm server and worker images of one build are built from the same commit and lockfile, so they log the same value. Two values at once mean two builds are running, as during a rolling deploy, or locally two checkouts. A `Could not compute indexer_version` error on the same channel, in place of the line, means the process can't key Node entries; any code that asks it for the version throws.

## Mode U — did a definition change alter a realm's index rows

**Applies to:** a local realm, for as long as the browser indexes its cards (stage 1 of the indexing speedup, and stage 2's browser-routed definitions).

`mise run index-rows` records a realm's card rows, then compares the rows it has later with the recorded ones. Run it for a pull request that changes definitions and must not change what their cards index as, above all one that converts a realm's computed fields to BXL. It only reads the database `PGDATABASE` names, so with `BOXEL_ENVIRONMENT` set it reads that environment's.

```sh
REALM=https://localhost:4201/experiments/

# 1. Before the change, with the realm fully indexed.
mise run index-rows record "$REALM"

# 2. Reindex without changing anything, then compare. This lists what differs
#    without your change: a field that reads the clock, or a card whose first
#    index ran before something it reads was indexed.
curl -sk -X POST -H "Authorization: Bearer shhh! it's a secret" \
  "https://localhost:4201/_grafana-reindex?realm=experiments"
mise run index-rows compare "$REALM"

# 3. Record again, so that what a first index left behind isn't in the way.
mise run index-rows record "$REALM"

# 4. Make the change, reindex the whole realm as in step 2, then compare. The
#    first line should say every card was re-indexed.
curl -sk -X POST -H "Authorization: Bearer shhh! it's a secret" \
  "https://localhost:4201/_grafana-reindex?realm=experiments"
mise run index-rows compare "$REALM"
```

The task refuses while an index pass of the realm is queued or running, so a refusal means wait and run it again. Don't rely on the index pass a running dev server starts when you save the file: it visits only the cards that invalidation finds, and a card it misses keeps its old row, which would read as the same. The reindex must come from a server that serves the changed files. The recording stays until the next `record` for the same database and realm. It holds the cards' contents, in a file only you can read under the system's temporary directory. Don't commit it or attach it to a pull request. The task's output holds URLs, paths and codes, never values, so it can go in one.

**Differences without your change.** Keep step 2's output and set step 4's against it, because the browser's rows also depend on which cards its tab had already loaded. In a realm with many links between cards, step 2 can list a linked card's `id` in `search_doc`, `brokenLinks` entries, and now and then a `deps` entry or a computed field that reads through a link. The same path on the same card in both outputs says nothing about your change. A path only step 4 lists isn't proof either: repeat step 2 with the old definitions and see whether it turns up. These stay listed as differences because they are real ones in the row. For example, an `id` can be written in its realm's prefix form in one pass and as a URL in the next, and an `eq` filter on it matches only the form it was given.

**What is compared.** The rows go through `compareIndexResults`, the comparison the shadow uses: `pristine_doc`, `search_doc`, `types`, `display_names`, `deps`, the links in `relationship_deps`, broken links and the kind of any error. The messages of two errors are compared too. Both sides come from the browser indexer, so none of the differences the shadow allows the Node indexer are allowed here, apart from `loaded-link-spelling`. The browser can spell a link in `pristine_doc` two ways, depending on which cards its tab had already loaded, so two spellings of one link count as the same. A `deps` entry must match exactly, because invalidation does: a card is always its `.json` URL there. Rows indexed before `searchable.ts` wrote that form can hold a card's bare id, so reindex the realm before you record. File rows aren't compared, and neither are the file times in `pristine_doc.meta`.

**Reading the output.** The task exits 0 only when every card was re-indexed and every card is the same.

| Section                            | What it means                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First line                         | How many cards were compared, and how many an index visit has written since the recording. The two should be equal. A card that wasn't re-indexed still has its recorded row, so the comparison shows nothing about it, and the line below counts such cards. Reindex as in step 2 and compare again.                                                                                                                                                                                                                                                                                                                |
| Missing, New                       | Cards with a row on one side only. A definition change should cause neither.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Newly in error, No longer in error | The new error's status, and a marker such as `stack-overflow` when it has one. Read the message with the query below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Not compared, own file changed     | The card's own file changed since the recording, so a difference wouldn't be the definition's doing. Record again with the same card files on both sides.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Not compared, visit failed         | The card's last index visit timed out, or met a gateway or stale-shell failure, before the change or after it. The index keeps the earlier row then, so it says nothing about the change. These cards don't count as re-indexed. Reindex as in step 2 until the section is empty; if a card failed when you recorded, reindex the old definitions and record again.                                                                                                                                                                                                                                                  |
| Different                          | Each difference's column and path. The same field in both `pristine_doc` and `search_doc` is one changed value. A `deps` entry here is a linked card the card started or stopped reading. `error_doc message` is a card in error on both sides whose message changed; read it with the query below. Text that became `null` can be the accepted case of a `catch` that returned fallback text: check that the old value is exactly the text the `catch` returned, and that the read in the `try` fails for that card. `extra-broken-links` is a broken link the row didn't list before.                              |
| To confirm                         | Differences in the shapes ADR 069 §1.4 names: a number where there was `null`, "null" where the text said "undefined", `true` where there was `false`, or a `null` key that was absent. BXL gives these where the JavaScript read an omitted field or an empty link. The browser doesn't report such reads, so check in the old body and the card's file that one happened. For a `search_doc` path through a link, such as `author.cardTitle`, that is the linked card's file. If none happened, the translation is wrong. A path that isn't a converted computed, or a field that reads one, is a real difference. |
| Modules                            | Modules the cards started or stopped loading, with how many cards. This doesn't affect the exit code, because editing imports causes it, and so does what the tab had already loaded: a reindex with no change can list a few modules with one or two cards each. Check the ones with more cards against the imports the change added or removed. A dep counts as a card or file when the index has a row for it, when it ends in `.json`, or when a card links to it, so one on a server that isn't yours can be listed here.                                                                                       |

```sql
SELECT url, error_doc->>'message' FROM boxel_index
WHERE realm_url = 'https://localhost:4201/experiments/' AND type = 'instance' AND has_error;
```

## Field-by-field reading

`diagnostics` carries `RenderTimeoutDiagnostics` (defined in `packages/runtime-common/index.ts`) plus the write-side stamps `invalidationId` / `indexedAt` / `writeSeq` and the HTTP id `requestId`. The three write-side stamps are on every live row of either channel; every render-side field is optional — absent means the hook wasn't available in that build or the page died before the capture could read it.

```jsonc
{
  "requestId": "b14e…",          // single ID across client/manager/prerender-server
  "invalidationId": "a3e1…",     // single ID across every row of one invalidation fan-out.
                                 // Minted when the Batch is created and refreshed by each
                                 // invalidate() call, and an index pass invalidates once, so
                                 // in practice it covers the batch too. The prerender_html
                                 // job an index pass spawns is its own batch with its own id
                                 // — join the channels on url, not on this.
  "indexedAt": 1776964391615,    // wall-clock ms when the row was written. Millisecond
                                 // resolution, and a buffered multi-row upsert stamps a
                                 // whole flush identically — so this CANNOT order two rows
                                 // of the same pass. Use writeSeq for that.
  "writeSeq": 0,                 // 0-based position of this row in its batch's write order.
                                 // An incremental index pass writes the URLs the triggering
                                 // write named before the dependents its fan-out found, so
                                 // the lowest sequences in a fan-out are its targets —
                                 // except that modules are always written before instances
                                 // and a recorded dependency still comes before what
                                 // depends on it. A card instance contributes two rows
                                 // (file, instance) written back to back; a module has only
                                 // a file row. Absent on a tombstone — a tombstone lands
                                 // before the pass visits anything and a visited URL's row
                                 // overwrites it, so a NULL here on an is_deleted row is
                                 // what identifies a URL the pass never reached.
  "queueClaim": {                // how the queue claimed the job that wrote this row; the
    "queueWaitMs": 412,          // same object as that job's jobs.result.queueClaim.
    "concurrencyGroup": "indexing:https://…/realm/",   // the lane it was claimed in
    "laneFamily": null           // the lane's family; null = published without one, which
  },                             // is exclusive work. Absent on a row no queue claimed.
  "priority": 10,                // worker-job priority that produced this render. Index
                                 // visits carry 10 (userInitiatedPriority) or 1
                                 // (systemInitiatedPriority); the prerender-html render
                                 // they spawn carries 9 or 0 — one tier below its
                                 // initiator — except a publish-awaited render, lifted to
                                 // 10. Read in post-mortems alongside `tabQueueMs` to tell
                                 // whether priority routing put a high-priority render at
                                 // the head of the queue. May be absent on older rows that
                                 // predate the threading.
  "tabReused": false,            // did this render land on a warm same-affinity tab (true)
                                 // or a freshly spawned / commandeered tab (false)?
                                 // Triage signal: with `tabReused: true` it's a real
                                 // render-side stall, walk
                                 // [Classify in one pass](#classify-in-one-pass) instead.
                                 // With `false`, read `tabProbeMs` to tell the two cold
                                 // starts apart: near-zero = no warm tab existed (the
                                 // cold-start tax — look at `tabStartupMs` and the
                                 // `prerender-queue-snapshot` for that affinity);
                                 // multi-second = a warm tab existed and the liveness
                                 // probe retired it, so this render paid for a wedge
                                 // a preceding visit left behind.
  "launchMs": 18720,             // waiting-in-page-pool time (server-side)
  "waits": {
    "semaphoreMs": 18500,        //   └ of that, waiting on the global render semaphore
    "admissionMs": 0,            //   └ waiting on the per-affinity file-admission cap (= affinity tab max − 1)
    "tabQueueMs": 200,           //   └ waiting behind a same-affinity tab already rendering
    "tabStartupMs": 20,          //   └ warming a fresh tab / standby. Per-caller — only non-zero when
                                 //     `#selectEntryForAffinity` itself awaited `#ensureStandbyPool`
                                 //     because warm-tab / orphan / commandeer paths
                                 //     all missed. A `tabReused: true` row should have `tabStartupMs ≈ 0`;
                                 //     a non-trivial value on a reused-tab row is a regression and
                                 //     means the dedup'd `#ensuringStandbys` promise is leaking through
                                 //     to callers that didn't need a fresh standby (the CS-11139 shape).
    "tabProbeMs": 1              //   └ probing an already-rendered tab's main thread before handing it
                                 //     back out (`PRERENDER_TAB_HEALTH_PROBE_MS`, default 3000, 0 disables).
                                 //     ~1 ms on a healthy tab. A value at the budget means the tab could
                                 //     not answer a trivial `evaluate` and was retired: this render paid
                                 //     the probe plus a replacement tab instead of stalling on a wedged
                                 //     tab until the render timeout. Cross-check the affinity's
                                 //     `unresponsiveSwaps=` count on `prerender-queue-snapshot` and the
                                 //     `unresponsive warm tab` warn line, which names the pageId and says
                                 //     whether the evaluate hung or failed outright. A tab only ever
                                 //     serves the affinity it was first handed to (ADR 051 §1.2), so the
                                 //     warn line's affinity is the row's.
  },
  "renderElapsedMs": 71280,      // time inside withTimeout()
  "totalElapsedMs": 90000,       // launch + render (matches the timeout on errored rows)
  "indexRoutesMs": {             // per-route wall-clock of the index-visit route
                                 // steps — the index-half sibling of the render
                                 // channel's renderFormatsMs. A `card` block and a
                                 // `file` block, one number per route step the visit
                                 // ran, so the per-visit floor decomposes into
                                 // measured buckets. `icon` is absent when the
                                 // per-type icon memo served the icon (0-cost this
                                 // visit); a whole block is absent on a visit that
                                 // ran no route on that side. See Mode L.
    "card": { "meta": 210, "icon": 34 },
    "file": { "fileExtract": 47, "icon": 31 }
  },
  "metaStepMs": {                // the runner's sub-steps of the card.meta step,
                                 // each timed around its own span. See Mode R.
    "transition": 1,             // CDP call requesting the step's route (absent on
                                 // a fused visit, which starts at transition2)
    "transition2": 1,            // renderMeta's own transition request
    "routeWait": 150,            // until the URL names this render's meta route; the
                                 // parent model build and the meta hook run in here
    "settle": 20,                // the page's load-stability wait (see metaSettle)
    "captureWait": 18,           // until [data-prerender] reports a terminal status
    "captureRead": 3,            // CDP read of the payload text
    "parse": 1                   // JSON.parse of it on the prerender server
  },
  "metaPayloadBytes": 48210,     // size of that payload text (it carries the deps list)
  "metaSettle": { "passes": 2, "storeLoadMs": 1, "frameWaitMs": 17, "totalMs": 19 },
                                 // the page's settle report for metaStepMs.settle
  "metaModelMs": 120,            // the meta route's model hook, entry to return
  "routerToModelMs": 40,         // step's transition request → meta hook start, on the
                                 // page's clock; contains buildModelMs on an index visit
  "depsUnionMs": 6,              // snapshot + union of the row's deps
  "depsUnresolveMs": 4,          // converting them to registered-prefix form
  "depsCount": 240,
  "typesMs": 1,                  // class-chain walk for types + display names
  "brokenLinksMs": 2,            // getBrokenLinks scan
  "indexVisitReadMs": {          // the read, run ahead of the visit, split into its spans. See Mode R.
    "fileRead": 120,             // the first read from the realm
    "fetchHeaders": 112,         //   inside it: request → response headers, summed
    "fetchBody": 6,              //   inside it: headers → last body byte, summed
    "fetchMetadata": 0,          //   inside it: dating the file from the response
    "fetches": 1,                //   HTTP requests made (URLs tried + retries)
    "createdAt": 3,              // ensureFileCreatedAt
    "parse": 1,                  // JSON.parse of the file to tell a card instance
    "contentMeta": 2,            // getContentMeta (hash + size)
    "prep": 0,                   // building the render options, after the read
    "realmInfoWait": 0,          // how long the visit waited for the realm's info
    "readStage": 126,            // the read's wall, fileRead through contentMeta
    "readAhead": 410,            // how long before the visit asked the read had started
    "readWait": 0,               // how long the visit waited on it (on the critical path)
    "loopLag": 0                 // how late a zero-delay timer set at read start fired
  },
  "unattributedMs": 38,          // renderElapsedMs minus every step bucket above
                                 // (indexRoutesMs + renderFormatsMs) — the render
                                 // plumbing between the steps: tab setup, the per-step
                                 // CDP round trips, terminal-error probes, response
                                 // assembly. Clamped at 0; absent on a visit that
                                 // recorded no step buckets (a capture,
                                 // whose components are the capture* fields).
  "buildModelMs": {              // the parent `render` route's model build, which runs
                                 // inside whichever route step triggered the parent
                                 // transition — `indexRoutesMs.card.meta` on an index
                                 // visit, `renderFormatsMs.card.isolated` on a fused
                                 // one. Per-visit, not per-step: a model is built once
                                 // and shared. A stage that didn't finish is absent
                                 // (a timed-out build reports what it completed and
                                 // `renderStage` names the stage it was in). See Mode N.
    "fetchSource": 12,           // GET the card's source doc from the realm
    "deriveType": 340,           // resolve adoptsFrom: load + evaluate the module
                                 // graph, then the realm-meta / declared-capture
                                 // lookups. Itemized by `moduleEvaluationsMs`.
    "hydrate": 88,               // store.add — deserialize the card's fields.
                                 // Itemized by `hydrateFieldsMs`.
    "storeSettle": 26            // store.loaded() — drain what hydration fired.
                                 // Itemized by `storeSettleWaits`.
  },
  "moduleEvaluationsMs": [       // slowest modules THIS visit evaluated (the Loader's
                                 // rolling slowest-N history, diffed across the model
                                 // build). Each `ms` is the synchronous body of the
                                 // module: Glimmer template compile + top-level init.
                                 // Same bounding as `searchDocFieldsMs`. A SAMPLE, not
                                 // a census: that history is kept for the loader's
                                 // whole life and saturates, so a later card in a job
                                 // can evaluate modules that never enter it. Never
                                 // read an empty list as "evaluated nothing" — read
                                 // moduleEvaluationCount.
    { "url": "https://realm.example/product.gts", "ms": 210.5 }
  ],
  "moduleEvaluationCount": 9,    // how many modules the build evaluated, and their
  "moduleEvaluationTotalMs": 640,// summed wall-clock, from monotonic Loader counters
                                 // that cannot be evicted. These are complete where
                                 // the list above is bounded: 0 is the only value that
                                 // means the module graph was already warm.
  "hydrateFieldsMs": {           // per-field deserialization timings from the hydrate
                                 // stage, keyed by dotted field path from the card's
                                 // root. The path NAMES the field; it is not a tree.
                                 // Siblings deserialize concurrently so spans overlap
                                 // and don't sum to `buildModelMs.hydrate`, and a
                                 // plural field's items all report under the owning
                                 // field's path — so a nested key accumulates across
                                 // items while the owning key is one span over them,
                                 // and a child can exceed (or outlive the pruning of)
                                 // its parent. Same bounding; a large `hydrate` with
                                 // NO entries is a wide-but-cheap card.
    "lineItems.sku": 61.4
  },
  "storeSettleWaits": [          // what store.loaded() drained during the settle stage.
                                 // `kind` picks the follow-up: card/file are link-target
                                 // document loads; `query` is a query-backed field
                                 // resolving through _search (Mode G), targeted as
                                 // `<cardId>#<fieldName>`. Concurrent, so entries
                                 // overlap. Same bounding.
    { "kind": "card", "target": "https://realm.example/Author/1", "ms": 18.2 },
    { "kind": "query", "target": "https://realm.example/Report/3#rows", "ms": 7.9 }
  ],
  "renderStage": "waiting-stability", // last breadcrumb set by the host route
  "stageAgeMs": 62110,           // ms since `renderStage` was last set
  "cardDocsInFlight": ["…/CardA.json", …], // URLs the store was still loading (legacy, strings only)
  "fileMetaDocsInFlight": […],
  "cardDocLoadsInFlight": [      // same loads, with per-URL ageMs
    { "url": "…/Manager.json", "ageMs": 68500 },
    { "url": "…/Team.json", "ageMs": 1900 }
  ],
  "fileMetaDocLoadsInFlight": […],
  "recentCardDocLoads": [        // top-N slowest completed linked-field loads
    { "url": "…/HeavyList.json", "ms": 3200 }
  ],
  "recentFileMetaLoads": [ … ],
  "inFlightModuleImports": ["…/foo.gts", …], // Loader cache misses still fetching
  "currentlyEvaluatingModule": "…/card-with-big-template.gts", // or null
  "recentModuleEvaluations": [   // top-N slowest module evaluations so far
    { "url": "…/card-with-big-template.gts", "ms": 4200 },
    { "url": "…/util.ts", "ms": 18 }
  ],
  "queryLoadsInFlight": [        // SearchResource loads (incl. query fields)
    {
      "source": "search-resource:search:query-field-support:…",
      "fieldName": "topRelated",
      "cardId": "…/Product.json",
      "realms": ["…"],
      "query": { … },
      "ageMs": 71000
    }
  ],
  "affinitySnapshot": {          // server-side: what else was on this tab's affinity
    "affinityKey": "realm:…/my-realm/",
    "tabCount": 1,
    "pendingTotal": 7,           // peak across periodic samples during this call
    "maxPending": 7,
    "sameAffinityActivity": [    // excludes self. Module sub-prerenders
                                 // run on their own tab via the queue
                                 // split — entries here during healthy
                                 // operation show concurrent work on
                                 // the *other* queue (e.g. a `module`
                                 // call running alongside a `file`
                                 // render). A non-empty list with
                                 // `queue: 'module', state: 'queued'`
                                 // on a `waiting-stability` stall is a
                                 // regression signal — see the
                                 // "Classify in one pass" table row
                                 // below.
      { "url": "…/customer.gts", "kind": "module", "queue": "module", "state": "running", "ageMs": 68000, "priority": 0 },
      { "url": "…/order.gts",    "kind": "module", "queue": "module", "state": "running", "ageMs": 66500, "priority": 10 },
      { "url": "…/order-7.json", "kind": "visit",  "queue": "file",   "state": "queued",  "ageMs": 1200,  "priority": 10, "batchId": "4812-9c1e0f3a" }
    ]
    // A visit entry carries the `batchId` of the indexing batch it belongs
    // to. Entries from a batch other than the stalled render's own are a
    // concurrent batch on the same affinity — another writer's index pass,
    // or a pass's `prerender_html` job — which is normal.
    // Each `sameAffinityActivity` entry carries the worker-job
    // `priority` of the call that produced it. On a stuck-render
    // post-mortem this disambiguates two regression shapes that look
    // identical without priority:
    //   • Same-priority pending entries on a `waiting-stability` stall →
    //     classic self-referential prerender deadlock (the row in
    //     "Classify in one pass" below).
    //   • Higher-priority pending entries → priority routing is working
    //     as intended, this render is queued behind legitimately-
    //     prioritized work. Investigate the queued entry, not the queue
    //     mechanism.
  },
  "recentQueryLoads": [          // top-N slowest completed query loads
    {
      "meta": {
        "source": "search-resource:search",
        "fieldName": "staff",
        "cardId": "…/Directory.json",
        "query": { … }
      },
      "ms": 8100
    }
  ],
  "docsInFlight": 3,             // legacy count, kept for rollback safety
  "capturedDom": "<section data-prerender>…</section>",
  "blockedTimerSummary": "Timers blocked during prerender: …",
  "computedCalls": 187,          // distinct `computeVia` invocations during this row's
                                 // render.meta traversal (serializeCard + searchDoc combined).
                                 // Host-emitted; pass-scoped memo elides repeated reads of
                                 // the same `(instance, fieldName)` so this number reflects
                                 // distinct compute work, not total field-access pressure.
                                 // Absent on rows produced by host builds before CS-11208.
  "computedCacheHits": 374,      // repeated reads of the same `(instance, fieldName)`
                                 // that hit the pass-scoped memo. `computedCalls +
                                 // computedCacheHits` is the total computed-read pressure
                                 // of the render.meta pass; the ratio tells you how much
                                 // duplicate work the memo elided. A high `cacheHits`
                                 // count relative to `calls` is normal for cards that
                                 // serialize + searchDoc the same field (every contains /
                                 // contains-many / links-to field does this).
  "cardApiLoadMs": 0.2,          // wall-clock loading the `card-api` base module, the
                                 // render.meta route's first await. Per-loader cached,
                                 // so the first card a tab renders pays the module load
                                 // and the rest read ~0.
  "readySettleMs": 6482,         // wall-clock the render.meta route spent awaiting the
                                 // parent route's ready settle (its load-stability
                                 // loop). A serial phase of the `meta` route step,
                                 // often the largest after the model build. ~0 on a
                                 // visit whose html render already drove the settle —
                                 // there the cost is in that render's format bucket.
  "searchableLoadMs": 0.1,       // wall-clock loading the `searchable` base module the
                                 // search-doc generator lives in. Per-loader cached, so
                                 // one card per job pays it and the rest read ~0.
  "serializeMs": 42.1,           // host-side wall-clock of `serializeCard(instance, {
                                 // includeComputeds: true })` for this card.
  "searchDocMs": 18.3,           // host-side wall-clock of the walk that produced this
                                 // row's search doc — the first walk against a stable
                                 // load generation. Never waits on getter-fired loads
                                 // (those mark a walk unstable), but can include
                                 // targeted searchable-route loads it consumed inline,
                                 // each itemized in `searchDocLinkLoads` — those
                                 // entries overlap, so read a load-bearing value as an
                                 // upper bound on evaluation time. Sum with
                                 // `serializeMs` to get the host's contribution to
                                 // `renderElapsedMs`. Pairs with `computedCalls` so you
                                 // can normalize: a card with `computedCalls=500,
                                 // searchDocMs=80` is ~6 calls/ms — a sign of a hot
                                 // compute that may be worth a dependency-aware skip.
  "searchDocSettleMs": 812.4,    // host-side wall-clock spent BEFORE the doc-producing
                                 // walk: the discarded walk passes and the drains of
                                 // the lazy loads they fired. This is where the card's
                                 // getter-driven link targets load; targeted route
                                 // loads land in whichever walk reaches them first,
                                 // including the doc-producing one. Attributed per
                                 // target by `searchDocLinkLoads`. Near-zero when the
                                 // first walk settled.
  "searchDocSettlePasses": 3,    // walk passes discarded before one ran against a
                                 // stable load generation. Each discarded pass is one
                                 // wave of loads a computed's link read fired (the
                                 // generator's own searchable-route loads resolve
                                 // inside a single pass), so a high count = a deep
                                 // computed-over-link chain. 0 = the first walk
                                 // settled. Capped at 20 (a warning is logged at the
                                 // cap).
  "searchDocFieldsMs": {         // per-field inclusive evaluation timings from the timed
                                 // searchDoc walk, keyed by dotted field path from the
                                 // indexed card's root. A parent's time includes its
                                 // children's, so the drill-down to the slow leaf reads
                                 // straight off the keys. Bounded: slowest 20 fields at
                                 // >= 1 ms; a typical ~1 ms search doc records nothing.
                                 // A large `searchDocMs` with NO entries = death by a
                                 // thousand cheap fields, not one hot path.
    "policies": 14.2,
    "policies.premiumTotal": 13.8
  },
  "searchDocLinkLoads": [        // slowest link-target loads performed while producing
                                 // this row's search doc, across every walk pass.
                                 // `path` = the dotted linksTo / linksToMany field
                                 // path; `target` = the loaded URL (a linksToMany
                                 // records one entry per slot, same path, different
                                 // target). A load fired through a field getter — a
                                 // computed reading a link — carries an empty path:
                                 // the target and cost are attributed, the owning
                                 // field isn't nameable there. A card's independent
                                 // routes and plural slots load concurrently, so
                                 // entries overlap in time and don't sum to wall-
                                 // clock. Same bounding as `searchDocFieldsMs`.
                                 // Separates "linked instance slow to load" (an entry
                                 // here) from "field expensive to compute" (a hot
                                 // `searchDocFieldsMs` path with no matching load
                                 // entry).
    { "path": "author", "target": "https://realm.example/Author/1", "ms": 640.1 },
    { "path": "", "target": "https://realm.example/Publisher/2", "ms": 210.4 }
  ]
}
```

### How the time fields relate

All ms values are server-observed walltime.

- `launchMs` + `renderElapsedMs` ≈ `totalElapsedMs`. A small mismatch (< 100 ms) is capture overhead; a large mismatch means the render-runner retried with `clearCache: true` (you're looking at the final attempt's timings).
- `waits.semaphoreMs` + `waits.admissionMs` + `waits.tabQueueMs` + `waits.tabStartupMs` + `waits.tabProbeMs` ≤ `launchMs`. `launchMs` is measured around the full `PagePool.getPage` call; the sub-waits cover its awaits (semaphore acquire, file admission, affinity-entry selection, standby warmup, warm-tab liveness probe) but not the synchronous bookkeeping between them (LRU touch, standby top-up kickoff). For a healthy fleet the residual is < 5 ms; a large residual is unusual and worth inspecting `PagePool` directly.
- `renderElapsedMs` is wall time _inside_ `withTimeout()` — includes host fetches, store settle, and the actual render pass. It hits the configured `RENDER_TIMEOUT_MS` on a timeout.
- `indexRoutesMs.{card,file}.*` sum to **less** than `renderElapsedMs`: each is one index-visit route step's wall-clock, and the gap between their sum and `renderElapsedMs` is the inter-route plumbing (route transitions, instantiation, settle handoffs) — the part of the per-visit floor that isn't a route step. A route step's own transition + settle is inside its number, so `meta` on a near-zero-search-doc card is mostly route machinery, not the doc build (`searchDocMs` / `searchDocSettleMs` break the doc build out of the `meta` number). An `icon` leg served by the per-type memo contributes nothing this visit and isn't recorded.
- `Σ buildModelMs` + `cardApiLoadMs` + `readySettleMs` + `searchableLoadMs` + `fileExtractMs` + (`searchDocSettleMs` + `searchDocMs` + `serializeMs`) accounts for nearly all of `indexRoutesMs.card.meta` on an index visit — `fileExtractMs` included, because a card-instance visit's `meta` is the fused transition and does the file row's extract inside it. The remainder is the route transition plus the types / displayNames / deps resolution, which `metaStepMs` and the meta hook's phase fields measure (Mode R). The model build is normally the larger half — a `meta` bucket that dwarfs the doc build is a Mode N question, not a Mode J one. On a fused visit the same identity holds against `renderFormatsMs.card.isolated` instead, because that render triggered the parent transition.
- Σ `metaStepMs` ≤ `indexRoutesMs.card.meta`; the gap is the runner's per-step wrapping (the timeout race, the step bookkeeping). `routerToModelMs` + `metaModelMs` fall inside `metaStepMs.transition` + `transition2` + `routeWait`, since the route wait ends only once the hook has resolved. The hook's phase fields (`cardApiLoadMs`, `readySettleMs`, `searchableLoadMs`, `searchDocMs`, `searchDocSettleMs`, `depsUnionMs`, `serializeMs`, `typesMs`, `brokenLinksMs`, `depsUnresolveMs`, `fileExtractMs`) sum to ≤ `metaModelMs`. See Mode R.
- `indexVisitReadMs.fileRead` + `reread` + `createdAt` + `parse` + `contentMeta` ≤ `indexVisitReadMs.readStage`, `readWait` + `prep` + `realmInfoWait` ≤ `indexVisitClientMs.read`, and `fetchHeaders` + `fetchBody` + `fetchMetadata` ≤ `fileRead`. See Mode R.
- `unattributedMs` = `renderElapsedMs` − Σ(`indexRoutesMs` + `renderFormatsMs`), computed server-side rather than left to the reader. On a row produced by two visits it is the sum of both visits' residuals, matching how `renderElapsedMs` itself merges.
- `moduleEvaluationsMs` is a subset of `recentModuleEvaluations` scoped to this visit's model build. `recentModuleEvaluations` is the Loader's whole rolling window (every render this tab served, timeout path only); `moduleEvaluationsMs` is the part this row paid for, and rides every successful row. Both are drawn from the same slowest-N history, so both under-report once it saturates — `moduleEvaluationCount` / `moduleEvaluationTotalMs` are the uncapped totals for this row's build and are what a "did it evaluate anything" question must read.
- `stageAgeMs` is host-observed — it's computed as `Date.now() - stageSetAt` at the moment the post-timeout capture ran, so there can be a small read-delay offset vs. `renderElapsedMs`. For triage, `stageAgeMs` represents "how long the render has been stuck in its current stage".
- `recentModuleEvaluations[*].ms` are per-module evaluation times measured inside `Loader.evaluate()` via `performance.now()`; they're wall time for the synchronous body of the module (Glimmer compile + top-level init). Sum them to estimate the sync-compile budget eaten by module evaluation on this page.
- `queryLoadsInFlight[*].ageMs` is the wall time since that specific search/query-field load started — i.e. how long it's been hanging.
- `recentQueryLoads[*].ms` is the wall time a completed query-field/search load ultimately took. The store keeps a bounded top-N so even queries that resolved just before the timer fired stay visible. Compare with `renderElapsedMs` to see which fraction of the render budget went to query work.
- `cardDocLoadsInFlight[*].ageMs` / `fileMetaDocLoadsInFlight[*].ageMs` mirror the query version for linked-field (card doc) / file-meta loads. One URL with a very large `ageMs` = one slow linksTo target; many URLs with small `ageMs` = fan-out.
- `recentCardDocLoads[*].ms` / `recentFileMetaLoads[*].ms` are the completed-load histories; same usage as `recentQueryLoads`.
- `computedCalls` + `computedCacheHits` together represent total compute pressure on the render.meta pass. The split tells you how much duplicate work the pass-scoped memo absorbed — a 1:0 ratio means every field was read once, a 1:5 ratio means the cards re-read each computed five extra times (typical for cards where many sibling fields share a computed input). `searchDocMs` + `serializeMs` are the host's contribution to `renderElapsedMs`; comparing `computedCalls / (searchDocMs + serializeMs)` across cards finds the slow-per-call computes that are worth profiling.
- `searchDocSettleMs` is disjoint from `searchDocMs`: the discarded walk passes and their load drains come first; the doc-producing walk then runs. So "producing this row's search doc" cost ≈ `searchDocSettleMs + searchDocMs`, and a slow row splits: settle-dominated → getter-fired loading (read `searchDocLinkLoads` for which target), searchDoc-dominated → evaluation (read `searchDocFieldsMs` for which field) **or** targeted route loads the doc-producing walk consumed inline — a `searchDocLinkLoads` entry matching a hot field path settles which. The retained `searchDocFieldsMs` entries are inclusive-time dotted paths — the top-level entries (no dot) sum to ≈ `searchDocMs` on a hot-path card; the deeper keys under a hot top-level key are the drill-down, not additional cost.

Keep the field names in lock-step with the type in `packages/runtime-common/index.ts`.

### Classify in one pass

Walk the fields top-down. The _first_ positive signal wins; stop there.

| Signal                                                                                                                                                                                                                                                | Category                                                                     | What to look at next                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `waits.semaphoreMs` ≈ `totalElapsedMs`                                                                                                                                                                                                                | **Launch stall (capacity)**                                                  | Fleet-wide: `prerender-queue-snapshot` lines on every prerender server around that timestamp. Is `totalPending` piled up? Add capacity, don't touch host.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `waits.admissionMs` ≈ `totalElapsedMs` (and semaphoreMs small)                                                                                                                                                                                        | **Per-affinity admission stall**                                             | This realm hit its own file-admission cap — the server had capacity but wasn't letting this realm use it. The signal means ≥ cap concurrent file renders on one affinity. Default cap = `affinityTabMax − 1` (4 on the standard 5-tab deployment), so a single realm fanning out to ≥ 4 concurrent renders (typical catalog-sized reindex) already produces this. Grep the queue-snapshot log for `admission=pending=N/cap=N` on the same affinity to confirm waiters were piling up. If the cap looks too tight for the workload and cross-realm fairness isn't the concern, `PRERENDER_AFFINITY_FILE_CONCURRENCY` is the knob (see the tuning-knobs section).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `waits.tabQueueMs` ≈ `totalElapsedMs` (and semaphoreMs / admissionMs small)                                                                                                                                                                           | **Same-affinity contention**                                                 | The realm's renders queued for the affinity's tabs. Count the distinct `batchId`s in `affinitySnapshot.sameAffinityActivity`: several batches on one affinity is normal (one index pass per writer lane, plus each pass's `prerender_html` job), and each extra batch competes for the same tabs. Then check whether `PRERENDER_AFFINITY_TAB_MAX` is 1 for this fleet, or whether a rogue user request is sharing the tab (see CS-10873 for the cancel-on-abort follow-up).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `launchMs` small **and** `renderStage` is `null`/`model:start`                                                                                                                                                                                        | **Very early render stall**                                                  | Transition hadn't yet rendered anything. Usually means the route threw before setting a real stage. Look at `capturedDom` (`<data-prerender-error>` is common) and console errors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `renderStage` ∈ `buildModel:fetching-source` / `buildModel:deriving-type` / `buildModel:hydrating`                                                                                                                                                    | **Backend stall during model build**                                         | Usually a slow realm server or cross-realm fetch. Check realm-server logs for the same requestId; check the fetch target from `capturedDom` / `cardDocsInFlight`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `inFlightModuleImports.length > 0`                                                                                                                                                                                                                    | **Loader stall**                                                             | Each URL is a `.gts` / `.ts` we'd already started a `fetchModule(...)` for. Confirm the realm serves those URLs and that there's no import cycle. Often resolves with `clearCache: true` on retry (already in place) — if that's failing check for 500s on the module URL.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `queryLoadsInFlight.length > 0` with `fieldName` set                                                                                                                                                                                                  | **Query-field stall**                                                        | This is the CS-10820 field-driven hot path. Look at the `query`/`realms` fields — is the search hitting a remote realm server that's slow? Check `_federated-search` latency for that realm on the realm-server side.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `cardDocsInFlight.length > 0` or `fileMetaDocsInFlight.length > 0` (no query fields)                                                                                                                                                                  | **Data stall**                                                               | Usually linksTo targets that the template pulled on. Prefer `cardDocLoadsInFlight[*].ageMs` / `fileMetaDocLoadsInFlight[*].ageMs` — they tell you which individual URL is the slow one vs. a fan-out. If it's a card from a different realm, that realm may be slow or misconfigured. Also check `recentCardDocLoads` for loads that completed just before the timer fired but still dominated the budget.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `renderStage` = `waiting-stability` **AND** `queryLoadsInFlight` has a `search-resource:*` entry **AND** `affinitySnapshot.sameAffinityActivity` contains `{ queue: 'module', state: 'queued' }` entries **on the same affinity as the stuck render** | **Self-referential prerender deadlock — admission invariant broken**         | A search that can't resolve a `_cardType` filter without a card definition causes `CachingDefinitionLookup` to fire a same-affinity `prerenderModule` to extract it. The queue-split + admission cap in PagePool is supposed to reserve at least one tab per affinity for `module` / `command` work precisely to prevent this sub-prerender from queuing behind the render that needs it. **Seeing this fingerprint means the invariant didn't hold**: check `PRERENDER_AFFINITY_TAB_MAX >= 2` (PagePool logs a warning at startup if not), verify the admission semaphore is acquired on `'file'` calls (`PagePool.#acquireFileAdmission`), and confirm `disposeAffinity` isn't dropping the admission semaphore mid-flight. The `priority` field on each `sameAffinityActivity` entry sharpens triage: a stuck `priority=10` file render with a queued `priority=10` module sibling on the same affinity is the actual deadlock signature; a `priority=10` file render queued behind `priority>=10` module work that's running on a different tab is just legitimate priority routing — investigate the queued module entry, not the queue mechanism. |
| `tabReused: false` AND `tabStartupMs` ≈ `launchMs` AND `tabProbeMs` ≈ 0                                                                                                                                                                               | **Cold-start tax**                                                           | This render paid for spawning a fresh tab + warming a BrowserContext rather than reusing an existing same-affinity tab. Common causes: first request on the affinity after a deploy / restart; affinity was evicted by LRU pressure; `disposeAffinity` ran for an unrelated reason. Look at `prerender-queue-snapshot` from the same minute — if many other affinities are also fresh-tab-spawning, the LRU cap (`PRERENDER_SHARED_CONTEXT_CAP`) may be too tight relative to the active affinity count. May be absent on older rows that predate the field.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `tabReused: false` AND `tabProbeMs` ≈ `PRERENDER_TAB_HEALTH_PROBE_MS`                                                                                                                                                                                 | **Inherited wedge — a warm tab was retired at hand-off**                     | A warm tab for this affinity existed but could not answer a trivial `evaluate`, so the pool retired it and handed this render a fresh one. This render is the victim, not the cause: look at the PRECEDING visit on the retired pageId (the `unresponsive warm tab` warn line names it) — that visit is what left the JS thread busy. A repeating count for one realm (`unresponsiveSwaps=` on `prerender-queue-snapshot`) points at that realm's content rather than at pool sizing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tabReused: true` AND `tabProbeMs` ≈ `PRERENDER_TAB_HEALTH_PROBE_MS`                                                                                                                                                                                  | **Rode a known-wedged tab**                                                  | The probe condemned this tab and the pool had nothing to swap in (or had exhausted its re-selection attempts), so it handed the tab over anyway rather than leaving the caller with none — the `handing back tab for … despite:` warn line records which. Do NOT read this as the ordinary `tabReused: true` render-side stall: the render was doomed before it started. Two things to check: why the preceding visit on this pageId left the thread busy, and why the pool had no spare tab (`prerender-queue-snapshot` for the same minute — a pool pinned at its ceiling with every tab busy is the usual reason).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `renderStage` = `waiting-stability` with empty in-flight arrays                                                                                                                                                                                       | **Render stall**                                                             | Nothing is loading but settlement never finishes. Classic Glimmer tracking loop — template is invalidating itself. `capturedDom` usually shows the partially-rendered component. `blockedTimerSummary` will list swallowed timers that may hint at a scheduling loop.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `currentlyEvaluatingModule` non-null, or `stageAgeMs` large with empty in-flight arrays                                                                                                                                                               | **Synchronous browser stall (typically Glimmer compile during module eval)** | `recentModuleEvaluations` shows the worst offenders. A single URL with `ms > 5000` usually means "this module has a giant template that takes forever to compile". Many small entries (say 50+ at 100–500 ms each) summing into the stall budget mean card fan-out where each dependent card contributes a compile. Split the module, lazy-load the template, or reduce the component fan-out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `blockedTimerSummary` populated                                                                                                                                                                                                                       | **Supplementary**                                                            | Tells you which timer-driven code is fighting the render. Not a root cause on its own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `computedCalls` large (e.g. > 1000) AND `searchDocMs + serializeMs` ≈ `renderElapsedMs`                                                                                                                                                               | **Computed-field hot path**                                                  | The render.meta traversal itself is the bottleneck, not data loads or browser stalls. Look at `computedCalls / (searchDocMs + serializeMs)` — > ~5 calls/ms is fast, < ~1 call/ms means a few slow `computeVia` functions dominate. `searchDocFieldsMs` names the field: its dotted-path keys rank the walk's hot paths, so instead of inspecting the card class blind you start at the top entry (see [Mode J](#mode-j--a-search-doc-was-slow-to-build-per-field--per-link-attribution)). Consider hoisting an aggregate computed's scan into a shared rollup or adding `computeDeps` so the field can be skipped when its inputs don't change. The pass-scoped memo already eliminates duplicate reads in one traversal (visible in `computedCacheHits`); further wins require structural changes to the card.                                                                                                                                                                                                                                                                                                                                        |
| `searchDocSettleMs` large (≫ `searchDocMs`)                                                                                                                                                                                                           | **Search-doc link-load stall**                                               | The index visit spent its time loading the card's link targets, not evaluating fields. `searchDocLinkLoads` names the slow target(s) per dotted field path — one very slow entry is one slow linksTo target (is its realm slow? cross-realm?); many moderate entries are a fan-out (a wide `linksToMany` route — its slots load concurrently, so wall cost tracks the worst entry, but each load is still work for the serving realm). A high `searchDocSettlePasses` alongside means a deep computed-over-link chain: each discarded walk is one wave of getter-fired loads. See [Mode J](#mode-j--a-search-doc-was-slow-to-build-per-field--per-link-attribution).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

### Special cases

- **`launchMs` is tiny AND `renderElapsedMs` ≈ `totalElapsedMs` but `renderStage` is `null`** — the host's stage hook didn't install. Either the render.ts deactivate ran before the capture, or you're on an older host build. Look at `capturedDom` for the last prerender status.
- **`totalElapsedMs` substantially less than the configured `RENDER_TIMEOUT_MS`** — the outer request aborted, not the inner render timeout. That's a client/manager timeout (remote-prerenderer's abort message includes the elapsed). The stall is still meaningful but the budget isn't the render-timeout budget.
- **`queryLoadsInFlight` but no `fieldName`** — this is an ad-hoc `store.search()` call, not a query field. The `source` string carries the SearchResource's `source` tag (`seed` / `search` / `live-refresh`) to help.
- **`launchMs + renderElapsedMs ≠ totalElapsedMs`** — possible under retry, since render-runner re-enters with `clearCache: true` on known error signatures. Treat each attempt as its own story; the final stored attempt wins.

### Render binding desync errors

A row with `error_doc.title === 'Render binding desync'` (status 500, `evict: true`) is the render route's desync detector saying: the model reached the `ready` state but Glimmer's binding for the prerender container never updated. No JS-level error fired during the render, yet the render clearly didn't complete. This is specifically **not** a timeout — the page returned fast because the detector caught the mismatch early. The page IS evicted: Glimmer's binding failing to advance is exactly the signal that the runloop stopped working mid-render, so the half-rendered state can't be reused.

**What it means.** The card's template threw during render and the Ember runloop caught the exception in a way that no observable JS event fired:

- `window.error`: not fired
- `window.unhandledrejection`: not fired
- `RSVP.on('error')`: not fired
- `console.error`: not called from JS

Chrome's DevTools console surfaces the throw as `Uncaught (in promise) ...`, but that comes from Chrome's internal Promise-rejection tracker — it doesn't route through any JS-callable signal. So the normal render-route handlers can't see it, and the only deterministic signal left is the DOM desync: `model.status === 'ready'` in the route while `[data-prerender-status] === 'loading'` in the document.

**How to debug.** The detector captures very little on its own — just the stage it was in when it gave up. The real lead is in `error_doc.additionalErrors`: every `console.error` that fired on the page (including the browser-internal "Uncaught (in promise) ..." log) is recorded with its CDP-reported stack frames. Walk those stacks top-down to find the originating getter / helper / computed. Typical causes:

- A helper reference that resolved to `null`/`undefined`, causing `getInternalHelperManager` to throw on `Object.keys(null)` / `Reflect.ownKeys(undefined)`.
- A `@field` getter that accesses `undefined.property` because an upstream link didn't materialize.
- A template-level `{{#if (someHelper ...)}}` where `someHelper` was renamed or removed.

**False-positive profile.** The detector has four gates that all have to hold simultaneously: `isReady=true`, `model.status='ready'`, DOM attribute === `loading` specifically, and the state persists across a backoff-poll grace window (a microtask drain followed by macrotask hops at 50ms → 200 → 500 → 1000 → 2000, re-checking after each — total ~3.75s of cumulative slack so Backburner's flush has real wallclock time to land even under heavy parallel CI load). The fast path exits at the first hop; only renders that stay desynced through the full series are declared failures. In-flight loads are filtered upstream by `waitForRenderLoadStability` — by the time the detector runs the loader is quiescent. The one residual scenario is a card whose template runs a multi-second _synchronous_ getter that starves the microtask queue beyond the full grace budget; when the getter finishes, the microtask queue drains, the binding flips to `ready`, and on the next hop the detector exits cleanly. So in practice false-positives require Backburner, Glimmer, and the entire JS thread to all be blocked for >3.75s — a state the route can't be in while logically `ready`.

**Mitigation if you suspect a false-positive.** Two runtime knobs are exposed via `globalThis`: `__boxelDomDesyncMicrotaskYields` (default 5 microtask yields per hop) and `__boxelDomDesyncSettleHopsMs` (default `[50, 200, 500, 1000, 2000]` — the macrotask backoff series). Stretch either if a specific card family legitimately needs more flush time. The detector module (`packages/host/app/utils/render-desync-detector.ts`) has the full chart and explains why it deliberately avoids `requestAnimationFrame` (RAF + Ember autotrack has a long tail of subtle breakages — microtask + macrotask yields align with how Backburner sequences its own flushes).

## Cross-referencing logs

Every prerender log line carries `requestId=<uuid>`. Join them:

```sh
# Manager proxy lines (including queueMs + target assignment)
grep "requestId=b14e" manager.log

# Prerender-server per-endpoint line: includes launch breakdown + renderMs
grep "requestId=b14e" prerender-server.log

# Client-side remote-prerenderer abort message (if it timed out at the boundary)
grep "requestId=b14e" realm-server.log
```

The periodic `prerender-queue-snapshot` line does NOT carry requestId (it's a fleet snapshot):

```
prerender-queue-snapshot totalTabs=5 totalPending=7 affinities=3 | realm:acme(tabs=2, pending=5, max=5, busy=file:1/module:1/command:0, priorities=tab:10:1,0:3|adm:0:1) realm:lib(tabs=2, pending=2, max=1, busy=file:1/module:0/command:0, priorities=tab:0:2) user:u-123(tabs=1, pending=0, max=0)
```

Each affinity with queued waiters gets a `priorities=` segment (skipped when no waiters are queued, even if a render is in flight, to keep the log compact). Format: `<source>:<priority>:<count>` pairs, comma-separated within a source, sources separated by `|`. `tab:` is the per-tab queue's _queued_ waiters; `adm:` is the per-affinity file-admission semaphore's _queued_ waiters. Priorities listed highest-first, matching dequeue order — so `tab:10:1,0:3` means "1 priority-10 waiter at the head of the queue, 3 priority-0 waiters behind it."

The `pending=` count on the same line includes the in-flight render holding the tab (legacy `pendingCount = held + queued` semantics), but `priorities=` counts queued waiters only. So `pending=4` with `priorities=tab:10:1,0:2` is consistent: 1 in-flight render + 1 priority-10 waiter + 2 priority-0 waiters = 4. Don't expect the priority counts to sum to `pending`.

Read with `priority` on the per-render `diagnostics`: a priority-10 row stuck on `waits.tabQueueMs` while the snapshot for its affinity shows `priorities=tab:10:N` is the smoking gun for an over-saturated user-priority workload (capacity issue, not priority misrouting). A priority-10 row stuck behind `priorities=tab:0:N` (with manager-side priority routing live in the build) is a priority-routing failure — manager picked the wrong server, or the file render the row was queued behind isn't releasing. Investigate the manager log for `requestId=…` to see where the manager-side scoring went.

Read this alongside a timeout when `waits.semaphoreMs` is large. A snapshot with `totalPending >> totalTabs` near the timestamp confirms saturation.

### Batch ownership lines (`prerenderer` channel)

An indexing batch holds its realm's affinity while it visits, so an on-demand render landing on the same tabs cannot wipe the batch's warm loader with `clearCache`. Several batches holding one affinity is normal: index passes run one per writer lane, and each pass's `prerender_html` job runs beside it. Each batch holds its own entry and its release removes only that entry. The gate names what it saw:

- `batch <B> joins concurrent batch(es) on realm:<realm>: <A>, …` (`debug`) — B started visiting while A was still at work. Routine.
- `batch <B> succeeds finished batch(es) on realm:<realm>: <A> (idle <n>s), …` (`info`) — A never released (its job died or was cancelled mid-pass). It had nothing in flight on the affinity and had started no visit for one visit's whole request budget, so B dropped it. A steady stream of these means batches are ending without `releaseBatch` reaching the prerender server.
- `stripping clearCache from non-batch request for realm:<realm> (held by <A>, …)` (`warn`) — an on-demand `clearCache` render was denied the clear because live batches hold the affinity.

The same batch's icon memo goes with its entry: released with the batch, dropped with a finished batch, or cleared when the affinity is disposed.

## Quick triage rubric (Mode A — timeout)

1. **Is `waits.semaphoreMs` > 50% of totalElapsedMs?** If yes, this is capacity. Go look at fleet snapshots, not host code.
2. **Is `renderStage` still a `buildModel:*` stage?** If yes, the render never started real template work — it's upstream of the host.
3. **Is anything in `inFlightModuleImports`?** If yes, it's a loader stall.
4. **Is `currentlyEvaluatingModule` non-null, or `recentModuleEvaluations` showing evaluations that sum to > 30% of `renderElapsedMs`?** If yes, it's a synchronous compile stall — inspect the listed module(s).
5. **Is anything in `queryLoadsInFlight` with a `fieldName`?** If yes, it's a query field.
6. **Is `stageAgeMs` large with all in-flight arrays empty?** If yes, suspect a sync stall that completed just before the diagnostic read, or a Glimmer render loop. Correlate with `recentModuleEvaluations` to distinguish.
7. **Otherwise** — render stall. Look at `capturedDom` + `blockedTimerSummary`.

In practice steps 1-5 catch ~90% of timeouts.

## Quick triage rubric (Mode B — slow reindex)

1. **Pull the fan-out with the `invalidationId` query above** — you now have every row touched.
2. **Does one row dominate total `render_ms`?** If yes, it's the real target. Read its `diagnostics` and apply Mode A's rubric to it.
3. **Are `launch_ms` and `waits.semaphoreMs` large across all rows?** If yes, capacity contention during the reindex, not the cards' fault.
4. **Is only the first-indexed row (min `indexedAt`) slow and the rest fast?** That's the cold-loader tax paid by the first render after a `.gts` invalidation (`clearCache: true` fired once for the batch). Expected on any executable invalidation — only worth chasing if the cold cost is disproportionate to the module graph.
5. **Is the sum of `render_ms` wildly larger than the card count × a reasonable per-card budget?** Look for `queryLoadsInFlight` / `recentQueryLoads` entries that repeat across rows — that's a query-field that multiple dependents all wait on.
6. **Is the fan-out bigger than you expected?** The `types` and `deps` columns on the same rows tell you _why_ each row was invalidated — useful for discovering unintentionally-heavy transitive deps (e.g. a dashboard re-renders because one of its metrics modules has a runtime reference to the changed module).

## When the diagnostics disagree with each other

The host-side hooks are best-effort and the page may die mid-capture. Trust this precedence:

1. `renderStage` — set synchronously by the host.
2. `inFlightModuleImports` — read from the loader which is still alive even after the timeout.
3. `cardDocsInFlight` / `fileMetaDocsInFlight` / `queryLoadsInFlight` — read from the store; can go stale if the store reset between timeout fire and capture.
4. `docsInFlight` number — legacy, only use if none of the above are present.

If `renderStage` says `buildModel:fetching-source` but `cardDocsInFlight` is empty, trust `renderStage` — the store clears its in-flight map once a load resolves, including failed loads, but the stage isn't touched until the next stage sets it.

## Reproducing a render interactively

Sometimes the written diagnostics aren't enough — you want to replay the exact render the indexer saw in a real browser (Chrome MCP, Puppeteer, or your own tab) to step through it, watch network, edit source and reload, etc.

There are two paths, depending on what you have access to:

- **Path A — a diagnostic session from `boxel realm-server render-token`** (the common case, on staging, production or local). The operator asks the realm server for a short-lived, read-only session that reads the card as the indexer does, then you drive Chrome MCP straight at the `/render` route. Works for any card, without changing server config or triggering a reindex.
- **Path B — the `prerenderer-reproduce` log channel** (local dev, or when you need the exact render URL the indexer visited, options and nonce included). Turn on a debug log level on the realm server, trigger a reindex, and copy the URL from the log line; the sessions still come from Path A's mint.

Path A is faster, doesn't require server config changes, and works against staging/prod without touching the running fleet. Path B captures the exact URL of a render that already happened. The indexer's own sessions are never logged: they are render sessions (ADR 051), and a diagnostic session reads as the same user with the same scope. The "Visiting a render page" / Chrome MCP / `__boxelRenderDiagnostics()` recipe below is shared between the two paths.

### Path A — a diagnostic session (the common case)

The operator runs, in their own shell:

```sh
export BOXEL_REALM_SECRET_SEED=…   # this environment's seed; or let the command prompt for it
boxel realm-server render-token <card-url> --note '<who is asking, and why>'
```

The command signs an **operator token** for `diagnostic-render` with the seed on the operator's machine — the seed itself is never sent — and posts the card to the realm server's `/_diagnostic-render-token` endpoint. The server issues one **diagnostic session** per realm the card's render reads and answers with the `boxel-session` map the render tab reads, plus the host app the render route is served from. The command builds the render URL and writes both to `/tmp/boxel-diagnostic-render.json` (mode 0600). It prints the render URL, who the session reads as, the realms it covers and its expiry. It never prints the session unless `--json` is given.

Options:

- `--note <text>` (required, at most 300 characters): who is asking and why. The server logs it with the mint and with every request the session is used on. A name in it is recorded as given; nothing verifies it.
- `--realm-server <url>`: the realm server that holds the card. It defaults to the card URL's origin, which is right for a card on the environment's own realm server (`https://realms-staging.stack.cards`, `https://localhost:4201`). Pass it for a card on a published realm's domain. Its origin must be the one the server knows itself by (its `--serverURL`), because the operator token is signed for that origin alone.
- `--realm-only`: cover only the card's own realm. Without it, the mint covers every realm the realm owner may read — the same set the indexer's render carries — so private cross-realm `linksTo` and query fields resolve as they do in indexing.
- `--format isolated|embedded|fitted|atom` (default `isolated`) and `--clear-cache` (drop the loader cache before the render) shape the render URL.
- `--output <path>` / `--no-output`, and `--json` to print everything the file holds, the session included.

`boxel realm-server` is hidden from the CLI's general help; `boxel realm-server render-token --help` shows the options. When asked for "the steps to make a render token", give the operator the two commands above, filled in with the card URL, and ask them to tell you once the file is written.

#### Hard rule: Claude never sees the seed

- Do NOT ask the user for the seed.
- Do NOT propose pasting the seed into the conversation, into a file Claude can read, or via any other channel. Do NOT run `render-token` yourself with a seed in the environment, and do NOT suggest the `!` prefix for it — that runs in this session.
- Do NOT call `aws ssm get-parameter` against `REALM_SECRET_SEED` — Claude's `boxel-claude-readonly` role rejects it anyway, but don't try.

The operator fetches the seed however they like (SSM, dev-env, prompt) and runs the command in their own shell. Claude consumes only the file below.

Why: the seed signs anything — any user, any permissions, any realm, and the operator endpoints. A diagnostic session is read-only, bound to the card's realm or to the realms its owner may read, and gone in fifteen minutes; the seed is unbounded.

#### The file Claude reads

`/tmp/boxel-diagnostic-render.json` (chmod 600):

```json
{
  "id": "<uuid shared by every session of this mint>",
  "card": "https://realms-staging.stack.cards/example-user/example-realm/ExampleCard/1",
  "realm": "https://realms-staging.stack.cards/example-user/example-realm/",
  "user": "@example-user:stack.cards",
  "scope": "owner-read-set", // or "realm" with --realm-only
  "realms": [
    "https://realms-staging.stack.cards/example-user/example-realm/",
    "…"
  ],
  "hostURL": "https://boxel-host-staging.stack.cards/",
  "mintedAt": "<iso>",
  "expiresAt": "<iso>", // 15 minutes after mintedAt
  "session": "{\"<realm>\":\"eyJ…\", …}",
  "renderURL": "https://boxel-host-staging.stack.cards/render/…/html/isolated/0"
}
```

Before using it, check:

- `expiresAt` is in the future. Fifteen minutes is short; a long profiling session needs a fresh mint, which is one more run of the command.
- `card` is the card you're rendering — a different card means a different `renderURL`. Another card in one of the covered `realms` can reuse the session with a render URL you build yourself (below).
- `mintedAt` is from this investigation, not a leftover file.

If a check fails, ask the operator to re-run the command. Don't reuse stale files.

#### The `/render` URL

`renderURL` in the file is ready to use. To render another card under the same session, or with other options, build it the way the prerender does (`packages/realm-server/prerender/render-runner.ts`, and `buildRenderURL` in `packages/boxel-cli/src/commands/realm-server/render-token.ts`):

```
<hostURL>render/<encodeURIComponent(cardUrl + '.json')>/<nonce>/<encodeURIComponent(JSON.stringify(options))>/html/<format>/0
```

- **`<hostURL>`** — from the file. It is the realm server's `--distURL`, the host app the prerenderer renders against (`https://boxel-host-staging.stack.cards/` on staging, `https://localhost:4200/` locally).
- **card URL** — the card's file URL **including `.json`** (the indexer renders the `.json` file, not the bare card id). Omitting `.json` lands you on the host's login page because the route doesn't match.
- **`<nonce>`** — any string; `1` is fine.
- **options** — the render-route options (`packages/runtime-common/render-route-options.ts`): `{"cardRender":true}` for the indexer's card-render pass, `{"cardRender":true,"clearCache":true}` to drop the loader cache first, `{}` for no special pass.
- **`<format>`** — `isolated` (matches the indexer), `embedded`, `fitted` or `atom`.
- **`/0`** — recursion depth; always `0` for a card render.

All six dynamic segments must be present and correctly encoded, or the route doesn't match and the host falls through to its login page.

#### Chrome MCP recipe (Path A specific — order matters)

`localStorage['boxel-session']` must be set BEFORE navigating to `/render`. The render route reads it on initial load; if the session isn't there yet, the auth resolves as anonymous and the route 401s before any of the diagnostic surface is reachable.

```
1. mcp__chrome-devtools__new_page → <hostURL>   (any same-origin document to set localStorage on)
2. mcp__chrome-devtools__evaluate_script → localStorage.setItem('boxel-session', <session from the file>)
                                           — the file's `session` field verbatim: a JSON-stringified
                                           map, NOT a bare JWT.
3. mcp__chrome-devtools__navigate_page → <renderURL>
4. mcp__chrome-devtools__evaluate_script → document.querySelector('[data-prerender]')?.dataset.prerenderStatus
                                           polls 'loading' → 'ready' / 'error' / 'unusable'.
5. Once stable, evaluate __boxelRenderDiagnostics?.() to grab the live diagnostic blob,
   and inspect the console / DOM for the unminified throw.
```

If step 4 returns `null` (no `[data-prerender]` element) and the body shows a JSON `instance-error`, the request reached the host but failed auth — usually one of:

- The session expired (`expiresAt`); re-mint.
- The card is in a realm the mint didn't cover — `--realm-only` was given, or the realm isn't one the owner reads. The file's `realms` lists what the mint covered.
- The card URL in the render URL is missing `.json`.
- localStorage wasn't set before navigation (set it, then reload).

#### What the session can and can't do

Each session reads as the realm owner with realm authority, exactly as the indexer's render does, so searches find what the realm ACL grants the owner and policy doesn't scope them. Beyond that it is narrow (`packages/runtime-common/diagnostic-session.ts`; the `realm-auth` skill has the verification detail):

- **Read-only.** A realm refuses any request needing write or administration (403), including on a world-writable realm, where a write presented with an expired diagnostic session is refused too.
- **Captures are drawn as no one.** A `_capture/` request with the session is served what an anonymous reader would be, and `_sign-capture-urls` hands its URLs back unsigned, so nothing outlives the session carrying the owner's identity.
- **Only its realms.** A session minted with `--realm-only` is accepted by the card's realm alone, and by the federated read endpoints (`_federated-search`, `_federated-info`, `_federated-types`, `_federated-index-counts`) only for a request naming that realm alone. A default session is accepted wherever the owner may read at the time it is used. The file's `scope` says which.
- **Nowhere else.** It is signed under its own key, so every other realm-server route (`_user`, `_user-keys`, `_request-forward`, `_realm-auth`, the operator endpoints, …) refuses it on its signature.
- **Fifteen minutes**, with the lifetime checked by every verifier against its own clock.

#### Who rendered what: the `diagnostic-render` log channel

The realm server logs every mint and every request a session is used on, on the `diagnostic-render` channel at `info`:

```
diagnostic session <id> minted for card <card> as <owner>, reading <realms> until <iso>; operator note: "<note>"; from <client address>, operator token signed <iso>
diagnostic session <id> read GET <url> as <owner>; minted for card <card>, operator note: "<note>"
diagnostic session <id> read POST /_federated-search for realms <realms> as <owner>; …
```

To answer "was this card rendered for diagnosis, and by whom?", search CloudWatch for `diagnostic session` on the realm server's log group and join on the id. The operator token carries no identity, so the note is the account of who asked, recorded as given; the client address and the token's signing time are what the server observed itself.

**Public realms (`'*': ['read']`) don't need a session.** Published realms always have this. Rendering a published card works without one. A covering session is still accepted there and logged, and the read is made as the owner it names, as on any other realm.

#### When this is the right path

- A specific card is failing in indexing on staging/prod and you want unminified Chrome stack frames + a `__boxelRenderDiagnostics()` snapshot.
- You're iterating on a card template locally and want to skip the reindex step entirely.
- You want to compare a render under different `RenderRouteOptions` (e.g. with vs without `clearCache`).

When this is **not** the right path:

- You need the exact URL, options and nonce of a _historical_ render — use Path B for the URL.
- You're triaging a stall during the indexer's own pass and want diagnostics on the _real_ indexer's tab — Path A reproduces in a fresh tab; the indexer's tab is its own thing.

### Path B — the `prerenderer-reproduce` log channel

`packages/realm-server/prerender/render-runner.ts` defines a dedicated logger `prerenderer-reproduce` that emits a line **per card render** with a ready-to-use URL. It never prints the sessions the render held:

```
manually visit prerendered url <card-id> at: <boxel-host>/render/<encoded-card-id>/<nonce>/<encoded-options>/html/isolated/0 (with sessions from `boxel realm-server render-token`)
```

This channel is **off** by default. Turn it on by adding `prerenderer-reproduce=debug` to `LOG_LEVELS` when starting the realm server. Example:

```sh
LOG_LEVELS='prerenderer-reproduce=debug' pnpm start-all
# or, alongside other levels:
LOG_LEVELS='*=info,prerenderer-reproduce=debug' pnpm start-all
```

Then trigger the render you care about (see [Triggering a reindex](#triggering-a-reindex) below — this is where your user JWT gets used) and grep the realm-server log for `manually visit prerendered url`. Mint sessions as in Path A, put the whole map into `localStorage['boxel-session']` on the host tab, and navigate to the URL — don't extract just one JWT from the map, the host needs the full map to handle cross-realm fetches.

### Minting the user JWT to trigger the reindex

The per-realm reindex endpoints (`POST <realm>_reindex`, `POST <realm>_full-reindex`) are authenticated — they require a realm-scoped JWT on the `Authorization` header. Mint one the same way the UI does, in two hops:

1. **Matrix login**, user/password → Matrix access token, then request an OpenID token:

   ```sh
   # Step 1a: Matrix password login
   curl -s -X POST "$MATRIX_URL/_matrix/client/v3/login" \
     -H 'Content-Type: application/json' \
     -d '{"type":"m.login.password","identifier":{"type":"m.id.user","user":"<user>"},"password":"<pw>"}' \
     | jq -r .access_token

   # Step 1b: trade for an OpenID token
   curl -s -X POST "$MATRIX_URL/_matrix/client/v3/user/<@user:server>/openid/request_token" \
     -H "Authorization: Bearer <access_token>" \
     -d '{}'
   ```

2. **Realm-auth exchange**, OpenID token → realm-scoped JWT:

   ```sh
   curl -s -X POST "$REALM_SERVER/_realm-auth" \
     -H 'Authorization: <realm-server-JWT or matrix-openid-token, per handler>' \
     -H 'Content-Type: application/json' \
     -d '{ "user": "@user:server", "realms": ["<realm-url>/"] }'
   ```

   The response carries a map of `{ <realm-url>: <realm-JWT> }`, covering the realms the user has a permission row of their own for. Add `?include-public=true` to the URL to also get tokens for realms only world-readable to them. **That** is the token you pass on `Authorization` when calling the reindex endpoint in the next section. It's _not_ the token the prerender tab uses — that one comes from the `prerenderer-reproduce` log.

Three different JWTs float around in this area, so always be explicit about which one you mean:

| Token                                                        | Who mints it                                                                                                                                 | Used for                                                                             |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Realm-server-level JWT                                       | `/_realm-auth` top-level, signed by server secret seed                                                                                       | Server admin endpoints (publish, etc.); _not_ accepted by card endpoints             |
| Realm-scoped JWT (this section)                              | Same `/_realm-auth` call, one per realm in the response map                                                                                  | Authenticating as a user to a specific realm — including `POST <realm>_full-reindex` |
| Indexer `boxel-session` value (from `prerenderer-reproduce`) | Minted internally by the indexer — a JSON-stringified `{ <realmUrl>: <realm-scoped-JWT> }` map, one entry per realm the indexer has auth for | Pasted verbatim into `localStorage['boxel-session']` on the prerender tab            |

Mix them up and you get 401s with no obvious reason.

### Visiting a render page

The render URL format is what the indexer uses and what `prerenderer-reproduce` logs:

```
<boxel-host>/render/<encoded-card-id>/<nonce>/<encoded-options>/html/isolated/0
```

- `<boxel-host>` — `HOST_URL` / whichever host the realm server points its prerender at (usually `https://localhost:4200` locally).
- `<encoded-card-id>` — `encodeURIComponent(url)`; e.g. `http%3A%2F%2Flocalhost%3A4201%2Fuser%2Fmyrealm%2FProduct%2F1.json`.
- `<nonce>` — monotonically-incremented per prerender call; `1` is fine for manual replays.
- `<encoded-options>` — `encodeURIComponent(JSON.stringify(renderOptions))`; `%7B%7D` (`{}`) works.
- `html/isolated/0` — format / format-variant / recursion-depth; what card rendering uses.

Before navigating, set `localStorage['boxel-session']` to the **full JSON string** that the `prerenderer-reproduce` log prints after `boxel-session = ` (a `{ <realmUrl>: <jwt> }` map, not a single JWT — the host `JSON.parse`s it). Without it the page sees an unauthenticated load and the store fails to fetch anything. If you set it to a bare JWT by mistake, the page fails on `JSON.parse` at load.

### Chrome MCP / headful replay recipe

```
1. mcp__chrome-devtools__navigate_page → <boxel-host>  (any page under the host so we can set its localStorage)
2. mcp__chrome-devtools__evaluate_script → localStorage.setItem('boxel-session', '<session-value-from-log>')
   // <session-value-from-log> is the JSON string the reproduce log printed after `boxel-session = `
   // (a `{ <realmUrl>: <jwt> }` map), not a bare JWT.
3. mcp__chrome-devtools__navigate_page → <render-url from the log>
4. mcp__chrome-devtools__wait_for   → text like the card's title, or poll data-prerender-status
5. mcp__chrome-devtools__evaluate_script → document.querySelector('[data-prerender]').dataset.prerenderStatus
   // returns 'loading' | 'ready' | 'error' | 'unusable'
6. Once 'ready', inspect the DOM, the console, the network tab — anything the indexer would have seen.
```

The container's `data-prerender-status` attribute is the authoritative "the page is done" signal for manual replays — same one the indexer waits on. `ready` means the snapshot would have been taken; `error` / `unusable` means the indexer would have captured the error state.

For slow-load investigation you can also grab live diagnostics with the same hook the indexer uses:

```js
(globalThis as any).__boxelRenderDiagnostics?.()
```

It returns the current `RenderTimeoutDiagnostics` blob — `renderStage`, in-flight arrays, etc. Evaluate it repeatedly while the page is stuck to see which array is growing / which stage is stalled.

### Triggering a reindex

There are two families of reindex endpoints. Pick based on what auth you have:

**Per-realm, user-authenticated** (the common case — use the realm-scoped JWT you minted above):

```sh
# Default reindex: refreshes stale entries based on mtime / error state.
curl -X POST \
  -H "Authorization: $REALM_SCOPED_JWT" \
  -H "Accept: application/json" \
  -H "Content-Type: application/json" \
  -d '{}' \
  "<realm-url>_reindex"

# Full reindex: clears last-modified state so every file is revisited.
curl -X POST \
  -H "Authorization: $REALM_SCOPED_JWT" \
  -H "Accept: application/json" \
  -H "Content-Type: application/json" \
  -d '{}' \
  "<realm-url>_full-reindex"
```

Both return `204 No Content` and enqueue `userInitiatedPriority` jobs. The caller must have write permission on that realm — the server checks the JWT against the realm's permission table. This is the path the in-browser "reindex" / "full reindex" commands take.

**Gotcha**: the realm router matches routes by MIME, not just path — these endpoints are registered with `SupportedMimeType.JSON`, so omitting `Accept: application/json` makes the request fall through to the card-GET/POST handler and you get a confusing `404 not found` against a phantom card at `/_full-reindex`. Always send the Accept header and a JSON body (even `{}`).

**Grafana shared-secret** (admin / ops path — only works if `GRAFANA_SECRET` is configured on the server):

```sh
# Single realm
curl -X POST -H "Authorization: Bearer $GRAFANA_SECRET" \
  "$REALM_SERVER/_grafana-reindex?realm=<realm-path-without-leading-or-trailing-slash>"

# Full server (enqueues one full-reindex job covering every realm on this server)
curl -X POST -H "Authorization: Bearer $GRAFANA_SECRET" "$REALM_SERVER/_grafana-full-reindex"
```

`POST` with `Authorization: Bearer <secret>`. Clears module caches before enqueuing. Use when you don't have a user account on the realm but do have access to the server's grafana secret.

A single card (not a whole realm) re-renders the moment you save its backing file, so "reindex one card" usually means "save the file, then watch the next log lines and DB rows for that card" — no endpoint call needed.

### Putting it together — a full reproduction

Locally on a private realm where indexing is flaky:

```sh
# Terminal 1 — realm server with reproduce channel on
LOG_LEVELS='*=info,prerenderer-reproduce=debug' pnpm start-all

# Terminal 2 — mint the realm-scoped user JWT (matrix-login → /_realm-auth),
# save it as $REALM_SCOPED_JWT. See "Minting the user JWT" above.

# Terminal 2 — kick off a full reindex using that JWT.
# NOTE the Accept header + JSON body: the route is registered with
# SupportedMimeType.JSON, so without them the request falls through to
# the card handler and you get a confusing "phantom card at /_full-reindex"
# 404 instead of the 204 that means "job enqueued".
curl -X POST \
  -H "Authorization: $REALM_SCOPED_JWT" \
  -H "Accept: application/json" \
  -H "Content-Type: application/json" \
  -d '{}' \
  "https://localhost:4201/user/<realm>/_full-reindex"

# Terminal 1 — grep for the indexer's reproduce line for the card you're chasing
grep 'manually visit prerendered url .*<card-id>' realm-server.log | tail -1
# The line hands you: a render URL, plus the full `boxel-session` JSON
# string the indexer's tab is using (a { <realmUrl>: <jwt> } map).

# Now paste the URL + that full JSON string into Chrome MCP (or any real
# browser): set localStorage['boxel-session'] to the whole string from
# after `boxel-session = ` (don't extract one inner JWT), navigate to
# the URL, poll data-prerender-status, call __boxelRenderDiagnostics()
# while the page is stuck.
```

Two different tokens do two different jobs: the user-minted realm-scoped JWT got you the reindex, the indexer's full session map gets the browser tab past its auth checks for every realm the render touches.

If `GRAFANA_SECRET` is configured on your server, you can skip the user-JWT step and use `curl -k -X POST -H "Authorization: Bearer $GRAFANA_SECRET" https://localhost:4201/_grafana-full-reindex` instead (no MIME gotcha on the grafana endpoints). In dev the per-realm JWT path is almost always easier.

## Prerender capacity tuning knobs

Three env vars control the per-prerender-server shape. They're resolved once at `PagePool` construction; changes require a process restart.

| Env var                               | Default                                                                                                 | What it controls                                                                                                                                                                                                                                | When to change it                                                                                                                                                                                                                                                                                                 |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PRERENDER_PAGE_POOL_MIN` / `_MAX`    | unset → fixed pool of `options.maxPages` (5)                                                            | Dynamic-pool envelope. The pool boots at MIN, expands up to MAX under saturation, contracts back to MIN after sustained idle. The live capacity is what the server reports to the manager on each heartbeat, which drives warm-vacancy routing. | Fleet capacity. Raise MAX when `waits.semaphoreMs` dominates `launchMs` across rows from all realms (server-wide saturation); lower MAX if you need to reduce memory footprint and you can confirm from snapshots that pending rarely approaches `totalTabs`. Setting MIN === MAX disables expansion/contraction. |
| `PRERENDER_AFFINITY_TAB_MAX`          | `5` (clamped to the effective pool max: `PRERENDER_PAGE_POOL_MAX` when set, otherwise fixed `maxPages`) | Max tabs a single affinity (realm or user) can simultaneously hold from the pool.                                                                                                                                                               | Rarely. Must be ≥ 2 for the self-referential prerender deadlock to be prevented — PagePool logs a warning at startup when it isn't. Lower only if you want to force multi-realm fairness at the tab-routing level.                                                                                                |
| `PRERENDER_AFFINITY_FILE_CONCURRENCY` | unset → `max(1, PRERENDER_AFFINITY_TAB_MAX − 1)` (the deadlock-safety ceiling)                          | Cap on concurrent `file` renders within a single affinity. Module and command calls bypass admission; they're never capped by this knob.                                                                                                        | Cross-realm fairness. When one realm's fan-out (e.g. a catalog reindex) is stealing render budget from every other realm, lower this below the ceiling to reserve tabs for other affinities. The effective cap is always `min(env, ceiling)` so this can't accidentally break the deadlock-safety invariant.      |

**Default invariant**: when `PRERENDER_AFFINITY_FILE_CONCURRENCY` is unset, the effective file-admission cap equals the deadlock-safety ceiling — same behavior as before the knob existed. Changing the knob is an explicit operator decision driven by `admissionMs` telemetry; don't adjust it without data.

When the cap is active and below the ceiling, PagePool logs one info line at construction:

```
file-queue admission: cap=2 (affinityTabMax=5, deadlock-safety ceiling=4)
```

Grep for `file-queue admission: cap=` in prerender-server logs to confirm the effective value in a running fleet.

## Extending the diagnostics

Which path a new signal takes depends on when it can be read, and most useful signals want both.

**A signal only a stalled render can produce** (what is in flight, what the thread is doing) goes on the timeout path: add it to `RenderTimeoutDiagnostics` in `packages/runtime-common/index.ts` (optional field), populate it in `packages/realm-server/prerender/utils.ts` (the `withTimeout` capture block) by evaluating a new globalThis hook on the page, and expose that hook from `packages/host/app/routes/render.ts::__boxelRenderDiagnostics`. Remember to also surface it on the error log line in `withTimeout` so operators see it without opening the JSON.

**A signal every visit can produce** — a timing, a count, an attribution — belongs on the success path, or it only exists for the renders that failed, which are not the ones a throughput question is about. Add it to `PrerenderMetaDiagnostics` (or to `BuildModelDiagnostics`, which both shapes extend, when the timeout path should carry it too) and emit it from the host route that measures it: `packages/host/app/routes/render/meta.ts` for the meta route's own work, or the `render` route's model via `Model.buildModelDiagnostics` for anything the model build does. Bound anything unbounded with the shared floor/cap helpers in `packages/host/app/utils/render-diagnostics.ts` — a per-item breakdown that a wide card can grow without limit will bloat every row's blob.

Either way the Prerenderer decorator lifts it onto `response.meta.diagnostics` and the indexer persists it into `diagnostics` unchanged.
