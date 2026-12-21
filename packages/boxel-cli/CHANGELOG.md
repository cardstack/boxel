# Changelog

Release history for `@cardstack/boxel-cli` (npm) and the `boxel-cli` Claude Code plugin. **Stable cuts only** — per-merge unstable releases are documented on the GitHub Releases page (`boxel-cli-v*-unstable.*` tags) and on npm under the `unstable` dist-tag.

Entries below are written by CI on each stable promotion — most recent first.

<!-- New entries are inserted directly below this line by the stable job in .github/workflows/boxel-cli-publish.yml. -->

## 2026-12-18 — npm v0.13.0

Release: https://github.com/cardstack/boxel/releases/tag/boxel-cli-v0.13.0

## @cardstack/boxel-cli v0.13.0 (npm `latest`)

https://www.npmjs.com/package/@cardstack/boxel-cli/v/0.13.0

## Changes

- fix: put boxel-cli back on the 0.13.0 prerelease line by @habdelra in https://github.com/cardstack/boxel/pull/8265
- feat: serve Pret UI library modules to cards from host's bundle by @burieberry in https://github.com/cardstack/boxel/pull/8176
- feat: approve a workspace's waiting automations in one confirmation by @habdelra in https://github.com/cardstack/boxel/pull/8249
- feat: add `boxel realm revert` and deprecate local checkpoints by @lukemelia in https://github.com/cardstack/boxel/pull/8137
- feat: show a realm's server-side revisions in boxel realm history and boxel realm show by @lukemelia in https://github.com/cardstack/boxel/pull/8128
- fix: note that indexing-errors misses broken cross-realm imports by @lucaslyl in https://github.com/cardstack/boxel/pull/8229
- fix: boxel parse skips .boxel-history and reports type-check timeouts by @lucaslyl in https://github.com/cardstack/boxel/pull/8224
- feat: group a `boxel realm push` into one revision with push headers by @lukemelia in https://github.com/cardstack/boxel/pull/8091
- fix: Stop requests waiting out a module's fan-out: author reads, If-Match writes, transforms, and index reports by @habdelra in https://github.com/cardstack/boxel/pull/8174
- fix: point agents to boxel realm list --all-accessible to find shared realms by @burieberry in https://github.com/cardstack/boxel/pull/8175
- feat: let webhook and bot command registrations and boxel run-command name the realms a command reads by @habdelra in https://github.com/cardstack/boxel/pull/8146
- feat: send the write channel, agent, room and tool-call headers from the host and boxel-cli by @lukemelia in https://github.com/cardstack/boxel/pull/8090
- fix: Fix flaky boxel-cli test: publish a checkpoint history's .git only once it holds a commit by @habdelra in https://github.com/cardstack/boxel/pull/8086
- fix: refuse an atomic batch with a 4xx naming the card whose type can't load by @lukemelia in https://github.com/cardstack/boxel/pull/8058
- fix: launch the installed Chrome for boxel test, and narrow two browser relaxations by @lukemelia in https://github.com/cardstack/boxel/pull/8003
- fix(boxel-cli): realm push refuses to overwrite changes made on the realm by @lukemelia in https://github.com/cardstack/boxel/pull/8008
- fix: name the scopes a token holds, not only the route's, in every insufficient_scope challenge by @FadhlanR in https://github.com/cardstack/boxel/pull/8024
- fix: call the key window "the Boxel popup" in key errors, boxel keys output and the experiments cards by @habdelra in https://github.com/cardstack/boxel/pull/7998
- feat!: let OAuth profiles sign in to Boxel as you, and stop storing Matrix tokens by @FadhlanR in https://github.com/cardstack/boxel/pull/7975
- feat(profile): save the profile right after a browser sign-in by @FadhlanR in https://github.com/cardstack/boxel/pull/7971
- fix: refuse a boxel-cli code exchange from another network, behind BOXEL_OAUTH_LOOPBACK_NETWORK_CHECK by @FadhlanR in https://github.com/cardstack/boxel/pull/7968
- feat(profile): sign in with OAuth by default where the realm server offers it by @FadhlanR in https://github.com/cardstack/boxel/pull/7917
- fix: say an approval names a share by its label, and point a card type with no definition at boxel lint by @habdelra in https://github.com/cardstack/boxel/pull/7928
- feat: let a Boxel API OAuth token manage a realm's host URLs and site names by @FadhlanR in https://github.com/cardstack/boxel/pull/7918
- fix: tell the payer to reconnect when a realm administrator replaces a shared OAuth app by @habdelra in https://github.com/cardstack/boxel/pull/7910
- fix: replace the key of an active share whose key the service refused by @habdelra in https://github.com/cardstack/boxel/pull/7885
- feat(boxel-cli): run commands and captures from a profile signed in with OAuth by @FadhlanR in https://github.com/cardstack/boxel/pull/7861
- feat(browse): open the app from a profile signed in with OAuth by @FadhlanR in https://github.com/cardstack/boxel/pull/7855
- feat(boxel-cli): let an OAuth profile spend AI credits with --allow-ai-credits by @FadhlanR in https://github.com/cardstack/boxel/pull/7849
- feat(profile): sign boxel-cli in with a code when there is no browser by @FadhlanR in https://github.com/cardstack/boxel/pull/7847
- fix(profile): sign out the Matrix token a new sign-in or profile remove drops by @FadhlanR in https://github.com/cardstack/boxel/pull/7845
- fix(realm): list only the workspaces an OAuth profile can still reach by @FadhlanR in https://github.com/cardstack/boxel/pull/7824
- feat: boxel realm mount, unmount and host-urls commands by @backspace in https://github.com/cardstack/boxel/pull/7793
- chore: move every package to ESLint 10 and flat config by @backspace in https://github.com/cardstack/boxel/pull/7813
- fix: Keep a workspace list entry when two edits overlap by @FadhlanR in https://github.com/cardstack/boxel/pull/7822
- feat: sign boxel-cli in with OAuth through the browser (--oauth) by @FadhlanR in https://github.com/cardstack/boxel/pull/7782
- fix: Name the socket error when a run-command request gets no response, and stop the compat proxy forwarding keep-alive by @habdelra in https://github.com/cardstack/boxel/pull/7649
- fix: transient render failures keep the last good row and are retried by @christse in https://github.com/cardstack/boxel/pull/7609
- fix: boxel realm-server prompts for the realm secret seed on the terminal when stdin is piped by @habdelra in https://github.com/cardstack/boxel/pull/7600
- fix(search): say a search filter's module can be in prefix form by @backspace in https://github.com/cardstack/boxel/pull/7570
- feat: platform secrets, a sealed store for secrets the server reads but never sends, with boxel realm-server secrets by @habdelra in https://github.com/cardstack/boxel/pull/7553
- fix: Diagnose a flaky software-factory test by reporting why a realm write failed by @habdelra in https://github.com/cardstack/boxel/pull/7544
- test: hold automation run-token calls to the declaration — declared operations, per-run caps and metering by @habdelra in https://github.com/cardstack/boxel/pull/7437
- test: give an automation run a token for its realm, and admit its calls in Realm.handleAutomation against the run row by @habdelra in https://github.com/cardstack/boxel/pull/7430
- feat: accept --realm-secret-seed on boxel file delete by @habdelra in https://github.com/cardstack/boxel/pull/7404
- feat(profile): accept --profile on every boxel command by @lukemelia in https://github.com/cardstack/boxel/pull/7394
- fix: skills realm root (2 of 3): serve skills at /skills/<skill>/, not /skills/skills/<skill>/ by @jurgenwerk in https://github.com/cardstack/boxel/pull/7119
- refactor: rename the API Keys pipeline hooks for automations by @habdelra in https://github.com/cardstack/boxel/pull/7354
- chore: base no authorization decision on realm-owner; direct writers administer a realm by @habdelra in https://github.com/cardstack/boxel/pull/7344
- fix: Patch the Chrome that local tooling and CI launch, and keep its sandbox on outside Linux by @lukemelia in https://github.com/cardstack/boxel/pull/7300
- refactor: drop boxel keys approve's handling for realm servers without fillers or operations by @habdelra in https://github.com/cardstack/boxel/pull/7338
- fix: name realm owners and seed-mode users by full Matrix id by @lukemelia in https://github.com/cardstack/boxel/pull/7090
- fix: boxel keys approve offers only the keys the approval batch says fill each slot by @habdelra in https://github.com/cardstack/boxel/pull/7304
- fix: resolve prefix-form ids on the prefix map in boxel-cli ingest-card and render-token by @backspace in https://github.com/cardstack/boxel/pull/7255
- feat: Ask for the kind of key a card's operation takes, instead of making the user choose by @habdelra in https://github.com/cardstack/boxel/pull/7231
- fix: Loader identify reform by @ef4 in https://github.com/cardstack/boxel/pull/6925
- fix: keep a monthly budget the owner set when the daily budget changes, and show default limits as defaults by @habdelra in https://github.com/cardstack/boxel/pull/7194
- chore: Name each "Sent to" destination by host and path in the key usage views by @habdelra in https://github.com/cardstack/boxel/pull/7191

