import {
  keyFitsSlot,
  logger,
  type RealmResourceIdentifier,
  param,
  query,
  rri,
  trimExecutableExtension,
  type DBAdapter,
  type Definition,
} from '@cardstack/runtime-common';
import {
  destinationCovers,
  type CallApiSlot,
  type OperationCallApi,
  type OperationDefinition,
} from '@cardstack/runtime-common/card-operations';
import { operationDisplayLabel } from '@cardstack/runtime-common/card-operations/label';
import { getAutomation } from '@cardstack/runtime-common/automations';
import { readRunDeclaration } from '@cardstack/runtime-common/automation-run-limits';
import {
  confirmationOf,
  operationKeyOf,
  type AutomationKeyApprovals,
  type AutomationVersion,
} from '@cardstack/runtime-common/automation-key-approval';
import {
  changeLines,
  changesDigest,
  codeOf,
  capLimitsOf,
  versionChanges,
  type AutomationLimit,
  type AutomationVersionChanges,
  type ChangesSummary,
} from '@cardstack/runtime-common/automation-key-approval-changes';
import {
  approvedVersionOf,
  automationTitleOf,
} from './automation-key-approval-records.ts';
import {
  bindingSnapshot,
  canonicalInstance,
  fingerprintOf,
  MAX_BATCH_SLOTS,
  slotToken,
  type BindingSnapshot,
  type KeyBinding,
} from './key-bindings.ts';
import {
  describeDestination,
  resolveWindowRequest,
  type Deps,
  type DestinationDisplay,
  type SecureWindowTarget,
} from './secure-window.ts';
import { limitsOf } from './key-limit-settings.ts';
import {
  apiHostList,
  apiHostsOfKeySql,
  arrayColumn,
  sendableKeySql,
} from './oauth.ts';
import { keyOfferedForSlot, type SlotSend } from './slot-fill.ts';
import { normalizeGrantDestination } from './user-key-grants.ts';
import { UserKeyError, type UserKeyKind } from './user-keys.ts';

// The batch the secure window approves in one confirmation: every `callApi`
// operation on one card definition, in one realm, that needs the caller's
// approval, read from the definition cache and the binding tables now.
//
// An operation needs the caller's approval for a slot when the caller is the
// one who approves it — their own key for a `{{userKey}}` slot, a share of
// theirs in the realm for an `{{apiKey}}` slot — and the slot has no binding,
// has one whose grant is gone, or has one whose request has changed since it
// was approved. Asked with `interactive`, a slot approved for automations only
// needs it too (`automations-only`), so a card that is refused
// `interactive-use-not-approved` can be approved for it: the window offers
// those only when the user chooses interactive use. A slot approved and
// unchanged is left out, and so is an operation with nothing left. Review asks
// only for the changed ones.
//
// One confirmation approves at most `MAX_BATCH_SLOTS` slots, so a batch
// holds the operations that fit, in the order the window shows them, and says
// how many more remain for the next one.
//
// A batch never spans card definitions or realms: it is one type's
// operations, approved in the realm the window was opened for. An operation
// approved per instance is in the batch only when the window was opened for a
// card, and is approved for that card.
//
// The answer carries what the window shows and what the approval names back:
// each slot's request and fingerprint, the snapshot it was last approved with
// (for a changed slot, so the window can diff the two field by field), the
// caller's keys a slot can take and the shares of theirs in the realm, each
// with the destinations in the batch its grants already cover, and for each
// slot the ones that can fill it (`keyOfferedForSlot`). Nothing of any key's value
// is read.

const log = logger('realm:key-bindings');

// `new`: never approved, or its grant is gone. `changed`: its request changed
// since it was approved. `automations-only`: approved, unchanged, for automations
// only, in a batch asked for with `interactive`. `automation`: approved and
// unchanged, but not yet for the automation an automation's batch is asked
// for (ADR 039), or approved for it at a version it has changed since.
export type BatchSlotStatus =
  | 'new'
  | 'changed'
  | 'automations-only'
  | 'automation';

export interface BatchSlot {
  // The token the slot is written as: `userKey`, `apiKey`, `apiKey:<name>`.
  // In an automation's batch, which spans card definitions, each definition's
  // slots are chosen apart, since two services' `userKey` slots take
  // different keys: `slot` is then `<n>.<token>`, numbering the definitions
  // in the order the batch first meets them, `token` is the slot's own token,
  // which an approval names, and `card` is the definition's display name.
  slot: string;
  token?: string;
  card?: string;
  key: CallApiSlot['key'];
  status: BatchSlotStatus;
  snapshot: BindingSnapshot;
  fingerprint: string;
  // What the slot was last approved with: the request, and the key or share
  // that filled it. Absent for a slot never approved.
  approved?: {
    snapshot: BindingSnapshot;
    keyId: string | null;
    shareId: string | null;
    interactive: boolean;
  };
}

export interface BatchOperation {
  name: string;
  // In an automation's batch, which spans card definitions: the card
  // definition the operation is on, and the key `operations` names the
  // operation by (`<module>#<export>/<operation>`, as the automation declares
  // it). Absent from a card's batch, whose definition is the batch's `card`
  // and whose operations are named by `name`.
  card?: { name: string; module: string; exportName: string };
  key?: string;
  label: string;
  method: string;
  // The URL as declared, without its origin: its path, with `{name}`
  // segments, and its query.
  path: string;
  // The card it is approved for, when it is approved per instance.
  instance: string | null;
  status: BatchSlotStatus;
  slots: BatchSlot[];
  // Whether the realm's policy opens it to people who aren't signed in, who
  // are then served through a share whose key allows anonymous use
  // (`Realm.sharedKeyOperationsOpenToAnonymous`).
  openToAnonymous: boolean;
}

export interface BatchGroup {
  destination: DestinationDisplay;
  operations: BatchOperation[];
}

