# Railway "lattice" stack: deploy files

These files deploy this branch (`lattice-testbed`) to the Railway Query V2 test stack. Main doesn't use them. They live under `deploy/railway/` so they never collide with main's start scripts and Dockerfiles; the tree below `deploy/railway/` mirrors the repo root.

## Building a deploy copy

Railway builds from an uploaded directory, not from git. Make a clean copy of a commit, lay this tree over its root, apply the K2 change (below), and upload that copy per service:

```sh
git archive --format=tar --prefix=src/ <commit> | tar -x -C <build-dir>
cp -R <build-dir>/src/deploy/railway/. <build-dir>/src/
# apply K2 to src/packages/realm-server/lib/secrets-at-rest/index.ts (realm and worker copies only)
railway up <build-dir>/src --path-as-root --service <service> --detach
```

`.railwayignore` keeps `.git` and every `node_modules` out of the upload.

## What each file is

| File (after the overlay)                                      | Service       | What it does                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/realm-server/scripts/start-railway.sh`              | realm         | Runs `railway-prestart.mjs realm`, then execs `start-railway-staging-body.sh`.                                                                                                                                                                                                  |
| `packages/realm-server/scripts/start-railway-staging-body.sh` | realm         | Staging's `start-staging.sh` with the Railway URLs, Matrix server and realm usernames substituted. Sets up the bundled realms, checks the secure-origin build, and starts `main.ts` with every mounted realm.                                                                   |
| `packages/realm-server/scripts/start-worker-railway.sh`       | worker        | Runs `railway-prestart.mjs worker`, then execs `start-worker-railway-body.sh`.                                                                                                                                                                                                  |
| `packages/realm-server/scripts/start-worker-railway-body.sh`  | worker        | Staging's worker start script with the Railway URLs. Starts `worker-manager.ts`; lane counts come from `WORKER_ALL_PRIORITY_COUNT` and `WORKER_HIGH_PRIORITY_COUNT`.                                                                                                            |
| `packages/realm-server/scripts/start-prerender-railway.sh`    | prerender     | Staging's prerender start script with `BOXEL_HOST_URL` set to the Railway realm origin.                                                                                                                                                                                         |
| `packages/realm-server/scripts/railway-prestart.mjs`          | realm, worker | Does what staging's ops setup does outside the image: registers the realm server's and each realm's Matrix user (seed-derived passwords, idempotent), runs the migrations (realm only), and holds the process without serving when `QV2_HOLD=true`. Refuses `PGDATABASE=boxel`. |
| `packages/host/railway-host.Dockerfile`                       | host          | Builds the host the way `build-host.yml` does (`build-common-deps`, then `BASE_REALM_HOSTING_DISABLED=true build:production`) from build args, and serves `dist/` with Caddy.                                                                                                   |
| `packages/host/railway-host.Caddyfile`                        | host          | Static serving with deploy.js's cache headers (`/assets/*` immutable, everything else revalidated), CORS `*` for the realm-served shell, and the SPA fallback.                                                                                                                  |
| `.railwayignore`                                              | all           | Upload exclusions.                                                                                                                                                                                                                                                              |

None of these files holds a secret. Secrets are Railway service variables.

## How Railway uses them

Each service picks its Dockerfile and its start script from service variables. Railway passes service variables to the build as build args, and the Dockerfiles declare the ones they read.

| Service           | `RAILWAY_DOCKERFILE_PATH`                            | Start-script variable                                 |
| ----------------- | ---------------------------------------------------- | ----------------------------------------------------- |
| realm             | `packages/realm-server/realm-server.Dockerfile`      | `realm_server_script=scripts/start-railway.sh`        |
| worker            | `packages/realm-server/worker.Dockerfile`            | `worker_script=scripts/start-worker-railway.sh`       |
| prerender         | `packages/realm-server/prerender.Dockerfile`         | `prerender_script=scripts/start-prerender-railway.sh` |
| prerender-manager | `packages/realm-server/prerender-manager.Dockerfile` | `prerender_manager_script` (staging's script)         |
| host              | `packages/host/railway-host.Dockerfile`              | none: Caddy serves the build                          |

The realm-server Dockerfiles end with `CMD exec /realm-server/packages/realm-server/$<script variable>`, so the start scripts must stay executable.

The host's configuration is baked in at build time from these build args: `REALM_SERVER_DOMAIN`, `RESOLVED_BASE_REALM_URL`, `RESOLVED_CATALOG_REALM_URL`, `RESOLVED_SKILLS_REALM_URL`, `RESOLVED_OPENROUTER_REALM_URL`, `RESOLVED_PRETUI_REALM_URL`, `MATRIX_URL`, `MATRIX_SERVER_NAME`, `PUBLISHED_REALM_BOXEL_SPACE_DOMAIN`, `PUBLISHED_REALM_BOXEL_SITE_DOMAIN`, `PUBLISHED_REALM_BOXEL_SPACE_BASE_URL`, `ICONS_URL` and `SECURE_ORIGIN_URL`. `REALM_SERVER_DOMAIN` is a full URL despite its name (for lattice, `https://app.lattice.stack.cards/`, the realm server; the host's `SECURE_ORIGIN_URL` is `https://secure.lattice.stack.cards/`). The Dockerfile also requires `BOXEL_SINGLE_REALM_SERVER`: it has no default, the build prints its value, and the build fails when the service variable is missing or is neither `true` nor `false`. **Lattice builds with `BOXEL_SINGLE_REALM_SERVER=false`**, because it runs its own Synapse and shares no account data with another stack.

Each realm-server process reads the host's `index.html` once at startup, so a host-only rebuild needs a realm restart afterward (host, then realm, then prerender).

## Lattice values in the start scripts

The start scripts serve the stack at the lattice hostnames, mapped the way production is: people open the realm server at `app.lattice.stack.cards` (as `app.boxel.ai`), it serves the app from the static host build at `host.lattice.stack.cards`, and credentials are typed on the secure origin `secure.lattice.stack.cards` (as `secure.boxel.ai`). Matrix stays on the stack's own Railway Synapse: its server name is part of every user ID, so it can't change, and the realm server and realms keep their Matrix usernames. Where a value can come from a service variable, the script reads it and falls back to the value below, so a stale service variable wins over the fallback: set or clear these on the service, don't leave old values behind.

| Setting                                                                                                                                            | Read from                     | Lattice value                                                           | Value it replaced                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Realm server, the origin people open (`--serverURL`, every `--toUrl`, the default realm URLs, `OPENROUTER_REALM_URL`, a `--secureOriginAppOrigin`) | `LATTICE_REALM_SERVER_ORIGIN` | `https://app.lattice.stack.cards`                                       | `https://realm-production-fd8f.up.railway.app` (no extra origin)                              |
| Static host build (`--distURL`, a `--secureOriginAppOrigin`)                                                                                       | `LATTICE_HOST_ORIGIN`         | `https://host.lattice.stack.cards`                                      | `https://host-production-55ee.up.railway.app` (no extra origin)                               |
| Secure origin (`--secureOriginURL`)                                                                                                                | `SECURE_ORIGIN_URL`           | `https://secure.lattice.stack.cards/`                                   | `https://edge-secure-production.up.railway.app/`                                              |
| `PUBLISHED_REALM_BOXEL_SPACE_DOMAIN`, `_SITE_DOMAIN`, `_SPACE_BASE_URL`                                                                            | `LATTICE_SITES_DOMAIN`        | `sites.lattice.stack.cards`, same, `https://sites.lattice.stack.cards/` | `edge-sites-production.up.railway.app`, same, `https://edge-sites-production.up.railway.app/` |
| `BOXEL_HOST_URL` (realm and prerender; only the prerenderer reads it)                                                                              | `BOXEL_HOST_URL`              | `https://app.lattice.stack.cards`                                       | `https://realm-production-fd8f.up.railway.app`                                                |

Unchanged: `MATRIX_URL` and `--matrixURL` (read from `MATRIX_URL`, falling back to `https://matrix-production-708d.up.railway.app`), `MATRIX_SERVER_NAME` (falling back to `matrix-production-708d.up.railway.app`), `REALM_SERVER_MATRIX_USERNAME=realm_server`, the realms' `--username` values (`base_realm`, `catalog_realm`, `submission_realm`, `skills_realm`, `pretui_realm`, `boxel_homepage_realm`, `openrouter_realm`), and `railway-prestart.mjs` as in the "Railway deploy files" commit.

To roll back, set `LATTICE_REALM_SERVER_ORIGIN`, `LATTICE_HOST_ORIGIN`, `SECURE_ORIGIN_URL`, `LATTICE_SITES_DOMAIN` and `BOXEL_HOST_URL` to the old values, or redeploy from the "Railway deploy files" commit.

## The single-realm-server mode (off on lattice)

An earlier plan moved the lattice stack onto staging's Synapse, so that staging users could sign in with their staging accounts. That variant was dropped. The host code it needed stays on this branch behind `BOXEL_SINGLE_REALM_SERVER`, which is off on lattice: the "Host: an isolated-realm-server mode…" and "Host single-realm-server mode: keep catalogs, favorites, dashboard and system card local" commits. The "Railway: point the lattice stack at staging Matrix…" commit holds the staging-Matrix start scripts (`lattice_*` service users, the prefix guard), if it's ever revived.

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

The realm and worker build copies carry one source change that this branch does not commit. On a deployed server, `unwrapDataKeys` in `packages/realm-server/lib/secrets-at-rest/index.ts` refuses the local secrets provider, because a deployed server is expected to unwrap its data key with KMS (`SECRETS_KMS_KEY_ARN` and `SECRETS_WRAPPED_DATA_KEY`). Railway has no KMS, so the copy relaxes the guard to refuse the local provider only when no key is provisioned:

```ts
if (deployed && provider.name === 'local' && env.SECRETS_LOCAL_DATA_KEY === undefined) {
```

With that change the realm server and worker start with the data key in the `SECRETS_LOCAL_DATA_KEY` service variable. Without it they refuse to start. The key itself is a secret that only lives in Railway.
