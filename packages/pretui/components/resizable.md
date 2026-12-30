## What it is

**Resizable** is **SplitPanes** under the shadcn name (shadcn `Resizable` is built on `react-resizable-panels`). The export is the same component. Import it when a port already says Resizable; the **SplitPanes** writeup carries the depth. It lays out two or more panes with a handle between each pair that resizes them.

## The contract

```
@orientation? ('horizontal' | 'vertical'; default 'horizontal')
@reverseCollapse?   — with two panes, a double-click or Enter on the handle closes the last one instead of the first
@bordered?          — default true; false leaves out the line, and between open panes shows the grip only on hover, focus or drag
@onLayoutChange?    — called with the pane sizes, as percentages
<:default as |Panel Handle|>
Element: HTMLDivElement
```

Identical to SplitPanes. The block yields the Panel and Handle components. A Panel takes `defaultSize`, `minSize`, `maxSize` and `collapsible` args.

## Prior art

**shadcn `ResizablePanelGroup` / `ResizablePanel` / `ResizableHandle`** map one to one onto SplitPanes and its yielded `Panel` / `Handle`. shadcn takes `direction` where SplitPanes takes `@orientation`, and `onLayout` where it takes `@onLayoutChange`. `react-resizable-panels` also has `autoSaveId` to persist sizes, which SplitPanes does not: persist the `@onLayoutChange` sizes yourself and pass them back as `@defaultSize`.

## Accessibility

Identical to SplitPanes. Each handle is a focusable `separator` that reports its position in `aria-valuenow` and moves with the arrow keys, Home and End. Name each one with `aria-label`.

## Theming

Identical to SplitPanes: `--pretui-split-panes-handle-size`, `--pretui-split-panes-line-color`, `--pretui-split-panes-handle-color` and `--pretui-split-panes-handle-active-color`.

## React ecosystem

| shadcn                            | Pretui                                         |
| --------------------------------- | ---------------------------------------------- |
| `<ResizablePanelGroup direction>` | `<Resizable @orientation as \|Panel Handle\|>` |
| `<ResizablePanel defaultSize>`    | `<Panel @defaultSize>`                         |
| `<ResizableHandle withHandle />`  | `<Handle />`                                   |
| `onLayout`                        | `@onLayoutChange`                              |
| `autoSaveId`                      | not supported; persist `@onLayoutChange`       |
