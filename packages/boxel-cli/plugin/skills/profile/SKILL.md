---
description: Manage saved boxel-cli profiles (credentials for users / environments). Use when the user wants to list profiles, add a new profile, switch the active profile, run one command as a different profile (--profile), remove a profile, or migrate from a legacy .env file.
---

# Profiles

Wraps `boxel profile`, which manages credentials for different users and environments. Profiles live in `~/.boxel-cli/profiles.json` (mode 0600).

## When the user asks to...

| Ask                                                   | Run                                           |
| ----------------------------------------------------- | --------------------------------------------- |
| "what profiles do I have?" / "who am I logged in as?" | `boxel profile list`                          |
| "log in" / "add a new account"                        | `boxel profile add` (interactive — preferred) |
| "do this as my staging account" (one command)         | `boxel <command> … --profile <profile-id>`    |
| "switch to my staging account" (from now on)          | `boxel profile switch <username-or-fragment>` |
| "remove that old profile"                             | `boxel profile remove <profile-id>`           |
| "import from my old .env"                             | `boxel profile migrate`                       |

## Profile IDs

Profiles use the Matrix ID format: `@username:domain`.

- Production: `@username:boxel.ai`
- Staging: `@username:stack.cards`
- Local dev: `@username:<env-slug>.localhost`

`switch` accepts a partial match — `boxel profile switch sarah` is enough if there's only one profile matching `sarah`.

## Acting as another profile for one command

The active profile is one setting for the whole machine. `boxel profile switch` changes it for every terminal, script and agent session at once, so a switch made for one action also changes who every other running session acts as.

To act as a different profile for one action, use `--profile` with any command except `boxel profile` itself, and leave the active profile alone:

```bash
boxel realm create my-realm "My Realm" --profile @sarah:stack.cards
boxel realm push ./my-realm https://realms-staging.stack.cards/sarah/my-realm/ --profile @sarah:stack.cards
```

- `--profile` takes the exact profile ID, as `boxel profile list` shows it. Partial matches aren't accepted.
- It applies to that one command. The active profile isn't changed, and tokens the command refreshes are saved to the named profile.
- `BOXEL_PROFILE=<profile-id>` in the environment does the same for every command run with it, so it suits a script or a session that should always act as one account. `--profile` wins over it.
- A profile ID that isn't saved, or a profile with no stored session, stops the command before it does anything. The error lists the saved profiles.

Don't run `boxel profile switch` and then switch back to do something once as another account. Another session can run a command between the two switches and act as the wrong account.

## Which environment a new profile targets

`boxel profile add` targets production. `--staging` and `--local` pick another environment instead (at most one of `--production` / `--staging` / `--local`); there is no environment prompt.

With `-u`, the Matrix ID's own domain decides — `boxel.ai`, `stack.cards`, and `localhost` are recognized, and any other domain needs `--matrix-url` and `--realm-server-url`.

## OAuth or Matrix

`boxel profile add` signs in with OAuth; a realm server that doesn't offer OAuth sign-in fails it. Name the environment the user means (`--staging`, `--local`, or `--realm-server-url` with `--matrix-url`): without one it signs in on production.

- **OAuth**: the profile keeps a token limited to the Boxel API. It ends 30 days after the user allowed it, shows on the Connected apps page, and can be ended there. `boxel profile list` says when it ends; after that, every command fails until the user signs in again with the command it names, which keeps the profile's environment.
- **Matrix**: the profile keeps the user's Matrix token, which never expires and can't be ended from Connected apps. `-u` with a password and `--host-url` always sign in with Matrix, and say so.

What a profile signed in with OAuth can't do, and what to tell the user instead:

- Change `realm.json`'s `policy` or `config`, or write a `RealmPolicy` card: the realm refuses the push. The user makes that change in the Boxel app.
- Sign a browser in by itself: `boxel browse` opens the app, and a person signs that browser in once. `boxel capture` and `boxel test` need no signed-in browser.
- Keep a `boxel keys` session: each `boxel keys` command opens a browser sign-in.
- Spend AI credits (the software factory, AI calls through Boxel), unless it signed in with `--allow-ai-credits`.
- Be copied: the token renews about every 10 minutes and each renewal replaces it, so two copies of `~/.boxel-cli` (another computer, a container, a CI secret) end the connection for both. Sign in separately on each computer.

## Signing in through the browser

`boxel profile add` opens the browser, waits for the user to sign in there (password or Google), and then saves the profile. It waits up to 30 minutes for the browser, and the browser can only hand the sign-in to the command while it is still running.

