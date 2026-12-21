#!/bin/sh
# Starts the Traefik reverse proxy if not already running.
# Also cleans up stale per-environment Synapse containers.
# Idempotent — safe to call multiple times.

set -e

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# If a Traefik container exists but its dynamic-config bind mount points
# at a worktree that no longer exists on disk, remove it so the compose-up
# branch below recreates it from the current worktree. When the originating
# worktree is still around (i.e. another env is running there), leave the
# container alone — dev-service-registry.ts and traefik-helpers.js both
# discover the mount via `docker inspect` and write into whichever dir is
# currently mounted, so this worktree's services register alongside the
# other's instead of clobbering them.
if docker ps -a --format '{{.Names}}' | grep -q '^boxel-traefik$'; then
  MOUNTED="$(docker inspect boxel-traefik --format '{{range .Mounts}}{{if eq .Destination "/etc/traefik/dynamic"}}{{.Source}}{{end}}{{end}}' 2>/dev/null || true)"
  EXPECTED="$REPO_ROOT/traefik/dynamic"
  if [ -n "$MOUNTED" ] && [ "$MOUNTED" != "$EXPECTED" ]; then
    if [ -d "$MOUNTED" ]; then
      echo "Traefik is mounted from another worktree ($MOUNTED); reusing it so services already registered there keep routing. This worktree's per-service configs will be written into that shared dir."
    else
      echo "Traefik dynamic-config mount is stale ($MOUNTED no longer exists); recreating from $EXPECTED"
      docker rm -f boxel-traefik >/dev/null
    fi
  fi
fi

# --- Start Traefik ---
if docker ps --format '{{.Names}}' | grep -q '^boxel-traefik$'; then
  echo "Traefik is already running."
elif docker ps -a --format '{{.Names}}' | grep -q '^boxel-traefik$'; then
  echo "Restarting stopped Traefik container..."
  docker start boxel-traefik
  echo "Traefik started. Dashboard at http://localhost:4230"
else
  echo "Starting Traefik..."
  set -- -f "$REPO_ROOT/docker-compose.traefik.yml"
  # GitHub-hosted runners can already hold one address of port 443, which
  # blocks a wildcard bind of it; see docker-compose.traefik.github-actions.yml.
  # Docker resolves `host-gateway` to the default bridge's IPv4 gateway unless
  # the daemon sets `host-gateway-ip`; with that set, Synapse would dial an
  # address Traefik doesn't listen on and its invite check would be refused.
  if [ "$GITHUB_ACTIONS" = "true" ]; then
    BOXEL_TRAEFIK_HOST_GATEWAY_IP="$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')" || {
      echo "Could not read the default bridge network's gateway, which Traefik publishes port 443 on for Synapse." >&2
      exit 1
    }
    export BOXEL_TRAEFIK_HOST_GATEWAY_IP
    set -- "$@" -f "$REPO_ROOT/docker-compose.traefik.github-actions.yml"
    if ip -6 addr show dev lo 2>/dev/null | grep -q 'inet6 ::1/'; then
      set -- "$@" -f "$REPO_ROOT/docker-compose.traefik.github-actions-ipv6.yml"
    fi
  fi
  docker compose "$@" up -d
  echo "Traefik started. Dashboard at http://localhost:4230"
fi

# --- Clean up stale Synapse containers ---
# Stop any boxel-synapse-* containers whose environment has no running processes.
# A starting stack's Synapse can be up before any of its processes carry its
# slug, so skip the stack being started and any container younger than the
# grace period (another stack may be starting at the same time).
GRACE_SECONDS="${SYNAPSE_CLEANUP_GRACE_SECONDS:-600}"
case "$GRACE_SECONDS" in ''|*[!0-9]*) GRACE_SECONDS=600 ;; esac
NOW="$(date +%s)"
for CONTAINER in $(docker ps --format '{{.Names}}' | grep '^boxel-synapse-'); do
  SLUG="${CONTAINER#boxel-synapse-}"
  if [ -n "$ENV_SLUG" ] && [ "$SLUG" = "$ENV_SLUG" ]; then
    continue
  fi
  STARTED_AT="$(docker inspect -f '{{.State.StartedAt}}' "$CONTAINER" 2>/dev/null || true)"
  STARTED_AT="${STARTED_AT%%.*}"
  # GNU date reads an empty string as midnight, so never pass it one
  STARTED=""
  if [ -n "$STARTED_AT" ]; then
    STARTED="$(date -u -d "$STARTED_AT" +%s 2>/dev/null || date -j -u -f '%Y-%m-%dT%H:%M:%S' "${STARTED_AT%Z}" +%s 2>/dev/null || true)"
  fi
  # an unreadable start time keeps the container: removing a live Synapse costs more than keeping a stale one
  if [ -z "$STARTED" ] || [ $((NOW - STARTED)) -lt "$GRACE_SECONDS" ]; then
    continue
  fi
  # Check if any process is using this environment's slug (realm server, host, etc.)
  if ! ps ax -o command 2>/dev/null | grep -q "${SLUG}\.localhost"; then
    echo "Removing stale Synapse container: $CONTAINER (no running services for $SLUG)"
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
done
