// The realm server's clearance for a request that names several realms: for
// a requester and the realms it named, which it reads outright, which it
// reaches only through their policy, and which serve it nothing; or a
// refusal. The realm server's Clear seeks it for a `realms` target
// (`clearRealms`), and the federated endpoints not yet served from a
// procedure seek it through `multiRealmAuthorization` (`authorizeRealms`). It
// sends no request and reads no response, so a caller in process can seek it
// too.
//
// It is a different check from a realm's own. It judges readability by the
// caller's own rows, a published copy's, and the `*` and `users` rows a realm
// shares with callers, as `effectiveRealmPermissions` judges them (ADR 004
// §1.4); it filters archived realms out; and it matches no permission claim.
// A realm still judges each request it receives by itself.

import {
  archivedRealmURLs,
  ensureTrailingSlash,
  fetchUserPermissions,
  param,
  query,
  separatedByCommas,
  userExists,
  type AnonymousCaller,
  type DBAdapter,
  type Expression,
} from '@cardstack/runtime-common';
import { AuthenticationErrorMessages } from '@cardstack/runtime-common/router';
import {
  searchPrincipal,
  type SearchPrincipal,
} from '@cardstack/runtime-common/card-operations';
import { isUserOfMatrixServer } from '@cardstack/runtime-common/matrix-server-name';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  buildReadableRealms,
  getPublishedRealmURLs,
} from '../utils/realm-readability.ts';

// What becomes of a realm a signed-in caller may not read. `refuse` refuses
// the whole request. `carry` passes the realm on as scoped, for an endpoint
// where a realm's policy can admit a caller its ACL did not, so that each
// realm answers for itself rather than any one of them answering for the
// rest.
export type UnreadableRealms = 'refuse' | 'carry';

// Asks each of the given realms whether its policy admits a caller who isn't
// signed in, answering with the caller each admitted.
export type AdmitAnonymous = (
  realms: string[],
) => Promise<Map<string, AnonymousCaller>>;

// The facts clearance may ask for.
export interface RealmsClearanceHost {
  dbAdapter: DBAdapter;
  // The paired homeserver's name: a realm's `users` row admits only a user
  // of it with a Boxel account.
  matrixServerName: string;
  // Supplied only where a realm's answer could open something to a caller
  // who isn't signed in: on an endpoint that carries unreadable realms, for a
  // payload a policy could open. Absent, no realm admits anyone.
  admitAnonymous?: AdmitAnonymous;
}

// What clearance grants: the three lists partition the realms the request
// named, in the order it named them.
export interface RealmsClearance {
  requester: Requester;
  // The realms the caller reads outright. A policy is never consulted for
  // one: a policy widens what the ACL refused and has nothing to add to what
  // it allowed.
  readable: string[];
  // The realms the caller may not read, each reached only through its own
  // policy, contributing rows only where a grant admits this caller. Empty
  // for a realm-authority requester, which is a render: what it renders is
  // served to every viewer, so it reads what the ACL grants it and no more.
  scoped: string[];
  // The realms nothing is served from: an archived realm, which is sealed
  // whatever its policy says; a realm a render cannot read; a realm a command
  // session's command wasn't given and that not everyone may read; a realm
  // whose policy admitted no caller who isn't signed in.
  failed: string[];
  // Who the request's credential was verified for, where it carried one.
  principal?: SearchPrincipal;
  // For a request that carried no credential, the caller each scoped realm
  // admitted, which counts the search against that caller's budget.
  anonymousCallers?: Map<string, AnonymousCaller>;
}

// A request that carried no credential and named realms it can't read, on an
// endpoint that carries them, whose realms have not yet been asked whether
// their policy admits it. Clear stops here (ADR 056 §1.5): asking a realm's
// policy is the work's, which finishes the clearance with
// `admitAnonymousCallers`.
export interface AnonymousPending {
  anonymousPending: true;
  requester: Requester;
  // The realms the request named, in its order.
  realms: string[];
  // The ones anyone may read.
  readable: string[];
  // The ones the caller would have to authenticate for, in the order named,
  // which a refusal names.
  requiring: string[];
  // The ones among those that are not archived: the only realms a policy
  // may be asked about.
  askable: string[];
}

