---
description: Single-file operations against a Boxel realm. Use when the user wants to read, write, list, delete, lint, or touch (force-reindex) one file in a realm by URL — without a full sync.
---

# File operations

Wraps the `boxel file` subcommands that operate on a single path inside a realm. Prefer these over `realm sync` / `realm push` when only one or two files need to move.

## When the user asks to...

The realm URL is always passed via `--realm`, the realm-relative path is positional.

| Ask                                           | Run                                                                            |
| --------------------------------------------- | ------------------------------------------------------------------------------ |
| "read a file from the realm"                  | `boxel file read <path> --realm <realm-url>`                                   |
| "write / upload one file"                     | `boxel file write <path> --realm <realm-url>` (content from stdin or `--file`) |
| "list files in a realm"                       | `boxel file list --realm <realm-url>`                                          |
| "delete a file from the realm"                | `boxel file delete <path> --realm <realm-url>`                                 |
| "lint a card definition" / "check for errors" | `boxel file lint <path> --realm <realm-url>`                                   |
| "force re-index this file"                    | `boxel file touch <path> --realm <realm-url>`                                  |
| "force re-index everything"                   | `boxel file touch --all --realm <realm-url>` (use sparingly)                   |

## `touch` — when it matters

`boxel file touch` is the escape hatch for "the realm has the right file but wrong derived state." Common cases:

- A `.gts` definition was updated remotely but instances using it still show the old shape — touch one instance to force re-indexing.
- A linked card was renamed and dependents haven't picked up the new path.

Touch is cheap. Reach for it when you suspect indexing didn't pick up a recent change.

## `lint` — what it checks

`boxel file lint` runs the realm's lint endpoint against a file. It catches Boxel-specific issues that generic TypeScript linters miss (bad `adoptsFrom` paths, wrong `linksTo` vs `contains`, missing fitted format). Use it before pushing new card definitions.

`boxel lint --realm <realm-url>` runs the same lint over every module in the realm, or over one with a path: `boxel lint <path> --realm <realm-url>`.

### Card definition problems

Messages from `@cardstack/boxel/definition-syntax` name a form in a card or field definition that the platform can't read without running the module, such as a JavaScript `computeVia`. Each ends with a reason code and a link to its entry in the [authoring reference](https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md), which has the fix.

- **Their lines are the file's own,** in both commands, even when the file isn't formatted. Messages from every other rule give the line after autofix and formatting, which can differ.
- **`[fixable]` marks one that `boxel file lint --fix` repairs.** The last line of the output gives the command. For a local file, include `--file <local-path>`, or the fix goes to the copy in the realm. `--fix` also applies every other autofix and formats the file, then lists what is left at the lines of the file it saved. Read that list: a repaired formula can show a further problem that its string form hid. `--json` never writes, even with `--fix`.
- **They are warnings or errors depending on the realm server's rollout stage.** Warnings leave the exit code at 0. Errors make it 1, except with `boxel file lint --json`, which exits 0 whenever the lint ran: read `messages` there.
- **`--json`** gives each one's `code`, `url` and `fixable`, and the result's `stage`: `shadow` means the rule is off, `browser-fallback` that it warns, and `node-only` that it errors. So a clean result at `shadow` says nothing about the definitions. With neither `stage` nor `definitionsNotChecked`, the realm server is too old to check a file as written: the lines are those after autofix, and problems autofix repairs aren't listed.
- **"couldn't be checked as written"** on stderr (`definitionsNotChecked` in the JSON) gives the reason, usually a missing platform import, such as `field`, or a name imported twice. The file isn't clean then, even beside `No lint issues found`. Any definition problem still listed for the file is at its line after autofix. Fix the reason first (`--fix` repairs both), then lint again.
- **"checked without the modules they import"** on stderr (`importsNotChecked` in the JSON) means the realm server gave up on looking up what the file imports, so a problem with a parent, field type or BXL helper from another module may be missing. The note isn't itself a problem to fix, but the file isn't known to be clean either: lint it again in a moment.

## After you write

