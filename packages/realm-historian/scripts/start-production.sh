#! /bin/sh

# The realm-historian service's command in production (Dockerfile). It records
# the enabled realms of the realm server's EFS file system, which ECS mounts
# at /persistent, as the realm server does: source realms under
# /persistent/realms, and bootstrap realms at the absolute paths their
# registry rows name. Their histories go to /persistent/realm-history.
#
# Run from the package directory so node resolves the package's
# node_modules. The database comes from the PG* variables the task
# definition sets, as for the worker. ECS's container health check reads
# /health on --port. The node process is PID 1, so ECS's SIGTERM reaches it
# directly: it finishes the step in progress, releases its lease and exits.
cd "$(cd "$(dirname "$0")" && pwd)/.."

echo "[start-realm-historian-production] pid=$$ ppid=$PPID about to exec node at $(date -Iseconds)" >&2

NODE_NO_WARNINGS=1 \
  exec node main.ts \
  --historyRoot='/persistent/realm-history' \
  --realmsRoot='/persistent/realms' \
  --port=4214
