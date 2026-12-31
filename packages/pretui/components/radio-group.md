## What it is

One choice from a small set, with every option visible and labelled. Use it when the options need to be read and compared — payment method, shipping speed, a policy choice — or when there are three to seven of them. Below three, consider a **Switch** or **Checkbox**; above seven, use **Select**, which auto-enables search past that exact count. If the options are short enough to sit in a row and you want a compact control, **SegmentedControl**; if they are filters over data, **FilterChips**.

## The contract

```
@options: { value, label, description?, disabled? }[]   (required)
@value?, @defaultValue?, @disabled?, @onValueChange?(value: string)
@label?   — the group's accessible name when no label element points at it
@name?    — the form field the radios submit under; a generated name groups them otherwise
@orientation? — 'vertical' (default) | 'horizontal', a row that wraps
@variant?     — 'plain' (default) | 'outlined', a border around each option
@size?        — 'm' (default) | 's', a compact set; `outlined` only
@required?, @invalid?   — aliases @isRequired, @isInvalid
```

An option's `description` is a line under its label saying what the choice means. The radio is centered on the label's first line, also when the label wraps. Each option's row carries `data-test-pretui-radio-option` with its value.

Hybrid controlled/uncontrolled, the kit-wide idiom. With `@value` set, a pick the owner declines puts the checked radio back. `@disabled` on the group and `disabled` on an option are OR'd, so you can grey the whole set or individual rows.

The `name` attribute is generated once per component instance from `guidFor(this)`. That is the load-bearing detail: **it is what makes these native radios a real group**, which in turn is what gives the component its keyboard behaviour for free. Two RadioGroups on a page never collide, unless they are given the same `@name`.

There are two styles. `plain`, the default, is the radio and its label. `outlined` draws a 1px border around each option, and the chosen one's is 2px in `--primary` unless it is disabled. `@size='s'` gives `outlined` options smaller text and padding; the circle is the same size at both. Hovering an unchosen option pulls its radio's edge, and its border when `outlined`, 30% toward `--foreground`, as on **Input**, and all the way to it in the dark scheme; with `@invalid`, every edge moves 30% in both schemes, so the red stays red. On a light tint a `plain` option's edge is already `--foreground`, so hovering doesn't change it. The fill doesn't change. A chosen `plain` option's radio gets the same hover edge; a chosen `outlined` one doesn't change.

**The radio follows its surface.** An unchosen one is see-through, and an option has no fill of its own. On the page or a card, the chosen one is a `--primary` disc with a `--card` dot. `--primary` can disappear into a tint, so on a tinted surface the disc is `--foreground`, with the same dot, and so are the unchosen ones' edges and the chosen option's border when `outlined`. In the dark scheme the unchosen options are quieter there, with the edge and border in a light gray mixed from `--foreground` and `--muted-foreground`, and an error is the paler `--destructive-ink`. The surface says so by declaring `--pretui-surface: tinted`, which RadioGroup reads with a style query; **Alert** does, and any other tinted panel can. The property inherits, so an untinted card inside a tinted panel sets it to `initial`.

For an option with a title, a description and a figure, use **RadioCard**.

`@required` is the native attribute on every radio, so a form won't submit until one is chosen, and `aria-required` on the group. `@invalid` sets `aria-invalid` on the group and draws a 2px error edge on each radio that isn't disabled; the chosen radio's fill and, when `outlined`, its option's border take the error color too. An `aria-invalid` passed as an attribute does the same. An invalid **Field** or **FormField** around the group reddens only the unchosen radios and, when `outlined`, their options' borders, so pass `@invalid` to the group too. A warning **FormField** colors the same edges `--warning-ink`. On a tinted surface the radios keep that surface's edge, and in the dark scheme so do the borders. The error look is color alone, and the group has no error text of its own, so show the problem in words and point `aria-describedby` at it.

Each row is `<label>` wrapping `<input type="radio">` plus text. A `plain` row starts at the same edge as a **Checkbox**; an `outlined` one is padded, so its radio sits further in.

## Prior art

**Radix `RadioGroup`** composes `Root/Item/Indicator` with `value`/`defaultValue`/`onValueChange`, `name`, `required`, `orientation`, `dir` and `loop` (default true, controlling arrow wrap) — and reimplements roving tabindex and arrow navigation in JavaScript over `role="radio"` divs. **React Aria `useRadioGroup`** does the same, with RTL-aware Left/Right, a `getFocusableTreeWalker` filtered to `input[type=radio]`, and a `lastFocusedValue` so re-entry lands where you left. **Web Awesome `wa-radio-group`** renders a `<fieldset role="radiogroup">` with `aria-labelledby`/`aria-describedby`/`aria-errormessage`/`aria-orientation`, manages roving tabindex by hand, and stamps `data-wa-radio-first/inner/last` on children for styling.