// A key of the caller's that a `{{userKey}}` slot can take, with the batch's
// destinations its grants already cover.
export interface BatchKey {
  id: string;
  name: string;
  kind: UserKeyKind;
  state: string;
  covers: string[];
}

// A share of the caller's in the realm, for an `{{apiKey}}` slot, with
// whether any binding of it is approved for interactive use yet, and the
// daily budget in force. The first interactive approval of a share names its
// daily budget. Whether people who aren't signed in may use the share, and
// their cap, are the key's, as its owner set them.
export interface BatchShare {
  id: string;
  label: string;
  keyId: string;
  keyName: string;
  keyKind: UserKeyKind;
  covers: string[];
  interactive: boolean;
  dailyBudget: number;
  anonymous: boolean;
  anonymousDailyCap: number | null;
  anonymousMonthlyCap: number | null;
}

export interface ApprovalBatch {
  realm: { url: string; name: string };
  card: { name: string; module: string; exportName: string };
  instance: string | null;
  review: boolean;
  // An automation's batch asked for one automation: the automation card,
  // and the version of the automation its approver is shown
  // (`confirmationOf`), which the confirmation names back.
  automation?: { id: string; version: string };
  // An automation's batch, for one automation or several: each automation
  // the confirmation approves, with its title, its version, its caps and what
  // changed since the caller last approved it, and what changed across them all
  // (`changes`), which the confirmation names back by its digest.
  automations?: BatchAutomation[];
  changes?: BatchChanges;
  groups: BatchGroup[];
  // How many more operations need approving than one confirmation can take:
  // they are asked for again once these are approved.
  remaining: number;
  // How many more operations approved for automations only were left out, in a
  // batch asked with `interactive`. They take only the room the operations
  // that need approving leave, so they never hold one back.
  remainingAutomationsOnly: number;
  keys: BatchKey[];
  shares: BatchShare[];
  // The ids of the keys (for a `userKey` slot) or shares (for an `apiKey`
  // one) that can fill each slot token, in every operation of the batch that
  // sends it (`keyOfferedForSlot`), by use. One choice fills a slot token for the
  // whole batch, so these are the only ones the window offers for it. Asked
  // with `operations`, only those operations count. For
  // `automations`, an operation approved for automations only is left out, as the
  // window leaves it out of what it approves for automations, so a slot it
  // sends to one more destination can take more keys.
  fillers: Record<BatchUse, Record<string, string[]>>;
}

export interface BatchAutomation {
  id: string;
  title: string | null;
  version: string;
  changes: AutomationVersionChanges;
  // Each of the automation's caps, which the approval binds as ceilings,
  // beside the ceiling the approval it replaces recorded.
  limits: AutomationLimit[];
}

// What changed across every automation of a batch, as the approve page
// shows it in one summary: each kind of change once, whichever automations
// it came from, and how many automations changed that way. `digest` is the
// SHA-256 of the automations' ids, versions and changes, which a
// confirmation names back; `code` is the short code a person compares with
// the one the assistant quoted (`codeOf`).
export interface BatchChanges {
  first: number;
  payer: number;
  operations: { added: string[]; removed: string[] };
  webhooks: { added: string[]; removed: string[] };
  raisedCaps: AutomationVersionChanges['raisedCaps'];
  script: number;
  params: string[];
  requests: ChangesSummary['requests'];
  // The summary as the lines every surface shows (`changeLines`).
  lines: string[];
  digest: string;
  code: string;
}

// The most automations one batch approves.
export const MAX_BATCH_AUTOMATIONS = 50;

// Where the requests a batch approves run: from any card a reader opens, or
// only from automations.
export type BatchUse = 'interactive' | 'automations';

export type ApprovalBatchRequest = CardBatchRequest | AutomationBatchRequest;

export interface CardBatchRequest {
  target: SecureWindowTarget;
  review?: boolean;
  // Also answer slots approved for automations only.
  interactive?: boolean;
  // The operations an approval covers, by name, when it covers only some of
  // the batch's: `fillers` then weigh only these, so a key that fits where
  // they send is offered even if another operation sends the same slot token
  // somewhere it can't reach. The batch itself still holds every operation.
  operations?: string[];
}

// An automation's batch (ADR 039): every operation the switched-on
// automations `automations` (their cards, all in one realm) declare whose key
// approval is missing and is the caller's to give, across the card
// definitions the operations are on. A slot is the caller's to give when it
// takes the caller's own key and the caller is the automation's payer, or it
// takes a share and the caller owns the share that fills it, or, with none
// bound, owns an active share in the realm. Slots already approved for an
// automation are left out, and an operation several automations declare is
// shown once.
export interface AutomationBatchRequest {
  automations: string[];
  operations?: string[];
  // Asked for the realm's waiting automations (`GET /_key-bindings/waiting`),
  // not by the approve page: an automation whose card or script can't be
  // read is left out rather than refusing the batch, and the most one
  // confirmation takes are counted among the automations the caller has
  // something to give, so any number may be named.
  waiting?: true;
}

// What a binding is read as here, with the snapshot of its last approval.
interface BindingRow {
  slot: string;
  key_id: string | null;
  share_id: string | null;
  approved_by: string;
  fingerprint: string;
  state: string;
  interactive: boolean;
  // Whether its grant is still there for its key, or its share's key.
  has_grant: boolean;
  share_owner: string | null;
  share_state: string | null;
  // The kind of the key that fills it, its own or its share's.
  key_kind: string | null;
  destination: string;
  method: string;
  path_template: string;
  headers_template: string;
  placement: string;
  placement_name: string;
  transform: string | null;
  body_template: string | null;
}

function snapshotOf(row: BindingRow): BindingSnapshot {
  return {
    destination: row.destination,
    method: row.method,
    pathTemplate: row.path_template,
    headersTemplate: row.headers_template,
    placement: row.placement,
    placementName: row.placement_name,
    transform: row.transform,
    bodyTemplate: row.body_template,
  };
}

