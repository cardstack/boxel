import type { TemplateOnlyComponent } from '@ember/component/template-only';

import cn from '../../helpers/cn.ts';
import element from '../../helpers/element.ts';
import { sanitizeHtml } from '../../helpers/sanitize-html.ts';
import { themeScopedCss } from '../../helpers/theme-scoped-css.ts';

interface Signature {
  Args: {
    cssImports?: string[];
    displayBoundaries?: boolean;
    // Deprecated: the theme-driven token derivation now applies to every
    // container (the semantic token contract in theme.css is always
    // satisfied). This arg only stamps the `--themed` marker class.
    isThemed?: boolean;
    tag?: keyof HTMLElementTagNameMap;
    // Raw theme CSS variable definitions (`:root` + optional `.dark`). Scoped to
    // this container via `themeScope` so light/dark switches with the ambient
    // `--boxel-color-scheme` signal — no inline styles, no JS. The scope
    // attribute is only stamped when theme CSS is present: it also triggers the
    // theme.css boundary reset that stops ambient/outer-theme token values from
    // inheriting in, which unthemed cards (those on the default theme) rely
    // on to follow the chrome scheme.
    themeCss?: string | null;
    themeScope?: string;
  };
  Blocks: {
    default: [];
  };
  Element: HTMLElement;
}

