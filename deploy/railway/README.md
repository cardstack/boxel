# Railway derived stack: deploy files

These files deploy `lattice/server-slice` (derived fields on main's query engine) as a second stack in the Railway project `lattice-demo`, beside the Query V2 stack that lattice-testbed's copy of this folder deploys. Main doesn't use them. The tree below `deploy/railway/` mirrors the repo root (`packages/`, plus `edge-secure/` and `postgres/` at the root); `prepare-build.sh`, `apply-k2.sh` and this README are not laid over.

The derived stack has its own realm server, worker, prerender manager, prerenderer, host, Postgres and secure-origin proxy. It shares only the Query V2 stack's Synapse (`matrix`). The service variables for each service are listed in `lattice-model/docs/pr-plan/railway-derived-variables.md`.

## Building a deploy copy

Railway builds from an uploaded directory, not from git.

```sh
deploy/railway/prepare-build.sh <commit> <out-dir>
```

archives the commit, lays this tree over its root (`<out-dir>/plain`), makes a second copy with K2 applied (`<out-dir>/k2`, for the realm server and the worker), and prints the `railway up <dir> --path-as-root --service <name> --detach` command for every service. It runs nothing on Railway. `.railwayignore` keeps `.git` and every `node_modules` out of the upload.

## What each file is

| File (after the overlay)                                           | Service                       | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/realm-server/scripts/start-railway.sh`                   | realm-derived                 | Runs `railway-prestart.mjs realm`, then execs `start-railway-staging-body.sh`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `packages/realm-server/scripts/start-railway-staging-body.sh`      | realm-derived                 | Staging's `start-staging.sh` with every origin, Matrix username and the prerender manager address read from service variables, no defaults. Mounts base, catalog, skills, pretui and openrouter.                                                                                                                                                                                                                                                                                                                                                  |
| `packages/realm-server/scripts/start-worker-railway.sh`            | worker-derived                | Runs `railway-prestart.mjs worker`, then execs `start-worker-railway-body.sh`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `packages/realm-server/scripts/start-worker-railway-body.sh`       | worker-derived                | Staging's worker start script, same variables.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `packages/realm-server/scripts/start-prerender-railway.sh`         | prerender-derived             | Staging's prerender start script; `BOXEL_HOST_URL` required.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `packages/realm-server/scripts/railway-prestart.mjs`               | realm-derived, worker-derived | Checks every stack-specific variable is set, refuses the Query V2 stack's database names (`boxel`, `qv2`, `synapse`, `postgres`), its Postgres host (`postgres.railway.internal`), `PGUSER=postgres` and the bot `realm_server`; registers the bot and the realm users on the shared Synapse (seed-derived passwords, idempotent); runs the migrations and gives each shared realm its owner row and public read (`*`), as lattice-infra's bootstrap-db.mjs does for the Query V2 stack (realm only); holds without serving when `QV2_HOLD=true`. |
| `packages/host/railway-host.Dockerfile`                            | host-derived                  | Builds the host as `build-host.yml` does from build args, fails on any empty address or a missing `BOXEL_SINGLE_REALM_SERVER`, serves `dist/` with Caddy.                                                                                                                                                                                                                                                                                                                                                                                         |
| `packages/host/railway-host.Caddyfile`                             | host-derived                  | Static serving with deploy.js's cache headers, CORS `*`, SPA fallback.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `edge-secure/railway-edge.Dockerfile`, `.Caddyfile`                | edge-secure-derived           | A Caddy proxy from `PORT` to `UPSTREAM` (the derived realm server's private address), passing the Host header through. Written for this stack; the Query V2 stack's edge image is in no checkout.                                                                                                                                                                                                                                                                                                                                                 |
| `postgres/railway-postgres.Dockerfile`, `railway-postgres-init.sh` | postgres-derived              | Postgres 16 that creates the `boxel_derived` role and database on first initialisation, shaped like lattice-infra's postgres image without Synapse's database.                                                                                                                                                                                                                                                                                                                                                                                    |
| `.railwayignore`                                                   | all                           | Upload exclusions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

None of these files holds a secret.

## Matrix usernames on the shared Synapse

The realm server signs in as `REALM_SERVER_MATRIX_USERNAME`, which must end in `_realm-server` (runtime-common counts `realm_server` and localparts ending `_realm`, `_writer` or `_realm-server` as service accounts) and must not be `realm_server`. Each realm signs in as `<stem><REALM_MATRIX_USERNAME_SUFFIX>_realm`, for stems `base`, `catalog`, `skills`, `pretui`, `openrouter`. With the suffix `_derived`: `base_derived_realm` and so on.

## The single-realm-server mode (on for host-derived)

The derived stack shares the Query V2 stack's Synapse, so every account there already lists the Query V2 realm server in its account data, and a normal host would refuse it. `host-derived` builds with `BOXEL_SINGLE_REALM_SERVER=true`: the "Host: an isolated-realm-server mode…" and "Host single-realm-server mode: keep catalogs, favorites, dashboard and system card local" commits, cherry-picked from lattice-testbed. The Query V2 host stays built with it false.

With the flag on, a host that shares a Matrix server with another stack writes no `app.boxel.*` account data. Changes hold only for the session:

| Key                                           | On read                                                                 | On change                                                       |
| --------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------- |
| `app.boxel.realm-servers`, `app.boxel.realms` | Ignored. Realms come from this host's own realm server (`_realm-auth`). | Not written. A new or removed realm changes the session's list. |
| `app.boxel.catalog-realms`                    | Only entries on this host's own realm server are kept.                  | Not written.                                                    |
| `app.boxel.workspace-favorites`               | Only entries on this host's own realm server are kept.                  | Not written.                                                    |
| `app.boxel.dashboard`                         | Ignored. The dashboard starts from its defaults.                        | Not written.                                                    |
| `app.boxel.system-card`                       | Ignored. The default system card is used.                               | Not written. The chosen card applies to the session.            |

The other stack's writes of these keys, which arrive through sync, are ignored too. It doesn't cover rooms, the Matrix profile, `m.direct`, or the boxel CLI's `realm remove`, which rewrites `app.boxel.realms`.

### Running the host tests for the mode

The tests are in `packages/host/tests/integration/matrix-service-single-realm-server-test.ts`. Like every host integration test, they need the host test stack: Postgres, Synapse, the prerenderer, workers, and realm servers on 4201 and 4202 that index base from scratch. Start it only where it shares no Postgres or Synapse with another checkout's stack. Use Chrome for Testing, never an installed Chrome:

```sh
# terminal 1, from the repo root: the host test stack
mise run test-services:host

# terminal 2, from packages/host, once the stack is ready
cd packages/host
pnpm exec vite build --mode development
CFT_CHROME="$(ls -d "$HOME"/.cache/puppeteer/chrome/mac_arm-*/chrome-mac-arm64 | sort -V | tail -1)/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
printf "const config = require('%s/testem.js');\nconfig.browser_paths = { Chrome: process.env.CFT_CHROME };\nmodule.exports = config;\n" "$PWD" > "${TMPDIR:-/tmp}/testem-cft.js"
CFT_CHROME="$CFT_CHROME" pnpm exec ember test --path dist --config-file "${TMPDIR:-/tmp}/testem-cft.js" --filter "Integration | matrix-service"
CFT_CHROME="$CFT_CHROME" pnpm exec ember test --path dist --config-file "${TMPDIR:-/tmp}/testem-cft.js" --filter "Acceptance | dashboard"
```

The first run covers the mode's tests (the `single realm server` modules) and the existing boot-assembly, realm-servers, realms-list-updated and personal-realm modules, with the flag off. The second covers the dashboard, favorites and catalogs with the flag off.

## K2: a provisioned local data key on a deployed server

The realm and worker build copies carry one source change that this branch does not commit; `apply-k2.sh <build-copy-root>` makes it, and refuses to run on a git checkout. On a deployed server, `unwrapDataKeys` in `packages/realm-server/lib/secrets-at-rest/index.ts` refuses the local secrets provider, because a deployed server is expected to unwrap its data key with KMS (`SECRETS_KMS_KEY_ARN` and `SECRETS_WRAPPED_DATA_KEY`). Railway has no KMS, so the copy relaxes the guard to refuse the local provider only when no key is provisioned:

```ts
if (deployed && provider.name === 'local' && env.SECRETS_LOCAL_DATA_KEY === undefined) {
```

With that change the realm server and worker start with the data key in the `SECRETS_LOCAL_DATA_KEY` service variable. Without it they refuse to start. The key itself is a secret that only lives in Railway.
