// The harness the fault-injection tests share (`realm-history-*-test.ts`): a
// recording test realm, an in-process realm-historian that a test can crash
// and start again from Postgres, and the two checks every case ends with:
//
// * every event of the realm is covered by exactly one revision's
//   `Boxel-Journal-Seq` range, so no event was recorded twice or skipped;
// * once recording is idle, the files on disk are the files at HEAD.

import { dirname, join } from 'path';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'fs/promises';
import { tmpdir } from 'os';
import type { Test, SuperTest } from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import { PostgresChangeJournal } from '@cardstack/postgres';
import {
  appendStandaloneChangeEvent,
  computeContentHash,
  param,
  query,
  SupportedMimeType,
  type ChangeJournal,
  type Querier,
  type Realm,
  type WriteChannel,
} from '@cardstack/runtime-common';
import { commitBatch } from '@cardstack/runtime-common/card-operations';
import { Historian } from '@cardstack/realm-historian/src/historian';
import { reconcileKind } from '@cardstack/realm-historian/src/reconciler';
import { Heartbeat } from '@cardstack/realm-historian/src/health';
import {
  DEFAULT_GROUPING_LIMITS,
  type GroupingLimits,
} from '@cardstack/realm-historian/src/grouper';
import {
  parseJournalSeq,
  parseSizeOnlyMarker,
  readMain,
  readRevisions,
  repoPath,
  runGit,
  SIZE_ONLY_MARKER_NAME,
  type RevisionRecord,
} from '@cardstack/realm-historian/src/repo-format';
import { isSweptPath, sweepKind } from '@cardstack/realm-historian/src/sweeper';
import {
  __testOnlyAdvanceClock,
  __testOnlyBefore,
  type StepHook,
} from '@cardstack/realm-historian/src/testing';
import type { RecorderStep } from '@cardstack/realm-historian/src/recorder';
import {
  createJWT,
  setupPermissionedRealmCached,
  waitUntil,
  withRealmPath,
  type RealmRequest,
} from './index.ts';

export const WAIT = { timeout: 20_000, interval: 50 };

export const WRITER = '@writer:localhost';
export const OTHER_WRITER = '@other-writer:localhost';

// The write context a request names, as the host and the AI assistant name it.
export const HOST = { 'X-Boxel-Write-Channel': 'host' };
export function aiAssistant({
  toolCall,
  room = 'room-1',
  agent = 'agent-1',
}: {
  toolCall: string;
  room?: string;
  agent?: string;
}): Record<string, string> {
  return {
    'X-Boxel-Write-Channel': 'ai-assistant',
    'X-Boxel-Write-Agent': agent,
    'X-Boxel-Write-Room': room,
    'X-Boxel-Write-Tool-Call': toolCall,
  };
}

// The write context of one request of a `boxel realm push`. `final` marks the
// push's last request.
export function push(
  id: string,
  { final = false } = {},
): Record<string, string> {
  return {
    'X-Boxel-Write-Channel': 'boxel-cli',
    'X-Boxel-Push-Id': id,
    ...(final ? { 'X-Boxel-Push-Final': 'true' } : {}),
  };
}

export interface JournalEvent {
  seq: number;
  xid: string;
}

export interface RecordingRealmOptions {
  realmURL: URL;
  fileSystem?: Record<string, string>;
  // The largest file the realm accepts, so a batch can fail partway.
  fileSizeLimitBytes?: number;
  // The journal the realm appends to, in place of the Postgres one.
  journal?: ChangeJournal;
}

export class RecordingRealm {
  realmURL: URL;
  realm!: Realm;
  request!: RealmRequest;
  db!: PgAdapter;
  realmsRoot!: string;
  historyRoot!: string;
  realmId!: string;
  historian: Historian | undefined;
  // What each historian's `run()` failed with: a crash a hook caused, or a
  // failure the test didn't expect.
  failures: unknown[] = [];
  #generation = 0;
  // How many failures there were when the current historian started.
  #failuresAtStart = 0;

  constructor(options: RecordingRealmOptions) {
    this.realmURL = options.realmURL;
  }