export function isAnonymousPending(
  value: RealmsClearance | AnonymousPending,
): value is AnonymousPending {
  return 'anonymousPending' in value;
}

export async function authorizeRealms(
  requester: Requester,
  realms: string[],
  host: RealmsClearanceHost,
  { unreadableRealms = 'refuse' }: { unreadableRealms?: UnreadableRealms } = {},
): Promise<RealmsClearance | Refusal> {
  let cleared = await clearRealms(requester, realms, host, {
    unreadableRealms,
    deferAnonymousAdmission:
      unreadableRealms === 'carry' && !!host.admitAnonymous,
  });
  if (isRefusal(cleared) || !isAnonymousPending(cleared)) {
    return cleared;
  }
  return admitAnonymousCallers(
    cleared,
    await host.admitAnonymous!(cleared.askable),
  );
}

// `authorizeRealms` up to the point where a realm's policy would be asked:
// with `deferAnonymousAdmission`, a request that carried no credential and
// named realms it can't read is not refused or scoped here, but answered as
// `AnonymousPending`, for the work to ask those realms and finish with
// `admitAnonymousCallers`. This is the realm server's Clear step for a
// `realms` target, which asks no realm's policy (ADR 056 §1.5).
export async function clearRealms(
  requester: Requester,
  realms: string[],
  host: RealmsClearanceHost,
  {
    unreadableRealms = 'refuse',
    deferAnonymousAdmission = false,
  }: {
    unreadableRealms?: UnreadableRealms;
    deferAnonymousAdmission?: boolean;
  } = {},
): Promise<RealmsClearance | AnonymousPending | Refusal> {
  let { dbAdapter } = host;
  let publishedRealmURLs = await getPublishedRealmURLs(dbAdapter, realms);
  let readableRealms: Set<string>;
  // Realms the credential itself keeps from its user: none is a policy's to
  // admit.
  let outsideCredential = new Set<string>();
  let principal: SearchPrincipal | undefined;

  if (requester.kind === 'anonymous') {
    let publicPermissions = await fetchUserPermissions(dbAdapter, {
      userId: '*',
      onlyOwnRealms: false,
    });
    readableRealms = buildReadableRealms(publicPermissions, publishedRealmURLs);
    // A request that named nobody is told to say who it is rather than
    // answered for nobody. A policy grants by who is asking, so such a
    // request is judged only by the grants that opt in to callers who aren't
    // signed in: each realm whose policy opens the request to them, and that
    // doesn't refuse the caller's address, is reached through its policy,
    // and the rest serve nothing, as they would for a signed-in caller. A
    // request no realm admits is refused, which is why this refuses where a
    // signed-in caller without permission does not.
    let realmsRequiringAuth = realms.filter(
      (realmURL) => !readableRealms.has(realmURL),
    );
    if (realmsRequiringAuth.length > 0) {
      if (unreadableRealms === 'carry' && deferAnonymousAdmission) {
        return {
          anonymousPending: true,
          requester,
          realms,
          readable: realms.filter((realmURL) => readableRealms.has(realmURL)),
          requiring: realmsRequiringAuth,
          askable: await notArchived(dbAdapter, realmsRequiringAuth),
        };
      }
      return anonymousRefusal(requester, realmsRequiringAuth);
    }
  } else if (requester.kind === 'user') {
    let { bearer, limits } = requester;
    // A credential good for one realm authenticates here for that realm
    // alone: naming any other refuses the request as a credential that does
    // not belong there, whatever its user may read in it. A realm anyone may
    // read answers without a credential, and this refuses it all the same.
    if (
      limits.boundRealm !== undefined &&
      realms.some((realmURL) => realmURL !== limits.boundRealm)
    ) {
      return {
        refusal: true,
        kind: 'final',
        reason: { code: 'authentication-required' },
        requester,
        effectiveUser: bearer,
        message: AuthenticationErrorMessages.TokenInvalid,
      };
    }
    principal = searchPrincipal(bearer, limits.realmAuthority);
    let permissionsForAllRealms = await fetchUserPermissions(dbAdapter, {
      userId: bearer,
      onlyOwnRealms: false,
      includePublicRealms: true,
    });
    readableRealms = buildReadableRealms(
      permissionsForAllRealms,
      publishedRealmURLs,
    );
    // The readability above is built from the caller's own rows and, for a
    // realm they have no row of their own on, its `*` row. A realm judges a
    // caller by the union of their row, its `*` row, and its `users` row for
    // any caller of the paired homeserver with a Boxel account, so each
    // realm still unreadable is judged here by the rows it shares with
    // callers, as the realm judges it.
    let unauthorizedRealms = realms.filter(
      (realmURL) => !readableRealms.has(realmURL),
    );
    for (let realmURL of await realmsReadableThroughSharedGrants(
      host,
      unauthorizedRealms,
      principal,
    )) {
      readableRealms.add(realmURL);
    }
    unauthorizedRealms = unauthorizedRealms.filter(
      (realmURL) => !readableRealms.has(realmURL),
    );
    // A command session reads as its user only in the realms its command was
    // given. Any other realm it reads as a caller who isn't signed in would:
    // one anyone may read, and no other, since a policy admits by who is
    // asking and the session is not its user's to present there.
    if (limits.commandRealms) {
      let given = new Set(limits.commandRealms);
      let outside = realms.filter((realmURL) => !given.has(realmURL));
      if (outside.length > 0) {
        let readableByAnyone = buildReadableRealms(
          await fetchUserPermissions(dbAdapter, {
            userId: '*',
            onlyOwnRealms: false,
          }),
          publishedRealmURLs,
        );
        for (let realmURL of outside) {
          if (readableByAnyone.has(realmURL)) {
            continue;
          }
          outsideCredential.add(realmURL);
          readableRealms.delete(realmURL);
          if (!unauthorizedRealms.includes(realmURL)) {
            unauthorizedRealms.push(realmURL);
          }
        }
      }
    }
    // A delegated session is never a policy's to admit. Its user reads the
    // realm it is bound to outright, or the session is refused, as the realm
    // refuses a delegated session whose user no longer reads it, so no realm
    // is ever scoped for it.
    if (requester.via === 'delegated' && unauthorizedRealms.length > 0) {
      return {
        refusal: true,
        kind: 'final',
        reason: { code: 'authentication-required' },
        requester,
        effectiveUser: bearer,
        message: AuthenticationErrorMessages.PermissionMismatch,
      };
    }
    if (unreadableRealms === 'refuse' && unauthorizedRealms.length > 0) {
      return {
        refusal: true,
        kind: 'insufficient',
        reason: { code: 'forbidden' },
        requester,
        effectiveUser: bearer,
        message: `Insufficient permissions to read realms: ${unauthorizedRealms.join(
          ', ',
        )}`,
      };
    }
  } else {
    // A run token, a realm-internal dispatch and a credential that failed
    // where failing is not final never reach the federated endpoints: each
    // is verified elsewhere, and a failed credential is refused before this
    // is asked. None reads anything here.
    return {
      refusal: true,
      kind: 'final',
      reason: { code: 'authentication-required' },
      requester,
      message: AuthenticationErrorMessages.TokenInvalid,
    };
  }

  // A realm the caller may not read is scoped rather than refused. Its rows
  // are then whatever its own policy grants this caller, which is commonly
  // none, and a realm contributing no rows does not refuse the realms
  // alongside it. A signed-in caller therefore never has one realm's
  // permissions decide the answer for another's.
  //
  // An archived realm is not scoped. Archiving a realm is what takes every
  // caller's permission on it away, so it is unreadable to everyone, and it
  // stays sealed whatever its policy says: nothing is served from an
  // archived realm to anyone.
  //
  // Nor is any realm a realm-authority requester cannot read: no policy is
  // asked about a render, and a realm it cannot read serves it nothing, as
  // an archived realm serves nothing to anyone.
  let readable = realms.filter((realmURL) => readableRealms.has(realmURL));
  let unreadable = realms.filter((realmURL) => !readableRealms.has(realmURL));
  let scoped: string[] = [];
  if (principal?.kind !== 'realm-authority') {
    let archived = await archivedRealmURLs(dbAdapter, unreadable);
    scoped = unreadable.filter(
      (realmURL) => !archived.has(realmURL) && !outsideCredential.has(realmURL),
    );
  }
  let failed = unreadable.filter((realmURL) => !scoped.includes(realmURL));

  return {
    requester,
    readable,
    scoped,
    failed,
    ...(principal === undefined ? {} : { principal }),
  };
}

