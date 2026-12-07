import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { browse, registerBrowseCommand } from '../../src/commands/browse.ts';
import { capture, registerCaptureCommand } from '../../src/commands/capture.ts';
import { runCommand } from '../../src/commands/run-command.ts';
import { BoxelCLIClient } from '../../src/lib/boxel-cli-client.ts';
import { ProfileManager } from '../../src/lib/profile-manager.ts';
import {
  RealmSyncBase,
  describeOAuthPolicyRefusal,
} from '../../src/lib/realm-sync-base.ts';

const REALM_SERVER_URL = 'https://realms.example.test/';
const REALM_URL = `${REALM_SERVER_URL}example-user/example-realm/`;
const USER_ID = '@example-user:example.test';

const MATRIX_URL = 'https://matrix.example.test/';

describe('commands an OAuth profile runs by signing in as its user', () => {
  let dir: string;
  let pm: ProfileManager;
  let requests: { method: string; url: string; authorization: string | null }[];
  let signInAsYou: () => Response;
  let signInBodies: unknown[];

  function addProfile(scope: string) {
    pm.addOAuthProfile(
      USER_ID,
      {
        issuer: REALM_SERVER_URL.replace(/\/$/, ''),
        tokenEndpoint: `${REALM_SERVER_URL}_oauth-provider/token`,
        accessToken: 'access-token-placeholder',
        refreshToken: 'refresh-token-placeholder',
        accessExpiresAt: new Date(Date.now() + 600_000).toISOString(),
        connectionEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
        scope,
      },
      { matrixUrl: MATRIX_URL, realmServerUrl: REALM_SERVER_URL },
    );
  }

  function jsonApi(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/vnd.api+json' },
    });
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-oauth-sign-in-as-'));
    pm = new ProfileManager(dir);
    addProfile('boxel:read boxel:write boxel:sign-in-as-you');
    requests = [];
    signInBodies = [];
    signInAsYou = () =>
      jsonApi(201, {
        data: {
          type: 'realm-server-session',
          attributes: {
            token: 'server-session',
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          },
        },
      });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        let url = input instanceof Request ? input.url : String(input);
        let method = init?.method ?? 'GET';
        requests.push({
          method,
          url,
          authorization: new Headers(init?.headers).get('Authorization'),
        });
        if (url === `${REALM_SERVER_URL}_oauth-sign-in-token`) {
          let body = JSON.parse(String(init?.body));
          signInBodies.push(body);
          let purpose = body.data.attributes.for;
          if (purpose === 'browser') {
            let refused = signInAsYou();
            return refused.ok
              ? jsonApi(201, {
                  data: {
                    type: 'login-token',
                    attributes: {
                      loginToken: 'login-token',
                      expiresInMs: 120_000,
                    },
                  },
                })
              : refused;
          }
          return signInAsYou();
        }
        if (url === `${REALM_SERVER_URL}_oauth-provider/token`) {
          return new Response(
            JSON.stringify({
              access_token: 'renewed-access-token',
              refresh_token: 'renewed-refresh-token',
              expires_in: 600,
              token_type: 'Bearer',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url === `${REALM_SERVER_URL}_capture`) {
          return jsonApi(201, {
            data: {
              type: 'capture-result',
              attributes: {
                status: 'ready',
                contentType: 'image/png',
                captures: [
                  {
                    name: null,
                    url: `${REALM_URL}captures/Card-1.png`,
                    width: 800,
                    height: 600,
                    deviceScaleFactor: 1,
                  },
                ],
              },
            },
          });
        }
        return new Response('unexpected request', { status: 500 });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('asks the realm server for a session for getServerToken, and keeps none', async () => {
    let token = await new BoxelCLIClient(pm).getServerToken();

    expect(token).toBe('server-session');
    expect(requests).toEqual([
      {
        method: 'POST',
        url: `${REALM_SERVER_URL}_oauth-sign-in-token`,
        authorization: 'Bearer access-token-placeholder',
      },
    ]);
    expect(signInBodies).toEqual([
      { data: { type: 'oauth-sign-in-token', attributes: { for: 'session' } } },
    ]);
    // Nothing it minted is kept in the profiles file.
    let saved = fs.readFileSync(path.join(dir, 'profiles.json'), 'utf8');
    expect(saved).not.toContain('server-session');
  });

  it('captures with --url-only using that session', async () => {
    let result = await capture(`${REALM_URL}Card/1`, {
      profileManager: pm,
      realm: REALM_URL,
      urlOnly: true,
    });

    expect(result.ok).toBe(true);
    expect(result.captures[0]).toMatchObject({
      status: 'ok',
      url: `${REALM_URL}captures/Card-1.png`,
    });
    let captureRequest = requests.find(
      (r) => r.url === `${REALM_SERVER_URL}_capture`,
    );
    expect(captureRequest?.authorization).toBe('server-session');
  });

  it('opens boxel browse signed in, with a login token', async () => {
    let openBrowserFn = vi.fn().mockResolvedValue(true);

    await browse(undefined, {
      profileManager: pm,
      openBrowserFn,
      log: () => {},
    });

    expect(openBrowserFn).toHaveBeenCalledTimes(1);
    let opened = new URL(openBrowserFn.mock.calls[0][0]);
    expect(opened.searchParams.get('loginToken')).toBe('login-token');
    expect(opened.searchParams.has('signInAs')).toBe(false);
    expect(requests).toEqual([
      {
        method: 'POST',
        url: `${REALM_SERVER_URL}_oauth-sign-in-token`,
        authorization: 'Bearer access-token-placeholder',
      },
    ]);
  });

  it('says to sign in again when the connection may not sign in as its user', async () => {
    signInAsYou = () =>
      new Response(JSON.stringify({ error: 'insufficient_scope' }), {
        status: 403,
        headers: {
          'WWW-Authenticate':
            'Bearer error="insufficient_scope", scope="boxel:sign-in-as-you"',
        },
      });
    let signInAgain =
      'Sign in again with `boxel profile add --realm-server-url https://realms.example.test/ --matrix-url https://matrix.example.test/`.';

    await expect(new BoxelCLIClient(pm).getServerToken()).rejects.toThrow(
      signInAgain,
    );
    let result = await capture(`${REALM_URL}Card/1`, {
      profileManager: pm,
      realm: REALM_URL,
      urlOnly: true,
    });
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain(signInAgain);
    expect(
      requests.filter(
        (r) => r.url !== `${REALM_SERVER_URL}_oauth-sign-in-token`,
      ),
    ).toEqual([]);
  });

  it("says the realm server may be older than the CLI when it doesn't serve the route", async () => {
    signInAsYou = () => new Response('Not Found', { status: 404 });

    let error = await new BoxelCLIClient(pm).getServerToken().catch((e) => e);
    expect(error.message).toContain(
      `The realm server at ${REALM_SERVER_URL} doesn't let the CLI sign in to Boxel as you: it may be older than this CLI.`,
    );
    expect(error.message).not.toContain('Sign in again');
  });

  it("says to sign in again when the profile's account no longer exists", async () => {
    signInAsYou = () =>
      jsonApi(401, {
        errors: [
          {
            status: '401',
            code: 'signed-out',
            detail: 'this account no longer exists',
          },
        ],
      });

    let error = await new BoxelCLIClient(pm).getServerToken().catch((e) => e);
    // The 401 could have been an expired access token, so the CLI renews it
    // and asks once more before it says so.
    expect(
      requests
        .filter((r) => r.url === `${REALM_SERVER_URL}_oauth-sign-in-token`)
        .map((r) => r.authorization),
    ).toEqual([
      'Bearer access-token-placeholder',
      'Bearer renewed-access-token',
    ]);
    expect(error.message).toBe(
      `The account this profile signed in as no longer exists on ${REALM_SERVER_URL}. ` +
        'Sign in again with `boxel profile add --realm-server-url https://realms.example.test/ --matrix-url https://matrix.example.test/`.',
    );
  });
});

// The bearer challenge a realm server sends with a `403` when the OAuth
// connection doesn't hold a scope the route needs. It names the scopes to
// sign in again for: the ones the connection holds as well as the one the
// route needs. With no scope, no OAuth token can do it.
function insufficientScope(scope?: string): Response {
  return new Response(JSON.stringify({ error: 'insufficient_scope' }), {
    status: 403,
    headers: {
      'Content-Type': 'application/json',
      'WWW-Authenticate':
        scope === undefined
          ? 'Bearer error="insufficient_scope"'
          : `Bearer error="insufficient_scope", scope="${scope}"`,
    },
  });
}

describe('commands an OAuth profile runs with its access token', () => {
  let dir: string;
  let pm: ProfileManager;
  let requests: { url: string; authorization: string | null; body: unknown }[];
  let respond: (url: string) => Response;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-oauth-commands-'));
    pm = new ProfileManager(dir);
    pm.addOAuthProfile(
      USER_ID,
      {
        issuer: REALM_SERVER_URL.replace(/\/$/, ''),
        tokenEndpoint: `${REALM_SERVER_URL}_oauth-provider/token`,
        accessToken: 'access-token-placeholder',
        refreshToken: 'refresh-token-placeholder',
        accessExpiresAt: new Date(Date.now() + 600_000).toISOString(),
        connectionEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
        scope: 'boxel:read',
      },
      {
        matrixUrl: 'https://matrix.example.test/',
        realmServerUrl: REALM_SERVER_URL,
      },
    );
    requests = [];
    respond = () => new Response('unexpected request', { status: 500 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        let url = input instanceof Request ? input.url : String(input);
        let headers = new Headers(init?.headers);
        requests.push({
          url,
          authorization: headers.get('Authorization'),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return respond(url);
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function commandResult(): Response {
    return new Response(
      JSON.stringify({
        data: {
          type: 'run-command-result',
          attributes: { status: 'ready', cardResultString: '{"ok":true}' },
        },
      }),
      { status: 201, headers: { 'Content-Type': 'application/vnd.api+json' } },
    );
  }

  it('sends boxel run-command with the access token', async () => {
    respond = commandResult;

    let result = await runCommand('example-command', REALM_URL, {
      profileManager: pm,
    });

    expect(result).toEqual({
      status: 'ready',
      result: '{"ok":true}',
      error: null,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: `${REALM_SERVER_URL}_run-command`,
      authorization: 'Bearer access-token-placeholder',
    });
  });

  it("sends the library's runCommand with the access token", async () => {
    respond = commandResult;

    let result = await new BoxelCLIClient(pm).runCommand(
      REALM_SERVER_URL,
      REALM_URL,
      'example-command',
    );

    expect(result.status).toBe('ready');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: `${REALM_SERVER_URL}_run-command`,
      authorization: 'Bearer access-token-placeholder',
    });
  });

  it('says which access a command needs when the connection only reads', async () => {
    respond = () => insufficientScope('boxel:read boxel:write');
    let expected =
      "Running a command needs a connection that allows boxel:write, and this profile's OAuth connection doesn't. " +
      'Run `boxel profile add --realm-server-url https://realms.example.test/ --matrix-url https://matrix.example.test/` again to get one that does.';

    expect(
      await runCommand('example-command', REALM_URL, { profileManager: pm }),
    ).toEqual({ status: 'error', error: expected });
    expect(
      await new BoxelCLIClient(pm).runCommand(
        REALM_SERVER_URL,
        REALM_URL,
        'example-command',
      ),
    ).toEqual({ status: 'error', error: expected });
  });

  it('captures a card with the access token and saves the bytes it answers with', async () => {
    let bytes = Buffer.from('capture bytes');
    respond = () =>
      new Response(
        JSON.stringify({
          data: {
            type: 'capture-result',
            attributes: {
              status: 'ready',
              contentType: 'image/png',
              captures: [
                {
                  name: null,
                  url: null,
                  width: 800,
                  height: 600,
                  deviceScaleFactor: 1,
                  base64: bytes.toString('base64'),
                },
              ],
            },
          },
        }),
        {
          status: 201,
          headers: { 'Content-Type': 'application/vnd.api+json' },
        },
      );
    let out = path.join(dir, 'captures');

    let result = await capture(`${REALM_URL}Card/1`, {
      profileManager: pm,
      realm: REALM_URL,
      out,
    });

    expect(result.ok).toBe(true);
    expect(result.captures).toHaveLength(1);
    expect(result.captures[0]).toMatchObject({ status: 'ok', url: null });
    expect(fs.readFileSync(result.captures[0].file!)).toEqual(bytes);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: `${REALM_SERVER_URL}_capture`,
      authorization: 'Bearer access-token-placeholder',
    });
  });

  it('says which access a capture needs when the connection lacks it', async () => {
    respond = () => insufficientScope('boxel:read boxel:write');

    let result = await capture(`${REALM_URL}Card/1`, {
      profileManager: pm,
      realm: REALM_URL,
      out: path.join(dir, 'captures'),
    });

    expect(result.ok).toBe(false);
    expect(result.captures[0].error).toBe(
      "Capturing a card needs a connection that allows boxel:write, and this profile's OAuth connection doesn't. " +
        'Run `boxel profile add --realm-server-url https://realms.example.test/ --matrix-url https://matrix.example.test/` again to get one that does.',
    );
  });

  it('names each scope that would do when the connection lacks several', async () => {
    // A read route is mapped under boxel:read and boxel:write alike, so its
    // challenge names both, and either one would do.
    let signInOnly = new ProfileManager(
      fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-oauth-sign-in-only-')),
    );
    signInOnly.addOAuthProfile(
      USER_ID,
      {
        issuer: REALM_SERVER_URL.replace(/\/$/, ''),
        tokenEndpoint: `${REALM_SERVER_URL}_oauth-provider/token`,
        accessToken: 'access-token-placeholder',
        refreshToken: 'refresh-token-placeholder',
        accessExpiresAt: new Date(Date.now() + 600_000).toISOString(),
        connectionEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
        scope: 'boxel:sign-in-as-you',
      },
      {
        matrixUrl: 'https://matrix.example.test/',
        realmServerUrl: REALM_SERVER_URL,
      },
    );
    respond = () =>
      insufficientScope('boxel:sign-in-as-you boxel:read boxel:write');

    let result = await runCommand('example-command', REALM_URL, {
      profileManager: signInOnly,
    });

    expect(result).toMatchObject({
      status: 'error',
      error: expect.stringContaining(
        'needs a connection that allows boxel:read or boxel:write, ',
      ),
    });
  });

  it("names every scope the challenge does when the connection's scopes weren't recorded, or are stale", async () => {
    let unrecorded = new ProfileManager(
      fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-oauth-unrecorded-')),
    );
    unrecorded.addOAuthProfile(
      USER_ID,
      {
        issuer: REALM_SERVER_URL.replace(/\/$/, ''),
        tokenEndpoint: `${REALM_SERVER_URL}_oauth-provider/token`,
        accessToken: 'access-token-placeholder',
        refreshToken: 'refresh-token-placeholder',
        accessExpiresAt: new Date(Date.now() + 600_000).toISOString(),
        connectionEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
      {
        matrixUrl: 'https://matrix.example.test/',
        realmServerUrl: REALM_SERVER_URL,
      },
    );
    respond = () => insufficientScope('boxel:read boxel:write');
    expect(
      await runCommand('example-command', REALM_URL, {
        profileManager: unrecorded,
      }),
    ).toMatchObject({
      status: 'error',
      error: expect.stringContaining(
        'needs a connection that allows boxel:read or boxel:write, ',
      ),
    });

    // The record says the connection holds everything the challenge names,
    // yet the realm server refused: the record is stale.
    respond = () => insufficientScope('boxel:read');
    expect(
      await runCommand('example-command', REALM_URL, { profileManager: pm }),
    ).toMatchObject({
      status: 'error',
      error: expect.stringContaining(
        'needs a connection that allows boxel:read, ',
      ),
    });
  });

  it("says when no OAuth connection can do what's asked", async () => {
    respond = () => insufficientScope();

    let result = await runCommand('example-command', REALM_URL, {
      profileManager: pm,
    });

    expect(result).toEqual({
      status: 'error',
      error:
        "Running a command can't be done with an OAuth connection. " +
        'Do it in the Boxel app instead.',
    });
  });

  it("captures a card on another host through the profile's realm server", async () => {
    let publishedRealm = 'https://published.example.test/';
    respond = () =>
      new Response(
        JSON.stringify({
          data: {
            type: 'capture-result',
            attributes: {
              status: 'ready',
              contentType: 'image/png',
              captures: [
                {
                  name: null,
                  url: null,
                  width: 800,
                  height: 600,
                  deviceScaleFactor: 1,
                  base64: Buffer.from('capture bytes').toString('base64'),
                },
              ],
            },
          },
        }),
        {
          status: 201,
          headers: { 'Content-Type': 'application/vnd.api+json' },
        },
      );

    let result = await capture(`${publishedRealm}Card/1`, {
      profileManager: pm,
      realm: publishedRealm,
      out: path.join(dir, 'captures'),
    });

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: `${REALM_SERVER_URL}_capture`,
      authorization: 'Bearer access-token-placeholder',
      body: {
        data: {
          attributes: {
            realmURL: publishedRealm,
            cardId: `${publishedRealm}Card/1`,
          },
        },
      },
    });
  });
});

// What the realm sends when it refuses an OAuth caller's write to its policy:
// a serialized CardError, with the reason in a top-level `message`.
function policyRefusal(change: string): Response {
  return new Response(
    JSON.stringify({
      message: `An app connected with OAuth may not change ${change}`,
      status: 403,
      title: 'Forbidden',
      additionalErrors: null,
      realm: REALM_URL,
    }),
    { status: 403, statusText: 'Forbidden' },
  );
}

class Uploader extends RealmSyncBase {
  async sync(): Promise<void> {}
  upload(files: Map<string, string>) {
    return this.uploadFilesAtomic(files, new Set());
  }
}

describe("a realm's refusal of an OAuth write to its policy", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-oauth-policy-'));
    fs.writeFileSync(path.join(dir, 'realm.json'), '{}');
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is explained when push or sync uploads a batch', async () => {
    let uploader = new Uploader(
      { realmUrl: REALM_URL, localDir: dir },
      {
        authedRealmFetch: async () =>
          policyRefusal("realm.json's policy or config"),
      },
    );

    let result = await uploader.upload(
      new Map([['realm.json', path.join(dir, 'realm.json')]]),
    );

    expect(result.error).toEqual({
      status: 403,
      perFile: [],
      message:
        "Atomic upload failed: 403 Forbidden. An app connected with OAuth may not change realm.json's policy or config. " +
        "This profile is signed in with OAuth, which can't change who a realm admits: make this change in the Boxel app. " +
        '(0 of 1 text file(s) written, 1 rejected, 0 not sent)',
    });
  });

  it('names a policy card the same way', async () => {
    let body = await policyRefusal('a policy card').text();
    expect(describeOAuthPolicyRefusal(body)).toMatch(
      /^An app connected with OAuth may not change a policy card\./,
    );
  });

  it('leaves any other failure alone', () => {
    expect(describeOAuthPolicyRefusal('Forbidden')).toBeUndefined();
  });
});

describe('the help of a command whose use an OAuth profile limits', () => {
  function helpOf(name: string): string {
    let program = new Command();
    registerCaptureCommand(program);
    registerBrowseCommand(program);
    let command = program.commands.find((c) => c.name() === name)!;
    let out = '';
    command.configureOutput({ writeOut: (text) => (out += text) });
    command.outputHelp();
    return out;
  }

  it('says, before anyone runs it, what a profile signed in with OAuth needs', () => {
    expect(helpOf('capture')).not.toContain('OAuth');
    expect(helpOf('browse')).toContain('boxel:sign-in-as-you');
  });
});
