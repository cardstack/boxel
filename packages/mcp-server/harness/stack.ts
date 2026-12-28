// What the harness does to the local stack it runs against: signs in as the
// dev user, seeds a fresh workspace, writes the harness grant, waits for
// indexing, reads the workspace back, and reads the run's tool-call lines.
//
// It talks to the stack the way a client does (Matrix sign-in,
// `/_server-session`, the realm's routes), as the realm load harness does,
// and writes the grant straight into the stack's database, as the realm
// server's tests do. It imports nothing from the realm server (ADR 053 §1.2),
// and refuses any realm server that isn't on this machine.

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import pg from 'pg';
import type { SnapshotCard, ToolCallLine, WorkspaceSnapshot } from './types.ts';

export interface StackConfig {
  realmServerUrl: string;
  matrixUrl: string;
  username: string;
  password: string;
  // Postgres connection; the `PG*` environment variables fill the rest.
  database: string;
  // The file the stack copies the realm server's output to.
  logFile: string;
}

// The stack this worktree runs (`BOXEL_ENVIRONMENT`), or the plain one on
// the usual ports.
export function stackConfig(env: NodeJS.ProcessEnv = process.env): StackConfig {
  let slug = envSlug(env.BOXEL_ENVIRONMENT);
  let config: StackConfig = {
    realmServerUrl:
      env.HARNESS_REALM_SERVER_URL ??
      (slug
        ? `https://realm-server.${slug}.localhost`
        : 'https://localhost:4201'),
    matrixUrl:
      env.HARNESS_MATRIX_URL ??
      (slug ? `https://matrix.${slug}.localhost` : 'http://localhost:8008'),
    username: env.HARNESS_USER ?? 'user',
    password: env.HARNESS_PASSWORD ?? 'password',
    database:
      env.PGDATABASE ?? (slug ? `boxel_${slug.replace(/-/g, '_')}` : 'boxel'),
    logFile: `${env.BOXEL_LOG_DIR ?? '/tmp/boxel-logs'}/realm-server.log`,
  };
  assertLocal(config.realmServerUrl);
  assertLocal(config.matrixUrl);
  return config;
}

