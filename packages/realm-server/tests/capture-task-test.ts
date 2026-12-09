import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import {
  ANONYMOUS_RENDER,
  oauthCaptureReader,
  type DBAdapter,
  type ExecuteOptions,
  type Prerenderer,
  type QueuePublisher,
} from '@cardstack/runtime-common';
import type {
  PrerenderAuthOptions,
  TaskArgs,
} from '@cardstack/runtime-common/tasks/index';
import {
  capture,
  type CapturePersistArgs,
} from '@cardstack/runtime-common/tasks/capture';
import type { CreateOAuthTabAuth } from '@cardstack/runtime-common/oauth-tab-token';
import {
  buildCreateOAuthTabAuth,
  verifyOAuthTabToken,
} from '../lib/oauth-tab-token.ts';

const REALM_URL = 'http://localhost:4201/experiments/';
const CARD_ID = `${REALM_URL}Person/fadhlan`;

function makeDBAdapter(
  rows: Record<string, unknown>[],
  loaderEpoch?: string,
  accounts: string[] = [],
): DBAdapter {
  // `readRealmLoaderEpoch` reads `realm_generations`, the lookup of the
  // realms that name a policy reads `realm.json` rows, of which there are
  // none here, and a `users` grant asks the `users` table whether the runner
  // holds an account (`accounts`); every other query the task runs
  // (permission fetches) wants the permission `rows`. Branch on the SQL so
  // none is handed a permission row (whose `loader_epoch` would be undefined
  // → the '0' sentinel).
  let execute = async (sql: string, opts?: ExecuteOptions) =>
    (/realm_generations/i.test(sql)
      ? loaderEpoch !== undefined
        ? [{ loader_epoch: loaderEpoch }]
        : []
      : /realm\.json/i.test(sql)
        ? []
        : /SELECT EXISTS \(SELECT 1 FROM users/i.test(sql)
          ? [{ user_exists: accounts.includes(String(opts?.bind?.[0])) }]
          : rows) as any;
  return {
    kind: 'pg',
    notify: async () => {},
    isClosed: false,
    execute,
    close: async () => {},
    getColumnNames: async () => [],
    withWriteLock: async (_url, fn) => fn(undefined),
    withFileWriteLocks: async (_url, _paths, fn) => fn(() => {}),
    withUserCostLock: async (_userId, fn) => fn(),
    withTransaction: async (fn) => fn(async () => rows as any),
  };
}

function makeTaskArgs({
  dbRows,
  loaderEpoch,
  accounts,
  onCreatePrerenderAuth,
  onPrerenderCapture,
}: {
  dbRows: Record<string, unknown>[];
  loaderEpoch?: string;
  // The ids that hold a Boxel account, for a realm with a `users` grant.
  accounts?: string[];
  onCreatePrerenderAuth?: (
    userId: string,
    permissions: Record<string, any>,
    opts?: PrerenderAuthOptions,
  ) => void;
  onPrerenderCapture?: (args: any) => void;
}): TaskArgs {
  let prerenderer: Prerenderer = {
    prerenderModule: async () => {
      throw new Error('not used');
    },
    prerenderVisit: async () => {
      throw new Error('not used');
    },
    runCommand: async () => {
      throw new Error('not used');
    },
    prerenderCapture: async (args: any) => {
      onPrerenderCapture?.(args);
      return {
        status: 'ready',
        base64: 'c3R1Yg==',
        width: 800,
        height: 600,
        contentType: 'image/png',
      };
    },
  } as unknown as Prerenderer;

  return {
    dbAdapter: makeDBAdapter(dbRows, loaderEpoch, accounts),
    queuePublisher: {} as QueuePublisher,
    indexWriter: {} as any,
    prerenderer,
    definitionLookup: {} as any,
    virtualNetwork: {} as any,
    log: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      trace: () => {},
    } as any,
    matrixURL: 'http://localhost:8008',
    matrixServerName: 'localhost',
    getReader: () => ({}) as any,
    getAuthedFetch: async () => fetch,
    createPrerenderAuth: (userId, permissions, opts) => {
      onCreatePrerenderAuth?.(userId, permissions, opts);
      return 'signed-auth-token';
    },
    reportStatus: () => {},
  };
}