  get directory(): string {
    return join(this.realmsRoot, 'test');
  }

  get gitDir(): string {
    return repoPath(this.historyRoot, this.realmId);
  }

  // Registers the test realm as the realm server's registry would, with
  // recording on. Its files are `test/` under the realms root.
  async register(): Promise<void> {
    let { db } = this;
    await query(db, [
      'INSERT INTO realm_registry (url, kind, disk_id, owner_username, pinned) VALUES (',
      param(this.realmURL.href),
      ", 'source', 'test', ",
      param(WRITER),
      ', false) ON CONFLICT (url) DO NOTHING',
    ]);
    let [row] = await query(db, [
      'SELECT id::text AS id FROM realm_registry WHERE url =',
      param(this.realmURL.href),
    ]);
    this.realmId = row.id as string;
    await query(db, [
      'INSERT INTO realm_history_state (realm_id, enabled) VALUES (',
      param(this.realmId),
      '::uuid, true) ON CONFLICT (realm_id) DO UPDATE SET enabled = true',
    ]);
  }

  // Starts a historian, as a new task would: from Postgres and the repos,
  // with no background work, so only the realm's events change its history.
  // `limits` replace the harness's short grouping limits, and
  // `sizeOnlyThresholdBytes` the size above which an appended change is
  // recorded as a size-only entry. `reconcile` runs a reconcile pass when it
  // starts, and `dropWakeups` drops every journal wakeup, so only the poll
  // every `pollMs` reads new events. `sweep` runs the sweeps `sweep()` asks
  // for, and the daily one, which a realm with a HEAD that was never swept is
  // due at once.
  start(
    controls: {
      before?: Partial<Record<RecorderStep, StepHook>>;
      limits?: Partial<GroupingLimits>;
      sizeOnlyThresholdBytes?: number;
      reconcile?: boolean;
      pollMs?: number;
      dropWakeups?: boolean;
      sweep?: boolean;
    } = {},
  ): Historian {
    let historian = new Historian({
      db: controls.dropWakeups ? withoutWakeups(this.db) : this.db,
      historyRoot: this.historyRoot,
      realmsRoot: this.realmsRoot,
      heartbeat: new Heartbeat(),
      pollMs: controls.pollMs ?? 50,
      lease: {
        shardCount: 1,
        taskCount: 1,
        renewMs: 200,
        expiryMs: 5000,
        holder: `realm-history-faults-${++this.#generation}`,
      },
      recording: {
        limits: {
          ...DEFAULT_GROUPING_LIMITS,
          quietPeriodMs: 100,
          maxAgeMs: 500,
          ...controls.limits,
        },
        clockGraceMs: 0,
        sizeOnlyThresholdBytes: controls.sizeOnlyThresholdBytes,
      },
      background: {
        kinds: [
          ...(controls.reconcile
            ? [reconcileKind({ db: this.db, everyMs: 60 * 60_000 })]
            : []),
          ...(controls.sweep
            ? [sweepKind({ db: this.db, pollEveryMs: 50 })]
            : []),
        ],
      },
      retention: false,
    });
    for (let [step, hook] of Object.entries(controls.before ?? {})) {
      __testOnlyBefore(historian, step as RecorderStep, hook);
    }
    this.historian = historian;
    this.#failuresAtStart = this.failures.length;
    historian.run().catch((error) => this.failures.push(error));
    return historian;
  }

  async stop(): Promise<void> {
    await this.historian?.stop();
    this.historian = undefined;
  }

  // Waits for the current historian to fail with a hook's error before
  // `step`, which it may have done already, and discards it. Its lease is
  // released, so the next task takes over at once, as ECS's replacement would
  // once the lease expired. Any other failure is left for the test to report.
  async crashed(step: RecorderStep): Promise<void> {
    let start = this.#failuresAtStart;
    let historian = this.historian;
    await waitUntil(async () => this.failures.length > start, {
      ...WAIT,
      timeoutMessage: 'the historian never crashed',
    });
    await historian?.stop();
    this.historian = undefined;
    let [failure] = this.failures.slice(start);
    if (!String(failure).includes(`stopped before ${step}`)) {
      throw new Error(
        `the historian failed with ${String(failure)}, not a crash before ${step}`,
      );
    }
    this.failures.splice(start, 1);
  }

