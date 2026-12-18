#! /bin/sh

# Run from the realm-server package directory so node resolves the package's
# node_modules. Previously the CMD wrapped pnpm --filter, which set CWD for us;
# now PID 1 execs into this script directly so we set it ourselves. The PATH
# prepend gives us the package's local node_modules/.bin that `pnpm --filter` used to put
# on PATH automatically.
cd "$(cd "$(dirname "$0")" && pwd)/.."
PATH="./node_modules/.bin:$PATH"
export PATH

# Derived stack settings: service variables with no default, checked (and
# the Query V2 stack's names refused) by railway-prestart.mjs before this runs.
: "${MATRIX_URL:?set MATRIX_URL (the shared Synapse)}"
: "${MATRIX_SERVER_NAME:?set MATRIX_SERVER_NAME (the shared Synapse)}"
# LATTICE_REALM_SERVER_ORIGIN is the name before the rename; still read.
: "${DERIVED_REALM_SERVER_ORIGIN:=${LATTICE_REALM_SERVER_ORIGIN:-}}"
export DERIVED_REALM_SERVER_ORIGIN
: "${DERIVED_REALM_SERVER_ORIGIN:?set DERIVED_REALM_SERVER_ORIGIN}"
: "${PRERENDER_MANAGER_URL:?set PRERENDER_MANAGER_URL}"
: "${REALM_SERVER_MATRIX_USERNAME:?set REALM_SERVER_MATRIX_USERNAME}"
CATALOG_REALM_URL="$DERIVED_REALM_SERVER_ORIGIN/catalog/"

echo "[start-worker-railway] pid=$$ ppid=$PPID about to exec node at $(date -Iseconds)" >&2

# ECS sets the memory limit on the task, where the container's own cgroup
# can't see it, so read it from the task metadata endpoint. The worker manager
# sizes each worker's heap from it.
TASK_MEMORY_MB=$(node -e '
  const uri = process.env.ECS_CONTAINER_METADATA_URI_V4;
  if (uri) {
    fetch(uri + "/task", { signal: AbortSignal.timeout(2000) })
      .then((r) => r.json())
      .then((t) => console.log(t.Limits?.Memory ?? ""))
      .catch(() => {});
  }
' 2>/dev/null)

NODE_NO_WARNINGS=1 \
  NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=4096}" \
  REALM_SERVER_MATRIX_USERNAME="$REALM_SERVER_MATRIX_USERNAME" \
  MATRIX_SERVER_NAME="$MATRIX_SERVER_NAME" \
  LOW_CREDIT_THRESHOLD=2000 \
  OPENROUTER_REALM_URL="$DERIVED_REALM_SERVER_ORIGIN/openrouter/" \
  exec node worker-manager.ts \
  --allPriorityCount="${WORKER_ALL_PRIORITY_COUNT:-1}" \
  --highPriorityCount="${WORKER_HIGH_PRIORITY_COUNT:-0}" \
  ${TASK_MEMORY_MB:+--taskMemoryMb="$TASK_MEMORY_MB"} \
  --prerendererUrl="$PRERENDER_MANAGER_URL" \
  --matrixURL="$MATRIX_URL" \
  \
  --fromUrl='https://cardstack.com/base/' \
  --toUrl="$DERIVED_REALM_SERVER_ORIGIN/base/" \
  \
  --fromUrl='@cardstack/catalog/' \
  --toUrl="${CATALOG_REALM_URL}" \
  \
  --fromUrl='@cardstack/skills/' \
  --toUrl="$DERIVED_REALM_SERVER_ORIGIN/skills/" \
  \
  --fromUrl='@cardstack/pretui/' \
  --toUrl="$DERIVED_REALM_SERVER_ORIGIN/pretui/" \
  \
  --fromUrl='@cardstack/openrouter/' \
  --toUrl="$DERIVED_REALM_SERVER_ORIGIN/openrouter/"
