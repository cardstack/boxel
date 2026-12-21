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
pnpm setup:base-in-deployment || exit 1
pnpm setup:catalog-in-deployment || exit 1
pnpm setup:skills-in-deployment || exit 1
pnpm setup:pretui-in-deployment || exit 1
pnpm setup:openrouter-in-deployment || exit 1

# Derived stack settings. Every origin, Matrix username and database name
# comes from a service variable with no default, so nothing can fall back to
# the Query V2 stack's values; railway-prestart.mjs has already checked them
# (and refused the Query V2 stack's names) before this script runs.
: "${MATRIX_URL:?set MATRIX_URL (the shared Synapse)}"
: "${MATRIX_SERVER_NAME:?set MATRIX_SERVER_NAME (the shared Synapse)}"
# The realm server people open, the static host build it serves the app
# from, and the stack's own secure origin (a proxy to this realm server).
# The LATTICE_* names are what these variables were called before the
# rename; a deploy whose service variables still carry them keeps working.
: "${DERIVED_REALM_SERVER_ORIGIN:=${LATTICE_REALM_SERVER_ORIGIN:-}}"
: "${DERIVED_HOST_ORIGIN:=${LATTICE_HOST_ORIGIN:-}}"
: "${DERIVED_SITES_DOMAIN:=${LATTICE_SITES_DOMAIN:-}}"
export DERIVED_REALM_SERVER_ORIGIN DERIVED_HOST_ORIGIN DERIVED_SITES_DOMAIN
: "${DERIVED_REALM_SERVER_ORIGIN:?set DERIVED_REALM_SERVER_ORIGIN}"
: "${DERIVED_HOST_ORIGIN:?set DERIVED_HOST_ORIGIN}"
: "${SECURE_ORIGIN_URL:?set SECURE_ORIGIN_URL}"
: "${DERIVED_SITES_DOMAIN:?set DERIVED_SITES_DOMAIN}"
# Only the prerenderer reads BOXEL_HOST_URL; set here to match it.
: "${BOXEL_HOST_URL:?set BOXEL_HOST_URL}"
: "${PRERENDER_MANAGER_URL:?set PRERENDER_MANAGER_URL}"
# Matrix usernames, distinct from the Query V2 stack's on the shared Synapse:
# the bot ends in _realm-server, and each realm is <stem><suffix>_realm.
: "${REALM_SERVER_MATRIX_USERNAME:?set REALM_SERVER_MATRIX_USERNAME}"
: "${REALM_MATRIX_USERNAME_SUFFIX:?set REALM_MATRIX_USERNAME_SUFFIX}"
S="$REALM_MATRIX_USERNAME_SUFFIX"
# The secure origin's pages are served from their build, which the realm
# server reads once, at startup, and refuses to start without. The image
# holds a build of its own sources, so this normally only checks it.
pnpm build:secure-origin:if-stale || exit 1

CATALOG_REALM_URL="$DERIVED_REALM_SERVER_ORIGIN/catalog/"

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
  REALM_SERVER_MATRIX_USERNAME="$REALM_SERVER_MATRIX_USERNAME" \
  PUBLISHED_REALM_BOXEL_SPACE_DOMAIN="$DERIVED_SITES_DOMAIN" PUBLISHED_REALM_BOXEL_SPACE_BASE_URL="https://$DERIVED_SITES_DOMAIN/" \
  PUBLISHED_REALM_BOXEL_SITE_DOMAIN="$DERIVED_SITES_DOMAIN" \
  exec node main.ts \
  --port=3000 \
  --livenessPort=3010 \
  --matrixURL="$MATRIX_URL" \
  --realmsRootPath='/persistent/realms' \
  --serverURL="$DERIVED_REALM_SERVER_ORIGIN" \
  --prerendererUrl="$PRERENDER_MANAGER_URL" \
  --secureOriginURL="$SECURE_ORIGIN_URL" \
  --secureOriginAppOrigin='https://*.boxel-host-preview.stack.cards' \
  --secureOriginAppOrigin='https://localhost:*' \
  --secureOriginAppOrigin='https://127.0.0.1:*' \
  --secureOriginAppOrigin='http://localhost:*' \
  --secureOriginAppOrigin='http://127.0.0.1:*' \
  --secureOriginAppOrigin="$DERIVED_REALM_SERVER_ORIGIN" \
  --secureOriginAppOrigin="$DERIVED_HOST_ORIGIN" \
  \
  --path='/persistent/base' \
  --username="base${S}_realm" \
  --distURL="$DERIVED_HOST_ORIGIN" \
  --fromUrl='https://cardstack.com/base/' \
  --toUrl="$DERIVED_REALM_SERVER_ORIGIN/base/" \
  \
  --path='/persistent/catalog' \
  --username="catalog${S}_realm" \
  --fromUrl='@cardstack/catalog/' \
  --toUrl="${CATALOG_REALM_URL}" \
  \
  --path='/persistent/skills' \
  --username="skills${S}_realm" \
  --fromUrl='@cardstack/skills/' \
  --toUrl="$DERIVED_REALM_SERVER_ORIGIN/skills/" \
  \
  --path='/persistent/pretui' \
  --username="pretui${S}_realm" \
  --fromUrl='@cardstack/pretui/' \
  --toUrl="$DERIVED_REALM_SERVER_ORIGIN/pretui/" \
  \
  --path='/persistent/openrouter' \
  --username="openrouter${S}_realm" \
  --fromUrl='@cardstack/openrouter/' \
  --toUrl="$DERIVED_REALM_SERVER_ORIGIN/openrouter/"
