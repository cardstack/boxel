---
name: mcp-diagnosis
description: >-
  Diagnose a connector's tool call at `/mcp` — Boxel's MCP server, which
  claude.ai, ChatGPT, boxel-cli and other outside apps call with an OAuth
  token — from the realm server's `boxel:mcp` log channel (one `tool-call`
  JSON line per call, plus `resource-read`, `rate-limited`,
  `prerender-pool-use` and `probe-record` lines). Follows one call by its
  `callId` from its `tool-call` line to the `boxel:procedures` line of each
  realm procedure it ran (Clear's decision, the policy gate's decision, how it
  ended) and to the gate's `boxel:operations` records, and says which skill
  takes over at each layer: a token or scope the resource's controller refused
  goes to `oauth-provider`, a policy decision to `operations-diagnosis`, and a
  refusal before the gate (the ACL, a session, Clear) to `realm-auth`. Answers:
  (1) why did this tool call fail or answer `refused`, and which layer decided
  it; (2) a `not-found` that is really a policy denial; (3) a call with no
  `boxel:mcp` line at all; (4) which client, grant or tool is refused, slow,
  truncated or rate-limited, by pseudonym; (5) how a write's check ended
  (`write.checks`, `indexWaitMs`, `budgetRanOut`). Carries the traps: the
  `tool-call` line is written after the answer, so it comes after its
  procedure lines; `rate-limited` lines carry no `callId`; the gate records an
  `/mcp` read under the route it stands in for; Clear's "auth failed" line is
  not the call's answer; a tool's refusal code is not always its procedure's;
  and every local stack on a machine writes to one shared log file. Includes a worked example, run on a local stack, of a
  refused `boxel_read_card` traced to the gate's `policy-decision`. For
  staging/prod this layers on `aws-access` and `tail-logs`.
allowed-tools: Read, Grep, Glob, Bash
---

# MCP diagnosis

A tool call at `/mcp` passes four layers, and each one that refuses it leaves a different trace. This skill reads the `boxel:mcp` channel, joins a call's lines by its `callId`, and says which skill owns the layer that decided.

ADR 054 fixes what a `boxel:mcp` line may hold: ids, sizes, timings and codes, never a token, card or file content, or a tool argument beyond a request key's hash and a keyed input hash. Users and grants appear only as `pseudonym()` (16 hex characters of a SHA-256), and clients as `clientIdForLogs` names them. `packages/mcp-server/README.md` ("Telemetry") is the authority on the record's fields, and `packages/realm-server/lib/mcp-telemetry.ts` on how the realm server writes them.

## The layers, and where each leaves its trace

| Layer                                                                                                     | Refuses with                                                                                                                                                                                                                                                                                                                                 | `boxel:mcp`                                                      | Other lines                                                                                                                                | Skill                  |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- |
| The resource's controller (`lib/oauth-provider/resource.ts`): the token, its grant, its resource          | 401 `invalid_token`                                                                                                                                                                                                                                                                                                                          | none                                                             | `boxel:oauth-provider` `resource-refused` (`token refused: <reason>, resource …`)                                                          | `oauth-provider`       |
| `handle-mcp.ts`: the body                                                                                 | 413, unread                                                                                                                                                                                                                                                                                                                                  | none                                                             | the request line only                                                                                                                      | —                      |
| The MCP handler: a tool outside the token's scopes                                                        | 403 `insufficient_scope`                                                                                                                                                                                                                                                                                                                     | `tool-call`, `refused (insufficient-scope)`                      | `boxel:oauth-provider` `resource-refused`, route `MCP <tool>`                                                                              | `oauth-provider`       |
| The connection's `call` bucket, or a procedure's prerender bucket                                         | `rate-limited`, or `rate-limit-unavailable` when the bucket can't be read (`count-unavailable` on the procedure line)                                                                                                                                                                                                                        | `tool-call` refused, and a `rate-limited` line naming the bucket | a procedure's Limits step: `boxel:procedures` with `refusedBy: limits`                                                                     | this skill             |
| Clear (ADR 056): the scope ceiling, the ACL, the session                                                  | the procedure's refusal, such as `forbidden` for a caller the ACL declines in a realm with no policy                                                                                                                                                                                                                                         | `tool-call` refused with that code                               | `boxel:procedures` with `refusedBy: clear` and `clearance` naming the code; a `realm` warning `auth failed for MCP <procedure> … (call …)` | `realm-auth`           |
| The policy gate, for a caller the ACL declined and Clear left to the realm's policy (`clearance: policy`) | `forbidden` for an operation it refuses (the realm's 403 `operation-not-permitted`); `not-found` for a caller who may not read the realm, denied or with a predicate that threw; `unavailable` for a predicate that threw for a reader, or a policy that can't load. A search it grants nothing to isn't refused: it ends `ok` with no cards | `tool-call` refused                                              | `boxel:procedures` with `gate: deny` or `gate: error`; `boxel:operations` `policy-decision`, or `policy-search-scope` for a search         | `operations-diagnosis` |
| The tool or the realm's work                                                                              | a refusal such as `version-conflict`, `result-too-large`, `timed-out`; or `error`                                                                                                                                                                                                                                                            | `tool-call` with that outcome; `error` lines are `warn`          | `boxel:procedures` with `refusedBy: work` or `input`, or `outcome: failed`; a thrown error goes to Sentry tagged `mcpTool`                 | this skill             |

