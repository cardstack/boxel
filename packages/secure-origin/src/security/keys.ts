// What the secure window's key pages ask of the realm server, all under the
// window's own session (`authorizedRequest`). Each change to a key takes a key
// write ticket the window mints for that change alone, just before making it,
// so a ticket never outlives the one request it is for.
//
// Nothing here takes anything from the page that opened the window: that page
// names what the window is for (a realm, a card, an operation) and the window
// asks the realm server what those are (`windowContext`).

import { authorizedRequest, mintKeyWriteTicket } from './session.js';

// Where a request sends a key, as the realm server describes it.
export interface DestinationDisplay {
  href: string;
  host: string;
  path: string;
  registrableDomain: string;
}

// The realm server's description of what a key page was opened for.
export interface WindowContext {
  // `opensToAnonymous`: whether the realm's policy lets people who aren't
  // signed in make a call that sends a shared key. A key is shared into such
  // a realm only when it allows their using it.
  realm: {
    url: string;
    name: string;
    directWriter: boolean;
    opensToAnonymous: boolean;
  };
  card?: { name: string; module: string; exportName: string };
  operation?: {
    name: string;
    label: string;
    base: string;
    method?: string;
    destination?: DestinationDisplay;
    // `kinds`: the kinds of key that can fill the slot (`static`,
    // `google-service-account`, `oauth`).
    slots: {
      name: string;
      key: string;
      kinds?: string[];
      bound?: SlotBound | null;
    }[];
  };
}

// What fills one of an operation's slots for the user, as the realm server
// says when asked with `bindings`: the key, and whether the service it is
// sent to rejected it. For a key a workspace shares, the key is named only to
// its owner, the share's label only to its owner and the workspace's direct
// writers, and its owner only to those writers while the share is active.
export interface SlotBound {
  rejected: boolean;
  // `kind` is the key's (`static`, `google-service-account`, `oauth-client`
  // or `oauth-connection`).
  key: { id: string; name: string; kind: string } | null;
  share?: {
    label?: string;
    suspended: boolean;
    ownedByYou: boolean;
    owner?: string;
  };
}

// `static`: a key sent as it is. `google-service-account`: a Google service
// account's JSON key file, from which the realm server mints the access tokens
// it sends.
export type KeyKind = 'static' | 'google-service-account';

// What a key is entered as. A service account's value is its JSON key file,
// with the user to act as (optional) and the scopes its tokens ask for.
export type KeyValue =
  | { kind: 'static'; value: string }
  | {
      kind: 'google-service-account';
      value: string;
      subject: string;
      scopes: string[];
    };

// The attributes that let people who aren't signed in use a key, with
// optional caps on their calls a day and a month; none when they may not.
function anonymousAttributes(
  anonymous: boolean,
  anonymousDailyCap: number | undefined,
  anonymousMonthlyCap: number | undefined,
): Record<string, unknown> {
  if (!anonymous) {
    return {};
  }
  return {
    anonymous: true,
    ...(anonymousDailyCap !== undefined ? { anonymousDailyCap } : {}),
    ...(anonymousMonthlyCap !== undefined ? { anonymousMonthlyCap } : {}),
  };
}

// The attributes a key's value is sent as.
function valueAttributes(entered: KeyValue): Record<string, unknown> {
  if (entered.kind === 'static') {
    return { value: entered.value };
  }
  return {
    value: entered.value,
    ...(entered.subject ? { subject: entered.subject } : {}),
    scopes: entered.scopes,
  };
}

// Whom an OAuth client belongs to, as a connection or connect mode names it:
// the platform's own (`platform`), one shared into a realm (`share`), or one
// of the user's own keys (`own`).
export type OAuthClientKind = 'own' | 'share' | 'platform';

// What the key listing says about an OAuth key. A client's settings and
// whether its token endpoint still takes its secret; a connection's client,
// the scopes it was granted, and whether it needs its owner to sign in again
// (`rejected`) or its client needs an administrator (`needs-admin`).
export interface OAuthKeyDescription {
  client?: {
    clientId: string;
    grantType: 'authorization_code' | 'client_credentials';
    authorizeURL: string | null;
    tokenURL: string;
    scopes: string;
    tokenAuth: 'client_secret_post' | 'client_secret_basic';
    apiHosts: string[];
    state: 'active' | 'broken';
  };
  connection?: {
    client: {
      kind: OAuthClientKind;
      label: string | null;
      ref: OAuthClientRef | null;
    };
    scopes: string;
    status: 'active' | 'rejected' | 'app-replaced' | 'needs-admin';
  };
}

// What a Google service account acts as, none of it secret: the service
// account's email, the user it acts as (null for the service account itself)
// and the scopes its tokens ask for. Never its key file.
export interface ServiceAccountDetails {
  email: string;
  subject: string | null;
  scopes: string[];
}

