import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { PgAdapter } from '@cardstack/postgres';
import {
  param,
  query,
  type CallApiResponse,
  type JsonValue,
} from '@cardstack/runtime-common';
import {
  OperationFailure,
  isOperationFailure,
  type CallApiIdempotencyClaimResult,
  type CallApiIdempotencyKey,
  type CallApiIdempotencyStore,
  type CallApiRequest,
  type CallApiSender,
  type OperationDefinition,
  type OperationLoweringIssue,
} from '@cardstack/runtime-common/card-operations';
import {
  callApiOperation,
  callApiReadsActor,
} from '@cardstack/runtime-common/card-operations/call-api';
import { lowerCallApiRequest } from '@cardstack/runtime-common/card-operations/lowering';
import { createDbCallApiIdempotencyStore } from '../lib/outbound/call-api-idempotency.ts';
import { bindingSnapshot, fingerprintOf } from '../lib/key-bindings.ts';
import { setupDB } from './helpers/index.ts';

const REALM = 'https://example.invalid/workspace/';
const ACTOR = '@example-user:example.invalid';

function createMemoryIdempotencyStore(): {
  store: CallApiIdempotencyStore;
  rows: Map<
    string,
    {
      requestHash: string;
      status: 'in_flight' | 'completed' | 'uncertain';
      response?: CallApiResponse;
    }
  >;
} {
  let rows = new Map<
    string,
    {
      requestHash: string;
      status: 'in_flight' | 'completed' | 'uncertain';
      response?: CallApiResponse;
    }
  >();
  let keyOf = (key: CallApiIdempotencyKey) =>
    `${key.realmURL}|${key.operationRef}|${key.targetURL}|${key.idempotencyKey}`;

  let store: CallApiIdempotencyStore = {
    async claim(key, { requestHash }): Promise<CallApiIdempotencyClaimResult> {
      let existing = rows.get(keyOf(key));
      if (!existing) {
        rows.set(keyOf(key), { requestHash, status: 'in_flight' });
        return { status: 'claimed' };
      }
      if (existing.requestHash !== requestHash) {
        return { status: 'conflict' };
      }
      if (existing.status === 'in_flight') {
        return { status: 'in-flight' };
      }
      if (existing.status === 'uncertain') {
        return { status: 'uncertain' };
      }
      return { status: 'replay', response: existing.response! };
    },
    async complete(key, response) {
      let existing = rows.get(keyOf(key));
      if (existing) {
        existing.status = 'completed';
        existing.response = response;
      }
    },
    async markUncertain(key) {
      let existing = rows.get(keyOf(key));
      if (existing) {
        existing.status = 'uncertain';
      }
    },
    async release(key) {
      let existing = rows.get(keyOf(key));
      if (existing?.status === 'in_flight') {
        rows.delete(keyOf(key));
      }
    },
  };
  return { store, rows };
}

function lower(
  declaration: Parameters<typeof lowerCallApiRequest>[0],
  paramNames: string[] = [],
) {
  let issues: OperationLoweringIssue[] = [];
  let lowered = lowerCallApiRequest(declaration, new Set(paramNames), {
    add(code, path, message) {
      issues.push({ operation: 'submit', code, path, message });
    },
  });
  return { lowered, issues };
}

