// A realm's host URLs, as procedures: listing them (`listHostURLs`), asking
// whether the realm can be mounted (`checkHostURLHomePage`), mounting,
// updating and unmounting one (`mountHostURL`, `updateHostURL`,
// `unmountHostURL`), and taking over the address of a site the realm
// published with v1 (`takeOverLegacyAddress`), whose files it keeps as a
// workspace. The work of `/_host-urls`,
// which the routes' adapters (`handlers/handle-host-urls.ts`) and any caller
// in the process call alike.
//
// Only an administrator of the realm, a user whose own permission row grants
// `write`, may use them. A grant in the realm's policy does not admit them
// (ADR 033 §1.6). None changes who can reach an existing realm or mints
// anything, and a takeover's new workspace is its caller's alone, so the Boxel
// API admits an OAuth caller to them at its read or write scope (ADR 021
// §1.6): each asks Clear for the realm's administrators at `read` or `write`
// (`asAdministrator`), rather than at `administer`, which no scope reaches.
//
// Each change is stored, then announced, before the call returns, so it takes
// effect at once (ADR 033 §1.3). A change that the realm's info shows (a
// mount, an unmount, or a new canonical host URL) also sends the realm's
// `host_urls` event, so an app that has the realm open reads its info again
// (ADR 033 §1.9).
//
// A host URL's `connect` is its Connect switch (`lib/boxel-connect.ts`). It
// can be on only while the realm server's Connect flag is on, and only on the
// realm's canonical host URL when that host URL is a whole origin (its path
// prefix is `/`). Moving the canonical mark away from a host URL, or removing
// it, turns its switch off.

import {
  dbAdapterQuerier,
  deriveRealmName,
  fetchRealmOwnerUserId,
  logger,
  param,
  publishedSpaceSubdomain,
  query,
  type DBAdapter,
  type Querier,
} from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { getMatrixUsername } from '@cardstack/runtime-common/matrix-client';
import { getUserByMatrixUserId } from '@cardstack/billing/billing-queries';
import { domainHostFromKey } from '../../lib/domain-host.ts';
import {
  announceHostURLChanges,
  hostURLOfRow,
  hostURLsLockKey,
} from '../../lib/realm-host-urls.ts';
import {
  forgetKeptCopy,
  keepPublishedCopy,
  type KeepPublishedCopyDeps,
} from '../../lib/keep-published-copy.ts';
import { renderAgainAfterHostURLChange } from '../../lib/host-url-rerender.ts';
import { endConnectionsForHostURL } from '../../lib/boxel-connect.ts';
import type {
  AcceptedHostURL,
  HostURLKind,
} from '../../lib/realm-host-urls-domains.ts';
import {
  checkAnonymousHomePage,
  type AnonymousHomePageReport,
} from '../../lib/anonymous-home-page.ts';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerPosture,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { conflict, notFound, unprocessable } from '../work-refusals.ts';
import { publishedRealmRow, removePublishedRealm } from './unpublish-realm.ts';

const log = logger('realm-server:host-urls');

// A host URL as the routes answer it, in the order its attributes are sent.
export interface HostURL {
  id: string;
  realmURL: string;
  url: string;
  kind: HostURLKind;
  isCanonical: boolean;
  connect: boolean;
}

// A site the realm published with v1, and whether the caller can have the realm
// take over its address: the realm could be mounted there
// (`legacySiteAddress`), and no other user holds its site name.
export interface LegacySite {
  url: string;
  canTakeOver: boolean;
}

// The realm's host URLs, the Boxel Space URL it can be mounted at, and the
// sites it published with v1.
export interface HostURLList {
  hostURLs: HostURL[];
  boxelSpaceURL?: string;
  legacySites: LegacySite[];
}

// The realm turned the home page check's reads away for now (see
// `temporarilyRefused`): the caller is answered 503, with the realm's own
// `Retry-After` when it named one.
export interface HomePageCheckUnavailable {
  checkUnavailable: { retryAfterSeconds?: number };
}

export type HomePageCheckOutcome =
  | { report: AnonymousHomePageReport }
  | HomePageCheckUnavailable;

export type MountHostURLOutcome =
  | { mounted: HostURL }
  | HomePageCheckUnavailable;

// `keptBy` is the user whose workspace holds the copy's files: the caller, or
// another administrator who started the takeover before. It is absent when this
// call kept nothing, as when another takeover finished meanwhile.
export type TakeOverLegacyAddressOutcome =
  | { mounted: HostURL; keptBy?: string }
  | HomePageCheckUnavailable;

export interface MountHostURLInput {
  url: URL;
}

export interface UpdateHostURLInput {
  id: string;
  // Mark the host URL canonical.
  markCanonical: boolean;
  // Turn its Connect switch on or off; undefined leaves it.
  connect?: boolean;
}

export interface UnmountHostURLInput {
  id: string;
}

export interface TakeOverLegacyAddressInput {
  // The site's URL, the published realm's URL in the registry.
  publishedRealmURL: string;
}

