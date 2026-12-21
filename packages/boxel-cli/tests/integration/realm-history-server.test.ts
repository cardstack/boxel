import '../helpers/setup-realm-server.ts';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ProfileManager } from '../../src/lib/profile-manager.ts';
import {
  startTestRealmServer,
  stopTestRealmServer,
  createTestHome,
  setupTestProfile,
  setupJwtTestProfile,
  getTestDbAdapter,
  getTestRealmsRootPath,
  TEST_REALM_SERVER_URL,
  TEST_USERNAME,
} from '../helpers/integration.ts';
import { recordingHistory } from '../helpers/realm-history.ts';
import { runBoxel } from '../helpers/run-boxel.ts';
import { TINY_PNG_BYTES } from '../helpers/binary-fixtures.ts';

// `boxel realm history` and `boxel realm show` against a realm that records
// its history: realm-historian runs in-process and commits each write the
// realm journals, and the CLI reads the revisions back through the realm's
// `_operations` endpoint. Writes are made over HTTP as the app, the AI
// assistant and the CLI make them, so each carries its own channel.

const realmURL = `${TEST_REALM_SERVER_URL}/test/`;
const writer = `@${TEST_USERNAME}:localhost`;
const readOnlyUser = '@history-reader:localhost';

let history = recordingHistory();
let pm: ProfileManager;
let home: string;
let readerHome: string;
let cleanups: (() => void)[] = [];
let scratch: string;

async function write(
  file: string,
  content: string | Uint8Array,
  headers: Record<string, string> = {},
): Promise<void> {
  let response = await pm.authedRealmFetch(new URL(file, realmURL).href, {
    method: 'POST',
    // A binary upload names no `Accept`, as `boxel realm push` sends one: the
    // realm reads a card-source body as text.
    headers:
      typeof content === 'string'
        ? {
            Accept: 'application/vnd.card+source',
            'Content-Type': 'text/plain;charset=UTF-8',
            ...headers,
          }
        : { 'Content-Type': 'application/octet-stream', ...headers },
    body: content,
  });
  if (!response.ok) {
    throw new Error(`writing ${file} answered ${response.status}`);
  }
}

async function remove(file: string): Promise<void> {
  let response = await pm.authedRealmFetch(new URL(file, realmURL).href, {
    method: 'DELETE',
    headers: {
      Accept: 'application/vnd.card+source',
    },
  });
  if (!response.ok) {
    throw new Error(`removing ${file} answered ${response.status}`);
  }
}

// Each write recorded as a revision of its own.
async function writeRecorded(
  files: [string, string | Uint8Array | null, Record<string, string>?][],
) {
  for (let [file, content, headers] of files) {
    if (content === null) {
      await remove(file);
    } else {
      await write(file, content, headers);
    }
    await history.recorded();
  }
}

function boxel(args: string[], opts: { home?: string } = {}) {
  return runBoxel(args, { home: opts.home ?? home });
}

async function historyJson(args: string[] = []): Promise<any> {
  let res = await boxel([
    'realm',
    'history',
    ...args,
    '--realm',
    realmURL,
    '--json',
  ]);
  expect(res.ok, res.stderr).toBe(true);
  return res.json<any>();
}

function subjects(answer: any): string[] {
  return answer.revisions.map((r: any) => r.message.split('\n')[0]);
}

beforeAll(async () => {
  await startTestRealmServer({
    realms: [
      {
        realmURL: new URL(realmURL),
        permissions: {
          [writer]: ['read', 'write', 'realm-owner'],
          [readOnlyUser]: ['read'],
        },
        history: history.history,
      },
    ],
  });
  await history.register({
    db: getTestDbAdapter()!,
    realmURL,
    realmsRoot: getTestRealmsRootPath()!,
    diskId: 'realm_0',
  });
  history.start();

  let testHome = createTestHome();
  home = testHome.home;
  cleanups.push(testHome.cleanup);
  pm = testHome.profileManager;
  await setupTestProfile(pm);

  let readerTestHome = createTestHome();
  readerHome = readerTestHome.home;
  cleanups.push(readerTestHome.cleanup);
  await setupJwtTestProfile(readerTestHome.profileManager, {
    user: readOnlyUser,
    realmServerUrl: `${TEST_REALM_SERVER_URL}/`,
  });

  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'boxel-history-show-'));
  cleanups.push(() => fs.rmSync(scratch, { recursive: true, force: true }));

  await writeRecorded([
    ['docs/a.txt', 'one\n', { 'X-Boxel-Write-Channel': 'host' }],
    ['docs/b.txt', 'two\n', { 'X-Boxel-Write-Channel': 'ai-assistant' }],
    ['logo.png', TINY_PNG_BYTES],
    ['docs/a.txt', 'one, again\n', { 'X-Boxel-Write-Channel': 'host' }],
    ['docs/b.txt', null],
  ]);
});

