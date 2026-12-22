import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { concat } from '@ember/helper';

import DotsVertical from '@cardstack/boxel-icons/dots-vertical';
import LoadingIcon from '@cardstack/boxel-icons/loader';
import Plus from '@cardstack/boxel-icons/plus';
import Trash from '@cardstack/boxel-icons/trash-2';
import XIcon from '@cardstack/boxel-icons/x';

import { cn } from '@cardstack/boxel-ui/helpers';
import { IconPencil, ThreeDotsHorizontal } from '@cardstack/boxel-ui/icons';
import type { Icon } from '@cardstack/boxel-ui/icons';

export type ContextButtonVariant =
  | 'highlight'
  | 'ghost'
  | 'destructive'
  | 'highlight-icon'
  | 'destructive-icon'
  | 'primary-dark'; // 'highlight' is default

export type ContextButtonIcon =
  | 'context-menu'
  | 'context-menu-vertical'
  | 'add'
  | 'edit'
  | 'delete'
  | 'close'
  | Icon; // 'context-menu' is default

export type ContextButtonSize =
  | 'auto'
  | 'extra-small'
  | 'small'
  | 'base'
  | 'tall'
  | 'touch'; // 'base' is default

const variants: ContextButtonVariant[] = [
  'highlight',
  'highlight-icon',
  'ghost',
  'destructive',
  'destructive-icon',
  'primary-dark',
];

interface Signature {
  Args: {
    disabled?: boolean;
    height?: string; // icon height
    icon?: ContextButtonIcon;
    isActive?: boolean;
    isToggle?: boolean;
    label: string; // aria-label (required)
    loading?: boolean;
    size?: ContextButtonSize;
    variant?: ContextButtonVariant;
    width?: string; // icon width
  };
  Element: HTMLButtonElement;
}

const getIcon = (icon: ContextButtonIcon = 'context-menu') => {
  if (icon === 'context-menu') {
    return ThreeDotsHorizontal;
  }
  if (icon === 'context-menu-vertical') {
    return DotsVertical;
  }
  if (icon === 'close') {
    return XIcon;
  }
  if (icon === 'add') {
    return Plus;
  }
  if (icon === 'edit') {
    return IconPencil;
  }
  if (icon === 'delete') {
    return Trash;
  }
  return icon;
};

const getVariant = (variant: ContextButtonVariant = 'highlight') =>
  variants.includes(variant) ? variant : 'highlight';

const getIconSize = (size: ContextButtonSize) =>
  size === 'extra-small' ? '16px' : '20px';

