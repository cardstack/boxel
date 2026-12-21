import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  ProfileManager,
  signInAgainCommand,
  type Profile,
} from '../../src/lib/profile-manager.js';
import type { MatrixAuth } from '../../src/lib/auth.js';
import {
  OAuthNotOfferedError,
  oauthDeviceLogin,
  type BoxelApiProvider,
  type OAuthLoginResult,
} from '../../src/lib/oauth-login.js';
import {
  addOAuthProfile,
  noBrowserHere,
  describeSignIn,
  profileCommand,
  resolveEnvironment,
  suggestOAuthSignIn,
  type AddProfileDeps,
} from '../../src/commands/profile.js';

const { environment } = resolveEnvironment({ staging: true });
const matrixId = '@example-user:stack.cards';
const issuer = environment.realmServerUrl.replace(/\/$/, '');

const provider: BoxelApiProvider = {
  resource: issuer,
  issuer,
  authorizationEndpoint: `${issuer}/_oauth-provider/auth`,
  tokenEndpoint: `${issuer}/_oauth-provider/token`,
  revocationEndpoint: `${issuer}/_oauth-provider/token/revocation`,
};

function signedIn(
  overrides: Partial<OAuthLoginResult['tokens']> = {},
): OAuthLoginResult {
  return {
    provider,
    tokens: {
      accessToken: 'access-token-placeholder',
      refreshToken: 'refresh-token-placeholder',
      accessExpiresAt: '2026-11-24T00:10:00.000Z',
      connectionEndsAt: '2026-12-24T00:00:00.000Z',
      ...overrides,
    },
    user: { userId: matrixId, displayName: 'Example User' },
  };
}

function matrixAuth(accessToken = 'matrix-token'): MatrixAuth {
  return {
    accessToken,
    deviceId: 'DEVICE',
    userId: matrixId,
    matrixUrl: environment.matrixUrl,
  };
}

// Writes a profile saved while the CLI still stored Matrix tokens, and loads
// the profiles file afresh.
function saveMatrixProfile(
  dir: string,
  overrides: Partial<Profile> = {},
): ProfileManager {
  let profile: Profile = {
    displayName: 'Example Name',
    matrixUrl: environment.matrixUrl,
    realmServerUrl: environment.realmServerUrl,
    matrixAccessToken: 'matrix-token',
    matrixUserId: matrixId,
    matrixDeviceId: 'DEVICE',
    ...overrides,
  };
  fs.writeFileSync(
    path.join(dir, 'profiles.json'),
    JSON.stringify({
      profiles: { [matrixId]: profile },
      activeProfile: matrixId,
    }),
  );
  return new ProfileManager(dir);
}