// The operation's URL as a person reads it beside its host: everything after
// the origin.
function pathOf(url: string): string {
  let origin = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(url)?.[0] ?? '';
  return url.slice(origin.length) || '/';
}

// A `callApi` operation that sends a credential and whose declaration has no
// problems: the operations a binding can be approved for.
function approvable(
  operation: OperationDefinition,
): operation is OperationDefinition & { callApi: OperationCallApi } {
  return (
    operation.base === 'callApi' &&
    !operation.invalid &&
    operation.callApi !== undefined &&
    operation.callApi.slots.length > 0
  );
}

export async function approvalBatch(
  deps: Deps,
  user: string,
  request: ApprovalBatchRequest,
): Promise<ApprovalBatch> {
  if ('automations' in request) {
    return await automationApprovalBatch(deps, user, request);
  }
  let { target, review = false, interactive = false, operations } = request;
  let { dbAdapter } = deps;
  let resolved = await resolveWindowRequest(deps, user, { target });
  let { realm, realmName } = resolved;
  let { codeRef, instanceURL, definition } = resolved.target!;
  let realmURL = new URL(realm.url);
  let resolvedType = realm.operationCore.resolveCodeRef(codeRef, realmURL);
  if (!resolvedType) {
    throw new UserKeyError(404, 'no such realm, card or operation');
  }
  // Bindings name the type with its module resolved against the realm and
  // its executable extension trimmed, as `bindingType` does.
  let type = {
    module: trimExecutableExtension(String(resolvedType.module)),
    name: resolvedType.name,
  };
  let instance = instanceURL
    ? canonicalInstance(realmURL, instanceURL.href)
    : null;

  let rows = await bindingRows(dbAdapter, realmURL.href, type, user);
  let openToAnonymous = new Set(
    await realm.sharedKeyOperationsOpenToAnonymous(resolvedType),
  );
  let ownShares = await sharesIn(dbAdapter, realmURL.href, user);

  let collected = collectedBatch();
  for (let [name, operation] of Object.entries(definition.operations ?? {})) {
    if (!approvable(operation)) {
      continue;
    }
    let request = operation.callApi;
    if (request.perInstance && !instance) {
      continue;
    }
    let forInstance = request.perInstance ? instance : null;
    let slots: BatchSlot[] = [];
    for (let slot of request.slots) {
      let token = slotToken(slot);
      let snapshot = bindingSnapshot(request, slot);
      let fingerprint = fingerprintOf(snapshot);
      let row = rows.find(
        (r) =>
          r.operation_name === name &&
          (r.instance_url ?? null) === forInstance &&
          r.slot === token &&
          (slot.key === 'userKey'
            ? r.key_id !== null && r.approved_by === user
            : r.share_id !== null),
      );
      let status = slotStatus(row, slot, fingerprint, {
        user,
        ownsShareHere: ownShares.length > 0,
        interactive,
      });
      if (!status || (review && status !== 'changed')) {
        continue;
      }
      let batchSlot: BatchSlot = {
        slot: token,
        key: slot.key,
        status,
        snapshot,
        fingerprint,
        ...(row
          ? {
              approved: {
                snapshot: snapshotOf(row),
                keyId: row.key_id,
                shareId: row.share_id,
                interactive: Boolean(row.interactive),
              },
            }
          : {}),
      };
      slots.push(batchSlot);
      collected.sendOf.set(batchSlot, { slot, callApi: request });
    }
    collected.add(request, {
      name,
      label: operationDisplayLabel(name, operation),
      method: request.method,
      path: pathOf(request.url),
      instance: forInstance,
      status: operationStatus(slots),
      slots,
      openToAnonymous: openToAnonymous.has(name),
    });
  }
  return completeBatch(dbAdapter, user, collected, {
    realm: { url: realm.url, name: realmName },
    card: {
      name: definition.displayName ?? codeRef.name,
      module: codeRef.module,
      exportName: codeRef.name,
    },
    instance,
    review,
    operations,
    ownShares,
  });
}

