// `readRealmInfo`, `readRealmIndexCounts` and `readCardTypeSummaries`: the
// federated reads, as procedures. The work of `/_federated-info`,
// `/_federated-index-counts` and `/_federated-types`, which each route's
// codec (`handlers/handle-realm-info.ts`, `handle-realm-index-counts.ts`,
// `handle-federated-types.ts`) and any caller in the process call alike, so
// both give one answer for one caller (ADR 055 §1.1).
//
// Each names several realms, Clear's `realms` target. Clear refuses a call
// naming a realm the caller can't read (a signed-in caller 403, any other
// 401), and nothing is served from an archived one; each read then answers
// for the realms Clear found readable, in the order the call named them.
//
// A realm that won't mount, or whose answer fails, is left out of the answer
// rather than failing the call, so one realm can't keep the rest from being
// read. Reading `Realm` to mount and read each realm is these procedures' gap
// against ADR 055 §1.3, which its remediation lists.

import {
  logger,
  type RealmHostURL,
  type RealmIndexCounts,
  type RealmInfo,
} from '@cardstack/runtime-common';
import type { FederatedCardTypeSummaryEntry } from '@cardstack/runtime-common/document-types';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import { resolveRealmsForFederatedRequest } from '../../lib/realm-routing.ts';
import { hostURLsOfRealms } from '../../lib/realm-host-urls.ts';
import { getPublicReadableRealms } from '../../utils/realm-readability.ts';
import { isAnonymousPending } from '../authorize-realms.ts';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

const log = logger('realm-server');

type Clearance = ServerClearance<AdmittedRequester<'user-or-anonymous'>>;

// What every federated read takes beside the realms it names.
export interface FederatedReadInput {
  // The realm whose render asked (`x-boxel-consuming-realm`), which is read
  // from where it is already mounted.
  consumingRealm: string | null;
}

// `readCardTypeSummaries`' input: a filter on a type's display name or code
// ref, and a page of the sorted list.
export interface CardTypeSummariesInput extends FederatedReadInput {
  searchKey?: string;
  page?: { number: number; size: number };
}

// What a federated read answers: one entry per realm it could read, in the
// order the call named them.
export interface FederatedRead<T> {
  entries: T[];
}

// A federated read that also says which of the realms it read anyone may
// read.
export interface PublicFederatedRead<T> extends FederatedRead<T> {
  publicReadableRealms: string[];
}

export interface RealmInfoEntry {
  realm: string;
  info: RealmInfo & { hostURLs: RealmHostURL[] };
}

export interface RealmIndexCountsEntry {
  realm: string;
  counts: RealmIndexCounts;
}

export interface CardTypeSummaries extends PublicFederatedRead<FederatedCardTypeSummaryEntry> {
  // The number of entries that match, before the page is taken.
  total: number;
}

// Who may call, for every federated read: a caller who presented no
// credential reads what anyone may read. A realm the caller can't read
// refuses the call, so no realm is carried.
const posture = {
  callers: 'user-or-anonymous',
} as const satisfies ServerDescriptor<'user-or-anonymous'>['posture'];

export const readRealmInfoDescriptor: ServerDescriptor<'user-or-anonymous'> = {
  name: 'readRealmInfo',
  level: 'read',
  target: 'realms',
  posture,
};

export const readRealmIndexCountsDescriptor: ServerDescriptor<'user-or-anonymous'> =
  {
    name: 'readRealmIndexCounts',
    level: 'read',
    target: 'realms',
    posture,
  };

export const readCardTypeSummariesDescriptor: ServerDescriptor<'user-or-anonymous'> =
  {
    name: 'readCardTypeSummaries',
    level: 'read',
    target: 'realms',
    posture,
  };

type Reads = Pick<RealmServerDeps, 'dbAdapter' | 'reconciler' | 'serverURL'>;

export const readRealmInfo: ServerProcedure<
  FederatedReadInput,
  PublicFederatedRead<RealmInfoEntry>,
  'user-or-anonymous',
  Reads
> = defineProcedure(readRealmInfoDescriptor, readRealmInfoRun);

export const readRealmIndexCounts: ServerProcedure<
  FederatedReadInput,
  FederatedRead<RealmIndexCountsEntry>,
  'user-or-anonymous',
  Pick<Reads, 'reconciler'>
> = defineProcedure(readRealmIndexCountsDescriptor, readRealmIndexCountsRun);

export const readCardTypeSummaries: ServerProcedure<
  CardTypeSummariesInput,
  CardTypeSummaries,
  'user-or-anonymous',
  Pick<Reads, 'dbAdapter' | 'reconciler'>
> = defineProcedure(readCardTypeSummariesDescriptor, readCardTypeSummariesRun);

// The realms Clear found the caller reads, in the order the call named them.
function readableRealms(clearance: Clearance): string[] {
  let { subject } = clearance;
  if (subject.kind !== 'realms' || isAnonymousPending(subject)) {
    throw new Error(
      `a federated read was cleared for a ${subject.kind} target it can't read`,
    );
  }
  return subject.readable;
}

type MountedRealm = NonNullable<
  Awaited<ReturnType<typeof resolveRealmsForFederatedRequest>>[number]
>;

// Mounts each realm, or finds it already mounted, keeping each one that
// mounted beside the URL the call named it by, in the call's order.
async function mountRealms(
  realmList: string[],
  reconciler: Reads['reconciler'],
  consumingRealm: string | null,
): Promise<{ url: string; realm: MountedRealm }[]> {
  let realmInstances = await resolveRealmsForFederatedRequest(
    reconciler,
    realmList,
    { consumingRealm },
  );
  return realmList.flatMap((url, i) => {
    let realm = realmInstances[i];
    return realm ? [{ url, realm }] : [];
  });
}

