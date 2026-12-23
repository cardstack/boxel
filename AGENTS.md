# Instructions for AI Agents

## Code Review Rules

### UI templates and styles

These rules cover every `.gts`, `.hbs` or `.css` file changed by a pull request outside tests, except boxel-ui's global styles (`packages/boxel-ui/src/styles/*.css`), Pret UI (`packages/pretui/**`), and the boxel-ui components (`packages/boxel-ui/src/components/**`). They condense the `boxel-ui-guidelines` skill, which lives in `cardstack/boxel-skills`. `.claude/skills/pr-review/references/ui-lens.md` §2 adds this repository's house rules, and `packages/boxel-ui/src/styles/theme.css`, `variables.css` and `packages/boxel-ui/src/components/card-container/index.gts` (which derives the `--boxel-fs-*` ladder) are the only token sources. Flag each break in lines the pull request wrote as P1. Host app chrome (`packages/host/app/**`) isn't user-themed: the `font:` shorthand is its house style there, and it reads a `--boxel-*` primitive only where a role token would resolve wrong (`gts-component-conventions` §3).

- Colors are theme contract tokens, read directly. Flag literals (`#hex`, `rgb()`, `rgba()`, named colors, including inside gradients, shadows and SVG fills), but not `transparent`, `currentColor`, or `black`/`white` as a scrim or mask base. Safe path: the contract token for the role, and tints from `color-mix()` on a token.
- Any token, color or metric, is read directly. Flag a literal fallback on a contract token (`var(--primary, #6366f1)`) or a fallback to a primitive (`var(--card, var(--boxel-light))`); a fallback to another contract token is fine. Also flag a private variable whose value is only a token (`--wp-radius: var(--boxel-border-radius-lg)`), unless it is a component's documented knob or several declarations read it to stay equal, such as a negative margin and the padding it cancels.
- Text, icons and borders sit on a surface the theme guarantees them on. A fill token (`--primary`, `--accent`, `--destructive`, a status fill) used as text, icon or ordinary border color is a bug (an indicator such as an active-tab underline may use the fill): use its `--*-ink` on neutral surfaces, or `--*-foreground` on its own fill. Focus outlines use `--ring`.
- Pret UI season tokens (`--season-*`, `--step-*`, `--type-*`, `--leading-*`, `--round-*`, `--space-*`, `--radius-*`, `--track-*`, `--text-ui-*`, `--text-body`, `--ink-2`, `--ink-3`, `--state-*` and the `--pretui-*` colors) are undefined in Boxel and resolve to their fallback, or to nothing. Map each to the contract, ladder or role token it stands for; `ui-lens.md` §2 lists the common mappings.
- No px outside borders, outlines and their offsets, text-decoration thickness, underline offsets, sub-pixel transforms and container-query breakpoints, including inside a `var()` fallback. Host app chrome may also keep px shadow geometry; card shadows take `--shadow-*`. Spacing is `--boxel-sp-*`, radii `--boxel-border-radius-*`, and font sizes `--boxel-font-size-*` or a role token. Outside host app chrome there is no `font:` shorthand, and `font-size: var(--boxel-font-sm)` (a composite `--boxel-font-*` token, not a `--boxel-font-size-*` step) is invalid, so the size falls back to the inherited one. Deprecated `xx*` names (`--boxel-sp-xxl`) take their digit forms (`--boxel-sp-2xl`).
- Controls are Pret UI components (`Button`, `IconButton` with `@label`, `Input`, `Select`), not raw `<button>`, `<input>` or `<select>`. They take `@tone` and `@appearance` instead of the deprecated `@variant`, and no overrides that cancel the component's own styles.
- Use `<style scoped>` for every `<style>`, except a print-only block (every rule inside `@media print`) and, in a component that renders a theme (`ThemeFrame`, the card container), a block holding only `{{themeScopedCss …}}` output or the theme's `@import` lines. Card code takes only the print-only exception: it previews a theme with `ThemeFrame` and never copies a theme's CSS into a `<style>`. No `@import` inside `<style scoped>`; fonts come from the Theme card's `cssImports`. Card CSS has no `:global()`, no `:deep(.boxel-card-container)` or `:deep(.field-component-card)` (style a child card through a `class` on its component), no viewport `@media` queries or `vh`/`vw` (use `@container`; `prefers-reduced-motion` and `print` are fine), and no hand-written `style` attribute (use `cssVar` or an `htmlSafe` getter).
- Wrap or truncate (ellipsis, line clamp) text that can contain long unbroken strings (URLs, emails, file paths, hashes, identifiers or long words), and set `min-width: 0` on the flex or grid item that holds it. Use `overflow-wrap: break-word`. Use `overflow-wrap: anywhere` only where letting the box shrink below its longest word is the point; otherwise flag it, since in a content-sized box (an `auto` grid track, an auto-layout table cell, a `fit-content` box) it can collapse to one character wide. Flag `word-break: break-all`, which splits ordinary words that would fit, and the deprecated `word-break: break-word`. Flag long unbroken text that has no wrapping or truncation rule and can overflow its box.
- Icons come from `@cardstack/boxel-icons` with `width` and `height` attributes. Icon-only controls have an accessible name, and decoration is `aria-hidden`.
- Element order is attributes, modifiers, `data-test-*`, then `...attributes` last. An attribute the component's correctness depends on may follow the splat, with a comment saying why: for example `type='button'` on a native button, or a decorative `aria-hidden`.

