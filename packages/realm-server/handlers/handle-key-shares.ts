import type Koa from 'koa';
import {
  automationsWaitingForKeyApproval,
  followAutomationKeyApprovals,
  followEndedKeyApprovals,
  reportKeyApprovalChanges,
} from '../lib/automation-key-approvals.ts';
import {
  logger,
  reportAutomationChanges,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import { realmServerAutomationChangeReporter } from '../lib/run-change-reporter.ts';
import { KEY_NOTICES_UPDATED_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';
import { setContextResponse } from '../middleware/index.ts';
import type { CreateRoutesArgs } from '../routes.ts';
import {
  listOwnShares,
  listRealmShareNotices,
  listRealmShares,
  resumeShare,
  shareKey,
  suspendShare,
  swapKeyIntoShare,
  unshareKey,
  type KeyShare,
  type KeyShareNotice,
} from '../lib/key-shares.ts';
import { UserKeyError } from '../lib/user-keys.ts';
import { realmOpensSharedKeysToAnonymous } from '../lib/anonymous-key-use.ts';
import {
  countUnreadPolicyNotices,
  declinePolicyNotice,
  listOwnPolicyNotices,
  markPolicyNoticesRead,
} from '../lib/policy-share-audit.ts';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  realmTarget,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import type {
  AllowHeldSharedKeyOpeningsInput,
  HeldSharedKeyOpenings,
} from '../realm-procedures/procedures/policy-held-openings.ts';
import { secureClientOf } from './handle-user-key-grants.ts';
import { secretsKeyring } from '../lib/secrets-at-rest/index.ts';
import { secureSessionClient } from '../lib/secure-session.ts';
import type { RealmServerTokenClaim } from '../utils/jwt.ts';
import { followKeyRemoved } from '../lib/key-limits.ts';
import {
  keysHandler,
  mayMintKeyWriteTicket,
  ownerOf,
  readJSON,
  sendJSON,
  ticketOf,
} from './handle-user-keys.ts';

// The shares API: sharing the signed-in user's keys into realms, and what a
// realm's direct writers do with its shares. Who may do what is set out in
// `lib/key-shares.ts`. Sharing, swapping and resuming each take a key write
// ticket in `meta`, so, as for the keys API, nothing here logs a body and the request
// log keeps only the method and path of these routes.

type Handler = (ctxt: Koa.Context, next: Koa.Next) => Promise<void>;

const log = logger('realm-server:key-shares');

function serialize(share: KeyShare) {
  let { id, ...attributes } = share;
  return { type: 'key-share', id, attributes };
}

// A realm's listing names each binding's type and card in RRI form, as the
// bindings API does.
function serializeWithOperations(network: VirtualNetwork, share: KeyShare) {
  let serialized = serialize(share);
  if (!share.operations) {
    return serialized;
  }
  return {
    ...serialized,
    attributes: {
      ...serialized.attributes,
      operations: share.operations.map(({ type, instance, ...rest }) => ({
        ...rest,
        type: { ...type, module: network.unresolveURL(type.module) },
        instance: instance === null ? null : network.unresolveURL(instance),
      })),
    },
  };
}

function serializeNotice(notice: KeyShareNotice) {
  let { id, ...attributes } = notice;
  return { type: 'key-share-notice', id, attributes };
}

async function readShareBody(
  ctxt: Koa.Context,
  allowed: Set<string>,
): Promise<{ attributes: Record<string, unknown>; ticket: unknown }> {
  let body = await readJSON(ctxt);
  let data = body.data as
    | { type?: unknown; attributes?: Record<string, unknown> }
    | undefined;
  if (!data || typeof data !== 'object' || data.type !== 'key-share') {
    throw new UserKeyError(400, `the resource type is 'key-share'`);
  }
  let attributes = data.attributes ?? {};
  if (typeof attributes !== 'object' || Array.isArray(attributes)) {
    throw new UserKeyError(400, 'attributes must be an object');
  }
  for (let name of Object.keys(attributes)) {
    if (!allowed.has(name)) {
      throw new UserKeyError(400, `'${name}' can't be set here`);
    }
  }
  return { attributes, ticket: ticketOf(body) };
}

const SHARE_ATTRIBUTES = new Set(['realm', 'keyId', 'label']);
const SWAP_ATTRIBUTES = new Set(['keyId']);

// `GET /_key-shares` lists the user's own shares, in every realm; with
// `?key=<id>`, only those holding that key, which deleting it would suspend.
// `GET /_key-shares?realm=<url>` lists a realm's shares, for one of its
// direct writers.
export function handleListKeyShares({
  dbAdapter,
  virtualNetwork,
}: CreateRoutesArgs): Handler {
  return keysHandler(async (ctxt) => {
    let user = ownerOf(ctxt);
    let realm = ctxt.URL.searchParams.get('realm');
    let keyId = ctxt.URL.searchParams.get('key');
    if (realm !== null && keyId !== null) {
      throw new UserKeyError(400, 'list by realm or by key, not both');
    }
    let shares =
      realm !== null
        ? await listRealmShares(dbAdapter, user, realm)
        : await listOwnShares(dbAdapter, user, {
            keyId: keyId ?? undefined,
          });
    await sendJSON(ctxt, 200, {
      data: shares.map((share) =>
        serializeWithOperations(virtualNetwork, share),
      ),
    });
  });
}

export function handleListKeyShareNotices({
  dbAdapter,
}: CreateRoutesArgs): Handler {
  return keysHandler(async (ctxt) => {
    let user = ownerOf(ctxt);
    let notices = await listRealmShareNotices(
      dbAdapter,
      user,
      ctxt.URL.searchParams.get('realm'),
    );
    await sendJSON(ctxt, 200, { data: notices.map(serializeNotice) });
  });
}

// The notices the user is owed as a key's owner because a realm's policy came
// to open one of their shares there to people who aren't signed in.
export function handleListKeyPolicyNotices({
  dbAdapter,
}: CreateRoutesArgs): Handler {
  return keysHandler(async (ctxt) => {
    let owner = ownerOf(ctxt);
    let notices = await listOwnPolicyNotices(dbAdapter, owner);
    await sendJSON(ctxt, 200, {
      data: notices.map(({ id, ...attributes }) => ({
        type: 'key-policy-notice',
        id,
        attributes,
      })),
      meta: { unread: await countUnreadPolicyNotices(dbAdapter, owner) },
    });
  });
}

// `POST /_key-policy-notices/read` marks the notices it names read, as the
// key page does once it has shown them: `{ "data": [{ "type":
// "key-policy-notice", "id": "<id>" }, ...] }`. Only a secure-origin session
// may, so the app page, where card code runs, can't clear the badge that
// tells the owner a workspace opened their keys to people who aren't signed
// in.
export function handleMarkKeyPolicyNoticesRead(
  args: CreateRoutesArgs,
): Handler {
  return keysHandler(async (ctxt) => {
    let owner = ownerOf(ctxt);
    await secureClientOf(ctxt, args, 'notices are marked read');
    let body = await readJSON(ctxt);
    let data = body.data;
    if (
      !Array.isArray(data) ||
      !data.every(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          (entry as { type?: unknown }).type === 'key-policy-notice',
      )
    ) {
      throw new UserKeyError(
        400,
        `data must be a list of 'key-policy-notice' resources`,
      );
    }
    let marked = await markPolicyNoticesRead(
      args.dbAdapter,
      owner,
      data.map((entry) => (entry as { id?: unknown }).id),
    );
    if (marked > 0) {
      // The owner's other sessions show the badge too; tell them it changed.
      try {
        await args.sendEvent(owner, KEY_NOTICES_UPDATED_EVENT_TYPE);
      } catch (err: unknown) {
        log.warn(
          `could not tell ${owner} their key notices were read: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    await sendJSON(ctxt, 200, {
      meta: {
        marked,
        unread: await countUnreadPolicyNotices(args.dbAdapter, owner),
      },
    });
  });
}

// The owner declines a workspace's request that visitors use one of their
// keys, from the secure origin only: card code holds the app's session, and
// must not answer a request made of the key's owner.
export function handleDeclineKeyPolicyNotice(args: CreateRoutesArgs): Handler {
  return keysHandler(async (ctxt) => {
    let user = ownerOf(ctxt);
    await secureClientOf(ctxt, args, 'a request is declined');
    let { id, ...attributes } = await declinePolicyNotice(
      args.dbAdapter,
      user,
      ctxt.params.id,
    );
    await sendJSON(ctxt, 200, {
      data: { type: 'key-policy-notice', id, attributes },
    });
  });
}

// `GET /_policy-held-openings?realm=<url>`: the codec around
// `listHeldSharedKeyOpenings`
// (`realm-procedures/procedures/policy-held-openings.ts`). `data` is null when
// nothing the realm's policy holds back opens a share.
export const listHeldSharedKeyOpeningsCodec: ServeCodec<
  Record<string, never>,
  HeldSharedKeyOpenings,
  UserRequester
> = {
  target: realmTarget((ctxt) => ctxt.query.realm),
  input: async () => ({}),
  async encode(ctxt, { realm, audit }) {
    await sendJSON(ctxt, 200, {
      data: audit
        ? { type: 'policy-held-openings', id: realm, attributes: { audit } }
        : null,
    });
  },
};

// `POST /_policy-held-openings`, `{ "data": { "type": "policy-held-openings",
// "attributes": { "realm": "<url>", "confirmation": "<the audit's
// confirmation>" } } }`: the codec around `allowHeldSharedKeyOpenings`.
export const allowHeldSharedKeyOpeningsCodec: ServeCodec<
  AllowHeldSharedKeyOpeningsInput,
  { realm: string },
  UserRequester
> = {
  target: realmTarget(async (ctxt) => (await heldOpeningsBody(ctxt))?.realm),
  async input(ctxt) {
    let attributes = await heldOpeningsBody(ctxt);
    if (!attributes) {
      return targetRefusal(
        ctxt,
        { code: 'invalid-input' },
        "the resource type is 'policy-held-openings'",
      );
    }
    let { confirmation } = attributes;
    return typeof confirmation === 'string' && confirmation !== ''
      ? { confirmation }
      : targetRefusal(
          ctxt,
          { code: 'invalid-input' },
          'confirmation must be the confirmation of the openings shown',
        );
  },
  async encode(ctxt) {
    await sendJSON(ctxt, 200, { meta: { confirmed: true } });
  },
};

// The body's attributes, read once per request, or undefined when the body
// isn't a `policy-held-openings` resource.
const heldOpeningsBodies = new WeakMap<
  Koa.Context,
  Promise<Record<string, unknown> | undefined>
>();
function heldOpeningsBody(
  ctxt: Koa.Context,
): Promise<Record<string, unknown> | undefined> {
  let body = heldOpeningsBodies.get(ctxt);
  if (!body) {
    body = (async () => {
      let data: unknown;
      try {
        data = (await readJSON(ctxt)).data;
      } catch {
        return undefined;
      }
      if (
        !data ||
        typeof data !== 'object' ||
        (data as { type?: unknown }).type !== 'policy-held-openings'
      ) {
        return undefined;
      }
      let attributes = (data as { attributes?: unknown }).attributes;
      return attributes && typeof attributes === 'object'
        ? (attributes as Record<string, unknown>)
        : {};
    })();
    heldOpeningsBodies.set(ctxt, body);
  }
  return body;
}

export function handleShareKey(args: CreateRoutesArgs): Handler {
  let { dbAdapter } = args;
  return keysHandler(async (ctxt) => {
    let owner = ownerOf(ctxt);
    let { attributes, ticket } = await readShareBody(ctxt, SHARE_ATTRIBUTES);
    let share = await shareKey(dbAdapter, {
      owner,
      realm: attributes.realm,
      keyId: attributes.keyId,
      label: attributes.label,
      opensToAnonymous: realmOpensSharedKeysToAnonymous(args),
      ticket,
    });
    // A key shared into the realm can serve an `{{apiKey}}` slot an
    // automation there waits on, so every waiting automation of the realm is
    // checked again: the share's owner is then asked to approve it, and the
    // realm's direct writers are no longer asked to share a key. A new share
    // also changes what every automation of the realm shows for such a slot,
    // so the ones the follow didn't move are reported too.
    let realmURL = new URL(share.realm);
    let followed = await followAutomationKeyApprovals(
      args,
      realmURL,
      await automationsWaitingForKeyApproval(dbAdapter, realmURL, args),
    );
    await reportKeyApprovalChanges(
      args,
      [share.realm],
      new Set(
        [...followed]
          .filter(([, { kind }]) => kind !== 'unchanged')
          .map(([id]) => id),
      ),
    );
    await sendJSON(ctxt, 201, { data: serialize(share) });
  });
}

// Unsharing removes the share's bindings and their automation approvals; the
// automations they served are reported and checked again.
export function handleUnshareKey(args: CreateRoutesArgs): Handler {
  return keysHandler(async (ctxt) => {
    let user = ownerOf(ctxt);
    let affected = await unshareKey(args.dbAdapter, {
      user,
      shareId: ctxt.params.shareId,
    });
    followKeyRemoved({ kind: 'share', id: ctxt.params.shareId });
    await followEndedKeyApprovals(args, affected);
    await setContextResponse(ctxt, new Response(null, { status: 204 }));
  });
}

export function handleSuspendKeyShare(args: CreateRoutesArgs): Handler {
  let { dbAdapter } = args;
  return keysHandler(async (ctxt) => {
    let user = ownerOf(ctxt);
    let share = await suspendShare(dbAdapter, {
      user,
      shareId: ctxt.params.shareId,
    });
    // The automations whose slots the share fills show it suspended.
    await reportKeyApprovalChanges(args, [share.realm]);
    await sendJSON(ctxt, 200, { data: serialize(share) });
  });
}

// Resuming a share resumes the automation approvals of its bindings, so
// every automation of its realm waiting for key approval is checked again,
// and one whose approvals all match runs again.
export function handleResumeKeyShare(args: CreateRoutesArgs): Handler {
  let { dbAdapter } = args;
  return keysHandler(async (ctxt) => {
    let user = ownerOf(ctxt);
    let body = await readJSON(ctxt);
    let share = await resumeShare(dbAdapter, {
      user,
      shareId: ctxt.params.shareId,
      ticket: ticketOf(body),
    });
    let realmURL = new URL(share.realm);
    let followed = await followAutomationKeyApprovals(
      args,
      realmURL,
      await automationsWaitingForKeyApproval(dbAdapter, realmURL, args),
    );
    // An automation the suspension left active shows the share suspended
    // until its realm's direct writers are told the share is back.
    await reportKeyApprovalChanges(
      args,
      [share.realm],
      new Set(
        [...followed]
          .filter(([, { kind }]) => kind !== 'unchanged')
          .map(([id]) => id),
      ),
    );
    await sendJSON(ctxt, 200, { data: serialize(share) });
  });
}

// A swap into a share with approved operations grants the new key their
// destinations, so it needs the session a grant does (see
// `handle-user-key-grants.ts`); one into a share with none takes the ticket
// alone. The answer lists the bindings it moved to the new key.
export function handleSwapKeyIntoShare(args: CreateRoutesArgs): Handler {
  let { dbAdapter, secureOriginURL } = args;
  return keysHandler(async (ctxt) => {
    let user = ownerOf(ctxt);
    let { attributes, ticket } = await readShareBody(ctxt, SWAP_ATTRIBUTES);
    let via = mayMintKeyWriteTicket(ctxt, secureOriginURL)
      ? await secureSessionClient(
          dbAdapter,
          ctxt.state.token as RealmServerTokenClaim | undefined,
        )
      : undefined;
    let { share, reapprovedBindings, affected } = await swapKeyIntoShare(
      dbAdapter,
      secretsKeyring(),
      {
        user,
        shareId: ctxt.params.shareId,
        keyId: attributes.keyId,
        ticket,
        via,
        opensToAnonymous: realmOpensSharedKeysToAnonymous(args),
      },
    );
    // The swap ended the approvals of the share's bindings and moved their
    // automations to waiting, which their realm's direct writers are told.
    // One whose ended approval was for an operation its card no longer
    // declares has nothing missing, and runs again.
    await reportAutomationChanges(
      realmServerAutomationChangeReporter(args),
      affected,
    );
    let realmURL = new URL(share.realm);
    await followAutomationKeyApprovals(
      args,
      realmURL,
      await automationsWaitingForKeyApproval(dbAdapter, realmURL, args),
    );
    await sendJSON(ctxt, 200, {
      data: serialize(share),
      meta: { reapprovedBindings },
    });
  });
}
