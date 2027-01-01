// Realm access as one boxel-cli profile. The harness signs in the way
// `boxel --profile <id>` does, through the CLI's own profile manager, so it
// needs no password and refreshed tokens land back in the profiles file. The
// CLI comes from its installed package (`--boxelCli`), not from this
// checkout, because the checkout's boxel-cli is source that needs a build.
//
// The profile is selected for this process only; the profiles file's active
// profile stays what it was.

import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_BOXEL_CLI = join(
  homedir(),
  '.local/share/mise/installs/node/24.17.0/lib/node_modules/@cardstack/boxel-cli',
);

const CARD_SOURCE = 'application/vnd.card+source';
const OPERATIONS =
  'application/vnd.api+json;ext="https://boxel.ai/ext/operations"';

interface ProfileManagerLike {
  selectProfile(id: string): void;
  authedRealmFetch(url: string, init?: RequestInit): Promise<Response>;
}

interface ClientLike {
  pm: ProfileManagerLike;
  getActiveProfile(): { matrixId: string; realmServerUrl: string } | null;
  createRealm(options: {
    realmName: string;
    displayName: string;
    waitForReady?: boolean;
  }): Promise<{ realmUrl: string; created: boolean }>;
}

export interface WriteOutcome {
  ok: boolean;
  status: number;
  ms: number;
  error?: string;
}

export class Boxel {
  readonly profile: string;
  readonly matrixId: string;
  readonly realmServerUrl: string;
  readonly cliDir: string;
  #client: ClientLike;

  constructor(
    profile: string,
    cliDir: string,
    client: ClientLike,
    active: { matrixId: string; realmServerUrl: string },
  ) {
    this.profile = profile;
    this.cliDir = cliDir;
    this.#client = client;
    this.matrixId = active.matrixId;
    this.realmServerUrl = active.realmServerUrl;
  }

  static async open(profile: string, cliDir: string): Promise<Boxel> {
    let api = (await import(join(cliDir, 'dist/api.js'))) as {
      BoxelCLIClient: new () => ClientLike;
    };
    let client = new api.BoxelCLIClient();
    client.pm.selectProfile(profile);
    let active = client.getActiveProfile();
    if (!active) {
      throw new Error(`profile ${profile} has no realm server`);
    }
    refuseProduction(active.realmServerUrl);
    return new Boxel(profile, cliDir, client, active);
  }

  // The user part of the profile's Matrix ID, which is the realm owner's
  // path segment on the realm server.
  get owner(): string {
    return this.matrixId.replace(/^@/, '').split(':')[0];
  }

  async createRealm(name: string, displayName: string): Promise<string> {
    let result = await this.#client.createRealm({
      realmName: name,
      displayName,
      waitForReady: true,
    });
    return result.realmUrl;
  }

  fetch(url: string, init?: RequestInit): Promise<Response> {
    return this.#client.pm.authedRealmFetch(url, init);
  }

  async writeSource(
    realmUrl: string,
    path: string,
    content: string,
    headers: Record<string, string> = {},
  ): Promise<WriteOutcome> {
    return await this.#timed(204, () =>
      this.fetch(realmUrl + path, {
        method: 'POST',
        headers: {
          Accept: CARD_SOURCE,
          'Content-Type': CARD_SOURCE,
          'X-Boxel-Write-Channel': 'host',
          ...headers,
        },
        body: content,
      }),
    );
  }

  async writeBinary(
    realmUrl: string,
    path: string,
    content: Uint8Array,
  ): Promise<WriteOutcome> {
    return await this.#timed(204, () =>
      this.fetch(realmUrl + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Boxel-Write-Channel': 'host',
        },
        body: content as BodyInit,
      }),
    );
  }

  async appendLine(
    realmUrl: string,
    path: string,
    line: string,
  ): Promise<WriteOutcome> {
    return await this.#timed(200, () =>
      this.fetch(realmUrl + '_operations', {
        method: 'POST',
        headers: {
          Accept: OPERATIONS,
          'Content-Type': OPERATIONS,
          'X-Boxel-Write-Channel': 'api',
        },
        body: JSON.stringify({
          'boxel:operations': [
            {
              op: 'invoke',
              'boxel:name': 'appendLine',
              href: '/' + path,
              data: { line },
            },
          ],
        }),
      }),
    );
  }

  async read(realmUrl: string, path: string): Promise<WriteOutcome> {
    return await this.#timed(200, () =>
      this.fetch(realmUrl + path, { headers: { Accept: CARD_SOURCE } }),
    );
  }

  async #timed(
    expected: number,
    send: () => Promise<Response>,
  ): Promise<WriteOutcome> {
    let started = performance.now();
    try {
      let response = await send();
      let body = await response.text();
      let ms = Math.round(performance.now() - started);
      let ok = response.status === expected || response.ok;
      return ok
        ? { ok, status: response.status, ms }
        : {
            ok,
            status: response.status,
            ms,
            error: body.slice(0, 300),
          };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        ms: Math.round(performance.now() - started),
        error: String((error as Error)?.cause ?? error),
      };
    }
  }

  // Runs the installed CLI with this profile, for the commands the harness
  // doesn't reimplement (push, realm remove).
  runCli(
    args: string[],
  ): Promise<{ code: number; ms: number; stdout: string; stderr: string }> {
    let started = performance.now();
    return new Promise((resolve) => {
      let child = spawn(
        process.execPath,
        [
          join(this.cliDir, 'dist/index.js'),
          '--profile',
          this.profile,
          ...args,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) =>
        resolve({
          code: code ?? 1,
          ms: Math.round(performance.now() - started),
          stdout,
          stderr,
        }),
      );
    });
  }
}

// The harness writes; production is never a target.
export function refuseProduction(realmServerUrl: string): void {
  let host = new URL(realmServerUrl).hostname;
  if (host === 'boxel.ai' || host.endsWith('.boxel.ai')) {
    throw new Error(
      `${realmServerUrl} is production; the history load harness only runs against staging or local`,
    );
  }
}
