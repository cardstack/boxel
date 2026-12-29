---
name: automations
description: >-
  Developer guide to the automations system — realm admins' Realm Runner scripts
  that run on cron, one-time or webhook triggers. Covers how trigger timing is
  computed (cron in a time zone, daylight saving, `once`, `until` and `count`,
  per-trigger cursors and run counts, make-up runs after an outage, next run,
  *done*, runs left) in `runtime-common/automation-schedule.ts`. Also covers the
  `automations` table (the automation row): one row per switched-on automation
  holding its payer, state (active, paused with a reason, waiting for credits,
  done), caps snapshot, per-trigger run counts and next run, and the functions
  in `packages/runtime-common/automations.ts` that switch an automation on,
  pause, resume and remove it, pause it when a card edit raises a cap or turns
  on `batchedAI`, pause it when its payer loses direct write, and pause it
  after its own runs fail several times in a row (`repeated-failures`), with
  how to read why. Also covers
  the card's index hook, which recomputes the row's next run and *done* when
  the card is indexed and removes the row when the card is deleted or stops
  being an automation, and archiving a realm, which pauses its automations.
  Also covers the tick (`runtime-common/automation-tick.ts`), the
  every-minute `automation-tick` job that claims due rows, starts a run per due
  trigger or joins a pending one (*skipped*), and advances the row, with how to
  see what it enqueued and why a due run didn't start.
  Use when calling or changing those functions, adding a column to
  `automations`, changing the indexer tasks or the realm archive handler, or
  diagnosing why an automation is paused, has no next run, isn't running, or
  lost its row.
  Also covers how an automation's runs are tracked on the server — the
  `automation_runs` table (the run row), its states (pending, running, complete,
  error, canceled), which queue attempt owns a run, how a commit is claimed and
  recorded so a run commits at most once, and what a retried job does with a run
  whose commit already happened. Use when working on the automations table, the
  tick, reconcile, the automation card's view, the switch-on estimate, or
  anything that asks when an automation runs next; or when changing or calling
  `packages/runtime-common/automation-runs.ts`, writing the run-command task or
  the `Realm.handleAutomation` checks that read the run row, adding a column to
  `automation_runs`, or diagnosing a run that is stuck, errored with
  `commit-interrupted`, or committed twice. Also covers canceling a run
  (`cancelAutomationRunFor`, for a direct writer) and pausing or removing an
  automation while its run runs: what each leaves behind on the run row, the
  overlay and the log, and how the run's tab learns of it (`/_run-state`,
  `RunStateWatch`) and stops the QuickJS worker. Also covers the run token a run's
  calls carry (`run-token.ts`, `mintRunToken`, `verifyRunToken`), how
  `Realm.handleAutomation` admits a call against the run row, and how to trace
  a refused run-token call or a run's `key_uses`. Also covers the run
  overlay (`run-overlay.ts`, `run_overlay_files`): how a run's writes are
  staged (file writes, `_atomic` and write operations in `_operations`), how
  its reads, listings, card reads and searches read through them, the search
  limit and how scripts work around it, the `writes` cap, and
  how to inspect a run's staged files; and the commit (`/_run-commit`), its
  checks and its failure modes.
  Also covers the other realms an automation's card names for its runs to
  read or write (`automation-read-realms.ts`): the `realms` field and its
  `access`, the payer's direct write in each, the `readRealms` and
  `writeRealms` snapshot, the per-realm overlay and commits, and the `realms-changed`,
  `realm-access-lost`, `read-realm-archived` and `read-realm-deleted` pauses, the token's `run.grantedRealms`, how a run's tab
  reads those realms as data, and the `_automations-reading` route that lists,
  in a realm, the automations elsewhere that read it. Also covers how an automation run
  reaches a worker — the automation priority tier (`automationInitiatedPriority
  = 5` in runtime-common's queue.ts), the automation worker lane
  (`--automationCount` on the worker manager, `WORKER_AUTOMATION_PRIORITY_COUNT`
  in the start scripts and the dev stack), which lanes claim a run and which
  never do, and how the tier meets the prerender server's high-priority tab
  tier. Use when enqueueing the job that runs an automation (from its schedule,
  reconcile, an automation's webhook trigger, a waiting run's next pass,
  Preview or Run now), when a run waits in the queue longer than expected, when sizing or
  adding the automation lane in a deployment, or when changing the priority
  tiers, `lib/worker-lanes.ts` or `worker-manager.ts`.
  Also covers the Realm Runner automation surface a run's script runs on —
  its method list and allowlist test (`surfaces.ts`), `realm.current.automation`,
  the time limit from the `seconds` cap, progress and console lines sent to a
  progress sink with secrets redacted, and `runAutomationScript`. Use when
  adding or moving a Realm Runner method, changing what an automation script
  can call, or diagnosing a method an automation run refused.
  Also covers the automation command that runs one attempt of a run
  (`AUTOMATION_COMMAND`, `runAutomationAttempt` in
  `runtime-common/tasks/run-automation.ts`, `enqueueAutomationRunJob`, the
  host's `run-automation` tool): the run's job and its timeout, the run's own
  prerender affinity and warm tab, the run token as the tab's only session,
  handed to the tab in memory rather than in `localStorage`, the commit or the recorded error, and how to run one automation by hand in
  development (`pnpm run-automation`) and read its outcome.
  Also covers Preview and Run now (`automation-manual-runs.ts`):
  `startAutomationPreview` and `startAutomationRunNow`, which start a run at
  once for a direct writer, acting as and charged to whoever clicked, the
  batch a finished Preview keeps, `readAutomationRunReport` (a run's state,
  log, timings, cost, and the files it staged or saved), and how to compare
  a Preview with a Run now.
  Also covers the realm-server routes a direct writer drives an automation
  with (`handlers/handle-automations.ts`, paths in
  `runtime-common/automation-routes.ts`): the switch-on estimate, switch-on
  with the monthly credit cap it agrees to, Preview, Run now, pause, resume,
  remove, cancel a run and read a run's log, their bodies, refusals and
  status codes, and how to call them by hand in development.
  Also covers a run's log — `automation_run_log`, `appendRunLog` and
  `readRunLog` in `automation-run-log.ts`, the `/_run-log` route and the
  host's `RunLogSink`, the platform's `callApi`, `resolve`, commit and cap
  lines, redaction, the per-run size cap, the `[automation-run-log]` lines
  in Loki, and how the console reads a log: `GET /_automation-run-log`,
  paged and filtered by level, and `followAutomationRunLog`, which polls a
  running run's log. Use when reading a run's log in Postgres or Loki, adding
  a line the platform logs for a run, showing a run's log in the app, or
  diagnosing a run whose log is missing lines.
  Also covers a run's admission (`automation-admission.ts`): the checks the
  worker makes before a run costs anything (the automation's row, the run's
  identity's direct write, revoked sessions and Matrix account, the script,
  every declared operation, which the realm checks through
  `automationAdmission` at `/_run-admission`, and the spending hook), each
  refusal code and what fixes it, and the `admission` log line and
  `admitted_at`. Use when a run ended with one of those codes, or when
  changing what admission checks.
  Also covers the `job` realm event (`automation-run-events.ts`,
  `Realm.broadcastJobEvent`): what it carries, that it reaches only the
  realm's direct writers' session rooms, which code reports a run's change,
  and how to watch it from the host or a card. Use when a console or card
  should follow a run live, when adding code that moves a run, or when a
  direct writer isn't seeing a run's events.
  Also covers the automations console, the realm config's Automations
  section (`packages/base/realm-automations.gts`): each automation as the
  Automation card's fitted view, New automation through the stack's
  `createCard`, and the realm's `_automations` list route
  (`automation-list.ts`) it reads, with each automation's state, triggers,
  next run, payer, monthly cap, spend this month, last result and current
  run milestone. Also covers the run list, the Automation card's Runs section
  and the realm's `_automation-runs` route (`automation-run-list.ts`) it
  reads a page at a time: each run's trigger, state and step, what a waiting
  run waits for, milestones, error reason and script line, who canceled it,
  and the slots that joined it, and each run's read-only AutomationRun card
  the realm serves at `_automation-runs/<run id>`. Also covers automation notices
  (`automation-notices.ts`): what tells a payer or the realm's other direct
  writers that an automation stopped doing its job and what fixes it, who
  gets each one, what ends it, where it shows (the Automation card's notice,
  the console's call to action, the dashboard's and the workspace menu's
  badges) and the `/_automation-notices` route the badges read.
---

# Automations

An automation is a card in a realm that names a Realm Runner script, its triggers, and what the script may do. A direct writer switches it on and becomes its payer; the server keeps one row per switched-on automation with its payer, state, next run and per-trigger run counts. The card is the definition; the row is the state.

Each time an automation fires, the platform starts a **run**: a `run-command`
job that runs the script in a warm prerender tab, stages the script's writes,
and commits them as one batch. The decisions behind this are ADR 025 (where
the script runs), ADR 026 (the run token and `Realm.handleAutomation`),
ADR 027 (staged writes and the one batch) and ADR 028 (the card and the
server row).

## Trigger timing

`packages/runtime-common/automation-schedule.ts` answers, for an automation's triggers and its per-trigger run state, when it runs next and which triggers are spent. It is pure (no I/O, and it knows the time only through the `now` you pass) and depends only on `Intl`, so the realm server, the worker and the host (the card's view) share it.

### Units

Every instant in and out is **UTC unix seconds**. A trigger's time zone is used only to work out which instants its cron expression names. A card's `once` date, time and time zone become unix seconds through `zonedDateTimeToUnixSeconds('2026-11-09T15:00', 'America/Chicago')`; a cron trigger's `until` goes through the same function in the trigger's zone. Run slots stored as ISO text (the runs table's `slot`) convert with `Date.parse(slot) / 1000`.

### Triggers

| Kind      | Fields                                              | Spent when                                             |
| --------- | --------------------------------------------------- | ------------------------------------------------------ |
| `cron`    | `expression`, `timeZone`, optional `until`, `count` | `count` runs started, or its next time is past `until` |
| `once`    | `at`                                                | `at` is at or before the trigger's cursor              |
| `webhook` | —                                                   | never                                                  |

`until` is inclusive: a time exactly at `until` still fires. With both `until` and `count`, the trigger is spent at whichever comes first.

Every trigger has a **label**, unique within its automation (ADR 028). Run counts, `runState` and run `dedupeKey`s are keyed by it, so editing a trigger's expression, time zone or bounds keeps its count, and a renamed label starts a new one. The counts themselves live on the automation's server row, advanced in the tick's enqueue transaction (ADR 028 §1.5); the library only reads them.

### The cursor

`computeAutomationSchedule({ triggers, since, now, runState, includeRemainingRuns })` schedules each trigger strictly after its own **cursor**, the latest of:

- `since`: when the automation was switched on or resumed;
- `runState[label].lastSlot`: the last slot handled for the trigger, **whether it started a run or joined one already pending**. A skipped slot must still advance it, or every tick claims the same slot again;
- `runState[label].since`: when the trigger's timing (expression, time zone, `at`, `until`) last changed. Set it on an edit, so changing "daily at 09:00" to "daily at 08:00" at 08:30 doesn't fire at once for today's 08:00.

The cursor, not the current time, decides what is due, so a slot that came due but hasn't been enqueued yet stays due however late the next recompute happens. A `once` trigger is spent once its `at` is behind the cursor: it ran (its slot became `lastSlot`), or it was set before the automation was switched on or the trigger was edited. Editing a spent `once` to a later time re-arms it.

`runState[label].runs` counts runs the trigger **started**. A slot that joined a run already pending isn't counted.

### Make-up runs

Pass `now` from the tick and reconcile. When a cron trigger's next slot after its cursor is already at or before `now`, every slot that passed collapses into **one make-up run at the latest of them** (never past `until`), so an outage costs at most one late run per trigger (ADR 028 §1.5). The make-up run counts as one run against `count`. Without `now`, every slot after the cursor comes due in turn, which is right for the card's view and wrong for the tick.

### What it returns

- `nextRun`: the earliest next time across unspent `cron` and `once` triggers, or absent when none is left. At or before `now` means due now.
- `dueTriggers`: the label of every trigger that fires at `nextRun`. Two triggers at the same instant each start a run.
- `done`: every trigger is spent. An automation with a `webhook` trigger is never done, nor is one with a trigger in error; one with no triggers is.
- per trigger: `spent`, `nextRun`, `until`, and `error` when its expression or time zone is invalid (that trigger is skipped, the rest are scheduled).
- with `includeRemainingRuns`, `remainingRuns` for bounded triggers (`once`, or `cron` with `until` or `count`), the next run included: `count − runs`, or the times from the next run to `until`, whichever is smaller. It stops at `REMAINING_RUNS_LIMIT` (10,000) runs or 100 years ahead and then sets `remainingRunsAtLeast`. The card's view shows it as runs left, and the switch-on estimate adds it up; the index recompute and the tick leave it off, since counting scans up to `until`.

### Cron expressions

Five fields (minute, hour, day of month, month, day of week) with `*`, lists, ranges, steps (`*/15`, `1-30/5`, `10/20`), month and day names, `7` for Sunday (and Sunday ending a range counts as 7, so `FRI-SUN` works), and the macros `@hourly`, `@daily`/`@midnight`, `@weekly`, `@monthly`, `@yearly`/`@annually`. No seconds field, no `?`, `L`, `W` or `#`. When both day fields are restricted (neither starts with `*`) a day matches if **either** does, as in Vixie cron: `0 0 13 * FRI` is every Friday and every 13th. A day field starting with `*` is unrestricted even with a step, so `0 0 */31 2 1` means Feb 1 when it is a Monday. An expression that matches no day in a 400-year Gregorian cycle (`0 0 30 2 *`) is an error, because it never fires; any other expression fires within 400 years of any instant, though some only every few decades (`0 0 29 2 */7`, Feb 29 on a Sunday).

`parseCronExpression` throws `CronExpressionError`; `cronExpressionError` returns the message or `undefined`, for validators that report rather than throw. Both results, valid or not, are cached per expression. `isValidTimeZone` checks an IANA name; the runtime's ICU data decides which names exist, so the browser and Node can disagree, and `computeAutomationSchedule` reports such a trigger's `error` rather than throwing.

`nextCronTime`, `nextCronTimes`, `lastCronTime` and `countCronTimes` are the primitives underneath, for the estimate's frequency of unbounded triggers and anything else that needs raw times.

### Daylight saving

- **Wall-clock** expressions (neither the minute nor the hour field starts with `*`) name a time of day, so "daily at 05:30" stays at 05:30 local time all year. A time the clocks skip fires as far past the change as it was into the gap (02:30 in a 02:00→03:00 change fires at 03:30). A time that happens twice fires once, at the first.
- **Elapsed-time** expressions (the minute or the hour field starts with `*`, as Vixie cron splits them) follow elapsed time. Wall times inside a skipped hour don't happen; wall times in a repeated hour fire twice. An hourly trigger gets 23 runs on the spring-forward day and 25 on the fall-back day, and `*/15 1 * * *` fires 8 times on the fall-back day.

A gap can end at midnight (America/Nuuk springs forward from 23:00 straight to 00:00), so a skipped time late on one local day can land on the next. The scans look one day either side for that, and counting never counts one instant twice.

### Cost

Each call scans local days with one `Intl` offset lookup per matching day (about 14 µs each). `nextCronTime` stops at the first day with a time. Counting runs left is the expensive part, which is why it is opt-in and bounded: the worst case, a daily trigger whose `until` is more than 27 years out, stops at 10,000 runs after about 200 ms. Parsing an expression that matches rarely scans up to a 400-year cycle of days once, and the result is cached.

## The automation card and its declaration

### The card

`Automation` is a catalog system card, like the policy cards: its only source is boxel-catalog's `automation/automation.gts`, it is in the catalog test subset (`packages/catalog/test-subset.json`), and boxel code names it by the catalog code ref `automationRef` in `packages/runtime-common/automation-declaration.ts`. Nothing about it goes in `packages/base`. Changing it is a boxel-catalog PR plus a boxel PR that pins it (the `catalog-test-subset` and `catalog-pairing` skills). Its `Spec` and a linked example (`automation/Automation/weekly-card-count`, with `automation/scripts/weekly-card-count.js`) sit beside it in the catalog; they are catalog content, not subset entries.

The server reads the card from the index as data and never runs its module, so every field it reads is a stored value, never a computed:

| Field                  | Type                                | Notes                                                                                                                                                                                                                                                                                                                                           |
| ---------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `script`               | `linksTo(FileDef)`                  | the Realm Runner script, in the card's realm                                                                                                                                                                                                                                                                                                    |
| `triggers`             | `containsMany(AutomationTrigger)`   | `kind` (`cron` / `once` / `webhook`), `label`, then the fields for that kind (below)                                                                                                                                                                                                                                                            |
| `operations`           | `containsMany(AutomationOperation)` | `targetType` (code ref) and `operation`: the `callApi` operations a run may call                                                                                                                                                                                                                                                                |
| `caps`                 | `contains(AutomationCaps)`          | per run `callApiCalls`, `responseBytes`, `resolveCalls`, `aiCredits` (AI spending, in credits), `writes`, `seconds` (≤ 1200); per day `dailyCredits` and per month `monthlyCredits` (daily ≤ monthly when both are set). Every run limit is required; for credits, one of the two is enough, and an empty one doesn't limit spending. 0 forbids |
| `params`               | `containsMany(AutomationParam)`     | `name` / `value` strings handed to the script at the start of each run, which reads them as `realm.current.automation.params`                                                                                                                                                                                                                   |
| `batchedAI`            | `BooleanField`                      | off unless `true`                                                                                                                                                                                                                                                                                                                               |
| `batchDeadlineMinutes` | `NumberField`                       | with `batchedAI` on, minutes a batch may take before its requests go again at the normal price; 1–1440, 60 when unset                                                                                                                                                                                                                           |
| `realms`               | `containsMany(AutomationRealm)`     | `realm` (a URL or prefix): another realm the runs reach; `access`: `read` (also when absent) or `write`. See _Other realms a run reads_, below                                                                                                                                                                                                  |

A trigger's fields by kind: `cron` reads `expression`, `timeZone`, optional `count`, and optional `untilDate` with optional `untilTime` (absent: 23:59, the end of that day) in `timeZone`; `once` reads `date`, `time` and `timeZone`; `webhook` reads `webhookPath`, one of the incoming webhooks the realm can use (_Which webhooks a realm can use_, below). Dates are `DateField` (`yyyy-MM-dd`); times are `StringField`s holding a wall-clock `HH:MM`.

Every view is built from Pret UI, which subset files may import, and speaks plainly: "workspace", "outside services", "AI requests" and "saves", never realm, `callApi` or `resolve`.

- **Isolated**: `PanelSection`s. The script shows read-only in a `CodeView` (from `fields/code/code.gts`, the catalog `CodeField`'s read face over Pret UI's `CodeBlock`). Each trigger is an `Item` row: an icon for its kind (a lightning bolt for a webhook), its label, its schedule in words with the raw expression as a `Token`, and the times, days or months it names as bulleted lists. Limits are two bordered `Descriptions` grids, _Each run_ and _Each month_, with a line under each value saying what it counts. Outside calls are `Item` rows, params a `KeyValue` list, and each empty group an `EmptyState`. Run milestones aren't a field: the script declares them with `realm.progress.plan([...])` and marks each with `realm.progress.milestone(name)` as it reaches it (_Run milestones and tasks_, below). For a direct writer, the card's _Run milestones_ section lists the milestones of the run in progress (`currentRun`: a run that is running, one waiting for batched AI, or one whose next pass is queued after batched AI), or else of the last run (`lastRun`), as a Pret UI `Timeline` whose rail joins them: each one's time, and a marker shaded by state, gray before a milestone runs, yellow while it runs, while the run waits for batched AI in it (badged _Waiting for batched AI_), or while the run's next pass is queued in it (badged _Resuming_), green once it is done, red where the run ended with an error, and a pause where Boxel stopped the run. Under each milestone, the timeline lists the tasks the script reported inside it (`realm.progress.task`): the latest 5, with a button that shows the earlier ones. The plan's milestones the run hasn't started stay gray after it, marked _Not started_. Without a last run to list, and for everyone else, the section lists the milestones the script declares, each _Not started_. The card reads them from the script's text: the first `realm.progress.plan([...])` whose array holds only string literals (`declaredMilestones`). A plan built at run time shows nothing until a run reports one, and the section shows an `EmptyState`. A `Callout` says who runs it and who pays.
- **Edit**: `FormSection`s of `Field`s. The script is edited in place in a `CodeEdit` (the `CodeField`'s edit face over Pret UI's `CodeEditor`) and saved to its file with the host's `write-text-file` tool. It reloads when the file changes elsewhere, unless it holds unsaved edits. A trigger's form shows only its kind's fields: a `SegmentedControl` for the kind, a `Combobox` of IANA zones, `DatePicker`, `TimeInput` and `NumberInput` controls, and the schedule's reading under its expression. The schedule's expression is checked as the author types with `cronTriggerProblem` in the trigger's time zone, the rule the server reads the declaration with (_The 5-minute minimum_), so the editor shows the server's own message and accepts exactly what the server accepts.
- **Webhook triggers**: the edit view picks the webhook from the realm's `_automation-webhooks` list in a Pret UI `Select`, each choice showing who made it. A path the card holds that the list lacks stays a choice, marked as not one of the workspace's webhooks, with a problem under the field. Without the list (no tools, as in a prerender, a failed request, or an answer that the viewer isn't a direct writer) the field takes a typed path.
- **Cron in words**: `describeCron(expression)` in `automation/describe-cron.ts` returns `{ summary, groups }`. A short summary ("Weekdays at 9:00 AM", "3 times a day") plus a labelled group for every list of times, days or months, so several values are listed rather than joined into a long sentence. It returns undefined for shapes it can't put plainly, and the view falls back to the expression alone. It is display only; validity and firing times are `automation-schedule.ts`'s.

The card declares `update`, `delete`, `transform` and `appendContainsMany` `nonGrantable`, as `RealmPolicy` does, so only the realm's direct writers edit an automation. Its script is kept from grants too: the policy gate refuses a file `update` of the script any switched-on automation names, whatever its state, with `automation-script` (`namesAutomationScript` on the gate's policy access, answered by `switchedOnAutomationNamesScript` in `automation-index-hook.ts`). For each `automations` row it reads the script link alone (`readAutomationScript`), from the card's index row and from its stored document, so a card that doesn't read as a declaration, or whose index row is an error, still keeps its script closed. Scripts are compared by the stored file they read (`RealmPaths.local`), so a link with a query or percent-encoding names the same file. A grant's `revertHistory` is held to the same line: `RevertScope` in `card-operations/dry-run-revert.ts` refuses, for the preview and the revert alike, a revert that only a grant admits when it would change a switched-on automation's script (the realm's `automationScripts`, read once per revert) or a card whose type declares the matching write `nonGrantable` (a rewrite is `update`, a removal `delete`, a restore `create`, judged by the type stored now and the type restored), which covers the automation card. So a grant on `FileDef`, `TsFileDef` or `GtsFileDef` never changes the script a run executes, on any write route, and a direct writer's write lands as always (ADR 028 §1.2). A grant still updates the data files a script reads and acts on, by design.

### The card's view and the status route

The views read the card's own fields for everyone, and the server's row for a direct writer:

- **Everyone** who can read the card sees the triggers in words (`describeCron` for a schedule, plus each schedule's stop: a `count`, an `untilDate`, or both), the limits, the outside services and the params.
- **A direct writer** also sees the row: a state chip (Off, On, Paused, Waiting for credits, Done), a sentence on what the state means for the next run (one per pause reason), who pays, the next run and the last result, and under each trigger its runs so far, runs left, last possible run and next run. Isolated shows all of it in a _Status_ `PanelSection` and per-trigger `Descriptions`; embedded and fitted show only the state chip. Everyone else sees the _Who turns this automation on, and who pays_ `Callout` instead.

The views get the row from `GET <realm>/_automation-status?automation=<card URL>` (`Accept: application/json`), through the host's `authed-fetch` tool, so the realm token goes with it. The route takes the realm ACL's outcome, as `_info` does (the `AUTOMATION_VIEW` route options in `packages/runtime-common/realm-procedures/procedures/automation-views.ts`), then `answerAutomationStatus` in `packages/runtime-common/automation-status.ts` answers:

- **200** with `{ data: null, meta: { directWriter: false } }` unless the caller is a direct writer of the realm (`isDirectWriter`), asked of the session Clear vouches for (`automationViewer`, which reads the session Clear's `vouchesSession` step checked with `#sessionPrincipal`): a reader, a writer by the `*` or `users` row, a revoked session, a session delegated to another realm, an anonymous caller on a realm anyone can read, and a realm-authority or diagnostic session never see the row. The answer isn't a 403, so the card's own read never counts as an auth failure: the host's `authErrorEventMiddleware` sends a `boxel-auth-error` event for any 401 or 403 that comes back through `authedFetch`, and an auth-error guard that listens fails whatever it is rendering or loading at the time. The listeners are the prerender routes, where the card has no tools and asks nothing, and the in-page indexer (`CardPrerender`) the host's tests mount, where a refusal fails the next card module the realm indexes. A person's browser has no listener, so there a refusal does no harm beyond the event. The card reads `meta.directWriter: false` as "show the card's own fields alone". A caller the ACL refuses whom the realm hands to its policy gets the same answer whether or not a grant reaches them, since `#statusViewer` asks as no one for any caller the ACL refused: a grant can admit them to the card, never to the row, and the answer runs nothing a grant admits, so an archived realm gives it as it does while active. That covers a signed-in caller in a realm that names a policy, and a caller who isn't signed in where the policy opens `read` or `query` to such callers, on any type (`ANONYMOUS_AUTOMATION_VIEW`, counted for nothing: the answer is fixed and reads nothing). Anyone else is refused before the route runs: a caller who isn't signed in gets 401, with the `actor-required` body in a realm that names a policy (`#refusalUnderPolicy`) and the ACL's own body in one that doesn't, and a signed-in caller of a realm that names no policy gets the ACL's 403. The Realm Runner has no call that reaches these routes, so its `REQUIRES_READ` and `REQUIRES_WRITE` tables (ADR 022 §1.4) don't name them.
- **400** when `automation` is missing, not a URL, or outside the realm, asked only for a direct writer.
- **200** with `{ data: { type: 'automation-status', id, attributes }, meta: { directWriter: true } }` for a direct writer. `attributes` is `{ switchedOn: false }` when no row exists. Otherwise it holds `state`, `pauseReason`, `payer`, `viewerIsPayer`, `nextRun`, `lastResult`, `lastFinishedAt`, `failuresInARow` and `lastFailure` (the failure streak and its latest run's id, `reason`, `message` and `finishedAt`, or null; see _Pausing after repeated failures_), `pauseProblems` (what the declaration reader found, each `{ code, path, message }`, when `pauseReason` is `invalid-declaration`, else null), `openBatches` and `openBatchCount` (the automation's batches of AI requests whose run hasn't ended and that no pass has read the answers of, `readOpenAIBatches` in `ai-batches.ts`: each `{ batchId, deadline, requestCount, held, runId, submittedAt, state, cost }` (`runId` the run that sent the batch and waits on it, `state` OpenRouter's status as last read, `cost` `{ kind: 'pending' }` until the settle job charges the batch, then `{ kind: 'settled', credits, estimated }`, the credits of the batch's `batched_ai` charge), earliest deadline first, at most `OPEN_AI_BATCHES_LISTED`, with `held` true, while no pass of the run is going, when the automation is paused or waiting for key approval, or the batch's `retry_at` is ahead (a pass couldn't read the completed batch)), and `triggers`, one per trigger the card declares, in the card's order: `label`, `runs`, and for a bounded trigger `runsLeft` (with `runsLeftAtLeast` past `REMAINING_RUNS_LIMIT`) and `until`, plus `nextRun` and `spent`. Times are ISO strings.

Both shapes carry `lastRun`, the automation's last run that started and has ended (`readLastRunMilestones`), and `currentRun`, its run in progress (`readCurrentRunMilestones`), each with its milestones (_Run milestones and tasks_) or null. The run in progress (`runInProgress`) is the run that is running, or else a run whose next pass is queued after batched AI (`pending`, having waited on a batch: `overlay_base_attempt` is set), or else a run waiting for batched AI between passes, which holds no queue job, so another of the automation's runs can run meanwhile; each the latest started first. A waiting run's last milestone is the one its pass sent the batched AI requests from, and has not ended; the run stays in it while its next pass is queued, until a worker takes the pass. A run pending for its first pass hasn't started, so it is never the run in progress. A Preview is a test of the script, so neither is ever one. A run can start and end before switch-on (a Run now), so neither depends on the row.

`payer` is the payer's Matrix id only when the viewer is the payer or `shareARealmGrant` finds a realm whose permission rows name both (ADR 011 §1.2). Otherwise it is null, and the view reads "A person who shares no workspace with you". Each trigger's next run and whether the trigger is spent come from `computeAutomationSchedule` at the realm's clock (`now()` in `clock.ts`), as the tick computes them. Runs left are counted one trigger at a time over the indexed declaration, the row's `scheduled_since` and `trigger_runs`, with no `now`, so a slot that has passed but isn't enqueued yet still counts as left. Counting stops after `RUNS_LEFT_BUDGET_MS` (250 ms) per answer; a trigger past the budget reports no `runsLeft`. When the card doesn't read as a declaration, each trigger the card declared when it last read (`lastDeclaredLabels`) reports `runs` alone; a label an edit removed stays in the row with `declared: false`, keeping its count should it come back, and is left out. The realm's automation list (`_automations`) names the same labels for a switched-on automation whose card the index lacks. The response is `no-store`. The view fetches again when the card is re-indexed, and on a `job` or `automation` realm event naming the automation (below), since a run or a change to the row changes the answer and not the card.

The realm loads `automation-status.ts` with a dynamic `import()` on the route's first use, so the schedule code stays out of every bundle that imports the realm. An in-browser test realm has no `automations` table. Host tests mount a virtual-network handler that answers the route (`tests/helpers/automation-view.ts`).

### Which webhooks a realm can use

An incoming webhook (`incoming_webhooks`, made through the realm server's `/_incoming-webhooks`) belongs to the person who made it, not to a realm. A realm can use a webhook when the webhook's owner is a direct writer of the realm (`isDirectWriter`): direct writers administer a realm and are who switch its automations on and pay for them, so a webhook any of them made is one of the realm's. Anyone else's webhook is foreign, so a person who holds a webhook's signing secret but can't write the realm can never start runs the realm's payer pays for. `packages/runtime-common/automation-webhooks.ts` holds the rule:

- **`unusableWebhookProblems(txQuery, realmURL, declaration, matrixServerName)`** returns a problem per webhook trigger the realm can't use: `unknown-webhook` (no webhook has the path) or `foreign-webhook` (the owner isn't a direct writer), each at `triggers.N.webhookPath` with a message for the card. It asks inside the caller's transaction with each owner's permission row locked (`isDirectWriterLocked`). The declaration reader never reports these codes, since it reads the card alone.
- **Switch-on and resume** ask it before they take the payer on, and refuse with `unusable-webhook` and the problems; the routes answer 422 with the messages. Resume asks before it locks the automation's row, so permission rows still lock first.
- **The caps snapshot keeps the webhooks the payer agreed to**, as `webhookPaths` (`declaredWebhookPaths`: each path once, sorted). The index hook pauses a switched-on automation whose card names a path the snapshot lacks, a trigger pointed at another webhook or a new webhook trigger, with `webhook-changed` (`webhooksChangedFrom`). Removing a webhook trigger asks for nothing more. A stored snapshot without `webhookPaths` agreed to no webhook (`capsSnapshotFromJSON` reads it as `[]`): such an automation takes no delivery, and the index hook pauses it with `webhook-changed` once its card names any webhook. A resume confirms: it checks the webhooks again and takes a new snapshot.
- **`GET <realm>/_automation-webhooks`** (`answerAutomationWebhooks`) lists every webhook the realm can use, oldest first, as `automation-webhook` resources with `webhookPath`, `owner` (a Matrix id the viewer may see, since both are direct writers of the realm), `verificationType` and `createdAt`; never a signing secret. It takes the realm ACL's outcome as the status route does, then lists webhooks only to a direct writer, with `meta: { directWriter: true }`, `no-store`. Anyone else the realm admits gets HTTP 200 with `{ data: [], meta: { directWriter: false } }`, not a 403, for the reason the status route gives; a caller the realm hands to its policy gets that answer too. The card's editor reads it through `authed-fetch`, and takes a typed path for `meta.directWriter: false`, as it does when the route can't be asked.
- **Each delivery asks again.** A webhook's owner can lose write after switch-on. A delivery checks the owner before it starts a run (`takeWebhookDelivery`), and an owner who is no longer a direct writer pauses the automation with `webhook-owner-lost-access` instead. A direct writer resumes it once its trigger names a webhook the realm can use; resume refuses one it can't.

### Webhook deliveries: a delivery starts a run

`POST /_webhooks/<webhook path>` (`handlers/handle-webhook-receiver.ts`) verifies the delivery's signature, then does two independent things: it enqueues the `webhook_commands` registered for the webhook whose filters match, and it starts the automation runs the delivery starts (`startWebhookAutomationRuns` in `packages/runtime-common/automation-webhook-runs.ts`). A webhook trigger has no schedule, `count` or `until`: it is never spent, and gives the row no `next_run`.

**Only GitHub-style signatures verify.** The receiver checks one signature scheme, `HMAC_SHA256_HEADER`: an HMAC-SHA256 of the raw body under the webhook's signing secret, in the header the webhook names (GitHub's `X-Hub-Signature-256`, with or without its `sha256=` prefix). Stripe (`Stripe-Signature`, over a timestamp and the body), Standard Webhooks (over the id, timestamp and body) and Google Drive push notifications (no signature) get 401, so their deliveries start no run whatever an automation's trigger says.

**Which automations take a delivery.** Each row that is `active` or `waiting-for-credits` and whose `caps_snapshot->'webhookPaths'` holds the webhook's path is a candidate; a snapshot without `webhookPaths` holds no path, so its automation never is. For each, in one transaction (`takeWebhookDelivery`), with the webhook owner's permission row locked before the automation's row:

- a row that is paused, waiting for key approval or `done` takes nothing;
- the card's declaration is read from the index under the row's lock, so a card edited back within the snapshot and resumed while the delivery waited for the lock is judged as it stands. A card that doesn't read takes nothing (`unreadable`), nor does one naming the path in no trigger (`not-named`); one whose card asks for more than its caps snapshot takes nothing and pauses with the reason the index hook gives (`agreementExceededBy`), so the pause holds where the hook's sync of the edit failed;
- an owner who is no longer a direct writer pauses the automation with `webhook-owner-lost-access`, and starts nothing;
- otherwise each trigger of kind `webhook` naming the path gets a run row, acting as the automation's **payer** (never the webhook's owner), with `delivery:<delivery id>` as its slot (`webhookDeliverySlot`), and `last_enqueued_at` moves.

A delivery that started no run for an automation whose card names the webhook: check the row's `state` and `pause_reason` first. `webhook-changed` means the card names a webhook the payer never agreed to, and a resume takes a snapshot that agrees to it. An `active` or `waiting-for-credits` row whose `caps_snapshot->'webhookPaths'` lacks the path hasn't been checked against its card yet: the card's next index pass pauses it with `webhook-changed`.

Each pending run's job is enqueued with `enqueueAutomationRunJob`, as the tick's are, with `commandInput.webhookPayload` holding the delivery's body (its JSON, or its text when it isn't JSON) and `scheduledAt` the run's `created_at`. The script reads the body as `realm.current.automation.webhookPayload`, and `trigger.kind` is `webhook`. From there the run is any trigger's run: its admission refuses it while the automation is paused or waiting for key approval, or acts as someone other than the payer, and checks the payer's access, keys and credits.

**The slot is the delivery's**: `delivery:` and the delivery's id. A redelivery of the same event finds the runs the first delivery made (`automation_runs_slot_key`) and starts no second one. While such a run is pending, the redelivery enqueues its job again with its own body: the queue joins the job already there when the args match, and otherwise adds one that, running after the first in the automation's concurrency group, finds the run started or over and leaves it. A first delivery that made the run and then failed to enqueue its job is made good this way, and the run's log gets a `trigger` line saying the delivery came again (`data.redelivered`). The `delivery:` prefix marks the run as a delivery's for good, whatever the card says later (`isWebhookDeliverySlot`); a click's id can't pass for one, since only a trigger's run is read that way. `webhookDeliveryId` reads the id from where each sender puts it:

| Sender                                   | Where the id is                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------ |
| GitHub                                   | the `X-GitHub-Delivery` header                                           |
| Standard Webhooks senders (such as Svix) | the `webhook-id` header                                                  |
| Google Drive and Docs push notifications | `X-Goog-Channel-ID` and `X-Goog-Message-Number`, as `<channel>:<number>` |
| Stripe                                   | the body's `id`, on an event (`"object": "event"`)                       |

An id longer than 256 characters counts as none. A delivery with none gets a fresh UUID (`fromSender: false`), so a redelivery of it starts its runs again. Of these senders, only GitHub's deliveries pass the signature check (above).

**The answer.** 200 with `{ status: 'received', commandsExecuted, automationRunsStarted }`, the last counting runs this delivery made (a redelivery's are 0). It is 500, so the sender delivers it again, in two cases:

- an automation failed to take the delivery, the sender gave the delivery an id, and no command was enqueued: the redelivery finds the runs already made and tries the failed automation again;
- commands matched and none could be enqueued.

Otherwise it is 200, and an automation that failed to take the delivery is left to its cron backstop: without a sender's id a redelivery would start every automation's runs again, and once a command is enqueued a redelivery would run it twice (a command has no key to join on). A sender that gave no id and whose commands all failed does start the delivery's automation runs again on the redelivery. The receiver logs each automation that failed to take the delivery, paused, or has a card that doesn't read.

**A lost delivery stays lost.** The payload lives only in the run's job, so reconcile ends a webhook run whose job is gone (`job-lost`) rather than enqueueing it again without its payload, telling it by its slot, so a card that doesn't read or a renamed trigger changes nothing. The worker ends a webhook run whose job carries no payload as `job-lost` too, before admission. A delivery whose run admission refuses (the payer's credits, a credit cap) isn't run again either: its redelivery finds the ended run. The backstop is a cron trigger on the same card: the script reads what changed from the realm or the vendor on a schedule, and catches up on anything a webhook missed.

**Tracing a delivery to its run.** Take the delivery's id from the sender (the GUID on GitHub's _Recent Deliveries_ page) and look up the runs it made:

```sql
SELECT r.id, r.automation_id, r.trigger, r.state, r.error_reason, r.acts_as,
       r.created_at, r.finished_at
  FROM automation_runs r
 WHERE r.slot = 'delivery:<delivery id>'
 ORDER BY r.created_at;
```

The run's log opens with a `trigger` line naming the trigger, the delivery and the webhook (`The <label> trigger started this run for delivery <id> to the incoming webhook <path>`, with `data.webhookPath`), and a later line for each redelivery that came while the run was pending. No run for a delivery the sender says it made: check the receiver's answer in the sender's log (401 is a signature that didn't verify; `automationRunsStarted: 0` with a 200 is a delivery no automation took), then the automation's row: not `active` or `waiting-for-credits`, a `caps_snapshot->'webhookPaths'` without the path, or `paused` with `webhook-owner-lost-access`. A card that names the webhook under another path, or doesn't read, takes nothing; the realm-server log says which automations failed or didn't read. The payload a run got is in its job: `SELECT args->'commandInput'->'webhookPayload' FROM jobs WHERE args->>'dedupeKey' = 'automation:<id>:<label>:delivery:<delivery id>'`.

### The declaration reader

`readAutomationDeclaration(entry, { automationTypeKey, virtualNetwork? })` in `packages/runtime-common/automation-declaration.ts` turns an index row (`url`, `realmURL`, `types`, `instance`; `IndexedInstanceSource` has this shape, and `IndexedInstance` maps onto it with `canonicalURL` as `url`) into an `AutomationDeclaration`, or returns every problem it finds. It never throws for anything the card says.

- **Type.** The row's adoption chain (`types`) must include `automationTypeKey`, which is `internalKeyFor(automationRef, undefined, virtualNetwork)`: the catalog type or any type that descends from it. A local class that is merely named `Automation` is refused (`not-an-automation`).
- **Triggers** come out in `automation-schedule.ts`'s `AutomationTrigger` shape, plus `timeZone` on `once` and `webhookPath` on `webhook`, so they go straight into `computeAutomationSchedule`. `until` and `at` are UTC unix seconds, converted from the card's local date and time with `zonedDateTimeToUnixSeconds`.
- **Relative refs** (the script link, an operation's `targetType.module` starting with `./` or `../`) are joined to the card's id with `resolveRRIReference`, so they keep its form: a prefix-form id (`@cardstack/catalog/automations/a`) gives prefix-form refs. The script must be inside `realmURL`, which `RealmPaths.inRealm` decides. When the script's form can differ from `realmURL`'s, pass the `virtualNetwork`; without it a prefix-form script isn't found in a realm known by its URL. A `$REALM/` link resolves to the realm root only from a prefix-form id; from a URL-form id it is refused.

Each problem has a `code`, a `path` into the card (`triggers.0.expression`, `caps.seconds`, `script`) and a message for a person. Codes: `not-an-automation`, `not-indexed`, `missing-script`, `script-outside-realm`, `invalid-trigger-kind`, `missing-label`, `duplicate-label`, `invalid-cron`, `cron-too-frequent`, `missing-time-zone`, `invalid-time-zone`, `invalid-date-time`, `invalid-count`, `missing-webhook-path`, `invalid-operation`, `missing-cap`, `missing-credit-cap`, `invalid-cap`, `seconds-cap-too-high`, `writes-cap-too-high`, `daily-credits-above-monthly`, `invalid-param`, `invalid-batch-deadline`, `invalid-realm`, `own-realm`, `always-readable-realm`, `duplicate-realm`. Switch-on and resume add `unknown-realm`, `archived-realm` and `realm-not-administered` (_Other realms a run reads_). A realm problem carries the realm it names in `realm`.

### The 5-minute minimum

A cron trigger may fire at most once every `MIN_CRON_INTERVAL_MINUTES` (5). The rule lives in `packages/runtime-common/automation-cron-rule.ts`, which depends only on `automation-schedule.ts` and `Intl`. `cronTriggerProblem(expression, timeZone?)` returns `{ code, message }` (`invalid-cron` for an expression `cronExpressionError` refuses, `cron-too-frequent` for one `cronFrequencyError` refuses) or undefined. The declaration reader reports each trigger's result, and the card's editor shows the message under the expression: the host shims the module as `@cardstack/runtime-common/automation-cron-rule` (`host/app/lib/externals.ts`), so the card and the server run one rule and can't disagree. A change to the rule changes both at once; the messages are shown to people, so they follow the UI copy rules.

`cronFrequencyError(expression, timeZone?)` decides the frequency from the parsed sets rather than by sampling fire times: it takes every minute of the day the hour and minute sets name, finds the closest two distinct ones, and compares the last time of a day with the first of the next only when two consecutive days can both match (a scan of one 400-year Gregorian cycle when a day field is restricted, kept per parsed schedule). `*/5 * * * *` and `3,58 * * * *` pass; `* * * * *`, `*/2 * * * *`, `0,3 * * * *` and `58,1 0,23 * * *` are refused, while `58,1 0,23 * * MON` passes, since Monday is never followed by Monday.

With a time zone it also applies each of the zone's offset changes (found once per zone from 2020 to 2060, then cached, each with the local day it falls on) the way `computeAutomationSchedule` fires them, since a change can bring two times closer. A change applies only when the schedule fires on its day, or on the next day when its window crosses midnight: New York springs forward on a Sunday, so `1,58 2,4 * * MON` passes there and `1,58 2,4 * * SUN` is refused.

- a **wall-clock** expression's time that the clocks skip fires as far past the change as it was into the gap: in New York `1,58 2,4 * * *` fires the skipped 02:58 at 03:58, 3 minutes before 04:01, so it's refused there and passes in UTC. Two times that land on the same instant fire once, which isn't a gap. A window that crosses midnight moves a time into the next day: in Nuuk `1,58 1,23 * * *` fires the skipped 23:58 at 00:58, 3 minutes before 01:01.
- an expression that **follows elapsed time** (`followsElapsedTime`) doesn't fire the wall times the clocks skip, so the times either side of the gap are its length closer than on the wall clock: in London `0,58 */2 * * *` fires 00:58 GMT and then 02:00 BST, 2 minutes later, so it's refused there and passes in UTC.
- an expression that **follows elapsed time** fires repeated wall times twice: in Berlin `1,58 */2 * * *` fires 02:58 and then the repeated 02:01 3 minutes later.

The reader passes the trigger's time zone whenever it's valid.

## The automation row

Every switched-on automation has one row in `automations`, keyed by the card's canonical identifier (`automation_id`). The card is the definition; the row is who pays and where the automation is (ADR 028 §1.3). A card with no row is not switched on, and nothing runs it. The functions that change the row are in `packages/runtime-common/automations.ts`, imported as `@cardstack/runtime-common/automations` (it isn't re-exported from the package index, which would pull the declaration reader into every package that imports the index). The table is server-only and excluded from the SQLite schema dump.

### What a row holds

| Column                                                                   | Holds                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `automation_id`, `realm`                                                 | The automation card and its realm, as canonical identifiers (ADR 002), the same spellings `automation_runs` uses                                                                                                                                                                                                                                                                 |
| `payer`                                                                  | The Matrix user id of the direct writer who switched it on or last resumed it. Only switch-on and resume set it                                                                                                                                                                                                                                                                  |
| `state`, `pause_reason`, `paused_by`, `pause_problems`                   | `active`, `paused`, `waiting-for-credits`, `waiting-for-key-approval` or `done`. A paused row has a reason, and no other row does; `paused_by` names the person, when a person paused it; `pause_problems` (JSON `[{ code, path, message }]`) what the declaration reader found, read only when the reason is `invalid-declaration`. Every pause writes it, and resume clears it |
| `caps_snapshot`                                                          | JSON: every cap in `AUTOMATION_CAP_NAMES` as the card set it, plus `batchedAI` and the webhooks its triggers named (`webhookPaths`), when the payer switched it on or resumed it                                                                                                                                                                                                 |
| `trigger_runs`                                                           | JSON keyed by trigger label: `{ runs, lastSlot?, since?, timing?, live?, declared? }`, the `runState` `computeAutomationSchedule` reads (see _The cursor_), plus each trigger's `timing`, whether it was `live` when the row last followed the card, and whether the card `declared` it when the card last read                                                                  |
| `scheduled_since`                                                        | When it was switched on or last resumed: the schedule's `since`. Slots at or before it never run                                                                                                                                                                                                                                                                                 |
| `next_run`                                                               | The earliest next run across unspent cron and one-time triggers; null when none is left. The `automations_due_idx` partial index serves the tick's search over active and waiting-for-credits rows                                                                                                                                                                               |
| `last_enqueued_at`, `last_started_at`, `last_finished_at`, `last_result` | The most recent run: when it was enqueued, started and finished, and whether it ended `complete`, `error` or `canceled`                                                                                                                                                                                                                                                          |
| `failures_since`                                                         | When it was switched on or last resumed, by the database clock: only runs created at or after it count toward a pause for repeated failures (see _Pausing after repeated failures_)                                                                                                                                                                                              |
| `switched_on_at`, `updated_at`                                           | When the row was made and last changed                                                                                                                                                                                                                                                                                                                                           |

### States and who changes them

| Reason a row is `paused`    | Set by                                                                                                                                                                                                                                                                                   |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requested`                 | `pauseAutomation`: a direct writer paused it                                                                                                                                                                                                                                             |
| `caps-raised`               | The card's index hook (`syncAutomationWithCard`), the tick (`pauseForExceededAgreement`) or a webhook delivery (`takeWebhookDelivery`): the card, as indexed, sets a cap above the snapshot, or leaves unset a credit cap the snapshot set                                               |
| `webhook-changed`           | The index hook, the tick or a webhook delivery, as for `caps-raised` (`webhooksChangedFrom`): the card names an incoming webhook the snapshot's `webhookPaths` lacks                                                                                                                     |
| `webhook-owner-lost-access` | `takeWebhookDelivery`: a delivery came to a webhook a trigger names, and the webhook's owner is no longer a direct writer of the realm. The delivery starts no run                                                                                                                       |
| `batched-ai-enabled`        | The index hook, the tick or a webhook delivery, as for `caps-raised`: the card turned on `batchedAI` and the snapshot had it off                                                                                                                                                         |
| `payer-lost-access`         | `checkAutomationPayer`: the payer is no longer a direct writer of the realm; or a run's admission (`pauseForPayerLostAccess`): the payer's sessions were revoked, or their account can't sign in                                                                                         |
| `realms-changed`            | The index hook, the tick or a webhook delivery, as for `caps-raised` (`readRealmsWidenedFrom`): the card names a realm that the snapshot's `readRealms` lacks, or gives `write` to one the snapshot's `writeRealms` lacks                                                                |
| `realm-access-lost`         | A run's admission (`pauseForUnreadableRealm`): the payer is no longer a direct writer of a realm the card names for its runs to read. `pauseProblems` names the realm                                                                                                                    |
| `read-realm-archived`       | Archiving a realm the runs read (`pauseReadersOfRealm` in `handle-archive-realm.ts`), or a trigger run's admission that finds it archived. `pauseProblems` names the realm                                                                                                               |
| `read-realm-deleted`        | Deleting a realm the runs read (`forgetDeletedReadRealm` in the delete's transaction, then `pauseReadersOfRealm`), or a trigger run's admission that finds no registry row for it. `pauseProblems` names the realm                                                                       |
| `realm-archived`            | `pauseRealmAutomations`: the realm was archived (`handlers/handle-archive-realm.ts`)                                                                                                                                                                                                     |
| `repeated-failures`         | `pauseAfterRepeatedFailures`: the automation's own runs failed `AUTOMATION_FAILURES_BEFORE_PAUSE` (5) times in a row; the worker asks once each run ends as an error                                                                                                                     |
| `too-many-files`            | `pauseForTooManyFiles`: the files the automation's runs created that still exist passed `AUTOMATION_FOLDER_FILE_LIMIT` (10,000) in one folder or `AUTOMATION_FILE_LIMIT` (25,000) in all; the worker asks once each run ends                                                             |
| `invalid-declaration`       | `pauseForInvalidDeclaration`, from the tick and reconcile: a run came due while the card indexed but didn't read as a declaration; `pause_problems` holds the reader's problems. Pending runs are canceled; a running run is left to finish. The index hook lifts it once the card reads |

`caps-raised`, `batched-ai-enabled`, `webhook-changed` and `realms-changed` are the reasons `agreementExceededBy` gives. The index hook sets them in its own transaction (`syncAutomationWithCard`). The tick sets them for a due automation through `pauseForExceededAgreement`, and a webhook delivery sets them in `takeWebhookDelivery`, so the pause holds where the hook's sync of the edit failed.

- **`switchOnAutomation`** makes the row for a direct writer, who becomes the payer, snapshots the caps and webhooks the declaration sets, and starts the schedule now. A webhook trigger naming a webhook the realm can't use is refused (`unusable-webhook`, with the problems). A row whose triggers are all spent starts `done`. A second switch-on is refused (`already-switched-on`).
- **`pauseAutomation`**, **`resumeAutomation`** and **`removeAutomation`** are for a direct writer of the row's own realm. Resume works from any pause reason, makes its caller the payer, takes a new snapshot from the card as it is now, and restarts the schedule at the resume, so slots that passed while paused don't run; each trigger keeps its count. Before it changes the row, resume admits its caller as the payer (`admitPayer` in `automation-admission.ts`, the `admit` that `resumeAutomation` is given), as the automation's next run would admit them: their account can sign in, the realm finds the script readable and parsing and every declared operation passing as them (`Realm.admitAutomationPayer`, so a `{{userKey}}` slot fills from their own key bindings), and their balance covers one run's minimum balance, with the automation under the daily and monthly caps they agree to for the day and month its first run after the resume falls in (`firstRunAfterResume`: now for a webhook trigger, otherwise the next scheduled run; `buildAdmitPayerSpending`). A refusal (`not-admitted`, carrying the run's refusal code) leaves the automation paused under its old payer. Admission asks the Matrix server and the realm, so it runs before the resume's transaction, for a resume that would otherwise go ahead (paused, the caller a direct writer, the realm not archived); a transaction that finds the row paused when admission wasn't asked (a pause committed in between) asks it then and starts again. Each run is still admitted on its own. Remove deletes the row and leaves the card and script. Deleting the realm (`removeRealmDatabaseArtifacts`) deletes its rows too, so a realm later made at the same URL starts with none on. Archiving the realm pauses every automation in it that isn't paused already, with `realm-archived`, and cancels their pending and running runs, before the realm is marked archived (a failure in between leaves the realm visible with its automations stopped, and a retry archives it), and pauses them once more after. Switch-on and resume refuse an archived realm (`realm-archived`), asked in their own transaction under the realm's automation lock, which they take shared and `pauseRealmAutomations` takes exclusive (`lockRealmAutomations`), so one that read the realm as not yet archived commits before the second pause reads the realm's automations. Restoring the realm leaves them paused until a direct writer resumes each one.
- **`syncAutomationWithCard`**, **`pauseForExceededAgreement`** and **`checkAutomationPayer`** pause without a person (`checkAutomationCaps` is tests' way into the same check). A row already paused keeps its reason, since a resume takes a new snapshot whatever paused it. A cap the snapshot doesn't limit (an unset credit cap, or a cap added to the card type after the snapshot) is never "raised"; `capsRaisedAbove` is the comparison.
- **Waiting for credits.** A run's admission moves the row between `active` and `waiting-for-credits` (`setAutomationWaitingForCredits`). A run that acts as the payer and is refused with `insufficient-credits`, at admission or by an AI request or batch partway through that the balance doesn't cover (which ends the run, `endRunForCredits`), moves an active row to waiting; the next such run whose balance passes (admitted, or refused only for a credit cap, which the check reads after the balance) moves it back to active. The tick keeps enqueuing a waiting row's due runs as it does an active one's, and each is admitted or refused on the balance at that moment, so the automation continues at its next due time once the balance recovers. Nothing changes the state when the payer tops up; the view says _Waiting for credits_ until the next due run. A Preview or Run now is charged to whoever clicked, so its refusal never moves the row. A paused or _done_ row, or one whose payer a resume changed, is never moved. The move is one conditional `UPDATE`, so a pause that commits first wins.
- **Waiting for key approval.** See _Key approvals: waiting for key approval_, below.
- The tick, the card's index hook and the run task own `next_run`, `trigger_runs`, `waiting-for-credits`, `done` and the `last_*` columns once the row exists. The lifecycle functions set the next run and `done` only where they start a schedule. Whatever writes `trigger_runs` keeps each entry's `timing` and `declared`: `recordTriggers` records both, and the index hook's paused and waiting branches, which keep the schedule, record `declared` alone (`withDeclaredLabels`).

### Other realms a run reads

An automation's card may name other realms in `realms`, each with an `access` of `read` or `write`, and its runs read them, and write those it gives `write` (ADR 026 §1.6). The rules live in `packages/runtime-common/automation-read-realms.ts`:

- **The declaration.** `readAutomationDeclaration` reads each entry's `realm` into `declaration.realms`, ending in a slash and, with a `virtualNetwork`, as the realm's canonical identifier (ADR 002 §1.3), so a realm's URL and its prefix are one realm, and its `access` (`read` when absent). It refuses a value that is no URL or prefix (`invalid-realm`), the automation's own realm (`own-realm`), the base or catalog realm, which every run reads (`always-readable-realm`), and a realm named twice (`duplicate-realm`), each at `realms.N.realm`, and an access other than `read` or `write` (`invalid-realm-access`, at `realms.N.access`).
- **The payer administers each named realm.** `switchOnAutomation` and `resumeAutomation` ask `unadministeredRealmProblems` for the caller, with each permission row locked before the automation's row, and refuse with `unadministered-realm` and a problem per realm: `unknown-realm` for one this realm server doesn't serve (no `realm_registry` row names it; permission rows alone don't count), `archived-realm` for an archived one, `realm-not-administered` for one the caller doesn't directly write. Each named realm's readers lock (`lockRealmReaders`) is held shared first, so an archive that pauses the realm's readers waits for the switch-on to commit; the routes answer 422 with the messages, as for `unusable-webhook`. A reader of the realm can't be the payer.
- **The snapshot.** `caps_snapshot->'readRealms'` holds every realm the payer agreed to, whatever its access (`declaredReadRealms`: each once, sorted), and `caps_snapshot->'writeRealms'` those of them the payer agreed the runs may write (`declaredWriteRealms`). A card edit that names a realm the snapshot lacks, or gives `write` to one `writeRealms` lacks, pauses the automation with `realms-changed` (`readRealmsWidenedFrom`, through `agreementExceededBy`); dropping a realm or lowering it to `read` asks for nothing, and the index hook drops it from the snapshot too, so asking again pauses again and the realm stops listing the automation (or lists it as reading only). A snapshot without `readRealms` or `writeRealms` agreed to none. A resume through the switch-on screen agrees again.
- **Admission.** `admitRunIdentity` asks `unreadableRealms` for the run's identity after the direct-write check. A realm with no registry row refuses the run with `read-realm-deleted`, an archived one with `read-realm-archived`, and one the identity doesn't directly write with `realm-not-administered`. For a trigger's run, the first two pause the automation with the same reason, and the third pauses it with `realm-access-lost` when the run acts as the payer. A Run now never pauses it. The pause records the realms in `pause_problems`, and a notice names them to the realm's direct writers.
- **Archive and delete.** Archiving a realm pauses, beside its own automations, every automation whose snapshot names it (`pauseReadersOfRealm`, exclusive on the realm's readers lock), before and after the archive, as `pauseRealmAutomations` does. Deleting a realm takes it out of every snapshot inside the delete's transaction (`forgetDeletedReadRealm`, called from `removeRealmDatabaseArtifacts`), so a realm later made at the URL is one no payer agreed to, and the handler pauses those automations once the delete commits. A pause that fails there is logged, and the next trigger run's admission pauses the automation.
- **The token.** The worker mints the run token with the card's realms in `run.grantedRealms`, in the card's order, held, for a run that acts as the payer, to the realms the snapshot names, so an edit the index hook hasn't paused the automation for yet reaches nothing the payer didn't agree to; `run.writeRealms` holds those of them both the card and the snapshot give `write`. A Preview or Run now carries the card's realms and accesses, which admission checked the clicker administers. They sit beside `run.readRealms` (base and catalog). `Realm.handleAutomation` on a named realm admits a call only while the run's identity directly writes that realm (`runActsAsDirectWriter`, asked with the other per-call reads), and refuses the call with 403 otherwise; the run goes on in its own realm, and the next admission pauses the automation. In a realm in `run.writeRealms` the call's `automationRun` has `readOnly` false and `ownRealm` false, and its writes stage in the run's overlay under that realm (_Writes in another realm_, below); in any other named realm a write is refused as for any realm the run may only read. The run's log, admission and run-state routes answer only in the run's own realm (`ownRealm`).
- **The tab.** The tab holds one session, the run token for the automation's realm. `automationRealmIO` sends a read of another realm with the run token in its own `Authorization` header (`otherRealmReads` in `run-realm-code.ts`), taking the realms from the token's own claims (`run-automation.ts`). It sends a write to a realm in `run.writeRealms` the same way (`otherRealmWrites`): a card+source `POST`, an octet-stream `POST`, or, for `cards.update`, one `_atomic` per realm, each after the same conflict check the run's own realm gets, reading through the overlay. `fs.readText`, `fs.exists` and `fs.list` take a URL in a named realm; `cards.get` reads the card as the realm serves its card+json document, computed fields included, so none of that realm's modules load into the tab (ADR 026 §1.6); `cards.search({ realm })` searches one named realm, and `entries.search({}, { realms })` merges the realms it names. A path in another realm comes back as its full URL. The base and catalog realms are read the same way, with the same header, since the token's `run.readRealms` admits them. Each file the run reads in another realm counts toward the surface's file limit once.
- **The admission log line** names the realms the run reads in `data.readRealms`, and those it writes in `data.writeRealms`.

**Writes in another realm.** On the automation surface `realm.fs.writeText`, `writeBytes`, `replace`, `copy` and `realm.cards.update` take a URL in a realm in `run.writeRealms`, and answer its full URL as `path`; `fs.delete` and every other write there are refused, and a URL in a realm the card gives only `read` is refused with a message naming the realms the run writes. The realm stages each write in the run's overlay under itself (`granted_realm` is the URL it is served at; '' is the automation's own realm), with the same refusals as the automation's own realm (`#runFileRefusal`: reserved paths, `realm.json`, the policy card, RealmPolicy and automation cards, modules) and no deletes, and the run's reads of that realm read what it staged. A named realm refuses a run's `callApi` whatever its access (403 `run-call-not-own-realm`, from `Realm.#runOperationsBatch` before the meter is built): a run's calls are metered and reported only in its own realm (ADR 026 §1.6). The `writes` cap and `RUN_OVERLAY_MAX_BYTES` count every realm's rows together; a path clashes only with paths staged for the same realm. After the script, a run that wrote other realms commits every realm together, all or nothing (`commit` in `tasks/run-automation.ts`). The worker first asks every realm it will commit in (each realm in `run.writeRealms` the run staged files for, found with `stagedRunOverlayRealms`, and the automation's own realm) whether the realm would commit the run's files, with a `POST` to `/_run-commit-check` (`RUN_COMMIT_CHECK_PATH`). That route asks the commit's own questions (`#runCommitRefusal`: direct write, the `writes` cap across realms, `#runFileRefusal`, the size limit) and claims and writes nothing; only a realm that answers that it would commit counts as willing, so a 404 refuses. When any realm would refuse, nothing is written anywhere, the log says `Boxel saved nothing in any realm` with `data.refusedBy`, and the run ends as an error. Otherwise `decideRunCommit` decides the commit in one transaction: a row per realm in `automation_run_realm_commits` with `decided_at` and the `attempt` whose overlay holds the files, and the run's `commit_started_at`. A decided commit is never undone. Each realm writes its batch from the overlay, the other realms in the card's order and the automation's own realm once they have all landed, each tried a few times with an apply token (`mintRunCommitApplyToken`: admits only `/_run-commit`, only for a decided commit that hasn't landed, while the identity is a direct writer, and lasts ten minutes rather than to the run's time limit). A realm still not landed ends the run as `commit-pending` (a platform reason, which no failure streak counts); the run keeps its overlay (`discardOverlays` skips a run with `hasPendingDecidedCommit`), and every reconcile pass writes the realms left (`finishDecidedRunCommits`, through `pendingDecidedRunCommits`) until the last lands, when the run becomes complete. `applying_at` keeps two requests from writing one realm's batch at once. A realm whose identity is no longer a direct writer, or that refuses a file, holds its batch until a later pass gets through; a pass leaves a realm that failed to land alone for five minutes (`last_tried_at`), and picks commits by run so a run's realms are never split. A named realm never commits outside a decided commit (`claimRunOverlayCommit` answers `not-decided`, 409 `commit-not-decided`), and the automation's own realm's decided claim refuses while another of the run's realms hasn't landed (409 `earlier-commit-unfinished`), whoever asks. Before running its script, an attempt finishes its automation's other runs' decided commits; one still not landed ends the attempt's run as `earlier-commit-pending` (a platform reason), so no run works from realms missing an earlier run's writes. An attempt that takes over a run whose commit was decided finishes that commit rather than ending the run as `commit-interrupted`. Deleting a realm drops it, and the files runs staged for it, from every decided commit that hasn't written it (`forgetDeletedRealmCommits`), so the commit's other realms land. The apply token verifies as nothing on the realm server's own run-token routes (`verifyRunToken`). Each realm's commit is _Committing the overlay_ below, for that realm's rows.

**Who sees it.** `GET <realm>/_automations-reading` (`answerAutomationReaderList` in `automation-reader-list.ts`) lists, to the realm's direct writers, every switched-on automation in another realm whose snapshot names the realm: its card URL, the card's title as switch-on or the last resume recorded it (the row's `title`), its realm, whether the viewer can read that realm (`viewerCanRead`; only then does the row offer Open), state, pause reason and paused realms, payer (named under ADR 011: the payer directly writes this realm too) and last result. It reads nothing from the automation's card, which the viewer may not be able to read. Anyone else gets `{ data: [], meta: { directWriter: false } }` with 200, as `_automations` answers. The realm config's Automations section shows it under _Automations in other workspaces that read or write this workspace_.

Tracing a refused call to a named realm: the named realm's log has `run-token call <method> <url> refused: <user>, whom run <id> acts as, is not a direct writer of <realm>, which the automation reads` (or `writes`). Each listed automation's `access` says whether the snapshot lets its runs write the realm; the section shows it as _Reads_ or _Reads and writes_. To find what reads a realm:

```sql
SELECT automation_id, realm, payer, state, pause_reason
  FROM automations
 WHERE caps_snapshot->'readRealms' @> jsonb_build_array('<realm identifier>'::text);
```

### Key approvals: waiting for key approval

An automation's keys are approved when it is switched on, for the life of the automation, and again after it changes (ADR 039). The pieces: `packages/runtime-common/automation-key-approval.ts` (the version and how it matches), `packages/realm-server/lib/automation-key-approvals.ts` (the check, and following it), `lib/automation-key-approval-records.ts` (writing and ending records), and `followKeyApprovals` / `waitForKeyApproval` in `automations.ts`.

- **What a run needs.** A run of the automation's triggers needs, for each credential slot of each declared operation, the binding a call fills the slot from (the payer's own for `{{userKey}}`, the realm's share for `{{apiKey}}`, as the `key-bindings` skill describes) **and an automation approval**: a row in `automation_key_approvals` naming the automation (`automation_id`, cascading from `automations`) and the binding (`binding_id`, cascading from `key_bindings`), written by the key's owner. A binding approved for automations without naming this automation serves none of its runs.
- **What it is compared with.** Each attempt of a run records the version it read, from the card and the script it runs, with the run's identity as payer (`recordAutomationRunVersion`: `automation_runs.version_scope_key` and `version_caps`, plus `version_capability_key`, which a run is matched on only when its approval has no `scope_key` yet, during the rollout: `runApprovalOf`'s `matchesOn`), and the operations the card declared (`version_operations`), before it asks the realm to admit the run; an attempt that takes a run over clears them. The realm's admission (`_run-admission`) checks those recorded operations, and it and every `callApi` the run makes (`fillSlots`) compare the approval with that recorded version, never with the card as the realm reads it at that moment. So an edit landing between the attempt's read and the realm's check is judged against what the attempt read, and a binding revoked or an approval ended mid-run refuses the run's next call. A call refused for a key approval (`KEY_APPROVAL_REFUSAL_REASONS`) ends the run with that code, which counts toward no failure streak, or puts a run that has waited on a batch back to waiting when its pass has sent nothing out of the realm (see _A refusal mid-pass_ below), and a run of the automation's triggers that acts as its payer moves the automation to `waiting-for-key-approval`, as admission does (`CallApiRunMeter.stopOnKeyApproval`).
- **Preview and Run now.** They act as the person who started them (ADR 039 §1.7), so each slot is filled only from a key that person owns (a `{{userKey}}` binding, or a share whose key they own), a binding approved for interactive use, or an automation approval matching the version the run read with that person as payer. Any other binding (another owner's share approved for automations only) refuses them `interactive-use-not-approved`, at admission and at the call.
- **The version.** An approval records the automation as its owner approved it (`version` JSON): the payer, the declared operations, the SHA-256 of the script file, each trigger's label, timing (`triggerTiming`), run count and webhook, the params, and every cap. The _scope_ is the payer, the operations and the webhook paths; `scope_key` is its SHA-256 (`scopeKeyOf`), and `caps` holds every cap as a ceiling. `capability_key` (`capabilityKeyOf`) still hashes the script and the params too, so the approval records which script and params its owner saw. An approval matches when `scope_key` is the same and no cap is above its ceiling (`capsWithin`; a null ceiling bounds nothing, and a null cap fits only a null ceiling). So an operation, webhook or payer change asks again, and so does raising any cap (which also pauses with `caps-raised` until the payer resumes); lowering a cap, any schedule change (timing, label, run count), and a script or params edit keep the approval, and ask or notify nobody. When an approval is asked for again for another reason, its summary (`changeLines` in `runtime-common/automation-key-approval-changes.ts`) still lists a script or params change since the last approval. A version that changes back matches again. A row with no `scope_key` matches no version (`approvalMatches`, `runApprovedColumn`); the migration that added the column left it empty on approvals of automations that were waiting or paused then: its automation's next run is refused `key-approval-ended` and the automation waits for key approval, and its key's owner is asked once a realm server checks the automation.
- **Who can clear the state.** Each key owner whose approval is missing approves the automation in the secure window, with a confirmation naming the automation and the version it was shown (`automation: { id, version }` on `POST /_key-bindings`, where `version` is `confirmationOf`'s `<scopeKey>.<each cap in AUTOMATION_CAP_NAMES order, or none>`; refused 409 when the scope or any cap changed since, so no approval records a cap its owner wasn't shown, and accepted after a schedule change or a script or params edit). Who that is, per slot, is `canApprove` in the switch-on answer: `payer` (their own key, or a share whose key they own), `another-key-owner` (the owner of a share's key), or `nobody-yet` (an `{{apiKey}}` slot with no share in the realm: a direct writer shares a key first). For an `{{apiKey}}` slot, the missing entry's `shares` names the shares that can fill it (`MissingKeyApproval` in `automation-key-approval.ts`): the one its binding sends (marked `suspended` when the share is suspended, which its owner resumes or swaps before anyone can approve), or with none bound, each active share a call can send (`sendableKeySql`) whose key fits the slot where its request sends (`keyOfferedForSlot`, as the approval batch offers shares; `sharesFittingSlot`) that the `canApprove` person owns. The routes name a share's `owner` only as the key-share listings do (`namedToViewer` over the share's realm, ADR 011; null otherwise), in `serializeKeyApprovals`. A key owner approves every missing approval of theirs in one confirmation: the secure window's approve page opened on the automation (`#automation=<card>`) asks `POST /_key-bindings/batch` with `automation` (see _The switch-on screen_). Several automations of one realm are approved in one confirmation too: `GET /_key-bindings/waiting?realm=` lists the ones waiting on the caller, with `changes` (the summary's `lines`, its `digest`, and the short `code` derived from the digest), and the approve page opened with `#automations=<a>,<b>` asks the batch with `automations: [...]`. With `&automation=<card>` the route answers for that automation alone, whose code is the one the approve page opened on it shows. The confirmation names each automation's version and the `changes` digest it showed; the route answers 409 when the digest differs from the summary when it lands. The summary leaves out operations on card types the caller can't read (`keepReadableOperations` in `lib/key-binding-batch.ts`). The Automation card (naming itself as `automation`), the realm config's Automations section, the AI assistant (`list-waiting-automation-approvals`, then `open-secure-window` with `automations`) and `boxel automations changes|approve` all read the same route, so each quotes the code the page shows (ADR 039 §1.3). Once the confirmation commits, every automation of the realm waiting for key approval is checked again (`followAutomationKeyApprovals`); one whose approvals all match moves to the state its schedule gives from that moment (active or `done`), with its next run computed, and the `automation` event goes to direct writers. Slots that passed while it waited never run: each trigger's cursor moves up to that moment, while `scheduled_since` stays the payer's switch-on or last resume, so a revocation of the payer's sessions made while it waited still refuses its runs (`session-revoked`). Resuming a suspended share (`handleResumeKeyShare`) checks the realm's waiting automations again the same way.
- **Into the state.** Switch-on and resume check every declared operation with the caller as payer (`Realm.checkAutomationKeyApprovals`, through `CallApiSender.checkAutomationKeyApprovals`); a switch-on whose approvals the realm can't check (its script can't be read) is refused 422. One missing: the row starts `waiting-for-key-approval`, `next_run` null, nothing enqueued; a resume admits a payer who lacks a binding and resumes the automation waiting. An active, `done` or `waiting-for-credits` row moves to waiting when: the index hook sees an edit to the card or its script that stops an approval matching (`approvalsStillMatch`, compared in the worker with the script read through the pass's fetch, over only the approvals of bindings the card could use now: a share's, or the payer's own, for a declared operation; an approval a former payer gave, or one for an operation the card dropped, is ignored. A script the pass can't read changes nothing); the realm's full check after an index pass finds an approval missing (see _While waiting_), which is how an edit that adds an operation needing a key moves an automation that had no approval; a binding it uses is revoked or removed (`revokeBindingsIn`, which removes the approval; `waitForKeyApprovalOfBindingsIn` counts only an approval the automation can use, a share's binding or one its payer approved with their own key, so revoking a former payer's own binding moves nothing); or a run of its triggers is refused for a key approval (`KEY_APPROVAL_REFUSAL_REASONS`), at its admission or at one of its calls (`CallApiRunMeter.stopOnKeyApproval`, which stops the run first). A move by the index hook or by a run's refusal, at admission or at a call, cancels the row's pending runs (`error_reason` `waiting-for-key-approval`); a revocation or a binding move leaves them to admission, which refuses them `waiting-for-key-approval`. A binding that comes to send another share or key ends its approvals (`writeApproval`, `moveShareBindingsIn`), unless the same confirmation approves those automations again. Every path that ends approvals answers the automations they served (`affected`: `revokeBindingsIn`, `endAutomationKeyApprovalsIn`, `waitForKeyApprovalOfBindingsIn`, and the `revokeBinding`, `removeGrant`, `deleteUserKey`, `unshareKey`, `approveBindings` and `swapKeyIntoShare` results built on them), paused and already-waiting ones included, since their approvals changed either way. Once it commits, its handler sends each one's `automation` event to its realm's direct writers and checks it again (`followEndedKeyApprovals`; a re-approval or a swap reports them and checks the realm's waiting automations): one whose ended approval was for an operation its card no longer declares has nothing missing, and runs again. A pause takes precedence: a paused row keeps its pause.
- **While waiting.** The tick never claims it (no `next_run`), reconcile ends a lost scheduled run of it rather than enqueuing it again, admission refuses a trigger's run enqueued before the wait (`waiting-for-key-approval`), and the realm's `_run-admission` check refuses any run but a Preview or Run now (it reads the run's row, so a later pass of a run that waited on a batch is checked too) whose approvals don't match the version the run recorded (`key-approval-ended`). Preview and Run now still run, under the rule above. The worker's index hook doesn't move a waiting row back to active: the worker can't read a private realm's operation definitions. The realm does: once an incremental pass it started lands, it checks the approvals of each automation that isn't paused and whose card or script the pass touched (`automationTouchedBy`), in full (`Realm.followAutomationKeyApprovals`), so an edit that makes every approval match again (a revert) runs it again with nobody asked, and one that leaves an approval missing moves it to waiting. That check runs beside the write rather than in its way (a definition lookup can render a module), and `Realm.incrementalIndexing()` holds it until it settles. A pass whose writer asked for no realm events still moves the rows and reports nothing. A from-scratch pass, whoever started it (a boot, a reindex no realm awaits), can be the first to index an edit made while no realm server watched the files: once its hook has synced a realm that has an automation left to check (one that isn't paused or just removed, or one whose sync failed), the worker asks the realm, as the realm's own user through the pass's fetch, to check every automation in it that isn't paused the same way (`POST /_follow-automation-key-approvals`, `Realm.followAutomationKeyApprovalsAfterFromScratchPass`), and the realm reports what moved, as the hook in that pass does. The request mounts the realm on whichever realm server it reaches, so a realm no server had mounted (a source realm in a post-deployment or operator full reindex) is checked too; a refused or failed request is logged and leaves the job a success. An incremental pass no realm awaits (one the worker enqueues on its own: the prerender reconcile's retry of a transient failure, a commit's follow-up, a policy card's revisit) can be the first to index such an edit too, and a realm awaiting a pass can stop before it lands. So after every incremental pass whose hook synced an automation, the worker asks the same route with a body naming the automations it synced that aren't paused or just removed, or whose sync failed (`{ automationIds, reportChanges }`, `FollowAutomationKeyApprovalsRequest`); the realm starts checking those (`Realm.followAutomationKeyApprovalsAfterWorkerPass`, held so `incrementalIndexing()` waits for it) and answers 202 at once, so the pass's job, which holds the realm's index lane, doesn't wait on definition lookups. It reports what moved unless the writes behind the pass asked for no realm events. For a pass the realm also checks itself, the second check finds the row in step and moves nothing. An approval landing, a switch-on or a resume checks the same way.
- **An approval lasts.** Nothing asks again per run, and a pause and resume by the same payer need none. It ends when its owner revokes the binding, the binding is removed (key deleted, grant removed), the binding moves to another share or key, or the automation is removed or its card deleted. A suspended share or a binding that needs re-approval makes runs refuse at admission, which moves the automation to waiting.
- **Key approval notices.** While an automation waits, each person other than the payer whom it waits on has one notice about it in `automation_key_approval_notices` (one row per automation and recipient, cascading from `automations`; `lib/automation-key-approval-notices.ts`), as of the automation's last check in a realm server. The check answers whom it waits on in `awaiting` (`AwaitedKeyApproval`, kept on the realm server: `serializeKeyApprovals` leaves it out): for a bound slot whose binding isn't approved, needs re-approval, or whose automation approval is missing or stale, the binding's share owner (or the approver of a personal key's binding), asked to `approve`; a suspended share asks nobody, since no approval lifts a suspension; for an `{{apiKey}}` slot no binding fills, each owner of an active, sendable share in the realm (`another-key-owner`), or, with no such share (`nobody-yet`), each direct writer of the realm, asked to `share-a-key`. The payer is never a recipient. `Realm.followAutomationKeyApprovals` writes the notices in the transaction that follows the row (`followKeyApprovals`' `inTransaction` → `CallApiSender.writeKeyApprovalNoticesIn`), so concurrent follows leave the notices of the later check, and tells the recipients once it commits (`tellKeyApprovalNoticesChanged`). That covers switch-on, resume, an approval landing or ending, a key shared into the realm (`handleShareKey`) or a share resumed, and the full check after an index pass. A recipient no longer waited on loses theirs, an unchanged notice keeps its read mark and tells nobody, and one that asks about an operation it didn't before is unread again. A row that isn't waiting (active again, paused, gone) loses every notice; the pause route ends them at once (`followKeyApprovalNotices`), and the remove route reads the recipients first. Two moves write none: a run the worker refuses for a key approval (`waitForKeyApproval`, at admission or at a call), whose notices follow at the automation's next check, and a row an index pass removes, whose notices go with it (`ON DELETE CASCADE`) without telling anyone. Every recipient whose notice was recorded, changed or ended gets `key-notices-updated` (`setKeyApprovalNoticeSender`), so the app re-reads the API Keys badge, which sums `meta.unread` of `GET /_key-approval-notices` with the policy and limit listings. The listing shows only notices whose automation still waits and whose realm the recipient still directly writes, and names the card's indexed title. The secure origin's key page lists them (`key-approval-notices.gts`), marks the listed ones read (`POST /_key-approval-notices/read`, secure-origin session only; a notice keeps its id when it changes), and links each to `approve#automation=<card>` or, for `share-a-key`, `share-key#realm=<realm>`.

### The card's key approvals section

The Automation card's isolated view shows a direct writer each declared operation's key approvals, in a **Key approvals** `PanelSection` between _Status_ and _Runs_ (`KeyApprovalsSection` in the catalog's `automation/automation.gts`). It shows only for a switched-on automation whose status answer carries `keyApprovals` with at least one credential slot.

- **Reading it.** The isolated view asks `_automation-status` with `keyApprovals=true` (`AUTOMATION_STATUS_KEY_APPROVALS_PARAM`). Checking approvals looks up each declared operation's definition, so the fitted and embedded views, which the console lists, never ask. The realm answers through `Realm.checkAutomationKeyApprovals` with the row's payer as payer, and `keyApprovalStatus` (`packages/runtime-common/automation-key-approval-status.ts`) shapes the answer for the viewer. The answer is absent when the automation isn't switched on, or the realm can't check (the card doesn't read as an automation, or its script can't be read).
- **The shape.** `keyApprovals: { approved, operations: [{ operation, targetType, state, refusal?, slots }] }`. Each slot is every credential slot the operation sends a key in, not only the missing ones (`slots` beside `missing` on `OperationKeyApproval`, filled by `slotKeyApproval` in `lib/automation-key-approvals.ts`): `slot`, `kind` (`userKey` or `apiKey`), `state`, the share it sends (`share: { id, label }`, which every direct writer sees), the personal key's `name` (shown only to the key's owner), `viewerIsKeyOwner`, `keyOwner` (the key owner's Matrix id, else null: a share's owner only when a permission row of the automation's realm names both the viewer and the owner, as the realm's key-share listings name a share's owner; a personal key's owner, the payer, as the route names the payer, through `shownIdentity`), `approvedAt` (the approval row's `updated_at`), and either `fix` or `actor`.
- **The states.** `approved` (the binding is usable and its approval matches the version), `waiting` (no binding, or no matching approval for this automation), `no-share` (an `{{apiKey}}` slot with no active share in the realm that the approve page would offer for the slot: one whose key a call can send, `sendableKeySql`, and whose key fits the slot where the request sends, `keyOfferedForSlot`; `sharesFittingSlot` reads them, and the switch-on routes' `shareApprover` counts the same shares), `needs-reapproval` (the binding's request changed), `share-suspended`, and `key-rejected` (the grant or key is rejected and no probe is due; the approval stands, so `approved` on the whole can still be true). An unbound `{{apiKey}}` slot names the share owner as `keyOwner` when one person owns every active share in the realm.
- **Who fixes what.** A slot the viewer can fix carries `fix`, the secure window page the card opens with the host's `open-secure-window` tool: `approve` for the key's owner (`{ mode: 'approve', automation }`, the automation-scoped confirmation, or the viewer owning a share when no share is bound), `review-changes` and `replace-key` for the key's owner (on the operation's type: `module`, `name`, `realm`, `operation`), `swap-key` for a suspended share, and, for a viewer who isn't the key's owner, for a share whose key the service refused (`shareKeyRefusedSQL`, carried as `share.keyRefused`; a shared OAuth client that can't mint stays its owner's to fix) — the same page the run's `fix-share` notice opens — and `share-key` for no share, both open to any realm administrator, which every viewer of the route is. Any other slot carries `actor: 'key-owner'`, and the card names the person only when `keyOwner` is set.
- **Live.** The section reads the status, which every `automation` event naming the automation refreshes. Any route that changes whether a slot's key can be used reports the automations of the realms it touches, even when no automation's state moves (`reportKeyApprovalChanges` in `lib/automation-key-approvals.ts`, skipping one the follow or the ended approvals already reported): approving (`handleApproveKeyBindings`), sharing a key (`handleShareKey`), suspending and resuming a share (`handleSuspendKeyShare`, `handleResumeKeyShare`), replacing a key (`handleReplaceUserKey`) and reconnecting (`handleCompleteConnect`), the last two for every realm whose bindings use the key (`realmsBoundToKey`). A new route that changes whether a key can be used must report the same way. A run's `job` event re-reads the status without `keyApprovals=true` and keeps the approvals already shown, except when the run ends (`complete` or `error`), since a run's 401 can mark the key or grant rejected.

### When the row is recomputed: the card's index hook

`syncAutomationsAfterIndex` (`packages/runtime-common/automation-index-hook.ts`) runs in the worker's `from-scratch-index` and `incremental-index` tasks (`tasks/indexer.ts`) once the pass has committed, so it reads the committed index. A from-scratch pass syncs every automation in the realm; an incremental pass syncs those whose card file it visited or deleted. For each, `syncAutomationWithCard` in `automations.ts` reads the card's index row (`IndexQueryEngine.getInstanceSource`) and, in one transaction holding the automation's row:

| The card as indexed                                                                                                     | The row                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No live instance (deleted)                                                                                              | Removed, pending and running runs canceled with `error_reason` `card-deleted`                                                                                                                                                                         |
| Doesn't adopt from the catalog `Automation` type                                                                        | Removed, pending and running runs canceled with `not-an-automation`                                                                                                                                                                                   |
| Failed to index (or carries only an earlier visit, `failureWithheld`)                                                   | Unchanged: the next index that reads it recomputes                                                                                                                                                                                                    |
| Indexed, but doesn't read as a declaration (an invalid cron, a missing cap, a trigger just added and not filled in)     | Unchanged, since the card saves itself mid-edit; the tick pauses it if a run comes due meanwhile. A row paused with `invalid-declaration` has its `pause_problems` replaced by the card's current problems                                            |
| Reads again, and the row is paused with `invalid-declaration`                                                           | Resumed as `resumeAutomation` would, with the same payer and caps snapshot: the schedule restarts now, so no slot from the pause runs. Paused with `caps-raised`, `batched-ai-enabled` or `webhook-changed` instead when the fixed card asks for more |
| Row is paused                                                                                                           | Unchanged, whatever paused it: a resume restarts the schedule                                                                                                                                                                                         |
| Raises a cap or turns on `batchedAI` (`capsRaisedAbove`), or names a webhook the snapshot lacks (`webhooksChangedFrom`) | Paused with `caps-raised`, `batched-ai-enabled` or `webhook-changed`                                                                                                                                                                                  |
| Anything else                                                                                                           | `next_run` recomputed from the triggers and `trigger_runs` with `now`; _done_ when every trigger is spent, active again when a _done_ one has a trigger left                                                                                          |

Run counts are keyed by label, so editing the card keeps them. Each trigger's `timing` (kind, expression, time zone, `at`, `until`; not `count`) and `live` (on the card and unspent) are recorded at switch-on, resume and every sync. A trigger starts afresh, with `since` = now, when its timing changed, its label is new, or it wasn't live last time: re-added after being removed, or a spent trigger given a higher `count` or a later `until`. So a slot that passed before the edit, or while the trigger was gone or spent, never comes due as a make-up run; the count carries on.

`syncAutomationWithCard` takes a `readCard` callback and reads the card only once it holds the automation's row lock. Two incremental passes over one card can overlap (different writers' lanes); reading under the lock means the later sync never reads an older card than the earlier one, so the row ends on the newest card.

