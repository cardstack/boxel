# Sourced by scripts that read production read-only: opens SSM tunnels to the
# production database (as claude_readonly_user) and to the read-only EFS file
# browser, and closes them when the script exits. Needs a current
# `claude-prod` session: `mise run claude-aws prod <MFA code>`.
#
#   source "$script_dir/../prod-readonly-tunnels.sh"
#   open_prod_tunnels
#   node reader.mts --fs-url "http://localhost:$FS_PORT" \
#     --rows <(query reader "COPY (…) TO STDOUT") &
#   node_pid=$!
#   wait "$node_pid"
#
# The database password is fetched on each psql invocation that uses it and
# never stored. Run the reader in the background and wait on it, as above:
# bash runs a trap only between commands, so a signal sent to the script
# alone then closes the tunnels at once instead of after a run that can take
# hours.
#
# The tunnel steps follow the aws-access skill.

PROFILE=claude-prod
CLUSTER=production
SSM_PREFIX=/production/boxel
DB_SERVICE=${DB_SERVICE:-boxel-realm-server-production}
FS_SERVICE=${FS_SERVICE:-boxel-claude-fs-readonly-production}
DB_PORT=${DB_PORT:-55432}
FS_PORT=${FS_PORT:-58080}

tunnel_pids=()
node_pid=""

port_bound() {
  lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
}

close_prod_tunnels() {
  if [[ -n $node_pid ]]; then
    kill "$node_pid" 2>/dev/null || true
  fi
  # the guarded expansion keeps bash 3.2's `set -u` quiet on an empty array
  for pid in ${tunnel_pids[@]+"${tunnel_pids[@]}"}; do
    kill "$pid" 2>/dev/null || true
  done
  # `aws ssm start-session` forks session-manager-plugin, which holds the
  # port; killing the aws process alone leaves the forward open.
  for port in "$DB_PORT" "$FS_PORT"; do
    # the exact port, so another session's forward on a longer port survives
    pkill -f "session-manager-plugin.*localPortNumber\": *\[\"$port\"\]" 2>/dev/null || true
  done
  sleep 1
  for port in "$DB_PORT" "$FS_PORT"; do
    if port_bound "$port"; then
      echo "TUNNEL LEAKED on port $port: lsof -ti tcp:$port -s tcp:listen, then kill that pid" >&2
    fi
  done
}

