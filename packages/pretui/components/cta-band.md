## What it is

The closing call-to-action band: an eyebrow, a headline, a lead and the controls that end a page.

## The contract

```
@eyebrow?  — small line above the headline
@headline (required) — names the band
@lead?     — one paragraph under the headline
@tone?     — semantic hue. Default 'primary'
@appearance? — visual weight. Default 'accent'
@align?    — 'center' (default) for a closing band, 'start' when it sits inside
             a column of left-aligned prose
@headingLevel? — heading level in the host page

<:default> — the call-to-action controls
```

**`@headline` is required because it names the band**, and a call to action with no statement is a row of buttons.

**`@align` has two right answers for two placements.** Centred is correct for a full-width closing band; start-aligned is correct when the band sits in a column of prose, where centring would break the reading column.

**`@headingLevel` exists because a block does not know its page** — the same rule **StepsWithMedia** and **HeroSplit** follow.

**The actions are a block**, not data. This is the one place in the marketing set where the caller genuinely needs arbitrary controls.

## Prior art

The closing CTA section on every marketing page.

Where Pretui is better: the heading level as an argument, and tone and appearance resolving through the kit's recipe system so the band matches the theme rather than being a hand-picked color block.

Where it is thinner: no background media, no split arrangement, and no dismissal — this is a section, not a banner.

## Accessibility

- **The headline is a real heading at `@headingLevel`**, so the band participates in the document outline.
- **`@eyebrow` is context, not a heading**, and does not compete in the outline.
- **The band's tone reads the theme's tokens**: an accent band writes the text color the theme pairs with the tone's fill. A filled or filled-outlined band writes its headline in the tone's `-ink` mixed toward `--foreground`, and its eyebrow and lead in a muted gray tinted with that ink. That is what stops a strongly colored CTA from failing contrast when a theme changes its primary.
- **`@align='center'` centers the text**, which is harder to read at length — keep the lead short, and use `start` inside prose.
- **The actions are whatever the caller puts there**, and their names are the caller's responsibility.

## Theming

`@tone` and `@appearance` resolve through the kit's shared recipe system; alignment and heading level are structural.

The filled and filled-outlined tints mix the tone into a copy of `--card` with its hue dropped, so a theme whose card has a hue of its own, like the default dark theme's violet, doesn't pull every tone toward that hue.

Because the band is a recipe rather than a color, a theme that expresses `accent` through a border rather than a fill gets a bordered CTA automatically — which is the behavior a hardcoded background would prevent.

The styles sit in `@layer PretComponent`, so a caller's unlayered CSS overrides them without a more specific selector.
