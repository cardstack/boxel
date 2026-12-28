# Pret UI

Pret UI is a Boxel UI kit: typed Glimmer components with Pret UI's own visual layer on boxel-ui's structural bones.

This directory is both a pnpm workspace package and a realm.

- **Host**: a workspace dependency on `@cardstack/pretui`. `package.json#exports` maps every subpath to its `.gts` source, so `import { Button } from '@cardstack/pretui/components/button'` compiles into the host bundle per file and only imported components ship.
- **Cards**: the same spelling, `@cardstack/pretui/…`. Host serves the library modules to card code from its own bundle, as it serves base, so host, base, card code, and Pret UI's relative imports share one copy of each module. A library change reaches cards with a host deploy, and reaches stored HTML when the card is prerendered again.
- **Realm**: the realm-server also serves this directory as the realm `@cardstack/pretui/`: the library source for `boxel parse` and code mode, and the realm-only showcase, usage pages, examples, demos, and their fixtures, which the loader fetches and compiles. `packages/host/scripts/check-bundled-pretui.mjs` lists which modules are realm-only and why.

## Layout

Flat, dot-suffixed, one name per component:

```
components/button.gts          the component, its signature, its scoped CSS
components/button.test.gts     the component's tests (run through the host test harness)
components/button.md           the component's write-up
components/button.usage.gts    the component's usage page (knobs + API docs)
components/button.examples.gts the component's example gallery
internal/<module>.gts          helpers shared by several components, not components themselves
helpers.gts                    template helpers for host and cards (eq, and, add, element, …)
pretui-primitives.gts          shared axis types and resolvers
pretui-component.gts           PretUISpec, the kit's Spec card
docs/catalog-taxonomy.md       how each component is classified: category, tier, tags
```

Names are kebab-case, and every component has exactly one module, named after it. Aliases (`Callout`, `PinInput`, …) are one-line modules re-exporting their target. Imports name the file itself: the realm loader resolves file extensions only and has no directory-implies-index fallback, so there are no barrels. A component file reaches the package root with `../`; a sibling component is `./select`. Files here, tests and realm pages included, never import each other through `@cardstack/pretui/`: `boxel test` loads that spelling from the copy the CLI ships, not this source, so lint rejects it.

Spec instances for these components live in the catalog realm, not here.

Git tracks some files the realm leaves out: `.boxelignore` lists them (the `*.test.gts` files and `scripts/`). The indexer skips what it lists, and the deploy's rsync excludes the same list, so a new kind of non-card file added to the package belongs there. Keep its lines to simple patterns with no `!`, since rsync reads the file as filter rules and a `!` line clears the whole list.

## Cascade layers

Every component's `<style scoped>` content sits in one of two layers, so a caller's unlayered CSS overrides any component without a more specific selector or `:deep()`:

- `@layer PretComponent` for a component that styles only its own elements.
- `@layer PretComposite` for a component that restyles another Pret UI component, whether through `:deep()` or a class it passes onto that component's root. The block starts with `@layer PretComponent, PretComposite;`, so the composite wins by layer order whichever stylesheet loads first.

A rule that restyles a boxel-ui component goes in `PretComponent` too: Pret UI's layers sort above all of boxel-ui's. That holds only while the boxel-ui component's own CSS is layered, since unlayered CSS beats any layer; layer that component first.

The `Pret` prefix matters because layer names are document-global. Usage pages and their shell (`freestyle-usage`, the `usage-*` argument rows and `internal/freestyle`), example galleries and `pretui-component.gts` stay unlayered: they are callers of the kit, and their styles win the way any caller's do.

## On the secure origin

The secure origin's pages (`packages/secure-origin`) use Pret UI's components where they can ship there, and everything that origin serves can read every password typed on it. So a Pret UI module the pages ship is held to the origin's rules ([ADR 019](../../docs/adr/019-build-the-secure-origins-pages-as-their-own-ember-app-on-pret-ui.md)): Pret UI, and the boxel-ui and other packages it reaches, are allowed there as a whole, but nothing it reaches may import the base realm (§1.3), and it must run under the origin's Content Security Policy (§1.5), boxel-ui components it renders included. That means no bound `style` attribute and no `<style>` element added at run time or left unscoped. A component sets a per-instance value (a hue, a size) only through the CSSOM (`element.style.setProperty`), with the `keepStyle` modifier (`internal/keep-style.gts`) and no `style` binding beside it; `keepStyle` also keeps a caller's own `style`. Spinner, LoadingState, Alert, Badge, Indicator, Chip, StatusChip, Token, FieldError, KeyValue and ProgressBar are written this way, and each one's tests check that it renders no `style` attribute. The origin's lint and its build record cover each module it ships (§1.5, §1.8), so a change to one is reviewed as a change to the origin.

## Development

```sh
pnpm lint          # ember-template-lint + ember-tsc
```

The kit's remaining components live in the `cardstack/pretui` repo and move here in batches.
