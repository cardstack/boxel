---
name: host-routes-diagnosis
description: >-
  Read the routing telemetry the realm server writes for each page request
  that a realm's host routes answered — one JSON log line per request on the
  `boxel:host-routes` channel (the same `| json` convention as
  `boxel:search-shape` and `boxel:operations`). Each line names the requested
  URL and the host URL, the route that answered and its form (`fixed-card`,
  `redirect`, `card-id`, `field-match`), every route the resolver tried in
  order with its lookup (the load URL or the search filter, the result count,
  the card chosen, the read check, the membership check), the siblings that
  missed before it, the outcome (served, redirected, not found, 503, 429) and
  the time in each layer (matching, each lookup, serving the page). Use it to
  answer: (1) why did `/posts/<slug>` on a site answer 404, serve the wrong
  card, or redirect somewhere unexpected; (2) which sibling route at `/:slug`
  served a path, and which ones missed first; (3) why a nested path such as
  `/c/<category>/<product>` answered 404 — membership or a miss at the parent;
  (4) why a page answered 503 or 429 instead of the not-found card; (5) where
  a slow routed page spent its time — the route searches or the page build;
  (6) how many lookups a site's routes cost per request. Local, staging and
  production. For staging/prod this layers on `aws-access` and `tail-logs`.
allowed-tools: Read, Grep, Glob, Bash
---

# Host routes diagnosis

A realm's `hostRoutingRules` (validated into a route tree, `packages/runtime-common/host-routes.ts`) decide what a page request on the realm answers: a fixed card, a redirect, or a card found through a **card id template** (a load by id) or a **field match** (a search). The resolver (`packages/runtime-common/host-route-resolver.ts`) walks the tree and returns a trace of each route it tried. The realm server's page handler (`packages/realm-server/handlers/serve-index.ts`) acts on the result.

For each page request a route answered, the realm server writes one line that joins the resolver's trace with the lookups' timings and the response status. This skill is about reading that line.

## Where the lines come from

**`boxel:host-routes`** — one flat JSON object per line, `channel: "boxel:host-routes"`, written at `info` level by `packages/realm-server/lib/host-route-telemetry.ts`. Its comments are the authority on what a field means. A line is written when a fixed route matched the request path, or when the dynamic route resolver ran for it. A request that no route was consulted for writes nothing.

