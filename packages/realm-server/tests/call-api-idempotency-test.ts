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
    `${key.realmURL}|${key.operationRef}|${key.targetURL}|${key.credentialScope ?? ''}|${key.idempotencyKey}`;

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

    test('marks post-dispatch failures uncertain (transport errors, plain errors, run byte caps, redirect refusals) while releasing pre-dispatch refusals', async function (assert) {
      let { lowered, issues } = lower(
        {
          method: 'POST',
          url: 'https://api.example.invalid/v1/transfers',
          json: { amount: { $ref: 'params', key: 'amount' } },
          idempotency: {
            key: { $ref: 'params', key: 'reqId' },
            header: 'X-Idempotency-Key',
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

      let { store } = createMemoryIdempotencyStore();
      let vendorCalls = 0;
      let mode:
        | 'ok'
        | 'internal-error'
        | 'plain-error'
        | 'byte-cap'
        | 'too-many-redirects'
        | 'admit-refused' = 'ok';

      let sender: CallApiSender = {
        idempotency: store,
        async fill() {
          return [];
        },
        async send(_req, _creds, options) {
          vendorCalls++;
          if (mode === 'internal-error') {
            throw new OperationFailure({
              status: 502,
              code: 'internal-error',
              title: 'Upstream failed',
              detail: 'connection reset after request was sent',
            });
          }
          if (mode === 'plain-error') {
            throw new Error('socket hang up after write');
          }
          if (mode === 'byte-cap') {
            options?.onResponseBytes?.(4096, true);
            throw new OperationFailure({
              status: 502,
              code: 'response-too-large',
              title: 'Response too large',
              detail: 'run byte budget reached',
            });
          }
          if (mode === 'too-many-redirects') {
            throw new OperationFailure({
              status: 502,
              code: 'guard-refused',
              title: 'Destination refused',
              detail: 'too many redirects',
              meta: { reason: 'too-many-redirects' },
            });
          }
          return {
            status: 201,
            headers: { 'content-type': 'application/json' },
            body: { call: vendorCalls },
          };
        },
      };

      let invoke = (reqId: string, withRunMeter = false) =>
        callApiOperation(
          {
            name: 'transfer',
            target: { kind: 'instance', url: `${REALM}Account/1` },
            params: { reqId, amount: 10 },
            actor: ACTOR,
            clientRequestId: 'test-client-request-id',
          },
          definition,
          {
            realmURL: REALM,
            duringPrerender: false,
            mode: withRunMeter ? 'automation' : 'interactive',
            sender,
            ...(withRunMeter
              ? {
                  runMeter: {
                    async checkDeclared() {},
                    async admitCall() {
                      if (mode === 'admit-refused') {
                        throw new OperationFailure({
                          status: 429,
                          code: 'run-cap-reached',
                          title: 'Run call cap reached',
                          detail: 'no calls left in this run',
                        });
                      }
                      return { responseByteBudget: 1024 };
                    },
                    async recordResponse(_bytes, budgetReached) {
                      if (budgetReached) {
                        return {
                          status: 429,
                          code: 'run-cap-reached',
                          title: 'Run byte cap reached',
                          detail: 'response exceeded remaining run byte budget',
                        };
                      }
                      return undefined;
                    },
                    async isRunning() {
                      return true;
                    },
                    async credentialRetryDelay() {
                      return undefined;
                    },
                    async endOnCredential() {},
                    async endOnKeyApproval() {},
                    async logCall() {},
                  },
                }
              : {}),
            type: async () => ({
              module: `${REALM}account`,
              name: 'Account',
            }),
            realmConfig: async () => ({}),
          },
        );

      let assertUncertainBlocked = async (reqId: string, label: string) => {
        mode = 'ok';
        let callsBefore = vendorCalls;
        let retryErr: unknown;
        try {
          await invoke(reqId);
        } catch (error) {
          retryErr = error;
        }
        assert.true(
          isOperationFailure(retryErr),
          `${label}: retry throws OperationFailure`,
        );
        if (isOperationFailure(retryErr)) {
          assert.strictEqual(retryErr.error.status, 409, `${label}: 409`);
          assert.strictEqual(
            retryErr.error.code,
            'idempotency-in-flight',
            `${label}: code`,
          );
          assert.strictEqual(
            retryErr.error.meta?.reason,
            'uncertain',
            `${label}: uncertain reason`,
          );
        }
        assert.strictEqual(
          vendorCalls,
          callsBefore,
          `${label}: vendor not called again`,
        );
      };

      // 1. Transport error (`internal-error`) after dispatch -> uncertain.
      mode = 'internal-error';
      try {
        await invoke('req-internal');
      } catch {
        // expected
      }
      await assertUncertainBlocked('req-internal', 'internal-error');

      // 2. Plain Error thrown inside `send` -> uncertain.
      mode = 'plain-error';
      try {
        await invoke('req-plain');
      } catch {
        // expected
      }
      await assertUncertainBlocked('req-plain', 'plain-error');

      // 3. Automation run response-byte cap (`capReached`) after vendor answered -> uncertain.
      mode = 'byte-cap';
      try {
        await invoke('req-byte-cap', true);
      } catch {
        // expected
      }
      await assertUncertainBlocked('req-byte-cap', 'byte-cap');

      // 4. Redirect-loop refusal after dispatch -> uncertain.
      mode = 'too-many-redirects';
      try {
        await invoke('req-redirects');
      } catch {
        // expected
      }
      await assertUncertainBlocked('req-redirects', 'too-many-redirects');

      // 5. Pre-dispatch admission refusal (`dispatched === false`) -> released, retry succeeds.
      mode = 'admit-refused';
      let callsBeforeAdmitRefusal = vendorCalls;
      try {
        await invoke('req-pre-dispatch', true);
      } catch {
        // expected
      }
      assert.strictEqual(vendorCalls, callsBeforeAdmitRefusal);

      mode = 'ok';
      let recovered = await invoke('req-pre-dispatch', true);
      assert.strictEqual((recovered.callApi as CallApiResponse).status, 201);
      assert.strictEqual(vendorCalls, callsBeforeAdmitRefusal + 1);
    });

    test('isolates idempotency claims across actors on userKey operations and across distinct shares while sharing claims for the same apiKey share', async function (assert) {
      let alice = '@alice:example.invalid';
      let bob = '@bob:example.invalid';

      // A. userKey operation whose key does NOT read actor().
      let { lowered: userKeyLowered, issues: userKeyIssues } = lower(
        {
          method: 'POST',
          url: 'https://api.example.invalid/v1/transfers',
          headers: { authorization: 'Bearer {{userKey}}' },
          json: { amount: { $ref: 'params', key: 'amount' } },
          idempotency: {
            key: { $ref: 'params', key: 'ref' },
          },
        },
        ['amount', 'ref'],
      );
      assert.deepEqual(userKeyIssues, []);

      let { store } = createMemoryIdempotencyStore();
      let sentByCaller: string[] = [];
      let releaseAlice!: () => void;
      let aliceInFlight!: () => void;
      let aliceStarted = new Promise<void>((resolve) => {
        aliceInFlight = resolve;
      });
      let aliceGate = new Promise<void>((resolve) => {
        releaseAlice = resolve;
      });
      let holdAlice = false;

      let userKeySender: CallApiSender = {
        idempotency: store,
        async fill(lookup) {
          return [
            {
              name: 'userKey',
              value: `secret-for-${lookup.caller}`,
              destination: 'https://api.example.invalid/v1/',
              countsAgainst: {
                kind: 'key',
                id: lookup.caller === alice ? 'key-alice' : 'key-bob',
              },
            },
          ];
        },
        async send(_req, creds) {
          let value = creds[0]?.value ?? 'none';
          sentByCaller.push(value);
          let callNumber = sentByCaller.length;
          if (holdAlice && value === `secret-for-${alice}`) {
            aliceInFlight();
            await aliceGate;
          }
          return {
            status: 201,
            headers: { 'content-type': 'application/json' },
            body: { ownerKey: value, call: callNumber },
          };
        },
      };

      let invokeUserKey = (actor: string, ref: string) =>
        callApiOperation(
          {
            name: 'transfer',
            target: { kind: 'instance', url: `${REALM}Account/1` },
            params: { ref, amount: 42 },
            actor,
            clientRequestId: 'test-client-request-id',
          },
          { base: 'callApi', deterministic: true, callApi: userKeyLowered! },
          {
            realmURL: REALM,
            duringPrerender: false,
            mode: 'interactive',
            sender: userKeySender,
            type: async () => ({
              module: `${REALM}account`,
              name: 'Account',
            }),
            realmConfig: async () => ({}),
          },
        );

      // Alice completes ref='shared-1'.
      let aliceFirst = await invokeUserKey(alice, 'shared-1');
      assert.deepEqual((aliceFirst.callApi as CallApiResponse).body, {
        ownerKey: `secret-for-${alice}`,
        call: 1,
      });

      // Bob invokes with the exact same ref='shared-1': must NOT replay Alice's response.
      let bobFirst = await invokeUserKey(bob, 'shared-1');
      assert.deepEqual((bobFirst.callApi as CallApiResponse).body, {
        ownerKey: `secret-for-${bob}`,
        call: 2,
      });

      // Alice retrying still replays Alice's cached response without a third vendor call.
      let aliceReplay = await invokeUserKey(alice, 'shared-1');
      assert.deepEqual((aliceReplay.callApi as CallApiResponse).body, {
        ownerKey: `secret-for-${alice}`,
        call: 1,
      });
      assert.strictEqual(sentByCaller.length, 2);

      // While Alice has ref='shared-2' in flight, Bob is not blocked with 409.
      holdAlice = true;
      let alicePending = invokeUserKey(alice, 'shared-2');
      await aliceStarted;
      let bobConcurrent = await invokeUserKey(bob, 'shared-2');
      assert.deepEqual((bobConcurrent.callApi as CallApiResponse).body, {
        ownerKey: `secret-for-${bob}`,
        call: 4,
      });
      releaseAlice();
      let aliceDone = await alicePending;
      assert.deepEqual((aliceDone.callApi as CallApiResponse).body, {
        ownerKey: `secret-for-${alice}`,
        call: 3,
      });

      // B. Shared apiKey operation: same share deduplicates across callers,
      //    while a different share gets its own claim scope.
      let { lowered: apiKeyLowered, issues: apiKeyIssues } = lower(
        {
          method: 'POST',
          url: 'https://api.example.invalid/v1/transfers',
          headers: { authorization: 'Bearer {{apiKey}}' },
          json: { amount: { $ref: 'params', key: 'amount' } },
          idempotency: {
            key: { $ref: 'params', key: 'ref' },
          },
        },
        ['amount', 'ref'],
      );
      assert.deepEqual(apiKeyIssues, []);

      let activeShareId = 'share-1';
      let sharedCalls = 0;
      let apiKeySender: CallApiSender = {
        idempotency: store,
        async fill() {
          return [
            {
              name: 'apiKey',
              value: `secret-for-${activeShareId}`,
              destination: 'https://api.example.invalid/v1/',
              countsAgainst: { kind: 'share', id: activeShareId },
            },
          ];
        },
        async send() {
          sharedCalls++;
          return {
            status: 201,
            headers: { 'content-type': 'application/json' },
            body: { share: activeShareId, call: sharedCalls },
          };
        },
      };

      let invokeApiKey = (actor: string, ref: string) =>
        callApiOperation(
          {
            name: 'sharedTransfer',
            target: { kind: 'instance', url: `${REALM}Account/1` },
            params: { ref, amount: 42 },
            actor,
            clientRequestId: 'test-client-request-id',
          },
          { base: 'callApi', deterministic: true, callApi: apiKeyLowered! },
          {
            realmURL: REALM,
            duringPrerender: false,
            mode: 'interactive',
            sender: apiKeySender,
            type: async () => ({
              module: `${REALM}account`,
              name: 'Account',
            }),
            realmConfig: async () => ({}),
          },
        );

      let s1Alice = await invokeApiKey(alice, 'invoice-1');
      let s1Bob = await invokeApiKey(bob, 'invoice-1');
      assert.deepEqual(
        (s1Bob.callApi as CallApiResponse).body,
        (s1Alice.callApi as CallApiResponse).body,
        'two callers using the same shared apiKey share the idempotency claim',
      );
      assert.strictEqual(sharedCalls, 1);

      activeShareId = 'share-2';
      let s2Alice = await invokeApiKey(alice, 'invoice-1');
      assert.deepEqual((s2Alice.callApi as CallApiResponse).body, {
        share: 'share-2',
        call: 2,
      });
      assert.strictEqual(sharedCalls, 2);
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

      // Distinct credential scopes with the same idempotencyKey never collide or cross-replay.
      let scopeA: CallApiIdempotencyKey = {
        ...key,
        credentialScope: JSON.stringify({
          actor: '@alice:example.invalid',
          slots: [['userKey', 'key', 'key-a']],
        }),
        idempotencyKey: 'pg-req-scoped',
      };
      let scopeB: CallApiIdempotencyKey = {
        ...key,
        credentialScope: JSON.stringify({
          actor: '@bob:example.invalid',
          slots: [['userKey', 'key', 'key-b']],
        }),
        idempotencyKey: 'pg-req-scoped',
      };
      assert.deepEqual(
        await store.claim(scopeA, { requestHash: 'hash-same', ttlSeconds: 60 }),
        { status: 'claimed' },
      );
      assert.deepEqual(
        await store.claim(scopeB, { requestHash: 'hash-same', ttlSeconds: 60 }),
        { status: 'claimed' },
      );
      await store.complete(scopeA, {
        status: 200,
        headers: {},
        body: { owner: 'alice' },
      });
      await store.complete(scopeB, {
        status: 200,
        headers: {},
        body: { owner: 'bob' },
      });
      assert.deepEqual(
        await store.claim(scopeA, { requestHash: 'hash-same', ttlSeconds: 60 }),
        {
          status: 'replay',
          response: { status: 200, headers: {}, body: { owner: 'alice' } },
        },
      );
      assert.deepEqual(
        await store.claim(scopeB, { requestHash: 'hash-same', ttlSeconds: 60 }),
        {
          status: 'replay',
          response: { status: 200, headers: {}, body: { owner: 'bob' } },
        },
      );
    });
  });
});
