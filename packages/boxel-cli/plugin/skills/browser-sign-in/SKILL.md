---
description: Sign a browser into the Boxel app as a boxel-cli profile with `boxel browse`. Use when you or the user need to view, test, or verify the Boxel app in a browser signed in without typing a password — on the environment's own host, a local host, or an origin such as a Railway deployment or custom domain where the email/password area of the sign-in page is blank. Run it on the user's behalf; reach for it before Railway deploys, custom hostnames, or certificates.
---

# Signing a browser in

Wraps `boxel browse`. It gets a single-use Matrix login token for the profile's account and builds a host-app URL that redeems it on load. The app names the profile's account and signs in as it once the user clicks **Continue as** (or **Switch to**, when the browser is signed in as another account), then opens, optionally deep-linked to a card, without touching the sign-in page. A browser already signed in as that account asks nothing. The app asks because anyone can send a link carrying a login token for their own account. Running it with another `--profile` switches the browser to that account, with no password.

Where the token comes from depends on how the profile signed in (`boxel profile list` shows it):

- **OAuth** (what `boxel profile add` makes): the realm server hands it out for the profile's OAuth connection, when the connection allows `boxel:sign-in-as-you`, which `boxel profile add` asks for. A profile signed in before that says to sign in again (`boxel profile list` shows it under "Sign in again to use").
- **Password** (`boxel profile add -u` with `BOXEL_PASSWORD`, for unattended jobs): the CLI signs in to Matrix with the password in `BOXEL_PASSWORD` or `MATRIX_PASSWORD`, mints the token, and signs out again. Without the variable set, `browse` fails and names it.

## When to use it

- **Signing in without typing a password.** The user wants to see a change, or work in the app, signed in as an account a profile already holds. This works on any host, local or deployed, whether or not its password form does.
- **A host on another origin.** The email/password fields are a frame from the environment's secure origin (`secure.stack.cards`, `secure.boxel.ai`), which only listed app origins may frame; on an origin it doesn't list, the sign-in page's email/password area is blank. `boxel browse --host-url` skips the form entirely. Google SSO goes through Synapse rather than the frame, so it works there too (production's Synapse shows a confirmation page before it redirects to an origin it doesn't list).
  - Against staging, `secure.stack.cards` lists staging's host PR previews (`https://*.boxel-host-preview.stack.cards`) and loopback origins. Any other origin, such as a Railway deployment or a custom domain, gets a blank password area until it is added to staging's `--secureOriginAppOrigin` by name.
  - Against production, `secure.boxel.ai` lists only loopback origins, and nothing else is ever added. A preview, a Railway deployment or a custom domain against production always signs in with `boxel browse --host-url` or Google SSO.
  - A local host (`localhost` or `127.0.0.1`, any port, http or https) against staging or production doesn't need `browse` to sign in: both list loopback origins, so its email/password form works. If its password area is blank anyway, follow the `local-host-against-remote` skill in a `cardstack/boxel` checkout (`.claude/skills/local-host-against-remote/SKILL.md`), which covers the env vars that point the host at the environment and how to diagnose the frame.
- **Opening a card signed in.** Pass the card's path on the realm server, for example `example-user/example-realm/Person/1` (owner, realm, then the card), not a path inside one realm. With no card path the app opens on the workspace chooser.

## Run it yourself

When the user wants a browser signed in, run `boxel browse` for them. Don't hand them a command to run and paste. It is a one-time sign-in: the CLI passes the URL straight to the machine's default browser (`open` / `xdg-open`), so the login token never appears in the terminal output or the chat (when no launcher is installed, `browse` exits with an error rather than printing the URL), and the host strips it from the address bar once it is redeemed.

| Situation                             | Run                                                                    |
| ------------------------------------- | ---------------------------------------------------------------------- |
| Staging or production, on its own host | `boxel browse [card-path] --profile <id>`                              |
| Local or custom host                  | `boxel browse [card-path] --profile <id> --host-url https://localhost:<port>/` |
| Rate-limited                          | add `--wait`                                                           |

`boxel profile list` shows the profiles; match an account the user names ("my test account") to its ID there, and pass `--profile` even when it is the active one. A staging profile is `@<user>:stack.cards`, with realm server `https://realms-staging.stack.cards/`; a production one is `@<user>:boxel.ai`, with `https://app.boxel.ai/`. Without `--host-url`, the token is redeemed on the profile's realm-server origin (`https://localhost:4200/` for standard local dev).

The browser that opens is the user's default browser, not one you drive. You can't see it, so a clean exit ("Opening <host> as <id>") is all the confirmation you get: tell the user which account the page will ask to sign in as, to click Continue (or Switch to) if it asks, and to say if it shows another account.

A published-realm card URL needs no sign-in: `boxel browse <published-url>` opens it as-is.

## After it signs in