  auth(user: string): string {
    return `Bearer ${createJWT(this.realm, user, ['read', 'write'])}`;
  }

  async write(
    path: string,
    content: string,
    {
      author = WRITER,
      headers = {},
    }: { author?: string; headers?: Record<string, string> } = {},
  ): Promise<void> {
    let req = this.request
      .post(`/${path}`)
      .set('Accept', SupportedMimeType.CardSource)
      .set('Content-Type', 'text/plain;charset=UTF-8')
      .set('Authorization', this.auth(author));
    for (let [name, value] of Object.entries(headers)) {
      req = req.set(name, value);
    }
    let response = await req.send(content);
    if (response.status !== 204) {
      throw new Error(
        `writing ${path} answered ${response.status}: ${response.text}`,
      );
    }
  }

  // Deletes `path` through the realm server, which records one event.
  async remove(path: string, { author = WRITER } = {}): Promise<void> {
    let response = await this.request
      .delete(`/${path}`)
      .set('Accept', SupportedMimeType.CardSource)
      .set('Authorization', this.auth(author));
    if (response.status !== 204) {
      throw new Error(
        `deleting ${path} answered ${response.status}: ${response.text}`,
      );
    }
  }

  // Appends a `scan` event by `author`, as create-realm does for a new
  // realm's seed files and `scripts/scan.ts` does after a deploy's rsync,
  // which names the deploy's `source` and `commit`.
  async scan({
    author = WRITER,
    channel = 'system',
    source,
    commit,
  }: {
    author?: string;
    channel?: WriteChannel;
    source?: string;
    commit?: string;
  } = {}): Promise<void> {
    await this.db.withConnection(async (querier) => {
      let appended = await appendStandaloneChangeEvent(
        querier,
        new PostgresChangeJournal(),
        {
          realmURL: this.realmURL.href,
          author,
          channel,
          intent: {
            kind: 'scan',
            ...(source ? { source } : {}),
            ...(commit ? { commit } : {}),
          },
          changes: [],
        },
      );
      if (!appended) {
        throw new Error('the journal took no scan event');
      }
    });
  }

  // Deletes the realm as the delete-realm handler does: its `delete-realm`
  // event by `author` and the removal of its registry row commit in one
  // transaction. The realm's files stay where they are.
  async deleteRealm({ author = WRITER } = {}): Promise<void> {
    await this.db.withConnection(async (querier) => {
      await querier(['BEGIN']);
      try {
        let appended = await new PostgresChangeJournal().append(querier, {
          realmURL: this.realmURL.href,
          author,
          channel: 'system',
          intent: { kind: 'delete-realm' },
          changes: [],
        });
        if (!appended) {
          throw new Error('the journal took no delete-realm event');
        }
        await querier([
          'DELETE FROM realm_registry WHERE id =',
          param(this.realmId),
          '::uuid',
        ]);
        await querier(['COMMIT']);
      } catch (error) {
        await querier(['ROLLBACK']);
        throw error;
      }
    });
  }

  // What the realm's history holds: whether it has a repo and a state row,
  // and how many path state rows.
  async history(): Promise<{ repo: boolean; state: boolean; paths: number }> {
    let [state] = await query(this.db, [
      'SELECT count(*)::int AS count FROM realm_history_state WHERE realm_id =',
      param(this.realmId),
      '::uuid',
    ]);
    let [paths] = await query(this.db, [
      'SELECT count(*)::int AS count FROM realm_history_path_state WHERE realm_id =',
      param(this.realmId),
      '::uuid',
    ]);
    let repo = await stat(this.gitDir).then(
      () => true,
      () => false,
    );
    return {
      repo,
      state: Number(state.count) > 0,
      paths: Number(paths.count),
    };
  }

