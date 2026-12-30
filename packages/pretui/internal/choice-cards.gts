// Pretui — RadioCard and CheckboxCard: a choice where each option is a card.
// The card is the label and the hit target; a real radio or checkbox sits
// inside it, so the keyboard model and the group semantics are the
// platform's, and `@name` makes the group a form field. Selection reads as the tone hairline around the card,
// not a heavier border, and the small mark in the corner echoes Checkbox and
// RadioGroup so the three read as one family.
//
// Pretui — the card cloth and grid shared by RadioCard and CheckboxCard.
import { on } from '@ember/modifier';
import type { TemplateOnlyComponent } from '@ember/component/template-only';

export interface ChoiceCardOption {
  value: string;
  title: string;
  description?: string;
  /** a short trailing figure — a price, a quota, a count */
  meta?: string;
  disabled?: boolean;
}

export type ChoiceCardOrientation = 'vertical' | 'horizontal';

/** `cards` (default) draws each option as its own card; `list` draws them as rows in one bordered group */
export type ChoiceCardVariant = 'cards' | 'list';

interface OptionCardSignature {
  Args: {
    kind: 'radio' | 'checkbox';
    option: ChoiceCardOption;
    /** the form field name; radios also group by it */
    name?: string;
    selected: boolean;
    disabled: boolean;
    /** marks the input aria-disabled, not natively disabled: for a disabled
     * option that is a radio group's selection, so Tab still reaches it */
    ariaDisabled?: boolean;
    onChange: (ev: Event) => void;
    /** the owner has a default block that replaces the generated body */
    custom: boolean;
    /** the owner has a media block */
    hasMedia: boolean;
    variant?: ChoiceCardVariant;
  };
  Blocks: {
    default: [option: ChoiceCardOption, selected: boolean];
    media: [option: ChoiceCardOption];
  };
  Element: HTMLLabelElement;
}

