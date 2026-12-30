## What it is

A stack of disclosure panels: headers you click to reveal content. Use it when several sections belong together and the user needs only one or two at a time — FAQs, a settings page with grouped options, a long record split into topics. If the sections are peers and only one should ever be visible, use **Tabs**. If the sections are part of a form and their contents can be invalid, use **FormSection**, which knows about issue counts and can open itself when a submit is refused. If it is a single collapse, `<details>` is enough.

## The contract

```
@displayContainer?   — draw the rounded border around the group
@headingLevel?       — 1 to 6: the level of every item's heading (default 3)
<:default as |A|>    — yields { Item }
```

The yielded `A.Item` has `<:title>` and `<:content>` blocks and takes:

```
@id                  — the trigger's DOM id; the panel's is `section-<id>`, so it must be unique on the page
@isOpen              — the item's open state
@onClick?            — the trigger was pressed
@disabled?           — disable the trigger
@headingLevel?       — override the accordion's level for one item
```

**State stays with the consumer.** There is no `type='single' | 'multiple'`, no `value`, no `collapsible` policy — each item is individually controlled, so single-open, multi-open and accordion-with-one-always-open are all things you implement in three lines at the call site. That is more work than Radix's `type` prop.

## Prior art

**Radix `Accordion`** has `type` (`single`/`multiple`, required), `value`/`defaultValue`/`onValueChange`, `collapsible`, `orientation`, and animates via `--radix-accordion-content-height`. **Web Awesome `wa-accordion`** (experimental) has `mode` (`single | single-collapsible | multiple`), `heading-level` (`1`–`6` or `none`), `icon-placement`, `appearance`, cancelable `wa-expand`/`wa-collapse`, and `expandAll()`/`collapseAll()`. Both own the open-state policy that Pret UI leaves to the caller.

Height animates with `grid-template-rows: 0fr → 1fr`, as in **Collapsible**. Nothing is measured, so content that changes size mid-transition still lands at the right height. Radix publishes a measured pixel height instead.

Where it is behind: no `mode` policy (you write it) and no `expandAll`/`collapseAll`.

## Accessibility

Governing pattern: APG **Accordion**. It requires the title in a `button` that is the only element inside a heading of the right level, `aria-expanded` on the button, and `aria-controls` pointing at the panel.

- **Set the heading level.** Each title is a level 3 heading by default. Pass `@headingLevel` as one more than the heading the accordion sits under, so the page's outline has no gap.
- **The keyboard contract is Enter/Space to toggle, and Tab and Shift+Tab to move.** Each trigger is its own tab stop. Arrow keys, Home and End are not part of the pattern.
- **Closed content is inert**: it stays in the DOM, out of the tab order and the accessibility tree. **FormSection** differs, because it keeps its fields registered so their issues still route.
- **Each panel is a `region` named by its title.** APG advises against regions past about six panels, since each one is a landmark.
- **The trigger is `type='button'`**, so an accordion inside a form never submits it.
- **Reduced motion** drops every transition; a panel opens and closes at once.

## Theming

Text takes the body role (`--boxel-body-font-size`, `--boxel-body-line-height`, `--boxel-body-letter-spacing`), and color is inherited, so the accordion reads correctly on any surface. Borders are `--border`, the focus outline is `--ring`, the chevron is `--muted-foreground`, and the container's corner is `--boxel-border-radius`. Open content has `--boxel-sp-2xs` of space above and below it, which keeps it clear of the focus outline.

A caller can set these properties on the accordion or any ancestor:

| Property                                    | Default             |
| ------------------------------------------- | ------------------- |
| `--pretui-accordion-title-font-size`        | the accordion's own |
| `--pretui-accordion-title-font-weight`      | `600`               |
| `--pretui-accordion-trigger-padding-block`  | `--boxel-sp-xs`     |
| `--pretui-accordion-trigger-padding-inline` | `0`                 |

Motion is the kit's: `--pretui-dur-snap` (default `180ms`) and `--pretui-ease-snap` (default `ease`) time the panel and the chevron.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.

## React ecosystem

A stack of **Collapsible**s. Single-panel disclosure is **Collapsible**
itself (Aria `Disclosure`), which animates its own height and keeps its
region mounted. Agent `type=single|multiple` maps to "one open" vs "many
open".
