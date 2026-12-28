# AI assistant evals

Drives the real host, the real ai-bot, and the real provider from Playwright,
one fresh workspace and room per model. Two entry points share the flow:

- `pnpm eval:models` sends one prompt (a hello-world build by default) to each model
  and prints one graded row per model. Use it to decide which models the
  SystemCard should list.
- `pnpm eval <evaluation-card-url> [models]` runs an EvaluationCard: its
  prompts, its success criteria, and the cards and files the workspace starts
  with come from the card, and the outcome is written back as cards next to it.
  The `/run-ai-assistant-eval` command in `.claude/commands` drives this and the
  judging that follows.

## Evaluations

An evaluation is three cards, defined in `eval-realm/evaluation.gts`. They
live in a workspace of the person running them, not in a shared realm:
`pnpm eval:setup` creates a workspace at the endpoint `evals`, shown as
"AI Assistant Evaluations", for the writer user (the same create-realm call
the app's "new workspace" dialog makes) and pushes everything under
`eval-realm/` into it. Locally the writer is `user`, so the workspace is
`https://localhost:4201/user/evals/` and shows up on that account's dashboard
under that name. Setup can run again at any time; it writes every file
over, and it reapplies the display name, so `--name` renames a workspace that
already exists. `--endpoint` only takes effect on a new one, since the
endpoint is the URL.

- **Evaluation** (`Evaluation/*.json`): `assistantPrompt`, optional
  `followUpPrompts` sent one at a time once the bot is idle, `successCriteria`
  a judge scores against, `initialCards` and `initialFiles` copied into the
  test workspace before the prompt (same path relative to the realm root, so
  relative `adoptsFrom` references keep working; the cards are opened in the
  stack so they are in the message context), `skillFeatures` switched on in
  each room before the first prompt (`EVAL_SKILL_FEATURES` adds more, and a
  name with a leading `-` leaves one out; `pnpm test` fails on an evaluation
  that lists a feature the ai-bot doesn't register), `expectedChangedCards`
  naming the seeded cards the prompt asks to change (when set, the runner's
  rendered-card check needs every one of these changed from its seed, and one
  of them shown in the stack or the preview panel, not only embedded in another
  card), `promptCards` naming, by position, the open card each prompt is about
  (the runner brings it to the top of the stack before that prompt, since only
  a stack's top card goes into the message context), `secondsPerPrompt`
  replacing the default 200 s time target for each prompt,
  `automationApprovals` naming operations of seeded cards to approve for
  automations only before the first prompt (each with `card`, one of
  `initialCards`, its `operation`, and `keyFrom`: `own-key` for the eval user's
  own key, or `share` for a key `EVAL_SHARE_OWNER` shares into the test
  workspace; the assistant's invocation of the operation is then refused
  "Interactive use not approved"), `expectsNoWrites` marking a
  conversation-only evaluation (the run passes when every prompt was sent and
  nothing was written, with no card to render; any write fails it, as does a
  seeded card that no longer holds its seed data), `blockSecurePopups` making
  the browser block every popup on Boxel's secure origin (`window.open` answers
  `null` there, as for a popup opened outside a click, so the app shows its
  "Open the popup" dialog; the browser the runner drives otherwise never blocks
  one, and the result's notes say how many it blocked; a run where
  `open-secure-window` ran, so the popup opened, with none blocked is a
  `runner-failure`, while a call the host rejected for its arguments stays the
  model's miss), `judgedFromSnapshot` marking an evaluation whose prompts do
  not ask to see a card, as a person who only asks for the work would not (the
  run passes when every prompt was sent and a write was applied, with no card
  on screen; a card in `expectedChangedCards` must still change, but need not
  be shown, and an evaluation that names none needs one card the assistant
  created indexed with no error; the judge settles every criterion from the
  workspace snapshot), `seedScript` naming a seed script whose cards are copied
  in too (see below), and a query-backed `sessionReports` list.
- **EvaluationResult**: one per model per session. The runner fills the
  mechanical fields (verdict, turns, cost, caching rate, start and end, tool
  calls, notes, the screenshot, the skills the room had). A judge fills
  `qualityScore` (0 to 10) and `analysis` with `pnpm eval:judge`. The card
  computes `effectivenessScore` (half quality, the rest turns, cost, cache and
  time) and `effectivenessTier` (`failed` under 40, `rough` under 70, `good`
  under 85, `great` from 85).
- **EvaluationReport**: one per session, with a query-backed `results` table
  and the total cost.

Thirty-five evaluations ship. `hello-world` is the smallest build there is, one
definition and one instance shown on screen — the one to start from, and the
one to reach for when checking that a change did not break the basics.
`linkedin-profile-computed-edit-restyle` is the step up: one definition with a
computed field and two instances, then a follow-up that adds a field, edits the
definition and both instances in place, and restyles the card.
`cookbook-computeds-links-instances-restyle` is the substantial one: two definitions linked by a
`linksToMany`, a computed field on each, three instances, and then a follow-up
prompt in the same room that changes only the look, so it also grades whether
the assistant edits its own work in place instead of writing it again.
`reading-list-save-then-answer` grades the reply rather than the build: a small
card with three instances, then a list and a closing line the user asks for once
everything is saved. It catches a final reply that shrinks to a one-sentence
acknowledgement after the write passes its correctness check.
`multi-part-build-tool-library` grades whether the assistant finishes what it
was asked for: one prompt lists the eight parts of an app and asks for the
first two, and three follow-ups play a user who asks for the other six, then
tells it to stop asking which part to do next, then says "keep going". The
result's notes count the hand-backs, `realm.ask` questions included, that ask
the user something or offer the next step; the judge narrows that to
permission questions and checks for parts left out without a word.
`reuse-service-desk-build` and `reuse-listing-ownership` grade catalog reuse:
how much of a brief the assistant answers from catalog parts, and whether it
references a catalog definition or installs its own copy. The three
`search-route-*` evaluations check that a search runs through a
`run-realm-code` script. The three `mutation-*` evaluations change card
data, never a definition, one task per prompt in a single session, each task
on its own card. `mutation-field-values` fills a card with sample data,
redacts personal information and sets an enum, and moves dates to today while
keeping them relative. `mutation-lists` adds entries to `containsMany` fields,
adds an item to a list of mixed item types, and edits a list whose items link
to cards. `mutation-links` moves linked cards from one `linksToMany` to
another, and changes a linked card rather than the open one. Their seeds live
under `eval-realm/card-mutation/`, most with a decoy card beside the one to
change, and their criteria are judged by comparing each card's seed with what
the workspace snapshot holds afterwards. Three tasks cover a known gap, where
the skills say nothing or a tool silently does the wrong thing (the phone in
the sample data, the mixed-type list, and the list whose items link to
cards); their notes say so, and they are expected to fail there until it is
fixed.
The two `bulk-*` evaluations change many cards from one prompt, one task per
prompt in a single session. `bulk-vendors-invoices` sets all 45 vendors to
NET 30 (6 already are) past customer cards with the same field, lists the
unpaid invoices more than 60 days overdue as of a date the prompt names, and
makes every vendor adopt from a subclass, which takes more files than one
`run-realm-code` call can write. `bulk-records` raises the variant prices of 110 coffee products, more
than two pages of what a search returns when it names no page size, and
reassigns a leaving agent's open tickets, which is a link change. Their
definitions live under `eval-realm/bulk-operations/`, with the vendors and
invoices beside them; `bulk-records` builds its 159 cards from a seed script.
Their `expectedChangedCards` list a sample of each task's targets, and the
judge checks the rest from the workspace snapshot.
`api-orders-sales-report` builds a Sales Report card from a month of orders
saved from a shop's orders API: 420 orders in one JSON file, which its seed
script writes, with string prices and four payment statuses. It grades whether
the assistant reshapes the data with `realm.transform` rather than a
JavaScript loop in the script, and whether the totals are exact to the cent.

`site-pages-shop-website` asks for a website in the words of a person who is
not a developer: "Make me a website for my outdoor shop. Add a few sample
categories and products." It ends with the sentence that tells the assistant to
ask no follow-up questions, as the other build evaluations do. The prompt names
no route, no link helper and no file, and the workspace starts empty. The
assistant has to work out that a website needs host routes in `realm.json` and
`hrefTo` links in the templates. The prompt does not ask to see a card, so the
evaluation is `judgedFromSnapshot`. The judge reads the rules from `realm.json`
and the routes the realm kept from `hostRoutes`, both in the workspace
snapshot: a rule that is in the file and not in `hostRoutes` failed validation.
The snapshot reads the routes once the index has caught up with `realm.json`,
and says in `errors` when it had not. The test workspace is not published, so
no page is requested; the judge works out which card an address serves from the
routes and the indexed cards.

The two `enchant-*` evaluations start from a static file in an otherwise empty
workspace and ask the assistant to upgrade it into a Boxel app, then edit the
app in a follow-up prompt. `enchant-static-menu-page` turns a café's hand-made
HTML menu (`eval-realm/enchantment/cafe-menu.html`, 13 dishes in three
sections) into a card per dish and a menu card, then adds a dish and marks one
sold out; the judge checks every dish against the page, and whether the menu
keeps the page's look through a theme rather than copied hex values.
`enchant-csv-plant-tracker` turns a plant-care spreadsheet, which its seed
script writes as a CSV, into a card per plant with a computed next-watering
date and a dashboard of the plants due, then records two waterings and adds a
plant. The judge reads the run day off the CSV itself (a row watered one day
before), since the result's start time is in UTC.

Three evaluations test the assistant as a guide to Boxel rather than a
builder. Each asks five questions in one session, with a Project card open,
and is conversation-only (`expectsNoWrites`): `concierge-questions` (where
am I, what Boxel can do, a kanban board, Claude Code, cost),
`concierge-keys-and-integrations` (API keys, a card's colors and fonts, data
from another website, moving a card between workspaces) and
`concierge-workspace-help` (a broken link, an empty search, the catalog, a
report, slow indexing). A judge grades each answer against the criteria, and
the routing check below shows whether the assistant opened the skill that
covers each question.

An evaluation's `expectedReads` turns on the routing check: one entry per
prompt, in order, each a list of skill files any one of which covers it
(paths in the skills realm, such as `api-keys/SKILL.md`; a path ending
in `/` stands for every file under it). An empty entry means the answer needs
no read. The runner credits each `readRealmFile` whose result was applied to
the prompt it followed (edits of earlier messages and `boxel-debug:` commands
aren't prompts), counts a file read after an earlier prompt as already in
context, and counts only files in the skills realm: neither workspace cards
nor the always-loaded `index.md` are skill reads. A read by URL is matched
against where the realm server's prefix map serves the skills realm; when the
map can't be read, only reads by prefix are recognized and the run's notes
say so. A path missing from the skills clone
(`packages/skills-realm/contents/skills`, or `EVAL_SKILLS_DIR`), or under a
feature the run turns off, is reported as unchecked rather than missed. The
result card shows the outcome per question, its notes give one line per
question, and the summary prints `routing N / M`. The note that an enabled
skill feature's `SKILL.md` was never read is left out for a feature whose
skill an expected read names, since the routing rows cover it. `pnpm test`
runs the check's unit tests.

An evaluation's `readBeforeFirstWrite` turns on a second check: a list of
groups of skill files, each met by any one of its files (the same paths as
`expectedReads`), that must all have been read before the run's first write.
An empty group is ignored.

The first write is the first turn that asked for one, applied or not: a
`run-realm-code` script that writes and then throws reports failed, but the
files it wrote are saved. A `switch-submode` call with `createFile` counts too,
when it was applied.

A read is an applied `readRealmFile` call, or a literal path read with
`realm.fs.readText` in an applied `run-realm-code` call. A skill file enabled on
the room counts as read from the first turn. A read counts only on a turn before
the first write: a read the model asks for in the same reply as the write was
not in front of it when it wrote.

A run with no write reports `n/a`. A group read only on or after the first
write, or never read, is not met. A group whose files the skills don't serve, or
whose feature is off, is unchecked. The run's notes give one line per group,
and the result JSON carries the outcome as `readBeforeWrite`.

Unlike the routing check, it changes the verdict: a run that would pass but
wrote before a group was met is a `model-failure`. It leaves the verdict alone
when the skills realm's URL can't be read, since reads made by URL can't be
matched then, and the notes say so.

`linkedin-profile-computed-edit-restyle` uses it. Its card is one a person will
look at, asked for with no feel and no follow-up questions, so it must read
`boxel-design` or the design-playbook before its first write.

Add one by adding a JSON file under `eval-realm/Evaluation/` and running setup
again. An evaluation that wants a card or a file already in the test workspace
puts it in `initialCards` / `initialFiles`; the runner copies those in before
the prompt. A set too large to keep as fixtures comes from a seed script
instead: a module in `eval-seeds/`, registered in `eval-seeds/index.ts`, that
builds card documents by path from the realm root, the way host tests hand a
realm its `contents`, and names which of them are initial, prompt and
expected changed cards. A path may also hold a string, written to the file as
it is, for a text file such as a CSV. The evaluation names it in `seedScript`.
The runner builds the cards when a run starts and copies them in with the
rest, and the run's `evaluation.json` records them as the seeds the judge
compares against. A seed script never uses a random source: criteria quote its
counts and values, so every run must start from the same bytes. The one
exception is a date the criteria state relative to the run day, such as the
`houseplants` seed's last-watered dates, a fixed number of days before the
day the run starts.

A skill change that targets a core use case adds an evaluation that shows the
problem it fixes; the `skill-change-eval` skill in `.claude/skills` covers how.

```sh
pnpm eval:setup                                    # once, and after editing eval-realm/
pnpm eval https://localhost:4201/user/evals/Evaluation/hello-world
pnpm eval linkedin-profile-computed-edit-restyle "GPT-5.6 Luna"   # the file name under eval-realm/Evaluation/ works too
pnpm eval https://localhost:4201/user/evals/Evaluation/hello-world "Claude Sonnet 4.6,GPT-5.5" --headless
pnpm eval:judge https://localhost:4201/user/evals/EvaluationResultCard/<id> --score 8 --analysis-file notes.md
```

`pnpm eval` signs in as the writer, reads the evaluation and the bytes of its
initial cards and files into a bundle (`eval-results/<session-id>/evaluation.json`),
creates a session id, writes the report card, runs the spec with
`EVAL_BUNDLE` and `EVAL_SESSION_ID` set and the per-session results directory,
then writes one result card per model, uploading the screenshot into the
workspace. `--no-cards` skips every write.

How the browsers show up is one flag. The default is to show them: a single
headed browser with a window per model, all still running side by side, so
watching costs no wall-clock (`--tabs` names that explicitly). `--headless`
shows nothing. `--headed` gives a plain window but runs one model at a time,
which makes a sweep as long as the sum of its models. The eval users that drive the
browsers never touch the evaluations workspace: they get the bundle. The
writer is `EVAL_WRITER_USER` / `EVAL_WRITER_PASSWORD` (default `user` /
`password`); `EVAL_REALM_SERVER_URL` (default `https://localhost:4201`) is
where setup creates the workspace.

## Run

Start the dev stack first (`mise run dev-all` with `OPENROUTER_API_KEY` set for
the ai-bot). Then, from `packages/ai-assistant-evals`:

```sh
EVAL_MODELS="Claude Sonnet 4.6,Claude Opus 4.8" pnpm eval:models
```

`pnpm eval:models:headed` shows the browser, one model at a time. `pnpm eval:models:tabs` opens
every model as a tab of one headed browser and runs them at once.

- `EVAL_MODELS` — comma-separated model names as the picker shows them
  (substring match, case-insensitive, must match exactly one option). The
  picker keys options by ModelConfiguration card id, not model id, so names
  are the stable handle; the model id actually used is read back from the room
  and recorded. Default: `Claude Sonnet 4.6`.
- `EVAL_PROMPT` — the prompt to send. Default: `create a hello world card and show it`.
  Ignored when `EVAL_BUNDLE` is set (`pnpm eval` sets it).
- `EVAL_RESULTS_DIR` — where the JSON, screenshots and `summary.md` land.
  Default `eval-results/`; `pnpm eval` uses `eval-results/<session-id>/`.
- `EVAL_USERS` / `EVAL_PASSWORD` — comma-separated local matrix users, one per
  model, all with the same password. Default `ai-assistant-eval-user-1` … `-5` / `password`.
  Register them once from `packages/matrix`, per user, with
  `MATRIX_USERNAME=ai-assistant-eval-user-1 MATRIX_PASSWORD=password node
./scripts/register-test-user.ts` — the `pnpm register-test-user` script
  hardcodes its own username and ignores the env. Each user must be
  different: which room the assistant panel opens on is that account's own
  state, so two browsers signed in as one account race over it and a prompt
  can land in the other model's room. A run that puts more models than users
  on screen at once stops before it opens a browser.
- `EVAL_SHARE_OWNER` — the local matrix user whose share fills a
  `automationApprovals` entry with `keyFrom: share`, made a writer of the test
  workspace to share into it. Default `ai-assistant-eval-key-sharer`;
  `pnpm eval:users` registers it with the eval users.
- `EVAL_PG_CONTAINER`, `EVAL_PG_DATABASE`, `EVAL_REALM_SECRET_SEED` — where
  the runner writes the secure-origin session it seeds `automationApprovals`
  with, and the seed it signs that session's token with. Default `boxel-pg`,
  `boxel`, and the local stack's seed.
- `EVAL_HOST_URL`, `EVAL_MATRIX_URL` — default `https://localhost:4200`,
  `http://localhost:8008`.
- `EVAL_MAX_MINUTES` (default 15) is a safety net only: a run still going after
  that is stopped. Nothing else about pace stops a run; slow runs are graded.
- `EVAL_STALL_SECONDS` (default 180): how long a turn may show "Generating
  results" with no new text in the panel before the run stops it as stalled.
  A tool call that writes a whole app can stream past three minutes without
  the panel's text growing, so a long build raises it (600 for
  `multi-part-build-tool-library`).
- `EVAL_BOT_USER` — the ai-bot's matrix id. Default `@aibot:localhost`.

Results land in `eval-results/` (git-ignored): `summary.md` (the table), one
JSON and one screenshot per model, and Playwright traces for failed runs.
A run also prints the table at the end.

## What a run does

1. Logs in, creates a new workspace with a unique name, enters it.
2. Opens the assistant, creates a room, selects the model, keeps mode `act`.
3. Sends the prompt (in an evaluation: copies the initial cards and files
   first, and sends each follow-up prompt once the bot is idle) and waits
   until the bot is idle: no message streaming, no
   tool pill applying or waiting for approval, no pending Accept. The run is cut
   short only when it has clearly gone wrong (three turns in a row with a
   failed or invalid tool call or an error alert, or eight in all, the same
   call repeated three times, a pill stuck past the host's tool timeout) or
   after the safety wall clock.
4. Looks for a rendered card in the stack that is not the workspace index, not
   a card the run seeded, and has no error state; for an evaluation with
   `expectedChangedCards`, checks each of those against its seed and waits
   for the index to catch up first. Screenshots the page.
5. Reads the room's Matrix events: turns, tokens, cost, tool calls and their
   outcomes, run-realm-code writes and other writing tool calls, files written.
6. Classifies: `pass` (card rendered, and at least one applied run-realm-code
   or other writing tool call), `model` failure (never wrote, wrong
   tool, gave up), or `host` failure (a pill stuck applying, a
   tool with no result, the tab left the workspace). Keeps the room id so the
   room can be inspected afterwards.

Models run in parallel, `EVAL_WORKERS` at a time (default 5), each as its own
matrix user in its own browser context, workspace, and room; the ai-bot works
rooms of different users concurrently. Starts are staggered
(`EVAL_STAGGER_SECONDS`, default 40) to keep the dev server's first page loads
apart, and a run fails itself if a second prompt shows up in its room.
`eval:models:headed` runs one worker so there is one window to watch; `eval:models:tabs`
opens one incognito window per model in a single browser.

The `ai-assistant-evals` skill, in the repo root's
`.claude/skills/ai-assistant-evals/SKILL.md`, explains the
benchmarks and how to read a run. `assistant-eval.spec.ts` is the flow,
`run-result.ts` the result shape and the grade, `room-analysis.ts` the numbers
from the room, `matrix-api.ts` and `realm-api.ts` the two APIs, `eval-card.ts`
the evaluation reader and workspace pre-population, `eval-setup.ts`,
`run-eval.ts` and `judge-result.ts` the evaluation entry points, and
`eval-realm/` the cards themselves.
