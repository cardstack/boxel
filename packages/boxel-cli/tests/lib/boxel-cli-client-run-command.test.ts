import { describe, it, expect } from 'vitest';

import { BoxelCLIClient } from '../../src/lib/boxel-cli-client.ts';
import type { ProfileManager } from '../../src/lib/profile-manager.ts';

const REALM_SERVER_URL = 'http://localhost:4201/';
const REALM_URL = 'http://localhost:4201/test/';
const COMMAND = '@cardstack/boxel-host/commands/get-card-type-schema/default';

function clientAnswering(
  respond: () => Promise<Response>,
  onRequest?: (init: RequestInit | undefined) => void,
): BoxelCLIClient {
  return new BoxelCLIClient({
    getActiveProfile: () => null,
    authedRealmServerFetch: (_url: string, init?: RequestInit) => {
      onRequest?.(init);
      return respond();
    },
    signInAgainCommand: () => 'boxel profile add',
    oauthScope: () => undefined,
  } as unknown as ProfileManager);
}

describe('BoxelCLIClient.runCommand result', () => {
  it('reports the reason a request that got no response failed', async () => {
    let client = clientAnswering(() =>
      Promise.reject(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('read ECONNRESET'), {
            code: 'ECONNRESET',
          }),
        }),
      ),
    );

    let result = await client.runCommand(REALM_SERVER_URL, REALM_URL, COMMAND);

    expect(result).toEqual({
      status: 'error',
      error:
        'run-command fetch failed: fetch failed (caused by: read ECONNRESET)',
    });
  });

  it('reports the status and body of a refused request', async () => {
    let client = clientAnswering(
      async () => new Response('realm is not ready', { status: 503 }),
    );

    let result = await client.runCommand(REALM_SERVER_URL, REALM_URL, COMMAND);

    expect(result).toEqual({
      status: 'error',
      error: 'run-command HTTP 503: realm is not ready',
    });
  });

  it('sends the realms it names, and none when it names none', async () => {
    let bodies: any[] = [];
    let client = clientAnswering(
      async () =>
        new Response(
          JSON.stringify({ data: { attributes: { status: 'ready' } } }),
          { status: 201 },
        ),
      (init) => bodies.push(JSON.parse(String(init?.body))),
    );

    await client.runCommand(REALM_SERVER_URL, REALM_URL, COMMAND, undefined, {
      realms: ['http://localhost:4201/other/'],
    });
    await client.runCommand(REALM_SERVER_URL, REALM_URL, COMMAND);

    expect(bodies[0].data.attributes.realms).toEqual([
      'http://localhost:4201/other/',
    ]);
    expect('realms' in bodies[1].data.attributes).toBe(false);
  });
});
