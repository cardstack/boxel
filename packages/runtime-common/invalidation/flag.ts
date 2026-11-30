// Lattice, which fills derived fields, is on for a realm whose `realm.json`
// sets `config.derivedFields: true`. This is a rollout switch: it goes away
// once what Lattice costs a realm is keyed on "this realm declares such
// fields". Every Lattice entry point asks this first, so a realm without the
// setting behaves exactly as it did before any of this code existed.
export function derivedFieldsEnabled(
  config: Record<string, unknown> | undefined,
): boolean {
  return (
    config?.derivedFields === true ||
    // The spelling this replaced, read for one release.
    config?.lattice === true
  );
}