**Full Changelog**: https://github.com/cardstack/boxel/compare/boxel-cli-v0.12.0...boxel-cli-v0.13.0

## 2026-11-04 — npm v0.12.0

Release: https://github.com/cardstack/boxel/releases/tag/boxel-cli-v0.12.0

## @cardstack/boxel-cli v0.12.0 (npm `latest`)

https://www.npmjs.com/package/@cardstack/boxel-cli/v/0.12.0

## Changes

- fix: name users by full Matrix id where delete-realm, the host config and boxel profile migration used a localpart or hostname by @lukemelia in https://github.com/cardstack/boxel/pull/7019
- docs: Give the Codex plugin install as the terminal commands Codex accepts by @burieberry in https://github.com/cardstack/boxel/pull/7134
- feat: alert techops when a system key's responses near or pass its size cap, with a per-key cap set from the CLI by @habdelra in https://github.com/cardstack/boxel/pull/7160
- feat: ask before a policy save lets people who aren't signed in use shared keys by @habdelra in https://github.com/cardstack/boxel/pull/7147
- feat: a monthly anonymous cap on a key, beside its daily one by @habdelra in https://github.com/cardstack/boxel/pull/7146
- feat: boxel keys limits and boxel keys usage by @habdelra in https://github.com/cardstack/boxel/pull/7121
- feat: let people who aren't signed in use a shared key where the realm's policy opens the call and the key's owner allows it by @habdelra in https://github.com/cardstack/boxel/pull/7132
- feat: build client networks from the realm server's prefix map by @lukemelia in https://github.com/cardstack/boxel/pull/7103
- feat: let a card use an approved key when it is opened, with a confirmation and the key's limits by @habdelra in https://github.com/cardstack/boxel/pull/7122
- feat: end boxel keys approve and swap at once when the secure window is cancelled or closed by @habdelra in https://github.com/cardstack/boxel/pull/7113
- feat: boxel keys approve, revoke, pending and ungrant, boxel operations invoke, and callApi lint checks by @habdelra in https://github.com/cardstack/boxel/pull/7111
- feat: an operator note and a history for every change to a platform OAuth client by @habdelra in https://github.com/cardstack/boxel/pull/7106
- chore: Sign in only on the secure origin: retire the app's sign-in forms and Synapse's Google sign-in by @habdelra in https://github.com/cardstack/boxel/pull/7066
- feat: offer Boxel (read-only), the GitHub App, as the platform client for GitHub, with a realm's shared client in its place by @habdelra in https://github.com/cardstack/boxel/pull/7060
- fix: keep waiting for a publish while its progress advances by @richardhjtan in https://github.com/cardstack/boxel/pull/7079
- feat: an operator note and a history for every change to a platform OAuth client by @habdelra in https://github.com/cardstack/boxel/pull/7065
- feat: boxel keys clients / connect, and adding OAuth clients from the terminal by @habdelra in https://github.com/cardstack/boxel/pull/7061
- feat: show a Google service account's email, scopes and subject, and keep them on replace by @habdelra in https://github.com/cardstack/boxel/pull/7036
- feat: add Google service-account keys, which send access tokens minted from the key file and never the file by @habdelra in https://github.com/cardstack/boxel/pull/7033
- fix: withhold a share's owner and suspender once no permission row in the realm names them by @habdelra in https://github.com/cardstack/boxel/pull/7028

