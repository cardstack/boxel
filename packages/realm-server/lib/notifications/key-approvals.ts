import {
  logger,
  param,
  query,
  type DBAdapter,
} from '@cardstack/runtime-common';
import {
  listKeyApprovalNotices,
  type KeyApprovalNotice,
} from '../automation-key-approval-notices.ts';
import type { NotificationThread } from '@cardstack/runtime-common/notifications';
import type { NotificationStore } from './store.ts';

// Shows automations that wait for a user's key approval as notifications, one
// thread for each automation. `automation_key_approval_notices` stays the
// authority: a thread opens with its notice, and closes when the notice is
// gone, saying why.
//
// Nothing here approves anything, and no model is asked about it: approving a
// key happens only in the secure window or the CLI (ADR 005 §1.1, ADR 039
// §1.3).

const log = logger('realm-server:notifications');

const PREFIX = 'key-approval:';
const MAX_NAME = 32;
// An approval counts when it came after the last ask, by the database's clock
// against this server's.
const CLOCKS_AGREE_WITHIN_MS = 10_000;

export class KeyApprovalNotifications {
  private readonly dbAdapter: DBAdapter;
  private readonly store: NotificationStore;
  // One pass at a time for each user, so two can't both open or close a
  // thread.
  private readonly passes = new Map<string, Promise<void>>();
  private closed = false;

  constructor(dbAdapter: DBAdapter, store: NotificationStore) {
    this.dbAdapter = dbAdapter;
    this.store = store;
  }

  /** Brings the user's threads in step with their notices. Never rejects. */
  follow = (userId: string): Promise<void> => {
    let pass = (this.passes.get(userId) ?? Promise.resolve()).then(async () => {
      try {
        if (!this.closed) {
          await this.bringInStep(userId);
        }
      } catch (error) {
        log.warn(
          `could not bring the key approvals of ${userId} in step: ${error}`,
        );
      }
    });
    this.passes.set(userId, pass);
    void pass.then(() => {
      if (this.passes.get(userId) === pass) {
        this.passes.delete(userId);
      }
    });
    return pass;
  };

  close(): void {
    this.closed = true;
  }

  private async bringInStep(userId: string): Promise<void> {
    let notices = await listKeyApprovalNotices(this.dbAdapter, userId);
    let ids = await this.automationIds(notices);
    let names = await this.workspaceNames(notices);
    if (this.closed) {
      return;
    }
    let waiting = new Set<string>();
    for (let notice of notices) {
      let threadKey = `${PREFIX}${notice.automation}`;
      waiting.add(threadKey);
      await this.open(userId, threadKey, notice, {
        automationId: ids.get(notice.id),
        workspace: names.get(notice.realm) ?? new URL(notice.realm).pathname,
      });
    }
    for (let { userId: owner, thread } of await this.store.withKeyPrefix(
      PREFIX,
    )) {
      if (
        owner === userId &&
        thread.status !== 'resolved' &&
        !waiting.has(thread.threadKey)
      ) {
        await this.settle(userId, thread);
      }
    }
  }

  private async open(
    userId: string,
    threadKey: string,
    notice: KeyApprovalNotice,
    { automationId, workspace }: { automationId?: string; workspace: string },
  ): Promise<void> {
    let name = nameOf(notice);
    let approvals = notice.operations.filter((o) => o.ask === 'approve');
    let approves = approvals.length > 0;
    let operations = approves ? approvals : notice.operations;
    let asks = operations.map((o) => `${o.operation} ${o.destination}`).sort();
    let hosts = [...new Set(operations.map((o) => hostOf(o.destination)))];
    let where = hosts.join(' and ');
    let question = `${notice.realm}|${asks.join('|')}`;
    let held = (await this.store.withKeyPrefix(threadKey)).find(
      (one) => one.userId === userId && one.thread.threadKey === threadKey,
    );
    // Asked already, and nothing it asks about has changed. One that closed
    // and waits again is asked again.
    if (
      held &&
      held.thread.status !== 'resolved' &&
      held.thread.data.asks === question
    ) {
      return;
    }
    await this.store.append(userId, {
      threadKey,
      // Another server may be asking the same just now.
      dedupeKey: `ask:${held?.thread.lastSeq ?? 0}:${question}`,
      kind: 'approval',
      source: name,
      title: approves
        ? `${short(name)} is waiting for your key`
        : `${short(name)} needs a key`,
      eventKind: 'approval',
      label: approves ? 'Asked to use your key' : 'Asked for a key',
      detail: approves
        ? `It would call ${where} with your key, in ${workspace}. It won’t run until you decide.`
        : `It calls ${where}, and ${workspace} has no key for that. You can share one of yours.`,
      status: 'needs-attention',
      targetCard: notice.automation,
      action: approves ? 'review-key-use' : 'share-key',
      data: {
        automation: notice.automation,
        automationId,
        realm: notice.realm,
        asks: question,
        calls: where,
        workspace,
        // Automations of one workspace that ask to make the same calls are
        // one question: one confirmation approves them all.
        ...(approves ? { question: `${PREFIX}${question}` } : {}),
      },
    });
  }

