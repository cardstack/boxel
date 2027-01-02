import type Koa from 'koa';
import {
  isDefinitionNotReadyError,
  isTransientDefinitionLookupError,
  logger,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import { isOperationFailure } from '@cardstack/runtime-common/card-operations';
import { DEFINITION_RETRY_AFTER_SECONDS } from '@cardstack/runtime-common/definition-not-ready';
import {
  sendResponseForError,
  setContextResponse,
} from '../middleware/index.ts';
import type { RealmServerTokenClaim } from '../utils/jwt.ts';
import type { CreateRoutesArgs } from '../routes.ts';
import { secretsKeyring } from '../lib/secrets-at-rest/index.ts';
import { isSecureSession } from '../lib/secure-session.ts';
import {
  addUserKey,
  deleteUserKey,
  getUserKey,
  listUserKeys,
  mintKeyWriteTicket,
  replaceUserKeyValue,
  UserKeyError,
  validateKeyWriteTarget,
  type UserKeyMetadata,
} from '../lib/user-keys.ts';
import {
  listKeyGrants,
  listOwnerGrants,
  type UserKeyGrant,
} from '../lib/user-key-grants.ts';
import { listOwnSharedRealms, type SharedRealm } from '../lib/key-shares.ts';
import { registrableDomain } from '../lib/secure-window.ts';
import {
  followEndedKeyApprovals,
  realmsBoundToKey,
  reportKeyApprovalChanges,
} from '../lib/automation-key-approvals.ts';
import {
  addOAuthClient,
  describeOAuthKeys,
  type OAuthKeyDescription,
} from '../lib/oauth.ts';
import { followKeyRemoved } from '../lib/key-limits.ts';

// The management API for the signed-in user's own keys. The shares API
// (`handle-key-shares.ts`) answers with the same helpers. Every route answers
// for the token's user alone, and no route returns a key's value. Adding,
// replacing and deleting a key each take a key write ticket minted for that
// change. A request body
// here can carry a value or a ticket, so nothing here logs a body, and the
// request log and telemetry keep only the method and path of these routes.

const log = logger('realm:user-keys');

// Large enough for any value a key may hold, with its JSON:API envelope.
const MAX_BODY_LENGTH = 64 * 1024;

type Handler = (ctxt: Koa.Context, next: Koa.Next) => Promise<void>;

interface KeyRequestBody {
  data?: {
    type?: unknown;
    attributes?: Record<string, unknown>;
  };
  meta?: Record<string, unknown>;
}

// The attributes a request may set. `subject` and `scopes` belong to a
// google-service-account key, whose `value` is its JSON key file; `oauth` to
// an OAuth client. `anonymous`, `anonymousDailyCap` and `anonymousMonthlyCap`
// say whether people who aren't signed in may use the key, and how much
// (`validateAnonymousUse`).
const ADD_ATTRIBUTES = new Set([
  'name',
  'kind',
  'value',
  'subject',
  'scopes',
  'oauth',
  'anonymous',
  'anonymousDailyCap',
  'anonymousMonthlyCap',
]);
const REPLACE_ATTRIBUTES = new Set(['value', 'subject', 'scopes']);

function serialize(key: UserKeyMetadata) {
  let { id, ...attributes } = key;
  return { type: 'user-key', id, attributes };
}

// A key's metadata as listed and shown, with where it is used: the
// destinations it may be sent to (its grants), the services those are, by
// registrable domain (`usedWith`), and the realms it is shared into, with the
// key's shares in each (`sharedInto`). The key page shows every key's from
// this one listing.
function serializeWithUse(
  key: UserKeyMetadata,
  grants: UserKeyGrant[],
  sharedInto: SharedRealm[],
  oauth: OAuthKeyDescription | undefined,
) {
  let serialized = serialize(key);
  return {
    ...serialized,
    attributes: {
      ...serialized.attributes,
      ...(oauth ? { oauth } : {}),
      grants: grants.map(
        ({
          id,
          destination,
          state,
          approvedAt,
          approvedVia,
          rejectedAt,
          vendorForbidden,
        }) => ({
          id,
          destination,
          state,
          approvedAt,
          approvedVia,
          rejectedAt,
          vendorForbidden,
        }),
      ),
      usedWith: [
        ...new Set(
          grants.map(({ destination }) =>
            registrableDomain(new URL(destination).hostname),
          ),
        ),
      ].sort(),
      sharedInto,
    },
  };
}

export async function sendJSON(
  ctxt: Koa.Context,
  status: number,
  body: unknown,
) {
  await setContextResponse(
    ctxt,
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': SupportedMimeType.JSONAPI },
    }),
  );
}

