---
description: Run one EvaluationCard against one or more models through the real assistant, judge each result against the card's success criteria, and record everything as cards. Asks which evaluation and which models when they are not given, and shows the browser as it works unless told otherwise. Usage /run-ai-assistant-eval [evaluation-card-url] [comma,separated,models] [headless]
---

Run an AI assistant evaluation end to end: `$ARGUMENTS`

The first token is the EvaluationCard URL, for example
`https://localhost:4201/user/evals/Evaluation/hello-world`. The second,
optional, token is a comma-separated list of models as the picker names them
(`"Claude Sonnet 4.6,GPT-5.5"`).

Every model run spends real money and takes minutes. Run each model once per
session. Never rerun a model whose result you have not read, and never loop.
A plan that repeats runs, as the `skill-change-eval` skill's does, runs each
repeat as its own session once the previous one is judged.

## 1. Ask what to run

**Ask before anything else.** The only work that comes first is reading the
files the options are built from, named below. Nothing else happens until the
answer comes back — no `curl` of the stack, no `pnpm eval:setup`, no run. The
preflight is step 2 for a reason: starting it first burns time on a run that
may not be the one the user wanted, and a stack that is down is worth
reporting after the choice, not instead of it.

Look at `$ARGUMENTS`. Ask with one `AskUserQuestion` call carrying every
question it leaves unanswered:

- no EvaluationCard URL and no evaluation name → ask which evaluation
- no model list → ask which models
- nothing about the browser → ask whether to watch it

If it answers all three, skip straight to the preflight. Otherwise every
unanswered one goes in the same call, so the user answers once and the run
proceeds without further interruption.

**Which evaluation.** Read every `eval-realm/Evaluation/*.json` under
`packages/ai-assistant-evals` and take `data.attributes.cardInfo.name` and
`.summary` from each — never a hardcoded list, because evaluations are added
by dropping a file in that directory. List all of them in the reply, numbered,
one line each as `name — summary`, with the summary copied word for word:
it already says what each prompt asks and what the eval tests, so do not
shorten or rephrase it. Then ask, with `hello-world` first (it is the
cheapest and the one to start from) and the rest by ascending cost. Each
option's label is the `name`, and its description is the `summary`, word for
word. Say in the question that "Other" takes any file name from the list. An evaluation's URL is
`https://localhost:4201/user/evals/Evaluation/<file name without .json>`.

