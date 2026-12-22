// An automation's key approvals (ADR 039): what a key's owner approved when
// they let one automation use one of their bindings, and how a later version
// of the automation is compared with it.
//
// An automation's *version* is what the key's owner can judge. Its *scope*
// is who pays, the operations it declares and the webhooks that can start
// it; its caps bound how much each run, day and month may spend. An approval
// *matches* the automation when the scope is the same and no cap is higher
// than the approved one: a lower cap spends less, so it asks nothing again.
// The script and the params are part of the version, but not of the scope:
// an edit to them stays within the calls, keys and caps the owner approved,
// so it asks nothing again (ADR 039 §1.6). The schedule (each trigger's
// label, timing and run count) is part of the version only as information an
// approval shows, and no change to it asks again. A version that changes back
// to an approved one matches again.
//
// The records live beside the bindings, in `automation_key_approvals`, which
// the realm server writes and reads (`lib/automation-key-approvals.ts`). This
// module holds what both the realm server and the worker compute.

import { Sha256 } from '@aws-crypto/sha256-js';

import {
  AUTOMATION_CAP_NAMES,
  type AutomationCaps,
  type AutomationDeclaration,
  type AutomationTriggerDeclaration,
} from './automation-declaration.ts';
import { param, type Querier } from './expression.ts';

export interface AutomationVersion {
  // The Matrix user id of the automation's payer, whom its runs act as.
  payer: string;
  // Each declared operation as `<module>#<name>/<operation>`, sorted.
  operations: string[];
  // The SHA-256 of the script file's content, in hex.
  scriptHash: string;
  // Each trigger's label, timing (`triggerTiming`), run count (null when
  // unbounded) and webhook (null for a scheduled trigger), sorted by label.
  // Only the webhooks are part of the capability: the rest is the schedule.
  triggers: {
    label: string;
    timing: string;
    count: number | null;
    webhookPath: string | null;
  }[];
  params: Record<string, string>;
  caps: AutomationCaps;
}

// The most an approval lets the automation's caps be: each cap as the
// approval recorded it. A cap that is null, or that the approval doesn't
// name, sets no ceiling.
export type AutomationCapCeilings = {
  [name in keyof AutomationCaps]?: number | null;
};

// A version as an approval or a run records it, and as one is compared with
// it: `capability` is the SHA-256 of the capability (`capabilityKeyOf`) and
// the caps as ceilings. It is null for a row recorded with no capability,
// which matches no version.
export interface AutomationVersionKey {
  capability: { key: string; caps: AutomationCapCeilings } | null;
}

// A version computed from an automation's card and script, which always
// carries its capability. `capability.key` is the scope key (`scopeKeyOf`),
// which approvals match on. `legacyCapabilityKey` (`capabilityKeyOf`) is
// written beside it into the older `capability_key` columns, which a realm
// server still running the previous release matches on.
export type CurrentAutomationVersionKey = {
  capability: { key: string; caps: AutomationCaps };
  legacyCapabilityKey: string;
};

// What a confirmation names as the version its approve page was opened on:
// the capability and every cap together, so a confirmation is refused when
// either has changed since the page read it, and never records caps other
// than the ones that page was given. A schedule change since doesn't refuse
// it.
export function confirmationOf(version: CurrentAutomationVersionKey): string {
  let { key, caps } = version.capability;
  return [
    key,
    ...AUTOMATION_CAP_NAMES.map((name) => caps[name] ?? 'none'),
  ].join('.');
}

// Who can give an approval an automation is missing:
//
// - `payer`: the automation's payer, for a `{{userKey}}` slot (their own
//   key), or an `{{apiKey}}` slot filled from a share whose key they own.
// - `another-key-owner`: the owner of the key a share in the realm holds,
//   who is not the payer.
// - `nobody-yet`: an `{{apiKey}}` slot with no share in the realm. A direct
//   writer of the realm shares a key first.
export type KeyApprover = 'payer' | 'another-key-owner' | 'nobody-yet';

// One declared operation's approval state, as switch-on answers it:
//
// - `approved`: every credential slot it sends a key in has a binding and an
//   approval that matches the automation's version. An operation with no
//   credential slot is approved.
// - `missing`: at least one slot lacks either; `missing` names each one and
//   who can approve it.
// - `unavailable`: the operation can't be read in the realm (it isn't a
//   `callApi` operation there, or doesn't lower), so no key approval applies.
//   Its run's admission refuses it with `refusal.code`.
export interface OperationKeyApproval {
  operation: string;
  targetType: { module: string; name: string };
  state: 'approved' | 'missing' | 'unavailable';
  missing?: MissingKeyApproval[];
  // Every credential slot the operation sends a key in, approved or not,
  // in the order the operation declares them. Absent for an `unavailable`
  // operation.
  slots?: SlotKeyApproval[];
  refusal?: { code: string; detail: string };
}