// One of the user's keys: its metadata, never its value. `kind` is `static`
// for a secret pasted in, `google-service-account`, `oauth-client` or
// `oauth-connection`. Only a service account has `serviceAccount`.
export interface UserKey {
  id: string;
  name: string;
  kind: KeyKind | 'oauth-client' | 'oauth-connection';
  state: string;
  createdAt: string;
  updatedAt: string;
  // Whether its owner lets people who aren't signed in use the key, wherever
  // a realm it is shared into lets them make a call that sends it, and the
  // optional caps on their calls a day and a month, all together, across
  // every such realm. Null where there is no cap.
  anonymous: boolean;
  anonymousDailyCap: number | null;
  anonymousMonthlyCap: number | null;
  oauth?: OAuthKeyDescription;
  serviceAccount?: ServiceAccountDetails;
}

// A realm that one of the user's keys is shared with, along with the key's
// shares there. `name` is null when the user can no longer read the realm, or
// before its name is indexed: the address is then all there is to show.
// `approvedCalls` counts the bindings that send a share (one per slot an
// approval fills, and per card for an operation approved per card); none
// means no card there calls with it yet.
export interface SharedWorkspace {
  url: string;
  name: string | null;
  shares: {
    id: string;
    label: string;
    state: 'active' | 'suspended';
    approvedCalls: number;
  }[];
}

// A key as the key listing gives it, with where it is used: the services its
// approved requests go to, by registrable domain, and the realms it is shared
// into. The answers to adding and replacing a key carry neither.
export interface ListedKey extends UserKey {
  grants: KeyGrant[];
  usedWith: string[];
  sharedInto: SharedWorkspace[];
}

// Where one of the user's keys may be sent: one destination its owner
// approved, which the approvals that send there use.
export interface KeyGrant {
  id: string;
  destination: string;
  state: 'active' | 'rejected';
  approvedAt: string;
}

// A share of a key into a realm.
export interface KeyShare {
  id: string;
  realm: string;
  label: string;
  owner: string;
  keyId?: string | null;
  state: 'active' | 'suspended';
  suspensionReason: string | null;
  // In a realm's listing: the operations the share is approved for there,
  // one per approval.
  operations?: { operation: string }[];
  // In a realm's listing: whether the service refused the key an active
  // share holds, which a realm administrator replaces as for a suspended
  // share.
  keyRefused?: boolean;
}

type Config = ReturnType<typeof import('./session.js').readConfig>;

interface Resource {
  id: string;
  attributes: Record<string, unknown>;
}

function resources<T>(json: { data?: Resource[] }): T[] {
  return (json.data ?? []).map(
    ({ id, attributes }) => ({ id, ...attributes }) as T,
  );
}

function resource<T>(json: { data: Resource }): T {
  return { id: json.data.id, ...json.data.attributes } as T;
}

// What a page asks the realm server about what it was opened for.
export interface WindowContextRequest {
  realm?: string;
  target?:
    | { kind: 'instance'; url: string }
    | { kind: 'type'; module: string; name: string; realm: string };
  operation?: string;
  // Whether to say what is bound to each of the operation's slots.
  bindings?: boolean;
}

// The user's own keys' metadata, by name, with where each is used. No value
// is ever returned.
export async function listKeys(config: Config): Promise<ListedKey[]> {
  return resources<ListedKey>(
    await authorizedRequest(config, '_user-keys', { method: 'GET' }),
  );
}

// One of the user's own keys, with where it is used, as the listing gives it.
export async function getKey(
  config: Config,
  keyId: string,
): Promise<ListedKey> {
  return resource<ListedKey>(
    await authorizedRequest(config, `_user-keys/${encodeURIComponent(keyId)}`, {
      method: 'GET',
    }),
  );
}

// Adds a key. `anonymous` lets people who aren't signed in use it, with
// optional caps on their calls a day (`anonymousDailyCap`) and a month
// (`anonymousMonthlyCap`); without it, only signed-in people can.
export async function addKey(
  config: Config,
  {
    name,
    entered,
    anonymous = false,
    anonymousDailyCap,
    anonymousMonthlyCap,
  }: {
    name: string;
    entered: KeyValue;
    anonymous?: boolean;
    anonymousDailyCap?: number;
    anonymousMonthlyCap?: number;
  },
): Promise<UserKey> {
  let { ticket } = await mintKeyWriteTicket(config, { action: 'add' });
  return resource<UserKey>(
    await authorizedRequest(config, '_user-keys', {
      body: {
        data: {
          type: 'user-key',
          attributes: {
            name,
            kind: entered.kind,
            ...valueAttributes(entered),
            ...anonymousAttributes(
              anonymous,
              anonymousDailyCap,
              anonymousMonthlyCap,
            ),
          },
        },
        meta: { ticket },
      },
    }),
  );
}

// What an OAuth client is added with beside its secret, as the realm server
// takes it. A `client_credentials` client has no authorization URL.
export interface OAuthClientSettings {
  clientId: string;
  grantType: 'authorization_code' | 'client_credentials';
  authorizeUrl?: string;
  tokenUrl: string;
  scopes?: string;
  tokenAuth: 'client_secret_post' | 'client_secret_basic';
  apiHosts?: string[];
}

