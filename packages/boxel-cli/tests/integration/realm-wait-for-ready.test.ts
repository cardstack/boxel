import '../helpers/setup-realm-server.ts';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  startTestRealmServer,
  stopTestRealmServer,
  createTestHome,
  getTestDbAdapter,
  setupTestProfile,
  TEST_REALM_SERVER_URL,
  TEST_USERNAME,
} from '../helpers/integration.ts';
import { runBoxel } from '../helpers/run-boxel.ts';

// Drives `boxel realm wait-for-ready --realm <url>` as a subprocess. The
// command polls the realm's `_readiness-check` endpoint until it responds
// OK or the `--timeout` elapses, exiting 0 when ready and 1 (with the
// reason on stderr) otherwise.

let home: string;
let cleanupProfile: () => void;
let realmUrl: string;
let failedRealmUrl: string;

beforeAll(async () => {
  realmUrl = `${TEST_REALM_SERVER_URL}/test/`;
  failedRealmUrl = `${TEST_REALM_SERVER_URL}/failed/`;
  let permissions = {
    '*': ['read', 'write'],
    [`@${TEST_USERNAME}:localhost`]: ['read', 'write', 'realm-owner'],
  };
  await startTestRealmServer({
    realms: [
      { realmURL: new URL(realmUrl), permissions },
      { realmURL: new URL(failedRealmUrl), permissions },
    ],
  });
  let testHome = createTestHome();
  home = testHome.home;
  cleanupProfile = testHome.cleanup;
  await setupTestProfile(testHome.profileManager);
});

afterAll(async () => {
  cleanupProfile?.();
  await stopTestRealmServer();
});

describe('realm wait-for-ready (integration)', () => {
  it('returns ready for a running realm', async () => {
    let res = await runBoxel(
      ['realm', 'wait-for-ready', '--realm', realmUrl, '--timeout', '5000'],
      { home },
    );
    expect(res.ok, res.stderr).toBe(true);
  });

  it('stops at once with the reason when the realm index failed', async () => {
    // The state the realm server reports as `index-failed`: no full index
    // built and the realm's newest boot index job rejected.
    let db = getTestDbAdapter()!;
    await db.execute(
      `UPDATE realm_generations SET full_index_built = false WHERE realm_url = $1`,
      { bind: [failedRealmUrl] },
    );
    await db.execute(
      `INSERT INTO jobs (job_type, concurrency_group, args, status, result, timeout, priority)
       VALUES ('from-scratch-index', $1, $2, 'rejected', $3, 3600, 10)`,
      {
        bind: [
          `indexing:${failedRealmUrl}`,
          JSON.stringify({ realmURL: failedRealmUrl }),
          JSON.stringify({ message: 'the index ran out of memory' }),
        ],
      },
    );

    let startedAt = Date.now();
    let res = await runBoxel(
      [
        'realm',
        'wait-for-ready',
        '--realm',
        failedRealmUrl,
        '--timeout',
        '30000',
      ],
      { home },
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("waiting won't fix it");
    expect(res.stderr).toContain('the index ran out of memory');
    expect(res.stderr).not.toContain('not ready after');
    expect(Date.now() - startedAt).toBeLessThan(15_000);
  });

  it('returns not ready when realm URL is unreachable', async () => {
    let res = await runBoxel(
      [
        'realm',
        'wait-for-ready',
        '--realm',
        'http://127.0.0.1:1/fake/',
        '--timeout',
        '500',
      ],
      { home },
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain('not ready after');
  });

  it('returns an error when no active profile', async () => {
    let emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-empty-'));
    try {
      let res = await runBoxel(
        ['realm', 'wait-for-ready', '--realm', realmUrl],
        {
          home: emptyHome,
        },
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain('No active profile');
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });
});
