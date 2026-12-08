## What it is

The toast host: one fixed region per pane that stacks, ages and dismisses toasts. **Toast** is the card with no position, no stack, no clock and no live region — this component is where those policies live. Use it when something just happened and the user should hear about it without leaving what they are doing. If the message belongs in the page flow next to the thing it is about, that is **Alert**. If it needs a decision, it is a **Dialog**. If a notification must persist until read, it wants an inbox surface, not a toast.

Agents trained on shadcn will type `<Toaster />` and `toast('Saved')`; the second half arrives here as a `ToastStore` you instantiate rather than a module-level function, because module-scope mutable state in a realm is evaluated by the indexer, shared by every card that imports it, and impossible to reset between tests.

## The contract

```
@store?            — a ToastStore; the imperative half
@toasts?           — the controlled alternative: you own the array
@onDismiss?        — required with @toasts; called with the id that should leave
@placement?        — 'top-start' | 'top' | 'top-end' | 'bottom-start' | 'bottom' | 'bottom-end' (default 'bottom-end')
@position?         — the React spelling of @placement; 'bottom-right' and friends are mapped
@limit?            — how many render at once; the rest queue (default 4)
@duration?         — default seconds per toast; 0 is sticky (default 5)
@pauseOnHover?     — pause every clock while the pointer is over the region (default true)
@pauseOnFocus?     — pause every clock while focus is inside it (default true)
@pauseWhenHidden?  — pause every clock while the tab is hidden (default true);
                     false lets throttled timers stretch a hidden tab's toasts
@label?            — the region's accessible name (default 'Notifications')
@dismissLabel?     — the dismiss control's name (default 'Dismiss')
@hotkey?           — F6 moves focus into the region and back out (default true)
<:detail as |item|> — extra content under the title and message (a short list of Chips); yields the toast item
<:toast as |item|> — replaces the glyph, title and message, beside the dismiss control; the chrome stays the host's
```

**`ToastStore.show({ title, message?, tone?, priority?, icon?, duration?, dismissible?, actionLabel?, onAction?, onDismiss?, id? })`** returns the id. A toned toast puts its tone's glyph before the title — a check for success, an info mark, a warning triangle, a circled alert for danger — and `icon: false` leaves it out; a neutral toast has none. Ids come from a counter, so they are reproducible. Showing with an id that already exists replaces that toast in place — a "Saving…" becomes a "Saved" without the stack jumping. `store.dismiss(id)` and `store.clear()` remove, firing each toast's own `onDismiss`. The controlled half exists because a host that can only be told a toast left is not a host a parent controls; `@toasts` wins when both are given.

**One face, from the AI assistant's reply toast.** A header row holds the tone glyph, the title and the dismiss control. The message sits below it, and the action below that, as an outline pill (an xs **Button**, outlined, pill-shaped, in the toast's tone) at the inline end. The dismiss control is a plain **IconButton**. It comes last in the DOM and a grid places it in the header row, so reading and focus order run title, message, action, dismiss: an announcement doesn't stop at "Dismiss" mid-sentence, and Enter on a toast reached with F6 runs its action. **Notification** wears the same face.

**The clock is state, and the life bar draws it.** Each toast with a duration has a countdown, and the region advances every countdown on screen in tenth-of-a-second ticks of one timer, which runs only while a life bar is rendered and is cleared when the last one goes. The toast is removed when its countdown reaches zero — whether or not anything animates. Pausing (hover, focus within, a hidden tab) means the ticks leave the countdown alone, so no elapsed time is ever measured against a wall clock or re-armed; the bar, which renders the countdown, stands still with it, and lands on empty as the toast leaves. Where no stylesheet loads the bar is invisible and the toast still leaves on time. A tick is a tenth of a second of the page running, not of wall time, so the countdown errs long, never short: a busy main thread holds it, and a hidden tab's throttled timers slow it, so with `@pauseWhenHidden={{false}}` a toast in a hidden tab outlasts its duration. What it costs is an exit animation — removal is immediate and the survivors reflow with a transition. The duration is seconds, not milliseconds, and is clamped to 600.

**A short list of items goes in `<:detail>`.** The block yields the toast item and renders inside the toast's own live region, after the title and message, in a wrapping row. Draw `Chip`s in it; one block serves every toast, so branch on `item.id`. The caller owns the cap: show about three chips and end a longer list with a `+N more` chip. A same-id `show` swaps the chips in place without the toast re-entering. A screen reader reads the title, then the chips in order, so keep each label meaningful on its own. `<:toast>` replaces the whole body, so use `<:detail>` when the default title and message should stay.