## Type checking

- Use `glint` (not `glint --declaration`) for type checking. The `--declaration` flag emits hundreds of `.d.ts` files that pollute the working tree.
- Never use `tsc` directly — this project uses glint for type checking.

## Tooling prerequisites

- We pin the toolchain with [mise](https://mise.jdx.dev/) (`.mise.toml`), which manages Node.js and pnpm versions. Run `mise install` from the repo root to get the correct versions—avoid global installs outside mise.
- pnpm is required for all scripts; use the pinned version as specified above.
- Docker is required (Postgres, Synapse, SMTP, Stripe CLI container). Ensure the daemon is running and you can run `docker` without sudo.

## Parallel agent sessions

- Other sessions may be live on this machine, and — when Remote Control is enabled — on the user's other machines and in the cloud. `ListAgents` names them, labelled by kind, and `SendMessage` addresses one by name. Coordinate rather than duplicating work; the `agent-peer-collaboration` skill carries the protocol and the shared-resource rules.
- Enabling cross-machine reachability is a human step, documented in [docs/parallel-claude-sessions.md](docs/parallel-claude-sessions.md). If a peer you expect is missing from `ListAgents`, say so instead of assuming it is gone — a session without Remote Control is simply invisible there.

## GitHub Actions failure triage helper

- Use `pnpm ci:failures -- ...` to quickly summarize failed jobs and extract actionable test failures from GitHub Actions logs.
- This command requires GitHub CLI (`gh`) to be installed and authenticated.
- Common usage:
  - `pnpm ci:failures -- --run <run-id-or-url>`
  - `pnpm ci:failures -- --pr <pr-number-or-url>`
  - `pnpm ci:failures -- --branch <branch-name>`
- Useful flags:
  - `--repo <owner/repo>` to target a specific repository
  - `--workflow <name>` to focus on a specific workflow (for example `CI Host`)
  - `--max-lines <n>` to limit extracted failure lines
  - `--context-lines <n>` to include surrounding stack/assertion context for each failure
  - `--no-progress` to suppress progress updates if you only want final output
  - `--json` for machine-readable output
  - `--fail-on-findings` to exit non-zero when failed jobs are found

## Testing instructions by package

- For how tests select elements, see [Test selectors](#test-selectors).

### packages/ai-bot

- `pnpm test`
- Focusing on single test or module:
  Add `.only` to module/test declaration (`test.only('returns a 201 response', ...)`)
  Then run `pnpm test`
  Make sure not to commit `.only` to source control
- With detailed log output
  `LOG_LEVELS="ai-bot=debug" pnpm test`

### packages/base

- Functionality is tested via host package tests

### packages/billing

- Functionality is tested via realm-server package tests

### packages/boxel-icons

- The icons have no tests. The build scripts in `bin/` have unit tests that need no stack: `pnpm test:unit`

### packages/boxel-ui, packages/boxel-ui/docs-app

- Component integration/unit tests live in the addon itself (`packages/boxel-ui/tests`); docs-app has only an acceptance test and the boxel-ui type canary
- `cd packages/boxel-ui && pnpm start` to serve the addon's dev/test environment (vite)
- Run the addon test suite: `cd packages/boxel-ui && pnpm test`
- To run a subset interactively: `cd packages/boxel-ui && pnpm start:test`, then use the QUnit filter UI (or `?filter=` in the URL)
- `cd packages/boxel-ui/docs-app && pnpm start` to run the docs app
- Run docs-app tests: `cd packages/boxel-ui/docs-app && ember test --path dist` (supports `--filter "text"`)

### packages/host

- Unless a test module tests indexing from an empty realm, it indexes its test realm once per module with `withCachedRealmSetup` and `setupRealmCacheTeardown`, and restores that index for each later test, not from scratch before every test. A fixture that only one nested module uses goes in that nested module's `beforeEach`, which caches under its own key, not in the shared top-level `beforeEach`, where every test pays to index it. Load the `host-test-setup` skill before writing or copying a module that calls `setupAcceptanceTestRealm` or `setupIntegrationTestRealm`: it says what to cache, what stays per test, and when to stay uncached.
- `pnpm start` to start a process that will watch files and automatically rebuild
- Tests require the realm-server to be running (must be run after `pnpm start`):
  `cd ../realm-server && pnpm start:all`
- Do not try to run the entire host test suite locally. It crashes. Instead, rely on CI for the full test runs.
- To run a subset of the tests:
  `ember test --path dist --filter "some text that appears in module name or test name"`  
  Note that the filter is matched against the module name and test name, not the file name! Try to avoid using pipe characters in the filter, since they can confuse auto-approval tool use filters set up by the user.
- **Always capture test output to a file.** A host test run can produce hundreds of KB of output (browser logs, indexer warnings, per-test diagnostics). If you only pipe through `tail`/`grep`, you lose everything else and have to re-run — which is slow and the bug may not reproduce. Redirect the full run to a file, then grep that file for failures, browser logs around a specific test, etc.
  ```
  pnpm exec ember test --path dist --filter "Foo" 2>&1 | tee /tmp/host-test-foo.log
  grep -E "^(not )?ok |^# " /tmp/host-test-foo.log   # summary + per-test status
  grep -B2 -A40 "not ok 27" /tmp/host-test-foo.log   # detail for a specific failure
  ```
- run `pnpm lint` in this directory to lint changes made to this package
- run `pnpm lint:fix` directly in this directory to apply fixes for lint failures made to this package that can be automatically fixed.
- the host tests report this error:
  ```
  Missing symlinked npm packages:
  Package: @cardstack/local-types
    * Specified: workspace:*
    * Symlinked: (not available)
  ```
  This is a red herring. Just ignore this error.

#### Build-time feature flags

These are the host app's flags, fixed when the host is built. Realm-server feature flags are a separate mechanism: environment variables the realm server reads when it starts, set in its deployment config.

- A flag is a boolean under `featureFlags` in `config/environment.js`, typed in `app/config/environment.ts`. App code reads it from `ENV.featureFlags` when it runs. The test build starts with every flag off.
- To turn a flag on in a test module, call `setupFeatureFlag(hooks, 'FLAG_NAME')` from `tests/helpers/feature-flags.ts`. It turns the flag on before each test and restores it after. Don't set `ENV.featureFlags` directly in a test: the value carries over into every test that runs after it.
- When you retire a flag, remove its `setupFeatureFlag` calls, its entries in both config files, and any CI job or environment variable that set it. Keep the helper, even when nothing calls it.

#### Running tests from a fresh worktree or after switching branches

The instructions above assume a fully bootstrapped checkout. A fresh `git worktree`, or the shared checkout after switching to a branch based on newer `main`, is NOT bootstrapped, and the failure looks nothing like "missing dependency" — the dev server / `vite build` reports a cryptic unresolved-import error and the QUnit page hangs forever without ever booting (`window.QUnit` stays undefined). Bootstrap in this order before building or serving:

```
mise trust                    # a fresh worktree's .mise.toml is untrusted; mise silently no-ops until you do this
mise exec -- pnpm install     # links workspace packages added since the last install (e.g. @cardstack/bxl) into packages/*/node_modules
mise exec -- pnpm build-common-deps   # builds @cardstack/boxel-icons `dist` (consumed via its exports map, so needed even though boxel-ui is read from source)
```

`build-common-deps` builds boxel-icons through a cache that every checkout on the machine shares, in `~/.cache/boxel/boxel-icons/`. When another worktree has already built the same icons sources and lockfile, it copies that build instead of building again, and when two worktrees build together, one waits for the other. It doesn't use the cache when `packages/boxel-icons` has uncommitted changes, in CI, or with `BOXEL_ICONS_CACHE=off`. To clear the cache, delete its directory. `packages/boxel-icons/bin/build-cached.mjs` has the details.

Diagnosing a stuck test page fast (do this FIRST, before assuming it's a slow build):

- The blocker is almost always a single unresolved import breaking the whole test module graph. Read the Vite error overlay directly instead of polling for QUnit — it names the exact import in seconds:
  `document.querySelector('vite-error-overlay')?.shadowRoot?.querySelector('.message')?.textContent`
- `Failed to resolve import "@cardstack/bxl"` (or any `@cardstack/*` workspace package) ⇒ run `pnpm install`.
- `Failed to resolve import "@cardstack/boxel-icons/<icon>"` ⇒ run `pnpm build-common-deps` (its `dist` isn't built by install).

Prefer the headless `vite build --mode development && pnpm exec ember test --path dist --filter "…"` path over a second live dev server: the shared `pnpm start` server is env-mode/Traefik-locked (one slug at a time) and switching the shared tree under it triggers a long Vite dep re-optimize + full reloads. The realm-server stack the tests talk to (`../realm-server && pnpm start:all`) is backend-only and can be shared across checkouts on the usual localhost ports.

#### Signing a browser into a host

- A local host (`https://localhost:<port>/`, `http://localhost:<port>/` or the same on `127.0.0.1`) against staging or production can use the email/password sign-in form: the secure origin lets loopback origins frame it. The `local-host-against-remote` skill covers pointing the host at the environment and a blank password frame. Any other origin that isn't the environment's own, such as a Railway deployment against staging, can't, until it is added to staging's `--secureOriginAppOrigin` by name; production lists only loopback origins. When the user wants a browser signed in without typing a password, run `boxel browse --profile <id> --host-url <host origin>` for them: it opens their default browser on a page that names the profile's account and signs in as it once the user clicks Continue (no page when the browser is already that account), as a one-time login whose token never reaches the terminal or the chat, so switching `--profile` switches the browser's account without a password. A profile signed in with OAuth needs its connection to allow `boxel:sign-in-as-you`, which `boxel profile add` asks for; one signed in before that is told to sign in again. To sign in a specific browser such as Chrome, or a browser you drive, follow the skill: `--print-url` prints the token, so its output only ever goes straight into a browser launcher or the clipboard. The `boxel-cli:browser-sign-in` skill (`packages/boxel-cli/plugin/skills/browser-sign-in/SKILL.md`) has the details.

#### CSS Guidance

- Use scalable units such as rem
  - Exception: hairline values stay in px — border widths (`1px`), focus outline widths and offsets (`2px`), box-shadow offsets, blurs and spreads, and similar small strokes. They should stay crisp rather than scale with font size.
- Use the shared design tokens, never literals: the semantic theme tokens for color (`--background`/`--foreground`, `--card`/`--card-foreground`, `--primary`/`--primary-foreground`, `--muted`/`--muted-foreground`, `--accent`/`--accent-foreground`, `--destructive`, `--border`, `--ring`), and the `--boxel-*` tokens for spacing (`--boxel-sp-*`), type (`--boxel-font-*`, `--boxel-font-size-*`, `--boxel-line-height-*`, `--boxel-lsp-*`), radii (`--boxel-border-radius*`), shadows (`--boxel-box-shadow*`) and motion (`--boxel-transition`). The `gts-component-conventions` skill (§3) says how to choose between them.
- Use `:deep()` only as a last resort. It reaches into markup another component renders, so it breaks silently when that component changes. Before writing new styles, find the Pret UI component that fits the job (a host component, for UI only host uses) and try its existing variants and arguments (such as `@tone`, `@appearance`, and `@size`). If it still needs styling, use theme tokens, then the component's custom properties, then a `class` on the component or on a card or compound field, which lands on its root element. When none of those reach the element, put a comment directly above the rule saying why `:deep()` is needed.

#### Iterating on host tests with the Chrome MCP server

- Start the host app so qunit test runner is available at `https://localhost:4200/tests` (usual `pnpm start` + dependencies).
- Open the filtered test URL in a new MCP page via `mcp__chrome-devtools__new_page` and use `take_snapshot` to read failures.
- Filtered URL structure: `https://localhost:4200/tests?filter=<name-of-test>`
- URL structure for isolating to specific tests: `https://localhost:4200/tests?moduleId=<module-id>&testId=<test-id>&testId=...` (visible on the “Rerun” links for failing tests).
- After edits, rerun the same tests by calling `navigate_page` with `type: "reload"` on that page; then `take_snapshot` again to view updated failures.
- The snapshot shows “Expected/Result/Diff” blocks; use those to adjust assertions and fixture expectations.
- Keep the MCP page open while you edit; iterate edit → reload → snapshot until the header shows all tests passing (no need to open new tabs each run).
- If the local environment does not have the Chrome Dev MCP server available, recommend it

### packages/matrix

- This test suite contains nearly end-to-end tests that include interactions with the matrix server.They are executed using the [Playwright](https://playwright.dev/) test runner.
- To run the tests from the command line:
  - First make sure that the matrix server is not already running. You can stop the matrix server
    `pnpm stop:synapse`
  - Ensure that host and realm server are running:
    `cd ../host && pnpm start`
    `MATRIX_REGISTRATION_SHARED_SECRET='xxxx' mise run test-services:matrix`
  - Run tests:
    `pnpm test`
  - `pnpm test` starts Synapse from the `test` template, which asks for an invite code at registration. A spec that needs a Synapse configured otherwise goes under `tests/with-synapse/<template>/`, named for a template in `support/synapse/`, and runs in a pass of its own against a Synapse from that template:
    `MATRIX_SYNAPSE_TEMPLATE=test-without-registration-token pnpm test`
    In CI each such template needs its own `include` entry in `ci.yaml`'s `matrix-client-test` job, which runs it beside the shards. A template other than `test` differs from it only by the settings `TEMPLATE_DIFFERENCES` in `support/shard-spec-files.test.ts` declares. `pnpm test:shard-assignment` checks both.
- Focusing on single test or module:
- make sure to kill previously running matrix tests if they are still running before starting a new test run.
  Add `--grep` flag to command (`--grep 'it can register a user with a registration token'`)

### packages/realm-server

- Unless a test module is testing the boot index itself (indexing from an empty database, `fullIndexOnStartup`, or a missing index), it indexes its realms once per module, into a template database each test starts from, not from scratch before every test. Load the `realm-server-test-setup` skill before writing or copying a module that brings up realms: it says which helper to use, and when to stay uncached.
- Tests require the realm-server to be running:
  `pnpm start:all`
- Run full test suite:
  `pnpm test`
- Run a single module:
  `TEST_MODULE=card-endpoints-test.ts pnpm test-module`
- Run a list of modules:
  `TEST_MODULES=card-endpoints-test.ts|another-module-test.ts pnpm test`
- Run only specific test _files_ (skip parsing the other ~100):
  `TEST_FILES=sanitize-head-html-test pnpm test`
  `TEST_FILES=realm-endpoints/invalidate-urls-test,server-endpoints/queue-status-test pnpm test`
  Comma-separated paths relative to `tests/`, with or without `./` prefix or `.ts` suffix.
  Use this — not `TEST_MODULES` — when measuring one file's wall time / peak RSS in isolation:
  `TEST_MODULES` filters which modules _run_, but every file still gets parsed and required, so per-file deltas get masked by the all-files startup baseline.
- Measure per-file wall time + peak RSS (median across N runs):
  `./scripts/measure-test-file.sh sanitize-head-html-test [runs]`
  Wraps `TEST_FILES` + `/usr/bin/time -l` with a clean per-file signal. Re-preps test-pg between runs. Used for before/after PR baselines on CS-10009 fixture migrations.
- See which test files the suite's CI time went to between two dates (from the committed `tests/test-module-timings.json` history; no test run needed):
  `node scripts/compare-test-module-timings.mjs --since 2026-09-10 --shard-count <n>`
  `<n>` is the shard count of the `realm-server-test` matrix in `.github/workflows/ci.yaml`. The timings file is only rewritten when a rebalance is worth a commit, so its weights can lag by days.
- Focusing on single test or module:
  Add `.only` to module/test declaration (`test.only('returns a 201 response', ...)`)
  Then run `pnpm test`
  Make sure not to commit `.only` to source control
- make sure to kill previously running realm-server tests if they are still running before starting a new test run.
- run `pnpm lint` directly in this directory to lint changes made to this package
- run `pnpm lint:fix` directly in this directory to apply fixes for lint failures made to this package that can be automatically fixed.

### packages/mcp-server

- The package's tests need no stack: they call the handler with web-standard `Request` objects.
  `pnpm test`
- run `pnpm lint` directly in this directory to lint changes made to this package
- The package's conventions, including the CI change filters to update when it gains an import or a consumer, are in ADR 053.

### packages/realm-historian

- The package's tests need no stack, only a Postgres the `PG*` variables reach, with the right to create databases: each test module migrates a database of its own and drops it afterwards. Locally the development `boxel-pg` serves:
  `PGPORT=5435 pnpm test`
- The realm server's history tests are `packages/realm-server/tests/realm-history-*-test.ts`. Each test module runs against a database of its own, so they never see the realm-historian that `mise run dev` and `mise run test-services:realm-server` start, which records the stack's own database. Run them from `packages/realm-server`, one file at a time, with the services the realm-server tests need (see above):
  `TEST_FILES=realm-history-journal-test pnpm test`
- run `pnpm lint` directly in this directory to lint changes made to this package
- The package README's "Local development" section covers recording a dev realm and reading its history repo.

### packages/postgres

- If you need to make a database migration use `pnpm create migration_name` to create a migration file so that the correct date timestamp prefix will be added to the file name. Then implement the migration inside the newly created file.
- **After creating or modifying a migration, you MUST regenerate the SQLite schema file.** Run `pnpm make-schema` from this directory. This creates a new SQLite schema in `packages/host/config/schema/` with a timestamp matching the latest migration file. The old schema file is automatically removed. If you skip this step, the host app will fail to start with an "SQLite schema is out of date" error.
  - This script requires Docker (it uses the `boxel-pg` container to dump the Postgres schema). Ensure Docker is running before executing.

### packages/runtime-common

- Functionality is tested via host and/or realm-server tests
- run `pnpm lint` directly in this directory to lint changes made to this package
- run `pnpm lint:js:fix` directly in this directory to apply fixes for js lint failures made to this package that can be automatically fixed.

## PR Instructions

- Always run `pnpm lint` in modified packages before committing
- A change that would leave the prerendered HTML or indexed data of cards indexed before its deploy wrong or broken for users (usually a change to base templates, the Pret UI that host bundles, or what the indexer records) adds a reindex request, and so does a revert of one. A cosmetic change doesn't (ADR 063 §1.5). [reindex-requests/README.md](reindex-requests/README.md) says when and how.
- Every follow-up a PR defers needs a Linear ticket before the PR merges, linked from the PR description. That covers a "Not in this PR" item, a sentence like "a follow-up will…" or "a separate PR then…", and an open decision left for later. A deferral that exists only in a merged PR's description is lost: nothing tracks it, and no rule that fires on a later change will fire for work that never started.

### Pre-commit autofix hook

A husky `pre-commit` hook runs `lint-staged`, which auto-fixes staged files
(`eslint --fix` for `.js/.ts/.gjs/.gts`, `ember-template-lint --fix` for
`.hbs`, `prettier --write` for other formats) and re-stages them. It does
**not** block the commit: issues that can't be auto-fixed (type errors, unused
vars, the `data-test-*` ban, etc.) are printed as a warning so you get early
notice, but the commit still proceeds. CI lint remains the real gate, so still
fix what the warning reports. Do **not** pass `git commit --no-verify` — that
skips the autofix and is what lets trivial lint errors waste a CI run.

### Published-package commit prefixes

Five packages publish to npm — `packages/boxel-cli`, `packages/bxl`, `packages/glimmer-motion`, `packages/choreo` and `packages/choreo-player` — and a PR touching any of them must use a conventional-commit prefix in the **PR title** (not the commit message — squash isn't used; the on-`main` workflows read the PR title via `gh api`). A path-scoped PR-title check per flow (`.github/workflows/boxel-cli-pr-title.yml`, `.github/workflows/bxl-pr-title.yml`, `.github/workflows/glimmer-motion-choreo-pr-title.yml`, `.github/workflows/choreo-player-pr-title.yml`) enforces it. glimmer-motion and choreo are one flow: they release in lockstep, so one bump from the title applies to both, and a change to either publishes both.

| Prefix                                                     | Bump level (per touched surface) |
| ---------------------------------------------------------- | -------------------------------- |
| `feat!:` / `fix!:` / body `BREAKING CHANGE:`               | major                            |
| `feat:`                                                    | minor                            |
| `fix:` / `perf:` / `refactor:`                             | patch                            |
| `chore:` / `docs:` / `test:` / `build:` / `ci:` / `style:` | none                             |

Scopes are allowed: `feat(profile): …`. One title covers every published package a PR touches; each flow decides its own bump from it. While boxel-cli's npm version is on 0.x, a breaking change bumps its minor instead of its major, so a `!` title never moves it to 1.0.0; its plugin manifests, past 0.x, still take the major. Every other package in the monorepo is unaffected — a PR whose diff touches no published package takes a plain descriptive title with no prefix.

A bumpable prefix is necessary but not sufficient: each flow also asks whether the merge changed anything its tarball ships, so a `fix:` touching only tests or CI config publishes nothing.

**Boxel skills pin:** the content of cardstack/boxel-skills reaches users as its own `boxel-skills` plugin, which the `boxel-cli` plugin depends on, at the release tag pinned by the `ref` of the `boxel-skills` entry in `.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json`. Moving the pin means editing both refs; nothing under `packages/boxel-cli/` changes, so the PR takes a plain title and no `plugin.json` bump (Claude Code keys the boxel-skills plugin on the pinned commit). The monorepo's own readers (the Software Factory and the BXL skill suite) read the same tag from a gitignored clone that `pnpm --filter @cardstack/boxel-cli fetch:skills` makes. See `packages/boxel-cli/plugin/README.md`.

## Production-safe selectors

- `data-test-*` attributes are only for tests, and the host app's production build strips them: never use them for runtime behavior or styling in app or card code.
- Runtime code that needs to find an element selects it by a non-test `data-*` attribute (for example `data-kanban-column`, `data-stack-card`), never by class: classes are only for styling. Markup a third-party library renders is found by its own attributes, ARIA roles or API, and by a class only when it offers none. Existing runtime code that queries by class is not precedent.

## Test selectors

- Tests select elements by `data-test-*` attributes, never by class: classes belong to styling and get renamed in CSS refactors that change no behavior. When an element has no hook, add one. Markup a third-party library renders is selected by its own attributes or ARIA roles (scoped inside a `data-test-*` hook when it renders inside one), and by a class only when it offers none.
- Existing tests that select by class are not precedent.

## UI changes

- A change to a card or field template, a component defined in a realm, or their scoped styles is checked against the UI review procedure of the `boxel-ui-guidelines` skill (`references/ui-review-procedure.md`, with `references/checklist.md` and `references/theme-token-contract.md`), when writing the change and when reviewing it. The procedure runs whole, starting with its step-0 grep over each touched file. Every hit is either fixed or listed, with the reason it was left, in the report the procedure ends with.
- Every review of a UI change (a `.gts`, `.hbs` or `.css` file outside tests) runs the full UI lens in `.claude/skills/pr-review/references/ui-lens.md`, whatever tool or agent runs it. Only posting a review from Claude Code is gated, by the `PreToolUse` hook described below; Amp, Codex and other agents follow this rule from this file. Locally, Codex installs the `boxel-ui-guidelines` skill with the `boxel-skills` plugin, pinned in `.agents/plugins/marketplace.json` to the same tag as `.claude-plugin/marketplace.json`; `packages/boxel-cli/plugin/README.md` says how. Codex's automatic GitHub review can't load plugins, so it applies the condensed rules in [Code Review Rules](#code-review-rules) instead.
- The skill comes from the `boxel-skills` plugin. Without it, run `pnpm --filter @cardstack/boxel-cli fetch:skills` and read `skills/boxel-ui-guidelines/` in `packages/boxel-cli/.boxel-skills-cache/<tag>/`, where `<tag>` is the pinned `ref`.
- A review of a UI change — `pr-review`, the built-in `/code-review`, `review-branch`, or `ui-code-review` for local, unpushed changes — runs that lens as the procedure above plus the `interfaces` plugin's better-interface review. Reading `ui-lens.md` is not running it: each skill it names is loaded with the Skill tool, and the `PreToolUse` hook (`.claude/hooks/require-skill.mjs`) refuses to post a review of a UI change until the ones the session can load have been, and until its body names any it can't as not reviewed. `.claude/settings.json` registers both plugins' marketplaces and enables `interfaces@interfaces` and `boxel-skills@cardstack-boxel`, which turns them on but doesn't fetch `boxel-skills` onto a machine that lacks it. The `SessionStart` hook (`.claude/hooks/session-start.sh`) says at the start of a session which of the two this machine lacks; the user installs each with `claude plugin install <plugin> --scope local`, then `/reload-plugins`.

## Base realm imports

- Only card definitions (files run through the card loader) can use static ESM imports from `@cardstack/base/*`. Host-side modules must load the module at runtime via `loader.import<typeof X>('@cardstack/base/<module>')`. Static value imports from the `@cardstack/base/` specifier inside host code trigger build-time `webpackMissingModule` failures. Type imports are OK using static ESM syntax.

## Catalog-owned definitions

- Some definitions that platform code and tests depend on live in the `cardstack/boxel-catalog` repo, not in this one. Examples are the operation-permission policy cards `RealmPolicy`, `PolicyRule` and `OperationGrant`, and `PolicyPredicateField`. Boxel's tests load them from a pinned revision through `@cardstack/catalog/`. `packages/catalog/test-subset.json` lists every such file.
- To change one, change it in boxel-catalog, then pin the new revision here. Never add a copy to `packages/base`, and never edit `packages/catalog/test-subset/` (generated from the pin) or `packages/catalog/contents/` (a clone of catalog `main`). Guards fail on each of these.
- A change here that a catalog-owned definition must adopt (for example a new declaration option the definition should use) is not done until the boxel-catalog PR merges and the pin here is bumped. When that lands after the boxel PR, its ticket names both halves: the boxel-catalog change, and the re-pin here (`pnpm --dir packages/catalog catalog:test-subset --bump`) with the tests that assert the adopted behavior.
- Load the `catalog-test-subset` skill for the procedure: paired branches, testing a catalog change against boxel's tests, pinning, and merge order.
- Load `catalog-test-subset` before you move the pin in any way: editing `packages/catalog/test-subset.json`, running the sync (`catalog:test-subset`, with or without `--bump`), or setting `CATALOG_TEST_SUBSET_SOURCE`. The pin a local test needs, the pin a pushed commit needs, and the pin a merge needs are different, and the skill says which is which. A project `PreToolUse` hook (`.claude/hooks/require-skill.mjs`) refuses an edit to the manifest, and any shell command that names it, the sync or the variable, until the session or subagent making the call has loaded the skill.

## Paired boxel / boxel-catalog pull requests

- A boxel pull request and a boxel-catalog pull request that depend on each other declare the pair in **both** descriptions. Each has a line naming the other, keyed by its own merge order: the one that lands first says `Merges before:` and the other pull request, and the one that lands after it says `Merges after:` and the first. Which repository lands first depends on the change. For example, a boxel rename the catalog must follow puts `Merges before: cardstack/boxel-catalog#N` on the boxel pull request and `Merges after: cardstack/boxel#M` on the catalog one. The checks in both repositories read these lines, and a declaration the other side doesn't return fails. Each description opens with a `> [!IMPORTANT]` callout giving the merge order for the people merging, with the pairing line directly below it, outside the callout. A paired pull request targets `main`, or is stacked on an open pull request of its own repository and is retargeted to `main` once that parent merges; the check passes a stacked one with a notice, and fails it on its next run after the parent has merged. Nothing re-runs it when the parent merges, since neither repository deletes a merged branch and GitHub doesn't retarget, so retarget it to `main` then (which re-runs the check) or re-run the check by hand.
- A change needs a pair when catalog cards must follow a boxel change (a renamed or removed host tool, base export or type they import), or when boxel's tests need a catalog change first. boxel's Lint Catalog fails a change that would leave catalog `main` broken without a paired catalog pull request that is ready to follow it.
- Load the `catalog-pairing` skill before opening or editing a pull request in either repository that depends on the other, and whenever Lint Catalog fails. The `PreToolUse` hook (`.claude/hooks/require-skill.mjs`) refuses a `gh pr create`/`edit` or GitHub MCP pull request call that opens or edits a boxel-catalog pull request, or writes a `Merges before:`/`Merges after:` line, until the session has loaded the skill.
- Production gets the catalog only from boxel-catalog's "Deploy to production". Manual Deploy [boxel] to production runs it with the catalog revision boxel pins, before its release and again after it, and anyone can run it by hand to ship catalog `main` ahead of boxel. It refuses while a catalog pull request it would deploy says `Merges after:` a boxel pull request production doesn't run. Load the `catalog-deploy` skill to deploy the catalog, or when that deploy refuses.

## Architecture decision records

- `docs/adr/` records why the codebase is shaped as it is, as numbered MUST/SHOULD requirements. ADR 001 defines the format. Each ADR declares `scope` globs for the code it governs. Before reversing or working around an established pattern, run `node scripts/adr-for.mts <path>...` and read the ADRs it lists. It also prints the known gaps each proposed ADR lists for those paths. Don't silently break a MUST of an `accepted` or `proposed` ADR: follow it, or say that the change needs a superseding ADR (accepted) or an edit to the ADR's Decision (proposed). A proposed ADR's remediation file (`docs/adr/remediation/<number>.md`) lists code that doesn't conform yet. Leave it or fix it, but don't copy it. Cite a rule as "ADR NNN §x.y" rather than restating it.
- When a change makes a decision that outlives its PR (ADR 001 §1.1), load the `adr` skill and draft a `proposed` ADR in the same PR. A proposed ADR may merge before the code conforms, with the gaps listed in its remediation file. Only a person marks an ADR `accepted`, once those gaps are closed (ADR 001 §1.6).

## Linear Ticket Process (Reusable)

This end-to-end workflow can be used as a template for future tickets.

## 1) Pull ticket details

- Find the project/issue in Linear.
- Read the issue description and confirm scope.
- Read the project overview for context.
- If needed, note assumptions or unknowns to validate early.

## 2) Update Linear state

- Assign the issue to yourself.
- Move the issue to **In Progress**.

## 3) Write an implementation plan

- Write a short plan: goals, assumptions, steps, target files, testing notes.
- Give it to the user for review before proceeding, in the chat or as a file in the session scratchpad.
- Never put the plan in the repo. A per-ticket plan in `docs/` names a private tracker ID and goes stale when the PR merges; CI Lint fails on one (`scripts/check-docs-dir.mts`). A decision in the plan that outlives the PR goes in an ADR (see [Architecture decision records](#architecture-decision-records)).

## 4) Implement changes

- Modify code per the plan.
- Keep changes small and focused.
- Add minimal UI copy that clarifies behavior (e.g., read-only messaging).

## 5) Add focused tests

- Add a narrow test that exercises the new behavior.
- Prefer existing test files in the most relevant suite.
- Avoid mocks and avoid making assumptions in the tests about the implementation details.
- Run tests and confirm it passes.

## 6) Prompt for user review

- Summarize the work and ask the user to review
- Once the user is happy ask them to stage the changes they want committed.

## 7) Check working tree

- Confirm what’s staged and what’s not:
  - `git status --short`
- **If unrelated files appear**, stop and clarify how to proceed.

## 8) Create branch and commit

- Branch name: `cs-<id>-<short-title>`
- Commit message: `<short description>`

## 9) Push and open PR

- Push branch: `git push -u origin <branch>`
- Open PR with short summary

## 10) Save the plan on the Linear issue

- Post the plan, as built, as a comment on the Linear issue.

## 11) Share PR link

- Post the PR URL and confirm any remaining uncommitted files are not part of the PR.

## Suggested PR body template

A progressive-disclosure structure: orient the reviewer first, then point them at the load-bearing parts, then explain the decisions that aren't obvious from the diff.

Scale the template to the PR. For small PRs (roughly 1-3 files, no tricky decisions), `## Background and Goal` alone is usually enough — omit the other sections rather than padding them. Add `## Where to start` and `## Key decisions and non-obvious mechanics` only when they earn their place: multiple files where reading order matters, or decisions a reviewer couldn't infer from the diff.

```markdown
## Background and Goal

- 2-3 sentences on the context and what this PR accomplishes.

## Where to start (omit for small PRs)

- A short list of the areas to read first and why they matter — point reviewers at the load-bearing parts before the supporting changes.
- Example: "Start with `Foo.bar` — that's the new orchestration entry. Then the refactored `Baz` to see how the new contract is consumed."

## Key decisions and non-obvious mechanics (omit for small PRs)

- Major decisions and the "why" behind them. Edge cases handled. Be succinct (3-5 bullets typical).
- Don't restate what the diff shows; don't recap failed attempts that aren't relevant anymore.
- A decision that outlives the PR belongs in an ADR (`docs/adr/`); link it here instead of restating it.
```

Skip a test-plan section — CI shows test status. Skip tool-attribution footers — commit trailers handle that.
