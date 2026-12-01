// An automation's key approvals as the `_automation-status` route shows them
// to one of the realm's direct writers: each declared operation, each
// credential slot it sends a key in, where that slot stands
// (`SlotKeyApprovalState`), and who acts to fix it.
//
// A slot the viewer can fix names the secure window page that fixes it
// (`fix`). A slot someone else must fix says so (`actor: 'key-owner'`). Every
// fix that isn't the key owner's is one any realm administrator can make, and
// every viewer of the route is one, so no slot names a realm administrator as
// the actor. The key's owner is named by Matrix id only as
// ADR 011 lets the viewer see them: a share's owner when a permission row of
// the automation's realm names both of them, as the realm's key-share
// listings name a share's owner; a personal key's owner, who is the payer, as
// the route names the payer (`shownIdentity`). Every viewer of the route is a
// realm administrator, so a fix any realm administrator can make is always
// the viewer's.

import type {
  AutomationKeyApprovals,
  OperationKeyApproval,
  SlotKeyApproval,
  SlotKeyApprovalState,
} from './automation-key-approval.ts';
import { shownIdentity } from './automation-identities.ts';
import type { DBAdapter } from './db.ts';
import { param, query } from './expression.ts';

// The secure window page that fixes a slot:
//
// - `approve`: the key's owner approves the automation's use of the key.
// - `review-changes`: the key's owner reviews what changed in the
//   operation's request and approves it again.
// - `replace-key`: the key's owner replaces the key the service refused, or
//   signs in to the service again for a connection.
// - `swap-key`: a realm administrator puts one of their own keys into a
//   share that is suspended, or whose key the service refused.
// - `share-key`: a realm administrator shares a key into the realm.
export type KeyApprovalFix =
  | 'approve'
  | 'review-changes'
  | 'replace-key'
  | 'swap-key'
  | 'share-key';

// Who fixes a slot the viewer can't: the owner of the key the slot sends.
export type KeyApprovalActor = 'key-owner';

export interface SlotKeyApprovalStatus {
  slot: string;
  kind: 'userKey' | 'apiKey';
  state: SlotKeyApprovalState;
  // The share the slot sends, by its label, which every realm administrator
  // sees, and for a suspended share why (`suspensionReason`) and, for a
  // suspension a realm administrator made, who (`suspendedBy`, the Matrix id
  // as ADR 011 lets the viewer see it in the realm, else null;
  // `suspendedByViewer` when the viewer made it).
  share?: {
    id: string;
    label: string;
    suspensionReason?: string;
    suspendedBy?: string | null;
    suspendedByViewer?: boolean;
  };
  // The personal key the slot sends, by its name, shown only to the key's
  // owner.
  key?: { name: string };
  // Whether the viewer owns the key the slot sends.
  viewerIsKeyOwner: boolean;
  // The key owner's Matrix id, as ADR 011 lets the viewer see it; null when
  // the viewer may not see who owns the key, or no one person owns it.
  keyOwner: string | null;
  // ISO time the key's owner approved the automation's current version.
  approvedAt?: string;
  // The page that fixes the slot, when the viewer can fix it.
  fix?: KeyApprovalFix;
  // Who fixes the slot, when the viewer can't.
  actor?: KeyApprovalActor;
}

export interface OperationKeyApprovalStatus {
  operation: string;
  targetType: { module: string; name: string };
  state: OperationKeyApproval['state'];
  // Why a run can't invoke the operation at all, for an `unavailable` one.
  refusal?: { code: string; detail: string };
  slots: SlotKeyApprovalStatus[];
}

export interface AutomationKeyApprovalStatus {
  // Every operation is approved, or needs no key approval.
  approved: boolean;
  operations: OperationKeyApprovalStatus[];
}

