import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  insertPermissions,
  logger,
  param,
  query,
  realmURLFor,
  type DBAdapter,
  type Realm,
} from '@cardstack/runtime-common';
import { getMatrixUsername } from '@cardstack/runtime-common/matrix-client';
import {
  notificationAt,
  replayNotification,
  type NotificationEntry,
  type NotificationReceipt,
  type NotificationState,
} from '@cardstack/runtime-common/notifications';
import { iconURLFor } from '@cardstack/runtime-common/realm-display-defaults';
import { insertSourceRealmInRegistry } from '../realm-registry-writes.ts';
import type { NotificationStore } from './store.ts';

// The lasting record of each user's notifications: their own
// `/<username>/notifications/` realm, which they may read and only this
// writes. Each thread has a `Notification` card, which says how it stands, and
// two logs beside it: `events.jsonl`, what happened, and `receipts.jsonl`,
// what the user did. The logs are the source; `rebuild` replays them into
// Postgres.

const log = logger('realm-server:notifications');

const ENDPOINT = 'notifications';
const REALM_NAME = 'Notifications';
// Changes this close together are written once.
const WRITE_AFTER_MS = 1_000;
// Looks for what another server left unwritten, as one that stopped does.
const SWEEP_EVERY_MS = 30_000;
// Longer than the files of one batch take, so no two servers write a thread.
const CLAIM_SECONDS = 60;
const BATCH = 20;
// A wait this long means the files are not being written.
const OVERDUE_MS = 5 * 60_000;

const cardPath = (id: string) => `Notification/${id}.json`;
const eventsPath = (id: string) => `notifications/${id}/events.jsonl`;
const receiptsPath = (id: string) => `notifications/${id}/receipts.jsonl`;

export function notificationsRealmURL(serverURL: URL, userId: string): URL {
  return new URL(realmURLFor(serverURL, userId, ENDPOINT));
}

const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

const jsonl = (lines: object[]) =>
  lines.map((line) => `${JSON.stringify(line)}\n`).join('');

/**
 * The card of a thread as it stands at `now`. How far the user has read is in
 * the receipts alone, which the card doesn't link to, so reading one neither
 * rewrites the card nor has it indexed and drawn again.
 */
export function notificationCard(
  state: NotificationState,
  entries: NotificationEntry[],
  now: number,
) {
  let thread = notificationAt(state, now);
  return {
    data: {
      type: 'card',
      attributes: {
        threadKey: thread.threadKey,
        source: thread.source,
        title: thread.title,
        detail: thread.detail,
        kind: thread.kind,
        status: thread.status,
        priority: thread.priority,
        action: thread.action,
        actionData: thread.data,
        lastSeq: thread.lastSeq,
        resolution: thread.resolution,
        snoozedUntil: iso(thread.snoozedUntil),
        expiresAt: iso(thread.expiresAt),
        createdAt: iso(thread.createdAt),
        lastEventAt: iso(thread.lastEventAt),
        resolvedAt: iso(thread.resolvedAt),
        steps: entries.map(({ seq, label, changes, at }) => ({
          stepId: String(seq),
          label,
          detail: changes.detail ?? null,
          at: iso(at),
        })),
      },
      relationships: {
        targetCard: { links: { self: thread.targetCard } },
        'attachments.0': { links: { self: `../${eventsPath(thread.id)}` } },
      },
      meta: {
        adoptsFrom: {
          module: '@cardstack/base/notification',
          name: 'Notification',
        },
      },
    },
  };
}

export interface NotificationFilesDeps {
  dbAdapter: DBAdapter;
  store: NotificationStore;
  realmsRootPath: string;
  serverURL: URL;
  realmFor: (url: URL) => Promise<Realm | undefined>;
  /** Pinned in tests (ADR 023). */
  clock?: () => number;
}

export class NotificationFiles {
  private readonly deps: NotificationFilesDeps;
  private readonly clock: () => number;
  private readonly realms = new Map<string, Promise<URL>>();
  private timer: NodeJS.Timeout | undefined;
  private sweeper: NodeJS.Timeout | undefined;
  private writing: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(deps: NotificationFilesDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
  }

  start(): void {
    this.sweeper = setInterval(() => void this.flush(), SWEEP_EVERY_MS);
    this.sweeper.unref();
    this.changed();
  }

  /** Has what changed written soon. */
  changed = (): void => {
    if (!this.closed) {
      this.timer ??= setTimeout(() => void this.flush(), WRITE_AFTER_MS);
    }
  };

