import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { modifier } from 'ember-modifier';

// Sets the one custom property the chip paints from, so a value can't add
// declarations of its own the way a string in a style attribute could
const paint = modifier(
  (el: HTMLElement, [value]: [string | null | undefined]) => {
    // setProperty ignores a value it can't take, which would leave the last one
    el.style.removeProperty('--value-swatch-paint');
    // a value pasted with its semicolon is one of those
    let bare = value?.trim().replace(/[;\s]+$/, '');
    if (bare) {
      el.style.setProperty('--value-swatch-paint', bare);
    }
  },
);

// A theme or brand value beside a chip that paints it, with its name and the
// value in the mono face. `--value-swatch-border-style` sets the chip's edge.
// Pret UI's Swatch parses plain colors only, and themes store values such as
// `var(--boxel-100, #f8f7fa)` and box shadows, so the chip paints from a custom
// property instead.
interface Signature {
  Args: {
    value?: string | null;
    label?: string | null;
    // 'block' stacks the name and value over a wide chip, for a palette;
    // 'inline' puts a square chip before them, for a dense grid of variables
    layout?: 'block' | 'inline';
  };
  Element: HTMLDivElement;
}

const ValueSwatch: TemplateOnlyComponent<Signature> = <template>
  <div
    class='value-swatch'
    data-layout={{if @layout @layout 'block'}}
    data-empty={{unless @value 'true'}}
    data-test-swatch={{@value}}
    ...attributes
  >
    <div class='value-swatch-label'>
      {{#if @label}}
        <span class='value-swatch-name'>{{@label}}</span>
      {{/if}}
      {{#if @value}}
        <code class='value-swatch-value'>{{@value}}</code>
      {{else}}
        <span class='value-swatch-unset'>Not set</span>
      {{/if}}
    </div>
    <span
      class='value-swatch-chip'
      {{paint @value}}
      aria-hidden='true'
      data-test-swatch-chip
    ></span>
  </div>
  <style scoped>
    @layer baseComponent {
      .value-swatch {
        display: inline-flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
        min-width: 0;
      }
      .value-swatch[data-layout='inline'] {
        flex-direction: row-reverse;
        justify-content: flex-end;
        align-items: center;
      }
      .value-swatch-chip {
        min-width: 7rem;
        height: 3.375rem;
        background-color: var(--value-swatch-paint, transparent);
        border: 1px var(--value-swatch-border-style, solid)
          color-mix(in oklab, var(--border), var(--foreground) 10%);
        border-radius: var(--boxel-border-radius);
      }
      .value-swatch[data-layout='inline'] .value-swatch-chip {
        flex-shrink: 0;
        min-width: 0;
        width: 2.75rem;
        height: auto;
        aspect-ratio: 1;
        /* a box shadow previews as one; a color is no valid shadow and drops */
        box-shadow: var(--value-swatch-paint);
      }
      .value-swatch[data-empty] {
        --value-swatch-border-style: dashed;
      }
      .value-swatch-label {
        display: flex;
        flex-direction: column;
        min-width: 0;
      }
      .value-swatch-name {
        font-weight: 600;
        text-transform: capitalize;
      }
      .value-swatch[data-layout='inline'] .value-swatch-name {
        font-family: var(--font-mono);
        font-size: var(--boxel-font-size-xs);
        text-transform: none;
        overflow-wrap: break-word;
      }
      .value-swatch-value {
        font-family: var(--font-mono);
        font-size: var(--boxel-font-size-xs);
        text-transform: lowercase;
      }
      .value-swatch-unset {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-xs);
      }
      .value-swatch[data-layout='inline'] .value-swatch-value,
      .value-swatch[data-layout='inline'] .value-swatch-unset {
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
    }
  </style>
</template>;

export default ValueSwatch;
