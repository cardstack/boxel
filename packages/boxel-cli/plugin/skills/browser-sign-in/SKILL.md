---
description: Sign a browser into the Boxel app as a boxel-cli profile with `boxel browse`. Use when you or the user need to view, test, or verify the Boxel app in a browser signed in without typing a password — on the environment's own host, a local host, or an origin such as a Railway deployment or custom domain where the email/password area of the sign-in page is blank. Run it on the user's behalf; reach for it before Railway deploys, custom hostnames, or certificates.
---

# Signing a browser in

Wraps `boxel browse`. What it does depends on how the profile signed in (`boxel profile list` shows it):

- **Matrix:** it mints a Matrix login token from the profile and builds a host-app URL that redeems it on load. The browser comes up signed in as that profile, optionally deep-linked to a card. It never touches the sign-in page.
- **OAuth** (what `boxel profile add` makes where the realm server offers it): the profile has no Matrix token, and its OAuth token never becomes a browser's sign-in. `browse` opens the app with `?signInAs=<the profile's account>`. A browser already signed in as that account opens straight away. Otherwise the app sends it to Boxel's sign-in page, which signs in only that account, so a person signs in there once per browser. The URL holds no credential. See "On a profile signed in with OAuth" below.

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

`boxel profile list` shows the profiles; match an account the user names ("my test account") to its ID there, and pass `--profile` even when it is the active one. To skip the sign-in page entirely, pick a profile whose sign-in is Matrix; one signed in with OAuth opens the app and leaves signing in to the browser (below). A staging profile is `@<user>:stack.cards`, with realm server `https://realms-staging.stack.cards/`; a production one is `@<user>:boxel.ai`, with `https://app.boxel.ai/`. Without `--host-url`, the token is redeemed on the profile's realm-server origin (`https://localhost:4200/` for standard local dev).

The browser that opens is the user's default browser, not one you drive. You can't see it, so a clean exit ("Opening <host> as <id>") is all the confirmation you get: tell the user which account should be signed in and to say if the page shows otherwise.

A published-realm card URL needs no sign-in: `boxel browse <published-url>` opens it as-is.

## On a profile signed in with OAuth

The browser signs in on Boxel's own sign-in page, with the account's password or Google, never from the CLI. Plan for it:

- **One sign-in per browser.** After the first, that browser opens as the account with no prompt, for as long as it stays signed in. Never type the password yourself: ask the user to sign in in the browser that opened.
- **Several accounts:** keep one persistent browser profile per account (a separate Chrome profile, or a separate user data directory for a browser you drive), signed in once each. Switching one browser between accounts asks for a password every time.
- **A browser you drive** can be navigated to the URL directly, since it holds no credential: `--print-url` prints it, and it is safe in your output. It lands on the sign-in page until the user signs in there.
- **Looking at a card with nobody there to sign in:** use `boxel capture`, which renders on the server with the profile's access and saves the image. On a profile signed in with OAuth it can't print a capture URL instead (`--url-only`).
- **A host given with `--host-url`** may be a build that doesn't know `signInAs` yet (a preview or a local build of another branch). It then opens as whichever account the browser holds. `browse` warns of this on every `--host-url` open: check the account the app shows.
- **A host Boxel's sign-in page doesn't list** (a Railway deployment, a custom domain) can't be signed in from an OAuth profile at all. Use a Matrix profile there, or run the host locally against the environment (the `local-host-against-remote` skill).

## Pick the browser

Sign in the browser the work happens in. Sessions live in each browser's own storage, so signing in one doesn't sign in another.

| Browser                                                     | How                                                                                                         |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| The user's default browser                                  | `boxel browse … --profile <id>`, as above                                                                   |
| A specific browser, such as Chrome for debugging            | macOS: `url=$(boxel browse … --profile <id> --print-url) && open -a "Google Chrome" "$url"`. Linux: `google-chrome` in place of `open -a …` |
| A browser you drive through the user's Chrome (an extension) | the Chrome row, then drive the tab it opens                                                                 |
| A browser you drive that is separate from the user's (an in-app browser pane, a headless browser) | the user pastes the URL: see below                                                                          |

In the Chrome row the URL goes from the CLI to Chrome through a shell variable, so it never reaches the output, and `&&` stops Chrome opening when `boxel browse` fails (its error is on stderr). Run exactly that shape: never print `$url`, and don't add `echo`. Don't read the tab's address back to check it either. Chrome opens the URL in its last-used profile; if the user has several Chrome profiles, have them bring the right one forward first.

**A browser you drive that isn't the user's.** You would have to navigate it to the URL yourself, which puts the token in your hands, so don't. Open that browser on the host, run `boxel browse … --profile <id> --print-url | pbcopy` (or the platform's clipboard tool), and ask the user to paste into its address bar within 2 minutes. Pass `--host-url` when that browser is on a local or custom origin.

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

Open the Boxel app in your browser as your active profile or the one --profile names: already signed in on a profile signed in with Matrix, and asking you to sign in, if the browser is not already, on one signed in with OAuth (a published-realm card URL opens directly, no sign-in needed)

**Arguments:**

- `[card-path]` — Card to open: a realm-relative path (opens signed in) or a published-realm URL (opens directly, no sign-in)

**Options:**

- `--host-url <url>` — Override the host app URL to open (where a Matrix profile’s login token is redeemed)
- `--print-url` — Print the URL instead of opening a browser (for remote shells / agents); for a Matrix profile it carries a single-use login token
- `--wait` — If login-token minting is rate-limited (~1/min per account), wait out the reported delay (or a full window when none is reported) and retry once instead of erroring

<!-- generated:commands:end -->

## Pitfalls

- **"has no stored Matrix access token".** The profile was saved before boxel-cli stored tokens instead of passwords, so it can't mint a login token. `browse` won't fall back to the stored password. The user has to sign the profile in again with `boxel profile add -u <id> --staging` (or `--production`), which asks for the password: don't type or reuse it yourself. Try another profile meanwhile.
- **"Stored Matrix token … is no longer valid".** The profile's token was rejected, and the CLI can't prompt for the password in your shell. The error suggests `boxel profile add -u <id> -p <password>`: don't run that, and don't ask the user for the password. Handle it like the case above: the user runs `boxel profile add -u <id> --staging` (or `--production`) themselves, which prompts for the password.
- **The token lands on the wrong origin.** Browser sessions are origin-scoped. Pass `--host-url` with exactly the origin you'll test on: `http://localhost:4300/` and `https://localhost:4300/` are different origins.
- **Signed in as someone else.** The browser holds the account in the URL's token, not whatever it held before. Check `--profile` before minting.
- **The host and the profile must share a Matrix server.** The host redeems the token against the Matrix server it was built for, so a local host built against staging needs a staging profile, not a local one.