// The signed-in user. Keys are managed only in the user's own session. The
// session check ahead of these routes already refuses a delegated session, a
// render or diagnostic session (on its signature) and an ordinary session that
// carries realm authority. A realm-authority session is refused here as well,
// in case one ever reaches this far.
export function ownerOf(ctxt: Koa.Context): string {
  let token = ctxt.state.token as RealmServerTokenClaim | undefined;
  if (!token?.user) {
    throw new UserKeyError(403, 'keys are managed by a signed-in user');
  }
  if (token.realmAuthority) {
    throw new UserKeyError(
      403,
      'keys are managed only in their owner’s own session',
    );
  }
  return token.user;
}

// Reads the body, refusing one larger than MAX_BODY_LENGTH as soon as its
// declared length or the bytes received so far exceed it, so an oversized
// body is never buffered whole.
async function readRawBody(ctxt: Koa.Context): Promise<string> {
  let declared = Number(ctxt.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_LENGTH) {
    throw new UserKeyError(413, 'the request body is too large');
  }
  let chunks: Buffer[] = [];
  let received = 0;
  for await (let chunk of ctxt.req) {
    let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    received += buffer.length;
    if (received > MAX_BODY_LENGTH) {
      throw new UserKeyError(413, 'the request body is too large');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// `emptyIsObject` reads an empty body as `{}`, for a DELETE whose body is
// optional, so a caller that sends none gets the route's own refusal rather
// than a parse error.
export async function readJSON(
  ctxt: Koa.Context,
  { emptyIsObject = false }: { emptyIsObject?: boolean } = {},
): Promise<Record<string, unknown>> {
  let raw = await readRawBody(ctxt);
  if (emptyIsObject && raw.trim() === '') {
    return {};
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new UserKeyError(400, 'the request body is not valid JSON');
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new UserKeyError(400, 'the request body is not a JSON object');
  }
  return json as Record<string, unknown>;
}

export function ticketOf(body: { meta?: unknown }): unknown {
  let meta = body.meta;
  return meta && typeof meta === 'object'
    ? (meta as Record<string, unknown>).ticket
    : undefined;
}

async function readBody(ctxt: Koa.Context): Promise<KeyRequestBody> {
  let json = await readJSON(ctxt);
  if (
    !json ||
    typeof json !== 'object' ||
    !('data' in json) ||
    !json.data ||
    typeof json.data !== 'object'
  ) {
    throw new UserKeyError(400, 'the request body is not a JSON:API document');
  }
  let body = json as KeyRequestBody;
  if (body.data!.type !== 'user-key') {
    throw new UserKeyError(400, `the resource type is 'user-key'`);
  }
  return body;
}

function attributesOf(
  body: KeyRequestBody,
  allowed: Set<string>,
): Record<string, unknown> {
  let attributes = body.data?.attributes ?? {};
  if (typeof attributes !== 'object' || Array.isArray(attributes)) {
    throw new UserKeyError(400, 'attributes must be an object');
  }
  for (let name of Object.keys(attributes)) {
    if (!allowed.has(name)) {
      throw new UserKeyError(400, `'${name}' can't be set here`);
    }
  }
  return attributes;
}

// Runs a handler, answering a `UserKeyError` with its status and message, a
// type definition the realm can't read yet as a 503 to retry, and anything
// else with a bare 500. Only an error's message is logged, never the request.
export function keysHandler(fn: (ctxt: Koa.Context) => Promise<void>): Handler {
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    try {
      await fn(ctxt);
    } catch (e: any) {
      if (e instanceof UserKeyError) {
        await sendResponseForError(
          ctxt,
          e.status,
          statusText(e.status),
          e.message,
        );
        return;
      }
      if (
        isDefinitionNotReadyError(e) ||
        isTransientDefinitionLookupError(e) ||
        (isOperationFailure(e) && e.error.status === 503)
      ) {
        ctxt.set('Retry-After', String(DEFINITION_RETRY_AFTER_SECONDS));
        await sendResponseForError(
          ctxt,
          503,
          'Service Unavailable',
          'a type the realm needs is still being built; try again shortly',
        );
        return;
      }
      log.error(
        `${ctxt.method} ${ctxt.path} failed: ${e?.name ?? 'Error'}: ${e?.message ?? e}`,
      );
      await sendResponseForError(
        ctxt,
        500,
        'System Error',
        'Internal server error',
      );
    }
  };
}

function statusText(status: UserKeyError['status']): string {
  return {
    400: 'Bad Request',
    403: 'Forbidden',
    404: 'Not Found',
    409: 'Conflict',
    413: 'Payload Too Large',
  }[status];
}

// Whether this request may mint a key write ticket by where it comes from:
// the secure origin, or no `Origin` at all, as the CLI sends. A browser always
// sends `Origin` on a POST and page script can't change it, so a request made
// from the app page, where card code runs, names the app's origin and is
// refused.
//
// A client outside a browser can send any `Origin` or none, so this alone
// doesn't keep a session card code carried out of the browser from minting a
// ticket. What does is that minting also requires a session signed in on the
// secure origin (`isSecureSession`), which card code can't obtain.
export function mayMintKeyWriteTicket(
  ctxt: Koa.Context,
  secureOriginURL: URL | undefined,
): boolean {
  let origin = ctxt.get('Origin');
  if (!origin) {
    return true;
  }
  return secureOriginURL !== undefined && origin === secureOriginURL.origin;
}

export function handleMintKeyWriteTicket({
  dbAdapter,
  secureOriginURL,
}: CreateRoutesArgs): Handler {
  return keysHandler(async (ctxt) => {
    let owner = ownerOf(ctxt);
    if (!mayMintKeyWriteTicket(ctxt, secureOriginURL)) {
      throw new UserKeyError(
        403,
        'key write tickets are issued only to the Boxel popup and the CLI',
      );
    }
    if (
      !(await isSecureSession(
        dbAdapter,
        ctxt.state.token as RealmServerTokenClaim | undefined,
      ))
    ) {
      throw new UserKeyError(
        403,
        'key write tickets are issued only to a session signed in on the secure origin',
      );
    }
    let body = await readJSON(ctxt);
    let data = body.data as
      | { type?: unknown; attributes?: Record<string, unknown> }
      | undefined;
    if (!data || typeof data !== 'object' || data.type !== 'key-write-ticket') {
      throw new UserKeyError(400, `the resource type is 'key-write-ticket'`);
    }
    let target = validateKeyWriteTarget({
      action: data.attributes?.action,
      keyId: data.attributes?.keyId,
      realm: data.attributes?.realm,
      shareId: data.attributes?.shareId,
    });
    let { ticket, expiresAt } = await mintKeyWriteTicket(
      dbAdapter,
      owner,
      target,
    );
    await sendJSON(ctxt, 201, {
      data: {
        type: 'key-write-ticket',
        attributes: { ticket, expiresAt },
      },
    });
  });
}

export function handleListUserKeys({
  dbAdapter,
  matrixClient,
}: CreateRoutesArgs): Handler {
  return keysHandler(async (ctxt) => {
    let owner = ownerOf(ctxt);
    let keys = await listUserKeys(dbAdapter, owner);
    let grants = await listOwnerGrants(dbAdapter, owner);
    let sharedInto = await listOwnSharedRealms(dbAdapter, owner, {
      matrixServerName: matrixClient.serverName,
    });
    let oauth = await describeOAuthKeys(dbAdapter, owner, keys);
    await sendJSON(ctxt, 200, {
      data: keys.map((key) =>
        serializeWithUse(
          key,
          grants.get(key.id) ?? [],
          sharedInto.get(key.id) ?? [],
          oauth.get(key.id),
        ),
      ),
    });
  });
}

export function handleShowUserKey({
  dbAdapter,
  matrixClient,
}: CreateRoutesArgs): Handler {
  return keysHandler(async (ctxt) => {
    let owner = ownerOf(ctxt);
    let key = await getUserKey(dbAdapter, owner, ctxt.params.keyId);
    let grants = await listKeyGrants(dbAdapter, owner, key.id);
    let sharedInto = await listOwnSharedRealms(dbAdapter, owner, {
      keyId: key.id,
      matrixServerName: matrixClient.serverName,
    });
    let oauth = await describeOAuthKeys(dbAdapter, owner, [key]);
    await sendJSON(ctxt, 200, {
      data: serializeWithUse(
        key,
        grants,
        sharedInto.get(key.id) ?? [],
        oauth.get(key.id),
      ),
    });
  });
}

export function handleAddUserKey({ dbAdapter }: CreateRoutesArgs): Handler {
  return keysHandler(async (ctxt) => {
    let owner = ownerOf(ctxt);
    let body = await readBody(ctxt);
    let attributes = attributesOf(body, ADD_ATTRIBUTES);
    // An OAuth client is added with its settings beside its secret; every
    // other kind is the value alone, with a service account's subject and
    // scopes.
    let key: UserKeyMetadata;
    if (attributes.kind === 'oauth-client') {
      key = await addOAuthClient(dbAdapter, secretsKeyring(), {
        owner,
        name: attributes.name,
        value: attributes.value,
        oauth: attributes.oauth,
        ticket: ticketOf(body),
      });
    } else if (attributes.oauth !== undefined) {
      throw new UserKeyError(400, `'oauth' is set only for an OAuth client`);
    } else {
      key = await addUserKey(dbAdapter, secretsKeyring(), {
        owner,
        name: attributes.name,
        kind: attributes.kind,
        value: attributes.value,
        subject: attributes.subject,
        scopes: attributes.scopes,
        anonymous: attributes.anonymous,
        anonymousDailyCap: attributes.anonymousDailyCap,
        anonymousMonthlyCap: attributes.anonymousMonthlyCap,
        ticket: ticketOf(body),
      });
    }
    await sendJSON(ctxt, 201, { data: serialize(key) });
  });
}

export function handleReplaceUserKey(args: CreateRoutesArgs): Handler {
  let { dbAdapter } = args;
  return keysHandler(async (ctxt) => {
    let owner = ownerOf(ctxt);
    let body = await readBody(ctxt);
    let attributes = attributesOf(body, REPLACE_ATTRIBUTES);
    let key = await replaceUserKeyValue(dbAdapter, secretsKeyring(), {
      owner,
      id: ctxt.params.keyId,
      value: attributes.value,
      subject: attributes.subject,
      scopes: attributes.scopes,
      ticket: ticketOf(body),
    });
    // A replaced key clears a rejection the automations sending it show.
    await reportKeyApprovalChanges(
      args,
      await realmsBoundToKey(dbAdapter, key.id),
    );
    await sendJSON(ctxt, 200, { data: serialize(key) });
  });
}

export function handleDeleteUserKey(args: CreateRoutesArgs): Handler {
  let { dbAdapter } = args;
  return keysHandler(async (ctxt) => {
    let owner = ownerOf(ctxt);
    let body = await readJSON(ctxt);
    // The key's own bindings are revoked with it.
    let affected = await deleteUserKey(dbAdapter, {
      owner,
      id: ctxt.params.keyId,
      ticket: ticketOf(body),
    });
    followKeyRemoved({ kind: 'key', id: ctxt.params.keyId });
    await followEndedKeyApprovals(args, affected);
    await setContextResponse(ctxt, new Response(null, { status: 204 }));
  });
}
