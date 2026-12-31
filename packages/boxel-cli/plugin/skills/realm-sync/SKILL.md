---
description: Move files between local disk and a Boxel realm. Use when the user wants to push local changes up, pull a realm down, do a bidirectional sync, watch a realm for continuous remote-to-local mirroring, create or remove a realm, or list realms accessible to the active profile.
---

# Realm sync

Wraps the `boxel realm` subcommands that move data between a local directory and a realm on the realm server. Pick the right verb for the direction:

- **`push`** — local → remote. Deploy local edits to the realm.
- **`pull`** — remote → local. Download a realm into a directory.
- **`sync`** — bidirectional. Reconcile both sides; needs a `--prefer-*` flag when there are conflicts.
- **`watch`** — remote → local, continuous. Long-running poller; pulls remote changes into the local directory as they happen. Locally-edited files are _not_ overwritten by default — the watcher skips downloads when the local copy diverges from the sync manifest, logs a warning, and keeps polling. Pass `--overwrite-local` to opt back into the unconditional mirror behavior.
- **`create`** — provision a new realm on the realm server.
- **`remove`** — delete a realm and unlink it from the active profile.
- **`list`** — see realms the active profile can access.

## When the user asks to...

| Ask                                                      | Run                                                                                                  |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| "push my changes" / "deploy"                             | `boxel realm push <local-dir> <realm-url>`                                                           |
| "download a realm" / "pull it locally"                   | `boxel realm pull <realm-url> <local-dir>`                                                           |
| "sync" / "keep them in lockstep"                         | `boxel realm sync <local-dir> <realm-url> --prefer-newest` (or `--prefer-local` / `--prefer-remote`) |
| "watch the realm" / "live-mirror remote changes locally" | `boxel realm watch start <realm-url> <local-dir>`                                                    |
| "stop watching" / "kill the watcher"                     | `boxel realm watch stop <local-dir>`                                                                 |
| "make a new realm"                                       | `boxel realm create <realm-name> <display-name>`                                                     |
| "delete this realm" / "remove a realm"                   | `boxel realm remove <realm-url>`                                                                     |
| "what realms do I have access to" / "find a realm"       | `boxel realm list --all-accessible`                                                                  |

Plain `boxel realm list` shows only the realms on the user's workspace list in the Boxel app, which often leaves out realms shared with them. Run `boxel realm list --all-accessible` before saying a realm doesn't exist. A profile signed in with OAuth can be refused `--all-accessible`. When the refusal says to sign in again, as it does for a profile signed in before the CLI asked for `boxel:sign-in-as-you`, give the user the command it names and let them run it (see `/boxel-cli:profile`). A realm server older than the CLI refuses it too, and says to use a profile that signs in with a password. Either way, plain `boxel realm list` usually still works: run it, and say that a realm missing from it may still exist.

## Prerequisites

A profile must be active. If `boxel profile list` shows none, the user has to run `boxel profile add` first — see `/boxel-cli:profile`.

## Conflict resolution flags

`sync` accepts conflict-resolution flags (one at a time):

- `--prefer-local` — local content wins on conflict.
- `--prefer-remote` — remote content wins on conflict.
- `--prefer-newest` — pick whichever side has the newer mtime. Usually the safest "stay in sync" choice.
- `--delete` — propagate deletions both ways (destructive; a deletion pushed to the realm can be undone with `boxel realm revert`, see `/boxel-cli:realm-history`).
- `--dry-run` — preview without writing. Good for first-time runs.

`push`, `pull`, `sync`, `watch start` and `ingest-card` still write a local checkpoint to `.boxel-history/` and print a deprecation notice the first time: local checkpoints are going away. The realm's own history (`/boxel-cli:realm-history`) replaces them, but it can't hold work that was never pushed.

`push` and `pull` have their own `--delete` and `--dry-run` flags. `pull` also takes `--prefer-local` and `--prefer-remote` (below); `push` takes `--force`. When in doubt, dry-run first.

`pull` protects local edits too. Before writing anything, it compares each local file it would overwrite, or delete under `--delete`, with the sync manifest. When any changed since the last `pull`, `push`, `sync` or `watch`, or the manifest never recorded it, pull writes nothing, lists the files and exits 1 (`--dry-run` lists them without failing). Reconcile with `boxel realm sync …`, or rerun the pull with `--prefer-local` to keep those files and pull the rest, or `--prefer-remote` to overwrite them. Either flag first commits the local files to `.boxel-history` and prints the command that restores one. A directory with no manifest has no record to compare against, so pull overwrites its files.

