## What it is

The icon for a **status**: info, success, warning or danger, or a state with no outcome yet (running, pending, skipped or unknown). The first four come in two sets, filled and outline, so the same status looks the same everywhere.

Reach for a neighbor when the mark is something else:

- **Cue** is a line of text beside a control, and draws this icon itself.
- **StatusChip** is a status with its own label.
- **Indicator** is a dot on the corner of another element.

## The contract

```
@tone?   'info' (default) | 'success' | 'warning' | 'danger', or a React spelling
         | 'running' | 'pending' | 'skipped' | 'unknown'
@style?  'filled' (default) | 'outline'
@label?  the status in words, for an icon with no text beside it
Element: HTMLSpanElement
```

| Tone    | Filled            | Outline              |
| ------- | ----------------- | -------------------- |
| info    | an i in a disc    | an i in a circle     |
| success | a check in a disc | a check in a circle  |
| warning | a solid triangle  | an outlined triangle |
| danger  | a ! in a disc     | a ! in a circle      |

A state with no outcome yet has one icon, always outlined, so it stays quieter than an outcome: running is an open ring over a fainter full one, pending a clock, skipped a minus in a circle and unknown a ? in a circle.

Use one set on a page. Every StatusIcon drawing lives in `status-icon.gts`, so a component that shows a status uses StatusIcon rather than an icon of its own.

## Accessibility

Without `@label` the icon is `aria-hidden`, for when the text beside it says the status. With `@label` it is an image with that name. The shapes differ as well as the colors.

## Theming

Filled icons use the tone and its paired `-foreground`, except danger, which is `--destructive-mark` with `--destructive-mark-foreground`: in the dark scheme, a red light enough to stand out. Its ! is white or black, whichever reads on that red: white in the default light scheme and black in the dark one. Outline icons use the tone's `-ink`, `--info-ink` for running and `--muted-foreground` for pending, skipped and unknown. `--pretui-status-icon-size` (1rem by default) scales the whole icon.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.
