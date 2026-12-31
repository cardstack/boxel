## What it is

The boolean argument row of a **FreestyleUsage** page — `Args.Bool`. Docs lens: a table row. Property lens: a **Switch** bound to the example. Use it for any boolean argument. For a string, **UsageString**; a number, **UsageNumber**; anything without a manipulable value, **UsageArgument**.

## The contract

```
@mode? 'doc' | 'prop'
@name?, @description?, @defaultValue?, @required?, @optional?, @hideControls?
@value?: boolean
@onInput?(value: boolean)
```

**The control is a Switch, not a Checkbox**, and that is the correct choice for this context: a knob takes effect immediately with no save step, which is exactly the distinction between the two components in this kit. A Checkbox here would imply a form.

**`@mode` is the lens.** The `<:api>` block is authored once and rendered twice — property list (`prop`) and API table (`doc`).

Note the signature: `@value?: boolean` with no `null`, unlike **UsageString** (`string | null`) and **UsageNumber** (`number | null`). A boolean argument is on or off; an unset boolean is `false` from the component's point of view, which is honest for Glimmer args where an omitted boolean is falsy.

## Prior art

**ember-freestyle's `Freestyle::Usage::Bool`** is the upstream; the invocation surface is verbatim.

**Storybook's `boolean` control** is the analogue and renders a toggle. Same shape, same idea.

The Pretui port's improvement is the same one that runs through this family: **the control is the kit's own Switch**, so the documentation surface dogfoods the components it documents. A regression in Switch is visible on every usage page in the catalogue before it is visible in a test.

Where it is behind Storybook: no tri-state for arguments that are meaningfully "unset" versus "false" — which matters more than it sounds, because a Glimmer component that distinguishes `@foo={{false}}` from an omitted `@foo` cannot be demonstrated here.

## Accessibility

No pattern of its own; it renders a **Switch** plus a table row, and inherits Switch's contract — `role="switch"`, `aria-checked` `'true'`/`'false'` (never `'mixed'`, which the Switch pattern forbids), Space and Enter both activating.

Gaps:

- **The property rail must name each Switch.** Switch takes `@label`, `aria-label`, or `@controlId` for a wrapper's `<label for>`; the rail's label points at the switch through `@controlId`, so a click on the argument's name toggles it.
- **Toggling re-renders the example silently** — no live region, no confirmation.
- **`@required` must reach the accessible name** in the docs lens, not only render an asterisk.
- **The label must not change with state** (an APG Switch requirement): the rail should read `@disabled`, not "Disabled: on".

## Theming

**Switch**'s tokens for the control (`--pretui-control-border` / `--input` for the off track, `--primary` for on, `--background` for the thumb, `--border` for the track's edge (in dark, `--muted-foreground` mixed into `--background`), `--foreground` at 12% for the thumb's ring, `--shadow-inset` for the pressed track, `--ring` for focus, `--pretui-size-m` for its size, and the snap duration/easing), **Table**'s for the doc row, plus the property rail's label voice.

Nothing of its own. The one thing to check per theme is Switch's on/off distinction at this size: a property list shows many switches at once, most of them off, and if `--primary` and `--input` are close in luminance little but the hue and the thumb's position tells them apart — which is exactly the reading task this surface exists for.