**Full Changelog**: https://github.com/cardstack/boxel/compare/boxel-cli-v0.11.0...boxel-cli-v0.12.0

## 2026-10-29 — npm v0.11.0

Release: https://github.com/cardstack/boxel/releases/tag/boxel-cli-v0.11.0

## @cardstack/boxel-cli v0.11.0 (npm `latest`)

https://www.npmjs.com/package/@cardstack/boxel-cli/v/0.11.0

## Changes

- refactor: address the secure origin's pages by Ember routes instead of the mode query parameter by @habdelra in https://github.com/cardstack/boxel/pull/6984
- feat: boxel keys manages your own keys and shares from the terminal by @habdelra in https://github.com/cardstack/boxel/pull/6966
- fix: Serve Pret UI from boxel test's local mode by @lukemelia in https://github.com/cardstack/boxel/pull/6928

**Full Changelog**: https://github.com/cardstack/boxel/compare/boxel-cli-v0.10.0...boxel-cli-v0.11.0

## 2026-10-24 — npm v0.10.0

Release: https://github.com/cardstack/boxel/releases/tag/boxel-cli-v0.10.0

## @cardstack/boxel-cli v0.10.0 (npm `latest`)

https://www.npmjs.com/package/@cardstack/boxel-cli/v/0.10.0

## Changes

- feat: sign in to Boxel on the secure origin, and hand the app and the CLI a login token by @habdelra in https://github.com/cardstack/boxel/pull/6932
- feat: boxel profile add signs in on the secure origin, handing the CLI a login token and a secure session by @habdelra in https://github.com/cardstack/boxel/pull/6930

