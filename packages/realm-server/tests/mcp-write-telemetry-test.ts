import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { createHash, randomUUID } from 'crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { PgAdapter } from '@cardstack/postgres';
import type { QueuePublisher, QueueRunner } from '@cardstack/runtime-common';
import { isRealmRefusal } from '@cardstack/mcp-server/src/realm-access';
import type { McpTool } from '@cardstack/mcp-server/src/types';
import {
  ANSWER_MARGIN_MS,
  saveThenCheck,
  WRITE_CHECK_BUDGET_MS,
} from '@cardstack/mcp-server/src/write-core';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  closeServer,
  setupDB,
  setupTestDatabaseTemplate,
  waitUntil,
} from './helpers/index.ts';
import {
  OAUTH_TEST_INDEXABLE_MCP,
  OAUTH_TEST_INDEXABLE_SERVER_URL,
  connectMcpClient,
  mintOAuthToken,
  startOAuthProviderServer,
} from './helpers/oauth-provider-flow.ts';
import {
  assertNoSecrets,
  telemetryDuring,
} from './helpers/oauth-provider-secrets.ts';
import { MCP_CHANNEL } from '../lib/mcp-telemetry.ts';
import { pseudonym } from '../lib/oauth-provider/events.ts';

// ============================================================================
// What each write through `/mcp` puts on its `boxel:mcp` line: how many files
// it sent, whether it saved, how long it waited for its indexing within what
// budget and how that check came out, whether the budget ran out, a version
// conflict's refusal, and its input as a hash only the server can compute,
// alike for the same input on one connection. A test tool writes a source
// file through the write core, as each write tool does, so a test can send a
// version the file was never at and hold the check past its budget.
// ============================================================================

const WRITER = '@mcp-write-telemetry:localhost';

// Writes `content` to `path` through the write core, sending `ifMatch` as
// the version it read. With `holdCheck`, the check's realm call is held for
// two seconds and the check given about 300 ms, so its budget runs out.
const TEST_WRITE_FILE: McpTool = {
  scope: 'boxel:write',
  definition: {
    name: 'test_write_file',
    description: 'A tool the tests serve, writing a file through the core.',
    inputSchema: { type: 'object' },
  },
  async call(args, caller, report, context) {
    let { path, content, ifMatch, holdCheck } = args as {
      path: string;
      content: string;
      ifMatch?: string;
      holdCheck?: boolean;
    };
    let { realmAccess } = context;
    if (holdCheck) {
      let held = Object.create(realmAccess) as typeof realmAccess;
      held.indexingErrors = async (input, heldCaller) => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return realmAccess.indexingErrors(input, heldCaller);
      };
      context = {
        ...context,
        realmAccess: held,
        deadline: Date.now() + ANSWER_MARGIN_MS + 300,
      };
    }
    return saveThenCheck(context, caller, report, {
      workspace: OAUTH_TEST_INDEXABLE_SERVER_URL.href,
      kind: 'source',
      files: [{ path, bytes: Buffer.byteLength(content) }],
      async save(writeId, [url]) {
        let written = await realmAccess.writeSource(
          { url, content, writeId, ...(ifMatch ? { ifMatch } : {}) },
          caller,
        );
        return isRealmRefusal(written)
          ? written
          : [{ path, ...(written.version ? { etag: written.version } : {}) }];
      },
    });
  },
};

function start(args: {
  dbAdapter: PgAdapter;
  publisher: QueuePublisher;
  runner: QueueRunner;
}): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_mcp_write_telemetry', {
    serverURL: OAUTH_TEST_INDEXABLE_SERVER_URL,
    mcpTools: [TEST_WRITE_FILE],
    permissions: { '*': ['read'], [WRITER]: ['read', 'write'] },
  });
}

