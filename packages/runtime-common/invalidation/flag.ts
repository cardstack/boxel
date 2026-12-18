// Derived fields are on for a realm whose `realm.json` sets
// `config.derivedFields: true`. This is a rollout switch: it goes away once
// what derived fields cost a realm is keyed on "this realm declares such
// fields". Every derived-field entry point asks this first, so a realm without
// the setting behaves exactly as it did before any of this code existed.
export function derivedFieldsEnabled(
  config: Record<string, unknown> | undefined,
): boolean {
  return config?.derivedFields === true;
}