// Finishes a clearance Clear left pending for a request that carried no
// credential, once the realms it could be asked about have said which admit
// it (`admitted`, by realm, with the caller each admitted). Each realm that
// admitted the request is scoped; nothing is served from the rest. A request
// no realm admitted is told to authenticate, naming every realm it can't
// read, as `authorizeRealms` tells it.
export function admitAnonymousCallers(
  pending: AnonymousPending,
  admitted: Map<string, AnonymousCaller>,
): RealmsClearance | Refusal {
  let { requester, realms, readable, requiring, askable } = pending;
  if (admitted.size === 0) {
    return anonymousRefusal(requester, requiring);
  }
  let read = new Set(readable);
  let scoped = realms.filter(
    (realmURL) =>
      !read.has(realmURL) &&
      askable.includes(realmURL) &&
      admitted.has(realmURL),
  );
  return {
    requester,
    readable: realms.filter((realmURL) => read.has(realmURL)),
    scoped,
    failed: realms.filter(
      (realmURL) => !read.has(realmURL) && !scoped.includes(realmURL),
    ),
    anonymousCallers: admitted,
  };
}

function anonymousRefusal(requester: Requester, requiring: string[]): Refusal {
  return {
    refusal: true,
    kind: 'unauthenticated',
    reason: { code: 'authentication-required' },
    requester,
    message: `Authorization required for realms: ${requiring.join(', ')}`,
  };
}

