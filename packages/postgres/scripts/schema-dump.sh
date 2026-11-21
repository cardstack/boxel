#!/usr/bin/env bash
set -euo pipefail

tmpFile='./schema_tmp.sql'
# boxel_index_passages is excluded too: SQLite matches passages from the
# search doc. boxel_index_vectors (with its per-space partitions) and its
# catalog boxel_vector_spaces are excluded: they exist only where Postgres has
# pgvector, and the SQLite index scores `near` sorts from the search doc.
# The value store (boxel_index_values and its dictionaries) is excluded: the
# SQLite index reads the search doc.
# Directory where SQLite schema files are written (relative to this script's location)
SCHEMA_DIR="../host/config/schema"

# Remove previously generated schema files so we only keep the latest one
if [ -d "$SCHEMA_DIR" ]; then
  # Match only files that end with _schema.sql to avoid deleting unrelated files
  rm -f "$SCHEMA_DIR"/*_schema.sql 2>/dev/null || true
fi

docker exec boxel-pg pg_dump \
  -U postgres -w --schema-only \
  --exclude-table-and-children=pgmigrations \
  --exclude-table-and-children=migrations \
  --exclude-table-and-children=migrations_removal \
  --exclude-table-and-children=job_statuses \
  --exclude-table-and-children=jobs \
  --exclude-table-and-children=realm_change_events \
  --exclude-table-and-children=realm_change_event_paths \
  --exclude-table-and-children=realm_history_state \
  --exclude-table-and-children=realm_history_path_state \
  --exclude-table-and-children=realm_historian_leases \
  --exclude-table-and-children=realm_host_urls \
  --exclude-table-and-children=queues \
  --exclude-table-and-children=job_reservations \
  --exclude-table-and-children=job_progress \
  --exclude-table-and-children=job_scoped_search_cache \
  --exclude-table-and-children=job_claim_holds \
  --exclude-table-and-children=module_populate_leases \
  --exclude-table-and-children=subscription_cycles \
  --exclude-table-and-children=subscriptions \
  --exclude-table-and-children=ai_actions \
  --exclude-table-and-children=users \
  --exclude-table-and-children=plans \
  --exclude-table-and-children=credits_ledger \
  --exclude-table-and-children=credit_charge_usage \
  --exclude-table-and-children=credit_charge_costs \
  --exclude-table-and-children=pricing_versions \
  --exclude-table-and-children=pricing_version_values \
  --exclude-table-and-children=pricing_version_rates \
  --exclude-table-and-children=stripe_events \
  --exclude-table-and-children=ai_bot_event_processing \
  --exclude-table-and-children=proxy_endpoints \
  --exclude-table-and-children=user_keys \
  --exclude-table-and-children=key_write_tickets \
  --exclude-table-and-children=user_key_grants \
  --exclude-table-and-children=key_shares \
  --exclude-table-and-children=key_share_notices \
  --exclude-table-and-children=key_bindings \
  --exclude-table-and-children=key_binding_approvals \
  --exclude-table-and-children=key_binding_notices \
  --exclude-table-and-children=automation_key_approvals \
  --exclude-table-and-children=automation_key_approval_notices \
  --exclude-table-and-children=user_key_grant_notices \
  --exclude-table-and-children=key_limit_notices \
  --exclude-table-and-children=key_uses \
  --exclude-table-and-children=automation_runs \
  --exclude-table-and-children=run_overlay_files \
  --exclude-table-and-children=automation_preview_files \
  --exclude-table-and-children=automation_run_log \
  --exclude-table-and-children=automation_run_milestones \
  --exclude-table-and-children=automation_run_tasks \
  --exclude-table-and-children=automation_run_journals \
  --exclude-table-and-children=automations \
  --exclude-table-and-children=ai_batches \
  --exclude-table-and-children=unrecorded_ai_batches \
  --exclude-table-and-children=ai_batch_requests \
  --exclude-table-and-children=automation_files \
  --exclude-table-and-children=automation_storage_days \
  --exclude-table-and-children=key_policy_notices \
  --exclude-table-and-children=oauth_clients \
  --exclude-table-and-children=platform_oauth_clients \
  --exclude-table-and-children=oauth_connections \
  --exclude-table-and-children=oauth_connect_requests \
  --exclude-table-and-children=oauth_provider_dynamic_clients \
  --exclude-table-and-children=oauth_provider_objects \
  --exclude-table-and-children=oauth_provider_grants \
  --exclude-table-and-children=oauth_provider_tokens \
  --exclude-table-and-children=secure_sessions \
  --exclude-table-and-children=password_change_device_sweeps \
  --exclude-table-and-children=proxy_endpoint_history \
  --exclude-table-and-children=platform_oauth_client_history \
  --exclude-table-and-children=platform_secrets \
  --exclude-table-and-children=platform_secret_history \
  --exclude-table-and-children=billable_call_reservations \
  --exclude-table-and-children=claimed_domains_for_sites \
  --exclude-table-and-children=session_rooms \
  --exclude-table-and-children=realm_event_rooms \
  --exclude-table-and-children=retired_realm_event_rooms \
  --exclude-table-and-children=realm_event_watchers \
  --exclude-table-and-children=host_shell_generation \
  --exclude-table-and-children=boxel_index_vectors \
  --exclude-table-and-children=boxel_vector_spaces \
  --exclude-table-and-children=boxel_index_passages \
  --exclude-table-and-children=boxel_index_values \
  --exclude-table-and-children=boxel_index_value_realms \
  --exclude-table-and-children=boxel_index_value_cards \
  --exclude-table-and-children=boxel_index_value_paths \
  --exclude-table-and-children=boxel_index_value_types \
  --exclude-table-and-children=boxel_index_words \
  --exclude-table-and-children=boxel_index_vector_sidecars \
  --exclude-table-and-children=boxel_log_lines \
  --exclude-table-and-children=boxel_log_files \
  --exclude-table-and-children=boxel_log_realms \
  --no-tablespaces \
  --no-toast-compression \
  --no-table-access-method \
  --no-owner \
  --no-acl \
  boxel >$tmpFile

node ./scripts/convert-to-sqlite.ts $tmpFile
rm $tmpFile
