#! /bin/sh

# Start the prerender server in staging
# Expects REALM_SECRET_SEED to be set in the environment

# Run from the realm-server package directory so node resolves the package's
# node_modules. Previously the CMD wrapped pnpm --filter, which set CWD for us;
# now PID 1 execs into this script directly so we set it ourselves. The PATH
# prepend gives us the package's local node_modules/.bin that `pnpm --filter` used to put
# on PATH automatically.
cd "$(cd "$(dirname "$0")" && pwd)/.."
PATH="./node_modules/.bin:$PATH"
export PATH

echo "[start-prerender-staging] pid=$$ ppid=$PPID about to exec node at $(date -Iseconds)" >&2

# ECS sets the memory limit on the task, where the container's own cgroup
# can't see it, and the Fargate machine reports more memory than the task is
# given, so read it from the task metadata endpoint. The renderer memory guard
# measures against it. A few spaced attempts ride out an agent that isn't
# answering yet as the task starts; without an answer the server falls back to
# the cgroup or machine figure and its startup line says so.
TASK_MEMORY_MB=$(node -e '
  const uri = process.env.ECS_CONTAINER_METADATA_URI_V4;
  (async () => {
    if (!uri) return;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        let r = await fetch(uri + "/task", { signal: AbortSignal.timeout(2000) });
        if (r.ok) {
          let memory = (await r.json()).Limits?.Memory;
          if (typeof memory === "number" && memory > 0) console.log(memory);
          return;
        }
      } catch {}
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  })();
' 2>/dev/null)
echo "[start-prerender-staging] task memory from ECS metadata: ${TASK_MEMORY_MB:-unknown} MiB" >&2

NODE_ENV=production \
  NODE_NO_WARNINGS=1 \
  BOXEL_HOST_URL=https://realms-staging.stack.cards \
  exec node prerender/prerender-server.ts \
  --port=${PRERENDER_PORT:-4221} \
  ${TASK_MEMORY_MB:+--taskMemoryMb="$TASK_MEMORY_MB"}