  // Writes `files` in one `/_atomic` request, which records one event.
  async batch(
    files: Record<string, string>,
    {
      author = WRITER,
      headers = {},
    }: { author?: string; headers?: Record<string, string> } = {},
  ): Promise<void> {
    let req = this.request
      .post('/_atomic')
      .set('Accept', SupportedMimeType.JSONAPI)
      .set('Authorization', this.auth(author));
    for (let [name, value] of Object.entries(headers)) {
      req = req.set(name, value);
    }
    let response = await req.send(
      JSON.stringify({
        'atomic:operations': Object.entries(files).map(([href, content]) => ({
          op: 'add',
          href,
          data: { type: 'source', attributes: { content }, meta: {} },
        })),
      }),
    );
    if (response.status !== 201) {
      throw new Error(
        `writing a batch answered ${response.status}: ${response.text}`,
      );
    }
  }

  // Adds `line` to the end of `path` through the card operations' batch,
  // the only way a realm appends, which records one appended change.
  async append(path: string, line: string, { author = WRITER } = {}) {
    await commitBatch(
      this.realm.batchCore,
      [
        {
          op: 'appendLine',
          href: `${this.realm.url}${path}`,
          params: { line },
        },
      ],
      { actor: author },
    );
  }

  // Writes `content` to `path` in the realm's directory, or deletes it when
  // `content` is undefined, as an operator editing the volume would: with no
  // event and no file meta.
  async editOutOfBand(path: string, content: string | undefined) {
    let file = join(this.directory, path);
    if (content === undefined) {
      await rm(file);
    } else {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content);
    }
  }

  // Asks the running historian, started with `sweep`, for a sweep.
  async requestSweep(): Promise<void> {
    await query(this.db, [
      'UPDATE realm_history_state SET sweep_requested_at = clock_timestamp() WHERE realm_id =',
      param(this.realmId),
      '::uuid',
    ]);
  }

  // Asks for a sweep, and waits for one whose walk started after the request
  // to be recorded.
  async sweep(): Promise<void> {
    await this.requestSweep();
    await waitUntil(
      async () => {
        let [row] = await query(this.db, [
          'SELECT last_swept_at >= sweep_requested_at AS swept FROM realm_history_state WHERE realm_id =',
          param(this.realmId),
          '::uuid',
        ]);
        return row?.swept === true;
      },
      { ...WAIT, timeoutMessage: 'the sweep asked for was never recorded' },
    );
  }

  // Opens a transaction on a connection of its own and takes its id, which
  // holds the visibility horizon back until `commit`.
  async openTransaction(): Promise<{
    querier: Querier;
    commit(): Promise<void>;
  }> {
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let ready!: (querier: Querier) => void;
    let opened = new Promise<Querier>((resolve) => (ready = resolve));
    let done = this.db.withConnection(async (query) => {
      await query(['BEGIN']);
      await query(['SELECT pg_current_xact_id()']);
      ready(query);
      await released;
      await query(['COMMIT']);
    });
    let querier = await opened;
    return {
      querier,
      async commit() {
        release();
        await done;
      },
    };
  }

  // Moves the running historian's clock `ms` further ahead of the database's.
  advanceClock(ms: number): void {
    __testOnlyAdvanceClock(this.historian!, ms);
  }

  // The realm's events, in the order the journal is read. They are ordered
  // by the `xid8` column, not its text, which sorts 1000 before 999.
  async events(): Promise<JournalEvent[]> {
    let rows = await query(this.db, [
      'SELECT seq, xid::text AS xid_text FROM realm_change_events WHERE realm_id =',
      param(this.realmId),
      '::uuid ORDER BY xid, seq',
    ]);
    return rows.map((row) => ({
      seq: Number(row.seq),
      xid: String(row.xid_text),
    }));
  }

  // The cursor's position in journal order, `(xid, seq)`.
  async cursor(): Promise<{ xid: string; seq: number }> {
    let [row] = await query(this.db, [
      'SELECT cursor_xid::text AS cursor_xid, cursor_seq FROM realm_history_state WHERE realm_id =',
      param(this.realmId),
      '::uuid',
    ]);
    return {
      xid: String(row?.cursor_xid ?? '0'),
      seq: Number(row?.cursor_seq ?? 0),
    };
  }

  async head(): Promise<string | undefined> {
    let [row] = await query(this.db, [
      'SELECT head FROM realm_history_state WHERE realm_id =',
      param(this.realmId),
      '::uuid',
    ]);
    return (row?.head as string | null) ?? undefined;
  }

  // Waits until the historian has recorded every event the journal holds.
  // The last event in journal order is the one the cursor reaches last.
  async recorded(): Promise<void> {
    let events = await this.events();
    let last = events[events.length - 1];
    if (!last) {
      return;
    }
    let seen = await this.cursor();
    await waitUntil(
      async () => {
        seen = await this.cursor();
        return seen.xid === last.xid && seen.seq === last.seq;
      },
      {
        ...WAIT,
        timeoutMessage: () =>
          `the cursor stayed at event ${seen.seq}, short of ${last.seq}`,
      },
    );
  }

  // The realm's revisions, oldest first.
  async revisions(): Promise<RevisionRecord[]> {
    let head = await this.head();
    if (!head) {
      return [];
    }
    return (await readRevisions(this.gitDir, [head])).reverse();
  }

  // The revisions' subject lines, oldest first.
  async subjects(): Promise<string[]> {
    return (await this.revisions()).map(
      (revision) => revision.message.split('\n')[0],
    );
  }

  // For each event, in journal order, the revisions whose
  // `Boxel-Journal-Seq` range covers it. A range names the realm's events
  // from its first through its last in journal order.
  async coverage(): Promise<Map<number, string[]>> {
    let events = await this.events();
    let index = new Map(events.map((event, i) => [event.seq, i]));
    let covered = new Map<number, string[]>(
      events.map((event) => [event.seq, []]),
    );
    for (let revision of await this.revisions()) {
      for (let value of revision.trailers.journalSeq ?? []) {
        let range = parseJournalSeq(value);
        let first = range ? index.get(range.first) : undefined;
        let last = range ? index.get(range.last) : undefined;
        if (first === undefined || last === undefined) {
          throw new Error(
            `${revision.id} covers ${value}, which names events the realm doesn't have`,
          );
        }
        for (let i = first; i <= last; i++) {
          covered.get(events[i].seq)!.push(revision.id);
        }
      }
    }
    return covered;
  }

  // Asserts that every event is covered by exactly one revision, except the
  // events in `changedNothing`, which are covered by none: a group whose
  // content equals HEAD, with no path superseded, records no revision.
  async assertExactlyOnce(
    assert: Assert,
    { changedNothing = [] }: { changedNothing?: number[] } = {},
  ): Promise<void> {
    let wrong: string[] = [];
    for (let [seq, revisions] of await this.coverage()) {
      let expected = changedNothing.includes(seq) ? 0 : 1;
      if (revisions.length !== expected) {
        wrong.push(`event ${seq} is covered by ${revisions.length} revisions`);
      }
    }
    assert.deepEqual(
      wrong,
      [],
      'every event is covered by exactly one revision',
    );
  }

  // The `content-hash.ts` fingerprint of each file history can hold, as the
  // realm directory holds it.
  async diskFingerprints(): Promise<Map<string, string>> {
    let found = new Map<string, string>();
    let walk = async (relative: string): Promise<void> => {
      for (let entry of await readdir(join(this.directory, relative), {
        withFileTypes: true,
      })) {
        let path = relative ? `${relative}/${entry.name}` : entry.name;
        if (!isSweptPath(path)) {
          continue;
        }
        if (entry.isDirectory()) {
          await walk(path);
        } else if (entry.isFile()) {
          found.set(
            path,
            computeContentHash(await readFile(join(this.directory, path))),
          );
        }
      }
    };
    await walk('');
    return found;
  }

  // The fingerprint of each file at HEAD: of its blob, or the one a
  // size-only entry keeps.
  async headFingerprints(): Promise<Map<string, string>> {
    let found = new Map<string, string>();
    let head = await this.head();
    if (!head) {
      return found;
    }
    let listing = (
      await runGit(this.gitDir, ['ls-tree', '-r', '-z', '--full-tree', head])
    ).toString('utf8');
    for (let record of listing.split('\0').filter(Boolean)) {
      let tab = record.indexOf('\t');
      let [, , id] = record.slice(0, tab).split(' ');
      let path = record.slice(tab + 1);
      let blob = await runGit(this.gitDir, ['cat-file', 'blob', id]);
      if (path.endsWith(`/${SIZE_ONLY_MARKER_NAME}`)) {
        let entry = parseSizeOnlyMarker(blob)!;
        found.set(
          path.slice(0, -SIZE_ONLY_MARKER_NAME.length - 1),
          entry.fingerprint,
        );
      } else {
        found.set(path, computeContentHash(blob));
      }
    }
    return found;
  }

  // Asserts that disk matches HEAD, and that the path state matches both.
  async assertDiskMatchesHead(assert: Assert): Promise<void> {
    let disk = Object.fromEntries(await this.diskFingerprints());
    let head = Object.fromEntries(await this.headFingerprints());
    assert.deepEqual(head, disk, 'the files at HEAD are the files on disk');
    let rows = await query(this.db, [
      'SELECT path, content_hash FROM realm_history_path_state WHERE realm_id =',
      param(this.realmId),
      '::uuid',
    ]);
    assert.deepEqual(
      Object.fromEntries(
        rows.map((row) => [String(row.path), String(row.content_hash)]),
      ),
      head,
      'the path state is HEAD',
    );
  }

  // Both checks, once recording is idle.
  async assertRecordedExactlyOnce(
    assert: Assert,
    options: { changedNothing?: number[] } = {},
  ): Promise<void> {
    await this.recorded();
    assert.strictEqual(
      await readMain(this.gitDir),
      await this.head(),
      'the repo and Postgres name the same HEAD',
    );
    await this.assertExactlyOnce(assert, options);
    await this.assertDiskMatchesHead(assert);
    await runGit(this.gitDir, ['fsck', '--strict', '--no-dangling']);
  }
}

