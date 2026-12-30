## What it is

A compact row of mutually exclusive options, all visible, with a pill that slides to the selected one. Use it for two to five short choices where seeing the alternatives is part of the value — a view mode, a date range, a unit. It sets a **value**; if it switches which panel of content is showing, that is **Tabs**. If the options are long, numerous, or need descriptions, use **RadioGroup**. If the options are filters over a data set and can carry counts, use **FilterChips**.

## The contract

```
@options?: { value, label, icon?, disabled? }[]   (or @items, the same list)
@display? 'text' (default) | 'selected-text' | 'icon'   (the last two need each option's icon)
@appearance? 'filled' (default) | 'plain'   ('plain' drops the rail and the pill)
@value?, @defaultValue?, @onValueChange?(value: string)   (or @onChange)
@label?       — the group's accessible name
@disabled?    — disables every segment
```

Hybrid controlled/uncontrolled: `@value ?? @internal`, initialized from `@defaultValue`, else the first option that is not disabled, or the first option when all are. A `@value` or `@defaultValue` that names a disabled option is shown as given: the owner chose it, the reader did not. Unlike RadioGroup there is no empty state — a segmented control always has a selection, which is the semantic difference from a set of toggle buttons.

**The selected segment's face is not painted by the segment.** It is one `<SlidingHighlight @variant='pill' />` that slides between segments, driven by the `slidingHighlight` modifier (`components/sliding-highlight.gts`) on the rail, which reads each label's `data-state='active'`. The measuring code, first-paint suppression and reduced-motion fallback live once in that primitive, for SegmentedControl, Tabs and whatever adopts it next.

**`@appearance='plain'`** draws no rail, border or pill, for a switcher that sits in a toolbar beside other bare icons. The selection shows by ink, plus the bold weight on a visible label: the selected segment takes `--foreground` (or `--pretui-seg-active-ink` when set), an unselected one `--muted-foreground`, or the fainter `--subtle-foreground` when it shows only its icon. Hovering an enabled unselected segment gives it `--foreground`. It has no surface of its own, so place it on `--background` or `--card`, where the unselected icon keeps 3:1 in the default theme. Don't pair it with `@display='icon'` when the selected option can be disabled: the dimmed selection looks like an unselected icon. Icons grow to `1.25rem`, and a segment showing only its icon takes `--boxel-sp-3xs` side padding. Under forced colors the selected segment takes `Highlight`.

## Prior art

**Apple HIG** is the origin: a segmented control is a value picker, and HIG is explicit that segments should be similar in width and content type, and that segmented controls are for _selecting_ rather than _acting_. **React Spectrum** does not ship one; the closest is `ToggleButtonGroup` with `selectionMode="single"`. **Radix** likewise has no segmented control — `ToggleGroup` with `type="single"` is the analogue, and it exposes `rovingFocus` and `loop`. **shadcn** implements it as `Tabs` styled as a pill strip, which gives a value picker tab semantics: a tablist must control panels, and this controls a value.

Pretui's improvement is the shared traveling highlight. shadcn's Tabs-as-segmented and most in-house versions cross-fade a background on the active item; getting the pill to _travel_ means writing measuring code, and here it is a component plus a modifier reused across the kit.

## Accessibility

**A radiogroup of native radios.** The rail is `role="radiogroup"`, named by `@label`; pass it whenever no visible heading names the control. Each segment is a visually hidden `<input type="radio">` sharing one `name`, with its `<label>` as the visible face, so the browser supplies the APG radio contract: the group is one tab stop, arrow keys move and select, the checked state is exposed, and the value takes part in a form. There is no keyboard code of our own.

- **Focus** draws a 2px `--ring` outline on the label of the focused radio (`:has(:focus-visible)`), since the radio itself is visually hidden.
- **`@disabled`** dims the whole rail and takes every radio out of the tab order.
- **A disabled option** (`disabled: true`) has a natively disabled radio, as in **RadioGroup**: the arrow keys skip it, a click on it does nothing, and a screen reader announces it as unavailable, all from the browser. In a radio group the arrows move focus and selection together, so a disabled radio can't take focus without being selected; skipping it keeps it unselected with no code of ours. Its icon and text dim to `--boxel-disabled-opacity`. Under `@disabled` the rail dims instead, so nothing dims twice.
- **A disabled option that is the selection**, which only `@value`, `@defaultValue` or the every-option-disabled fallback can make, is the one exception: its radio is checked and `aria-disabled` instead of natively disabled. A screen reader then hears it as selected and unavailable, and Tab lands on it, as the APG radio group expects; Safari keeps Tab out of a group whose checked radio is natively disabled. The arrows move off it to an enabled segment, and once the selection moves on, its radio is natively disabled like any other. Its icon and text dim rather than its label, so its focus ring stays undimmed.
- **The selected label is bold**, and a hidden bold copy of each label (`visibility: hidden`, so it never reaches the accessible name) reserves that width, so selection never shifts the segments.
- **A controlled `@value` that rejects a change** puts the radio back; focus stays on the radio the reader moved to.

## Theming

The rail is an `--inset` surface with `--foreground`, edged in `--border`. Labels are set in the ui-label role (`--boxel-ui-label-*`) in `--muted-foreground`; the selected one takes `--card-foreground`, since it sits on the pill's `--card` face, at weight 600 (`--pretui-seg-active-weight`). `--pretui-seg-active-ink` replaces that ink, for a caller whose pill isn't on the default `--card` face. The pill itself is **SlidingHighlight**'s: `--card` with a `--border-strong` edge and `--shadow-sm`. `--pretui-row-h` (the height LayoutControl's `@controlHeight` sets) is read first, on a touch screen too, and sets it the same way; `--pretui-seg-h` sets the whole control's height (`1.5rem` plus the rail's inset on both sides by default, `2.125rem` plus it on a touch screen), and `--pretui-seg-px` a segment's side padding (`--boxel-sp-sm`, or `--boxel-sp` on a touch screen); a control that sets either keeps that value on a touch screen too, where Button, Select and SearchInput size the element itself. `--pretui-seg-radius` (Button's corner, `--radius` less 2px) rounds the segments and the pill, and `--pretui-seg-inset` (`--boxel-sp-6xs`) sets the rail's gap, its padding and the radius it adds on top, which keeps the pill's corner concentric with the rail's.

Because the selection is carried by the pill, the ink shift and the weight, a theme whose `--card` and `--inset` are close leaves the pill's edge doing the work. Check the pill against the rail background, not against the page.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.