// An automation's batch (`AutomationBatchRequest`). The window is opened on
// the automation cards, which the caller must be able to read, and each
// automation must be switched on in its card's realm, the same realm for
// all of them: an approval for an automation is given to the automation as
// its row names its payer.
async function automationApprovalBatch(
  deps: Deps,
  user: string,
  { automations: named, operations, waiting }: AutomationBatchRequest,
): Promise<ApprovalBatch> {
  let { dbAdapter, definitionLookup, virtualNetwork } = deps;
  if (
    named.length === 0 ||
    (!waiting && named.length > MAX_BATCH_AUTOMATIONS)
  ) {
    throw new UserKeyError(
      400,
      `a batch names between 1 and ${MAX_BATCH_AUTOMATIONS} automations`,
    );
  }
  // Each automation is found by its row, and the caller must be able to
  // read the realm the row names. An automation that isn't switched on, and
  // one in a realm the caller can't read, answer alike. The card's own
  // definition isn't read: the batch is the operations the automation
  // declares.
  let notFound = () =>
    new UserKeyError(404, 'no switched-on automation by that name');
  let resolvedRealm:
    | Awaited<ReturnType<typeof resolveWindowRequest>>
    | undefined;
  let checked: {
    automationId: RealmResourceIdentifier;
    cardURL: string;
    approvals: AutomationKeyApprovals;
    current: AutomationVersion;
  }[] = [];
  for (let automation of [...new Set(named)]) {
    let cardURL = virtualNetwork
      .toURLHref(automation as RealmResourceIdentifier)
      .replace(/\.json$/, '');
    let automationId = rri(virtualNetwork.unresolveURL(cardURL));
    let row = await getAutomation(dbAdapter, automationId);
    if (!row) {
      throw notFound();
    }
    if (!resolvedRealm) {
      resolvedRealm = await resolveWindowRequest(deps, user, {
        realm: row.realm as unknown as RealmResourceIdentifier,
      }).catch((e) => {
        throw e instanceof UserKeyError && e.status === 404 ? notFound() : e;
      });
    }
    if (virtualNetwork.toURLHref(row.realm) !== resolvedRealm.realm.url) {
      throw new UserKeyError(
        400,
        'the automations of one batch are all switched on in one realm',
      );
    }
    let read = await readRunDeclaration({
      dbAdapter,
      definitionLookup,
      virtualNetwork,
      automationId,
    });
    let approvals = read.ok
      ? await resolvedRealm.realm.checkAutomationKeyApprovals({
          automationId,
          declaration: read.declaration,
          payer: row.payer,
        })
      : undefined;
    let current = read.ok
      ? await resolvedRealm.realm.automationVersionOf({
          declaration: read.declaration,
          payer: row.payer,
        })
      : undefined;
    if (!approvals || !current) {
      if (waiting) {
        continue;
      }
      throw new UserKeyError(
        409,
        "the automation's card or script can't be read, so its key approvals can't be given now",
      );
    }
    checked.push({ automationId, cardURL, approvals, current });
  }
  if (!resolvedRealm || checked.length === 0) {
    throw notFound();
  }
  let { realm, realmName } = resolvedRealm;
  let realmURL = new URL(realm.url);
  let ownShares = await sharesIn(dbAdapter, realmURL.href, user);
  let collected = collectedBatch();
  let rowsOf = new Map<string, Awaited<ReturnType<typeof bindingRows>>>();
  // Each card type's operations the realm's policy opens to people who
  // aren't signed in, as a card's batch reads them.
  let openOf = new Map<string, Set<string>>();
  let typeNumbers = new Map<string, number>();
  // Each operation whose approval is missing for one of the automations,
  // with the slots whose approval is the caller's to give, across every
  // automation that declares it: two automations with different payers can
  // need different slots of one operation. The automations with anything for
  // the caller to give are the ones the confirmation approves.
  let needed = new Map<
    string,
    {
      missing: AutomationKeyApprovals['operations'][number];
      tokens: Set<string>;
    }
  >();
  let approving: (typeof checked)[number][] = [];
  let givenBy = new Map<
    (typeof checked)[number],
    {
      missing: AutomationKeyApprovals['operations'][number];
      tokens: string[];
    }[]
  >();
  for (let automation of checked) {
    let gives: {
      missing: AutomationKeyApprovals['operations'][number];
      tokens: string[];
    }[] = [];
    for (let missing of automation.approvals.operations) {
      if (missing.state !== 'missing') {
        continue;
      }
      let tokens = (missing.missing ?? [])
        .filter(({ slot, shares }) =>
          slot === 'userKey'
            ? user === automation.current.payer
            : (shares ?? []).some((share) => share.owner === user),
        )
        .map(({ slot }) => slot);
      if (tokens.length > 0) {
        gives.push({ missing, tokens });
      }
    }
    if (gives.length > 0) {
      approving.push(automation);
      givenBy.set(automation, gives);
    }
  }
  if (waiting) {
    approving = approving.slice(0, MAX_BATCH_AUTOMATIONS);
  }
  for (let automation of approving) {
    for (let { missing, tokens } of givenBy.get(automation)!) {
      let key = operationKeyOf(missing);
      let entry = needed.get(key) ?? { missing, tokens: new Set<string>() };
      tokens.forEach((token) => entry.tokens.add(token));
      needed.set(key, entry);
    }
  }
  for (let { missing, tokens } of needed.values()) {
    // The card type is read as a card's batch reads one
    // (`resolveWindowRequest`): only from a module realm the caller may
    // read. A type the caller can't read is left out, and says nothing of
    // itself.
    let typed;
    try {
      typed = await resolveWindowRequest(deps, user, {
        target: {
          kind: 'type',
          module: missing.targetType.module as RealmResourceIdentifier,
          name: missing.targetType.name,
          realm: realm.url as RealmResourceIdentifier,
        },
      });
    } catch (e) {
      if (e instanceof UserKeyError && e.status === 404) {
        continue;
      }
      throw e;
    }
    let typeDefinition = typed.target!.definition;
    let resolvedType = realm.operationCore.resolveCodeRef(
      typed.target!.codeRef,
      realmURL,
    );
    let operation = typeDefinition.operations?.[missing.operation];
    if (!resolvedType || !operation || !approvable(operation)) {
      continue;
    }
    let type = {
      module: trimExecutableExtension(String(resolvedType.module)),
      name: resolvedType.name,
    };
    let typeName = typeDefinition.displayName ?? type.name;
    let typeKey = `${type.module}#${type.name}`;
    let typeNumber = typeNumbers.get(typeKey) ?? typeNumbers.size + 1;
    typeNumbers.set(typeKey, typeNumber);
    let rows = rowsOf.get(typeKey);
    if (!rows) {
      rows = await bindingRows(dbAdapter, realmURL.href, type, user);
      rowsOf.set(typeKey, rows);
    }
    let open = openOf.get(typeKey);
    if (!open) {
      open = new Set(
        await realm.sharedKeyOperationsOpenToAnonymous(resolvedType),
      );
      openOf.set(typeKey, open);
    }
    let request = operation.callApi;
    let slots: BatchSlot[] = [];
    for (let slot of request.slots) {
      let token = slotToken(slot);
      if (!tokens.has(token)) {
        continue;
      }
      let snapshot = bindingSnapshot(request, slot);
      let fingerprint = fingerprintOf(snapshot);
      let bound = rows.find(
        (r) =>
          r.operation_name === missing.operation &&
          r.instance_url === null &&
          r.slot === token &&
          (slot.key === 'userKey'
            ? r.key_id !== null && r.approved_by === user
            : r.share_id !== null),
      );
      // A share someone else's key fills is theirs to approve, and a
      // suspended share is resumed or swapped, not approved again.
      if (
        slot.key !== 'userKey' &&
        bound &&
        (bound.share_owner !== user || bound.share_state !== 'active')
      ) {
        continue;
      }
      let needs = slotStatus(bound, slot, fingerprint, {
        user,
        ownsShareHere: ownShares.length > 0,
        interactive: false,
      });
      // A slot whose binding needs nothing more of the caller needs only
      // the automation's approval. One with no binding that the caller has
      // nothing to fill is left out.
      if (!needs && !bound) {
        continue;
      }
      let status: BatchSlotStatus = needs ?? 'automation';
      let batchSlot: BatchSlot = {
        slot: `${typeNumber}.${token}`,
        token,
        card: typeName,
        key: slot.key,
        status,
        snapshot,
        fingerprint,
        ...(bound
          ? {
              approved: {
                snapshot: snapshotOf(bound),
                keyId: bound.key_id,
                shareId: bound.share_id,
                interactive: Boolean(bound.interactive),
              },
            }
          : {}),
      };
      slots.push(batchSlot);
      collected.sendOf.set(batchSlot, { slot, callApi: request });
    }
    collected.add(request, {
      name: missing.operation,
      card: {
        name: typeName,
        module: virtualNetwork.unresolveURL(type.module),
        exportName: type.name,
      },
      key: operationKeyOf(missing),
      label: operationDisplayLabel(missing.operation, operation),
      method: request.method,
      path: pathOf(request.url),
      instance: null,
      status: operationStatus(slots),
      slots,
      // An automation runs as its payer, but an approval for open cards
      // writes the type's binding, which serves everyone who reads the card
      // type, people who aren't signed in included where the realm's policy
      // opens the operation to them.
      openToAnonymous: open.has(missing.operation),
    });
  }
  // Each automation the confirmation approves, with what changed since the
  // caller last approved it. With none for the caller to give, the batch
  // still names the automations asked for, with nothing to approve.
  let shown = approving.length ? approving : checked;
  let readable = new Map<string, boolean>();
  let automations: BatchAutomation[] = [];
  for (let { automationId, approvals, current } of shown) {
    let approved = await approvedVersionOf(dbAdapter, automationId, user);
    let changes = versionChanges(approved, current);
    await keepReadableOperations(deps, user, realm.url, changes, readable);
    automations.push({
      id: virtualNetwork.toURLHref(automationId),
      title: await automationTitleOf(
        dbAdapter,
        virtualNetwork.toURLHref(automationId),
      ),
      version: confirmationOf(approvals.version),
      changes,
      limits: capLimitsOf(approved, current),
    });
  }
  // The calls that wait for reasons the versions don't show. An automation
  // whose version shows nothing that asks for approval (one approved before
  // the approvals matched on scope, or with a call left unticked earlier)
  // lists every call it waits on, or the summary would explain nothing.
  let added = new Set(
    automations.flatMap(({ changes }) => changes.operations.added),
  );
  let unexplained = new Set(
    automations.flatMap(({ changes }, i) =>
      changes.first ||
      changes.payer ||
      changes.operations.added.length > 0 ||
      changes.operations.removed.length > 0 ||
      changes.webhooks.added.length > 0 ||
      changes.webhooks.removed.length > 0 ||
      changes.raisedCaps.length > 0
        ? []
        : (givenBy.get(shown[i]) ?? []).map(({ missing }) =>
            operationKeyOf(missing),
          ),
    ),
  );
  let requests: ChangesSummary['requests'] = { changed: [], waiting: [] };
  for (let group of collected.groups.values()) {
    for (let { key, status } of group.operations) {
      if (!key) {
        continue;
      }
      if (status === 'changed') {
        requests.changed.push(key);
      } else if (
        unexplained.has(key) ||
        (status === 'new' && !added.has(key))
      ) {
        requests.waiting.push(key);
      }
    }
  }
  requests.changed = [...new Set(requests.changed)].sort();
  requests.waiting = [...new Set(requests.waiting)].sort();
  let [first] = shown;
  return completeBatch(dbAdapter, user, collected, {
    realm: { url: realm.url, name: realmName },
    // An automation's batch names each operation's own card definition
    // (`BatchOperation.card`); the batch's `card` names the automation, or
    // the first of several.
    card: {
      name: 'Automation',
      module: first.cardURL,
      exportName: 'Automation',
    },
    instance: null,
    review: false,
    ...(shown.length === 1
      ? {
          automation: {
            id: automations[0].id,
            version: automations[0].version,
          },
        }
      : {}),
    automations,
    changes: await batchChanges(automations, requests),
    operations,
    ownShares,
  });
}