// The stack's slug for an environment name, as `sanitizeSlug` in
// `scripts/env-slug.js` makes it.
function envSlug(raw: string | undefined): string {
  return (raw ?? '')
    .toLowerCase()
    .replace(/\//g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .slice(0, 63)
    .replace(/^-|-$/g, '');
}

// The harness writes grants into the database and pauses processes, so it
// runs only against a stack on this machine.
export function assertLocal(url: string): void {
  let { hostname } = new URL(url);
  if (
    hostname !== 'localhost' &&
    hostname !== '127.0.0.1' &&
    !hostname.endsWith('.localhost')
  ) {
    throw new Error(
      `the harness runs only against a local stack, not ${hostname}`,
    );
  }
}

export function mcpResource(config: StackConfig): string {
  return `${config.realmServerUrl.replace(/\/+$/, '')}/mcp`;
}

// How the realm server names a grant on its `boxel:mcp` lines.
export function pseudonym(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
}

export class StackSession {
  readonly config: StackConfig;
  readonly userId: string;
  readonly #serverToken: string;
  #realmTokens = new Map<string, string>();

  private constructor(config: StackConfig, userId: string, token: string) {
    this.config = config;
    this.userId = userId;
    this.#serverToken = token;
  }

  // Matrix password sign-in, then an OpenID token for `/_server-session`.
  static async signIn(config: StackConfig): Promise<StackSession> {
    let login = await fetch(
      new URL('_matrix/client/v3/login', withSlash(config.matrixUrl)),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identifier: { type: 'm.id.user', user: config.username },
          password: config.password,
          type: 'm.login.password',
        }),
      },
    );
    let auth = (await login.json()) as {
      access_token?: string;
      user_id?: string;
      errcode?: string;
    };
    if (!login.ok || !auth.access_token || !auth.user_id) {
      // Never the password, and not the body, which can echo the identifier.
      throw new Error(
        `Matrix sign-in as ${config.username} failed: ${login.status} ${auth.errcode ?? ''}`,
      );
    }
    let openId = await fetch(
      new URL(
        `_matrix/client/v3/user/${encodeURIComponent(auth.user_id)}/openid/request_token`,
        withSlash(config.matrixUrl),
      ),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.access_token}`,
        },
        body: '{}',
      },
    );
    await expectOk(openId, 'Matrix OpenID token');
    let session = await fetch(`${base(config)}/_server-session`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(await openId.json()),
    });
    await expectOk(session, '/_server-session');
    let token = session.headers.get('Authorization');
    if (!token) {
      throw new Error('/_server-session answered no Authorization header');
    }
    return new StackSession(config, auth.user_id, token);
  }

  // Creates a workspace and adds it to the user's workspace list, which
  // `boxel_list_workspaces` reads.
  async createWorkspace(endpoint: string, name: string): Promise<string> {
    let created = await fetch(`${base(this.config)}/_create-realm`, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.api+json',
        'Content-Type': 'application/vnd.api+json',
        Authorization: this.#serverToken,
      },
      body: JSON.stringify({
        data: { type: 'realm', attributes: { endpoint, name } },
      }),
    });
    await expectOk(created, '/_create-realm');
    let realmUrl = withSlash(
      ((await created.json()) as { data: { id: string } }).data.id,
    );
    await this.#editWorkspaceList({ add: [realmUrl] });
    return realmUrl;
  }

  // Takes a workspace off the user's list, so a later run's model doesn't
  // see it.
  async forgetWorkspace(realmUrl: string): Promise<void> {
    await this.#editWorkspaceList({ remove: [realmUrl] });
  }

  // Deletes a workspace the harness created, so runs don't leave mounted
  // realms behind.
  async deleteWorkspace(realmUrl: string): Promise<void> {
    let response = await fetch(`${base(this.config)}/_delete-realm`, {
      method: 'DELETE',
      headers: {
        Accept: 'application/vnd.api+json',
        'Content-Type': 'application/vnd.api+json',
        Authorization: this.#serverToken,
      },
      body: JSON.stringify({ data: { type: 'realm', id: realmUrl } }),
    });
    await expectOk(response, '/_delete-realm');
  }

  // Takes every other harness workspace off the list, such as one an
  // interrupted run left there, so the model sees only `keep`.
  async forgetOtherHarnessWorkspaces(keep: string): Promise<void> {
    let response = await fetch(`${base(this.config)}/_user-realms`, {
      headers: {
        Accept: 'application/vnd.api+json',
        Authorization: this.#serverToken,
      },
    });
    await expectOk(response, '/_user-realms');
    let { data } = (await response.json()) as {
      data: { attributes: { realms: string[] } };
    };
    let stale = data.attributes.realms.filter(
      (url) => url !== keep && new URL(url).pathname.includes('/harness-'),
    );
    // The route takes at most 100 realms per edit.
    for (let i = 0; i < stale.length; i += 100) {
      await this.#editWorkspaceList({ remove: stale.slice(i, i + 100) });
    }
  }

  async writeFile(realmUrl: string, path: string, body: string): Promise<void> {
    let response = await fetch(`${realmUrl}${path}`, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.card+source',
        Authorization: await this.#realmToken(realmUrl),
      },
      body,
    });
    await expectOk(response, `writing ${path}`);
  }

  // Every file in the workspace with its source, and every card as indexed.
  async snapshot(realmUrl: string): Promise<WorkspaceSnapshot> {
    let authorization = await this.#realmToken(realmUrl);
    let listing = await fetch(`${realmUrl}_mtimes`, {
      headers: {
        Accept: 'application/vnd.api+json',
        Authorization: authorization,
      },
    });
    await expectOk(listing, '_mtimes');
    let { mtimes } = (
      (await listing.json()) as {
        data: { attributes: { mtimes: Record<string, number> } };
      }
    ).data.attributes;
    let snapshot: WorkspaceSnapshot = { realmUrl, files: {}, cards: {} };
    for (let url of Object.keys(mtimes).sort()) {
      let path = url.slice(realmUrl.length);
      let source = await fetch(url, {
        headers: {
          Accept: 'application/vnd.card+source',
          Authorization: authorization,
        },
      });
      snapshot.files[path] = source.ok ? await source.text() : '';
      if (path.endsWith('.json') && !path.startsWith('.')) {
        let cardPath = path.slice(0, -'.json'.length);
        snapshot.cards[cardPath] = await this.#readCard(
          `${realmUrl}${cardPath}`,
          authorization,
        );
      }
    }
    return snapshot;
  }

  async #readCard(url: string, authorization: string): Promise<SnapshotCard> {
    let response = await fetch(url, {
      headers: {
        Accept: 'application/vnd.card+json',
        Authorization: authorization,
      },
    });
    if (!response.ok) {
      return {
        attributes: {},
        error: `${response.status} ${(await response.text()).slice(0, 200)}`,
      };
    }
    let doc = (await response.json()) as {
      data: {
        attributes?: Record<string, unknown>;
        meta?: { adoptsFrom?: { module: string; name: string } };
      };
    };
    let adoptsFrom = doc.data.meta?.adoptsFrom;
    return {
      attributes: doc.data.attributes ?? {},
      adoptsFrom: adoptsFrom
        ? `${new URL(adoptsFrom.module, url).href}#${adoptsFrom.name}`
        : undefined,
    };
  }

  async #realmToken(realmUrl: string): Promise<string> {
    let token = this.#realmTokens.get(realmUrl);
    if (!token) {
      let response = await fetch(`${base(this.config)}/_realm-auth`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: this.#serverToken,
        },
      });
      await expectOk(response, '/_realm-auth');
      let tokens = (await response.json()) as Record<string, string>;
      token = tokens[realmUrl];
      if (!token) {
        throw new Error(`/_realm-auth named no token for ${realmUrl}`);
      }
      this.#realmTokens.set(realmUrl, token);
    }
    return token;
  }

  async #editWorkspaceList(edit: { add?: string[]; remove?: string[] }) {
    let response = await fetch(`${base(this.config)}/_user-realms`, {
      method: 'PATCH',
      headers: {
        Accept: 'application/vnd.api+json',
        'Content-Type': 'application/vnd.api+json',
        Authorization: this.#serverToken,
      },
      body: JSON.stringify({ data: { type: 'user-realms', attributes: edit } }),
    });
    await expectOk(response, '/_user-realms');
  }
}

