#!/usr/bin/env bash
# Dry-runs the BXL codemod over every production realm and ranks what holds the
# most index rows back: opens SSM tunnels to the production database (as
# claude_readonly_user) and to the read-only EFS file browser, then runs
# rank.mts over them. Needs a current `claude-prod` session: `mise run
# claude-aws prod <MFA code>`. Arguments pass through to rank.mts (e.g. --json).
#
# It only reads. Module source comes from the realms' files on EFS, never from
# module_transpile_cache, and stays in memory. The output is counts and names
# from realm code, which are private. The tunnels, credentials and teardown are
# in ../prod-readonly-tunnels.sh.

set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../prod-readonly-tunnels.sh
source "$script_dir/../prod-readonly-tunnels.sh"
open_prod_tunnels

registry_sql="COPY (SELECT url, kind, disk_id FROM realm_registry) TO STDOUT"
# A full scan of the instance rows, so run it at a quiet time.
rows_sql="COPY (SELECT realm_url, types->>0, count(*) FROM boxel_index
  WHERE type = 'instance' AND is_deleted IS NOT TRUE
  GROUP BY 1, 2) TO STDOUT"

# It holds every realm's source, and what it parses of it, at once.
node --max-old-space-size=8192 "$script_dir/rank.mts" \
  --fs-url "http://localhost:$FS_PORT" \
  --registry <(query rank "$registry_sql") \
  --rows <(query rank "$rows_sql") \
  "$@" &
node_pid=$!
wait "$node_pid"