// Adds an OAuth client the user registered with a service: its secret is the
// key's value, and its settings go beside it.
export async function addOAuthClient(
  config: Config,
  {
    name,
    secret,
    oauth,
  }: { name: string; secret: string; oauth: OAuthClientSettings },
): Promise<UserKey> {
  let { ticket } = await mintKeyWriteTicket(config, { action: 'add' });
  return resource<UserKey>(
    await authorizedRequest(config, '_user-keys', {
      body: {
        data: {
          type: 'user-key',
          attributes: { name, kind: 'oauth-client', value: secret, oauth },
        },
        meta: { ticket },
      },
    }),
  );
}

// One of the user's keys, as the key listing gives it.
export async function showKey(
  config: Config,
  keyId: string,
): Promise<ListedKey> {
  return resource<ListedKey>(
    await authorizedRequest(config, `_user-keys/${encodeURIComponent(keyId)}`, {
      method: 'GET',
    }),
  );
}

// A key is replaced with a value of its own kind.
export async function replaceKey(
  config: Config,
  { keyId, entered }: { keyId: string; entered: KeyValue },
): Promise<UserKey> {
  let { ticket } = await mintKeyWriteTicket(config, {
    action: 'replace',
    keyId,
  });
  return resource<UserKey>(
    await authorizedRequest(config, `_user-keys/${encodeURIComponent(keyId)}`, {
      method: 'PATCH',
      body: {
        data: {
          type: 'user-key',
          id: keyId,
          attributes: valueAttributes(entered),
        },
        meta: { ticket },
      },
    }),
  );
}

// Sets whether people who aren't signed in may use one of the user's keys,
// and the optional caps on their calls a day and a month. It is the key's
// own setting, whichever realms it is shared into, and needs no ticket: the
// window's session is its owner's. Turning it off clears both caps. Answers
// the key.
export async function setAnonymousUse(
  config: Config,
  {
    keyId,
    anonymous,
    anonymousDailyCap = null,
    anonymousMonthlyCap = null,
  }: {
    keyId: string;
    anonymous: boolean;
    anonymousDailyCap?: number | null;
    anonymousMonthlyCap?: number | null;
  },
): Promise<UserKey> {
  return resource<UserKey>(
    await authorizedRequest(
      config,
      `_user-keys/${encodeURIComponent(keyId)}/anonymous-use`,
      {
        method: 'PUT',
        body: {
          data: {
            type: 'anonymous-use',
            attributes: {
              anonymous,
              anonymousDailyCap: anonymous ? anonymousDailyCap : null,
              anonymousMonthlyCap: anonymous ? anonymousMonthlyCap : null,
            },
          },
        },
      },
    ),
  );
}

export async function deleteKey(
  config: Config,
  { keyId }: { keyId: string },
): Promise<void> {
  let { ticket } = await mintKeyWriteTicket(config, {
    action: 'delete',
    keyId,
  });
  await authorizedRequest(config, `_user-keys/${encodeURIComponent(keyId)}`, {
    method: 'DELETE',
    body: { meta: { ticket } },
  });
}

// A notice the user is owed as a key's owner: a workspace's policy came to
// let people who aren't signed in make calls with one of their shares there.
// `visitors-use` is for a key that allows it, which they now use there;
// `visitors-wanted` for one that doesn't, which the workspace wants them to
// use. `key` is null once the key is deleted.
export interface KeyPolicyNotice {
  id: string;
  realm: string;
  share: string;
  label: string;
  key: string | null;
  policy: string | null;
  savedBy: string | null;
  reason: 'visitors-use' | 'visitors-wanted';
  operations: string[];
  // When the owner declined a `visitors-wanted` request; null otherwise.
  declinedAt: string | null;
  // When this page first listed it; null while it is unread, which the app
  // shows as a badge on the user's avatar.
  readAt: string | null;
  createdAt: string;
}

// The user's notices as a key's owner, newest first.
export async function policyNotices(
  config: Config,
): Promise<KeyPolicyNotice[]> {
  return resources<KeyPolicyNotice>(
    await authorizedRequest(config, '_key-policy-notices', { method: 'GET' }),
  );
}

// Declines a workspace's request that visitors use one of the user's keys.
// The key is unchanged, and visitors there stay refused.
export async function declinePolicyNotice(
  config: Config,
  noticeId: string,
): Promise<void> {
  await authorizedRequest(
    config,
    `_key-policy-notices/${encodeURIComponent(noticeId)}/decline`,
    { method: 'POST' },
  );
}

// Marks the notices this page has shown read, which clears the app's badge
// for them. Only the secure origin's own session may.
export async function markPolicyNoticesRead(
  config: Config,
  noticeIds: string[],
): Promise<void> {
  await authorizedRequest(config, '_key-policy-notices/read', {
    method: 'POST',
    body: {
      data: noticeIds.map((id) => ({ type: 'key-policy-notice', id })),
    },
  });
}

