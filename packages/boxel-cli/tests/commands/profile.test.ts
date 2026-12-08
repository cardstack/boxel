import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import jwt from 'jsonwebtoken';
import { SESSION_TOKEN_TTL } from '@cardstack/runtime-common/session-token';
import {
  ProfileManager,
  getEnvironmentFromMatrixId,
  getUsernameFromMatrixId,
  getDomainFromMatrixId,
  getEnvironmentLabel,
  type Profile,
  type ProfileManagerDeps,
} from '../../src/lib/profile-manager.js';
import { MatrixAuthError, type MatrixAuth } from '../../src/lib/auth.js';
import {
  addProfileNonInteractive,
  removeProfile,
  type RemoveProfileDeps,
} from '../../src/commands/profile.js';

// A fake MatrixAuth shaped like what `matrixLogin` would return — used to
// drive the dependency-injection seam without touching a real Matrix server.
function fakeAuth(matrixId: string, matrixUrl: string): MatrixAuth {
  return {
    accessToken: `token-for-${matrixId}`,
    userId: matrixId,
    deviceId: `DEVICE_${matrixId.replace(/[^A-Za-z0-9]/g, '_')}`,
    matrixUrl,
  };
}

function stubLogin(): ProfileManagerDeps {
  return {
    matrixLogin: vi.fn(async (matrixUrl: string, username: string) =>
      fakeAuth(
        `@${username}:${new URL(matrixUrl).hostname.replace(/^matrix[-.]/, '')}`,
        matrixUrl,
      ),
    ),
    matrixLogout: vi.fn(async () => {}),
  };
}

// A profile saved while the CLI still stored Matrix tokens.
function legacyMatrixProfile(
  matrixId: string,
  overrides: Partial<Profile> = {},
): Profile {
  return {
    displayName: 'Legacy',
    matrixUrl: 'https://matrix-staging.stack.cards',
    realmServerUrl: 'https://realms-staging.stack.cards/',
    matrixAccessToken: `token-for-${matrixId}`,
    matrixUserId: matrixId,
    matrixDeviceId: `DEVICE_${matrixId.replace(/[^A-Za-z0-9]/g, '_')}`,
    ...overrides,
  };
}

function writeProfiles(
  dir: string,
  config: { profiles: Record<string, Profile>; activeProfile: string | null },
): void {
  fs.writeFileSync(
    path.join(dir, 'profiles.json'),
    JSON.stringify(config, null, 2),
  );
}