// The posture every host URL procedure is cleared with: a user who
// administers the target realm, refused in the routes' words.
const HOST_URLS_POSTURE: ServerPosture<'user'> = {
  callers: 'user',
  asAdministrator: true,
  messages: {
    forbidden: (caller) =>
      `${caller} does not have enough permission to manage the host URLs of this realm`,
  },
};

export const listHostURLsDescriptor: ServerDescriptor<'user'> = {
  name: 'listHostURLs',
  level: 'read',
  target: 'realm',
  posture: HOST_URLS_POSTURE,
};

export const checkHostURLHomePageDescriptor: ServerDescriptor<'user'> = {
  name: 'checkHostURLHomePage',
  level: 'read',
  target: 'realm',
  posture: HOST_URLS_POSTURE,
};

export const mountHostURLDescriptor: ServerDescriptor<'user'> = {
  name: 'mountHostURL',
  level: 'write',
  target: 'realm',
  posture: HOST_URLS_POSTURE,
};

export const updateHostURLDescriptor: ServerDescriptor<'user'> = {
  name: 'updateHostURL',
  level: 'write',
  target: 'realm',
  posture: HOST_URLS_POSTURE,
};

export const unmountHostURLDescriptor: ServerDescriptor<'user'> = {
  name: 'unmountHostURL',
  level: 'write',
  target: 'realm',
  posture: HOST_URLS_POSTURE,
};

// Cleared for the realm the site was published from, whose administrators
// alone may unpublish it, as `unpublishRealm` is.
export const takeOverLegacyAddressDescriptor: ServerDescriptor<'user'> = {
  name: 'takeOverLegacyAddress',
  level: 'write',
  target: 'realm',
  posture: HOST_URLS_POSTURE,
};

type ListReads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'matrixServerName' | 'hostURLDomains' | 'serverURL'
>;
type CheckReads = Pick<RealmServerDeps, 'reconciler'>;
type ChangeReads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'hostURLResolver' | 'reconciler' | 'queue' | 'serverURL'
>;
type MountReads = ChangeReads &
  Pick<RealmServerDeps, 'hostURLDomains' | 'matrixServerName'>;
type UpdateReads = ChangeReads & Pick<RealmServerDeps, 'connectEnabled'>;
type TakeOverReads = MountReads & KeepPublishedCopyDeps;

type Cleared = ServerClearance<AdmittedRequester<'user'>>;

export const listHostURLs: ServerProcedure<
  Record<string, never>,
  HostURLList,
  'user',
  ListReads
> = defineProcedure(listHostURLsDescriptor, listHostURLsRun);

export const checkHostURLHomePage: ServerProcedure<
  Record<string, never>,
  HomePageCheckOutcome,
  'user',
  CheckReads
> = defineProcedure(checkHostURLHomePageDescriptor, checkHostURLHomePageRun);

export const mountHostURL: ServerProcedure<
  MountHostURLInput,
  MountHostURLOutcome,
  'user',
  MountReads
> = defineProcedure(mountHostURLDescriptor, mountHostURLRun);

export const updateHostURL: ServerProcedure<
  UpdateHostURLInput,
  HostURL,
  'user',
  UpdateReads
> = defineProcedure(updateHostURLDescriptor, updateHostURLRun);

export const unmountHostURL: ServerProcedure<
  UnmountHostURLInput,
  void,
  'user',
  ChangeReads
> = defineProcedure(unmountHostURLDescriptor, unmountHostURLRun);

export const takeOverLegacyAddress: ServerProcedure<
  TakeOverLegacyAddressInput,
  TakeOverLegacyAddressOutcome,
  'user',
  TakeOverReads
> = defineProcedure(takeOverLegacyAddressDescriptor, takeOverLegacyAddressRun);

interface HostURLRow {
  id: string;
  realm_id: string;
  kind: HostURLKind;
  host: string;
  path_prefix: string;
  is_canonical: boolean;
  connect_enabled: boolean;
}

// The realm the call was cleared for, administered by its caller.
interface AdministeredRealm {
  id: string;
  url: string;
  kind: string;
  administrator: string;
  requester: UserRequester;
}

function administeredRealm(clearance: Cleared): AdministeredRealm {
  let { subject, requester } = clearance;
  if (subject.kind !== 'realm') {
    throw new Error(
      'a host URL procedure was cleared for something other than a realm',
    );
  }
  return {
    id: subject.registry.id,
    url: subject.realm,
    kind: subject.registry.kind,
    administrator: requester.bearer,
    requester,
  };
}