- On an OAuth sign-in the terminal prints a confirmation code. Tell the user to check that the browser shows the same code before they choose Allow.
- With `--no-browser`, over SSH, or when no browser opens here, an OAuth sign-in prints a page address and a short code instead. Give the user both: they open the page on any device, sign in, and type the code. With `--host-url`, `--no-browser` asks for a username and password in the terminal instead.

- Run it once, in the background or with the longest timeout your shell tool allows, so the tool doesn't kill it while the user is signing in. Read its output when it exits.
- Don't re-run it while it's waiting, and don't re-run it after the user reports "You're signed in" in the browser. Each run opens another sign-in. `Profile created` (or `Profile updated`) in its output means it is done. If it was killed before printing that, the sign-in did not complete.
- It saves the profile right after the sign-in, with a terminal or without one, without asking to confirm. It saves the account the user signed in as, and replaces a profile already stored for that account (keeping its display name unless `-n` gives one). In a terminal, an OAuth sign-in asks before it replaces a profile signed in with Matrix, which only a password sign-in brings back; with no terminal it replaces it. The profile becomes the active profile only if no other profile is active. Otherwise a terminal asks whether to switch to it, and with no terminal attached, as when an agent runs it, it prints the `boxel profile switch` command to use.
- Check the `Signed in as` line against the account the user meant. A Google sign-in whose email matches no account creates a new one. If it isn't the account they meant, tell the user before switching to it; `boxel profile remove <id>` deletes the unwanted profile and ends its sign-in.
- If the browser wait runs out with no terminal attached, it exits with an error rather than falling back to asking for a username and password. A Matrix `--no-browser` sign-in does the same. Those sign-ins need `BOXEL_PASSWORD` and `-u`, below.

## Adding profiles non-interactively

Every OAuth sign-in needs a person to allow it. For automation with nobody present, sign in with Matrix: set `BOXEL_PASSWORD` in the environment instead of passing `-p`:

```bash
BOXEL_PASSWORD="..." boxel profile add -u @sarah:boxel.ai -n "Sarah - Prod"
```

`-p` works but exposes the password in shell history and process listings. Prefer `BOXEL_PASSWORD`.

## Custom matrix / realm-server URLs

For ephemeral environments (PR previews, branch deploys), `BOXEL_ENVIRONMENT` derives URLs from a slug:

```bash
BOXEL_ENVIRONMENT=my-branch boxel profile add -u @sarah:my-branch.localhost
# → matrix at https://matrix.my-branch.localhost
# → realm-server at https://realm-server.my-branch.localhost/
```

Override individually with `--matrix-url` / `--realm-server-url` if needed — these win over both `BOXEL_ENVIRONMENT` and the environment flags, field by field.

<!-- generated:commands:start -->

## Commands

_Generated from the boxel-cli Commander tree by_ `pnpm build:plugin`. _Edit prose outside the generated block — never inside it._

### `boxel profile [subcommand] [arg]`

Manage saved profiles for different users/environments

**Arguments:**

- `[subcommand]` — list | add | switch | remove | migrate
- `[arg]` — Profile ID (for switch/remove)

**Options:**

- `-u, --user <matrixId>` — Matrix user ID (e.g., @user:boxel.ai)
- `-p, --password <password>` — Password (for add command)
- `-n, --name <displayName>` — Display name for the profile; defaults to "<username> · <domain>", or the name the profile already has (for add command; the terminal password sign-in offers it as its answer)
- `-m, --matrix-url <url>` — Matrix server URL (for add command with non-standard domains)
- `-r, --realm-server-url <url>` — Realm server URL (for add command with non-standard domains)
- `--no-browser` — Sign in without opening a browser here: with OAuth, with a code on any device; with Matrix, with a username and password in the terminal (for add command)
- `--oauth` — Accepted and does nothing: `profile add` signs in with OAuth unless -u, -p or --host-url ask for Matrix (for add command)
- `--allow-ai-credits` — Also let the OAuth connection spend your AI credits, which the software factory and calls to AI models through Boxel need (for add command)
- `--host-url <url>` — Sign in on this origin's /cli-auth page instead of the realm server's secure origin (for add command)
- `--production` — Target production — the default (for add command)
- `--staging` — Target staging instead of production (for add command)
- `--local` — Target a local dev server instead of production (for add command)
- `--json` — Output the complete profile set as JSON (for list command)

<!-- generated:commands:end -->

## Pitfalls

- A fresh machine has no profiles. `boxel profile list` returns empty until `boxel profile add` is run at least once.
- The active profile is machine-wide. `boxel profile switch` changes it for every open terminal and agent session. Use `--profile` for a one-off.
- `migrate` is a one-shot operation for users coming from the old `.env` storage. New users don't need it.