// Leaves in `changes` only the operations on card types `user` can read, as a
// batch's operations are (`resolveWindowRequest`): an operation on a type the
// user can't read says nothing of itself. `readable` caches each type's
// answer across calls.
export async function keepReadableOperations(
  deps: Parameters<typeof resolveWindowRequest>[0],
  user: string,
  realmURL: string,
  changes: AutomationVersionChanges,
  readable = new Map<string, boolean>(),
): Promise<void> {
  let canRead = async (key: string) => {
    // An operation key is `<module>#<name>/<operation>` (`operationKeyOf`).
    let hash = key.lastIndexOf('#');
    let slash = key.indexOf('/', hash);
    let module = key.slice(0, hash);
    let name = key.slice(hash + 1, slash);
    let typeKey = `${module}#${name}`;
    let known = readable.get(typeKey);
    if (known !== undefined) {
      return known;
    }
    let ok = true;
    try {
      await resolveWindowRequest(deps, user, {
        target: {
          kind: 'type',
          module: module as RealmResourceIdentifier,
          name,
          realm: realmURL as RealmResourceIdentifier,
        },
      });
    } catch (e) {
      if (!(e instanceof UserKeyError && e.status === 404)) {
        throw e;
      }
      ok = false;
    }
    readable.set(typeKey, ok);
    return ok;
  };
  let keep = async (keys: string[]) => {
    let kept = [];
    for (let key of keys) {
      if (await canRead(key)) {
        kept.push(key);
      }
    }
    return kept;
  };
  changes.operations = {
    added: await keep(changes.operations.added),
    removed: await keep(changes.operations.removed),
  };
}

