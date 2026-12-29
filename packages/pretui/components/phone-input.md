## What it is

A phone number field that checks the number, formats it when the user leaves the field, and reports it in E.164 form. Use it whenever a phone number is collected — the formatting alone is worth it, because a continuous string of digits is much harder to check by eye than a grouped number. Do not reach for plain **Input** with `type='tel'`: that gives you a numeric keypad and nothing else.

## The contract

```
@value?, @placeholder? (default 'Enter phone'), @disabled?, @required?, @controlId?, @describedBy?
@onInput?(value: string)
@onValidation?(error: string | null)
```

The same shape as **EmailInput**, including when the error shows and how the entry follows `@value`; see its contract.

**What `@onInput` receives** is not the text on screen. It is the number in E.164 form (`+12025550123`) once the entry is a valid number, and the digits typed so far until then. Store the E.164 form, and pass it back as `@value`: the field shows it formatted (`+1 202-555-0123`).

A number without a leading `+` is read as a US number.

## Prior art

The parsing is `awesome-phonenumber`, a port of Google's libphonenumber: formatting per country, E.164 normalization, and validity checks that know a UK mobile from a UK landline.

**Web Awesome**, **Radix**, **React Spectrum** and **shadcn** ship nothing here. Phone input is left to `react-phone-number-input`, `intl-tel-input` or an in-house regex, and the regex is always wrong.

It differs from boxel-ui's PhoneInput in the same ways as **EmailInput**, and in two more: a stored number is formatted from the start, and typing never reformats the entry, which only happens on blur.

What it doesn't offer: **no country selector and no `@region`.** Mature phone inputs have a menu that sets the region a number is read in. For an international form, ask for the `+` in the field's description.

## Accessibility

Native `<input type="tel">`; no APG pattern. The type gives mobile users the numeric keypad.

**The entry is formatted when the user leaves the field, not while they type.** Reformatting under the user moves the caret and inserts characters they didn't type, which screen reader and voice input users handle worst.

The error is wired and announced as on **EmailInput**.

What the caller supplies:

- **An accessible name.** Outside **Field**/**FormField** and without an `aria-label`, the field is unnamed.
- **`autocomplete="tel"`** when the field collects the user's own number, which **WCAG 1.3.5 Identify Input Purpose** (AA) requires.
- **A format hint**, for a form that expects numbers from outside the US (**WCAG 3.3.2 Labels or Instructions**). Use **FormField**'s `@description`.

`@disabled` uses the native attribute, so the field leaves the tab order.

## Theming

Input's field style: a `--field` face with `--foreground` text, an `--input` edge, a `--muted-foreground` placeholder, Button's corner (`calc(var(--radius) - 0.125rem)`), a 1.75rem height (`--boxel-form-control-height-sm`) and `--boxel-font-size-xs` text. On touch screens (`pointer: coarse`) the text and placeholder are at least 16px (`--boxel-form-control-touch-font-size`), so iOS doesn't zoom into the field on focus.

It wears Input's field dress (`internal/field-dress`), so its hover, invalid, disabled, read-only and focus states are Input's too; see **Input**'s Theming.

The invalid dress also arrives from an enclosing **Field** by repointing `--border`/`--background`, so error styling is a theme concern defined once.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.
