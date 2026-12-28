import type { TemplateOnlyComponent } from '@ember/component/template-only';

import { hash } from '@ember/helper';

import { makePositionAdornLabel } from '@cardstack/host/modifiers/position-adorn-label';

import type { ModifierLike } from '@glint/template';

// AdornContext: the entry point for the Adorn visual treatment.
// Wraps the consumer's outer container of Adorn-decorated items
// (the operator-mode overlay row, the search-results list, the card-
// chooser grid) in a layout-transparent (`display: contents`) div
// that:
//
//   - Declares the Adorn color tokens (`--adorn-accent-light`,
//     `--adorn-accent`) so descendant Adorn primitives pick them up
//     by inheritance without polluting the global stylesheet.
//   - Provides the hover / selection outline rules. Any descendant
//     that carries the stroke class gets the standard 2px teal hover,
//     4px selected, darker teal selected+hover treatment (the rules
//     respond to both `:hover` and an explicit `.hovered` class so
//     consumers that drive hover from JS can opt in too).
//   - Positions Adorn type-label tabs via the yielded `positionLabel`
//     modifier — `positionAdornLabel` with this context's boundary
//     resolver already wired in, so consumers just attach it to a
//     label and pass the anchor card: `{{adorn.positionLabel cardEl}}`.
//
// The stroke class and the label positioner are yielded as a
// block-param hash (`strokeClass`, `positionLabel`) so consumers go
// through AdornContext rather than hard-coding its internal class
// names or re-deriving the boundary walk.
//
// Mount AdornContext as a child of whatever visible element should
// bound label growth (operator-mode mounts it inside the stack
// item's content area; the search results pane mounts it inside the
// search-sheet content; the card chooser inside the catalog modal).
// Then render `<AdornLabel>` / `<AdornSelectChip>` directly inside
// each item.
//
// Usage:
//
//   <div class='outer-container'>
//     <AdornContext as |adorn|>
//       {{#each cards as |card|}}
//         <div class={{cn 'my-card' adorn.strokeClass selected=card.selected}}>
//           <AdornLabel {{adorn.positionLabel card.element}}>
//             <:text>{{card.typeName}}</:text>
//           </AdornLabel>
//           <AdornSelectChip @selected={{card.selected}} />
//         </div>
//       {{/each}}
//     </AdornContext>
//   </div>

// Given any descendant of an AdornContext, return the visible region
// that bounds Adorn label growth: the parent of the nearest context
// wrapper. AdornContext renders as `display: contents`, so its own
// rect is empty — its parent is the element the consumer mounted it
// inside, which is the region we want. Wired into the yielded
// `positionLabel` modifier so the `[data-adorn-context]` marker stays
// an implementation detail of this component.
function getBoundaryElement(el: HTMLElement): HTMLElement | null {
  let marker = el.closest<HTMLElement>('[data-adorn-context]');
  return marker?.parentElement ?? null;
}

// The label positioner with this context's boundary resolver baked in,
// yielded as `positionLabel` so consumers just attach it and pass the
// anchor card.
const positionLabel = makePositionAdornLabel(getBoundaryElement);

interface AdornContextSignature {
  Element: HTMLDivElement;
  Blocks: {
    default: [
      {
        strokeClass: string;
        positionLabel: ModifierLike<{
          Element: HTMLElement;
          Args: { Positional: [cardEl: HTMLElement | undefined] };
        }>;
      },
    ];
  };
}

const AdornContext: TemplateOnlyComponent<AdornContextSignature> = <template>
  <div class='adorn-context' data-adorn-context ...attributes>
    {{yield (hash strokeClass='adorn-stroke' positionLabel=positionLabel)}}
  </div>
  <style scoped>
    /* `display: contents` so the wrapper is not visually
       represented; the CSS variables and `:deep()` rules below still
       attach to this element and cascade / match against descendants
       normally. This element is also the marker `getBoundaryElement`
       walks up to; its parent's `getBoundingClientRect()` defines
       where the label may extend. */
    .adorn-context {
      display: contents;

      /* Token definitions live with the context, not in the global
         stylesheet. --boxel-highlight is the app-wide highlight accent
         shipped by boxel-ui; --boxel-highlight-hover is its darker
         companion, used here when a selected card is hovered. */
      --adorn-accent-light: var(--boxel-highlight);
      --adorn-accent: var(--boxel-highlight-hover);
    }
    /* Stroke utility. The consumer applies `.adorn-stroke` to
       whichever descendant should carry the outline (typically the
       card-like element itself), then drives `.selected` and either
       the `:hover` pseudo-class or a `.hovered` class. Plain hover and
       selection use the light accent; hovering a selected card shifts
       both the stroke and the type-label background to the darker
       accent — the label inherits `--adorn-label-bg` from the stroke
       element it's rendered inside. A consumer whose element already
       draws a border can thin the selected ring by setting
       `--adorn-selected-stroke-width` on the stroke element. */
    .adorn-context :deep(.adorn-stroke:hover:not(.selected)),
    .adorn-context :deep(.adorn-stroke.hovered:not(.selected)) {
      box-shadow: 0 0 0 0.125rem var(--adorn-accent-light);
    }
    .adorn-context :deep(.adorn-stroke.selected) {
      box-shadow: 0 0 0 var(--adorn-selected-stroke-width, 0.25rem)
        var(--adorn-accent-light);
    }
    .adorn-context :deep(.adorn-stroke.selected:hover),
    .adorn-context :deep(.adorn-stroke.selected.hovered) {
      box-shadow: 0 0 0 var(--adorn-selected-stroke-width, 0.25rem)
        var(--adorn-accent);
      --adorn-label-bg: var(--adorn-accent);
    }
  </style>
</template>;

export default AdornContext;