// What changed across the automations of a batch, in one summary, and its
// digest and code.
export async function batchChanges(
  automations: Pick<BatchAutomation, 'id' | 'version' | 'changes'>[],
  requests: ChangesSummary['requests'] = { changed: [], waiting: [] },
): Promise<BatchChanges> {
  let union = (pick: (c: AutomationVersionChanges) => string[]) =>
    [...new Set(automations.flatMap(({ changes }) => pick(changes)))].sort();
  let count = (pick: (c: AutomationVersionChanges) => boolean) =>
    automations.filter(({ changes }) => pick(changes)).length;
  // The highest each raised cap goes, from the lowest ceiling it was
  // approved at, so the summary never understates a rise.
  let raised = new Map<
    string,
    AutomationVersionChanges['raisedCaps'][number]
  >();
  for (let { changes } of automations) {
    for (let cap of changes.raisedCaps) {
      let seen = raised.get(cap.cap);
      raised.set(
        cap.cap,
        seen
          ? {
              cap: cap.cap,
              from: Math.min(seen.from ?? Infinity, cap.from ?? Infinity),
              to:
                seen.to === null || cap.to === null
                  ? null
                  : Math.max(seen.to, cap.to),
            }
          : cap,
      );
    }
  }
  let digest = await changesDigest([
    [...automations]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(({ id, version, changes }) => [id, version, changes]),
    requests,
  ]);
  let summary = {
    first: count((c) => c.first),
    payer: count((c) => c.payer),
    operations: {
      added: union((c) => c.operations.added),
      removed: union((c) => c.operations.removed),
    },
    webhooks: {
      added: union((c) => c.webhooks.added),
      removed: union((c) => c.webhooks.removed),
    },
    raisedCaps: [...raised.values()],
    script: count((c) => c.script),
    params: union((c) => c.params),
    requests,
  };
  return {
    ...summary,
    lines: changeLines(summary, automations.length),
    digest,
    code: codeOf(digest),
  };
}

// The operations a batch holds, grouped by where each sends, and how each of
// their slots is sent.
interface CollectedBatch {
  groups: Map<string, BatchGroup>;
  sendOf: Map<BatchSlot, SlotSend>;
  add(request: OperationCallApi, operation: BatchOperation): void;
}

function collectedBatch(): CollectedBatch {
  let groups = new Map<string, BatchGroup>();
  return {
    groups,
    // How each slot of the batch is sent, for deciding which keys fill it
    // once the batch is cut to what one confirmation holds.
    sendOf: new Map(),
    add(request, operation) {
      if (operation.slots.length === 0) {
        return;
      }
      let destination = normalizeGrantDestination(request.destination);
      let group = groups.get(destination);
      if (!group) {
        group = {
          destination: describeDestination(destination),
          operations: [],
        };
        groups.set(destination, group);
      }
      group.operations.push(operation);
    },
  };
}

// An operation needs approving as much as its neediest slot does.
function operationStatus(slots: BatchSlot[]): BatchSlotStatus {
  for (let status of [
    'changed',
    'new',
    'automation',
  ] as const satisfies BatchSlotStatus[]) {
    if (slots.some((s) => s.status === status)) {
      return status;
    }
  }
  return 'automations-only';
}

// Cuts the collected operations to what one confirmation holds, in the order
// the window shows them, and names the caller's keys and shares each slot can
// take.
async function completeBatch(
  dbAdapter: DBAdapter,
  user: string,
  collected: CollectedBatch,
  {
    realm,
    card,
    instance,
    review,
    automation,
    automations,
    changes,
    operations,
    ownShares,
  }: Pick<ApprovalBatch, 'realm' | 'card' | 'instance' | 'review'> & {
    automation?: ApprovalBatch['automation'];
    automations?: ApprovalBatch['automations'];
    changes?: ApprovalBatch['changes'];
    operations: string[] | undefined;
    ownShares: Awaited<ReturnType<typeof sharesIn>>;
  },
): Promise<ApprovalBatch> {
  let sorted: BatchGroup[] = [...collected.groups.values()].sort((a, b) =>
    a.destination.href.localeCompare(b.destination.href),
  );
  for (let group of sorted) {
    group.operations.sort(
      (a, b) => a.label.localeCompare(b.label) || a.name.localeCompare(b.name),
    );
  }
  let { kept, remaining, remainingAutomationsOnly } = withinSlotLimit(
    sorted,
    MAX_BATCH_SLOTS,
  );
  sorted = kept;
  let destinations = sorted.map((g) => g.destination.href);
  let coveredBy = (grants: string[]) =>
    destinations.filter((d) => grants.some((g) => destinationCovers(g, d)));
  // How each slot token is sent, by the operations of the batch `include`
  // keeps.
  let covered = (operation: BatchOperation) =>
    operations === undefined ||
    operations.includes(operation.key ?? operation.name);
  let sendsOf = (include: (operation: BatchOperation) => boolean) => {
    let found = new Map<string, { key: BatchSlot['key']; sends: SlotSend[] }>();
    for (let group of sorted) {
      for (let operation of group.operations.filter(
        (o) => covered(o) && include(o),
      )) {
        for (let slot of operation.slots) {
          let entry = found.get(slot.slot) ?? { key: slot.key, sends: [] };
          entry.sends.push(collected.sendOf.get(slot)!);
          found.set(slot.slot, entry);
        }
      }
    }
    return found;
  };
  let slotSends: Record<BatchUse, ReturnType<typeof sendsOf>> = {
    interactive: sendsOf(() => true),
    // The operations the window approves for automations (`batchFor` in the
    // secure origin's `approval-batch.ts`).
    automations: sendsOf((o) => o.status !== 'automations-only'),
  };
  let needsUserKey = [...slotSends.interactive.values()].some(
    (s) => s.key === 'userKey',
  );
  let needsShare = [...slotSends.interactive.values()].some(
    (s) => s.key !== 'userKey',
  );
  let keys = needsUserKey ? await slotKeys(dbAdapter, user) : [];
  let shares = needsShare ? ownShares : [];
  let fillersOf = (sends: ReturnType<typeof sendsOf>) =>
    Object.fromEntries(
      [...sends].map(([token, { key, sends }]) => [
        token,
        key === 'userKey'
          ? keys
              .filter(({ kind, apiHosts }) =>
                keyOfferedForSlot({ kind, apiHosts }, sends),
              )
              .map(({ id }) => id)
          : shares
              .filter(({ keyKind, apiHosts }) =>
                keyOfferedForSlot({ kind: keyKind, apiHosts }, sends),
              )
              .map(({ id }) => id),
      ]),
    );
  let fillers: Record<BatchUse, Record<string, string[]>> = {
    interactive: fillersOf(slotSends.interactive),
    automations: fillersOf(slotSends.automations),
  };
  return {
    realm,
    card,
    instance,
    review,
    ...(automation ? { automation } : {}),
    ...(automations ? { automations } : {}),
    ...(changes ? { changes } : {}),
    groups: sorted,
    remaining,
    remainingAutomationsOnly,
    keys: keys.map(({ grants, apiHosts: _apiHosts, ...key }) => ({
      ...key,
      covers: coveredBy(grants),
    })),
    shares: shares.map(({ grants, apiHosts: _apiHosts, ...share }) => ({
      ...share,
      covers: coveredBy(grants),
    })),
    fillers,
  };
}

