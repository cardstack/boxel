---
status: proposed
date: 2026-12-11
scope:
  - packages/host/app/components/**
  - packages/host/app/templates/**
  - packages/host/index.html
  - packages/boxel-ui/src/styles/theme.css
  - packages/boxel-ui/src/styles/variables.css
  - packages/boxel-ui/src/components/tooltip/**
  - packages/boxel-ui/src/components/card-container/**
---

# 059. Give host chrome its theme from a `data-theme` stamp, never from the page root

Any card can put a page-wide `<style>` into the document. When it sets the
theme contract's variables on `:root`, Boxel's own interface picks them up,
because host chrome reads the same variables and inherits them from the page
root. In operator mode, the host stamps `data-theme` on `<body>`, so every
element the host renders, portaled menus and tooltips included, takes the
contract from that stamp instead of from `:root`. Regions that render dark keep
their own stamps. Under the stamp, a variable that `theme.css` or
`variables.css` declares on `data-theme` elements, such as a contract token,
doesn't reach the chrome when a card sets it on `:root`. Every other variable
the card sets there still does, including the `--boxel-*` palette and scales
and the `--theme-*` knobs. So do its element rules.

## 1. Decision

### 1.1. Stamp `<body>`

In operator mode, `<body>` MUST carry `data-theme`. The host MUST set the stamp
when operator mode renders. When operator mode goes away, the host MUST put
back the `data-theme` value that `<body>` held before the stamp, or remove the
attribute if `<body>` held none. Host mode, where a published card is the
page, is then unchanged. The stamp MUST NOT go on `<html>`. To style its
chrome, host code MUST NOT set on `:root` or `html` a variable that
`theme.css` or `variables.css` declares on `data-theme` elements, because the
stamp hides it.

### 1.2. Take the value from the scheme the chrome renders in

The `<body>` stamp's value MUST be the scheme operator mode renders in, which
is `light`. A region that renders in another scheme MUST carry its own
`data-theme`, as the AI assistant column and the dashboard do. A card shown
light inside such a region MUST sit in a `data-theme="light"` island. An
app-wide scheme switch MUST change the `<body>` stamp's value. It MUST NOT set
`data-theme` or `.dark` on `<html>`, where the `<body>` stamp would hide it.

### 1.3. Keep every chrome element under a stamp

Every element the host renders in operator mode MUST carry `data-theme` or
have an ancestor that does. This includes content the host portals out of its
component tree: dropdown menus, tooltips, and modals rendered with
`in-element`.

### 1.4. Resolve the typography roles and outline color at the stamp

Under a stamped `<body>`, outside a card, the typography roles and the
outline color MUST resolve against the nearest `data-theme` element. They
MUST NOT inherit a value computed at `:root`. A `data-theme` element inside
a card MUST NOT re-declare them, so a scheme switch in a card's own content
leaves the values its card container passes down. On a page whose `<body>`
has no stamp, a `data-theme` element MUST NOT re-declare them. A `data-theme`
element inside a card MAY still recompute the colors its scheme block derives
from contract tokens, such as `--primary-ink`.

## 2. Rationale

`theme.css` declares the contract on `:root`, on each `data-theme="light"`
element, and on a themed card's scope element, and the dark scheme's colors on
each `data-theme="dark"` element. A custom property that a rule sets on an
element wins over the value the element would inherit. So an element that
carries `data-theme="light"` gets the whole contract from `theme.css`, whatever
a card sets on `:root`, and its descendants inherit from it. A stamp on
`<html>` fails: a card's `:root` rule has the same specificity and comes later.

In a browser check, an unthemed card that set contract tokens on `:root`
recolored the top bar's New button and the search button, changed the corners
and font of every stack card's frame and header, other cards' included, and
recolored the card menu. Regions that already carried `data-theme` kept their
colors. A stamp on the operator mode container restored everything but the
menu, which renders into a container that is a direct child of `<body>`, as
tooltips do. A stamp on `<body>` restored all of them, and the same stamp on
`<html>` restored none. Under the stamp, the focus outline color and the
typography roles still took the card's values, because the stylesheets
computed them on `:root` from contract tokens. §1.4 closes that gap.

One stamp covers regions added later and content portaled out of the tree.
Per-region stamps leave each author to remember them. The `<body>` stamp is
also the one place an app-wide scheme switch would change. The host has no
such switch: each dark region stamps its own scheme, and everything else is
light.

## 3. Considered options

- **Stamp `<body>` (chosen).** One element contains everything the host
  renders, the dropdown and tooltip containers included, and holds the scheme.
- **Stamp each chrome region.** Every new region or portal is a new gap. It
  also doesn't keep `:root` variables working for cards: a stack card's frame
  is chrome, so stamping the frame cuts off the card inside it too.
- **Stamp the operator mode container and each portal target.** The dropdown
  and tooltip containers are outside it, and boxel-ui creates the tooltip
  container at run time, so each new portal needs another stamp.
- **Stamp `<html>`.** A card's `:root` rule ties with it on specificity and
  wins on order.
- **Declare the contract on `body` in `theme.css`.** It would also apply to
  published sites and to apps that theme themselves on `:root`, as
  `theme.css` documents, and break them.
- **Re-declare the typography roles and outline color on every `data-theme`
  element outside a card.** It would also change pages the host never
  stamps: apps that theme themselves on `:root`, as `theme.css` documents,
  and published cards that portal a `data-theme` element out of their card
  container. Inside each `data-theme` element on such a page, the roles and
  outline color would stop following the page's `:root` values.
- **Raise the contract's specificity, or mark it `!important`.** A card can
  match any specificity, and `!important` would also override themed cards'
  scoped stylesheets.
- **Shadow DOM around cards or chrome.** It would stop element rules too, but
  it changes how every card renders and is styled.
- **Rewrite or strip `:root` rules in card styles at run time.** Card styles
  arrive at run time and in prerendered HTML, so this is fragile.

## 4. Consequences

In operator mode, a contract token that a card sets on `:root` reaches
nothing under the stamp, the card itself included. This is intended: an
unthemed card renders the default theme, and a card that wants a theme links
one. A themed card's scope element already re-declares the contract, so such
rules never themed it.

Host mode has no stamp. There, a card's `:root` rule sets the contract
for everything outside a themed card or a `data-theme` element: the card
itself when it is unthemed, the unthemed cards it embeds or opens, and host
mode's own controls, such as a stacked card's close button. An unthemed card
with such a rule looks different in operator mode, the Host submode preview
included, than on its published page. A linked theme's values look the same in
both, because they are scoped to the card.

The stamp replaces only the variables that `theme.css` and `variables.css`
declare on `data-theme` elements. Any other variable, such as a card's own
`--blog-accent`, still inherits from `:root`. That includes the `--boxel-*`
palette and the type, spacing, and radius scales. The rules on the stamp
compute the contract's colors from the palette and the typography roles from
the type scale. Chrome also reads the palette and scales directly. A card's
overrides of them therefore still reach the chrome. The same holds for the
`--theme-*` knobs: every card container computes its type and spacing steps and
its typography roles from them, so a card that sets them on `:root` still
changes the spacing and fonts of the stack card frames in operator mode. A
card's element rules (`body { … }`, `button { … }`) reach the chrome too, and
only shadow DOM would stop them.

A dark stamp declares the scheme's colors. When it is a stamped `<body>` or
sits under one, outside a card, it also re-declares the typography roles and
the outline color (§1.4).
The contract's own fonts and tracking, radius, spacing, control height,
shadows, and chart colors come from the light block alone, and so do
`--success`, `--warning`, `--info`, `--attention`, and their `-foreground`
pairs. The dark regions under the light `<body>` stamp inherit them from it. A
`<body>` stamp switched to dark would leave those reachable from a card's
`:root` rule until `theme.css` declares them on dark stamps too.

## 5. Remediation

Known gaps are listed in
[remediation/059.md](remediation/059.md).