**Full Changelog**: https://github.com/cardstack/boxel/compare/boxel-cli-v0.9.0...boxel-cli-v0.10.0

## 2026-10-23 — npm v0.9.0

Release: https://github.com/cardstack/boxel/releases/tag/boxel-cli-v0.9.0

## @cardstack/boxel-cli v0.9.0 (npm `latest`)

https://www.npmjs.com/package/@cardstack/boxel-cli/v/0.9.0

## Changes

- feat: index public-realm deploys and system reindexes without realm events by @habdelra in https://github.com/cardstack/boxel/pull/6914
- feat: announce a bulk realm write once, and let a deploy push without realm events by @habdelra in https://github.com/cardstack/boxel/pull/6903
- fix(boxel-cli): push a whole realm in /\_atomic batches and commit long checkpoint messages through stdin by @richardhjtan in https://github.com/cardstack/boxel/pull/6894
- feat(boxel-cli): push only what changed since a git revision with realm push --changed-since by @habdelra in https://github.com/cardstack/boxel/pull/6900
- build: serve the secure origin's pages from their own package by @habdelra in https://github.com/cardstack/boxel/pull/6889
- fix: fold tsc elaboration lines into boxel parse error messages by @FadhlanR in https://github.com/cardstack/boxel/pull/6853
- fix(browser-sign-in): say a local host can sign in with a password against staging and production by @habdelra in https://github.com/cardstack/boxel/pull/6860
- fix: Save a browser sign-in's profile without asking when no terminal is attached by @habdelra in https://github.com/cardstack/boxel/pull/6815
- feat(skills): add browser-sign-in skill for boxel browse by @christse in https://github.com/cardstack/boxel/pull/6849
- feat: Issue scoped, audited diagnostic sessions for rendering a live card by @habdelra in https://github.com/cardstack/boxel/pull/6784
- feat: Sign in on the secure window for a session card code can't reach, and require it to mint key write tickets by @habdelra in https://github.com/cardstack/boxel/pull/6776
- docs: teach @cardstack/<realm>/ prefixes in agent skills and docs by @lukemelia in https://github.com/cardstack/boxel/pull/6762
- feat: add boxel realm-server keys, seed-authorized system-key administration with an audit trail by @habdelra in https://github.com/cardstack/boxel/pull/6731
- feat: Rotate the secrets data key without downtime by @habdelra in https://github.com/cardstack/boxel/pull/6719
- fix: replay the boxel-cli release commit when main moves under the publish run by @habdelra in https://github.com/cardstack/boxel/pull/6692
- feat: Port Crossing, Drift, Hang, Inline Edit, Long Take and Mockup to the gallery realm by @lukemelia in https://github.com/cardstack/boxel/pull/6667
- fix: show only whitelisted public realms on the dashboard, and let users choose more catalogs by @lukemelia in https://github.com/cardstack/boxel/pull/6672
- fix: type the styles helper so it accepts any MotionValue by @lukemelia in https://github.com/cardstack/boxel/pull/6665
- feat: play the Choreo films and the feature reel from the gallery realm by @lukemelia in https://github.com/cardstack/boxel/pull/6600
- fix: move boxel-cli and software-factory capture clients to POST /\_capture by @habdelra in https://github.com/cardstack/boxel/pull/6606
- docs: describe .gitignore and .boxelignore handling in the boxel-cli README by @richardhjtan in https://github.com/cardstack/boxel/pull/6592

**Full Changelog**: https://github.com/cardstack/boxel/compare/boxel-cli-v0.8.0...boxel-cli-v0.9.0

## 2026-10-07 — npm v0.8.0

Release: https://github.com/cardstack/boxel/releases/tag/boxel-cli-v0.8.0

## @cardstack/boxel-cli v0.8.0 (npm `latest`)

https://www.npmjs.com/package/@cardstack/boxel-cli/v/0.8.0

## Changes

- feat: Let card authors name and download PDF captures by @lukemelia in https://github.com/cardstack/boxel/pull/6582
- feat: Shim glimmer-motion and choreo into realms, with boxel parse types and host tests by @lukemelia in https://github.com/cardstack/boxel/pull/6541
- ci: stop the boxel-cli publish workflow failing on releases that worked by @habdelra in https://github.com/cardstack/boxel/pull/6516

**Full Changelog**: https://github.com/cardstack/boxel/compare/boxel-cli-v0.7.0...boxel-cli-v0.8.0

## 2026-10-04 — npm v0.7.0

Release: https://github.com/cardstack/boxel/releases/tag/boxel-cli-v0.7.0

## @cardstack/boxel-cli v0.7.0 (npm `latest`)

https://www.npmjs.com/package/@cardstack/boxel-cli/v/0.7.0

## Changes

