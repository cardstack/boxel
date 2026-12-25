import { fn, get, hash } from '@ember/helper';
import { on } from '@ember/modifier';

import {
  CardDef,
  Component,
  StringField,
  contains,
  containsMany,
  field,
  linksTo,
  linksToMany,
  type Format,
} from '@cardstack/base/card-api';
import AddressField from '@cardstack/base/address';
import AmountWithCurrency from '@cardstack/base/amount-with-currency';
import Base64ImageField from '@cardstack/base/base64-image';
import BigIntegerField from '@cardstack/base/big-integer';
import BooleanField from '@cardstack/base/boolean';
import BrandFunctionalPalette from '@cardstack/base/brand-functional-palette';
import {
  CompoundColorField,
  CompoundImageField,
  CustomCssVariable,
} from '@cardstack/base/brand-guide';
import BrandLogo from '@cardstack/base/brand-logo';
import CodeRefField from '@cardstack/base/code-ref';
import ColorField from '@cardstack/base/color';
import { SearchCardsResult } from '@cardstack/base/commands/search-card-result';
import CoordinateField from '@cardstack/base/coordinate';
import CountryField from '@cardstack/base/country';
import CurrencyField from '@cardstack/base/currency';
import DateField from '@cardstack/base/date';
import DateRangeField from '@cardstack/base/date-range-field';
import DayField from '@cardstack/base/date/day';
import MonthField from '@cardstack/base/date/month';
import MonthDayField from '@cardstack/base/date/month-day';
import MonthYearField from '@cardstack/base/date/month-year';
import QuarterField from '@cardstack/base/date/quarter';
import WeekField from '@cardstack/base/date/week';
import YearField from '@cardstack/base/date/year';
import DateTimeField from '@cardstack/base/datetime';
import EmailField from '@cardstack/base/email';
import enumField from '@cardstack/base/enum';
import EthereumAddressField from '@cardstack/base/ethereum-address';
import { DefaultFormatsProvider } from '@cardstack/base/field-component';
import { SocialMediaLink } from '@cardstack/base/join-the-community';
import MarkdownField from '@cardstack/base/markdown';
import NumberField from '@cardstack/base/number';
import PercentageField from '@cardstack/base/percentage';
import PhoneNumberField, {
  ContactPhoneNumber,
} from '@cardstack/base/phone-number';
import {
  RealmSettingsField,
  RoutingRuleField,
} from '@cardstack/base/realm-config';
import { SkillReference } from '@cardstack/base/skill-reference';
import ThemeVarField, {
  ThemeTypographyField,
} from '@cardstack/base/structured-theme-variables';
import TextAreaField from '@cardstack/base/text-area';
import TimeField from '@cardstack/base/time';
import DurationField from '@cardstack/base/time/duration';
import RelativeTimeField from '@cardstack/base/time/relative-time';
import TimeRangeField from '@cardstack/base/time/time-range';
import { ToolField } from '@cardstack/base/tool-field';
import TypographyField from '@cardstack/base/typography';
import UrlField from '@cardstack/base/url';
import WebsiteField from '@cardstack/base/website';

import { FittedCard } from '@cardstack/boxel-ui/components';
import LayersIcon from '@cardstack/boxel-icons/layers';

import { Button } from '@cardstack/pretui/components/button';
import { eq, not, or } from '@cardstack/pretui/helpers';

import { ComponentSpecimens } from './component-specimens';
import { PretuiOnlySpecimens } from './pretui-only-specimens';
import { CompSection, FieldSpecimen } from './specimens';

const RoastField = enumField(StringField, {
  options: [
    { value: 'light', label: 'Light roast' },
    { value: 'medium', label: 'Medium roast' },
    { value: 'dark', label: 'Dark roast' },
  ],
});

interface FieldEntry {
  name: string;
  label: string;
  formats: Format[];
  wide?: boolean;
  editOnDemand?: boolean;
  // For a link whose card's own views can't draw an empty link.
  linked?: boolean;
}

interface FieldSection {
  id: string;
  title: string;
  note?: string;
  fields: FieldEntry[];
}

const ALL: Format[] = ['embedded', 'atom', 'edit'];
// These presentations have no editor of their own. The time slots one also sets
// the value from its embedded view.
const READ: Format[] = ['embedded', 'atom'];
// The field has no atom of its own, only the "Untitled" fallback.
const NO_ATOM: Format[] = ['embedded', 'edit'];