async function listHostURLsRun(
  _input: Record<string, never>,
  clearance: Cleared,
  deps: ListReads,
): Promise<HostURLList> {
  let realm = administeredRealm(clearance);
  let rows = await hostURLsOf(dbAdapterQuerier(deps.dbAdapter), realm.id);
  let boxelSpaceURL = await boxelSpaceURLOf(deps, realm.url);
  let legacySites: LegacySite[] = [];
  for (let url of await legacySiteURLsOf(deps.dbAdapter, realm.url)) {
    let address = await legacySiteAddress(deps, realm.url, url);
    legacySites.push({
      url,
      canTakeOver:
        'accepted' in address &&
        !(await isHeldByAnotherUser(deps.dbAdapter, realm, address.accepted)),
    });
  }
  return {
    hostURLs: rows.map((row) => hostURLOf(row, realm.url, deps.serverURL)),
    ...(boxelSpaceURL ? { boxelSpaceURL } : {}),
    legacySites,
  };
}

// The anonymous home page check (`lib/anonymous-home-page.ts`) for the realm.
// A realm can be mounted only when `anonymousCanView` is true, so a client
// asks for this before it offers a mount, and shows a writer what is missing.
async function checkHostURLHomePageRun(
  _input: Record<string, never>,
  clearance: Cleared,
  { reconciler }: CheckReads,
): Promise<HomePageCheckOutcome | Refusal> {
  let realm = administeredRealm(clearance);
  let mounted = await reconciler.lookupOrMount(realm.url);
  if (!mounted) {
    return notFound(realm.requester, `Realm not found: ${realm.url}`);
  }
  let report = await checkAnonymousHomePage(mounted);
  if (report.temporarilyRefused) {
    return checkUnavailable(report);
  }
  return { report };
}

async function mountHostURLRun(
  { url: hostURL }: MountHostURLInput,
  clearance: Cleared,
  deps: MountReads,
): Promise<MountHostURLOutcome | Refusal> {
  let { dbAdapter, hostURLDomains, hostURLResolver, reconciler } = deps;
  let realm = administeredRealm(clearance);
  let { requester } = realm;
  if (realm.kind !== 'source') {
    return unprocessable(
      requester,
      `Realm ${realm.url} is not a realm that can be mounted at a host URL`,
    );
  }

  let check = hostURLDomains.check(hostURL, realm.url);
  if ('refused' in check) {
    return unprocessable(requester, check.refused);
  }
  let accepted = check.accepted;

  if (accepted.kind === 'boxel-space') {
    let refused = await boxelSpaceRefusal(deps, realm.url, accepted);
    if (refused) {
      return unprocessable(requester, refused);
    }
  }

  // While v1 published realms exist, an address can be one's URL. A host URL
  // there would hide the published realm without removing it.
  if (await isPublishedRealmAddress(dbAdapter, accepted)) {
    return conflict(
      requester,
      `A published realm is served at ${accepted.host}${accepted.pathPrefix}. Unpublish it before you mount a realm there.`,
    );
  }

  let mounted = await reconciler.lookupOrMount(realm.url);
  if (!mounted) {
    return notFound(requester, `Realm not found: ${realm.url}`);
  }
  let report = await checkAnonymousHomePage(mounted);
  if (report.temporarilyRefused) {
    return checkUnavailable(report);
  }
  if (!report.anonymousCanView) {
    return unprocessable(
      requester,
      homePageRefusal(report, "The realm can't be mounted"),
    );
  }

  let outcome = await changeHostURLs(
    dbAdapter,
    realm.id,
    async (q): Promise<Outcome<HostURLRow>> => {
      if (accepted.kind === 'site-name') {
        let bound = await bindSiteName(q, dbAdapter, realm, accepted.host, {
          claimIfFree: false,
        });
        if ('refused' in bound) {
          return bound;
        }
      }
      // The realm's first host URL is canonical (ADR 033 §1.4).
      let existing = await hostURLsOf(q, realm.id);
      let rows = (await q([
        `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by) VALUES (`,
        param(realm.id),
        `,`,
        param(accepted.kind),
        `,`,
        param(accepted.host),
        `,`,
        param(accepted.pathPrefix),
        `,`,
        param(existing.length === 0),
        `,`,
        param(realm.administrator),
        `) ON CONFLICT (host, path_prefix) DO NOTHING`,
        `RETURNING id, realm_id, kind, host, path_prefix, is_canonical, connect_enabled`,
      ])) as unknown as HostURLRow[];
      if (rows.length === 0) {
        let isThisRealms = existing.some(
          (row) =>
            row.host === accepted.host &&
            row.path_prefix === accepted.pathPrefix,
        );
        return {
          refused: conflict(
            requester,
            isThisRealms
              ? `The realm is already mounted at ${accepted.host}${accepted.pathPrefix}`
              : `Another realm is mounted at ${accepted.host}${accepted.pathPrefix}`,
          ),
        };
      }
      return { ok: rows[0] };
    },
  );
  if ('refused' in outcome) {
    return outcome.refused;
  }
  await announceHostURLChanges(dbAdapter, hostURLResolver, [outcome.ok.host]);
  await tellAppsHostURLsChanged(realm.url, reconciler);
  // Only the realm's first host URL is canonical when it is mounted.
  if (outcome.ok.is_canonical) {
    await renderAgainAfterHostURLChange({
      realmURL: realm.url,
      dbAdapter,
      queue: deps.queue,
      reconciler,
    });
  }
  return { mounted: hostURLOf(outcome.ok, realm.url, deps.serverURL) };
}

