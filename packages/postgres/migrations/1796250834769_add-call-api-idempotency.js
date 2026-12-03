// Stores server-enforced idempotency records for `callApi` operations declaring
// `idempotency`. Claims are keyed by `(realm_url, operation_ref, target_url,
// credential_scope, idempotency_key)` and transition through `in_flight` ->
// `completed` (or `uncertain` on post-dispatch failures) so retries replay the
// cached vendor response instead of repeating non-idempotent side effects.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.createTable('call_api_idempotency', {
    realm_url: { type: 'text', notNull: true },
    operation_ref: { type: 'text', notNull: true },
    target_url: { type: 'text', notNull: true },
    credential_scope: { type: 'text', notNull: true, default: '' },
    idempotency_key: { type: 'text', notNull: true },
    request_hash: { type: 'text', notNull: true },
    status: {
      type: 'text',
      notNull: true,
      check: `status IN ('in_flight', 'completed', 'uncertain')`,
    },
    response_status: { type: 'integer' },
    response_headers: { type: 'jsonb' },
    response_body: { type: 'jsonb' },
    created_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('now()'),
    },
    expires_at: { type: 'timestamptz', notNull: true },
  });
  pgm.addConstraint('call_api_idempotency', 'call_api_idempotency_pkey', {
    primaryKey: [
      'realm_url',
      'operation_ref',
      'target_url',
      'credential_scope',
      'idempotency_key',
    ],
  });
  pgm.createIndex('call_api_idempotency', 'expires_at', {
    name: 'call_api_idempotency_expires_at_idx',
  });
};

exports.down = (pgm) => {
  pgm.dropTable('call_api_idempotency');
};
