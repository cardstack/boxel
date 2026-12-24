#! /bin/sh
SCRIPTS_DIR="$(cd "$(dirname "$0")" && pwd)"
# Run from the realm-server package directory so `pnpm setup:*` resolves the
# package's npm scripts (the relative `../base/` paths inside those scripts
# depend on this CWD). Previously
# the CMD wrapped pnpm --filter, which set CWD for us; now PID 1 execs into
# this script directly so we set it ourselves. The PATH prepend gives us the package's
# local node_modules/.bin that `pnpm --filter` used to put on PATH automatically.
cd "$SCRIPTS_DIR/.."
PATH="./node_modules/.bin:$PATH"
export PATH
# Some setup steps write realm content straight onto the realms' disks,
# outside the realm server, so each realm they rsync gets a scan event that
# attributes what changed to this deploy in its history. The scan follows its
# own realm's step directly, so a sweep of the realm that saw the copied files
# finds the scan before it commits. Each names the realm by the --path and
# --username it is mounted with below. A realm added to or dropped from the
# rsync, or whose --username changes, changes here too:
# tests/deploy-scan-realms-test.ts fails until it does. Each scan may take up
# to 30 s. Once one finds the database unreadable (exit 3), the rest are
# skipped, so a database that doesn't answer holds up the realm server once;
# one that answers slowly can still take up to that long for each scan.
SKIP_DEPLOY_SCANS=
scan_deployed_realm() {
  if [ -n "$SKIP_DEPLOY_SCANS" ]; then
    echo "[start-staging] skipping the scan of $1, since an earlier scan found the database unreadable" >&2
  else
    sh "$SCRIPTS_DIR/scan-deployed-realms.sh" stack.cards "$1"
    if [ $? -eq 3 ]; then
      SKIP_DEPLOY_SCANS=1
    fi
  fi
}
pnpm setup:base-in-deployment
scan_deployed_realm '/persistent/base:base_realm'
pnpm setup:experiments-in-deployment
scan_deployed_realm '/persistent/experiments:experiments_realm'
pnpm setup:catalog-in-deployment
pnpm setup:skills-in-deployment
pnpm setup:pretui-in-deployment
scan_deployed_realm '/persistent/pretui:pretui_realm'
pnpm setup:software-factory-in-deployment
scan_deployed_realm '/persistent/software-factory:software_factory_realm'
pnpm setup:boxel-homepage-in-deployment
pnpm setup:openrouter-in-deployment
scan_deployed_realm '/persistent/openrouter:openrouter_realm'
pnpm setup:choreo-gallery-in-deployment
scan_deployed_realm '/persistent/choreo-gallery:choreo_gallery_realm'
# The secure origin's pages are served from their build, which the realm
# server reads once, at startup, and refuses to start without. The image
# holds a build of its own sources, so this normally only checks it, in well
# under a second. It builds them here when the image's build is missing or
# was made from different sources, so the start doesn't depend on how the
# image was made, at the cost of a build inside the health check's grace
# period.
pnpm build:secure-origin:if-stale || exit 1

SUBMISSION_REALM_PATH='/persistent/submissions'
SUBMISSION_REALM_URL="${RESOLVED_SUBMISSION_REALM_URL:-https://realms-staging.stack.cards/submissions/}"
sh "$SCRIPTS_DIR/setup-submission-realm.sh" "$SUBMISSION_REALM_PATH"

DEFAULT_CATALOG_REALM_URL='https://realms-staging.stack.cards/catalog/'
CATALOG_REALM_URL="${RESOLVED_CATALOG_REALM_URL:-$DEFAULT_CATALOG_REALM_URL}"
DEFAULT_SOFTWARE_FACTORY_REALM_URL='https://realms-staging.stack.cards/software-factory/'
SOFTWARE_FACTORY_REALM_URL="${RESOLVED_SOFTWARE_FACTORY_REALM_URL:-$DEFAULT_SOFTWARE_FACTORY_REALM_URL}"
DEFAULT_BOXEL_HOMEPAGE_REALM_URL='https://realms-staging.stack.cards/boxel-homepage/'
BOXEL_HOMEPAGE_REALM_URL="${RESOLVED_BOXEL_HOMEPAGE_REALM_URL:-$DEFAULT_BOXEL_HOMEPAGE_REALM_URL}"

