import '../helpers/setup-realm-server.ts';
import * as fs from 'fs';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
// The workspace list and display name are read through Synapse's admin API.
import {
  ensureMatrixAdminUser,
  getTestPrerenderer,
  stopTestPrerenderServer,
} from '#realm-server/tests/helpers/index';
import { testOAuthProviderConfig } from '#realm-server/tests/helpers/oauth-provider';
import {
  createTestHome,
  matrixURL,
  reloadProfile,
  startTestRealmServer,
  stopTestRealmServer,
  TEST_PASSWORD,
  TEST_REALM_SERVER_URL,
  TEST_USERNAME,
  getTestDbAdapter,
  uniqueRealmName,
} from '../helpers/integration.ts';
import { runBoxel } from '../helpers/run-boxel.ts';
import {
  addOAuthProfile,
  resolveEnvironment,
} from '../../src/commands/profile.ts';
import { createRealm } from '../../src/commands/realm/create.ts';
import { listRealms } from '../../src/commands/realm/list.ts';
import { removeRealm } from '../../src/commands/realm/remove.ts';
import {
  OAuthNotOfferedError,
  oauthDeviceLogin,
  oauthLogin,
} from '../../src/lib/oauth-login.ts';
import type { ProfileManager } from '../../src/lib/profile-manager.ts';

const realmServerUrl = `${TEST_REALM_SERVER_URL}/`;
const secureOriginURL = new URL('https://secure.cli-oauth.test/secure');
const matrixId = `@${TEST_USERNAME}:localhost`;
// A realm only the test user can read, so a request that reaches it proves
// the realm accepted the OAuth token.
const PRIVATE_REALM = `${TEST_REALM_SERVER_URL}/private/`;

const environment = resolveEnvironment({
  matrixUrl: matrixURL.href,
  realmServerUrl,
}).environment;

// The test user signed in on the secure origin, as a window: the session the
// authorize and device pages answer under.
async function secureWindowSession(): Promise<string> {
  let signedIn = await fetch(`${realmServerUrl}_secure-session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/vnd.api+json',
      Origin: secureOriginURL.origin,
    },
    body: JSON.stringify({
      data: {
        type: 'secure-session',
        attributes: {
          username: TEST_USERNAME,
          password: TEST_PASSWORD,
          client: 'window',
        },
      },
    }),
  });
  if (signedIn.status !== 201) {
    throw new Error(`secure sign-in: ${signedIn.status}`);
  }
  return ((await signedIn.json()) as any).data.attributes.token;
}

// What the device page does with a code typed into it: looks it up, then
// allows it, under the test user's secure window session.
async function allowDeviceCode(userCode: string): Promise<void> {
  let session = await secureWindowSession();
  for (let [path, body] of [
    ['lookup', { user_code: userCode }],
    ['decision', { user_code: userCode, decision: 'allow', renew: true }],
  ] as const) {
    let response = await fetch(
      `${realmServerUrl}_oauth-provider/device/${path}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: secureOriginURL.origin,
          Authorization: `Bearer ${session}`,
        },
        body: JSON.stringify(body),
      },
    );
    if (response.status !== 200) {
      throw new Error(`device ${path}: ${response.status}`);
    }
  }
}