**The cap is a queue, not a clip.** The first `@limit` toasts to arrive are the ones on screen; a toast already shown stays until it is dismissed, so a new arrival never pushes a running toast out. Toasts past the cap are not rendered, so their clock has not started, and the region shows how many are waiting. A `show` with an existing id replaces that toast and restarts its clock.

**Dismissal hands focus on.** Dismissing the toast you are focused on moves focus to the next toast's dismiss control, and when the last one goes, back to whatever had focus before the region was entered. Neither the action button nor the dismiss control ever drops focus on the body.

## Prior art

**Sonner** (what shadcn ships as `Toaster`) is `<Toaster position richColors closeButton>` plus a module-level `toast()` with `.success` / `.error` / `.promise`. It keeps every toast alive and shows three, so the ones behind the cap age out unseen; pause-on-hover is a wall clock it subtracts from; dismissing the focused toast drops focus. **Mantine Notifications** is a provider plus `notifications.show()`, queues past its limit but does not say so, and also runs timers. **Ant `notification`** is imperative, top-end by default, and mixes host and item. **MUI `Snackbar`** is one item with its own position and timer. **Base UI Toast** is the unstyled host-and-item split this follows, and the only one of the field that ships a hotkey to reach the region. **Web Awesome `wa-toast`** renders in the top layer via `popover='manual'`, FLIP-animates reflow and shares one body-level live region.

Where this is better: the cap is honest and announced; pause is a genuine pause with no clock to drift; a keyboard user can reach a toast at all (F6, and back out with F6); focus never strands on dismissal; and severity picks the live-region politeness instead of every toast interrupting equally.

Where it is thinner, plainly: **no exit animation** and **no swipe to dismiss**. **No `toast.promise`** — show once, then show again with the same id and a new title. **No module-level `toast()`** by design; every consumer instantiates a store. **No custom per-toast icon slot** — a toast shows the tone's own glyph only; anything else means `<:toast>`, which replaces the glyph, title and message. **One live region per toast rather than one shared, persistent region** (Web Awesome's shape), which is the weaker architecture for announcements; see Accessibility.

## Accessibility

Governing pattern: APG **Alert** for the announcement, plus the live-region rules, plus WCAG 2.2.1 for anything timed.

- **The region is a named landmark**: `<section role='region' aria-label='Notifications' tabindex='-1'>`, so it appears in the rotor and can take focus. `@label` renames it.
- **Each toast carries its own role and politeness** — `role='alert'` with `aria-live='assertive'` for `warning` and `danger`, `role='status'` with `aria-live='polite'` for the rest, `aria-atomic='true'` on both. Severity chooses, so a save confirmation never interrupts and a failure never waits behind three other announcements. A toast whose tone and news disagree sets `priority` (`'high'` interrupts, `'low'` waits), such as a warning that only follows up on a failure already announced.
- **The live region mounts with its content already in it**, because the toast is its own live region. Screen readers announce a region that appears populated less reliably than one that was present and then written into. If announcements matter more than layout, keep the region rendered from first paint — the fixed section is always in the DOM while the component is — and be aware that each toast element is still new.
- **A keyboard user can reach a toast.** F6 from anywhere moves focus to the first control in the newest toast: its action, or the dismiss control when it has none. A `<:toast>` block that holds a control of its own puts that control first. F6 from inside returns focus to where it came from. The test asserts both halves. `@hotkey={{false}}` removes it, and then the region is reachable only by tabbing to wherever it sits in the DOM.
- **Dismissal never drops focus on the body.** Focus goes to the neighboring toast's dismiss control, or back to the element that had focus before the region was entered. Asserted.
- **The clock pauses on focus** as well as hover, so a toast you have reached with F6 does not expire under you. A sticky toast (`duration: 0`) has no life bar at all.
- **The tone glyph is `aria-hidden`.** It repeats the tone the title already states, so it is decoration (WCAG 1.4.1 holds because the title, not the color, carries the meaning).
- **The life bar is `aria-hidden`** and is the remaining time as a non-color channel. It is deliberately exempt from the reduced-motion branch, which WCAG 2.3.3 allows for motion essential to the information conveyed. Only the entrance transition is removed.
- **The dismiss control has an accessible name** (`@dismissLabel`, default 'Dismiss'), a 24px target (28px on a coarse pointer), and a hit area that grows to 44px on a coarse pointer without growing its ink. The action is a wide 24px pill, which already clears WCAG 2.5.8's 24px target, so its hit area stays its own; a grown one would overlap the dismiss control's when the action sits right under the header.
- What is the caller's: **2.2.1 Timing Adjustable.** The default five seconds is short for anything with an action. Give a toast with an Undo a longer `duration`, or `0` and let the user dismiss it. And `<:toast>` replaces the body only — the roles, clock and controls stay — so do not put another live region inside it.