// A notice the user is owed because a share's or personal key's use reached
// a threshold this UTC day or month: `high-water` at the share of the budget
// the platform warns at, `budget` once the budget is used up and calls are
// refused until `periodEndsAt`. It goes to the key's owner (`yours`) and, for
// a share, to each direct writer of its realm. A share's notice names its
// realm; a key's names neither share nor realm. Listed until its period ends.
export interface KeyLimitNotice {
  id: string;
  share: string | null;
  key: string | null;
  realm: string | null;
  label: string;
  yours: boolean;
  period: 'day' | 'month';
  periodEndsAt: string;
  threshold: 'high-water' | 'budget';
  budget: number;
  // When this page first listed it; null while it is unread, which the app
  // counts in the badge on the user's avatar.
  readAt: string | null;
  createdAt: string;
}

// The user's limit notices whose period hasn't ended, newest first.
export async function limitNotices(config: Config): Promise<KeyLimitNotice[]> {
  return resources<KeyLimitNotice>(
    await authorizedRequest(config, '_key-limit-notices', { method: 'GET' }),
  );
}

// A notice the user is owed while an automation waits for key approval on
// them: their key serves operations the automation declares and their
// approval of the automation is missing (`approve`), or no share in the
// automation's workspace has a key for an operation and the user, a realm
// administrator there, can share one (`share-a-key`). One notice per
// automation, naming each operation it asks about and where the operation
// sends. Listed while the automation waits.
export interface KeyApprovalNoticeOperation {
  operation: string;
  targetType: { module: string; name: string };
  destination: string;
  ask: 'approve' | 'share-a-key';
}

export interface KeyApprovalNotice {
  id: string;
  // The automation's card and its workspace, as URLs.
  automation: string;
  realm: string;
  // The automation card's title; null when the card has none.
  title: string | null;
  operations: KeyApprovalNoticeOperation[];
  // When this page first listed it; null while it is unread, which the app
  // counts in the badge on the user's avatar.
  readAt: string | null;
  createdAt: string;
}

// The user's key approval notices, newest first.
export async function approvalNotices(
  config: Config,
): Promise<KeyApprovalNotice[]> {
  return resources<KeyApprovalNotice>(
    await authorizedRequest(config, '_key-approval-notices', { method: 'GET' }),
  );
}

// Marks the key approval notices this page has shown read, which takes them
// out of the app's badge. Only the secure origin's own session may.
export async function markApprovalNoticesRead(
  config: Config,
  noticeIds: string[],
): Promise<void> {
  await authorizedRequest(config, '_key-approval-notices/read', {
    method: 'POST',
    body: {
      data: noticeIds.map((id) => ({ type: 'key-approval-notice', id })),
    },
  });
}

// Marks the limit notices this page has shown read, which takes them out of
// the app's badge. Only the secure origin's own session may.
export async function markLimitNoticesRead(
  config: Config,
  noticeIds: string[],
): Promise<void> {
  await authorizedRequest(config, '_key-limit-notices/read', {
    method: 'POST',
    body: {
      data: noticeIds.map((id) => ({ type: 'key-limit-notice', id })),
    },
  });
}

// The shares holding one of the user's keys: those deleting it suspends.
export async function sharesOfKey(
  config: Config,
  keyId: string,
): Promise<KeyShare[]> {
  return resources<KeyShare>(
    await authorizedRequest(
      config,
      `_key-shares?key=${encodeURIComponent(keyId)}`,
      { method: 'GET' },
    ),
  );
}

// Takes one of the user's own shares out of its realm. Withdrawing one's own
// key needs no ticket.
export async function unshare(config: Config, shareId: string): Promise<void> {
  await authorizedRequest(
    config,
    `_key-shares/${encodeURIComponent(shareId)}`,
    {
      method: 'DELETE',
    },
  );
}

// A realm's shares, for one of its direct writers.
export async function realmShares(
  config: Config,
  realm: string,
): Promise<KeyShare[]> {
  return resources<KeyShare>(
    await authorizedRequest(
      config,
      `_key-shares?realm=${encodeURIComponent(realm)}`,
      { method: 'GET' },
    ),
  );
}

// Shares a key into a realm. Who can use it there is the realm's policy's to
// say, and whether people who aren't signed in may is the key's own setting
// (`setAnonymousUse`): a realm whose policy lets them make a call that sends a
// shared key takes only a key that allows them.
export async function shareKey(
  config: Config,
  { keyId, realm, label }: { keyId: string; realm: string; label: string },
): Promise<KeyShare> {
  let { ticket } = await mintKeyWriteTicket(config, {
    action: 'share',
    keyId,
    realm,
  });
  return resource<KeyShare>(
    await authorizedRequest(config, '_key-shares', {
      body: {
        data: {
          type: 'key-share',
          attributes: { realm, keyId, label },
        },
        meta: { ticket },
      },
    }),
  );
}

