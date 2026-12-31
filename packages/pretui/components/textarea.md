## What it is

Multi-line free text. Reach for it when the value is prose — a note, a description, a comment body. If the value is one line, use **Input**; if it is markdown or rich content the user should see rendered, use **Prose** for display and a Textarea for editing; if it is structured (a query, a rule), use **ExpressionBuilder** rather than asking someone to type syntax into a box.

## The contract

```
@value?, @placeholder?, @invalid?, @disabled?, @controlId?
@onInput?(value: string)
@helperText?, @errorMessage?, @announceErrors? (see Input), @describedBy?, @required?, @optional?
```

Identical to **Input** minus its type arg, and that symmetry is deliberate: the two are interchangeable at a call site, so a **FormField** can swap one for the other without the surrounding code changing. `@onInput` receives the string, not the event; `@controlId` comes down from the labelling wrapper.

It is Input's control (`internal/text-control`) as a `<textarea>`, in Input's field dress (`internal/field-dress`): a 4rem minimum height with its own block padding, and `resize: vertical`.

`resize: vertical` is a decision, not a default. Horizontal resize breaks every grid layout it sits in; vertical does not.

## Prior art

**Web Awesome `wa-textarea`** carries `rows` (default 4), `resize` (`none|vertical|horizontal|both|auto`, where `auto` uses a width-only ResizeObserver), `with-count`, plus label/hint props _and_ slots. **React Spectrum `TextArea`** is `TextField` with a different element and inherits the whole `description`/`errorMessage`/`isInvalid` surface. **shadcn** is a styled `<textarea>`.

Pretui is smaller than Web Awesome on purpose — no `rows`, no auto-grow, no character counter — and the gap is honest rather than clever. Height is a fixed 4rem minimum plus user resize.

The one detail worth stealing back: **`wa-textarea`'s character counter is `aria-hidden` and paired with a separate visually-hidden `aria-live="polite"` region debounced by a full second**, so the count is available to screen readers without narrating every keystroke. If Pretui adds `with-count`, that is the shape to copy.

Where Pretui is better than shadcn and comparable to Spectrum: the invalid dress travels through a token (`Field` sets `data-invalid`, which repoints `--border` and `--background` on the wrapper), so there is no `.error` class threaded through layers and a theme can redefine what invalid looks like in one place.

## Accessibility

Native `<textarea>`; no APG pattern. `aria-invalid`, `aria-errormessage` and `aria-describedby` are wired as on Input.

Gaps, plainly:

- **Pass `@invalid` and `@errorMessage` together**, or describe the error elsewhere and point at it with `@describedBy`. `@invalid` with neither shows an alert icon at the end of the field, which stays when focus swaps the red edge for the focus ring. A `Field` with `@error` hides the icon, unless `@statusIcon='field'` asks for it, since its error line describes the field (it sets `--pretui-invalid-icon-display: none`, which any wrapper that shows its own message can set too); a splatted `aria-describedby` does not, so use `@describedBy`. A valid field hides the error message.
- **No accessible name of its own.** Outside `Field`/`FormField`, and without an explicit `aria-label`, the control is unnamed. A placeholder is not a label (and in a textarea it disappears the instant a character is typed, so it is worse here than on Input).
- No `rows` arg means the initial height cannot express expected length — a one-sentence field and a five-paragraph field look identical, which is a WCAG 3.3.2 _instructions_ smell even though it is not a failure.
- `@disabled`, native `disabled` and a disabled fieldset all suppress validation feedback and keep the helper text visible. A disabled field leaves the tab order and isn't submitted; for a read-only but focusable field, pass `@readonly`.
- `resize: vertical` is good for 1.4.4/1.4.10 reflow; the focus ring is Input's 2px `--ring` outline.

## Theming

Input's field style and states: a `--field` face with `--foreground` text, an `--input` edge, a `--muted-foreground` placeholder, Button's corner (`calc(var(--radius) - 0.125rem)`) and `--boxel-font-size-xs` text, at least 16px on touch screens. It wears Input's field dress (`internal/field-dress`), so its hover, invalid, disabled, read-only and focus states are Input's too; see **Input**'s Theming.

The 4rem minimum height and the block padding are fixed; there is no knob for them yet.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.
