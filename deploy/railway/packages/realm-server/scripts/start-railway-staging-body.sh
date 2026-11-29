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
pnpm setup:base-in-deployment
pnpm setup:catalog-in-deployment
pnpm setup:skills-in-deployment
pnpm setup:pretui-in-deployment
pnpm setup:boxel-homepage-in-deployment
pnpm setup:openrouter-in-deployment

# Lattice stack settings. Each reads its service variable when set and falls
# back to the lattice value; deploy/railway/README.md lists the values these
# replaced, for rollback. Matrix stays on the stack's own Railway Synapse,
# whose server name is part of every user ID, so it can't change; the
# realms' Matrix usernames are literals below, matching railway-prestart.mjs.
MATRIX_URL="${MATRIX_URL:-https://matrix-production-708d.up.railway.app}"
MATRIX_SERVER_NAME="${MATRIX_SERVER_NAME:-matrix-production-708d.up.railway.app}"
# The realm server people open (as app.boxel.ai is in production), the
# static host build it serves the app from, and the secure origin (as
# secure.boxel.ai).
LATTICE_REALM_SERVER_ORIGIN="${LATTICE_REALM_SERVER_ORIGIN:-https://app.lattice.stack.cards}"
LATTICE_HOST_ORIGIN="${LATTICE_HOST_ORIGIN:-https://host.lattice.stack.cards}"
SECURE_ORIGIN_URL="${SECURE_ORIGIN_URL:-https://secure.lattice.stack.cards/}"
LATTICE_SITES_DOMAIN="${LATTICE_SITES_DOMAIN:-sites.lattice.stack.cards}"
# Only the prerenderer reads BOXEL_HOST_URL; set here to match it.
BOXEL_HOST_URL="${BOXEL_HOST_URL:-$LATTICE_REALM_SERVER_ORIGIN}"
# The secure origin's pages are served from their build, which the realm
# server reads once, at startup, and refuses to start without. The image
# holds a build of its own sources, so this normally only checks it, in well
# under a second. It builds them here when the image's build is missing or
# was made from different sources, so the start doesn't depend on how the
# image was made, at the cost of a build inside the health check's grace
# period.
pnpm build:secure-origin:if-stale || exit 1

SUBMISSION_REALM_PATH='/persistent/submissions'
SUBMISSION_REALM_URL="${RESOLVED_SUBMISSION_REALM_URL:-$LATTICE_REALM_SERVER_ORIGIN/submissions/}"
sh "$SCRIPTS_DIR/setup-submission-realm.sh" "$SUBMISSION_REALM_PATH"

DEFAULT_CATALOG_REALM_URL="$LATTICE_REALM_SERVER_ORIGIN/catalog/"
CATALOG_REALM_URL="${RESOLVED_CATALOG_REALM_URL:-$DEFAULT_CATALOG_REALM_URL}"
DEFAULT_SOFTWARE_FACTORY_REALM_URL="$LATTICE_REALM_SERVER_ORIGIN/software-factory/"
SOFTWARE_FACTORY_REALM_URL="${RESOLVED_SOFTWARE_FACTORY_REALM_URL:-$DEFAULT_SOFTWARE_FACTORY_REALM_URL}"
DEFAULT_BOXEL_HOMEPAGE_REALM_URL="$LATTICE_REALM_SERVER_ORIGIN/boxel-homepage/"
BOXEL_HOMEPAGE_REALM_URL="${RESOLVED_BOXEL_HOMEPAGE_REALM_URL:-$DEFAULT_BOXEL_HOMEPAGE_REALM_URL}"

# The app origins that may frame the secure origin's credential fields,
# besides --serverURL's: the host PR previews, and a host app served from the
# developer's own machine, over https or http and on any port. No remote page
# can have a loopback origin, so those admit only pages the user started
# themselves. Any other origin that frames the fields, such as a Railway
# deployment or a custom domain, is added here by name.
echo "[start-railway] pid=$$ ppid=$PPID about to exec node at $(date -Iseconds)" >&2

NODE_NO_WARNINGS=1 \
  HEALTH_CHECK_USER_AGENTS='ELB-HealthChecker' \
  LOW_CREDIT_THRESHOLD=2000 \
  MATRIX_URL="$MATRIX_URL" \
  MATRIX_SERVER_NAME="$MATRIX_SERVER_NAME" \
  BOXEL_HOST_URL="$BOXEL_HOST_URL" \
  REALM_SERVER_MATRIX_USERNAME=realm_server \
  PUBLISHED_REALM_BOXEL_SPACE_DOMAIN="$LATTICE_SITES_DOMAIN" PUBLISHED_REALM_BOXEL_SPACE_BASE_URL="https://$LATTICE_SITES_DOMAIN/" \
  PUBLISHED_REALM_BOXEL_SITE_DOMAIN="$LATTICE_SITES_DOMAIN" \
  exec node main.ts \
  --port=3000 \
  --livenessPort=3010 \
  --matrixURL="$MATRIX_URL" \
  --realmsRootPath='/persistent/realms' \
  --serverURL="$LATTICE_REALM_SERVER_ORIGIN" \
  --prerendererUrl='http://prerender-manager.railway.internal:4222' \
  --secureOriginURL="$SECURE_ORIGIN_URL" \
  --secureOriginAppOrigin='https://*.boxel-host-preview.stack.cards' \
  --secureOriginAppOrigin='https://localhost:*' \
  --secureOriginAppOrigin='https://127.0.0.1:*' \
  --secureOriginAppOrigin='http://localhost:*' \
  --secureOriginAppOrigin='http://127.0.0.1:*' \
  --secureOriginAppOrigin="$LATTICE_REALM_SERVER_ORIGIN" \
  --secureOriginAppOrigin="$LATTICE_HOST_ORIGIN" \
  \
  --path='/persistent/base' \
  --username='base_realm' \
  --distURL="$LATTICE_HOST_ORIGIN" \
  --fromUrl='https://cardstack.com/base/' \
  --toUrl="$LATTICE_REALM_SERVER_ORIGIN/base/" \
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
  --toUrl="$LATTICE_REALM_SERVER_ORIGIN/skills/" \
  \
  --path='/persistent/pretui' \
  --username='pretui_realm' \
  --fromUrl='@cardstack/pretui/' \
  --toUrl="$LATTICE_REALM_SERVER_ORIGIN/pretui/" \
  \
  --path='/persistent/boxel-homepage' \
  --username='boxel_homepage_realm' \
  --fromUrl="${BOXEL_HOMEPAGE_REALM_URL}" \
  --toUrl="${BOXEL_HOMEPAGE_REALM_URL}" \
  \
  --path='/persistent/openrouter' \
  --username='openrouter_realm' \
  --fromUrl='@cardstack/openrouter/' \
  --toUrl="$LATTICE_REALM_SERVER_ORIGIN/openrouter/"