// One credential slot an operation lacks an approval for, and who can give
// it. For an `{{apiKey}}` slot, `shares` names the realm's shares that can
// fill it: the one its binding sends, or, with no binding, each active share
// the approver named by `canApprove` owns. A share's `owner` is the Matrix id
// of the key's owner, whom a route shows only as ADR 011 lets its caller see
// them (null otherwise). A `suspended` share is resumed or swapped by its
// owner before anyone can approve the slot.
export interface MissingKeyApproval {
  slot: string;
  canApprove: KeyApprover;
  shares?: {
    id: string;
    label: string;
    owner: string | null;
    suspended?: true;
  }[];
}

// Where one credential slot of an operation stands for the automation:
//
// - `approved`: the binding a call fills the slot from is in use, and its
//   key's owner approved the automation, at its version, to use it.
// - `waiting`: the key's owner hasn't approved this version of the
//   automation, or hasn't approved the operation at all.
// - `no-share`: an `{{apiKey}}` slot with no share in the realm to fill it.
// - `needs-reapproval`: the operation's request changed since the key's
//   owner approved the operation.
// - `share-suspended`: the share the binding sends is suspended.
// - `key-rejected`: the service refused the key or connection the binding
//   sends; the automation's approval may still stand.
export type SlotKeyApprovalState =
  | 'approved'
  | 'waiting'
  | 'no-share'
  | 'needs-reapproval'
  | 'share-suspended'
  | 'key-rejected';

export interface SlotKeyApproval {
  slot: string;
  // `userKey` for a slot filled from the payer's own key, `apiKey` for one
  // filled from a share in the realm.
  kind: 'userKey' | 'apiKey';
  state: SlotKeyApprovalState;
  // The Matrix id of the person who acts for the slot: the owner of the key
  // its binding sends (the binding's approver, or the share's key owner),
  // the payer for an unbound `{{userKey}}` slot, the one owner of every
  // share in the realm for an unbound `{{apiKey}}` slot, and null when no
  // one person can.
  keyOwner: string | null;
  // The share the binding sends, for an `{{apiKey}}` slot, and, for a
  // suspended one, why: `suspended-by-writer` (a realm administrator,
  // `suspendedBy`, suspended the share), `owner-lost-write` (the key's owner
  // is no longer a realm administrator) or `key-deleted`.
  share?: {
    id: string;
    label: string;
    state: string;
    suspensionReason?: string;
    suspendedBy?: string;
    // The service refused the key the share holds, everywhere or where one
    // of the share's own bindings sends it, so a realm administrator can
    // replace the share's key with one of their own. A shared OAuth client
    // that can't mint is its owner's to fix, and isn't refused here.
    keyRefused?: boolean;
  };
  // For an unbound `{{apiKey}}` slot, the owner of each share in the realm
  // whose key a call can send: each of them can approve the slot.
  shareOwners?: string[];
  // The personal key the binding sends, for a `{{userKey}}` slot.
  key?: { id: string; name: string };
  // ISO time the key's owner approved the automation's current version to
  // use the binding, for an `approved` slot (and a `key-rejected` one whose
  // approval stands).
  approvedAt?: string;
}

// A person other than the payer whom an automation's missing approval waits
// on, for one operation: the key approval notice the realm server keeps for
// them (`automation_key_approval_notices`).
//
// - `approve`: the recipient's key serves the operation's slot, through a
//   share in the realm or a binding they approved, and their approval of the
//   automation is missing or no longer matches.
// - `share-a-key`: no share in the realm has a key for the operation's
//   `{{apiKey}}` slot, so the recipient, a direct writer of the realm, is
//   asked to share one.
export interface AwaitedKeyApproval {
  recipient: string;
  ask: 'approve' | 'share-a-key';
  operation: string;
  targetType: { module: string; name: string };
  // The origin and path the operation sends to.
  destination: string;
}

// An automation's approvals, checked against its version.
export interface AutomationKeyApprovals {
  // Every operation is `approved` or `unavailable`.
  approved: boolean;
  version: CurrentAutomationVersionKey;
  operations: OperationKeyApproval[];
  // Whom each missing approval waits on, besides the payer, for the key
  // approval notices. Kept on the realm server: a route that answers the
  // approvals leaves it out.
  awaiting?: AwaitedKeyApproval[];
}

// Checks an automation's approvals against its version: `declaration` and
// `script`, the card and script as read now, with `payer` as its payer.
export type CheckAutomationKeyApprovals = (args: {
  automationId: string;
  declaration: AutomationDeclaration;
  payer: string;
  script: string;
}) => Promise<AutomationKeyApprovals>;