# open_tunnel <service> <container> <remote port> <local port> <remote host or "task-ip">
open_tunnel() {
  local service=$1 container=$2 remote_port=$3 local_port=$4 host=$5
  local task_arn task_id container_info runtime_id task_ip
  task_arn=$(aws --profile "$PROFILE" ecs list-tasks --cluster "$CLUSTER" \
    --service-name "$service" --query 'taskArns[0]' --output text)
  if [[ -z "$task_arn" || "$task_arn" == "None" ]]; then
    echo "No running task for $service" >&2
    exit 1
  fi
  task_id=${task_arn##*/}
  container_info=$(aws --profile "$PROFILE" ecs describe-tasks \
    --cluster "$CLUSTER" --tasks "$task_id" \
    --query "tasks[0].containers[?name==\`$container\`] | [0].[runtimeId, networkInterfaces[0].privateIpv4Address]" \
    --output text)
  read -r runtime_id task_ip <<<"$container_info"
  if [[ -z "$runtime_id" || "$runtime_id" == "None" ]] ||
    [[ "$host" == "task-ip" && (-z "$task_ip" || "$task_ip" == "None") ]]; then
    echo "Couldn't read the $container container of $service's task $task_id" >&2
    exit 1
  fi
  if [[ "$host" == "task-ip" ]]; then
    host=$task_ip
  fi
  aws --profile "$PROFILE" ssm start-session \
    --target "ecs:${CLUSTER}_${task_id}_${runtime_id}" \
    --document-name AWS-StartPortForwardingSessionToRemoteHost \
    --parameters "{\"portNumber\":[\"$remote_port\"],\"localPortNumber\":[\"$local_port\"],\"host\":[\"$host\"]}" \
    >/dev/null &
  tunnel_pids+=($!)
  for _ in $(seq 30); do
    port_bound "$local_port" && return 0
    sleep 1
  done
  echo "The tunnel on port $local_port didn't come up" >&2
  exit 1
}

# Checks the session and the plugin, then opens both tunnels.
open_prod_tunnels() {
  # A run can take hours, so the session must have an hour left.
  local expiration an_hour_from_now plugin_version v1 v2 v3 port rds_host
  expiration=$(aws configure get claude_session_expiration --profile "$PROFILE" 2>/dev/null || true)
  an_hour_from_now=$(date -u -v+60M +%Y-%m-%dT%H:%M:%S 2>/dev/null ||
    date -u -d '+60 minutes' +%Y-%m-%dT%H:%M:%S)
  if [[ -z "$expiration" || "$expiration" < "$an_hour_from_now" ]]; then
    echo "The $PROFILE session ends at ${expiration:-an unknown time}, less than an hour from now." >&2
    echo "Run: mise run claude-aws prod <MFA code>" >&2
    exit 1
  fi

  # At or below 1.2.497.0, the AWS CLI passes a live session token to the
  # plugin as a command-line argument, visible in the process list.
  plugin_version=$(session-manager-plugin --version 2>/dev/null || true)
  IFS=. read -r v1 v2 v3 _ <<<"${plugin_version:-0.0.0}"
  if ((v1 < 1 || (v1 == 1 && (v2 < 2 || (v2 == 2 && v3 <= 497))))); then
    echo "session-manager-plugin must be newer than 1.2.497.0 (found ${plugin_version:-none})." >&2
    exit 1
  fi

  for port in "$DB_PORT" "$FS_PORT"; do
    if port_bound "$port"; then
      echo "Port $port is already bound. Find out what holds it (a leaked tunnel?) or pick another port." >&2
      exit 1
    fi
  done

  trap close_prod_tunnels EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  rds_host=$(aws --profile "$PROFILE" ssm get-parameter --name "$SSM_PREFIX/PGHOST" \
    --query 'Parameter.Value' --output text)
  db_name=$(aws --profile "$PROFILE" ssm get-parameter --name "$SSM_PREFIX/PGDATABASE" \
    --query 'Parameter.Value' --output text)
  db_user=$(aws --profile "$PROFILE" ssm get-parameter --name "$SSM_PREFIX/CLAUDE_DB_USER" \
    --query 'Parameter.Value' --output text)

  open_tunnel "$DB_SERVICE" boxel-realm-server 5432 "$DB_PORT" "$rds_host"
  open_tunnel "$FS_SERVICE" fs-explorer 80 "$FS_PORT" task-ip
}

# query <marker> <sql>: runs the connection's sanity check, then one read-only
# query, then `<marker>:complete`, on one connection. psql runs the query only
# when the check passes, and ON_ERROR_STOP skips the marker when the query
# fails partway. The reader (psql.mts's readCopyRows) also stops unless the
# check's row is `claude_readonly_user|t` and the marker arrives.
query() {
  PGPASSWORD=$(aws --profile "$PROFILE" ssm get-parameter \
    --name "$SSM_PREFIX/CLAUDE_DB_PASSWORD" --with-decryption \
    --query 'Parameter.Value' --output text) \
    psql -h localhost -p "$DB_PORT" -U "$db_user" -d "$db_name" -X -q -A -t -w \
    -v ON_ERROR_STOP=1 -v expected_user="$db_user" <<SQL
SELECT current_user, pg_has_role(current_user, 'readonly_role', 'member') AS in_readonly_role;
SELECT current_user = :'expected_user'
  AND pg_has_role(current_user, 'readonly_role', 'member') AS sane \gset
\if :sane
$2;
SELECT '$1:complete';
\endif
SQL
}
