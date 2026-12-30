import { vi } from 'vitest';
import type { RealmAuthenticator } from '../../src/lib/realm-authenticator.ts';

// An in-memory realm behind a RealmAuthenticator, for driving pull, push, sync
// and watch without a realm server. It serves directory listings (raw names),
// file bodies, `_mtimes` (keyed by encoded hrefs, as a realm sends them),
// `/_atomic` writes, binary uploads and DELETEs, and records each write
// request in `writes`. Every write gives the file a newer mtime. `_lint`
// answers with `lint`, by default as a realm whose definition rule is off.
// Like a realm, `/_atomic` stores a card instance re-serialized rather than
// byte for byte as sent.
export class FakeRealm {
  readonly root: string;
  readonly files = new Map<string, string>();
  readonly mtimes = new Map<string, number>();
  // The status `_mtimes` answers with; anything but 200 is an error response.
  mtimesStatus = 200;
  // How many of the next `/_atomic` requests apply their writes and then fail
  // with a network error, as when the response is lost on the way back.
  unansweredAtomicWrites = 0;
  // Refusals the next `/_atomic` requests answer with, one each, writing
  // nothing: a 503 with `Retry-After: 0`, as a realm turns away a write that
  // waited too long behind module passes, whose error carries
  // `meta.modulesWritten` when `modulesWritten` is set. `meanwhile` runs as
  // the request is turned away, as another writer's change would land.
  readonly turnedAwayAtomicWrites: {
    modulesWritten?: boolean;
    meanwhile?: () => void;
  }[] = [];
  // Files whose body the realm answers with a 500.
  readonly unreadable = new Set<string>();
  // Answers `_lint` for one module, given how its request was made.
  lint: (
    relativePath: string,
    request: { url: URL; source: string; signal?: AbortSignal | null },
  ) => Response | Promise<Response> = () =>
    Response.json({
      fixed: false,
      output: '',
      messages: [],
      stage: 'shadow',
    });
  // How long a binary upload or a DELETE takes to answer.
  slowWriteMs = 0;
  // Files whose binary upload or DELETE fails with a network error.
  readonly unansweredWrites = new Set<string>();
  // Every request that writes or deletes, in the order it arrived, with how
  // many other writes were still in flight when it did.
  readonly writes: {
    method: string;
    path: string;
    headers: Headers;
    othersInFlight: number;
  }[] = [];
  private writesInFlight = 0;
  private clock = 1000;

  constructor(root: string, initial: Record<string, string> = {}) {
    this.root = root;
    for (const [relativePath, content] of Object.entries(initial)) {
      this.write(relativePath, content);
    }
  }

  write(relativePath: string, content: string): void {
    this.files.set(relativePath, content);
    this.mtimes.set(relativePath, ++this.clock);
  }

  remove(relativePath: string): void {
    this.files.delete(relativePath);
    this.mtimes.delete(relativePath);
  }

  authenticator(): RealmAuthenticator {
    return {
      authedRealmFetch: (input: string | URL, init?: RequestInit) =>
        this.handle(String(input), init),
    } as RealmAuthenticator;
  }

  private relativePathOf(url: string): string {
    return decodeURIComponent(url.slice(this.root.length).split('?')[0]);
  }

