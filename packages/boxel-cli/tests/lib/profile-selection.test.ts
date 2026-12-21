import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ProfileManager,
  type ProfilesConfig,
} from '../../src/lib/profile-manager.ts';
import type { MatrixAuth } from '../../src/lib/auth.ts';

// `selectProfile` is what `--profile` and `BOXEL_PROFILE` reach: one process
// acts as a saved profile other than the active one, and the profiles file —
// which every other terminal and agent session on the machine reads — keeps
// the active profile it had.

const ALICE = '@alice:example.test';
const BOB = '@bob:example.test';
const ALICE_SERVER = 'https://alice-realms.example.test/';
const BOB_SERVER = 'https://bob-realms.example.test/';

const MATRIX_URL = 'https://matrix.example.test/';

function auth(matrixId: string, accessToken = `token-for-${matrixId}`) {
  return {
    accessToken,
    userId: matrixId,
    deviceId: 'DEVICE',
    matrixUrl: MATRIX_URL,
  } satisfies MatrixAuth;
}

function addPasswordProfile(
  pm: ProfileManager,
  matrixId: string,
  name: string,
  realmServerUrl: string,
  realmServerToken?: string,
) {
  pm.addPasswordProfile(
    matrixId,
    { matrixUrl: MATRIX_URL, realmServerUrl },
    name,
    realmServerToken,
  );
}

let configDir: string;

function readStore(): ProfilesConfig {
  return JSON.parse(
    fs.readFileSync(path.join(configDir, 'profiles.json'), 'utf-8'),
  );
}

beforeEach(async () => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-select-'));
  let seed = new ProfileManager(configDir);
  // The first profile added becomes the active one.
  addPasswordProfile(seed, ALICE, 'Alice', ALICE_SERVER);
  addPasswordProfile(seed, BOB, 'Bob', BOB_SERVER);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(configDir, { recursive: true, force: true });
});

