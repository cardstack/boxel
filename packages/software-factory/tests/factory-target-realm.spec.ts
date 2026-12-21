import { createServer } from 'node:http';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import { SupportedMimeType } from '@cardstack/runtime-common/supported-mime-type';

import { factoryOpencodeConfigHome } from '../src/factory-agent/opencode.ts';

import { expect, test } from './fixtures.ts';
import {
  getRealmToken,
  readSupportMetadata,
  registerMatrixUser,
} from './helpers/matrix-auth.ts';
import { runCommand } from './helpers/run-command.ts';
import { playwrightBrowsersEnv } from './helpers/preflight-env.ts';

const bootstrapTargetDir = resolve(
  process.cwd(),
  'test-fixtures',
  'bootstrap-target',
);
const packageRoot = resolve(process.cwd());
const stickyNoteFixture = readFileSync(
  resolve(packageRoot, 'realm/Wiki/sticky-note.json'),
  'utf8',
);

test.use({ realmDir: bootstrapTargetDir });
test.use({ realmServerMode: 'isolated' });
// Must clear the child factory:go budget below (240s) plus realm-server
// boot and post-run assertions — an outer timeout under the inner one
// kills the test while the child is still legitimately running.
test.setTimeout(360_000);

test('factory:go creates a target realm and bootstraps project artifacts end-to-end', async ({
  realm,
}) => {
  let supportMetadata = readSupportMetadata();
  let { matrixURL, matrixRegistrationSecret } = supportMetadata;

  let targetUsername = `factory-target-${Date.now()}`;
  let targetPassword = 'password';

  await registerMatrixUser(
    matrixURL,
    matrixRegistrationSecret,
    targetUsername,
    targetPassword,
  );

  // Serve the brief from a local HTTP server since the harness source realm
  // uses a fixture that doesn't include Wiki cards
  let briefServer = createServer((request, response) => {
    if (request.url === '/brief/sticky-note') {
      response.writeHead(200, { 'content-type': SupportedMimeType.JSON });
      response.end(stickyNoteFixture);
    } else {
      response.writeHead(404);
      response.end('not found');
    }
  });
  await new Promise<void>((r) => briefServer.listen(0, '127.0.0.1', r));
  let briefPort = (briefServer.address() as AddressInfo).port;
  let briefUrl = `http://127.0.0.1:${briefPort}/brief/sticky-note`;

  // Stands in for openrouter.ai, answering every call with the 401 it gives
  // an invalid key, so the test never depends on the real service's answers.
  let openRouterCalls = 0;
  let openRouterServer = createServer((request, response) => {
    openRouterCalls++;
    request.resume();
    response.writeHead(401, { 'content-type': SupportedMimeType.JSON });
    response.end(
      JSON.stringify({
        error: { message: 'No auth credentials found', code: 401 },
      }),
    );
  });
  await new Promise<void>((r) => openRouterServer.listen(0, '127.0.0.1', r));
  let openRouterBaseUrl = `http://127.0.0.1:${(openRouterServer.address() as AddressInfo).port}/api/v1`;

  let realmServerURL = realm.realmServerURL.href;
  let newEndpoint = `e2e-realm-${Date.now()}`;
  let targetRealm = new URL(`${targetUsername}/${newEndpoint}/`, realmServerURL)
    .href;

  let tempProfileHome = createTempProfileHome(
    targetUsername,
    matrixURL,
    realmServerURL,
  );

  try {
    // The factory always runs the issue loop after seed creation. We
    // force the OpenRouter path with an obviously-invalid API key so
    // opencode takes the direct path and fail-fasts on a 401 from
    // the stand-in above — this test is only validating seed-issue creation
    // and target-realm bootstrap, not the agent loop. Without the
    // explicit key, the openrouter path falls into passthrough mode and
    // opencode hangs trying to reach the realm-server proxy, which
    // would time out the whole test.
    let result = await runCommand(
      'node',
      [
        '--no-warnings',
        resolve(packageRoot, 'src/cli/factory-entrypoint.ts'),
        '--brief-url',
        briefUrl,
        '--target-realm',
        targetRealm,
        '--realm-server-url',
        realmServerURL,
        '--no-retry-blocked',
        '--agent',
        'openrouter',
        '--openrouter-api-key',
        'sk-or-test-invalid',
      ],
      {
        cwd: packageRoot,
        env: {
          ...process.env,
          HOME: tempProfileHome,
          // The profile signs in with the password in its environment.
          BOXEL_PASSWORD: targetPassword,
          OPENROUTER_BASE_URL: openRouterBaseUrl,
          ...playwrightBrowsersEnv,
        },
        // The failing-agent path runs up to five inner iterations, each
        // with run-log appends and monitor bookkeeping (always on since
        // the v1 pipeline's removal) — 120s straddled the real duration
        // and flaked on CI timing jitter.
        timeoutMs: 240_000,
      },
    );

    // The factory exits non-zero because the loop fails without an API key,
    // but the seed issue and target realm were created before the loop ran.
    expect(
      result.status,
      `factory:go unexpected status.\nstderr:\n${result.stderr}\nstdout:\n${result.stdout}`,
    ).toBe(1);

    // Verify the seed issue exists in the newly created target realm
    // by authenticating as the target user who owns the realm
    let targetRealmToken = await getRealmToken(
      matrixURL,
      targetUsername,
      targetPassword,
      targetRealm,
    );

    let seedIssueUrl = new URL('Issues/bootstrap-seed', targetRealm).href;
    let seedIssueResponse = await fetch(seedIssueUrl, {
      headers: {
        Accept: SupportedMimeType.CardSource,
        Authorization: targetRealmToken,
      },
    });

    expect(seedIssueResponse.ok).toBe(true);
    let issueJson = (await seedIssueResponse.json()) as {
      data: {
        attributes: {
          issueType: string;
          status: string;
          summary: string;
        };
      };
    };
    expect(issueJson.data.attributes.issueType).toBe('bootstrap');
    // The loop picks up the seed issue and starts it, the agent reports
    // a hard backend error (401 from the stand-in because we passed an
    // invalid key on purpose), and the loop marks the issue blocked.
    expect(issueJson.data.attributes.status).toBe('blocked');
    expect(issueJson.data.attributes.summary).toContain(
      'Process brief and create project artifacts',
    );
    expect(
      openRouterCalls,
      'the agent calls the OpenRouter stand-in, not openrouter.ai',
    ).toBeGreaterThan(0);
    // opencode skipped its startup install into the factory's config home.
    // An install that stalls, as it does into an empty directory, overruns
    // the timeout above and fails the status assertion first; this one
    // catches an install that completes, which means opencode no longer
    // accepts the seeded config home and would stall wherever the install
    // can't finish.
    expect(
      readdirSync(
        join(
          factoryOpencodeConfigHome(tempProfileHome),
          'opencode',
          'node_modules',
        ),
      ),
      'opencode installs nothing into the factory config home',
    ).toEqual([]);
  } finally {
    rmSync(tempProfileHome, { recursive: true, force: true });
    await new Promise<void>((r, reject) =>
      briefServer.close((err) => (err ? reject(err) : r())),
    );
    await new Promise<void>((r, reject) =>
      openRouterServer.close((err) => (err ? reject(err) : r())),
    );
  }
});

// A password profile, as `boxel profile add -u` saves one: no Matrix token
// is stored, and each command signs in with BOXEL_PASSWORD.
function createTempProfileHome(
  username: string,
  matrixUrl: string,
  realmServerUrl: string,
): string {
  let tempHome = mkdtempSync(join(tmpdir(), 'boxel-test-'));
  let boxelCliDir = join(tempHome, '.boxel-cli');
  mkdirSync(boxelCliDir, { recursive: true });

  let profileId = `@${username}:localhost`;
  writeFileSync(
    join(boxelCliDir, 'profiles.json'),
    JSON.stringify({
      profiles: {
        [profileId]: {
          matrixUrl,
          realmServerUrl,
          matrixUserId: profileId,
          passwordFromEnv: true,
        },
      },
      activeProfile: profileId,
    }),
  );

  return tempHome;
}
