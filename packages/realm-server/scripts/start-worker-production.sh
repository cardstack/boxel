#! /bin/sh

# Run from the realm-server package directory so node resolves the package's
# node_modules. Previously the CMD wrapped pnpm --filter, which set CWD for us;
# now PID 1 execs into this script directly so we set it ourselves. The PATH
# prepend gives us the package's local node_modules/.bin that `pnpm --filter` used to put
# on PATH automatically.
cd "$(cd "$(dirname "$0")" && pwd)/.."
PATH="./node_modules/.bin:$PATH"
export PATH

DEFAULT_CATALOG_REALM_URL='https://app.boxel.ai/catalog/'
CATALOG_REALM_URL="${RESOLVED_CATALOG_REALM_URL:-$DEFAULT_CATALOG_REALM_URL}"
DEFAULT_SOFTWARE_FACTORY_REALM_URL='https://app.boxel.ai/software-factory/'
SOFTWARE_FACTORY_REALM_URL="${RESOLVED_SOFTWARE_FACTORY_REALM_URL:-$DEFAULT_SOFTWARE_FACTORY_REALM_URL}"

echo "[start-worker-production] pid=$$ ppid=$PPID about to exec node at $(date -Iseconds)" >&2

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
  UV_THREADPOOL_SIZE="${UV_THREADPOOL_SIZE:-16}" \
  NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=4096}" \
  REALM_SERVER_MATRIX_USERNAME=realm_server \
  MATRIX_SERVER_NAME=boxel.ai \
  LOW_CREDIT_THRESHOLD=2000 \
  ICONS_URL='https://boxel-icons.boxel.ai' \
  OPENROUTER_REALM_URL='https://app.boxel.ai/openrouter/' \
  exec node worker-manager.ts \
  --allPriorityCount="${WORKER_ALL_PRIORITY_COUNT:-1}" \
  --highPriorityCount="${WORKER_HIGH_PRIORITY_COUNT:-0}" \
  --automationCount="${WORKER_AUTOMATION_PRIORITY_COUNT:-0}" \
  --shadowIndexCount="${WORKER_SHADOW_INDEX_COUNT:-0}" \
  --realmsRootPath='/persistent/realms' \
  ${TASK_MEMORY_MB:+--taskMemoryMb="$TASK_MEMORY_MB"} \
  --prerendererUrl='http://boxel-prerender-manager.boxel-production-internal:4222' \
  --matrixURL='https://matrix.boxel.ai' \
  \
  --fromUrl='https://cardstack.com/base/' \
  --toUrl='https://app.boxel.ai/base/' \
  \
  --fromUrl='https://app.boxel.ai/experiments/' \
  --toUrl='https://app.boxel.ai/experiments/' \
  \
  --fromUrl='@cardstack/catalog/' \
  --toUrl="${CATALOG_REALM_URL}" \
  \
  --fromUrl='@cardstack/skills/' \
  --toUrl='https://app.boxel.ai/skills/' \
  \
  --fromUrl='@cardstack/pretui/' \
  --toUrl='https://app.boxel.ai/pretui/' \
  \
  --fromUrl='@cardstack/openrouter/' \
  --toUrl='https://app.boxel.ai/openrouter/' \
  \
  --fromUrl='https://app.boxel.ai/choreo-gallery/' \
  --toUrl='https://app.boxel.ai/choreo-gallery/' \
  \
  --fromUrl="${SOFTWARE_FACTORY_REALM_URL}" \
  --toUrl="${SOFTWARE_FACTORY_REALM_URL}"
  