The hook only logs a failure; the index pass still succeeds, and the next pass over the card syncs again. Each automation syncs on its own, so one that fails (`failed to sync automation <id> with its card`) doesn't stop the rest of the realm's. A failure before any automation syncs logs `failed to sync automations with their cards in <realm>`. A row stuck on an old schedule after an edit is worth checking against that log line and the card's index row (`has_error`, `types`).

Every direct-writer check is `isDirectWriterLocked`, asked inside the change's transaction against the served URL `virtualNetwork.toURL(realm)` resolves the realm to, since permission rows are keyed by served URLs. A wildcard (`*`, `users`) row, a bot account and a policy grant never make a direct writer. A refusal returns `{ ok: false, reason }` (`not-a-direct-writer`, `missing`, `outside-realm`, `other-card`, `realm-archived`, `already-switched-on`, `not-paused`, `not-pausable`) rather than throwing.

The row's `realm` is what every later check asks about, so switch-on refuses a realm that doesn't contain the automation (`outside-realm`, decided by `RealmPaths.inRealm`), and switch-on and resume refuse a declaration read from another card (`other-card`). Each change locks the person's permission row before the automation's row, in that order everywhere, so two changes never wait on each other; code that touches both, such as a realm's archive or delete, takes them in the same order.

**Every pause and every remove cancels the automation's pending and running runs** in the same transaction (`cancelUnfinishedAutomationRuns`), whatever paused or removed it: a person, a raised cap, the payer losing access, archiving, or the index hook. A pending run never starts. A running run stops as a canceled one does (see _Canceling a run_): its overlay is discarded, the realm server refuses its next call, and its tab stops the script. A running run whose commit was claimed is left to finish, since its writes may already be landing. A run that a person's pause or remove canceled names them in `canceled_by`; one any other pause or remove canceled has no `canceled_by` and carries the reason in `error_reason`. Each canceled run's log ends with a `finish` line saying so, written once the transaction commits (a log line locks the run's row, which the transaction holds).

