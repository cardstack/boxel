// Pretui — RadioCard: a one-of-N choice where each option is a card.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { fn } from '@ember/helper';
import { guidFor } from '@ember/object/internals';
import { emit, firstDefined } from '../pretui-primitives';
import { ChoiceGrid, OptionCard } from '../internal/choice-cards';
import type {
  ChoiceCardOption,
  ChoiceCardOrientation,
  ChoiceCardsSharedArgs,
  ChoiceCardVariant,
} from '../internal/choice-cards';

export interface RadioCardSignature {
  Args: ChoiceCardsSharedArgs & {
    value?: string;
    defaultValue?: string;
    onValueChange?: (value: string) => void;
    /** alias */
    onChange?: (value: string) => void;
    /** `cards` (default) or `list`: rows in one bordered group, `meta` on the trailing edge */
    variant?: ChoiceCardVariant;
  };
  Blocks: {
    /** replaces the generated title and description of every card */
    default: [option: ChoiceCardOption, selected: boolean];
    /** an icon or thumbnail on the card's start edge */
    media: [option: ChoiceCardOption];
  };
  Element: HTMLDivElement;
}

// A disabled option's radio is natively disabled, so the browser skips it
// with the arrows and ignores a click on it. The one exception is a disabled
// option that is the selection, which only the owner can make: its radio is
// checked and aria-disabled instead, so a screen reader hears what is
// selected and Tab still lands on it. Safari keeps Tab out of a group whose
// checked radio is natively disabled. `pick` ignores a disabled option, so
// clicking it or pressing Space on it changes nothing.
export class RadioCard extends Component<RadioCardSignature> {
  @tracked internal = this.args.defaultValue;
  generatedName = `${guidFor(this)}-rc`;
  get name() {
    return this.args.name ?? this.generatedName;
  }
  get options(): ChoiceCardOption[] {
    return firstDefined(this.args.options, this.args.items) ?? [];
  }
  get value() {
    return this.args.value ?? this.internal;
  }
  get groupDisabled() {
    return firstDefined(this.args.disabled, this.args.isDisabled) ?? false;
  }
  get orientation(): ChoiceCardOrientation {
    return this.args.orientation ?? 'vertical';
  }
  pick = (option: ChoiceCardOption, ev: Event) => {
    if (option.disabled) {
      return;
    }
    if (this.args.value === undefined) {
      this.internal = option.value;
    }
    emit([this.args.onValueChange, this.args.onChange], option.value);
    if (this.args.value !== undefined) {
      // controlled: the platform already moved the radios; put them back until
      // the owner moves @value, so the checked input matches the painted card
      let group = (ev.target as HTMLElement).closest('.pretui-choicecards');
      group
        ?.querySelectorAll<HTMLInputElement>('input[type="radio"]')
        .forEach((input) => (input.checked = input.value === this.value));
    }
  };
  isOn = (option: ChoiceCardOption) => this.value === option.value;
  isDisabled = (option: ChoiceCardOption) =>
    Boolean(this.groupDisabled || (option.disabled && !this.isOn(option)));
  // @disabled already disables every radio natively
  isAriaDisabled = (option: ChoiceCardOption) =>
    Boolean(option.disabled) && this.isOn(option) && !this.groupDisabled;
  <template>
    <ChoiceGrid
      role='radiogroup'
      aria-label={{@label}}
      data-orientation={{this.orientation}}
      data-columns={{@columns}}
      data-variant={{@variant}}
      data-test-pretui-radio-card
      ...attributes
    >
      {{#each this.options as |option|}}
        <OptionCard
          @kind='radio'
          @name={{this.name}}
          @option={{option}}
          @selected={{this.isOn option}}
          @disabled={{this.isDisabled option}}
          @ariaDisabled={{this.isAriaDisabled option}}
          @onChange={{fn this.pick option}}
          @custom={{has-block}}
          @hasMedia={{has-block 'media'}}
          @variant={{@variant}}
        >
          <:default as |o selected|>{{yield o selected}}</:default>
          <:media as |o|>{{yield o to='media'}}</:media>
        </OptionCard>
      {{/each}}
    </ChoiceGrid>
  </template>
}
