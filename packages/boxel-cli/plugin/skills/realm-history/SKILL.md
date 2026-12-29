---
description: A realm's revision history plus realm-indexing control. Use when the user wants to see who changed what in a realm and when (in the app, by the AI assistant, or with the CLI), see a revision's diff, read a file as it was at an earlier revision (including deleted files), undo a change by reverting a file, directory or realm to an earlier revision, wait for a realm to finish indexing, or cancel a running indexing job.
---

# Realm history & indexing control

Two related concerns under one skill:

- **`boxel realm history`** / **`boxel realm show`**: read the realm's own **revision history** from the realm server. Every write to the realm is recorded, whoever made it: edits in the app, the AI assistant's changes, and anyone's `boxel realm push`. Each revision names its author (a Matrix user), the channel it came through (`host`, `ai-assistant`, `boxel-cli`, `api`, ...) and its time. Reading history needs **write access** to the realm, or a policy grant for it.
- **`boxel realm revert`**: undo a change on the server, whoever made it, by restoring a file, a directory or the whole realm to how it was at a revision. It previews first and applies exactly what it previewed. Not to be confused with `boxel realm restore`, which brings back an archived realm.
- **`boxel realm wait-for-ready`** / **`boxel realm cancel-indexing`**: observe and steer the realm-server's indexing pipeline.

## When the user asks to...

| Ask                                                               | Run                                                                                                 |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| "what changed in this realm?" / "who edited this?"                | `boxel realm history --realm <realm-url>`                                                           |
| "history of one file" / "of a directory"                          | `boxel realm history Cards/person.gts --realm <realm-url>` (a directory ends in `/`)                |
| "show me the diffs"                                               | add `--diff`                                                                                        |
| "older revisions"                                                 | `--before <revision>`, which the listing prints for the next page; `--limit <n>` sets the page size |
| "what did revision X change?"                                     | `boxel realm show <revision> --realm <realm-url>`                                                   |
| "what did this file look like before?" / "recover a deleted file" | `boxel realm show <revision> <path> --realm <realm-url>` (binary files: `-o <file>`)                |
| "what was in this directory then?"                                | `boxel realm show <revision> <dir>/ --realm <realm-url>`                                            |
| "undo that change" / "put this file back how it was"              | `boxel realm revert <revision> <path> --realm <realm-url>` (previews, asks, applies)                |
| "what would reverting change?"                                    | add `--dry-run` (`--diff` for the diffs)                                                            |
| "revert without asking"                                           | add `--yes` (required when not at a terminal)                                                       |
| "wait until indexing finishes" / "is it done indexing?"           | `boxel realm wait-for-ready --realm <realm-url>`                                                    |
| "cancel the current indexing job" / "stop the index"              | `boxel realm cancel-indexing --realm <realm-url>`                                                   |

`history`, `show` and `revert` take `--json` for the realm's answer as-is, which is what an agent should parse.

