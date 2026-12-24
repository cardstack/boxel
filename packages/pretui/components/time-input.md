## What it is

Segmented time entry — the Calendar family's clock. Hours, minutes, optionally seconds, optionally an AM/PM segment, each stepped with the arrow keys.

On a device with a touch screen (`any-pointer: coarse`, which includes a touchscreen laptop) the segments give way to a native `<input type='time'>` over the same value, so a tap opens the platform's own time picker — the iOS wheel, Android's clock dial.

## The contract

```
@value?, @defaultValue? — wire value: 'HH:MM', or 'HH:MM:SS' with @withSeconds
@withSeconds?
@hourCycle?     — '24' (default) or '12', which adds the AM/PM segment
@disabled?
@label?         — group label announced by assistive tech. Default 'Time'
@now?           — reference time an EMPTY segment steps from on its first arrow press
@onValueChange? — receives the wire string when complete, '' when incomplete
```

**The wire value is 24-hour regardless of `@hourCycle`.** The cycle changes what the reader sees and types; `HH:MM` is what the caller stores either way, so a form is never parsing "3:45 PM".

**`@now` exists because realm code may not read the clock.** Pass the app's own clock to get seed-from-now behaviour on a first arrow press; omit it and each segment seeds from its minimum — 00 / 00 / 00 / AM — which keeps stepping deterministic and testable.

**An incomplete time reports `''`, not a partial string.** A caller never receives `'14:'`.

**On touch, the platform picker owns the display.** The native control shows 12- or 24-hour time by the device locale, not `@hourCycle`, and seeds itself rather than from `@now`. What it reports goes through the same path as a keystroke, so `@onValueChange` receives the same wire string either way — and `''` when the platform's Reset clears it. A picker with no seconds column (iOS has none) changes only the hour and minute; with `@withSeconds`, the seconds the field already holds are kept.

## Prior art

**`wa-time-input`.**

Where Pretui is better: the injected clock. The upstream seeds from `Date.now()` internally, which makes it untestable without faking time and unusable where reading the clock is forbidden; taking the instant as an argument fixes both, and the deterministic fallback means omitting it still behaves predictably rather than arbitrarily.

Where it is thinner: no timezone handling of any kind — this is a wall-clock time, and a caller that needs an instant has to combine it with a date and a zone — no minute stepping granularity, no range constraint, and no locale-driven segment order.

## Accessibility

- **The segments sit in a named group**, defaulting to "Time", so they announce as one field rather than as two or four loose spinners.
- **Each segment is stepped by the arrow keys**, which is the platform behaviour a reader expects from a time field and the reason a segmented control beats a free-text one here.
- **The AM/PM segment only exists in 12-hour mode**, so a 24-hour field has no dead segment to travel through.
- **Seeding is deterministic without `@now`.** A screen-reader user pressing Up on an empty hour segment gets 00, every time, rather than whatever the clock happened to say.
- **Touch gets a control it can operate.** The segments answer only the keyboard; on a coarse pointer the native time input takes their place, which VoiceOver and TalkBack already know how to drive. Only one of the two is ever displayed, so neither assistive tech nor the tab order meets the field twice. The native input takes the group's name, including an `aria-label` or `aria-labelledby` set on the field itself, so two fields labelled "Start" and "End" don't both announce as "Time". It reads those attributes when it renders, so change `@label` rather than the attribute if the name changes later. The input sits inside the named group, so a screen reader can hear that name twice: once for the group, once for the input.
- **The touch control meets the 44px target floor** (2.75rem), and its type is at least 16px so iOS Safari doesn't zoom the page when it takes focus.
- **Incomplete state is reported as empty rather than as a partial value**, which means a form's validation never sees a half-typed string it has to interpret.

## Theming

The segment sizing and gaps come from the shared `--pretui-otp-size` and `--pretui-otp-gap` tokens this module defines, over `--pretui-shadow-control` and `--pretui-shadow-inset` for the segment surfaces.

Sharing those tokens with **OtpInput** is deliberate: both are segmented character entry, and a theme that tightens one should tighten the other — a time field and a code field that disagree on slot rhythm look like two different products on the same form.

The field face reads Input's sizing knobs, `--pretui-field-h` for its height (after `--pretui-row-h`, the height a LayoutControl's `@controlHeight` sets) and `--pretui-field-font-size` for its type size, so a form that sets them once sizes its time inputs with its other fields. The AM/PM segment is set a little smaller than the digits, in proportion to them.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.