module(basename(import.meta.filename), function () {
  module('lowering and actor detection', function () {
    test('lowers valid idempotency declaration with typed reference key and defaults', function (assert) {
      let { lowered, issues } = lower(
        {
          method: 'POST',
          url: 'https://api.example.invalid/v1/transfers',
          json: { amount: { $ref: 'params', key: 'amount' } },
          idempotency: {
            key: { $ref: 'params', key: 'requestId' },
            header: 'X-Idempotency-Key',
          },
        },
        ['amount', 'requestId'],
      );
      assert.deepEqual(issues, []);
      assert.deepEqual(lowered?.idempotency, {
        key: { $ref: 'params', key: 'requestId' },
        header: 'X-Idempotency-Key',
        ttlSeconds: 86_400,
        onReplay: 'return-cached',
      });
    });

    test('refuses invalid idempotency declarations', function (assert) {
      let cases: {
        name: string;
        declaration: Parameters<typeof lowerCallApiRequest>[0];
        params?: string[];
        expectedPath: string;
      }[] = [
        {
          name: 'missing key',
          declaration: {
            method: 'POST',
            url: 'https://api.example.invalid/v1/transfers',
            idempotency: {},
          },
          expectedPath: 'idempotency.key',
        },
        {
          name: 'non-scalar key',
          declaration: {
            method: 'POST',
            url: 'https://api.example.invalid/v1/transfers',
            idempotency: { key: { nested: 'object' } },
          },
          expectedPath: 'idempotency.key',
        },
        {
          name: 'credential slot in key',
          declaration: {
            method: 'POST',
            url: 'https://api.example.invalid/v1/transfers',
            idempotency: { key: 'prefix-{{apiKey}}' },
          },
          expectedPath: 'idempotency.key',
        },
        {
          name: 'reserved X-Boxel header',
          declaration: {
            method: 'POST',
            url: 'https://api.example.invalid/v1/transfers',
            idempotency: {
              key: { $ref: 'params', key: 'reqId' },
              header: 'X-Boxel-Idempotency',
            },
          },
          params: ['reqId'],
          expectedPath: 'idempotency.header',
        },
        {
          name: 'header duplicating declared headers',
          declaration: {
            method: 'POST',
            url: 'https://api.example.invalid/v1/transfers',
            headers: { 'x-idempotency-key': 'fixed' },
            idempotency: {
              key: { $ref: 'params', key: 'reqId' },
              header: 'X-Idempotency-Key',
            },
          },
          params: ['reqId'],
          expectedPath: 'idempotency.header',
        },
        {
          name: 'unknown idempotency option',
          declaration: {
            method: 'POST',
            url: 'https://api.example.invalid/v1/transfers',
            idempotency: {
              key: { $ref: 'params', key: 'reqId' },
              ttl: 60,
            },
          },
          params: ['reqId'],
          expectedPath: 'idempotency.ttl',
        },
        {
          name: 'out-of-range ttlSeconds',
          declaration: {
            method: 'POST',
            url: 'https://api.example.invalid/v1/transfers',
            idempotency: {
              key: { $ref: 'params', key: 'reqId' },
              ttlSeconds: 0,
            },
          },
          params: ['reqId'],
          expectedPath: 'idempotency.ttlSeconds',
        },
        {
          name: 'invalid onReplay mode',
          declaration: {
            method: 'POST',
            url: 'https://api.example.invalid/v1/transfers',
            idempotency: {
              key: { $ref: 'params', key: 'reqId' },
              onReplay: 'ignore',
            },
          },
          params: ['reqId'],
          expectedPath: 'idempotency.onReplay',
        },
      ];

      for (let testCase of cases) {
        let { lowered, issues } = lower(testCase.declaration, testCase.params);
        assert.strictEqual(lowered, undefined, `${testCase.name} is rejected`);
        assert.true(
          issues.some((issue) => issue.path === testCase.expectedPath),
          `${testCase.name} reports an issue at ${testCase.expectedPath}`,
        );
      }
    });

    test('callApiReadsActor detects actor() inside idempotency.key', function (assert) {
      let { lowered, issues } = lower({
        method: 'POST',
        url: 'https://api.example.invalid/v1/transfers',
        idempotency: { key: { $ref: 'actor' } },
      });
      assert.deepEqual(issues, []);
      assert.true(callApiReadsActor(lowered!));
    });

    test('key-binding snapshot and fingerprint cover idempotency without changing non-idempotent bindings', function (assert) {
      let { lowered: plain } = lower(
        {
          method: 'POST',
          url: 'https://api.example.invalid/v1/transfers',
          headers: { authorization: 'Bearer {{userKey}}' },
          json: { amount: { $ref: 'params', key: 'amount' } },
        },
        ['amount'],
      );
      let { lowered: withIdem } = lower(
        {
          method: 'POST',
          url: 'https://api.example.invalid/v1/transfers',
          headers: { authorization: 'Bearer {{userKey}}' },
          json: { amount: { $ref: 'params', key: 'amount' } },
          idempotency: {
            key: { $ref: 'params', key: 'reqId' },
            header: 'X-Idempotency-Key',
          },
        },
        ['amount', 'reqId'],
      );
      let { lowered: changedIdem } = lower(
        {
          method: 'POST',
          url: 'https://api.example.invalid/v1/transfers',
          headers: { authorization: 'Bearer {{userKey}}' },
          json: { amount: { $ref: 'params', key: 'amount' } },
          idempotency: {
            key: { $ref: 'params', key: 'reqId' },
            header: 'X-Idempotency-Key',
            onReplay: 'refuse',
          },
        },
        ['amount', 'reqId'],
      );

      let slot = plain!.slots[0]!;
      let plainSnap = bindingSnapshot(plain!, slot);
      let idemSnap = bindingSnapshot(withIdem!, withIdem!.slots[0]!);
      let changedSnap = bindingSnapshot(changedIdem!, changedIdem!.slots[0]!);

      assert.strictEqual(
        plainSnap.idempotencyTemplate,
        undefined,
        'non-idempotent request omits idempotencyTemplate',
      );
      assert.ok(
        idemSnap.idempotencyTemplate,
        'idempotent request records canonical idempotencyTemplate',
      );
      assert.notStrictEqual(
        fingerprintOf(plainSnap),
        fingerprintOf(idemSnap),
        'adding idempotency changes binding fingerprint',
      );
      assert.notStrictEqual(
        fingerprintOf(idemSnap),
        fingerprintOf(changedSnap),
        'changing idempotency settings changes binding fingerprint',
      );
    });
  });

  module('callApiOperation runtime enforcement', function () {
    test('replays cached response, rejects mismatched payload, marks timeout/oversize uncertain, and releases pre-send failures', async function (assert) {
      let { lowered, issues } = lower(
        {
          method: 'POST',
          url: 'https://api.example.invalid/v1/transfers',
          headers: {
            authorization: 'Bearer {{userKey}}',
          },
          json: {
            amount: { $ref: 'params', key: 'amount' },
          },
          idempotency: {
            key: { $ref: 'params', key: 'reqId' },
            header: 'X-Idempotency-Key',
            ttlSeconds: 3600,
            onReplay: 'return-cached',
          },
        },
        ['amount', 'reqId'],
      );
      assert.deepEqual(issues, []);

      let definition: OperationDefinition = {
        base: 'callApi',
        deterministic: true,
        callApi: lowered!,
      };

      let { store, rows } = createMemoryIdempotencyStore();
      let vendorCalls: CallApiRequest[] = [];
      let nextBehavior: 'ok' | 'timeout' | 'too-large' | 'guard-refused' = 'ok';

      let sender: CallApiSender = {
        idempotency: store,
        async fill() {
          return [
            {
              name: 'userKey',
              value: 'secret-token-value',
              destination: 'https://api.example.invalid/v1/',
            },
          ];
        },
        async send(req) {
          vendorCalls.push(req);
          if (nextBehavior === 'timeout') {
            throw new OperationFailure({
              status: 504,
              code: 'upstream-timeout',
              title: 'Timeout',
              detail: 'vendor timed out',
            });
          }
          if (nextBehavior === 'too-large') {
            throw new OperationFailure({
              status: 502,
              code: 'response-too-large',
              title: 'Response too large',
              detail: 'vendor response exceeded byte limit',
            });
          }
          if (nextBehavior === 'guard-refused') {
            throw new OperationFailure({
              status: 502,
              code: 'guard-refused',
              title: 'Guard refused',
              detail: 'blocked before send',
            });
          }
          return {
            status: 201,
            headers: { 'content-type': 'application/json' },
            body: { transferId: `tx-${vendorCalls.length}` },
          };
        },
      };

      let invoke = (params: Record<string, JsonValue>) =>
        callApiOperation(
          {
            name: 'transfer',
            target: { kind: 'instance', url: `${REALM}Account/1` },
            params,
            actor: ACTOR,
            clientRequestId: 'test-client-request-id',
          },
          definition,
          {
            realmURL: REALM,
            duringPrerender: false,
            mode: 'interactive',
            sender,
            type: async () => ({
              module: `${REALM}account`,
              name: 'Account',
            }),
            realmConfig: async () => ({}),
          },
        );

      // 1. First send stamps X-Idempotency-Key and caches vendor response.
      let first = await invoke({ reqId: 'req-1', amount: 100 });
      assert.strictEqual(vendorCalls.length, 1);
      assert.strictEqual(vendorCalls[0].headers['X-Idempotency-Key'], 'req-1');
      assert.deepEqual((first.callApi as CallApiResponse).body, {
        transferId: 'tx-1',
      });

      // 2. Retry with identical payload (even with a new per-call slot token)
      //    replays cached response without calling vendor again.
      let replay = await invoke({ reqId: 'req-1', amount: 100 });
      assert.strictEqual(vendorCalls.length, 1);
      assert.deepEqual((replay.callApi as CallApiResponse).body, {
        transferId: 'tx-1',
      });

      // 3. Reusing the same key with a different payload throws 409 conflict.
      let conflictErr: unknown;
      try {
        await invoke({ reqId: 'req-1', amount: 999 });
      } catch (error) {
        conflictErr = error;
      }
      assert.true(isOperationFailure(conflictErr));
      if (isOperationFailure(conflictErr)) {
        assert.strictEqual(conflictErr.error.status, 409);
        assert.strictEqual(conflictErr.error.code, 'idempotency-key-conflict');
      }

      // 4. Upstream timeout marks record uncertain and blocks blind retry.
      nextBehavior = 'timeout';
      let timeoutErr: unknown;
      try {
        await invoke({ reqId: 'req-2', amount: 200 });
      } catch (error) {
        timeoutErr = error;
      }
      assert.true(isOperationFailure(timeoutErr));
      if (isOperationFailure(timeoutErr)) {
        assert.strictEqual(timeoutErr.error.code, 'upstream-timeout');
      }
      assert.true(
        [...rows.values()].some((row) => row.status === 'uncertain'),
        'timed-out key marked uncertain',
      );

      nextBehavior = 'ok';
      let afterTimeoutErr: unknown;
      try {
        await invoke({ reqId: 'req-2', amount: 200 });
      } catch (error) {
        afterTimeoutErr = error;
      }
      assert.true(isOperationFailure(afterTimeoutErr));
      if (isOperationFailure(afterTimeoutErr)) {
        assert.strictEqual(afterTimeoutErr.error.status, 409);
        assert.strictEqual(afterTimeoutErr.error.code, 'idempotency-in-flight');
        assert.strictEqual(afterTimeoutErr.error.meta?.reason, 'uncertain');
      }
      assert.strictEqual(vendorCalls.length, 2);

      // 5. response-too-large also marks record uncertain because vendor already answered.
      nextBehavior = 'too-large';
      try {
        await invoke({ reqId: 'req-2b', amount: 250 });
      } catch {
        // expected
      }
      nextBehavior = 'ok';
      let afterTooLargeErr: unknown;
      try {
        await invoke({ reqId: 'req-2b', amount: 250 });
      } catch (error) {
        afterTooLargeErr = error;
      }
      assert.true(isOperationFailure(afterTooLargeErr));
      if (isOperationFailure(afterTooLargeErr)) {
        assert.strictEqual(
          afterTooLargeErr.error.code,
          'idempotency-in-flight',
        );
        assert.strictEqual(afterTooLargeErr.error.meta?.reason, 'uncertain');
      }
      assert.strictEqual(vendorCalls.length, 3);

      // 6. Pre-send failure releases claim so retry succeeds.
      nextBehavior = 'guard-refused';
      try {
        await invoke({ reqId: 'req-3', amount: 300 });
      } catch {
        // expected
      }
      nextBehavior = 'ok';
      let recovered = await invoke({ reqId: 'req-3', amount: 300 });
      assert.strictEqual((recovered.callApi as CallApiResponse).status, 201);
      assert.strictEqual(vendorCalls.length, 5);
    });

    test('refuses concurrent in-flight invocation and refuses replay when onReplay is "refuse"', async function (assert) {
      let { lowered, issues } = lower(
        {
          method: 'POST',
          url: 'https://api.example.invalid/v1/transfers',
          json: { amount: { $ref: 'params', key: 'amount' } },
          idempotency: {
            key: { $ref: 'params', key: 'reqId' },
            onReplay: 'refuse',
          },
        },
        ['amount', 'reqId'],
      );
      assert.deepEqual(issues, []);

      let { store } = createMemoryIdempotencyStore();
      let releaseFirstSend!: () => void;
      let firstSendStarted!: () => void;
      let firstStartedPromise = new Promise<void>((resolve) => {
        firstSendStarted = resolve;
      });
      let firstGatePromise = new Promise<void>((resolve) => {
        releaseFirstSend = resolve;
      });
      let calls = 0;

      let sender: CallApiSender = {
        idempotency: store,
        async fill() {
          return [];
        },
        async send() {
          calls++;
          firstSendStarted();
          await firstGatePromise;
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: { ok: true },
          };
        },
      };

      let invoke = () =>
        callApiOperation(
          {
            name: 'transfer',
            target: { kind: 'instance', url: `${REALM}Account/1` },
            params: { reqId: 'once-only', amount: 50 },
            actor: ACTOR,
            clientRequestId: 'test-client-request-id',
          },
          { base: 'callApi', deterministic: true, callApi: lowered! },
          {
            realmURL: REALM,
            duringPrerender: false,
            mode: 'interactive',
            sender,
            type: async () => ({
              module: `${REALM}account`,
              name: 'Account',
            }),
            realmConfig: async () => ({}),
          },
        );

      let inFlightPromise = invoke();
      await firstStartedPromise;

      let concurrentErr: unknown;
      try {
        await invoke();
      } catch (error) {
        concurrentErr = error;
      }
      assert.true(isOperationFailure(concurrentErr));
      if (isOperationFailure(concurrentErr)) {
        assert.strictEqual(concurrentErr.error.status, 409);
        assert.strictEqual(concurrentErr.error.code, 'idempotency-in-flight');
      }

      releaseFirstSend();
      await inFlightPromise;
      assert.strictEqual(calls, 1);

      let replayErr: unknown;
      try {
        await invoke();
      } catch (error) {
        replayErr = error;
      }
      assert.true(isOperationFailure(replayErr));
      if (isOperationFailure(replayErr)) {
        assert.strictEqual(replayErr.error.status, 409);
        assert.strictEqual(replayErr.error.code, 'idempotency-key-conflict');
      }
      assert.strictEqual(calls, 1);
    });
  });

  module('createDbCallApiIdempotencyStore (Postgres)', function (hooks) {
    let dbAdapter: PgAdapter;
    let store: CallApiIdempotencyStore;

    setupDB(hooks, {
      beforeEach: async (adapter) => {
        dbAdapter = adapter;
        store = createDbCallApiIdempotencyStore(dbAdapter);
      },
    });

    test('claims atomically, replays completed JSON/text/null bodies, enforces conflicts, marks uncertain, releases in-flight, and evicts expired rows', async function (assert) {
      let key: CallApiIdempotencyKey = {
        realmURL: REALM,
        operationRef: `${REALM}account#Account:transfer`,
        targetURL: `${REALM}Account/1`,
        idempotencyKey: 'pg-req-1',
      };

      // Concurrent claims: exactly one succeeds, the other gets in-flight.
      let [first, second] = await Promise.all([
        store.claim(key, { requestHash: 'hash-a', ttlSeconds: 3600 }),
        store.claim(key, { requestHash: 'hash-a', ttlSeconds: 3600 }),
      ]);
      assert.deepEqual([first.status, second.status].sort(), [
        'claimed',
        'in-flight',
      ]);

      // Different payload hash while in-flight reports conflict.
      assert.deepEqual(
        await store.claim(key, { requestHash: 'hash-b', ttlSeconds: 3600 }),
        { status: 'conflict' },
      );

      // Complete persists status, headers, and JSON body for replay.
      let response: CallApiResponse = {
        status: 201,
        headers: { 'content-type': 'application/json' },
        body: { id: 'op-42', ok: true },
      };
      await store.complete(key, response);
      assert.deepEqual(
        await store.claim(key, { requestHash: 'hash-a', ttlSeconds: 3600 }),
        { status: 'replay', response },
      );

      // release() only deletes in_flight rows, never completed ones.
      await store.release(key);
      assert.deepEqual(
        await store.claim(key, { requestHash: 'hash-a', ttlSeconds: 3600 }),
        { status: 'replay', response },
      );

      // Backdate expires_at so the row is expired; next claim evicts and succeeds.
      await query(dbAdapter, [
        `UPDATE call_api_idempotency SET expires_at = now() - interval '1 second' WHERE idempotency_key = `,
        param(key.idempotencyKey),
      ]);
      assert.deepEqual(
        await store.claim(key, { requestHash: 'hash-new', ttlSeconds: 3600 }),
        { status: 'claimed' },
      );

      // release() deletes an in_flight row so it can be claimed again.
      await store.release(key);
      assert.deepEqual(
        await store.claim(key, { requestHash: 'hash-new', ttlSeconds: 3600 }),
        { status: 'claimed' },
      );

      // markUncertain() transitions the row so subsequent claims return uncertain.
      await store.markUncertain(key);
      assert.deepEqual(
        await store.claim(key, { requestHash: 'hash-new', ttlSeconds: 3600 }),
        { status: 'uncertain' },
      );

      // String and null response bodies round-trip cleanly through jsonb.
      let textKey: CallApiIdempotencyKey = {
        ...key,
        idempotencyKey: 'pg-req-text',
      };
      assert.deepEqual(
        await store.claim(textKey, { requestHash: 'hash-t', ttlSeconds: 60 }),
        { status: 'claimed' },
      );
      let textResponse: CallApiResponse = {
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: 'accepted',
      };
      await store.complete(textKey, textResponse);
      assert.deepEqual(
        await store.claim(textKey, { requestHash: 'hash-t', ttlSeconds: 60 }),
        { status: 'replay', response: textResponse },
      );

      let nullKey: CallApiIdempotencyKey = {
        ...key,
        idempotencyKey: 'pg-req-null',
      };
      assert.deepEqual(
        await store.claim(nullKey, { requestHash: 'hash-n', ttlSeconds: 60 }),
        { status: 'claimed' },
      );
      let nullResponse: CallApiResponse = {
        status: 204,
        headers: {},
        body: null,
      };
      await store.complete(nullKey, nullResponse);
      assert.deepEqual(
        await store.claim(nullKey, { requestHash: 'hash-n', ttlSeconds: 60 }),
        { status: 'replay', response: nullResponse },
      );
    });
  });
});