A JSON-RPC batch is refused `400` before its messages are read, and leaves no `tool-call` line. A message that isn't `tools/call` or `resources/read` (`initialize`, `tools/list`, `ping`) leaves none either.

## The `tool-call` line

One flat JSON object, `channel: "boxel:mcp"`, `event: "tool-call"`, at `info`, or `warn` for `outcome: "error"`:

| field                                    | meaning                                                                                                                                                                                                                                                          |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tool`                                   | the tool's name; for an unknown tool, only a name shaped like one                                                                                                                                                                                                |
| `outcome`                                | `ok`, `refused`, `error` (the tool answered with an error, threw, or answered a result the server rejects; only a throw goes to Sentry), `invalid-request` (a wrong `Accept` or `Content-Type`, a notification, arguments that aren't an object), `unknown-tool` |
| `refusal`                                | the refusal code, for `refused`                                                                                                                                                                                                                                  |
| `callId`                                 | a UUID per call; every `boxel:procedures` line and gate record the call caused carries it                                                                                                                                                                        |
| `client`, `user`, `grant`                | the client as `clientIdForLogs` names it; the user and grant by pseudonym                                                                                                                                                                                        |
| `scopes`                                 | the token's scopes                                                                                                                                                                                                                                               |
| `latencyMs`                              | from reading the request to the answer being ready                                                                                                                                                                                                               |
| `resultBytes`, `truncated`               | the result's size as JSON, and whether a list was cut to fit                                                                                                                                                                                                     |
| `writeId`, `requestKeyHash`, `inputHash` | a write's id (also the client request id its index pass carries), the hash of its `requestKey`, and the keyed hash of a non-read-only tool's arguments                                                                                                           |
| `replay`                                 | the call replayed an earlier write's answer                                                                                                                                                                                                                      |
| `write`                                  | a write: `files`, `saved` (`saved`, `refused`, `unknown`), `checkBudgetMs`, `indexWaitMs`, `checks` (as `boxel_check` answers), `cause`, `budgetRanOut`                                                                                                          |
| `message`                                | the sentence, such as `tool call: boxel_read_card refused (not-found), client boxel-cli, 389ms`                                                                                                                                                                  |

To find a user's or grant's lines, compute the pseudonym of their id the way the realm server does: `printf %s '<id>' | sha256sum | cut -c1-16`. The `user` pseudonym is of the realm server's `users.id` (a UUID, `SELECT id FROM users WHERE matrix_user_id = '@alice:example.com'`), not of the Matrix id; the grant's is of `oauth_provider_grants.id`.

One tool call can run several procedures, each with its own `boxel:procedures` line and the same `callId`. `boxel_read_card` runs `card.read`, then `capabilities.check` for its `can` field, which writes a `capability-check` record rather than a `policy-decision`. The `boxel:procedures` line each procedure writes (`packages/runtime-common/realm-procedures/call-telemetry.ts`) carries `procedure`, `realm`, `transport: "mcp"`, `callId`, `outcome` (`answered`, `refused`, `failed`), `refusal` and `refusedBy` (`clear`, `limits`, `input`, `work`), `clearance` (`allowed`, `policy`, `anonymous`, a refusal code, or `failed`) with `clearanceMs`, and `gate` (`none`, `allow`, `deny`, `error`, `pending`) with `gateDecisions` and `gateMs`, and `totalMs`.

## The traps

### 1. The `tool-call` line comes last

The handler writes the record after it hands the response back, so a call's `boxel:procedures` and `boxel:operations` lines are written before its `tool-call` line. Sort a call's lines by time and the `tool-call` is at the bottom. A tool that timed out answered `timed-out`, but its work kept running: procedure lines with its `callId` can appear after the `tool-call` line.

### 2. `not-found` can be a policy denial

A caller who may not read the realm and whom the policy denies is told the card isn't there, so they can't learn it exists. The tool answers `refused (not-found)`, while the procedure line says `outcome: answered`, `clearance: policy`, `gate: deny`: the work answered "not found" as its result. `gate: deny` beside it means the policy denied the read. `gate: error` means a predicate threw, which this caller is also told as `not-found`; the `realm:policy` fault line says which. `gate: allow` or `none` means neither happened. A caller who may read the realm is told a thrown predicate as a 500, and a policy that can't load is a 500 for everyone; both reach the tool as `unavailable`.

A search behaves differently: a policy that grants the caller nothing to search doesn't refuse it. `boxel_search_cards` ends `ok` with no cards, the procedure line says `gate: deny`, and the gate's record is a `policy-search-scope` line with `outcome: none`, not a `policy-decision`. So "the connector finds no cards" is a policy question even with no refusal anywhere. `operations-diagnosis` trap 2 has the full table of what each caller is told.

### 3. Clear's "auth failed" line is not the answer

When the ACL declines an OAuth caller, Clear writes a `realm` warning, `auth failed for MCP <procedure> <url> (call <callId>), OAuth client <client> for user <matrix id>: permissions insufficient, requires <level>`, and then leaves the call to the realm's policy if it has one. It is written for every procedure such a caller runs, including on calls that end `ok`. The procedure line's `clearance` says what happened next: `policy` means the policy decided, and the gate's record says how; a refusal code, such as `forbidden`, means Clear refused. This line, and a gate record's `actor`, name the Matrix user; `boxel:mcp` and `boxel:procedures` don't, so the `callId` is how a pseudonym meets a person.

### 4. The gate records the route the procedure stands in for

A `policy-decision` made for an `/mcp` read carries `transport: "card-json"` and `route: "GET"`, as the HTTP route serving the same procedure would. Only its `callId` says it came through `/mcp`; the `boxel:procedures` line has `transport: "mcp"`.

### 5. `rate-limited` lines carry no `callId`

A `rate-limited` or `prerender-pool-use` line names the bucket, the client, the user and the grant, but not the call. Join it to the `tool-call` line by `grant` and timestamp.

### 6. The tool's refusal code is not always the procedure's

The `tool-call` line names a refusal as the connector answers it; the `boxel:procedures` line names the procedure's own code. `codeOf()` in `packages/realm-server/lib/mcp-realm-access.ts` maps one to the other, and several differ: `conflict` is `version-conflict`, `count-unavailable` is `rate-limit-unavailable`, `unprocessable`, `invalid-query` and `run-staged` are `invalid-input`, `too-early`, `index-unavailable` and `overloaded` are `unavailable`, and a write or operation refusal is named for its HTTP status (403 `forbidden`, 409 `version-conflict`). Join by `callId`, never by code.

### 7. Locally, every stack writes to one file

The development realm server tees its output to `${BOXEL_LOG_DIR:-/tmp/boxel-logs}/realm-server.log`, and on a machine running several worktrees' stacks every one of them writes there. Find the `tool-call` line by something only your caller has, such as its `grant` pseudonym, then follow its `callId`. A `client` such as `boxel-harness` is shared by every stack's harness, and a realm URL is on the procedure and gate lines but never on a `boxel:mcp` line (ADR 054).

## Querying it

For staging and production, read **`aws-access`** first, then use `tail-logs`. Keep a quote-free `|=` filter ahead of the first `| json`, and unwrap the firelens envelope as the sibling channels do:

```logql
{service="realm-server", env="$env"} |= "boxel:mcp" | json
  | line_format "{{ if .log }}{{ .log }}{{ else }}{{ __line__ }}{{ end }}" | json
  | channel="boxel:mcp"
