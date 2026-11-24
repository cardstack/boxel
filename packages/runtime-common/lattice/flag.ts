// Lattice is on for a realm whose `realm.json` sets `config.lattice: true`.
// Every Lattice entry point asks this first, so a realm without the setting
// behaves exactly as it did before any of this code existed.
export function latticeEnabled(
  config: Record<string, unknown> | undefined,
): boolean {
  return config?.lattice === true;
}