// Takes over the address of a site the realm published with v1, a legacy
// address, so the realm itself is served there. The copy is unpublished, and
// its files are kept as a workspace that only the caller can open. The address
// must not go offline on the way, and a refused takeover leaves the copy
// serving:
//
// 1. Every check a mount makes runs first, and a refusal changes nothing: the
//    address must be one the realm could be mounted at, and a visitor who
//    isn't signed in must be able to view the realm's home page.
// 2. The host URL is stored (claiming a site name nobody holds for the
//    caller, as a client does before a mount) and announced. A request on
//    the address is routed by its host URL before any realm is looked up
//    (ADR 033 §1.2), so from then on a process that knows the host URL serves
//    the realm there, and one that doesn't still serves the copy.
// 3. The copy is left alone until every process knows the host URL: after
//    the time a process trusts a cached lookup of a host without hearing of a
//    change (`HostURLResolver.ttlMs`), which covers a process that missed the
//    announcement. An edit can reach the copy until then, so its files are
//    kept only now (`keepPublishedCopy`), and the copy is deleted after that.
//
// A takeover that stops after step 2 leaves the copy, with its edits, behind
// the host URL, and a second takeover of the same address finishes the work.
async function takeOverLegacyAddressRun(
  { publishedRealmURL }: TakeOverLegacyAddressInput,
  clearance: Cleared,
  deps: TakeOverReads,
): Promise<TakeOverLegacyAddressOutcome | Refusal> {
  let { dbAdapter, hostURLResolver, reconciler } = deps;
  let realm = administeredRealm(clearance);
  let { requester } = realm;
  if (realm.kind !== 'source') {
    return unprocessable(
      requester,
      `Realm ${realm.url} is not a realm that can be mounted at a host URL`,
    );
  }
  let published = await publishedRealmRow(dbAdapter, publishedRealmURL);
  if (!published || new URL(published.source_url).href !== realm.url) {
    return notFound(
      requester,
      `${publishedRealmURL} is not a site published from this workspace`,
    );
  }

  let address = await legacySiteAddress(deps, realm.url, published.url);
  if ('refused' in address) {
    return unprocessable(
      requester,
      `The site at ${displayAddress(published.url)} can't keep its address: ${address.refused}. Mount the workspace at a new address instead. The old site keeps working until you remove it.`,
    );
  }
  let accepted = address.accepted;

  let mounted = await reconciler.lookupOrMount(realm.url);
  if (!mounted) {
    return notFound(requester, `Realm not found: ${realm.url}`);
  }
  let report = await checkAnonymousHomePage(mounted);
  if (report.temporarilyRefused) {
    return checkUnavailable(report);
  }
  if (!report.anonymousCanView) {
    return unprocessable(
      requester,
      homePageRefusal(report, "The address can't be used yet"),
    );
  }

  let outcome = await changeHostURLs(
    dbAdapter,
    realm.id,
    async (q): Promise<Outcome<{ row: HostURLRow; added: boolean }>> => {
      let existing = await hostURLsOf(q, realm.id);
      // A takeover that stopped before the copy was deleted stored this
      // host URL already.
      let stored = existing.find(
        (row) =>
          row.host === accepted.host && row.path_prefix === accepted.pathPrefix,
      );
      if (stored) {
        return { ok: { row: stored, added: false } };
      }
      if (accepted.kind === 'site-name') {
        let bound = await bindSiteName(q, dbAdapter, realm, accepted.host, {
          claimIfFree: true,
        });
        if ('refused' in bound) {
          return bound;
        }
      }
      // The realm's first host URL is canonical (ADR 033 §1.4).
      let rows = (await q([
        `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by) VALUES (`,
        param(realm.id),
        `,`,
        param(accepted.kind),
        `,`,
        param(accepted.host),
        `,`,
        param(accepted.pathPrefix),
        `,`,
        param(existing.length === 0),
        `,`,
        param(realm.administrator),
        `) ON CONFLICT (host, path_prefix) DO NOTHING`,
        `RETURNING id, realm_id, kind, host, path_prefix, is_canonical, connect_enabled`,
      ])) as unknown as HostURLRow[];
      if (rows.length === 0) {
        return {
          refused: conflict(
            requester,
            `Another realm is mounted at ${accepted.host}${accepted.pathPrefix}`,
          ),
        };
      }
      return { ok: { row: rows[0], added: true } };
    },
  );
  if ('refused' in outcome) {
    return outcome.refused;
  }
  let { row, added } = outcome.ok;
  if (added) {
    await announceHostURLChanges(dbAdapter, hostURLResolver, [row.host]);
    await tellAppsHostURLsChanged(realm.url, reconciler);
    if (row.is_canonical) {
      await renderAgainAfterHostURLChange({
        realmURL: realm.url,
        dbAdapter,
        queue: deps.queue,
        reconciler,
      });
    }
  }

  await waitForEveryProcessToKnowHostURLs(hostURLResolver);
  let match = await hostURLResolver.resolve(new URL(published.url));
  if (match?.realmURL !== realm.url) {
    throw new Error(
      `${published.url} does not resolve to ${realm.url} after its host URL was stored, so its published copy is kept`,
    );
  }
  let keptBy: string | undefined;
  // One takeover at a time, so that two calls don't keep the copy twice.
  await dbAdapter.withWriteLock(`takeover:${published.url}`, async () => {
    // Read again: a takeover or an unpublish that ran meanwhile may have
    // deleted the copy.
    let copy = await publishedRealmRow(dbAdapter, published.url);
    if (!copy) {
      return;
    }
    let { name } = await mounted.getRealmInfo();
    keptBy = await keepPublishedCopy(
      copy,
      { owner: realm.administrator, sourceName: name },
      deps,
    );
    await removePublishedRealm(copy, deps);
    await forgetKeptCopy(copy, deps);
    // The realm's info lists its published copies, so the apps read it again.
    await tellAppsHostURLsChanged(realm.url, reconciler);
  });
  return { mounted: hostURLOf(row, realm.url, deps.serverURL), keptBy };
}