export async function connectDatabase(config: StackConfig): Promise<pg.Client> {
  let client = new pg.Client({
    host: process.env.PGHOST ?? 'localhost',
    port: Number(process.env.PGPORT ?? 5435),
    user: process.env.PGUSER ?? 'postgres',
    database: config.database,
  });
  await client.connect();
  return client;
}

export interface HarnessGrant {
  grantId: string;
  token: string;
}

// A grant for `/mcp` holding read and write, with one access token, both
// ending in an hour, stored as the provider stores them: the token only as
// its hash.
export async function mintGrant(
  db: pg.Client,
  { matrixUserId, resource }: { matrixUserId: string; resource: string },
): Promise<HarnessGrant> {
  let grantId = randomBytes(16).toString('base64url');
  let token = randomBytes(32).toString('base64url');
  let scopes = ['boxel:read', 'boxel:write'];
  let inserted = await db.query(
    `INSERT INTO oauth_provider_grants
       (id, user_id, client_id, resources, renewing, expires_at)
     SELECT $1, id, 'boxel-harness', $3::jsonb, false, now() + interval '1 hour'
       FROM users WHERE matrix_user_id = $2`,
    [grantId, matrixUserId, JSON.stringify({ [resource]: scopes })],
  );
  if (inserted.rowCount !== 1) {
    throw new Error(`the stack's database has no user ${matrixUserId}`);
  }
  await db.query(
    `INSERT INTO oauth_provider_tokens
       (id_hash, kind, grant_id, resource, scope, payload, expires_at)
     VALUES (decode($1, 'hex'), 'AccessToken', $2, $3, $4, '{}'::jsonb,
             now() + interval '1 hour')`,
    [
      createHash('sha256').update(token, 'utf8').digest('hex'),
      grantId,
      resource,
      scopes.join(' '),
    ],
  );
  return { grantId, token };
}

// Deletes the grant and, with it, its token.
export async function endGrant(db: pg.Client, grantId: string): Promise<void> {
  await db.query(`DELETE FROM oauth_provider_grants WHERE id = $1`, [grantId]);
}

// Waits until no job that names the workspace is waiting or running, twice
// in a row.
export async function waitForIndexing(
  db: pg.Client,
  realmUrl: string,
  timeoutMs = 180_000,
): Promise<void> {
  let deadline = Date.now() + timeoutMs;
  let quiet = 0;
  await sleep(1_000);
  while (quiet < 2) {
    if (Date.now() > deadline) {
      throw new Error(`indexing of ${realmUrl} didn't finish in time`);
    }
    let { rows } = await db.query<{ count: string }>(
      `SELECT count(*) FROM jobs
        WHERE status = 'unfulfilled' AND strpos(args::text, $1) > 0`,
      [realmUrl],
    );
    quiet = Number(rows[0].count) === 0 ? quiet + 1 : 0;
    await sleep(500);
  }
}

export function logSize(logFile: string): number {
  try {
    return statSync(logFile).size;
  } catch {
    return 0;
  }
}

// The `tool-call` lines the realm server wrote for one grant since `offset`.
export function readToolCallLines(
  logFile: string,
  offset: number,
  grantId: string,
): ToolCallLine[] {
  let size = logSize(logFile);
  if (size <= offset) {
    return [];
  }
  let buffer = Buffer.alloc(size - offset);
  let fd = openSync(logFile, 'r');
  try {
    readSync(fd, buffer, 0, buffer.length, offset);
  } finally {
    closeSync(fd);
  }
  return parseToolCallLines(buffer.toString('utf8'), pseudonym(grantId));
}

export function parseToolCallLines(
  text: string,
  grant: string,
): ToolCallLine[] {
  let lines: ToolCallLine[] = [];
  for (let line of text.split('\n')) {
    let start = line.indexOf('{"channel":"boxel:mcp"');
    if (start < 0) {
      continue;
    }
    try {
      let event = JSON.parse(line.slice(start)) as ToolCallLine & {
        event?: string;
        grant?: string;
      };
      if (event.event === 'tool-call' && event.grant === grant) {
        lines.push({
          tool: event.tool,
          outcome: event.outcome,
          refusal: event.refusal,
          writeId: event.writeId,
          resultBytes: event.resultBytes,
          latencyMs: event.latencyMs,
        });
      }
    } catch {
      // A line cut short.
    }
  }
  return lines;
}

function base(config: StackConfig): string {
  return config.realmServerUrl.replace(/\/+$/, '');
}

function withSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

async function expectOk(response: Response, what: string): Promise<void> {
  if (!response.ok) {
    throw new Error(
      `${what} failed: ${response.status} ${(await response.text()).slice(0, 300)}`,
    );
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