To page with `--json`: while the answer's `hasMore` is true, run the command again with `--before <nextBefore>`, or `--before <the last revision's id>` when `nextBefore` is absent. A page can hold no revisions and still have more after it, when every revision on it was one this profile may not see.

## Reading the history

- **Newest first.** A write made in the last moments may not be recorded yet: it is listed above the revisions under **Not yet recorded**, with its author, channel and time, and becomes a revision within seconds. `Recorded through journal entry N` says how far recording has got.
- **A push is one entry.** `boxel realm push` and `boxel realm sync` mark their writes with a push id. A push recorded as several revisions (a very large push, or one another writer's change landed in the middle of) is listed as one `Push <id>` entry holding its revisions, with the other writer's revision shown inside it, marked as made during the push. When two pushes ran at once, their revisions alternate, and each push is listed in parts, marked as continuing below or continued from above. A push the page cuts off is marked as possibly continuing on the next page.
- **Replaced writes.** A write that a later write replaced before it was recorded shows as a change by its author whose content history did not keep (`content not kept`); there is no diff to show for it.
- **Deleted files.** `boxel realm history <deleted-file>` lists its revisions ending in the delete (`D`). Read its content with `boxel realm show <earlier-revision> <deleted-file>`.

## Typical sequencing

Find out what an AI or a teammate changed, look at it, and undo it:

```bash
boxel realm history Cards/ --realm https://app.boxel.ai/owner/realm/ --limit 10
boxel realm show 3f2a9c1e --realm https://app.boxel.ai/owner/realm/
# 9b7d0e44 is the revision before the bad change
boxel realm revert 9b7d0e44 Cards/ --realm https://app.boxel.ai/owner/realm/ --dry-run --diff
boxel realm revert 9b7d0e44 Cards/ --realm https://app.boxel.ai/owner/realm/
```

## Reverting

- **History moves forward.** A revert writes each file under the path back to its content at the revision, brings back files deleted since, and removes files created since, as one new revision (`Revert <path> to <rev>`). The bad change stays in history, and a revert can itself be reverted.
- **Preview, then apply exactly that.** `revert` asks the realm for a plan (the files it would write `M`, create `A` and delete `D`, with warnings) and applies it only if nothing under the path changed in between. If something did, it reverts nothing and says so: run it again to preview the current state. `--force` reverts over the change, and the revision records that it was forced.
- **Warnings.** Files history kept only the size of, or that are too large, are left as they are and listed. Links that would be left pointing at a card the revert removes are listed too; check them before confirming.
- **Pulling afterwards.** Run in a synced checkout of the realm (or with `--local-dir <dir>`), `revert` offers to pull the whole realm, which brings in the reverted files, and removes the files it deleted. It warns first about local changes the pull would overwrite (edited files, synced files deleted locally, and unsynced files at paths the realm holds), and with `--yes` it doesn't pull over them. A `--local-dir` that is a checkout of another realm is refused before anything is reverted. `--no-pull` skips the offer.

`wait-for-ready` is the right call before any read that should see the latest writes, including `boxel search` and `boxel file read` against newly-pushed content.

`cancel-indexing` is rarely needed. Use it when an indexing job is wedged on bad input and the user wants to clear the queue before pushing a fix.

### Local checkpoints (deprecated)

Local checkpoints in a synced directory's `.boxel-history/` are deprecated and will be removed: `boxel realm history <local-dir>` without `--realm`, its `-m` and `-r`, `boxel realm milestone`, and the checkpoints `push`, `pull`, `sync`, `watch start` and `ingest-card` create. Each still works and prints a deprecation notice. They see only what that one CLI synced, never changes made in the app or by the AI, so use the realm's history and `revert` instead. **The realm's history can't hold work that was never pushed**: once local checkpoints are gone, nothing keeps a copy of unpushed local edits, so push (or commit to git) work you want to keep.

<!-- generated:commands:start -->

## Commands

_Generated from the boxel-cli Commander tree by_ `pnpm build:plugin`. _Edit prose outside the generated block — never inside it._

### `boxel realm history [path]`

List a realm's revisions, newest first: every change made in the app, by the AI assistant, or with the CLI, with who made it, how and when. Writes not yet recorded are listed above them. Without --realm, lists the local checkpoints of a workspace directory (deprecated)

**Arguments:**

- `[path]` — A file, a directory ending in /, or a full @cardstack/ identifier (default: the whole realm). Without --realm, the local workspace directory whose checkpoints to list (deprecated)

**Options:**

- `--realm <realm-url>` — The realm URL or @cardstack/<realm>/ identifier whose history to read (required unless [path] is a full @cardstack/ identifier)
- `--limit <n>` — Maximum number of revisions to list (default: 20, at most 500), or of local checkpoints to list or consider for --restore (default: 100)
- `--before <revision>` — List the revisions older than this one, to read the next page
- `--diff` — Include each change's diff
- `--json` — Output the realm's answer as JSON
- `-r, --restore <ref>` — Deprecated. Restore the local workspace directory to a checkpoint (1-based index, short hash, or full hash)
- `-m, --message <message>` — Deprecated. Create a manual checkpoint in the local workspace directory with the given message
- `-y, --yes` — Skip the interactive confirmation prompt before --restore

### `boxel realm show <revision> [path]`

Show one revision of a realm: with no path, who made it, how and when, and its diff; with a file, the file's content at that revision; with a directory, its listing then. Deleted files can be read at the revisions before their delete

**Arguments:**

- `<revision>` — A revision id from `boxel realm history`, or an abbreviation of at least 4 characters
- `[path]` — A file, a directory (/ for the realm's root), or a full @cardstack/ identifier. Omit to show the revision's diff

**Options:**

- `--realm <realm-url>` — The realm URL or @cardstack/<realm>/ identifier (required unless [path] is a full @cardstack/ identifier)
- `-o, --output <file>` — Write the file's content to <file> instead of stdout
- `--json` — Output the realm's answer as JSON

### `boxel realm revert <revision> [path]`

Revert a file, a directory or the whole realm to how it was at a revision, as one new revision. Previews the files it would write, create and delete, with warnings, asks to confirm, then applies exactly that preview: if anything under the path changed since, it reverts nothing unless --force. Deleted files come back. Afterwards, offers to pull the realm, with the reverted files, into the local checkout. (To bring back an archived realm, use `boxel realm restore`.)

**Arguments:**

- `<revision>` — The revision to revert to, from `boxel realm history`, or an abbreviation of at least 4 characters
- `[path]` — A file, a directory ending in /, or a full @cardstack/ identifier (default: the whole realm)

**Options:**

- `--realm <realm-url>` — The realm URL or @cardstack/<realm>/ identifier (required unless [path] is a full @cardstack/ identifier)
- `--dry-run` — Show what the revert would change, and stop
- `--diff` — Show each file's diff in the preview
- `-y, --yes` — Revert without asking to confirm
- `--force` — Revert even if something under the path changed since the preview, overwriting that change
- `--local-dir <dir>` — The local checkout to pull the realm into afterwards (default: the current directory, when it is a checkout of the realm)
- `--no-pull` — Don't offer to pull the reverted files
- `--json` — Output the realm's answers as JSON. Needs --dry-run or --yes, and never pulls

### `boxel realm wait-for-ready`

Poll a realm readiness-check endpoint until it responds OK or the timeout is reached. Stops at once with an error when the realm's index failed

**Options:**

- `--realm <realm-url>` — The realm URL to check
- `--timeout <ms>` — Timeout in milliseconds (default: 30000)

### `boxel realm cancel-indexing`

Cancel running indexing jobs for a realm (use --cancel-pending to also cancel queued jobs)

**Options:**

- `--realm <realm-url>` — URL of the realm to cancel indexing for
- `--cancel-pending` — Also cancel queued/pending indexing jobs (default: cancel running only)
- `--json` — Output raw JSON response

<!-- generated:commands:end -->

## Pitfalls

- Pass the realm with `--realm` (or give a full `@cardstack/<realm>/<path>` identifier as the path). A path without `--realm` is read as a local checkpoint directory.
- A refusal that says reading history needs write access means the active profile may only read the realm; switch to a profile that can write to it.
- A realm that answers that it does not record revision history has recording turned off; there is nothing to list.
- `wait-for-ready` polls. On a healthy realm it returns in seconds; on a stuck realm it can hang. If it doesn't return within a minute or two, check the realm-server logs.
- When the realm's index failed, `wait-for-ready` exits 1 at once with the reason the realm gives. Waiting won't clear it, so don't run it again: show the user the reason.
