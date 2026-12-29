---
name: inspect-ai-room
description: Inspect an AI assistant room's Matrix events on local, staging, or production — token usage/cost per turn, decoded timeline (edits, tool requests/results, streaming flags), room state (LLM model, mode, skills). Use when the user hands over a room id (local, staging, or production) and wants the session analyzed, when analyzing benchmark sessions, diagnosing a stalled/stuck assistant response, or checking whether prompt caching is working — including whether a cache miss came from a change in ai-bot's request (and at which message) or from the provider, read from the per-request fingerprints ai-bot logs on its `boxel:ai-prompt` channel.
---

# Inspect an AI assistant room

All inspection goes through the Matrix client API. Locally the script logs in
as `aibot` (password `pass`), which is a member of every assistant room. The
consolidated script:

```sh
node scripts/inspect-room.mjs rooms [N]           # N most recent rooms, newest first
node scripts/inspect-room.mjs timeline <roomId>   # decoded event timeline
node scripts/inspect-room.mjs usage <roomId>      # per-turn tokens/cost + session total
node scripts/inspect-room.mjs state <roomId>      # LLM model, act/ask mode, skills
node scripts/inspect-room.mjs raw <roomId> [str]  # full event JSON, filtered by substring
```

(paths relative to this skill's base directory)

## Staging / production rooms

The aibot password for deployed environments is not readable by the
`boxel-claude-readonly` AWS role (checked; `ssm:GetParameter` on
`BOXEL_AIBOT_PASSWORD` is denied by design). Instead the script signs in as
the user of a boxel-cli profile in `~/.boxel-cli/profiles.json`, and signs
that session out when it finishes:

- A profile signed in with OAuth asks its realm server for a single-use login
  token, as `boxel browse` does, and redeems it for a Matrix session. Its
  connection must allow `boxel:sign-in-as-you`, which `boxel profile add` asks
  for. If its access token has expired, run any `boxel` command with
  `--profile <id>` first to renew it. Matrix makes one login token per account
  a minute, so a second run within the minute is refused: wait and run it
  again.
- A password profile signs in with the password already in `BOXEL_PASSWORD`
  (or `MATRIX_PASSWORD`). Never ask the user for their password to set it:
  use a profile signed in with OAuth instead.

```sh
node scripts/inspect-room.mjs --profile staging timeline '!abc:stack.cards'
node scripts/inspect-room.mjs --profile staging usage    '!abc:stack.cards'
node scripts/inspect-room.mjs --profile @me:stack.cards rooms 10
```

`--profile` takes a profile id or a substring of its `matrixUrl`
(`staging`, `boxel.ai`). A substring that matches more than one profile is
rejected; pass the exact id then. Every subcommand works; `rooms` lists the
profile user's rooms, not all rooms. Room ids on staging end in `:stack.cards`;
quote them in the shell because of the `!`.

Limits: the profile's user must be a member of the room (the user who ran the
session — that is the normal case when the user tests on staging with the same
account boxel-cli is logged in as). The profile only names the user and the
Matrix server; the password comes from the environment, so any profile works,
a profile signed in with OAuth included. `MATRIX_URL` + `MATRIX_TOKEN` env
vars are the raw fallback for a token from elsewhere (e.g. copied from the
browser's `auth` localStorage entry).

## Analysis procedure for a "this session is full of errors" report

1. `state` — confirm model, `act`/`ask` mode, which skills were enabled.
2. `usage` — check the cache line per turn; a `cached` reset mid-session means
   history was rewritten.
3. `timeline` — walk the tool requests and their results. For each
   `toolResult` with an error, pull the full payload with
   `raw <roomId> <substring>` and classify: model error (wrong API, bad
   import, hallucinated field), skill-text gap (the skill did not say it),
   or platform error (indexing, realm 4xx/5xx, host command failure).
4. For platform errors on staging, correlate with realm-server logs via the
   `tail-logs` / `aws-access` skills using the event timestamps.
5. Report per error: what the model tried, what failed, root cause class, and
   the fix location (skill text vs. model vs. platform).

## Reading the timeline

- Each bot answer is one original `m.room.message` (`fin=false`) plus `m.replace`
  edits; the last edit has `fin=true`. Edits of one answer share the original
  event id via `m.relates_to.event_id`.
- `data` in event content is a **JSON string on the wire** — parse it before
  reading `data.usage` / `data.context.agentId`. The script does this.
- Token usage (`data.usage`) rides the **final edit** of each answer (or a
  trailing usage-only edit when the provider reports late). `cachedTokens`
  climbing turn over turn = prompt caching works; a reset to ~0 or a flat
  low value = something rewrote conversation history and invalidated the cache.
  The bot records `data.usage` since the show-token-usage change landed;
  sessions older than that (and hosts without it) legitimately report
  `0 turns` — that is missing data, not a caching regression.
- Tool requests appear under `app.boxel.toolRequests` on the bot's message
  (`app.boxel.commandRequests` in rooms from before the command→tool rename);
  the host answers with an `app.boxel.toolResult` event (legacy:
  `app.boxel.commandResult`).

## Did a cache miss come from our request or from the provider?

A turn's `usage` shows that the cache missed, not why. ai-bot logs one
fingerprint line per model request it sends, on its `boxel:ai-prompt`
channel, once the provider reports usage
([`packages/ai-bot/lib/prompt-fingerprint.ts`](../../../packages/ai-bot/lib/prompt-fingerprint.ts)).
Each line holds `purpose` (`turn`, or `compaction` for the summary request),
`roomId`, `eventId` (the event the turn answers), `model`, `providerOrder`,
`roles` (one letter per message), `messages` (one hash per message, in order),
`tools` and `settings` (one hash each), `cacheMarkers` (where the cache
markers sit: `m3.1` is message 3's part 1, `t5` is tool 5), and what the
provider reported: `provider`, `generationId`, `promptTokens`,
`completionTokens`, `cachedTokens` (read from the cache) and
`cacheWriteTokens` (written to it).

The hashes are keyed from a secret ai-bot holds (`AI_BOT_DELEGATION_SECRET`,
under a label of its own) and computed over the room as well as the value,
so a hash says only whether a message changed between two requests of the
same room. A message's hash leaves out its cache markers, so a marker that
moved changes `cacheMarkers` and no hash. Without the secret configured, the
three hash fields are null. No line ever holds message text.

ai-bot's logs go to CloudWatch only (its ECS task doesn't ship to Loki), in
`ecs-boxel-ai-bot-<env>`, which the `aws-access` skill's read-only role can
read. Pull a room's fingerprints in order and compare each with the one
before:

```sh
START=$(( ($(date +%s) - 86400) * 1000 ))   # the last 24 hours
aws --profile claude-production logs filter-log-events \
  --log-group-name ecs-boxel-ai-bot-production \
  --start-time $START \
  --filter-pattern '{ $.channel = "boxel:ai-prompt" && $.roomId = "!abc:boxel.ai" }' \
  --query 'events[].[timestamp, message]' --output json |
jq -r 'sort_by(.[0]) | map(.[1] | fromjson) | . as $f | range(1; length) as $i
  | $f[$i-1] as $a | $f[$i] as $b
  | ([range(0; [($a.messages | length), ($b.messages | length)] | min)]
     | map(select($a.messages[.] != $b.messages[.])) | first // "none")
     as $diff | (if $a.messages == null or $b.messages == null then "unknown (no key)" else $diff end) as $changed
  | "\($b.generationId) \($b.purpose) provider=\($b.provider) cached=\($b.cachedTokens) written=\($b.cacheWriteTokens) firstChangedMessage=\($changed) tools=\(if $a.tools == $b.tools then "same" else "changed" end) settings=\(if $a.settings == $b.settings then "same" else "changed" end) markers=\($b.cacheMarkers | join(","))"'
```

Not every request leaves a line: a reply stopped or failed before the
provider reported usage leaves none, and room-title requests are not
fingerprinted. So the line before a request is the last request that
reported usage, which may not be the one sent just before it.

Read each request against the one before it:

- `firstChangedMessage=unknown (no key)`: one of the two lines was logged
  without the secret, so its hashes are null and the comparison says nothing
  about the messages.

- `firstChangedMessage=<n>`: our request changed at message `n`, so the
  cache could only match up to the last marker before it. Look at what the
  prompt builder puts at that position (the `roles` letter says which kind
  of message it is).
- `tools=changed` or `settings=changed`: the tool list or a setting (model,
  reasoning effort, tool choice, provider routing) changed, which invalidates
  the whole prefix after it.
- `firstChangedMessage=none` with the tools and settings the same, and
  `cached` low: the request kept the earlier one's prefix, so the provider
  missed. A `provider` that differs from the request before is a routing
  miss; the same provider is a miss in its cache (evicted, expired after its
  five-minute lifetime, or the markers moved so no marked prefix matched).

The responder's `Request in room <roomId> used …` line carries the same
counts in plain text, and the room's `data.usage` carries `cacheWriteTokens`
beside `cachedTokens`.

## Why didn't a tool auto-run?

Silence after a bot message carrying a tool request means the **host** (Ember
app in the browser tab) never executed it — the bot is just waiting. Two
gates decide auto-run:

1. `state` — mode must be `act`, unless the tool is declared
   `requiresApproval: false` in the declaring skill's frontmatter.
2. `timeline` — compare the message's `agent=` with earlier messages whose
   tools DID run. The host only auto-runs tools whose `data.context.agentId`
   matches its own (sessionStorage, per tab): a tool sent through another tab
   is by design never auto-run in this one.

If both gates pass and there is no `toolResult` at all (not even an
`invalid` one), the failure is host-side and Matrix records nothing. The
tab's client telemetry does: every step the call took in every tab is a
`tool-call` event, so querying by the tool call id shows the last step it
reached and in which tab (Mode J of the `client-perf-diagnosis` skill). The
green Apply pill still runs the tool manually.

## Synapse DB (last resort)

The client API view is complete for room history. The DB adds only
completeness checks (undelivered to-device rows, redactions):

```sh
docker exec boxel-synapse python3 -c "
import sqlite3
db = sqlite3.connect('file:/data/db/homeserver.db?mode=ro', uri=True)
print(db.execute('SELECT count(*) FROM device_inbox').fetchone())
"
```

`sqlite3` CLI is not in the container; use python3. Open read-only (`mode=ro`)
— never write to synapse's DB.