const FIELD_SECTIONS: FieldSection[] = [
  {
    id: 'text',
    title: 'Text',
    fields: [
      { name: 'lotName', label: 'String', formats: ALL },
      { name: 'tastingNotes', label: 'Text area', formats: ALL },
      { name: 'brewGuide', label: 'Markdown', formats: ALL, wide: true },
    ],
  },
  {
    id: 'number',
    title: 'Number',
    note: 'The presentations change only the embedded and atom views. All of them use the same editor. An invalid number is never stored. To see that error, select the value and paste 1e. Typing it stores the 1 first.',
    fields: [
      { name: 'bagsInStock', label: 'Number', formats: ALL },
      { name: 'beansCounted', label: 'Big integer', formats: ALL },
      { name: 'moisture', label: 'Percentage', formats: ALL },
      { name: 'weeklySales', label: 'Stat', formats: READ },
      { name: 'cuppingScore', label: 'Score', formats: READ },
      { name: 'roastProgress', label: 'Progress bar', formats: READ },
      { name: 'orderProgress', label: 'Progress circle', formats: READ },
      { name: 'unreadOrders', label: 'Notification badge', formats: READ },
      { name: 'altitude', label: 'Metric badge', formats: READ },
      { name: 'reorders', label: 'Counter badge', formats: READ },
      { name: 'drumTemperature', label: 'Gauge', formats: READ },
    ],
  },
  {
    id: 'contact',
    title: 'Contact and web',
    note: 'An invalid phone number is never stored, so type one and leave the field to see that error.',
    fields: [
      { name: 'email', label: 'Email', formats: ALL },
      { name: 'phone', label: 'Phone number', formats: ALL },
      { name: 'contactPhone', label: 'Contact phone', formats: ALL },
      { name: 'orderUrl', label: 'URL', formats: ALL },
      { name: 'website', label: 'Website', formats: ALL },
      { name: 'socialLink', label: 'Community link', formats: NO_ATOM },
    ],
  },
  {
    id: 'choice',
    title: 'Boolean and enum',
    fields: [
      { name: 'organic', label: 'Boolean', formats: ALL },
      { name: 'roast', label: 'Enum', formats: ALL },
    ],
  },
  {
    id: 'money',
    title: 'Money and address',
    fields: [
      { name: 'price', label: 'Amount with currency', formats: ALL },
      { name: 'currency', label: 'Currency', formats: ALL },
      { name: 'country', label: 'Country', formats: ALL },
      { name: 'address', label: 'Address', formats: ALL },
    ],
  },
  {
    id: 'date',
    title: 'Date and datetime',
    fields: [
      { name: 'harvestDate', label: 'Date', formats: ALL },
      { name: 'nextShipment', label: 'Date, countdown', formats: READ },
      { name: 'contractSigned', label: 'Date, timeline', formats: READ },
      { name: 'founded', label: 'Date, age', formats: READ },
      { name: 'roastedAt', label: 'Datetime', formats: ALL },
      { name: 'cuppingWindow', label: 'Date range', formats: ALL, wide: true },
      { name: 'transit', label: 'Date range, business days', formats: READ },
    ],
  },
  {
    id: 'date-parts',
    title: 'Date parts',
    fields: [
      { name: 'day', label: 'Day', formats: ALL },
      { name: 'month', label: 'Month', formats: ALL },
      { name: 'year', label: 'Year', formats: ALL },
      { name: 'monthDay', label: 'Month and day', formats: ALL },
      { name: 'monthYear', label: 'Month and year', formats: ALL },
      { name: 'week', label: 'Week', formats: ALL },
      { name: 'quarter', label: 'Quarter', formats: ALL },
    ],
  },
  {
    id: 'time',
    title: 'Time',
    fields: [
      { name: 'opensAt', label: 'Time', formats: ALL },
      { name: 'pickupSlot', label: 'Time, slots', formats: READ },
      { name: 'openHours', label: 'Time range', formats: ALL },
      { name: 'roastTime', label: 'Duration', formats: ALL, wide: true },
      { name: 'reminder', label: 'Relative time', formats: ALL },
    ],
  },
  {
    id: 'image',
    title: 'Image',
    note: 'Contain and cover need a height. The errors card shows the warning they give without one.',
    fields: [
      { name: 'photo', label: 'Image', formats: ALL },
      { name: 'photoCropped', label: 'Image, cropped', formats: ALL },
      { name: 'namedImage', label: 'Named image', formats: NO_ATOM },
    ],
  },
  {
    id: 'color',
    title: 'Color',
    note: 'Color is the only one of these fields with a fitted view of its own.',
    fields: [
      {
        name: 'brandColor',
        label: 'Color',
        formats: ['embedded', 'atom', 'edit', 'fitted'],
      },
      { name: 'colorSwatches', label: 'Color, swatches', formats: ['edit'] },
      { name: 'colorSlider', label: 'Color, slider', formats: ['edit'] },
      { name: 'colorAdvanced', label: 'Color, advanced', formats: ['edit'] },
      { name: 'colorWheel', label: 'Color, wheel', formats: ['edit'] },
      { name: 'namedColor', label: 'Named color', formats: NO_ATOM },
    ],
  },
  {
    id: 'theme',
    title: 'Theme and brand',
    fields: [
      { name: 'typography', label: 'Typography', formats: NO_ATOM, wide: true },
      {
        name: 'themeTypography',
        label: 'Theme typography',
        formats: NO_ATOM,
        wide: true,
        editOnDemand: true,
      },
      {
        name: 'themeVariables',
        label: 'Theme variables',
        formats: NO_ATOM,
        wide: true,
        editOnDemand: true,
      },
      {
        name: 'palette',
        label: 'Functional palette',
        formats: NO_ATOM,
        wide: true,
      },
      {
        name: 'logo',
        label: 'Brand logo',
        formats: NO_ATOM,
        wide: true,
        editOnDemand: true,
      },
      { name: 'cssVariable', label: 'CSS variable', formats: ['edit'] },
    ],
  },
  {
    id: 'code',
    title: 'Code and data',
    fields: [
      { name: 'codeRef', label: 'Code reference', formats: NO_ATOM },
      { name: 'coordinate', label: 'Coordinate', formats: ['edit'] },
      { name: 'wallet', label: 'Ethereum address', formats: ALL },
      {
        name: 'routingRule',
        label: 'Routing rule',
        formats: ['atom', 'edit'],
        wide: true,
      },
      {
        name: 'realmSettings',
        label: 'Realm settings',
        formats: ALL,
        wide: true,
      },
    ],
  },
  {
    id: 'command',
    title: 'Command and skill',
    fields: [
      { name: 'tool', label: 'Tool', formats: ALL, wide: true },
      {
        name: 'skillReference',
        label: 'Skill reference',
        formats: NO_ATOM,
        wide: true,
      },
      {
        name: 'searchResult',
        label: 'Search results',
        formats: ['isolated', 'embedded', 'fitted', 'atom'],
        wide: true,
        linked: true,
      },
    ],
  },
  {
    id: 'lists',
    title: 'Lists and links',
    fields: [
      { name: 'flavors', label: 'List of values', formats: ALL },
      {
        name: 'warehousePhones',
        label: 'List of fields',
        formats: ALL,
        wide: true,
      },
      { name: 'guide', label: 'Linked card', formats: ALL, wide: true },
      { name: 'references', label: 'Linked cards', formats: ALL, wide: true },
    ],
  },
];