- `boxel file write` has saved the file when it exits 0. Never write the same file again because a check failed or is pending.
- `boxel file write` doesn't lint. Before writing a `.gts` or `.ts`, run `boxel file lint <path> --realm <realm-url> --file <local-file> --fix`, which fixes what it can in the local file, then fix what it still reports.
- Check the write with the client request id it printed: `boxel realm indexing-errors --realm <realm-url> --touched-by <client-request-id>`. The first line says `clean`, `errors` (listed), `pending` (still indexing), `index-failed`, `incomplete` or `no-index-pass`; see "Checking one write" in [`/boxel-cli:indexing-errors`](../indexing-errors/SKILL.md#checking-one-write).
- On `pending`, run the same check again right away. It waits for the indexing itself, 10 seconds by default and up to 50 with `--wait`.
- On `index-failed`, the file is saved but its index job failed; the line gives the reason. Don't write the same file again: show the user the reason, and once the cause is fixed, index it again. For a `.gts` or `.json` file, run `boxel file touch <path> --realm <realm-url>`. Touch skips every other extension, so write a `.ts` or other text file again with a small change, such as a blank line at the end: the realm doesn't index a write that changes nothing.
- On `no-index-pass`, check the id and the realm. A write that changed nothing isn't indexed, so it has no index job either.
- On `incomplete`, the report followed only part of the indexing. Run `boxel realm indexing-errors --realm <realm-url>` without `--touched-by` to check the whole realm.
- On `errors`, read each file it names with `boxel file read`, fix it from that text, write it, and check that write. After three rounds, stop and show the user what remains.
- A `.gts` change reindexes every card of that type and everything that imports it, so its check takes longer and errors can appear on cards you didn't touch.
- Search can miss what you just wrote. Read it by path with `boxel file read`, or run `boxel realm wait-for-ready` before `boxel search`.
- No write checks what the file holds first: it replaces it. When someone else may edit the file, read it right before you write.
- If the command fails without an answer from the realm, such as a dropped connection, the write may have landed. Read the file before writing it again.

<!-- generated:commands:start -->

## Commands

_Generated from the boxel-cli Commander tree by_ `pnpm build:plugin`. _Edit prose outside the generated block — never inside it._

### `boxel file read <path>`

Read a file from a realm

**Arguments:**

- `<path>` — Realm-relative file path (e.g., hello-world.json, Cards/my-card.gts), or a full @cardstack/ identifier (e.g., @cardstack/catalog/hello.gts) in which case --realm is omitted

**Options:**

- `--realm <realm-url>` — The realm URL or @cardstack/<realm>/ identifier to read from (required unless <path> is a full @cardstack/ identifier)
- `--realm-secret-seed` — Administrative auth: prompt for a realm secret seed and mint a JWT locally instead of using the active profile (env: BOXEL_REALM_SECRET_SEED; names the paired Matrix server from MATRIX_SERVER_NAME)
- `--json` — Output raw JSON response

### `boxel file write <path>`

Write a file to a realm (reads content from STDIN or --file)

**Arguments:**

- `<path>` — Realm-relative file path (e.g., hello.gts, Cards/my-card.json)

**Options:**

- `--realm <realm-url>` — The realm URL to write to
- `--file <filepath>` — Read content from a local file instead of STDIN
- `--realm-secret-seed` — Administrative auth: prompt for a realm secret seed and mint a JWT locally instead of using the active profile (env: BOXEL_REALM_SECRET_SEED; names the paired Matrix server from MATRIX_SERVER_NAME)
- `--no-realm-events` — Index the write without announcing it to open tabs, which pick it up on their next load (for deploys)
- `--confirm-shared-keys` — Save a policy change that lets people who aren't signed in use keys shared into a workspace, after listing them, without asking
- `--json` — Output raw JSON response

### `boxel file list`

List all files in a realm

**Options:**

- `--realm <realm-url>` — The realm URL to list files from
- `--json` — Output raw JSON response

### `boxel file delete <path>`

Delete a file from a realm. When no file exists at <path>, the realm deletes <path> plus the first of .js, .gjs, .ts, .gts, .json that exists instead, so deleting an extensionless path twice removes the card beside it.

**Arguments:**

- `<path>` — Realm-relative file path to delete

**Options:**

- `--realm <realm-url>` — The realm URL to delete from
- `--realm-secret-seed` — Administrative auth: prompt for a realm secret seed and mint a JWT locally instead of using the active profile (env: BOXEL_REALM_SECRET_SEED; names the paired Matrix server from MATRIX_SERVER_NAME)
- `--json` — Output raw JSON response

### `boxel file lint <path>`

Lint a file in a realm using the realm lint endpoint

**Arguments:**

- `<path>` — Realm-relative file path to lint (e.g., my-card.gts)

**Options:**

- `--realm <realm-url>` — The realm URL to lint against
- `--file <local-filepath>` — Read source from a local file instead of fetching from the realm
- `--json` — Output raw JSON response
- `--fix` — Write auto-fixed output back to the source

### `boxel file touch [paths]...`

Force realm re-indexing of one or more files by making a semantically-neutral edit. --all touches every .json/.gts in the realm without confirmation; use with care.

**Arguments:**

- `[paths]` — Realm-relative file path(s) to touch (omit when using --all)

**Options:**

- `--realm <realm-url>` — The realm URL to touch files in
- `--all` — Touch every .json and .gts file in the realm
- `--dry-run` — Print files that would be touched without writing
- `--json` — Output raw JSON response

<!-- generated:commands:end -->

## Pitfalls

- `boxel file write` reads content from stdin by default. Pipe in or use `--file` — don't expect interactive prompting.
- `boxel file write --no-realm-events` follows the same rule as `realm push --no-realm-events`: use it for a deploy into a shared realm, never for a write someone with the realm open needs to see. See [Pushing without realm events](../realm-sync/SKILL.md#pushing-without-realm-events---no-realm-events) in `/boxel-cli:realm-sync`.
- File paths are realm-relative (e.g., `BlogPost/my-post.json`), not absolute URLs. The realm URL goes in `--realm`.
- `delete` is unrecoverable from the CLI. Confirm intent before running, especially against production realms.
