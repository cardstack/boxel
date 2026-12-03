import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ProfileManager } from '../../src/lib/profile-manager.js';
import { SsoTimeoutError } from '../../src/lib/sso-login.js';
import type { MatrixAuth } from '../../src/lib/auth.js';
import {
  addProfile,
  resolveEnvironment,
  type AddProfileDeps,
} from '../../src/commands/profile.js';

const { environment } = resolveEnvironment({ staging: true });
const matrixId = '@example-user:stack.cards';

function authFor(userId: string, accessToken = 'browser-token'): MatrixAuth {
  return {
    accessToken,
    deviceId: 'BROWSERDEVICE',
    userId,
    matrixUrl: environment.matrixUrl,
  };
}

// `boxel profile add` as the browser path runs it, with the browser and the
// terminal stood in for. `answers` maps each question to its reply; a question
// it has no reply for fails the test, so a test that gives none asserts that
// nothing was asked.
function deps({
  tty,
  answers = {},
  browserLogin = async () => authFor(matrixId),
  secureOrigin,
}: {
  tty: boolean;
  answers?: Record<string, string>;
  browserLogin?: AddProfileDeps['browserLogin'];
  // The secure origin the realm server says can sign a profile in; none
  // stands for a realm server without one.
  secureOrigin?: string;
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
      browserLogin: vi.fn(browserLogin),
      secureOriginForProfiles: vi.fn(async () => secureOrigin),
      secureSignOut: vi.fn(async () => {}),
      matrixLogout: vi.fn(async () => {}),
      ensurePersonalRealm: vi.fn(async () => ({
        outcome: 'has-realms' as const,
      })),
      prompt,
      isTty: () => tty,
    } satisfies AddProfileDeps,
  };
}

