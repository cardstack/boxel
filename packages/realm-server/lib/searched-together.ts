import { realmsThatOptOut, type DBAdapter } from '@cardstack/runtime-common';

/**
 * The realms that a search naming these reads. Of several, one that opted out
 * of searches across realms (`RealmConfig.excludedFromFederatedSearch`) is
 * passed over. When every one of them did, they are what the search is for.
 */
export async function searchedTogether(
  dbAdapter: DBAdapter,
  realms: string[],
): Promise<string[]> {
  if (realms.length < 2) {
    return realms;
  }
  let out = await realmsThatOptOut(
    dbAdapter,
    realms,
    'excludedFromFederatedSearch',
  );
  let searched = realms.filter((realm) => !out.has(realm));
  return searched.length > 0 ? searched : realms;
}