| field                     | meaning                                                                                                                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `realmURL`                | the routing realm                                                                                                                                                                        |
| `hostURL`                 | the host URL the request came in on; `null` for a request to the realm's own URL                                                                                                         |
| `requestedURL`            | the URL the visitor asked for, on the host URL when there is one, without its query string                                                                                               |
| `path`                    | the request path relative to the realm's root, still percent-encoded                                                                                                                     |
| `resolution`              | `fixed` (a fixed route matched; the resolver did not run), or the resolver's result: `card`, `redirect`, `alias`, `nothing`, `error`                                                     |
| `nothingReason`           | for `nothing`: `no-matching-route`, `every-route-missed`, `invalid-path`                                                                                                                 |
| `routePath` / `routeKind` | the route that answered (the route the resolver's result names) and its form. Null for `nothing`, even when a parent route resolved before its children missed                           |
| `routePosition`           | its position in the tree: `"3"` is the fourth top-level route, `"4.0"` the first child of the fifth                                                                                      |
| `cardURL`                 | the card the routes chose                                                                                                                                                                |
| `outcome` / `status`      | what the visitor got: `served` (2xx, 304), `redirected` (3xx), `not-found` (404), `rate-limited` (429), `unavailable` (503), `other`. A thrown error records its own 4xx/5xx, or 500     |
| `redirectPath`            | for a redirect, the pathname the visitor is sent to, on the host URL when there is one (never its query string)                                                                          |
| `passedOn`                | the page handler passed the request on to the realm, which answered it (a generic-Accept request for a path that holds a file)                                                           |
| `error`                   | for `resolution: "error"`, the failed lookup's message                                                                                                                                   |
| `routesTried`             | routes the resolver tried                                                                                                                                                                |
| `missedSiblings`          | of those, how many missed                                                                                                                                                                |
| `lookupCount`             | loads and searches the resolver ran                                                                                                                                                      |
| `membershipFailures`      | child routes whose card did not link to the parent route's card                                                                                                                          |
| `readDenied`              | loads the realm refused with 401/403: a card the visitor can't read                                                                                                                      |
| `matchMs`                 | the resolver's own work: matching the path against the routes and the membership checks, which read links on cards already loaded                                                        |
| `lookupMs`                | the sum of the lookups' times; each lookup's read check is part of it, as the realm checks read access as it answers                                                                     |
| `resolveMs`               | `matchMs` + `lookupMs`                                                                                                                                                                   |
| `serveMs`                 | everything else the request took: the realm and route reads before resolution, the not-found checks, the stored markup reads, the alias's canonical-address check, and building the page |
| `totalMs`                 | the whole page handler                                                                                                                                                                   |
| `steps`                   | a JSON **string**: the routes the resolver tried, in order (below). Past 8000 characters, the last steps are dropped, so it always parses, and `stepsTruncated` then says so             |

Each element of `steps`:

| key                         | meaning                                                                                                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `route`, `position`, `kind` | the route tried                                                                                                                                                                                                    |
| `outcome`                   | `resolved`, `redirect`, `miss`, `error`                                                                                                                                                                            |
| `reason`                    | for a miss: `no-results`, `not-found`, `not-in-parent`, `outside-realm`, `invalid-card-id`, `invalid-redirect-target`                                                                                              |
| `lookup`                    | `load` (card id template) or `search` (field match)                                                                                                                                                                |
| `loadURL`, `found`, `read`  | a load: the URL the template filled in, whether a card came back, and the read check (`allowed`, `denied`, `not-found`). No test covers `denied`, because the test realms let an anonymous visitor read every card |
| `filter`, `results`         | a search: the whole filter it ran (the `eq` on the matched fields, and the route's `where`), and how many cards came back                                                                                          |
| `ms`                        | the lookup's time                                                                                                                                                                                                  |
| `membership`                | a child route's check that its card links to its parent's card: `passed` or `failed`                                                                                                                               |
| `card`                      | the card the route resolved                                                                                                                                                                                        |

No line carries the query string, a header, a cookie or anything else about the visitor. The `filter` values are the request path's own segments and the route's authored `where`.

## The traps

### 1. `steps` is a string, so parse it twice

`steps` is one JSON string, not nested JSON, so a route list doesn't become one Loki label per route. In LogQL, read it with `line_format "{{.steps}}"`. For a per-step question, pull lines out with `tail-logs --json` and parse `steps` with `jq 'fromjson'`.

### 2. A 404 the routes didn't decide

`outcome: "not-found"` with `resolution: "nothing"` is the routes' answer. But a path some route matched that resolved to nothing is still served when it is a card's own path or a file of the realm. Such a request records `resolution: "nothing"` with `outcome: "served"`. That is the designed fallback, not a bug.

What a 404 page shows is not in the line. The realm names its 404 page with a top-level routing rule whose path is `404` (no leading `/`) and whose `card` is the card's id. The page is that card's stored markup; without the rule it is the platform's own screen. When a site shows the platform's screen and its `realm.json` has the rule, look for the `invalid-status-page` warning in the stored route tree (`realm_meta.value.hostRoutes.warnings`): validation drops a rule whose card is in another realm, that sets something other than `card`, or that comes after an earlier `404` rule. A card that a visitor who isn't signed in can't read is not sent as stored markup either. A rule whose path is `500` names the error page the same way: on a host URL, a page whose card is in an error state in the index (`boxel_index.has_error`, or a current render error on `prerendered_html.error_doc`) answers 500 with that card's stored markup, and a `debug` log line says `answers 500`. Without the rule such a page is served as any other, and the app shows its own error view.

### 3. A miss for a card the visitor can't read looks like a miss for no card

A card the visitor can't read counts as a miss, so the next sibling tries. Only a `load` step tells the two apart, by `read: "denied"` against `read: "not-found"`. A `search` step can't: the realm leaves the cards the visitor can't read out of the results, so both read as `results: 0`. To tell them apart for a search, check the realm's permissions and the card's read policy.

### 4. A 503 with no line

A path that only a route dropped for an unreadable type matches answers 503. When the realm still has a dynamic route, the resolver runs first, so the line shows `resolution: "nothing"` and `outcome: "unavailable"`. When no dynamic route remains, or when the routes can't be read from the index (`HostRoutesReadError`), the resolver doesn't run and there is no line. Both cases write a `realm-server:host-routes` warning (`… answers 503: …`); search for that text. A 429 always has a line: a rate-limited lookup ends the resolution with `resolution: "error"`.

### 5. Only the first resolution is the request's

An alias route (a card route with a `"statusCode"` of 301 or 302) checks its canonical address by resolving that address too. That second resolution is part of `serveMs`, not of `steps`. The line's `steps` are always the requested path's.

### 6. No correlation id

The line has no correlation id. Join it to the realm server's request line (`--> GET <accept> <url>: <status> … dur=<n>ms`) by the URL and the timestamp.

## Querying it

For staging/prod, read **`aws-access`** first (the AWS session and Loki auth); `tail-logs` wraps the Loki plumbing. Keep the `|=` line filter ahead of the first `| json`, or the parser reads every realm-server line in the range and the query times out. Deployed lines arrive firelens-wrapped (`{"log":"…"}`), so unwrap them before the real parse, as the sibling channels do:

```logql
{service="realm-server", env="$env"} |= "boxel:host-routes" | json
  | line_format "{{ if .log }}{{ .log }}{{ else }}{{ __line__ }}{{ end }}" | json
  | channel="boxel:host-routes"
```

The recipes write `<routes>` for that selector. Put it in place before you paste a recipe into Grafana Explore.

### Why did this path answer what it did?

```logql
<routes> | path="/posts/hello-world"
  | line_format "{{.status}} {{.resolution}} {{.routePath}} {{.cardURL}} {{.steps}}"
```

Read `steps` from the top: each `miss` names its `reason`, and the first `resolved` step is the route that committed its level.

### Outcomes for one site

```logql
sum by (outcome, resolution) (count_over_time(<routes> | hostURL="https://example.boxel.site/" [15m]))
```

### Paths that answer 404, and 503 or 429

```logql
<routes> | outcome="not-found" | line_format "{{.requestedURL}} {{.nothingReason}}"
<routes> | outcome=~"unavailable|rate-limited" | line_format "{{.requestedURL}} {{.status}} {{.error}}"
```

### Which sibling serves `/:slug`, and how often others miss first

```logql
sum by (realmURL, routePath, routePosition) (count_over_time(<routes> | missedSiblings > 0 [1h]))
```

Each miss is one extra lookup per request. A route that is mostly missed before its sibling answers is a candidate to move after that sibling.

### Where a slow routed page spent its time

```logql
quantile_over_time(0.95, <routes> | unwrap lookupMs [5m]) by (realmURL)
quantile_over_time(0.95, <routes> | unwrap serveMs [5m]) by (realmURL)
```

High `lookupMs` is route searches. Read the `realm:search-timing` and `boxel:search-shape` lines for the same window (`search-shape-diagnosis`). High `serveMs` is the page build or the not-found checks, not routing.

### From a laptop via `tail-logs`

```bash
packages/observability/scripts/tail-logs.sh --env staging --service realm-server \
  --filter 'boxel:host-routes' --since 30m --no-follow

# one site's lines, as JSON, with the steps parsed
packages/observability/scripts/tail-logs.sh --env staging --service realm-server \
  --filter 'boxel:host-routes' --since 30m --no-follow --json \
  | jq '.data.result[].values[][1] | fromjson
      | if has("log") then .log | fromjson else . end
      | select(.hostURL == "https://example.boxel.site/")
      | {requestedURL, status, routePath, steps: (.steps | fromjson)}'
```

Production needs `--confirm`.

### Locally

The development realm server writes its stdout to `${BOXEL_LOG_DIR:-/tmp/boxel-logs}/realm-server.log`, so without the observability stack:

```bash
grep -h 'boxel:host-routes' /tmp/boxel-logs/realm-server.log | tail -20 \
  | jq '{requestedURL, status, outcome, routePath, steps: (.steps | fromjson)}'
```

With the local stack up (`packages/observability`, `docker compose up -d`), the recipes above work in Grafana at `http://localhost:3001` with `env="local"`, or through `tail-logs.sh --env local`.

### Longer windows

Loki keeps a short query window and every query shares one small task with the alert rules (the `tail-logs` skill's caveats). For counts over days, use CloudWatch Logs Insights on `ecs-boxel-realm-server-staging` or `ecs-boxel-realm-server-production`. The pattern skips any quotes and escapes around a value, so it matches whether the message is the record or a wrapped copy of it:

```text
fields @message
| filter @message like /boxel:host-routes/
| parse @message /outcome\W+(?<outcome>[a-z-]+)/
| stats count(*) by outcome
```

## Turning it off

The channel is a named logger like any other: `LOG_LEVELS=boxel:host-routes=none` silences it.

## See also

- `docs/adr/036-route-dynamic-host-paths-through-two-declarative-route-forms-and-one-shared-resolver.md` — what the resolver does, and why it never reads the clock (so timing is measured around its lookups).
- `search-shape-diagnosis` — what a field match's search cost the index.
- `tail-logs`, `aws-access` — reaching Loki and CloudWatch.