describe('selectProfile', () => {
  it('acts as the selected profile without changing the active one on disk', () => {
    let pm = new ProfileManager(configDir);
    pm.selectProfile(BOB);

    expect(pm.getActiveProfile()?.id).toBe(BOB);
    expect(pm.getActiveProfile()?.profile.realmServerUrl).toBe(BOB_SERVER);
    expect(pm.getActiveProfile()?.profile.matrixUserId).toBe(BOB);
    expect(readStore().activeProfile).toBe(ALICE);
    expect(new ProfileManager(configDir).getActiveProfileId()).toBe(ALICE);
  });

  it("saves tokens to the selected profile's entry, not the active one's", () => {
    let pm = new ProfileManager(configDir);
    pm.selectProfile(BOB);

    pm.setRealmServerToken('Bearer bob-server-token');
    pm.setRealmToken(`${BOB_SERVER}bob-realm/`, 'Bearer bob-realm-token');

    let store = readStore();
    expect(store.activeProfile).toBe(ALICE);
    expect(store.profiles[BOB].realmServerToken).toBe(
      'Bearer bob-server-token',
    );
    expect(store.profiles[BOB].realmTokens).toEqual({
      [`${BOB_SERVER}bob-realm/`]: 'Bearer bob-realm-token',
    });
    expect(store.profiles[ALICE].realmServerToken).toBeUndefined();
    expect(store.profiles[ALICE].realmTokens).toBeUndefined();
  });

  it('keeps a profile switch another process made while this one was running', () => {
    let running = new ProfileManager(configDir);
    running.selectProfile(BOB);

    // Another session switches the machine's active profile after this
    // process loaded the file.
    expect(new ProfileManager(configDir).switchProfile(BOB)).toBe(true);

    running.setRealmServerToken('Bearer bob-server-token');

    let store = readStore();
    expect(store.activeProfile).toBe(BOB);
    expect(store.profiles[BOB].realmServerToken).toBe(
      'Bearer bob-server-token',
    );
  });

  it("keeps another process's token refresh for a different profile", () => {
    let actingAsBob = new ProfileManager(configDir);
    actingAsBob.selectProfile(BOB);

    // Another session, acting as the active profile, refreshes its token.
    new ProfileManager(configDir).setRealmServerToken(
      'Bearer alice-server-token',
    );

    actingAsBob.setRealmServerToken('Bearer bob-server-token');

    let store = readStore();
    expect(store.profiles[ALICE].realmServerToken).toBe(
      'Bearer alice-server-token',
    );
    expect(store.profiles[BOB].realmServerToken).toBe(
      'Bearer bob-server-token',
    );
  });

  it('signs in as the selected profile, leaving the active one alone', async () => {
    vi.stubEnv('BOXEL_PASSWORD', 'bob-password');
    let logins: string[] = [];
    let pm = new ProfileManager(configDir, {
      matrixLogin: async (_matrixUrl, username, password) => {
        logins.push(`${username}:${password}`);
        return auth(`@${username}:example.test`, 'fresh-bob-token');
      },
      matrixLogout: async () => {},
    });
    pm.selectProfile(BOB);

    let userId = await pm.withMatrixAuth(async (a) => a.userId);

    expect(userId).toBe(BOB);
    expect(logins).toEqual(['bob:bob-password']);
    expect(readStore().activeProfile).toBe(ALICE);
  });

  it('replaces the profiles file whole, leaving no temporary file behind', () => {
    let pm = new ProfileManager(configDir);
    pm.selectProfile(BOB);
    pm.setRealmServerToken('Bearer bob-server-token');

    expect(fs.readdirSync(configDir)).toEqual(['profiles.json']);
  });

  it('refuses a profile that is not saved, naming the saved ones', () => {
    let pm = new ProfileManager(configDir);

    expect(() => pm.selectProfile('@carol:example.test')).toThrow(
      `No profile named "@carol:example.test". Saved profiles: ${ALICE}, ${BOB}. Run \`boxel profile list\` to see your profiles.`,
    );
    expect(pm.getActiveProfileId()).toBe(ALICE);
  });

  it('matches the profile ID exactly', () => {
    let pm = new ProfileManager(configDir);

    expect(() => pm.selectProfile('bob')).toThrow(/No profile named "bob"/);
  });

  it('refuses a profile signed in with Matrix, saying to sign in again', () => {
    let store = readStore();
    delete store.profiles[BOB].passwordFromEnv;
    store.profiles[BOB].matrixAccessToken = 'stored-matrix-token';
    fs.writeFileSync(
      path.join(configDir, 'profiles.json'),
      JSON.stringify(store),
    );
    let pm = new ProfileManager(configDir);

    expect(() => pm.selectProfile(BOB)).toThrow(
      `Profile "${BOB}" was signed in with Matrix, which the CLI no longer supports. Sign in again with \`boxel profile add --realm-server-url ${BOB_SERVER} --matrix-url ${MATRIX_URL}\`.`,
    );
    expect(pm.getActiveProfileId()).toBe(ALICE);
  });

  it('refuses an active profile signed in with Matrix before serving the tokens it cached', async () => {
    let store = readStore();
    delete store.profiles[ALICE].passwordFromEnv;
    store.profiles[ALICE].matrixAccessToken = 'stored-matrix-token';
    store.profiles[ALICE].realmServerToken = 'cached-server-token';
    store.profiles[ALICE].realmTokens = {
      'https://alice-realms.example.test/alice/realm/': 'cached-realm-token',
    };
    fs.writeFileSync(
      path.join(configDir, 'profiles.json'),
      JSON.stringify(store),
    );
    let pm = new ProfileManager(configDir);
    let refusal = `Profile "${ALICE}" was signed in with Matrix, which the CLI no longer supports.`;

    await expect(pm.getOrRefreshServerToken()).rejects.toThrow(refusal);
    await expect(
      pm.getRealmTokenForUrl('https://alice-realms.example.test/alice/realm/'),
    ).rejects.toThrow(refusal);
  });

  it('refuses when the profiles file cannot be read', () => {
    fs.writeFileSync(path.join(configDir, 'profiles.json'), '{ not json');
    let pm = new ProfileManager(configDir);

    expect(() => pm.selectProfile(BOB)).toThrow(/Could not read profiles file/);
  });
});