export async function swapKey(
  config: Config,
  { keyId, shareId }: { keyId: string; shareId: string },
): Promise<KeyShare> {
  let { ticket } = await mintKeyWriteTicket(config, {
    action: 'swap',
    keyId,
    shareId,
  });
  return resource<KeyShare>(
    await authorizedRequest(
      config,
      `_key-shares/${encodeURIComponent(shareId)}/swap`,
      {
        body: {
          data: { type: 'key-share', attributes: { keyId } },
          meta: { ticket },
        },
      },
    ),
  );
}

// Lifts a suspension a realm administrator made on a share, putting the
// share's own key back into use. A share suspended for another reason (its
// owner lost write, or deleted the key) only takes another key (`swapKey`).
export async function resumeShare(
  config: Config,
  { shareId }: { shareId: string },
): Promise<KeyShare> {
  let { ticket } = await mintKeyWriteTicket(config, {
    action: 'resume',
    shareId,
  });
  return resource<KeyShare>(
    await authorizedRequest(
      config,
      `_key-shares/${encodeURIComponent(shareId)}/resume`,
      { body: { meta: { ticket } } },
    ),
  );
}

// What the window was opened for, as the realm server describes it: the
// realm (its name, and whether the user is one of its direct writers), and
// for a target, the card definition and the operation, with where that
// operation sends a key. `request` is `{ realm?, target?, operation?,
// bindings? }`; with `bindings`, each of the operation's slots says what is
// bound to it.
export async function windowContext(
  config: Config,
  request: WindowContextRequest,
): Promise<WindowContext> {
  let json = await authorizedRequest(config, '_secure-window/context', {
    body: { data: { type: 'secure-window-context', attributes: request } },
  });
  return json.data.attributes as WindowContext;
}

// The realms the user is a direct writer of, by name: where they may share a
// key.
export async function writableRealms(
  config: Config,
): Promise<{ url: string; name: string }[]> {
  let json = await authorizedRequest(config, '_secure-window/realms', {
    method: 'GET',
  });
  return (json.data ?? []).map(
    ({ id, attributes }: { id: string; attributes: { name: string } }) => ({
      url: id,
      name: attributes.name,
    }),
  );
}

// How connect mode names a client back to the realm server.
export type OAuthClientRef =
  | { kind: 'own'; keyId: string }
  | { kind: 'share'; shareId: string }
  | { kind: 'platform'; clientId: string };

// A client the user may connect an account through: whose it is, its label,
// the host its sign-in page is on, and the permissions (scopes, space
// separated) it asks for. Never its secret or its owner.
export interface ConnectableClient {
  ref: OAuthClientRef;
  kind: OAuthClientKind;
  label: string;
  clientId: string;
  scopes: string;
  apiHosts: string[];
  authorizeHost: string;
}

// The clients the user may connect through: the platform's, those shared into
// `realm` and their own, only those serving `destination` when it is given.
// With `reconnect`, only the client that connection signs in through.
export async function connectableClients(
  config: Config,
  {
    realm,
    destination,
    reconnect,
  }: { realm?: string; destination?: string; reconnect?: string },
): Promise<ConnectableClient[]> {
  let query = new URLSearchParams();
  if (reconnect) {
    query.set('reconnect', reconnect);
  }
  if (realm) {
    query.set('realm', realm);
  }
  if (destination) {
    query.set('destination', destination);
  }
  let search = query.size > 0 ? `?${query}` : '';
  let json = await authorizedRequest(config, `_oauth/clients${search}`, {
    method: 'GET',
  });
  return (json.data ?? []).map(
    ({ attributes }: { attributes: ConnectableClient }) => attributes,
  );
}

// Starts signing in to a service through `client`: a new connection under
// `name`, with a ticket to add a key, or `reconnect`, an existing connection
// signed in again, with a ticket to replace that key. Answers with the
// service's authorization page to send the window to.
export async function startConnect(
  config: Config,
  request:
    | { client: OAuthClientRef; name: string }
    | { client: OAuthClientRef; reconnect: string },
): Promise<{ authorizeUrl: string; expiresAt: string }> {
  let { ticket } = await mintKeyWriteTicket(
    config,
    'reconnect' in request
      ? { action: 'replace', keyId: request.reconnect }
      : { action: 'add' },
  );
  let json = await authorizedRequest(config, '_oauth/connections', {
    body: {
      data: { type: 'oauth-connect', attributes: request },
      meta: { ticket },
    },
  });
  return json.data.attributes;
}

// Finishes a sign-in the service sent back, with the `state` and `code` the
// realm server's callback handed this window in its fragment. The realm
// server finishes it only for the user who started it. Answers the
// connection's id, or why it failed.
export async function completeConnect(
  config: Config,
  { state, code }: { state: string; code: string },
): Promise<{ connected?: string; error?: string }> {
  let json = await authorizedRequest(config, '_oauth/connections/complete', {
    body: {
      data: { type: 'oauth-callback', attributes: { state, code } },
    },
  });
  return json.data.attributes;
}