- chore: release boxel-cli as 0.7.0 rather than 1.0.0 by @habdelra in https://github.com/cardstack/boxel/pull/6511
- feat: move the card-building skills to a boxel-skills plugin (Codex users: also install boxel-skills) by @habdelra in https://github.com/cardstack/boxel/pull/6506
- feat!: rename the declared-screenshot feature to "captures" by @lukemelia in https://github.com/cardstack/boxel/pull/6307
- feat: list every profile in `profile list`, add `--json` and a count by @lukemelia in https://github.com/cardstack/boxel/pull/6299
- fix(skills): read block-scalar skill descriptions by @FadhlanR in https://github.com/cardstack/boxel/pull/6212
- test: live-test harness collects import-time test registrations by @richardhjtan in https://github.com/cardstack/boxel/pull/6225
- fix: resolve realm-prefixed imports in the parse gate by @FadhlanR in https://github.com/cardstack/boxel/pull/6211

**Full Changelog**: https://github.com/cardstack/boxel/compare/boxel-cli-v0.6.0...boxel-cli-v0.7.0

## 2026-09-23 — npm v0.6.0

Release: https://github.com/cardstack/boxel/releases/tag/boxel-cli-v0.6.0

## @cardstack/boxel-cli v0.6.0 (npm `latest`)

https://www.npmjs.com/package/@cardstack/boxel-cli/v/0.6.0

## Changes

- feat: handle login-token rate limit clearly in `boxel browse` by @FadhlanR in https://github.com/cardstack/boxel/pull/6199
- feat(skills): add the card-operations authoring skill to the CLI plugin by @habdelra in https://github.com/cardstack/boxel/pull/6242
- chore: resolve ember-provide-consume-context to one copy for base and host by @backspace in https://github.com/cardstack/boxel/pull/6183
- fix: add the page.pdf capture leg, capture-only via POST /\_screenshot-card by @lukemelia in https://github.com/cardstack/boxel/pull/6120
- docs: boxel-cli README — say what the CLI is for by @tintinthong in https://github.com/cardstack/boxel/pull/6100
- fix(boxel-cli): resolve @cardstack/boxel-host/lib/\* in glint check; capture-readiness definitive-failure signal by @lukemelia in https://github.com/cardstack/boxel/pull/6064
- feat: add opt-in ts_rank relevancy scoring to the full-text matches path by @FadhlanR in https://github.com/cardstack/boxel/pull/6013
- feat: PDF fitted first-page poster (declared poster slot) by @lukemelia in https://github.com/cardstack/boxel/pull/6029
- ci: Fix Boxel CLI tests by @backspace in https://github.com/cardstack/boxel/pull/5976
- fix: percent-encode file names carried in HTTP headers by @habdelra in https://github.com/cardstack/boxel/pull/6008
- fix: resolve card-facing packages in published boxel-cli parse by @habdelra in https://github.com/cardstack/boxel/pull/6006
- fix: identify and date `boxel test`'s local module mounts by @habdelra in https://github.com/cardstack/boxel/pull/6005
- fix: let a headless command save a card without deadlocking indexing by @habdelra in https://github.com/cardstack/boxel/pull/6001
- feat: ScreenshotCardTool served-URL parity and download-file-to-realm by @lukemelia in https://github.com/cardstack/boxel/pull/5962
- fix(boxel-cli): a Boxel CLI Tests flake, the checkpoint read behind it, and deadlines that hid both by @habdelra in https://github.com/cardstack/boxel/pull/5978
- fix: assemble a card type's module info without re-asking the realm by @habdelra in https://github.com/cardstack/boxel/pull/5981
- refactor: seed a Home README into a user's personal (first) realm by @FadhlanR in https://github.com/cardstack/boxel/pull/5953
- feat: add `boxel screenshot` command by @lukemelia in https://github.com/cardstack/boxel/pull/5910
- feat: boxel browse opens published realms without signing in by @FadhlanR in https://github.com/cardstack/boxel/pull/5914
- feat: boxel browse opens the app pre-authenticated by @FadhlanR in https://github.com/cardstack/boxel/pull/5859
- chore: Add `@typescript-eslint` v8 followups by @backspace in https://github.com/cardstack/boxel/pull/5865
- feat: create a personal realm for accounts minted during profile add by @lukemelia in https://github.com/cardstack/boxel/pull/5831
- feat: Bring the BXL authoring skill into the plugin and pin its claims by @habdelra in https://github.com/cardstack/boxel/pull/5819

**Full Changelog**: https://github.com/cardstack/boxel/compare/boxel-cli-v0.5.0...boxel-cli-v0.6.0

## 2026-08-12 — npm v0.5.0

Release: https://github.com/cardstack/boxel/releases/tag/boxel-cli-v0.5.0

