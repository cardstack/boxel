import { createHash } from 'node:crypto';
import {
  CardError,
  isDirectWriter,
  logger,
  param,
  query,
  realmPolicyCardNamed,
  rri,
  separatedByCommas,
  type DBAdapter,
  type Expression,
  type LocalPath,
  type PolicyShareAudit,
  type PolicyShareAuditEntry,
  type PolicyWriteAudit,
  type SharedKeyBinding,
  type SharedKeyBindingAsked,
  type SharedKeyOpenings,
  type SharedKeyOpeningsState,
  type PolicyWriteAuditor,
  type PolicyWriteAuditRequest,
  type Realm,
  type ServedRealm,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import { matrixServerNameFromEnv } from '../utils/matrix-server-name.ts';
import type { ResolvedCodeRef } from '@cardstack/runtime-common/code-ref';
import { KEY_NOTICES_UPDATED_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';
import type { SendEvent } from '@cardstack/runtime-common/send-event';
import { servesVisitorsSQL, UserKeyError } from './user-keys.ts';

// The realm server's side of the policy audit (`policy-share-audit.ts` in
// runtime-common): which realms a write's policy change governs, which shares
// in them it opens to people who aren't signed in, and the notices their
// owners get once a confirmed change lands.
//
// A write changes the policy a realm is governed by when it writes the
// realm's own `realm.json` naming another policy card (or none), or writes a
// policy card the realm names. A written card is a policy card when what is
// written adopts from RealmPolicy, so a card a realm names before it exists,
// or one deleted and written again, is audited like any other.
//
// Only a realm with a share bound to an operation can be affected, and only
// through an active, interactive binding on an active share: that is the only
// kind that ever serves a visitor (`checkSlot` in `key-bindings.ts`). So those
// realms are the only ones asked about. Each one's pointer is read without
// mounting it (`realmPolicyPointer`), and only a realm whose pointer names a
// changed card is mounted, to compile the policy it would be governed by from
// the bytes being written and compare it with the policy in force. A realm
// that names a changed card and can't be mounted refuses the write: it can't
// be audited, and letting the write through would open its shares unseen.
//
// A share is listed when one of its bindings is for an operation the new
// policy opens to visitors with a shared key and the policy in force doesn't.
// A share whose key can never serve visitors (a sign-in app's, or a
// connection's) isn't listed: no policy puts it in front of them.
//
// The saver is shown the list as they may see it. A realm's shares are its
// direct writers' to see (`key-shares.ts`), so for a realm the saver isn't a
// direct writer of, each entry keeps its realm, policy, operations and whether
// its key allows anonymous use, and leaves out the share, label and owner. The
// confirmation is computed from the list in full either way.
//
// A refused write leaves the realm as it was, so the audit reads the stored
// state of every realm but the bytes this write would put down.

const log = logger('realm:policy-share-audit');

// A realm's policy pointer, read without mounting it: the card it names,
// undefined for none, or null where it can't be read that way.
export type PolicyPointerReader = (
  realmURL: string,
) => Promise<string | undefined | null>;

export function createPolicyWriteAuditor({
  dbAdapter,
  realmFor,
  virtualNetwork,
  policyPointerOf = async () => null,
  sendEvent,
}: {
  dbAdapter: DBAdapter;
  realmFor: (url: URL) => Promise<ServedRealm | undefined>;
  virtualNetwork: VirtualNetwork;
  // Without it, each candidate realm is mounted to read its pointer.
  policyPointerOf?: PolicyPointerReader;
  // Tells each owner a notice was recorded for that one is waiting, so a
  // session they have open shows it (`KEY_NOTICES_UPDATED_EVENT_TYPE`).
  sendEvent?: SendEvent;
}): PolicyWriteAuditor {
  return {
    audit: (request) =>
      auditPolicyWrite(request, {
        dbAdapter,
        realmFor,
        virtualNetwork,
        policyPointerOf,
      }),
    notify: (audit, savedBy) =>
      notifyShareOwners(dbAdapter, sendEvent, audit, savedBy),
    sharedKeyOpenings: (realmURL) => sharedKeyOpeningsOf(dbAdapter, realmURL),
    acceptSharedKeyOpenings: async (realmURL, accepted) => {
      await acceptSharedKeyOpenings(dbAdapter, realmURL, accepted);
      // What a write accepted as it landed is screened for at once, since a
      // save that leaves the policy as it was moves no index the realm's
      // screen waits on.
      if (accepted.pending) {
        let served = await realmFor(new URL(realmURL));
        if (served?.url === realmURL) {
          (await served.mount())?.sharedKeyOpeningsAccepted();
        }
      }
    },
    forgetSharedKeyOpenings: (realmURL, inForce) =>
      forgetSharedKeyOpenings(dbAdapter, realmURL, inForce),
  };
}

// Records, once, the shared-key openings in force in each realm the deploy
// that began holding them listed (`policy_shared_key_opening_seeds`), so a
// call visitors could already make keeps working. Each row is claimed by
// deleting it, so of several realm servers starting together one records it.
// A realm whose policy can't be read yet is put back and tried again, up to
// `attempts` passes `retryDelayMs` apart; one still unread after them waits
// for the next start.
export async function seedSharedKeyOpenings({
  dbAdapter,
  realmFor,
  attempts = 5,
  retryDelayMs = 60_000,
}: {
  dbAdapter: DBAdapter;
  realmFor: (url: URL) => Promise<ServedRealm | undefined>;
  attempts?: number;
  retryDelayMs?: number;
}): Promise<void> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let kept = 0;
    let rows = (await query(dbAdapter, [
      `SELECT realm_url FROM policy_shared_key_opening_seeds`,
    ])) as { realm_url: string }[];
    for (let { realm_url: realmURL } of rows) {
      let claimed = await query(dbAdapter, [
        `DELETE FROM policy_shared_key_opening_seeds WHERE realm_url = `,
        param(realmURL),
        ` RETURNING realm_url`,
      ] as Expression);
      if (claimed.length === 0) {
        continue;
      }
      let recorded = false;
      try {
        let served = await realmFor(new URL(realmURL));
        let realm = served?.url === realmURL ? await served.mount() : undefined;
        recorded = realm ? await realm.acceptHeldSharedKeyOpenings() : true;
      } catch (err: unknown) {
        log.warn(
          `could not record the shared-key openings in force in ${realmURL}: ${String(err)}`,
        );
      }
      if (!recorded) {
        kept++;
        await query(dbAdapter, [
          `INSERT INTO policy_shared_key_opening_seeds (realm_url) VALUES (`,
          param(realmURL),
          `) ON CONFLICT DO NOTHING`,
        ] as Expression);
      }
    }
    if (kept === 0 || attempt === attempts) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
}

// Records the notices a confirmed change owes the owners of the shares its
// audit listed, and tells each owner one was recorded.
async function notifyShareOwners(
  dbAdapter: DBAdapter,
  sendEvent: SendEvent | undefined,
  audit: PolicyShareAudit,
  savedBy: string | null,
): Promise<void> {
  // Filled as each notice is recorded, so an owner whose notice was
  // recorded before a later one failed is still told.
  let owners = new Set<string>();
  try {
    await recordPolicyNotices(dbAdapter, audit, savedBy, owners);
  } catch (err: unknown) {
    log.warn(
      `could not record the notices of a policy change that opens shares to people who aren't signed in: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!sendEvent) {
    return;
  }
  for (let owner of owners) {
    try {
      await sendEvent(owner, KEY_NOTICES_UPDATED_EVENT_TYPE);
    } catch (err: unknown) {
      // The notice is recorded either way; the owner sees it the next
      // time their session asks.
      log.warn(
        `could not tell ${owner} a key notice is waiting: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

interface AuditTarget {
  realm: Realm;
  // The policy the realm would be governed by, or null for none.
  next: { card: string; attributes?: Record<string, any> } | null;
}

async function auditPolicyWrite(
  request: PolicyWriteAuditRequest,
  {
    dbAdapter,
    realmFor,
    virtualNetwork,
    policyPointerOf,
  }: {
    dbAdapter: DBAdapter;
    realmFor: (url: URL) => Promise<ServedRealm | undefined>;
    virtualNetwork: VirtualNetwork;
    policyPointerOf: PolicyPointerReader;
  },
): Promise<PolicyWriteAudit | undefined> {
  let written = new Map<string, LocalPath>();
  for (let path of request.paths) {
    if (path.endsWith('.json')) {
      written.set(cardIdOf(request.realmURL, path), path);
    }
  }
  let configWritten = request.paths.includes('realm.json');
  let changedPolicies = new Set<string>();
  for (let [card, path] of written) {
    if (path !== 'realm.json' && (await request.writesPolicyCard(path))) {
      changedPolicies.add(card);
    }
  }
  if (changedPolicies.size === 0 && !configWritten) {
    return undefined;
  }
  let candidates = (
    (await query(dbAdapter, [
      `SELECT DISTINCT s.realm_url FROM key_shares s
         JOIN key_bindings b ON b.share_id = s.id
        WHERE s.key_id IS NOT NULL AND s.state = 'active'
          AND b.interactive AND b.state = 'active'`,
      ...(changedPolicies.size === 0
        ? [` AND s.realm_url = `, param(request.realmURL)]
        : []),
      ` ORDER BY s.realm_url`,
    ])) as { realm_url: string }[]
  ).map((row) => row.realm_url);
  if (candidates.length === 0) {
    return undefined;
  }

  // The attributes a written policy card will hold.
  let attributesOf = async (path: LocalPath) => {
    try {
      let attributes = JSON.parse(await request.contentOf(path))?.data
        ?.attributes;
      return attributes &&
        typeof attributes === 'object' &&
        !Array.isArray(attributes)
        ? (attributes as Record<string, any>)
        : {};
    } catch {
      return {};
    }
  };
  let nextPolicy = async (card: string | undefined) => {
    if (!card) {
      return null;
    }
    let path = written.get(stripJSON(card));
    return path ? { card, attributes: await attributesOf(path) } : { card };
  };
  let mount = async (realmURL: string): Promise<Realm> => {
    let realm: Realm | undefined;
    try {
      let served = await realmFor(new URL(realmURL));
      realm = served?.url === realmURL ? await served.mount() : undefined;
    } catch (err: unknown) {
      log.warn(
        `could not mount ${realmURL} to audit a policy change against its shares: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!realm) {
      throw new CardError(
        `This change can't be saved now: it changes the policy of ${realmURL}, which keys are shared into, and that workspace can't be checked for what the change opens to people who aren't signed in. Try again shortly.`,
        { status: 503, title: 'Policy change not checked' },
      );
    }
    return realm;
  };

  let targets: AuditTarget[] = [];
  for (let realmURL of candidates) {
    if (realmURL === request.realmURL && configWritten) {
      let realm = await mount(realmURL);
      let current = (await realm.getRealmPolicy())?.card;
      let config: unknown;
      try {
        config = JSON.parse(await request.contentOf('realm.json'));
      } catch {
        config = undefined;
      }
      let next = realmPolicyCardNamed(
        (config as { data?: { attributes?: { policy?: unknown } } } | undefined)
          ?.data?.attributes?.policy,
        virtualNetwork,
      );
      if (next !== current || (next && changedPolicies.has(stripJSON(next)))) {
        targets.push({ realm, next: await nextPolicy(next) });
      }
      continue;
    }
    if (changedPolicies.size === 0) {
      continue;
    }
    let pointer = await policyPointerOf(realmURL);
    if (pointer === null) {
      pointer = (await (await mount(realmURL)).getRealmPolicy())?.card;
    }
    if (pointer && changedPolicies.has(stripJSON(pointer))) {
      targets.push({
        realm: await mount(realmURL),
        next: await nextPolicy(pointer),
      });
    }
  }
  if (targets.length === 0) {
    return undefined;
  }

  let entries: PolicyShareAuditEntry[] = [];
  let openings: SharedKeyOpenings[] = [];
  for (let { realm, next } of targets) {
    if (!next) {
      continue;
    }
    let policy = next.card;
    entries.push(
      ...(await openedShares(dbAdapter, realm.url, policy, async (asked) => {
        let {
          added,
          openings: held,
          bindings,
        } = await realm.sharedKeyOpeningsAdded(next, asked);
        openings.push({ realm: realm.url, policy, openings: held, bindings });
        return added;
      })),
    );
  }
  let audited = await auditOf(dbAdapter, entries, request.actor);
  if (!audited && openings.every(({ openings }) => openings.length === 0)) {
    return undefined;
  }
  return { ...audited, openings };
}

// The audit of a list of entries, in full and as `actor` may see it, or
// undefined for an empty list.
async function auditOf(
  dbAdapter: DBAdapter,
  entries: PolicyShareAuditEntry[],
  actor: string | null,
): Promise<{ audit: PolicyShareAudit; shown: PolicyShareAudit } | undefined> {
  if (entries.length === 0) {
    return undefined;
  }
  entries.sort(
    (a, b) =>
      a.realm.localeCompare(b.realm) ||
      (a.label ?? '').localeCompare(b.label ?? '') ||
      (a.share ?? '').localeCompare(b.share ?? ''),
  );
  let confirmation = createHash('sha256')
    .update(JSON.stringify(entries))
    .digest('hex');
  let audit: PolicyShareAudit = { entries, confirmation };
  let visible = new Map<string, boolean>();
  for (let realm of new Set(entries.map((entry) => entry.realm))) {
    visible.set(
      realm,
      actor
        ? await isDirectWriter(
            dbAdapter,
            new URL(realm),
            actor,
            matrixServerNameFromEnv(),
          )
        : false,
    );
  }
  let shown: PolicyShareAudit = {
    confirmation,
    entries: entries.map((entry) =>
      visible.get(entry.realm)
        ? entry
        : { ...entry, share: null, label: null, owner: null },
    ),
  };
  return { audit, shown };
}

// The shares bound in `realmURL` that `opened` says a policy opens to
// visitors: those bound to such an operation through an active, interactive
// binding on an active share, whose key can serve visitors at all. `opened`
// answers, for each operation a binding names, whether the policy opens it.
async function openedShares(
  dbAdapter: DBAdapter,
  realmURL: string,
  policy: string,
  opened: (asked: SharedKeyBindingAsked[]) => Promise<boolean[]>,
): Promise<PolicyShareAuditEntry[]> {
  let rows = await visitorBindings(dbAdapter, realmURL);
  if (rows.length === 0) {
    return [];
  }
  let asked = new Map<
    string,
    { codeRef: ResolvedCodeRef; operation: string }
  >();
  for (let row of rows) {
    asked.set(operationName(row), {
      codeRef: { module: rri(row.definition_url), name: row.export_name },
      operation: row.operation_name,
    });
  }
  let questions = [...asked.entries()];
  let answers = await opened(
    questions.map(([name, question]) => ({ name, ...question })),
  );
  let openedNames = new Set(
    questions.filter((_, i) => answers[i]).map(([name]) => name),
  );
  let byShare = new Map<string, PolicyShareAuditEntry>();
  for (let row of rows) {
    let name = operationName(row);
    if (!openedNames.has(name)) {
      continue;
    }
    let entry = byShare.get(row.share_id);
    if (!entry) {
      entry = {
        realm: realmURL,
        policy,
        share: row.share_id,
        label: row.label,
        owner: row.owner,
        keyAllowsAnonymous: Boolean(row.anonymous),
        operations: [],
      };
      byShare.set(row.share_id, entry);
    }
    if (!entry.operations.includes(name)) {
      entry.operations.push(name);
    }
  }
  for (let entry of byShare.values()) {
    entry.operations.sort();
  }
  return [...byShare.values()];
}

interface VisitorBinding {
  share_id: string;
  definition_url: string;
  export_name: string;
  operation_name: string;
  label: string;
  owner: string;
  anonymous: boolean | null;
}

// The bindings in a realm that can serve a visitor: active and interactive,
// on an active share whose key can serve visitors at all (`checkSlot` in
// `key-bindings.ts`). A share whose key never can (a sign-in app's, or a
// connection's) isn't among them: no policy puts it in front of visitors.
async function visitorBindings(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<VisitorBinding[]> {
  return (await query(dbAdapter, [
    `SELECT DISTINCT b.share_id, b.definition_url, b.export_name, b.operation_name,
            s.label, s.owner, k.anonymous
       FROM key_bindings b
       JOIN key_shares s ON s.id = b.share_id
       JOIN user_keys k ON k.id = s.key_id
       LEFT JOIN oauth_clients c ON c.key_id = k.id
      WHERE b.realm_url = `,
    param(realmURL),
    ` AND b.interactive AND b.state = 'active' AND s.state = 'active'`,
    ` AND ${servesVisitorsSQL('k', 'c')}`,
  ])) as unknown as VisitorBinding[];
}

// What screening a realm's policy reads: the openings the realm accepted,
// and the operations its shares are bound to that can serve a visitor.
async function sharedKeyOpeningsOf(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<SharedKeyOpeningsState> {
  // A pending opening past its time came from a write whose policy never came
  // into force, and is not read as accepted.
  let accepted = (await query(dbAdapter, [
    `SELECT opening, bindings FROM policy_shared_key_openings WHERE realm_url = `,
    param(realmURL),
    ` AND (seen_at IS NOT NULL OR accepted_at >= NOW() - ${PENDING_OPENING_TTL})`,
  ] as Expression)) as { opening: string; bindings: string[] }[];
  let bound = new Map<string, SharedKeyBinding>();
  for (let row of await visitorBindings(dbAdapter, realmURL)) {
    let name = operationName(row);
    bound.set(name, {
      name,
      codeRef: { module: rri(row.definition_url), name: row.export_name },
      operation: row.operation_name,
    });
  }
  return {
    accepted: new Map(
      accepted.map(({ opening, bindings }) => [opening, new Set(bindings)]),
    ),
    bound: [...bound.values()],
  };
}

async function acceptSharedKeyOpenings(
  dbAdapter: DBAdapter,
  realmURL: string,
  {
    policy,
    openings,
    bindings = {},
    acceptedBy,
    pending,
  }: {
    policy: string;
    openings: string[];
    bindings?: Record<string, string[]>;
    acceptedBy: string | null;
    pending?: true;
  },
): Promise<void> {
  if (openings.length === 0) {
    return;
  }
  await query(dbAdapter, [
    `INSERT INTO policy_shared_key_openings AS o (realm_url, opening, policy_card, accepted_by, bindings, seen_at) VALUES `,
    ...separatedByCommas(
      openings.map((opening) => [
        '(',
        param(realmURL),
        ',',
        param(opening),
        ',',
        param(policy),
        ',',
        param(acceptedBy),
        ',',
        param(JSON.stringify(bindings[opening] ?? [])),
        pending ? `::jsonb, NULL)` : `::jsonb, NOW())`,
      ]),
    ),
    // An opening accepted again reaches the bindings of both, unless the
    // earlier acceptance is a write's that no screen saw in force in time,
    // which is read as accepting nothing.
    ` ON CONFLICT (realm_url, opening) DO UPDATE SET
        bindings = (SELECT COALESCE(jsonb_agg(DISTINCT b), '[]'::jsonb)
                      FROM jsonb_array_elements_text(
                        CASE WHEN o.seen_at IS NULL AND o.accepted_at < NOW() - ${PENDING_OPENING_TTL}
                          THEN '[]'::jsonb ELSE o.bindings END
                        || EXCLUDED.bindings) b),
        accepted_by = COALESCE(EXCLUDED.accepted_by, o.accepted_by),
        accepted_at = EXCLUDED.accepted_at,
        seen_at = COALESCE(o.seen_at, EXCLUDED.seen_at)`,
  ] as Expression);
}

// How long an opening a write accepted as it landed is kept without a screen
// seeing it in force: long enough for the write's index pass to land, after
// which a policy that never came into force leaves nothing accepted.
const PENDING_OPENING_TTL = `interval '10 minutes'`;

async function forgetSharedKeyOpenings(
  dbAdapter: DBAdapter,
  realmURL: string,
  inForce: string[],
): Promise<void> {
  let inForceSQL = (
    inForce.length
      ? [
          `opening IN (`,
          ...separatedByCommas(inForce.map((opening) => [param(opening)])),
          `)`,
        ]
      : [`FALSE`]
  ) as Expression;
  if (inForce.length > 0) {
    // Only a pending opening still in its time is taken as the policy of the
    // write that accepted it coming into force; an older one is dropped
    // below, even when a later change put the same opening in force.
    await query(dbAdapter, [
      `UPDATE policy_shared_key_openings SET seen_at = NOW() WHERE realm_url = `,
      param(realmURL),
      ` AND seen_at IS NULL AND accepted_at >= NOW() - ${PENDING_OPENING_TTL} AND `,
      ...inForceSQL,
    ] as Expression);
  }
  await query(dbAdapter, [
    `DELETE FROM policy_shared_key_openings WHERE realm_url = `,
    param(realmURL),
    ` AND ((NOT (`,
    ...inForceSQL,
    `) AND seen_at IS NOT NULL) OR (seen_at IS NULL AND accepted_at < NOW() - ${PENDING_OPENING_TTL}))`,
  ] as Expression);
}

// The shared-key openings a realm's policy holds back from visitors, as the
// audit a person confirms them from: each share bound in the realm that
// confirming them would open to visitors, shown as `actor` may see it.
// Undefined where none is held, or where confirming them opens no share.
export async function heldSharedKeyOpeningsAudit(
  dbAdapter: DBAdapter,
  realm: Realm,
  actor: string | null,
): Promise<
  | {
      audit: PolicyShareAudit;
      shown: PolicyShareAudit;
      openings: SharedKeyOpenings;
    }
  | undefined
> {
  let held = await realm.heldSharedKeyOpenings();
  let { policy, openings } = held;
  if (!policy || openings.length === 0) {
    return undefined;
  }
  let entries = await openedShares(dbAdapter, realm.url, policy, held.reaches);
  let audited = await auditOf(dbAdapter, entries, actor);
  return audited
    ? {
        ...audited,
        openings: {
          realm: realm.url,
          policy,
          openings,
          bindings: held.bindings,
        },
      }
    : undefined;
}

// A person confirms the shared-key openings a realm's policy holds back, from
// the audit `heldSharedKeyOpeningsAudit` showed them, named by its
// confirmation. Accepts them, records the notices the shares' owners are
// owed, and has the realm screen its policy again. Refused with a 409 when
// what is held, or what confirming it opens, has changed since.
export async function confirmHeldSharedKeyOpenings(
  { dbAdapter, sendEvent }: { dbAdapter: DBAdapter; sendEvent?: SendEvent },
  realm: Realm,
  actor: string,
  confirmation: string,
): Promise<void> {
  let held = await heldSharedKeyOpeningsAudit(dbAdapter, realm, actor);
  if (!held) {
    // What is held, if anything, opens no share, so the realm accepts it on
    // its own the next time it screens its policy.
    throw new UserKeyError(409, 'nothing is waiting for confirmation');
  }
  if (held.audit.confirmation !== confirmation) {
    throw new UserKeyError(
      409,
      'what is waiting for confirmation has changed since it was shown; show it again',
    );
  }
  await acceptSharedKeyOpenings(dbAdapter, realm.url, {
    policy: held.openings.policy,
    openings: held.openings.openings,
    bindings: held.openings.bindings,
    acceptedBy: actor,
  });
  realm.sharedKeyOpeningsAccepted();
  await notifyShareOwners(dbAdapter, sendEvent, held.audit, actor);
}

// One notice per listed share, unless the owner's latest notice for that share
// already says the same: a save confirmed again before the first one's index
// pass lands is audited against the policy it replaced, and owes no second
// notice. Adds each owner a notice was recorded for to `owners` as it goes.
async function recordPolicyNotices(
  dbAdapter: DBAdapter,
  audit: PolicyShareAudit,
  savedBy: string | null,
  owners: Set<string>,
): Promise<void> {
  for (let entry of audit.entries) {
    if (!entry.share) {
      continue;
    }
    let reason = entry.keyAllowsAnonymous ? 'visitors-use' : 'visitors-wanted';
    let operations = JSON.stringify(entry.operations);
    let rows = (await query(dbAdapter, [
      `INSERT INTO key_policy_notices (owner, share_id, key_id, realm_url, label, policy_card, saved_by, reason, operations)
       SELECT s.owner, s.id, s.key_id, s.realm_url, s.label, `,
      param(entry.policy),
      `, `,
      param(savedBy),
      `, `,
      param(reason),
      `, `,
      param(operations),
      `::jsonb FROM key_shares s WHERE s.id = `,
      param(entry.share),
      ` AND NOT EXISTS (
          SELECT 1 FROM (
            SELECT reason, policy_card, operations FROM key_policy_notices
             WHERE share_id = s.id ORDER BY created_at DESC, id DESC LIMIT 1
          ) latest
          WHERE latest.reason = `,
      param(reason),
      ` AND latest.policy_card IS NOT DISTINCT FROM `,
      param(entry.policy),
      ` AND latest.operations = `,
      param(operations),
      `::jsonb) RETURNING owner`,
    ])) as { owner: string }[];
    for (let { owner } of rows) {
      owners.add(owner);
    }
  }
}

export interface KeyPolicyNotice {
  id: string;
  realm: string;
  share: string;
  label: string;
  // The key the share holds, null once the key is deleted.
  key: string | null;
  policy: string | null;
  savedBy: string | null;
  reason: 'visitors-use' | 'visitors-wanted';
  operations: string[];
  // When the owner declined a `visitors-wanted` request; null otherwise.
  declinedAt: string | null;
  // When the owner's key page first listed it; null while it is unread.
  readAt: string | null;
  createdAt: string;
}

// The most notices a listing returns, newest first.
const MAX_LISTED = 100;

// The user's notices as a key's owner, newest first, at most `MAX_LISTED`.
export async function listOwnPolicyNotices(
  dbAdapter: DBAdapter,
  owner: string,
): Promise<KeyPolicyNotice[]> {
  let rows = (await query(dbAdapter, [
    `SELECT ${NOTICE_COLUMNS} FROM key_policy_notices WHERE owner = `,
    param(owner),
    ` ORDER BY created_at DESC, id DESC LIMIT ${MAX_LISTED}`,
  ])) as Record<string, any>[];
  return rows.map(noticeOf);
}

const NOTICE_COLUMNS =
  'id, share_id, key_id, realm_url, label, policy_card, saved_by, reason, operations, declined_at, read_at, created_at';

function noticeOf(row: Record<string, any>): KeyPolicyNotice {
  return {
    id: String(row.id),
    realm: row.realm_url,
    share: row.share_id,
    label: row.label,
    key: row.key_id ?? null,
    policy: row.policy_card ?? null,
    savedBy: row.saved_by ?? null,
    reason: row.reason,
    operations:
      typeof row.operations === 'string'
        ? JSON.parse(row.operations)
        : row.operations,
    declinedAt: row.declined_at
      ? new Date(row.declined_at).toISOString()
      : null,
    readAt: row.read_at ? new Date(row.read_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

// How many of the notices the owner's key page lists it hasn't marked read:
// the count the app shows on the user's avatar. It counts within the listing's
// own window, the newest `MAX_LISTED`, since the page marks read only what it
// lists; an unread notice older than that can't be cleared, so it isn't
// counted.
export async function countUnreadPolicyNotices(
  dbAdapter: DBAdapter,
  owner: string,
): Promise<number> {
  let [row] = (await query(dbAdapter, [
    `SELECT COUNT(*) AS unread FROM (SELECT read_at FROM key_policy_notices WHERE owner = `,
    param(owner),
    ` ORDER BY created_at DESC, id DESC LIMIT ${MAX_LISTED}) listed WHERE read_at IS NULL`,
  ])) as { unread: number | string }[];
  return Number(row?.unread ?? 0);
}

// The most notices one request marks read: the most a listing returns.
const MAX_MARKED_READ = MAX_LISTED;

// Marks the owner's notices with these ids read, as their key page does once
// it has shown them. Naming the ids, rather than marking everything, leaves a
// notice recorded after the page loaded unread until a page lists it. Ids that
// aren't the owner's, or are already read, are passed over. Answers how many
// it marked.
export async function markPolicyNoticesRead(
  dbAdapter: DBAdapter,
  owner: string,
  ids: unknown,
): Promise<number> {
  if (
    !Array.isArray(ids) ||
    ids.length > MAX_MARKED_READ ||
    !ids.every((id) => typeof id === 'string' && /^[0-9]{1,18}$/.test(id))
  ) {
    throw new UserKeyError(
      400,
      `ids must be a list of at most ${MAX_MARKED_READ} notice ids`,
    );
  }
  if (ids.length === 0) {
    return 0;
  }
  let rows = (await query(dbAdapter, [
    `UPDATE key_policy_notices SET read_at = NOW() WHERE owner = `,
    param(owner),
    ` AND read_at IS NULL AND id IN (`,
    // Bound as text and cast, so an id past 2^53 isn't rounded on the way.
    ...separatedByCommas(ids.map((id) => [param(id), '::bigint'])),
    `) RETURNING id`,
  ] as Expression)) as { id: unknown }[];
  return rows.length;
}

// The owner declines a workspace's request that visitors use one of their
// keys. It changes nothing about the key: visitors there stay refused, as
// they are until the key allows them. The request isn't shown again, and the
// same request isn't made again by saving the same policy (see
// `recordPolicyNotices`). Only a `visitors-wanted` notice of the owner's own,
// not yet declined, can be.
export async function declinePolicyNotice(
  dbAdapter: DBAdapter,
  owner: string,
  id: string,
): Promise<KeyPolicyNotice> {
  if (!/^[0-9]+$/.test(id)) {
    throw new UserKeyError(404, 'no such notice');
  }
  let [row] = (await query(dbAdapter, [
    `UPDATE key_policy_notices SET declined_at = NOW() WHERE id = `,
    param(Number(id)),
    ` AND owner = `,
    param(owner),
    ` AND reason = 'visitors-wanted' AND declined_at IS NULL RETURNING ${NOTICE_COLUMNS}`,
  ])) as Record<string, any>[];
  if (!row) {
    let [existing] = (await query(dbAdapter, [
      `SELECT reason, declined_at FROM key_policy_notices WHERE id = `,
      param(Number(id)),
      ` AND owner = `,
      param(owner),
    ])) as { reason: string; declined_at: string | null }[];
    if (!existing) {
      throw new UserKeyError(404, 'no such notice');
    }
    throw new UserKeyError(
      409,
      existing.reason === 'visitors-wanted'
        ? 'this request is already declined'
        : 'only a request that visitors use a key can be declined',
    );
  }
  return noticeOf(row);
}

// An operation as a notice and a confirmation name it, the way
// `boxel keys approve --operation` does.
function operationName(row: {
  definition_url: string;
  export_name: string;
  operation_name: string;
}): string {
  return `${row.definition_url}#${row.export_name}.${row.operation_name}`;
}

// A written file as the id a realm's `policy` names a card by.
function cardIdOf(realmURL: string, path: LocalPath): string {
  return stripJSON(new URL(path, realmURL).href);
}

function stripJSON(url: string): string {
  return url.replace(/\.json$/, '');
}