afterAll(async () => {
  await history.cleanup();
  for (let cleanup of cleanups) cleanup();
  await stopTestRealmServer();
});

describe('realm history against the realm server', () => {
  it('lists the revisions made in the app and by the AI, newest first, with author, channel and time', async () => {
    let answer = await historyJson();
    expect(answer.kind).toBe('history');
    let listed = subjects(answer);
    let expected = [
      'Delete docs/b.txt',
      'Update docs/a.txt',
      'Add logo.png',
      'Add docs/b.txt',
      'Add docs/a.txt',
    ];
    expect(listed.slice(0, expected.length)).toEqual(expected);
    let [, update, , aiAdd] = answer.revisions;
    expect(update.author).toBe(writer);
    expect(update.trailers['Boxel-Channel']).toEqual(['host']);
    expect(aiAdd.trailers['Boxel-Channel']).toEqual(['ai-assistant']);
    expect(typeof answer.recordedThrough).toBe('number');
    expect(answer.pending).toEqual([]);
    expect(update.changes[0].diff, 'diffs only when asked').toBeUndefined();

    let text = await boxel(['realm', 'history', '--realm', realmURL]);
    expect(text.ok, text.stderr).toBe(true);
    expect(text.stdout).toContain('Update docs/a.txt');
    expect(text.stdout).toContain(writer);
    expect(text.stdout).toContain('ai-assistant');
    expect(text.stdout).toContain('Recorded through journal entry');
  });

  it('pages with --limit and --before, and includes diffs with --diff', async () => {
    let first = await historyJson(['docs/', '--limit', '2']);
    expect(subjects(first)).toEqual(['Delete docs/b.txt', 'Update docs/a.txt']);
    expect(first.hasMore).toBe(true);
    let second = await historyJson([
      'docs/',
      '--limit',
      '2',
      '--before',
      first.revisions[1].id,
    ]);
    expect(subjects(second)).toEqual(['Add docs/b.txt', 'Add docs/a.txt']);

    let text = await boxel([
      'realm',
      'history',
      'docs/',
      '--realm',
      realmURL,
      '--limit',
      '2',
    ]);
    expect(text.ok, text.stderr).toBe(true);
    expect(text.stdout).toContain(`--before ${first.revisions[1].id}`);

    let diffed = await historyJson(['docs/a.txt', '--diff']);
    expect(diffed.revisions[0].changes[0].diff).toContain('+one, again');
    let diffText = await boxel([
      'realm',
      'history',
      'docs/a.txt',
      '--realm',
      realmURL,
      '--diff',
    ]);
    expect(diffText.stdout).toContain('+one, again');
  });

  it("lists a deleted file's revisions, ending in its delete", async () => {
    let answer = await historyJson(['docs/b.txt']);
    expect(subjects(answer)).toEqual(['Delete docs/b.txt', 'Add docs/b.txt']);
    expect(answer.revisions[0].changes[0].status).toBe('D');
  });

  it('shows a revision, a file, a binary file and a directory at a revision', async () => {
    let answer = await historyJson();
    let [deleted, updated, logo, added] = answer.revisions;

    let diff = await boxel([
      'realm',
      'show',
      updated.id.slice(0, 8),
      '--realm',
      realmURL,
    ]);
    expect(diff.ok, diff.stderr).toBe(true);
    expect(diff.stdout).toContain(updated.id);
    expect(diff.stdout).toContain('Update docs/a.txt');
    expect(diff.stdout).toContain('+one, again');

    let file = await boxel([
      'realm',
      'show',
      added.id,
      'docs/b.txt',
      '--realm',
      realmURL,
    ]);
    expect(file.ok, file.stderr).toBe(true);
    expect(file.stdout).toBe('two\n');

    let out = path.join(scratch, 'logo.png');
    let binary = await boxel([
      'realm',
      'show',
      logo.id,
      'logo.png',
      '--realm',
      realmURL,
      '-o',
      out,
    ]);
    expect(binary.ok, binary.stderr).toBe(true);
    expect(new Uint8Array(fs.readFileSync(out))).toEqual(TINY_PNG_BYTES);

    let toStdout = await boxel([
      'realm',
      'show',
      logo.id,
      'logo.png',
      '--realm',
      realmURL,
    ]);
    expect(toStdout.stderr).toContain('is binary');

    let listing = await boxel([
      'realm',
      'show',
      added.id,
      'docs',
      '--realm',
      realmURL,
    ]);
    expect(listing.ok, listing.stderr).toBe(true);
    expect(listing.stdout.split('\n')).toEqual(
      expect.arrayContaining(['a.txt', 'b.txt']),
    );

    let gone = await boxel([
      'realm',
      'show',
      deleted.id,
      'docs/b.txt',
      '--realm',
      realmURL,
    ]);
    expect(gone.ok).toBe(false);
    expect(gone.stderr).toContain('was deleted by');

    let missing = await boxel([
      'realm',
      'show',
      logo.id,
      'nope.txt',
      '--realm',
      realmURL,
    ]);
    expect(missing.ok).toBe(false);
    expect(missing.stderr).toContain('did not exist at');

    let noRevision = await boxel([
      'realm',
      'show',
      'deadbeefdeadbeef',
      '--realm',
      realmURL,
    ]);
    expect(noRevision.ok).toBe(false);
    expect(noRevision.stderr).toContain('No revision deadbeefdeadbeef');
    expect(noRevision.stderr).not.toContain('    at ');
  });

  it('lists a write as pending until it is recorded', async () => {
    await history.stop();
    try {
      await write('pending.txt', 'not yet\n', {
        'X-Boxel-Write-Channel': 'host',
      });
      let answer = await historyJson(['pending.txt']);
      expect(answer.revisions).toEqual([]);
      expect(answer.pending).toHaveLength(1);
      expect(answer.pending[0]).toMatchObject({
        author: writer,
        channel: 'host',
        paths: ['pending.txt'],
      });
      let text = await boxel([
        'realm',
        'history',
        'pending.txt',
        '--realm',
        realmURL,
      ]);
      expect(text.stdout).toContain('Not yet recorded');
    } finally {
      history.start();
    }
    await history.recorded();
    let recorded = await historyJson(['pending.txt']);
    expect(subjects(recorded)).toEqual(['Add pending.txt']);
    expect(recorded.pending).toEqual([]);
  });

  it('shows the revisions of one push together, with the write made during it between them', async () => {
    let pushId = '7f3c1e2a-push-0001';
    let push = {
      'X-Boxel-Write-Channel': 'boxel-cli',
      'X-Boxel-Push-Id': pushId,
    };
    // Another writer's write closes the push's open revision at once.
    await write('pushed/one.txt', '1\n', push);
    await write('elsewhere.txt', 'meanwhile\n', {
      'X-Boxel-Write-Channel': 'host',
    });
    await write('pushed/two.txt', '2\n', {
      ...push,
      'X-Boxel-Push-Final': 'true',
    });
    await history.recorded();

    let answer = await historyJson(['--limit', '3']);
    expect(
      answer.revisions.map((r: any) => r.trailers['Boxel-Push-Id']?.[0]),
    ).toEqual([pushId, undefined, pushId]);

    let text = await boxel([
      'realm',
      'history',
      '--realm',
      realmURL,
      '--limit',
      '3',
    ]);
    expect(text.ok, text.stderr).toBe(true);
    let lines = text.stdout.split('\n');
    let header = lines.findIndex((line) => line.startsWith('Push 7f3c1e2a'));
    expect(header, text.stdout).toBe(0);
    expect(lines[header]).toContain('2 revisions');
    let inner = lines.slice(header + 1).join('\n');
    expect(inner.indexOf('Add pushed/two.txt')).toBeLessThan(
      inner.indexOf('Add elsewhere.txt'),
    );
    expect(inner.indexOf('Add elsewhere.txt')).toBeLessThan(
      inner.indexOf('Add pushed/one.txt'),
    );
    expect(inner).toContain('made during the push');
  });

  it('refuses a profile that may only read the realm, with a clear message', async () => {
    for (let args of [
      ['realm', 'history', '--realm', realmURL],
      ['realm', 'show', 'abcd1234', 'docs/a.txt', '--realm', realmURL],
    ]) {
      let res = await boxel(args, { home: readerHome });
      expect(res.ok).toBe(false);
      expect(res.stderr).toContain('needs write access');
      expect(res.stderr).not.toContain('    at ');
    }
  });

  it('keeps listing local checkpoints of a directory, with a deprecation notice', async () => {
    let res = await boxel(['realm', 'history', scratch]);
    expect(res.ok, res.stderr).toBe(true);
    expect(res.stdout).toContain('No checkpoints found.');
    expect(res.stderr).toContain('Deprecated');
  });
});
