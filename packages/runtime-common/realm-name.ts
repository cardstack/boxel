// What a realm is called when its `realm.json` gives it no name.
export const UNNAMED_REALM = 'Unnamed Workspace';

// The name a realm's `realm.json` gives it, from the parsed file. Everything
// that says what a realm is called takes it from here, so that an indexed
// value and a live one agree.
export function realmNameIn(realmConfig: unknown): string {
  let name = (
    realmConfig as {
      data?: { attributes?: { cardInfo?: { name?: unknown } | null } };
    } | null
  )?.data?.attributes?.cardInfo?.name;
  return typeof name === 'string' ? name : UNNAMED_REALM;
}