// Every terminal and agent session on the machine shares the profiles file,
// and most act as the same profile. A save writes only what it changed, so
// it keeps what the others saved since this process loaded the file.
describe('saving alongside other processes', () => {
  it('keeps a sign-in and the realm tokens another process saved for the same profile', async () => {
    let running = new ProfileManager(configDir);

    let other = new ProfileManager(configDir);
    addPasswordProfile(
      other,
      ALICE,
      'Alice',
      ALICE_SERVER,
      'Bearer fresh-alice-server',
    );
    other.setRealmToken(`${ALICE_SERVER}realm2/`, 'Bearer realm2-token');

    running.setRealmToken(`${ALICE_SERVER}realm1/`, 'Bearer realm1-token');

    let alice = readStore().profiles[ALICE];
    expect(alice.realmServerToken).toBe('Bearer fresh-alice-server');
    expect(alice.realmTokens).toEqual({
      [`${ALICE_SERVER}realm1/`]: 'Bearer realm1-token',
      [`${ALICE_SERVER}realm2/`]: 'Bearer realm2-token',
    });

    // A later save from the same process doesn't write its earlier change
    // over what was saved in between.
    new ProfileManager(configDir).setRealmServerToken('Bearer other-server');
    running.setRealmToken(`${ALICE_SERVER}realm3/`, 'Bearer realm3-token');

    alice = readStore().profiles[ALICE];
    expect(alice.realmServerToken).toBe('Bearer other-server');
    expect(Object.keys(alice.realmTokens!)).toHaveLength(3);
  });

  it('keeps the realm tokens and secure session another process saved when the profile signs in again', () => {
    let pm = new ProfileManager(configDir);

    let other = new ProfileManager(configDir);
    other.setRealmToken(`${ALICE_SERVER}realm1/`, 'Bearer realm1-token');
    other.setSecureSession({
      token: 'held',
      userId: ALICE,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    addPasswordProfile(pm, ALICE, 'Alice', ALICE_SERVER, 'Bearer fresh-server');

    let alice = readStore().profiles[ALICE];
    expect(alice.realmServerToken).toBe('Bearer fresh-server');
    expect(alice.realmTokens).toEqual({
      [`${ALICE_SERVER}realm1/`]: 'Bearer realm1-token',
    });
    expect(alice.secureSession?.token).toBe('held');
    expect(alice.matrixAccessToken).toBeUndefined();
  });

  it('leaves a profile another process removed removed', async () => {
    let running = new ProfileManager(configDir);
    running.selectProfile(BOB);

    await new ProfileManager(configDir).removeProfile(BOB);

    running.setRealmServerToken('Bearer bob-server-token');
    running.setRealmToken(`${BOB_SERVER}bob-realm/`, 'Bearer bob-realm-token');

    let store = readStore();
    expect(store.profiles[BOB]).toBeUndefined();
    expect(Object.keys(store.profiles)).toEqual([ALICE]);
  });

  it('makes an added profile active only when the file has no active profile', async () => {
    let emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-profile-add-'));
    try {
      let early = new ProfileManager(emptyDir);
      addPasswordProfile(
        new ProfileManager(emptyDir),
        ALICE,
        'Alice',
        ALICE_SERVER,
      );

      addPasswordProfile(early, BOB, 'Bob', BOB_SERVER);

      let store = JSON.parse(
        fs.readFileSync(path.join(emptyDir, 'profiles.json'), 'utf-8'),
      ) as ProfilesConfig;
      expect(store.activeProfile).toBe(ALICE);
      expect(Object.keys(store.profiles).sort()).toEqual([ALICE, BOB]);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('forgets only the secure session it holds', () => {
    let session = (token: string) => ({
      token,
      userId: ALICE,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    new ProfileManager(configDir).setSecureSession(session('held'));
    let running = new ProfileManager(configDir);
    new ProfileManager(configDir).setSecureSession(session('newer'));

    running.clearSecureSession();

    expect(readStore().profiles[ALICE].secureSession?.token).toBe('newer');
  });
});

describe('writing the profiles file', () => {
  function failingRename(code: string) {
    return () => {
      throw Object.assign(new Error(`rename failed: ${code}`), { code });
    };
  }

  it('removes the temporary file and rethrows when it cannot be moved into place', () => {
    let before = fs.readFileSync(
      path.join(configDir, 'profiles.json'),
      'utf-8',
    );
    let pm = new ProfileManager(configDir, {
      renameFile: failingRename('EXDEV'),
    });

    expect(() => pm.setRealmServerToken('Bearer alice-server-token')).toThrow(
      /EXDEV/,
    );
    expect(fs.readdirSync(configDir)).toEqual(['profiles.json']);
    expect(
      fs.readFileSync(path.join(configDir, 'profiles.json'), 'utf-8'),
    ).toBe(before);
  });

  it('writes in place, without leaving the temporary file, when the rename is refused', () => {
    let pm = new ProfileManager(configDir, {
      renameFile: failingRename('EPERM'),
    });

    pm.setRealmServerToken('Bearer alice-server-token');

    expect(fs.readdirSync(configDir)).toEqual(['profiles.json']);
    expect(readStore().profiles[ALICE].realmServerToken).toBe(
      'Bearer alice-server-token',
    );
  });
});
