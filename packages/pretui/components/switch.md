## What it is

An immediate on/off. The distinction from **Checkbox** is not shape, it is _when the change lands_: a Switch takes effect the moment it is flipped, a Checkbox is a value collected and submitted. If your Switch sits above a Save button, it should have been a Checkbox. For one-of-many use **RadioGroup**; for a pressed/unpressed _action_ use a **Button** with `aria-pressed`.

## The contract

```
@checked?, @defaultChecked?, @disabled?, @controlId?, @label?, @size?
@onCheckedChange?(checked: boolean)
Element: HTMLButtonElement
```

Hybrid controlled/uncontrolled — `@checked ?? @internal`, with `@internal` written only when `@checked === undefined` — the same idiom as Checkbox, RadioGroup, Select, Tabs and Slider.

`@controlId` lands on the element so **Field**/**FormField** can wire `<label for>`. When nothing else names the switch, `@label` does: it renders inside the button as visually hidden text (VisuallyHidden's clip pattern on a plain span, since a switch's children are presentational), so it is read but takes no space. Leave it out when a `<label for>`, a Field or `aria-labelledby` already names the switch, or the name is read twice.

`@size` takes the house scale `xs`–`xl` (and its aliases, `sm`, `lg` and the rest), and sets the font-size from the same `--pretui-size-*` steps Button reads. The track, thumb and travel are in em. `m` is the default: with the default tokens, a 34×20px track with a 16px thumb.

The implementation is a `<button role="switch">` rather than `<input type="checkbox" role="switch">`. That is the one decision worth questioning: the checkbox route keeps native `checked` state, form participation and the platform's own toggle semantics, and it is what React Aria and Web Awesome both do. The button route is simpler to style and is what Radix does. Neither is wrong; the button route just means form submission is entirely on the caller.

The `disabled` guard is doubled — the native `disabled` attribute _and_ an early return in `toggle` — which is belt-and-braces rather than redundant, since `...attributes` could in principle re-enable the element. `type='button'`, `role='switch'`, `aria-checked`, and `data-state` come after `...attributes`, so a caller can't make the switch submit a form, lose its role, or show or report the wrong on/off state.

## Prior art

**APG Switch** is the pattern, and all three respected implementations follow it. **React Aria `useSwitch`** builds on `useToggle` and puts `role="switch"` on a real checkbox input. **Web Awesome `wa-switch`** likewise uses `<input type="checkbox" role="switch">`, and adds ArrowLeft/ArrowRight (RTL-aware) as toggle keys plus a `hint` prop and slot, with `setValue` → `null` when unchecked so unchecked switches submit nothing. **Radix `Switch`** is `Root` + `Thumb` with `checked`/`defaultChecked`/`onCheckedChange`, rendering a visually hidden native input for form participation.

Pretui is deliberately the smallest of the four. Where it is better: the thumb travel is a single `transform` transition on a `data-state` attribute with a `prefers-reduced-motion` opt-out, so the animation is CSS state rather than a JS-driven value, and the whole component has no runtime beyond its click and keydown handlers.

Where it is behind:

- **No arrow-key toggling.** Web Awesome adds Left/Right, which is a small, real usability gain on a settings page.
- **No form participation.** Radix and Web Awesome both submit a value; Pretui submits nothing. `name`/`value` cannot be threaded because there is no input.
- **No hint slot or visible label**, and no invalid state. A visible label belongs to Field or the caller.
- **No glyphs in the thumb.** boxel-ui's Switch drew `@checkedIcon` / `@uncheckedIcon` in the thumb. A caller that labels the two states with icons puts them beside the switch inside a `<label>`, as ThemeFrame does with its sun and moon, so a click on an icon toggles it. Name that switch with `aria-label`: a wrapping label with no text overrides `@label`.

## Accessibility

Governing pattern: APG **Switch**. `role="switch"` and `aria-checked` `'true'`/`'false'` are both present and correct — and notably `aria-checked` is never `'mixed'`, which the Switch pattern forbids (unlike Checkbox, where `mixed` is legal).

Keyboard: it is a native `<button>`, so **Space and Enter both activate**. APG requires Space and permits Enter, so this passes. A button clicks on every Enter keydown, and a held Enter repeats keydown, so the Switch ignores the repeats: holding Enter flips it once, as boxel-ui's did. Space clicks on keyup and can't repeat.

Focus: `:focus-visible` draws a 2px `--ring` outline 2px clear of the track, the same ring as Button and Checkbox. It stays visible on a checked track, whose `--primary` fill would hide a ring drawn flush against it.

Target size: at `m`, with the default tokens, the drawn track is 34×20 CSS px, and a transparent `::before` stretches the hit area to 34×24, the minimum of WCAG 2.5.8. The extra 2px above and below sits outside the button's box, so a control placed closer than that to a Switch shares those pixels with it. At `xs` the track is about 29px wide, still over the minimum.

Direction: the thumb starts at the inline start and travels toward the inline end, so in a right-to-left row a checked switch ends at the left.

Forced colors: the track draws a `ButtonText` edge and the thumb a system color. When on, the track is `Highlight` and the thumb `HighlightText`.

Gaps:

- **A bare Switch still has no name.** Without `@label`, a Field, a `<label for>` or `aria-label`, it is announced as "switch, off" with no indication of what it controls. This is the most likely real-world failure, because a Switch is visually self-evident and developers do not notice the omission.
- **`@disabled` uses the native attribute**, so a disabled switch leaves the tab order entirely and cannot be discovered by a keyboard user scanning a settings panel. `aria-disabled` would keep it readable.
- **In the default light theme no part of the control reaches 3:1** (WCAG 1.4.11). Against a white page the edge and the off track are 1.50:1, and the on track is 1.31:1.
- **`opacity: 0.45`** for disabled will fail contrast in most themes.
- The label, if a wrapper supplies one, must not change with state — "Notifications", not "Notifications on". That is an APG requirement and a caller obligation.

## Theming

Track: `--pretui-control-border` (falling back to `--input`, as Checkbox does) when off, `--primary` when on, both inside a 1px edge. Thumb: `--background`, on and off, with a 1px ring of `--foreground` at 12%. Pressed: `--shadow-inset`. Focus: `--ring`. Motion: `--pretui-dur-snap`, `--pretui-ease-snap`. Size: `--pretui-size-xs` through `--pretui-size-xl`, as on Button.

The track's edge depends on the scheme:

- **Light:** `--border`. In the default theme that is the same `#d3d3d3` as `--input`, so the edge shows only when the switch is on. It is 1.50:1 against a white page, below the 3:1 of WCAG 1.4.11; the softer edge is a deliberate choice.
- **Dark:** `--muted-foreground` mixed 70% into `--background`, which keeps 3:1 against the page and a card in the default theme. A theme whose `--muted-foreground` is close to `--background` takes it below that.

A theme that sets `--primary` close in luminance to `--input` leaves little but the hue and the thumb's position to tell on from off. The light default is one: its on and off tracks are 1.14:1 apart. A theme that sets `--input` close to `--background` leaves only the thumb's faint ring to show its position when off.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.

## React ecosystem

Immediate on/off setting. **Toggle** is a pressed _button_ (toolbar).
**Checkbox** is a form value. Accepts `@isSelected` / `@selected` as aliases of `@checked`,
`@isDisabled` of `@disabled`, and `@onChange` of `@onCheckedChange`.