// The operations one confirmation can approve, at most `max` slots in all, in
// the order the window shows them; an operation is never split. Operations
// that need approving (`new`, `changed`) come first; ones approved for
// automations only fill what room is left, so a card with more of those than
// one confirmation holds can't keep the ones that need approving out of every
// batch. Answers how many of each were left out, for the window to say they
// come next.
export function withinSlotLimit(
  groups: BatchGroup[],
  max: number,
): { kept: BatchGroup[]; remaining: number; remainingAutomationsOnly: number } {
  let slots = 0;
  let keep = new Set<BatchOperation>();
  let take = (automationsOnly: boolean) => {
    let left = 0;
    for (let group of groups) {
      for (let operation of group.operations) {
        if ((operation.status === 'automations-only') !== automationsOnly) {
          continue;
        }
        if (left === 0 && slots + operation.slots.length <= max) {
          slots += operation.slots.length;
          keep.add(operation);
        } else {
          left++;
        }
      }
    }
    return left;
  };
  let remaining = take(false);
  let remainingAutomationsOnly = take(true);
  let kept = groups
    .map((group) => ({
      ...group,
      operations: group.operations.filter((o) => keep.has(o)),
    }))
    .filter((group) => group.operations.length > 0);
  return { kept, remaining, remainingAutomationsOnly };
}

// What the key page names each of the owner's bindings by, as the approval
// batch names them: its operation's label and its card definition's display
// name. Each type is looked up once, the way a batch looks it up
// (`resolveWindowRequest`), so a realm or module the owner can't read says
// nothing here, and a name never depends on what the definition cache happens
// to hold: the lookup mounts a realm that isn't mounted yet and fills the
// cache on a miss, as opening the approve page would. A type that can't be
// read, for any reason, is named by its export name, and its operations by
// their names split into words, which tells nothing the binding row doesn't
// already hold. So one realm that fails to mount names only its own
// bindings that way, and the listing still answers.
export interface BindingNames {
  operationLabel: string;
  cardName: string;
}

export async function bindingNames(
  deps: Deps,
  owner: string,
  bindings: KeyBinding[],
): Promise<BindingNames[]> {
  let definitions = new Map<string, Promise<Definition | undefined>>();
  let definitionOf = (binding: KeyBinding) => {
    let { realm, type } = binding;
    let cacheKey = JSON.stringify([realm, type.module, type.name]);
    let definition = definitions.get(cacheKey);
    if (!definition) {
      definition = resolveWindowRequest(deps, owner, {
        target: {
          kind: 'type',
          realm: rri(realm),
          module: rri(type.module),
          name: type.name,
        },
      }).then(
        ({ target }) => target?.definition,
        (error) => {
          if (!(error instanceof UserKeyError)) {
            log.warn(
              `naming bindings of ${type.module}#${type.name} in ${realm}: ${String(error)}`,
            );
          }
          return undefined;
        },
      );
      definitions.set(cacheKey, definition);
    }
    return definition;
  };
  return await Promise.all(
    bindings.map(async (binding) => {
      let definition = await definitionOf(binding);
      let operations = definition?.operations ?? {};
      return {
        operationLabel: operationDisplayLabel(
          binding.operation,
          Object.hasOwn(operations, binding.operation)
            ? operations[binding.operation]
            : undefined,
        ),
        cardName: definition?.displayName ?? binding.type.name,
      };
    }),
  );
}

