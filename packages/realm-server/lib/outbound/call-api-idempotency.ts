import {
  param,
  query,
  type CallApiResponse,
  type DBAdapter,
  type JsonValue,
} from '@cardstack/runtime-common';
import type {
  CallApiIdempotencyClaimResult,
  CallApiIdempotencyKey,
  CallApiIdempotencyStore,
} from '@cardstack/runtime-common/card-operations';

// Durable Postgres-backed idempotency store for `callApi` operations declaring
// `idempotency`. Claims are atomic via `INSERT ... ON CONFLICT DO NOTHING`,
// preventing duplicate vendor side effects across concurrent calls, client
// retries, and uncertain upstream timeouts.
export function createDbCallApiIdempotencyStore(
  dbAdapter: DBAdapter,
): CallApiIdempotencyStore {
  return {
    async claim(
      key: CallApiIdempotencyKey,
      { requestHash, ttlSeconds },
    ): Promise<CallApiIdempotencyClaimResult> {
      let nowMs = Date.now();
      let nowIso = new Date(nowMs).toISOString();
      let expiresIso = new Date(nowMs + ttlSeconds * 1000).toISOString();
      let credentialScope = key.credentialScope ?? '';

      for (let attempt = 0; attempt < 2; attempt++) {
        // Evict an expired row for this exact composite key so a stale TTL
        // never blocks reuse after expiration.
        await query(dbAdapter, [
          `DELETE FROM call_api_idempotency WHERE realm_url = `,
          param(key.realmURL),
          ` AND operation_ref = `,
          param(key.operationRef),
          ` AND target_url = `,
          param(key.targetURL),
          ` AND credential_scope = `,
          param(credentialScope),
          ` AND idempotency_key = `,
          param(key.idempotencyKey),
          ` AND expires_at <= `,
          param(nowIso),
        ]);

        let inserted = await query(dbAdapter, [
          `INSERT INTO call_api_idempotency (realm_url, operation_ref, target_url, credential_scope, idempotency_key, request_hash, status, expires_at) VALUES (`,
          param(key.realmURL),
          `, `,
          param(key.operationRef),
          `, `,
          param(key.targetURL),
          `, `,
          param(credentialScope),
          `, `,
          param(key.idempotencyKey),
          `, `,
          param(requestHash),
          `, 'in_flight', `,
          param(expiresIso),
          `) ON CONFLICT (realm_url, operation_ref, target_url, credential_scope, idempotency_key) DO NOTHING RETURNING idempotency_key`,
        ]);
        if (inserted.length > 0) {
          return { status: 'claimed' };
        }

        let rows = await query(dbAdapter, [
          `SELECT request_hash, status, response_status, response_headers, response_body FROM call_api_idempotency WHERE realm_url = `,
          param(key.realmURL),
          ` AND operation_ref = `,
          param(key.operationRef),
          ` AND target_url = `,
          param(key.targetURL),
          ` AND credential_scope = `,
          param(credentialScope),
          ` AND idempotency_key = `,
          param(key.idempotencyKey),
        ]);
        let existing = rows[0];
        if (!existing) {
          // Concurrent release raced between INSERT and SELECT; retry once.
          continue;
        }
        if (existing.request_hash !== requestHash) {
          return { status: 'conflict' };
        }
        if (existing.status === 'in_flight') {
          return { status: 'in-flight' };
        }
        if (existing.status === 'uncertain') {
          return { status: 'uncertain' };
        }
        return {
          status: 'replay',
          response: {
            status: Number(existing.response_status),
            headers: parseHeaders(existing.response_headers),
            body: parseBody(existing.response_body),
          },
        };
      }

      return { status: 'in-flight' };
    },

    async complete(
      key: CallApiIdempotencyKey,
      response: CallApiResponse,
    ): Promise<void> {
      let credentialScope = key.credentialScope ?? '';
      await query(dbAdapter, [
        `UPDATE call_api_idempotency SET status = 'completed', response_status = `,
        param(response.status),
        `, response_headers = `,
        param(JSON.stringify(response.headers)),
        `::jsonb, response_body = `,
        param(JSON.stringify(response.body)),
        `::jsonb WHERE realm_url = `,
        param(key.realmURL),
        ` AND operation_ref = `,
        param(key.operationRef),
        ` AND target_url = `,
        param(key.targetURL),
        ` AND credential_scope = `,
        param(credentialScope),
        ` AND idempotency_key = `,
        param(key.idempotencyKey),
      ]);
    },

    async markUncertain(key: CallApiIdempotencyKey): Promise<void> {
      let credentialScope = key.credentialScope ?? '';
      await query(dbAdapter, [
        `UPDATE call_api_idempotency SET status = 'uncertain' WHERE realm_url = `,
        param(key.realmURL),
        ` AND operation_ref = `,
        param(key.operationRef),
        ` AND target_url = `,
        param(key.targetURL),
        ` AND credential_scope = `,
        param(credentialScope),
        ` AND idempotency_key = `,
        param(key.idempotencyKey),
      ]);
    },

    async release(key: CallApiIdempotencyKey): Promise<void> {
      let credentialScope = key.credentialScope ?? '';
      await query(dbAdapter, [
        `DELETE FROM call_api_idempotency WHERE realm_url = `,
        param(key.realmURL),
        ` AND operation_ref = `,
        param(key.operationRef),
        ` AND target_url = `,
        param(key.targetURL),
        ` AND credential_scope = `,
        param(credentialScope),
        ` AND idempotency_key = `,
        param(key.idempotencyKey),
        ` AND status = 'in_flight'`,
      ]);
    },
  };
}

function parseHeaders(raw: unknown): Record<string, string> {
  if (typeof raw === 'string') {
    try {
      let parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, string>;
      }
    } catch {
      return {};
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, string>;
  }
  return {};
}

function parseBody(raw: unknown): JsonValue | string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  return raw as JsonValue | string;
}