## @cardstack/boxel-cli v0.5.0 (npm `latest`)

https://www.npmjs.com/package/@cardstack/boxel-cli/v/0.5.0

## Changes

- docs: Markdown & Plain Text FileDef formats on the shared shells by @lukemelia in https://github.com/cardstack/boxel/pull/5746
- feat: Add progress bar for publishing by @backspace in https://github.com/cardstack/boxel/pull/5731
- fix: treat video as binary in the CLI; read MP4, MOV, and WebM metadata by @lukemelia in https://github.com/cardstack/boxel/pull/5713
- fix: classify unknown file types as binary so bytes survive the CLI by @habdelra in https://github.com/cardstack/boxel/pull/5732
- chore: change boxel-ui to flat directory structure by @backspace in https://github.com/cardstack/boxel/pull/5646
- feat(skills): drop the slash commands from the plugin by @jurgenwerk in https://github.com/cardstack/boxel/pull/5694
- fix: add per-user session revocation and shorten session token lifetime by @lukemelia in https://github.com/cardstack/boxel/pull/5698
- feat: allow signup via the cli-auth browser flow by @lukemelia in https://github.com/cardstack/boxel/pull/5686
- feat: default `boxel profile add` to production, choose other environments with flags by @lukemelia in https://github.com/cardstack/boxel/pull/5685
- feat: package the boxel-cli plugin for OpenAI Codex by @jurgenwerk in https://github.com/cardstack/boxel/pull/5645
- feat: Sign in to boxel-cli through the browser by @lukemelia in https://github.com/cardstack/boxel/pull/5661
- feat: expose realm skills to Claude Code on realm sync by @jurgenwerk in https://github.com/cardstack/boxel/pull/5675
- revert: remove experimental Realm Script notebooks from main by @christse in https://github.com/cardstack/boxel/pull/5669
- feat: add Realm Script notebooks and live activity by @christse in https://github.com/cardstack/boxel/pull/5667
- docs: describe a workspace's root card by its role, not as CardsGrid by @lukemelia in https://github.com/cardstack/boxel/pull/5635
- fix(skills): resolve run-command linksTo inputs given a card ID string by @FadhlanR in https://github.com/cardstack/boxel/pull/5616
- fix: Add more typecheck fixes for CLI parse by @backspace in https://github.com/cardstack/boxel/pull/5577
- feat: bump boxel-skills to v0.0.30 by @jurgenwerk in https://github.com/cardstack/boxel/pull/5590
- docs: remove the boxel-development skill; factory loads the boxel skill by @jurgenwerk in https://github.com/cardstack/boxel/pull/5571
- fix: Update CLI parse command to work in npm context by @backspace in https://github.com/cardstack/boxel/pull/5551
- test: Add CI for npm-installed CLI by @backspace in https://github.com/cardstack/boxel/pull/5542
- fix: dedup card .json file rows in boxel-cli search output by @FadhlanR in https://github.com/cardstack/boxel/pull/5514
- fix(boxel-cli): register realm-watch signal handlers before the initial poll by @habdelra in https://github.com/cardstack/boxel/pull/5525
- fix: treat published prerendered HTML as first-class (co-equal priority + publish awaits it) by @habdelra in https://github.com/cardstack/boxel/pull/5517
- feat: mixed cards + files entry search with scope and client parity by @FadhlanR in https://github.com/cardstack/boxel/pull/5428
- feat: rewrite build-skills.ts as copy-only from the pinned boxel-skills tag by @lukemelia in https://github.com/cardstack/boxel/pull/5501
- feat: generate skill tool definitions at index time and serve them via file-meta by @jurgenwerk in https://github.com/cardstack/boxel/pull/5477
- refactor: Change static imports to use `@cardstack/base` by @backspace in https://github.com/cardstack/boxel/pull/5452
- feat: accept prefix RRIs in CLI by @backspace in https://github.com/cardstack/boxel/pull/5451

**Full Changelog**: https://github.com/cardstack/boxel/compare/boxel-cli-v0.4.0...boxel-cli-v0.5.0

## 2026-07-09 — npm v0.4.0

Release: https://github.com/cardstack/boxel/releases/tag/boxel-cli-v0.4.0

## @cardstack/boxel-cli v0.4.0 (npm `latest`)

https://www.npmjs.com/package/@cardstack/boxel-cli/v/0.4.0

## Changes

