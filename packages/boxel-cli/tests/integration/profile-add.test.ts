import '../helpers/setup-realm-server.ts';
import * as fs from 'fs';
import * as os from 'os';
import { join } from 'path';
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from 'vitest';
import {
  startTestRealmServer,
  stopTestRealmServer,
  TEST_REALM_SERVER_URL,
  TEST_USERNAME,
  TEST_PASSWORD,
  matrixURL,
} from '../helpers/integration.ts';
import { runBoxel } from '../helpers/run-boxel.ts';

const realmServerUrl = `${TEST_REALM_SERVER_URL}/`;
const matrixId = `@${TEST_USERNAME}:localhost`;

beforeAll(async () => {
  // startTestRealmServer registers TEST_USERNAME in Synapse by default,
  // which is what `boxel profile add -u` with BOXEL_PASSWORD signs in as.
  await startTestRealmServer();
});

afterAll(async () => {
  await stopTestRealmServer();
});

// These tests drive the built CLI as a subprocess through the shared
// runBoxel harness (which selects the binary via BOXEL_CLI_BIN) and
// exercise the happy-path `profile add` flow that CS-10725 made
// network-bound. They moved here from tests/smoke.test.ts so they can
// hit the dockerised Synapse + realm-server rather than the public
// internet.
describe('boxel profile add (integration, subprocess)', () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(join(os.tmpdir(), 'boxel-cli-profile-add-int-'));
  });

  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  // Drive `boxel profile add` with the shared HOME + BOXEL_PASSWORD env
  // and any caller-supplied flags. Tests opt in to BOXEL_ENVIRONMENT etc.
  // via extraEnv. All invocations point at the in-process Synapse + realm
  // server unless the test overrides --matrix-url / --realm-server-url.
  // runBoxel strips the parent env's BOXEL_* vars, so extraEnv is the only
  // source of those for the subprocess. Fails the test if the command
  // exits non-zero (the successful-add precondition every caller relies on).
  const run = async (args: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
    let res = await runBoxel(['profile', 'add', ...args], {
      home: tmpHome,
      env: { BOXEL_PASSWORD: TEST_PASSWORD, ...extraEnv },
    });
    expect(res.ok, res.stderr).toBe(true);
    return res.stdout;
  };

  const readProfiles = () =>
    JSON.parse(
      fs.readFileSync(join(tmpHome, '.boxel-cli', 'profiles.json'), 'utf8'),
    );

  it('--quiet silences the success line and still writes the profile', async () => {
    // End-to-end check that `--quiet` (a global flag, so it comes before
    // `profile`) swallows the "Profile created" line while the on-disk
    // side-effect still happens.
    const res = await runBoxel(
      [
        '--quiet',
        'profile',
        'add',
        '-u',
        matrixId,
        '-m',
        matrixURL.href,
        '-r',
        realmServerUrl,
      ],
      { home: tmpHome, env: { BOXEL_PASSWORD: TEST_PASSWORD } },
    );
    expect(res.ok, res.stderr).toBe(true);
    expect(res.stdout).toBe('');
    expect(fs.existsSync(join(tmpHome, '.boxel-cli', 'profiles.json'))).toBe(
      true,
    );
  });

  it('emits the "Profile created" line normally without --quiet', async () => {
    const stdout = await run([
      '-u',
      matrixId,
      '-m',
      matrixURL.href,
      '-r',
      realmServerUrl,
    ]);
    expect(stdout).toMatch(/Profile created/);
  });

  it('saves a password profile, keeping no Matrix token and no password', async () => {
    await run(['-u', matrixId, '-m', matrixURL.href, '-r', realmServerUrl]);

    const config = readProfiles();
    const profile = config.profiles[matrixId];
    expect(profile).toMatchObject({
      matrixUrl: matrixURL.href,
      realmServerUrl,
      matrixUserId: matrixId,
      passwordFromEnv: true,
    });
    expect(profile.realmServerToken).toEqual(expect.any(String));
    expect(profile.matrixAccessToken).toBeUndefined();
    expect(profile.matrixDeviceId).toBeUndefined();
    expect(profile.password).toBeUndefined();
    expect(JSON.stringify(config)).not.toContain(TEST_PASSWORD);
  });

  it('refuses -u without a password in the environment, saving nothing', async () => {
    let res = await runBoxel(
      [
        'profile',
        'add',
        '-u',
        matrixId,
        '-m',
        matrixURL.href,
        '-r',
        realmServerUrl,
      ],
      { home: tmpHome, env: { BOXEL_PASSWORD: '', MATRIX_PASSWORD: '' } },
    );

    expect(res.ok).toBe(false);
    expect(res.stderr).toContain('BOXEL_PASSWORD');
    expect(fs.existsSync(join(tmpHome, '.boxel-cli', 'profiles.json'))).toBe(
      false,
    );
  });

  it('trims whitespace from URL flag values', async () => {
    await run([
      '-u',
      matrixId,
      '-m',
      `  ${matrixURL.href}  `,
      '-r',
      `  ${realmServerUrl}  `,
    ]);

    const config = readProfiles();
    expect(config.profiles[matrixId]).toMatchObject({
      matrixUrl: matrixURL.href,
      realmServerUrl,
    });
  });

  it('lets --matrix-url and --realm-server-url override BOXEL_ENVIRONMENT', async () => {
    // BOXEL_ENVIRONMENT would normally derive
    // http://matrix.cs-10998-foo.localhost — explicit flags must win.
    await run(['-u', matrixId, '-m', matrixURL.href, '-r', realmServerUrl], {
      BOXEL_ENVIRONMENT: 'cs-10998-foo',
    });

    const config = readProfiles();
    expect(config.profiles[matrixId]).toMatchObject({
      matrixUrl: matrixURL.href,
      realmServerUrl,
    });
  });

  it('ignores an invalid BOXEL_ENVIRONMENT when both URL flags are supplied', async () => {
    // If both URLs are explicit, BOXEL_ENVIRONMENT is never consulted —
    // even a value that would normally exit 1 (slugifies to empty) must
    // not block the command.
    await run(['-u', matrixId, '-m', matrixURL.href, '-r', realmServerUrl], {
      BOXEL_ENVIRONMENT: '!!!',
    });

    const config = readProfiles();
    expect(config.profiles[matrixId]).toMatchObject({
      matrixUrl: matrixURL.href,
      realmServerUrl,
    });
  });

  // Synapse answers 200 for a token that is signed in, and 401 for one that
  // has been signed out.
  const whoamiStatus = async (accessToken: string) =>
    (
      await fetch(new URL('_matrix/client/v3/account/whoami', matrixURL), {
        headers: { Authorization: `Bearer ${accessToken}` },
      })
    ).status;

  // A Matrix sign-in made here, apart from the CLI, to look at the account.
  const signIn = async (): Promise<{
    accessToken: string;
    deviceId: string;
  }> => {
    let response = await fetch(new URL('_matrix/client/v3/login', matrixURL), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'm.login.password',
        identifier: { type: 'm.id.user', user: TEST_USERNAME },
        password: TEST_PASSWORD,
      }),
    });
    expect(response.status).toBe(200);
    let body = await response.json();
    return { accessToken: body.access_token, deviceId: body.device_id };
  };

  const devices = async (accessToken: string): Promise<string[]> => {
    let response = await fetch(
      new URL('_matrix/client/v3/devices', matrixURL),
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    );
    let body = await response.json();
    return body.devices.map((d: { device_id: string }) => d.device_id).sort();
  };

  it('signs in to Matrix only while the command runs', async () => {
    let own = await signIn();
    try {
      let before = await devices(own.accessToken);

      await run(['-u', matrixId, '-m', matrixURL.href, '-r', realmServerUrl]);
      await run(['-u', matrixId, '-m', matrixURL.href, '-r', realmServerUrl]);

      expect(await devices(own.accessToken)).toEqual(before);
    } finally {
      await fetch(new URL('_matrix/client/v3/logout', matrixURL), {
        method: 'POST',
        headers: { Authorization: `Bearer ${own.accessToken}` },
      });
    }
  });

  it("signs out the Matrix token of a profile signed in with Matrix when it's removed", async () => {
    let legacy = await signIn();
    fs.mkdirSync(join(tmpHome, '.boxel-cli'), { recursive: true });
    fs.writeFileSync(
      join(tmpHome, '.boxel-cli', 'profiles.json'),
      JSON.stringify({
        profiles: {
          [matrixId]: {
            displayName: 'CLI Test User',
            matrixUrl: matrixURL.href,
            realmServerUrl,
            matrixAccessToken: legacy.accessToken,
            matrixUserId: matrixId,
            matrixDeviceId: legacy.deviceId,
          },
        },
        activeProfile: matrixId,
      }),
      { mode: 0o600 },
    );
    expect(await whoamiStatus(legacy.accessToken)).toBe(200);

    const res = await runBoxel(['profile', 'remove', matrixId], {
      home: tmpHome,
      input: 'y\n',
    });

    expect(res.ok, res.stderr).toBe(true);
    expect(res.stdout).toMatch(/Profile removed/);
    expect(res.stdout).not.toMatch(/Warning:/);
    expect(readProfiles().profiles[matrixId]).toBeUndefined();
    expect(await whoamiStatus(legacy.accessToken)).toBe(401);
  });
});
