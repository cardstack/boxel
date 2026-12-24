// The realms whose modules the host compiles into its bundle, and the modules
// of each it leaves out, by path in the realm without an extension.
//
// `lint:bundled-base` and `lint:bundled-pretui` check that the host bundles
// exactly the modules this says it does.
const BUNDLED_REALMS: { prefix: string; realmOnly?: RegExp }[] = [
  { prefix: '@cardstack/base/' },
  {
    prefix: '@cardstack/pretui/',
    realmOnly: new RegExp(
      [
        // Usage pages, example galleries and the data they show.
        '\\.(usage|examples)$',
        '^internal/[^/]*-fixtures$',
        // The realm's own pages, and the registries behind them.
        '^(demo|showcase)-[^/]*$',
        '^(showcase|docs)/',
        '^pretui-(home|overview|component)$',
        '^(examples|examples-listing|example-gallery|media-examples|registry)$',
      ].join('|'),
    ),
  },
];

// Whether the host serves a module from its bundle, given the module's
// canonical identifier. The browser records such a module as a dependency, and
// none of what it imports.
export function isBundledModule(identifier: string): boolean {
  return BUNDLED_REALMS.some(
    ({ prefix, realmOnly }) =>
      identifier.startsWith(prefix) &&
      !realmOnly?.test(identifier.slice(prefix.length)),
  );
}
