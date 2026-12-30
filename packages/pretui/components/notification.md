## What it is

A **persistent notification item**: a title, a message, a tone, one inline action and a dismiss button. It stays until someone dismisses it. Use it for the entries in a notification center, an inbox panel or an activity feed, or for a banner-sized notice that must wait to be acknowledged.

It wears the same face as a **Toaster** item: a header row with the tone glyph, the title and the dismiss button, the message below it, and the inline action below that as an outline pill. A toast that ages out and the notification it leaves behind therefore read as the same object. How it differs from its neighbors:

- **Toaster** stacks transient items and dismisses them on a clock. Notification has no clock.
- **Toast** is the slimmer card with no tone and no dismiss button.
- **Alert** is an inline message about the content it sits next to, with no dismiss button.
- **Snackbar** is the alias Material agents type for a toast.

## The contract

```
@title, @message? (alias @description)
@tone? ('neutral' | 'info' | 'success' | 'warning' | 'danger', plus the kit's tone spellings; default 'neutral')
@busy?, @live?
@actionLabel?, @onAction?
@onDismiss?, @dismissLabel? (default 'Dismiss')
@icon?      — false drops the tone's glyph (default: shown for every tone but neutral)
<:icon>     — a leading icon in place of the tone's glyph, in the tone's ink
<:default>  — the message, when it needs markup
<:action>   — replaces the inline action
Element: HTMLDivElement
```

**The tone shows in the glyph.** As in Toaster, a toned notification leads with its tone's glyph (a check, an info mark, a warning triangle, a circled alert), painted in the tone's ink, or in `--warning` for the filled triangle, and the inline action is an outlined **Button** whose label and outline take the same ink. A neutral notification is genuinely neutral, and a list of them does not turn into a wall of color. Unknown tones fall back to neutral.

**Announcing is opt-in.** A notification in a list is content, not news, and a center that announces every row it renders is unusable. `@live={{true}}` makes it a live region when it appears: `role="alert"` with `aria-live="assertive"` for warning and danger, and `role="status"` with `aria-live="polite"` otherwise. It uses the same politeness rule as Toaster, from the same function.

**Dismiss exists when it can do something.** The dismiss button renders only when `@onDismiss` is passed. The caller owns the list, so the caller removes the item.

`@busy` swaps the icon for a spinner while the reported work is still running, such as an upload or an export, and sets `aria-busy` on the item. `@actionLabel` with `@onAction` renders one text button. The `<:action>` block takes a link or several controls instead.

## Prior art

**Mantine Notification** is the visual model: `title`, `children`, `color`, `icon`, `loading`, `withCloseButton` and `onClose`. **Ant `notification.open`** is an imperative host with `message`, `description`, `btn`, `duration` and `placement`. **MUI SnackbarContent** is the body of a Snackbar: `message` and `action`. **Sonner** toasts in shadcn take `description`, `action` and `cancel`.

Where Pretui is better: **it is not announced by default.** Mantine's Notification is `role="alert"` unconditionally, so a panel of ten renders ten alerts. **Politeness follows severity** when it is announced, which none of the above do for a standalone item. **One face for toast and notification** means the transient and persistent forms cannot drift apart. **The dismiss button is always named**, with `@dismissLabel` for a more specific name.

Where it is thinner: **no imperative API.** There is no `notification.open()`. Render it yourself, or use **Toaster**'s `ToastStore` for the transient case. There is **no timestamp or avatar slot**; put them in `<:default>`. **No read / unread state**: a notification center's unread styling is the caller's.

## Accessibility

No APG pattern. A notification is text, one or two buttons and an optional live region.

- **It is not a live region by default.** The tests assert that a danger notification without `@live` carries no `role` and no `aria-live`.
- **With `@live`, politeness follows the tone.** Success is `role="status"` with `aria-live="polite"`, and danger is `role="alert"` with `aria-live="assertive"`. `aria-atomic="true"` makes the whole item read as one message. The tests assert both pairs. A live region only announces changes after it is in the page, so mount the item into an existing container rather than expecting its first render to be heard everywhere. **Toaster** handles that for transient items.
- **`@busy`** sets `aria-busy="true"`. The spinner is hidden and adds no second status, which the tests assert.
- **The dismiss button is an IconButton with an accessible name**, "Dismiss" by default. The tests assert the name and that it exists only with `@onDismiss`. Its target is 24px (28px on a coarse pointer), and on a coarse pointer its hit area grows to 44px without growing the glyph. The inline action is a wide 24px pill, which already clears WCAG 2.5.8's 24px target, so its hit area stays its own; a grown one would overlap the dismiss button's when the action sits right under the header.
- **Reading and focus order run glyph, title, message, action, dismiss.** The dismiss button comes last in the DOM, and a grid places it in the header row beside the title. The tests assert the order.
- **The inline action is a `type="button"`**, so a notification inside a form never submits it.
- **Tone is not the message.** The glyph is `aria-hidden` and backs up the title. "Payment failed" must say so in words.

## Theming

`--pretui-notification-width` (the maximum width, default 26rem), `--background` and `--foreground`, as on a **Toaster** item (the title and message both take it, the title at weight 600), a 1px `--border` ring and `--shadow-lg`, `--boxel-border-radius`, the body role (`--boxel-body-font-size`, `--boxel-body-line-height`, `--boxel-body-letter-spacing`), `--font-sans`, `--boxel-ui-label-font-size` (the action's label), `--boxel-sp` (padding) and `--boxel-sp-xs` (between rows). The glyph paints `--info-ink`, `--success-ink`, `--warning` or `--destructive-ink`, and `--foreground` on a neutral notification; the action's label and outline take the tone's ink, through **Button**'s `--pretui-button-fg` and `--pretui-button-edge`. The dismiss button reads **Button**'s tokens (`--foreground`, `--muted-foreground`, `--ring`).

These are the tokens a **Toaster** item reads, so a theme that retunes toasts retunes notifications the same way. The 1.25rem glyph, the 1.5rem header row and dismiss button (1.75rem on coarse pointers) and the 1.5rem action are fixed.

The styles sit in `@layer PretComponent`, and the knobs it sets on its Buttons in `@layer PretComposite`, so a caller's unlayered CSS overrides them without a more specific selector.

## React ecosystem

| Agent types                                       | Give them                                                |
| ------------------------------------------------- | -------------------------------------------------------- |
| Mantine `<Notification title color onClose>`      | `@title` + `@tone` + `@onDismiss`                        |
| Mantine `loading`                                 | `@busy`                                                  |
| Ant `notification.open({ message, description })` | render `@title` + `@message`, or **Toaster**             |
| MUI `<SnackbarContent message action>`            | `@title` + `<:action>`                                   |
| Sonner `toast('…', { description, action })`      | **Toaster**'s `ToastStore`; this for the persistent copy |