// The realms among `urls` that are not archived. An archived realm is
// sealed and serves no rows to anyone, so it is never asked to admit anyone.
async function notArchived(
  dbAdapter: DBAdapter,
  urls: string[],
): Promise<string[]> {
  let archived = await archivedRealmURLs(dbAdapter, urls);
  return urls.filter((url) => !archived.has(url));
}

// The realms among `urls` that let `principal` read them through a row they
// share with callers rather than through a row of the caller's own: their
// `*` row, which lets anyone read, or their `users` row, which lets any
// caller of the paired homeserver with a Boxel account read, judged as
// `effectiveRealmPermissions` judges it (ADR 004 §1.4).
//
// The `users` row is a user's alone. A realm-authority principal is a
// render, and what it renders is served to every viewer, signed in or not,
// so it reads only what the realm's ACL grants it by name or grants
// everyone.
//
// The user's account is looked up in the realm server's `users` table (see
// `accountCheck`), and only when one of the realms carries a `users` row,
// once however many do, so a request naming none costs no query. A session
// alone is not taken as proof of an account: a token signed with the realm
// secret seed can name any user, and the realm judges the same token by the
// same table. An archived realm is sealed, and lets no one read it.
async function realmsReadableThroughSharedGrants(
  { dbAdapter, matrixServerName }: RealmsClearanceHost,
  urls: string[],
  principal: SearchPrincipal | undefined,
): Promise<string[]> {
  if (urls.length === 0) {
    return [];
  }
  let rows = (await query(dbAdapter, [
    `SELECT realm_url, username FROM realm_user_permissions
     WHERE username IN ('*', 'users') AND read = true
     AND realm_url NOT IN (SELECT url FROM realm_metadata WHERE archived_at IS NOT NULL)
     AND realm_url IN (`,
    ...separatedByCommas(urls.map((url) => [param(url)])),
    ')',
  ] as Expression)) as { realm_url: string; username: string }[];
  let readable = new Set(
    rows
      .filter(({ username }) => username === '*')
      .map(({ realm_url }) => ensureTrailingSlash(realm_url)),
  );
  let readableToUsers = rows
    .filter(({ username }) => username === 'users')
    .map(({ realm_url }) => ensureTrailingSlash(realm_url))
    .filter((realmURL) => !readable.has(realmURL));
  if (
    readableToUsers.length > 0 &&
    principal?.kind === 'user' &&
    isUserOfMatrixServer(principal.user, matrixServerName) &&
    (await userExists(dbAdapter, principal.user))
  ) {
    for (let realmURL of readableToUsers) {
      readable.add(realmURL);
    }
  }
  return [...readable];
}
