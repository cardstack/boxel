import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import type {
  RateLimitStore,
  TokenBucketLimit,
} from '@cardstack/runtime-common';
import {
  mint,
  type BaseClearance,
  type BaseDescriptor,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { OAuthCaller } from '@cardstack/runtime-common/oauth-route-admission';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import { mcpCallLimits, type McpLimits } from '../lib/mcp-limits.ts';
import {
  MCP_CHANNEL,
  type RealmServerMcpCaller,
} from '../lib/mcp-telemetry.ts';
import {
  MCP_RESOURCE_PATH,
  buildRegistry,
  type OAuthResource,
} from '../lib/oauth-provider/registry.ts';
import { resourcePath } from '../lib/oauth-provider/resource.ts';
import { requesterFromOAuthCaller } from '../realm-procedures/requester.ts';
import { createWorkspaceDescriptor } from '../realm-procedures/procedures/create-workspace.ts';
import { logLinesDuring } from './helpers/log-capture.ts';

const MCP = buildRegistry('http://127.0.0.1:0').find(
  (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
) as OAuthResource;

// Buckets that never refill, counted in memory, with the keys taken from.
function countingStore(): RateLimitStore & { keys: string[] } {
  let left = new Map<string, number>();
  let keys: string[] = [];
  let unused = async (): Promise<never> => {
    throw new Error('not used');
  };
  return {
    keys,
    async take(key: string, limit: TokenBucketLimit) {
      keys.push(key);
      let tokens = left.get(key) ?? limit.burst;
      if (tokens < 1) {
        return { admitted: false, retryAfterSeconds: 6 };
      }
      left.set(key, tokens - 1);
      return { admitted: true, remaining: tokens - 1 };
    },
    peek: unused,
    spend: unused,
    budget: unused,
    refund: async () => false,
    unspend: async () => false,
  } as RateLimitStore & { keys: string[] };
}

function callerOf(user: string): RealmServerMcpCaller {
  let oauthCaller: OAuthCaller = {
    user,
    userId: uuidv4(),
    grantId: uuidv4(),
    clientId: 'test-client',
    scopes: ['boxel:read'],
    grantCreatedAt: Math.floor(Date.now() / 1000),
  };
  return {
    scopes: oauthCaller.scopes,
    oauthCaller,
    requester: requesterFromOAuthCaller(oauthCaller, MCP),
    callId: 'test-call',
  };
}

const READ: BaseDescriptor = {
  name: 'readSomething',
  level: 'read',
  posture: {},
};

module(basename(import.meta.filename), function () {
  // The step takes only the bucket a procedure's descriptor names (the
  // handler took the call's own token before the tool ran), and the work of a
  // procedure `/mcp` runs takes `definition-miss` through the step's `take`
  // when it finds a definition the cache doesn't hold.
  test("the step takes the bucket its descriptor names, and the work's take the connection's definition-miss bucket, never the call's", async function (assert) {
    let store = countingStore();
    let limits: McpLimits = {
      rate: {
        ...DEFAULT_LIMITS.rate,
        call: { burst: 1, refillPerMinute: 1 },
        capture: { burst: 1, refillPerMinute: 1 },
        'definition-miss': { burst: 1, refillPerMinute: 1 },
      },
      resultBytes: DEFAULT_LIMITS.resultBytes,
      store,
    };
    let caller = callerOf('@mcp-limits:localhost');
    let { step } = mcpCallLimits(caller, limits);
    let clearance = mint<BaseClearance>({
      requester: caller.requester,
      effectiveUser: '@mcp-limits:localhost',
      level: 'read',
      transport: 'mcp',
    });
    assert.ok(step.take, 'the /mcp step counts buckets for the work');

    assert.strictEqual(
      await step(clearance, READ),
      undefined,
      'a procedure that names no bucket',
    );
    assert.strictEqual(
      await step(clearance, { ...READ, limits: { bucket: 'capture' } }),
      undefined,
      'a render',
    );
    assert.strictEqual(
      await step.take!('definition-miss', clearance),
      undefined,
      'a definition load',
    );
    let refused: Awaited<ReturnType<NonNullable<typeof step.take>>>;
    let lines = await logLinesDuring([MCP_CHANNEL], async () => {
      refused = await step.take!('definition-miss', clearance);
    });
    assert.deepEqual(refused!, {
      refusal: true,
      kind: 'final',
      requester: caller.requester,
      effectiveUser: '@mcp-limits:localhost',
      reason: { code: 'rate-limited', retryAfterSeconds: 6 },
      message:
        'This connection has made more definition loads than its limit allows for now.',
    });
    assert.deepEqual(
      lines.map(({ message }) => {
        let { event, bucket } = JSON.parse(message);
        return { event, bucket };
      }),
      [{ event: 'rate-limited', bucket: 'definition-miss' }],
    );
    let grant = caller.oauthCaller.grantId;
    assert.deepEqual(
      store.keys.map((key) => JSON.parse(key)),
      [
        ['mcp-rate', grant, 'capture'],
        ['mcp-rate', grant, 'definition-miss'],
        ['mcp-rate', grant, 'definition-miss'],
      ],
      "each take is counted in its own bucket, keyed by the connection's grant, and none in the call's",
    );
  });

  // Each create mounts a realm and indexes it, and the connection can't
  // delete one, so creating workspaces has a bucket of its own, tighter than
  // the call's.
  test('creating a workspace takes its own bucket: five at once, then refused', async function (assert) {
    let store = countingStore();
    let limits: McpLimits = {
      rate: DEFAULT_LIMITS.rate,
      resultBytes: DEFAULT_LIMITS.resultBytes,
      store,
    };
    let caller = callerOf('@mcp-creator:localhost');
    let { step } = mcpCallLimits(caller, limits);
    let clearance = mint<BaseClearance>({
      requester: caller.requester,
      effectiveUser: '@mcp-creator:localhost',
      level: 'write',
      transport: 'mcp',
    });
    let refused: Awaited<ReturnType<typeof step>>;
    let lines = await logLinesDuring([MCP_CHANNEL], async () => {
      for (let i = 0; i < 5; i++) {
        assert.strictEqual(
          await step(clearance, createWorkspaceDescriptor),
          undefined,
          `create ${i + 1}`,
        );
      }
      refused = await step(clearance, createWorkspaceDescriptor);
    });
    assert.strictEqual(
      refused?.message,
      'This connection has made more new workspaces than its limit allows for now.',
    );
    assert.deepEqual(
      lines.map(({ message }) => JSON.parse(message).event),
      ['rate-limited'],
      'a create is not logged as a use of the prerender pool',
    );
    assert.deepEqual(
      new Set(store.keys),
      new Set([
        JSON.stringify([
          'mcp-rate',
          caller.oauthCaller.grantId,
          'create-workspace',
        ]),
      ]),
    );
  });
});
