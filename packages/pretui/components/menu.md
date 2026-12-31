## What it is

A dropdown command menu at OS parity: a trigger you supply, and a floating panel built from a plain data tree. Reach for it when a surface has more actions than fit as visible buttons — row overflow menus, a "more" button on a Toolbar, contextual commands on a card, an application menu under a Menubar.

It is a _command_ surface, not a value picker: activating an item runs a function and closes the panel. Toggle and radio items are the exception and exist because every desktop menu has them — a checkmark on "Show Sidebar" is a command that reports its own state, not a form control. If you need to choose a value, use **Select**; for a filterable value list, **Combobox** or **Lookup**; for a panel of arbitrary content rather than a list of commands, **Popover**.

The same node tree drives **CommandPalette** (⌘K) and **Menubar**. That is deliberate: one tree, three surfaces, so an application's command set is authored once and every surface stays in sync.

## The contract

`@items` is a `MenuEntry[]`, where `MenuEntry` is `MenuNode | '---'`. `MenuNode` is a discriminated union of five shapes:

- **`CommandNode`** — the ordinary item. `{ label, kbd?, icon?, iconURL?, description?, meta?, destructive?, disabled?, onSelect? }`.
- **`ToggleNode`** — carries a `checked` state of `'on' | 'off' | 'mixed'`, rendered with `role="menuitemcheckbox"`.
- **`RadioNode`** — one of a mutually-exclusive set, `role="menuitemradio"`.
- **`SubmenuNode`** — nests a further `MenuEntry[]`. Arbitrary depth.
- **`SectionNode`** — a labelled group, which is how you get a heading rather than a bare rule.

Every node but a section can also show:

| Field         | Type                | What it draws                                                                                                                 |
| ------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `icon`        | component or string | An icon before the label. A string is an icon-registry name. The menu sets the size and color.                                |
| `iconURL`     | string              | An image in the icon's place, such as a workspace's own icon. `icon` wins when both are set.                                  |
| `description` | string or component | A second line under the label. A component is for layout, such as a short list; nothing in it can be clicked or focused.      |
| `meta`        | string              | Quiet text at the end of the row, such as a file extension or "READ ONLY". A shortcut goes in `kbd`, which also announces it. |

When any row in a level has an icon, every row in it keeps room for one, so labels line up. The check mark of a toggle or radio item sits at the end of the row, so a row can show an icon and a check mark together.

A **Menubar** title shows only `icon`. **CommandPalette** shows none of `icon`, `iconURL` and `meta`; it shows and searches a `description` that is text, and skips one that is a component.

`MenuItemSpec` is retained as an alias for `CommandNode`, so **every pre-rebuild `@items` array remains valid unchanged** — the old `{ label, kbd?, destructive?, disabled?, onSelect? }` objects and the `'---'` separator literal both still work.

Open state is **controllable**: pass `@open` and `@onOpenChange` to drive it, or omit both and the component owns it. The `:trigger` block is yielded `(open, toggle)` either way. `@onSelect` fires after any item activates, alongside that node's own handler; `select` closes the panel _before_ invoking the handler, so a handler that opens a Dialog does not race the menu's teardown.

An optional `:footer` block puts read-only text under the root panel's items, such as when the subject last changed. It is not a row, so arrow keys never reach it; the panel names it in `aria-describedby`, so a screen reader reads it as the menu opens. A footer whose block renders nothing takes no room. Anything a reader acts on still belongs in `@items`.

Placement is `@align` (`'start' | 'end'`) for the common case, or `@placement` for full control. `@anchorElement` anchors the panel to something other than the trigger — that one argument is what lets a selection menu, a toolbar menu, and a context menu all be this same component. Each open panel is a manual popover in the top layer, so no container's stacking, `z-index` or clipping can hide it, and a caller needs no stacking rule of its own; it stays where it was rendered in the DOM, so it keeps the theme around its trigger. Because nothing clips it, the menu closes once its trigger (or `@anchorElement`) scrolls out of view, and when a list moves it, since the browser hides a moved popover. If focus was in the menu, it goes back to the trigger without scrolling the page to it. A caller that drives `@open` and keeps it open gets the panel shown again beside the trigger, with any submenu closed.

`@hoverDelay` (default 110ms) and `@safeDelay` (default 300ms) tune the pointer behaviour described below. `@label` names the root panel; `@platform` forces shortcut rendering, which the docs pages use.

### Three decisions worth calling out

**Items are data, not children.** shadcn, Radix, and Web Awesome all model menu contents as child elements (`<DropdownMenuItem>`, `<wa-dropdown-item>`); Pretui takes a tree. That buys uniform row rendering, keyboard-hint alignment, and destructive styling with no per-call-site discipline — and it makes a menu trivially serializable, so a card can compute its own command set and hand the identical tree to the palette. The cost is that an item cannot contain arbitrary markup, apart from a `description` component's read-only second line. The rebuild removed the sharp edge of that trade: submenus, checkable items, radio groups, and sections are now first-class node types rather than things you were told to use a different component for.