- **The browser stays signed in** after the profile's OAuth connection ends or is ended on the Connected apps page. Sign it out in the app when it should no longer act as the account.
- **Looking at a card with nobody there to look:** `boxel capture` renders on the server with the profile's access and saves the image; `--url-only` prints a capture URL instead.

## Pick the browser

Sign in the browser the work happens in. Sessions live in each browser's own storage, so signing in one doesn't sign in another.

| Browser                                                     | How                                                                                                         |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| The user's default browser                                  | `boxel browse … --profile <id>`, as above                                                                   |
| A specific browser, such as Chrome for debugging            | macOS: `url=$(boxel browse … --profile <id> --print-url) && open -a "Google Chrome" "$url"`. Linux: `google-chrome` in place of `open -a …` |
| A browser you drive through the user's Chrome (an extension) | the Chrome row, then drive the tab it opens                                                                 |
| A browser you drive that is separate from the user's (an in-app browser pane, a headless browser) | the user pastes the URL: see below                                                                          |

In the Chrome row the URL goes from the CLI to Chrome through a shell variable, so it never reaches the output, and `&&` stops Chrome opening when `boxel browse` fails (its error is on stderr). Run exactly that shape: never print `$url`, and don't add `echo`. Don't read the tab's address back to check it either. Chrome opens the URL in its last-used profile; if the user has several Chrome profiles, have them bring the right one forward first.

**A browser you drive that isn't the user's.** You would have to navigate it to the URL yourself, which puts the token in your hands, so don't. Open that browser on the host, run `boxel browse … --profile <id> --print-url | pbcopy` (or the platform's clipboard tool), and ask the user to paste into its address bar within 2 minutes. The app then asks to confirm the account: click the button that starts **Continue as** (or **Switch to**) once it names the right one. Pass `--host-url` when that browser is on a local or custom origin.

## Keep the token out of your context

The login URL is a credential: until it is redeemed, anyone holding it signs in as that account. Running `boxel browse` without `--print-url` keeps it out of your hands, which is why that is the default.

- Never let `--print-url` output reach your terminal output. Send it straight into a browser launcher (`url=$(…) && open -a … "$url"`) or a clipboard tool (`| pbcopy`), as in the table above.
- If the machine has no browser launcher (a container, a cloud session, a remote shell), `browse` exits with an error and doesn't print the URL. Tell the user to run `boxel browse` on their own machine. Only a person at an interactive terminal gets the URL printed as a fallback.
- It is single-use and expires in about 2 minutes, so mint it when the browser should open, not ahead of time.

## Rate limit

Minting is limited to about once per minute per account, a Matrix limit that can't be raised. Short waits retry automatically; `--wait` blocks for a longer one and retries once. A used or expired URL can't be retried: mint a new one.

<!-- generated:commands:start -->

## Commands

_Generated from the boxel-cli Commander tree by_ `pnpm build:plugin`. _Edit prose outside the generated block — never inside it._

### `boxel browse [card-path]`

Open the Boxel app in your browser, which asks once to sign in as your active profile or the one --profile names (a published-realm card URL opens directly, no sign-in needed)

**Arguments:**

- `[card-path]` — Card to open: a realm-relative path (opens signed in) or a published-realm URL (opens directly, no sign-in)

**Options:**

- `--host-url <url>` — Override the host app URL to open (where the login token is redeemed)
- `--print-url` — Print the URL instead of opening a browser (for remote shells / agents); it carries a single-use login token
- `--wait` — If login-token minting is rate-limited (~1/min per account), wait out the reported delay (or a full window when none is reported) and retry once instead of erroring

<!-- generated:commands:end -->

## Pitfalls

- **"doesn't let the CLI sign in to Boxel as you".** The profile's OAuth connection was made without `boxel:sign-in-as-you`. The user signs it in again with the command the error names (`boxel profile add --staging`, say), which opens their browser to allow it: don't do the sign-in for them. Try another profile meanwhile.
- **"was signed in with Matrix, which the CLI no longer supports".** The profile was saved by an older CLI with a Matrix token. Same as above: the user signs it in again with `boxel profile add`.
- **"signs in with a password, and neither BOXEL_PASSWORD nor MATRIX_PASSWORD is set".** A password profile needs its password in the environment of every command. Don't ask the user for the password to set it yourself; use a profile signed in with OAuth instead.
- **The token lands on the wrong origin.** Browser sessions are origin-scoped. Pass `--host-url` with exactly the origin you'll test on: `http://localhost:4300/` and `https://localhost:4300/` are different origins.
- **Signed in as someone else.** The browser holds the account in the URL's token, not whatever it held before. Check `--profile` before minting.
- **The host and the profile must share a Matrix server.** The host redeems the token against the Matrix server it was built for, so a local host built against staging needs a staging profile, not a local one.
