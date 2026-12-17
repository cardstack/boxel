// What the federated reads (`procedures/federated-reads.ts`) read of a realm:
// the realm server's narrow face of each realm a call names, as the realm's
// own procedures read their realm through `RealmProcedureHost`. A procedure
// reads a realm only through this, never through `Realm`, so it states what
// it reads and is tested without a realm (ADR 055 §1.3).
// `lib/federated-realms.ts` is its one implementation, over the realms the
// reconciler mounts.

import type {
  CardTypeSummary,
  RealmIndexCounts,
  RealmInfo,
} from '@cardstack/runtime-common';

export interface FederatedRealms {
  // Mounts each realm, or finds it already mounted, positional with `urls`;
  // a realm that won't mount is `undefined`. The realm whose render asked
  // (`consumingRealm`) is read where it is already mounted.
  mount(
    urls: string[],
    opts: { consumingRealm: string | null },
  ): Promise<Array<FederatedRealm | undefined>>;
}

// One mounted realm, as the federated reads read it.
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
}