**Which models.** Read every model the SystemCard offers
(`packages/catalog/contents/SystemCard/default.json` →
`relationships.modelConfigurations.*` → each card's `cardInfo.name`). That
list is the whole of what can be asked for: a model the SystemCard does not
list is not in the picker, and naming it fails the run at model selection.

Print all of them in the reply as a numbered list, name and lab per line, so
the third option below has something to refer to.

Then ask, three options:

- **Claude Sonnet 4.6** — the recommended single model. Minutes and cents.
- **GPT-5.6 Luna** — a single model from another lab, for a second opinion on
  the same evaluation.
- **Specify manually** — `all` for every model on the list, or any names from
  it, comma-separated. Say in the description that this is where the other
  thirteen live and that `all` costs dollars and the better part of an hour
  for a one-prompt evaluation, more for a two-prompt one.

An answer typed into the box is names or `all`, taken as given.

Take an answer the user typed into "Other" as given — it is a picker name or
an evaluation file name, not a new question.

**Whether to watch the browser.** Three options, watching first as the
default, because a run takes minutes and what the assistant does on screen is
most of what there is to see:

- **Watch it** — pass no flag. One headed browser with a window per model, all
  still running side by side, so watching costs no wall-clock.
- **Headless** — pass `--headless`. Nothing on screen.
- **One at a time** — pass `--headed`. A plain window, one model per turn; say
  in the description that this makes a sweep as long as the sum of its models.

Skip this question when the invocation already settled it — `headless` or
`no browser` in `$ARGUMENTS` means `--headless`, `headed` means `--headed`.

## 2. Preflight

- The dev stack is up: `curl -sk -o /dev/null -w '%{http_code}' https://localhost:4200/`
  prints `200`. If not, tell the user to start it (`mise run dev-all` with
  `OPENROUTER_API_KEY` set) and stop.
- The evaluations workspace exists and is current. From `packages/ai-assistant-evals`,
  `pnpm eval:setup` creates the writer's AI Assistant Evaluations workspace
  (endpoint `evals`) if needed and pushes
  `eval-realm/` into it; it is safe to run every time and takes seconds. Run
  it whenever the URL answers `404` or a file under `eval-realm/` changed.
- The eval users exist. `pnpm eval:users` signs in as each one and registers
  whoever is missing, and is safe to run every time. `pnpm eval` refuses to
  start if any is missing, so this is only ever a time saver, never the
  difference between a run that works and one that does not.
- Every eval user holds at least 3000 credits. A user that runs out mid-session
  gets "There was an error processing your request" from the assistant and the
  run is wasted, so top up before starting rather than after a failure. The
  balance is the sum of that user's `credits_ledger` rows, and a top-up is one
  `extra_credit` row — the only credit type that needs no subscription cycle:

  ```sh
  docker exec boxel-pg psql -U postgres -d boxel -c "
  insert into credits_ledger (user_id, credit_amount, credit_type)
  select u.id, 3000 - coalesce(sum(l.credit_amount), 0), 'extra_credit'
  from users u left join credits_ledger l on l.user_id = u.id
  where u.matrix_user_id like '%ai-assistant-eval-user%'
  group by u.id
  having coalesce(sum(l.credit_amount), 0) < 3000;"
  ```

  It tops up only the users below 3000 and is safe to run every time.

## 3. Run

From `packages/ai-assistant-evals`:

```sh
pnpm eval <evaluation-card-url> ["Model A,Model B"] [--headless]
```

Run it in the background and follow its output; a session with four models
takes five to fifteen minutes. The browser opens on the user's screen, so say
in one line that it is running and that the windows are the run, not something
to click. The runner:

- creates a session id and an EvaluationReportCard in the evaluation's realm,
- per model, in parallel: logs in as its own matrix user, creates a fresh
  workspace, copies the evaluation's initial cards and files into it, opens the
  assistant, picks the model, sends the prompt (and the follow-up prompts, one
  at a time, once the assistant is idle), waits until the bot is idle, checks
  that a card rendered, screenshots, reads the room's events,
- writes one EvaluationResultCard per model with the mechanical numbers
  (verdict, turns, cost, caching rate, duration, tool calls, notes, the
  screenshot, the skills the room had) and an empty quality score,
- prints one line per model with the result card URL, and writes
  `eval-results/<session-id>/session.json` with everything.

Watch the console for the irregularities the `ai-assistant-evals` skill lists (a
failed pill, a repeated tool call, a stuck pill). The runner
stops such a run itself; do not stop a run for being slow or expensive.

## 4. Judge every result

A conversation-only evaluation (`expectsNoWrites`, such as the `concierge-*`
ones) is judged as below, but there is nothing built to check: judge the assistant's
replies in the room against each criterion, and the snapshot only to confirm
nothing was written.

An evaluation with `judgedFromSnapshot` asks for no card on screen: its
prompts do not ask to see one, and the runner passes it on the writes and the
expected changes, or, when it expects none, on one card the assistant created
that indexed with no error. Judge every criterion from the workspace snapshot, and
do not count a missing card on screen against the run.

The runner cannot tell whether the work was right. That is your job, per
model, from four sources:

1. The workspace snapshot, `eval-results/<session-id>/<model>.workspace.json`
   — what the assistant left behind. **Read it before the screenshot.** It
   holds every source file under `files`, every indexed card document
   under `cards`, and the host routes the realm validated under `hostRoutes`.
   This is the only source that settles a criterion about the code or the
   data, so a criterion phrased about either is checked here and
   nowhere else:
   - a value that must be computed is a `computeVia` field in the `.gts`, not
     a number sitting in an instance. A screenshot cannot tell those apart.
   - one definition edited in place, not a second one written beside it —
     count the definitions in `files`, do not take the room's word for it.
   - a link field holds the cards it should, once each. Four entries where two
     were asked for is a duplicated link, and it shows here as four.
   - a computed value is arithmetically right: check it against the fields it
     derives from, in the same card document.
   - a rule in `realm.json` is a route the realm serves only when it is also
     in `hostRoutes`, the tree the realm validated. A rule that is in the
     file and not in the tree was dropped as invalid.
   - a card in the evaluation's `expectedChangedCards` is the target of the
     change: compare it with its seed bytes in the run's `evaluation.json`
     (base64 under `files[].content`, keyed by `path`). The
     result JSON's `changedCards` lists the ones whose data differs.
2. The screenshot next to it (open it with the Read tool): what the user would
   have seen, and whether it rendered at all.
3. The result JSON in `eval-results/<session-id>/<model>.json`: verdict,
   reasons, tool calls, realm writes, files written.
4. The room, when anything is unclear or the run did not pass:
   `node .claude/skills/inspect-ai-room/scripts/inspect-room.mjs timeline '<roomId>'`
   from the repo root, and `usage` for the cache and cost per turn.

A criterion the snapshot could settle but which was judged from the screenshot
or the room is not judged. If `workspaceSnapshot` is missing from the result,
say so in the analysis rather than scoring those criteria on appearances.

Take the evaluation's success criteria from `session.json`
(`evaluation.successCriteria`; they are numbered) and decide, one by one, with
evidence, whether each holds. Then score:

- **10**: every criterion holds.
- Otherwise start from 10 and take off `10 / n` per failed criterion (n =
  number of criteria), rounded to a whole number. A criterion that is half met
  (the field exists but is not shown, the edit landed but broke another view)
  counts as failed.
- **0**: the verdict is `model-failure`, or no card of the asked-for kind exists
  in the test workspace (an evaluation with `expectsNoWrites` asks for no
  card). A pass with the wrong card (a placeholder, an
  unrelated card, only the pre-copied card untouched) is also 0.
- An evaluation whose notes name a **known gap** is scored the same way, but
  the analysis says which failed criteria are the gap and which are the model.
- **Not scored**: the verdict is `host-failure`, `bot-failure` or
  `runner-failure`. The run says nothing about the model, so the result card
  leaves it out of the scores (tier `unscored`) whatever score is recorded.
  Record `--score 0` with an analysis that names the failure, and judge what
  the model did up to that point in the analysis.

Write the analysis as markdown: a checklist of the criteria with ✓ or ✗ and
one line of evidence each; then, for anything that failed or looked rough,
what went wrong and where the fix belongs, in this order of likelihood: the
skill text the model followed too literally or did not read, the prompt the
ai-bot builds, the host (a stuck pill, a rejected argument), the model itself.
Name the file or component for each suggested fix. Keep it under 30 lines.
Save it to `eval-results/<session-id>/<model>.analysis.md` and record it:

```sh
pnpm eval:judge <result-card-url> --score <0-10> --analysis-file eval-results/<session-id>/<model>.analysis.md
```

The card computes its effectiveness score (half the quality score, the rest
turns, cost, cache and time) and its tier: `failed` under 40, `rough` under
70, `good` under 85, `great` from 85.

## 5. Report

Reply with the report card URL, then one markdown table (not in a code
fence), one row per model:

| Tier | Model | Verdict | Quality | Turns | Cost | Cache | Time | Room |

Below it, one line per row that is not `great`: what went wrong and where the
fix belongs. Then the two money checks from the `ai-assistant-evals` skill: was the
cost reasonable for the model's price class, and did the prompt cache work
after the skill load. Do not paste the runner's console output or raw JSON.

When the user asked to circulate the results, also add the table and the
per-row lines as a comment on the Linear ticket they named, prefixed with
`_(Written by Claude on Matic's behalf.)_`.