// One <button> that carries the classes and attributes of boxel-ui's Button,
// IconButton, and ContextButton, so selectors written for them match it.
const ContextButton: TemplateOnlyComponent<Signature> = <template>
  {{#let
    (getVariant @variant) (getIcon @icon) (if @size @size 'base')
    as |variant IconComponent size|
  }}
    <button
      class={{cn
        'boxel-button size-auto kind-default boxel-icon-button'
        (concat 'boxel-icon-button--' size)
        'boxel-context-button'
        (concat 'boxel-context-button--' variant)
        loading=@loading
        boxel-context-button--active=@isActive
      }}
      aria-disabled={{if @disabled 'true'}}
      disabled={{@disabled}}
      aria-label={{@label}}
      aria-pressed={{if @isToggle (if @isActive 'true' 'false')}}
      data-active={{if @isActive 'true' 'false'}}
      data-test-boxel-button
      ...attributes
    >
      {{#if @loading}}
        <LoadingIcon
          class='loading-icon'
          width={{if @width @width (getIconSize size)}}
          height={{if @height @height (getIconSize size)}}
        />
      {{else if IconComponent}}
        <IconComponent
          width={{if @width @width (getIconSize size)}}
          height={{if @height @height (getIconSize size)}}
          class='svg-icon'
        />
      {{/if}}
    </button>
  {{/let}}
  {{! Each rule sits in the layer its role belongs to: base button (L1), icon
      button (L2), context button (L3), so layered styles from other
      components rank against it as they do against boxel-ui's buttons. }}
  <style scoped>
    @layer boxelComponentL1 {
      .boxel-button {
        display: inline-flex;
        justify-content: center;
        align-items: center;
        font: var(--boxel-button-font, 700 var(--boxel-font-sm));
        font-family: inherit;
        min-height: var(--boxel-button-min-height);
        min-width: var(--boxel-button-min-width);
        letter-spacing: var(--boxel-button-letter-spacing, var(--boxel-lsp));
        box-shadow: var(--boxel-button-box-shadow);
      }
      .boxel-button:focus-visible {
        outline-color: var(--ring);
        outline-offset: 2px;
      }
      .boxel-button:disabled:not(.loading) {
        box-shadow: none;
        opacity: var(--boxel-button-disabled-opacity, 0.5);
        cursor: default;
      }
      .loading {
        pointer-events: none;
      }
    }

    @layer boxelComponentL2 {
      .boxel-icon-button {
        --icon-color: var(--boxel-icon-button-color, currentColor);
        width: var(--boxel-icon-button-width, var(--boxel-icon-lg));
        height: var(--boxel-icon-button-height, var(--boxel-icon-lg));
        flex-shrink: 0;
        padding: var(--boxel-icon-button-padding, 0);
        background: var(--boxel-icon-button-background, none);
        border: none;
        border-radius: var(--boxel-border-radius);
        z-index: 0;
        overflow: hidden;
      }
      .boxel-icon-button--extra-small {
        width: var(--boxel-button-mini);
        height: var(--boxel-button-mini);
        border-radius: var(--boxel-border-radius-xs);
      }
      .boxel-icon-button--small {
        width: var(--boxel-button-xs);
        height: var(--boxel-button-xs);
        border-radius: var(--boxel-border-radius-xs);
      }
      .boxel-icon-button--base {
        width: var(--boxel-button-sm);
        height: var(--boxel-button-sm);
        border-radius: var(--boxel-border-radius-sm);
      }
      .boxel-icon-button--tall {
        padding: var(--boxel-sp-xxs);
        width: var(--boxel-button-tall);
        height: var(--boxel-button-tall);
      }
      .boxel-icon-button--touch {
        padding: var(--boxel-sp-xs);
        width: var(--boxel-button-touch);
        height: var(--boxel-button-touch);
      }

      @media (prefers-reduced-motion: no-preference) {
        .loading-icon {
          animation: var(--boxel-infinite-spin-animation);
        }
      }
    }

    @layer boxelComponentL3 {
      .boxel-context-button {
        color: inherit;
        background-color: transparent;
        transition: none;
      }
      .boxel-context-button--highlight-icon {
        color: var(--primary);
      }
      .boxel-context-button--highlight:hover,
      .boxel-context-button--highlight.boxel-context-button--active,
      .boxel-context-button--highlight-icon:hover {
        color: var(--primary-foreground);
        background-color: var(--primary);
      }
      .boxel-context-button--highlight-icon.boxel-context-button--active {
        color: var(--primary-foreground);
        background-color: var(--primary);
      }
      .boxel-context-button--highlight[aria-expanded='true'],
      .boxel-context-button--highlight-icon[aria-expanded='true'] {
        color: var(--primary-foreground);
        background-color: color-mix(
          in oklab,
          var(--primary),
          var(--primary-foreground) 15%
        );
      }

      .boxel-context-button--ghost:hover {
        background-color: color-mix(in oklab, currentColor 10%, transparent);
      }
      .boxel-context-button--ghost.boxel-context-button--active {
        background-color: color-mix(in oklab, currentColor 10%, transparent);
      }
      .boxel-context-button--ghost[aria-expanded='true'] {
        background-color: color-mix(in oklab, currentColor 25%, transparent);
      }

      .boxel-context-button--destructive-icon {
        color: var(--destructive-ink);
      }
      .boxel-context-button--destructive:hover,
      .boxel-context-button--destructive.boxel-context-button--active,
      .boxel-context-button--destructive-icon:hover {
        color: var(--destructive-foreground);
        background-color: var(--destructive);
      }
      .boxel-context-button--destructive-icon.boxel-context-button--active {
        color: var(--destructive-foreground);
        background-color: var(--destructive);
      }

      .boxel-context-button--primary-dark {
        color: var(--primary);
        background-color: var(--primary-foreground);
        border: 1px solid var(--boxel-light-hover-35);
      }

      .boxel-context-button:disabled,
      .boxel-context-button[disabled] {
        color: var(--boxel-400);
        pointer-events: none;
        cursor: initial;
      }
    }
  </style>
</template>;

export default ContextButton;