// The browser the CLI opens: it signs the test user in on the secure origin,
// allows the app on the authorize page, follows the provider's redirects
// with the cookies a browser keeps, and lands on the CLI's loopback. Any
// failure is kept for the test to report, since the CLI only sees a timeout.
function consentingBrowser() {
  let failure: unknown;
  let cookies = new Map<string, string>();
  async function get(url: string): Promise<Response> {
    let response = await fetch(url, {
      redirect: 'manual',
      headers: {
        Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
      },
    });
    for (let header of response.headers.getSetCookie()) {
      let [pair] = header.split(';');
      let index = pair.indexOf('=');
      cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    return response;
  }
  function redirectOf(response: Response, what: string): string {
    let location = response.headers.get('location');
    if (!location) {
      throw new Error(`${what}: ${response.status}, no redirect`);
    }
    return new URL(location, realmServerUrl).href;
  }
  async function drive(authorizeUrl: string) {
    let started = await get(authorizeUrl);
    let interaction = redirectOf(started, 'authorize');
    let uid = new URL(interaction).pathname.split('/').pop()!;

    let session = await secureWindowSession();

    let decided = await fetch(
      `${realmServerUrl}_oauth-provider/consent/${uid}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: secureOriginURL.origin,
          Authorization: `Bearer ${session}`,
        },
        body: JSON.stringify({ decision: 'allow', renew: true }),
      },
    );
    if (decided.status !== 201) {
      throw new Error(`consent: ${decided.status} ${await decided.text()}`);
    }
    let { ticket } = (await decided.json()) as { ticket: string };

    let finished = await get(
      `${realmServerUrl}_oauth-provider/interaction/${uid}/finish?${new URLSearchParams({ ticket })}`,
    );
    let resumed = await get(redirectOf(finished, 'finish'));
    let loopback = redirectOf(resumed, 'resume');
    await fetch(loopback);
  }
  return {
    openBrowserFn: vi.fn(async (url: string) => {
      void drive(url).catch((e) => {
        failure = e;
      });
      return true;
    }),
    failure: () => failure,
  };
}

async function signInWithOAuth(
  home: ReturnType<typeof createTestHome>,
): Promise<ProfileManager> {
  let browser = consentingBrowser();
  await addOAuthProfile(home.profileManager, environment, {
    isTty: () => false,
    // The browser above is here, whatever display the test machine has.
    noBrowserHere: () => false,
    oauthLogin: (options) =>
      oauthLogin({
        ...options,
        openBrowserFn: browser.openBrowserFn,
        log: () => {},
        timeoutMs: 30_000,
      }),
  });
  expect(browser.failure()).toBeUndefined();
  return reloadProfile(home.home);
}

describe('a profile signed in with OAuth (integration)', () => {
  let home: ReturnType<typeof createTestHome>;
  let pm: ProfileManager;

  beforeAll(async () => {
    await ensureMatrixAdminUser();
    await startTestRealmServer({
      secureOriginURL,
      oauthProvider: testOAuthProviderConfig(),
      realms: [
        {
          realmURL: new URL(PRIVATE_REALM),
          fileSystem: { 'hello.txt': 'hello from a private realm' },
          permissions: {
            [matrixId]: ['read', 'write', 'realm-owner'],
          },
        },
      ],
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    home = createTestHome();
    pm = await signInWithOAuth(home);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    home?.cleanup();
    await stopTestRealmServer();
  });

  it('keeps only the OAuth connection, in a file only its owner reads', () => {
    let profile = pm.getProfile(matrixId)!;
    expect(profile.oauth).toMatchObject({
      issuer: TEST_REALM_SERVER_URL,
      tokenEndpoint: `${TEST_REALM_SERVER_URL}/_oauth-provider/token`,
    });
    expect(profile.oauth!.refreshToken).toBeTruthy();
    expect(profile.matrixAccessToken).toBeUndefined();
    expect(profile.secureSession).toBeUndefined();
    let mode = fs.statSync(join(home.home, '.boxel-cli', 'profiles.json')).mode;
    expect(mode & 0o777).toBe(0o600);
  });

  it('may sign in to Boxel as its user', () => {
    expect(pm.getProfile(matrixId)!.oauth!.scope!.split(' ')).toContain(
      'boxel:sign-in-as-you',
    );
  });

  it('hands the browser a login token that signs in to Matrix as the user, once', async () => {
    let { loginToken } = await pm.mintLoginToken();
    let redeem = () =>
      fetch(new URL('_matrix/client/v3/login', matrixURL).href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'm.login.token', token: loginToken }),
      });

    let first = await redeem();
    expect(first.status).toBe(200);
    let signedIn = (await first.json()) as {
      user_id: string;
      access_token: string;
    };
    expect(signedIn.user_id).toBe(matrixId);
    expect((await redeem()).status).toBe(403);
    await fetch(new URL('_matrix/client/v3/logout', matrixURL).href, {
      method: 'POST',
      headers: { Authorization: `Bearer ${signedIn.access_token}` },
    });
  });

  it('lists the hidden workspaces with a session it keeps nowhere', async () => {
    let listed = await runBoxel(
      ['realm', 'list', '--all-accessible', '--json'],
      {
        home: home.home,
      },
    );
    expect(listed.ok, listed.stderr).toBe(true);
    expect(listed.stdout).toContain(PRIVATE_REALM);
    let saved = fs.readFileSync(
      join(home.home, '.boxel-cli', 'profiles.json'),
      'utf8',
    );
    let profile = JSON.parse(saved).profiles[matrixId];
    expect(profile.matrixAccessToken).toBeUndefined();
    expect(profile.realmServerToken).toBeUndefined();
  });

  it('reads a realm only its owner can, with the OAuth token', async () => {
    let response = await pm.authedRealmFetch(`${PRIVATE_REALM}hello.txt`, {
      headers: { Accept: 'application/vnd.card+source' },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('hello from a private realm');
    let anonymous = await fetch(`${PRIVATE_REALM}hello.txt`, {
      headers: { Accept: 'application/vnd.card+source' },
    });
    expect(anonymous.status).toBe(401);
  });

  it('gave the account a personal workspace, kept on the realm server', async () => {
    let listed = await listRealms({ profileManager: pm });
    expect(listed.error).toBeUndefined();
    expect(listed.realms.map((r) => r.url)).toContain(
      `${TEST_REALM_SERVER_URL}/${TEST_USERNAME}/personal/`,
    );
  });

  it('creates and removes a workspace, which the realm server lists and unlists', async () => {
    let name = uniqueRealmName();
    let created = await createRealm(name, 'OAuth workspace', {
      profileManager: pm,
    });
    expect(created.created).toBe(true);
    expect(await pm.getUserRealms()).toContain(created.realmUrl);

    let again = await createRealm(name, 'OAuth workspace', {
      profileManager: pm,
    });
    expect(again).toEqual({ realmUrl: created.realmUrl, created: false });

    let removed = await removeRealm({
      realmUrl: created.realmUrl,
      profileManager: pm,
    });
    expect(removed).toMatchObject({ removed: true, unlinked: true });
    expect(await pm.getUserRealms()).not.toContain(created.realmUrl);
  });

  it('keeps the connection when two boxel processes renew at once', async () => {
    // Both commands start with an access token they must renew, and both
    // read the same refresh token. Sent twice, it would end the connection.
    let file = join(home.home, '.boxel-cli', 'profiles.json');
    let config = JSON.parse(fs.readFileSync(file, 'utf8'));
    let before = config.profiles[matrixId].oauth;
    config.profiles[matrixId].oauth.accessExpiresAt = new Date(
      Date.now() - 1000,
    ).toISOString();
    fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });

    let runs = await Promise.all(
      [1, 2].map(() =>
        runBoxel(['file', 'list', '--realm', PRIVATE_REALM], {
          home: home.home,
        }),
      ),
    );

    for (let run of runs) {
      expect(run.stderr).not.toMatch(/ended/);
      expect(run.ok).toBe(true);
      expect(run.stdout).toContain('hello.txt');
    }
    let after = reloadProfile(home.home).getProfile(matrixId)!.oauth!;
    expect(after.refreshToken).not.toBe(before.refreshToken);
    expect(after.connectionEndsAt).toBe(before.connectionEndsAt);
    // The connection still renews.
    let third = await runBoxel(['file', 'list', '--realm', PRIVATE_REALM], {
      home: home.home,
    });
    expect(third.ok).toBe(true);
  });

  it('signs in with a code typed into the device page on another device', async () => {
    let shown = '';
    let allowed: Promise<void> | undefined;
    let result = await oauthDeviceLogin({
      realmServerUrl,
      log: (line) => {
        shown += `${line}\n`;
        let code =
          /\b[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}\b/.exec(
            line,
          )?.[0];
        if (code && !allowed) {
          allowed = allowDeviceCode(code);
        }
      },
    });
    await allowed;
    expect(shown).toContain(`${secureOriginURL.href}/device`);
    expect(result.user.userId).toBe(matrixId);
    expect(result.tokens.refreshToken).toBeTruthy();
    let response = await fetch(`${PRIVATE_REALM}hello.txt`, {
      headers: {
        Accept: 'application/vnd.card+source',
        Authorization: `Bearer ${result.tokens.accessToken}`,
      },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('hello from a private realm');
  });
});

// A realm-defined command that saves a Note card in the realm its input names
// and answers with the saved card's id, or with why the save threw.
const SAVE_NOTE_COMMAND = `
  import { CardDef, field, contains, StringField } from '@cardstack/base/card-api';
  import SaveCardCommand from '@cardstack/boxel-host/commands/save-card';
  import { Command } from '@cardstack/runtime-common';

  export class Note extends CardDef {
    static displayName = 'Note';
    @field body = contains(StringField);
  }

  export class SaveNoteInput extends CardDef {
    @field body = contains(StringField);
    @field realm = contains(StringField);
  }

  export class SaveNoteResult extends CardDef {
    @field savedId = contains(StringField);
    @field failure = contains(StringField);
  }

  export class SaveNoteCommand extends Command<
    typeof SaveNoteInput,
    typeof SaveNoteResult
  > {
    static actionVerb = 'Save';

    async getInputType() {
      return SaveNoteInput;
    }

    protected async run(input) {
      let note = new Note({ body: input.body });
      try {
        await new SaveCardCommand(this.commandContext).execute({
          card: note,
          realm: input.realm,
        });
        return new SaveNoteResult({ savedId: note.id });
      } catch (e) {
        return new SaveNoteResult({ failure: e?.message ?? String(e) });
      }
    }
  }
`;

const CAPTURE_TARGET = JSON.stringify({
  data: {
    type: 'card',
    attributes: { title: 'Captured with OAuth' },
    meta: {
      adoptsFrom: { module: '@cardstack/base/card-api', name: 'CardDef' },
    },
  },
});

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

// A realm whose home page a visitor who isn't signed in can view, so the
// realm server lets its owner mount it at a host URL. The server's site
// domain is `localhost`, so a site name is `http://<name>.localhost/`.
const HOSTED_REALM = `${TEST_REALM_SERVER_URL}/hosted/`;
const HOSTED_HOME = JSON.stringify({
  data: {
    type: 'card',
    attributes: { title: 'Hosted with OAuth' },
    meta: {
      adoptsFrom: { module: '@cardstack/base/card-api', name: 'CardDef' },
    },
  },
});

// run-command and capture render in a prerender tab on the realm server, so
// this suite renders for real. The realm admits only the test user, so a
// command that writes to it, or a capture of a card in it, succeeds only as
// that user.
describe('commands a profile signed in with OAuth runs on the realm server (integration)', () => {
  let home: ReturnType<typeof createTestHome>;

  beforeAll(async () => {
    await ensureMatrixAdminUser();
    await startTestRealmServer({
      secureOriginURL,
      oauthProvider: testOAuthProviderConfig(),
      prerenderer: await getTestPrerenderer(),
      realms: [
        {
          realmURL: new URL(PRIVATE_REALM),
          fileSystem: {
            'save-note-command.gts': SAVE_NOTE_COMMAND,
            'capture-target.json': CAPTURE_TARGET,
          },
          permissions: {
            [matrixId]: ['read', 'write', 'realm-owner'],
          },
        },
        {
          realmURL: new URL(HOSTED_REALM),
          fileSystem: { 'index.json': HOSTED_HOME },
          permissions: {
            '*': ['read'],
            [matrixId]: ['read', 'write', 'realm-owner'],
          },
        },
      ],
    });
    // The host URL routes and `POST /_capture` find a realm through the
    // registry, which a fixture realm isn't written to.
    await getTestDbAdapter()!.execute(
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username)
         VALUES ($1, 'source', 'hosted', $3), ($2, 'source', 'private', $3)
         ON CONFLICT (url) DO NOTHING`,
      { bind: [HOSTED_REALM, PRIVATE_REALM, TEST_USERNAME] },
    );
    vi.spyOn(console, 'log').mockImplementation(() => {});
    home = createTestHome();
    await signInWithOAuth(home);
  }, 600_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    home?.cleanup();
    try {
      await stopTestRealmServer();
    } finally {
      // The prerender server's port is process-wide, so the next suite's
      // getTestPrerenderer() needs it closed even when the teardown throws.
      await stopTestPrerenderServer();
    }
  }, 600_000);

  it('runs a command that writes a card, as the user', async () => {
    let run = await runBoxel(
      [
        'run-command',
        `${PRIVATE_REALM}save-note-command/SaveNoteCommand`,
        '--realm',
        PRIVATE_REALM,
        '--input',
        JSON.stringify({ body: 'saved with OAuth', realm: PRIVATE_REALM }),
        '--json',
      ],
      { home: home.home },
    );
    expect(run.ok, run.stderr).toBe(true);
    let result = run.json<{ status: string; result: string }>();
    expect(result.status).toBe('ready');
    let saved = JSON.parse(result.result).data.attributes;
    expect(saved.failure ?? undefined).toBeUndefined();
    expect(saved.savedId).toMatch(new RegExp(`^${PRIVATE_REALM}`));

    let pm = reloadProfile(home.home);
    let source = await pm.authedRealmFetch(`${saved.savedId}.json`, {
      headers: { Accept: 'application/vnd.card+source' },
    });
    expect(source.status).toBe(200);
    expect(JSON.parse(await source.text()).data.attributes.body).toBe(
      'saved with OAuth',
    );
  });

  it('captures a card and saves the image the server answers with', async () => {
    let out = fs.mkdtempSync(join(home.home, 'captures-'));
    let run = await runBoxel(
      ['capture', `${PRIVATE_REALM}capture-target`, '--out', out, '--json'],
      { home: home.home },
    );
    expect(run.ok, run.stderr).toBe(true);
    let result = run.json<{
      ok: boolean;
      captures: { status: string; file?: string; url: string | null }[];
    }>();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.captures).toHaveLength(1);
    expect(result.captures[0]).toMatchObject({ status: 'ok', url: null });
    let bytes = fs.readFileSync(result.captures[0].file!);
    expect(bytes.subarray(0, 4)).toEqual(PNG_SIGNATURE);
  });

  it('mounts a realm at a site name it claims, lists its host URLs and unmounts it', async () => {
    let siteURL = `http://site-${uniqueRealmName()}.localhost/`;
    let mounted = await runBoxel(
      ['realm', 'mount', HOSTED_REALM, siteURL, '--json'],
      { home: home.home },
    );
    expect(mounted.ok, mounted.stderr).toBe(true);
    let result = mounted.json<{
      hostURL: { id: string; url: string; kind: string; isCanonical: boolean };
      claimedSiteName?: string;
    }>();
    expect(result.hostURL).toMatchObject({
      url: siteURL,
      kind: 'site-name',
      isCanonical: true,
    });
    expect(result.claimedSiteName).toBe(new URL(siteURL).host);

    let listed = await runBoxel(
      ['realm', 'host-urls', HOSTED_REALM, '--json'],
      { home: home.home },
    );
    expect(listed.ok, listed.stderr).toBe(true);
    expect(
      listed.json<{ hostURLs: { url: string }[] }>().hostURLs.map((h) => h.url),
    ).toEqual([siteURL]);

    let unmounted = await runBoxel(
      ['realm', 'unmount', HOSTED_REALM, siteURL, '--json'],
      { home: home.home },
    );
    expect(unmounted.ok, unmounted.stderr).toBe(true);
    expect(unmounted.json<{ unmounted: boolean }>().unmounted).toBe(true);
    let after = await runBoxel(['realm', 'host-urls', HOSTED_REALM, '--json'], {
      home: home.home,
    });
    expect(after.ok, after.stderr).toBe(true);
    expect(after.json<{ hostURLs: unknown[] }>().hostURLs).toEqual([]);
  });

  it('captures with --url-only as the user, with a session the realm server mints', async () => {
    let run = await runBoxel(
      ['capture', `${PRIVATE_REALM}capture-target`, '--url-only', '--json'],
      { home: home.home },
    );
    let output = `${run.stdout}${run.stderr}`;
    expect(output).not.toContain('OAuth');
    // A capture the server doesn't persist has no served URL, but it was
    // made: the realm server answered it as the user.
    expect(output).toMatch(/"status": "(ok|error)"/);
    expect(output).not.toMatch(/401|403|Unauthorized|Forbidden/);
  });
});

describe('a realm server that offers no OAuth sign-in (integration)', () => {
  beforeAll(async () => {
    await startTestRealmServer({ fileSystem: {} });
  });

  afterAll(async () => {
    await stopTestRealmServer();
  });

  it('stops --oauth before opening a browser', async () => {
    let openBrowserFn = vi.fn(async () => true);
    await expect(
      oauthLogin({ realmServerUrl, openBrowserFn, log: () => {} }),
    ).rejects.toBeInstanceOf(OAuthNotOfferedError);
    expect(openBrowserFn).not.toHaveBeenCalled();
  });
});