// Waits until every process has dropped any lookup of a host it cached
// before the last host URL change: a process that heard the announcement
// dropped it at once, and one that missed it trusts its lookup no longer than
// the resolver's `ttlMs`, counted from when that lookup started. The extra
// second is a margin for timers that fire late.
async function waitForEveryProcessToKnowHostURLs(
  hostURLResolver: RealmServerDeps['hostURLResolver'],
): Promise<void> {
  await new Promise((resolve) =>
    setTimeout(resolve, hostURLResolver.ttlMs + 1000),
  );
}

// Marks a host URL canonical, turns its Connect switch on or off, or both.
// Both changes are made in one transaction, the canonical mark first, so a
// call can move the mark and turn the switch on at its new host URL at once.
async function updateHostURLRun(
  { id: givenId, markCanonical, connect }: UpdateHostURLInput,
  clearance: Cleared,
  deps: UpdateReads,
): Promise<HostURL | Refusal> {
  // The database returns a uuid in lowercase, and accepts one in any case.
  let id = givenId.toLowerCase();
  let { dbAdapter, hostURLResolver, reconciler } = deps;
  let realm = administeredRealm(clearance);
  let { requester } = realm;
  if (connect === true && !deps.connectEnabled) {
    return unprocessable(
      requester,
      'Boxel Connect is not available on this server',
    );
  }
  let outcome = await changeHostURLs(
    dbAdapter,
    realm.id,
    async (q): Promise<Outcome<HostURLRow[]>> => {
      if (markCanonical) {
        // A host URL that stops being canonical can't keep its Connect
        // switch on.
        for (let row of await hostURLsOf(q, realm.id)) {
          if (row.id !== id && row.connect_enabled) {
            await endConnectionsForHostURL(q, row.id, 'not-canonical');
          }
        }
        await q([
          `UPDATE realm_host_urls SET is_canonical = false, connect_enabled = false WHERE is_canonical AND realm_id =`,
          param(realm.id),
          `AND id <>`,
          param(id),
        ]);
        let updated = await q([
          `UPDATE realm_host_urls SET is_canonical = true WHERE id =`,
          param(id),
          `AND realm_id =`,
          param(realm.id),
          `RETURNING id`,
        ]);
        if (updated.length === 0) {
          return { refused: notFound(requester, 'Host URL not found') };
        }
      }
      let rows = await hostURLsOf(q, realm.id);
      let row = rows.find((candidate) => candidate.id === id);
      if (!row) {
        return { refused: notFound(requester, 'Host URL not found') };
      }
      if (connect !== undefined && connect !== row.connect_enabled) {
        if (connect) {
          let refused = connectRefusal(row);
          if (refused) {
            return { refused: unprocessable(requester, refused) };
          }
        } else {
          await endConnectionsForHostURL(q, row.id, 'switch-off');
        }
        await q([
          `UPDATE realm_host_urls SET connect_enabled =`,
          param(connect),
          `WHERE id =`,
          param(row.id),
        ]);
        row.connect_enabled = connect;
      }
      return { ok: rows };
    },
  );
  if ('refused' in outcome) {
    return outcome.refused;
  }
  if (markCanonical) {
    // Each host's entries name the realm's canonical host URL, so every host
    // of the realm changed.
    await announceHostURLChanges(
      dbAdapter,
      hostURLResolver,
      outcome.ok.map((row) => row.host),
    );
    await tellAppsHostURLsChanged(realm.url, reconciler);
  }
  let row = outcome.ok.find((candidate) => candidate.id === id)!;
  return hostURLOf(row, realm.url, deps.serverURL);
}