// The automation's key approvals as `viewer`, a direct writer of the realm at
// `realmURL`, may see them.
export async function keyApprovalStatus(
  dbAdapter: DBAdapter,
  {
    viewer,
    realmURL,
    approvals,
  }: {
    viewer: string;
    realmURL: string;
    approvals: AutomationKeyApprovals;
  },
): Promise<AutomationKeyApprovalStatus> {
  let shown = new Map<string, Promise<string | null>>();
  let show = (person: string, { share }: { share: boolean }) => {
    let key = `${share}\n${person}`;
    let known = shown.get(key);
    if (!known) {
      known = share
        ? namedInRealm(dbAdapter, realmURL, viewer, person)
        : shownIdentity(dbAdapter, viewer, person);
      shown.set(key, known);
    }
    return known;
  };
  let operations: OperationKeyApprovalStatus[] = [];
  for (let operation of approvals.operations) {
    let slots: SlotKeyApprovalStatus[] = [];
    for (let slot of operation.slots ?? []) {
      slots.push(await slotStatus(slot, { viewer, show }));
    }
    operations.push({
      operation: operation.operation,
      targetType: operation.targetType,
      state: operation.state,
      ...(operation.refusal ? { refusal: operation.refusal } : {}),
      slots,
    });
  }
  return { approved: approvals.approved, operations };
}

async function slotStatus(
  slot: SlotKeyApproval,
  {
    viewer,
    show,
  }: {
    viewer: string;
    show: (person: string, kind: { share: boolean }) => Promise<string | null>;
  },
): Promise<SlotKeyApprovalStatus> {
  let viewerIsKeyOwner = slot.keyOwner === viewer;
  let status: SlotKeyApprovalStatus = {
    slot: slot.slot,
    kind: slot.kind,
    state: slot.state,
    ...(slot.share
      ? {
          share: {
            id: slot.share.id,
            label: slot.share.label,
            ...(slot.share.suspensionReason
              ? { suspensionReason: slot.share.suspensionReason }
              : {}),
            ...(slot.share.suspendedBy
              ? {
                  suspendedBy: await show(slot.share.suspendedBy, {
                    share: true,
                  }),
                  suspendedByViewer: slot.share.suspendedBy === viewer,
                }
              : {}),
          },
        }
      : {}),
    ...(slot.key && viewerIsKeyOwner ? { key: { name: slot.key.name } } : {}),
    viewerIsKeyOwner,
    keyOwner: slot.keyOwner
      ? await show(slot.keyOwner, { share: slot.kind === 'apiKey' })
      : null,
    ...(slot.approvedAt ? { approvedAt: slot.approvedAt } : {}),
  };
  let byKeyOwner = (fix: KeyApprovalFix): SlotKeyApprovalStatus =>
    viewerIsKeyOwner ? { ...status, fix } : { ...status, actor: 'key-owner' };
  switch (slot.state) {
    case 'approved':
      return status;
    case 'waiting':
      // An `{{apiKey}}` slot no share fills yet is approved with a share by
      // the owner of its key, so a viewer who owns a share a call can send
      // there (`shareOwners`) can approve it.
      if (slot.keyOwner === null) {
        return slot.shareOwners?.includes(viewer)
          ? { ...status, viewerIsKeyOwner: true, fix: 'approve' }
          : { ...status, actor: 'key-owner' };
      }
      return byKeyOwner('approve');
    case 'needs-reapproval':
      return byKeyOwner('review-changes');
    case 'key-rejected':
      // A share whose key the service refused (`keyRefused`) is also one any
      // realm administrator can fix, by putting one of their own keys into
      // the share, as the run's `fix-share` notice offers them. The key's
      // owner replaces the key itself, which fixes every share holding it.
      // A shared OAuth client that can't mint stays its owner's to fix.
      return slot.share?.keyRefused && !viewerIsKeyOwner
        ? { ...status, fix: 'swap-key' }
        : byKeyOwner('replace-key');
    case 'share-suspended':
      return { ...status, fix: 'swap-key' };
    case 'no-share':
      return { ...status, fix: 'share-key' };
  }
}

// `person` as `viewer` may see them in the realm at `realmURL`: the viewer
// themselves, or a person whom a permission row of the realm names beside a
// row naming the viewer (ADR 011 §1.1, §1.2).
async function namedInRealm(
  dbAdapter: DBAdapter,
  realmURL: string,
  viewer: string,
  person: string,
): Promise<string | null> {
  if (person === viewer) {
    return person;
  }
  let rows = await query(dbAdapter, [
    'SELECT DISTINCT username FROM realm_user_permissions WHERE realm_url =',
    param(realmURL),
    'AND username IN (',
    param(viewer),
    ',',
    param(person),
    ')',
  ]);
  return rows.length === 2 ? person : null;
}