Pretui does none of that work, and gets the same result: **native radios sharing a `name` already implement the APG Radio Group keyboard contract in the browser.** One tab stop for the group, Tab landing on the checked radio (or the first if none is checked), Up/Down/Left/Right moving _and_ selecting with wrapping, Space checking the focused radio. Every kit above rebuilds this in JS because they wanted custom markup; Pretui gets custom _appearance_ from `appearance: none` while keeping the native element, so there is nothing to rebuild and nothing to drift. This is the single best accessibility decision in the controls territory, and **SegmentedControl** and single-select **FilterChips** share it: both are native radios under the segment or chip dress.

An `outlined` option has the 2px `--primary` chosen border of boxel-ui's `RadioInput`. Its padding and gap are 1em, where `RadioInput` defaults to 16px and 12px, and its text is 14px, where `RadioInput` inherits its size. The radio is the same in both styles, where `RadioInput` paints a `--primary` dot in a dark ring.

## Accessibility

Governing pattern: APG **Radio Group**. `role="radiogroup"` is on the container, and the entire keyboard contract — single tab stop, roving focus, arrow wrap, selection-follows-focus — comes from the platform and is correct.

Gaps:

- **The group's name is the caller's.** `@label` names it with `aria-label`; inside a **Field** with `@labelTag='span'`, pass `aria-labelledby={{labelId}}`, the Field's third block param. With neither, it is announced as an unnamed group.
- **`aria-orientation` follows `@orientation`.** All four arrow keys move the selection either way.
- **`disabled` uses the native attribute**, so the arrow keys skip disabled options. APG leaves this choice to the author, and doesn't list radio groups among the widgets whose disabled items stay focusable (listbox options, menu items, tabs and tree items). The one exception is a disabled option that `@value` or `@defaultValue` selects: its radio is checked and `aria-disabled` instead, dimmed the same way, until the selection moves. Safari keeps Tab out of a group whose checked radio is natively disabled, and a screen reader then hears the selection as checked and unavailable.
- **Focus-visible rings the whole option**, `outline: 2px solid var(--ring)`, 2px outside it, or 3px when `outlined`, clear of the chosen border. A `plain` option is as wide as its content, so the ring fits it, and the ring's outer edge reaches 8px past the group's start edge. A container that clips its overflow needs that much room.
- Under forced colors the platform's radio, drawn in the system colors, stands in for the painted face.
- A disabled option's radio, text and border dim to `--boxel-disabled-opacity` (0.45), which will fail text contrast in most themes. The focus ring of an `aria-disabled` selection stays at full strength.
- The 17px radio is below WCAG 2.5.8's 24×24 target minimum, but the whole `<label>`, text included, is clickable, which satisfies it in practice.

## Theming

`--pretui-control-rest` (an unchosen radio's fill, → none), `--pretui-control-border` (an unchosen radio's edge, → `--muted-foreground`, since `--input` is too faint to mark it at 3:1), `--pretui-control-checked-border` (the checked edge, → `--primary` mixed with `--border`), `--pretui-radio-checked-fill` (the checked fill, → `--primary`; a theme whose `--primary` is too faint to mark the chosen radio at 3:1 sets an ink here), `--card` (the dot), `--pretui-edge-highlight`, `--primary` (the chosen option's border when `outlined`), `--pretui-choice-card-tone` (replaces `--primary` on that border, as on **RadioCard**), `--foreground` (the disc, edges and chosen border on a tinted surface, and mixed into the hover edge), `--pretui-surface` (`tinted` switches the chosen option to `--foreground`), `--input` (the other options' border when `outlined`), `--destructive-ink` (the error edge, and the chosen option's fill and border in an error, mixed with `--destructive` in the dark scheme), `--ring` (focus), `--boxel-font-size-xs` and `--muted-foreground` (an option's description, which is `--foreground` on a dark tint; the latter also edges unchosen options there), `--pretui-size-m` (the label's size when `plain`, → `--boxel-font-size-xs`).

The circle is 17px with its edge, the same as **Checkbox**'s box and **RadioCard**'s mark, and is fixed. A theme that sets `--card` close to `--primary` erases the dot; define them as a contrasting pair.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.