// The refusal codes that mean a run of the automation's triggers lacks a key
// approval it needs: the automation is waiting for one, an approval it had
// ended or stopped matching, or a binding a slot needs is missing, changed or
// suspended. None is the script's fault, so none counts toward the failures
// that pause an automation; a run refused with one moves its automation to
// waiting for key approval instead.
export const KEY_APPROVAL_REFUSAL_REASONS = [
  'waiting-for-key-approval',
  'key-approval-ended',
  'binding-not-approved',
  'binding-needs-reapproval',
  'share-suspended',
] as const;

// The fields that decide when a trigger fires, as one string to compare:
// its kind, and its expression, time zone, `at` and `until`. `count` isn't
// timing; it is compared with the trigger's run count as it stands.
export function triggerTiming(trigger: AutomationTriggerDeclaration): string {
  switch (trigger.kind) {
    case 'cron':
      return JSON.stringify([
        'cron',
        trigger.expression,
        trigger.timeZone,
        trigger.until ?? null,
      ]);
    case 'once':
      return JSON.stringify(['once', trigger.at]);
    case 'webhook':
      return JSON.stringify(['webhook']);
  }
}

export function operationKeyOf(operation: {
  targetType: { module: string; name: string };
  operation: string;
}): string {
  return `${operation.targetType.module}#${operation.targetType.name}/${operation.operation}`;
}

export async function automationVersion(
  declaration: Pick<
    AutomationDeclaration,
    'operations' | 'triggers' | 'params' | 'caps'
  >,
  { payer, script }: { payer: string; script: string },
): Promise<AutomationVersion> {
  return {
    payer,
    operations: [...new Set(declaration.operations.map(operationKeyOf))].sort(),
    scriptHash: await sha256Hex(script),
    triggers: declaration.triggers
      .map((trigger) => ({
        label: trigger.label,
        timing: triggerTiming(trigger),
        count:
          'count' in trigger && typeof trigger.count === 'number'
            ? trigger.count
            : null,
        webhookPath: trigger.kind === 'webhook' ? trigger.webhookPath : null,
      }))
      .sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0)),
    params: sortedParams(declaration.params),
    caps: Object.fromEntries(
      AUTOMATION_CAP_NAMES.map((name) => [name, declaration.caps[name]]),
    ) as unknown as AutomationCaps,
  };
}

// The SHA-256 of the version's capability: its payer, operations, script,
// params, and the webhook path of each webhook trigger, sorted. Every stored
// approval is matched on this key, and the migration that adds
// `capability_key` computes the same key from each approval's recorded
// `version`; `automation-key-approval-test.ts` in the realm server pins both
// to one value.
export async function capabilityKeyOf(
  version: Pick<
    AutomationVersion,
    'payer' | 'operations' | 'scriptHash' | 'triggers' | 'params'
  >,
): Promise<string> {
  let webhookPaths = [
    ...new Set(
      version.triggers
        .map(({ webhookPath }) => webhookPath)
        .filter((path): path is string => typeof path === 'string'),
    ),
  ].sort();
  return await sha256Hex(
    JSON.stringify([
      version.payer,
      version.operations,
      version.scriptHash,
      webhookPaths,
      sortedParams(version.params),
    ]),
  );
}

// The SHA-256 of the version's scope: who pays, which operations it
// declares, and which webhooks can start it, sorted. An approval matches on
// the scope and the caps. The script and the params are left out: a change
// to them stays within the requests, keys and caps the key's owner approved,
// so it runs on without asking again.
// The migration that adds `scope_key` computes the same key from each
// approval's recorded `version`.
export async function scopeKeyOf(
  version: Pick<AutomationVersion, 'payer' | 'operations' | 'triggers'>,
): Promise<string> {
  return await sha256Hex(
    JSON.stringify([
      version.payer,
      version.operations,
      webhookPathsOf(version.triggers),
    ]),
  );
}

function webhookPathsOf(triggers: AutomationVersion['triggers']): string[] {
  return [
    ...new Set(
      triggers
        .map(({ webhookPath }) => webhookPath)
        .filter((path): path is string => typeof path === 'string'),
    ),
  ].sort();
}

export async function versionKeyOf(
  version: AutomationVersion,
): Promise<CurrentAutomationVersionKey> {
  return {
    capability: {
      key: await scopeKeyOf(version),
      caps: version.caps,
    },
    legacyCapabilityKey: await capabilityKeyOf(version),
  };
}

// Whether a cap is above the ceiling an approval's `caps` column records for
// it. A ceiling the column doesn't name, or names as no limit, bounds nothing; a cap
// that is no limit, or missing, is above any ceiling.
export function capAboveCeiling(
  cap: number | null | undefined,
  ceiling: number | null | undefined,
): boolean {
  if (ceiling === null || ceiling === undefined) {
    return false;
  }
  return !(typeof cap === 'number' && cap <= ceiling);
}