```

The recipes write `<mcp>` for that selector.

```logql
# refusals by tool and code
sum by (tool, refusal) (count_over_time(<mcp> | event="tool-call" | outcome="refused" [1h]))

# tools that threw
<mcp> | event="tool-call" | outcome="error" | line_format "{{.tool}} {{.client}} {{.callId}}"

# slow tools
quantile_over_time(0.95, <mcp> | event="tool-call" | unwrap latencyMs [5m]) by (tool)

# writes whose check ran out of budget
<mcp> | event="tool-call" | write_budgetRanOut="true" | line_format "{{.tool}} {{.writeId}} {{.write_indexWaitMs}}ms"
```

Then every line of one call, across the three channels. A UUID has no quotes, so it is a safe line filter:

```bash
AWS_PROFILE=claude-staging packages/observability/scripts/tail-logs.sh --env staging --service realm-server \
  --filter '<callId>' --since 1h --no-follow > /tmp/call.log

# the JSON lines, unwrapped; Clear's plain-text line is in /tmp/call.log as is
grep -o '{.*}' /tmp/call.log \
  | jq -c 'if .log then (.log | fromjson? // empty) else . end | del(.message)'
```

Production needs `AWS_PROFILE=claude-prod`, `--env production` and `--confirm`. For counts over days, use CloudWatch Logs Insights on `ecs-boxel-realm-server-<env>`, filtering on `boxel:mcp`.

Locally, without the observability stack:

```bash
L=${BOXEL_LOG_DIR:-/tmp/boxel-logs}/realm-server.log
# refused tool calls, from every stack on the machine (trap 7)
grep -a '"channel":"boxel:mcp"' $L | grep -a '"event":"tool-call"' | grep -a '"outcome":"refused"' \
  | grep -o '{.*}' | jq -c '{callId, tool, refusal, client, latencyMs}' | tail
