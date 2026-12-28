#!/usr/bin/env bash
# Counts definitions that rely on JavaScript outside computed fields in
# production realms: opens SSM tunnels to the production database (as
# claude_readonly_user) and to the read-only EFS file browser, then runs
# count.mts over them. Needs a current `claude-prod` session: `mise run
# claude-aws prod <MFA code>`. Arguments pass through to count.mts (e.g.
# --json).
#
# Module source comes from the realms' files on EFS, never from
# module_transpile_cache. Rows stream into count.mts through pipes, and
# nothing read from production is written to disk. The output is counts, plus
# names written in realm code (see count.mts's header): read it before posting
# it anywhere. The tunnels, credentials and teardown are in
# ../prod-readonly-tunnels.sh.

set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../prod-readonly-tunnels.sh
source "$script_dir/../prod-readonly-tunnels.sh"
open_prod_tunnels

registry_sql="COPY (SELECT url, kind, disk_id FROM realm_registry) TO STDOUT"
# One row per realm and type chain; a full scan of the instance rows, so run
# it at a quiet time.
rows_sql="COPY (SELECT realm_url, types::text, count(*) FROM boxel_index
  WHERE type = 'instance' AND is_deleted IS NOT TRUE
  GROUP BY realm_url, types) TO STDOUT"

node "$script_dir/count.mts" \
  --fs-url "http://localhost:$FS_PORT" \
  --registry <(query count "$registry_sql") \
  --rows <(query count "$rows_sql") \
  "$@" &
node_pid=$!
wait "$node_pid"
