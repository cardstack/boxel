// Pretui — the magnifier at the start of SearchInput and Input @type='search'.
// It sits in the field's positioned box, centered on the field's height, and
// starts where the text starts in the other fields: the 1px border plus the
// 9px inset. TextControl's @hasStart padding clears it. @dimmed matches a
// disabled field's dimming.
import type { TemplateOnlyComponent } from '@ember/component/template-only';
import SearchIcon from '@cardstack/boxel-icons/search';

interface SearchGlyphSignature {
  Args: { dimmed?: boolean };
  Element: HTMLSpanElement;
}

export const SearchGlyph: TemplateOnlyComponent<SearchGlyphSignature> =
  <template>
    <span
      class='pretui-searchglyph'
      data-dimmed={{if @dimmed 'true'}}
      aria-hidden='true'
    >
      <SearchIcon width='14' height='14' />
    </span>
    <style scoped>
      @layer PretComponent {
        .pretui-searchglyph {
          position: absolute;
          top: calc(var(--_pretui-field-h) / 2);
          translate: 0 -50%;
          inset-inline-start: 0.625rem;
          display: flex;
          color: var(--muted-foreground);
          pointer-events: none;
        }
        .pretui-searchglyph[data-dimmed] {
          opacity: var(--boxel-disabled-opacity);
        }
      }
    </style>
  </template>;