  private async handle(url: string, init?: RequestInit): Promise<Response> {
    const method = init?.method ?? 'GET';
    if (method === 'GET' || !url.startsWith(this.root)) {
      return await this.answer(url, init);
    }
    const relativePath = this.relativePathOf(url);
    if (relativePath === '_lint') {
      return await this.lint(
        decodeURIComponent(new Headers(init?.headers).get('X-Filename')!),
        {
          url: new URL(url),
          source: String(init?.body),
          signal: init?.signal,
        },
      );
    }
    this.writes.push({
      method,
      path: relativePath,
      headers: new Headers(init?.headers),
      othersInFlight: this.writesInFlight,
    });
    this.writesInFlight++;
    try {
      const slow =
        method === 'DELETE' ||
        (method === 'POST' &&
          new Headers(init?.headers).get('Content-Type') ===
            'application/octet-stream');
      if (slow && this.slowWriteMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.slowWriteMs));
      }
      if (slow && this.unansweredWrites.has(relativePath)) {
        throw new TypeError('fetch failed');
      }
      return await this.answer(url, init);
    } finally {
      this.writesInFlight--;
    }
  }

  private async answer(url: string, init?: RequestInit): Promise<Response> {
    const method = init?.method ?? 'GET';
    if (!url.startsWith(this.root)) {
      return new Response('not found', { status: 404 });
    }
    const relativePath = this.relativePathOf(url);

    if (relativePath === '_mtimes') {
      if (this.mtimesStatus !== 200) {
        return new Response('unavailable', { status: this.mtimesStatus });
      }
      const mtimes: Record<string, number> = {};
      for (const [path, mtime] of this.mtimes) {
        mtimes[new URL(path, this.root).href] = mtime;
      }
      return Response.json({ data: { attributes: { mtimes } } });
    }

    if (relativePath === '_atomic') {
      const turnedAway = this.turnedAwayAtomicWrites.shift();
      if (turnedAway) {
        turnedAway.meanwhile?.();
        return Response.json(
          {
            errors: [
              {
                status: 503,
                title: 'Service Unavailable',
                detail:
                  'The write waited too long for indexing; retry shortly.',
                meta: {
                  code: 'staging-wait-timeout',
                  retryAfterSeconds: 0,
                  ...(turnedAway.modulesWritten
                    ? { modulesWritten: true }
                    : {}),
                },
              },
            ],
          },
          { status: 503, headers: { 'Retry-After': '0' } },
        );
      }
      return this.atomic(String(init?.body));
    }

    if (method === 'DELETE') {
      this.remove(relativePath);
      return new Response(null, { status: 204 });
    }

    if (method === 'POST') {
      this.write(relativePath, '(binary)');
      return new Response(null, { status: 204 });
    }

    if (relativePath === '' || relativePath.endsWith('/')) {
      const relationships: Record<string, { meta: { kind: string } }> = {};
      for (const path of this.files.keys()) {
        if (!path.startsWith(relativePath)) continue;
        const remainder = path.slice(relativePath.length);
        const slash = remainder.indexOf('/');
        if (slash === -1) {
          relationships[remainder] = { meta: { kind: 'file' } };
        } else {
          relationships[remainder.slice(0, slash)] = {
            meta: { kind: 'directory' },
          };
        }
      }
      return Response.json({ data: { relationships } });
    }

    if (this.unreadable.has(relativePath)) {
      return new Response('unavailable', { status: 500 });
    }
    const content = this.files.get(relativePath);
    if (content === undefined) {
      return new Response('not found', { status: 404 });
    }
    return new Response(content, {
      headers: { 'content-type': 'text/plain' },
    });
  }

  private atomic(body: string): Response {
    const operations = JSON.parse(body)['atomic:operations'] as {
      op: 'add' | 'update';
      href: string;
      data: { attributes: { content: string } };
    }[];
    for (const operation of operations) {
      const relativePath = this.relativePathOf(
        new URL(operation.href, this.root).href,
      );
      const exists = this.files.has(relativePath);
      if (operation.op === 'add' && exists) {
        return Response.json(
          { errors: [{ status: 409, title: 'Conflict' }] },
          { status: 409 },
        );
      }
      if (operation.op === 'update' && !exists) {
        return Response.json(
          { errors: [{ status: 404, title: 'Not Found' }] },
          { status: 404 },
        );
      }
    }
    for (const operation of operations) {
      this.write(
        this.relativePathOf(new URL(operation.href, this.root).href),
        serializeCard(operation.data.attributes.content),
      );
    }
    if (this.unansweredAtomicWrites > 0) {
      this.unansweredAtomicWrites--;
      throw new TypeError('fetch failed');
    }
    return Response.json(
      {
        'atomic:results': operations.map((operation) => ({
          data: { id: operation.href },
        })),
      },
      { status: 201 },
    );
  }
}

// A card instance document in the realm's own formatting; any other content
// unchanged.
function serializeCard(content: string): string {
  try {
    const doc = JSON.parse(content);
    if (doc?.data?.type === 'card') {
      return JSON.stringify(doc, null, 2);
    }
  } catch {
    // Not JSON, so not a card instance.
  }
  return content;
}

export interface CommandRun {
  // The code the command passed to process.exit, or 0 when it returned.
  exitCode: number;
  stdout: string;
  stderr: string;
}

// Runs a command in-process, capturing its console output and the first code
// it exits with. process.exit is stubbed to throw, so a command stops where it
// would have exited.
export async function runCommand(
  command: () => Promise<unknown>,
): Promise<CommandRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode: number | undefined;
  const format = (args: unknown[]) =>
    args
      .map((arg) => (arg instanceof Error ? arg.message : String(arg)))
      .join(' ');
  const spies = [
    vi.spyOn(console, 'log').mockImplementation((...args) => {
      stdout.push(format(args));
    }),
    vi.spyOn(console, 'warn').mockImplementation((...args) => {
      stderr.push(format(args));
    }),
    vi.spyOn(console, 'error').mockImplementation((...args) => {
      stderr.push(format(args));
    }),
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      exitCode ??= Number(code ?? 0);
      throw new Error(`process.exit(${code})`);
    }),
  ];
  try {
    await command();
  } catch (error) {
    if (exitCode === undefined) {
      throw error;
    }
  } finally {
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
  return {
    exitCode: exitCode ?? 0,
    stdout: stdout.join('\n'),
    stderr: stderr.join('\n'),
  };
}
