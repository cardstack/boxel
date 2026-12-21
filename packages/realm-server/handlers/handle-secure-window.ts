import type Koa from 'koa';
import type { CreateRoutesArgs } from '../routes.ts';
import type { RealmServerTokenClaim } from '../utils/jwt.ts';
import { findRealm } from '../lib/realm-routing.ts';
import { isSecureSession } from '../lib/secure-session.ts';
import {
  readableRealms,
  realmCardsWithRequests,
  secureWindowContext,
  validateContextRequest,
  writableRealms,
} from '../lib/secure-window.ts';
import { UserKeyError } from '../lib/user-keys.ts';
import {
  keysHandler,
  ownerOf,
  readJSON,
  sendJSON,
} from './handle-user-keys.ts';

type Handler = (ctxt: Koa.Context, next: Koa.Next) => Promise<void>;

// The realm a URL is in, among every realm the server serves, mounted or not.
function realmFinder({ dbAdapter, realms, reconciler }: CreateRoutesArgs) {
  return (url: URL) => findRealm(url, { realms, reconciler, dbAdapter });
}

// `POST /_secure-window/context`: what the secure window was opened for — a
// realm, a card or type, an operation on it — described from the server's own
// records (`lib/secure-window.ts`). Asked with the window's own session, as
// every request the window makes is.

export function handleSecureWindowContext(args: CreateRoutesArgs): Handler {
  let { dbAdapter, definitionLookup, virtualNetwork } = args;
  return keysHandler(async (ctxt) => {
    let user = ownerOf(ctxt);
    if (
      !(await isSecureSession(
        dbAdapter,
        ctxt.state.token as RealmServerTokenClaim | undefined,
      ))
    ) {
      throw new UserKeyError(
        403,
        "this request needs a session signed in at Boxel's secure address",
      );
    }
    let body = await readJSON(ctxt);
    let data = body.data as
      | { type?: unknown; attributes?: Record<string, unknown> }
      | undefined;
    if (
      !data ||
      typeof data !== 'object' ||
      data.type !== 'secure-window-context'
    ) {
      throw new UserKeyError(
        400,
        `the resource type is 'secure-window-context'`,
      );
    }
    let attributes = data.attributes ?? {};
    if (typeof attributes !== 'object' || Array.isArray(attributes)) {
      throw new UserKeyError(400, 'attributes must be an object');
    }
    let context = await secureWindowContext(
      {
        dbAdapter,
        matrixServerName: args.matrixClient.serverName,
        findRealm: realmFinder(args),
        definitionLookup,
        virtualNetwork,
      },
      user,
      validateContextRequest(attributes),
    );
    await sendJSON(ctxt, 200, {
      data: { type: 'secure-window-context', attributes: context },
    });
  });
}

// `GET /_secure-window/realms`: the realms the user is a direct writer of, by
// name, which the window offers to share a key into; with `?access=read`, the
// realms they can read by a permission of their own, which it offers to
// approve a card's requests in. Asked with the window's own session.
export function handleSecureWindowRealms(args: CreateRoutesArgs): Handler {
  let { dbAdapter } = args;
  return keysHandler(async (ctxt) => {
    let user = ownerOf(ctxt);
    if (
      !(await isSecureSession(
        dbAdapter,
        ctxt.state.token as RealmServerTokenClaim | undefined,
      ))
    ) {
      throw new UserKeyError(
        403,
        "this request needs a session signed in at Boxel's secure address",
      );
    }
    let found = await (
      ctxt.query.access === 'read' ? readableRealms : writableRealms
    )(
      {
        dbAdapter,
        findRealm: realmFinder(args),
        matrixServerName: args.matrixClient.serverName,
      },
      user,
    );
    await sendJSON(ctxt, 200, {
      data: found.map(({ url, name }) => ({
        type: 'secure-window-realm',
        id: url,
        attributes: { name },
      })),
    });
  });
}

// `POST /_secure-window/cards`: the card definitions a realm's cards adopt
// from that send the user's own key in a request, which the window offers to
// approve one of the user's keys for, or with `slot: 'apiKey'` those that
// send the realm's key, which it offers to approve one of the user's shares
// there for. With `key`, one of the user's keys, only those that key can fill
// (a share holds its key, so the share's key names it for `apiKey`).
// `attributes.{realm, slot?, key?}`. Asked with the window's own session.
export function handleSecureWindowCards(args: CreateRoutesArgs): Handler {
  let { dbAdapter, definitionLookup, virtualNetwork } = args;
  return keysHandler(async (ctxt) => {
    let user = ownerOf(ctxt);
    if (
      !(await isSecureSession(
        dbAdapter,
        ctxt.state.token as RealmServerTokenClaim | undefined,
      ))
    ) {
      throw new UserKeyError(
        403,
        "this request needs a session signed in at Boxel's secure address",
      );
    }
    let body = await readJSON(ctxt);
    let data = body.data as
      | { type?: unknown; attributes?: Record<string, unknown> }
      | undefined;
    if (
      !data ||
      typeof data !== 'object' ||
      data.type !== 'secure-window-cards'
    ) {
      throw new UserKeyError(400, `the resource type is 'secure-window-cards'`);
    }
    let attributes = data.attributes ?? {};
    let { realm } = validateContextRequest({ realm: attributes.realm });
    let slot = attributes.slot ?? 'userKey';
    if (slot !== 'userKey' && slot !== 'apiKey') {
      throw new UserKeyError(400, `the slot is 'userKey' or 'apiKey'`);
    }
    let keyId = attributes.key;
    if (keyId !== undefined && typeof keyId !== 'string') {
      throw new UserKeyError(400, 'the key is a key id');
    }
    let cards = await realmCardsWithRequests(
      {
        dbAdapter,
        matrixServerName: args.matrixClient.serverName,
        findRealm: realmFinder(args),
        definitionLookup,
        virtualNetwork,
      },
      user,
      realm!,
      { slot, keyId },
    );
    await sendJSON(ctxt, 200, {
      data: cards.map((card) => ({
        type: 'secure-window-card',
        id: `${card.module}#${card.name}`,
        attributes: card,
      })),
    });
  });
}
