## What it is

A single binary choice, rendered as a label-wrapped native checkbox with a custom face. Use it for opt-ins, "select this row", and any independent on/off that is _submitted with a form_ or read as part of a set. If the toggle takes effect immediately with no save step, use **Switch** — that is the real distinction between the two, not shape. For one-of-many use **RadioGroup**; for many-of-many from a list use **MultiSelect** or **DuelingPicklist**; for filter chips use **FilterChips**.

## The contract

```
@label?, @controlId?, @checked?, @defaultChecked?, @disabled?
@required?, @invalid?, @indeterminate?
@onCheckedChange?(checked: boolean)
<:default>   — the label's content when it needs markup; wins over @label
Element: HTMLInputElement
```

`@controlId` is the input's id, so a **Field**'s `<label for>` points at it: the checkbox is then named by the Field's label and its own.

**The outer element is the `<label>`, but `...attributes` land on the input.** The input sits _inside_ its label, so the implicit association exists whether or not text is rendered, and clicking anywhere in the row toggles. Attributes go to the input, as on Input and NativeSelect, so `name`, `value`, `form`, `aria-describedby` and `aria-invalid` take effect and a test hook selects the input itself. A caller that lays out the row sets `--pretui-checkbox-gap`, `--pretui-checkbox-align` and `--pretui-checkbox-justify` on an element it owns; a `class` on the Checkbox styles the box, not the row.

`@required` is the native attribute, so the form won't submit while the box is unticked. `@invalid` sets `aria-invalid` and draws a 2px error edge, ticked or not, unless the box is disabled; an `aria-invalid` passed as an attribute draws it too. The edge is `--destructive-ink`, mixed evenly with `--destructive` in the dark scheme, and its second pixel goes inward, so the box keeps its size. The edge is color alone, so pair `@invalid` with visible error text that the box points at through `aria-describedby`, or a Field's message. `@indeterminate` sets the input's `indeterminate` property, which assistive technology reads as mixed and the face draws as a bar. It is controlled: a click reports the next checked value and the box stays mixed until the owner clears it. React Aria's `isInvalid`, `isRequired` and `isIndeterminate` are accepted as aliases.

**Hybrid controlled/uncontrolled**, the kit-wide idiom: `@checked ?? @internal`, with `@internal` written only when `@checked === undefined`. `@onCheckedChange` receives a boolean read off the event target, never the event.

The face is `appearance: none` plus a `clip-path` polygon check mark on `::before` — no SVG, no icon dependency, and it inherits `--primary-foreground` so the tick recolors with the theme.

## Prior art

**Web Awesome `wa-checkbox`** is a form-associated custom element with `checked`, `indeterminate`, `required`, `value`, `size`, `hint`, and full constraint-validation participation. **Radix `Checkbox`** composes `Root` + `Indicator`, uses `checked` with the three-state value `'indeterminate'`, and renders a visually-hidden native input for form submission. **React Spectrum** exposes `isSelected`/`defaultSelected`/`isIndeterminate`/`isInvalid` and requires children as the label. **shadcn** wraps Radix.

Where Pretui is better: it is a _real_ native input in a real label. Radix and Web Awesome both build a custom control and then reintroduce a hidden native input to get form participation back; Pretui never leaves the platform, so `form` association, `name`/`value` submission, `:checked` styling, and screen-reader semantics are free and cannot drift.

Where Pretui is thinner, and it matters:

- No `name`/`value` args; pass them as attributes, which reach the input.
- No size axis, unlike Button and the rest of the control family.

## Accessibility

Native `<input type="checkbox">`; no APG pattern required, and that is the right answer. Keyboard contract is the platform's: Tab to focus, Space to toggle. Implicit labelling comes from the wrapping `<label>`.

Honest gaps:

- **`@label` is optional and nothing enforces a name.** `<Checkbox />` with no `@label`, no block and no `aria-label` (which reaches the input) produces an unnamed control. It is easy to reach for in a table row's select column and end up with a grid full of unlabelled checkboxes.
- **`@disabled` uses the native attribute**, removing the control from the tab order — so a disabled checkbox cannot be discovered or read by a keyboard user scanning the form. Spectrum and Web Awesome behave the same way, so this is conventional, but `aria-disabled` would be kinder in a long form.
- **`--boxel-disabled-opacity` (0.45) for disabled** will fail text contrast against most themes' backgrounds.
- **A bare box is a 15px target.** With a label the whole row is the target; a box without one, such as a table's select column, needs the 24px spacing WCAG 2.5.8 allows instead.
- **Focus-visible paints its own ring**: `outline: 2px solid var(--ring)` with a 2px offset, since `appearance: none` discards the UA ring.
- Under forced colors (Windows High Contrast) the platform's checkbox, drawn in the system colors, stands in for the painted face, so the checked state still shows.

## Theming

`--pretui-checkbox-gap` and `--pretui-checkbox-align` (the row's gap and the box's alignment against a label of several lines; default `0.5rem` and `center`), `--pretui-checkbox-justify` (where the box and label sit along a row wider than they are, such as `center` for a box alone in a table cell; default `normal`), `--pretui-control-rest` (falling back to `--field`), `--pretui-control-border` (the unchecked edge, falling back to `--muted-foreground`, since `--input` is too faint to mark it at 3:1), `--pretui-control-checked-border` (the checked edge, falling back to `--primary` mixed with `--border`; a theme whose `--primary` is too faint for a 3:1 edge sets an ink here), `--pretui-control-hover` (falling back to `--hover`), `--primary` (checked and mixed fill), `--primary-foreground` (the tick and the bar), `--destructive-ink` (the invalid edge) and `--destructive` (mixed into it in the dark scheme), `--border` (mixed into the checked hairline), `--pretui-edge-highlight` (the inset top highlight that gives the checked box its pressed-metal read), `--pretui-dur-snap` / `--pretui-ease-snap`, `--text-ui-md` (the label's size, falling back to `--boxel-font-size-xs`). An invalid **Field**, and an invalid or warning **FormField**, set `--pretui-control-border` for the boxes inside them; a read-only **FormField** leaves it alone. An enabled invalid box ignores `--pretui-control-border`, `--pretui-control-checked-border` and `--pretui-edge-highlight` set above it.

The 15px box, 3px radius and 9px tick are fixed; a theme cannot scale the control. If a theme sets `--primary` very light, the tick (painted `--primary-foreground`, usually white) disappears — define both together, as with Button's tone/on-tone pairs.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.

## React ecosystem

Accept `isSelected` / `isIndeterminate` / `isDisabled` / `isRequired` / `isInvalid`. Card-shaped
choices are **CheckboxCard**.
