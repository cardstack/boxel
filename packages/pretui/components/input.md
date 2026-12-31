## What it is

The kit's single-line text control. Every typed value that is not a picker goes through it, and the typed-input family — **EmailInput**, **PhoneInput**, **UrlInput**, **PasswordInput**, **NumberInput**, **SearchInput** — is built on the same underlying machinery with format-specific behavior layered on. Reach for `Input` directly for free text; reach for the typed sibling when the value has a shape, because those add validation, `inputmode`, `autocomplete` and affordances you would otherwise re-invent. For multi-line use **Textarea**; for a value chosen from a list use **Select**; for a value chosen from a list _or_ typed freely use **Combobox**.

## The contract

```
@value?, @placeholder?, @type? (default 'text'), @invalid?, @disabled?, @controlId?
@onInput?(value: string)
@helperText?, @errorMessage?, @announceErrors? (announce the error row when it appears), @describedBy? (ids of elements that describe the input, read with the error and helper lines), @required?, @optional?
@prefix?, @suffix? (fixed text inside the field, before and after the entry)
<:prefix>, <:suffix> (an icon or a button there instead of text)
```

`@prefix` and `@suffix` are plain strings, such as `$`, `https://`, `per kg` or `.example.com`. They aren't part of the value, so `@onInput` never reports them. The entry always keeps some room: a long prefix is cut from its start and a long suffix from its end, so in left-to-right text the part next to the entry stays in view, and the whole text is in its `title`. Clicking one focuses the input.

For an icon or a button, fill the `<:prefix>` or `<:suffix>` block, which takes the place of the string:

```hbs
<Input @controlId={{id}} @value={{this.url}} @onInput={{this.setUrl}}>
  <:prefix><LinkIcon width='14' height='14' aria-hidden='true' /></:prefix>
  <:suffix><Button
      type='submit'
      @tone='primary'
      @appearance='plain'
    >Add</Button></:suffix>
</Input>
```

A **Button** or an **IconButton** fills that end of the field, behind a divider. It must be the block's own child, so an IconButton's `@tooltip`, which wraps it, doesn't work there. Use the `plain` appearance, since the field already draws the edge. One short action that uses the entry belongs there. Put anything else, such as a select or a second button, beside the Input, in a row of your own. `@disabled` doesn't reach the button, so disable it too.

`@onInput` receives the **string value**, not the event. That is the kit-wide convention for controls and it is why call sites never touch `event.target`.

`@controlId` exists so **Field** and **FormField** can mint an id, put it on their `<label for>`, and hand it down. Input does not generate its own id — labelling is the wrapper's job, and this keeps a single owner for the association.

Input is two internal pieces. `internal/text-control` is the native `<input>` (or `<textarea>`, for **Textarea**): it draws the field and wires `aria-invalid`, `aria-errormessage` and `aria-describedby`. `internal/field-dress` is the wrapper around it: the "Optional" indicator, the field's positioned box (where SearchInput's magnifier and PasswordInput's reveal sit), the prefix and suffix, with the edge, face and focus ring around them, and the error and helper rows. `@type` takes the text-entry types only (`text`, `email`, `password`, `number`, `url`, `tel`, `search`, `date`, `datetime-local`, `time`, `month`, `week`); a checkbox, file or color input is another control. Splatted `...attributes` land on the `<input>`, so `aria-label`, `autocomplete`, `min`, `max` and friends still work, in Input and in every typed input built on it.

## Prior art

**Web Awesome `wa-input`** is a full custom element with `label`, `hint`, `clearable`, `password-toggle`, `with-label`/`with-hint` slots, plus the whole constraint-validation surface. **React Spectrum `TextField`** splits `label`/`description`/`errorMessage` as props and returns wiring from `useTextField`, with `validationState` (now `isInvalid`) driving both. **shadcn `Input`** is a styled `<input>` and nothing else — no label, no error, no wiring.

Pretui sits deliberately between them. It does not own its label (Field/FormField does), which avoids the two-labels problem you hit when a form layout also wants to place labels. But unlike shadcn it _does_ carry `@helperText` and `@errorMessage`, because a row under the control is only useful once the control is wired to it.

The genuine improvement over both: **invalid styling travels through a token.** Field sets `data-invalid` on itself, and its stylesheet repoints `--border` on the wrapper — the control draws its edge from it. Compare the usual approach of a `.error` class threaded down through every layer. It also means a theme can change what "invalid" looks like by changing one token.

## Accessibility

Native `<input>`; no APG pattern needed. The wiring that matters: `aria-invalid` when `@invalid` and the field isn't disabled, `aria-errormessage` pointing at the rendered error row, and `aria-describedby` naming a text prefix, a text suffix, the `@describedBy` ids, then the error row, then the helper row, so the error is read with the field even where `aria-errormessage` isn't supported. A native `aria-describedby` replaces that list, so pass extra ids through `@describedBy` when the field has its own error or helper row. The error row is read whenever the field has focus. It is announced as it appears only with `@announceErrors`, which makes its container a polite live region from the first render. Set it for an error that arrives on a commit, such as a submit, or for one of a few fixed messages shown while an entry is invalid. Text that changes with each keystroke must not be a live region. UrlInput and NumberInput, which validate as the user types, never announce.

Honest gaps:

- **Pass `@invalid` and `@errorMessage` together**, or describe the error elsewhere and point at it with `@describedBy`. `@invalid` with neither shows an alert icon at the end of the field, after a text suffix and before a suffix block, which stays when focus swaps the red edge for the focus ring. A `Field` with `@error` hides the icon, unless `@statusIcon='field'` asks for it, since its error line describes the field (it sets `--pretui-invalid-icon-display: none`, which any wrapper that shows its own message can set too); a splatted `aria-describedby` does not, so use `@describedBy`. A valid field hides the error message.
- **No accessible name of its own.** An `<Input>` used outside `Field`/`FormField`/`FormField`'s descendants and without an explicit `aria-label` is unlabeled. A placeholder is not a label.
- `@required` sets the native attribute, which is correct, and suppresses the "Optional" indicator. `@optional` is a purely visual marker with no ARIA meaning — fine, but do not read it as the inverse of `@required`.
- `@disabled`, native `disabled` and a disabled fieldset all suppress validation feedback and keep the helper text visible. A disabled field leaves the tab order and isn't submitted; for a read-only but focusable field, pass `@readonly`.
- The focus ring is the kit's 2px `--ring` outline laid over the edge, so it still shows in forced-colors mode.

## Theming

Input, **Select** and **Autocomplete** share one field look at rest: a `--field` face with `--foreground` text, an `--input` edge, a `--muted-foreground` placeholder, Button's corner (`calc(var(--radius) - 0.125rem)`), a `--boxel-form-control-height-sm` (1.75rem) height and `--boxel-font-size-xs` text, with the helper and error rows and the Optional label a step below at `--boxel-font-size-2xs`. On touch screens (`pointer: coarse`) the field's text and placeholder are at least 16px (`--boxel-form-control-touch-font-size`), so iOS doesn't zoom into the field on focus. `@type='search'` draws **SearchInput**'s magnifier.

The three share their states too. Hover pulls the edge 30% toward `--foreground`, only where the pointer can hover, so the edge doesn't stick after a tap. Invalid is a `--destructive-ink` edge, since the `--destructive` fill misses the 3:1 a field boundary needs; hovering the field (not its message rows) darkens it the same 30% toward `--foreground`, and focus swaps it for the ring, as GOV.UK, Carbon and Primer do. Disabled is 0.45 opacity with the usual edge and no error row, invalid or not, since a disabled field can't be fixed; read-only isn't dimmed, since the field can still be focused and its value copied. Focus is a 2px `--ring` outline.

Textarea and the typed inputs (Email, Phone, Url, Number, Password, Search) are built on the same TextControl and FieldDress, so the whole family shares these states. FieldDress sets `--pretui-invalid-border` and `--pretui-invalid-background`, which tell Field how to dress it when the Field has an error. The field renders no `style` attribute, so it runs under the secure origin's Content Security Policy.

A prefix or suffix is `--muted-foreground` text in the field's own type. It shares the field's one edge, so its border is `--input` at rest and takes the field's hover, invalid and focus colors, and the focus ring goes around all the parts. Text and icons have no divider. A button has one, in the field's edge color, except on focus, when it doesn't take the ring's color.

Three opt-in knobs size the field from a parent: `--pretui-field-h` sets its height (`--pretui-row-h`, the height a LayoutControl's `@controlHeight` sets, is read before it, for Input and the typed inputs built on it, and SearchInput; not Textarea), `--pretui-field-font-size` its type size, and `--pretui-field-message-font-size` the type size of its error and helper rows, in place of the 1.75rem, `--boxel-font-size-xs` and `--boxel-font-size-2xs` defaults. Input, Textarea, the typed inputs, Select and TimeInput read them (TimeInput reads the height and type size, `--pretui-row-h` before the height, over its own defaults), so a page that wants full-size fields (a sign-in screen beside large buttons) sets them once on a container.

A fourth, `--pretui-field-message-inset`, sets how far the error and helper rows are set in from the field's start edge; by default they line up with its text (0.625rem). Input, Textarea and the typed inputs built on TextControl (Email, Phone, Url, Number, Password, Search) read it.

The field takes its width from its container. A caller's `class` or `style` lands on the `<input>`, so size the container rather than the input, or the magnifier and the reveal and clear buttons stay placed against the full field.

The default theme sets `--input` to the same color as `--border`. In light, where `--field` and `--card` also match, its fields read as bordered boxes. A theme that wants them to read as inset gives `--field` a different color from `--card`. Where the two match, the edge is all that marks the field, so `--input` should reach 3:1 against them. The light default doesn't: `#d3d3d3` on white is 1.5:1.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.

## React ecosystem

| React / Aria / MUI / Ant                           | Pretui Input                      |
| -------------------------------------------------- | --------------------------------- |
| TextField / TextInput / Input                      | this tile + the typed inputs      |
| `isInvalid` / `error` / `status=error`             | @invalid + **FieldError**         |
| `isDisabled` / `disabled`                          | @disabled                         |
| `isReadOnly` / `readOnly`                          | @readonly                         |
| `isRequired` / `required`                          | @required                         |
| `prefix` / `suffix` / InputAdornment / addonBefore | @prefix / @suffix or a block      |
| `allowClear` / `onClear`                           | **SearchInput** clear             |
| `type=search\|password\|email\|url\|number`        | the typed inputs, not a type soup |

- [ ] Accept `isInvalid` / `isDisabled` / `isReadOnly` / `isRequired`.
- [ ] Keep the typed inputs as the home for search/password/email/url/number.
