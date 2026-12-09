# Architecture Decision Records

An ADR records one architectural decision: the rules it sets, why, and the
options it rejected. Skills and `AGENTS.md` say _how_ to work in this
codebase. ADRs say _why_ it has its shape, so that people and agents can tell
a deliberate choice from an accident before they change it.

[ADR 001](001-record-architecture-decisions.md) defines the format, the
lifecycle, and enforcement. Start a new ADR from [`template.md`](template.md),
and load the `adr` skill (`.claude/skills/adr/SKILL.md`) to write, supersede,
or backfill one. A proposed ADR's known gaps are listed in
[`remediation/`](remediation/), one file per ADR.

## Index

| ADR                                                                                                                      | Title                                                                                                       | Status     |
| ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | ---------- |
| [001](001-record-architecture-decisions.md)                                                                              | Record architecture decisions as short, normative ADRs                                                      | proposed   |
| [002](002-keep-identifiers-canonical-resolve-at-network-boundary.md)                                                     | Keep identifiers as canonical RRIs, and resolve them to URLs only at the network boundary                   | proposed   |
| [003](003-reach-cloud-services-through-adapters.md)                                                                      | Reach proprietary cloud services only through adapters                                                      | proposed   |
| [004](004-federate-realm-servers-each-paired-with-its-own-homeserver.md)                                                 | Federate realm servers, each paired with its own Matrix homeserver                                          | proposed   |
| [005](005-authorize-key-changes-only-with-a-session-card-code-cant-reach.md)                                             | Authorize changes to a user's keys only with a session that card code can't reach                           | proposed   |
| [006](006-grant-realm-permissions-per-realm-and-widen-them-only-with-a-policy.md)                                        | Grant realm permissions per realm, and widen them only with a realm policy                                  | proposed   |
| [007](007-keep-motion-a-reactive-layer-that-state-never-waits-on.md)                                                     | Keep motion a reactive layer that application state never waits on                                          | proposed   |
| [008](008-build-the-secure-origins-pages-as-their-own-ember-app.md)                                                      | Build the secure origin's pages as their own Ember app                                                      | superseded |
| [009](009-build-new-ui-with-pret-ui-not-boxel-ui.md)                                                                     | Build new UI with Pret UI, and deprecate boxel-ui                                                           | proposed   |
| [010](010-give-loaded-modules-native-esm-semantics.md)                                                                   | Give the modules the Loader loads native ES module semantics                                                | proposed   |
| [011](011-reveal-a-users-matrix-id-only-to-users-who-share-a-realm-with-them.md)                                         | Reveal a user's Matrix id only to users who share a realm with them                                         | proposed   |
| [012](012-hold-one-scroll-anchor-per-change-chosen-by-priority-and-read-from-layout.md)                                  | Hold one scroll anchor per change, chosen by priority and read from layout                                  | proposed   |
| [013](013-settle-a-transcripts-scroll-anchor-in-the-render-pass-before-motion-measures.md)                               | Settle a transcript's scroll anchor in the render pass, before motion measures                              | proposed   |
| [014](014-beacon-the-secure-origins-telemetry-to-the-realm-server-and-let-no-secret-into-it.md)                          | Beacon the secure origin's telemetry to the realm server, and let no secret into it                         | proposed   |
| [015](015-express-realm-url-routing-as-rules-the-server-interprets-never-as-realm-code.md)                               | Express realm URL routing as rules the server interprets, never as realm code                               | proposed   |
| [016](016-carry-a-matrix-events-oversized-structured-fields-as-media.md)                                                 | Carry a Matrix event's oversized structured fields as media                                                 | proposed   |
| [017](017-fit-toolbar-rows-with-layoutcontrol-not-per-app-css.md)                                                        | Fit toolbar rows with LayoutControl, not per-app CSS                                                        | accepted   |
| [018](018-build-realm-historian-as-erasable-typescript-node-runs-unbuilt.md)                                             | Build realm-historian as erasable TypeScript that Node runs unbuilt                                         | proposed   |
| [019](019-build-the-secure-origins-pages-as-their-own-ember-app-on-pret-ui.md)                                           | Build the secure origin's pages as their own Ember app, on Pret UI                                          | proposed   |
| [020](020-run-every-launched-browser-with-its-sandbox-on-and-a-current-chrome.md)                                        | Run every launched browser with its sandbox on, on a current Chrome                                         | proposed   |
| [021](021-run-boxels-oauth-provider-in-the-realm-server-with-opaque-resource-bound-tokens.md)                            | Run Boxel's OAuth provider in the realm server, with opaque tokens bound to one resource                    | proposed   |
| [022](022-do-the-assistants-workspace-work-in-one-sandboxed-script.md)                                                   | Do the assistant's workspace work in one sandboxed script                                                   | proposed   |
| [023](023-read-the-current-time-for-rendering-through-a-clock-tests-pin.md)                                              | Read the current time for rendering through a clock that tests pin                                          | proposed   |
| [024](024-build-realm-access-on-one-policy-that-only-widens-and-give-direct-write-only-to-administrators.md)             | Build realm access on one policy that only widens, and give direct write only to administrators             | accepted   |
| [025](025-run-automations-as-realm-runner-scripts-in-a-warm-prerender-tab.md)                                            | Run automations as Realm Runner scripts in a warm prerender tab                                             | accepted   |
| [026](026-give-an-automation-run-a-token-for-its-realm-alone-and-act-as-a-person-through-handleautomation.md)            | Give an automation run a token for its realm alone, and act as a person through `Realm.handleAutomation`    | proposed   |
| [027](027-keep-an-automations-state-in-its-realm-and-commit-a-runs-writes-as-one-batch.md)                               | Keep an automation's state in its realm, and commit a run's writes as one batch                             | proposed   |
| [028](028-define-an-automation-in-a-card-and-keep-its-payer-and-status-in-a-server-row.md)                               | Define an automation in a card, and keep its payer and status in a server row                               | accepted   |
| [029](029-charge-metered-usage-at-hosting-unit-cost-times-a-configured-margin-with-a-pricing-version-on-every-charge.md) | Charge metered usage at hosting unit cost times a configured margin, with a pricing version on every charge | accepted   |
| [030](030-batch-ai-only-when-an-automation-opts-in-replay-the-run-once-its-batch-is-answered-and-bill-every-batch.md)    | Batch AI only when an automation opts in, replay the run once its batch is answered, and bill every batch   | proposed   |
| [031](031-evaluate-a-scripts-bxl-in-a-worker-beside-quickjs-under-the-transform-profile.md)                              | Evaluate a script's BXL in a worker beside QuickJS, under the transform profile                             | accepted   |
| [033](033-map-host-urls-to-a-realm-by-its-identity-and-resolve-them-before-any-other-route.md)                           | Map host URLs to a realm by its identity, and resolve them before any other route                           | proposed   |
| [034](034-keep-each-realms-history-in-a-sha-256-git-repo-named-by-its-permanent-registry-id.md)                          | Keep each realm's history in a SHA-256 git repo named by its permanent registry id                          | proposed   |
| [035](035-write-card-documents-into-a-realm-as-json-with-2-space-indentation.md)                                         | Write card documents into a realm as JSON with 2-space indentation                                          | proposed   |
| [036](036-route-dynamic-host-paths-through-two-declarative-route-forms-and-one-shared-resolver.md)                       | Route dynamic host paths through two declarative route forms and one shared resolver                        | proposed   |
| [037](037-name-a-set-of-realm-paths-with-a-list-of-literal-whole-segment-prefixes.md)                                    | Name a set of realm paths with a list of literal, whole-segment prefixes                                    | proposed   |
| [038](038-narrow-policy-grants-by-path-and-keep-every-grant-typed.md)                                                    | Narrow policy grants by path, and keep every grant typed                                                    | proposed   |
| [039](039-approve-an-automations-keys-when-it-is-switched-on-for-its-life-and-again-after-it-changes.md)                 | Approve an automation's keys when it is switched on, for its life, and again after it changes               | proposed   |
| [040](040-bound-a-tabs-requests-in-flight-to-each-origin-and-send-writes-first.md)                                       | Bound a tab's requests in flight to each origin, and send writes first                                      | proposed   |
| [049](049-show-an-end-user-cost-only-as-the-boxel-credits-charged-never-as-a-unit-cost.md)                               | Show an end user cost only as the Boxel credits charged, never as a unit cost                               | proposed   |
| [050](050-extend-a-realms-cards-through-modules-its-realm-json-lists.md)                                                 | Extend a realm's cards through modules its `realm.json` lists, run only in the browser                      | proposed   |
| [051](051-render-a-realms-own-cards-on-a-read-only-session-in-a-tab-that-never-changes-hands.md)                         | Render a realm's own cards on a read-only session, in a tab that never changes hands                        | proposed   |
| [053](053-build-the-mcp-server-as-erasable-typescript-that-node-runs-unbuilt.md)                                         | Build the MCP server as erasable TypeScript that Node runs unbuilt                                          | proposed   |
| [054](054-log-each-mcp-tool-call-with-ids-and-sizes-never-its-content.md)                                                | Log each MCP tool call with ids and sizes, never its content                                                | proposed   |
| [055](055-serve-every-route-as-an-adapter-over-a-procedure-that-declares-its-descriptor.md)                              | Serve every route as an adapter over a procedure that declares its descriptor                               | proposed   |
| [056](056-admit-or-refuse-a-realm-call-only-in-clear.md)                                                                 | Admit or refuse a realm call only in Clear                                                                  | proposed   |