- fix: add import attribute to release-prefixes.json import by @lukemelia in https://github.com/cardstack/boxel/pull/5445
- fix: atomic upload result mapping breaks when the realm returns resource-identifier ids by @jurgenwerk in https://github.com/cardstack/boxel/pull/5413
- fix: stop background git maintenance racing the checkpoint commit loop by @habdelra in https://github.com/cardstack/boxel/pull/5411
- refactor: split the prerender visit into index and prerender-html passes by @habdelra in https://github.com/cardstack/boxel/pull/5399
- fix: rename search-entry resource type to entry by @habdelra in https://github.com/cardstack/boxel/pull/5398
- test: rename realm version to generation across the index schema by @habdelra in https://github.com/cardstack/boxel/pull/5391
- feat: add `boxel realm archive` / `restore` + archived state in `realm list` (CS-11671) by @lukemelia in https://github.com/cardstack/boxel/pull/5365
- Add owner-only archive/unarchive realm endpoints by @lukemelia in https://github.com/cardstack/boxel/pull/5341
- feat: drop the -v2 suffix from the search endpoints by @habdelra in https://github.com/cardstack/boxel/pull/5345
- chore: retire the four legacy search endpoints, compat layer, and legacy wire shapes by @habdelra in https://github.com/cardstack/boxel/pull/5332
- fix: Lockfile update by @ef4 in https://github.com/cardstack/boxel/pull/5207
- refactor: Change cross-resource references to prefix form by @backspace in https://github.com/cardstack/boxel/pull/5148
- feat: realm secret seed auth for boxel file read/write + realm publish/unpublish by @habdelra in https://github.com/cardstack/boxel/pull/5326
- feat: support all BFM formats in both inline and block reference directives by @lukemelia in https://github.com/cardstack/boxel/pull/5323
- fix: boxel-cli \_\_dirname under ESM breaks build-plugin / publish by @jurgenwerk in https://github.com/cardstack/boxel/pull/5302
- chore: lint-guard CommonJS `__dirname`/`__filename` in ESM TS source by @lukemelia in https://github.com/cardstack/boxel/pull/5307
- refactor: migrate boxel-cli ingest-card search to per-realm \_search-v2 (data-only) by @habdelra in https://github.com/cardstack/boxel/pull/5305
- refactor: migrate boxel-cli and vscode-boxel-tools search to /\_federated-search-v2 (data-only) by @habdelra in https://github.com/cardstack/boxel/pull/5291
- feat: boxel search can list a realm's cards without a query, and explains rejected filters by @jurgenwerk in https://github.com/cardstack/boxel/pull/5275
- fix: ingest-card copies Spec + instances from shared/published source realms by @jurgenwerk in https://github.com/cardstack/boxel/pull/5276
- fix: ingesting one card no longer copies every card of its type by @jurgenwerk in https://github.com/cardstack/boxel/pull/5289
- feat: surface frontmatter parse errors via indexing diagnostics by @lukemelia in https://github.com/cardstack/boxel/pull/5272
- refactor: migrate from ts-node to native Node ESM by @lukemelia in https://github.com/cardstack/boxel/pull/5265
- feat: route software-factory tests through boxel-cli's engine (drop host/dist dep) by @jurgenwerk in https://github.com/cardstack/boxel/pull/5246
- fix: ship @glimmer/component + @glimmer/tracking types with boxel parse by @jurgenwerk in https://github.com/cardstack/boxel/pull/5197
- feat(ui): Extract fitted component from homepage to boxel-ui with improvements by @burieberry in https://github.com/cardstack/boxel/pull/5212
- fix: keep republish recovery progress off stdout in boxel realm publish by @lukemelia in https://github.com/cardstack/boxel/pull/5203
- feat: add publishability gate and --json to boxel realm publish/unpublish by @lukemelia in https://github.com/cardstack/boxel/pull/5191
- feat: factory:go adjust-existing-card flow + `boxel realm ingest-card` by @jurgenwerk in https://github.com/cardstack/boxel/pull/5145
- refactor: extract RealmClient + RealmOperation pattern shared by host and boxel-cli by @lukemelia in https://github.com/cardstack/boxel/pull/5188
- feat: add `boxel realm ingest-card` to copy a card with its dependency graph by @jurgenwerk in https://github.com/cardstack/boxel/pull/5166
- build: pin Node >=24 across engines, .nvmrc, and CI (CS-11449) by @lukemelia in https://github.com/cardstack/boxel/pull/5173
- refactor: add explicit .ts import extensions in browser-consumed packages (CS-11448 part 2) by @lukemelia in https://github.com/cardstack/boxel/pull/5159
- fix(boxel-cli): auto-bump unstable version on manual publish by @jurgenwerk in https://github.com/cardstack/boxel/pull/5143
- refactor: burn down the erasable-syntax override list (parameter properties + enums) by @lukemelia in https://github.com/cardstack/boxel/pull/5156

**Full Changelog**: https://github.com/cardstack/boxel/compare/boxel-cli-v0.3.1...boxel-cli-v0.4.0

## 2026-06-06 — npm v0.3.1

Release: https://github.com/cardstack/boxel/releases/tag/boxel-cli-v0.3.1