# every line of one call
grep -a '<callId>' $L | grep -o '{.*}\|auth failed.*'
```

## Worked example: a refused read traced to the gate

Run on this repo's local stack (`mise run dev`, with the OAuth provider on, as it is by default in development). The realm belongs to the dev user `@user:localhost`; its `realm.json` names a policy card in the same realm whose one rule grants `read` of a `Note` where `.ownerIds | any(. == actor())`. The one note's `ownerIds` is `["@user:localhost"]`. A second user, `@teacher:localhost`, holds no permission on the realm, so every call of theirs reaches the policy.

1. Register the second user: `MATRIX_USERNAME=teacher MATRIX_PASSWORD=password node ./scripts/register-test-user.ts` in `packages/matrix`.
2. Create the realm and write `note.gts`, `notes/n1.json`, `policies/notes.json` (adopting from `@cardstack/catalog/realm-policy/realm-policy` `RealmPolicy`) and `realm.json` (adopting from `@cardstack/base/realm-config` `RealmConfig`, with `attributes.policy` set to the policy card's URL), as `user`. `StackSession` in `packages/mcp-server/harness/stack.ts` does each step (`createWorkspace`, `writeFile`).
3. Sign the teacher in once through `/_server-session` (`StackSession.signIn` with `username: 'teacher'`), which makes their row in `users`, then give them a token for `/mcp` with the harness's `mintGrant`, which inserts a grant and its token's hash, as the provider stores them, and returns the grant's id (`$GRANT_ID` below).
4. Call the tool:

```bash
curl -sk "$REALM_SERVER/mcp" -H "Authorization: Bearer $TOKEN" \
  -H 'Accept: application/json, text/event-stream' -H 'Content-Type: application/json' \
  -H 'MCP-Protocol-Version: 2025-06-18' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"boxel_read_card","arguments":{"url":"'"$REALM"'notes/n1"}}}'