interface ToolAnswer {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

module(basename(import.meta.filename), function (hooks) {
  let server: Server | undefined;
  let dbAdapter: PgAdapter;
  let clients: Client[] = [];

  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: import.meta.filename,
    build: async (args) => {
      let built = await start(args);
      return () => closeServer(built);
    },
  });
  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (db, publisher, runner) => {
      dbAdapter = db;
      server = await start({ dbAdapter: db, publisher, runner });
    },
    afterEach: async () => {
      for (let client of clients) {
        await client.close();
      }
      clients = [];
      if (server) {
        await closeServer(server);
        server = undefined;
      }
    },
  });

  // A `boxel:write` `/mcp` connection for the user who may write, on a
  // grant of its own.
  async function writerConnection() {
    let [{ id: userId }] = (await dbAdapter.execute(
      `INSERT INTO users (matrix_user_id) VALUES ($1)
         ON CONFLICT (matrix_user_id)
         DO UPDATE SET matrix_user_id = EXCLUDED.matrix_user_id
         RETURNING id`,
      { bind: [WRITER] },
    )) as { id: string }[];
    let { token, grantId } = await mintOAuthToken(dbAdapter, {
      userId,
      resource: OAUTH_TEST_INDEXABLE_MCP,
      scope: 'boxel:read boxel:write',
    });
    let client = await connectMcpClient(
      server!,
      token,
      OAUTH_TEST_INDEXABLE_MCP,
    );
    clients.push(client);
    return { client, token, grantId };
  }

  async function writeFile(
    client: Client,
    args: Record<string, unknown>,
  ): Promise<ToolAnswer> {
    return (await client.callTool({
      name: TEST_WRITE_FILE.definition.name,
      arguments: args,
    })) as ToolAnswer;
  }

  test('a conflict, a check whose budget ran out and an input sent twice each leave their fields on the line, and nothing secret', async function (assert) {
    let content = `# Notes ${randomUUID()}`;
    let first = await writerConnection();
    let second = await writerConnection();
    let repeated = { path: 'notes.md', content };
    let answers: ToolAnswer[] = [];
    let telemetry = await telemetryDuring(
      async (lines) => {
        // A write, sent again on the same connection, then on another one.
        answers.push(await writeFile(first.client, repeated));
        answers.push(await writeFile(first.client, repeated));
        answers.push(await writeFile(second.client, repeated));
        // A version the file was never at.
        answers.push(
          await writeFile(first.client, {
            path: 'conflict.md',
            content,
            ifMatch: '"stale"',
          }),
        );
        // A check held past its budget.
        answers.push(
          await writeFile(first.client, {
            path: 'pending.md',
            content,
            holdCheck: true,
          }),
        );
        // A call's line is logged after its answer is sent.
        await waitUntil(
          async () =>
            lines.filter(({ channel }) => channel === MCP_CHANNEL).length >= 5,
          { timeout: 5000, interval: 10 },
        );
      },
      { channels: [MCP_CHANNEL] },
    );
    let events = telemetry.logs
      .split('\n')
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Record<string, any>];
        } catch {
          return [];
        }
      })
      .filter(({ channel }) => channel === MCP_CHANNEL);
    assert.strictEqual(events.length, 5, 'one line per write');
    // A write of what the file already holds may start no indexing, so the
    // two repeats' checks aren't asserted.
    let checks = answers.map(({ structuredContent }) => structuredContent);
    assert.strictEqual(checks[0]?.checks, 'ok', JSON.stringify(answers));
    assert.strictEqual(checks[3]?.refused, 'version-conflict');
    assert.strictEqual(checks[4]?.checks, 'pending');

    let [sent, sentAgain, otherGrant, conflict, pending] = events;
    assert.deepEqual(
      { ...sent.write, checkBudgetMs: 0, indexWaitMs: 0 },
      {
        files: 1,
        saved: 'saved',
        checkBudgetMs: 0,
        indexWaitMs: 0,
        checks: 'ok',
        budgetRanOut: false,
      },
    );
    for (let event of [sent, sentAgain, otherGrant]) {
      let { checkBudgetMs, indexWaitMs, files, saved, budgetRanOut } =
        event.write;
      assert.deepEqual(
        { files, saved, budgetRanOut },
        {
          files: 1,
          saved: 'saved',
          budgetRanOut: false,
        },
      );
      assert.ok(checkBudgetMs > 0, `budget ${checkBudgetMs}`);
      assert.ok(
        checkBudgetMs <= WRITE_CHECK_BUDGET_MS.source,
        `budget ${checkBudgetMs}`,
      );
      assert.ok(indexWaitMs >= 0, `waited ${indexWaitMs}`);
      assert.ok(indexWaitMs <= checkBudgetMs, `waited ${indexWaitMs}`);
    }

    // The same input on one connection hashes alike, on another apart, and
    // never as a plain hash a reader of the logs could compute from a guess.
    assert.ok(/^[0-9a-f]{16}$/.test(sent.inputHash), sent.inputHash);
    assert.strictEqual(sentAgain.inputHash, sent.inputHash);
    assert.notStrictEqual(otherGrant.inputHash, sent.inputHash);
    assert.notStrictEqual(conflict.inputHash, sent.inputHash);
    let canonical = JSON.stringify({ content, path: 'notes.md' });
    assert.notStrictEqual(
      sent.inputHash,
      createHash('sha256').update(canonical).digest('hex').slice(0, 16),
      'not the plain SHA-256 of the input',
    );
    assert.strictEqual(sent.grant, pseudonym(first.grantId));
    assert.strictEqual(otherGrant.grant, pseudonym(second.grantId));

    assert.strictEqual(conflict.outcome, 'refused');
    assert.strictEqual(conflict.refusal, 'version-conflict');
    assert.deepEqual(conflict.write, { files: 1, saved: 'refused' });

    let { checkBudgetMs, indexWaitMs, ...pendingRest } = pending.write;
    assert.deepEqual(pendingRest, {
      files: 1,
      saved: 'saved',
      checks: 'pending',
      budgetRanOut: true,
    });
    assert.ok(checkBudgetMs > 0, `budget ${checkBudgetMs}`);
    assert.ok(checkBudgetMs <= 300, `budget ${checkBudgetMs}`);
    // A timer may fire a few milliseconds early by the clock.
    assert.ok(indexWaitMs >= checkBudgetMs - 5, `waited ${indexWaitMs}`);
    assert.ok(indexWaitMs < 2_000, `waited ${indexWaitMs}, not the hold`);
    assert.ok(
      pending.message.endsWith(
        `, check pending after ${indexWaitMs}ms (budget ran out)`,
      ),
      pending.message,
    );

    assertNoSecrets(assert, telemetry, {
      'card content': content,
      'access token': first.token,
      'other access token': second.token,
      'grant ID': first.grantId,
    });
  });
});
