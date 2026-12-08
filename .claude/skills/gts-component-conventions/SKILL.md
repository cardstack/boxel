---
name: gts-component-conventions
description: Styling and authoring conventions for `.gts` components and their CSS in the host and Pret UI packages, plus the content-tag `<template>`-detection hazards that silently break `.gts` parsing. Use whenever writing, reviewing, or refactoring a `.gts` component, a `<style scoped>` block, or a glimmer template — especially component-styling review passes ("apply these design-review notes", "clean up this component's CSS") and when a `.gts` file mysteriously fails to type-check or lints with phantom unused-import errors. Triggers on editing component markup/CSS, adding SVG icons, writing conditional class names, choosing colors or units, improving or designing a Pret UI component's API or behavior (benchmark against reference design systems), and any cascading "Cannot find name 'template'" or template-was-dropped symptom.
---

# `.gts` Component Conventions

Two things live here:

1. **Design-review guidelines** (from Burcu) for component markup and CSS — apply when writing or reviewing any `.gts` component or `<style scoped>` block.
2. **content-tag `<template>` hazards** — the parser gotchas that silently drop or mangle a template. Read part 2 the moment a `.gts` file fails to type-check or lints with phantom errors after an edit.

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

Convert dimensional CSS values — `width`/`height`, `padding`, `margin`, `gap`, `border-radius`, `font-size`, `clip-path` offsets, positioning insets — to `rem` (divide px by 16). Prefer the existing `--boxel-sp-*`, `--boxel-font-*`, and radius tokens when one fits.

```css
gap: 0.3125rem; /* was 5px */
padding: 0.1875rem 0.4375rem; /* was 3px 7px */
font-size: 0.625rem; /* was 10px */
```

**Leave as-is:** SVG-internal coordinates (`viewBox`, `cx`, `r`, `stroke-width`, path `d`), and JS pixel math against `getBoundingClientRect()` — those aren't CSS layout units. Hairline values stay in px, matching AGENTS.md: border widths (`1px`), focus outline widths and offsets (`2px`), `box-shadow` offsets, blurs and spreads, and `letter-spacing: 0.5px`. They should stay crisp rather than scale with font size.

### 3. Use semantic color tokens

Reuse the token for the UI role so the color follows the active theme. Give new tokens role-based names and use semantic tokens for fallbacks. Define a shared token for a color role used across components, or a component-scoped custom property for a role local to one component. Keep raw color values and palette primitives out of component declarations.

Pair a surface with its foreground token, such as `--background` with `--foreground` or `--card` with `--card-foreground`. Use `--primary` and `--primary-foreground` for primary UI. Use `--boxel-highlight`, `--boxel-highlight-hover`, and `--boxel-highlight-foreground` for highlight-specific styling.

| Palette primitive                               | Semantic role token             |
| ----------------------------------------------- | ------------------------------- |
| `--boxel-200` (muted surface / track)           | `--muted`                       |
| `--boxel-450` / `--boxel-500` (secondary text)  | `--muted-foreground`            |
| `--boxel-light` / `--boxel-dark` (base text/bg) | `--foreground` / `--background` |

```css
/* Wrong — primitive palette, doesn't theme */
color: var(--boxel-450);
background-color: var(--boxel-200);
/* Right — semantic role, themed light + dark */
color: var(--muted-foreground);
background-color: var(--muted);
```

### 4. Use the `cn` helper for conditional class names

In Glimmer templates across Boxel packages, use `cn` to assemble conditional class names. Pass base classes as positional arguments and conditional classes as named boolean arguments. Prefer Pret UI's export where available and permitted by the package's import rules (ADR 009 §1.3).

```hbs
{{! Wrong }}
<div class='adorn-label {{if @compact "compact"}} {{unless (has-block "dropdown") "no-menu"}}'>

{{! Right }}
<div class={{cn 'adorn-label' compact=@compact no-menu=(unless (has-block 'dropdown') true)}}>
```

The rewrite preserves the same class names in this example.

### 5. SVGs: keep them separate, stroke/fill with `currentColor`

- Factor SVG artwork into dedicated icon **components** (the repo convention — e.g. `selection-checkmark-icon.gts`) or `@cardstack/boxel-icons`, rather than duplicating raw `<svg>` markup. Ship compressed/optimized SVG.
- Make the themeable parts `stroke='currentColor'` / `fill='currentColor'` so a parent can color the icon via `color:`. Parts that are intentionally a fixed brand color (e.g. a dark circle behind a themeable check) reference a token instead of a literal.

```hbs
{{! themeable check follows the parent's color }}
<path d='…' stroke='currentColor' />
{{! fixed dark disc → token, not a hex literal }}
<circle cx='7' cy='7' r='7' fill='var(--boxel-highlight-foreground)' />
```

### 6. Don't use the `font` shorthand

The `font` shorthand requires (and therefore resets) `font-family`, so it drops the inherited themed family. Set the axes you actually mean — `font-weight`, `font-size`, `line-height` — and let `font-family` inherit. The bundled `--boxel-font-*` tokens (e.g. `--boxel-font-xs`) are themselves `size/line-height family` shorthands, so feeding them to `font:` is the same trap; use the split `--boxel-font-size-*` + `--boxel-line-height-*` tokens instead. Reserve `font:` for the rare case you deliberately want a non-themed family.

```css
/* Wrong — resets font-family off the themed family */
font: 500 var(--boxel-font-xs);
/* Right — themed family inherited */
font-weight: 500;
font-size: var(--boxel-font-size-xs);
line-height: var(--boxel-line-height-xs);
```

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

## Part 2 — content-tag `<template>` hazards

Glint and `ember-eslint-parser` use `content-tag` to parse `.gts` files. Its lexer can lose track of `<template>` tags after certain regex literals or comments. The [`.gts` gotchas in AGENTS.md](../../../AGENTS.md#gts-file-gotcha-regex-literals-can-break-content-tag) list the triggers and fixes.

### Recognizing it

- **Outside the template.** A troublesome regex literal can trigger cascading type errors starting with `Cannot find name 'template'` at the first `<template>` tag. Check regex edits before that tag.
- **Inside the template.** A troublesome comment can cause the parser to drop the template body. Type checking may still pass while ESLint reports `no-unused-vars` on imports or variables the template uses. Inspect recent template and scoped-style comments before removing those references.

### Bisecting

Compare the file with the last version that parsed and start with the regex and comment changes. If the trigger is unclear, preserve your edits and reapply the changed hunks one at a time to the last working version. From the package directory, run `pnpm exec eslint <file>` after each hunk to find where the errors return.