```

It answers 200 with a refusal, as a tool refusal is a result, not an HTTP error:

```json
{
  "refused": "not-found",
  "message": "there is no card at https://realm-server.<slug>.localhost/user/mcp-diag-demo-my9uguk8/notes/n1"
}
```

5. Find the call's `tool-call` line, then everything with its `callId`:

```bash
L=/tmp/boxel-logs/realm-server.log
GRANT=$(printf %s "$GRANT_ID" | sha256sum | cut -c1-16)
grep -a '"channel":"boxel:mcp"' $L | grep -a "\"grant\":\"$GRANT\"" | grep -o '{.*}' | jq .callId
grep -a 'aa95c54d-8061-45c6-9a11-21bf451702cb' $L
```

The four lines it printed, in the order they were written (JSON trimmed of `message` and the long realm URL, written `<realm>`):

```text
auth failed for MCP card.read <realm>notes/n1 (call aa95c54d-8061-45c6-9a11-21bf451702cb), OAuth client boxel-harness for user @teacher:localhost: permissions insufficient, requires read
{"channel":"boxel:operations","kind":"policy-decision","realmURL":"<realm>","actor":"@teacher:localhost","operation":"read","base":"read","targetType":"<realm>note/Note","transport":"card-json","route":"GET","coarseDeclined":"all","decidedAt":"gate","outcome":"deny","reason":"predicate","rule":null,"grant":null,"rules":"rules[0]","grants":"rules[0].grants[0]","tier":"stored","predicates":1,"predicateMs":58.49,"evaluationMs":318.64,"hypothetical":false,"callId":"aa95c54d-8061-45c6-9a11-21bf451702cb"}
{"channel":"boxel:procedures","procedure":"card.read","realm":"<realm>","transport":"mcp","callId":"aa95c54d-8061-45c6-9a11-21bf451702cb","outcome":"answered","clearance":"policy","clearanceMs":18.63,"gate":"deny","gateDecisions":1,"gateMs":318.64,"totalMs":341.2}
{"channel":"boxel:mcp","event":"tool-call","tool":"boxel_read_card","outcome":"refused","refusal":"not-found","resultBytes":403,"scopes":["boxel:read","boxel:write"],"latencyMs":389,"callId":"aa95c54d-8061-45c6-9a11-21bf451702cb","client":"boxel-harness","user":"4de9212af780b2c7","grant":"aff227858603c395"}
```

Read from the bottom up. The tool refused `not-found`. The procedure behind it, `card.read`, was `answered`, not refused: Clear left the teacher to the policy (`clearance: policy`), and the gate denied (`gate: deny`), so the work answered "not found" as a non-reader is answered (trap 2). The gate's record says why: rule 0 governs the type and its grant 0 names `read`, but its predicate ran against the stored card and didn't hold (`reason: predicate`, `tier: stored`). The top line is Clear's ACL check before it handed over to the policy (trap 3).

From here the question is a policy one: hand it to `operations-diagnosis`, and to the boxel-skills `realm-policy-authoring` skill's explain, which can say why that predicate failed for that actor on that card. With `@teacher:localhost` added to the note's `ownerIds`, the same call answers `ok`. Its `card.read` line says `gate: allow`, its decision says `reason: granted`, `rule: rules[0]`, `grant: rules[0].grants[0]`, and a second procedure, `capabilities.check`, follows with a `capability-check` record. Clear's "auth failed" lines are still there, one per procedure. The same read in a realm with no policy is refused by Clear: `refused (forbidden)` on the tool, `refusedBy: clear`, `clearance: forbidden`, `gate: none`, and no gate record.

## Turning it off

`LOG_LEVELS=boxel:mcp=none` silences the channel, and `boxel:procedures=none` the procedure lines. Neither changes an answer.

## See also

- `docs/adr/054-log-each-mcp-tool-call-with-ids-and-sizes-never-its-content.md` — what a line may hold.
- `docs/adr/056-admit-or-refuse-a-realm-call-only-in-clear.md`, `docs/adr/057-build-mcp-tools-as-thin-wrappers-over-realm-procedures.md` — Clear, and why a tool's refusal is its procedure's.
- `oauth-provider` — the controller's refusals, a connection that fails before any tool call, and the `boxel:oauth-provider` channel.
- `operations-diagnosis` — the gate's records, and what a policy decision means.
- `realm-auth` — the token families, the ACL, and a refusal the gate never saw.
- `tail-logs`, `aws-access` — reaching staging and production logs.