// Stands in for Matrix's OpenID endpoint and the realm server's
// `_server-session`, which mint a realm-server token from a Matrix sign-in.
function stubServerSession(token = 'minted-server-token') {
  let fetchStub = vi.fn(async (input: string | URL | Request) => {
    const url =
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
        headers: { authorization: token },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  vi.stubGlobal('fetch', fetchStub);
  return fetchStub;
}

describe('ProfileManager', () => {
  let tmpDir: string;
  let manager: ProfileManager;
  let loginStub: ReturnType<typeof vi.fn>;
  let logoutStub: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-test-'));
    loginStub = vi.fn(async (matrixUrl: string, username: string) =>
      fakeAuth(`@${username}:stack.cards`, matrixUrl),
    );
    logoutStub = vi.fn(async () => {});
    manager = new ProfileManager(tmpDir, {
      matrixLogin: loginStub,
      matrixLogout: logoutStub,
    });
    stubServerSession();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('starts with no profiles', () => {
    expect(manager.listProfiles()).toEqual([]);
    expect(manager.getActiveProfileId()).toBeNull();
    expect(manager.getActiveProfile()).toBeNull();
  });

  it('addProfile checks the password with one Matrix sign-in, keeps the realm-server token it mints, and logs the sign-in out', async () => {
    await manager.addProfile(
      '@testuser:stack.cards',
      'password123',
      'Test User',
    );

    expect(loginStub).toHaveBeenCalledOnce();
    expect(loginStub).toHaveBeenCalledWith(
      'https://matrix-staging.stack.cards',
      'testuser',
      'password123',
    );
    expect(logoutStub).toHaveBeenCalledWith(
      'https://matrix-staging.stack.cards',
      'token-for-@testuser:stack.cards',
    );

    const profile = manager.getProfile('@testuser:stack.cards')!;
    expect(profile.displayName).toBe('Test User');
    expect(profile.passwordFromEnv).toBe(true);
    expect(profile.matrixAccessToken).toBeUndefined();
    expect(profile.matrixDeviceId).toBeUndefined();
    expect(profile.matrixUserId).toBe('@testuser:stack.cards');
    expect(profile.realmServerToken).toBe('minted-server-token');
    expect(profile.matrixUrl).toBe('https://matrix-staging.stack.cards');
    expect(profile.realmServerUrl).toBe('https://realms-staging.stack.cards/');
    // The password must never end up on the persisted Profile.
    expect((profile as { password?: string }).password).toBeUndefined();

    const onDisk = JSON.parse(
      fs.readFileSync(path.join(tmpDir, 'profiles.json'), 'utf-8'),
    );
    expect(onDisk.profiles['@testuser:stack.cards'].password).toBeUndefined();
    expect(
      onDisk.profiles['@testuser:stack.cards'].matrixAccessToken,
    ).toBeUndefined();
    expect(onDisk.profiles['@testuser:stack.cards'].passwordFromEnv).toBe(true);
  });

  it('addProfile saves the profile when no realm-server token can be minted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );

    await manager.addProfile('@testuser:stack.cards', 'password123');

    const profile = manager.getProfile('@testuser:stack.cards')!;
    expect(profile.passwordFromEnv).toBe(true);
    expect(profile.realmServerToken).toBeUndefined();
    expect(logoutStub).toHaveBeenCalledOnce();
  });

  it('addProfile rejects when Matrix returns a different userId than the matrixId, and logs that sign-in out', async () => {
    loginStub.mockResolvedValueOnce({
      accessToken: 't',
      deviceId: 'd',
      userId: '@someoneelse:stack.cards',
      matrixUrl: 'https://matrix-staging.stack.cards',
    });

    await expect(
      manager.addProfile('@testuser:stack.cards', 'pw'),
    ).rejects.toThrow(/Matrix returned userId.*@someoneelse/);
    expect(logoutStub).toHaveBeenCalledWith(
      'https://matrix-staging.stack.cards',
      't',
    );
    expect(manager.listProfiles()).toEqual([]);
  });

  it('addPasswordProfile saves a password profile without signing in', () => {
    manager.addPasswordProfile(
      '@bob:stack.cards',
      { matrixUrl: 'https://matrix-staging.stack.cards' },
      'Bob',
      'server-token',
    );
    expect(loginStub).not.toHaveBeenCalled();
    const profile = manager.getProfile('@bob:stack.cards')!;
    expect(profile.passwordFromEnv).toBe(true);
    expect(profile.matrixAccessToken).toBeUndefined();
    expect(profile.matrixUserId).toBe('@bob:stack.cards');
    expect(profile.realmServerToken).toBe('server-token');
    expect(manager.getActiveProfileId()).toBe('@bob:stack.cards');
  });

  it('addPasswordProfile preserves cached realm tokens when re-adding a profile', () => {
    manager.addPasswordProfile('@bob:stack.cards');
    manager.setRealmServerToken('cached-server-token');
    manager.setRealmToken('https://realms-staging.stack.cards/r/', 'realm-jwt');

    manager.addPasswordProfile('@bob:stack.cards');

    expect(manager.getRealmServerToken()).toBe('cached-server-token');
    expect(manager.getRealmToken('https://realms-staging.stack.cards/r/')).toBe(
      'realm-jwt',
    );
  });

  it('addPasswordProfile drops the Matrix token of a profile it replaces', () => {
    writeProfiles(tmpDir, {
      profiles: {
        '@bob:stack.cards': legacyMatrixProfile('@bob:stack.cards'),
      },
      activeProfile: '@bob:stack.cards',
    });
    let fresh = new ProfileManager(tmpDir, { matrixLogin: loginStub });

    fresh.addPasswordProfile('@bob:stack.cards');

    const profile = fresh.getProfile('@bob:stack.cards')!;
    expect(profile.passwordFromEnv).toBe(true);
    expect(profile.matrixAccessToken).toBeUndefined();
    expect(profile.matrixDeviceId).toBeUndefined();
  });

  // The refresh margin has to stay well under the realm server's session TTL.
  // A margin at or above it makes every token the server just minted look
  // already-expired, so the CLI re-mints on every single call, each time
  // signing in to Matrix again, instead of using the perfectly good token it
  // already holds.
  it('treats a freshly minted server token as usable rather than near-expiry', async () => {
    manager.addPasswordProfile('@bob:stack.cards');
    // Backdate the mint by a minute. A token checked in the same second it was
    // signed has exactly the full TTL left, which slips past a strict `<`
    // comparison even against a bad margin — the bug only shows once any time
    // at all has passed.
    let freshToken = jwt.sign(
      {
        user: '@bob:stack.cards',
        sessionRoom: 'session',
        iat: Math.floor(Date.now() / 1000) - 60,
      },
      'test-secret',
      { expiresIn: SESSION_TOKEN_TTL },
    );
    manager.setRealmServerToken(freshToken);

    // Resolving to the cached token proves no refresh was attempted. Were the
    // margin too wide, this would sign in to Matrix and mint another instead.
    await expect(manager.getOrRefreshServerToken()).resolves.toBe(freshToken);
    expect(loginStub).not.toHaveBeenCalled();
  });

  // Consumers that receive the bare token can't notice a 401 and re-mint, so
  // they ask for a longer lifetime. The cached token stays on the short default,
  // because the CLI's own fetch wrappers do recover and shouldn't inherit a
  // lifetime chosen for something that can't.
  it('mintExtendedServerToken asks for an extended lifetime and leaves the cache alone', async () => {
    vi.stubEnv('BOXEL_PASSWORD', 'example-password');
    manager.addPasswordProfile('@bob:stack.cards');
    manager.setRealmServerToken('cached-short-token');

    let sessionBodies: any[] = [];
    const fetchStub = vi.fn(async (input: any, init: any) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/openid/request_token')) {
        return new Response(JSON.stringify({ token: 'oid' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/_server-session')) {
        sessionBodies.push(JSON.parse(init.body));
        return new Response(null, {
          status: 201,
          headers: { authorization: 'extended-jwt' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchStub);

    const token = await manager.mintExtendedServerToken();

    expect(token).toBe('extended-jwt');
    expect(sessionBodies).toHaveLength(1);
    expect(sessionBodies[0].lifetime).toBe('extended');
    expect(manager.getRealmServerToken()).toBe('cached-short-token');
    // The Matrix sign-in it was minted from is logged out.
    expect(loginStub).toHaveBeenCalledWith(
      'https://matrix-staging.stack.cards',
      'bob',
      'example-password',
    );
    expect(logoutStub).toHaveBeenCalledWith(
      'https://matrix-staging.stack.cards',
      'token-for-@bob:stack.cards',
    );
  });

  it('getOrRefreshServerToken does not ask for an extended lifetime', async () => {
    vi.stubEnv('BOXEL_PASSWORD', 'example-password');
    manager.addPasswordProfile('@bob:stack.cards');

    let sessionBodies: any[] = [];
    const fetchStub = vi.fn(async (input: any, init: any) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/openid/request_token')) {
        return new Response(JSON.stringify({ token: 'oid' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/_server-session')) {
        sessionBodies.push(JSON.parse(init.body));
        return new Response(null, {
          status: 201,
          headers: { authorization: 'short-jwt' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchStub);

    await expect(manager.getOrRefreshServerToken()).resolves.toBe('short-jwt');

    expect(sessionBodies).toHaveLength(1);
    expect(sessionBodies[0].lifetime).toBeUndefined();
    expect(manager.getRealmServerToken()).toBe('short-jwt');
  });

  it('addPasswordProfile clears cached realm tokens when matrixUrl changes', () => {
    manager.addPasswordProfile('@bob:stack.cards');
    manager.setRealmServerToken('cached-server-token');
    manager.setRealmToken('https://realms-staging.stack.cards/r/', 'realm-jwt');

    manager.addPasswordProfile('@bob:stack.cards', {
      matrixUrl: 'https://matrix.new-host.example',
    });

    const profile = manager.getProfile('@bob:stack.cards')!;
    expect(profile.matrixUrl).toBe('https://matrix.new-host.example');
    expect(profile.realmTokens).toBeUndefined();
    expect(profile.realmServerToken).toBeUndefined();
  });

  it('addPasswordProfile keeps the key-management sign-in when signing in again on the same servers, and drops it when they change', () => {
    let secureSession = {
      token: 'secure-session-jwt',
      userId: '@bob:stack.cards',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };
    manager.addPasswordProfile('@bob:stack.cards');
    manager.setSecureSession(secureSession);

    manager.addPasswordProfile('@bob:stack.cards');
    expect(manager.getProfile('@bob:stack.cards')!.secureSession).toEqual(
      secureSession,
    );

    manager.addPasswordProfile('@bob:stack.cards', {
      realmServerUrl: 'https://realms.new-host.example/',
    });
    expect(
      manager.getProfile('@bob:stack.cards')!.secureSession,
    ).toBeUndefined();
  });

  it('addPasswordProfile clears cached realm tokens when realmServerUrl changes', () => {
    manager.addPasswordProfile('@bob:stack.cards');
    manager.setRealmServerToken('cached-server-token');
    manager.setRealmToken('https://realms-staging.stack.cards/r/', 'realm-jwt');

    manager.addPasswordProfile('@bob:stack.cards', {
      realmServerUrl: 'https://realms.new-host.example/',
    });

    const profile = manager.getProfile('@bob:stack.cards')!;
    expect(profile.realmServerUrl).toBe('https://realms.new-host.example/');
    expect(profile.realmTokens).toBeUndefined();
    expect(profile.realmServerToken).toBeUndefined();
  });

  it('addProfile preserves the stored displayName when called without one on re-auth', async () => {
    await manager.addProfile('@testuser:stack.cards', 'pass1', 'Custom Name');

    await manager.addProfile('@testuser:stack.cards', 'pass2');

    const profile = manager.getProfile('@testuser:stack.cards')!;
    expect(profile.displayName).toBe('Custom Name');
  });

  it('addProfile preserves the stored URLs when re-auth omits URL args', async () => {
    loginStub.mockImplementation(async (matrixUrl: string) =>
      fakeAuth('@alice:custom.domain', matrixUrl),
    );
    await manager.addProfile(
      '@alice:custom.domain',
      'pass1',
      undefined,
      'https://matrix.custom.domain',
      'https://app.custom.domain/',
    );

    await manager.addProfile('@alice:custom.domain', 'pass2');

    const profile = manager.getProfile('@alice:custom.domain')!;
    expect(profile.matrixUrl).toBe('https://matrix.custom.domain');
    expect(profile.realmServerUrl).toBe('https://app.custom.domain/');
  });

  it('uses localhost defaults for @user:localhost', async () => {
    loginStub.mockImplementationOnce(async (matrixUrl: string) =>
      fakeAuth('@dev:localhost', matrixUrl),
    );
    await manager.addProfile('@dev:localhost', 'password123');

    expect(loginStub).toHaveBeenCalledWith(
      'http://localhost:8008',
      'dev',
      'password123',
    );
    const profile = manager.getProfile('@dev:localhost')!;
    expect(profile.matrixUrl).toBe('http://localhost:8008');
    expect(profile.realmServerUrl).toBe('https://localhost:4201/');
  });

  it('adds a production profile with correct defaults', async () => {
    loginStub.mockImplementation(async (matrixUrl: string, username: string) =>
      fakeAuth(`@${username}:boxel.ai`, matrixUrl),
    );
    await manager.addProfile('@testuser:boxel.ai', 'password123');

    const profile = manager.getProfile('@testuser:boxel.ai')!;
    expect(profile.matrixUrl).toBe('https://matrix.boxel.ai');
    expect(profile.realmServerUrl).toBe('https://app.boxel.ai/');
    expect(profile.displayName).toBe('testuser · boxel.ai');
  });

  it('does not change active profile when adding a second profile', async () => {
    await manager.addProfile('@first:stack.cards', 'pass1');
    await manager.addProfile('@second:stack.cards', 'pass2');

    expect(manager.getActiveProfileId()).toBe('@first:stack.cards');
    expect(manager.listProfiles()).toHaveLength(2);
  });

  it('switches active profile', async () => {
    await manager.addProfile('@first:stack.cards', 'pass1');
    await manager.addProfile('@second:stack.cards', 'pass2');

    expect(manager.switchProfile('@second:stack.cards')).toBe(true);
    expect(manager.getActiveProfileId()).toBe('@second:stack.cards');
  });

  it('returns false when switching to nonexistent profile', () => {
    expect(manager.switchProfile('@nonexistent:stack.cards')).toBe(false);
  });

  it('removes a profile', async () => {
    await manager.addProfile('@testuser:stack.cards', 'password123');

    expect(await manager.removeProfile('@testuser:stack.cards')).toMatchObject({
      matrixUserId: '@testuser:stack.cards',
    });
    expect(manager.listProfiles()).toEqual([]);
    expect(manager.getActiveProfileId()).toBeNull();
  });

  it('reassigns active profile after removing the active one', async () => {
    await manager.addProfile('@first:stack.cards', 'pass1');
    await manager.addProfile('@second:stack.cards', 'pass2');
    manager.switchProfile('@first:stack.cards');

    await manager.removeProfile('@first:stack.cards');

    expect(manager.getActiveProfileId()).toBe('@second:stack.cards');
  });

  it('returns undefined when removing nonexistent profile', async () => {
    expect(
      await manager.removeProfile('@nonexistent:stack.cards'),
    ).toBeUndefined();
  });

  it('persists profiles to disk', async () => {
    await manager.addProfile(
      '@testuser:stack.cards',
      'password123',
      'Test User',
    );

    const manager2 = new ProfileManager(tmpDir);
    expect(manager2.listProfiles()).toEqual(['@testuser:stack.cards']);
    expect(manager2.getActiveProfileId()).toBe('@testuser:stack.cards');

    const profile = manager2.getProfile('@testuser:stack.cards')!;
    expect(profile.passwordFromEnv).toBe(true);
    expect(profile.realmServerToken).toBe('minted-server-token');
  });

  it.skipIf(process.platform === 'win32')(
    'sets file permissions to 0600',
    async () => {
      await manager.addProfile('@testuser:stack.cards', 'password123');

      const profilesFile = path.join(tmpDir, 'profiles.json');
      const stats = fs.statSync(profilesFile);
      const mode = stats.mode & 0o777;
      expect(mode).toBe(0o600);
    },
  );

  it('updates display name for existing profile', async () => {
    await manager.addProfile('@testuser:stack.cards', 'pass', 'Old Name');

    expect(manager.updateDisplayName('@testuser:stack.cards', 'New Name')).toBe(
      true,
    );

    const profile = manager.getProfile('@testuser:stack.cards');
    expect(profile!.displayName).toBe('New Name');
  });

  it('updateUrls replaces stored URLs and clears cached tokens', async () => {
    manager.addPasswordProfile('@testuser:my.server', {
      matrixUrl: 'https://matrix.old.server',
      realmServerUrl: 'https://realms.old.server/',
    });
    manager.setRealmServerToken('cached-server-token');
    manager.setRealmToken('https://realms.old.server/r/', 'cached-realm-token');

    const changed = manager.updateUrls('@testuser:my.server', {
      matrixUrl: 'https://matrix.new.server',
      realmServerUrl: 'https://realms.new.server/',
    });

    expect(changed).toBe(true);
    const profile = manager.getProfile('@testuser:my.server')!;
    expect(profile.matrixUrl).toBe('https://matrix.new.server');
    expect(profile.realmServerUrl).toBe('https://realms.new.server/');
    expect(profile.realmTokens).toBeUndefined();
    expect(profile.realmServerToken).toBeUndefined();
  });

  it('handles corrupted config file gracefully', async () => {
    const profilesFile = path.join(tmpDir, 'profiles.json');
    fs.writeFileSync(profilesFile, 'not valid json{{{');

    const freshManager = new ProfileManager(tmpDir);
    expect(freshManager.listProfiles()).toEqual([]);
  });

  it('handles valid JSON with invalid shape gracefully', () => {
    const profilesFile = path.join(tmpDir, 'profiles.json');
    fs.writeFileSync(profilesFile, JSON.stringify({ foo: 'bar' }));

    const freshManager = new ProfileManager(tmpDir);
    expect(freshManager.listProfiles()).toEqual([]);
  });

  // An unreadable store must be distinguishable from an empty one: discovery
  // reports the former as an error rather than as "no profiles".
  it('records a load error for a corrupted config file', () => {
    fs.writeFileSync(path.join(tmpDir, 'profiles.json'), 'not valid json{{{');

    const freshManager = new ProfileManager(tmpDir);
    expect(freshManager.listProfiles()).toEqual([]);
    expect(freshManager.getLoadError()).toMatch(/Could not read profiles file/);
  });

  it('records a load error for valid JSON with an unrecognized shape', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'profiles.json'),
      JSON.stringify({ foo: 'bar' }),
    );

    const freshManager = new ProfileManager(tmpDir);
    expect(freshManager.listProfiles()).toEqual([]);
    expect(freshManager.getLoadError()).toMatch(/not a recognizable profiles/);
  });

  it('has no load error when the store is genuinely absent', () => {
    const freshManager = new ProfileManager(tmpDir);
    expect(freshManager.listProfiles()).toEqual([]);
    expect(freshManager.getLoadError()).toBeNull();
  });

  it('has no load error for a well-formed store', async () => {
    await manager.addProfile('@testuser:stack.cards', 'password123');

    const freshManager = new ProfileManager(tmpDir);
    expect(freshManager.getLoadError()).toBeNull();
  });

  it('rejects unknown domains without explicit URLs', async () => {
    await expect(
      manager.addProfile('@alice:custom.domain', 'password123'),
    ).rejects.toThrow(/Unknown domain/);
  });

  it('allows unknown domains with explicit URLs', async () => {
    loginStub.mockImplementationOnce(async (matrixUrl: string) =>
      fakeAuth('@alice:custom.domain', matrixUrl),
    );
    await manager.addProfile(
      '@alice:custom.domain',
      'password123',
      undefined,
      'https://matrix.custom.domain',
      'https://app.custom.domain/',
    );

    const profile = manager.getProfile('@alice:custom.domain');
    expect(profile).toBeDefined();
    expect(profile!.matrixUrl).toBe('https://matrix.custom.domain');
    expect(profile!.realmServerUrl).toBe('https://app.custom.domain/');
  });
});

describe('withMatrixAuth', () => {
  let tmpDir: string;
  let deps: ProfileManagerDeps & {
    matrixLogin: ReturnType<typeof vi.fn>;
    matrixLogout: ReturnType<typeof vi.fn>;
  };
  let manager: ProfileManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-test-'));
    deps = {
      matrixLogin: vi.fn(async (matrixUrl: string, username: string) =>
        fakeAuth(`@${username}:stack.cards`, matrixUrl),
      ),
      matrixLogout: vi.fn(async () => {}),
    };
    manager = new ProfileManager(tmpDir, deps);
    vi.stubEnv('BOXEL_PASSWORD', '');
    vi.stubEnv('MATRIX_PASSWORD', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('signs a password profile in with the password in BOXEL_PASSWORD, and logs that sign-in out afterwards', async () => {
    vi.stubEnv('BOXEL_PASSWORD', 'example-password');
    manager.addPasswordProfile('@user:stack.cards');

    let userId = await manager.withMatrixAuth(async (auth) => auth.userId);

    expect(userId).toBe('@user:stack.cards');
    expect(deps.matrixLogin).toHaveBeenCalledWith(
      'https://matrix-staging.stack.cards',
      'user',
      'example-password',
    );
    expect(deps.matrixLogout).toHaveBeenCalledWith(
      'https://matrix-staging.stack.cards',
      'token-for-@user:stack.cards',
    );
  });

  it('reads MATRIX_PASSWORD when BOXEL_PASSWORD is not set', async () => {
    vi.stubEnv('MATRIX_PASSWORD', 'other-password');
    manager.addPasswordProfile('@user:stack.cards');

    await manager.withMatrixAuth(async () => {});

    expect(deps.matrixLogin).toHaveBeenCalledWith(
      'https://matrix-staging.stack.cards',
      'user',
      'other-password',
    );
  });

  it('logs the sign-in out when the work done with it fails', async () => {
    vi.stubEnv('BOXEL_PASSWORD', 'example-password');
    manager.addPasswordProfile('@user:stack.cards');

    await expect(
      manager.withMatrixAuth(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(deps.matrixLogout).toHaveBeenCalledOnce();
  });

  it('refuses a sign-in that lands on another account, and logs it out', async () => {
    vi.stubEnv('BOXEL_PASSWORD', 'example-password');
    manager.addPasswordProfile('@user:stack.cards');
    deps.matrixLogin.mockResolvedValueOnce(
      fakeAuth(
        '@someone-else:stack.cards',
        'https://matrix-staging.stack.cards',
      ),
    );
    let work = vi.fn();

    await expect(manager.withMatrixAuth(work)).rejects.toThrow(
      'Signed in to Matrix as @someone-else:stack.cards, not as profile "@user:stack.cards".',
    );
    expect(work).not.toHaveBeenCalled();
    expect(deps.matrixLogout).toHaveBeenCalledOnce();
  });

  it('refuses a password profile when neither password variable is set, naming them', async () => {
    manager.addPasswordProfile('@user:stack.cards');

    await expect(manager.withMatrixAuth(async () => {})).rejects.toThrow(
      /neither BOXEL_PASSWORD nor MATRIX_PASSWORD is set/,
    );
    expect(deps.matrixLogin).not.toHaveBeenCalled();
  });

  it('throws when no profile is active', async () => {
    await expect(manager.withMatrixAuth(async () => {})).rejects.toThrow(
      /No active profile/,
    );
  });

  it('refuses a profile saved with a Matrix token, saying how to sign in again, without using the token', async () => {
    writeProfiles(tmpDir, {
      profiles: {
        '@legacy:stack.cards': legacyMatrixProfile('@legacy:stack.cards'),
      },
      activeProfile: '@legacy:stack.cards',
    });
    let fresh = new ProfileManager(tmpDir, deps);
    let fn = vi.fn(async () => {});

    await expect(fresh.withMatrixAuth(fn)).rejects.toThrow(
      'Profile "@legacy:stack.cards" was signed in with Matrix, which the CLI no longer supports. Sign in again with `boxel profile add --staging`.',
    );
    expect(fn).not.toHaveBeenCalled();
    expect(deps.matrixLogin).not.toHaveBeenCalled();
    expect(deps.matrixLogout).not.toHaveBeenCalled();
  });

  it('refuses a profile with no sign-in at all', async () => {
    // A profile from before the CLI stored any token: matrix URL set but
    // no access token.
    fs.writeFileSync(
      path.join(tmpDir, 'profiles.json'),
      JSON.stringify(
        {
          activeProfile: '@legacy:stack.cards',
          profiles: {
            '@legacy:stack.cards': {
              displayName: 'Legacy',
              matrixUrl: 'https://matrix-staging.stack.cards',
              realmServerUrl: 'https://realms-staging.stack.cards/',
              password: 'old-password',
            },
          },
        },
        null,
        2,
      ),
    );
    const freshManager = new ProfileManager(tmpDir, deps);
    await expect(freshManager.withMatrixAuth(async () => {})).rejects.toThrow(
      /isn't signed in.*boxel profile add/,
    );
  });
});

describe('token storage', () => {
  let tmpDir: string;
  let manager: ProfileManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-test-'));
    manager = new ProfileManager(tmpDir, stubLogin());
    manager.addPasswordProfile(
      '@test:localhost',
      {
        matrixUrl: 'http://localhost:8008',
        realmServerUrl: 'http://localhost:4201/',
      },
      'Test',
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('stores and retrieves a realm token', () => {
    manager.setRealmToken('http://localhost:4201/my-realm/', 'jwt-123');
    expect(manager.getRealmToken('http://localhost:4201/my-realm/')).toBe(
      'jwt-123',
    );
  });

  it('stores and retrieves a realm server token', () => {
    manager.setRealmServerToken('server-jwt-456');
    expect(manager.getRealmServerToken()).toBe('server-jwt-456');
  });

  it('persists realm tokens to disk', () => {
    manager.setRealmToken('http://localhost:4201/my-realm/', 'jwt-123');

    let manager2 = new ProfileManager(tmpDir);
    expect(manager2.getRealmToken('http://localhost:4201/my-realm/')).toBe(
      'jwt-123',
    );
  });

  it('persists realm server token to disk', () => {
    manager.setRealmServerToken('server-jwt-456');

    let manager2 = new ProfileManager(tmpDir);
    expect(manager2.getRealmServerToken()).toBe('server-jwt-456');
  });

  it('returns undefined for unknown realm token', () => {
    expect(
      manager.getRealmToken('http://localhost:4201/nonexistent/'),
    ).toBeUndefined();
  });

  it('returns undefined for realm server token when not set', () => {
    expect(manager.getRealmServerToken()).toBeUndefined();
  });
});

describe('environment helpers', () => {
  it('detects staging environment', () => {
    expect(getEnvironmentFromMatrixId('@user:stack.cards')).toBe('staging');
  });

  it('detects production environment', () => {
    expect(getEnvironmentFromMatrixId('@user:boxel.ai')).toBe('production');
  });

  it('detects unknown environment', () => {
    expect(getEnvironmentFromMatrixId('@user:other.domain')).toBe('unknown');
  });

  it('extracts username from matrix ID', () => {
    expect(getUsernameFromMatrixId('@ctse:stack.cards')).toBe('ctse');
    expect(getUsernameFromMatrixId('@aallen90:boxel.ai')).toBe('aallen90');
  });

  it('extracts domain from matrix ID', () => {
    expect(getDomainFromMatrixId('@user:stack.cards')).toBe('stack.cards');
    expect(getDomainFromMatrixId('@user:boxel.ai')).toBe('boxel.ai');
  });

  it('returns correct short labels', () => {
    expect(getEnvironmentLabel('staging')).toBe('stack.cards');
    expect(getEnvironmentLabel('production')).toBe('boxel.ai');
    expect(getEnvironmentLabel('unknown')).toBe('unknown');
  });
});

describe('MatrixAuthError integration', () => {
  it('is throwable and identifiable via instanceof', () => {
    const err = new MatrixAuthError(401, 'rejected');
    expect(err).toBeInstanceOf(MatrixAuthError);
    expect(err.status).toBe(401);
  });
});

describe('migrateFromEnv', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-test-'));
    vi.stubEnv('MATRIX_URL', 'http://localhost:8008');
    vi.stubEnv('MATRIX_USERNAME', 'alice');
    vi.stubEnv('MATRIX_PASSWORD', 'pw');
    vi.stubEnv('REALM_SERVER_URL', 'http://localhost:4201/');
    stubServerSession();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keys the profile by the user id the homeserver signs in, and saves it as a password profile', async () => {
    let login = vi.fn(async (matrixUrl: string) =>
      fakeAuth('@alice:localhost', matrixUrl),
    );
    let logout = vi.fn(async () => {});
    let manager = new ProfileManager(tmpDir, {
      matrixLogin: login,
      matrixLogout: logout,
    });

    let result = await manager.migrateFromEnv();

    expect(login).toHaveBeenCalledWith('http://localhost:8008', 'alice', 'pw');
    expect(logout).toHaveBeenCalledWith(
      'http://localhost:8008',
      'token-for-@alice:localhost',
    );
    expect(result).toEqual({ profileId: '@alice:localhost', created: true });
    let profile = manager.getProfile('@alice:localhost')!;
    expect(profile.matrixUserId).toBe('@alice:localhost');
    expect(profile.matrixUrl).toBe('http://localhost:8008');
    expect(profile.realmServerUrl).toBe('http://localhost:4201/');
    expect(profile.passwordFromEnv).toBe(true);
    expect(profile.matrixAccessToken).toBeUndefined();
    expect(profile.realmServerToken).toBe('minted-server-token');
  });

  it('refreshes an existing profile and keeps its display name', async () => {
    let login = vi.fn(async (matrixUrl: string) =>
      fakeAuth('@alice:localhost', matrixUrl),
    );
    let manager = new ProfileManager(tmpDir, {
      matrixLogin: login,
      matrixLogout: vi.fn(async () => {}),
    });
    manager.addPasswordProfile(
      '@alice:localhost',
      {
        matrixUrl: 'http://localhost:8008',
        realmServerUrl: 'http://localhost:4201/',
      },
      'Alice',
    );

    let result = await manager.migrateFromEnv();

    expect(result).toMatchObject({
      profileId: '@alice:localhost',
      created: false,
    });
    expect(manager.getProfile('@alice:localhost')!.displayName).toBe('Alice');
  });

  it('answers the profile it saved over, so its caller can end what that held', async () => {
    writeProfiles(tmpDir, {
      profiles: {
        '@alice:localhost': legacyMatrixProfile('@alice:localhost', {
          matrixUrl: 'http://localhost:8008',
          realmServerUrl: 'http://localhost:4201/',
          matrixAccessToken: 'stored-matrix-token',
        }),
      },
      activeProfile: '@alice:localhost',
    });
    let manager = new ProfileManager(tmpDir, {
      matrixLogin: vi.fn(async (matrixUrl: string) =>
        fakeAuth('@alice:localhost', matrixUrl),
      ),
      matrixLogout: vi.fn(async () => {}),
    });

    let result = await manager.migrateFromEnv();

    expect(result?.replaced?.matrixAccessToken).toBe('stored-matrix-token');
    expect(
      manager.getProfile('@alice:localhost')!.matrixAccessToken,
    ).toBeUndefined();
  });
});

describe('boxel profile remove', () => {
  const matrixUrl = 'https://matrix-staging.stack.cards';
  const realmServerUrl = 'https://realms-staging.stack.cards/';
  const matrixId = '@user:stack.cards';
  let tmpDir: string;
  let manager: ProfileManager;
  let log: ReturnType<typeof vi.spyOn>;

  // The person at the terminal confirms, and every server answers.
  function deps() {
    return {
      prompt: vi.fn(async () => 'y'),
      revokeConnection: vi.fn(async () => true),
      matrixLogout: vi.fn(async () => {}),
      secureSignOut: vi.fn(async () => {}),
    } satisfies RemoveProfileDeps;
  }

  function warnings(): string[] {
    return log.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('Warning:'));
  }

  // A profile saved while the CLI still stored Matrix tokens.
  function saveMatrixProfile(overrides: Partial<Profile> = {}): void {
    writeProfiles(tmpDir, {
      profiles: {
        [matrixId]: legacyMatrixProfile(matrixId, {
          matrixUrl,
          realmServerUrl,
          ...overrides,
        }),
      },
      activeProfile: matrixId,
    });
    manager = new ProfileManager(tmpDir);
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-remove-'));
    manager = new ProfileManager(tmpDir);
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("signs out a Matrix profile's token and ends its secure session", async () => {
    saveMatrixProfile({
      secureSession: {
        token: 'secure-session-token',
        userId: matrixId,
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
    });
    let d = deps();

    await removeProfile(manager, matrixId, d);

    expect(manager.getProfile(matrixId)).toBeUndefined();
    expect(d.matrixLogout).toHaveBeenCalledWith(
      matrixUrl,
      `token-for-${matrixId}`,
    );
    expect(d.secureSignOut).toHaveBeenCalledWith(
      realmServerUrl,
      'secure-session-token',
    );
    expect(d.revokeConnection).not.toHaveBeenCalled();
    expect(warnings()).toEqual([]);
  });

  it("removes the profile, and warns with its device, when its token can't be signed out", async () => {
    saveMatrixProfile();
    let d = deps();
    d.matrixLogout.mockRejectedValueOnce(new Error('network down'));

    await removeProfile(manager, matrixId, d);

    expect(manager.getProfile(matrixId)).toBeUndefined();
    let [warning, ...rest] = warnings();
    expect(rest).toEqual([]);
    expect(warning).toMatch(/could not sign out its Matrix session/);
    expect(warning).toContain('DEVICE__user_stack_cards');
    expect(warning).toMatch(/Element/);
  });

  it('removes a password profile, signing nothing out on Matrix', async () => {
    manager.addPasswordProfile(matrixId, { matrixUrl, realmServerUrl });
    let d = deps();

    await removeProfile(manager, matrixId, d);

    expect(manager.getProfile(matrixId)).toBeUndefined();
    expect(d.matrixLogout).not.toHaveBeenCalled();
    expect(d.revokeConnection).not.toHaveBeenCalled();
    expect(warnings()).toEqual([]);
  });

  it("ends an OAuth profile's connection, and signs nothing out on Matrix", async () => {
    manager.addOAuthProfile(
      matrixId,
      {
        issuer: 'https://realms-staging.stack.cards',
        tokenEndpoint:
          'https://realms-staging.stack.cards/_oauth-provider/token',
        accessToken: 'access-token-placeholder',
        accessExpiresAt: '2099-01-01T00:00:00.000Z',
        connectionEndsAt: '2099-01-01T00:00:00.000Z',
      },
      { matrixUrl, realmServerUrl },
    );
    let d = deps();

    await removeProfile(manager, matrixId, d);

    expect(manager.getProfile(matrixId)).toBeUndefined();
    expect(d.revokeConnection).toHaveBeenCalledOnce();
    expect(d.matrixLogout).not.toHaveBeenCalled();
    expect(warnings()).toEqual([]);
  });

  it('ends the OAuth connection another process signed the profile in with while removing it was being confirmed', async () => {
    saveMatrixProfile();
    let signedInAgain = {
      issuer: 'https://realms-staging.stack.cards',
      tokenEndpoint: 'https://realms-staging.stack.cards/_oauth-provider/token',
      accessToken: 'signed-in-again',
      accessExpiresAt: '2099-01-01T00:00:00.000Z',
      connectionEndsAt: '2099-01-01T00:00:00.000Z',
    };
    let d = {
      ...deps(),
      // `boxel profile add` in another process, while the question is open.
      prompt: vi.fn(async () => {
        new ProfileManager(tmpDir).addOAuthProfile(matrixId, signedInAgain, {
          matrixUrl,
          realmServerUrl,
        });
        return 'y';
      }),
    };

    await removeProfile(manager, matrixId, d);

    expect(new ProfileManager(tmpDir).getProfile(matrixId)).toBeUndefined();
    expect(d.revokeConnection).toHaveBeenCalledOnce();
    expect(d.revokeConnection).toHaveBeenCalledWith(
      signedInAgain,
      signedInAgain,
    );
  });

  it('leaves the profile and its sign-ins alone when removing it is declined', async () => {
    saveMatrixProfile();
    let d = { ...deps(), prompt: vi.fn(async () => '') };

    await removeProfile(manager, matrixId, d);

    expect(manager.getProfile(matrixId)).toBeDefined();
    expect(d.matrixLogout).not.toHaveBeenCalled();
  });
});

describe('boxel profile add -u for a profile it signs in again', () => {
  const matrixUrl = 'https://matrix-staging.stack.cards';
  const matrixId = '@user:stack.cards';
  let tmpDir: string;
  let logout: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-add-u-'));
    logout = vi.fn(async () => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    stubServerSession();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('replaces a Matrix profile with a password profile, signing out its token, and ends the secure session a move to another realm server drops, on the servers that issued them', async () => {
    writeProfiles(tmpDir, {
      profiles: {
        [matrixId]: legacyMatrixProfile(matrixId, {
          matrixUrl,
          realmServerUrl: 'https://other-realm.example.test/',
          secureSession: {
            token: 'other-server-session',
            userId: matrixId,
            expiresAt: '2099-01-01T00:00:00.000Z',
          },
        }),
      },
      activeProfile: matrixId,
    });
    let manager = new ProfileManager(tmpDir, {
      matrixLogin: vi.fn(async () => ({
        accessToken: 'signed-in-again',
        userId: matrixId,
        deviceId: 'NEW_DEVICE',
        matrixUrl,
      })),
      matrixLogout: logout,
    });
    let d = {
      revokeConnection: vi.fn(async () => true),
      matrixLogout: vi.fn(async () => {}),
      secureSignOut: vi.fn(async () => {}),
    };

    await addProfileNonInteractive(
      manager,
      matrixId,
      'example-password',
      undefined,
      matrixUrl,
      'https://realms-staging.stack.cards/',
      d,
    );

    let profile = manager.getProfile(matrixId)!;
    expect(profile.passwordFromEnv).toBe(true);
    expect(profile.matrixAccessToken).toBeUndefined();
    expect(profile.realmServerUrl).toBe('https://realms-staging.stack.cards/');
    expect(profile.secureSession).toBeUndefined();
    // The sign-in that checked the password is logged out too.
    expect(logout).toHaveBeenCalledWith(matrixUrl, 'signed-in-again');
    expect(d.matrixLogout).toHaveBeenCalledWith(
      matrixUrl,
      `token-for-${matrixId}`,
    );
    expect(d.secureSignOut).toHaveBeenCalledWith(
      'https://other-realm.example.test/',
      'other-server-session',
    );
    expect(d.revokeConnection).not.toHaveBeenCalled();
  });
});