async function unmountHostURLRun(
  { id: givenId }: UnmountHostURLInput,
  clearance: Cleared,
  { dbAdapter, hostURLResolver, queue, reconciler, serverURL }: ChangeReads,
): Promise<void | Refusal> {
  // The database returns a uuid in lowercase, and accepts one in any case.
  let id = givenId.toLowerCase();
  let realm = administeredRealm(clearance);
  let { requester } = realm;
  let outcome = await changeHostURLs(
    dbAdapter,
    realm.id,
    async (q): Promise<Outcome<HostURLRow>> => {
      let rows = await hostURLsOf(q, realm.id);
      let row = rows.find((candidate) => candidate.id === id);
      if (!row) {
        return { refused: notFound(requester, 'Host URL not found') };
      }
      // The canonical host URL goes last (ADR 033 §1.4).
      if (row.is_canonical && rows.length > 1) {
        return {
          refused: unprocessable(
            requester,
            'This host URL is canonical. Mark another host URL canonical before you remove this one.',
          ),
        };
      }
      // A takeover that stopped before it deleted the copy leaves the copy
      // at the host URL's address. Unmounting would let the copy answer there
      // again, where a removed host URL must answer 404 (ADR 033 §1.3), so the
      // takeover is finished or the copy removed first.
      let address = hostURLOfRow(row, serverURL);
      let [copy] = (await q([
        `SELECT url FROM realm_registry WHERE kind = 'published' AND url =`,
        param(address),
        `AND source_url =`,
        param(realm.url),
      ])) as { url: string }[];
      if (copy) {
        return {
          refused: unprocessable(
            requester,
            `The legacy workspace at ${displayAddress(address)} is still there. Unpublish it before you unmount this address.`,
          ),
        };
      }
      if (row.connect_enabled) {
        await endConnectionsForHostURL(q, row.id, 'unmounted');
      }
      await q([`DELETE FROM realm_host_urls WHERE id =`, param(row.id)]);
      // A removed site name is free for anyone to claim. Only the claim bound
      // to this realm is released, never another user's claim on the same
      // name.
      if (row.kind === 'site-name') {
        await q([
          `UPDATE claimed_domains_for_sites SET removed_at =`,
          param(Math.floor(Date.now() / 1000)),
          `WHERE removed_at IS NULL AND realm_id =`,
          param(row.realm_id),
          `AND hostname IN (`,
          param(row.host),
          `,`,
          param(domainHostFromKey(row.host).hostname),
          `)`,
        ]);
      }
      return { ok: row };
    },
  );
  if ('refused' in outcome) {
    return outcome.refused;
  }
  await announceHostURLChanges(dbAdapter, hostURLResolver, [outcome.ok.host]);
  await tellAppsHostURLsChanged(realm.url, reconciler);
  // The canonical host URL can be removed only when it is the realm's last
  // one.
  if (outcome.ok.is_canonical) {
    await renderAgainAfterHostURLChange({
      realmURL: realm.url,
      dbAdapter,
      queue,
      reconciler,
    });
  }
}

function checkUnavailable(
  report: AnonymousHomePageReport,
): HomePageCheckUnavailable {
  return {
    checkUnavailable:
      report.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: report.retryAfterSeconds }
        : {},
  };
}

// Why a host URL's Connect switch can't be turned on, or undefined when it
// can: only the realm's canonical host URL, and only when it is a whole
// origin. A Boxel Space host URL is a path on a shared origin, so it never is.
function connectRefusal(row: HostURLRow): string | undefined {
  if (!row.is_canonical) {
    return 'Connect can be turned on only for the realm’s canonical host URL. Mark this host URL canonical first.';
  }
  if (row.kind === 'boxel-space' || row.path_prefix !== '/') {
    return 'Connect can be turned on only for a host URL that is a whole site, such as a site name or a custom domain, not for a path in a Boxel Space.';
  }
  return undefined;
}

// Tells the apps that have the realm open that its host URLs changed, with a
// `host_urls` realm event, so they read its info again (ADR 033 §1.9). The
// process that made the change sends it, once, after the change is stored.
// A failure is logged and not thrown, so the call still reports the change
// it made.
async function tellAppsHostURLsChanged(
  realmURL: string,
  reconciler: RealmServerDeps['reconciler'],
): Promise<void> {
  try {
    let realm = await reconciler.lookupOrMount(realmURL);
    if (!realm) {
      log.warn(
        `could not send the host_urls event for ${realmURL}: the realm is not mounted`,
      );
      return;
    }
    await realm.broadcastEvent({ eventName: 'host_urls', realmURL: realm.url });
  } catch (error) {
    log.warn(`could not send the host_urls event for ${realmURL}:`, error);
  }
}

type Outcome<T> = { ok: T } | { refused: Refusal };

// Host URL changes for one realm are serialized on their own lock
// (`hostURLsLockKey`), not on the realm's write lock, so they never wait for
// the realm's file writes. A realm delete still can't leave a host URL
// behind: the row's foreign key on the registry makes a mount that races it
// fail.
class RefusedChange<T> extends Error {
  readonly outcome: Outcome<T>;
  constructor(outcome: Outcome<T>) {
    super('The host URL change was refused');
    this.outcome = outcome;
  }
}