  /** Writes what no other server is writing, and settles once it is written. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.writing = this.writing.then(async () => {
      try {
        while (!this.closed && (await this.writeBatch())) {
          // until nothing is left
        }
        await this.warnWhenOverdue();
      } catch (error) {
        log.error(`could not write notifications to their realms: ${error}`);
      }
    });
    return this.writing;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    clearInterval(this.sweeper);
    await this.writing;
  }

  /**
   * Puts back the user's threads that Postgres has lost, from their realm.
   * One it still has is left as it is: the realm can only be behind it.
   */
  async rebuild(userId: string): Promise<number> {
    let root = path.join(this.pathOf(userId), 'notifications');
    let ids: string[];
    try {
      ids = await fs.readdir(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return 0;
      }
      throw error;
    }
    let rebuilt = 0;
    for (let id of ids) {
      let entries = await readLog<NotificationEntry>(
        path.join(root, id, 'events.jsonl'),
      );
      let receipts = await readLog<NotificationReceipt>(
        path.join(root, id, 'receipts.jsonl'),
      );
      let state = replayNotification(id, entries, receipts);
      if (state && (await this.putBack(userId, state, entries, receipts))) {
        rebuilt++;
      }
    }
    return rebuilt;
  }

  private async putBack(
    userId: string,
    state: NotificationState,
    entries: NotificationEntry[],
    receipts: NotificationReceipt[],
  ): Promise<boolean> {
    return await this.deps.dbAdapter.withTransaction(async (tx) => {
      let [row] = await tx([
        'INSERT INTO notification_threads (id, user_id, thread_key, state, rev) VALUES (',
        param(state.id),
        '::uuid,',
        param(userId),
        ',',
        param(state.threadKey),
        ',',
        param(JSON.stringify(state)),
        '::jsonb,',
        param(state.rev),
        ') ON CONFLICT DO NOTHING RETURNING id',
      ]);
      if (!row) {
        return false;
      }
      await tx([
        `INSERT INTO notification_log (thread_id, rev, line, dedupe_key)
         SELECT`,
        param(state.id),
        `::uuid, (line->>'rev')::integer, line, line->>'dedupeKey'
           FROM jsonb_array_elements(`,
        param(JSON.stringify([...entries, ...receipts])),
        '::jsonb) AS line',
      ]);
      return true;
    });
  }

  // Claims some threads whose files are behind, and writes them. Answers
  // whether there may be more.
  private async writeBatch(): Promise<boolean> {
    let claim = crypto.randomUUID();
    let rows = await query(this.deps.dbAdapter, [
      'UPDATE notification_threads SET write_claim =',
      param(claim),
      `::uuid, claimed_until = now() + interval '${CLAIM_SECONDS} seconds'
        WHERE id IN (
          SELECT id FROM notification_threads
           WHERE unwritten_since IS NOT NULL
             AND (claimed_until IS NULL OR claimed_until < now())
           ORDER BY unwritten_since LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
        ) RETURNING id, user_id, is_removed`,
    ]);
    let failed = 0;
    for (let row of rows) {
      let id = String(row.id);
      try {
        await (row.is_removed
          ? this.remove(String(row.user_id), id)
          : this.write(String(row.user_id), id, claim));
      } catch (error) {
        // It stays claimed until the claim runs out, so a thread that can't be
        // written doesn't hold up the others.
        failed++;
        log.warn(`could not write notification ${id}: ${error}`);
      }
    }
    return rows.length === BATCH && failed < BATCH;
  }

  private async write(
    userId: string,
    id: string,
    claim: string,
  ): Promise<void> {
    let [row] = await query(this.deps.dbAdapter, [
      'SELECT state FROM notification_threads WHERE id =',
      param(id),
      '::uuid',
    ]);
    let state = row?.state as unknown as NotificationState | undefined;
    if (!state) {
      return;
    }
    // Lines added since `state` was read wait for the next write, so the card
    // and its logs say the same.
    let lines = (await this.deps.store.log(id)).filter(
      ({ rev }) => rev <= state.rev,
    );
    let entries = lines.filter((line) => 'changes' in line);
    let receipts = lines.filter((line) => !('changes' in line));
    let realm = await this.realmOf(userId);
    let files = await this.changedFiles(userId, [
      [eventsPath(id), jsonl(entries)],
      [receiptsPath(id), jsonl(receipts)],
      [
        cardPath(id),
        `${JSON.stringify(notificationCard(state, entries, this.clock()), null, 2)}\n`,
      ],
    ]);
    if (files.size > 0) {
      await realm.writeMany(files, {
        waitForIndex: false,
        history: { channel: 'system' },
      });
    }
    // Written, unless it changed meanwhile, or the claim ran out and another
    // server may have written something newer, which this then replaced.
    await query(this.deps.dbAdapter, [
      'UPDATE notification_threads SET claimed_until = NULL, unwritten_since = CASE WHEN rev =',
      param(state.rev),
      'AND write_claim =',
      param(claim),
      '::uuid THEN NULL ELSE COALESCE(unwritten_since, now()) END WHERE id =',
      param(id),
      '::uuid',
    ]);
  }

