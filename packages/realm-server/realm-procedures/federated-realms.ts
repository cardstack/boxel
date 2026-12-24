// What the realm server's procedures read of the realms a federated call
// names (`procedures/federated-reads.ts`, `procedures/search-entries.ts`): the
// realm server's narrow face of each realm, as the realm's own procedures
// read their realm through `RealmProcedureHost`. A procedure reads a realm
// only through this, never through `Realm`, so it states what it reads and
// is tested without a realm (ADR 055 §1.3). `lib/federated-realms.ts` is its
// one implementation, over the realms the reconciler mounts.

import type {
  AnonymousCaller,
  AnonymousCount,
  CardTypeSummary,
  EntryCollectionDocument,
  RealmIndexCounts,
  RealmInfo,
  SearchEntryQuery,
  SearchOpts,
} from '@cardstack/runtime-common';
import type { OperationCore } from '@cardstack/runtime-common/card-operations';

export interface FederatedRealms {
  // The realms, of `urls`, that no realm this server serves is registered
  // under, in the order named.
  unregistered(urls: string[]): Promise<string[]>;
  // Mounts each realm, or finds it already mounted, positional with `urls`;
  // a realm that won't mount is `undefined`. The realm whose render asked
  // (`consumingRealm`) is read where it is already mounted. One realm is
  // always the same `FederatedRealm`, however often it is asked for.
  mount(
    urls: string[],
    opts?: { consumingRealm?: string | null },
  ): Promise<Array<FederatedRealm | undefined>>;
  // The realm, where it is already mounted, without mounting it.
  held(url: string): FederatedRealm | undefined;
  // Whether the realm may name a policy: false only where it is known to
  // name none, so it isn't mounted to be asked.
  mayNamePolicy(url: string): Promise<boolean>;
  // The realms, of `urls`, whose policy admits a search from a caller who
  // isn't signed in, with the caller each admitted, by realm URL.
  admitAnonymousSearch(
    urls: string[],
    request: Request,
  ): Promise<Map<string, AnonymousCaller>>;
}

// One mounted realm, as the federated procedures read it.
export interface FederatedRealm {
  // The URL the realm is served from.
  url: string;
  // Its info with its index counts and timestamps, for the workspace chooser.
  detailedInfo(): Promise<RealmInfo>;
  // Its cards, files and definitions, counted.
  indexCounts(): Promise<RealmIndexCounts>;
  // The types its index holds, with how many of each, split into card
  // instances and files.
  cardTypeSummary(): Promise<{
    instances: CardTypeSummary[];
    files: CardTypeSummary[];
  }>;
  // Its search, for one realm of a federated search's fan-out.
  searchEntries(
    query: SearchEntryQuery,
    opts?: SearchOpts,
  ): Promise<EntryCollectionDocument>;
  // What a named query's declaration and a policy's scope are read through.
  operationCore: OperationCore;
  // Counts one search by a caller `admitAnonymousSearch` admitted against
  // the caller's budget here.
  countAnonymousSearch(
    request: Request,
    caller: AnonymousCaller,
  ): Promise<AnonymousCount>;
  // The ids of its grants whose blocklists let a caller `admitAnonymousSearch`
  // admitted read a card, load its code or search, which decide what a search
  // sends them.
  anonymousVisitorGrants(caller: AnonymousCaller): Promise<string[]>;
}