# The app origins that may frame the secure origin's credential fields,
# besides --serverURL's: the host PR previews, and a host app served from the
# developer's own machine, over https or http and on any port. No remote page
# can have a loopback origin, so those admit only pages the user started
# themselves. Any other origin that frames the fields, such as a Railway
# deployment or a custom domain, is added here by name.
echo "[start-staging] pid=$$ ppid=$PPID about to exec node at $(date -Iseconds)" >&2

NODE_NO_WARNINGS=1 \
  UV_THREADPOOL_SIZE="${UV_THREADPOOL_SIZE:-16}" \
  HEALTH_CHECK_USER_AGENTS='ELB-HealthChecker' \
  LOW_CREDIT_THRESHOLD=2000 \
  MATRIX_URL=https://matrix-staging.stack.cards \
  MATRIX_SERVER_NAME=stack.cards \
  BOXEL_HOST_URL=https://realms-staging.stack.cards \
  REALM_SERVER_MATRIX_USERNAME=realm_server \
  PUBLISHED_REALM_BOXEL_SPACE_DOMAIN='staging.boxel.dev' \
  PUBLISHED_REALM_BOXEL_SITE_DOMAIN='staging.boxel.build' \
  exec node main.ts \
  --port=3000 \
  --livenessPort=3010 \
  --matrixURL='https://matrix-staging.stack.cards' \
  --realmsRootPath='/persistent/realms' \
  --serverURL='https://realms-staging.stack.cards' \
  --prerendererUrl='http://boxel-prerender-manager.boxel-staging-internal:4222' \
  --secureOriginURL='https://secure.stack.cards/' \
  --secureOriginAppOrigin='https://*.boxel-host-preview.stack.cards' \
  --secureOriginAppOrigin='https://localhost:*' \
  --secureOriginAppOrigin='https://127.0.0.1:*' \
  --secureOriginAppOrigin='http://localhost:*' \
  --secureOriginAppOrigin='http://127.0.0.1:*' \
  \
  --path='/persistent/base' \
  --username='base_realm' \
  --distURL='https://boxel-host-staging.stack.cards' \
  --fromUrl='https://cardstack.com/base/' \
  --toUrl='https://realms-staging.stack.cards/base/' \
  \
  --path='/persistent/catalog' \
  --username='catalog_realm' \
  --fromUrl='@cardstack/catalog/' \
  --toUrl="${CATALOG_REALM_URL}" \
  \
  --path="${SUBMISSION_REALM_PATH}" \
  --username='submission_realm' \
  --fromUrl="${SUBMISSION_REALM_URL}" \
  --toUrl="${SUBMISSION_REALM_URL}" \
  \
  --path='/persistent/skills' \
  --username='skills_realm' \
  --fromUrl='@cardstack/skills/' \
  --toUrl='https://realms-staging.stack.cards/skills/' \
  \
  --path='/persistent/pretui' \
  --username='pretui_realm' \
  --fromUrl='@cardstack/pretui/' \
  --toUrl='https://realms-staging.stack.cards/pretui/' \
  \
  --path='/persistent/boxel-homepage' \
  --username='boxel_homepage_realm' \
  --fromUrl="${BOXEL_HOMEPAGE_REALM_URL}" \
  --toUrl="${BOXEL_HOMEPAGE_REALM_URL}" \
  \
  --path='/persistent/experiments' \
  --username='experiments_realm' \
  --fromUrl='https://realms-staging.stack.cards/experiments/' \
  --toUrl='https://realms-staging.stack.cards/experiments/' \
  \
  --path='/persistent/openrouter' \
  --username='openrouter_realm' \
  --fromUrl='@cardstack/openrouter/' \
  --toUrl='https://realms-staging.stack.cards/openrouter/' \
  \
  --path='/persistent/choreo-gallery' \
  --username='choreo_gallery_realm' \
  --fromUrl='https://realms-staging.stack.cards/choreo-gallery/' \
  --toUrl='https://realms-staging.stack.cards/choreo-gallery/' \
  --publishable='https://realms-staging.stack.cards/choreo-gallery/' \
  \
  --path='/persistent/software-factory' \
  --username='software_factory_realm' \
  --fromUrl="${SOFTWARE_FACTORY_REALM_URL}" \
  --toUrl="${SOFTWARE_FACTORY_REALM_URL}"