const COMPONENTS_SECTION = { id: 'components', title: 'Components' };
const PRETUI_ONLY_SECTION = { id: 'pretui-only', title: 'More components' };
const SECTION_LINKS = [
  ...FIELD_SECTIONS.map(({ id, title }) => ({ id, title })),
  COMPONENTS_SECTION,
  PRETUI_ONLY_SECTION,
];

class Isolated extends Component<typeof PretuiMigrationComp> {
  private goToSection = (sectionId: string, event: Event) => {
    let section = (event.currentTarget as HTMLElement)
      .closest('[data-comp-root]')
      ?.querySelector<HTMLElement>(`[data-comp-section='${sectionId}']`);
    section?.scrollIntoView({ block: 'start' });
    section?.focus({ preventScroll: true });
  };

  <template>
    <article class='comp' data-comp-root>
      <header>
        <h1><@fields.cardTitle /></h1>
        {{#if @model.cardDescription}}
          <p><@fields.cardDescription /></p>
        {{/if}}
        <nav aria-label='Sections'>
          {{#each SECTION_LINKS as |link|}}
            <Button
              @tone='neutral'
              @appearance='outlined'
              @size='xs'
              {{on 'click' (fn this.goToSection link.id)}}
            >{{link.title}}</Button>
          {{/each}}
        </nav>
      </header>

      {{#each FIELD_SECTIONS as |section|}}
        <CompSection
          @sectionId={{section.id}}
          @title={{section.title}}
          @note={{section.note}}
        >
          {{#each section.fields as |entry|}}
            {{#let (get @fields entry.name) as |FieldView|}}
              <FieldSpecimen
                @label={{entry.label}}
                @fieldName={{entry.name}}
                @formats={{entry.formats}}
                @wide={{entry.wide}}
                @editOnDemand={{entry.editOnDemand}}
                as |format|
              >
                {{#if (or (not entry.linked) (get @model entry.name))}}
                  {{#if (eq format 'edit')}}
                    {{! A list draws its items in the default format, so the
                        default has to be edit for them to show their editors. }}
                    <DefaultFormatsProvider
                      @value={{hash cardDef='fitted' fieldDef='edit'}}
                    >
                      <FieldView @format={{format}} />
                    </DefaultFormatsProvider>
                  {{else}}
                    <FieldView @format={{format}} />
                  {{/if}}
                {{else}}
                  No card linked
                {{/if}}
              </FieldSpecimen>
            {{/let}}
          {{/each}}
        </CompSection>
      {{/each}}

      <CompSection
        @sectionId={{COMPONENTS_SECTION.id}}
        @title={{COMPONENTS_SECTION.title}}
        @note='Each boxel-ui component comes first, then its replacement. The main example of each control shares its value across both sides.'
      >
        <ComponentSpecimens />
      </CompSection>

      <CompSection
        @sectionId={{PRETUI_ONLY_SECTION.id}}
        @title={{PRETUI_ONLY_SECTION.title}}
        @note='These show the Pret UI version only.'
      >
        <PretuiOnlySpecimens />
      </CompSection>
    </article>
    <style scoped>
      .comp {
        container: comp / inline-size;
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        align-content: start;
        gap: var(--boxel-sp-2xl);
        height: 100%;
        padding: var(--boxel-sp-xl);
        overflow-y: auto;
      }
      p {
        max-width: 70ch;
        margin-block-start: var(--boxel-sp-2xs);
        color: var(--muted-foreground);
      }
      nav {
        display: flex;
        flex-wrap: wrap;
        gap: var(--boxel-sp-2xs);
        margin-block-start: var(--boxel-sp);
      }
    </style>
  </template>
}

class Embedded extends Component<typeof PretuiMigrationComp> {
  <template>
    <div class='summary'>
      <h3><@fields.cardTitle /></h3>
      {{#if @model.cardDescription}}
        <p><@fields.cardDescription /></p>
      {{/if}}
    </div>
    <style scoped>
      .summary {
        display: grid;
        gap: var(--boxel-sp-3xs);
        padding: var(--boxel-sp);
      }
      p {
        color: var(--muted-foreground);
      }
    </style>
  </template>
}

class Fitted extends Component<typeof PretuiMigrationComp> {
  <template>
    <FittedCard @titleTag='h3'>
      <:placeholder><LayersIcon width='24' height='24' /></:placeholder>
      <:title><@fields.cardTitle /></:title>
      <:subtitle><@fields.cardDescription /></:subtitle>
    </FittedCard>
  </template>
}

export class PretuiMigrationComp extends CardDef {
  static displayName = 'Pret UI Migration Comp';
  static icon = LayersIcon;
  static prefersWideFormat = true;

  @field lotName = contains(StringField);
  @field tastingNotes = contains(TextAreaField);
  @field brewGuide = contains(MarkdownField);

  @field bagsInStock = contains(NumberField);
  @field beansCounted = contains(BigIntegerField);
  @field moisture = contains(PercentageField);
  @field weeklySales = contains(NumberField, {
    configuration: {
      presentation: 'stat',
      options: { prefix: '$', label: 'Weekly sales' },
    },
  });
  @field cuppingScore = contains(NumberField, {
    configuration: { presentation: 'score', options: { max: 100 } },
  });
  @field roastProgress = contains(NumberField, {
    configuration: {
      presentation: 'progress-bar',
      options: { min: 0, max: 100, showValue: true },
    },
  });
  @field orderProgress = contains(NumberField, {
    configuration: {
      presentation: 'progress-circle',
      options: { min: 0, max: 100, showValue: true },
    },
  });
  @field unreadOrders = contains(NumberField, {
    configuration: {
      presentation: 'badge-notification',
      options: { max: 99, label: 'Unread orders' },
    },
  });
  @field altitude = contains(NumberField, {
    configuration: {
      presentation: 'badge-metric',
      options: { suffix: ' m', label: 'Altitude' },
    },
  });
  @field reorders = contains(NumberField, {
    configuration: {
      presentation: 'badge-counter',
      options: { label: 'Reorders' },
    },
  });
  @field drumTemperature = contains(NumberField, {
    configuration: {
      presentation: 'gauge',
      options: {
        min: 0,
        max: 260,
        suffix: ' °C',
        label: 'Drum',
        showValue: true,
        warningThreshold: 200,
        dangerThreshold: 230,
      },
    },
  });

  @field email = contains(EmailField);
  @field phone = contains(PhoneNumberField);
  @field contactPhone = contains(ContactPhoneNumber);
  @field orderUrl = contains(UrlField);
  @field website = contains(WebsiteField);
  @field socialLink = contains(SocialMediaLink);

  @field organic = contains(BooleanField);
  @field roast = contains(RoastField);

  @field price = contains(AmountWithCurrency);
  @field currency = contains(CurrencyField);
  @field country = contains(CountryField);
  @field address = contains(AddressField);

  @field harvestDate = contains(DateField);
  @field nextShipment = contains(DateField, {
    configuration: {
      presentation: 'countdown',
      countdownOptions: { label: 'Next shipment' },
    },
  });
  @field contractSigned = contains(DateField, {
    configuration: {
      presentation: 'timeline',
      timelineOptions: { eventName: 'Contract signed', status: 'complete' },
    },
  });
  @field founded = contains(DateField, {
    configuration: { presentation: 'age' },
  });
  @field roastedAt = contains(DateTimeField);
  @field cuppingWindow = contains(DateRangeField);
  @field transit = contains(DateRangeField, {
    configuration: { presentation: 'businessDays' },
  });

  @field day = contains(DayField);
  @field month = contains(MonthField);
  @field year = contains(YearField);
  @field monthDay = contains(MonthDayField);
  @field monthYear = contains(MonthYearField);
  @field week = contains(WeekField);
  @field quarter = contains(QuarterField);

  @field opensAt = contains(TimeField);
  @field pickupSlot = contains(TimeField, {
    configuration: {
      presentation: 'timeSlots',
      timeSlotsOptions: { availableSlots: ['09:00', '11:30', '14:00'] },
    },
  });
  @field openHours = contains(TimeRangeField);
  @field roastTime = contains(DurationField);
  @field reminder = contains(RelativeTimeField);

  @field photo = contains(Base64ImageField);
  @field photoCropped = contains(Base64ImageField);
  @field namedImage = contains(CompoundImageField);

  @field brandColor = contains(ColorField);
  @field colorSwatches = contains(ColorField, {
    configuration: { variant: 'swatches-picker' },
  });
  @field colorSlider = contains(ColorField, {
    configuration: { variant: 'slider' },
  });
  @field colorAdvanced = contains(ColorField, {
    configuration: { variant: 'advanced' },
  });
  @field colorWheel = contains(ColorField, {
    configuration: { variant: 'wheel' },
  });
  @field namedColor = contains(CompoundColorField);

  @field typography = contains(TypographyField);
  @field themeTypography = contains(ThemeTypographyField);
  @field themeVariables = contains(ThemeVarField);
  @field palette = contains(BrandFunctionalPalette);
  @field logo = contains(BrandLogo);
  @field cssVariable = contains(CustomCssVariable);

  @field codeRef = contains(CodeRefField);
  @field coordinate = contains(CoordinateField);
  @field wallet = contains(EthereumAddressField);
  @field routingRule = contains(RoutingRuleField);
  @field realmSettings = contains(RealmSettingsField);

  @field tool = contains(ToolField);
  @field skillReference = contains(SkillReference);
  @field searchResult = linksTo(() => SearchCardsResult);

  @field flavors = containsMany(StringField);
  @field warehousePhones = containsMany(ContactPhoneNumber);
  @field guide = linksTo(() => CardDef);
  @field references = linksToMany(() => CardDef);

  static isolated = Isolated;
  static embedded = Embedded;
  static fitted = Fitted;
}