// Stands in for Matrix's OpenID endpoint and the realm server's
// `_server-session`, which a password sign-in mints a realm-server token from.
function stubServerSession() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      let url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes('/openid/request_token')) {
        return new Response(JSON.stringify({ token: 'oid' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/_server-session')) {
        return new Response(null, {
          status: 201,
          headers: { authorization: 'minted-server-token' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }),
  );
}

// `boxel profile add --oauth` with the browser sign-in and the terminal
// stood in for. A question `answers` has no reply for fails the test.
function deps({
  tty,
  answers = {},
  oauthLogin = async () => signedIn(),
  remote = false,
}: {
  tty: boolean;
  answers?: Record<string, string>;
  oauthLogin?: AddProfileDeps['oauthLogin'];
  // Whether there is no browser here: SSH, or Linux with no display.
  remote?: boolean;
}) {
  let prompt = vi.fn(async (question: string) => {
    if (!(question in answers)) {
      throw new Error(`unexpected question: ${question}`);
    }
    return answers[question];
  });
  return {
    prompt,
    deps: {
      oauthLogin: vi.fn(oauthLogin),
      oauthDeviceLogin: vi.fn(async () => signedIn()),
      noBrowserHere: () => remote,
      revokeConnection: vi.fn(async () => true),
      secureSignOut: vi.fn(async () => {}),
      matrixLogout: vi.fn(async () => {}),
      ensurePersonalRealmWithOAuth: vi.fn(async () => ({
        outcome: 'has-realms' as const,
      })),
      prompt,
      isTty: () => tty,
    } satisfies AddProfileDeps,
  };
}

describe('boxel profile add --oauth, signing in with a code', () => {
  let tmpDir: string;
  let manager: ProfileManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-oauth-'));
    manager = new ProfileManager(tmpDir);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('--no-browser signs in with a code on another device', async () => {
    let { deps: d } = deps({ tty: false });
    await addOAuthProfile(manager, environment, d, { browser: false });
    expect(d.oauthDeviceLogin).toHaveBeenCalledWith({
      realmServerUrl: environment.realmServerUrl,
      allowAiCredits: false,
    });
    expect(d.oauthLogin).not.toHaveBeenCalled();
    expect(manager.getProfile(matrixId)?.oauth?.accessToken).toBe(
      'access-token-placeholder',
    );
  });

  it('asks nothing in a terminal either', async () => {
    let { prompt, deps: d } = deps({ tty: true });
    await addOAuthProfile(manager, environment, d, { browser: false });

    expect(prompt).not.toHaveBeenCalled();
    expect(manager.getProfile(matrixId)?.oauth?.accessToken).toBe(
      'access-token-placeholder',
    );
  });

  it('finds no browser over SSH, or on Linux with no display', () => {
    expect(noBrowserHere({ SSH_CONNECTION: '1 2 3 4' }, 'darwin')).toBe(true);
    expect(noBrowserHere({ SSH_TTY: '/dev/pts/0' }, 'linux')).toBe(true);
    expect(noBrowserHere({}, 'linux')).toBe(true);
    expect(noBrowserHere({ DISPLAY: ':0' }, 'linux')).toBe(false);
    expect(noBrowserHere({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux')).toBe(
      false,
    );
    expect(noBrowserHere({}, 'darwin')).toBe(false);
    expect(noBrowserHere({}, 'win32')).toBe(false);
  });

  it('over SSH, signs in with a code without being asked to', async () => {
    let { deps: d } = deps({ tty: false, remote: true });
    await addOAuthProfile(manager, environment, d);
    expect(d.oauthDeviceLogin).toHaveBeenCalledOnce();
    expect(d.oauthLogin).not.toHaveBeenCalled();
  });
});

describe('boxel profile add --oauth', () => {
  let tmpDir: string;
  let manager: ProfileManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-oauth-'));
    manager = new ProfileManager(tmpDir);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('stores the OAuth connection and no Matrix token, without asking anything', async () => {
    let { prompt, deps: d } = deps({ tty: true });

    await addOAuthProfile(manager, environment, d, { name: 'Example' });

    expect(prompt).not.toHaveBeenCalled();
    expect(d.oauthLogin).toHaveBeenCalledWith({
      realmServerUrl: environment.realmServerUrl,
      allowAiCredits: false,
      deviceFallback: true,
    });
    expect(d.oauthDeviceLogin).not.toHaveBeenCalled();
    let profile = manager.getProfile(matrixId)!;
    expect(profile).toEqual({
      displayName: 'Example',
      matrixUrl: environment.matrixUrl,
      realmServerUrl: environment.realmServerUrl,
      matrixUserId: matrixId,
      oauth: {
        issuer,
        tokenEndpoint: provider.tokenEndpoint,
        revocationEndpoint: provider.revocationEndpoint,
        accessToken: 'access-token-placeholder',
        refreshToken: 'refresh-token-placeholder',
        accessExpiresAt: '2026-11-24T00:10:00.000Z',
        connectionEndsAt: '2026-12-24T00:00:00.000Z',
      },
    });
    expect(manager.getActiveProfileId()).toBe(matrixId);
    expect(d.revokeConnection).not.toHaveBeenCalled();

    // The file on disk holds the same, readable only by its owner.
    let file = path.join(tmpDir, 'profiles.json');
    let onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(onDisk.profiles[matrixId].matrixAccessToken).toBeUndefined();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('sets up a personal workspace with the new access token when the account has none', async () => {
    let { deps: d } = deps({ tty: false });
    d.ensurePersonalRealmWithOAuth.mockResolvedValueOnce({
      outcome: 'created',
      realmUrl: 'https://realms.example.test/example-user/personal/',
    } as never);
    let log = vi.spyOn(console, 'log');

    await addOAuthProfile(manager, environment, d);

    expect(d.ensurePersonalRealmWithOAuth).toHaveBeenCalledWith(
      {
        accessToken: 'access-token-placeholder',
        userId: matrixId,
        displayName: 'Example User',
      },
      environment.realmServerUrl,
    );
    expect(log.mock.calls.flat().join('\n')).toContain(
      'Created your personal workspace',
    );
  });

  it("ends the new connection when the profile can't be saved", async () => {
    let failing = new ProfileManager(tmpDir, {
      renameFile: () => {
        throw Object.assign(new Error('no space left on device'), {
          code: 'ENOSPC',
        });
      },
    });
    let { deps: d } = deps({ tty: false });
    let error = vi.spyOn(console, 'error');

    await addOAuthProfile(failing, environment, d);

    expect(d.revokeConnection).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
    expect(error.mock.calls.flat().join('\n')).toMatch(
      /Couldn't save the profile: no space left on device\. The new connection was ended/,
    );
    expect(new ProfileManager(tmpDir).getProfile(matrixId)).toBeUndefined();
    expect(d.ensurePersonalRealmWithOAuth).not.toHaveBeenCalled();
  });

  it('says it replaces a Matrix profile and signs its token out', async () => {
    manager = saveMatrixProfile(tmpDir);
    let { deps: d } = deps({ tty: false });
    let log = vi.spyOn(console, 'log');

    await addOAuthProfile(manager, environment, d);

    expect(log.mock.calls.flat().join('\n')).toContain(
      'This replaces a profile signed in with Matrix, and signs its Matrix token out.',
    );
  });

  it('asks in a terminal before replacing a Matrix profile, and keeps it when told no', async () => {
    manager = saveMatrixProfile(tmpDir);
    let { prompt, deps: d } = deps({
      tty: true,
      answers: { 'Replace your Matrix profile? [Y/n]: ': 'n' },
    });

    await addOAuthProfile(manager, environment, d);

    expect(prompt).toHaveBeenCalledOnce();
    let profile = new ProfileManager(tmpDir).getProfile(matrixId)!;
    expect(profile.matrixAccessToken).toBe('matrix-token');
    expect(profile.oauth).toBeUndefined();
    expect(d.matrixLogout).not.toHaveBeenCalled();
    expect(d.revokeConnection).toHaveBeenCalledOnce();
  });

  it('replaces a Matrix profile in a terminal when Enter answers', async () => {
    manager = saveMatrixProfile(tmpDir);
    let { prompt, deps: d } = deps({
      tty: true,
      answers: { 'Replace your Matrix profile? [Y/n]: ': '' },
    });

    await addOAuthProfile(manager, environment, d);

    expect(prompt).toHaveBeenCalledOnce();
    let profile = manager.getProfile(matrixId)!;
    expect(profile.oauth?.accessToken).toBe('access-token-placeholder');
    expect(profile.matrixAccessToken).toBeUndefined();
    expect(profile.displayName).toBe('Example Name');
    expect(d.matrixLogout).toHaveBeenCalledOnce();
  });

  it('asks nothing without a TTY', async () => {
    let { prompt, deps: d } = deps({ tty: false });

    await addOAuthProfile(manager, environment, d);

    expect(prompt).not.toHaveBeenCalled();
    expect(manager.getProfile(matrixId)!.oauth?.accessToken).toBe(
      'access-token-placeholder',
    );
  });

  it('replaces a profile signed in again in a terminal without asking, keeping its name', async () => {
    await addOAuthProfile(manager, environment, deps({ tty: false }).deps, {
      name: 'Example Name',
    });
    let { prompt, deps: d } = deps({
      tty: true,
      oauthLogin: async () => signedIn({ accessToken: 'new-access-token' }),
    });
    let log = vi.spyOn(console, 'log');

    await addOAuthProfile(manager, environment, d);

    expect(prompt).not.toHaveBeenCalled();
    let profile = manager.getProfile(matrixId)!;
    expect(profile.oauth?.accessToken).toBe('new-access-token');
    expect(profile.displayName).toBe('Example Name');
    expect(log.mock.calls.flat().join('\n')).toContain('Profile updated:');
  });

  it('renames a profile signed in again in a terminal with --name', async () => {
    await addOAuthProfile(manager, environment, deps({ tty: false }).deps, {
      name: 'Example Name',
    });
    let { prompt, deps: d } = deps({ tty: true });

    await addOAuthProfile(manager, environment, d, { name: 'New Name' });

    expect(prompt).not.toHaveBeenCalled();
    expect(manager.getProfile(matrixId)!.displayName).toBe('New Name');
  });

  it('asks in a terminal only whether to switch to the new profile', async () => {
    let otherId = '@other-example-user:stack.cards';
    fs.writeFileSync(
      path.join(tmpDir, 'profiles.json'),
      JSON.stringify({
        profiles: {
          [otherId]: {
            displayName: 'Other Example',
            matrixUrl: environment.matrixUrl,
            realmServerUrl: environment.realmServerUrl,
            matrixUserId: otherId,
            passwordFromEnv: true,
          },
        },
        activeProfile: otherId,
      }),
    );
    manager = new ProfileManager(tmpDir);
    let { prompt, deps: d } = deps({
      tty: true,
      answers: { 'Switch to this profile now? [Y/n]: ': '' },
    });

    await addOAuthProfile(manager, environment, d);

    expect(prompt).toHaveBeenCalledOnce();
    expect(manager.getActiveProfileId()).toBe(matrixId);
  });

  it('replaces a Matrix profile, signing out its Matrix token and ending its secure session', async () => {
    manager = saveMatrixProfile(tmpDir, {
      secureSession: {
        token: 'secure-session-placeholder',
        userId: matrixId,
        expiresAt: '2026-12-01T00:00:00.000Z',
      },
    });
    let { deps: d } = deps({ tty: false });

    await addOAuthProfile(manager, environment, d);

    let profile = manager.getProfile(matrixId)!;
    expect(profile.displayName).toBe('Example Name');
    expect(profile.matrixAccessToken).toBeUndefined();
    expect(profile.secureSession).toBeUndefined();
    expect(profile.oauth?.accessToken).toBe('access-token-placeholder');
    expect(d.secureSignOut).toHaveBeenCalledWith(
      environment.realmServerUrl,
      'secure-session-placeholder',
    );
    expect(d.matrixLogout).toHaveBeenCalledWith(
      environment.matrixUrl,
      'matrix-token',
    );
  });

  it('keeps the new profile when signing out the replaced Matrix token fails', async () => {
    manager = saveMatrixProfile(tmpDir);
    let { deps: d } = deps({ tty: false });
    d.matrixLogout.mockRejectedValueOnce(new Error('network down'));

    await addOAuthProfile(manager, environment, d);

    expect(manager.getProfile(matrixId)?.oauth?.accessToken).toBe(
      'access-token-placeholder',
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('ends the connection a profile signed in again replaces', async () => {
    let { deps: first } = deps({
      tty: false,
      oauthLogin: async () =>
        signedIn({
          accessToken: 'old-access-token',
          refreshToken: 'old-refresh-token',
        }),
    });
    await addOAuthProfile(manager, environment, first);
    let { deps: d } = deps({ tty: false });

    await addOAuthProfile(manager, environment, d);

    expect(d.revokeConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        revocationEndpoint: provider.revocationEndpoint,
      }),
      expect.objectContaining({ refreshToken: 'old-refresh-token' }),
    );
    expect(manager.getProfile(matrixId)!.oauth?.refreshToken).toBe(
      'refresh-token-placeholder',
    );
  });

  it('stops without saving anything where the realm server offers no OAuth sign-in', async () => {
    let { deps: d } = deps({
      tty: true,
      oauthLogin: async () => {
        throw new OAuthNotOfferedError(
          environment.realmServerUrl,
          'its resource metadata answered 404',
          { notServed: true },
        );
      },
    });

    await addOAuthProfile(manager, environment, d);

    expect(process.exitCode).toBe(1);
    expect(manager.listProfiles()).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("doesn't offer OAuth sign-in"),
    );
  });

  it("warns that a connection that doesn't renew ends with its access token", async () => {
    let { deps: d } = deps({
      tty: false,
      oauthLogin: async () =>
        signedIn({
          refreshToken: undefined,
          connectionEndsAt: '2026-11-24T01:00:00.000Z',
        }),
    });

    await addOAuthProfile(manager, environment, d);

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("This connection doesn't renew"),
    );
  });
});

describe('boxel profile add --oauth --allow-ai-credits', () => {
  let tmpDir: string;
  let manager: ProfileManager;
  let logged: string[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-oauth-'));
    manager = new ProfileManager(tmpDir);
    logged = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('asks to spend AI credits, keeps the scopes granted, and says it may spend', async () => {
    let { deps: d } = deps({
      tty: false,
      oauthLogin: async () =>
        signedIn({ scope: 'boxel:read boxel:write boxel:spend-credit' }),
    });

    await addOAuthProfile(manager, environment, d, { allowAiCredits: true });

    expect(d.oauthLogin).toHaveBeenCalledWith({
      realmServerUrl: environment.realmServerUrl,
      allowAiCredits: true,
      deviceFallback: true,
    });
    expect(manager.getProfile(matrixId)!.oauth!.scope).toBe(
      'boxel:read boxel:write boxel:spend-credit',
    );
    expect(logged.join('\n')).toContain('It may spend your AI credits.');
    expect(manager.canSpendAiCredits()).toBe(true);
  });

  it('asks to spend AI credits when it signs in with a code', async () => {
    let { deps: d } = deps({ tty: false });

    await addOAuthProfile(manager, environment, d, {
      browser: false,
      allowAiCredits: true,
    });

    expect(d.oauthDeviceLogin).toHaveBeenCalledWith({
      realmServerUrl: environment.realmServerUrl,
      allowAiCredits: true,
    });
    expect(d.oauthLogin).not.toHaveBeenCalled();
  });

  it('says how to let a connection without it spend', async () => {
    let { deps: d } = deps({
      tty: false,
      oauthLogin: async () => signedIn({ scope: 'boxel:read boxel:write' }),
    });

    await addOAuthProfile(manager, environment, d);

    expect(logged.join('\n')).toContain('--allow-ai-credits');
    expect(manager.canSpendAiCredits()).toBe(false);
  });
});

describe('boxel profile add, asking to sign in as you', () => {
  const deviceEndpoint = `${issuer}/_oauth-provider/device/auth`;

  // Signs in with a code against a realm server whose provider offers, or
  // doesn't offer, `boxel:sign-in-as-you`, and answers the scope asked for.
  async function scopeAskedFor(
    offersSignInAsYou: boolean,
    { allowAiCredits = false }: { allowAiCredits?: boolean } = {},
  ): Promise<string | null> {
    let asked: string | null = null;
    let fetchFn = (async (input: string | URL, init?: RequestInit) => {
      let url = typeof input === 'string' ? input : input.href;
      if (url === deviceEndpoint) {
        asked = new URLSearchParams(String(init?.body)).get('scope');
        return Response.json({
          device_code: 'device-code-placeholder',
          user_code: 'WDJB-MJHT',
          verification_uri: 'https://secure.example.test/device',
          expires_in: 600,
          interval: 5,
        });
      }
      if (url === provider.tokenEndpoint) {
        return Response.json({
          access_token: 'access-token-placeholder',
          refresh_token: 'refresh-token-placeholder',
          token_type: 'Bearer',
          expires_in: 600,
        });
      }
      if (url === `${issuer}/_user-display-name`) {
        return Response.json({
          data: { id: matrixId, attributes: { displayName: 'Example User' } },
        });
      }
      throw new Error(`unexpected request to ${url}`);
    }) as typeof fetch;
    await oauthDeviceLogin({
      realmServerUrl: environment.realmServerUrl,
      provider: {
        ...provider,
        deviceAuthorizationEndpoint: deviceEndpoint,
        offersSignInAsYou,
      },
      allowAiCredits,
      fetchFn,
      log: () => {},
      sleep: async () => {},
    });
    return asked;
  }

  it('asks for boxel:sign-in-as-you where the realm server offers it', async () => {
    expect(await scopeAskedFor(true)).toBe(
      'boxel:read boxel:write boxel:sign-in-as-you',
    );
    expect(await scopeAskedFor(true, { allowAiCredits: true })).toBe(
      'boxel:read boxel:write boxel:spend-credit boxel:sign-in-as-you',
    );
  });

  it("doesn't ask for it where the realm server doesn't offer it", async () => {
    expect(await scopeAskedFor(false)).toBe('boxel:read boxel:write');
  });
});

describe('boxel profile add, signing in with OAuth by default', () => {
  let tmpDir: string;
  let manager: ProfileManager;
  let logged: string[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-default-'));
    manager = new ProfileManager(tmpDir);
    logged = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const notOffered = async (): Promise<OAuthLoginResult> => {
    throw new OAuthNotOfferedError(
      environment.realmServerUrl,
      'its resource metadata answered 404',
      { notServed: true },
    );
  };

  it('signs in with OAuth where the realm server offers it', async () => {
    let { deps: d } = deps({ tty: false });

    await addOAuthProfile(manager, environment, d);

    expect(d.oauthLogin).toHaveBeenCalledOnce();
    let saved = manager.getProfile(matrixId)!;
    expect(saved.oauth?.accessToken).toBe('access-token-placeholder');
    expect(saved.matrixAccessToken).toBeUndefined();
  });

  it('fails where the realm server offers no OAuth sign-in, naming the password sign-in for jobs', async () => {
    let { deps: d } = deps({ tty: false, oauthLogin: notOffered });

    await addOAuthProfile(manager, environment, d);

    expect(process.exitCode).toBe(1);
    expect(manager.listProfiles()).toEqual([]);
    let text = logged.join('\n');
    expect(text).toContain("doesn't offer OAuth sign-in for boxel-cli yet");
    expect(text).toContain('boxel profile add -u <your Matrix ID>');
  });

  it('with --no-browser, fails where the realm server offers no OAuth sign-in, without asking for a password', async () => {
    let { deps: d } = deps({ tty: false });
    d.oauthDeviceLogin.mockImplementation(notOffered);

    await addOAuthProfile(manager, environment, d, { browser: false });

    expect(d.oauthDeviceLogin).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
    expect(logged.join('\n')).not.toContain('needs a terminal');
    expect(manager.listProfiles()).toEqual([]);
  });

  it('fails without saving anything when OAuth sign-in fails for another reason', async () => {
    let { deps: d } = deps({
      tty: false,
      oauthLogin: async () => {
        throw new TypeError('fetch failed');
      },
    });

    await addOAuthProfile(manager, environment, d);

    expect(process.exitCode).toBe(1);
    expect(manager.listProfiles()).toEqual([]);
    expect(logged.join('\n')).toContain('fetch failed');
  });

  it('says to try again later when discovery answers anything but 404', async () => {
    let { deps: d } = deps({
      tty: false,
      oauthLogin: async () => {
        throw new OAuthNotOfferedError(
          environment.realmServerUrl,
          'its resource metadata answered 503',
        );
      },
    });

    await addOAuthProfile(manager, environment, d);

    expect(process.exitCode).toBe(1);
    expect(manager.listProfiles()).toEqual([]);
    let text = logged.join('\n');
    expect(text).toContain('answered 503');
    expect(text).toContain('Try again later.');
    expect(text).toContain('boxel profile add -u <your Matrix ID>');
  });

  it('fails when the server offers OAuth but no sign-in with a code', async () => {
    let { deps: d } = deps({ tty: false });
    d.oauthDeviceLogin.mockImplementation(async () => {
      throw new OAuthNotOfferedError(
        environment.realmServerUrl,
        "it doesn't offer sign-in with a code; sign in on a computer with a browser",
      );
    });

    await addOAuthProfile(manager, environment, d, { browser: false });

    expect(process.exitCode).toBe(1);
    expect(logged.join('\n')).not.toContain('needs a terminal');
  });
});

describe('boxel profile, on a profile signed in with Matrix', () => {
  let tmpDir: string;
  let manager: ProfileManager;
  let logged: string[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-suggest-'));
    manager = new ProfileManager(tmpDir);
    logged = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('says the CLI no longer supports it, and how to sign in again', async () => {
    manager = saveMatrixProfile(tmpDir);

    await suggestOAuthSignIn(manager);

    let text = logged.join('\n');
    expect(text).toContain(
      `Profile "${matrixId}" was signed in with Matrix, which the CLI no longer supports. Sign in again with \`boxel profile add --staging\`.`,
    );
    expect(text).toContain('signs its Matrix token out');
  });

  it('says nothing about a profile signed in with OAuth', async () => {
    let { deps: d } = deps({ tty: false });
    await addOAuthProfile(manager, environment, d);
    logged.length = 0;

    await suggestOAuthSignIn(manager);

    expect(logged).toEqual([]);
  });

  it('says nothing about a password profile', async () => {
    manager.addPasswordProfile(matrixId);

    await suggestOAuthSignIn(manager);

    expect(logged).toEqual([]);
  });
});

describe('boxel profile add, choosing the sign-in from its flags', () => {
  let tmpDir: string;
  let manager: ProfileManager;
  let matrixLogout: ReturnType<typeof vi.fn>;
  let logged: string[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-route-'));
    matrixLogout = vi.fn(async () => {});
    manager = new ProfileManager(tmpDir, {
      matrixLogin: vi.fn(async () => matrixAuth('password-token')),
      matrixLogout,
    });
    logged = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
    vi.stubEnv('BOXEL_PASSWORD', '');
    vi.stubEnv('MATRIX_PASSWORD', '');
    stubServerSession();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    process.exitCode = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('signs in with OAuth with no sign-in flags', async () => {
    let { deps: d } = deps({ tty: false });

    await profileCommand(
      'add',
      undefined,
      { staging: true },
      {
        ...d,
        manager,
      },
    );

    expect(d.oauthLogin).toHaveBeenCalledOnce();
    expect(manager.getProfile(matrixId)?.oauth).toBeDefined();
  });

  it('names the profile with -n', async () => {
    let { deps: d } = deps({ tty: false });

    await profileCommand(
      'add',
      undefined,
      { staging: true, name: 'Chosen Name' },
      { ...d, manager },
    );

    expect(manager.getProfile(matrixId)?.displayName).toBe('Chosen Name');
  });

  it('fails without saving anything where OAuth sign-in is not offered, with --oauth or without it', async () => {
    for (let flags of [{ staging: true }, { staging: true, oauth: true }]) {
      let { deps: d } = deps({ tty: false, oauthLogin: notServed });
      await profileCommand('add', undefined, flags, { ...d, manager });
      expect(d.oauthLogin).toHaveBeenCalledOnce();
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
    }
    expect(manager.listProfiles()).toEqual([]);
  });

  it('saves a password profile with -u and BOXEL_PASSWORD, keeping no Matrix token', async () => {
    vi.stubEnv('BOXEL_PASSWORD', 'not-a-real-password');
    let { deps: d } = deps({ tty: false });

    await profileCommand(
      'add',
      undefined,
      { user: matrixId },
      { ...d, manager },
    );

    expect(d.oauthLogin).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    let profile = manager.getProfile(matrixId)!;
    expect(profile.passwordFromEnv).toBe(true);
    expect(profile.matrixAccessToken).toBeUndefined();
    expect(profile.realmServerToken).toBe('minted-server-token');
    expect(matrixLogout).toHaveBeenCalledWith(
      environment.matrixUrl,
      'password-token',
    );
    let onDisk = JSON.parse(
      fs.readFileSync(path.join(tmpDir, 'profiles.json'), 'utf8'),
    );
    expect(onDisk.profiles[matrixId].matrixAccessToken).toBeUndefined();
    expect(JSON.stringify(onDisk)).not.toContain('not-a-real-password');
    expect(logged.join('\n')).toContain(
      'This profile signs in with the password in BOXEL_PASSWORD or MATRIX_PASSWORD',
    );
  });

  it('ends the connection of an OAuth profile a password sign-in replaces', async () => {
    await addOAuthProfile(manager, environment, deps({ tty: false }).deps);
    vi.stubEnv('MATRIX_PASSWORD', 'not-a-real-password');
    let { deps: d } = deps({ tty: false });

    await profileCommand(
      'add',
      undefined,
      { user: matrixId },
      { ...d, manager },
    );

    let profile = manager.getProfile(matrixId)!;
    expect(profile.passwordFromEnv).toBe(true);
    expect(profile.oauth).toBeUndefined();
    expect(d.revokeConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        revocationEndpoint: provider.revocationEndpoint,
      }),
      expect.objectContaining({ refreshToken: 'refresh-token-placeholder' }),
    );
  });

  it('refuses -u without a password in the environment, naming the variables, before signing in', async () => {
    let { deps: d } = deps({ tty: false });

    await profileCommand(
      'add',
      undefined,
      { user: matrixId },
      { ...d, manager },
    );

    expect(process.exitCode).toBe(1);
    expect(manager.listProfiles()).toEqual([]);
    expect(d.oauthLogin).not.toHaveBeenCalled();
    expect(matrixLogout).not.toHaveBeenCalled();
    expect(logged.join('\n')).toContain(
      '-u/--user signs in with the password in BOXEL_PASSWORD or MATRIX_PASSWORD, and neither is set.',
    );
  });

  it('refuses -p, saving nothing', async () => {
    vi.stubEnv('BOXEL_PASSWORD', 'not-a-real-password');
    let { deps: d } = deps({ tty: false });

    await profileCommand(
      'add',
      undefined,
      { user: matrixId, password: 'not-a-real-password' },
      { ...d, manager },
    );

    expect(process.exitCode).toBe(1);
    expect(manager.listProfiles()).toEqual([]);
    expect(d.oauthLogin).not.toHaveBeenCalled();
    expect(logged.join('\n')).toContain('-p/--password is no longer accepted.');
  });

  it('refuses --host-url, saving nothing', async () => {
    let { deps: d } = deps({ tty: false });

    await profileCommand(
      'add',
      undefined,
      { staging: true, hostUrl: 'https://app.example.test' },
      { ...d, manager },
    );

    expect(process.exitCode).toBe(1);
    expect(manager.listProfiles()).toEqual([]);
    expect(d.oauthLogin).not.toHaveBeenCalled();
    expect(logged.join('\n')).toContain(
      '--host-url signed in with Matrix, which the CLI no longer does.',
    );
  });

  it('refuses --oauth with -u, before signing in', async () => {
    vi.stubEnv('BOXEL_PASSWORD', 'not-a-real-password');
    let { deps: d } = deps({ tty: false });

    await profileCommand(
      'add',
      undefined,
      { user: matrixId, oauth: true },
      { ...d, manager },
    );

    expect(process.exitCode).toBe(1);
    expect(manager.listProfiles()).toEqual([]);
    expect(d.oauthLogin).not.toHaveBeenCalled();
    expect(logged.join('\n')).toContain(
      "--oauth signs in with OAuth, so it can't be combined with -u/--user, which signs in with a password.",
    );
  });

  it('refuses --allow-ai-credits with -u, before signing in', async () => {
    vi.stubEnv('BOXEL_PASSWORD', 'not-a-real-password');
    let { deps: d } = deps({ tty: false });

    await profileCommand(
      'add',
      undefined,
      { user: matrixId, allowAiCredits: true },
      { ...d, manager },
    );

    expect(process.exitCode).toBe(1);
    expect(manager.listProfiles()).toEqual([]);
    expect(d.oauthLogin).not.toHaveBeenCalled();
    expect(logged.join('\n')).toContain(
      '--allow-ai-credits lets an OAuth connection spend your AI credits, and -u/--user signs in with a password, which can spend them already.',
    );
  });
});

describe('signInAgainCommand', () => {
  it('names the environment, so it signs in where the profile is', () => {
    expect(
      signInAgainCommand({
        realmServerUrl: 'https://realms-staging.stack.cards/',
        matrixUrl: 'https://matrix-staging.stack.cards',
      }),
    ).toBe('boxel profile add --staging');
    expect(
      signInAgainCommand({
        realmServerUrl: 'https://localhost:4201/',
        matrixUrl: 'http://localhost:8008',
      }),
    ).toBe('boxel profile add --local');
  });

  it('names the URLs of a realm server that is no named environment', () => {
    expect(
      signInAgainCommand({
        realmServerUrl: 'https://realm-server.cs-1-example.localhost/',
        matrixUrl: 'https://matrix.cs-1-example.localhost',
      }),
    ).toBe(
      'boxel profile add --realm-server-url https://realm-server.cs-1-example.localhost/ --matrix-url https://matrix.cs-1-example.localhost',
    );
  });

  it('asks to spend AI credits again for a connection that may', () => {
    expect(
      signInAgainCommand({
        realmServerUrl: 'https://realms-staging.stack.cards/',
        matrixUrl: 'https://matrix-staging.stack.cards',
        oauth: {
          issuer,
          tokenEndpoint: provider.tokenEndpoint,
          accessToken: 'access-token-placeholder',
          accessExpiresAt: '2026-11-24T00:10:00.000Z',
          connectionEndsAt: '2026-12-24T00:00:00.000Z',
          scope: 'boxel:read boxel:write boxel:spend-credit',
        },
      }),
    ).toBe('boxel profile add --staging --allow-ai-credits');
  });
});

async function notServed(): Promise<OAuthLoginResult> {
  throw new OAuthNotOfferedError(
    environment.realmServerUrl,
    'its resource metadata answered 404',
    { notServed: true },
  );
}

describe('describeSignIn', () => {
  const now = Date.parse('2026-11-24T00:00:00Z');
  const base = {
    displayName: 'Example',
    matrixUrl: environment.matrixUrl,
    realmServerUrl: environment.realmServerUrl,
    matrixUserId: matrixId,
  };
  const oauthEnding = (connectionEndsAt: string) => ({
    ...base,
    oauth: {
      issuer,
      tokenEndpoint: provider.tokenEndpoint,
      accessToken: 'access-token-placeholder',
      accessExpiresAt: '2026-11-24T00:10:00.000Z',
      connectionEndsAt,
    },
  });

  it('names the variables a password profile signs in from', () => {
    expect(describeSignIn({ ...base, passwordFromEnv: true }, now)).toBe(
      'Password, from BOXEL_PASSWORD or MATRIX_PASSWORD',
    );
  });

  it('says a Matrix profile is no longer supported, and how to sign in again', () => {
    let text = describeSignIn({ ...base, matrixAccessToken: 'token' }, now);
    expect(text).toMatch(/^Matrix, /);
    expect(text).toContain('no longer supported');
    expect(text).toContain(
      'Run `boxel profile add --staging` to sign in again.',
    );
  });

  it("names when an OAuth profile's connection ends", () => {
    let text = describeSignIn(oauthEnding('2026-12-20T00:00:00Z'), now);
    expect(text).toMatch(/^OAuth, ends /);
    expect(text).not.toContain('sign in again');
  });

  it('warns three days before the connection ends', () => {
    let text = describeSignIn(oauthEnding('2026-11-26T00:00:00Z'), now);
    expect(text).toContain('sign in again before then');
  });

  it('says a connection that has ended needs a new sign-in', () => {
    let text = describeSignIn(oauthEnding('2026-11-23T00:00:00Z'), now);
    expect(text).toContain('ended');
    // The profile is on staging: a bare `boxel profile add` would sign in
    // on production.
    expect(text).toContain('`boxel profile add --staging`');
    expect(text).not.toContain('--oauth');
  });
});