// A recording test realm, with a fresh history root, registry row and
// historian state for each test. The test starts its historian itself, so it
// can set hooks first, and every historian it starts is stopped after it.
export function setupRecordingRealm(
  hooks: NestedHooks,
  options: RecordingRealmOptions,
): RecordingRealm {
  let recording = new RecordingRealm(options);
  setupPermissionedRealmCached(hooks, {
    realmURL: options.realmURL,
    permissions: {
      [WRITER]: ['read', 'write'],
      [OTHER_WRITER]: ['read', 'write'],
    },
    fileSystem: options.fileSystem ?? {},
    ...(options.fileSizeLimitBytes !== undefined
      ? { fileSizeLimitBytes: options.fileSizeLimitBytes }
      : {}),
    history: { journal: options.journal ?? new PostgresChangeJournal() },
    onRealmSetup(args: {
      testRealm: Realm;
      request: SuperTest<Test>;
      dbAdapter: PgAdapter;
      dir: { name: string };
    }) {
      recording.realm = args.testRealm;
      recording.request = withRealmPath(args.request, options.realmURL);
      recording.db = args.dbAdapter;
      recording.realmsRoot = join(args.dir.name, 'realm_server_1');
    },
  });

  hooks.beforeEach(async function () {
    recording.failures = [];
    recording.historyRoot = await mkdtemp(
      join(tmpdir(), 'realm-history-faults-'),
    );
    await recording.register();
  });

  // Runs before the realm's own teardown, which closes the database.
  hooks.afterEach(async function (assert) {
    await recording.stop();
    assert.deepEqual(
      recording.failures.map(String),
      [],
      'no historian failed unexpectedly',
    );
    await rm(recording.historyRoot, { recursive: true, force: true });
  });

  return recording;
}

// The database, with every journal wakeup dropped on its way to the
// subscriber, as a lost NOTIFY would.
function withoutWakeups(db: PgAdapter): PgAdapter {
  return new Proxy(db, {
    get(target, property) {
      if (property === 'subscribe') {
        return (channel: string, _onNotification: unknown, options: unknown) =>
          (target.subscribe as (...args: unknown[]) => unknown)(
            channel,
            () => {},
            options,
          );
      }
      let value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
