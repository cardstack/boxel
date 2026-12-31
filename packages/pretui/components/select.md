## What it is

Choose one value from a known list. Use it when the options are enumerable and the user should not type — status, category, assignee from a short roster. If the user may need to enter a value that is not in the list, use **Combobox** (`allowsCustomValue` is exactly why it exists). If they need to pick several, use **MultiSelect**. If the list is a searchable set of records rather than static options, use **Lookup**. If there are two or three options and horizontal space, **SegmentedControl** or **RadioGroup** shows them all without a click.

## The contract

```
@options: { value, label, meta?, glyph?, icon? }[]   (required; meta is a muted second part after the label, such as an address that tells two same-named options apart; glyph is a decorative character before the label, such as a flag; icon is a decorative icon component before the label; search and typeahead match the label alone)
@value?, @defaultValue?, @placeholder? (default 'Select…'), @disabled?, @controlId?
@searchEnabled?   (a search box above the list, focused on open, that password managers leave alone)
@label?, @labelledBy?   (the trigger's accessible name)
@onValueChange?(value: string)
```

**The public API speaks in values, not option objects.** `@value` is a string; `@onValueChange` yields a string. Internally power-select selects the option _object_, so `Select` looks it up by value on the way in and unwraps it on the way out. Call sites never hold an object identity, which means an options array rebuilt on every render still shows the right selection — the class of bug that plagues object-identity selects.

**Hybrid controlled/uncontrolled.** `@value ?? @internal`, and `@internal` is only written when `@value === undefined`. Pass `@value` and you own it; pass `@defaultValue` and the component does. This exact idiom is repeated across Switch, Checkbox, RadioGroup, SegmentedControl, Tabs, Slider and Pagination — learn it once.

**Search is opt-in.** `@searchEnabled` adds a search box above the list, with a search icon, that takes focus when the list opens and filters by label. Off by default: typeahead on the trigger covers most lists, as in Radix and React Aria. BoxelSelect's own search box never takes focus, so from the trigger it is reachable by pointer only; Select supplies its own. A list the user types into to find a value that may not exist is a **Combobox**.

**Password managers leave the search box alone.** It carries every password manager's hint to skip a field (`ignoredByPasswordManagers`), since a box that filters a list never takes a login. It renders in the wormhole, so a caller couldn't put the hint on it.

**A glyph leads the label without joining it.** An option's `glyph` (a flag, an emoji) is drawn before its label on the trigger and in the list, and hidden from assistive technology. It plays no part in matching: the search and the trigger's typeahead read the label, so typing "P" still finds "🇵🇹 Portugal". This is Radix's and React Aria's `textValue` split, between what a row shows and what typeahead reads, kept to the one case data can express.

**An icon leads the label the same way.** An option's `icon` is a component, such as one from `@cardstack/boxel-icons`, the type `IconButton` and `SegmentedControl` options take. Select draws it at 1rem before the label, on the trigger and in the list, and hides it from assistive technology, so it adds nothing to the option's name. Pass the component and nothing else: Select sets its size and color. In a list where only some options have one, the others leave its room, so the labels line up. An option takes an `icon` or a `glyph`; use `glyph` for a character, such as a flag.

## Prior art

**Radix `Select`** composes `Root/Trigger/Value/Portal/Content/Item/ItemText/ItemIndicator` and is famously strict about `value`/`onValueChange` being strings. **Web Awesome `wa-select`** takes `<wa-option>` children, supports `multiple`, `clearable`, `with-label`/`hint`, and participates in native form validation. **React Spectrum `Picker`** uses a collection API (`items` + render function) and `selectedKey`/`onSelectionChange`.

Pretui's most consequential departure is under the hood: **it rides boxel-ui's `BoxelSelect` (ember-power-select) rather than reimplementing listbox behavior**, which buys real keyboard navigation, scroll-into-view, and trigger typeahead — behavior a hand-rolled select in this kit would have got wrong.

**The dropdown renders in BoxelSelect's wormhole**, so no `overflow: hidden` ancestor clips it. BoxelSelect copies its `--boxel-dropdown-*` knobs from the trigger onto the wormhole each time it opens, and a custom property's computed value has its `var()` references resolved. Select sets those knobs to theme tokens (`--popover`, `--popover-foreground`, `--hover`, `--border`, `--primary`, `--primary-foreground`, `--ring`), so the dropdown carries the trigger's theme, dark mode included, with no `:deep()` rule reaching into it.

**Inside a Dialog, Drawer, CommandPalette or EditInPlace editor the list renders in place.** A modal `<dialog>` makes everything outside it inert, the wormhole included, and an editor that commits on blur reads focus moving into the wormhole as leaving. Each of those provides the `pretui-popups-in-place` context, and Select reads it when it is created and passes `@renderInPlace`: ember-basic-dropdown reads that argument only once, at creation, so it cannot come from where the Select later finds itself in the DOM. In place the list takes the theme through the cascade and scrolls with its trigger; a long list scrolls its container instead of floating over its edge. Pressing inside the list keeps focus where it was, and choosing leaves focus on the trigger, so an editor around the Select never reads a pick as leaving.

An option's glyph sits a word space before its label and takes the row's color and type. An option's icon takes the row's color too, so it turns with the label on the selected row, and centers on the label's first line when the text wraps or has a `meta` under it.

The selected row is a `--primary` fill; its text and checkmark are `--primary-foreground`. The trigger's 1px `--input` border sits inside its 1.75rem box, as on Input, and focus lays a 2px `--ring` outline over it; on hover the border pulls toward `--foreground`, strengthening in both schemes like a Button's edge. Its corners are the theme radius less 0.125rem, the same as Button and Input.

