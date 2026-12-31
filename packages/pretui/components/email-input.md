## What it is

A text field that knows it holds an email address: format checking, with errors that appear when the user leaves the field rather than while they type. Use it instead of `<Input @type='email'>` whenever the value is an address a user must get right. If you only need the mobile keyboard hint and nothing else, plain **Input** with `type='email'` is lighter. For a _list_ of addresses, this is not it — compose several, or use **MultiSelect** over known contacts.

## The contract

```
@value?, @placeholder? (default 'Enter email'), @disabled?, @required?, @controlId?, @describedBy?
@onInput?(value: string)
@onValidation?(error: string | null)
```

Every keystroke, and the blur, calls `@onInput` with the trimmed entry and then `@onValidation` with what is wrong with it, or `null`. So a call site that doesn't care about validation is written like a plain **Input**, and one that stores only valid addresses waits for `@onValidation(null)` and stores the entry it last received.

**When the error shows** is a separate question from when it is reported. It waits until the user leaves the field, then stays, following the entry, until the address is valid. The next mistake waits for blur again. A `@value` that is already invalid shows its error from the start. An empty field is an error only with `@required`.

**`@value` and the entry.** The field keeps what the user typed when the owner doesn't store it, and follows `@value` when it changes to something the field didn't report, such as a form reset.

`@controlId` comes down from **Field**/**FormField**; the component mints no id of its own. Splatted attributes and modifiers land on the `<input>`.

## Prior art

**Web Awesome** has no email input: `wa-input type="email"` plus native constraint validation. **React Spectrum** uses `TextField type="email"` with a `validate` function. **shadcn** has none.

So the comparison is with native `type="email"` and the browser's own validation, and the difference is **when the error appears**. Native validation fires on submit and shows a bubble that can't be styled or positioned. Showing an error while someone is still typing "chris@" is the most common mistake a hand-rolled version makes.

EmailInput and **PhoneInput** share `internal/validated-control`, which holds the entry and decides when its error shows. Each adds its own format check on Input's `TextControl` and `FieldDress`.

It differs from boxel-ui's EmailInput in three ways: a valid entry shows no green check, as in the rest of the kit; the value is reported at once instead of after 300ms; and an error stays until the entry is fixed instead of clearing on the next keystroke.

## Accessibility

Native `<input type="email">`; no APG pattern needed. The type gives mobile keyboards the `@` and `.` keys. `@required` sets the native attribute.

The error is wired as on **Input**: named in `aria-describedby`, after any `@describedBy` ids, and in `aria-errormessage`. It is announced politely when it appears, since the user has usually moved on by then.

What the caller supplies:

- **An accessible name.** Outside **Field**/**FormField** and without an `aria-label`, the field is unnamed. A placeholder is not a label.
- **`autocomplete="email"`** when the field collects the user's own address, which **WCAG 1.3.5 Identify Input Purpose** (AA) requires. It isn't a default because many cards collect someone else's.

`@disabled` uses the native attribute, so the field leaves the tab order. Pass `readonly` for a field that can be focused but not changed.

A well-formed address can still be wrong, so don't present a passing check as confirmation.

## Theming

Input's field style: a `--field` face with `--foreground` text, an `--input` edge, a `--muted-foreground` placeholder, Button's corner (`calc(var(--radius) - 0.125rem)`), a 1.75rem height (`--boxel-form-control-height-sm`) and `--boxel-font-size-xs` text. On touch screens (`pointer: coarse`) the text and placeholder are at least 16px (`--boxel-form-control-touch-font-size`), so iOS doesn't zoom into the field on focus.

It wears Input's field dress (`internal/field-dress`), so its hover, invalid, disabled, read-only and focus states are Input's too; see **Input**'s Theming.

The invalid dress also arrives from an enclosing **Field** by repointing `--border`/`--background`, so error styling is a theme concern defined once.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.