`watch` protects local edits without a flag: by default any file whose local hash differs from the sync manifest is skipped (with a yellow `⚠ skipped …` line) instead of overwritten. The warning re-fires on every poll until the user reconciles via `boxel realm sync …` (e.g. `--prefer-newest`) or reruns watch with `--overwrite-local` to accept the remote.

`push` protects changes made on the realm the same way. It compares against the sync manifest that `pull`, `push`, `sync` and `watch` write. Take a file that changed on the realm since the last of them, such as a card someone edited in the app:

- If the local copy is unchanged, push leaves the realm's version and warns.
- If the local copy changed too, push uploads nothing, lists the files and exits 1.

Reconcile with `boxel realm sync …`, or rerun the push with `--force` to replace the realm's copies. For a file the realm deleted, delete the local copy to accept the deletion. Push also stops with exit 1, uploading nothing, when it can't read the realm's modification times: retry, since without them it can't tell which files changed on the realm. A directory with no manifest (never pulled, or populated by `git clone`) can't tell the two kinds of change apart, so push uploads every file there and replaces what the realm has.

## After you write

- `boxel realm push` has saved every file it uploaded when it exits 0. Never push again because a check failed or is pending: a second push of the same files changes nothing.
- A push checks only card definitions (see [Definition warnings](#definition-warnings-from-push)); it runs no other lint rule, and the realm runs none. Before pushing a `.gts` or `.ts`, run `boxel file lint <path> --realm <realm-url> --file <local-file> --fix` on it, which fixes what it can in the local file, then fix what it still reports.
- Check the push: run `boxel realm wait-for-ready --realm <realm-url>`, then `boxel realm indexing-errors --realm <realm-url>`. A push names no write to check, so the list covers the whole realm, older errors included: look for the files you pushed and the cards that use them.
- Neither command reports an index job that was cancelled or gave up, so both can pass when the push's own index job failed. If a pushed card doesn't show up in `boxel search`, its index job may have failed.
- `wait-for-ready` exits 1 at once when the realm's first index failed, with the reason. Waiting longer won't help: show the user the reason.
- On errors, fix the files locally, push again, and check again. After three rounds, stop and show the user what remains.
- A `.gts` change reindexes every card of that type and everything that imports it, so its check takes longer and errors can appear on cards you didn't touch.
- Search can miss what you just pushed. Run `boxel realm wait-for-ready` before `boxel search`.
- To check one file you change, write it with `boxel file write` instead, which can check that one write; see `/boxel-cli:file-ops`.

## Definition warnings from `push`

Before it uploads, `push` checks the `.gts` and `.ts` files it is about to send, and only those, for card definitions that Node indexing can't read, such as a JavaScript `computeVia`. It prints what it finds on stderr, then uploads as usual. `--dry-run` prints the same.

- **They never stop the push or change its exit code.** The files are saved, so don't push again because of a warning. Fix the local file, then push that change.
- Each one gives its line in the local file, what to change, a reason code and a link to the code's entry in the [authoring reference](https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md). `[fixable]` marks one that `boxel file lint --fix` repairs. The command printed after the list includes `--file <local-file>`: keep it, or the fix goes to the copy in the realm.
- A push prints at most 20, with the total. After the push, `boxel lint --realm <realm-url>` lists every problem in the realm, including those in files this push didn't upload. After a dry run, use the `boxel file lint` command it prints instead, since the realm still has the old copies.
- **"couldn't be checked before the upload"** comes once per reason, such as a missing platform import, a request that failed, or a realm server that took over 10 seconds to give its first answer or 30 for the whole check. It names the first file and counts the others. Those files are uploaded unchecked. Run `boxel file lint <path> --realm <realm-url> --file <local-file>` on each.
- Imports are judged by the modules the realm had before the push. When you push a module together with one it imports, a warning about the import can be out of date, and a new problem with it can be missing: lint the module again after the push.
- **No warning doesn't mean no problem.** The realm server's rollout stage can have the check off, and an older realm server doesn't have it. The push says nothing in either case. The `stage` in `boxel lint --json` tells: `shadow` means off, and none means the server doesn't have the check.

`sync` and `boxel file write` don't check definitions.

## Pushing without realm events (`--no-realm-events`)

Every write to a realm normally broadcasts realm events to each session room subscribed to it. Open tabs use them to show that the realm is indexing, then reload the changed cards, modules and live searches. `push --no-realm-events` marks each write it sends so the realm server announces none of them. The files are still written and indexed, and the server's caches are still invalidated. Open tabs just aren't told, so they pick the new content up on their next page load.

**Use it** when a push replaces a realm's content out of band, for a realm people mostly read rather than edit:

- A deploy that pushes a git tree to a shared realm, such as the catalog. Without the flag, every open tab on that realm reloads code its user didn't ask for, mid-session, and the realm server fans the events out to every subscribed room.
- Seeding or restoring a realm in bulk when nobody needs to see the change live.

**Don't use it** when someone needs to see the push as it lands:

- Pushing your own edits to a workspace you, a collaborator or an agent has open. Those tabs keep showing the old cards and code until reload. Card saves don't check for a newer version, so an open tab's next save of a stale card writes the old content back over the push.
- Small, everyday pushes. Their events cost little, and live refresh is what users expect.

When unsure, leave it off. Realm servers that predate the flag ignore it and announce as usual.

## Realm skills reach Claude Code automatically

A workspace's user-authored skills live in the realm as `skills/<name>/SKILL.md` (see `/boxel-skills:boxel-skill-authoring`). `pull`, `sync`, and `watch` expose them to Claude Code with no extra step: each one is copied into `<local-dir>/.claude/skills/<realm>-<name>/`, where `<realm>` is the last segment of the realm URL. So a skill named `trip-planner` in `…/alice/experiments/` becomes `/experiments-trip-planner` in the next session.

- The mirror always goes into the realm's own local directory — nothing is searched for up the tree. Claude Code loads nested `.claude/skills/` directories below the working directory, so a realm pulled into a subdirectory still surfaces its skills (under a directory-qualified name when two skills share one). Pulling a realm into the home directory itself is refused, since `~/.claude/skills` is Claude Code's personal scope.
- Entries are generated copies, rewritten on every run. **Edit a skill in the realm checkout's `skills/<name>/`, never in `.claude/skills/`** — the checkout is what `push` and `sync` carry back to the realm, and an edit made to a copy is overwritten without warning by the next pull, sync, or watch tick.
- A skill renamed or deleted in the realm has its mirror entry removed on the next run. A `.claude/skills/` directory boxel did not write is never touched.
- `.claude/` is ignored by every direction of sync, so the mirror is never pushed into the realm.
- Pass `--no-claude-skills` (or set `BOXEL_DISABLE_CLAUDE_SKILLS_SYNC=1`) to skip it.

If `watch` is starting in a directory that already mirrors the realm but has no `.boxel-sync.json` (e.g. populated by hand, by `git clone`, or by a different tool), run `boxel realm pull` first. Without a manifest every existing file looks "diverged" and the first poll warns about each one until reconciled.

<!-- generated:commands:start -->

## Commands

_Generated from the boxel-cli Commander tree by_ `pnpm build:plugin`. _Edit prose outside the generated block — never inside it._

### `boxel realm sync <local-dir> <realm-url>`

Bidirectional sync between a local directory and a Boxel realm

**Arguments:**

- `<local-dir>` — The local directory to sync
- `<realm-url>` — The URL of the target realm (e.g., https://app.boxel.ai/demo/)

**Options:**

- `--prefer-local` — Resolve conflicts by keeping local version
- `--prefer-remote` — Resolve conflicts by keeping remote version
- `--prefer-newest` — Resolve conflicts by keeping newest version
- `--delete` — Sync deletions both ways
- `--dry-run` — Preview without making changes
- `--no-claude-skills` — Skip mirroring the realm's skills/ directory into the checkout's .claude/skills/ (env: BOXEL_DISABLE_CLAUDE_SKILLS_SYNC=1)
- `--realm-secret-seed` — Administrative auth: prompt for a realm secret seed and mint a JWT locally instead of using the active profile (env: BOXEL_REALM_SECRET_SEED; names the paired Matrix server from MATRIX_SERVER_NAME)
- `--confirm-shared-keys` — Save a policy change that lets people who aren't signed in use keys shared into a workspace, after listing them, without asking

### `boxel realm watch start <realm-url> <local-dir>`

Start watching a Boxel realm for server-side changes and pull them into a local directory

**Arguments:**

- `<realm-url>` — The URL of the realm to watch (e.g., https://app.boxel.ai/demo/)
- `<local-dir>` — The local directory to write changes into

**Options:**

- `-i, --interval <seconds>` — Polling interval in seconds
- `-d, --debounce <seconds>` — Seconds to wait after a burst of changes before applying them
- `--realm-secret-seed` — Administrative auth: prompt for a realm secret seed and mint a JWT locally instead of using the active profile (env: BOXEL_REALM_SECRET_SEED; names the paired Matrix server from MATRIX_SERVER_NAME)
- `--overwrite-local` — Overwrite local files when the remote changes. Default: skip + warn when the local copy diverges from the sync manifest.
- `--no-claude-skills` — Skip mirroring the realm's skills/ directory into the checkout's .claude/skills/ (env: BOXEL_DISABLE_CLAUDE_SKILLS_SYNC=1)

### `boxel realm watch stop`

Stop all running boxel realm watch processes

### `boxel realm push <local-dir> <realm-url>`

Push local files to a Boxel realm. Warns about card definitions in the uploaded .gts and .ts files that Node indexing can't read, then uploads them as usual

**Arguments:**

- `<local-dir>` — The local directory containing files to sync
- `<realm-url>` — The URL of the target realm (e.g., https://app.boxel.ai/demo/)

**Options:**

- `--delete` — Delete remote files that do not exist locally
- `--dry-run` — Show what would be done, definition warnings included, without making changes
- `--force` — Upload all files, even if unchanged, replacing files changed on the realm since your last pull or push. Without it, push keeps the realm's version of such a file, and uploads nothing when you changed it too
- `--changed-since <revision>` — Upload only files that differ from this git revision (one the realm already holds), plus files git does not track and files missing from the realm, instead of comparing against the sync manifest. Repeat it to name every revision the realm may hold part of, such as one a failed sync stopped partway through; a file is skipped only when it matches all of them. A file edited directly on the realm stays as it is until it changes in git. The local directory must be a git checkout whose history reaches each revision
- `--no-realm-events` — Index the pushed changes without announcing them to open tabs, which pick them up on their next load (for deploys)
- `--realm-secret-seed` — Administrative auth: prompt for a realm secret seed and mint a JWT locally instead of using the active profile (env: BOXEL_REALM_SECRET_SEED; names the paired Matrix server from MATRIX_SERVER_NAME)
- `--confirm-shared-keys` — Save a policy change that lets people who aren't signed in use keys shared into a workspace, after listing them, without asking

### `boxel realm pull <realm-url> <local-dir>`

Pull files from a Boxel realm to a local directory

**Arguments:**

- `<realm-url>` — The URL of the source realm (e.g., https://app.boxel.ai/demo/)
- `<local-dir>` — The local directory to sync files to

**Options:**

- `--delete` — Delete local files that do not exist in the realm
- `--dry-run` — Show what would be done without making changes
- `--prefer-local` — Keep local files that changed since the last sync and pull the rest
- `--prefer-remote` — Overwrite local files that changed since the last sync (checkpointed in .boxel-history first)
- `--no-claude-skills` — Skip mirroring the realm's skills/ directory into the checkout's .claude/skills/ (env: BOXEL_DISABLE_CLAUDE_SKILLS_SYNC=1)
- `--realm-secret-seed` — Administrative auth: prompt for a realm secret seed and mint a JWT locally instead of using the active profile (env: BOXEL_REALM_SECRET_SEED; names the paired Matrix server from MATRIX_SERVER_NAME)

### `boxel realm create <realm-name> <display-name>`

Create a new realm on the realm server

**Arguments:**

- `<realm-name>` — realm name (lowercase, numbers, hyphens only)
- `<display-name>` — display name for the realm

**Options:**

- `--background <url>` — background image URL
- `--icon <url>` — icon image URL

### `boxel realm remove <realm-url>`

Remove a realm — deletes server-side files and unlinks it from your realm list

**Arguments:**

- `<realm-url>` — realm URL to remove

**Options:**

- `-y, --yes` — Skip the interactive confirmation prompt
- `--dry-run` — Preview the removal without deleting or unlinking anything

### `boxel realm list`

List realms accessible to the active profile

**Options:**

- `--json` — Output JSON
- `--all-accessible` — Show all accessible realms, including hidden ones
- `--hidden` — Show only realms not in the user's UI realm list
- `--include-archived` — Also list realms the caller owns that have been archived

<!-- generated:commands:end -->

## Pitfalls

- `boxel realm push --delete` will remove remote files that don't exist locally. Confirm the user intends destructive sync before adding the flag.
- When a push stops because files changed on the realm, don't just rerun it with `--force`. That replaces the realm's changes, such as an approval made in the app. Show the user the listed files and let them choose, or reconcile with `boxel realm sync`.
- Don't add `--no-realm-events` to a push into a realm someone has open. Their tabs go stale, and a stale tab's next save can overwrite the push. See [Pushing without realm events](#pushing-without-realm-events---no-realm-events).
- The `<realm-url>` argument is the realm's _base URL_ (`https://app.boxel.ai/owner/realm/`), not a card URL inside the realm. If the user pastes a card URL, strip the path back to the realm root.
- Newly created realms need indexing before they're usable. After `boxel realm create`, follow up with `boxel realm wait-for-ready` (see `/boxel-cli:realm-history`).