**A pause holds a run that waits on a batch instead of canceling it** (ADR 030 §1.5), whatever paused the automation. A `waiting` run stays waiting: the tick passes over it while the automation is paused or waiting for key approval. A run that has waited (its `overlay_base_attempt` is set) and is pending goes back to `waiting` (`holdWaitedAutomationRuns` in `automation-runs.ts`, called from `pause()` and from the key-approval wait with `pendingOnly`, and `cancelUnfinishedAutomationRuns`'s `keepWaited`): its admission, version and credit hold are cleared and its base kept. A pass of such a run that is running is left to finish, or to end on another batch, whatever the pause: its calls since its last batch are in no journal, so holding it would send them again when the run replays. The run's log gets a `trigger` line with `data.held: true`. A job of a waited run that starts while the automation is paused or waiting is held again at admission (`automation-paused` / `waiting-for-key-approval` with `hold`; the attempt calls `returnAutomationRunToWaiting` and answers `{ state: 'waiting', reason }`), and reconcile holds a lost one rather than ending it. **Resume** (`resumeAutomation`) makes the person who resumed the `acts_as` of each of the automation's waiting runs, so from then on each acts as, and is billed to, them; each batch stays billed to whom the run acted as when it was submitted. The resume route then calls `startResumedWaitingRuns`, which starts at once the next pass of each waiting run whose batch's deadline passed or that reached a final status; the rest start as the tick finds them due. **Remove** cancels a waiting run with the other runs; the settle job still bills its batches.

### Inspecting an automation

```sql
SELECT state, pause_reason, paused_by, payer, next_run, scheduled_since,
       trigger_runs, caps_snapshot, last_result, last_finished_at
  FROM automations
 WHERE automation_id = '<automation card id>';
```

- No row: it isn't switched on, or was removed: by a person, by deleting the realm, or by the index hook when the card was deleted or stopped adopting from `Automation` (a run canceled with `card-deleted` or `not-an-automation` says which). Nothing runs it.
- `paused` with `realm-archived`: the realm was archived. Restoring it doesn't resume the automation; a direct writer does.
- `paused` with `caps-raised` or `batched-ai-enabled`: compare `caps_snapshot` with the card's `caps` and `batchedAI`. A direct writer resumes it to agree to the new caps and pay for them.
- `paused` with `webhook-changed`: compare `caps_snapshot->'webhookPaths'` with the card's webhook triggers. A direct writer resumes it to agree to the new webhook, and resume refuses a webhook the realm can't use.
- `paused` with `webhook-owner-lost-access`: a delivery came to a webhook whose owner no longer writes the realm. Point the trigger at one of the realm's webhooks (`_automation-webhooks` lists them), or give the owner write back, then resume.
- `paused` with `payer-lost-access`: the payer's own permission row no longer grants write. Another direct writer resumes it and becomes the payer.
- `paused` with `invalid-declaration`: a run came due while the card didn't read as a declaration. `pause_problems` (or the status route's `pauseProblems`, which the card's Status section lists by trigger or section) names each problem, and follows the card as it is re-indexed. Fixing the card resumes the automation on the next index pass; no one needs to resume it.
- `paused` with `repeated-failures`: the automation's own runs kept failing. `readAutomationFailures` (or the status route's `failuresInARow` and `lastFailure`) names the latest failed run, its `error_reason` and its `error_message`; the query under _Pausing after repeated failures_ lists the whole streak. Fix what the runs fail on (the script, a key, the card), check it with a Preview, then resume, which clears the streak.
- `paused` with `too-many-files`: the automation's runs keep creating files nobody deletes. The query under _Pausing for too many files_ counts them by folder. Delete files it no longer needs, change the script to update files or write to fewer of them, then resume.
- `active` with a null `next_run`: only webhook triggers, or none left that the schedule can place.
- `waiting-for-key-approval`: a key approval one of its operations needs is missing or no longer matches. `GET /_automation-switch-on` answers `keyApprovals` (each operation's state and who can approve what is missing); `SELECT binding_id, approved_by, scope_key, caps, version FROM automation_key_approvals WHERE automation_id = '<id>'` shows what was approved, to compare with the card now; a null `scope_key` matches nothing, so its key's owner approves again. `SELECT recipient, operations, read_at FROM automation_key_approval_notices WHERE automation_id = '<id>'` shows who was asked, and about what.
- `waiting-for-credits`: the payer's last run was refused with `insufficient-credits`. Its due runs still start and are refused until the payer's balance, less what their runs in flight, unsettled batches and uncharged file traffic hold, reaches the run's minimum balance (the `pricing` skill, _The minimum balance and the credit caps_). The first run admitted makes it `active`.
- A run canceled with no `canceled_by`: an automatic pause, or the index hook's remove, canceled it; its `error_reason` names which.

### Pausing after repeated failures

An automation whose own runs keep failing pauses itself with `repeated-failures`, so a broken script, key or card stops spending the payer's credits every slot, and the payer learns why from the last error.

- **The streak is read from the runs, never stored.** `readAutomationFailures(querier, automationId)` counts the automation's runs that ended as `error` after its latest `complete` one, ordered by `finished_at`, and returns that count (`inARow`) and the latest of them (`last`: run id, `error_reason`, `error_message`, `finished_at`). So a complete run resets it, and a run recorded as an error whose commit lands after all (`recordAutomationRunCommitted` makes it complete) ends it too.
- **Only the automation's own runs count:** runs its triggers started. A Preview (`dry_run`) and a Run now (trigger `manual`) are a person's runs, acting as and charged to them whether or not the automation is on, so they neither extend nor break the streak. Nor does a canceled run, or a failed run whose reason is in either of two lists:
  - `SPENDING_REFUSAL_REASONS` (`insufficient-credits`, `daily-credit-cap-reached`, `monthly-credit-cap-reached`, `pricing-unavailable`): admission refused the run for the payer's spending, and the automation waits for credits instead and runs again once the payer can pay.
  - `PLATFORM_FAILURE_REASONS` (`account-unverifiable`, `run-admission-failed`, `run-failed`, `commit-failed`, `commit-interrupted`, `job-lost`, `dry-run-mismatch`, `script-end-unconfirmed`): the platform failed the run, not the automation. A Matrix, prerender, realm or worker outage fails every automation's runs this way, and counting them would pause every automation that runs during it. A realm call that fails on its own terms ends its run as `call-failed`, which counts; the tab answers `run-failed` instead when the platform failed any request the run made (_The tab_ says how the tab tells).
- **Resuming clears it.** Only runs created at or after the row's `failures_since` count, and switch-on and resume set it.
- **`pauseAfterRepeatedFailures(dbAdapter, automationId, { failuresBeforePause }, reporters)`** locks the row, reads the streak and pauses once it reaches `failuresBeforePause` (default `AUTOMATION_FAILURES_BEFORE_PAUSE`, 5), cancelling the pending run as every pause does. Like the other pauses it runs in `withChanges`, so `reporters` hear about the paused automation and each canceled run once the pause commits. Only an active automation, or one waiting for credits, pauses: one already paused keeps its reason, and one _done_ has no runs left to stop. It returns `{ automation, paused }`, where `paused` says whether this call paused it. Since the streak is read from the runs, calling it again, or for a run that didn't fail, changes nothing.
- **Who asks.** The worker's `runAutomationAttempt` asks after every attempt whose run has ended as an error, however it ended: the attempt's own finish, or the realm server ending the run at a cap or a refused credential. The threshold comes from `AutomationAttemptContext.failuresBeforePause`. Reconcile asks too, after each lost run it ends as an error and once it has let go of the automation's row (the pause takes the row itself). Its `job-lost` never counts, so the ask only pauses an automation whose streak an earlier run's attempt reached without getting to ask. Anything else that ends an automation's run with a reason that counts calls it too; a call that is missed is made up by the next failed run's.
- **The run that tripped the pause keeps its own error.** It had ended before the pause, so the pause cancels only the runs after it.

The streak, by hand:

```sql
SELECT id, state, error_reason, error_message, finished_at
  FROM automation_runs
 WHERE automation_id = '<automation card id>'
   AND finished_at IS NOT NULL AND NOT dry_run AND trigger <> 'manual'
   AND created_at >= (SELECT failures_since FROM automations
                       WHERE automation_id = '<automation card id>')
 ORDER BY finished_at DESC
 LIMIT 10;
```

Reading down, the streak is the `error` rows above the first `complete` one, skipping `canceled` rows and errors whose reason is in `SPENDING_REFUSAL_REASONS` or `PLATFORM_FAILURE_REASONS`. The worker logs `automation <id> paused after repeated failed runs; the last was run <run id> (<reason>)` once, from the attempt whose run tripped the pause.

### Pausing for too many files

Every listing, index pass and copy of a realm costs an operation per file, on a filesystem every realm shares, and credits don't bound it, since a small file costs almost nothing to store. So an automation whose runs keep creating files pauses itself with `too-many-files`.

- **What counts:** the automation's `automation_files` rows, which are the files its runs created that still exist, in every realm it writes. Files it only changes, and files people made, don't count. A folder counts the files directly in it.
- **The limits** are `AUTOMATION_FOLDER_FILE_LIMIT` and `AUTOMATION_FILE_LIMIT` in `automation-files.ts`, the same for every automation. A run's `writes` cap is at most the folder limit (`MAX_RUN_WRITES`), since the limits are checked only once a run has ended.
- **Who asks:** the worker's `runAutomationAttempt`, after every attempt whose run has ended, whether it completed or failed, a Preview or Run now included. A failed run counts because a commit that fails partway keeps the files it wrote. The run's files are already committed, so an automation can end past a limit by what one run writes (its `writes` cap).
- **Resuming** doesn't check the files. An automation resumed while still past a limit runs once, and that run pauses it again.

Its files by folder:

```sql
SELECT realm_url, regexp_replace(file_path, '[^/]*$', '') AS folder, count(*)
  FROM automation_files
 WHERE automation_id = '<automation card id>'
 GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 10;
```

### The tick: enqueueing due runs

`tickAutomations` (`packages/runtime-common/automation-tick.ts`, imported as `@cardstack/runtime-common/automation-tick`) starts the runs of every trigger that has come due. A system cron (`lib/automation-tick-config.ts`, every minute, `AUTOMATION_TICK_CRON_SCHEDULE` overrides it) enqueues an `automation-tick` job from every worker manager, at the automation tier in the `automation-tick` concurrency group. A tick that arrives while another is still waiting joins it; one that arrives while another runs queues behind it. The job (`tasks/automation-tick.ts`) reads each card's declaration with `readRunDeclaration`, as a run does.

For each row due at `now` (`state` `active` or `waiting-for-credits`, `next_run` at or before now; the `automations_due_idx` rows), one transaction:

1. Claims the row with `FOR UPDATE SKIP LOCKED`. A row another tick holds, or one no longer due, is skipped.
2. Reads the card. A card that doesn't read as a declaration enqueues nothing (`unreadable`). Once the claim ends, `pauseForInvalidDeclaration` locks the row, reads the card again, and pauses the automation with `invalid-declaration` when the card indexed and still doesn't read (the outcome's `paused`), so a due automation says why rather than skipping its runs in silence. The index hook lifts that pause once the card reads. A card with nothing indexed to read, or one that no longer adopts from `Automation` (the index hook removes it), leaves the row due and unchanged. A card that asks for more than the snapshot (a raised cap, `batchedAI`, a new webhook or a wider realm: `agreementExceededBy`) enqueues nothing (`agreement-exceeded`). Once the claim ends, `pauseForExceededAgreement` locks the row, reads the card again, and pauses the automation with the reason the index hook gives (the outcome's `paused`), so the pause holds where the hook's sync of the edit failed.
3. Follows an edit the index hook hasn't applied yet the way the hook does (`withEditCursors`), then computes the schedule with `now`.
4. For each trigger due at the next run: if a **scheduled** run of the automation (one a cron or one-time trigger on the card started) is pending from an **earlier instant**, the slot **joins** it (_skipped_): no run, no job, the trigger's `runs` stays, its `lastSlot` moves to the slot, and the pending run's log gets a `trigger` line naming the slot. Otherwise it makes the run row (`trigger` = label, `slot` = the instant as ISO text, `acts_as` = the payer) and enqueues its job with `enqueueAutomationRunJob` (the card's `seconds` cap sets the timeout), then counts the run and moves `lastSlot`. A run at the same instant is another trigger's and is never joined, nor is a Preview or Run now (a Preview never commits, and a Run now acts as whoever clicked), nor a run already running: the new run waits behind it in the automation's concurrency group.
5. Repeats for any other trigger due by now (each cron trigger owes at most one make-up run), then writes `trigger_runs` (each entry's `timing` and `live` recorded as the index hook records them), `next_run`, `done` when every trigger is spent, and `last_enqueued_at` when a run started.

Two triggers due at the same instant start two runs, keyed apart by their labels, which the concurrency group runs one after the other.

The run row and the job are written before the row is advanced, while the claim is held: the queue publishes in a transaction of its own, and a worker taking the job must find the run row. Both are keyed by the automation, trigger and slot, so a tick that dies before the advance leaves the slot due, and the next tick finds the same run (`createAutomationRun` returns it) and joins the same job (the `dedupeKey` and identical args), or, once that job has run, enqueues one that finds the run over and leaves it. Before scheduling, the tick **adopts** every pending run that a trigger on the card started for a slot past that trigger's `lastSlot`: only a tick that stopped before advancing the row leaves one. Each is counted as started, its trigger's `lastSlot` moves to its slot, and its job is enqueued again (the queue joins the job still there), so a stopped tick's runs are each counted once, however many triggers it had handled.

**What the tick enqueued.** The worker logs one `automation-tick` line per trigger it handled and a summary per tick that had anything due:

```
automation-tick: automation <id> trigger <label> started run <run id> (job <job id>) for <slot>
automation-tick: automation <id> trigger <label> skipped <slot>: it joined pending run <run id>
automation-tick: <n> due, <n> started, <n> skipped, <n> unreadable, <n> asking for more than agreed, <n> failed
```

In Postgres, a run's log starts with a `trigger` line saying which trigger and slot started it, and a run that slots joined carries one `trigger` line per joined slot (`data.skipped` is true):

```sql
SELECT r.id, r.trigger, r.slot, r.state, r.created_at, l.message
  FROM automation_runs r
  LEFT JOIN automation_run_log l ON l.run_id = r.id AND l.kind = 'trigger'
 WHERE r.automation_id = '<automation card id>'
 ORDER BY r.created_at DESC, l.seq;
```

The ticks themselves are `automation-tick` rows in `jobs`; their `result` counts what each did.

**Waiting runs.** The job first reads from OpenRouter the status of every open batch a run waits on (`checkWaitingAIBatches` in `lib/ai-batch-settle.ts`, through the worker's `AIBatchSettlement.checkWaiting`): each waiting run's latest batch whose recorded status isn't final and whose deadline hasn't passed, at most 100 a tick, the ones it tried longest ago first (`ai_batches.waiting_checked_at`, set on every attempt whatever comes of it, so a batch that can't be read takes its turn behind the rest). Each read gives up after 10 seconds, five run at once, and none starts once 20 seconds have passed, so an OpenRouter that is slow or down costs the tick seconds and never keeps it from starting the runs past their deadline; the batches left over are the next tick's. It records each status (`recordAIBatchState`) and bills nothing. This is the backstop for OpenRouter's completion webhook (_Batched AI: one run that replays_, _The completion webhook_): while OpenRouter answers, a lost webhook delays a run's next pass by about a minute, and never past its batch's deadline. The job's `result` counts `batchesEnded`, `batchesOpen` and `batchesUnread`, and the worker logs `read the status of waiting runs' open batches: <n> ended, <n> still open, <n> not read` when any ended or couldn't be read. The same job then starts the next pass of each run that waits on a batch (`startDueWaitingRuns` in `packages/runtime-common/ai-batch-waits.ts`, ADR 030 §1.2): every `automation_runs` row in state `waiting` (read through `automation_runs_waiting_idx`) whose latest `ai_batches` row has passed its `deadline` or reached a final `state` (as the settle job last read it), and whose `retry_at`, set when a pass couldn't read a completed batch, is null or past, of an automation that is neither `paused` nor `waiting-for-key-approval`. For each, holding the automation's row `FOR UPDATE` and checking it again under the hold, it sets the run back to `pending` and enqueues the run's own job: the run's dedupe key (`automation:<id>:<trigger>:<slot>`), the input the first pass's job carried (kept in `automation_run_journals.job_input`, so a webhook run's later pass gets its payload), and a timeout from the caps snapshot's `seconds`. The run's log gets a `trigger` line naming the batch and why the run goes on, and the worker logs:

```
automation-tick: run <run id> of automation <id> goes on after batch <batch id> (job <job id>)
```

A pause that lands while the tick is starting a pass leaves the run waiting (the outcome is `held`, logged `keeps waiting`). The job's `result` counts `passesStarted` and `passesFailed`. The tick then drops the kept requests of every batch whose run has ended (`dropFinishedAIBatchRequests`).

```sql
-- runs waiting on a batch, and the batch each waits on
SELECT r.id, r.automation_id, b.batch_id, b.state, b.deadline, b.retry_at
  FROM automation_runs r
  JOIN LATERAL (SELECT * FROM ai_batches WHERE run_id = r.id ORDER BY submitted_at DESC LIMIT 1) b ON true
 WHERE r.state = 'waiting' ORDER BY b.deadline;
```

**Why a due run didn't start.** Check in this order:

- The row: `state` must be `active` or `waiting-for-credits` and `next_run` at or before now (see _Inspecting an automation_). A paused or _done_ row is never due, and an `active` row with a null `next_run` has nothing to schedule.
- `next_run` long past and not moving: the tick isn't claiming it. Look for `automation-tick` lines naming the automation: `can't be read` (the card fails to read as a declaration: the index row's `has_error`, an invalid trigger or cap), `asks for more than its caps snapshot` (the tick pauses it: a line ending `and it is paused with <reason>` says so, and one without that ending means the card read again under the lock was back within the snapshot), or `failed`. No lines at all: check that `automation-tick` jobs are being enqueued and completed (the cron logs `automation-tick cron scheduled for …` at startup, and `automation-tick cron failed to enqueue job` on an error) and that some worker claims the automation tier.
- A slot reported _skipped_: the automation had a run still pending (waiting for its turn in the concurrency group, or for a worker). That pending run covers the slot. Several skipped slots in a row mean runs take longer than the trigger's interval, or the automation tier is backed up (see _The queue tier and worker lane_).
- A run made but never started: its job is waiting. `SELECT id, status, priority, concurrency_group FROM jobs WHERE job_type = 'run-command' AND args->>'dedupeKey' LIKE 'automation:<automation card id>:%'`.
- A trigger with `runs` at its `count`, or whose next slot is past `until`, is spent and doesn't run again.
- A run that ended as an error with `insufficient-credits`, `daily-credit-cap-reached`, `monthly-credit-cap-reached` or `pricing-unavailable` was refused by the spending check (_Admission_). It used nothing and costs nothing. One exception: an `insufficient-credits` run whose log shows an AI request or batch refused for the balance ended partway through, past its AI estimate (the `pricing` skill), and is charged for what it used until then.

### Reconcile: making up a missed run

`reconcileAutomations` (`packages/runtime-common/automation-reconcile.ts`, imported as `@cardstack/runtime-common/automation-reconcile`) makes up runs an outage cost (ADR 028 §1.5). Every worker manager enqueues an `automation-reconcile` job when it starts and on a cron every five minutes (`lib/automation-reconcile-config.ts`; `AUTOMATION_RECONCILE_CRON_SCHEDULE` overrides it), at the automation tier in the `automation-reconcile` concurrency group. A pass that arrives while another waits joins it. Each pass handles two kinds of missed work, at most one run per trigger:

1. **A run whose job is gone**: `pending` or `running`, made at least `AUTOMATION_RECONCILE_GRACE_SECONDS` (2 minutes) ago, with no `unfulfilled` `run-command` job carrying its `dedupeKey`. The queue gave up on its job after the last reservation, or the job finished without ending the run, or it was never published. Reconcile holds the automation's row, as the tick does while it writes runs.
   - A **pending** run never started, so reconcile **enqueues the same run's job again** and sets `reconciled_at`. The run keeps its slot, which is the missed instant, so its trigger's count and cursor don't change, and a slot that joined the pending run is covered when it runs. The card's `seconds` cap sets the job's timeout; a card that can't be read gets `MAX_RUN_SECONDS`, and the run's admission then ends it with the reason the card doesn't read. A Run now or Preview is enqueued again whether or not the automation is switched on.
   - Reconcile **ends** the run with `abandonAutomationRun` (`error_reason` `job-lost`, or `complete` if its commit landed) and charges it when the run is **running** (a retry gets only what is left of the run's time limit, counted from its first start, which a job the queue gave up on has long since used; the trigger's next run catches up), when `reconciled_at` is already set (its extra job was lost too), when a scheduled run's automation is paused or no longer switched on, when the run's slot is a webhook delivery's (`delivery:…`; its payload lived only in the lost job, see _Webhook deliveries: a delivery starts a run_), whatever the card says, or when no cron or one-time trigger on the card has the run's label.

2. **A due time that passed with nothing enqueued**: a row whose `next_run` is the grace or more behind `now`, which the minute tick missed (the tick was down, or the worker manager just started). Reconcile runs the tick's own procedure on those rows (`tickAutomations` with `overdueBy`), so every slot that passed collapses into one make-up run at the latest of them, counted once against `count`. The tick and reconcile both claim with `FOR UPDATE SKIP LOCKED` and key each run by automation, trigger and slot, so they can't both start it.

Lost runs go first, so a due slot finds a pending run that will run (and joins it) or none (and starts its own). Other missed work registers a step with `registerAutomationReconcileStep(name, step)`, which returns a function that removes it; each pass runs every registered step after its own and logs how many runs each made up. A pass calls its `onProgress` after each run, automation and step, and the job heartbeats there (`heartbeatJob`), so a pass after a long outage isn't timed out while it still makes progress.

**What reconcile did.** The worker logs one `automation-reconcile` line per run or automation it handled, and a summary per pass that found anything:

```
automation-reconcile: run <run id> of automation <id> (trigger <label>, slot <slot>) had no live job; enqueued it again as job <job id>
automation-reconcile: run <run id> of automation <id> (trigger <label>, slot <slot>) had no live job and ended error: <why>
automation-reconcile: automation <id> trigger <label> was overdue; made up run <run id> (job <job id>) for <slot>
automation-reconcile: <n> requeued, <n> ended, <n> overdue, <n> made up, <n> skipped, <n> failed
```

A run reconcile enqueued again has a `trigger` line in its log, `Reconcile enqueued this run again: it was still pending and its job was gone` (`data.reconciled` true); one it ended has a `finish` line with `job-lost`. The passes themselves are `automation-reconcile` rows in `jobs`, whose `result` counts what each did.

```sql
-- Runs reconcile has enqueued again, and how they ended.
SELECT id, trigger, slot, state, error_reason, reconciled_at, finished_at
  FROM automation_runs
 WHERE reconciled_at IS NOT NULL
 ORDER BY reconciled_at DESC LIMIT 20;
```

Make-ups that keep happening point at the queue rather than at reconcile: `requeued` lines for one automation mean its jobs keep dying (look up the rejected `run-command` job's `result` for the queue's reason, often a worker killed for memory); `overdue` lines mean the tick isn't running or isn't claiming (see _Why a due run didn't start_).

## The run row

Every run has one row in `automation_runs`, and that row is the source of
truth for where the run is. Its contract with the code around it: the worker
must start each attempt through the row and do what the start says, the realm
server must check every run-token call against the row (ADR 026 §1.3), and a
cancel works by changing it. The functions that change it are in
`packages/runtime-common/automation-runs.ts`, exported from
`@cardstack/runtime-common`.

### What a row holds

| Column                                                                         | Holds                                                                                                                                                                                              |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `automation_id`, `realm`                                                       | The automation card and its realm, as canonical identifiers (ADR 002), never served URLs                                                                                                           |
| `trigger`, `slot`                                                              | The trigger's label and the slot it fired for: the scheduled instant, a webhook delivery's id, or a click's id                                                                                     |
| `acts_as`                                                                      | The Matrix user id of the person the run acts as (ADR 026 §1.1)                                                                                                                                    |
| `dry_run`                                                                      | A Preview: the run stops before its commit, and a complete one keeps a copy of its staged files (_Preview and Run now_)                                                                            |
| `attempt`                                                                      | The queue attempt that owns the run: the job's reservation id, which grows with each reservation                                                                                                   |
| `script_id`, `script_hash`                                                     | The script file the run read, as an identifier, and the hash of the text it ran                                                                                                                    |
| `state`                                                                        | `pending`, `running`, `complete`, `error` or `canceled`                                                                                                                                            |
| `error_reason`, `error_message`                                                | For an error: a code (such as `script-error`, `timed-out`, `commit-interrupted`) and its detail. A run canceled by a pause no person asked for carries that pause's reason (such as `caps-raised`) |
| `credential_reason`, `credential_share_id`, `credential_key_id`                | For a run that ended `credential-rejected`: `rejected` or `needs-admin`, and the share or personal key the refused slot is filled from (the `oauth-connections` skill's _Unattended runs_)         |
| `canceled_by`                                                                  | Who canceled the run, when a person did; null when an automatic pause canceled it                                                                                                                  |
| `call_api_calls`, `call_api_response_bytes`, `resolve_calls`, `writes`         | The metered counts, which the realm server must add to where it does the work, never taking them from the tab                                                                                      |
| `ai_credits_spent`, `ai_credits_reserved`, `ai_reservations`                   | Credits the run's finished AI requests cost, and the worst case of those in flight (see _The AI spending cap_)                                                                                     |
| `created_at`, `started_at`, `commit_started_at`, `committed_at`, `finished_at` | When the run was enqueued, first started (a retry keeps it), claimed its commit, had its commit land, and ended                                                                                    |
| `script_ended_at`                                                              | When its script ended and its commit began: set before any realm is asked to commit, cleared when an attempt runs the script again (_Run milestones and tasks_)                                    |
| `reconciled_at`                                                                | When reconcile enqueued a pending run's job again because its job was gone. Reconcile does that once; null for a run it never touched                                                              |

A run is unique by `(automation_id, trigger, slot)`, the same three its
`dedupeKey` names, so `createAutomationRun` called twice for one firing
returns the same row. The table is server-only and is excluded from the
SQLite schema dump (`packages/postgres/scripts/schema-dump.sh`).

### States

```
pending ──start──▶ running ──finish──▶ complete | error
   │                  │  └──abandon──▶ complete | error
   └─────cancel───────┴──▶ canceled   (only before the commit is claimed)
```

Each function is one conditional `UPDATE … WHERE … RETURNING`, so the check
and the change happen together and two racing processes can't both win. A
function that is refused returns `undefined` (or, for a start, a `kind` that
says why) rather than throwing.

- **`startAutomationRunAttempt(db, id, attempt)`** makes `attempt` the owner
  of a pending or running run and moves it to `running`. Taking a running run
  is how a retry takes over from an attempt that died or timed out. Only an
  attempt at least as new as the owner can take it, so the old attempt is
  refused at every later step, its own late start included. It returns what to
  do next:
  - `run`: run the script.
  - `committed`: an earlier attempt's commit landed. Finish the run as
    complete without running the script.
  - `commit-interrupted`: an earlier attempt claimed the commit but never
    recorded that it landed, so nobody knows whether the batch landed. Finish
    as an error with reason `commit-interrupted`, without running the script,
    because running it again could commit twice. The next scheduled run
    compares with the realm and catches up (ADR 027 §1.1). If the batch lands
    after all, recording it makes the run complete.
  - `superseded`: a newer attempt owns the run. Stop without touching it.
  - `over`: the run already finished or was canceled.
  - `missing`: no such run.
- **`recordAutomationRunScript`** records the script file and its hash. Owner
  only.
- **`claimAutomationRunCommit`** claims the run's one commit. It succeeds only
  while the run is running, owned by this attempt, and never claimed before.
  **Send the batch only after the claim returns the run**: claiming first is
  what makes a commit happen at most once (ADR 027 §1.4).
- **`recordAutomationRunCommitted`** records that the batch landed. It doesn't
  check the owner, because the batch landed whichever attempt sent it. A batch
  can land after its run finished as an error (a retry found the commit
  interrupted, or the reconcile pass abandoned the run). Recording it then
  moves the run to `complete` and clears the error, so a run whose commit
  landed never reads as an error.
- **`finishAutomationRun`** ends a running run as `complete` or `error`, owner
  only. A run that claimed its commit can't finish as complete until the
  commit is recorded as landed, and a run whose commit landed can't finish as
  an error. A Preview never claims a commit and finishes complete, and its
  finish keeps a copy of the files its attempt staged
  (`automation_preview_files`) before it discards the overlay.
- **`abandonAutomationRun(db, id, reason)`** closes a pending or running run
  whose job is gone, whoever owned it: the queue gives up on a job after its
  last reservation, and no attempt is left to finish the run. Reconcile calls
  it with `job-lost` for a run it already enqueued once more (see
  _Reconcile: making up a missed run_). A run whose commit landed finishes
  complete; any other finishes as an error with `reason`. No attempt is left
  to charge it, so the caller does (`chargeAutomationRun`).
- **`cancelUnfinishedAutomationRuns(querier, automationId, by)`** cancels
  every pending run of an automation, and its running one unless its commit
  was claimed, inside the caller's transaction, as pausing and removing it do.
  It discards the overlays of the runs it cancels and returns them; the caller
  writes each one's `finish` line with `logAutomationRunEnded` once its
  transaction commits.
- **`cancelAutomationRun`** cancels a pending or running run, records who
  canceled it, discards its overlay and logs its `finish` line.
  `cancelAutomationRunIn` does the same inside the caller's transaction,
  without the line. It is refused once the commit is claimed, since the
  writes may already be landing. A canceled run can't be started, claim a
  commit or finish. A person's cancel goes through `cancelAutomationRunFor`
  (_Canceling a run_), which checks they may.
- **`addAutomationRunCounts`** adds to the metered counts in any state, since
  the work they count was done either way. A negative or fractional amount
  throws.

### An attempt, start to finish

```ts
let start = await startAutomationRunAttempt(db, runId, attempt);
switch (start.kind) {
  case 'committed':
    await finishAutomationRun(db, runId, attempt, { state: 'complete' });
    return;
  case 'commit-interrupted':
    await finishAutomationRun(db, runId, attempt, {
      state: 'error',
      reason: 'commit-interrupted',
    });
    return;
  case 'superseded':
  case 'over':
  case 'missing':
    return;
}
// run the script, staging its writes …
if (await claimAutomationRunCommit(db, runId, attempt)) {
  // send the batch …
  await recordAutomationRunCommitted(db, runId);
  await finishAutomationRun(db, runId, attempt, { state: 'complete' });
}
```

A claim that returns `undefined` means a retry took the run over or someone
canceled it. Discard the staged writes and stop.

### Canceling a run

`cancelAutomationRunFor(dbAdapter, { runId, user }, options)` in
`automations.ts` (imported as `@cardstack/runtime-common/automations`, with
the `AutomationActorOptions` the lifecycle functions take) cancels a pending
or running run for a direct writer of the run's realm. It locks the person's
permission row before the run's row, the order every change here takes them
in, and returns `{ ok: true, run }` or a refusal: `missing`,
`not-a-direct-writer`, or `not-cancelable` with the run as it stands (it
already ended, or its commit was claimed). The automation's own row doesn't
change: it stays active, and its next run comes due as scheduled.
`POST /_automation-run-cancel` serves it (_The routes_, below).

What a cancel leaves behind:

- **The run row**: `state` `canceled`, `canceled_by` the person,
  `finished_at` set, `commit_started_at` null. The metered counts and AI
  credits it spent stay, since the work they count was done.
- **The overlay**: discarded in the cancel's transaction, so a cancel before
  the commit writes nothing to the realm. A write staged while the cancel
  waited on the run's row lock is discarded too; one after finds the run
  not running and is refused (401).
- **The log**: a `finish` line, `The run was canceled by <user>`, after
  whatever the script and the platform logged before it. The tab's later
  lines are refused, since `/_run-log` admits only a running run.
- **The run's calls**: `Realm.handleAutomation` refuses the next one with
  401 `The automation run is not running`. A commit sent after the cancel is
  refused the same way, and the worker's finish is refused, so the attempt
  leaves the run as the cancel left it (`could not finish the run`).
- **The tab**: the `run-automation` tool runs a `RunStateWatch`
  (`host/app/lib/realm-runner/run-state-watch.ts`) beside the script. Every
  `RUN_STATE_POLL_MS` (2 s) it asks the realm's `GET /_run-state`
  (`RUN_STATE_PATH` in `automation-run-command.ts`) with the run's token,
  which `handleAutomation` admits only while the run is running under the
  token's attempt; the route answers 200 with the run's id, and 403
  `not-a-run` to anything but the run's own token in its own realm. On a
  401 the watch aborts the signal `runAutomationScript` runs under, which
  terminates the QuickJS web worker at once, so a script spinning in a loop
  with no calls of its own stops too. The tool answers `error` with reason
  `stopped`. A 401 saying `Token expired` is not a stop: the token expires
  at the run's time limit, which the runner enforces and reports as
  `timed-out`. A failed or slow ask is not a stop either; the time limit
  still bounds the script.

A pause or remove stops a running run the same way (_States and who changes
them_, above), with `canceled_by` the person who paused or removed it, or
none and the reason in `error_reason`.

### Diagnosing a run

```sql
SELECT state, attempt, error_reason, error_message, canceled_by,
       started_at, commit_started_at, committed_at, finished_at
  FROM automation_runs
 WHERE automation_id = '<automation card id>'
 ORDER BY created_at DESC LIMIT 10;
```

- `running` with no live job: the attempt died. If the job has a reservation
  left, its next attempt takes the run over. If not, reconcile ends the run
  with `job-lost` within a few minutes. A `pending` run with no live job is
  enqueued again once instead (`reconciled_at` set means it already had its
  extra job). `started_at` is the first attempt's start, so an old one alone
  says only that the run was retried.
- `commit_started_at` set and `committed_at` null on a finished run: the
  claiming attempt stopped between the claim and the landing. Check the
  realm's files for the batch's writes to see whether it landed.
- `complete` with `committed_at` later than `finished_at`: the batch landed
  after a retry or the reconcile pass had closed the run as an error, and
  recording the landing made it complete.

The row holds run state, and the counts its log's cap is checked against
(`log_lines`, `log_chars`, `log_dropped`). The log itself is in
`automation_run_log` (_The run log_).

### The run token

Every call a run makes carries the run's token (ADR 026 §1.2), minted per
attempt by `mintRunToken` (`packages/realm-server/lib/run-token.ts`) once the
attempt has started the run. It names the run (`run.id`) and the attempt
(`run.attempt`), acts as the run's `acts_as` (`user`), and expires at the run's
time limit. It carries the automation's `writes` cap (`run.writesCap`),
which bounds the files the run stages. It admits read and write in the
automation's realm (`realm`),
read in `run.readRealms`, the base and catalog realms, read in `run.grantedRealms`, and write in `run.writeRealms` (_Other
realms a run reads_). It carries no permissions; every call is checked as `acts_as`. It is
signed under `runTokenSecret(seed)`, so no ordinary session verifier accepts it
(the `realm-auth` skill).

A realm hands any request carrying a run token to `Realm.handleAutomation`,
which refuses it unless:

- the token verifies and hasn't expired (`Token expired` once the time limit
  passes);
- this realm is the token's `realm`, one of `run.writeRealms`, or one of
  `run.readRealms` or `run.grantedRealms` for a read (a write there is 403);
- `acts_as`'s sessions weren't revoked after the token was minted;
- `automationRunForCall` finds the run `running`, owned by the token's attempt,
  in the token's realm and acting as the token's user. A cancel, a pause that
  cancels the run, its finish, or a newer attempt taking it over refuses the
  next call with `The automation run is not running`;
- `acts_as` is a direct writer (`isDirectWriter`) of the run's own realm,
  whichever realm the call reaches. Losing direct write mid-run refuses the
  next call with 403 `not-a-direct-writer` and stops the run
  (`stopAutomationRunNotADirectWriter`): it ends with that reason, or, for a
  run that has waited on a batch, goes back to waiting (see _A refusal
  mid-pass_ below). Either way the calls after it, and the tab's
  `/_run-state` check, answer 401 and the script stops. The commit checks it
  again inside its write lock. The realm-server routes that take run tokens
  (`/_request-forward`, `/_ai-batches`) check and stop the run the same way.
  All three, and the worker's admission, ask `runActsAsDirectWriter`.

In `handleAutomation` the revoked-session, run-row and direct-writer reads
go to the database together, one indexed row each, so the check costs a call
about one round trip. The realm-server routes read them one after another,
so there the check adds a round trip.

**A refusal mid-pass.** A later pass of a run that has waited on a batch
goes back to waiting (`holdWaitedAutomationRunOnRefusal`, ADR 030 §1.5)
when it is refused for a key approval its script needs, or its person loses
direct write or has their sessions revoked: the realm server holds it at
the refused call, and for a revocation the worker holds it once the tab
answers (`isSessionRevoked` against the token's issue time). The hold drops
the pass's staged files, logs a held line, and keeps the base and journal
its last batch left; the next pass's admission then pauses the automation
or ends the run while the refusal stands. It holds only a run that has gone
to waiting before (its journal has the `job_input` its wait kept: a first
pass that has submitted its batch keeps `overlay_base_attempt` while it
still runs, but hasn't waited), only while the commit is unclaimed, and
only when the pass has sent nothing out of the realm that the run's
journal doesn't hold (`automation_runs.pass_sent_out`, set by every counted
`callApi` or AI request, `countAutomationRunCall`, and cleared by each wait
and by a batch submit keeping the journal, `keepRunJournalAndBase`): the
journal lives in the tab until a batch submit keeps it, so a held pass
that had sent one would send it again (§1.6). Any other run ends, as a
first pass does.

An admitted call takes the ACL check as `acts_as` and sets
`requestContext.automationRun` (`{ runId, attempt, automationId, actsAs,
readOnly, ownRealm, writesCap }`). A `callApi` in it is an automation call: a binding approved for
automations fills it, and its `key_uses` row carries `mode = 'automation'` and
the run's id in `run_id`. `handleAutomation` refuses a request without a run
token, so only a run token reaches automation mode.

A realm-server route that serves run tokens verifies one with
`verifyRunToken(token, seed)`, which answers `{ runId, attempt, actsAs, realm,
readRealms, grantedRealms, writeRealms, writesCap, iat, exp }` or nothing, and then checks the run's row with
`automationRunForCall` itself.

Tracing a run-token call: every refusal logs on the realm's log as
`run-token call <method> <url> refused: <why>`, naming the run and attempt.
To see what a run's calls did with keys:

```sql
SELECT created_at, operation, outcome, code, status, host, count
  FROM key_uses WHERE run_id = '<run id>' ORDER BY created_at;
```

To read a token you have in hand, decode its payload (the middle segment,
base64url) without verifying it: `run.id` and `run.attempt` name the row to
check, and `exp` is when the run's time limit passes.

### The run overlay

A run's writes don't reach the realm while it runs (ADR 027 §1.2). The
routes with `takesRunWrites` stage them: the card+source write and its
octet-stream spelling, the card+source `DELETE`, the card+json create, patch
and `DELETE`, the operations envelope (`_operations`) and the atomic write
(`_atomic`). Every other run-token write (any `PUT`, `PATCH`, `POST` or
`DELETE`) to a route without `takesRunWrites` is refused with 403 before the
route runs, and logged as `run-token call <method> <url> refused: … wrote
through a route that doesn't stage its writes`. Each staged write lands in the
run's **overlay**, `run_overlay_files` in Postgres, one row per file keyed by
run, attempt, realm (`granted_realm`: '' for the automation's own realm, or
the URL of another realm the run writes) and realm-local path, with the bytes
inline. `RunOverlayKey` carries the realm, so each realm reads and commits
only its own rows. The functions are in
`packages/runtime-common/run-overlay.ts`. Every realm-server instance reads
the same overlay, so a run's calls can land on any of them.

What goes through it, for a run-token call in the run's own realm
(`requestContext.automationRun`, not `readOnly`):

- **File writes** (`realm.fs.writeText`, `writeBytes`, and the writes behind
  `replace` and `copy`): a card+source `POST`, or its octet-stream spelling,
  is staged with `stageRunOverlayFile` instead of written.
- **`cards.update`**, which the Realm Runner saves through `_atomic`:
  `Realm.#stageRunAtomic` stages every file the request adds or updates, all
  or none. An `add` of a path the run sees (staged or in the realm) is 409,
  an `update` of one it doesn't see is 404, as the atomic write answers.
- **Write operations** (`operations.invoke` and
  `operations.invokeBatchOperation` on `appendLine`, `appendContainsMany`,
  `update`, `create`, `transform`): `Realm.#runOperationsBatch` hands a run's batch to
  `commitBatch` with `Realm.#runBatchCore` in place of the realm's batch
  core. It is the realm's own, except that every file the batch reads (whole,
  in byte ranges, or for whether it exists) is read through the overlay, and
  its commit stages the batch's result with `stageRunOverlayFiles`, in one
  transaction, instead of writing the realm. So the operation runs against
  the overlay's view of the file, and a second `appendLine` adds to what the
  first staged. A `delete` operation stages the card's removal (below). A
  result the overlay refuses answers with the status and code below
  (`run-write-refused` where the commit has no code for it). A `callApi` entry still
  runs at once and isn't staged. The envelope resolves, gates and reads
  through `Realm.#runOperationCore`, which reads the run's staged files
  (ADR 027 §1.3): a declared operation on a card the run created resolves
  against its staged type, a `read` entry answers the staged card, and a
  linked card the run staged is among its `included` as staged.
- **Removals** (the card+json `DELETE`, the card+source `DELETE`, and a
  `delete` operation, which is how a script removes a card: `fs.delete` isn't
  on the automation surface): each stages the file's
  removal, an overlay row with `removed` set and no bytes, instead of
  removing it. A `delete` the card's type declares as something else, such as
  a soft delete, is carried out through `#runBatchCore` and stages its result
  instead. A removal counts against the `writes` cap as a write does, and a
  later write at the path replaces it, as a removal replaces a staged write.
  The run may not remove what it may not write, judged by what the realm
  stores at the path (`Realm.#runMayNotRemove`): `realm.json`, a module or a
  file at a module's name, the realm's policy card, and a RealmPolicy or
  automation card (403 `forbidden-path`). A realm the card names takes no
  removals (ADR 026 §1.6): a removal there is refused with 403
  `forbidden-path` (`Realm.#runRemovalRefusal`). A path the run doesn't see
  is 404. The commit sends each removal as a `delete` entry with `rawSource`
  set, which removes the file verbatim in the same batch as the run's
  writes, and removes nothing where the realm no longer holds the file. The
  commit answers its removals in `data.attributes.removed`, apart from the
  `files` it saved; its log line says "and removed N files" with
  `data.removedPaths`, and the run report lists them as `removedPaths`. A
  Preview keeps its removals with its batch, listed with `removed: true` and
  no bytes.

Every staged write meets the same checks (`Realm.#stageRunFiles`), and they
include every check the commit makes of a file on its own, in the commit's
order (with one exception through `_operations`, below), so a staged write (a 204 from the card+source write, a 201 from
`_atomic`, a 200 from `_operations`) is a file the commit takes unless the
realm changes in between. Any file may be staged, card instance or not.
First, `Realm.#runFileRefusal`, which the commit asks again of every file,
refuses the realm's reserved paths and the files a run may not write:
`realm.json`, a module (`.gts`, `.ts`, `.gjs`, `.js`), the realm's policy
card, a RealmPolicy card or an automation card, whether the realm holds one
at the path or the run's bytes would make one (403 `forbidden-path`). It also
refuses a file under a path the realm holds as a file, or at a path where it
holds a directory (409 `path-clash`). Modules are refused because the module
a card's class comes from decides whether it's a RealmPolicy or an
automation, and the type check reads modules from the index, which never sees
a staged one. Then the realm's size limit for the file's kind applies,
through the same `assertWriteSize` the commit's batch applies (the card limit
for a card document, the file limit otherwise) (413 `payload-too-large`).
The card+source write refuses a body past the larger of the two before
buffering it, after asking `#runFileRefusal` what the path alone decides. A
refusal carries the commit's status, code and reason, without its "nothing
was saved", on every route: a run's write to a reserved path is answered by
`#routeRequest` whatever route it names, and in a run's `_operations` batch
the run's batch core gives the coordinator's reserved-path refusal
(`BatchCore.reservedWriteRefusal`), and `_atomic` refuses a reserved path
ahead of whether it exists. The exception: through `_operations` the batch
checks a file's size before the overlay sees it, so a file refused for its
size and for its path (409 `path-clash`, or 403 `forbidden-path` for
anything but a reserved path, such as an oversize automation card) answers
413 there. A path can't be
staged as both a file and a directory among the run's own files either (409
`path-clash`). The token's
`run.writesCap` bounds how many files the attempt stages (403 `writes-cap`,
titled `Writes cap reached`). A file past the cap also ends the run, as a
call past one of its call caps does (`endRunAtCap`): an error with reason
`hit-a-cap` and the message `The run hit its writes cap`, which drops what
the run staged, so a script that catches the refusal commits nothing.
`RUN_OVERLAY_MAX_BYTES` (100 MiB) bounds the staged files' bytes together
(413). Rewriting a staged path replaces it and doesn't count again. The run's
row is locked for the check, so racing writes can't pass the cap or stage a
path as both a file and a directory, and a write after the run stopped
running is refused (401). A request that stages several files stages all of
them or none. Every staging route takes the realm's write locks on the
files it stages, as the batch does, so a write can't land between a batch's
read of a file and its commit.

And the run's reads:

- **File reads** (`realm.fs.readText`, `exists`): a card+source `GET` or
  `HEAD` of a path the attempt staged answers with the staged bytes, and of a
  path it staged the removal of answers 404, as do the raw file read and the
  file-meta read; any other path reads the realm as usual.
- **Listings** (`realm.fs.list`): a directory listing adds the files the
  attempt staged under it, and the directories they make, beside the realm's
  own entries, and leaves out each file it staged the removal of. A
  directory only staged files make is listed for the run.
- **`cards.get`**: a card+json `GET` of a card the attempt staged answers
  with the staged document (`Realm.#stagedCardResource`): its resource with
  the card's id, its own link, its type's module resolved against the card,
  and `realmURL` and `realmInfo`, never cached. It has no computed fields
  and no expanded links, since staged files aren't indexed. A card the run
  created is read this way too. A staged `.json` that isn't a card document
  answers 422, never the realm's version, and a card the run removed answers 404.
- **Operations** (`operations.invoke`, `operations.invokeBatchOperation`):
  `Realm.#runOperationsBatch` resolves a run's batch against `Realm.#runOperationCore`,
  the realm's operation core with each card the attempt staged answered from
  the overlay. Its index row is built from the staged document, with the
  adoption chain its `adoptsFrom` names, so an operation on a card the run
  created or re-typed resolves against the staged type (a declared name the
  staged type carries runs, and the policy gate matches rules against that
  type), and a predicate reads the staged fields. A `read` entry answers the
  staged document as the realm's card+json `GET` of it does, so with no
  computed fields and no expanded links (unlike a script's `cards.get`, whose
  `readCard` computes them). Its generation is taken from the realm's index
  row, or 0 for a card the run created, and a `read` of a staged file that
  isn't a card answers its metadata from the staged bytes. A staged `.json`
  that isn't a card document is no card to an entry, and a `read` of it
  answers 422, as the card+json `GET` does. A transform program reads a
  staged card as not indexed (`#runBatchCore`'s `indexedCardValues`), so it
  never sees the realm row's computed or linked values. A card or file the
  attempt staged the removal of isn't there to any entry. An entry that finds
  its targets with a query searches the index, as `cards.search` does, and
  leaves out what the run removed.
- **`cards.search`** runs on the index, and answers each card the attempt
  staged as staged (`Realm.#withStagedCards`): its attributes,
  relationships and type come from the staged document, and the rest of what
  the search answered for it stays. Its attributes are the staged ones, so a
  staged hit carries no computed fields; read it with `cards.get`, which
  computes them from the staged values. A hit whose staged file isn't a card
  document keeps the index's version. A card or file the attempt staged the
  removal of is left out (`Realm.#withoutRunRemovals`), with the page's counts
  still the index's. Which cards match, and their order, are
  the index's, so **a search won't find a card created in this run, and
  won't match on a value this run changed**; a card it returns staged may no
  longer match the query. This is the decided shape (ADR 027 §1.3), not a
  gap: indexing staged cards would cost a render each. A search that asks
  for html is refused (406) once the run has staged anything; ask for
  `fields[entry]=item`.
- **Linked cards**: a card+json read of a card the run didn't stage, and a
  batch `read` of one, carry each linked card the run staged as it staged it
  in `included`, and leave out one it removed. That holds across realms: a
  linked card the run staged in another realm it writes (ADR 026 §1.6) is
  answered as staged too (`Realm.#runStaged` reads every realm's rows), and
  so is one read in a realm the run may only read (`Realm.#runReadKey`).
- **What indexing makes** (html, markdown, captures, `_dependencies`,
  `_card-dependencies`, and a `_search` that asks for html): refused (406)
  for a path the run staged, and for a card whose index rows depend on a path
  it staged in any realm it writes, in any realm its token reaches
  (`Realm.#stagedRenderingRefusal`), since indexing never sees the overlay.
- **Realm-wide reports** (`_types`, `_publishability`, `_indexing-errors`,
  `_host-routes`): refused (406) once the run has staged anything in the
  realm (each report's procedure returns `runStagedRefusal`, in
  `realm-procedures/procedures/indexing-errors.ts`).
- **`_mtimes`** lists the run's staged files and leaves out its removals, and
  a card+source read with no extension resolves among the files the run
  sees.

A script works around the search limit by keeping what it writes in memory:
it builds each card's path from a stable key in the upstream data, so it
reads a card it may have written with `cards.get` (which sees the staged
version) instead of searching for it, and it keeps the cards it creates in
this run in a map of its own rather than finding them again. A search is for
what the realm held when the run started.

No other caller sees a staged file. Staged files aren't indexed.

An overlay is per attempt. `startAutomationRunAttempt` drops what any other
attempt staged, in the transaction that makes the new attempt the owner, so a
retry starts from an empty overlay and a replaced attempt's writes never
reach its commit. A run whose commit was already claimed keeps its files,
since the claiming attempt may still be sending them. Every way a run ends
(`finishAutomationRun`, `cancelAutomationRun`, `abandonAutomationRun`)
discards its overlay in the transaction that ends it, as a statement of its
own after the update, so it also catches a file staged while the end waited
on the run's row lock. Deleting a run row deletes its overlay
(`ON DELETE CASCADE`).

The bound on a run's overlay is `writesCap` files, each within the realm's
limit for its kind, and `RUN_OVERLAY_MAX_BYTES` together. Binary content is
stored inline rather than as a reference, since the overlay lives only as
long as its run and stays within that byte bound. A row holds a file's bytes
and nothing else, so the overlay can't record a delete. A run's deletes are
refused rather than staged.

Inspecting what a run has staged:

```sql
SELECT attempt, granted_realm, path, size, updated_at
  FROM run_overlay_files WHERE run_id = '<run id>'
 ORDER BY attempt, granted_realm, path;
```

A finished run has no rows. Rows from more than one attempt would mean a
start that didn't drop its predecessors' files. To read a staged file's text:
`SELECT convert_from(content, 'UTF8') FROM run_overlay_files WHERE run_id = …
AND path = …`.

### Committing the overlay

When the script finishes, the run commits its overlay with a `POST` to
`/_run-commit` (`RUN_COMMIT_PATH` in `run-overlay.ts`) in each realm it
staged files for, carrying the worker's commit token and no body (ADR 027 §1.4): each
other realm it writes, in the card's order, then its own realm, last
(_Writes in another realm_). The worker mints the commit token
(`mintRunToken` with `commit: true`) beside the run token, with the same
claims and issue time (`now`), so a revocation of the identity's sessions
while the script runs refuses the commit as it refuses the run token. The
worker keeps it and never hands it to the tab. `Realm.handleAutomation`
admits it at `/_run-commit` and `/_run-commit-check` only, under every check
a run token's call takes, and refuses the token the tab holds at both (403),
so page code in the run's tab, which can reach that token, holds no token
that commits (ADR 025 §1.4). The worker commits only when the answer's
`scriptEnded` is `complete`, which comes from the host through the tab's run
channel, not from the page (_The run channel_). The realm server's own run-token routes refuse the commit token
(`verifyRunToken`). Clear refuses anything but the run's own call in its own realm or a realm
in `run.writeRealms` (403 `not-a-run`, the commit route's `admitsOnlyRuns`
option), before `Realm.commitRunOverlay` runs; the call was admitted as the run's identity under their
current permissions. It reads the attempt's files staged for that realm and
sends them as one `commitBatch` of `rawSource` updates, one per file. The
automation's own realm commits last: its claim refuses while another realm
still holds staged files whose batch hasn't landed (409
`earlier-commit-unfinished`), read under the run's row lock. Inside the batch's write lock, before anything is
staged, its precondition:

1. re-confirms that the identity is a **direct writer** of the realm
   (`isDirectWriter`), so a person who lost direct write but keeps a policy
   or wildcard grant can't write through it (403 `not-a-direct-writer`);
2. checks the files again: no more than `run.writesCap` staged in every
   realm together (403 `writes-cap`);
   none at a reserved path, `realm.json`, the policy card, a RealmPolicy card
   or an automation card (403 `forbidden-path`); none where the realm holds a
   directory, or under a path it holds as a file (409 `path-clash`). Paths
   are realm-local, so every file is in the run's realm, and the batch has no
   `callApi` entry;
3. claims the realm's commit with `claimRunOverlayCommit`, which locks the
   run row, checks the run is running under this attempt and hasn't
   committed, that this realm never claimed (a row in
   `automation_run_realm_commits`), that every realm that claimed before it
   landed, and, for the automation's own realm, that every other realm the
   attempt staged files for has landed (409 `earlier-commit-unfinished`),
   and that the overlay still holds
   exactly the files read for the realm (409 `overlay-changed` when a write
   was staged in between). The first realm's claim also sets the run's
   `commit_started_at`, which stops staging everywhere and stops a retry
   taking the run over.

The batch then writes every file or none for any entry it refuses, under one
index pass the commit doesn't wait for. A file whose text matches the stored
file's is left alone and enqueues no indexing. The batch carries the run's
`automationRun` (its run id, and the automation id from the run's row), so
the realm records every file it creates in `automation_files` as the
automation's, in the same transaction as its `realm_file_meta` row (after
its bytes are on disk, so a write that fails partway still records the files
that landed); a file the run only changes gets no row. Those rows are what the daily storage charge counts
(see the `pricing` skill). Once it lands, the commit
records the realm's batch (`recordRunRealmCommitted`) and, in the automation's
own realm, the run's (`recordAutomationRunCommitted`), adds the files
committed to the run's `writes` count (an unchanged file included), and
answers `200` with `data.attributes.files` and `data.attributes.removed`.
The automation's own realm, last,
discards the whole overlay; another realm leaves its rows for the later
realms' `writes` check. Each realm's commit line in the run's log carries
`data.realm` for a realm other than the automation's own. The run report
lists `committedRealms` (`{ realm, paths }` each) from the claim rows whose
batch landed, so the list survives a log that dropped those lines at its cap
(the paths are then empty), beside `committedPaths` for the automation's own
realm, whether or not the run's own realm committed after them. The worker's
line naming which realms committed reads the claim rows too, since a send
that threw every time can still have landed.

Failure modes, and what the caller does:

| Answer                                                    | Claim                        | What happened                                                                    | Next                                                                                             |
| --------------------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 403 `not-a-direct-writer`, `writes-cap`, `forbidden-path` | none                         | the identity or the overlay breaks the run's limits                              | finish the run as an error                                                                       |
| 409 `path-clash`                                          | none                         | the realm holds a file or directory in the way                                   | finish as an error; the next run compares and catches up                                         |
| 409 `overlay-changed`                                     | none                         | a write was staged while the commit started                                      | commit again                                                                                     |
| 409 `commit-not-decided`                                  | none                         | a named realm was asked to commit outside a decided commit                       | none: a named realm commits only in a decided commit                                             |
| 409 `earlier-commit-unfinished`                           | none                         | the own realm, while another realm of the run has not landed                     | write the other realms first                                                                     |
| 409 `commit-applying`                                     | held by another request      | another request is writing this realm of a decided commit                        | leave it to that request, or a later pass                                                        |
| a batch refusal of an entry (4xx)                         | released                     | nothing was written                                                              | finish as an error                                                                               |
| 409 `commit-refused`                                      | earlier, unrecorded, or none | this attempt's earlier commit hasn't landed, or the run isn't under this attempt | finish as an error, or stop when another attempt owns the run                                    |
| 401                                                       | none                         | the token's run isn't running, or the token expired                              | stop                                                                                             |
| 5xx from a failure while writing                          | kept, unrecorded             | some files may have landed                                                       | finish as an error; a retry finds `commit-interrupted`, and the next run compares and catches up |
| 200 again                                                 | recorded                     | the commit landed earlier (a repeat after a lost answer)                         | finish complete                                                                                  |

A Preview never commits: it finishes complete, and the finish copies its
attempt's staged files out as the batch it shows (_Preview and Run now_),
every realm's, and discards its overlay. A run with nothing staged commits an empty batch, which claims and
records the commit and writes nothing.

### The AI spending cap

A cap on `resolve` calls holds no price, since one AI request can cost a fraction of a cent or several dollars, so the card also caps what a run's AI may cost: `caps.aiCredits`, in credits (ADR 029 §1.5). It is required like every run limit; 0 forbids AI spending. The cap is a limit, not what runs spend, so neither the minimum balance nor the switch-on estimate counts it in full. Both use an estimate: twice the most any of the automation's last 20 finished runs spent on AI, a Run now included, no more than the cap. Before any run has spent on AI, the switch-on estimate leaves AI out and says so (`aiUnmeasured`). A batch holds an estimate of its bill from what the automation's recent batches to the same model billed per request, while the cap counts its worst case (the `pricing` skill). An AI request or batch that takes what a run has spent and reserved past that estimate, 0 with no such history, checks the payer's balance as it reserves, and a later pass holds at least what the run has already spent and reserved (ADR 067 §1.2). The most one run can cost under its caps is still reported as `perRun` (`runCostCeiling`, the `pricing` skill).

Before the server sends an AI request for a run, `admitAutomationRunAIRequest` (`packages/realm-server/lib/automation-ai-spending.ts`) prices its worst case and reserves it on the run row:

- **The worst case** is `aiRequestCostCeiling(body, price)` in `packages/runtime-common/automation-ai-cost.ts`: one input token per byte of the request body (no tokenizer encodes text in fewer bytes than tokens), plus `TOOL_PROMPT_ALLOWANCE_TOKENS` (1,000) when the request has `tools` for the tool-use system prompt a provider adds outside the body, at the input price, the request's `max_completion_tokens` or `max_tokens` plus any `reasoning.max_tokens` (the model's context window when it sets none, and never more than that window) at the output price, plus the per-request price. The prices are the highest of the model's base rates and each tier in its `pricing.overrides` (synced onto its `OpenRouterModel` card) the request can reach: a prompt-length tier once the body's bytes over `MIN_BYTES_PER_PROMPT_TOKEN` (1.5), plus the tool allowance, pass its `minPromptTokens` (ADR 067 §1.4), and a time-of-day tier always. A provider's own output limit isn't used, since OpenRouter can route to a provider with a higher one.
- **What it refuses rather than prices**: a body that names another model or lists fallback `models` (`model-mismatch`); web search (`:online`, `plugins`, `web_search_options`) any non-text content part, and audio or image output (`modalities` beyond `text`, or `audio`), which bill in ways the body's bytes and the completion rate don't bound (`unpriced-input`); and a request with no output limit to a model with no listed context window (`unbounded-output`).
- **Media goes through the author's own key.** Boxel's AI requests carry text only, and the refusal says so. An automation that sends or receives images, audio or files declares a `callApi` operation to the AI vendor with a `{{userKey}}` slot (the `call-api` skill). The vendor bills the key's owner directly, and the run's `callApiCalls` and `responseBytes` caps bound those calls in place of `aiCredits`.
- **The model** is any model with a listed price: an indexed `OpenRouterModel` card in the OpenRouter realm, which the OpenRouter sync writes. A request that names no model goes to `DEFAULT_RESOLVE_MODEL` (`packages/runtime-common/automation-resolve-models.ts`). Each forward and each batch submit reads the price before the reservation, and a model with no price is a `422`. The AI assistant's model picker (the catalog's default system card) is a separate, curated list and doesn't limit what a run may ask. A model that searches the web on every request (`WEB_SEARCH_MODEL_PREFIXES` in `packages/runtime-common/automation-ai-cost.ts`) is refused like any request that asks for web search, since its searches bill outside the priced tokens. So is a model whose card lists an output other than text (`architecture.outputModalities`), whatever the request asks: an image model can return images unasked, and they bill outside the priced tokens too.
- **The price** is the model's OpenRouter listing, read from its indexed `OpenRouterModel` card with `readOpenRouterModelPrice`. The prompt and completion prices are required; a missing one, or a variable price (`-1`, as `openrouter/auto` lists), can't be read, so that model can't be priced.
- **A batch** reserves its requests' worst case at the batch price plus their worst case at the normal price, once for the batch and once for its normal-price fallback (ADR 067 §1.1). When a later pass of the run sends a late batch's requests at the normal price, the journal read shrinks the batch's reservation to its own estimate (`shrinkAutomationRunAIReservation`), and each request reserves on its own as `realm.resolve` does.
- **The reservation** is `reserveAutomationRunAICredits`, one conditional `UPDATE`: it holds the worst case in `ai_reservations` under a new reservation id and adds it to `ai_credits_reserved`, only while the run is running and `ai_credits_spent + ai_credits_reserved` plus the worst case stays within the cap. Otherwise the request is refused (`over-cap`), so requests in flight at once can't between them pass the cap.
- **Settling** is `settleAutomationRunAIRequest` with the admission's `reservationId`: it removes the reservation, releases its credits and adds the cost the AI provider reports. A request never sent settles at 0; one whose cost can't be learned settles at its reservation, the most it could have cost. It applies in any state, since the request was paid for whether or not the run is still going. A second settle of the same reservation finds nothing and changes nothing.

Raising `aiCredits` above the automation's caps snapshot pauses it like raising any other cap, since the snapshot holds every cap in `AUTOMATION_CAP_NAMES`.

```sql
SELECT state, ai_credits_spent, ai_credits_reserved, resolve_calls
  FROM automation_runs WHERE id = '<run id>';
```

A finished run with `ai_credits_reserved` above 0 has an admitted request that was never settled; `ai_reservations` names it and what it holds.

### Declared operations and the per-run caps

The realm server holds every run-token call to the automation's declaration, which it reads from the card's live index row with `readRunDeclaration` (`packages/runtime-common/automation-run-limits.ts`), never by running the card's code. A card that isn't indexed, failed to index, or doesn't read as an automation declares nothing, so its run may call no outside service and make no AI request.

- **Declared operations.** A run's `callApi` is refused (`operation-not-declared`, 403, nothing sent and nothing counted) unless the card's `operations` names that operation on the type it was resolved on. Both sides are compared as `internalKeyFor` spells them, so a prefix-form declaration matches a URL-form type. The check comes before any key is looked for.
- **Where each count is kept.** Each is added on the run row by the realm server where it does the work, never taken from the tab:

  | Cap             | Row column                | Counted                                                                   | Where                                                            |
  | --------------- | ------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------- |
  | `callApiCalls`  | `call_api_calls`          | one per `callApi`, just before it is sent, so a refused call never counts | `callApiOperation`, through the request's `CallApiRunMeter`      |
  | `responseBytes` | `call_api_response_bytes` | the bytes of each response actually read                                  | `sendCallApiRequest`, where `outboundFetch` caps the response    |
  | `resolveCalls`  | `resolve_calls`           | one per AI request the run forwards, just before it is sent               | `_request-forward`, through `admitRunForward`                    |
  | `aiCredits`     | `ai_credits_spent`        | the reservation, then the generation's cost (_The AI spending cap_)       | `_request-forward`, through `admitRunForward`                    |
  | `writes`        | `writes`                  | the files the run's commit writes                                         | the run overlay's commit; the cap rides the token as `writesCap` |
  | `seconds`       | —                         | the run token's expiry                                                    | `mintRunToken`                                                   |

- **A call past a cap** is refused (`run-cap-reached`, 403, `meta.cap` naming the cap) and ends the run with `endAutomationRunAtCap`: state `error`, `error_reason = 'hit-a-cap'`, and `error_message` naming the cap (`capErrorText`, which the run list's `capInErrorText` reads back). The next call is refused as `The automation run is not running`. `countAutomationRunCall` checks and counts in one conditional `UPDATE`, owner attempt only, so two calls racing for a run's last call can't both make it.
- **Response bytes** are bounded by a byte budget: what is left of `responseBytes` when the call is admitted, passed to `outboundFetch` as `responseByteBudget` beside the path's own size cap. A response the budget refuses throws `OutboundResponseTooLargeError` with `byBudget`, which ends the run. Every byte read is counted, including those read before a stream fails for any other reason. Calls in flight at once each get the same remaining budget, so with n of them the run can read up to (n − 1) times that remainder past the cap; n is bounded by the `callApiCalls` cap, since each call counts against it when it is admitted. The next call after the cap is passed is refused.
- **The forwarding path.** A run token reaches `_request-forward` past the session check (the route lets a request carrying one through), and `admitRunForward` (`packages/realm-server/lib/run-token-forward.ts`) checks it: the token verifies, its person's sessions weren't revoked, and the run is running and owned by the token's attempt. Only an unstreamed chat completion to OpenRouter is forwarded for a run, since a `resolve` is the only request a run sends there. The model's price is read from its indexed `OpenRouterModel` card (`openRouterModelPrice` in `lib/openrouter-model-price.ts`); a model with no listed price is refused (422). The request is billed to the person the run acts as. Its reservation, held for the token's attempt, is settled once however the forward ends: 0 when nothing was sent or the upstream answered with an error and no cost, the cost the credit strategy resolved, or the whole reservation when the cost couldn't be learned.

To see a run's counts against its caps:

```sql
SELECT state, error_reason, error_message,
       call_api_calls, call_api_response_bytes, resolve_calls, writes,
       ai_credits_spent, ai_credits_reserved
  FROM automation_runs WHERE id = '<run id>';
```

The caps are the card's `caps`, each held to no more than the automation's caps snapshot (`readRunLimits`): a run already going when someone raises a cap on the card keeps to what the payer agreed. A refused call logs on `automation-run-limits` (`run <id>'s callApi refused: …`, `run <id> … hit its <cap> cap and ended`) or on `request-forward` (`run-token request forward to <url> refused: …`).

## The automation surface

A run's script runs on Realm Runner's **automation surface** (ADR 025 §1.4):
the engine and method names of the assistant's interactive surface, with its
own allowlist of methods, its own time limit, no chat room, and its progress
sent to the run record. The pieces live in `packages/host/app/lib/realm-runner/`:

- `surfaces.ts`: `AUTOMATION_METHODS` and `INTERACTIVE_METHODS`, and
  `METHOD_REACH`, what each method can reach outside QuickJS;
- `automation.ts`: `automationTimeLimitMs`, the progress sink
  (`RunProgressSink`, `RunProgressEvent`) and `redactSecrets`;
- `worker.ts`: builds the guest's `realm`, `room` and `console` from the
  surface's list, so a method off the list is not defined in the script at
  all;
- `runAutomationScript` in `packages/host/app/tools/run-realm-code.ts`: runs
  one script on the surface, with the realm I/O it's given
  (`AutomationRealmIO`). `RunRealmCodeTool.automationRealmIO(realmURL)`
  builds that I/O from the tab's own realm calls, which carry the token the
  tab holds for the realm: the run's token, in an automation run.

### The method list

| Group                 | Methods                                                                               | On the automation surface                                                                                                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reads                 | `cards.search`, `cards.get`, `entries.search`, `fs.readText`, `fs.list`, `fs.exists`  | yes, in the run's own realm only: `entries.search` refuses any other, and both searches go to the realm's own `_search` (the realm server's `_federated-search` takes only a session token)                                 |
| Writes                | `fs.writeText`, `fs.writeBytes`, `fs.replace`, `fs.copy`                              | yes; card+source writes the realm server stages in the run's overlay (_The run overlay_)                                                                                                                                    |
| Card updates          | `cards.update`                                                                        | yes; saved through `_atomic` when the script finishes, within its time limit. The realm server refuses a run's `_atomic` unless that route stages its writes, and the run then fails at the save                            |
| Operations            | `operations.invoke`, `operations.invokeBatchOperation`                                | yes; the realm server admits a `callApi` only for an operation the card declares, counts it against `callApiCalls`, and refuses a write operation it doesn't stage (_Declared operations and the per-run caps_)             |
| Resolve               | `resolve`                                                                             | yes; counted against `resolveCalls` and priced against `aiCredits` at `_request-forward` when the forward carries the run's token. With `batchedAI` on, a run's requests go as batches (_Batched AI: one run that replays_) |
| Progress              | `activity`, `progress.plan`, `progress.milestone`, `progress.task`, `progress.count`  | yes; `progress.*` only here. `progress.count` records nothing: the run's first call logs one `warn` console line naming `progress.task`, and the script runs on                                                             |
| Console               | `console.log`, `console.info`, `console.warn`, `console.error`                        | yes; only here                                                                                                                                                                                                              |
| Downloads and deletes | `fs.download`, `fs.delete`                                                            | no                                                                                                                                                                                                                          |
| Web, images, capture  | `web.search`, `web.read`, `images.generate`, `capture`                                | no                                                                                                                                                                                                                          |
| Session and UI        | `room.*`, `ui.*`, `workspaces.*`, `index.*`, `plan`, `ask`, `operations.capabilities` | no                                                                                                                                                                                                                          |
| Transforms            | `transform`                                                                           | yes; in the run's transform worker in the tab, outside QuickJS and outside the queue of realm calls (_`realm.transform` in a run_)                                                                                          |

The unit test `realm-runner-surfaces-test.ts` pins `AUTOMATION_METHODS` and
fails when a method on it reaches anything but a realm read, a staged write,
an operation, the model, a transform, progress or the console. Adding a method, or moving
one between surfaces, changes that test in review. The interactive surface's
guest has `realm` and `room`, and no `console` or `progress`.

How a method differs from the interactive surface:

- **`fs.writeText` writes the file whole**, whether or not it exists. The
  interactive surface only creates, and edits through `fs.replace`. A write
  of the content the file already holds is reported as unchanged.
- **No interactive per-run limits**: no 20-file, 200-card-update,
  200-operation, 3-`resolve` or 100-`transform` limit (a run has at most 8
  transforms waiting at once instead). The card's caps take their place, and
  the realm server counts each against the run row (_Declared operations and
  the per-run caps_).
- **A limit on file content held**: a run keeps every file it reads, every
  version it writes and every card it updates until it ends, in a tab other
  runs share, so it holds at most `MAX_AUTOMATION_HELD_CHARS` (20,000,000)
  characters of them. A read, write or update past that throws in the script,
  before anything is held or written. A file counts as the version the run
  first read and its latest one, so a loop of edits to one file stays within
  it.
- **Progress and console are one-way**: they return nothing, so a script
  needn't await them, and an unawaited one doesn't fail the run. A bad
  argument (an empty milestone name, a task past `MAX_TASK_CHARS` (200)
  characters, a task before the script's first milestone) throws in the
  script.
  A run reports at most `MAX_RUN_NOTIFICATIONS` (5,000) of them, of
  `MAX_RUN_NOTIFICATION_CHARS` (2,000,000) characters of arguments together:
  they cost memory in a tab other runs share. The worker drops the rest
  before posting them, and the run's progress ends with one `warn` line
  saying how many it dropped.

### Batched AI: one run that replays

A script with batched AI calls plain `realm.resolve`; the card's `batchedAI`
decides how Boxel sends its requests, not how the script reads (ADR 030). A
pass of the run runs the script until it waits on nothing but AI requests,
sends those as one OpenRouter batch at about half the price, and ends: the
run waits, holding no tab. Once the batch is answered or its deadline
passes, the run's next pass runs the script again from its start, answering
every call the run already made from its journal, so the script picks up
where it stopped. The console shows one run.

- **Which passes batch.** The worker passes `batching` in the script input,
  from `runBatchingOf` in `ai-batches.ts`: on for a run (not a Preview) whose
  card turns on `batchedAI`, of a switched-on automation whose caps snapshot
  has it on and that isn't paused or waiting for a key approval, and that
  has submitted fewer than `MAX_RUN_BATCHES` (5) batches. A Run now follows
  the same rule, so a Run now before the switch-on never batches. With it
  off, `realm.resolve` goes at the normal price as it comes. When the card
  turns `batchedAI` on and the pass can't batch, the worker writes one
  platform `trigger` line (`unbatchedAILogLine`) whose `data.unbatchedReason`
  is the `UnbatchedAIReason`: `preview`, `not-switched-on`,
  `switched-on-without-batched-ai`, `automation-not-active` or
  `no-batches-left`. The run report answers it as `unbatchedAI`. Requests a
  pass allowed to batch still sends at the normal price (several models, a
  full journal, a refused submit, a late batch) are named only by the tab's
  own log lines.
- **Holding requests** (`runReplay` in `lib/realm-runner/run-batching.ts`,
  `RunReplay` in `lib/realm-runner/runner.ts`): the runner holds each
  `resolve` call the journal doesn't answer instead of sending it (a request
  `resolveRequest` refuses goes through, so the script gets the refusal at
  once). The worker posts `idle` with the ids of the calls the script waits
  on after every QuickJS drain (`reportIdle` in `worker.ts`); when every one
  is held, the script is stuck and `onStuck` gets them all. A script that
  awaits one request at a time gets one request per batch; `Promise.all`
  gets them in one.
- **The submit** (`RunAutomationTool#runTokenBatchSubmit`) posts to the
  realm server's `/_ai-batches` with the run's token: the requests as the
  chat completions `realm.resolve` would send (`resolveChatBody`), keyed
  `"0"`, `"1"`, …; the deadline from the card's `batchDeadlineMinutes`; the
  milestone the script is in; and the run's journal, with one unanswered
  `resolve` entry per request carrying its `customId`. A `system` text of
  1,024 characters or more that the requests share is held once, as a
  `journal.text` entry (its id in `args`, the text in `value`), and each
  request's arguments name it as `{ "journalText": "<id>" }`; `RunJournal`
  keys, replays and rebuilds late requests with the text back in place, and
  the server sees ordinary entries. The requests go to the one model they
  name; requests waiting together on more than one model go at the normal
  price (ADR 030 §1.2). The handler
  (`handle-ai-batches.ts`) refuses it when `AI_BATCH_SUBMITS_ENABLED` is
  `false` on the realm server (`aiBatchSubmitsEnabled`; on otherwise), for a
  Preview, for an automation whose caps snapshot has `batchedAI` off, for a
  run at `MAX_RUN_BATCHES`, and for a run whose earlier batch no pass has
  read yet (409). It checks the journal waits on exactly the batch's
  requests and holds at most `MAX_RUN_JOURNAL_CHARS`, reserves the batch on
  `aiCredits` (_The AI spending cap_), and counts each request
  against `resolveCalls` (`countRunCall` with a call count): a batch past
  the cap ends the run with `hit-a-cap`, releases its reservation and sends
  nothing. Once OpenRouter accepts the batch and it is recorded,
  `keepRunJournalAndBase` keeps the journal (`automation_run_journals`) and
  makes the files the pass staged the run's base (`overlay_base_attempt`) in
  one transaction, so an attempt that takes the pass over, or a pause,
  never replays this journal over an older base. A refused submit costs the
  run nothing: the tab sends the held
  requests at the normal price, logs why, and batches no more in that pass.
  So does a journal that would pass its size limit.
- **The wait.** The tab answers `{ state: 'waiting', batchId }`, and the
  worker calls `waitAutomationRun`: the run's state is `waiting`, its
  `pass_started_at`, admission and version are cleared, its credit hold is
  released, the tab time its passes took so far is kept
  (`passes_tab_ms`), and the job's input and the script's hash go on the
  journal row (`job_input`, `script_hash`). The run's log says it waits on the batch. The tick starts
  its next pass (_The tick: enqueueing due runs_, _Waiting runs_).
- **The completion webhook.** A realm server whose `serverURL` is public
  HTTPS submits each batch with a `callback_url` of
  `<serverURL>/_ai-batch-callback?signing-key=<8 hex digits>`
  (`aiBatchCallbackURL` and `callbackURLNamingSecret` in
  `lib/openrouter-batches.ts`), which names the stored signing secret, since
  OpenRouter signs a URL's deliveries with the secret it first saw that URL
  under (the `automation-diagnostics` skill, _The completion webhook's signing
  secret_); a server on a local hostname submits with
  none, since OpenRouter refuses a private one, and its runs go on when the
  tick reads their batches. OpenRouter posts once when the batch reaches a
  final status (`batch.completed`, `batch.failed`, `batch.expired`,
  `batch.cancelled`; the body names only the batch's id). The route
  (`handle-ai-batch-callback.ts`) takes no session:
  - It verifies `X-OpenRouter-Signature` (`t=<unix seconds>,v1=<hex>`, an
    HMAC-SHA256 over the timestamp, a comma and the raw body) with the
    platform secret `openrouter-batch-webhook-signing` (the OpenRouter
    workspace's webhook signing secret; see the `secrets-at-rest` skill for
    setting it), and refuses a timestamp more than 5 minutes off with 401.
    A refusal's log line names the check that failed (no header, a malformed
    header, the timestamp out of tolerance and by how much, no matching
    HMAC, an empty body) with the body's length and the batch id it names,
    never the secret or an HMAC; a delivery that verifies logs
    `a batch webhook's signature verified`. With the secret unset it answers
    503, logging an error once per process and a warning after that, since
    anyone can post to the route. The `automation-diagnostics` skill, _The
    completion webhook's signing secret_, reads these lines and checks the
    secret end to end.
  - A delivery whose event `id` (shared by every delivery of the event and
    covered by the signature; for an event without one, its
    `X-OpenRouter-Idempotency-Key`, `<batch id>-<status>`) the batch already
    records in `ai_batches.callback_key` is a repeat: 200, nothing read or
    started. The dedupe only saves a read: starting a pass holds the
    automation's row and moves only a run still waiting, so a replayed
    delivery can't start a run twice.
  - It reads the batch with `GET /api/v1/batches/{id}`, trying twice more
    (after 1 and 3 seconds) while the `GET` doesn't show a final status yet,
    records the status, and starts the run's next pass at once
    (`startAnsweredWaitingRun` in `ai-batch-waits.ts`: the tick's own start,
    for that run, holding the automation's row). It then records the key and
    `callback_received_at` and answers 200 with `runStarted`.
  - A body over 64 KiB is refused 413 before anything else. A signed
    delivery that isn't a batch event with an id, or carries no idempotency
    key, is answered 200 `{ ignored: true }` and logged, since no
    redelivery of it could be acted on.
  - Any other answer makes OpenRouter deliver again: 404 for a batch with no
    row yet, 503 while the `GET` shows it open or can't be read, 500 when
    starting the pass failed. Whatever the webhook does, the tick reads the
    batch's status and starts the pass.
  - A run whose automation is paused or waiting for a key approval isn't
    started: the delivery still records the status and its key, and the
    resume (`startResumedWaitingRuns`) or the tick starts the run.

  Tracing one batch's callback: the realm server logs under
  `ai-batch-callback` (`batch <id> ended <status>, so run <run id> … goes
on (job <job id>)`, `… wasn't started: its automation is paused …`,
  `dropped a repeat …`, `refused a batch webhook whose signature doesn't
verify`, `… isn't set, so it can't be verified`, `ignored a signed webhook
…`), and:

  ```sql
  SELECT batch_id, state, state_read_at, waiting_checked_at, finalized_at, callback_key, callback_received_at
    FROM ai_batches WHERE batch_id = '<batch id>';
  ```

  A batch with a final `state` and no `callback_received_at` was started by
  the tick, not the webhook: look for `refused` or `isn't set` lines, or a
  realm server that submitted with no `callback_url` (a local `serverURL`).
  The run's log line saying why it goes on is the same either way.

- **The next pass.** `startAutomationRunAttempt` copies the base's staged
  files to the new attempt (keeping the base for any attempt that takes the
  pass over), keeps the run's milestones, and sets `pass_started_at`. The
  run's passes share its time limit: the pass gets the limit less
  `passes_tab_ms`, counted from `pass_started_at`, and its token expires
  with it. A script whose hash isn't the journal's ends the run
  (`script-changed`), since only the same script makes the same calls. The
  worker passes `replayFrom` (the run's first start). Before the script runs, the tab reads
  `GET /_run-journal` with the run's token (`handleRunJournal`, answering a
  `RunJournalRead`). When the journal waits on a batch, the handler reads the
  run's latest batch from OpenRouter, retrying a network error, 5xx or 429
  twice:
  - A batch OpenRouter reports `completed` with its results, that isn't
    late, gives each request its result by `customId`, and records
    `results_read_at`; the tab reads each as `realm.resolve` reads its answer
    (`readResolveAnswer`), and an answer that fails is that request's error.
  - A batch whose row says `completed` but that can't be read is answered
    503, since its results must be used (ADR 030 §1.5). The tab asks once
    more, then answers `{ state: 'waiting', batchUnreadable: true }`, and the
    worker puts the run back to waiting (`batch-unreadable`): nothing it
    staged lands, the batch's `unreadable_count` goes up, and the
    tick starts the pass again only after `retry_at` (1, 5, 15,
    then 60 minutes, `recordAIBatchUnreadable`).
  - A batch still open whose deadline hasn't come, as for an attempt that
    took a pass over right after its submit, is answered 425: the tab
    answers `{ state: 'waiting', batchNotDue: true }`, and the run waits on
    it again (`batch-not-due`).
  - Any other batch is `late` (still open, `failed`, `expired`,
    `cancelled`, `404`/`410` as `gone`, unreadable while not completed as
    `unread`, or already fallen back): the handler sets the batch's
    `deadline_missed_at` whatever its status, so no later attempt uses its
    results, gives back half the batch's reservation and the batch's count of `resolveCalls` (`giveBackAIBatchRequestCalls`), and the tab sends each
    stored body at the normal price through the run's `_request-forward`
    (`resolveChat`), a few at a time, inside its time limit.

  The tab logs one task saying how the batch ended (`Batched AI completed: …` or
  `Deadline reached: … at the normal price`), then runs the script with the
  filled-in journal. It echoes `replayedFrom` in its outcome; a later pass
  whose tab answers without it (a host that predates replays) goes back to
  waiting as `replay-tab-too-old`.

- **The replay** (`RunJournal` in `lib/realm-runner/run-journal.ts`). Each
  call is keyed by its method and its arguments' JSON; calls alike are
  answered in the order the script makes them. A call the journal holds is
  answered from it and never sent: reads, writes, operations (a `callApi`
  among them) and AI requests alike, so nothing is sent twice and a replayed
  read sees what the last pass saw, not the overlay that pass left. A call
  the journal leaves out (`UNJOURNALED_METHODS`: `transform`, `activity`,
  and `cards.update`, which the run saves once the script finishes) runs
  again. Every other call is sent and recorded. Console and progress lines
  are dropped until every journaled call has been answered or the script
  makes a call the journal doesn't hold, so the run's log has each line
  once. A pass that ends with journal entries the script never took fails
  (`divergedError`, "took another path"), and commits nothing. The script's
  clock reads the run's first start plus the time the pass has taken
  (`shiftedClock` in `worker.ts`), so a request that names today's date asks
  the same thing again.
- **The record** is each batch's `ai_batches` row, whose `run_id` names the
  run, whose `deadline` bounds the wait, and whose `milestone` is the
  milestone the pass was in. Its requests, as the chat completion bodies
  sent, are its `ai_batch_requests` row, which the tick drops once the run
  has ended (`dropFinishedAIBatchRequests`).
- **In a Preview** nothing is submitted (ADR 030 §1.1): `batching` is off,
  so each `realm.resolve` goes at once at the normal price, billed to
  whoever clicked, in one pass.

```sql
-- a run's batches, and its journal
SELECT b.batch_id, b.deadline, b.state, b.results_read_at, b.deadline_missed_at
  FROM ai_batches b WHERE b.run_id = '<run id>' ORDER BY b.submitted_at;
SELECT chars, job_input, updated_at FROM automation_run_journals WHERE run_id = '<run id>';
```

For media from an AI vendor, author guidance is boxel-skills'
`api-integrations` skill, _Images from an AI vendor_: an automation's own AI
requests carry text only, and an image goes through a `callApi` with the key
of the person who switched the automation on.

### `realm.current.automation`

`AutomationRunContext` in `types.ts`, frozen in the script:

| Field            | What it holds                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------ |
| `url`            | the automation card's URL                                                                  |
| `trigger`        | `{ label?, kind }`, kind one of `cron`, `once`, `webhook`, `manual` (Preview, Run now)     |
| `scheduledAt`    | when the trigger was due, or when a manual run was asked for (ISO 8601)                    |
| `lastSuccessAt`  | when the automation's last complete run started, if it has had one; a Preview never counts |
| `params`         | the automation card's params; a trigger has none of its own                                |
| `webhookPayload` | the delivery's JSON body, for a webhook run                                                |
| `dryRun`         | true for a Preview                                                                         |
| `caps`           | the limits the run is held to, by the card's cap names (below)                             |

`caps` holds the limits the run is held to, so a script sizes its deadlines
and batches without reading its own card. The per-run caps (`callApiCalls`,
`responseBytes`, `resolveCalls`, `aiCredits`, `writes`, `seconds`) are the
card's as the run's first admission read them (`limits.caps` in
`runAutomationAttempt`). A later pass of a run that waited on a batch reads
them from the run's `held_caps`, not the card, so a card edited while the run
waits changes later runs and not this one, and the replay's script gets the
caps the first pass's did and takes the same path. `dailyCredits` and
`monthlyCredits` are the ones admission holds a trigger's run's first pass
to: each the lower of the card's and the one the payer agreed to
(`capsSnapshot`), through `lowerCreditCap`, so a card that lowers a cap tells
its script the lower one, `null` where neither is set; a run by hand (Preview,
Run now) is held to neither, so both are `null`. The run records them in
`held_caps` (`scriptCreditCaps`), and a later pass tells its script those, so
the replay takes the same path, though its admission holds it to the card's
credit caps as they are then. `seconds` is the run's whole time
limit, never more than `MAX_RUN_SECONDS`; a later pass of a run that waited on
a batch gets only what its earlier passes left of it (_The time limit_, below).

`realm.current.url` is the realm's root, as on the interactive surface.

### The time limit

`automationTimeLimitMs(seconds)` is the card's `seconds` cap in ms, never more
than `MAX_RUN_SECONDS` (20 minutes); it takes the place of the interactive
100-second deadline. It bounds everything the script does, waiting on realm
calls included: QuickJS's interrupt stops a script that computes past it, and
the runner's own timer stops one that waits past it. Either way
`runAutomationScript` rejects with `The automation run reached its time limit
of N s (its seconds cap)`. A script error rejects with `RealmScriptError`,
which names the script's line.

Inside that limit, the automation surface gives each `realm.resolve` up to
`AUTOMATION_RESOLVE_TIMEOUT_MS` (10 minutes, the outbound guard's whole-exchange
timeout) and runs `AUTOMATION_PARALLEL_RESEARCH` (8) research calls at once,
which is `MAX_IN_FLIGHT_CALLS_PER_USER` in the realm server's billable-call
admission: a ninth call in flight for the same person waits there for a slot.
A late batch's requests go out at the normal price the same 8 at a time
(`LATE_REQUEST_CONCURRENCY`). The interactive surface keeps its 30-second,
4-at-a-time research limits.

### `realm.transform` in a run

`realm.transform(input, program, { params?, spelling? })` runs one BXL
program over JSON the script hands it, under BXL's `transform` profile, as
on the interactive surface: `RealmTransformer` in
`packages/host/app/lib/realm-runner/transform.ts` starts the run's transform
worker in the prerender tab on the first call, and ends it with the run. The
program never runs inside QuickJS.

- **Per call**, the interactive surface's limits hold: a program of at most
  16 KiB, at most 1 MB of input and params and 1 MB of output, BXL's step and
  output limits, and 10 s of time. BXL stops a program at its time; one that
  stalls outside BXL's metering ends the worker 5 s later, every call waiting
  on it rejects, and the next call starts a new worker. Either way the call
  rejects in the script, which can catch it and go on.
- **Per run**, nothing counts the calls (the interactive surface allows
  100): `AUTOMATION_TRANSFORM_LIMITS.calls` is `Infinity`, and the run's
  time limit bounds them (ADR 031 §1.4). The bytes they move in and out
  together are bounded at `MAX_TRANSFORM_BYTES_PER_RUN` (10 MB), as on the
  interactive surface. At most `MAX_TRANSFORMS_IN_FLIGHT` (8) calls wait for
  the worker at once, and a call past that is refused: the worker runs one
  program at a time, and each waiting call holds its program and input in a
  tab other runs share, so a script that starts calls without awaiting them
  can't queue them without bound. Their time is part of the tab time the run
  is charged.
- **Outside the queue**: a transform touches no file, so it neither waits
  behind the run's queued realm calls nor holds them up. The run's `idle` waits
  for it too.
- **One log line per run**: no realm server sees a transform, so the tab
  reports them. The transformer tallies every call (one refused before it
  reaches the worker too), the calls that failed, the time their programs ran
  in the worker (from the worker's start of each, in ms), and the bytes of
  input and params sent and of output answered. As the run settles,
  `runAutomationScript` records one `{ kind: 'transform', at, calls, failed,
ms, inBytes, outBytes }` event when the script made any call, before the
  error line of a run that fails. The realm server stores it as a `script`
  line of kind `transform`, `Transforms: N calls, F failed, T ms`, with the
  tally in `data`. A line per call would go around the run's notification
  cap, and a script that transforms in a loop would push its own console and
  milestone lines out of the log. BXL reports no step count, so the line has
  none.

Author guidance for writing a transform in an automation is boxel-skills'
`automation-authoring` skill.

### Progress and redaction

The run's progress goes to the `RunProgressSink` the caller passes, one
`RunProgressEvent` at a time, in the order the script made them: `activity`
lines, the milestone `plan`, each `milestone` reached, the `task`s reported
inside one, one `transform` line as the run settles (_`realm.transform` in a run_, above), and `console` lines with their level and script line (a value that isn't a
string is shown as JSON, an `Error` as `Name: message`; a line past 10,000
characters is cut and says how many it lost). Each event's time is `at`.

Every text in an event, the script's result and the message of the error a
run rejects with pass through `redactSecrets` first. It replaces with
`[REDACTED]` each value the caller registers in `secrets` (the run's own
token) and every credential it recognizes:

- by shape: a vendor key (a prefix in `CREDENTIAL_PREFIXES`,
  `packages/runtime-common/credential-prefixes.ts`, the list the realm
  server's response scrubber uses too, and a key-like tail), a JWT, a
  `Bearer` token (only as written, so "the bearer of" stays), an AWS access
  key id and a PEM private key;
- by name: the value of an `Authorization` header, and of a JSON field or
  query parameter named like a credential (`"api_key": "…"`, `"password":
…`, `?token=…`, `&key=…`).

The name it was found under stays (`Authorization: Bearer [REDACTED]`,
`"api_key":"[REDACTED]"`). `redactSecrets` lives in
`packages/runtime-common/redact-secrets.ts`, a leaf module the worker bundle
and the realm server both import. The scrubber still removes a vendor's own
key from a `callApi` response before the script sees it.

When the run rejects, `runAutomationScript` records one last event before it
does: `{ kind: 'error', message, line?, stack? }`. `line` is the script's line
the error was thrown on, and `stack` keeps only the stack's frames on the
script's own lines, each naming its `script line N` (the bootstrap's frames
and the wrapper's call to the script are left out). The worker maps them from
QuickJS's dumped stack, minus the wrapper's line
(`REALM_RUNNER_WRAPPER_LINES`), for every error the script throws, not only
the four kinds `RealmScriptError` describes. A run stopped at its time limit
ends with that message and no line or stack, since it was stopped wherever it
was. The run's token expires at that same limit, so the tab's send of that
line is usually refused; the realm server's `finish` line (below) says why the
run ended either way.

## The run log

A run's log is its script's lines and the platform's lines (ADR 025 §1.1). It is stored in Postgres for the console and written to the
realm server's log for Loki. The code is
`packages/runtime-common/automation-run-log.ts`.

### Where the lines come from

| `source`   | `kind`                                                                   | Written by                                                                                                                                                                                                                                 |
| ---------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `script`   | `console`, `activity`, `plan`, `milestone`, `task`, `transform`, `error` | the run's tab: `RunLogSink` (`packages/host/app/lib/realm-runner/run-log-sink.ts`) sends the progress sink's events to the realm's `POST /_run-log` with the run token                                                                     |
| `platform` | `call-api`                                                               | `callApiOperation`, through the run's `CallApiRunMeter.logCall`: operation, method, destination with query values masked, status, time and size, or why it was refused                                                                     |
| `platform` | `resolve`                                                                | `_request-forward`, for a forward that carried the run's token: model, status, time and cost                                                                                                                                               |
| `platform` | `commit`                                                                 | `/_run-commit`: the files saved, or the refusal's code and detail                                                                                                                                                                          |
| `platform` | `finish`                                                                 | `finishAutomationRun`, `abandonAutomationRun` and `cancelAutomationRun`, once the row changes: how the run ended, with the row's `error_reason` and `error_message` (a cap that ended it, a time limit, a script error) or who canceled it |

`RunLogSink` implements `FlushableRunProgressSink`. It sends a batch of at
most `RUN_LOG_MAX_BATCH_LINES` (500) events and `RUN_LOG_MAX_BATCH_BYTES`
encoded bytes (`RUN_LOG_MAX_REQUEST_BYTES`, 2 MiB, less headroom; the realm
counts the body in bytes, so text outside ASCII fills a batch first) once
either is reached or a second after the first of them, one batch at a time, each given up on after
`RUN_LOG_SEND_TIMEOUT_MS` (10 s), so `flush` always settles. Whoever runs the
script calls `await sink.flush()` before the commit and before finishing the
run.

**Order.** The realm server stores its lines as it does the work, while the
script's lines wait in the sink. So `runAutomationScript` flushes a flushable
sink before each `operations.*` and `resolve` call, and the script's lines
from before a call are stored before the call's own line. `seq` is the order
lines were stored in.
`/_run-log` goes through `Realm.handleAutomation` like every run-token call,
so it takes lines only while the run is `running` under the token's attempt.
A flush after the run finished is refused with a 401, and the sink reports
that to its `onError` and never throws: the log never fails a run. A route
takes only the script's kinds, so nothing the tab sends can pass for a
platform line.

Every line is redacted again as it is stored, with `redactSecrets` and the
token it arrived with, whoever sent it. A message is cut at
`RUN_LOG_MAX_MESSAGE_CHARS` (10,000) and says how much it lost. Query values
in a logged URL are always masked (`maskedRunLogURL`); header values are
never logged.

### The cap

A run's log holds at most `RUN_LOG_MAX_LINES` (10,000) lines and
`RUN_LOG_MAX_CHARS` (5,000,000) characters of messages and data together.
`appendRunLog` locks the run row, checks the cap against `log_lines` and
`log_chars`, stores what fits and adds the rest to `log_dropped`. `readRunLog`
ends a capped log with one `warn` line saying how many were dropped. Separately,
the worker drops one-way calls past `MAX_RUN_NOTIFICATIONS`, and `RunLogSink`
drops the oldest past `RUN_LOG_MAX_PENDING` (5,000) waiting events, besides
the batch in flight, when the realm server answers slowly; each says how many
in a line of its own. A time no `Date` holds is stored as the time the line
arrived, and a script line past Postgres's `integer` is left off, so one bad
event doesn't cost its batch.

### How the console reads a run's log

The console reads a run's log through the realm server's
`GET /_automation-run-log` (`handleAutomationRunLog` in
`handlers/handle-automations.ts`; path, parameters and the answer's shape in
`runtime-common/automation-routes.ts`), never through the realm's
`/_run-log`, which only takes the lines a run's tab sends with its token.

```
GET /_automation-run-log?realm=<realm URL>&run=<run id>&after=<seq>&limit=<n>&level=warn,error
```

| Parameter | Means                                                                                                                               |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `realm`   | the realm the run belongs to                                                                                                        |
| `run`     | the run's id                                                                                                                        |
| `after`   | the `seq` the page starts past; absent or `-1` reads from the start                                                                 |
| `limit`   | the most lines on a page: `AUTOMATION_RUN_LOG_DEFAULT_LIMIT` (500) when absent, at most `AUTOMATION_RUN_LOG_MAX_LIMIT` (1000)       |
| `level`   | the levels to keep, comma-separated from `log`, `info`, `warn` and `error`; absent keeps every line. A line with no level is `info` |

It answers only the session's own user, and only a direct writer of `realm`,
like the other automation routes. The session check refuses a delegated
session, a run token, a render session (ADR 051) and an ordinary session
carrying the realm-authority claim with 401. The route refuses a reader with
403 before it looks the run up, so that refusal is the same whether or not the
run exists. A run of another realm, or an id
that names no run, is 404. A parameter out of range is 400.

The answer is one page (`readRunLogPage` in `automation-run-log.ts`):

```json
{
  "data": {
    "type": "automation-run-log",
    "id": "<run id>",
    "attributes": {
      "state": "running",
      "lines": [
        {
          "seq": 0,
          "at": 1795424400000,
          "source": "script",
          "kind": "console",
          "level": "log",
          "message": "…",
          "scriptLine": 3
        }
      ],
      "next": 0,
      "more": false,
      "total": 1,
      "dropped": 0
    }
  }
}
```

- **`next`** is the `after` for the next page. With a level filter it passes
  the lines the filter left out, so a reader never scans them again.
- **`more`** says the log already holds lines past `next`: read again at once.
- **`total`** is the lines stored, whatever the filter. **`dropped`** is the
  lines the cap refused (`log_dropped`). The console shows the count beside
  the log; no line on a page stands for them, unlike `readRunLog`'s closing
  `warn` line.
- A page ends at the lines stored when the run's row was read, so a line
  appended while the page is read waits for the next page and is never
  skipped by the cursor.

**Live lines are polled.** The `job` realm event never carries log text (see
_The `job` realm event_), so the console follows a running run with
`followAutomationRunLog` (`runtime-common/automation-run-log-follow.ts`). It
reads page after page with the last `next`, reads on at once while `more`,
and otherwise asks again every `AUTOMATION_RUN_LOG_FOLLOW_INTERVAL_MS`
(2 s) while the run is `pending` or `running`. Call its `wake()` on each `job`
event for the run, so a milestone or the run's end is read at once. The
realm server writes the run's `finish` line just after the row ends, so once
a page reads the run ended with nothing more, the follower reads once more an
interval later, which a wake doesn't shorten, and then stops; `done` settles
then. A refused read (a 4xx) stops it too, with the refusal passed to
`onError`; any other failure is tried again at the next interval. `stop()`
settles `done` at once, and a read in flight then reports neither its page
nor its failure. A finished run's log is read the same way:
its pages in turn, then the follower stops.

By hand in development, with a realm-server session token for a direct writer:

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  'http://localhost:4201/_automation-run-log?realm=http://localhost:4201/example-user/example-realm/&run=<run id>&level=warn,error'
```

### Reading a run's log in Postgres

```sql
SELECT seq, at, source, kind, level, script_line, message, data
  FROM automation_run_log WHERE run_id = '<run id>' ORDER BY seq;

-- the log's size against its cap
SELECT log_lines, log_chars, log_dropped FROM automation_runs WHERE id = '<run id>';

-- just the errors and refusals, across an automation's recent runs
SELECT l.run_id, l.at, l.kind, l.message
  FROM automation_run_log l JOIN automation_runs r ON r.id = l.run_id
 WHERE r.automation_id = '<automation card id>' AND l.level = 'error'
 ORDER BY l.at DESC LIMIT 50;
```

Deleting a run row deletes its log (`ON DELETE CASCADE`).

### Reading a run's log in Loki

Each stored line is also logged once by the realm server on the
`automation-run-log` logger, as

```
[automation-run-log] automation=<card id> run=<run id> job=<queue job id> seq=3 source=platform kind=call-api level=info status=200 ms=41 msg="callApi latest GET https://…: 200 in 41 ms, 912 bytes"
```

The tags are in the line, not Loki labels (a run id per label would be a
series per run). `job` is the queue job that owns the run's attempt
(`job_reservations.job_id` for the row's `attempt`), absent when there is
none. The tags come right after the prefix and the message is last and
JSON-quoted, but a script can print text that looks like tags, and LogQL's
`|=` and `|~` match anywhere in the line. Anchor a query on the prefix and the
tags, so it reads the tags the platform wrote. With the `tail-logs` skill:

```bash
packages/observability/scripts/tail-logs.sh --env staging --service realm-server \
  --regex '\[automation-run-log\] automation=\S+ run=<run id> ' --since 1h --no-follow
# one queue job's run
packages/observability/scripts/tail-logs.sh --env staging --service realm-server \
  --regex '\[automation-run-log\] automation=\S+ run=\S+ job=42 ' --since 1h --no-follow
```

A log that reaches its cap logs one `warn` line saying later lines are
dropped. Lines come from whichever realm-server task took the request, so
query by the run, not by one task.

### Run milestones and tasks

The script is the only source of a run's milestones and of the notable tasks inside each; the card holds no list of them, since a list kept on the card drifts from what the code does. The script declares the milestones all up front, marks each as it reaches it, and reports each notable task inside one in a few plain words:

```js
realm.progress.plan(['Fetch issues', 'Group by label', 'Write digest']);
realm.progress.milestone('Fetch issues');
// …
realm.progress.task(`Fetched ${issues.length} open issues`);
realm.progress.milestone('Group by label');
// …
realm.progress.task(
  `Grouped ${issues.length} issues under ${labels.size} labels`,
);
```

They reach the realm server as the run's `plan`, `milestone` and `task` log lines. `appendRunLog` hands each batch to `recordRunMilestones` (`packages/runtime-common/automation-run-milestones.ts`) under the run row's lock, before it checks the log's cap, so a run whose log is full still records where it got to and what it did:

| Where                                | Holds                                                                                                                                                                                                          |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `automation_runs.milestone_plan`     | the plan the script declared last (a second `plan` replaces it), at most `RUN_MILESTONE_MAX_PLAN` (50) names of `RUN_MILESTONE_MAX_NAME_CHARS` (80) characters, the surface's limits                           |
| `automation_run_milestones`          | one row per milestone the run reached, at `position` in the order reached, with `started_at` (the tab's time for the mark)                                                                                     |
| `automation_runs.milestones_dropped` | marks past `RUN_MAX_MILESTONES` (200) a run records; the run's last recorded milestone then lasts until the run ends                                                                                           |
| `automation_run_tasks`               | one row per task the run recorded, at `position` in the order reported, with `milestone_position` (the milestone the run was in), `text` (cut to `RUN_TASK_MAX_CHARS`, 200) and `reported_at` (the tab's time) |
| `automation_runs.tasks_dropped`      | tasks past `RUN_MAX_TASKS` (200) a run records, and tasks reported inside a milestone marked past `RUN_MAX_MILESTONES`                                                                                         |

A milestone lasts until the next one starts, or until the script is over: its commit begins (`script_ended_at`, which the run task sets before it asks any realm to commit), or the run ends without one (`finished_at`). The commit's time belongs to no milestone, whether a realm commits it, refuses it before the run claims it, or the claim is released. A row without `script_ended_at` reads `commit_started_at` in its place. A milestone the plan doesn't name is recorded like any other and reads as unplanned; one marked twice is two rows. A task belongs to the milestone the run is in when the script reports the task. The surface throws on a task before the script's first milestone, so the realm server ignores one that arrives anyway. An attempt that takes a run from another attempt (`startAutomationRunAttempt`, before the commit is claimed) clears the run's plan, milestones and tasks, since the script runs again from its start.

`realm.progress.count(done, total)` records nothing. The surface keeps the method, so a script written for counts runs on, and the run's first call logs one `warn` console line that names `realm.progress.task`. A `count` line from a tab whose host still sends one is stored in the log and recorded on no milestone.

A realm server that reads no `task` line, or no `transform` line, refuses a whole batch that carries one with a 400. A deploy publishes the host before the realm servers roll, so a tab can reach such a server mid-rollout. `RunLogSink` then sends the batch again without its `transform` line, and then without its tasks if the realm server refuses it again, and the run's later batches leave out each kind the realm server refused, so the run's milestones and console lines still land.

**Reading them.** `readRunMilestones(dbAdapter, runId)` answers a run's `plan`, its `milestones` in order (`name`, `planned`, `startedAt`, `endedAt`, `ms`, and `tasks`, each `{ text, at }` in the order reported), `current` (the milestone a running run is in; none while the run commits), `commitStarted` (the run's script is over and its commit has begun; it stays set once the run ends), `ahead` (the plan's milestones it hasn't reached), `failedIn` (for a run that ended with an error, the milestone it was in; none when the run failed in its commit, before or after claiming it), `dropped` and `tasksDropped`. `readLastRunMilestones(dbAdapter, automationId)` answers the same for the automation's last run that started and has ended, leaving Previews out: what the card shows, through `_automation-status`'s `lastRun`. `readRunMilestonesFor` reads a page of runs in three queries.

```sql
SELECT m.position, m.name, m.started_at, t.text, t.reported_at
  FROM automation_run_milestones m
  LEFT JOIN automation_run_tasks t
    ON t.run_id = m.run_id AND t.milestone_position = m.position
 WHERE m.run_id = '<run id>' ORDER BY m.position, t.position;
```

**Live tasks.** A `/_run-log` request that records a milestone or a task sends one `job` realm event (_The `job` realm event_), which the card's Runs section and Run milestones section answer by reading the run again. The tab sends a run's lines in batches, at most one a second unless a batch fills (`RUN_LOG_FLUSH_INTERVAL_MS`, `RUN_LOG_MAX_BATCH_LINES`), so a script that reports many tasks quickly costs one event a batch. The realm event line also merges a run's queued `job` event into the run's newer one (`coalesce` in `realm-event-dispatcher.ts`), and `RUN_MAX_TASKS` bounds how many requests record a task at all.

**Telemetry.** As a run ends (`finishAutomationRun`, `abandonAutomationRun`, `cancelAutomationRun`), `closeRunMilestones` writes each of its milestones once to the `boxel:automation-milestones` channel: one JSON line with `automation`, `realm`, `run`, `job` (the run's queue job, when it had one), `outcome`, `errorReason`, `milestone`, `position`, `planned`, `ms`, `tasks` (how many the run recorded in the milestone) and `failedHere`, the numbers flat so LogQL can `unwrap` them. `outcome` is the run's state as it ended, so a `commit-interrupted` run whose batch landed afterwards reads `error` there and `complete` on its row:

```bash
packages/observability/scripts/tail-logs.sh --env staging --service realm-server \
  --regex '"channel":"boxel:automation-milestones"' --since 1d --no-follow
```

Every boundary a run crosses (enqueue, claim, admission, the tab, the
commit, the finish, the index pass, each charge) is also one line on the
`boxel:automation-runs` channel, tagged with the run's ids; the
`automation-diagnostics` skill reads them.

## The `job` realm event

A run that moves sends a `job` realm event. The run moves when its state, its
step or its run milestone changes. The event is `JobEventContent` in
`packages/base/matrix-event.gts`:

```json
{
  "eventName": "job",
  "runId": "<automation_runs id>",
  "automation": "<the automation card's id, in RRI form>",
  "state": "running",
  "step": "script",
  "milestone": "Write digest",
  "realmURL": "<the run's realm's URL>"
}
```

- **`step`** is `admission`, `script` or `commit`, read from the run row by
  `automationRunStep`. `script_ended_at` (or `commit_started_at`) set means
  `commit`, so a commit a realm refused before the claim reads as failed at
  `commit`, not in the script. `admitted_at`
  set means `script`. `started_at` set means `admission`. A run no attempt has
  started has no step (`null`). An ended run keeps the step it got to, so a
  run that admission refused reads `error` at `admission`. An attempt that
  takes a run over from another clears `admitted_at`, so the retry's own
  admission reads as `admission` again. A run between passes on batched AI
  reads `script`: a `waiting` run, and a `pending` run that has waited on a
  batch (`overlay_base_attempt` set) with its next pass queued.
- **`milestone`** is the name of the run's last `automation_run_milestones`
  row, or `null` before its first. A `/_run-log` request that records a
  task inside a milestone sends the event too, with the same `milestone`, so
  a subscriber reads the run again and shows the new tasks: one event a
  request, however many tasks the request carries, and the realm event line
  merges a run's queued events.
- **`automation`** is the card's identifier in RRI form (ADR 002 §1.3), the
  spelling the card's own id has, so a card matches the event against its id.
- **No person is in it.** Who the run acts as, who canceled it, and its error
  reason and message aren't in the event. A subscriber reads them from a route
  that checks who is asking (ADR 011).

### Who receives it

`Realm.broadcastJobEvent` sends the event only to the session rooms of the
direct writers of the run's realm, the run row's `realm`
(`fetchDirectWriters`), with that realm's URL as `realmURL`. A realm the
automation's card gives `write` reports the changes it makes to the run, its
end at the `writes` cap or for a person no longer a direct writer and its part
of the run's commit, the same way: the event goes to the automation's realm,
through that realm's place in the process's line of events, without that realm
being mounted. It hands the adapter a
`RealmEventDelivery.refresh`, which the node adapter asks when the event
reaches the head of the realm's line of events (`realm-event-dispatcher.ts`):
the run's event and the writers are read again then, so an event that waited
behind others goes out with the run as it is and only to the writers there
are when it is sent. It never goes into the realm's own event room, and never to a reader, a `*` or
`users` row, a policy grant or a bot account. A realm with no direct writer
sends it nowhere. Every route into delivery leads there:
`Realm.broadcastEvent` (the worker's bridge) and the realm's private
broadcast both hand any `job` event to it. A writer without a session room
receives nothing, as with every narrowed realm event.

### Who reports a change

Each process reports through a `ReportRunChange` (`runId => Promise<void>`)
that reads the row (`readJobEvent`) and sends the event. Within one realm
server process the events go out in order, each read as it is sent. A worker's
reports reach whichever realm server answers its request, so events from
different processes can still arrive out of order: a subscriber treats the
event as a cue to read the run again. A report never rejects. A failed one is
logged as `could not send the job event for automation run …`.

| Change                                           | Reported by                                                                                                                                                                               |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A trigger's run is created (pending)             | the `automation-tick` task                                                                                                                                                                |
| Preview or Run now creates its run               | `startAutomationPreview` / `startAutomationRunNow`, given `reportRunChange` in their options                                                                                              |
| An attempt starts the run, admits it, or ends it | `runAutomationAttempt` (`AutomationAttemptContext.reportRunChange`, built in the `run-command` task), and when its script ends and its commit begins                                      |
| A milestone is reached, or a task reported       | the realm's `/_run-log` route, once a request, when `appendRunLog` reports `milestones > 0` or `tasks > 0`                                                                                |
| The commit is claimed, released or lands         | the realm's `/_run-commit` route                                                                                                                                                          |
| A call ends the run at a cap                     | `endRunAtCap` (the realm's `callApi` meter; the request forwarder for AI requests)                                                                                                        |
| A pause, remove or cancel ends runs              | `withRunCancels` and `cancelAutomationRunFor`, given `reportRunChange` (`AutomationActorOptions`, `AutomationSyncOptions`, or a trailing argument); archiving and the index hook pass one |

A worker holds no Matrix client. `taskRunChangeReporter` hands its event to
`reportRealmEvent`, and the realm server's `/_worker-request` delivers it
through `Realm.broadcastEvent`. A route that serves no single realm (the
request forwarder, archiving) uses `realmServerRunChangeReporter`
(`realm-server/lib/run-change-reporter.ts`), which finds the run's realm
through the reconciler. **New code that moves a run** reports it the same way.
A lifecycle function that takes `AutomationActorOptions` reports when its
caller passes `reportRunChange`. A route that serves one of them passes the
realm's `reportRunChange`.

### Watching it

In the host, subscribe to the realm's events the way other realm-event
consumers do. Skip any event whose `eventName` isn't `'job'`, then match
`automation` (or `runId`) and read the run again. For an automation card,
read `GET <realm>/_automation-status`. For a run, read its report. For a
run's log, wake the run's `followAutomationRunLog` (see _How the console
reads a run's log_). The
event is a cue to re-read, not the run's record. Missing one is harmless,
because the next change sends another, and a subscriber that comes back reads
the run afresh anyway.

To see the events locally, read the direct writer's session room
(`users.session_room_id`) in Synapse. The event type is
`app.boxel.realm-event`, with `content.eventName = "job"`. If a writer gets
nothing, check that they hold a `write` row of their own in
`realm_user_permissions` and aren't a bot account (`isBotAccount`), and that
`users.session_room_id` is set.

## The `automation` realm event

A change to an automation's own row sends an `automation` realm event: a
direct writer switches it on, pauses, resumes or removes it; something pauses
it without a person (a raised cap, the payer losing access, its runs failing
repeatedly, archiving the realm); its card is deleted or stops adopting from `Automation`, which removes
the row; or its state moves between active, waiting for credits and done. The
event is `AutomationEventContent` in `packages/base/matrix-event.gts`:

```json
{
  "eventName": "automation",
  "automation": "<the automation card's id, in RRI form>",
  "realmURL": "<the realm's URL>"
}
```

It is its own event rather than a `job` event with no run. A `job` event
describes a run: its `runId`, its run state, its step and its milestone. None
of those exist for a change to the row, and a subscriber that reads a run on
every `job` event would have to learn to skip run-less ones. The `automation`
event carries no state of its own, only the automation, so it can't go stale
behind another event: a subscriber reads the automation again on it
(`GET <realm>/_automation-status`). A change that cancels runs (a pause, a
remove) sends a `job` event for each run and one `automation` event.

### Who receives it, who reports it

It goes to the automation's realm's direct writers, as a `job` event goes to
its run's realm's: `Realm.broadcastAutomationEvent` sends it to the session
rooms of the sending realm's direct writers alone, read again as it is
sent, never into the realm's own room. `Realm.broadcastEvent` (the worker's
bridge) and the realm's private broadcast route any `automation` event there.

Every function that changes the row takes `AutomationReporters`
(`reportRunChange`, `reportAutomationChange`) and reports once its
transaction has committed. `withChanges` in `automations.ts` collects the
canceled runs and the changed automations, so a transaction the database
retries reports once. A `ReportAutomationChange` (`automation-change-events.ts`)
takes the automation's id and realm, since a removed automation has no row to
read them from, and never rejects; a failed report is logged as
`could not send the automation event for …`.

| Change                                                                                                                                                                             | Reported by                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Switch-on, pause, resume, remove                                                                                                                                                   | `switchOnAutomation`, `pauseAutomation`, `resumeAutomation`, `removeAutomation`, given the reporter                                                                       |
| The payer losing access                                                                                                                                                            | `checkAutomationPayer`, `pauseForPayerLostAccess`, from the run's admission (`AdmissionContext.reportAutomationChange`)                                                   |
| A move into or out of waiting for credits                                                                                                                                          | `setAutomationWaitingForCredits`, from the run's admission (`AdmissionContext.reportAutomationChange`)                                                                    |
| Archiving the realm                                                                                                                                                                | `pauseRealmAutomations`, from the archive handler (`realmServerAutomationChangeReporter`)                                                                                 |
| Its runs failing repeatedly                                                                                                                                                        | `pauseAfterRepeatedFailures`, from `runAutomationAttempt` (`AutomationAttemptContext.reportAutomationChange`)                                                             |
| Its runs creating too many files                                                                                                                                                   | `pauseForTooManyFiles`, from `runAutomationAttempt` (`AutomationAttemptContext.reportAutomationChange`)                                                                   |
| The card's index hook removes it, pauses it for a raised cap, batched AI or a changed webhook, lifts an invalid-declaration pause or updates its problems, or makes it done/active | `syncAutomationWithCard`, from `syncAutomationsAfterIndex` in the indexing tasks. `checkAutomationCaps` pauses the same way and reports to a caller that passes reporters |
| The tick makes it done, or moves its next run without starting a run (every due slot joined a pending run)                                                                         | `tickAutomations` (`AutomationTickOptions.reportAutomationChange`)                                                                                                        |
| The tick or reconcile pauses it for an invalid declaration                                                                                                                         | `pauseForInvalidDeclaration`, from `tickAutomations` (`AutomationTickOptions.reportAutomationChange` and `reportRunChange`, which reconcile passes through too)           |

A sync that leaves the state as it was reports nothing: its new next run
follows a card edit, which the card's `index` event already announces. A tick
that starts a run and leaves the state as it was reports nothing either, since
the run's `job` event announces it. A worker reports through
`taskAutomationChangeReporter`, which hands the event to `reportRealmEvent`.
A realm route that changes a row passes `Realm.reportAutomationChange`. **New
code that changes an automation's state** (a new pause reason, say) reports
the automation the same way once its change commits.

### Watching it

Subscribe to the realm's events, skip any event whose `eventName` isn't
`'automation'` (or `'job'`, when runs matter too), match `automation` against
the card's id, and read `_automation-status` again. The catalog `Automation`
card's status does this, and so should anything that lists a realm's
automations. To see it locally, read a direct writer's session room in
Synapse for `app.boxel.realm-event` with `content.eventName = "automation"`.

## The automations console

The automations console is the realm config's **Automations** section, where a realm's direct writers see every automation in the realm. There is no separate console surface: "the console" means this section. It lives in `packages/base/realm-automations.gts` (`RealmAutomations`, the default export), which the realm config card's isolated view (`packages/base/realm-config.gts`) renders last.

- **Each automation is the Automation card's own fitted view** (the catalog's `automation/automation.gts`), loaded through the card context's `getCard` and rendered in a slot as wide as the section and 105px tall. At that size the fitted view shows the state chip, the first trigger, the next run in the viewer's own time, the last result, the run's milestones as a vertical timeline that fits the space, the payer, this month's spend against the monthly cap, and any limit the automation is near or at. A card that doesn't load (a switched-on automation whose card the index lacks, say) falls back to a one-line summary from the route: name, state chip, and the next run, the milestone a run is in, or why Boxel paused the automation.
- **A click on an automation**, or Enter on its row, opens the card's isolated view (`ShowCardTool`).
- **Show, Sort and paging.** A row of filter chips above the list shows All, Running now (a `currentRun`), Needs attention (a `notice` for the viewer), Paused (state `paused`) or Failed (`lastResult` `error`), each with its count. Sort orders the automations by Most recently run (the running run's `currentRun.startedAt`, else `lastFinishedAt`; the default), Soonest next run (`nextRun`) or Most recently changed (`lastChangedAt`); automations with no value for the sort go last, by name. The list shows 10 automations a page, under a range line such as "1–10 of 14, most recently run first". The section reads the list again on every `job` event and sorts it again while the reader is on the first page or the list fits on one page. Once the reader pages past the first page, it keeps the order the first page showed last until the reader changes Sort or Show or goes back to the first page, so a run that starts doesn't move its automation onto a page the reader already read; an automation listed since then follows the others. Show and Sort sit in a Pret UI `LayoutControl`: as the section narrows, Show keeps its first chips and the chosen one behind `+N` (FilterChips' `@display='few'`) and Sort drops its visible label and then shows only its icon; at the narrowest, Sort folds into the row's ⋯ menu before Show does, since the range line already names the order. A filter that matches nothing shows an empty state with Clear filter. Revealing an automation (a notice's Show, or opening the console from a card) clears a filter that hides it, then turns to the page that holds its row.
- **New automation** calls the stack's `createCard` (the realm config passes its `@createCard` down), which makes the Automation in the store, with no round trip through the realm's index, and opens it in its edit view in the realm config's own stack. The edit view fills the default caps on a card that has none, and the person names the automation there. The button shows only where the realm config has a `createCard`.

The section renders only once the route answers, and only when it answers that the viewer is a direct writer; anyone else sees no section at all. It reads `GET <realm>/_automations` through the host's `authed-fetch` tool, and reads the route again on every `job`, `automation` and `index` realm event for the realm (a burst reads the route once), since a run moving, a change to a row and a card edit each change the list.

### The list route

`GET <realm>/_automations` (`answerAutomationList` in `packages/runtime-common/automation-list.ts`, loaded on first use like `automation-status.ts`) takes the realm ACL's outcome as the status route does (see _The card's view and the status route_ for who is refused), then lists automations only to a direct writer (`isDirectWriter`, asked of `automationViewer`'s session). Anyone else the realm admits, a caller its policy is handed included, gets HTTP 200 with `{ data: [], meta: { directWriter: false } }`, not a 403: any 401 or 403 that comes back through `authedFetch` makes the host's `authErrorEventMiddleware` send a `boxel-auth-error` event, and the guards that listen for it (the prerender routes, and `CardPrerender`, which the app mounts only under `isTesting()`) fail the loads in flight. The realm config asks while it renders, so a refusal failed the config card's other loads in the in-page test indexer; in a person's browser nothing listens. A direct writer gets `no-store` `{ data: [<automation-summary>], meta: { directWriter: true } }`, ordered by name. It holds one resource per automation card the index holds (`IndexQueryEngine.getInstanceSourcesOfType` with the `automationRef` key the declaration reader requires), switched on or not, plus any switched-on automation whose card doesn't read from the index, listed from the row with a null `title` and each trigger the row counted. Each resource's `id` is the card's URL, and its attributes are:

| Attribute                            | Holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`                              | the card's `cardInfo.name`, or null                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `switchedOn`, `state`, `pauseReason` | from the row; `state` and `pauseReason` are null when the automation isn't switched on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `triggers`                           | each trigger as the card declares it: `label`, `kind`, and the kind's fields (`expression` and `timeZone`; `date`, `time` and `timeZone`; `webhookPath`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `nextRun`                            | the row's next run as an ISO time; null when none is left, or when the automation isn't switched on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `payer`, `viewerIsPayer`             | the payer's Matrix id only when the viewer is the payer or shares a realm grant with the payer (ADR 011 §1.2), else null                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `monthlyCredits`                     | the monthly cap the payer agreed to (the caps snapshot) when switched on, the card's otherwise                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `spentThisMonth`                     | what the automation was charged this UTC month across every charge kind that names it: `automationCreditsSince` in `automation-spend.ts`, the sum the monthly cap's admission check compares, so the figure a viewer reads is the one the cap counts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `lastResult`, `lastFinishedAt`       | the automation's last run that started and ended, leaving out Previews                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `lastChangedAt`                      | when the card last changed, the index's `lastModified` for it as an ISO time; null when the index holds no readable card                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `currentRun`                         | the run in progress, leaving out a Preview (the run running, or else a run whose next pass is queued after batched AI, or else a run waiting for batched AI): `runId`, `startedAt`, `milestone` (the run milestone the script last reported, or null before the first) `task` (the last task the script reported inside that milestone, or null), `committing` (the run's script has ended and its commit has started) `waiting` (the run is between passes on batched AI in `milestone`; the console's chip and line say _Waiting for batched AI_, not _Running_, while the automation is active or done, and the automation's state otherwise) and `goingOn` (the run's wait is over and its next pass is queued, so `waiting` too; the chip says _Resuming_ and the line _Resuming in “milestone”_, with no deadline line); null when nothing runs |
| `openBatches`                        | the automation's open batches of AI requests, counted as the status route's `openBatches` counts them (`readOpenAIBatchCounts`, one query for the whole list): `{ count, nextDeadline }`, or null when there are none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Host tests mount a virtual-network handler that answers the route (`tests/acceptance/realm-automations-test.gts`), since an in-browser test realm has no `automations` table.

## Automation notices

A notice tells the people who can fix it that an automation stopped doing its job, and what fixes it. `automationNotices` in `packages/runtime-common/automation-notices.ts` reads it from what the automation's row and runs already record; nothing stores a notice. So a notice stands once per problem, however many runs the problem refuses, and ends the moment its problem is fixed. They are the payer's side and the realm's: the key owners other than the payer whom a waiting automation asks to approve or share a key hear through _Key approval notices_ (stored, on the API Keys badge) instead. Each automation has at most one, the first of these that applies:

| The automation                                                                                                                             | `reason`                                                                                                   | Who it is for (`audience`)                                                                | What ends it                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Paused with `repeated-failures` (with the last failed run, and the credential's fix when that run ended on a rejected credential)          | `repeated-failures`                                                                                        | the payer                                                                                 | a resume                                                                       |
| Paused with `too-many-files`                                                                                                               | `too-many-files`                                                                                           | the payer                                                                                 | a resume; the next run to end pauses it again while its files are past a limit |
| Paused with `payer-lost-access` (the payer lost direct write, the payer's sessions were revoked, or the account can't sign in)             | `payer-lost-access`                                                                                        | every direct writer, the payer included while the payer still writes the realm directly   | a resume, which makes the resumer the payer                                    |
| Paused with `caps-raised`, `batched-ai-enabled`, `webhook-changed` or `invalid-declaration`                                                | the pause reason                                                                                           | the payer                                                                                 | a resume, or the index hook lifting an `invalid-declaration` pause             |
| Paused with `webhook-owner-lost-access`                                                                                                    | `webhook-owner-lost-access`                                                                                | every direct writer                                                                       | a resume                                                                       |
| Waiting for key approval, put there by its latest run of its own, refused for a key approval (the operation from the run's admission line) | `binding-not-approved`, `binding-needs-reapproval`, `share-suspended` or `key-approval-ended`              | the payer; every direct writer for `share-suspended`                                      | the last approval landing, which makes the automation active again             |
| Waiting for key approval from its switch-on or an edit                                                                                     | `waiting-for-key-approval`                                                                                 | the payer                                                                                 | the same                                                                       |
| Waiting for credits                                                                                                                        | `waiting-for-credits`                                                                                      | the payer                                                                                 | a run admitted, which makes the automation active again                        |
| Its latest run of its own ended `credential-rejected` and the credential is still broken                                                   | `credential-rejected`, with `credential` the fix (`reconnect`, `connect-again`, `fix-client`, `fix-share`) | the payer; the OAuth client's owner for `fix-client`; every direct writer for `fix-share` | the credential fixed, or a later run of its own that gets past it              |

A pause a direct writer asked for (`requested`) or the realm's archiving raises none: the person who did it knows. "Its latest run of its own" is its latest run that ended complete or as an error since its switch-on or last resume (`scheduled_since`), leaving out Previews, Run nows and canceled runs (`readLatestOwnRuns`), so a run from before a remove and a later switch-on never raises one. A key refusal names its operation only when it finished after the row last changed (`updated_at`): admission moves the row into the wait before the run ends, so a refusal from an earlier wait, whose operation may be approved by now, falls back to the generic `waiting-for-key-approval`. The operation comes from the run's `admission` log line, whose `data` carries `operation`, `targetModule` and `targetName` when the realm refused a declared operation, and `shareId` when a share refused it: the realm's `/_run-admission` answer names the share (`refusal.shareId`, from `subjectOfRefusal`). A `share-suspended` notice carries that share as `shareId`, and every other notice carries `shareId: null`. Whether a rejected credential is still broken is the realm server's to say: `CallApiSender.automationCredentialNotices`, which `lib/automation-credential-notices.ts` implements from the key, its OAuth client and its share as they are now. A sender without it (a published realm) raises no credential notice.

**Who sees one.** Only the realm's direct writers, and only about automations in realms they write directly. Every notice carries `forViewer`, whether the viewer is someone it is for; the console's call to action, the card's notice and the badges show only those. A client owner who doesn't write the realm directly is told nothing here.

**Where it shows.**

- `_automations` and `_automation-status` carry each automation's `notice` (or null) for the viewer.
- The console (`realm-automations.gts`) lists every notice for the viewer in a call to action above the automations, each with a Show button that scrolls the automation's row into view and marks it, and a Needs attention chip on a row whose card doesn't load. The copy is `automationNoticeText`, which builds a pause's sentence from the console's own `PAUSED_BECAUSE`; the catalog card imports it too.
- The Automation card's isolated view shows the notice above Status with the fix, through the host's `open-secure-window` tool: a key approval opens `approve` on the automation itself (`automation`), which is what ends the wait; a connection the vendor no longer accepts opens `connect` with `reconnect` (the key id), which signs that connection in again; a connection whose app was deleted opens `connect` on the realm; a broken share, and a `share-suspended` notice that names its share, open `swap-key` on that share (the button reads Replace the shared key), where a realm administrator replaces the share's key with one of their own or resumes a share a realm administrator suspended; a `share-suspended` notice with no `shareId` offers no button. A notice about a run has Show the run, which opens the run's own card (_A run's card_). A failure to open the window says so in the notice. The card's fitted and embedded views mark the icon with a Pret UI `Indicator`.
- `GET /_automation-notices` (a realm-server route, the session's own user) lists the user's notices with `forViewer` across every realm they write directly, from their own permission rows, a few realms at a time. The host's `automation-notices` service reads it when a session starts, on every `automation` realm event and every `job` event for a run that ended (a direct writer's session room carries them for every realm they write directly; `MessageService.onEveryRealmEvent`), and when the user comes back from the secure window. The dashboard shows the count on the workspace's icon (seen only; the workspace's button is described by the count), and under the menu's Realm Settings item.

To see why a notice stands, read the row (`state`, `pause_reason`, `scheduled_since`, `updated_at`) and the latest run of its own:

```sql
SELECT r.id, r.state, r.error_reason, r.error_message, r.finished_at, l.data
  FROM automation_runs r
  JOIN automations a ON a.automation_id = r.automation_id
  LEFT JOIN automation_run_log l ON l.run_id = r.id AND l.kind = 'admission'
 WHERE r.automation_id = '<automation card id>'
   AND r.finished_at IS NOT NULL AND r.state IN ('complete', 'error')
   AND NOT r.dry_run AND r.trigger <> 'manual'
   AND r.created_at >= a.scheduled_since
 ORDER BY r.finished_at DESC LIMIT 1;
```

## The run list

The Automation card's isolated view lists the automation's runs in a **Runs** section, for the realm's direct writers alone. The section starts closed, with the number of runs beside its title, so a long history doesn't bury the rest of the card. Open, it shows one page of 20 runs, newest first, with a pager when there are more. A run is listed from the moment a trigger fires, or someone previews or runs the automation by hand. Each row has what started the run, the run's state, how far the run got through the script's milestones (the milestone a running run is in with the last task the script reported there, the one a failed run failed in), and why a run that didn't complete ended as it did. A row's **View**, a click on the row, or Enter on the focused row opens the run as its own card on the stack (_A run's card_), which holds the run's timeline (_A run's timeline_): the run's steps and milestones, its log, calls, writes and cost. A row never opens in place. A running run's new tasks show without a reload: each `/_run-log` request that records a task sends one `job` event (_Run milestones and tasks_). A waiting run says what it waits for: the automation's running run (an automation's runs go one at a time) or, with none running, a Boxel worker. A run in its admission checks says so. A slot of a schedule that joined a run before the run started (_skipped_, _The tick_) shows as its own row above that run, naming the run. The section reads `GET <realm>/_automation-runs` through the host's `authed-fetch` tool, and reads the page shown again on every `job` and `automation` realm event naming the automation.

### The run list route

```
GET <realm>/_automation-runs?automation=<card URL>&page=<n>&limit=<n>
GET <realm>/_automation-runs?automation=<card URL>&run=<run id>&limit=<n>
```

With `run`, the route answers the page that lists that run in place of `page` (`pageOfAutomationRun`), or page 1 when the automation has no such run; the card reads a run another run links to this way, wherever the run sits in the list.

`answerAutomationRunList` in `packages/runtime-common/automation-run-list.ts`, loaded on first use like `automation-status.ts`, takes the realm ACL's outcome as the status route does, then lists runs only to a direct writer, the same way `_automations` does: anyone else the realm admits, a caller its policy is handed included, gets HTTP 200 with `{ data: [], meta: { directWriter: false } }`, and a caller the ACL refuses whom no policy judges gets its 401 or 403. Only a direct writer's request is checked: a missing `automation`, one outside the realm, a `page` that isn't a whole number from 1, or a `limit` that isn't a whole number from 1 to `AUTOMATION_RUN_LIST_MAX_LIMIT` (100) is 400. A page holds `AUTOMATION_RUN_LIST_DEFAULT_LIMIT` (20) runs when `limit` is absent, and `page` defaults to 1.

A direct writer gets `no-store` `{ data: [<automation-run-item>], meta: { directWriter: true, page, pages, total } }`. The runs are all of the automation's `automation_runs` rows, Previews and Run nows included, ordered by `created_at` then `id`, newest first (`listAutomationRuns` in `automation-runs.ts`, through the `(automation_id, created_at)` index). `total` counts those runs, and `pages` is how many pages they fill, at least 1; a page past the last is empty. Each resource's `id` is the run's id, and its attributes are:

| Attribute                                           | Holds                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `startedBy`                                         | `trigger`, `preview` or `run-now` (a `manual` run, told apart by `dry_run`)                                                                                                                                                                                                                                                                |
| `trigger`, `slot`                                   | the trigger's label and the slot it fired for (a scheduled instant, or a webhook delivery's id); both null for a Preview or Run now, whose slot is a click's id                                                                                                                                                                            |
| `state`, `step`                                     | the run's state, and the step it is in or got to (`automationRunStep`): an `error` at `admission` is a run admission refused, whose script never started; null before any attempt starts                                                                                                                                                   |
| `errorReason`, `errorMessage`                       | the row's error code and detail, any Matrix id the viewer may not see replaced by "someone". A run a pause canceled without a person asking carries the pause's reason                                                                                                                                                                     |
| `scriptLine`                                        | for a `script-error`, the line the error points at; `errorMessage` then holds the script's message alone (`scriptErrorText` writes the two together on the row, `scriptErrorLine` reads them apart)                                                                                                                                        |
| `cap`                                               | for a `hit-a-cap` run, the cap it reached by the caps' own names (`writes`, `aiCredits`, …); `capErrorText` writes the row's message and `capInErrorText` reads the cap back                                                                                                                                                               |
| `canceledBy`, `canceledByAPerson`, `viewerCanceled` | who canceled the run under ADR 011 §1.2 (`shownIdentity` in `automation-identities.ts`), and the booleans that say as much as the viewer may know when the id is hidden                                                                                                                                                                    |
| `actsAs`, `viewerIsActsAs`                          | who the run acts as, under the same rule                                                                                                                                                                                                                                                                                                   |
| `createdAt`, `startedAt`, `finishedAt`              | ISO times                                                                                                                                                                                                                                                                                                                                  |
| `joined`                                            | the slots that joined the run, each `{ trigger, slot, at }`, read from the run's `trigger` log lines with `data.skipped` (_The tick_). A line the log's cap refused leaves its slot out                                                                                                                                                    |
| `milestones`                                        | the run's `RunMilestones` (`readRunMilestones`, _Run milestones and tasks_): the plan, each milestone reached with its tasks, the `current` one of a running run and the one a failed run `failedIn`                                                                                                                                       |
| `waitingFor`                                        | for a `pending` run, what it waits for: `{ kind: 'run', runId, startedBy, trigger, slot, state }`, the automation's running run, or `{ kind: 'worker' }` when none runs; null for any other run. Only the running run is named: the queue orders an automation's waiting runs by their jobs, and a re-queued job can sit behind newer runs |

How the card words each ending, each with what fixes it: `script-error` names the line; `timed-out` and `hit-a-cap` say Boxel stopped the run at the limit (naming the cap from `cap`); each refusal in _Admission_'s table says Boxel didn't start the run and who does what about it; any other admission refusal is an outside service Boxel couldn't use; a cancel names who canceled it, or the pause that canceled it. Milestones come from `readRunMilestonesFor`, two queries for the whole page.

By hand in development, with a realm token for a direct writer:

```bash
curl -s -H "Authorization: Bearer $REALM_TOKEN" -H 'Accept: application/json' \
  'http://localhost:4201/example-user/example-realm/_automation-runs?automation=http://localhost:4201/example-user/example-realm/automations/nightly&page=2&limit=5'
```

Host tests mount a virtual-network handler that answers the route (`tests/acceptance/automation-view-runs-test.gts`), since an in-browser test realm has no `automation_runs` table.

### A run's card

Each run is a card of its own, `AutomationRun` in the catalog's `automation/automation.gts`, which opens on the stack over its automation (in code mode, in the preview). The realm serves it at `<realm>_automation-runs/<run id>` as `application/vnd.card+json`, built from the run's `automation_runs` row rather than from a file (`answerAutomationRunCard` in `automation-run-list.ts`): `attributes` carry `runId` and the title the card shows, as `cardInfo.name`, and the `automation` relationship links the automation card. The title names the run as the run list does (Preview, Run now, Batched AI follow-up for a `batch` run of an automation whose card declares no `batch` trigger, Unnamed trigger, or the trigger's label), then "run" and when it ran, in UTC: a schedule's slot, otherwise when the run was made (`nightly run, 2030-01-01 08:30 UTC`). The server doesn't know the viewer's time zone; the card's view shows the run's times in it. `cardTitle` is computed from the name. Only a direct writer of the realm is served one; anyone else, a run of another realm, no such run and an id that isn't a UUID all answer 404, never 401 or 403, for the reason the run list gives. The answer is `no-store`.

The read is the realm procedure `readAutomationRunCard` (`realm-procedures/procedures/read-automation-run-card.ts`, descriptor `automation-run-card.read`, ADR 055), registered with `serve` before the realm's card read, which would otherwise claim the path. It consumes the ACL's coarse outcome as the other automation routes do, and finds its viewer as `_automation-status` does: a declined call, a caller that isn't a user, a diagnostic or realm-authority session, and a revoked session have none. The same procedure answers `/mcp`'s card read of a URL under `_automation-runs/` (`mcp-realm-access.ts`), and an OAuth access token whose resource maps the realm's reads may read it (`TAB_READ_ROUTES` in the OAuth provider's `registry.ts`), as it reads the run list.

A run records what happened, so nobody edits one. Every write surface refuses `_automation-runs/` as it refuses `_capture/` (`reservedPathReason` in `paths.ts`, read by the realm's `reservedWriteDestination`, a batch's `assertWritesAllowed` and a revert's `planRestore`), so no stored file can collide with a run's card. The host's `canEditCard` and `canDeleteCard` answer false for a card under it, whatever the viewer may write, so the stack offers no edit button and no Delete, and the store never saves one (`useEphemeralState`), so a field set in the card's own state can't send a write the realm would refuse. The card's own menu (`[getMenuItems]` on `AutomationRun`) keeps only Copy Card URL from the default items: Copy as Markdown reads a prerendered rendering no run has, and pinning, the standard view and New Card of This Type don't apply to a record.

The card's view reads the run from the run list, asking for the page that lists the run on every read (`automationRuns` with `run`), so it stays live on the same `job` and `automation` events, and shows the run's summary (what started it, its state, why it ended, Cancel run while it may be canceled) over the run's timeline. Every other link to a run opens its card through `@viewCard`: a notice's, an open batch's and a stored file's Show the run, the run a Preview or Run now just started, and a replaced Preview's Show the later Preview.

### A run's timeline

A run's card shows the run's timeline (`RunDetail` in the catalog's `automation/automation.gts`), live while the run goes. Reading it top to bottom:

1. **One serial timeline** (Pret UI `Timeline`): **Admission**, then the script's milestones in the order the script runs them, then **Commit**. Each row is marked done, running, failed here, stopped here or not started from the listed run's `state`, `step` and milestones (_The `job` realm event_ says how `step` is read). The script's milestones stand for the script: a **Script** row shows only when the run has no milestones, saying the script reported none, or marking where a run failed or stopped before its first milestone. A step another part of a run needs goes into `RUN_STEPS` between the script and the commit; the batches a batched run waits on are that case.
2. **Times on the timeline**, every one in the viewer's own time zone (`runClock`), which one muted line at the top of the opened run names, so no time repeats the zone. Admission says when the run started and how long the run waited (the listed run's `createdAt` to `startedAt`); each milestone, how long the milestone took or has run; the commit, how long the commit took (`timings.commitMs`). The row where an ended run ended (the commit, or the milestone or step the run failed or stopped in) adds when the run finished or ended and how long the run took in all. A Preview that completes marks the commit **Skipped**, since a Preview saves nothing. A run that ended with no attempt ever started (canceled while waiting, or ended as `job-lost`) has no `step`; its Admission reads stopped or failed, saying the run ended before Boxel started the run. Each milestone also says how long the milestone took on the automation's run before this one ("Last run took …"), read from one run: the next older run on the page shown that started and ended, isn't a Preview, and isn't a run admission refused (which never ran the script), matched by name. The ones still ahead say so too.
3. **Five tabs**:
   - **Log**: the run's log lines, oldest first, with the latest 200 shown and a button that shows 500 earlier ones at a time, each with its time, level, where the line came from (the script, or Boxel for a platform line), the message and the script line it points at. A segmented control picks the least severe level to show (Errors, Warnings, Info, All), and each choice shows that level and every more severe one, as log filters do; each option counts the lines it shows. The report's `log.byLevel` counts only lines that store a level, while the route's `level` filter reads a line with none as `info`, so the card counts info as `log.lines` less the log, warn and error counts. Changing the level reads the log again from the start with `level` set to that level and the more severe ones. The lines the log's cap refused (`dropped`) are counted above the lines.
   - **Calls**: the run's `callApi` calls (operation, method and masked destination, the vendor's status or `Refused` / `Failed` when the call has a `code` instead, time to the millisecond and size) and the AI requests it resolved (model, status, the tokens read and written, time). The `resolve` log line carries `inputTokens` and `outputTokens` from the provider's `usage` (`tokensOf` in `handle-request-forward.ts`), and the report serves them; the line records no cost, in its message or its `data`, and no console route serves one (ADR 049 §1.4): an end user sees what AI costs only as the credits Boxel charged, on the Cost tab. A transform runs in the tab, so no platform line logs it; the Log tab shows the run's one `transform` line.
   - **Writes**: the files a complete Preview staged with their sizes, or the paths a Run now or a trigger's run saved; a Preview a later Preview replaced says so and links the later Preview (_How the card shows a Preview_). A run whose log reached the cap before the commit line counts the files and names none.
   - **Cost**: an itemized receipt (Pret UI `StatementTable`), one line per charge kind (`run`, `ai`, `batched_ai`, `run_indexing`, and any other kind as _Other charges_) and a total that is the sum of the lines. The `run_indexing` charge lands once the commit's index pass completes, which can be after the run ends, and the tab says so; a running run's AI credits held for answers to come show below the receipt, not in it. **Storage** is no run's charge, so the tab shows it apart: the files the run saved that still exist and their size, the files the automation's runs keep in all, and what a day of their storage costs (`dailyCredits` from `/_automation-storage`, which the server prices as the daily storage charge, margin included), with the rules of _The daily storage charge_ in the `pricing` skill spelled out for the person: Boxel charges the payer for every day the automation exists, whatever the automation's status (On, paused, waiting for credits, waiting for key approval or done); only turning off the automation (which removes it) or deleting the files stops the charge; Boxel charges whole credits once the days add up to one, and never charges for a Preview. The switch-on screen says the same: pausing doesn't stop the storage charge. A change to those rules changes this copy too.
   - **Limits**: one row per per-run limit the card sets (`RUN_LIMITS`: outside calls, data received, saves, AI requests, AI spending, run time), each with what the run used of the limit (`cost.callApiCalls`, `callApiResponseBytes`, `writes`, `resolveCalls`, `aiCreditsSpent`, and the time the run's time limit counted: `timings.countedMs`, plus the time since `timings.countingSince` on the view's clock while a pass's script runs, so a wait for batched AI between passes isn't in it; `timings.runMs`, or the time since a running run started, from a server that reports no `countedMs`) and a bar, colored as the near-limit and at-limit warnings elsewhere on the card are (`LIMIT_NEAR_SHARE`). A limit the card leaves unset reads as no limit, and a limit of 0 as none allowed. The rows measure against the card's own `caps`, as the card's last-run limits do.

The run's steps and milestones come from the listed run, which the run list reads again on every `job` event naming the automation. The rest comes from the realm server's console reads (_The console's reads_) through the host's `read-automation-run` tool (`packages/host/app/tools/read-automation-run.ts`), since a card's own fetch carries realm sessions only. The tool takes `{ realm, run, read: 'report' }` for `GET /_automation-run-report`, `{ realm, run, read: 'log', after, limit, levels }` for one page of `GET /_automation-run-log`, or `{ realm, automation, read: 'storage' }` for `GET /_automation-storage`, with the viewer's realm-server session, and answers `{ ok, status, body }`. The storage is read as a run opens and again with the report. A card has no realm-server fetch to hand `followAutomationRunLog`, so the card runs its own copy of that loop (`automationRunLog` in `automation/automation.gts`), and a change to the rules in _How the console reads a run's log_ belongs in both: page after page, again every 2 s while the run is pending or running, at once on a `job` event naming the run (one that comes while a read is in flight ends the next wait at once), and once more an interval after a page finds the run ended. The report is read again on every `job` event naming the run, and whenever a log page brings lines or a new run state, since a `callApi` call, an AI request or a console line sends no `job` event and Boxel writes the run's charges after the run's last event; the log's last read after the run ends reads the report once more. A read that fails on the way is tried again every 2 s, and the tab says so; a refusal (4xx) ends the reads and says only the workspace's direct writers read the run.

### How the card shows a Preview

A Preview and a Run now both have the trigger `manual` and both act as, and are charged to, whoever clicked, so the card tells them apart only by the run row's `dry_run`: `startedBy` `preview` on the run list, `dryRun` in the run's report. Never by the trigger. Wherever a Preview appears, the card marks it, says what a Preview saves and what it doesn't, and names who pays. The card never says "someone" for the person a manual run acts as: the run list route's `actsAs` names the person (ADR 011 §1.2), `viewerIsActsAs` reads as _You_, and an id the viewer may not see reads as _A person who shares no workspace with you_, as the payer and a canceling person do.

- **The run list** shows a Preview's row with a Pret UI `Chip` reading _Preview_ in place of the row's title (`data-test-automation-run-preview-badge`), and the row names who previewed the script and pays for the Preview, and says a Preview saves nothing to the workspace and still calls outside services. A Run now's row carries no badge, names who ran the automation by hand and pays for the run, and says a Run now saves what the script writes, so the two read apart side by side.
- **An opened Preview** starts with the same _Preview_ chip and a `PreviewOutsideCalls` callout: a Preview saves none of the script's writes, and Boxel still sends every `callApi` call and AI request as in any run and charges the person who started the Preview, by name (`@payer`). When the card turns on batched AI (`batchedAI`, with AI requests allowed), the callout adds that a Preview sends each Batched AI request right away, at the normal price (`@batchedAI`), since a Preview submits no batch (see **In a Preview** above). The callout gives no examples of outside calls and no `dryRun` advice: how a script skips a call in a Preview (`realm.current.automation.dryRun`) is for the boxel-skills `automation-authoring` skill (_Outside calls in a Preview_), not the card. A complete Preview's Commit step reads **Skipped**: Commit is Boxel's own step after the script, never a script milestone, and saves the files the script staged in one write, so a Preview has nothing to commit.
- **The Writes tab** reads the report's `writes`: a complete Preview lists `staged` (each file opens through `/_automation-preview-file`, _The card's controls_); one that staged nothing says the script staged no files; one that ended in an error or was canceled says Boxel kept none of the files the script staged, never an empty list; one whose files Boxel dropped says when and why (_The batch a Preview keeps_). A Preview whose batch a later Preview replaced (`stagedReplacedBy`) says so, and **Show the later Preview** opens that run's card through `RunDetail`'s `@showRun`. A Run now's tab lists `committed`, the paths to set beside the Preview's staged ones (_Comparing a Preview with a Run now_).
- **Starting a Preview**: the Preview confirmation carries the `PreviewOutsideCalls` callout as a warning, naming the viewer as the payer (_you_), and the callout left after a Preview starts says the Preview still sends the script's calls to outside services.

### Reading a batch in the console

A batch of AI requests (_Batched AI: one run that replays_) shows on its run's timeline as a wait inside the run, not as a run or view of its own (ADR 030 §1.2). The card reads the batches from the run's report (`batches`), and `rowsWithBatches` in the catalog's `automation/automation.gts` puts each batch on the milestone the batch names (`ai_batches.milestone`, the one the pass was in), or on a row of its own before **Commit** when the timeline has no milestone of that name.

- **On the run**, the milestone reads by the batch's `outcome`, which `readRunAIBatches` works out from the row:

  | `outcome`          | When                                                                                                                                              | The milestone reads                                        |
  | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
  | `waiting`          | no pass has read the batch and the run hasn't ended, whatever OpenRouter's status reads                                                           | **Waiting for batched AI**, marked running, with time left |
  | `completed`        | `results_read_at` is set: the journal read (`handleRunJournal`) handed a pass the batch's results                                                 | **Batched AI completed**                                   |
  | `deadline-reached` | `deadline_missed_at` is set: a run found the batch open at the deadline, or a pass sent the requests at the normal price                          | **Deadline reached**                                       |
  | `provider-ended`   | the same fallback, for a batch OpenRouter had already ended `failed`, `expired` or `cancelled` (`finalized_at` at or before `deadline_missed_at`) | **Batched AI failed**, **expired** or **canceled**         |
  | `run-ended`        | the run ended (complete, error or canceled) before any pass read the batch, as a run canceled or turned off while it waits does                   | **Run ended first**                                        |

  A run that failed or stopped inside the milestone keeps the milestone's own failed or stopped mark, and the batch shows under it.

- **Under the milestone**, `BatchFacts` lists the request count, when the pass sent the batch, the deadline (and, while waiting, the time left), OpenRouter's status in a person's words (`BATCH_STATES`), and the cost: **Pending** until the settle job charges the batch, then the credits Boxel charged, saying so when Boxel charged the estimate because OpenRouter reported no cost. The card shows only credits Boxel charged, never OpenRouter's USD (ADR 049 §1.4). The settle job can charge a batch before the run goes on, so a waiting batch can already show its cost.
- **The run's row** in the list reads **Waiting for batched AI** while the run is `waiting`, and one run carries every pass: the list has no row per pass.
- **The Cost tab** leaves a pending batch out of the receipt, and says which batches are pending under it; the `batched_ai` line fills in once the settle job writes the charge.
- **The Batched AI section** of the isolated view lists the automation's open batches from `_automation-status`'s `openBatches` (each with **Show the run**, the request count, the submission time, the deadline, OpenRouter's status, whether a pause holds the run, and the cost), whenever the card turns on batched AI or any batch is open, with a Pret UI `EmptyState` when none is.
- **The fitted and embedded views**, and the realm config's Automations entry, read **Waiting for batched AI, due …** with the earliest open batch's deadline while the automation is active (or done, with the run of its last slot still going), no run is running (the run in progress may be the run waiting for batched AI), and no next run comes before that deadline; past the deadline they read **Waiting for the run to go on after batched AI**. The fitted view shows the wait in place of the next run; a card that doesn't load falls back to `_automations`' `openBatches`. While the run in progress is the run waiting for batched AI, the Automations entry's line names the milestone the run waits in: **Waiting for batched AI in “milestone”, due …**. While the run in progress is the run whose next pass is queued, none of them shows a batch line, though the batch stays open until that pass reads it: the headline and the Automations entry's glance say **Resuming in “milestone”**.
- **A run whose next pass is queued** reads the same way under Runs: its row reads **Resuming** (the run list's `step` is `script`, as for a waiting run), the milestone its pass sent the batch in reads **Resuming** rather than as the open batch does, and the batch shows no time left.

To see why a batch reads as it does, read its row with the query under _Batched AI_, and the charge:

```sql
SELECT batch_id, state, deadline_missed_at, results_read_at, retry_at, settled_at, billed_at_estimate
  FROM ai_batches WHERE run_id = '<run id>';
SELECT -SUM(credit_amount) AS credits FROM credits_ledger
 WHERE charge_kind = 'batched_ai' AND batch_id = '<batch id>';
```

To see why a run looks the way it does on the card, read what the card read: the run's row in the run list route, then the report and the log through the console's reads (_Calling them in development_). A row that reads not started on a run that ended means the row's `step` never reached it: an `error` at `admission` never ran the script. A milestone with no "Last run took" means the one run the card compares with (item 2) reached no milestone of that name, or the page shown holds no such run. Host tests mount virtual-network handlers that answer the three realm-server routes (`tests/acceptance/automation-view-runs-test.gts`, the _a run opened_ module).

## The storage view

The Automation card's isolated view shows a direct writer what the automation's runs store and what that storage has cost, in a **Storage** section between _Runs_ and _Script_ (`StorageSection` in the catalog's `automation/automation.gts`). The daily storage charge belongs to the automation, not to any run (_The daily storage charge_ in the `pricing` skill), so this is the one place the charge shows apart from a run's cost tab.

- **Reading it.** The section reads `/_automation-storage` (_The console's reads_) through the host's `read-automation-run` tool with `read: 'storage'`, through the same `automationStorage` resource as a run's cost tab. The view asks only once the status route says the viewer is a direct writer, and reads again only when the automation's state or last run changes (the resource's `refresh` arg), not on every status read. A refusal hides the section. A read that fails on the way says so and is tried again.
- **Totals**: the number of files, their bytes on disk and in the search index, the daily charge (`dailyCredits`, to two significant figures, or "None while the automation is off" for one not switched on), and the credits charged in the current UTC month. The lead says Boxel charges in every state, so pausing doesn't stop the charge.
- **Files**: each file a run created that still exists, with when, its sizes, and **Show the run**, which opens the card of the run that created the file, and is left out for a run that no longer exists (`runsAhead` null).
- **Charges**: a Pret UI `StatementTable` with one row a month, newest first, and the credits charged as the table's only column of figures; the period carries the days billed as words beneath it ("4 days billed"), and a second column the bytes stored a day (weighted by each charge's days). Each month row starts closed and opens to the month's charges, each with its span from `firstDay` to `day`, its days, bytes a day and credits, so months of daily charges stay a short list. A "Total charged" row adds up the credits of the months listed. When `moreCharges` says older charges exist, a note says Boxel lists the charges of the last 12 months. A server that lists a number of charges instead (30, without `moreCharges`) may cut its oldest month short, so that month is left out. A charge from a server that lists only `{ day, credits }` reads as a one-day charge.
- **Empty**: with no file and no charge, the section leaves out the totals and says storage costs nothing yet. With charges but no file left, it says a day of storage costs nothing and still lists the charges.

## The automation command

One attempt of a run is a `run-command` job naming `AUTOMATION_COMMAND`
(`@cardstack/boxel-host/tools/run-automation/default`, in
`runtime-common/automation-run-command.ts`). The run-command task hands such a
job to `runAutomationAttempt` (`runtime-common/tasks/run-automation.ts`)
instead of the ordinary command path. No other path runs it:
`prepareRunCommand` refuses it, so `/_run-command`, bot commands and webhook
receivers can't run it with a person's sessions (ADR 025 §1.3).

### The job

`enqueueAutomationRunJob` (`runtime-common/jobs/run-command.ts`) enqueues it
for a run row its trigger has already made with `createAutomationRun`:

- `commandInput` is an `AutomationJobInput`: the run's id, `scheduledAt`,
  `dryRun`, and for a run no trigger on the card names, `triggerKind`
  (`manual` or `batch`), plus a webhook run's `webhookPayload`;
- `dedupeKey` is `automationRunDedupeKey(run)`,
  `automation:<id>:<trigger>:<slot>`. The worker runs a job only when its key
  is its run's, so a job some other publisher enqueued that names a run id
  touches nothing (`not-the-runs-job`);
- `concurrencyGroup` is `automation:<id>`, so an automation runs one at a time;
- the priority is `automationInitiatedPriority`;
- the timeout is `automationJobTimeoutSec(secondsCap)`: the run's time limit
  plus `AUTOMATION_JOB_OVERHEAD_SEC` (120 s) for the steps around the script.
  Every other `run-command` job keeps `RUN_COMMAND_JOB_TIMEOUT_SEC` (60 s).

### One attempt

`runAutomationAttempt`, in order:

1. Checks the job's key against the run, then `startAutomationRunAttempt`
   with the job's reservation id as the attempt, and does what the start says
   (_An attempt, start to finish_).
2. Reads the card's declaration and the run's limits from the index. A card
   that doesn't read as an automation ends the run (`not-an-automation`).
   Then admits the run's identity and the automation's row (_Admission_). A
   retry gets what is left of its pass's time, counted from the pass's
   start, never a fresh limit, and a later pass of a run that waited on a
   batch gets what the earlier passes left of the run's limit; none left
   ends it (`timed-out`).
3. Mints the run's token with the worker's `mintRunToken`
   (`buildMintRunToken` in `realm-server/lib/run-token.ts`, wired in
   `worker.ts`). Read realms are `RUN_READ_REALMS`, the base and catalog
   realms.
4. Reads the script file with the run's token, so the read takes the realm's
   check as the run's identity (`missing-script` when it can't), and records
   its id and the sha256 of its text with `recordAutomationRunScript`. At
   most `MAX_AUTOMATION_SCRIPT_CHARS` (1,000,000) characters, ten times the
   interactive surface's limit, since a script carries any library it uses
   in its own text; the comment on the constant says what bounds it. Then finishes
   admission: the script parses, every declared operation passes, and the
   spending check, after which `recordAutomationRunAdmitted` sets
   `admitted_at` and the log gets its `admission` line.
5. Sends the script to a prerender tab with `prerenderer.runCommand`, with
   `runRealm` set to the automation's realm, the run's token as the whole of
   the tab's auth, the `AutomationScriptInput` as a `JsonCard`'s `json`, and
   `timeoutMs` of what's left of the time limit plus 30 s
   (`AUTOMATION_TAB_GRACE_MS`). The input carries `endsAt`, when the time
   limit passes, so time spent waiting for the tab comes off the script's.
6. Finishes the run from what the tab answers:
   - `complete`, Preview (the row's `dry_run`, or the job's `dryRun`):
     finishes complete without a commit, which copies the staged files out
     as the Preview's batch and discards the overlay;
   - `complete` or `waiting` whose `scriptEnded` doesn't match it (_The run
     channel_), a Preview's too: finishes the run as an error,
     `script-end-unconfirmed`, and nothing it staged lands or becomes the
     base of a later pass;
   - `complete`: commits with `POST /_run-commit` carrying the commit token
     it minted beside the run token (_Committing the overlay_), sent
     again up to three times on `overlay-changed` or when its answer is lost
     (the realm answers this attempt's commit again with the same success),
     and finishes complete on `200`. Any other answer finishes the run as an
     error named by the refusal's code (_Committing the overlay_), unless
     the row says the batch landed, which finishes it complete;
   - `error`: finishes the run as an error with the outcome's reason
     (`script-error`, `timed-out`, `call-failed`, `run-failed`, `stopped`) and its message, prefixed
     `line N:` for a script error that has a line. The finish discards the
     overlay, so nothing the script staged lands;
   - a tab that never answered (`unusable`) is `timed-out`; a command that
     failed or a request that failed is `run-failed`.

The run's token is redacted from every message the row records.

### Admission

Before a run costs anything, each attempt admits it
(`packages/runtime-common/automation-admission.ts`, ADR 026 §1.5). Every
attempt admits again, since what admitted an earlier one can have changed. A
refused run finishes as an error whose `error_reason` is the refusal's code,
its tab is never asked to run the script, and its log gets one `admission`
line at level `error` with `data.reason`. An admitted run sets
`automation_runs.admitted_at` and logs an `admission` line with
`data.admitted = true`.

The declared operations are checked by the automation's realm, not the
worker. The worker asks `GET <realm>/_run-admission` (`RUN_ADMISSION_PATH` in
`automation-admission-route.ts`) with the run's token, and the realm checks
each operation the card declares as the run's identity through
`CallApiSender.admitAutomation`, which realm-server implements with
`automationAdmission` over the realm's own operation core. Only a realm can
check an operation the way its call is checked: the worker mounts no realm,
and its definition cache can't read a private realm's modules. The route
answers the first refusal, or none. Anything but the run's own token in its
own realm gets 403 `not-a-run`, and a realm the worker can't ask refuses the
run (`run-admission-failed`).

A resume makes the same checks of the person it would make the payer,
before the automation goes active (`admitPayer`), and answers the first
refusal's code instead of resuming: the account, the script and declared
operations as the realm checks them (`Realm.admitAutomationPayer`), then the
spending check without a hold (`buildAdmitPayerSpending`, priced at the caps
the card sets, and held to a daily or monthly cap only when the
automation's first run after the resume falls in that day or month). The
resume route mounts the realm if no request has yet (`findOrMountRealm`), and
asks the Matrix server with the realm server's own admin credentials
(`automationAccountStanding` on the `RealmServer`). So a payer with a balance short of one run, or an account that can't sign
in, can't resume an automation that would only refuse their first run. A
missing key approval is the exception: the resume goes ahead and the
automation waits for key approval (_Key approvals: waiting for key
approval_).

The worker's own checks (`AutomationAdmissionChecks`) are built in
`realm-server/worker.ts` by `buildAutomationAdmissionChecks`
(`lib/automation-admission-checks.ts`): the Matrix account lookup, and the
spending hook. A worker without them refuses every run as
`account-unverifiable`.

| Code                                                                              | Why                                                                                                                                                                                                                                                                                                                                                                                                             | What fixes it                                                                                                          |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `not-switched-on`                                                                 | A run of one of the card's triggers, and the automation has no row: it was removed, or never switched on                                                                                                                                                                                                                                                                                                        | A direct writer switches it on again                                                                                   |
| `automation-paused`                                                               | A run of one of the card's triggers, and the row is `paused` (the run was enqueued before the pause)                                                                                                                                                                                                                                                                                                            | A direct writer resumes it, which also makes them the payer                                                            |
| `waiting-for-key-approval`                                                        | A run of one of the card's triggers, and the row is `waiting-for-key-approval` (the run was enqueued before the wait)                                                                                                                                                                                                                                                                                           | Each key owner approves the automation; the next run starts once every approval matches                                |
| `key-approval-ended`                                                              | The realm's check of every run but a Preview or Run now (`_run-admission` reads the run's row), and each of its calls: a binding a slot needs has no automation approval matching the version the run's attempt recorded from the card and script it read. A refusal at admission or at a call moves the automation to `waiting-for-key-approval`                                                               | The key's owner approves the automation again                                                                          |
| `payer-changed`                                                                   | A trigger's run that acts as someone other than the automation's payer: a resume made someone else the payer after the run was enqueued                                                                                                                                                                                                                                                                         | Nothing: the automation's next run acts as the new payer                                                               |
| `not-a-direct-writer`                                                             | The person the run acts as has no permission row of their own granting write in the realm (a `*` or `users` row, a policy grant and a bot account never count). When they are the automation's payer, the automation is paused with `payer-lost-access` too (`checkAutomationPayer`). Mid-pass, a run that has waited on a batch goes back to waiting instead of ending (_A refusal mid-pass_)                  | Another direct writer resumes the automation and becomes the payer; for a Run now, someone who writes directly runs it |
| `session-revoked`                                                                 | `users.sessions_revoked_at` is after the run was given its identity's authority: the payer's switch-on or last resume (`automations.scheduled_since`) for a trigger's run and for a run that waited on a batch and acts as the payer, the run's own start (`automation_runs.created_at`) for a manual run. A payer's revocation also pauses the automation with `payer-lost-access` (`pauseForPayerLostAccess`) | The person signs in again and a direct writer resumes the automation, which moves `scheduled_since`                    |
| `account-deactivated`                                                             | The Matrix server's admin API says the account is deactivated or locked, or has no such user. A payer's also pauses the automation with `payer-lost-access`                                                                                                                                                                                                                                                     | Another direct writer resumes the automation and becomes the payer                                                     |
| `account-unverifiable`                                                            | The worker can't ask: it has no admission checks, no Matrix server name, no admin credentials (`MATRIX_ADMIN_USERNAME`/`MATRIX_ADMIN_PASSWORD`, set on the worker task in infra's `configs/boxel-worker`), or the Matrix server didn't answer. What the Matrix server answered goes to the worker's log (`automation-admission`), never to the run                                                              | Fix the worker's credentials or the Matrix server; the next run is admitted                                            |
| `not-an-automation`, `missing-script`, `script-error`                             | The card doesn't read as an automation, the script can't be read with the run's token, or it is empty, too long, or doesn't parse as the Realm Runner wraps it (`scriptParseError`)                                                                                                                                                                                                                             | Fix the card or the script                                                                                             |
| `binding-not-approved`                                                            | A declared operation has no approval for automations by the run's identity. A payer's trigger run also moves the automation to `waiting-for-key-approval`, as `binding-needs-reapproval` and `share-suspended` do; none of the three counts toward a pause for repeated failures                                                                                                                                | The person approves the operation in the secure window                                                                 |
| `binding-needs-reapproval`                                                        | The operation's request changed since it was approved                                                                                                                                                                                                                                                                                                                                                           | The person reviews the changes and approves again in the secure window                                                 |
| `share-suspended`                                                                 | The realm's share the operation's `{{apiKey}}` slot uses is suspended                                                                                                                                                                                                                                                                                                                                           | A direct writer resumes the share, or replaces the share's key with one of their own (`swap-key`)                      |
| `credential-rejected`                                                             | The vendor refused the key or connection the operation uses, or its OAuth client is broken (see the `oauth-connections` skill). The realm records the credential on the run (`credential_*`) before answering                                                                                                                                                                                                   | Reconnect or replace the key                                                                                           |
| any other `automationAdmission` code (`target-not-found`, `invalid-operation`, …) | The declared operation can't be found or lowered for the run's identity                                                                                                                                                                                                                                                                                                                                         | Fix the card's declaration or the operation's module                                                                   |
| `run-admission-failed`, `run-admission-unavailable`                               | The worker couldn't ask the realm (the realm's answer is in `error_message`), or the realm has no `admitAutomation` (a published realm)                                                                                                                                                                                                                                                                         | Look at the realm server's log for the `_run-admission` request                                                        |
| `insufficient-credits`                                                            | The spending check (`AutomationAdmissionChecks.admitSpending`, last): the run's identity's balance, less what their other runs in flight, unsettled batches and uncharged file traffic hold, is below the run's minimum balance. A payer's run also moves the automation to `waiting-for-credits`                                                                                                               | The person adds credits; the next due run is admitted (the `pricing` skill)                                            |
| `daily-credit-cap-reached`, `monthly-credit-cap-reached`                          | The spending check: what the automation was charged this UTC day or month, plus what its other runs in flight and its unsettled batches hold, reached the caps snapshot's `dailyCredits` or `monthlyCredits`. Only a trigger's or batch's run is held to them                                                                                                                                                   | The day or month turns; or a direct writer raises the cap on the card and resumes the automation                       |
| `pricing-unavailable`                                                             | The spending check: the worker's pricing check failed, so it admits no run (ADR 029 §1.3)                                                                                                                                                                                                                                                                                                                       | Fix the `PRICING_*` values and restart the worker (the `pricing` skill)                                                |

A credential refused during the run, at one of its `callApi` calls, ends the
run with `credential-rejected` too, unless the token endpoint is only failing
for now, which the call waits out. How unattended runs refresh and retry, what
the run records, and who is told (`automationCredentialNotices`) are in the
`oauth-connections` skill's _Unattended runs_ section.

When admission pauses the automation with `payer-lost-access`, the refused
run ends with its own code first, and the pause follows (the refusal carries
it, and `runAutomationAttempt` makes it). A pause cancels the automation's
unfinished runs, so its other pending runs end `canceled` with
`error_reason = 'payer-lost-access'`, and holds its runs that waited on a
batch.

A run's kind comes from its job: `triggerKind: 'manual'` (Preview, Run now);
a job without one is a trigger's, even when the card no longer names that
trigger. Trigger runs, and any run that has waited on a batch, need the
automation's row. A trigger's run is admitted for an `active`,
`waiting-for-credits` (left to the spending check) or `done` row (the run of
the last slot is enqueued before the row is done), and refused for a paused
one. A run that has waited on a batch is held, never ended, while the
automation is paused or waiting for key approval: admission's refusal
carries `hold`, and the attempt puts the run back to `waiting`
(`returnAutomationRunToWaiting`) for the resume or the tick to start again.
Its revocation check is anchored at the payer's switch-on or last resume
when it acts as the payer (a resume makes whoever resumed its identity), and
at its own start otherwise. A manual run needs no row and runs while the
automation is paused, unless it has waited on a batch.

```sql
-- why a run didn't start
SELECT error_reason, error_message, admitted_at
  FROM automation_runs WHERE id = '<run id>';
-- the admission line in its log
SELECT message, data FROM automation_run_log
 WHERE run_id = '<run id>' AND kind = 'admission';
```

### The tab

The run goes to its realm's **run affinity**, `realm:<realm>#run:<identity>`
(`renderSessionOf` reads a run token as a `run` session; `toAffinityKey`). The
prerender server takes a realm affinity for `/run-command` only when the
whole of the auth is one run token, so no other session reaches a run's tab
and a run's token reaches no other tab. The pool holds a run affinity to one
tab per prerender server (`isRunAffinityKey`), so on one server runs of one
realm and identity take turns on that tab. The manager routes a run by its run
affinity (`routingAffinityKeyOf`), not by its realm: each server reports its
run tabs' vacancy under the run affinity's own key, and the manager counts the
runs it has sent each server and not yet seen answered. So a run goes to a
server where its run tab is idle, or one with room for a tab, before it queues
behind a busy run tab. The tab is a warm one, never one the run starts itself
(ADR 025 §1.2); see the `prerender-sizing` skill.

**A run that gets no tab in time.** The worker sends `tabWaitMs`, what is left
of the run's time limit, with the call. The prerender server stops waiting
for a tab when it passes and answers `tabWait: { waitedMs, heldByAnotherRun }`
(`heldByAnotherRun` when the run waited in its tab's queue behind another run
of the same realm and identity). The run fails as `run-failed`, which doesn't
count toward pausing the automation, with a message that it waited for a tab,
and no tab time is charged.

**The token reaches the tab in memory.** A run's token MUST NOT be written
anywhere the tab keeps state (ADR 026 §1.2), so the run's sessions never go
through `localStorage['boxel-session']`, which hands every render and every
other command its sessions. `runCommandAttempt` in `render-runner.ts` sees a
`run` session and sets the sessions map on the page global
`__boxelInMemorySessions` (`inMemorySessionsGlobal` in
`runtime-common/in-memory-sessions.ts`), and removes `boxel-session` from the
tab's storage, so the tab holds no other session. While that global is set the
host reads and writes the tab's sessions there and nowhere else: the realm
service's session store and `restoreSessionsFromStorage`
(`host/app/utils/realm-sessions.ts`), `RealmAuthClient.getJWT` in a render
context, and the realm-server service's session read. No session is synced to
the auth service worker, which would keep the token past the run, and the
visit's start clears the worker's tokens (`clearServiceWorkerTokens`), since the
tab's earlier visits for the same affinity may have synced tokens to it. The
`command-runner` route answers through `#answer`, which first calls
`RealmService.dropInMemorySessions`: every realm holding a session is removed,
along with its token and refresher, and the global is deleted, so nothing of
the run is left in the tab once the run answers. A run that doesn't answer
(the tab's wait times out, or the attempt throws) may still be running its
script with the token, so `runCommandAttempt` evicts the run's affinity and
the page never goes back to the pool. Every other prerender visit
(render, module, capture, ordinary command) sets `boxel-session` and deletes
the global, so a later visit to a tab that served a run never reads the run's
sessions in place of its own. A tab never serves another affinity (ADR 051).

To check a tab by hand after a run, read `localStorage` and
`globalThis.__boxelInMemorySessions` in it: neither holds the run's token.

**The run channel.** The modules a run's cards load are page code in the
tab: they can write the result element the command runner's wait reads, and
the tab's `localStorage`. So a run's request, and how its script ended,
never go through either (ADR 025 §1.4). The host offers a channel
object as `globalThis.__boxelRunChannel` (`RUN_CHANNEL_GLOBAL`) as it boots
(`host/app/lib/run-channel.ts`, imported from `app.ts`). Once a new tab
reaches the standby route, before it loads any card module, the pool takes
a handle to it and deletes the global (`takeRunChannel` in
`prerender/run-channel.ts`, from `#loadStandbyPage`). `runCommandAttempt`
delivers a run's request through that handle (`deliverRunRequest`) instead
of storing it. A delivery drops whatever an earlier run in the tab left (an
untaken request, an unread report). The `command-runner` route takes a
delivered request (`takeDeliveredRunRequest`) and arms the tool it
constructs under the request's id (`armRunEnd`). The automation tool reports
`reportRunEnd(this, end)` when its outcome is `complete`, or `waiting` on a
batch the pass sent (`runScriptEndOf`), after the pass ended with every write
it made staged. A pass whose script threw reports nothing, including the
`waiting` outcomes a throw becomes (`batchNotDue`, `batchUnreadable`), since
the worker tells those apart only by flags the page writes. A
tool page code constructs is never armed, so its report reaches nothing.
Whatever the page answers, `runCommandAttempt` reads `ended(requestId)`
through the handle (`readRunEnd`, read once), so no report outlives its
attempt, and on a `ready` answer sets it as the answer's `scriptEnded`. The
worker ends a `complete` outcome without `scriptEnded: 'complete'`, or a
plain `waiting` one (a pass that sent a batch) without `scriptEnded:
'waiting'`, as `script-end-unconfirmed` (`SCRIPT_END_UNCONFIRMED_REASON`, a
platform reason, since a failed channel read or a prerender server that
sends no report ends a run there too). Nothing such a run staged lands or
becomes the base of a later pass. A tab whose host offered no channel runs no
automation: the attempt answers `error` before the run's token reaches the
tab, and retires the tab, so the affinity's next run gets a fresh one.

While the script runs, the tool's `RunStateWatch` asks the realm every 2 s
whether the run is still running, and stops the script once it isn't: a
cancel, a pause or remove, a cap that ended the run, or a newer attempt
taking it over (_Canceling a run_). The tool then answers `stopped`, and the
worker's finish is refused unless the run is still running under this
attempt (the person's sessions were revoked, say), when it records the run
as an error with reason `stopped`.

`timeoutMs` widens every layer's timeout for this one request: the worker's
request to the manager, the manager's proxy, and the tab's wait on the
command (`commandRequestTimeoutMs` in `prerender-constants.ts`, up to
`MAX_COMMAND_TIMEOUT_MS`, which is `MAX_RUN_SECONDS` plus the tab's grace).

In the tab, the `run-automation` tool (`host/app/tools/run-automation.ts`)
refuses to run unless the tab's session for the realm is a run token. It runs
the script with `runAutomationScript` on `automationRealmIO`, with `resolve`
sent to the realm server's `_request-forward` carrying the run's token, so it
is counted and priced against the run's caps. It answers an
`AutomationScriptOutcome`: an error the script throws itself
(`RealmScriptError`) is `script-error` with its line, a run out of time
(`AutomationTimeLimitError`) is `timed-out`, and a realm call's error the
script didn't catch (`RealmCallFailure`) is `call-failed`. A card update that
`realm.cards.update` staged and the realm refuses to save once the script ends
is `call-failed` too. In the script, a realm call's error is an `Error` named
`RealmCallError`; the sandbox reports that one ended the script with
`realmCallFailed`.

`call-failed` counts toward a pause for repeated failures, so the tab answers
`run-failed` in its place when the platform failed any request the tab made
while the script ran (`watchedScriptOutcome`). `isPlatformFailure` counts a
server error, a 429 load shed, no answer, and a body that fails while it is
read; a refusal and an abort don't count. The tab hears every fetch through
`NetworkService.watchFetches`, which sits on `NetworkService.fetch`, the one
fetch everything in the tab goes through: `authedFetch` and the realm calls,
the loader's module fetches, `realm.resolve`'s request forwarding, and the
run's log and state checks. A prerender tab runs one automation run at a
time, so those requests are all the run's. Anything else the runner fails
with is `run-failed`. A script that couldn't start before the
run's `endsAt` is `timed-out`.

The run's progress goes to its run log: the tool records it with a
`RunLogSink` for the run's realm and token, sending through the host's
`network.fetch` like the run's other realm calls, so the script's console
lines, its activity and milestones, and the error it ends with reach
`automation_run_log` and Loki (_The run log_). The tool flushes the sink
before it answers, while the run is still running, since `/_run-log` takes
lines only from a running run and the worker finishes the run once it has
the answer. It waits on that flush only until `FINAL_FLUSH_MARGIN_MS` (5 s)
before the run's `endsAt`, so a slow log never costs the run its commit; a
line sent past the limit is refused with the expired token anyway. A batch
the log refuses or can't take is reported with the tab's `console.warn`,
prefixed `[automation run <run id>]`.

### Running one automation by hand in development

With the dev stack up (a worker and the prerender server running), from
`packages/realm-server`:

```sh
pnpm run-automation \
  --realm http://localhost:4201/user/my-realm/ \
  --card http://localhost:4201/user/my-realm/automation/sync \
  --as @user:localhost          # add --preview to stop before the commit
```

It creates a `manual` run row for the card, enqueues its job, waits for it
and prints the run row. `--as` must be a direct writer of the realm, since the
commit re-confirms it. The script skips the direct-writer check
`startAutomationRunNow` makes before the row; with `--preview` the row is a
Preview (`dry_run`), and its staged files are in `automation_preview_files`
once it completes. Then read the outcome:

- the printed row: `state`, `error_reason`, `error_message` (a script error
  starts `line N:`), `script_hash`, `committed_at`;
- the files: a complete run's writes are in the realm, indexed in the
  background (`writes` on the row counts them);
- the worker's log: `automation run <id> attempt <n> complete`, `ended as an
error (<reason>)` or `left alone: …`;
- the run's log: the script's console lines, progress and the error it
  ended with, beside the platform's lines (_Reading a run's log in
  Postgres_). A batch the run's log refused or couldn't be sent shows in
  the prerender server's log as the tab's `[automation run <run id>]`
  warning, saying why.

A run that stays `pending` was never claimed: check that a worker can claim
priority 5 (_The lanes_). One that stays `running` lost its attempt; see
_Diagnosing a run_.

## The routes

A direct writer switches an automation on, runs it by hand, pauses, resumes
or removes it, cancels a run, and reads what the console shows (a run's
report, a Preview's staged file, the automation's storage) through
realm-server routes
(`packages/realm-server/handlers/handle-automations.ts`; paths and body
types in `packages/runtime-common/automation-routes.ts`). They are not on a
realm: each takes the realm-server session (`Authorization: Bearer <realm-server
token>`, behind `jwtMiddleware`) and acts as that session's own user, never as
a user a header names (ADR 006). The session check refuses (401) a
delegated, revoked or render session, and an ordinary session carrying the
realm-authority claim, which only a render or diagnostic session may carry.

Every request names the realm, and the route asks `isDirectWriter` of that
realm and the caller **before it reads anything else**, so a caller who isn't
a direct writer gets the same 403 whether or not the automation or run
exists. It then checks the automation is in the realm (400), reads the card
from its index row with `readRunDeclaration` (422 when the card isn't
indexed or doesn't read as an automation), and calls the lifecycle function,
which checks direct write again under its own locks. Each change reports its
`automation` and `job` events through `realmServerAutomationChangeReporter`
and `realmServerRunChangeReporter`.

A request body is JSON:API: `{ "data": { "type": "automation", "id": "<card
URL>", "attributes": { "realm": "<realm URL>", ... } } }`; a cancel names the
run instead, `{ "data": { "type": "automation-run", "id": "<run id>",
"attributes": { "realm": "<realm URL>" } } }`. Answers are `no-store`.

| Route                                                                | Body attributes  | Answers                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /_automation-switch-on?realm=<realm URL>&automation=<card URL>` | —                | 200 `automation-estimate`: `switchedOn`, the card's `monthlyCredits`, `estimate` (`estimateAutomationCost`, with `recentPreviewCredits`: what the caller's latest finished Preview of it cost), and `keyApprovals` with the payer (the caller before switch-on). 503 while the process has no prices |
| `POST /_automation-switch-on`                                        | `monthlyCredits` | 201 `automation` (state, pause reason, `viewerIsPayer`, next run, caps snapshot), with `meta.estimate` and `meta.keyApprovals`. The caller is the payer; a missing key approval starts it `waiting-for-key-approval`                                                                                 |
| `POST /_automation-preview`                                          | `click`          | 202 `automation-run`, pending, `dryRun` true, acting as and charged to the caller                                                                                                                                                                                                                    |
| `POST /_automation-run-now`                                          | `click`          | 202 `automation-run`, pending, `dryRun` false                                                                                                                                                                                                                                                        |
| `POST /_automation-pause`                                            | —                | 200 `automation`, paused `requested`; its pending and running runs are canceled                                                                                                                                                                                                                      |
| `POST /_automation-resume`                                           | `monthlyCredits` | 200 `automation`, with `meta.keyApprovals`; the caller is the payer, with a new caps snapshot, and a missing key approval resumes it `waiting-for-key-approval`. 422 with `meta.code` when admitting the caller as the payer refuses them (see _Admission_), and the automation stays paused         |
| `POST /_automation-remove`                                           | —                | 200 `automation`, the row as it was; the row is gone                                                                                                                                                                                                                                                 |
| `POST /_automation-run-cancel`                                       | —                | 200 `automation-run`, canceled by the caller                                                                                                                                                                                                                                                         |
| `GET /_automation-run-report?realm=&run=`                            | —                | 200 `automation-run-report` (_The console's reads_, below)                                                                                                                                                                                                                                           |
| `GET /_automation-preview-file?realm=&run=&path=&stagedRealm=`       | —                | 200, the staged file's bytes as `application/octet-stream`                                                                                                                                                                                                                                           |
| `GET /_automation-storage?realm=&automation=`                        | —                | 200 `automation-storage` (_The console's reads_, below)                                                                                                                                                                                                                                              |

**The monthly cap.** Switch-on and resume make the caller the payer of the
caps the card sets (the caps snapshot), and the monthly credit cap is what
the payer confirms. `monthlyCredits` must be a whole number (400 when it is
missing or isn't), the card must set `caps.monthlyCredits` (422 when it
doesn't: a card capped by the day alone can't be switched on), and the two
must be equal (409 otherwise). So the monthly cap a person or the assistant
confirmed is the one the snapshot holds, and a card whose monthly cap changed
between reading the estimate and switching on is refused: read the estimate
again and confirm its cap. Only the monthly cap is compared. The rest of the
snapshot (the per-run and daily caps, `batchedAI`) and the triggers are taken
from the card as the route reads it, so an edit to them in between is taken
on, and spending stays within the confirmed monthly cap whatever they say. A
screen that lets the person choose another cap writes it to the card first.

**The realm.** The card's own realm, as its index row records it, must be
the realm the request names (400 otherwise). Switch-on and resume refuse an
archived realm (409, `realm-archived`) in the transaction that writes the
row, holding the realm's automation lock shared (`lockRealmAutomations`);
`pauseRealmAutomations` holds it exclusive, and archiving pauses the realm's
automations both before and after marking it archived, so a switch-on or
resume racing an archive ends paused or refused. Preview and Run now check
the archive at the route.

**Key approvals.** `keyApprovals` is `{ approved, version, operations: [{ operation, targetType, state, missing?, refusal? }] }`: `state` is `approved`, `missing` (each `missing` entry names a credential slot and `canApprove`: `payer`, `another-key-owner` or `nobody-yet`) or `unavailable` (the operation can't be read as a `callApi` operation in the realm; `refusal` says why, and its runs' admission refuses it). `version` is what a confirmation approving the rest names (_Key approvals: waiting for key approval_).

**Webhooks.** Switch-on and resume refuse a webhook trigger naming a webhook the realm can't use with 422 and each trigger's message (_Which webhooks a realm can use_).

**Refusals.** 403 not a direct writer; 422 a resume whose caller admission
refuses as the payer, with the refusal's code (`binding-not-approved`,
`insufficient-credits`, `account-deactivated`, …) in `meta.code` beside the
message; 404 not switched on (pause, resume,
remove) or no such run in the realm (cancel); 409 already switched on, already
paused, not paused, a click already used for another person's run or the
other kind of run, a run that already ended or whose commit was claimed; 400
for a malformed body, an automation outside the realm, or a missing click.
The error body is `{ "errors": [<message>] }`.

### The switch-on screen

The Automation card's isolated view turns an automation on through a
switch-on screen, a Pret UI `Dialog` (`SwitchOnDialog` in the catalog's
`automation/automation.gts`). A direct writer opens it from the _Status_
section: **Turn on** for an automation that isn't switched on, and **Review
and resume** for one paused with `caps-raised` or `batched-ai-enabled`. Any
other state offers no button. The screen:

- reads `GET /_automation-switch-on` and shows the estimate: the most one run
  can cost (`perRun.totalCredits`), the runs counted in a month, the
  estimate's `credits`, and beside them the caller's
  `recentPreviewCredits`, which the estimate leaves out;
- lists what the estimate leaves out: the indexing a run's writes cause, the
  daily storage, and runs a webhook delivery starts (naming the card's
  `webhookTriggers`);
- asks for the monthly limit, filled in from the card's
  `caps.monthlyCredits`, and refuses an empty one before sending anything;
- says the person becomes the payer, and what that means;
- posts `POST /_automation-switch-on`, or `POST /_automation-resume` for
  **Review and resume**, with the monthly limit, and shows a refusal's
  message (`errors[0]`) in the screen.

The routes take only the card's own monthly cap (409 otherwise), so a person
who enters another limit gets that limit written to the card first. The
screen then reads the estimate again until the server reads the card with the
new limit (up to 30 seconds), and only then posts.

The card calls these routes through the host's `automation-request` tool
(`packages/host/app/tools/automation-request.ts`), which sends a request to
one of the realm server's `/_automation-` routes with the realm-server
session: `route`, `method`, `realm`, `automation`, `run`, `filePath`,
`monthlyCredits` and `click` become the route's query or JSON:API body. It
answers `ok`, `status`, the JSON document in `body`, the route's messages in
`errors`, and a non-JSON answer's bytes (a Preview's staged file) base64 in
`bytesBase64`. A call the AI assistant makes with any method but GET waits for the person's
click. Host tests answer the routes with a virtual-network handler
(`tests/acceptance/automation-view-switching-on-test.gts`, with its _key
approvals_ module for the step below).

**Key approval in the same step.** The estimate carries `keyApprovals` (with
the caller as payer before switch-on), and the screen lists each declared
operation with its state: _Approved_, _You approve_ (a `payer` slot),
_Another person approves_ (naming the share's label and owner, or "The owner
of the key" when the owner is null), _No key shared_ (`nobody-yet`: the screen can't turn the
automation on, and its primary button becomes **Share a key**, which opens the
secure window's `share-key` page for the realm and reads the route again when
the page regains focus) or _Unavailable_ (the refusal's detail). When the switch-on (or resume)
answer's `meta.keyApprovals` isn't approved, the screen stays open on the
automation's wait. If any missing slot is the payer's, the screen reads what
the payer approves with the `list-waiting-automation-approvals` tool, naming
this automation alone (`GET /_key-bindings/waiting?realm=&automation=`), and
shows the change lines and the code beside **Approve**. Approve opens the
secure window with the `open-secure-window` tool's
`{ mode: 'approve', automation: <card id> }`, which opens `approve#automation=<card>` and
shows the same lines and code. The code covers exactly the automations asked
about, and is read again with each reread of the switch-on route, since an
edit to the script or the params changes the code and not `keyApprovals`. The window
asks the batch for the automation (`POST /_key-bindings/batch` with
`attributes.automation`, `automationApprovalBatch` in
`lib/key-binding-batch.ts`): every missing slot the signed-in person can give
(a `{{userKey}}` slot when they are the payer; an `{{apiKey}}` slot whose share
they own), across every card type the operations are on (each operation
carries `card` and `key`), with a slot bound and unchanged but not approved
for the automation answering `automation`. The window starts on the scheduled
runs (`initialUse`, unless a slot was last approved for open cards) and its
one confirmation names `automation: { id, version }`. The screen asks
`GET /_automation-switch-on` again each time the page regains focus and every
few seconds, and shows the automation as on once `keyApprovals.approved`.
Approvals only another person gives switch the automation on waiting, with no
window opened. The AI assistant's switch-on opens no window: the assistant
lists the waiting approvals, explains the changes and quotes the code, then
opens the window for the automations it listed, and names who gives the rest
from `shares`.

### The card's controls

The switch-on screen's opener (**Turn on**, or **Review and resume** for a
`caps-raised` / `batched-ai-enabled` pause) sits in the same row as the
other controls, styled like Turn off. Beside it, the isolated view's _Status_ section gives a
direct writer the automation's controls (`AutomationControls` in the
catalog's `automation/automation.gts`), each a Pret UI `Button` with an icon
that opens a Pret UI `AlertDialog` before anything is sent, and each a POST
through the `automation-request` tool:

| Control  | Shown when                                                                                 | Route                 | The confirmation says                                                                                                                                                                                                                                 |
| -------- | ------------------------------------------------------------------------------------------ | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Preview  | always                                                                                     | `_automation-preview` | the script runs now and saves nothing, and Boxel charges the clicker for running the Preview                                                                                                                                                          |
| Run now  | always                                                                                     | `_automation-run-now` | the script runs now and saves what it writes, on or off, and Boxel charges the clicker for running the automation                                                                                                                                     |
| Pause    | switched on, not paused or done                                                            | `_automation-pause`   | Boxel cancels the automation and ignores triggers until a resume; with open batches, that the pause holds each run waiting on a batch and Boxel still charges for the batched AI requests already sent                                                |
| Resume   | paused, for any reason but `caps-raised` / `batched-ai-enabled`, with a card monthly limit | `_automation-resume`  | runs the pause held go on; a run the pause stopped partway saved nothing and doesn't restart, nor do triggers that fired while paused; a viewer who isn't the payer is told they become the payer (named only where ADR 011 allows)                   |
| Turn off | switched on                                                                                | `_automation-remove`  | unlike a pause, Boxel forgets the payer and the limits they agreed to, so turning on again shows the switch-on screen; the card and script stay; with open batches, each run waiting on a batch is canceled and the batched AI requests still charged |

Preview and Run now send one `click` (`crypto.randomUUID()`) per
confirmation, so confirming again after a lost answer names the run the
first confirm started. Their 202 answer's run id opens that run's card
(_A run's card_), which shows the log, the timings, the cost and a Preview's
staged files, and opens _Runs_ on page 1, read again so it lists the run. Resume sends the card's own `caps.monthlyCredits`, as switch-on
does; a paused automation whose card sets no monthly limit offers no Resume
and a _Set a monthly limit to resume_ `Callout` whose button opens the
card's editor (`@editCard`). A refused request keeps the dialog open with the
route's `errors[0]`, titled by what Boxel didn't do; a request that lands
closes it and leaves a `Callout` saying what happened, which takes focus and
stays until the status has read past the control's outcome. A paused
automation whose `openBatches` has a held batch lists each one, with its
deadline, in a _Runs waiting on batched AI_ `Callout`.

Each waiting or running run in the _Runs_ list (not one whose `step` is
`commit`) has a **Cancel run** button, which confirms in an `AlertDialog` and
posts `_automation-run-cancel` with the run's id. A canceled run then shows
who canceled it, as every canceled run does.

Pause's confirmation says pausing doesn't stop the storage charge, and Turn
off's that turning off does (_The daily storage charge_ in the `pricing`
skill). A run's log scrolls inside a Pret UI `StickToBottom` capped at
24rem, following new lines while the reader is at the end.

A complete Preview's _Writes_ tab lists its staged files, each with a
**Show** toggle that reads the file through `GET /_automation-preview-file`
(`StagedFile`): UTF-8 text opens in a Pret UI `CodeBlock`, an image (by
extension) as a Pret UI `Image` from a blob URL, and any other file as a
download, never as raw bytes. The tab says how long Boxel keeps the files
(`writes.stagedKeptUntil`), or when and why Boxel dropped them
(`writes.stagedDropped`; see _The batch a Preview keeps_).

Host tests answer the routes with a virtual-network handler
(`tests/acceptance/automation-view-controls-test.gts`).

### The console's reads

The three GETs take the realm and the run or card as query parameters, check
direct write on the realm first, and answer `no-store`. A run of another
realm, or a run id that isn't a UUID, answers 404 as no such run, so a
writer of one realm learns nothing about another realm's runs.

**Identities follow ADR 011 §1.2.** An answer names a person's Matrix id only
to that person or to a viewer who shares a named realm grant with that
person (`shareARealmGrant`); anyone else reads `null`. Booleans say as much as
the viewer may know: `viewerIsActsAs`, `viewerCanceled` and
`canceledByAPerson` on a run's report, and `viewerIsPayer` on the storage
answer.

**`/_automation-run-report`** serves `readAutomationRunSummary`, which reads
the run as `readAutomationRunReport` does but counts the log instead of
returning the lines. The attributes:

- the run: `automation`, `trigger`, `dryRun`, `state`, `errorReason`,
  `errorMessage`, `credentialRefusal`, `actsAs`, `canceledBy`;
- `timings` and `cost`, as in _The run's report_ (`cost.creditsByKind` holds
  `ai`, `run`, `run_indexing` and `batched_ai`);
- `milestones`: the run's `RunMilestones` (_Run milestones and tasks_): the plan, each
  milestone reached with its time and tasks, the current one, the ones
  ahead, and the one a failed run was in;
- `log`: `{ lines, dropped, byLevel, byKind }`, line counts without the
  text. `/_automation-run-log` serves the lines;
- `callApiCalls` (`operation`, `method`, masked `destination`, `status` or
  `code`, `ms`, `bytes`) and `resolveCalls` (`model`, `status`, `ms`,
  `inputTokens`, `outputTokens`), one per `call-api` or `resolve` platform
  line, with the line's `seq` and `at`. Neither the report nor
  `/_automation-run-log` serves an AI request's cost, and the log route drops
  a `costInUsd` from a stored line's `data` (ADR 049 §1.4). A transform runs in the tab
  and has no platform line; the run's one `transform` script line tallies its
  transforms;
- `batches`: the batches of AI requests the run's passes sent, oldest first (`readRunAIBatches` in `ai-batches.ts`). Each is a `RunAIBatch`: `batchId`, `runId`, `milestone` (the one the pass was in), `requestCount`, `submittedAt`, `deadline`, `finalizedAt`, `state` and `stateReadAt` (OpenRouter's status as last read), `outcome`, `hold` (for a batch the run still waits on while no pass of it is going, why it waits on more than the batch, counted as the status route counts `held`: `paused` or `waiting-for-key-approval` while the automation is, `retrying` while the batch's `retry_at` is ahead; else null), and `cost` (`pending`, or `settled` with the credits of the batch's `batched_ai` charge and whether the settle job billed the estimate). _Reading a batch in the console_ says how the card shows them;
- `writes`: `count` (the row's `writes`), plus `staged` and
  `stagedReplacedBy` for a complete Preview, `committed` and `removed` for a
  run whose commit landed, and `committedRealms` for the other realms a
  run's commit saved files in, as `stagedFiles`, `stagedFilesReplacedBy`,
  `committedPaths`, `removedPaths` and `committedRealms` in _The run's
  report_;
- `unbatchedAI`: `{ reason, message }` from the run's latest `trigger` line
  with `data.unbatchedReason` (_Which passes batch_), absent when the run has
  none. `realm.automations.readRun` passes it through.

**`/_automation-preview-file`** serves `readAutomationPreviewFile`: 404 when
the Preview kept no file at `path`, 400 without a `path`. A file staged in
another realm the Preview wrote is named by that realm in `stagedRealm`, as
the report's `staged[].realm` gives it. The script chose
the bytes, so the route always answers `application/octet-stream` with
`X-Content-Type-Options: nosniff`, and the console picks how to show the file
from its path.

**`/_automation-storage`** serves `getAutomationStorage`
(`automation-files.ts`): `files` (`path`, `run`,
`createdAt`, `fileBytes`, `indexBytes`, and `runsAhead`, how many of the
automation's runs the run list puts ahead of the file's run, or null once the
run no longer exists) with the totals `fileBytes` and
`indexBytes`; `switchedOn` and the `payer`, who pays the storage charge;
`dailyCredits`, what one day of that storage costs at the server's prices
before rounding (`exactMeteredCredits` of a day's GB-months, `null` without
prices) with `pricingVersion`; and `charges`, the storage charges in
`credits_ledger` of the last 12 calendar months, the current UTC month and the
11 before it, newest first (at most 366, since an automation is charged at
most once a day, and every month listed is whole). A charge covers the days since the
previous one and is written once those days cost a whole credit (_The daily
storage charge_ in the `pricing` skill), so each one lists its span:
`{ day, firstDay, days, fileBytes, indexBytes, credits }`, where `day` is the
charge's last day (the day the ledger names it by), `firstDay` the first day
it billed, `days` how many days it billed (fewer than the span when the
daily job missed a day), and `fileBytes` and
`indexBytes` the bytes measured on those days, averaged. `trafficThisMonth`
(`readBytes`, `writtenBytes`, `credits`) is the file traffic of the
automation's own runs in the current UTC month, charged so far or not (_The
file traffic charge_ in the `pricing` skill). The days are the
`automation_storage_days` rows after the previous charge's day, starting no
earlier than the switch-on day, the same rows `chargeAutomationStorage`
summed (`storageCharges` in `handle-automations.ts`). Removing an automation
deletes its days measured since its last charge, which no charge will cover,
so a later charge never lists days from before a removal. `moreCharges` says
whether the automation has charges older than the ones listed.

### Calling them in development

Mint a realm-server session for a user who directly writes the realm, from
`packages/realm-server` (the dev stack signs sessions with the dev seed):

```sh
TOKEN=$(node -e "console.log(require('jsonwebtoken').sign({ user: '@user:localhost', sessionRoom: 'dev' }, \"shhh! it's a secret\", { expiresIn: '1h' }))")
REALM=https://localhost:4201/user/my-realm/
CARD=${REALM}automations/nightly-sync

curl -sk -H "Authorization: Bearer $TOKEN" \
  "https://localhost:4201/_automation-switch-on?realm=$REALM&automation=$CARD"

curl -sk -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"data\":{\"type\":\"automation\",\"id\":\"$CARD\",\"attributes\":{\"realm\":\"$REALM\",\"click\":\"$(uuidgen)\"}}}" \
  https://localhost:4201/_automation-preview
```

Name the realm by the URL its permission rows use
(`realm_user_permissions.realm_url`); a URL in another form isn't found as
one the caller writes, and is refused with 403. The same body with
`monthlyCredits` (the card's) switches it on at
`/_automation-switch-on`. A Preview or Run now answers its run's id; follow
the run in Postgres (_Diagnosing a run_) or at `/_automation-run-report`,
and the automation's row with `GET <realm>/_automation-status`.

## Preview and Run now

A direct writer starts a run of an automation at once, whether or not it is
switched on, acting as and charged to whoever clicked (not the payer). The
functions are in `packages/runtime-common/automation-manual-runs.ts`,
imported as `@cardstack/runtime-common/automation-manual-runs`:

- **`startAutomationPreview(ctx, request, options)`**: a run with
  `dry_run` true. The script runs as usual and sees
  `realm.current.automation.dryRun`, its writes are staged, and it stops
  before the commit, so the realm is left as it was.
- **`startAutomationRunNow(ctx, request, options)`**: the same run, which
  commits.

`ctx` is `{ dbAdapter, queue }`, `options` the `AutomationActorOptions` the
lifecycle functions take, and `request` is `{ automationId, realm, user,
click, declaration }`: `user` is whoever clicked, `click` a fresh id per
click, and `declaration` the card as `readAutomationDeclaration` read it.
Each checks, in this order, that the automation is in `realm`
(`outside-realm`), that the declaration is the card's own (`other-card`),
and that `user` is a direct writer of the realm (`not-a-direct-writer`,
asked with `isDirectWriterLocked` in the transaction that makes the row).
It then makes an ordinary run row, trigger `manual` (`MANUAL_RUN_TRIGGER`),
slot the click, `acts_as` the clicker, and enqueues it with
`enqueueAutomationRunJob` (`triggerKind: 'manual'`, the card's `seconds`
cap for the job's timeout, `scheduledAt` the row's `created_at`). The
declaration reader refuses a card trigger labelled `manual`
(`reserved-label`), so a click never shares a slot and dedupe key with a
scheduled run. A worker runs it exactly as it runs a scheduled run, through
`runAutomationAttempt`: every check that makes before the script starts
applies to it, as do the caps (`readRunLimits`: the card's caps, held to
the snapshot once the automation is switched on), the automation's
concurrency group, which queues a click behind a run of the same automation
already going, and the automation tier. The commit re-confirms the
clicker's direct write, as for any run.

The row's `dry_run` alone decides whether a run is a Preview: everything
after the run (its batch, its report, `lastSuccessAt`) reads the row. A job
whose `dryRun` disagrees with its row runs nothing and ends the run as an
error with `error_reason` `dry-run-mismatch`.

They answer `{ ok: true, run, job? }`, with the run `pending`. Sending the
same click again answers the same run: a pending one joins the job already
enqueued (the job's key is the run's), and a finished one isn't enqueued
again (`job` absent). A click that already started a run for someone else,
or a run of the other kind, is refused (`click-reused`). Both then move
through `pending`, `running`, and `complete` or `error`, like any run.

A Preview saves none of the realm writes, and its outside calls go out as in
any run. `dryRun` reaches the script as `realm.current.automation.dryRun`,
and the run uses the flag only to check the job against its row and to skip
the commit (`packages/runtime-common/tasks/run-automation.ts`), so every
`callApi` and `resolve` call in a Preview reaches the vendor and is charged.
The one difference in charging is batched AI: `handleSubmitAIBatch` refuses
a Preview's batch submit, so a Preview of a `batchedAI` automation sends its
`resolve` calls at the normal price (`ceilingCaps` reserves for it with
`batchedAI` off), where a scheduled run pays the batch price. A script
that changes something outside the realm (sends, creates, charges) checks
the flag before each such call. The boxel-skills `automation-authoring`
skill, _Outside calls in a Preview_, is what authors and the AI assistant
follow: the `dryRun` check with a log line of what the call would send,
the data in the request body rather than a realm URL the service can't read
before the commit, `cards.get` by key rather than `cards.search` for the
run's own writes, and an idempotency key on each change where the service
reads one, since a commit can fail after the call (for a service that reads
none, such as Slack's `chat.postMessage`, the section's fallback: record
each change on the item's card, look the item up at the service first where
the service allows, and tell the person a failed run can repeat the
change). When a Preview's outside call did something it
shouldn't have, read the run's `call-api` log lines (_Comparing a Preview
with a Run now_) and check the script against that section.

### The batch a Preview keeps

A Preview that finishes complete copies the files its attempt staged into
`automation_preview_files` (run, realm as `granted_realm`, realm-local path,
bytes and size), in the
transaction that finishes it, and then discards its overlay like every run
(ADR 027 §1.4). The copy is the batch the Preview shows, and nothing writes
to it afterwards. A Preview that errors or is canceled keeps nothing.

Only a person's latest complete Preview of an automation keeps its batch,
"latest" by when each was asked for (`created_at`, then `id`), not by when
it finished (`keepPreviewBatch` in `automation-runs.ts`). The finish that
keeps a batch deletes the batch of every earlier complete Preview by that
person of that automation and records itself in their
`preview_replaced_by`. A Preview that finishes after a later one has
completed keeps nothing, and records that one. The finishes of one
person's Previews of one automation take a transaction-scoped advisory
lock, so two finishing together never both keep a batch. A Preview is
never the automation's `lastSuccessAt`.

A Preview's files are temporary. Boxel keeps a complete Preview's batch for
`PREVIEW_FILES_KEPT_DAYS` (5) after the Preview finishes, or until the
automation is turned off, whichever comes first (`dropPreviewFiles` in
`automation-runs.ts`): the minute tick drops expired batches
(`dropExpiredPreviewFiles`), and `removeAutomation` drops the automation's.
Each drop records `preview_files_dropped_at` and
`preview_files_dropped_reason` (`expired` or `turned-off`) on the Preview's
run, which the run's report gives as `stagedFilesDropped`; a batch still kept
reports `stagedFilesKeptUntil`. A Preview stores nothing in the realm, so its
files never count toward the automation's storage.

To read a batch by hand:

```sql
SELECT path, size, convert_from(content, 'UTF8') AS text
  FROM automation_preview_files WHERE run_id = '<run id>' ORDER BY path;
```

### The run's report

`readAutomationRunReport(dbAdapter, { runId, user }, options)` answers
`not-a-direct-writer` unless `user` directly writes the run's realm, and
`missing` for no such run. Otherwise its `report` holds:

- `run`: the run row (`state`, `acts_as`, `dryRun`, `error_reason`, …);
- `timings`: the row's times, plus `queuedMs` (enqueue to first start),
  `runMs` (first start to finish, waits for batched AI included),
  `commitMs` (claim to landing), `countedMs` (the time the run's time limit
  counted, from `automationRunTimeLimitUse`: the earlier passes'
  `passes_tab_ms` plus the last pass from `pass_started_at` until
  `script_ended_at` or the finish, held to the `seconds` cap; a wait for
  batched AI and the commit don't count; while a pass's script runs, the
  earlier passes only) and `countingSince` (the running pass's start, which
  its time counts from; null unless a pass's script runs);
- `cost`: the run's charges in `credits_ledger` by `charge_kind` and in
  total (`credits`, `creditsByKind`), and the metered counts against its
  caps (`callApiCalls`, `callApiResponseBytes`, `resolveCalls`, `writes`,
  `aiCreditsSpent`, `aiCreditsReserved`);
- `log`: the run's log (`readRunLog`);
- `stagedFiles`: for a complete Preview, `{ path, size, realm? }` per
  staged file, the automation's own realm's first and then each other realm
  the Preview wrote (`realm`, the URL it is served at), each in path order.
  Empty when the script staged nothing, or when
  `stagedFilesReplacedBy` names the later Preview whose batch replaced
  this one's;
- `committedPaths`: for a run whose commit landed, the realm-local paths
  its commit line records (`data.paths` on the `commit` platform line).
  Absent when the log dropped that line at its cap (_The cap_); `cost.writes`
  still counts the files;
- `committedRealms`: the other realms the run's commit saved files in, in
  commit order, `{ realm, paths }` each, from their commit lines
  (`data.realm`). Present whenever one landed, including on a run whose own
  realm's commit failed after it.

The report carries no file bytes, since a Preview's batch can reach
`RUN_OVERLAY_MAX_BYTES`. `readAutomationPreviewFile(dbAdapter, { runId,
path, user }, options)` answers one staged file's `content`, for a direct
writer of the run's realm, or `missing` when the Preview kept no file at
`path`.

### Comparing a Preview with a Run now

Both read the realm and call every vendor fresh: nothing a Preview fetched
is reused by the Run now that follows it, and each pays its own `callApi`
and `resolve` calls. So a Preview shows what a run would write at the time
it ran, not what the next run will write. To compare them, set the
Preview's `stagedFiles` paths beside the Run now's `committedPaths`, and
read each file's committed text from the realm. A difference comes from
one of:

- an upstream answer that changed between the two runs (compare the
  `call-api` lines in both logs: status, size and time);
- the realm changing between them: a search reads what the realm held when
  the run started (_The run overlay_), and the commit leaves a file whose
  text matches the stored file's alone, though `committedPaths` names it
  too;
- the card or script changing between them (`script_hash` on each row);
- a cap reached in one and not the other (`error_reason` `hit-a-cap`).

`cost.writes` is 0 for a Preview, which commits nothing, and counts every
file the commit wrote for a Run now.

## The queue tier and worker lane

### The automation tier

A queued job's priority is a claim floor, not an ordering. A worker claims only jobs at or above its floor, oldest first among those. The tiers, from the comment block in `packages/runtime-common/queue.ts`:

| priority | constant                               | job                                |
| -------- | -------------------------------------- | ---------------------------------- |
| 10       | `userInitiatedPriority`                | user indexing (+ any user job)     |
| 9        | `userInitiatedPrerenderHtmlPriority`   | user prerender-html                |
| 5        | `automationInitiatedPriority`          | the job that runs an automation    |
| 1        | `systemInitiatedPriority`              | system indexing (+ any system job) |
| 0        | `systemInitiatedPrerenderHtmlPriority` | system prerender-html              |

The run-command job that runs an automation goes at `automationInitiatedPriority`, whatever started the run: its schedule, reconcile, one of its webhook triggers, a waiting run's next pass, Preview, or Run now. Import the constant from `@cardstack/runtime-common`. Don't write the number. The constant's importers are the complete list of what enqueues at the tier: when a run seems to wait at the wrong priority, `git grep -n automationInitiatedPriority -- packages` shows which entry points enqueue at it and which do not. A webhook command that is not an automation (`handlers/handle-webhook-receiver.ts`) is ordinary user work and enqueues at `userInitiatedPriority`.

The tier is for that job alone. Never enqueue index or prerender-html work at it. The indexing a run's writes cause takes whatever tier the realm's write path gives it. Two helpers place anything below 9 in the system tier: `isUserInitiatedTier` in `pg-queue.ts` decides how a writer lane waits on its family's exclusive jobs, and `prerenderHtmlPriority` in `jobs/prerender-html.ts` picks an index pass's HTML render tier. So an index pass at 5 would wait behind a system-tier full reindex in its family, and its HTML renders would drop to 0. The run-command job itself is outside both: it runs in its realm's `command:` concurrency group, which belongs to no lane family.

The tier sits above the system tiers so a run due at a set time is not queued behind a system backlog such as a full reindex. It sits below the user tiers so a run never takes a high-priority worker held for someone who is waiting.

### The lanes

The worker manager starts one worker per count in each lane. The list lives in `packages/realm-server/lib/worker-lanes.ts` (`workerSpecs`):

| lane          | option                | start-script variable              | floor | claims                                      |
| ------------- | --------------------- | ---------------------------------- | ----- | ------------------------------------------- |
| user-index    | `--userIndexCount`    | (none)                             | 10    | user-tier indexing job types only           |
| high-priority | `--highPriorityCount` | `WORKER_HIGH_PRIORITY_COUNT`       | 9     | all user-initiated work                     |
| automation    | `--automationCount`   | `WORKER_AUTOMATION_PRIORITY_COUNT` | 5     | automation runs and all user-initiated work |
| system-index  | `--systemIndexCount`  | (none)                             | 1     | indexing job types only, every index tier   |
| all-priority  | `--allPriorityCount`  | `WORKER_ALL_PRIORITY_COUNT`        | 0     | everything                                  |

The user-index and system-index lanes have no start-script variable: the deployed start scripts don't pass `--userIndexCount` or `--systemIndexCount`, so deployed workers run neither. The local development worker manager (`mise-tasks/services/worker`) runs one system-index worker, set by `WORKER_SYSTEM_INDEX_COUNT` in `mise-tasks/lib/env-vars.sh`; the test-realm and base-only worker managers (`services/worker-test`, `services/worker-base`) don't.

The automation lane defaults to 0 workers. With it at 0 an automation run is claimed only by the all-priority lane, in FIFO order with the system work there, so a deployment without the lane still runs every automation, just not ahead of a system backlog. When no run is due the automation lane's workers take user-initiated jobs. They never take system-tier work.

The tests that pin these claims are the `queue - automation lane`, `queue - automation runs without an automation lane` and `queue - automation lane and system-tier work` modules in `packages/realm-server/tests/queue-test.ts`, and `tests/worker-lanes-test.ts` for the lane list itself.

### Sizing the lane

- **Worker task memory.** The worker manager divides its task's memory across every worker it starts, automation workers included (`workerHeapLimitMb` in `lib/worker-heap-limit.ts`). Each automation worker added shrinks every other worker's heap in that task.
- **Prerender tabs.** An automation run is a run-command job, which runs its command in a prerender tab at its job priority. Each worker that can claim a run is one more tab the prerender servers may have to hold at once. See the `prerender-sizing` skill before raising the count.
- **The deployed counts.** The `prerender-sizing` skill's _Automation runs and the worker lanes_ records the counts each environment runs, why, what a run's tab was measured to cost, and how to measure it again.

### The prerender high-priority tier

The prerender server's page pool reserves headroom past `PRERENDER_PAGE_POOL_MAX`, up to `PRERENDER_PAGE_POOL_HIGH_PRIORITY_MAX`, for renders whose priority is at least `PRERENDER_HIGH_PRIORITY_THRESHOLD`. An automation run does not count as high priority there: the headroom is for a user who is waiting. That holds only while the threshold is above 5, so set it to `userInitiatedPrerenderHtmlPriority` (9). A threshold of 5 or less admits automation runs to the reserved headroom.