// Whether every cap in `current` is at or below its ceiling in `approved`.
export function capsWithin(
  current: AutomationCapCeilings,
  approved: AutomationCapCeilings,
): boolean {
  return AUTOMATION_CAP_NAMES.every(
    (name) => !capAboveCeiling(current[name], approved[name]),
  );
}

// Whether an approval of `approved` matches the automation at `current`:
// the same capability with no cap above its ceiling. A side with no
// capability matches nothing.
export function approvalMatches(
  approved: AutomationVersionKey,
  current: AutomationVersionKey,
): boolean {
  return (
    approved.capability !== null &&
    current.capability !== null &&
    approved.capability.key === current.capability.key &&
    capsWithin(current.capability.caps, approved.capability.caps)
  );
}

// An approval's or a run's recorded version, read from its capability key
// and caps columns (null when recorded without them).
export function recordedVersionKey({
  capabilityKey,
  caps,
}: {
  capabilityKey: unknown;
  caps: unknown;
}): AutomationVersionKey {
  let ceilings = typeof caps === 'string' ? JSON.parse(caps) : caps;
  return {
    capability:
      typeof capabilityKey === 'string' &&
      ceilings !== null &&
      typeof ceilings === 'object'
        ? { key: capabilityKey, caps: ceilings as AutomationCapCeilings }
        : null,
  };
}

// The versions recorded by the automation's approvals of the bindings its
// declaration could use now: a binding in the automation's realm for one of
// the operations it declares, either a share's or one of `payer`'s own keys.
// An approval of any other binding (one a former payer approved with their
// own key, or one for an operation the card no longer declares) serves none
// of its runs, so it says nothing about whether the automation is approved.
// `modules` are the declared operations' modules as bindings spell them: the
// served URL with no executable extension.
export async function readApprovedVersions(
  querier: Querier,
  {
    automationId,
    realmURL,
    payer,
    operations,
  }: {
    automationId: string;
    realmURL: string;
    payer: string;
    operations: { module: string; name: string; operation: string }[];
  },
): Promise<AutomationVersionKey[]> {
  if (operations.length === 0) {
    return [];
  }
  let rows = await querier([
    'SELECT a.scope_key, a.caps FROM automation_key_approvals a JOIN key_bindings b ON b.id = a.binding_id WHERE a.automation_id =',
    param(automationId),
    'AND b.realm_url =',
    param(realmURL),
    'AND (b.key_id IS NULL OR b.approved_by =',
    param(payer),
    ') AND (',
    ...operations.flatMap(({ module, name, operation }, i) => [
      ...(i ? ['OR'] : []),
      '(b.definition_url =',
      param(module),
      'AND b.export_name =',
      param(name),
      'AND b.operation_name =',
      param(operation),
      ')',
    ]),
    ')',
  ]);
  return rows.map((row) =>
    recordedVersionKey({
      capabilityKey: row.scope_key,
      caps: row.caps,
    }),
  );
}

// Whether every approval the automation's declaration could use
// (`readApprovedVersions`) still matches it, where `declaration` and `script`
// are its card and script as read now and `payer` its payer. False when one
// doesn't. Undefined when there is no such approval to compare, which says
// nothing about whether the automation needs one, or when the script can't be
// read, which a run's admission refuses on its own (`missing-script`).
// `readScript` is asked only when there is an approval.
export async function approvalsStillMatch(
  querier: Querier,
  {
    automationId,
    realmURL,
    declaration,
    payer,
    moduleOf,
    readScript,
  }: {
    automationId: string;
    realmURL: string;
    declaration: Pick<
      AutomationDeclaration,
      'operations' | 'triggers' | 'params' | 'caps'
    >;
    payer: string;
    // A declared operation's module as bindings spell it.
    moduleOf: (module: string) => string;
    readScript: () => Promise<string | undefined>;
  },
): Promise<boolean | undefined> {
  let approved = await readApprovedVersions(querier, {
    automationId,
    realmURL,
    payer,
    operations: declaration.operations.map(({ targetType, operation }) => ({
      module: moduleOf(String(targetType.module)),
      name: targetType.name,
      operation,
    })),
  });
  if (approved.length === 0) {
    return undefined;
  }
  let script = await readScript();
  if (script === undefined) {
    return undefined;
  }
  let current = await versionKeyOf(
    await automationVersion(declaration, { payer, script }),
  );
  return approved.every((version) => approvalMatches(version, current));
}

function sortedParams(params: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(params).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

async function sha256Hex(text: string): Promise<string> {
  let hash = new Sha256();
  hash.update(new TextEncoder().encode(text));
  return Array.from(await hash.digest())
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}
