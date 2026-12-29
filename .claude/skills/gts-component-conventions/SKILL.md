---
name: gts-component-conventions
description: Styling and authoring conventions for `.gts` components and their CSS in the host and Pret UI packages, plus how to diagnose a `<template>` that glint or ESLint silently fails to find in a `.gts` file. Use whenever writing, reviewing, or refactoring a `.gts` component, a `<style scoped>` block, or a glimmer template — especially component-styling review passes ("apply these design-review notes", "clean up this component's CSS") and when a `.gts` file mysteriously fails to type-check or lints with phantom unused-import errors. Triggers on editing component markup/CSS, adding SVG icons, writing conditional class names, choosing colors or units, improving or designing a Pret UI component's API or behavior (benchmark against reference design systems), and any cascading "Cannot find name 'template'" or template-was-dropped symptom.
---

# `.gts` Component Conventions

Two things live here:

1. **Design-review guidelines** (from Burcu) for component markup and CSS — apply when writing or reviewing any `.gts` component or `<style scoped>` block.
2. **A missing `<template>`** — how to diagnose a template that a tool silently fails to find. Read part 2 the moment a `.gts` file fails to type-check or lints with phantom errors after an edit.

Root font-size is the browser default **16px**, so `1rem === 16px`. There is no `html { font-size }` override.

---

## Part 1 — Component & CSS guidelines

### 1. Target DOM elements with `data-*` attributes, not class names

Use a non-test `data-*` attribute when runtime code needs to find an element. Keep the class for styling so CSS refactors can rename it without breaking the lookup.

```ts
// Wrong — JS coupled to a styling class
let marker = el.closest('.adorn-context');

// Right — class stays for CSS; data attribute is the JS contract
let marker = el.closest('[data-adorn-context]');
```

```hbs
<div class='adorn-context' data-adorn-context ...attributes>
```

