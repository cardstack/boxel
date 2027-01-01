-- Read-only queries the history load harness's procedure runs as
-- claude_readonly_user (see README.md). None of them writes.

-- name: largest-realms
-- The candidates for the backfill, reconcile and sweep measurements: the
-- largest source realms by file count and by bytes, with their recording
-- state. Published realms record no history, so they are left out.
SELECT registry.url, registry.kind, registry.id,
       count(*)::int AS files,
       coalesce(sum(meta.content_size), 0)::bigint AS bytes,
       count(*) FILTER (WHERE meta.content_size IS NULL)::int AS files_without_size,
       max(meta.content_size)::bigint AS largest_file,
       state.enabled AS recording
FROM realm_file_meta meta
JOIN realm_registry registry ON registry.url = meta.realm_url
LEFT JOIN realm_history_state state ON state.realm_id = registry.id
WHERE registry.kind <> 'published'
GROUP BY registry.url, registry.kind, registry.id, state.enabled
ORDER BY files DESC
LIMIT 25;

-- name: realm-size-distribution
-- Every realm's file count and bytes, bucketed, for projecting the backfill
-- of every existing realm from the measured rate. Run on staging and on
-- production.
SELECT width_bucket(files, ARRAY[10, 100, 1000, 10000, 100000]) AS bucket,
       count(*)::int AS realms,
       sum(files)::bigint AS files,
       sum(bytes)::bigint AS bytes
FROM (
  SELECT meta.realm_url, count(*) AS files,
         coalesce(sum(meta.content_size), 0) AS bytes
  FROM realm_file_meta meta
  JOIN realm_registry registry ON registry.url = meta.realm_url
  WHERE registry.kind <> 'published'
  GROUP BY meta.realm_url
) realms
GROUP BY bucket
ORDER BY bucket;

-- name: write-rate
-- How often realm files change: files whose index row was last modified in
-- each hour of the last week, busiest hours first (boxel_index.last_modified
-- is epoch seconds as text; one row per file and type, so the count is an
-- upper bound). The baseline the load profile is shaped from.
SELECT date_trunc('hour', to_timestamp(last_modified::bigint)) AS hour,
       count(DISTINCT (realm_url, file_alias))::int AS files_changed,
       count(DISTINCT realm_url)::int AS realms
FROM boxel_index
WHERE last_modified IS NOT NULL
  AND last_modified::bigint > extract(epoch FROM now() - interval '7 days')
GROUP BY hour
ORDER BY files_changed DESC
LIMIT 24;

-- name: horizon
-- What holds the visibility horizon back: open transactions, oldest first.
SELECT pid, usename, application_name, state,
       now() - xact_start AS xact_age, backend_xid, backend_xmin,
       left(query, 80) AS query
FROM pg_stat_activity
WHERE xact_start IS NOT NULL
ORDER BY xact_start
LIMIT 10;

-- name: backlog
-- Each recorded realm's unrecorded events and the oldest one's age (the
-- liveness query in the package README).
SELECT state.realm_id::text AS realm_id, registry.url,
       count(*)::int AS events,
       (extract(epoch FROM now() - min(events.occurred_at)) * 1000)::float8
         AS oldest_unrecorded_ms
FROM realm_history_state state
JOIN realm_registry registry ON registry.id = state.realm_id
JOIN realm_change_events events
  ON events.realm_id = state.realm_id
 AND (events.xid, events.seq) > (state.cursor_xid, state.cursor_seq)
WHERE state.enabled AND registry.kind <> 'published'
GROUP BY state.realm_id, registry.url
ORDER BY oldest_unrecorded_ms DESC;

-- name: journal-size
-- The journal's size, for the retention setting.
SELECT count(*)::bigint AS events,
       pg_size_pretty(pg_total_relation_size('realm_change_events')) AS events_size,
       pg_size_pretty(pg_total_relation_size('realm_change_event_paths')) AS paths_size,
       min(occurred_at) AS oldest
FROM realm_change_events;