// The card cloth, written once for both kinds.
export const OptionCard: TemplateOnlyComponent<OptionCardSignature> = <template>
  <label
    class='pretui-optioncard'
    data-kind={{@kind}}
    data-variant={{@variant}}
    data-selected={{if @selected 'true' 'false'}}
    data-disabled={{if @disabled 'true' 'false'}}
    data-test-pretui-choice-card={{@option.value}}
    ...attributes
  >
    <input
      type={{@kind}}
      class='pretui-optioncard-input'
      name={{@name}}
      value={{@option.value}}
      checked={{@selected}}
      disabled={{@disabled}}
      aria-disabled={{if @ariaDisabled 'true'}}
      {{on 'change' @onChange}}
    />
    {{#if @hasMedia}}
      <span class='pretui-optioncard-media'>{{yield @option to='media'}}</span>
    {{/if}}
    <span class='pretui-optioncard-body'>
      {{#if @custom}}
        {{yield @option @selected}}
      {{else}}
        <span class='pretui-optioncard-title'>{{@option.title}}</span>
        {{#if @option.description}}
          <span class='pretui-optioncard-desc'>{{@option.description}}</span>
        {{/if}}
      {{/if}}
    </span>
    {{#if @option.meta}}
      <span class='pretui-optioncard-meta'>{{@option.meta}}</span>
    {{/if}}
    <span class='pretui-optioncard-mark' aria-hidden='true'></span>
  </label>
  <style scoped>
    @layer PretComponent {
      .pretui-optioncard {
        --oc-pad: var(--space-4, 0.6875rem);
        --oc-gap: var(--space-3, 0.5rem);
        --oc-text: var(--text-ui-md, 0.78rem);
        --oc-small: var(--text-ui-sm, 0.72rem);
        --oc-strong: var(--weight-strong, 600);
        --oc-radius: var(--radius-surface, 0.625rem);
        --oc-snap: var(--pretui-dur-snap, 180ms) var(--pretui-ease-snap, ease);
        --oc-shadow: var(--pretui-shadow-control, 0 1px 2px rgb(0 0 0 / 0.04));
        --oc-highlight: var(--pretui-edge-highlight, inset 0 1px 0 rgb(255 255 255 / 0.14));
        --oc-tone: var(--pretui-choice-card-tone, var(--primary));
        --oc-mark: 0.9375rem;
        position: relative;
        display: flex;
        align-items: flex-start;
        gap: var(--oc-gap);
        min-inline-size: 0;
        padding: var(--oc-pad);
        padding-inline-end: calc(var(--oc-pad) * 2 + var(--oc-mark));
        background-color: var(--card);
        color: var(--card-foreground);
        border-radius: var(--oc-radius);
        box-shadow:
          0 0 0 1px var(--border),
          var(--oc-shadow);
        font-size: var(--oc-text);
        cursor: pointer;
        transition:
          box-shadow var(--oc-snap),
          background-color var(--oc-snap);
      }
      /* --hover is translucent, so it's laid over the card, not in place of it */
      .pretui-optioncard:hover {
        background-image: linear-gradient(var(--hover), var(--hover));
      }
      .pretui-optioncard[data-selected='true'] {
        box-shadow:
          0 0 0 1px var(--oc-tone),
          0 0 0 4px color-mix(in oklch, var(--oc-tone) 12%, transparent),
          var(--oc-shadow);
        /* Forced colors drop the box shadows; this outline, unseen
           otherwise, is repainted there, so the chosen card still stands
           out. The focus outline below is more specific and wins. */
        outline: 2px solid transparent;
        outline-offset: -2px;
      }
      .pretui-optioncard:has(.pretui-optioncard-input:focus-visible) {
        outline: 2px solid var(--ring);
        outline-offset: 2px;
      }
      .pretui-optioncard:has(.pretui-optioncard-input:is(:disabled, [aria-disabled='true'])) {
        cursor: default;
      }
      .pretui-optioncard[data-disabled='true'] {
        opacity: var(--boxel-disabled-opacity);
      }
      /* the contents dim rather than the card, so the focus ring of an
         aria-disabled selection keeps focus-indicator contrast */
      .pretui-optioncard-input[aria-disabled='true'] ~ * {
        opacity: var(--boxel-disabled-opacity);
      }
      /* the real control: in the tree and in the tab order, painted by the mark */
      .pretui-optioncard-input {
        position: absolute;
        inline-size: 1px;
        block-size: 1px;
        margin: 0;
        opacity: 0;
        pointer-events: none;
      }
      .pretui-optioncard-media {
        flex: none;
        display: inline-flex;
      }
      .pretui-optioncard-body {
        flex: 1;
        display: flex;
        flex-direction: column;
        gap: 0.125rem;
        min-inline-size: 0;
      }
      .pretui-optioncard-title {
        font-weight: var(--oc-strong);
      }
      .pretui-optioncard-desc {
        font-size: var(--oc-small);
        color: var(--muted-foreground);
      }
      .pretui-optioncard-meta {
        flex: none;
        font-size: var(--oc-small);
        font-variant-numeric: tabular-nums;
        color: var(--muted-foreground);
        white-space: nowrap;
      }
      .pretui-optioncard-mark {
        position: absolute;
        /* centered on the title's first line */
        inset-block-start: calc(var(--oc-pad) + (1lh - var(--oc-mark)) / 2);
        inset-inline-end: var(--oc-pad);
        inline-size: var(--oc-mark);
        block-size: var(--oc-mark);
        display: grid;
        place-content: center;
        border-radius: 50%;
        background-color: var(--pretui-control-rest, var(--field));
        box-shadow: 0 0 0 1px var(--pretui-control-border, var(--input));
        transition:
          background-color var(--oc-snap),
          box-shadow var(--oc-snap);
      }
      /* list: rows inside the group's one border, split by hairlines;
         the selected row is tinted instead of ringed */
      .pretui-optioncard[data-variant='list'] {
        padding-block: var(--oc-gap);
        border-radius: 0;
        box-shadow: none;
        align-items: center;
      }
      .pretui-optioncard[data-variant='list'] + .pretui-optioncard[data-variant='list'] {
        border-block-start: 1px solid var(--border);
      }
      .pretui-optioncard[data-variant='list']:first-child {
        border-start-start-radius: var(--oc-radius);
        border-start-end-radius: var(--oc-radius);
      }
      .pretui-optioncard[data-variant='list']:last-child {
        border-end-start-radius: var(--oc-radius);
        border-end-end-radius: var(--oc-radius);
      }
      .pretui-optioncard[data-variant='list'][data-selected='true'] {
        background-color: color-mix(in oklch, var(--oc-tone) 8%, var(--card));
      }
      .pretui-optioncard[data-variant='list']:has(.pretui-optioncard-input:focus-visible) {
        outline-offset: -2px;
      }
      .pretui-optioncard[data-variant='list'] .pretui-optioncard-mark {
        inset-block-start: calc(50% - var(--oc-mark) / 2);
      }
      .pretui-optioncard[data-kind='checkbox'] .pretui-optioncard-mark {
        border-radius: 0.1875rem;
      }
      .pretui-optioncard[data-selected='true'] .pretui-optioncard-mark {
        background-color: var(--oc-tone);
        box-shadow:
          0 0 0 1px var(--oc-tone),
          var(--oc-highlight);
      }
      /* the same dot RadioGroup paints */
      .pretui-optioncard[data-kind='radio'][data-selected='true'] .pretui-optioncard-mark {
        background-image: radial-gradient(
          circle,
          var(--card) 0.1875rem,
          rgb(0 0 0 / 0.12) calc(0.1875rem + 0.5px) calc(0.1875rem + 1px),
          transparent calc(0.1875rem + 1.5px)
        );
      }
      .pretui-optioncard[data-kind='checkbox'][data-selected='true'] .pretui-optioncard-mark::before {
        content: '';
        display: block;
        inline-size: 0.5625rem;
        block-size: 0.5625rem;
        background-color: var(--primary-foreground);
        clip-path: polygon(15% 46%, 38% 68%, 83% 0%, 99% 11%, 41% 100%, 1% 60%);
      }
      /* forced colors drop the shadow edge and the painted tick, so the
         checkbox mark draws both in system colors there */
      @media (forced-colors: active) {
        .pretui-optioncard[data-kind='checkbox'] .pretui-optioncard-mark {
          border: 1px solid CanvasText;
        }
        .pretui-optioncard[data-kind='checkbox'][data-selected='true'] .pretui-optioncard-mark::before {
          forced-color-adjust: none;
          background-color: CanvasText;
        }
      }
    }
  </style>
</template>;

interface ChoiceGridSignature {
  Blocks: { default: [] };
  Element: HTMLDivElement;
}

// The group's grid, written once for both kinds; role, name and data
// attributes arrive through `...attributes` from the owner.
export const ChoiceGrid: TemplateOnlyComponent<ChoiceGridSignature> = <template>
  <div class='pretui-choicecards' ...attributes>{{yield}}</div>
  <style scoped>
    @layer PretComponent {
      .pretui-choicecards {
        --cc-gap: var(--space-3, 0.5rem);
        --cc-min: 11rem;
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--cc-gap);
      }
      .pretui-choicecards[data-orientation='horizontal'] {
        grid-template-columns: repeat(auto-fit, minmax(var(--cc-min), 1fr));
      }
      .pretui-choicecards[data-orientation='horizontal'][data-columns='2'] {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
      .pretui-choicecards[data-orientation='horizontal'][data-columns='3'] {
        grid-template-columns: repeat(3, minmax(0, 1fr));
      }
      .pretui-choicecards[data-orientation='horizontal'][data-columns='4'] {
        grid-template-columns: repeat(4, minmax(0, 1fr));
      }
      /* list stacks its rows in one bordered group, whatever the orientation */
      /* [data-orientation] lifts it over the horizontal column rules */
      .pretui-choicecards[data-variant='list'][data-orientation] {
        grid-template-columns: minmax(0, 1fr);
        gap: 0;
        border-radius: var(--radius-surface, 0.625rem);
        box-shadow:
          0 0 0 1px var(--border),
          var(--pretui-shadow-control, 0 1px 2px rgb(0 0 0 / 0.04));
        /* forced colors drop the shadow ring; this outline is repainted there */
        outline: 1px solid transparent;
      }
    }
  </style>
</template>;

export interface ChoiceCardsSharedArgs {
  options?: ChoiceCardOption[];
  /** alias — the canonical flat-collection noun */
  items?: ChoiceCardOption[];
  disabled?: boolean;
  /** alias — React Aria / Base UI spelling of @disabled */
  isDisabled?: boolean;
  /** the group's accessible name when no label element points at it */
  label?: string;
  /** the form field name every input in the group submits under */
  name?: string;
  /** `vertical` (default) stacks the cards; `horizontal` lays them side by side */
  orientation?: ChoiceCardOrientation;
  /** a fixed column count for `horizontal` (2, 3 or 4); default: as many as fit */
  columns?: 2 | 3 | 4;
}