**The trigger is instrumented, not merely wrapped.** The component finds the focusable control inside the `:trigger` block and applies `aria-haspopup`, a live `aria-expanded`, and the APG arrow-key contract itself. A caller who wires only `{{on 'click' toggle}}` still gets the full keyboard contract. Web Awesome does something similar by stamping onto whatever native button it finds in the slot; Pretui does it and also owns the arrow keys.

**Disabled items stay focusable.** Every item uses `aria-disabled`, never the `disabled` attribute. This is a real defect the rebuild fixed, and it is the HIG behaviour: a disabled menu item must remain reachable so a user can discover _that_ the command exists and read its shortcut. An item removed from the tab order is an item the user cannot learn about.

## Prior art

**shadcn/Radix `DropdownMenu`** is the composition benchmark — roving focus, typeahead, `Sub`/`SubTrigger`, `CheckboxItem`, `RadioItem`, portalled with collision detection. **Web Awesome `wa-dropdown`** contributes the placement vocabulary (`placement`, `distance`, `skidding`) and the trigger-stamping idea. **boxel-ui `Menu`** is the direct lineage and also took an item array. **Apple's Human Interface Guidelines** supplied the item taxonomy and the four rules that are easy to miss; the accessible-menu project was read as a specification for the Menubar variant.

Where Pretui improves on all of them:

- **The safe triangle.** Moving the pointer diagonally from a submenu trigger toward the open submenu crosses sibling items on the way. Naïve implementations close the submenu the moment a sibling is hovered. Pretui defers a sibling's hover while the pointer is inside the triangle formed by the cursor and the submenu's near edge — the technique Amazon's mega-menu made famous. `@safeDelay` bounds it so a genuinely idle pointer still resolves.
- **Platform-correct shortcuts.** `parseShortcut` / `formatShortcut` / `ariaKeyShortcuts` render ⌘⌥⇧ on Apple and Ctrl+Alt+Shift elsewhere, and emit a correct `aria-keyshortcuts` string. The `Kbd` component is exported so the same rendering is reachable outside a menu.
- **Dismissal is a capture-phase `document` `pointerdown` listener**: a press outside the menu closes it. A press inside an ember-basic-dropdown portal counts as inside, so choosing an option from a Select hosted in the menu leaves the menu open.
- **Timers are modifier-owned and one-shot.** The hover-intent and typeahead timers run through `OwnedTimers`, which clears every handle in its destructor. No re-arming timer, which is what keeps the component compatible with `await settled()` and therefore testable at all.

## Accessibility

`role="menu"` with `menuitem` / `menuitemcheckbox` / `menuitemradio` rows and `group` sections. Roving tabindex; ArrowUp/ArrowDown to move, ArrowRight/ArrowLeft to enter and leave a submenu (mirrored under RTL), Home/End, Escape to close the current level only, Tab to dismiss the whole stack. Typeahead buffers keystrokes to jump by label. `aria-expanded` on submenu triggers, `aria-checked` on toggles and radios including the `'mixed'` state, `aria-keyshortcuts` on anything with a `kbd`. An item's name is its label alone: icons and images are hidden, and `description` and `meta` are read after the name as its description. Disabled items are `aria-disabled` and remain focusable, per the HIG rationale above. Focus returns to the trigger on close.

## Theming

Panel surface, text, border, and shadow come from the popover tokens; row highlights from `--hover`; the destructive tone from the theme's destructive ramp. Icons take the label's color. `description` and `meta` use `--muted-foreground`, and the panel's text color on the highlighted row. Check and submenu indicators are glyph-plus-position, not color alone, so state survives grayscale and the screenshot test. No fixed dimensions — the panel sizes to its widest row, with shortcuts at the end of the label's line, before any check mark or submenu arrow.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.

## React ecosystem

This is shadcn `DropdownMenu`, Radix DropdownMenu, wa-dropdown.
Right-click is **ContextMenu**. Persistent File/Edit is **Menubar**.
⌘K is **CommandPalette**. Same MenuNode tree for all four.

| React                                     | Pretui                                 |
| ----------------------------------------- | -------------------------------------- |
| DropdownMenu                              | this tile                              |
| ContextMenu                               | **ContextMenu** stub                   |
| Menubar                                   | **Menubar** stub                       |
| NavigationMenu                            | **NavigationMenu** stub — not commands |
| `onSelect`                                | node.action / @onAction                |
| CheckboxItem / RadioItem / Sub / Shortcut | MenuNode fields                        |