describe('boxel profile add through the browser', () => {
  let tmpDir: string;
  let manager: ProfileManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-add-'));
    manager = new ProfileManager(tmpDir);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('without a TTY', () => {
    it('saves the signed-in account without asking anything', async () => {
      let { prompt, deps: d } = deps({ tty: false });
      await addProfile(manager, environment, true, d);

      expect(prompt).not.toHaveBeenCalled();
      let profile = manager.getProfile(matrixId)!;
      expect(profile.matrixAccessToken).toBe('browser-token');
      expect(profile.displayName).toBe('example-user · stack.cards');
      expect(manager.getActiveProfileId()).toBe(matrixId);
      expect(d.ensurePersonalRealm).toHaveBeenCalledOnce();
    });

    it('replaces a stored profile for the same account and keeps its name', async () => {
      await manager.addProfileWithAuth(
        matrixId,
        authFor(matrixId, 'old-token'),
        'Example Name',
        environment.realmServerUrl,
      );

      let { prompt, deps: d } = deps({ tty: false });
      await addProfile(manager, environment, true, d);

      expect(prompt).not.toHaveBeenCalled();
      let profile = manager.getProfile(matrixId)!;
      expect(profile.matrixAccessToken).toBe('browser-token');
      expect(profile.displayName).toBe('Example Name');
    });

    it('leaves a different active profile active, and names the switch command', async () => {
      let otherId = '@other-example-user:stack.cards';
      await manager.addProfileWithAuth(
        otherId,
        authFor(otherId),
        undefined,
        environment.realmServerUrl,
      );

      let { prompt, deps: d } = deps({ tty: false });
      await addProfile(manager, environment, true, d);

      expect(prompt).not.toHaveBeenCalled();
      expect(manager.getProfile(matrixId)).toBeDefined();
      expect(manager.getActiveProfileId()).toBe(otherId);
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining(`boxel profile switch ${matrixId}`),
      );
    });

    it('leaves a different active profile active when a saved profile signs in again', async () => {
      let otherId = '@other-example-user:stack.cards';
      await manager.addProfileWithAuth(
        otherId,
        authFor(otherId),
        undefined,
        environment.realmServerUrl,
      );
      await manager.addProfileWithAuth(
        matrixId,
        authFor(matrixId, 'old-token'),
        undefined,
        environment.realmServerUrl,
      );

      let { deps: d } = deps({ tty: false });
      await addProfile(manager, environment, true, d);

      expect(manager.getProfile(matrixId)!.matrixAccessToken).toBe(
        'browser-token',
      );
      expect(manager.getActiveProfileId()).toBe(otherId);
    });

    it('names a new profile with --name', async () => {
      let { deps: d } = deps({ tty: false });
      await addProfile(manager, environment, true, d, { name: 'Chosen Name' });

      expect(manager.getProfile(matrixId)!.displayName).toBe('Chosen Name');
    });

    it('renames a stored profile it replaces with --name', async () => {
      await manager.addProfileWithAuth(
        matrixId,
        authFor(matrixId, 'old-token'),
        'Example Name',
        environment.realmServerUrl,
      );

      let { deps: d } = deps({ tty: false });
      await addProfile(manager, environment, true, d, { name: 'New Name' });

      expect(manager.getProfile(matrixId)!.displayName).toBe('New Name');
    });

    it('fails instead of falling back to a terminal password sign-in when the browser times out', async () => {
      let { prompt, deps: d } = deps({
        tty: false,
        browserLogin: async () => {
          throw new SsoTimeoutError('Timed out waiting for the browser.');
        },
      });
      await addProfile(manager, environment, true, d);

      expect(prompt).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringMatching(/BOXEL_PASSWORD=\.\.\. boxel profile add -u/),
      );
      expect(manager.listProfiles()).toEqual([]);
    });

    it('fails with --no-browser rather than asking for a username', async () => {
      let { prompt, deps: d } = deps({ tty: false });
      await addProfile(manager, environment, false, d);

      expect(d.browserLogin).not.toHaveBeenCalled();
      expect(prompt).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });
  });

  describe('on a realm server whose secure origin signs profiles in', () => {
    const SECURE_ORIGIN = 'https://secure.stack.cards/';
    const secureSession = {
      token: 'secure-session-token',
      userId: matrixId,
      expiresAt: '2099-01-01T00:00:00.000Z',
    };

    it('signs in there, and keeps the secure session with the profile', async () => {
      let { deps: d } = deps({
        tty: false,
        secureOrigin: SECURE_ORIGIN,
        browserLogin: async () => ({ ...authFor(matrixId), secureSession }),
      });
      await addProfile(manager, environment, true, d);

      expect(d.secureOriginForProfiles).toHaveBeenCalledWith(
        environment.realmServerUrl,
      );
      expect(d.browserLogin).toHaveBeenCalledWith(
        expect.objectContaining({ secureOriginUrl: SECURE_ORIGIN }),
      );
      let profile = manager.getProfile(matrixId)!;
      expect(profile.matrixAccessToken).toBe('browser-token');
      expect(profile).not.toHaveProperty('secureSession.secureSession');
      expect(profile.secureSession).toEqual(secureSession);
      expect(manager.getSecureSession()).toEqual(secureSession);
      expect(d.ensurePersonalRealm).toHaveBeenCalledWith(
        authFor(matrixId),
        environment.realmServerUrl,
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('Signed in to manage keys until'),
      );
    });

    it('ends a secure session whose login token could not be redeemed, on this realm server', async () => {
      let { deps: d } = deps({
        tty: false,
        secureOrigin: SECURE_ORIGIN,
        browserLogin: async (options) => {
          await options.discardSecureSession!(secureSession);
          throw new Error('The homeserver refused the login token.');
        },
      });
      await expect(addProfile(manager, environment, true, d)).rejects.toThrow(
        'refused the login token',
      );

      expect(d.secureSignOut).toHaveBeenCalledWith(
        environment.realmServerUrl,
        secureSession.token,
      );
      expect(manager.getProfile(matrixId)).toBeUndefined();
    });

    it('ends the secure session the profile had, which the new one replaces', async () => {
      await manager.addProfileWithAuth(
        matrixId,
        authFor(matrixId, 'old-token'),
        'Example Name',
        environment.realmServerUrl,
        { ...secureSession, token: 'old-secure-session' },
      );
      let { deps: d } = deps({
        tty: false,
        secureOrigin: SECURE_ORIGIN,
        browserLogin: async () => ({ ...authFor(matrixId), secureSession }),
      });
      await addProfile(manager, environment, true, d);

      expect(manager.getProfile(matrixId)!.secureSession).toEqual(
        secureSession,
      );
      expect(d.secureSignOut).toHaveBeenCalledWith(
        environment.realmServerUrl,
        'old-secure-session',
      );
    });

    it('ends the secure session a profile drops on moving to another realm server, on the server that issued it', async () => {
      await manager.addProfileWithAuth(
        matrixId,
        authFor(matrixId, 'old-token'),
        'Example Name',
        'https://other-realm.example.test/',
        { ...secureSession, token: 'other-server-session' },
      );
      let { deps: d } = deps({ tty: false });
      await addProfile(manager, environment, true, d);

      expect(manager.getProfile(matrixId)!.secureSession).toBeUndefined();
      expect(d.secureSignOut).toHaveBeenCalledWith(
        'https://other-realm.example.test/',
        'other-server-session',
      );
    });

    it('ends a replaced secure session on the server that issued it', async () => {
      await manager.addProfileWithAuth(
        matrixId,
        authFor(matrixId, 'old-token'),
        'Example Name',
        'https://other-realm.example.test/',
        { ...secureSession, token: 'other-server-session' },
      );
      let { deps: d } = deps({
        tty: false,
        secureOrigin: SECURE_ORIGIN,
        browserLogin: async () => ({ ...authFor(matrixId), secureSession }),
      });
      await addProfile(manager, environment, true, d);

      expect(manager.getProfile(matrixId)!.secureSession).toEqual(
        secureSession,
      );
      expect(d.secureSignOut).toHaveBeenCalledTimes(1);
      expect(d.secureSignOut).toHaveBeenCalledWith(
        'https://other-realm.example.test/',
        'other-server-session',
      );
    });

    it('keeps the secure session a profile had when the sign-in brings none', async () => {
      let kept = { ...secureSession, token: 'kept-secure-session' };
      await manager.addProfileWithAuth(
        matrixId,
        authFor(matrixId, 'old-token'),
        'Example Name',
        environment.realmServerUrl,
        kept,
      );
      let { deps: d } = deps({ tty: false });
      await addProfile(manager, environment, true, d);

      expect(manager.getProfile(matrixId)!.secureSession).toEqual(kept);
      expect(d.secureSignOut).not.toHaveBeenCalled();
    });

    it("ends a secure session that isn't for the account signed in, rather than keeping it", async () => {
      let { deps: d } = deps({
        tty: false,
        secureOrigin: SECURE_ORIGIN,
        browserLogin: async () => ({
          ...authFor(matrixId),
          secureSession: {
            ...secureSession,
            userId: '@someone-else:stack.cards',
          },
        }),
      });
      await addProfile(manager, environment, true, d);

      expect(manager.getProfile(matrixId)!.secureSession).toBeUndefined();
      expect(d.secureSignOut).toHaveBeenCalledWith(
        environment.realmServerUrl,
        'secure-session-token',
      );
    });

    it('opens the page --host-url names instead', async () => {
      let { environment: hostEnvironment } = resolveEnvironment({
        staging: true,
        hostUrl: 'https://host.example.test/',
      });
      let { deps: d } = deps({ tty: false, secureOrigin: SECURE_ORIGIN });
      await addProfile(manager, hostEnvironment, true, d);

      expect(d.secureOriginForProfiles).not.toHaveBeenCalled();
      expect(d.browserLogin).toHaveBeenCalledWith(
        expect.objectContaining({
          hostUrl: 'https://host.example.test/',
          secureOriginUrl: undefined,
        }),
      );
    });
  });

  describe('on a realm server whose secure origin cannot sign profiles in', () => {
    it("opens the host app's own page, as it always has", async () => {
      let { deps: d } = deps({ tty: false });
      await addProfile(manager, environment, true, d);

      expect(d.browserLogin).toHaveBeenCalledWith(
        expect.objectContaining({
          matrixUrl: environment.matrixUrl,
          hostUrl: environment.realmServerUrl,
          secureOriginUrl: undefined,
        }),
      );
      expect(manager.getProfile(matrixId)!.secureSession).toBeUndefined();
    });
  });

  describe('with a TTY', () => {
    it('saves the signed-in account without asking anything', async () => {
      let { prompt, deps: d } = deps({ tty: true });
      await addProfile(manager, environment, true, d);

      expect(prompt).not.toHaveBeenCalled();
      let profile = manager.getProfile(matrixId)!;
      expect(profile.matrixAccessToken).toBe('browser-token');
      expect(profile.displayName).toBe('example-user · stack.cards');
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('Profile created:'),
      );
    });

    it('replaces a stored profile for the same account without asking, keeps its name, and says so', async () => {
      await manager.addProfileWithAuth(
        matrixId,
        authFor(matrixId, 'old-token'),
        'Example Name',
        environment.realmServerUrl,
      );

      let { prompt, deps: d } = deps({ tty: true });
      await addProfile(manager, environment, true, d);

      expect(prompt).not.toHaveBeenCalled();
      let profile = manager.getProfile(matrixId)!;
      expect(profile.matrixAccessToken).toBe('browser-token');
      expect(profile.displayName).toBe('Example Name');
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('Profile updated:'),
      );
    });

    it('asks only whether to switch to the new profile, and leaves the active one when told no', async () => {
      let otherId = '@other-example-user:stack.cards';
      await manager.addProfileWithAuth(
        otherId,
        authFor(otherId),
        undefined,
        environment.realmServerUrl,
      );

      let { prompt, deps: d } = deps({
        tty: true,
        answers: { 'Switch to this profile now? [Y/n]: ': 'n' },
      });
      await addProfile(manager, environment, true, d);

      expect(prompt).toHaveBeenCalledOnce();
      expect(manager.getProfile(matrixId)).toBeDefined();
      expect(manager.getActiveProfileId()).toBe(otherId);
    });

    it('asks before making a profile signed in with a password active', async () => {
      let otherId = '@other-example-user:stack.cards';
      await manager.addProfileWithAuth(
        otherId,
        authFor(otherId),
        undefined,
        environment.realmServerUrl,
      );
      let passwordManager = new ProfileManager(tmpDir, {
        matrixLogin: vi.fn(async () => authFor(matrixId, 'password-token')),
      });
      let { deps: d } = deps({
        tty: true,
        answers: {
          'Username: ': 'example-user',
          'Display name [example-user · stack.cards]: ': '',
          'Switch to this profile now? [Y/n]: ': 'n',
        },
      });
      await addProfile(passwordManager, environment, false, {
        ...d,
        promptPassword: async () => 'example-password',
      });

      expect(passwordManager.getProfile(matrixId)).toBeDefined();
      expect(passwordManager.getActiveProfileId()).toBe(otherId);
    });
  });

  it('offers -n as the display name in a terminal password sign-in', async () => {
    let passwordManager = new ProfileManager(tmpDir, {
      matrixLogin: vi.fn(async () => authFor(matrixId, 'password-token')),
    });
    let { deps: d } = deps({
      tty: true,
      answers: {
        'Username: ': 'example-user',
        'Display name [Work]: ': '',
      },
    });
    await addProfile(
      passwordManager,
      environment,
      false,
      { ...d, promptPassword: async () => 'example-password' },
      { name: 'Work' },
    );

    expect(passwordManager.getProfile(matrixId)!.displayName).toBe('Work');
  });

  describe('for an account that already has a Matrix profile', () => {
    beforeEach(async () => {
      await manager.addProfileWithAuth(
        matrixId,
        authFor(matrixId, 'old-token'),
        'Example Name',
        environment.realmServerUrl,
      );
    });

    it('signs out the token the profile held before, and keeps the new one', async () => {
      let { deps: d } = deps({ tty: false });
      await addProfile(manager, environment, true, d);

      expect(manager.getProfile(matrixId)!.matrixAccessToken).toBe(
        'browser-token',
      );
      expect(d.matrixLogout).toHaveBeenCalledOnce();
      expect(d.matrixLogout).toHaveBeenCalledWith(
        environment.matrixUrl,
        'old-token',
      );
    });

    it('keeps the new profile, and warns with the old device, when signing the old token out fails', async () => {
      let { deps: d } = deps({ tty: false });
      d.matrixLogout.mockRejectedValueOnce(new Error('network down'));
      await addProfile(manager, environment, true, d);

      expect(manager.getProfile(matrixId)!.matrixAccessToken).toBe(
        'browser-token',
      );
      expect(process.exitCode).toBeUndefined();
      let warnings = vi
        .mocked(console.log)
        .mock.calls.map((call) => String(call[0]))
        .filter((line) => line.includes('Warning:'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(
        /could not sign out the replaced Matrix session \(device BROWSERDEVICE\)/,
      );
    });

    it("doesn't sign out a token the sign-in returned again", async () => {
      let { deps: d } = deps({
        tty: false,
        browserLogin: async () => authFor(matrixId, 'old-token'),
      });
      await addProfile(manager, environment, true, d);

      expect(manager.getProfile(matrixId)!.matrixAccessToken).toBe('old-token');
      expect(d.matrixLogout).not.toHaveBeenCalled();
    });

    it('signs out the token the profile held before when signing in again with a password', async () => {
      let passwordManager = new ProfileManager(tmpDir, {
        matrixLogin: vi.fn(async () => authFor(matrixId, 'password-token')),
      });
      let { deps: d } = deps({
        tty: true,
        answers: {
          'Username: ': 'example-user',
          'Overwrite? [y/N]: ': 'y',
          'Display name [example-user · stack.cards]: ': '',
        },
      });
      await addProfile(passwordManager, environment, false, {
        ...d,
        promptPassword: async () => 'example-password',
      });

      expect(passwordManager.getProfile(matrixId)!.matrixAccessToken).toBe(
        'password-token',
      );
      expect(d.matrixLogout).toHaveBeenCalledWith(
        environment.matrixUrl,
        'old-token',
      );
    });

    it('ends the secure session a password sign-in drops on moving to another realm server, on the server that issued it', async () => {
      await manager.addProfileWithAuth(
        matrixId,
        authFor(matrixId, 'old-token'),
        'Example Name',
        'https://other-realm.example.test/',
        {
          token: 'other-server-session',
          userId: matrixId,
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
      );
      let passwordManager = new ProfileManager(tmpDir, {
        matrixLogin: vi.fn(async () => authFor(matrixId, 'password-token')),
      });
      let { deps: d } = deps({
        tty: true,
        answers: {
          'Username: ': 'example-user',
          'Overwrite? [y/N]: ': 'y',
          'Display name [example-user · stack.cards]: ': '',
        },
      });
      await addProfile(passwordManager, environment, false, {
        ...d,
        promptPassword: async () => 'example-password',
      });

      let profile = passwordManager.getProfile(matrixId)!;
      expect(profile.realmServerUrl).toBe(environment.realmServerUrl);
      expect(profile.secureSession).toBeUndefined();
      expect(d.secureSignOut).toHaveBeenCalledWith(
        'https://other-realm.example.test/',
        'other-server-session',
      );
    });
  });
});