function runCapture(
  taskArgs: TaskArgs,
  persist: CapturePersistArgs | null = null,
  runAs = '@alice:localhost',
  target: { cardId: string; sourceKind: 'card' | 'file' } = {
    cardId: CARD_ID,
    sourceKind: 'card',
  },
) {
  return capture(taskArgs)({
    realmURL: REALM_URL,
    runAs,
    ...target,
    format: 'isolated',
    captureSpec: null,
    persist,
    surface: 'post',
    loggingCorrelationId: null,
    jobInfo: { id: 1 } as any,
  } as any);
}

// The realm verifies a session token by comparing its permissions claim against
// the union of the realm's `users` and `*` grants with the runner's own row, and
// rejects any difference as a PermissionMismatch. These cover the mint side of
// that contract for the realm being captured.
module(basename(import.meta.filename), function () {
  module('capture task', function () {
    test('mints the union of the wildcard grant and the runner row', async function (assert) {
      assert.expect(1);
      let authCall:
        | { userId: string; permissions: Record<string, unknown> }
        | undefined;

      await runCapture(
        makeTaskArgs({
          dbRows: [
            {
              username: '*',
              realm_url: REALM_URL,
              read: true,
              write: false,
              realm_owner: false,
            },
            {
              username: '@alice:localhost',
              realm_url: REALM_URL,
              read: false,
              write: true,
              realm_owner: false,
            },
          ],
          onCreatePrerenderAuth: (userId, permissions) => {
            authCall = { userId, permissions };
          },
        }),
      );

      assert.deepEqual(authCall, {
        userId: '@alice:localhost',
        permissions: { [REALM_URL]: ['read', 'write'] },
      });
    });

    const USERS_GRANT_ROWS = [
      {
        username: 'users',
        realm_url: REALM_URL,
        read: true,
        write: false,
        realm_owner: false,
      },
      {
        username: '@alice:localhost',
        realm_url: REALM_URL,
        read: false,
        write: true,
        realm_owner: false,
      },
    ];

    test('mints the union of the users grant for a runner with a Boxel account', async function (assert) {
      assert.expect(1);
      let authCall:
        | { userId: string; permissions: Record<string, unknown> }
        | undefined;

      await runCapture(
        makeTaskArgs({
          dbRows: USERS_GRANT_ROWS,
          accounts: ['@alice:localhost'],
          onCreatePrerenderAuth: (userId, permissions) => {
            authCall = { userId, permissions };
          },
        }),
      );

      assert.deepEqual(authCall, {
        userId: '@alice:localhost',
        permissions: { [REALM_URL]: ['read', 'write'] },
      });
    });

    test('withholds the users grant from a runner with no Boxel account', async function (assert) {
      assert.expect(1);
      let authCall:
        | { userId: string; permissions: Record<string, unknown> }
        | undefined;

      await runCapture(
        makeTaskArgs({
          dbRows: USERS_GRANT_ROWS,
          accounts: [],
          onCreatePrerenderAuth: (userId, permissions) => {
            authCall = { userId, permissions };
          },
        }),
      );

      assert.deepEqual(
        authCall,
        {
          userId: '@alice:localhost',
          permissions: { [REALM_URL]: ['write'] },
        },
        "only the runner's own row survives",
      );
    });

    test('captures for a runner whose only access is the wildcard grant', async function (assert) {
      assert.expect(2);
      let authCall:
        | { userId: string; permissions: Record<string, unknown> }
        | undefined;

      let result = await runCapture(
        makeTaskArgs({
          dbRows: [
            {
              username: '*',
              realm_url: REALM_URL,
              read: true,
              write: false,
              realm_owner: false,
            },
          ],
          onCreatePrerenderAuth: (userId, permissions) => {
            authCall = { userId, permissions };
          },
        }),
      );

      assert.strictEqual(result.status, 'ready');
      assert.deepEqual(authCall, {
        userId: '@alice:localhost',
        permissions: { [REALM_URL]: ['read'] },
      });
    });

    // A capture reuses a pooled prerender page, so it must tell the render route
    // which module timeline it belongs to or a page holding a superseded module
    // graph renders the old module and persists it under the new generation's
    // ledger key. The task threads the realm's committed `loader_epoch`; the
    // route resets the tab's loader when it differs.
    //
    // This pins the threading half only — that the task reads the epoch and puts
    // it on the render options. The reset half (a warm pooled tab dropping and
    // re-evaluating its module graph when the epoch it is handed changes) is the
    // shared render-route path, covered against the real pool by the
    // loader-reset-reason test in realm-server's prerendering-test; a capture
    // reaches it through the same `render.html` build as a visit.
    test('threads the realm loader epoch into the capture render options', async function (assert) {
      assert.expect(2);
      let renderArgs: any;

      let result = await runCapture(
        makeTaskArgs({
          dbRows: [
            {
              username: '*',
              realm_url: REALM_URL,
              read: true,
              write: false,
              realm_owner: false,
            },
          ],
          loaderEpoch: 'epoch-2',
          onPrerenderCapture: (args) => {
            renderArgs = args;
          },
        }),
      );

      assert.strictEqual(result.status, 'ready');
      assert.deepEqual(
        renderArgs?.renderOptions,
        { loaderEpoch: 'epoch-2' },
        'the capture carries the realm’s current loader epoch',
      );
    });

    // A file is captured the way indexing renders it: extracted through the
    // FileDef its extension maps to, then rendered from that resource.
    test('a file capture asks for the extract and render of its FileDef', async function (assert) {
      assert.expect(3);
      let renderArgs: any;

      let result = await runCapture(
        makeTaskArgs({
          dbRows: [
            {
              username: '*',
              realm_url: REALM_URL,
              read: true,
              write: false,
              realm_owner: false,
            },
          ],
          loaderEpoch: 'epoch-2',
          onPrerenderCapture: (args) => {
            renderArgs = args;
          },
        }),
        null,
        '@alice:localhost',
        { cardId: `${REALM_URL}brand/guide.html`, sourceKind: 'file' },
      );

      assert.strictEqual(result.status, 'ready');
      assert.strictEqual(renderArgs?.url, `${REALM_URL}brand/guide.html`);
      assert.deepEqual(
        renderArgs?.renderOptions,
        {
          loaderEpoch: 'epoch-2',
          fileExtract: true,
          fileRender: true,
          fileDefCodeRef: {
            module: '@cardstack/base/html-file-def',
            name: 'HtmlDef',
          },
        },
        'the render extracts and renders the file through the HTML FileDef',
      );
    });

    // A capture is something a reader asks for, so it draws what that reader may
    // see, whether it is answered only to them or persisted and served back to
    // them later.
    test("a capture renders on its requester's ordinary session, whether or not it persists", async function (assert) {
      assert.expect(2);
      let dbRows = [
        {
          username: '@alice:localhost',
          realm_url: REALM_URL,
          read: true,
          write: false,
          realm_owner: false,
        },
      ];
      let minted: { userId: string; opts?: PrerenderAuthOptions }[] = [];
      let taskArgs = makeTaskArgs({
        dbRows,
        onCreatePrerenderAuth: (userId, _permissions, opts) => {
          minted.push({ userId, opts });
        },
      });

      await runCapture(taskArgs, {
        realmURL: REALM_URL,
        sourceURL: CARD_ID.replace(/\.json$/, ''),
        captureSpecHash: 'spec-hash',
        sourceGeneration: 1,
        lane: 'on-demand',
      });
      await runCapture(taskArgs);

      assert.deepEqual(
        minted[0],
        { userId: '@alice:localhost', opts: undefined },
        "the persisting capture mints the requester's ordinary session",
      );
      assert.deepEqual(
        minted[1],
        { userId: '@alice:localhost', opts: undefined },
        'and so does one answered only to them',
      );
    });

    test('a capture for a reader who authenticated nobody renders with no session', async function (assert) {
      assert.expect(3);
      let minted = false;
      let renderAuth: string | undefined;
      let result = await runCapture(
        makeTaskArgs({
          dbRows: [
            {
              username: '*',
              realm_url: REALM_URL,
              read: true,
              write: false,
              realm_owner: false,
            },
          ],
          onCreatePrerenderAuth: () => {
            minted = true;
          },
          onPrerenderCapture: (args) => {
            renderAuth = args.auth;
          },
        }),
        null,
        ANONYMOUS_RENDER,
      );

      assert.strictEqual(result.status, 'ready');
      assert.false(minted, 'no session is minted for anyone');
      assert.strictEqual(
        renderAuth,
        '{}',
        'the render carries no session, so it reaches only what anyone may read',
      );
    });

    test('a capture for a reader who authenticated nobody is refused where anyone may not read', async function (assert) {
      assert.expect(2);
      let rendered = false;
      let result = await runCapture(
        makeTaskArgs({
          dbRows: [
            {
              username: '@alice:localhost',
              realm_url: REALM_URL,
              read: true,
              write: false,
              realm_owner: false,
            },
          ],
          onPrerenderCapture: () => {
            rendered = true;
          },
        }),
        null,
        ANONYMOUS_RENDER,
      );

      assert.strictEqual(result.status, 'error');
      assert.false(rendered, 'nothing renders');
    });

    test('refuses a runner with no access to the realm', async function (assert) {
      assert.expect(2);
      let mintedAuth = false;

      let result = await runCapture(
        makeTaskArgs({
          dbRows: [],
          onCreatePrerenderAuth: () => {
            mintedAuth = true;
          },
        }),
      );

      assert.strictEqual(result.status, 'error');
      assert.false(mintedAuth, 'does not mint a token for a runner it refuses');
    });
  });

  // An OAuth app's capture runs code the app may have written, so its tab
  // holds tab tokens the app's grant bounds, never the user's sessions
  // (ADR 021 §1.5).
  module('an OAuth app’s capture', function () {
    const ALICE_ROWS = [
      {
        username: '@alice:localhost',
        realm_url: REALM_URL,
        read: true,
        write: true,
        realm_owner: true,
      },
    ];
    const OAUTH = {
      user: '@alice:localhost',
      grantId: 'grant-1',
      scopes: ['boxel:read', 'boxel:write'],
    };

    function runOAuthCapture(
      taskArgs: TaskArgs,
      {
        runAs = oauthCaptureReader('@alice:localhost'),
        oauth = OAUTH as typeof OAUTH | null,
      } = {},
    ) {
      return capture(taskArgs)({
        realmURL: REALM_URL,
        runAs,
        oauth,
        cardId: CARD_ID,
        sourceKind: 'card',
        format: 'isolated',
        captureSpec: null,
        persist: null,
        surface: 'post',
        loggingCorrelationId: null,
        jobInfo: { id: 1 } as any,
      } as any);
    }

    test('renders with read-only tab tokens for the grant, never the user’s sessions', async function (assert) {
      let minted: Parameters<CreateOAuthTabAuth>[0] | undefined;
      let sessionsMinted = false;
      let renderedWith: string | undefined;
      let taskArgs = makeTaskArgs({
        dbRows: ALICE_ROWS,
        onCreatePrerenderAuth: () => {
          sessionsMinted = true;
        },
        onPrerenderCapture: (args) => {
          renderedWith = args.auth;
        },
      });
      taskArgs.createOAuthTabAuth = (args) => {
        minted = args;
        return 'tab-tokens';
      };

      let result = await runOAuthCapture(taskArgs);

      assert.strictEqual(result.status, 'ready');
      assert.false(sessionsMinted, 'no session is minted for the user');
      assert.strictEqual(renderedWith, 'tab-tokens');
      assert.strictEqual(minted?.userId, '@alice:localhost');
      assert.strictEqual(minted?.grantId, 'grant-1');
      assert.deepEqual(minted?.scopes, ['boxel:read', 'boxel:write']);
      assert.strictEqual(minted?.purpose, 'capture');
      assert.strictEqual(
        minted?.permissionCeiling,
        'read',
        'a capture only reads, whatever the grant allows',
      );
    });

    test('an /mcp app’s names /mcp in its tab tokens', async function (assert) {
      const MCP = 'http://localhost:4201/mcp';
      const BOXEL_API = 'http://localhost:4201';
      const SEED = 'capture-task-test-seed';
      let minted: Parameters<CreateOAuthTabAuth>[0] | undefined;
      let renderedWith: string | undefined;
      let taskArgs = makeTaskArgs({
        dbRows: ALICE_ROWS,
        onPrerenderCapture: (args) => {
          renderedWith = args.auth;
        },
      });
      let createOAuthTabAuth = buildCreateOAuthTabAuth(SEED);
      taskArgs.createOAuthTabAuth = (args) => {
        minted = args;
        return createOAuthTabAuth(args);
      };

      let result = await runOAuthCapture(taskArgs, {
        oauth: { ...OAUTH, resource: MCP } as typeof OAUTH,
      });

      assert.strictEqual(result.status, 'ready');
      assert.strictEqual(minted?.resource, MCP);
      assert.strictEqual(minted?.purpose, 'capture');
      let sessions = JSON.parse(renderedWith!) as Record<string, string>;
      let verified = verifyOAuthTabToken(sessions[REALM_URL], SEED, BOXEL_API);
      assert.true(verified.ok, 'the realm’s tab token verifies');
      assert.strictEqual(
        verified.ok ? verified.context.resource : undefined,
        MCP,
        'it names /mcp, whose grant the realm checks it against',
      );
    });

    test('one queued before captures named a resource mints tokens naming none, which read as the Boxel API', async function (assert) {
      const BOXEL_API = 'http://localhost:4201';
      const SEED = 'capture-task-test-seed';
      let minted: Parameters<CreateOAuthTabAuth>[0] | undefined;
      let renderedWith: string | undefined;
      let taskArgs = makeTaskArgs({
        dbRows: ALICE_ROWS,
        onPrerenderCapture: (args) => {
          renderedWith = args.auth;
        },
      });
      let createOAuthTabAuth = buildCreateOAuthTabAuth(SEED);
      taskArgs.createOAuthTabAuth = (args) => {
        minted = args;
        return createOAuthTabAuth(args);
      };

      let result = await runOAuthCapture(taskArgs);

      assert.strictEqual(result.status, 'ready');
      assert.strictEqual(minted?.resource, undefined);
      let sessions = JSON.parse(renderedWith!) as Record<string, string>;
      let verified = verifyOAuthTabToken(sessions[REALM_URL], SEED, BOXEL_API);
      assert.strictEqual(
        verified.ok ? verified.context.resource : undefined,
        BOXEL_API,
      );
    });

    test('is refused by a worker that can’t mint tab tokens', async function (assert) {
      let sessionsMinted = false;
      let rendered = false;
      let result = await runOAuthCapture(
        makeTaskArgs({
          dbRows: ALICE_ROWS,
          onCreatePrerenderAuth: () => {
            sessionsMinted = true;
          },
          onPrerenderCapture: () => {
            rendered = true;
          },
        }),
      );

      assert.strictEqual(result.status, 'error');
      assert.false(sessionsMinted, 'no session is minted for the user');
      assert.false(rendered, 'nothing renders');
    });

    test('is refused when its reader and its grant disagree', async function (assert) {
      let rendered = false;
      let taskArgs = makeTaskArgs({
        dbRows: ALICE_ROWS,
        onPrerenderCapture: () => {
          rendered = true;
        },
      });
      taskArgs.createOAuthTabAuth = () => 'tab-tokens';

      let asTheUser = await runOAuthCapture(taskArgs, {
        runAs: '@alice:localhost',
      });
      assert.strictEqual(
        asTheUser.status,
        'error',
        'a grant is never rendered under the user’s own reader',
      );
      let withoutGrant = await runOAuthCapture(taskArgs, { oauth: null });
      assert.strictEqual(
        withoutGrant.status,
        'error',
        'an OAuth reader is never rendered without its grant',
      );
      assert.false(rendered, 'nothing renders');
    });
  });
});