// Whether a slot needs the caller's approval, and why; undefined when it
// doesn't, or when it isn't the caller's to approve.
function slotStatus(
  row: BindingRow | undefined,
  slot: CallApiSlot,
  fingerprint: string,
  {
    user,
    ownsShareHere,
    interactive,
  }: { user: string; ownsShareHere: boolean; interactive: boolean },
): BatchSlotStatus | undefined {
  // A share slot is approved by the owner of the share's key. Its binding
  // serves every caller, so one someone else approved is theirs to keep up,
  // and with none, only a caller with a share here can approve one.
  if (slot.key !== 'userKey') {
    if (row ? row.share_owner !== user : !ownsShareHere) {
      return undefined;
    }
    // A suspended share is resumed or swapped, not approved again.
    if (row && row.share_state !== 'active') {
      return undefined;
    }
  }
  if (!row || !row.has_grant) {
    return 'new';
  }
  if (
    row.state === 'needs-reapproval' ||
    row.fingerprint !== fingerprint ||
    (row.key_kind !== null && !keyFitsSlot(row.key_kind, slot.keyKind))
  ) {
    return 'changed';
  }
  if (interactive && !row.interactive) {
    return 'automations-only';
  }
  return undefined;
}

async function bindingRows(
  dbAdapter: DBAdapter,
  realmURL: string,
  type: { module: string; name: string },
  user: string,
): Promise<
  (BindingRow & { operation_name: string; instance_url: string | null })[]
> {
  return (await query(dbAdapter, [
    `SELECT b.operation_name, b.instance_url, b.slot, b.key_id, b.share_id, b.approved_by, b.fingerprint, b.state, b.interactive,
            (g.id IS NOT NULL) AS has_grant, s.owner AS share_owner, s.state AS share_state,
            (SELECT k.kind FROM user_keys k WHERE k.id = COALESCE(b.key_id, s.key_id)) AS key_kind,
            a.destination, a.method, a.path_template, a.headers_template, a.placement, a.placement_name, a.transform, a.body_template
       FROM key_bindings b
       JOIN key_binding_approvals a ON a.id = b.approval_id
       LEFT JOIN key_shares s ON s.id = b.share_id
       LEFT JOIN user_key_grants g ON g.id = b.grant_id AND g.key_id = COALESCE(b.key_id, s.key_id)
      WHERE b.realm_url = `,
    param(realmURL),
    ` AND b.definition_url = `,
    param(type.module),
    ` AND b.export_name = `,
    param(type.name),
    ` AND (b.share_id IS NOT NULL OR b.approved_by = `,
    param(user),
    `)`,
  ])) as unknown as (BindingRow & {
    operation_name: string;
    instance_url: string | null;
  })[];
}

// The caller's keys a `{{userKey}}` slot can take, by name, each with its
// grants' destinations and, for an OAuth key, its client's API hosts. An
// OAuth client that only signs people in is never granted a destination, so
// it is left out.
async function slotKeys(
  dbAdapter: DBAdapter,
  user: string,
): Promise<
  (Omit<BatchKey, 'covers'> & {
    grants: string[];
    apiHosts: string[] | null;
  })[]
> {
  let rows = await query(dbAdapter, [
    `SELECT k.id, k.name, k.kind, k.state, ${apiHostsOfKeySql('k.id')} AS api_hosts,
            COALESCE(ARRAY_AGG(g.destination) FILTER (WHERE g.id IS NOT NULL), '{}') AS grants
       FROM user_keys k
       LEFT JOIN user_key_grants g ON g.key_id = k.id
      WHERE k.owner = `,
    param(user),
    ` AND ${sendableKeySql('k.id')}
      GROUP BY k.id, k.name, k.kind, k.state
      ORDER BY k.name`,
  ]);
  return rows.map((row) => ({
    id: row.id as string,
    name: row.name as string,
    kind: row.kind as UserKeyKind,
    state: row.state as string,
    grants: arrayColumn(row.grants),
    apiHosts: apiHostList(row.api_hosts),
  }));
}

// The caller's active shares in the realm, by label, each with its key's
// grants' destinations and, for an OAuth key, its client's API hosts. A
// share of an OAuth client that only signs people in is how teammates
// connect their own accounts, never a credential a request sends, so it is
// left out.
async function sharesIn(
  dbAdapter: DBAdapter,
  realmURL: string,
  user: string,
): Promise<
  (Omit<BatchShare, 'covers'> & {
    grants: string[];
    apiHosts: string[] | null;
  })[]
> {
  let rows = await query(dbAdapter, [
    `SELECT s.id, s.label, s.key_id, k.name AS key_name, k.kind AS key_kind, ${apiHostsOfKeySql('s.key_id')} AS api_hosts, s.daily_budget, k.anonymous, k.anonymous_daily_cap, k.anonymous_monthly_cap,
            EXISTS (SELECT 1 FROM key_bindings b WHERE b.share_id = s.id AND b.interactive) AS interactive,
            COALESCE(ARRAY_AGG(g.destination) FILTER (WHERE g.id IS NOT NULL), '{}') AS grants
       FROM key_shares s
       JOIN user_keys k ON k.id = s.key_id
       LEFT JOIN user_key_grants g ON g.key_id = s.key_id
      WHERE s.realm_url = `,
    param(realmURL),
    ` AND s.owner = `,
    param(user),
    ` AND s.state = 'active'
        AND ${sendableKeySql('s.key_id')}
      GROUP BY s.id, s.label, s.key_id, k.name, k.kind, s.daily_budget, k.anonymous, k.anonymous_daily_cap, k.anonymous_monthly_cap
      ORDER BY s.label`,
  ]);
  return rows.map((row) => ({
    id: row.id as string,
    label: row.label as string,
    keyId: row.key_id as string,
    keyName: row.key_name as string,
    keyKind: row.key_kind as UserKeyKind,
    grants: arrayColumn(row.grants),
    apiHosts: apiHostList(row.api_hosts),
    interactive: Boolean(row.interactive),
    dailyBudget: limitsOf(row).dailyBudget,
    anonymous: Boolean(row.anonymous),
    anonymousDailyCap:
      row.anonymous_daily_cap == null ? null : Number(row.anonymous_daily_cap),
    anonymousMonthlyCap:
      row.anonymous_monthly_cap == null
        ? null
        : Number(row.anonymous_monthly_cap),
  }));
}
