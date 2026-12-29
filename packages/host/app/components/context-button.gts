import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { concat } from '@ember/helper';

import DotsVertical from '@cardstack/boxel-icons/dots-vertical';
import LoadingIcon from '@cardstack/boxel-icons/loader';
import Plus from '@cardstack/boxel-icons/plus';
import Trash from '@cardstack/boxel-icons/trash-2';
import XIcon from '@cardstack/boxel-icons/x';

import { IconButton } from '@cardstack/pretui/components/icon-button';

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

const pressedState = (isToggle?: boolean, isActive?: boolean) =>
  isToggle ? Boolean(isActive) : undefined;

// Pret UI's IconButton with host chrome's look, set through IconButton's
// public --pretui-button-* knobs on this component's own classes. Each
// variant defines its hover and open-menu (aria-expanded) fills here, so
// callers pick a @size and @variant and don't restyle the button.
const ContextButton: TemplateOnlyComponent<Signature> = <template>
  {{#let
    (getVariant @variant) (getIcon @icon) (if @size @size 'base')
    as |variant IconComponent size|
  }}
    <IconButton
      @label={{@label}}
      @appearance='outlined'
      @disabled={{@disabled}}
      @pressed={{pressedState @isToggle @isActive}}
      @pressedTint={{false}}
      class={{cn
        'boxel-context-button'
        (concat 'boxel-context-button--' variant)
        (concat 'boxel-context-button-size--' size)
        loading=@loading
        boxel-context-button--active=@isActive
      }}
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
    </IconButton>
  {{/let}}
  <style scoped>
    /* layered, so a caller's unlayered placement styles win */
    @layer boxelComponentL3 {
      .boxel-context-button {
        --icon-color: var(--boxel-icon-button-color, currentColor);
        --pretui-button-secondary-bg: transparent;
        --pretui-button-fg: currentColor;
        --pretui-button-edge: transparent;
        --pretui-button-edge-hover: transparent;
        --pretui-button-bg-hover: transparent;
        --pretui-button-fg-hover: currentColor;
        --_cb-open-bg: transparent;
        --_cb-open-fg: currentColor;
        /* @size sets the height, not a row height a container passes down */
        --pretui-row-h: initial;
        flex-shrink: 0;
        /* fixed, so an icon as tall as the button doesn't grow it past
           square by the border */
        height: var(--pretui-row-h, var(--pretui-button-h));
      }

      .boxel-context-button-size--auto {
        --pretui-button-h: var(--boxel-icon-lg);
        --pretui-button-radius: var(--boxel-border-radius);
      }
      .boxel-context-button-size--extra-small {
        --pretui-button-h: var(--boxel-button-mini);
        --pretui-button-radius: var(--boxel-border-radius-xs);
      }
      .boxel-context-button-size--small {
        --pretui-button-h: var(--boxel-button-xs);
        --pretui-button-radius: var(--boxel-border-radius-xs);
      }
      .boxel-context-button-size--base {
        --pretui-button-h: var(--boxel-button-sm);
        --pretui-button-radius: var(--boxel-border-radius-sm);
      }
      .boxel-context-button-size--tall {
        --pretui-button-h: var(--boxel-button-tall);
        --pretui-button-radius: var(--boxel-border-radius);
      }
      .boxel-context-button-size--touch {
        --pretui-button-h: var(--boxel-button-touch);
        --pretui-button-radius: var(--boxel-border-radius);
      }

      .boxel-context-button--highlight,
      .boxel-context-button--highlight-icon {
        --pretui-button-bg-hover: var(--primary);
        --pretui-button-fg-hover: var(--primary-foreground);
        --_cb-open-bg: color-mix(
          in oklab,
          var(--primary),
          var(--primary-foreground) 15%
        );
        --_cb-open-fg: var(--primary-foreground);
      }
      .boxel-context-button--highlight-icon {
        --pretui-button-fg: var(--primary);
      }

      .boxel-context-button--ghost {
        --pretui-button-bg-hover: color-mix(
          in oklab,
          currentColor 10%,
          transparent
        );
        --_cb-open-bg: color-mix(in oklab, currentColor 25%, transparent);
      }

      .boxel-context-button--destructive,
      .boxel-context-button--destructive-icon {
        --pretui-button-bg-hover: var(--destructive);
        --pretui-button-fg-hover: var(--destructive-foreground);
      }
      .boxel-context-button--destructive-icon {
        --pretui-button-fg: var(--destructive-ink);
        --_cb-open-fg: var(--destructive-ink);
      }

      /* an active button keeps its variant's hover fill */
      .boxel-context-button--active {
        --pretui-button-secondary-bg: var(--pretui-button-bg-hover);
        --pretui-button-fg: var(--pretui-button-fg-hover);
      }

      .boxel-context-button--primary-dark {
        --pretui-button-secondary-bg: var(--primary-foreground);
        --pretui-button-fg: var(--primary);
        --pretui-button-edge: var(--boxel-light-hover-35);
        --pretui-button-edge-hover: var(--pretui-button-edge);
        --_cb-open-bg: var(--primary-foreground);
        --_cb-open-fg: var(--primary);
        --pretui-button-bg-hover: var(--primary-foreground);
        --pretui-button-fg-hover: var(--primary);
      }

      /* a trigger whose menu is open keeps its open fill, hovered or not */
      .boxel-context-button[aria-expanded='true']:not(:disabled) {
        --pretui-button-secondary-bg: var(--_cb-open-bg);
        --pretui-button-fg: var(--_cb-open-fg);
        --pretui-button-bg-hover: var(--_cb-open-bg);
        --pretui-button-fg-hover: var(--_cb-open-fg);
      }

      /* keeps its own size, even when the border leaves it less room */
      .svg-icon,
      .loading-icon {
        flex: none;
        max-width: none;
      }

      .boxel-context-button.loading {
        pointer-events: none;
      }

      @media (prefers-reduced-motion: no-preference) {
        .loading-icon {
          animation: var(--boxel-infinite-spin-animation);
        }
      }
    }

    /* Unlayered, to win over the operator-mode container's global button
       focus color. A caller whose edge clips an outer ring sets
       --host-outline-offset: -2px to draw it inside the button. */
    .boxel-context-button:focus-visible {
      outline: 2px solid var(--ring);
      outline-offset: var(--host-outline-offset, 2px);
    }
  </style>
</template>;

export default ContextButton;