  private async settle(
    userId: string,
    thread: NotificationThread,
  ): Promise<void> {
    let name = short(thread.source ?? 'The automation');
    let automationId = String(thread.data.automationId ?? '');
    let [automation] = await query(this.dbAdapter, [
      `SELECT a.state,
              EXISTS (SELECT 1 FROM automation_key_approvals k
                       WHERE k.automation_id = a.automation_id
                         AND k.approved_by = `,
      param(userId),
      ` AND k.updated_at >= to_timestamp(`,
      param((thread.lastEventAt - CLOCKS_AGREE_WITHIN_MS) / 1000),
      `)) AS approved
         FROM automations a WHERE a.automation_id = `,
      param(automationId),
    ]);
    let outcome: { title: string; label: string; detail: string };
    if (!automation) {
      outcome = {
        title: `${name} was removed`,
        label: 'Removed before you decided',
        detail: 'It no longer needs your key.',
      };
    } else if (automation.state === 'paused') {
      outcome = {
        title: `${name} is paused`,
        label: 'Paused, so it stopped asking',
        detail: 'It asks again if someone resumes it.',
      };
    } else if (automation.approved) {
      outcome = {
        title: `${name} can use your key`,
        label: 'You approved it',
        detail:
          automation.state === 'waiting-for-key-approval'
            ? 'It still waits for someone else’s approval.'
            : 'It runs on its schedule from now on.',
      };
    } else {
      outcome = {
        title: `${name} doesn’t need your key now`,
        label: 'It changed, and stopped asking',
        detail: 'Nothing was sent with your key.',
      };
    }
    await this.store.append(userId, {
      threadKey: thread.threadKey,
      dedupeKey: `settled:${thread.lastSeq}`,
      eventKind: 'done',
      status: 'resolved',
      action: null,
      ...outcome,
    });
  }

  private async automationIds(
    notices: KeyApprovalNotice[],
  ): Promise<Map<string, string>> {
    if (notices.length === 0) {
      return new Map();
    }
    let rows = await query(this.dbAdapter, [
      `SELECT id, automation_id FROM automation_key_approval_notices
        WHERE id = ANY(`,
      param(`{${notices.map((notice) => notice.id).join(',')}}`),
      `::bigint[])`,
    ]);
    return new Map(rows.map((r) => [String(r.id), String(r.automation_id)]));
  }

  // Each workspace's name as its `realm.json` gives it.
  private async workspaceNames(
    notices: KeyApprovalNotice[],
  ): Promise<Map<string, string>> {
    let names = new Map<string, string>();
    for (let realm of new Set(notices.map((notice) => notice.realm))) {
      let [row] = await query(this.dbAdapter, [
        `SELECT pristine_doc -> 'attributes' -> 'cardInfo' ->> 'name' AS name
           FROM boxel_index WHERE type = 'instance' AND url = `,
        param(`${realm}realm.json`),
        ` LIMIT 1`,
      ]);
      if (typeof row?.name === 'string' && row.name) {
        names.set(realm, row.name);
      }
    }
    return names;
  }
}

function nameOf(notice: KeyApprovalNotice): string {
  if (notice.title) {
    return notice.title;
  }
  let path = notice.automation.replace(/\/+$/, '');
  return decodeURIComponent(path.slice(path.lastIndexOf('/') + 1));
}

function short(name: string): string {
  return name.length > MAX_NAME
    ? `${name.slice(0, MAX_NAME - 1).trimEnd()}…`
    : name;
}

function hostOf(destination: string): string {
  return URL.canParse(destination) ? new URL(destination).host : destination;
}
