# Testing the Software Factory Locally

This guide walks through running the software factory on your own
machine, two ways:

1. **Scripted** — the Node orchestrator (`pnpm factory:go`), which
   drives the loop itself using Claude's and opencode's SDKs.
2. **Umbrella skill** — an interactive Claude Code session that runs
   the whole loop by following `docs/runbook.md`; there is no
   orchestrator process, the agent drives every step.

Pick whichever you want to exercise — the prerequisites are shared.

## Prerequisites

### 1. Download the latest Boxel CLI

The factory and the interactive flow both shell out to the published
`@cardstack/boxel-cli`. Install (or upgrade) it globally:

```bash
pnpm i -g @cardstack/boxel-cli@latest
boxel --version
```

`boxel --help` should list `lint`, `parse`, `test`, `realm`, and
`profile` among the subcommands. If any are missing, you're on an old
build — re-run the install above.

### 2. Make sure a Boxel profile is selected

Auth comes from the **active** Boxel profile. List your profiles and
confirm one is marked active:

```bash
boxel profile list
```

If none is active (or the active one points at the wrong realm
server), add or switch to the right one:

```bash
# First time — signs in through the browser. --allow-ai-credits lets an
# OAuth profile spend AI credits, which --agent openrouter needs.
boxel profile add --local --allow-ai-credits

# Already have profiles — switch the active one
boxel profile switch <profile-id>
```

Concrete example:

```bash
boxel profile switch localhost
```

### 3. Check out the boxel repo and navigate to the software factory

```bash
git clone https://github.com/cardstack/boxel.git
cd boxel/packages/software-factory
```

If you already have the repo, just:

```bash
cd <path-to>/boxel/packages/software-factory
```

The realm server at the URL you target must be reachable. If you're
publishing to **staging or prod**, it's already running — you just
need a profile whose credentials point at it (see step 2). If you're
working **locally**, start it yourself with `mise run dev-all` from
the monorepo root (starts realm server, host app, icons server,
Postgres, Synapse).

---

## Section 1 — Running the scripted software factory

This is the Node orchestrator. It owns the loop: it picks the next
unblocked issue, hands it to the agent (Claude's Agent SDK by default,
opencode for the OpenRouter backend), runs the validation pipeline,
and repeats. You run one command and watch it go.

**Generic command:**

```bash
pnpm factory:go \
  --brief-url <BRIEF_URL> \
  --target-realm <TARGET_REALM_URL> \
  --debug
```

- `--brief-url` — the source brief card describing what to build.
- `--target-realm` — the realm the factory creates and writes to
  (trailing slash, URL form).
- `--debug` — verbose logs: LLM prompts, tool calls + results, and
  QUnit `console.log` output as tests run.

> **Catalog reuse is on by default.** The agent consults the catalog
> before authoring and gets the `catalog-reuse` and
> `boxel-ui-component-discovery` skills. Pass `--no-catalog-reuse` to
> run without it — useful for measuring what the reuse path is worth,
> but not a normal run.
>
> The flag moves three things together, so the off state is genuinely a
> non-reuse run rather than a run given contradictory instruction: the
> two skills are not loaded, the system prompt's cross-realm firewall
> stays closed, and the turn prompts drop their reuse steps (the REUSE
> section, the Reuse decisions table and its `searched:` line, and the
> build turn's wiring step and self-audit).
>
> Base-realm type selection is deliberately **not** gated — choosing
> `EmailField` over `StringField` is not catalog reuse, so an opted-out
> run still picks the most specific base type.

**Concrete example (local):**

```bash
pnpm factory:go \
  --brief-url https://localhost:4201/software-factory/Wiki/sticky-note \
  --target-realm https://localhost:4201/user/sticky-note/ \
  --debug
```

**Concrete example (staging):**

Switch to a staging profile first (`boxel profile switch <staging-id>`),
then point both URLs at `realms-staging.stack.cards`:

```bash
pnpm factory:go \
  --brief-url https://realms-staging.stack.cards/software-factory/Wiki/sticky-note \
  --target-realm https://realms-staging.stack.cards/<your-username>/sticky-note/ \
  --debug
```

A successful run logs the seed issue, then each outer cycle as the
agent bootstraps the project and works through the implementation
issues, finishing with `outcome=all_issues_done`. See the README's
["What to expect on the command line"](../README.md) section for the
full log shape and the resulting target-realm artifact tree.

**See the result:** open the Boxel host app and navigate to the
target realm to browse the generated Project, Issues, card
definitions, instances, and Spec.

- Local: `https://localhost:4200/user/sticky-note/`
- Staging: `https://boxel-host-staging.stack.cards/<your-username>/sticky-note/`

---

## Section 2 — Running the factory using the umbrella skill (`runbook.md`)

Here there is **no** orchestrator process. You open an interactive
Claude Code session from `packages/software-factory/` (so the
`.claude/skills` symlink is discovered) and give it one instruction;
the agent follows `docs/runbook.md` end-to-end — bootstrap, per-issue
implementation, validators, and project completion — in a single loop.

Open the agent and paste the instruction.

**Generic prompt:**

```
Run the software factory per docs/runbook.md.
Brief: <BRIEF_URL>
Target realm: <TARGET_REALM_URL>
```

**Concrete example (local):**

```
Run the software factory per docs/runbook.md.
Brief: https://localhost:4201/software-factory/Wiki/sticky-note
Target realm: https://localhost:4201/user/sticky-note/
```

**Concrete example (staging):**

With a staging profile selected, point both URLs at
`realms-staging.stack.cards`:

```
Run the software factory per docs/runbook.md.
Brief: https://realms-staging.stack.cards/software-factory/Wiki/sticky-note
Target realm: https://realms-staging.stack.cards/<your-username>/sticky-note/
```

> Always include "per docs/runbook.md". Without it, the agent falls
> back to the SDK-orchestrator path described in this package's
> `CLAUDE.md` instead of driving the loop itself.

**See the result:** when the run finishes, open the Boxel host app
and navigate to the target realm to browse the generated Project,
Issues, card definitions, instances, and Spec.

- Local: `https://localhost:4200/user/sticky-note/`
- Staging: `https://boxel-host-staging.stack.cards/<your-username>/sticky-note/`

This is an example of what you should be seeing when you visit the newly created realm:

<img width="1889" height="1176" alt="image" src="https://github.com/user-attachments/assets/0ab22084-94a8-421b-831a-e6f54ec083bb" />

If you click on Issue Board, you will see that the software factory marked all the tickets as "Done":

<img width="1457" height="957" alt="image" src="https://github.com/user-attachments/assets/92fbbafa-3478-43aa-a93b-48bde4d9ea65" />

For the full breakdown of every step the agent performs, what it
invokes, and the expected output, see [docs/runbook.md](./runbook.md).