// A request as an approval records it, for a person to read: where it goes,
// what it sends, and where the key goes in it. Templates keep the markers a
// value filled at invocation stands for.
export interface RequestSnapshot {
  destination: string;
  method: string;
  pathTemplate: string;
  headersTemplate: string;
  placement: string;
  placementName: string;
  transform: string | null;
  bodyTemplate: string | null;
}

// Why a slot needs approving: `new`, never approved or no longer usable;
// `changed`, its request changed since it was approved; `automations-only`,
// approved and unchanged, but for automations only (answered only when the
// batch is asked for with `interactive`); `automation`, approved and
// unchanged, but not yet for the automation an automation's batch is for.
export type BatchSlotStatus =
  | 'new'
  | 'changed'
  | 'automations-only'
  | 'automation';

// One credential slot of an operation in a batch: why it needs approving, the
// request it would approve and its fingerprint, and what it was last approved
// with.
export interface BatchSlot {
  // The slot's choice: its token, or in an automation's batch, which spans
  // card definitions, `<n>.<token>`, so each definition's slots are chosen
  // apart. `token` is then the slot's own token, which an approval names,
  // and `card` the definition's display name.
  slot: string;
  token?: string;
  card?: string;
  key: 'userKey' | 'apiKey';
  status: BatchSlotStatus;
  snapshot: RequestSnapshot;
  fingerprint: string;
  approved?: {
    snapshot: RequestSnapshot;
    keyId: string | null;
    shareId: string | null;
    interactive: boolean;
  };
}

export interface BatchOperation {
  name: string;
  // In an automation's batch, which spans card definitions: the definition
  // the operation is on, and the key the batch names the operation by.
  card?: { name: string; module: string; exportName: string };
  key?: string;
  label: string;
  method: string;
  path: string;
  instance: string | null;
  status: BatchSlotStatus;
  slots: BatchSlot[];
  // Whether the realm's policy opens it to people who aren't signed in, who
  // are then served through a share whose key allows them.
  openToAnonymous: boolean;
}

// A key a slot can take, or a share of the user's in the realm, with the
// batch's destinations its grants already cover.
export interface BatchKey {
  id: string;
  name: string;
  kind: string;
  state: string;
  covers: string[];
}
// A share also says whether any of its bindings allows interactive use yet,
// and the daily budget in force: a share's first interactive approval names
// its daily budget.
export interface BatchShare {
  id: string;
  label: string;
  keyId: string;
  keyName: string;
  keyKind: string;
  covers: string[];
  interactive: boolean;
  dailyBudget: number;
  // Whether the share's key lets people who aren't signed in use it, and the
  // key's optional caps on their calls a day and a month, counted across
  // every realm the key is shared into. The share's budgets bound them too.
  anonymous: boolean;
  anonymousDailyCap: number | null;
  anonymousMonthlyCap: number | null;
}

// Every operation on one card definition, in one realm, that needs the user's
// approval, grouped by where it sends, as the realm server reads them now.
export interface ApprovalBatch {
  realm: { url: string; name: string };
  card: { name: string; module: string; exportName: string };
  instance: string | null;
  review: boolean;
  // An automation's batch for one automation: the automation card, and the
  // version of the automation shown, which the confirmation names back.
  automation?: { id: string; version: string };
  // An automation's batch, for one automation or several: each automation
  // the confirmation approves, and what changed across them since the user
  // last approved them, with the digest the confirmation names back and the
  // short code the page shows beside Approve.
  automations?: BatchAutomation[];
  changes?: BatchChanges;
  groups: { destination: DestinationDisplay; operations: BatchOperation[] }[];
  // Operations left for after this confirmation, which takes at most so many
  // slots.
  remaining: number;
  // Operations approved for automations only that didn't fit either, in a batch
  // asked with `interactive`.
  remainingAutomationsOnly: number;
  keys: BatchKey[];
  shares: BatchShare[];
  // The ids of the keys (for a `userKey` slot) or shares (for an `apiKey`
  // one) that can fill each slot token in every operation of the batch that
  // sends it, as the realm server decides, by use: for `automations`, without
  // the operations approved for automations only. Asked with `operations`, only
  // those operations count, and a slot none of them sends isn't named. The
  // page offers only these.
  fillers: BatchFillers;
}

export interface VersionChanges {
  first: boolean;
  payer: boolean;
  operations: { added: string[]; removed: string[] };
  webhooks: { added: string[]; removed: string[] };
  raisedCaps: RaisedCap[];
  script: boolean;
  params: string[];
}

export interface RaisedCap {
  cap: string;
  from: number | null;
  to: number | null;
}

export interface BatchAutomation {
  id: string;
  title: string | null;
  version: string;
  changes: VersionChanges;
  // Each of the automation's caps, which approving binds as ceilings, as the
  // realm server words it, beside the ceiling the approval it replaces
  // recorded.
  limits: AutomationLimit[];
}

export interface AutomationLimit {
  cap: string;
  label: string;
  value: number | null;
  text: string;
  approved?: { value: number | null; text: string };
  raised: boolean;
}