**Against boxel-ui and the field.** `BoxelSelect` speaks in option objects and leaves naming to the caller; Radix and React Aria both require an explicit label and Radix's trigger, like this one, is a `role="combobox"` element no `<label for>` can name. Pretui is ahead on three counts: the string value API, a trigger that takes its name from a plain `<label for>` or a wrapping `<label>` with the chosen value read after it, and a portaled dropdown that still carries the field's theme. Behind: no `@invalid`, `@required` or `@describedBy` pass-through (React Aria and Web Awesome have all three, and `BoxelSelect` accepts `@ariaInvalid`, `@required` and `@ariaDescribedBy`), no disabled options, and no custom option block.

## Accessibility

Governing pattern: APG **Combobox with listbox popup** (which is what ember-power-select implements) rather than the older Select-Only Combobox. Roles, `aria-expanded`, `aria-controls`, active-option tracking, arrow navigation, Home/End and typeahead all come from power-select, and they are genuinely good — this is the strongest argument for the retrofit. Escape is Pret UI's: the open list takes it in the capture phase, so it closes the list and nothing around the select hears the key.

Gaps and cautions:

- **Name it.** A `<label for={{@controlId}}>` or a wrapping `<label>` names the trigger through `aria-labelledby`, label first and then the trigger, so the chosen value is still read. Without a label, pass `@label` (or `@labelledBy`). The trigger keeps BoxelSelect's own id, which BoxelSelect needs to theme the wormhole, so `@controlId` is never an element id: nothing can find the trigger by it, and FormField focuses a failing Select through its first focusable element instead.
- With `@searchEnabled`, the search input is the combobox: it carries `aria-activedescendant` and `aria-controls`, and the trigger gives them up while the list is open.
- **No invalid state.** There is no `@invalid`, no `aria-invalid`, no error row — unlike `Input`. Inside `Field` the invalid dress arrives through the `--border`/`--background` token channel, so it _looks_ invalid, but nothing is announced. For validated selects, use **FormField**, which supplies the ARIA.
- `@disabled` renders as `aria-disabled="true"` on the trigger (power-select's model) and drops its `tabindex`, so the control leaves the tab order, the same as `Input`'s native `disabled`.
- No `multiple` and no clear affordance — deliberate; those are MultiSelect's job.

## Theming

Theme tokens: `--field`, `--input`, `--foreground`, `--muted-foreground`, `--ring`, `--radius`, `--popover`, `--popover-foreground`, `--hover`, `--border`, `--primary`, `--primary-foreground`.

Forwarded through BoxelSelect's knobs: `--boxel-form-control-border-radius`, `--boxel-select-trigger-padding`, `--boxel-select-trigger-gap`, `--boxel-select-trigger-font-size`, `--boxel-select-trigger-line-height`, `--boxel-select-trigger-letter-spacing`, `--boxel-select-trigger-content-display`, `--boxel-select-background-color`, `--boxel-select-text-color`, and the `--boxel-dropdown-*` colors. Hovered or keyboard-highlighted, the selected row darkens a shade in both schemes, the same as an accent Button's hover.

The option list opens outside the trigger's wrapper, so its options keep their own minimum height in a sized row. Per-instance knobs: `--pretui-row-h` (the height LayoutControl's `@controlHeight` sets) sets the trigger's height first; `--pretui-select-h` (the trigger's height) falls back to `--pretui-field-h`, the knob Input and SearchInput share, then to `--boxel-form-control-height-sm` (1.75rem). Set either on your class or a parent; `--pretui-field-h` on a row sizes Select with its neighbours. `--pretui-field-font-size` sets the trigger's type size the same way, falling back to `--boxel-font-size-xs`.

`@display` is `full` (default) or `icon`: under `icon` the trigger shows only `@icon` and the current value goes into its name and title; the list keeps its labels. `icon` needs `@icon`.

On touch screens (`pointer: coarse`) the trigger, its placeholder, the options and the search box are at least 16px (`--boxel-form-control-touch-font-size`), matching **Input** and **Autocomplete**, so iOS doesn't zoom into the search box on focus; the trigger keeps its height.

The options and the search box take the trigger's font size and line height, so setting `--boxel-select-trigger-font-size` and `--boxel-select-trigger-line-height` (or `--pretui-field-font-size`) on your class resizes all three. Select copies them onto the list each time it opens. On touch screens the search box stays at 16px or more whatever the trigger's size.

BoxelSelect has no knobs for the dropdown's type or row metrics, and the wormhole is outside Select's subtree, so a hidden marker Select renders inside the list gives the list its scope attribute, and Select restyles it with plain scoped rules (`:deep()` for boxel-ui's option rows). Those survive every compiler of the module, the realm's included, which refuses `:global()`, and no unscoped `<style>` is needed, which a policy that refuses inline style would block: the options and search box take the trigger's type, inline padding and height, the search box takes the trigger's hairline and focus ring and an icon inset, the selected row's check ends at the row's padding, and on touch screens the option rows grow as Autocomplete's do. The trigger's height, hairline, placeholder color and caret color have no knob (BoxelSelect's `--boxel-select-placeholder-color` never reaches its placeholder), so `:deep()` rules set them. All of these sit in `@layer PretComponent`, which outranks BoxelSelect's layers.

## React ecosystem

| React                     | Pretui                           |
| ------------------------- | -------------------------------- |
| Select / Dropdown         | this tile                        |
| Native `<select>`         | **NativeSelect** stub            |
| Combobox / free text      | **Combobox** / **Autocomplete**  |
| multi                     | **MultiSelect**                  |
| tags mode                 | **TagsInput**                    |
| tree / cascader           | **TreeSelect** / **Cascader**    |
| `onValueChange`           | same; `@onChange` is an alias    |
| `placeholder`             | same                             |
| `disabled` / `isDisabled` | `@disabled`; `@isDisabled` alias |