const CardContainer: TemplateOnlyComponent<Signature> = <template>
  {{#let (element @tag) as |Tag|}}
    <Tag
      class={{cn
        'boxel-card-container'
        boxel-card-container--boundaries=@displayBoundaries
        boxel-card-container--themed=@isThemed
      }}
      data-boxel-card-container
      data-boxel-theme-scope={{if @themeCss @themeScope}}
      data-test-boxel-card-container
      ...attributes
    >
      {{yield}}
      {{#if @themeCss}}
        {{! template-lint-disable require-scoped-style  }}
        {{! data-boxel-theme-style marks this as a dedupable theme stylesheet;
            the attribute survives serialization, so prerendered fragments
            stay recognizable when re-inserted }}
        <style data-boxel-theme-style>
          {{themeScopedCss @themeScope @themeCss}}
        </style>
        {{! template-lint-enable require-scoped-style  }}
      {{/if}}
      {{! After the theme's values: a stylesheet that imports another holds
          up the ones after it until the import arrives, and stored HTML would
          paint in the default theme meanwhile. }}
      {{#if @cssImports.length}}
        {{! template-lint-disable require-scoped-style no-dynamic-style-content }}
        <style>
          {{#each @cssImports as |url|}}
            @import url('{{sanitizeHtml url}}');
          {{/each}}
        </style>
        {{! template-lint-enable require-scoped-style no-dynamic-style-content }}
      {{/if}}
    </Tag>
  {{/let}}

  {{! Note: styles for this component use :global to avoid issues with
      cached HTML if this component changes. This is important because it
      ends up in nearly every card's prerendered HTML
  }}
  <style scoped>
    :global(.boxel-card-container) {
      position: relative;
      background-color: var(--background, var(--boxel-light));
      border-radius: var(--boxel-radius);
      color: var(--foreground, var(--boxel-dark));
      transition:
        max-width var(--boxel-transition),
        box-shadow var(--boxel-transition);
      height: 100%;
      width: 100%;
      overflow: hidden;
      z-index: 0;
    }
    :global(.boxel-card-container--boundaries:not(.hide-boundaries)) {
      box-shadow: 0 0 0 1px var(--border, var(--boxel-border-color));
    }

    /* Theme-driven derivation of the --boxel-* system from the semantic
       knobs (--spacing, --radius, --font-sans, --theme-*). theme.css always
       supplies defaults that resolve to the legacy --boxel-* values, so this
       applies to every container — themed cards differ only in the knob
       values their scoped theme stylesheet provides. */
    :global(.boxel-card-container) {
      --_boxel-scale: var(--theme-scale, var(--boxel-ratio, 1.333));
      --theme-spacing: calc(var(--spacing, 0.25rem) * 4);
      --boxel-spacing: var(--theme-spacing, var(--_boxel-spacing, 1rem));
      --boxel-font-size: var(--theme-font-size, var(--_boxel-font-size, 1rem));
      --boxel-radius: var(--radius, var(--_boxel-radius, 0.625rem));
      --_boxel-ff: var(--font-sans, var(--boxel-font-family));

      /*** code below this line mirrors the scales in "variables.css" and the typography roles in "theme.css". values will be recalculated based on theming variable values ***/
      /* font-sizes */
      --boxel-font-size-2xl: calc(var(--boxel-font-size) * 2.25);
      --boxel-font-size-xl: calc(var(--boxel-font-size) * 2);
      --boxel-font-size-lg: calc(var(--boxel-font-size) * 1.375);
      --boxel-font-size-md: calc(var(--boxel-font-size) * 1.25);
      --boxel-font-size-sm: calc(var(--boxel-font-size) * 0.875);
      --boxel-font-size-xs: calc(var(--boxel-font-size) * 0.75);
      --boxel-font-size-2xs: calc(var(--boxel-font-size) * 0.6875);
      --boxel-form-control-touch-font-size: max(1rem, var(--boxel-font-size));

      /* font-size options based on font-scale */
      --boxel-fs-2xl: calc(var(--boxel-fs-xl) * var(--_boxel-scale)); /* h1 */
      --boxel-fs-xl: calc(var(--boxel-fs-lg) * var(--_boxel-scale)); /* h2 */
      --boxel-fs-lg: calc(var(--boxel-fs-md) * var(--_boxel-scale)); /* h3 */
      --boxel-fs-md: calc(var(--boxel-fs) * var(--_boxel-scale)); /* h4 */
      --boxel-fs: var(--boxel-font-size); /* p */
      --boxel-fs-sm: calc(var(--boxel-fs) / var(--_boxel-scale));
      --boxel-fs-xs: calc(var(--boxel-fs-sm) / var(--_boxel-scale));
      --boxel-fs-2xs: calc(var(--boxel-fs-xs) / var(--_boxel-scale));

      /* spacing */
      --boxel-sp-6xs: calc(var(--boxel-sp-5xs) / var(--_boxel-scale));
      --boxel-sp-5xs: calc(var(--boxel-sp-4xs) / var(--_boxel-scale));
      --boxel-sp-4xs: calc(var(--boxel-sp-3xs) / var(--_boxel-scale));
      --boxel-sp-3xs: calc(var(--boxel-sp-2xs) / var(--_boxel-scale));
      --boxel-sp-2xs: calc(var(--boxel-sp-xs) / var(--_boxel-scale));
      --boxel-sp-xs: calc(var(--boxel-sp-sm) / var(--_boxel-scale));
      --boxel-sp-sm: calc(var(--boxel-sp) / var(--_boxel-scale));
      --boxel-sp: var(--boxel-spacing); /* base */
      --boxel-sp-lg: calc(var(--boxel-sp) * var(--_boxel-scale));
      --boxel-sp-xl: calc(var(--boxel-sp-lg) * var(--_boxel-scale));
      --boxel-sp-2xl: calc(var(--boxel-sp-xl) * var(--_boxel-scale));
      --boxel-sp-3xl: calc(var(--boxel-sp-2xl) * var(--_boxel-scale));
      --boxel-sp-4xl: calc(var(--boxel-sp-3xl) * var(--_boxel-scale));
      --boxel-sp-5xl: calc(var(--boxel-sp-4xl) * var(--_boxel-scale));
      --boxel-sp-6xl: calc(var(--boxel-sp-5xl) * var(--_boxel-scale));

      /* border-radius */
      --boxel-border-radius-2xs: calc(
        var(--boxel-border-radius) * 0.5
      ); /* 1.5px */
      --boxel-border-radius-xs: calc(
        var(--boxel-border-radius) * 0.4
      ); /* 4px */
      --boxel-border-radius-sm: calc(
        var(--boxel-border-radius) * 0.6
      ); /* 6px */
      --boxel-border-radius: var(--boxel-radius); /* 10px - base */
      --boxel-border-radius-lg: calc(
        var(--boxel-border-radius) * 1.2
      ); /* 12px */
      --boxel-border-radius-xl: calc(
        var(--boxel-border-radius) * 1.5
      ); /* 15px */
      --boxel-border-radius-2xl: calc(
        var(--boxel-border-radius) * 2
      ); /* 20px */
      --boxel-form-control-border-radius: var(--boxel-border-radius);

      /* h1 */
      --boxel-heading-font-family: var(
        --theme-heading-font-family,
        var(--_boxel-ff)
      );
      --boxel-heading-font-size: var(
        --theme-heading-font-size,
        var(--boxel-font-size-lg)
      );
      --boxel-heading-line-height: var(
        --theme-heading-line-height,
        var(--boxel-line-height-lg)
      );
      --boxel-heading-font-weight: var(--theme-heading-font-weight, 700);

      /* h2 */
      --boxel-section-heading-font-family: var(
        --theme-section-heading-font-family,
        var(--boxel-heading-font-family)
      );
      --boxel-section-heading-font-size: var(
        --theme-section-heading-font-size,
        var(--boxel-font-size-md)
      );
      --boxel-section-heading-line-height: var(
        --theme-section-heading-line-height,
        var(--theme-heading-line-height, var(--boxel-line-height-md))
      );
      --boxel-section-heading-font-weight: var(
        --theme-section-heading-font-weight,
        var(--theme-heading-font-weight, 500)
      );

      /* h3 */
      --boxel-subheading-font-family: var(
        --theme-subheading-font-family,
        var(--boxel-heading-font-family)
      );
      --boxel-subheading-font-size: var(
        --theme-subheading-font-size,
        var(--boxel-font-size)
      );
      --boxel-subheading-line-height: var(
        --theme-subheading-line-height,
        var(--theme-heading-line-height, var(--boxel-line-height))
      );
      --boxel-subheading-font-weight: var(--theme-subheading-font-weight, 500);

      /* base */
      --boxel-body-font-family: var(--theme-body-font-family, var(--_boxel-ff));
      --boxel-body-font-size: var(
        --theme-body-font-size,
        var(--boxel-font-size-sm)
      );
      --boxel-body-line-height: var(
        --theme-body-line-height,
        var(--boxel-line-height-sm)
      );
      --boxel-body-font-weight: var(--theme-body-font-weight, 400);

      /* small text */
      --boxel-caption-font-family: var(
        --theme-caption-font-family,
        var(--boxel-body-font-family)
      );
      --boxel-caption-font-size: var(
        --theme-caption-font-size,
        var(--boxel-font-size-xs)
      );
      --boxel-caption-line-height: var(
        --theme-caption-line-height,
        var(--boxel-line-height-xs)
      );
      --boxel-caption-font-weight: var(--theme-caption-font-weight, 500);

      /* ui label: control text, table headers, badges. Kept off the
         `--boxel-label-*` family, which is Label's own contract and has to
         keep falling back to the body slot. */
      --boxel-ui-label-font-family: var(
        --theme-label-font-family,
        var(--boxel-body-font-family)
      );
      --boxel-ui-label-font-size: var(
        --theme-label-font-size,
        var(--boxel-font-size-xs)
      );
      --boxel-ui-label-line-height: var(
        --theme-label-line-height,
        var(--boxel-line-height-xs)
      );
      --boxel-ui-label-font-weight: var(--theme-label-font-weight, 500);

      /* eyebrow: the tracked-out kicker above a title */
      --boxel-eyebrow-font-family: var(
        --theme-eyebrow-font-family,
        var(--boxel-ui-label-font-family)
      );
      --boxel-eyebrow-font-size: var(
        --theme-eyebrow-font-size,
        var(--boxel-font-size-2xs)
      );
      --boxel-eyebrow-line-height: var(
        --theme-eyebrow-line-height,
        var(--boxel-line-height-xs)
      );
      --boxel-eyebrow-font-weight: var(--theme-eyebrow-font-weight, 600);

      /* letter-spacing per slot; body, caption, and label follow the theme's base tracking */
      --boxel-heading-letter-spacing: var(
        --theme-heading-letter-spacing,
        normal
      );
      --boxel-section-heading-letter-spacing: var(
        --theme-section-heading-letter-spacing,
        var(--theme-heading-letter-spacing, normal)
      );
      --boxel-subheading-letter-spacing: var(
        --theme-subheading-letter-spacing,
        var(--theme-heading-letter-spacing, normal)
      );
      --boxel-body-letter-spacing: var(
        --theme-body-letter-spacing,
        var(--tracking-normal, normal)
      );
      --boxel-caption-letter-spacing: var(
        --theme-caption-letter-spacing,
        var(--boxel-body-letter-spacing)
      );
      --boxel-ui-label-letter-spacing: var(
        --theme-label-letter-spacing,
        var(--boxel-body-letter-spacing)
      );
      --boxel-eyebrow-letter-spacing: var(
        --theme-eyebrow-letter-spacing,
        0.08em
      );

      --boxel-form-control-height: var(--control-height, 2.5rem);

      font-family: var(--boxel-body-font-family);
      font-size: var(--boxel-body-font-size);
      font-weight: var(--boxel-body-font-weight);
      line-height: var(--boxel-body-line-height);
      letter-spacing: var(--boxel-body-letter-spacing);
    }

    /* Element reset + typography roles, contained to card content: bare
       :global(h1) etc. would restyle the entire document once a single card
       renders. Still :global (with an ancestor guard) for the cached-HTML
       safety described above. */
    @layer reset {
      :global(.boxel-card-container :is(h1, h2, h3, h4, h5, h6, p)) {
        margin-inline-start: 0;
        margin-inline-end: 0;
        margin-block-start: 0;
        margin-block-end: 0;
      }

      :global(.boxel-card-container h1) {
        font-family: var(--boxel-heading-font-family);
        font-size: var(--boxel-heading-font-size);
        font-weight: var(--boxel-heading-font-weight);
        line-height: var(--boxel-heading-line-height);
        letter-spacing: var(--boxel-heading-letter-spacing);
      }
      :global(.boxel-card-container h2) {
        font-family: var(--boxel-section-heading-font-family);
        font-size: var(--boxel-section-heading-font-size);
        font-weight: var(--boxel-section-heading-font-weight);
        line-height: var(--boxel-section-heading-line-height);
        letter-spacing: var(--boxel-section-heading-letter-spacing);
      }
      :global(.boxel-card-container h3) {
        font-family: var(--boxel-subheading-font-family);
        font-size: var(--boxel-subheading-font-size);
        font-weight: var(--boxel-subheading-font-weight);
        line-height: var(--boxel-subheading-line-height);
        letter-spacing: var(--boxel-subheading-letter-spacing);
      }
      :global(.boxel-card-container :is(h4, h5, h6)) {
        font-size: inherit;
      }
      :global(.boxel-card-container small) {
        font-size: var(--boxel-caption-font-size);
        line-height: var(--boxel-caption-line-height);
        letter-spacing: var(--boxel-caption-letter-spacing);
      }
    }
  </style>
</template>;

export default CardContainer;