  // Those that say something other than the file already there.
  private async changedFiles(
    userId: string,
    files: [string, string][],
  ): Promise<Map<string, string>> {
    let changed = new Map<string, string>();
    for (let [file, text] of files) {
      if (text !== (await readText(path.join(this.pathOf(userId), file)))) {
        changed.set(file, text);
      }
    }
    return changed;
  }

  private async remove(userId: string, id: string): Promise<void> {
    let realm = await this.realmOf(userId);
    await realm.deleteAll([cardPath(id), eventsPath(id), receiptsPath(id)], {
      history: { channel: 'system' },
    });
    await query(this.deps.dbAdapter, [
      'DELETE FROM notification_threads WHERE id =',
      param(id),
      '::uuid',
    ]);
  }

  private async warnWhenOverdue(): Promise<void> {
    let [row] = await query(this.deps.dbAdapter, [
      `SELECT EXTRACT(EPOCH FROM now() - MIN(unwritten_since)) * 1000 AS age
         FROM notification_threads WHERE unwritten_since IS NOT NULL`,
    ]);
    let age = Number(row?.age ?? 0);
    if (age > OVERDUE_MS) {
      log.error(
        `the oldest notification change not yet in its realm is ${Math.round(age / 1000)} seconds old`,
      );
    }
  }

  private pathOf(userId: string): string {
    return path.resolve(
      this.deps.realmsRootPath,
      getMatrixUsername(userId),
      ENDPOINT,
    );
  }

  private async realmOf(userId: string): Promise<Realm> {
    let url = this.realms.get(userId);
    if (!url) {
      url = this.ensureRealm(userId);
      this.realms.set(userId, url);
      url.catch(() => this.realms.delete(userId));
    }
    let realm = await this.deps.realmFor(await url);
    if (!realm) {
      throw new Error('the notifications realm is not being served');
    }
    return realm;
  }

  // Unlike a workspace the user creates, this one isn't publishable, isn't
  // listed, and grants its owner no writing.
  private async ensureRealm(userId: string): Promise<URL> {
    let { dbAdapter, serverURL } = this.deps;
    let url = notificationsRealmURL(serverURL, userId);
    let username = getMatrixUsername(userId);
    let [theirs] = await query(dbAdapter, [
      'SELECT 1 AS taken FROM realm_user_permissions WHERE realm_url =',
      param(url.href),
      'AND write = true',
    ]);
    if (theirs) {
      // Made by hand before there were notifications. Theirs to keep.
      throw new Error('the user has a workspace of their own by that name');
    }
    let dir = this.pathOf(userId);
    await fs.mkdir(dir, { recursive: true });
    await writeOnce(path.join(dir, 'realm.json'), {
      attributes: {
        cardInfo: {
          name: REALM_NAME,
          summary: 'What Boxel told you, and what came of it.',
        },
        iconURL: iconURLFor(REALM_NAME),
        hiddenFromWorkspaceLists: true,
        excludedFromFederatedSearch: true,
      },
      adoptsFrom: {
        module: '@cardstack/base/realm-config',
        name: 'RealmConfig',
      },
    });
    await writeOnce(path.join(dir, 'index.json'), {
      attributes: {},
      adoptsFrom: { module: '@cardstack/base/workspace', name: 'Workspace' },
    });
    await insertPermissions(dbAdapter, url, {
      [userId]: ['read', 'realm-owner'],
    });
    await query(dbAdapter, [
      'INSERT INTO realm_metadata (url, publishable, show_as_catalog) VALUES (',
      param(url.href),
      ', false, false) ON CONFLICT (url) DO NOTHING',
    ]);
    await insertSourceRealmInRegistry(dbAdapter, {
      url: url.href,
      diskId: `${username}/${ENDPOINT}`,
      ownerUsername: username,
    });
    return url;
  }
}

async function writeOnce(
  file: string,
  { attributes, adoptsFrom }: { attributes: object; adoptsFrom: object },
): Promise<void> {
  let doc = { data: { type: 'card', attributes, meta: { adoptsFrom } } };
  try {
    await fs.writeFile(file, `${JSON.stringify(doc, null, 2)}\n`, {
      flag: 'wx',
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  }
}

// Nothing, for a file that isn't there.
async function readText(file: string): Promise<string> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}

async function readLog<T>(file: string): Promise<T[]> {
  let text = await readText(file);
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}