// Across the automations of a batch: how many are approved for the first
// time, changed payer or changed script, and each other change once.
export interface BatchChanges {
  first: number;
  payer: number;
  operations: { added: string[]; removed: string[] };
  webhooks: { added: string[]; removed: string[] };
  raisedCaps: RaisedCap[];
  script: number;
  params: string[];
  // The summary as the realm server words it, for every surface alike.
  lines: string[];
  digest: string;
  code: string;
}

export type BatchFillers = Record<
  'interactive' | 'automations',
  Record<string, string[]>
>;

export async function approvalBatch(
  config: Config,
  request:
    | {
        target: NonNullable<WindowContextRequest['target']>;
        review: boolean;
        // Also answer operations approved for automations only.
        interactive?: boolean;
        // The operations an approval covers, by name, when it covers only
        // some of the batch's: `fillers` then weigh only these. The batch
        // still holds every operation.
        operations?: string[];
      }
    // An automation's batch: every key approval the switched-on automation
    // (its card) is missing that the user can give. `operations` names
    // operations by their `key`.
    | { automation: string; operations?: string[] }
    // Several automations' batch, all in one workspace, shown and approved
    // together.
    | { automations: string[]; operations?: string[] },
): Promise<ApprovalBatch> {
  let json = await authorizedRequest(config, '_key-bindings/batch', {
    body: { data: { type: 'key-binding-batch', attributes: request } },
  });
  return json.data.attributes as ApprovalBatch;
}

// One operation of a confirmation: what fills each of its slots, with the
// fingerprint of the request the user was shown, and the destination they
// were shown it going to.
export interface OperationApproval {
  codeRef: { module: string; name: string };
  operation: string;
  instance?: string;
  expectedDestination: string;
  slots: Record<
    string,
    { keyId?: string; shareId?: string; expectedFingerprint: string }
  >;
}

// One confirmation: writes any grant a chosen key lacks for where an
// operation sends, then a binding per operation and slot, in one batch. No
// ticket: approving takes the window's own session. With `interactive`, the
// bindings also serve a card opened in the browser, the AI assistant and the
// CLI; `dailyBudgets` sets the daily budget of each share named, which a
// share's first interactive approval must.
export async function approveOperations(
  config: Config,
  {
    realm,
    operations,
    interactive = false,
    dailyBudgets,
    automation,
    automations,
    changes,
  }: {
    realm: string;
    operations: OperationApproval[];
    interactive?: boolean;
    dailyBudgets?: Record<string, number>;
    // The automation the approval is for, and the version of it shown: the
    // realm server records the approval for that automation, and refuses
    // the confirmation when the automation changed since.
    automation?: { id: string; version: string };
    // Several automations the approval is for, each with the version shown,
    // and the digest of the summary of their changes the page showed: the
    // realm server refuses the confirmation when either has changed since.
    automations?: { id: string; version: string }[];
    changes?: string;
  },
): Promise<void> {
  await authorizedRequest(config, '_key-bindings', {
    body: {
      data: {
        type: 'key-binding-approval',
        attributes: {
          realm,
          operations,
          ...(interactive ? { interactive: true } : {}),
          ...(dailyBudgets && Object.keys(dailyBudgets).length > 0
            ? { dailyBudgets }
            : {}),
          ...(automations
            ? { automations, ...(changes ? { changes } : {}) }
            : automation
              ? { automation, ...(changes ? { changes } : {}) }
              : {}),
        },
      },
    },
  });
}

// One of the user's approvals: an operation in a realm, a slot it fills, and
// the grant it sends under. It is named as the approve page names it: by its
// operation's label and its card's display name, or, for a card the user
// can't read, by the operation's name split into words and the card's export
// name.
export interface KeyBinding {
  id: string;
  realm: string;
  type: { module: string; name: string };
  operation: string;
  operationLabel: string;
  cardName: string;
  instance: string | null;
  slot: string;
  keyId: string | null;
  shareId: string | null;
  grantId: string | null;
  state: 'active' | 'needs-reapproval' | 'suspended';
}

export async function listBindings(config: Config): Promise<KeyBinding[]> {
  return resources<KeyBinding>(
    await authorizedRequest(config, '_key-bindings', { method: 'GET' }),
  );
}

// Removes one of the user's grants, revoking every approval that sends under
// it, in every realm.
export async function removeGrant(
  config: Config,
  grantId: string,
): Promise<void> {
  await authorizedRequest(
    config,
    `_user-key-grants/${encodeURIComponent(grantId)}`,
    { method: 'DELETE' },
  );
}

// The realms the user can read by a permission of their own, by name: where
// they may approve a card's requests.
export async function readableRealms(
  config: Config,
): Promise<{ url: string; name: string }[]> {
  let json = await authorizedRequest(
    config,
    '_secure-window/realms?access=read',
    { method: 'GET' },
  );
  return (json.data ?? []).map(
    ({ id, attributes }: { id: string; attributes: { name: string } }) => ({
      url: id,
      name: attributes.name,
    }),
  );
}

