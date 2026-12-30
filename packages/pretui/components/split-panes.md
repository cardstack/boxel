## What it is

Two or more resizable panes with a draggable divider between them. Use it for a persistent side-by-side arrangement the user should be able to retune — a list beside a detail, an editor beside a preview, a tree beside a canvas. If the second region is transient, use **Drawer** or **Popover**. If the split is fixed, plain CSS grid is lighter. If you need a full canvas workspace, that is **NodeCanvas**.

## The contract

```
@orientation? 'horizontal' | 'vertical'   (default 'horizontal')
@reverseCollapse?
@bordered?   (default true)
@onLayoutChange?(layout: number[])
<:default as |Panel, Handle|>
```

`Panel` takes `@defaultSize` / `@minSize` / `@maxSize`, all in **percent** of the group, and `@collapsible` (default `true`). Panes that set no default share what the others leave. `Handle` goes between two panels.

- **A pane closes below its minimum.** A collapsible pane made smaller than `@minSize` closes to nothing, and opens again at that minimum. `@collapsible={{false}}` stops it at the minimum instead. A closed pane is `inert`, so Tab skips what's inside it.
- **A double-click or Enter on a handle closes the first or last pane beside it**, and reopens it at the size it had, or as near that as the other open panes leave room for. A run of arrow presses that closes a pane counts as one move, so the pane reopens at the size it had before the run. With two panes that's the first one, or the last with `@reverseCollapse`. A handle between two middle panes closes nothing, and neither does one beside a pane that can't close.
- **`@bordered={{false}}` hides the dividers at rest.** Each handle keeps its size and hit area, but has no line, and its grip, which is longer, shows only on hover, keyboard focus or drag. The grip always shows beside a closed pane, which nothing else would mark, and on devices that can't hover. It also always shows in forced colors, since the panes' backgrounds may no longer separate them. Use it when the panes already look separate, such as cards on a darker surface. To fill the strip between them, set a background on the `Handle` with a class.
- **`@onLayoutChange` reports every pane's size** as an array of percentages, once when the panes are laid out and again on every change. Nothing here stores it: to keep a split across reloads, save it and pass the sizes back as `@defaultSize`.

Adding or removing a pane lays every pane out at its default size again.

## Prior art

**`react-resizable-panels`** (which shadcn wraps as `Resizable`) is the reference: `direction`, `defaultSize`/`minSize`/`maxSize`, `collapsible`/`collapsedSize`, `onLayout`, `autoSaveId` for localStorage persistence, and `ResizableHandle withHandle`. The sizing here follows its model: moving a divider takes room from the nearest pane first, then from the ones beyond it, each down to its own limit. **Web Awesome `wa-split-panel`** takes `position`/`position-in-pixels`, `vertical`, `disabled`, `primary`, `snap` and `snap-threshold`; its single `position` can't express a minimum for each of three panes. **React Spectrum** has no equivalent.

Dragging works as it does on **ResizeHandle**: the listeners sit on the handle and pointer capture keeps the gesture there, so nothing listens on the page. Two dividers that cross, from one SplitPanes nested in another, are dragged one at a time.

Where it's behind: no `autoSaveId`, no snap points, and no way to set any size by pointer without dragging (WCAG 2.5.7): a double-click only closes and reopens an end pane.

To size one pane in px beside content that keeps its own layout, use **ResizeHandle**.

## Accessibility

It follows the WAI-ARIA window splitter pattern: each handle is a `role='separator'` with `tabindex='0'`, which makes the separator an interactive widget.

- `aria-valuenow` is the size, in percent, of the pane before the handle. `aria-valuemin` and `aria-valuemax` are the smallest and largest that pane can be right now, given every pane's limits. `aria-orientation` is the line's own: `vertical` between side-by-side panes.
- Keys: Left/Right for a horizontal split and Up/Down for a vertical one, following the screen, 5% a press and 20% with Shift. Home and End make the pane before the handle as small or as large as it goes. Enter does what a double-click does. A key pressed with Alt, Ctrl or Meta is left to the browser.
- **Name each handle.** The default name is "Resize panes"; `aria-label='Resize the sidebar'` on the `Handle` replaces it. With three panes, "Resize panes" twice is not enough.
- **`aria-controls` is yours to set.** The pattern points it at the pane the handle resizes: give the `Panel` before the handle an `id`, and pass that id as `aria-controls` on the `Handle`.
- `@onLayoutChange` can fire many times in one gesture, so don't put an announcement on it.

## Theming

- `--pretui-split-panes-handle-size` (0.5rem): the strip each handle takes between two panes. Below 0.5rem, the focus ring is cut off beside a closed end pane.
- `--pretui-split-panes-line-color` (`--border`): the line between the panes.
- `--pretui-split-panes-handle-color` (`--muted-foreground`): the grip on that line.
- `--pretui-split-panes-handle-active-color` (`--primary-ink`): the line and the grip while the handle is pointed at, dragged or focused by keyboard.

The hit area reaches past the strip, over the panes: 0.3125rem over the one before it, which may have a scrollbar at that edge, and 0.6875rem over the one after it, or 0.9375rem over each when touch is the main pointer. It doesn't reach over a closed pane. Instead it reaches 1rem over the open one, except with a mouse when the closed pane comes after the handle, where that could cover the open pane's scrollbar. It sits above sticky content in the panes (`--pretui-z-sticky-header`) and below dropdowns.

The focus ring is `--ring`, drawn around the grip. The panes inherit their type from the surrounding page.

The group fills its host, so **the wrapping context must have a height**: a SplitPanes in an auto-height container collapses to nothing, which is the first thing to check when it renders blank.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.

## React ecosystem

shadcn `Resizable` (`react-resizable-panels`) is this tile (alias stub).
Ant/Mantine `Splitter` too.