## @cardstack/boxel-cli v0.3.1 (npm `latest`)

https://www.npmjs.com/package/@cardstack/boxel-cli/v/0.3.1

## Changes

- fix(boxel-cli): serve a stub icon module so self-contained boxel test loads cards by @jurgenwerk in https://github.com/cardstack/boxel/pull/5130
- fix: update boxel-cli profile localhost realmServerUrl to https by @burieberry in https://github.com/cardstack/boxel/pull/5091
- feat: promote AudioDef into @cardstack/base with full format support by @lucaslyl in https://github.com/cardstack/boxel/pull/5055
- feat(realm): add boxel realm indexing-errors command and /\_indexing-errors endpoint by @FadhlanR in https://github.com/cardstack/boxel/pull/5013

**Full Changelog**: https://github.com/cardstack/boxel/compare/boxel-cli-v0.3.0...boxel-cli-v0.3.1

## 2026-05-28 — npm v0.3.0

Release: https://github.com/cardstack/boxel/releases/tag/boxel-cli-v0.3.0

## @cardstack/boxel-cli v0.3.0 (npm `latest`)

https://www.npmjs.com/package/@cardstack/boxel-cli/v/0.3.0

## Changes

- chore: remove `.realm.json` by @backspace in https://github.com/cardstack/boxel/pull/4971
- test(boxel-cli): poll remote read in first-sync prefer-local conflict test by @habdelra in https://github.com/cardstack/boxel/pull/5003
- feat(skills): include all skills from boxel-skills (CS-11195) by @FadhlanR in https://github.com/cardstack/boxel/pull/4912
- feat: add self contained test-running ability to boxel-cli by @jurgenwerk in https://github.com/cardstack/boxel/pull/4914
- test(boxel-cli): stabilize delete-vs-change sync test against post-DELETE visibility race by @habdelra in https://github.com/cardstack/boxel/pull/4937
- fix(boxel-cli): preserve atomic-upload error detail + retry SF seed sync by @habdelra in https://github.com/cardstack/boxel/pull/4933
- test: diagnose flaky boxel-cli prefer-local conflict-resolution test by @habdelra in https://github.com/cardstack/boxel/pull/4929
- fix(boxel-cli): Extract fetch error.cause on publish/unpublish failures by @backspace in https://github.com/cardstack/boxel/pull/4925
- feat(boxel-cli): bundle parsing (type checking) into boxel-cli; drop the requirement for running it in monorepo by @jurgenwerk in https://github.com/cardstack/boxel/pull/4901
- chore(boxel-cli): sunset workspace-sync-cli — CS-11047 + CS-11162 by @FadhlanR in https://github.com/cardstack/boxel/pull/4853

**Full Changelog**: https://github.com/cardstack/boxel/compare/boxel-cli-v0.2.0...boxel-cli-v0.3.0

## 2026-05-21 — npm v0.2.0

Release: https://github.com/cardstack/boxel/releases/tag/boxel-cli-v0.2.0

## @cardstack/boxel-cli v0.2.0 (npm `latest`)

https://www.npmjs.com/package/@cardstack/boxel-cli/v/0.2.0

## Changes

- fix: Send binary files via application/octet-stream in boxel-cli sync (CS-11075) by @FadhlanR in https://github.com/cardstack/boxel/pull/4852
- fix: Swap stored password for Matrix access token (CS-10725) by @FadhlanR in https://github.com/cardstack/boxel/pull/4779
- feat(boxel-cli): Add publish/unpublish by @backspace in https://github.com/cardstack/boxel/pull/4851
- feat(boxel-cli): add lint, parse, test validator commands by @jurgenwerk in https://github.com/cardstack/boxel/pull/4881
- fix(boxel-cli): narrow release notes; restrict CHANGELOG to stable cuts by @FadhlanR in https://github.com/cardstack/boxel/pull/4880
- fix(boxel-cli): CS-11062 protect local edits in `boxel realm watch start` by @FadhlanR in https://github.com/cardstack/boxel/pull/4844
- fix(boxel-cli): consolidate publish workflows, push annotated tags by @FadhlanR in https://github.com/cardstack/boxel/pull/4879
- feat(boxel-cli): auto-publish unstable per merge, repurpose manual workflow as stable promoter by @FadhlanR in https://github.com/cardstack/boxel/pull/4804
- Add boxel consolidate-workspaces command (CS-10632) by @FadhlanR in https://github.com/cardstack/boxel/pull/4780
- Add boxel realm sync status command (CS-10621) by @FadhlanR in https://github.com/cardstack/boxel/pull/4781

**Full Changelog**: https://github.com/cardstack/boxel/compare/boxel-cli-v0.1.4...boxel-cli-v0.2.0