Reserve `data-test-*` attributes for tests. The host production build strips them. Follow the [production-safe selector rules](../../../AGENTS.md#production-safe-selectors) for third-party markup.

### 2. Use scalable units (`rem`) instead of `px`

Convert dimensional CSS values — `width`/`height`, `padding`, `margin`, `gap`, `border-radius`, `font-size`, `clip-path` offsets, positioning insets — to `rem` (divide px by 16). Prefer the existing `--boxel-sp-*`, `--boxel-font-size-*`, and radius tokens when one fits.

```css
gap: 0.3125rem; /* was 5px */
padding: 0.1875rem 0.4375rem; /* was 3px 7px */
font-size: 0.625rem; /* was 10px */
```

**Leave as-is:** SVG-internal coordinates (`viewBox`, `cx`, `r`, `stroke-width`, path `d`), and JS pixel math against `getBoundingClientRect()` — those aren't CSS layout units. Hairline values stay in px, matching AGENTS.md: border widths (`1px`), focus outline widths and offsets (`2px`), `box-shadow` offsets, blurs and spreads. They should stay crisp rather than scale with font size. Letter spacing is never px: themed code (Pret UI, cards, base) reads its typography role's token, such as `--boxel-body-letter-spacing`, and host app chrome uses the fixed `--boxel-lsp-*` steps.

### 3. Use semantic color tokens

Read the contract token for the UI role directly, so the color follows the active theme. A contract token may fall back only to another contract token: `var(--card)` or `var(--card, var(--background))`, never `var(--card, var(--boxel-light))` or `var(--card, #fff)`. A per-instance knob the component documents may fall back to its contract token. Name a new shared token by its role, not its hue. Keep raw color values out of component declarations, and palette primitives out of themed ones (Pret UI, cards, base). Host app chrome, which no theme reaches, reads `--boxel-*` primitives where a role token would resolve wrong, such as the shades of a fixed-dark panel, hoisted into variables on the component root. A component that deliberately opts out of the theme, such as a capture keyed on file content, follows boxel-ui-guidelines' `use-boxel-design-tokens-for-theming.md`: its own prefixed variables point at the primitives, and a literal appears only for an exact value they don't carry.

Pair a surface with its foreground token, such as `--background` with `--foreground` or `--card` with `--card-foreground`. Use `--primary` and `--primary-foreground` for primary actions and highlight fills. `--accent` and `--accent-foreground` are a separate role, not the highlight. `--boxel-highlight`, `--boxel-highlight-hover` and `--boxel-highlight-foreground` are fixed values that no theme changes, so use them only in host app chrome.

| Palette primitive                               | Semantic role token             |
| ----------------------------------------------- | ------------------------------- |
| `--boxel-100` (muted surface / track)           | `--muted`                       |
| `--boxel-500` (secondary text)                  | `--muted-foreground`            |
| `--boxel-450` (tertiary text)                   | `--subtle-foreground`           |
| `--boxel-light` / `--boxel-dark` (base bg/text) | `--background` / `--foreground` |

```css
/* Wrong — primitive palette, doesn't theme */
color: var(--boxel-500);
background-color: var(--boxel-100);
/* Right — semantic role, themed light + dark */
color: var(--muted-foreground);
background-color: var(--muted);
```

### 4. Conditional class names: `cn` in host and card code, `data-*` state in Pret UI

In host and card code, use `cn` to assemble conditional class names instead of inline `{{if}}`/`{{unless}}` inside a class string. Pass base classes as positional arguments and conditional classes as named boolean arguments. Import it from `@cardstack/pretui/helpers` (`import { cn } from '@cardstack/pretui/helpers';`), not from `@cardstack/boxel-ui/helpers` (ADR 009 §1.3). The two take the same arguments, so moving an existing import changes only its path.

```hbs
{{! Wrong }}
<div class='adorn-label {{if @compact "compact"}} {{unless (has-block "dropdown") "no-menu"}}'>

{{! Right }}
<div class={{cn 'adorn-label' compact=@compact no-menu=(unless (has-block 'dropdown') true)}}>
```

The rewrite preserves the same class names in this example.

In Pret UI, put a component's state on a `data-*` attribute (`data-state`, `data-size`, `data-kind`) and select on it in scoped CSS, such as `.pretui-btn[data-size='s']`, instead of toggling a class. Where a Pret UI component does need a class list, it uses `cn` from `packages/pretui/helpers.gts`. Moving an existing state class to a `data-*` attribute breaks anything that selects the old class, so update those uses in this repository in the same change, and give a use in another repository its own paired change or ticket.

### 5. SVGs: keep them separate, stroke/fill with `currentColor`

- Use an icon from `@cardstack/boxel-icons` (e.g. `import CheckIcon from '@cardstack/boxel-icons/check'`) when one fits. Otherwise factor the SVG artwork into a dedicated icon **component**, rather than duplicating raw `<svg>` markup. Ship compressed/optimized SVG.
- Make the themeable parts `stroke='currentColor'` / `fill='currentColor'` so a parent can color the icon via `color:`. Parts that are intentionally a fixed color (e.g. a dark circle behind a themeable check) reference a token instead of a literal: the role's contract token in themed code, a `--boxel-*` token only in host app chrome (§3).

```hbs
{{! themeable check follows the parent's color }}
<path d='…' stroke='currentColor' />
{{! host chrome: fixed dark disc → token, not a hex literal }}
<circle cx='7' cy='7' r='7' fill='var(--boxel-highlight-foreground)' />
```

### 6. Don't use the `font` shorthand in themed code

The `font` shorthand requires (and therefore resets) `font-family`, so it drops the inherited themed family. In themed code (Pret UI, cards, base), set the axes you actually mean — `font-weight`, `font-size`, `line-height` — and let `font-family` inherit. The bundled `--boxel-font-*` tokens (e.g. `--boxel-font-xs`) are themselves `size/line-height family` shorthands, so feeding them to `font:` is the same trap; use the split `--boxel-font-size-*` + `--boxel-line-height-*` tokens instead. `font: inherit` is fine, since it inherits the family too.

```css
/* Wrong — resets font-family off the themed family */
font: 500 var(--boxel-font-xs);
/* Right — themed family inherited */
font-weight: 500;
font-size: var(--boxel-font-size-xs);
line-height: var(--boxel-line-height-xs);
```

Host app chrome is the exception: no theme reaches it, so pinning the Boxel family is the point, and `font: 500 var(--boxel-font-xs)` is its house style.

### 7. Reach for an existing Pret UI component before hand-rolling

Before building a common UI primitive — progress bar, pill, button, avatar, tabs, tooltip, badge — check Pret UI for one: `packages/pretui/components/`, imported per file as `@cardstack/pretui/components/<name>`. For a component only host uses, check `packages/host/app/components/`. The shared components are already themed (they consume `--primary`/`--muted`/etc.) and carry their accessibility markup, so reusing one is both less code and correct-by-default. Hand-roll only when nothing fits, and surface the gap. New code doesn't take a component from `@cardstack/boxel-ui/components` when Pret UI has one for the job, and a missing component is added to Pret UI (or to host, when only host uses it), not to boxel-ui (ADR 009 §1.1).

```hbs
{{! Wrong — a hand-rolled track + fill div you then have to theme yourself }}
<div class='bar'><div class='fill' style={{this.widthStyle}}></div></div>
{{! Right — the shared, themed component }}
<ProgressBar @value={{this.percent}} @max={{100}} />
```

```ts
import { ProgressBar } from '@cardstack/pretui/components/progress-bar';
```

### 8. Benchmark Pret UI components against reference design systems

When designing, extending, or reviewing a **Pret UI** component (`packages/pretui/components/**`), don't reason about its API and behavior from scratch — compare it against how the mature design systems solve the same control, and use the differences as a checklist. Each reference is authoritative for something different:

- **React Aria (Adobe)** — behavior and accessibility contracts: keyboard support, focus management, controlled-state semantics, RTL. If React Aria handles an interaction (e.g. hit-target padding, direction-aware thumb travel), treat its absence here as a gap to justify, not a default.
- **Radix / shadcn** — API shape: controlled vs. uncontrolled props, form participation (`name`/`value` reaching the real input), where `...attributes`-equivalents land, composition via slots/blocks.
- **Material (Google)** — interaction polish and metrics: minimum touch targets, pressed/hover states, motion (including `prefers-reduced-motion`).
- **WAI-ARIA APG** — the normative keyboard/ARIA contract for the role itself; check it before trusting any library's interpretation.

The method: enumerate what the references do that the Pret UI component doesn't, rank the differences (a11y/correctness first, API second, polish last), and adopt _patterns_, not wholesale code — everything still lands as Pret UI idiom (semantic tokens, `--pretui-*` override knobs, `<style scoped>` inside `@layer PretComponent`, native elements over ARIA re-implementations).

Worked example: the Switch review that produced this section measured the component against those four references and yielded, in rank order — fully controlled state with the arg as single source of truth (Radix/React Aria's controlled contract), WCAG 2.5.8 hit-target extension and RTL thumb travel (React Aria), form participation and a visible-label block (Radix/React Aria API shape), reduced-motion guards, pressed-state affordance, and `cursor: not-allowed` (Material/shadcn polish). None of those came from intuition; all came from asking "what do the reference systems do here that we don't?"

---

## Part 2 — A missing `<template>`

When a tool fails to find a `<template>` in a `.gts` file, its errors point away from the cause:

- glint reports cascading type errors starting with `Cannot find name 'template'` at the first `<template>` tag.
- ESLint reports `no-unused-vars` on imports or variables that only the template uses, while type checking passes.

No known input triggers this with the current glint, ESLint, Prettier and template-lint. Don't rewrite regex literals or template comments on a hunch: find the hunk that brings the errors back. Compare the file with the last version that parsed, reapply the changed hunks one at a time, and run `pnpm exec eslint <file>` from the package directory after each. A package whose lint config is `baseImportsOnlyConfig()` (Pret UI, experiments-realm, test-realm-cards) doesn't turn on `no-unused-vars`, so turn it on there with the repository's options (`NO_UNUSED_VARS` in `eslint/shared.mjs`):

```sh
pnpm exec eslint --rule '{"@typescript-eslint/no-unused-vars": ["error", {"argsIgnorePattern": "^_", "varsIgnorePattern": "^_", "caughtErrors": "none"}]}' <file>
```