// Runs `fn` in one transaction, holding the realm's host-URL lock. A refused
// outcome rolls the transaction back, so a refusal never commits a write `fn`
// made before it refused: a site name bound before a mount at it lost to a
// conflict, or the canonical mark cleared before its target turned out to be
// gone.
async function changeHostURLs<T>(
  dbAdapter: DBAdapter,
  realmId: string,
  fn: (q: Querier) => Promise<Outcome<T>>,
): Promise<Outcome<T>> {
  try {
    return await dbAdapter.withWriteLock(
      hostURLsLockKey(realmId),
      async (txQuerier) => {
        let outcome = await fn(txQuerier ?? dbAdapterQuerier(dbAdapter));
        if ('refused' in outcome) {
          throw new RefusedChange(outcome);
        }
        return outcome;
      },
    );
  } catch (error) {
    if (error instanceof RefusedChange) {
      return error.outcome as Outcome<T>;
    }
    throw error;
  }
}

async function hostURLsOf(q: Querier, realmId: string): Promise<HostURLRow[]> {
  return (await q([
    `SELECT id, realm_id, kind, host, path_prefix, is_canonical, connect_enabled FROM realm_host_urls WHERE realm_id =`,
    param(realmId),
    `ORDER BY created_at, id`,
  ])) as unknown as HostURLRow[];
}

// The Boxel Space host URL the realm can be mounted at: its name, in its
// owner's Space. An administrator who isn't the owner mounts it there too, so
// a client can't build it from the signed-in user. Nothing when the realm has
// no owner, or no Boxel Space domain is configured.
async function boxelSpaceURLOf(
  {
    dbAdapter,
    matrixServerName,
    hostURLDomains,
    serverURL,
  }: Pick<
    RealmServerDeps,
    'dbAdapter' | 'matrixServerName' | 'hostURLDomains' | 'serverURL'
  >,
  realmURL: string,
): Promise<string | undefined> {
  let owner = await fetchRealmOwnerUserId(
    dbAdapter,
    realmURL,
    matrixServerName,
  );
  if (!owner) {
    return undefined;
  }
  let host = hostURLDomains.boxelSpaceHost(
    publishedSpaceSubdomain(getMatrixUsername(owner)),
  );
  if (!host) {
    return undefined;
  }
  let protocol = new URL(serverURL).protocol;
  return `${protocol}//${host}/${deriveRealmName(realmURL)}/`;
}

// A Boxel Space host URL is the realm's own name under its owner's Space
// (ADR 033 §1.6). Undefined when it is.
async function boxelSpaceRefusal(
  {
    dbAdapter,
    matrixServerName,
  }: Pick<RealmServerDeps, 'dbAdapter' | 'matrixServerName'>,
  realmURL: string,
  accepted: Extract<AcceptedHostURL, { kind: 'boxel-space' }>,
): Promise<string | undefined> {
  let owner = await fetchRealmOwnerUserId(
    dbAdapter,
    realmURL,
    matrixServerName,
  );
  if (!owner) {
    return 'The realm has no owner, so it has no Boxel Space to be mounted in';
  }
  let ownerSubdomain = publishedSpaceSubdomain(getMatrixUsername(owner));
  if (accepted.subdomain !== ownerSubdomain) {
    return `A Boxel Space host URL must be in the realm owner's Space, ${ownerSubdomain}`;
  }
  let realmName = deriveRealmName(realmURL);
  if (accepted.pathPrefix !== `/${realmName}/`) {
    return `A Boxel Space host URL must be at the realm's name, /${realmName}/`;
  }
  return undefined;
}

// A site name must be claimed by the caller, or already bound to this realm
// (ADR 033 §1.6). Mounting at a site name the caller claimed binds the claim
// to this realm. With `claimIfFree`, a site name nobody holds is claimed for
// the caller and bound to the realm, as a client claims one before a mount:
// a legacy site's name can be held by nobody, and a takeover keeps it. The
// claims are locked until the transaction ends, so a claim released while
// the mount runs is either seen as released here, or waits for the mount and
// then sees its host URL.
async function bindSiteName(
  q: Querier,
  dbAdapter: DBAdapter,
  realm: AdministeredRealm,
  host: string,
  { claimIfFree }: { claimIfFree: boolean },
): Promise<Outcome<true>> {
  let claims = (await q([
    `SELECT id, user_id, realm_id FROM claimed_domains_for_sites WHERE removed_at IS NULL AND hostname IN (`,
    param(host),
    `,`,
    param(domainHostFromKey(host).hostname),
    `) FOR UPDATE`,
  ])) as { id: string; user_id: string; realm_id: string | null }[];
  if (claims.some((claim) => claim.realm_id === realm.id)) {
    return { ok: true };
  }
  let user = await getUserByMatrixUserId(dbAdapter, realm.administrator);
  if (claimIfFree && user && claims.length === 0) {
    await q([
      `INSERT INTO claimed_domains_for_sites (user_id, hostname, realm_id, source_realm_url, claimed_at) VALUES (`,
      param(user.id),
      `,`,
      param(host),
      `,`,
      param(realm.id),
      `,`,
      param(realm.url),
      `,`,
      param(Math.floor(Date.now() / 1000)),
      `)`,
    ]);
    return { ok: true };
  }
  let own = user
    ? claims.find((claim) => claim.user_id === user.id)
    : undefined;
  if (!own) {
    return {
      refused: unprocessable(
        realm.requester,
        claims.length > 0
          ? `The site name ${host} is claimed by another user`
          : `The site name ${host} is not claimed. Claim it before you mount a realm there.`,
      ),
    };
  }
  await q([
    `UPDATE claimed_domains_for_sites SET realm_id =`,
    param(realm.id),
    `, source_realm_url =`,
    param(realm.url),
    `WHERE id =`,
    param(own.id),
  ]);
  return { ok: true };
}

