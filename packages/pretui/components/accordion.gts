// Pretui — Accordion: disclosure panels with animated expand and collapse.
import Component from '@glimmer/component';
import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { hash } from '@ember/helper';
import { on } from '@ember/modifier';
import type { ComponentLike } from '@glint/template';
import ChevronRightIcon from '@cardstack/boxel-icons/chevron-right';

// Open state belongs to the caller: each item takes `@isOpen` and `@onClick`,
// so one-open or many-open is the caller's rule.

export type AccordionHeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export interface AccordionItemSignature {
  Args: {
    /** The trigger's DOM id; the panel's is `section-<id>`. Unique on the page. */
    id: string;
    isOpen: boolean;
    onClick?: (event: Event) => void;
    disabled?: boolean;
    /** Defaults to the accordion's `@headingLevel`. */
    headingLevel?: AccordionHeadingLevel;
  };
  Blocks: {
    title: [];
    content: [];
  };
  Element: HTMLDivElement;
}

export interface AccordionSignature {
  Args: {
    /** draw the rounded container border around the group */
    displayContainer?: boolean;
    /** The level of every item's heading. Default 3. */
    headingLevel?: AccordionHeadingLevel;
  };
  Blocks: {
    default: [{ Item: ComponentLike<AccordionItemSignature> }];
  };
  Element: HTMLDivElement;
}

class AccordionItem extends Component<AccordionItemSignature> {
  handleClick = (event: Event) => this.args.onClick?.(event);

  <template>
    <div
      class='pretui-accordion-item'
      data-state={{if @isOpen 'open' 'closed'}}
      data-test-pretui-accordion-item
      ...attributes
    >
      {{! an <h3> whose level alone changes, so no @headingLevel leaves the
          native one }}
      <h3 class='pretui-accordion-heading' aria-level={{@headingLevel}}>
        <button
          type='button'
          class='pretui-accordion-trigger'
          id={{@id}}
          aria-controls='section-{{@id}}'
          aria-expanded={{if @isOpen 'true' 'false'}}
          disabled={{@disabled}}
          {{on 'click' this.handleClick}}
        >
          <ChevronRightIcon
            class='pretui-accordion-icon'
            width='14'
            height='14'
            aria-hidden='true'
          />
          {{yield to='title'}}
        </button>
      </h3>
      <div
        class='pretui-accordion-panel'
        id='section-{{@id}}'
        role='region'
        aria-labelledby={{@id}}
        data-state={{if @isOpen 'open' 'closed'}}
        inert={{unless @isOpen true}}
      >
        <div class='pretui-accordion-panel-inner'>
          <div class='pretui-accordion-content'>
            {{yield to='content'}}
          </div>
        </div>
      </div>
    </div>
    <style scoped>
      @layer PretComponent {
        .pretui-accordion-item {
          padding-block: var(--_item-padding-block);
          padding-inline: var(--_item-padding-inline);
        }
        .pretui-accordion-item:not(:first-child) {
          border-block-start: 1px solid var(--border);
        }
        .pretui-accordion-heading {
          margin: 0;
          font-family: inherit;
          font-size: var(--pretui-accordion-title-font-size, inherit);
          font-weight: var(--pretui-accordion-title-font-weight, 600);
          line-height: inherit;
          letter-spacing: inherit;
        }
        .pretui-accordion-trigger {
          display: flex;
          align-items: center;
          gap: var(--boxel-sp-2xs);
          inline-size: 100%;
          padding-block: var(
            --pretui-accordion-trigger-padding-block,
            var(--boxel-sp-xs)
          );
          padding-inline: var(--pretui-accordion-trigger-padding-inline, 0);
          border: 0;
          border-radius: var(--boxel-border-radius-xs);
          background: none;
          color: inherit;
          font: inherit;
          letter-spacing: inherit;
          overflow-wrap: anywhere;
          text-align: start;
          cursor: pointer;
        }
        /* inside the trigger's own padding, clear of the open panel below */
        .pretui-accordion-trigger:focus-visible {
          outline: 2px solid var(--ring);
          outline-offset: -2px;
        }
        .pretui-accordion-trigger:disabled {
          opacity: 0.5;
          cursor: default;
        }
        .pretui-accordion-icon {
          flex: none;
          color: var(--muted-foreground);
        }
        @media (hover: hover) {
          .pretui-accordion-trigger:hover:not(:disabled)
            .pretui-accordion-icon {
            color: inherit;
          }
        }
        .pretui-accordion-icon:dir(rtl) {
          transform: rotate(180deg);
        }
        .pretui-accordion-trigger[aria-expanded='true']
          .pretui-accordion-icon {
          transform: rotate(90deg);
        }

        .pretui-accordion-panel {
          display: grid;
          grid-template-columns: minmax(0, 1fr);
          grid-template-rows: 0fr;
        }
        .pretui-accordion-panel[data-state='open'] {
          grid-template-rows: 1fr;
        }
        .pretui-accordion-panel-inner {
          min-block-size: 0;
          overflow: hidden;
        }
        /* padding on the clipping element would keep a closed panel open */
        .pretui-accordion-content {
          padding-block: var(--boxel-sp-2xs);
        }
        /* The clip is for the height animation. It lifts once the panel is
           open, so a focus ring at the content's edge shows in full.
           Browsers that can't delay the lift keep the clip. */
        @supports (transition-behavior: allow-discrete) {
          .pretui-accordion-panel[data-state='open']
            > .pretui-accordion-panel-inner {
            overflow: visible;
          }
        }

        @media (prefers-reduced-motion: no-preference) {
          .pretui-accordion-item {
            --_duration: var(--pretui-dur-snap, 180ms);
            --_ease: var(--pretui-ease-snap, ease);
          }
          .pretui-accordion-icon {
            transition: transform var(--_duration) var(--_ease);
          }
          .pretui-accordion-panel {
            transition: grid-template-rows var(--_duration) var(--_ease);
          }
          .pretui-accordion-panel-inner {
            opacity: 0;
            transition: opacity var(--_duration) var(--_ease);
          }
          .pretui-accordion-panel[data-state='open']
            > .pretui-accordion-panel-inner {
            opacity: 1;
          }
          @supports (transition-behavior: allow-discrete) {
            .pretui-accordion-panel[data-state='open']
              > .pretui-accordion-panel-inner {
              transition:
                opacity var(--_duration) var(--_ease),
                overflow 0s linear var(--_duration) allow-discrete;
            }
          }
        }
      }
    </style>
  </template>
}

export const Accordion: TemplateOnlyComponent<AccordionSignature> = <template>
  <div
    class='pretui-accordion'
    data-container={{if @displayContainer 'true' 'false'}}
    data-test-pretui-accordion
    ...attributes
  >
    {{yield (hash Item=(component AccordionItem headingLevel=@headingLevel))}}
  </div>
  <style scoped>
    @layer PretComponent {
      .pretui-accordion {
        --_item-padding-block: 0.125rem;
        --_item-padding-inline: 0;
        display: flex;
        flex-direction: column;
        font-size: var(--boxel-body-font-size);
        line-height: var(--boxel-body-line-height);
        letter-spacing: var(--boxel-body-letter-spacing);
      }
      .pretui-accordion[data-container='true'] {
        --_item-padding-block: var(--boxel-sp-3xs);
        --_item-padding-inline: var(--boxel-sp-2xs);
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius);
      }
    }
  </style>
</template>;
