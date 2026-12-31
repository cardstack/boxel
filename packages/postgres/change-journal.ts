// The Postgres change journal: one `realm_change_events` row per write, with
// its paths in `realm_change_event_paths`, written on the write's own
// transaction so the event commits with the write's `realm_file_meta` update
// or not at all.
//
// The realm server's write path appends through it, and so do the writers
// that change a realm's files from outside the realm: create-realm, and
// realm-historian's `scripts/scan.ts`, which the deploy runs after its rsync.
// They share this one statement so that every event obeys the same rule for
// which realms record.
//
// Whether a realm records history is read in that same transaction. One
// statement looks the realm up by URL in `realm_registry`, takes it only when
// it is not published and `realm_history_state.enabled` is true, inserts the
// event from that row, and inserts the path rows from the event's `seq`. A
// `delete-realm` event is the one exception: it is taken for a realm with any
// `realm_history_state` row, so a realm whose recording was turned off, which
// keeps its history, still has that history removed when it is deleted. A
// realm the statement doesn't take gets no row, so there is no per-realm flag
// to cache or to refresh. The insert then notifies `realm_change_events` with
// the realm's id, which Postgres delivers when the transaction commits, so
// realm-historian wakes for an event it can already see, and only the task
// whose shard holds the realm.
//
// Which realms record by default is a rollout setting. A journal made with
// `recordNewRealms` turns recording on for each realm create-realm registers,
// on the registering transaction, so the realm's `scan` event is written and
// its first revision is its creator's `Initial snapshot`. The realm server
// makes its journal with it when `REALM_HISTORY_RECORD_NEW_REALMS` is `true`.

import {
  param,
  type Expression,
  type Querier,
  type ChangeEventInput,
  type ChangeJournal,
  REALM_CHANGE_EVENTS_CHANNEL,
} from '@cardstack/runtime-common';

export class PostgresChangeJournal implements ChangeJournal {
  #recordNewRealms: boolean;

  constructor(options: { recordNewRealms?: boolean } = {}) {
    this.#recordNewRealms = options.recordNewRealms ?? false;
  }

  async recordNewRealm(querier: Querier, realmURL: string): Promise<boolean> {
    if (!this.#recordNewRealms) {
      return false;
    }
    let rows = await querier([
      'INSERT INTO realm_history_state (realm_id, enabled)',
      'SELECT id, true FROM realm_registry WHERE url =',
      param(realmURL),
      "AND kind <> 'published'",
      'ON CONFLICT (realm_id) DO UPDATE SET enabled = true',
      'RETURNING realm_id',
    ]);
    return rows.length > 0;
  }

  async append(querier: Querier, event: ChangeEventInput): Promise<boolean> {
    let paths = event.changes.map((change) => change.path);
    let expression: Expression = [
      'WITH recording AS (',
      'SELECT registry.id AS realm_id FROM realm_registry registry',
      'JOIN realm_history_state state ON state.realm_id = registry.id',
      'WHERE registry.url =',
      param(event.realmURL),
      "AND registry.kind <> 'published' AND (state.enabled OR",
      // A realm's deletion is the one event a realm that doesn't record
      // still gets: realm-historian removes the history it kept.
      param(event.intent?.kind === 'delete-realm'),
      ')',
      '), event AS (',
      'INSERT INTO realm_change_events',
      '(realm_id, realm_url, author, channel, agent, room, operation_id,',
      'correlation_id, partial, push_id, push_final, intent, changes)',
      'SELECT recording.realm_id,',
      param(event.realmURL),
      ',',
      param(event.author),
      ',',
      param(event.channel),
      ',',
      param(event.agent ?? null),
      ',',
      param(event.room ?? null),
      ',',
      param(event.operationId ?? null),
      ',',
      param(event.correlationId ?? null),
      ',',
      param(event.partial ?? false),
      ',',
      param(event.pushId ?? null),
      ',',
      param(event.pushFinal ?? false),
      ',',
      param(event.intent === undefined ? null : JSON.stringify(event.intent)),
      '::jsonb,',
      param(JSON.stringify(event.changes)),
      '::jsonb',
      'FROM recording RETURNING seq, realm_id',
      '), event_paths AS (',
      'INSERT INTO realm_change_event_paths (realm_id, path, seq)',
      'SELECT event.realm_id, changed.path, event.seq',
      'FROM event, jsonb_array_elements_text(',
      param(JSON.stringify(paths)),
      '::jsonb) AS changed(path)',
      // A write may name one path twice, such as a batch that deletes a path
      // it also wrote. The event keeps every change; the path table holds
      // each path once per event.
      'ON CONFLICT (realm_id, path, seq) DO NOTHING',
      ')',
      'SELECT seq, pg_notify(',
      param(REALM_CHANGE_EVENTS_CHANNEL),
      ', realm_id::text) FROM event',
    ];
    let rows = await querier(expression);
    return rows.length > 0;
  }
}