// Reads each mounted realm in turn. A realm whose read fails is logged and
// left out, so one realm can't keep the rest from being read.
async function readEach<T>(
  mounted: { url: string; realm: MountedRealm }[],
  what: string,
  read: (realm: MountedRealm, url: string) => Promise<T>,
): Promise<T[]> {
  let results: T[] = [];
  for (let { url, realm } of mounted) {
    try {
      results.push(await read(realm, url));
    } catch (error) {
      log.warn(`Failed to fetch ${what} for ${url}: ${error}`);
    }
  }
  return results;
}

async function readRealmInfoRun(
  { consumingRealm }: FederatedReadInput,
  clearance: Clearance,
  { dbAdapter, reconciler, serverURL }: Reads,
): Promise<PublicFederatedRead<RealmInfoEntry>> {
  let realmList = readableRealms(clearance);
  let [publicReadableRealms, mounted] = await Promise.all([
    getPublicReadableRealms(dbAdapter, realmList),
    mountRealms(realmList, reconciler, consumingRealm),
  ]);

  // Anyone who may read a realm's info may see its host URLs: a realm is
  // mounted only when a visitor who isn't signed in can read its home page
  // (ADR 033 §1.6, §1.9). When they can't be read, the realms' info is
  // still served, listing none, so the rest of the info doesn't fail with
  // them.
  let hostURLs = new Map<string, RealmHostURL[]>();
  try {
    hostURLs = await hostURLsOfRealms(
      dbAdapter,
      mounted.map(({ realm }) => realm.url),
      serverURL,
    );
  } catch (error) {
    log.warn(`Failed to read host URLs for realm info: ${error}`);
  }

  // The detailed variant: this read feeds the host's workspace chooser,
  // which renders each realm's index counts and timestamps.
  let entries = await readEach(mounted, 'realm info', async (realm, url) => ({
    realm: url,
    info: {
      ...(await realm.getDetailedRealmInfo()),
      hostURLs: hostURLs.get(realm.url) ?? [],
    },
  }));
  return { entries, publicReadableRealms: [...publicReadableRealms] };
}

// Cards / files / definitions per realm, for the workspace chooser's favorite
// tiles. Split out of `readRealmInfo` because the underlying query
// aggregates every index row in a realm: the host loads realm *info* for
// every realm at boot, but only a favorited realm's tile renders a stats
// row, so it asks for counts separately and lazily for that much smaller set.
// A realm left out leaves its tile without a stats row, the same as a realm
// whose counts are unavailable.
async function readRealmIndexCountsRun(
  { consumingRealm }: FederatedReadInput,
  clearance: Clearance,
  { reconciler }: Pick<Reads, 'reconciler'>,
): Promise<FederatedRead<RealmIndexCountsEntry>> {
  let mounted = await mountRealms(
    readableRealms(clearance),
    reconciler,
    consumingRealm,
  );
  let entries = await readEach(mounted, 'index counts', async (realm, url) => ({
    realm: url,
    counts: await realm.getIndexCounts(),
  }));
  return { entries };
}

async function readCardTypeSummariesRun(
  { consumingRealm, searchKey, page }: CardTypeSummariesInput,
  clearance: Clearance,
  { dbAdapter, reconciler }: Pick<Reads, 'dbAdapter' | 'reconciler'>,
): Promise<CardTypeSummaries> {
  let realmList = readableRealms(clearance);
  let [publicReadableRealms, mounted] = await Promise.all([
    getPublicReadableRealms(dbAdapter, realmList),
    mountRealms(realmList, reconciler, consumingRealm),
  ]);

  // Each realm's summaries come partitioned, `{ instances, files }`. Both
  // arms are federated into one flat list, each entry tagged with its
  // `kind`, so a client (CardsGrid, say) can partition the list back into
  // "All Cards" and "All Files".
  let perRealm = await readEach(
    mounted,
    'card type summary',
    async (realm, realmURL) => {
      let summaries = await realm.realmIndexQueryEngine.fetchCardTypeSummary();
      return (
        [
          ['instance', summaries.instances],
          ['file', summaries.files],
        ] as const
      ).flatMap(([kind, arm]) =>
        arm.map(
          (summary): FederatedCardTypeSummaryEntry => ({
            type: 'card-type-summary',
            id: summary.code_ref,
            attributes: {
              displayName: summary.display_name,
              total: summary.total,
              iconHTML: summary.icon_html,
              kind,
            },
            meta: { realmURL },
          }),
        ),
      );
    },
  );
  let entries = perRealm.flat();

  if (searchKey) {
    let lowerSearch = searchKey.toLowerCase();
    entries = entries.filter(
      (entry) =>
        entry.attributes.displayName?.toLowerCase().includes(lowerSearch) ||
        entry.id?.toLowerCase().includes(lowerSearch),
    );
  }

  // Sorted by display name, so a page is a stable slice.
  entries.sort((a, b) =>
    (a.attributes.displayName ?? '').localeCompare(
      b.attributes.displayName ?? '',
    ),
  );

  let total = entries.length;
  if (page) {
    let start = page.number * page.size;
    entries = entries.slice(start, start + page.size);
  }
  return {
    entries,
    total,
    publicReadableRealms: [...publicReadableRealms],
  };
}
