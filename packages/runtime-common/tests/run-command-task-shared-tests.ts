import type {
  DBAdapter,
  ExecuteOptions,
  Prerenderer,
  QueuePublisher,
  RunCommandResponse,
} from '../index.ts';
import type { SharedTests } from '../helpers/index.ts';
import type { TaskArgs } from '../tasks/index.ts';
import { runCommand } from '../tasks/run-command.ts';

// `rows` answer the permission queries, held to the realm a query names. A
// `users` grant asks the `users` table whether the runner holds a Boxel
// account, answered from `accounts`.
function makeDBAdapter(
  rows: Record<string, unknown>[],
  accounts: string[] = [],
  assertion?: (sql: string, opts?: ExecuteOptions) => void,
): DBAdapter {
  return {
    kind: 'pg',
    notify: async () => {},
    isClosed: false,
    execute: async (sql: string, opts?: ExecuteOptions) => {
      assertion?.(sql, opts);
      if (/SELECT EXISTS \(SELECT 1 FROM users/i.test(sql)) {
        return [
          { user_exists: accounts.includes(String(opts?.bind?.[0])) },
        ] as any;
      }
      let realmURL = opts?.bind?.[0];
      if (/WHERE realm_url IN \(/i.test(sql)) {
        let named = new Set<unknown>(opts?.bind ?? []);
        return rows.filter((row) => named.has(row.realm_url)) as any;
      }
      if (/WHERE realm_url =/i.test(sql) && typeof realmURL === 'string') {
        return rows.filter((row) => row.realm_url === realmURL) as any;
      }
      return rows as any;
    },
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
  accounts,
  prerenderResult,
  onRunCommand,
  onCreatePrerenderAuth,
  onReportStatus,
}: {
  dbRows: Record<string, unknown>[];
  // The ids that hold a Boxel account, for a realm with a `users` grant.
  accounts?: string[];
  prerenderResult?: RunCommandResponse;
  onRunCommand?: (args: {
    userId: string;
    auth: string;
    command: string;
    commandInput?: Record<string, any> | null;
  }) => void;
  onCreatePrerenderAuth?: (
    userId: string,
    permissions: Record<string, any>,
  ) => void;
  onReportStatus?: (status: 'start' | 'finish') => void;
}): TaskArgs {
  let prerenderer: Prerenderer = {
    prerenderModule: async () => {
      throw new Error('not used');
    },
    prerenderVisit: async () => {
      throw new Error('not used');
    },
    runCommand: async (args) => {
      onRunCommand?.(args);
      return prerenderResult ?? { status: 'ready', cardResultString: '{}' };
    },
  };

  return {
    dbAdapter: makeDBAdapter(dbRows, accounts),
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
    createPrerenderAuth: (userId, permissions) => {
      onCreatePrerenderAuth?.(userId, permissions);
      return 'signed-auth-token';
    },
    reportStatus: (_jobInfo, status) => onReportStatus?.(status),
  };
}

const tests = Object.freeze({
  'returns error when runAs has no realm permissions': async (assert) => {
    assert.expect(4);
    let statuses: Array<'start' | 'finish'> = [];
    let ranPrerender = false;

    let task = runCommand(
      makeTaskArgs({
        dbRows: [],
        onRunCommand: () => {
          ranPrerender = true;
        },
        onReportStatus: (status) => statuses.push(status),
      }),
    );

    let result = await task({
      realmURL: 'http://localhost:4201/experiments',
      realmUsername: '@alice:localhost',
      runAs: '@alice:localhost',
      command: '@cardstack/boxel-host/commands/show-card/default',
      commandInput: {},
      realms: null,
      dedupeKey: null,
      jobInfo: { id: 1 } as any,
    });

    assert.strictEqual(result.status, 'error');
    assert.true(
      result.error?.includes('does not have permissions in'),
      'contains permission error message',
    );
    assert.false(ranPrerender, 'does not call prerenderer');
    assert.deepEqual(statuses, ['start', 'finish'], 'reports start/finish');
  },

  'returns error when command specifier is invalid': async (assert) => {
    assert.expect(3);
    let statuses: Array<'start' | 'finish'> = [];
    let ranPrerender = false;

    let task = runCommand(
      makeTaskArgs({
        dbRows: [
          {
            username: '@alice:localhost',
            realm_url: 'http://localhost:4201/experiments/',
            read: true,
            write: true,
            realm_owner: false,
          },
        ],
        onRunCommand: () => {
          ranPrerender = true;
        },
        onReportStatus: (status) => statuses.push(status),
      }),
    );

    let result = await task({
      realmURL: 'http://localhost:4201/experiments/',
      realmUsername: '@alice:localhost',
      runAs: '@alice:localhost',
      command: '   ',
      commandInput: {},
      realms: null,
      dedupeKey: null,
      jobInfo: { id: 2 } as any,
    });

    assert.strictEqual(result.status, 'error');
    assert.false(ranPrerender, 'does not call prerenderer for invalid command');
    assert.deepEqual(statuses, ['start', 'finish'], 'reports start/finish');
  },

  'normalizes legacy /commands URL and defaults export name': async (
    assert,
  ) => {
    assert.expect(4);
    let prerenderCall:
      | {
          userId: string;
          auth: string;
          command: string;
          commandInput?: Record<string, any> | null;
        }
      | undefined;
    let authCall:
      | { userId: string; permissions: Record<string, unknown> }
      | undefined;

    let task = runCommand(
      makeTaskArgs({
        dbRows: [
          {
            username: '@alice:localhost',
            realm_url: 'http://localhost:4201/experiments/',
            read: true,
            write: true,
            realm_owner: false,
          },
        ],
        onRunCommand: (args) => {
          prerenderCall = args;
        },
        onCreatePrerenderAuth: (userId, permissions) => {
          authCall = { userId, permissions };
        },
        prerenderResult: { status: 'ready', cardResultString: '{"ok":true}' },
      }),
    );

    let result = await task({
      realmURL: 'http://localhost:4201/experiments',
      realmUsername: '@alice:localhost',
      runAs: '@alice',
      command: 'http://localhost:4200/commands/create-submission',
      commandInput: null,
      realms: null,
      dedupeKey: null,
      jobInfo: { id: 3 } as any,
    });

    assert.strictEqual(result.status, 'ready');
    assert.deepEqual(authCall, {
      userId: '@alice:localhost',
      permissions: { 'http://localhost:4201/experiments/': ['read', 'write'] },
    });
    assert.strictEqual(
      prerenderCall?.command,
      'http://localhost:4201/experiments/commands/create-submission/default',
      'legacy command URL is normalized to realm-local default export',
    );
    assert.strictEqual(
      prerenderCall?.commandInput,
      undefined,
      'null commandInput is converted to undefined',
    );
  },

  'passes scoped command through unchanged': async (assert) => {
    assert.expect(2);
    let prerenderCall:
      | {
          userId: string;
          auth: string;
          command: string;
          commandInput?: Record<string, any> | null;
        }
      | undefined;

    let task = runCommand(
      makeTaskArgs({
        dbRows: [
          {
            username: '@alice:localhost',
            realm_url: 'http://localhost:4201/experiments/',
            read: true,
            write: true,
            realm_owner: false,
          },
        ],
        onRunCommand: (args) => {
          prerenderCall = args;
        },
      }),
    );

    await task({
      realmURL: 'http://localhost:4201/experiments/',
      realmUsername: '@alice:localhost',
      runAs: '@alice:localhost',
      command: '@cardstack/catalog/commands/create-submission/default',
      commandInput: { listingId: 'http://localhost:4201/catalog/AppListing/1' },
      realms: null,
      dedupeKey: null,
      jobInfo: { id: 4 } as any,
    });

    assert.strictEqual(
      prerenderCall?.command,
      '@cardstack/catalog/commands/create-submission/default',
    );
    assert.deepEqual(prerenderCall?.commandInput, {
      listingId: 'http://localhost:4201/catalog/AppListing/1',
      accessibleRealms: ['http://localhost:4201/experiments/'],
    });
  },
  // The realm verifies a session token by comparing its permissions claim
  // against the union of the realm's `users` and `*` grants with the runner's
  // own row, and rejects any difference as a PermissionMismatch. These cover
  // the mint side of that contract.
  'mints the union of the wildcard grant and the runner row': async (
    assert,
  ) => {
    assert.expect(1);
    let authCall:
      | { userId: string; permissions: Record<string, unknown> }
      | undefined;

    let task = runCommand(
      makeTaskArgs({
        dbRows: [
          {
            username: '*',
            realm_url: 'http://localhost:4201/experiments/',
            read: true,
            write: false,
            realm_owner: false,
          },
          {
            username: '@alice:localhost',
            realm_url: 'http://localhost:4201/experiments/',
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

    await task({
      realmURL: 'http://localhost:4201/experiments/',
      realmUsername: '@alice:localhost',
      runAs: '@alice:localhost',
      command: '@cardstack/catalog/commands/noop/default',
      commandInput: {},
      realms: null,
      dedupeKey: null,
      jobInfo: { id: 5 } as any,
    });

    assert.deepEqual(authCall, {
      userId: '@alice:localhost',
      permissions: {
        'http://localhost:4201/experiments/': ['read', 'write'],
      },
    });
  },

  'mints the union of the users grant for a runner with a Boxel account':
    async (assert) => {
      assert.expect(1);
      let authCall:
        | { userId: string; permissions: Record<string, unknown> }
        | undefined;

      let task = runCommand(
        makeTaskArgs({
          dbRows: [
            {
              username: 'users',
              realm_url: 'http://localhost:4201/experiments/',
              read: true,
              write: false,
              realm_owner: false,
            },
            {
              username: '@alice:localhost',
              realm_url: 'http://localhost:4201/experiments/',
              read: false,
              write: true,
              realm_owner: false,
            },
          ],
          accounts: ['@alice:localhost'],
          onCreatePrerenderAuth: (userId, permissions) => {
            authCall = { userId, permissions };
          },
        }),
      );

      await task({
        realmURL: 'http://localhost:4201/experiments/',
        realmUsername: '@alice:localhost',
        runAs: '@alice:localhost',
        command: '@cardstack/catalog/commands/noop/default',
        commandInput: {},
        realms: null,
        dedupeKey: null,
        jobInfo: { id: 6 } as any,
      });

      assert.deepEqual(authCall, {
        userId: '@alice:localhost',
        permissions: {
          'http://localhost:4201/experiments/': ['read', 'write'],
        },
      });
    },

  'runs for a runner whose only access is the wildcard grant': async (
    assert,
  ) => {
    assert.expect(2);
    let authCall:
      | { userId: string; permissions: Record<string, unknown> }
      | undefined;

    let task = runCommand(
      makeTaskArgs({
        dbRows: [
          {
            username: '*',
            realm_url: 'http://localhost:4201/experiments/',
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

    let result = await task({
      realmURL: 'http://localhost:4201/experiments/',
      realmUsername: '@alice:localhost',
      runAs: '@alice:localhost',
      command: '@cardstack/catalog/commands/noop/default',
      commandInput: {},
      realms: null,
      dedupeKey: null,
      jobInfo: { id: 7 } as any,
    });

    assert.strictEqual(result.status, 'ready');
    assert.deepEqual(authCall, {
      userId: '@alice:localhost',
      permissions: {
        'http://localhost:4201/experiments/': ['read'],
      },
    });
  },

  // The command's modules run as page code that can read every session its
  // tab holds, so the tab holds one only for the realm the command runs
  // against and the realms its caller named.
  'holds a session only for its own realm, not every realm the runner can reach':
    async (assert) => {
      assert.expect(2);
      let authCall:
        | { userId: string; permissions: Record<string, unknown> }
        | undefined;
      let prerenderCall: { commandInput?: Record<string, any> | null } = {};

      let task = runCommand(
        makeTaskArgs({
          dbRows: [
            {
              username: '@alice:localhost',
              realm_url: 'http://localhost:4201/experiments/',
              read: true,
              write: true,
              realm_owner: false,
            },
            {
              username: '@alice:localhost',
              realm_url: 'http://localhost:4201/alice-private/',
              read: true,
              write: true,
              realm_owner: true,
            },
          ],
          onCreatePrerenderAuth: (userId, permissions) => {
            authCall = { userId, permissions };
          },
          onRunCommand: (args) => {
            prerenderCall = args;
          },
        }),
      );

      await task({
        realmURL: 'http://localhost:4201/experiments/',
        realmUsername: '@alice:localhost',
        runAs: '@alice:localhost',
        command: '@cardstack/catalog/commands/noop/default',
        commandInput: {},
        realms: null,
        dedupeKey: null,
        jobInfo: { id: 8 } as any,
      });

      assert.deepEqual(authCall?.permissions, {
        'http://localhost:4201/experiments/': ['read', 'write'],
      });
      assert.deepEqual(prerenderCall.commandInput?.accessibleRealms, [
        'http://localhost:4201/experiments/',
      ]);
    },

  'holds a session for each realm its caller names': async (assert) => {
    assert.expect(2);
    let authCall:
      | { userId: string; permissions: Record<string, unknown> }
      | undefined;
    let prerenderCall: { commandInput?: Record<string, any> | null } = {};

    let task = runCommand(
      makeTaskArgs({
        dbRows: [
          {
            username: '@alice:localhost',
            realm_url: 'http://localhost:4201/experiments/',
            read: true,
            write: true,
            realm_owner: false,
          },
          {
            username: '@alice:localhost',
            realm_url: 'http://localhost:4201/alice-private/',
            read: true,
            write: false,
            realm_owner: false,
          },
          {
            username: '@alice:localhost',
            realm_url: 'http://localhost:4201/alice-other/',
            read: true,
            write: true,
            realm_owner: true,
          },
        ],
        onCreatePrerenderAuth: (userId, permissions) => {
          authCall = { userId, permissions };
        },
        onRunCommand: (args) => {
          prerenderCall = args;
        },
      }),
    );

    await task({
      realmURL: 'http://localhost:4201/experiments/',
      realmUsername: '@alice:localhost',
      runAs: '@alice:localhost',
      command: '@cardstack/catalog/commands/noop/default',
      commandInput: {},
      // Named without its trailing slash, and the command's own realm again.
      realms: [
        'http://localhost:4201/alice-private',
        'http://localhost:4201/experiments/',
      ],
      dedupeKey: null,
      jobInfo: { id: 9 } as any,
    });

    assert.deepEqual(authCall?.permissions, {
      'http://localhost:4201/experiments/': ['read', 'write'],
      'http://localhost:4201/alice-private/': ['read'],
    });
    assert.deepEqual(prerenderCall.commandInput?.accessibleRealms, [
      'http://localhost:4201/experiments/',
      'http://localhost:4201/alice-private/',
    ]);
  },

  'refuses a named realm the runner has no permissions in, naming it': async (
    assert,
  ) => {
    assert.expect(3);
    let ranPrerender = false;

    let task = runCommand(
      makeTaskArgs({
        dbRows: [
          {
            username: '@alice:localhost',
            realm_url: 'http://localhost:4201/experiments/',
            read: true,
            write: true,
            realm_owner: false,
          },
          {
            username: '@bob:localhost',
            realm_url: 'http://localhost:4201/bob-private/',
            read: true,
            write: true,
            realm_owner: true,
          },
        ],
        onRunCommand: () => {
          ranPrerender = true;
        },
      }),
    );

    let result = await task({
      realmURL: 'http://localhost:4201/experiments/',
      realmUsername: '@alice:localhost',
      runAs: '@alice:localhost',
      command: '@cardstack/catalog/commands/noop/default',
      commandInput: {},
      realms: ['http://localhost:4201/bob-private/'],
      dedupeKey: null,
      jobInfo: { id: 10 } as any,
    });

    assert.strictEqual(result.status, 'error');
    assert.true(
      result.error?.includes('http://localhost:4201/bob-private/'),
      `the error names the realm: ${result.error}`,
    );
    assert.false(ranPrerender, 'the command never ran');
  },
  'holds a session for the realm its command module is served from': async (
    assert,
  ) => {
    assert.expect(1);
    let authCall:
      | { userId: string; permissions: Record<string, unknown> }
      | undefined;

    let task = runCommand(
      makeTaskArgs({
        dbRows: [
          {
            username: '@alice:localhost',
            realm_url: 'http://localhost:4201/experiments/',
            read: true,
            write: true,
            realm_owner: false,
          },
          {
            username: '@alice:localhost',
            realm_url: 'http://localhost:4201/alice-tools/',
            read: true,
            write: false,
            realm_owner: false,
          },
          {
            username: '@alice:localhost',
            realm_url: 'http://localhost:4201/alice-private/',
            read: true,
            write: true,
            realm_owner: true,
          },
        ],
        onCreatePrerenderAuth: (userId, permissions) => {
          authCall = { userId, permissions };
        },
      }),
    );

    await task({
      realmURL: 'http://localhost:4201/experiments/',
      realmUsername: '@alice:localhost',
      runAs: '@alice:localhost',
      command: 'http://localhost:4201/alice-tools/commands/tidy/default',
      commandInput: {},
      realms: null,
      dedupeKey: null,
      jobInfo: { id: 11 } as any,
    });

    assert.deepEqual(authCall?.permissions, {
      'http://localhost:4201/experiments/': ['read', 'write'],
      'http://localhost:4201/alice-tools/': ['read'],
    });
  },

  'holds a session for the innermost realm its command module is served from':
    async (assert) => {
      assert.expect(1);
      let authCall:
        | { userId: string; permissions: Record<string, unknown> }
        | undefined;

      let task = runCommand(
        makeTaskArgs({
          dbRows: [
            {
              username: '@alice:localhost',
              realm_url: 'http://localhost:4201/experiments/',
              read: true,
              write: true,
              realm_owner: false,
            },
            {
              username: '@alice:localhost',
              realm_url: 'http://localhost:4201/alice-tools/',
              read: true,
              write: true,
              realm_owner: true,
            },
            {
              username: '@alice:localhost',
              realm_url: 'http://localhost:4201/alice-tools/inner/',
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

      await task({
        realmURL: 'http://localhost:4201/experiments/',
        realmUsername: '@alice:localhost',
        runAs: '@alice:localhost',
        command:
          'http://localhost:4201/alice-tools/inner/commands/tidy/default',
        commandInput: {},
        realms: null,
        dedupeKey: null,
        jobInfo: { id: 12 } as any,
      });

      assert.deepEqual(
        authCall?.permissions,
        {
          'http://localhost:4201/experiments/': ['read', 'write'],
          'http://localhost:4201/alice-tools/inner/': ['read'],
        },
        'the realm nested inside another serves the module',
      );
    },
  'refuses a command that names too many realms': async (assert) => {
    assert.expect(2);
    let ranPrerender = false;

    let task = runCommand(
      makeTaskArgs({
        dbRows: [
          {
            username: '@alice:localhost',
            realm_url: 'http://localhost:4201/experiments/',
            read: true,
            write: true,
            realm_owner: false,
          },
        ],
        onRunCommand: () => {
          ranPrerender = true;
        },
      }),
    );

    let result = await task({
      realmURL: 'http://localhost:4201/experiments/',
      realmUsername: '@alice:localhost',
      runAs: '@alice:localhost',
      command: '@cardstack/catalog/commands/noop/default',
      commandInput: {},
      realms: Array.from(
        { length: 33 },
        (_, i) => `http://localhost:4201/realm-${i}/`,
      ),
      dedupeKey: null,
      jobInfo: { id: 12 } as any,
    });

    assert.strictEqual(result.status, 'error');
    assert.false(ranPrerender, 'the command never ran');
  },
  'leaves out a named realm this realm server does not serve': async (
    assert,
  ) => {
    assert.expect(2);
    let authCall:
      | { userId: string; permissions: Record<string, unknown> }
      | undefined;
    let prerenderCall: { commandInput?: Record<string, any> | null } = {};

    let task = runCommand(
      makeTaskArgs({
        dbRows: [
          {
            username: '@alice:localhost',
            realm_url: 'http://localhost:4201/experiments/',
            read: true,
            write: true,
            realm_owner: false,
          },
        ],
        onCreatePrerenderAuth: (userId, permissions) => {
          authCall = { userId, permissions };
        },
        onRunCommand: (args) => {
          prerenderCall = args;
        },
      }),
    );

    await task({
      realmURL: 'http://localhost:4201/experiments/',
      realmUsername: '@alice:localhost',
      runAs: '@alice:localhost',
      command: '@cardstack/catalog/commands/noop/default',
      commandInput: {},
      realms: ['https://elsewhere.example/public/'],
      dedupeKey: null,
      jobInfo: { id: 13 } as any,
    });

    assert.deepEqual(authCall?.permissions, {
      'http://localhost:4201/experiments/': ['read', 'write'],
    });
    assert.deepEqual(prerenderCall.commandInput?.accessibleRealms, [
      'http://localhost:4201/experiments/',
    ]);
  },
} as SharedTests<{}>);

export default tests;