## Theming

Surface: `--background` and `--foreground`, the page's own surface (in the default dark theme, the AI assistant toast's color); the ring and the shadow set it apart, and **Menu** and **Popover** keep `--popover`. The title and message both take `--foreground`, the title at weight 600. Edge and depth: a 1px `--border` ring and `--shadow-lg`. Corners: `--boxel-border-radius`. Type: the body role (`--boxel-body-font-size`, `--boxel-body-line-height`, `--boxel-body-letter-spacing`) and `--font-sans`; the action's label takes `--boxel-ui-label-font-size`. Spacing: `--boxel-sp` inside each toast and around the region, `--boxel-sp-xs` between rows and between toasts. The queue pill: the same surface, `--boxel-font-size-xs`, `--boxel-border-radius-pill` and `--shadow-sm`. The dismiss control reads **Button**'s tokens (`--foreground`, `--muted-foreground`, `--ring`).

The tone shows in the glyph, which paints the tone's ink (`--info-ink`, `--success-ink`, `--warning-ink`, `--destructive-ink`), the color the theme pairs with text and icons; `--pretui-toast-icon-color` overrides it. The action is an outlined **Button** in the same tone, and its label and outline both take the same ink through **Button**'s `--pretui-button-fg` and `--pretui-button-edge` (`--foreground` on a neutral toast), the theme's text color for that tone, rather than Button's own mix. The life bar paints the tone's fill through `--pretui-toast-tone`: `--info`, `--success`, `--warning`, `--destructive`, and `--muted-foreground` for neutral. A neutral toast paints no tone, so it is genuinely neutral.

The host's own knobs: `--pretui-z-toast` (stacking, default 100), `--pretui-toaster-width` (the region's width, padding included; 23.75rem, capped to the viewport), `--pretui-toaster-padding` (the region's padding, so also how far its toasts sit from the viewport's edges; default `--boxel-sp`), `--pretui-toaster-offset-block-end` (how far a bottom placement sits above the viewport's bottom edge, default 0, for clearing a host's own controls there), `--pretui-toaster-offset-inline-end` (how far an end placement sits from the viewport's end edge, default 0, for clearing a host's side panel there; the region narrows to fit), `--pretui-toast-title-lines` (the most lines a toast's title shows before it is cut off with an ellipsis; unset, a title shows every line; the whole title stays in the DOM, so assistive tech reads all of it), and `--pretui-toast-remaining` / `--pretui-toast-tick`, which the component sets on each life bar from its countdown — a theme does not set them. Entrance motion is `--pretui-dur-enter` / `--pretui-ease-enter`.

Fixed: the 1.25rem glyph, the 1.5rem header row and dismiss control (1.75rem on coarse pointers), the 1.5rem action, the 2px life bar at 0.55 opacity, and the 0.75rem entrance offset.

The styles sit in `@layer PretComponent`, and the knobs it sets on its Buttons in `@layer PretComposite`, so a caller's unlayered CSS overrides them without a more specific selector.

## React ecosystem

| Sonner / Mantine / Ant / MUI          | Pretui                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------- |
| `<Toaster position='bottom-right' />` | `<Toaster @store={{this.toasts}} @position='bottom-right' />` — mapped to `bottom-end` |
| `toast('Saved')`                      | `this.toasts.show({ title: 'Saved' })`                                                 |
| `toast.success(…)` / `.error(…)`      | `show({ …, tone: 'success' })` / `tone: 'danger'`                                      |
| `toast.promise(p, {…})`               | `show` returns an id; `show({ id, … })` again replaces in place                        |
| `duration: 4000`                      | `duration: 4` — seconds                                                                |
| `visibleToasts` / `limit`             | `@limit` — the rest queue unstarted                                                    |
| `closeButton`                         | on by default; `dismissible: false` per toast                                          |
| `pauseWhenPageIsHidden`               | `@pauseWhenHidden` (default true)                                                      |
| `hotkey` (Base UI, F6)                | `@hotkey` (default true, F6)                                                           |
| `anchorOrigin` (MUI)                  | `@placement`                                                                           |

**Toast** is the presentation-only card and is not what this host renders; the host draws its own item so the clock, roles and controls are one implementation. **Sonner** and **Snackbar** are the shadcn and MUI names for this component.