// Where the realm can take over a legacy site's address: the host URL the realm
// would be mounted at there, or why it can't be. These are the mount's own
// checks of a host URL's domain and, in a Boxel Space, of its Space and path.
// A site at the root of a Space, or published under another name than the
// realm's (an Unlisted Link), can't keep its address.
async function legacySiteAddress(
  deps: Pick<
    RealmServerDeps,
    'dbAdapter' | 'matrixServerName' | 'hostURLDomains'
  >,
  realmURL: string,
  siteURL: string,
): Promise<{ accepted: AcceptedHostURL } | { refused: string }> {
  let check = deps.hostURLDomains.check(new URL(siteURL), realmURL);
  if ('refused' in check) {
    return check;
  }
  if (check.accepted.kind === 'boxel-space') {
    let refused = await boxelSpaceRefusal(deps, realmURL, check.accepted);
    if (refused) {
      return { refused };
    }
  }
  return check;
}

// Whether the address is a site name that another user claimed, which a
// takeover refuses (`bindSiteName`).
async function isHeldByAnotherUser(
  dbAdapter: DBAdapter,
  realm: AdministeredRealm,
  accepted: AcceptedHostURL,
): Promise<boolean> {
  if (accepted.kind !== 'site-name') {
    return false;
  }
  let claims = (await query(dbAdapter, [
    `SELECT user_id, realm_id FROM claimed_domains_for_sites WHERE removed_at IS NULL AND hostname IN (`,
    param(accepted.host),
    `,`,
    param(domainHostFromKey(accepted.host).hostname),
    `)`,
  ])) as { user_id: string; realm_id: string | null }[];
  if (
    claims.length === 0 ||
    claims.some((claim) => claim.realm_id === realm.id)
  ) {
    return false;
  }
  let user = await getUserByMatrixUserId(dbAdapter, realm.administrator);
  return !claims.some((claim) => claim.user_id === user?.id);
}

// The URLs of the sites the realm published with v1.
async function legacySiteURLsOf(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<string[]> {
  let rows = (await query(dbAdapter, [
    `SELECT url FROM realm_registry WHERE kind = 'published' AND source_url =`,
    param(realmURL),
    `ORDER BY url`,
  ])) as { url: string }[];
  return rows.map(({ url }) => url);
}

// An address as a person reads it: without its scheme.
function displayAddress(url: string): string {
  return url.replace(/^https?:\/\//, '');
}

async function isPublishedRealmAddress(
  dbAdapter: DBAdapter,
  accepted: AcceptedHostURL,
): Promise<boolean> {
  let address = `${accepted.host}${accepted.pathPrefix}`;
  let rows = await query(dbAdapter, [
    `SELECT 1 AS found FROM realm_registry WHERE kind = 'published' AND url IN (`,
    param(`https://${address}`),
    `,`,
    param(`http://${address}`),
    `)`,
  ]);
  return rows.length > 0;
}

// Names what keeps a visitor who isn't signed in from seeing the realm's home
// page.
function homePageRefusal(
  report: AnonymousHomePageReport,
  lead: string,
): string {
  if (report.redirectTo) {
    return `${lead}: its root redirects to ${report.redirectTo}, so it serves no home page.`;
  }
  let missing: string[] = [];
  if (!report.homeCardReadable) {
    missing.push(
      `read its home card ${report.homeCardId} (the realm answered ${report.homeCardStatus})`,
    );
  }
  if (report.unloadableModules.length > 0) {
    missing.push(
      `load the home card's code: ${report.unloadableModules
        .map(({ url, status }) => `${url} (the realm answered ${status})`)
        .join(', ')}`,
    );
  }
  return `${lead}: a visitor who is not signed in can't ${missing.join(', or ')}. Let visitors who are not signed in read the home card and its modules first.`;
}

function hostURLOf(
  row: HostURLRow,
  realmURL: string,
  serverURL: string,
): HostURL {
  return {
    id: row.id,
    realmURL,
    url: hostURLOfRow(row, serverURL),
    kind: row.kind,
    isCanonical: Boolean(row.is_canonical),
    connect: Boolean(row.connect_enabled),
  };
}
