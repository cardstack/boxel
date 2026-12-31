#!/usr/bin/env bash
# Measures boxel-ui usage in production realms: opens SSM tunnels to the
# production database (as claude_readonly_user) and to the read-only EFS file
# browser, then runs measure.mts over them. Needs a current `claude-prod`
# session: `mise run claude-aws prod <MFA code>`. Arguments pass through to
# measure.mts (e.g. --json, --catalog-files).
#
# Database rows stream into measure.mts through pipes; nothing read from
# production is written to disk. The output is counts, plus a few names
# written in realm code (see measure.mts's header): read it before posting it
# anywhere. The tunnels, credentials and teardown are in
# ../prod-readonly-tunnels.sh.
#
# The transpile-cache query reads every body in module_transpile_cache, so
# run it at a quiet time.

set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../prod-readonly-tunnels.sh
source "$script_dir/../prod-readonly-tunnels.sh"
open_prod_tunnels

registry_sql="COPY (SELECT url, kind, disk_id FROM realm_registry) TO STDOUT"
# Bodies that can hold boxel-ui imports, knobs or arguments; scoped styles
# are base64 inside glimmer-scoped.css specifiers.
cache_sql="COPY (SELECT realm_url, canonical_path, body FROM module_transpile_cache
  WHERE body LIKE '%boxel-%' OR body LIKE '%glimmer-scoped.css%') TO STDOUT"
spec_sql="COPY (SELECT realm_url,
    pristine_doc->'attributes'->'ref'->>'module',
    pristine_doc->'attributes'->'ref'->>'name'
  FROM boxel_index
  WHERE type = 'instance' AND is_deleted IS NOT TRUE
    AND pristine_doc->'attributes'->'ref'->>'module' LIKE '%boxel-ui%') TO STDOUT"

node "$script_dir/measure.mts" \
  --fs-url "http://localhost:$FS_PORT" \
  --registry <(query measure "$registry_sql") \
  --cache <(query measure "$cache_sql") \
  --spec-refs <(query measure "$spec_sql") \
  "$@" &
node_pid=$!
wait "$node_pid"