// The card definitions used in a realm that send the user's own key in a
// request, by name, or with `slot: 'apiKey'` those that send the realm's key,
// which a share there is approved for. With `key`, only those that key can
// fill: of a kind the request takes, at a destination its credential is good
// at.
export async function realmCardsWithRequests(
  config: Config,
  realm: string,
  { slot = 'userKey', key }: { slot?: 'userKey' | 'apiKey'; key?: string } = {},
): Promise<{ module: string; name: string; displayName: string }[]> {
  let json = await authorizedRequest(config, '_secure-window/cards', {
    body: {
      data: {
        type: 'secure-window-cards',
        attributes: {
          realm,
          ...(slot === 'userKey' ? {} : { slot }),
          ...(key === undefined ? {} : { key }),
        },
      },
    },
  });
  return (json.data ?? []).map(
    ({
      attributes,
    }: {
      attributes: { module: string; name: string; displayName: string };
    }) => attributes,
  );
}

export type KeyLimitName =
  | 'rateBurst'
  | 'rateRefillPerMinute'
  | 'dailyBudget'
  | 'monthlyBudget';

// How much of a key anyone may spend: a burst of calls per caller, refilled
// at a steady rate, and the calls the key or share serves in one UTC day and
// month across every caller. The realm server fills in the platform's default
// for any its owner left unset; `set` holds each as the owner set it, null
// where they didn't, and `defaults` what an unset one takes. An unset monthly
// budget is `monthlyBudgetDays` of the daily budget in force, so it follows
// the daily budget; one the owner set stays put when the daily budget changes.
export type KeyLimits = Record<KeyLimitName, number> & {
  set: Record<KeyLimitName, number | null>;
  defaults: {
    rateBurst: number;
    rateRefillPerMinute: number;
    dailyBudget: number;
    monthlyBudgetDays: number;
  };
};

// A limit to change, or null to go back to the platform's default.
export type KeyLimitChanges = Partial<Record<KeyLimitName, number | null>>;

// Where a key may be sent, as its usage lists it, and whether the service
// there rejected it (`rejected`) or last refused a request (`lastForbiddenAt`).
export interface UsageGrant {
  id: string;
  destination: string;
  state: 'active' | 'rejected';
  rejectedAt: string | null;
  lastForbiddenAt: string | null;
}

// A key's or a share's use: what it spent against its budgets this UTC day
// and month, and since the start of the month every call, the last one and by
// whom, the callers who used it most, the calls refused by reason, and the
// service's answers by status.
export interface KeyUsage {
  limits: KeyLimits;
  budgets: Record<
    'day' | 'month',
    { used: number; budget: number; resetsAt: string }
  >;
  since: string;
  calls: number;
  lastUse: {
    at: string;
    caller: string | null;
    // The caller is someone the user isn't shown.
    withheld?: true;
    operation: string;
    outcome: 'sent' | 'refused' | 'failed';
  } | null;
  topCallers: { caller: string | null; calls: number; withheld?: true }[];
  refusals: { code: string; count: number }[];
  vendorOutcomes: {
    status: number;
    count: number;
    outcome?: 'vendor-forbidden';
  }[];
  // For a share, where its calls this month were made: its own realm, and each
  // site published from it (`published`). Empty for a personal key.
  realms: { realm: string; calls: number; published?: true }[];
  grants: UsageGrant[];
  canEditLimits: boolean;
}

function usageOf(json: { data: Resource }): KeyUsage {
  return json.data.attributes as unknown as KeyUsage;
}

export async function keyUsage(
  config: Config,
  keyId: string,
): Promise<KeyUsage> {
  return usageOf(
    await authorizedRequest(
      config,
      `_user-keys/${encodeURIComponent(keyId)}/usage`,
      { method: 'GET' },
    ),
  );
}

export async function shareUsage(
  config: Config,
  shareId: string,
): Promise<KeyUsage> {
  return usageOf(
    await authorizedRequest(
      config,
      `_key-shares/${encodeURIComponent(shareId)}/usage`,
      { method: 'GET' },
    ),
  );
}

function limitsBody(changes: KeyLimitChanges) {
  return { data: { type: 'key-limits', attributes: changes } };
}

// Changes one of the user's own keys' limits, answering the limits in force.
// Only the window's session may: the realm server refuses the app's.
export async function setKeyLimits(
  config: Config,
  keyId: string,
  changes: KeyLimitChanges,
): Promise<KeyLimits> {
  return usageOf(
    await authorizedRequest(
      config,
      `_user-keys/${encodeURIComponent(keyId)}/limits`,
      { method: 'PUT', body: limitsBody(changes) },
    ),
  ) as unknown as KeyLimits;
}

// Changes the limits of a share of one of the user's keys.
export async function setShareLimits(
  config: Config,
  shareId: string,
  changes: KeyLimitChanges,
): Promise<KeyLimits> {
  return usageOf(
    await authorizedRequest(
      config,
      `_key-shares/${encodeURIComponent(shareId)}/limits`,
      { method: 'PUT', body: limitsBody(changes) },
    ),
  ) as unknown as KeyLimits;
}
