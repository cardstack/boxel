import QUnit from 'qunit';
const { module, test } = QUnit;
import { globSync, readFileSync } from 'fs';
import { basename, join } from 'path';
import {
  rri,
  type BrokenLinkSummary,
  type CodeRef,
  type LooseCardResource,
  type SingleCardDocument,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  resolveDefinition,
  resolveModuleDefinitions,
} from '@cardstack/runtime-common/definition-resolver/resolve';
import {
  compareIndexResults,
  type ComparedCardResult,
} from '@cardstack/runtime-common/index-runner/compare-index-results';
import {
  computeCardRow,
  type CardRow,
  type CardRowInput,
} from '@cardstack/runtime-common/node-indexer/card-row';
import { ComputedFieldsPass } from '@cardstack/runtime-common/node-indexer/computed-fields';
import { DefinitionUnsupportedError } from '@cardstack/runtime-common/node-indexer/definition-errors';
import {
  computeCardDeps,
  ModuleGraph,
} from '@cardstack/runtime-common/node-indexer/index-deps';
import {
  withLinkedCardSnapshot,
  type LinkedCardReader,
} from '@cardstack/runtime-common/index-runner/linked-card-reader';
import {
  baseComputed,
  baseComputedReads,
  brandFunctionalPaletteFields,
  brandLogoFields,
  themeTypographyFields,
  typographyFields,
} from '@cardstack/runtime-common/node-indexer/base-computeds';
import type { ResolvedDefinition } from '@cardstack/runtime-common/definition-resolver/types';
import { internalKeyOf } from '@cardstack/runtime-common/internal-key';
import { isPlainObject } from '@cardstack/runtime-common/is-plain-object';
import type { ModuleSource } from '@cardstack/runtime-common/translator/helpers';
import { readStoredFields } from '@cardstack/runtime-common/node-indexer/stored-fields';
import type { PgAdapter } from '@cardstack/postgres';
import { contextFor, REPO_REALMS } from './helpers/definition-resolver.ts';
import { setupPermissionedRealmCached } from './helpers/index.ts';

const REALM = 'http://127.0.0.1:4463/card-row/';

const MODULES: Record<string, string> = {
  'fields.gts': `
import { FieldDef, StringField, field, contains, containsMany, linksTo, linksToMany, primitive } from '@cardstack/base/card-api';
import { fieldSerializer } from '@cardstack/runtime-common';
import BooleanField from '@cardstack/base/boolean';
import NumberField from '@cardstack/base/number';
import { Person } from './person';

// Primitives a realm declares: with a serializer, without one, and with the
// serializer of a base field it doesn't extend.
export class DayField extends FieldDef {
  static [primitive]: string;
  static [fieldSerializer] = 'date' as const;
}
export class RawField extends FieldDef {
  static [primitive]: unknown;
}
export class SwitchField extends FieldDef {
  static [primitive]: boolean;
  static [fieldSerializer] = 'boolean' as const;
}
export class LoudField extends StringField {
  static displayName = 'Loud';
}

export class Money extends FieldDef {
  static displayName = 'Money';
  @field amount = contains(NumberField);
  @field currency = contains(StringField);
}
export class TaxedMoney extends Money {
  @field rate = contains(NumberField);
  @field exempt = contains(BooleanField);
  @field collector = linksTo(() => Person);
}
export class Line extends FieldDef {
  @field label = contains(StringField);
  @field price = contains(Money);
  @field tags = containsMany(StringField);
  @field buyer = linksTo(() => Person);
  @field reviewers = linksToMany(() => Person);
}
export class LongLine extends Line {
  @field detail = contains(StringField);
}
`,
  'person.gts': `
import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
export class Person extends CardDef {
  static displayName = 'Person';
  @field nick = contains(StringField);
}
`,
  'order.gts': `
import { CardDef, FieldDef, StringField, field, contains, containsMany, linksTo, linksToMany } from '@cardstack/base/card-api';
import { CodeRefField } from './refs';
import { AbsoluteCodeRefField } from '@cardstack/base/code-ref';
import { JsonField } from '@cardstack/base/json-field';
import { RichMarkdownField } from '@cardstack/base/rich-markdown';
import BigIntegerField from '@cardstack/base/big-integer';
import BooleanField from '@cardstack/base/boolean';
import DateField from '@cardstack/base/date';
import DateTimeField from '@cardstack/base/datetime';
import EmailField from '@cardstack/base/email';
import EthereumAddressField from '@cardstack/base/ethereum-address';
import NumberField from '@cardstack/base/number';
import PathSpecifierField from '@cardstack/base/path-specifier';
import PhoneNumberField from '@cardstack/base/phone-number';
import { DayField, Line, Money, RawField, SwitchField } from './fields';
import { Person } from './person';

class Address extends FieldDef {
  @field street = contains(StringField);
  @field resident = linksTo(() => Person);
  @field homeOwned = contains(BooleanField);
}
export class Document extends CardDef {
  static displayName = 'Document';
  @field title = contains(StringField);
}
export class Order extends Document {
  @field day = contains(DayField);
  @field days = containsMany(DayField);
  @field raw = contains(RawField);
  @field on = contains(SwitchField);
  @field count = contains(NumberField);
  @field counts = containsMany(NumberField);
  @field big = contains(BigIntegerField);
  @field paid = contains(BooleanField);
  @field due = contains(DateField);
  @field at = contains(DateTimeField);
  @field email = contains(EmailField);
  @field phone = contains(PhoneNumberField);
  @field wallet = contains(EthereumAddressField);
  @field wallets = containsMany(EthereumAddressField);
  @field ref = contains(CodeRefField);
  @field absoluteRef = contains(AbsoluteCodeRefField);
  @field json = contains(JsonField);
  @field paths = contains(PathSpecifierField);
  @field body = contains(RichMarkdownField);
  @field names = containsMany(StringField);
  @field shipTo = contains(Address);
  @field billTo = contains(Address);
  @field price = contains(Money);
  @field lines = containsMany(Line);
  @field customer = linksTo(() => Person);
  @field backup = linksTo(() => Person);
  @field watchers = linksToMany(() => Person);
  @field fans = linksToMany(() => Person);
  @field similar = linksToMany(() => Person, { query: { filter: { eq: { nick: '$this.title' } } } });
}
`,
  'refs.gts': `
export { default as CodeRefField } from '@cardstack/base/code-ref';
`,
  // Two private ancestors, one shared with another card.
  'report.gts': `
import { CardDef } from '@cardstack/base/card-api';
class Sheet extends CardDef {}
class Paper extends Sheet {}
export class Memo extends Paper {}
export class Report extends Paper {
  static displayName = 'Quarterly Report';
}
`,
  // Computed fields, none of which reads a linked card.
  'computeds.gts': `
import { CardDef, FieldDef, StringField, field, contains, containsMany, linksTo, linksToMany } from '@cardstack/base/card-api';
import BooleanField from '@cardstack/base/boolean';
import NumberField from '@cardstack/base/number';
import DateTimeField from '@cardstack/base/datetime';
import { bxl, fx } from '@cardstack/bxl';
import { Line, Money, TaxedMoney } from './fields';
import { Person } from './person';
import { CodeRefField } from './refs';

export class Item extends FieldDef {
  static displayName = 'Item';
  @field label = contains(StringField);
  @field price = contains(NumberField);
  @field tax = contains(NumberField);
  @field title = contains(StringField, {
    computeVia: bxl\`.label // ("Untitled " + cardDisplayName())\`,
  });
  @field total = contains(NumberField, {
    computeVia: function (this: Item) { return this.price * this.tax; },
  });
}
export class GiftItem extends Item {
  @field wrap = contains(StringField);
  @field wrapped = contains(StringField, {
    computeVia: function (this: GiftItem) { return this.title + ' in ' + this.wrap; },
  });
}
const RATES: Record<string, number> = { gift: 2 };
export class Basket extends CardDef {
  static displayName = 'Basket';
  @field kind = contains(StringField);
  @field rateOr = contains(NumberField, {
    computeVia: function (this: Basket) { return RATES[this.kind] ?? 0; },
  });
  @field owner = contains(StringField);
  @field discount = contains(NumberField);
  @field items = containsMany(Item);
  @field gift = contains(Item);
  @field buyer = linksTo(() => Person);
  @field similar = linksToMany(() => Person, { query: { filter: { eq: { nick: '$this.owner' } } } });

  @field cardTitle = contains(StringField, {
    computeVia: function (this: Basket) { return this.owner + "'s basket"; },
  });
  @field count = contains(NumberField, { computeVia: bxl\`.items | length\` });
  @field labels = containsMany(StringField, { computeVia: bxl\`[.items[].title]\` });
  @field isEmpty = contains(BooleanField, { computeVia: bxl\`(.items | length) == 0\` });
  @field cost = contains(Money, {
    computeVia: bxl(fx\`{ amount: (.items | length), currency: "EUR" }\`, { as: Money }),
  });
  @field first = contains(Item, { computeVia: bxl\`.items[0]\` });
  @field broken = contains(NumberField, { computeVia: bxl\`MOD(1, 0)\` });
  @field discounted = contains(BooleanField, {
    computeVia: function (this: Basket) { return this.discount > 0; },
  });
  @field similarCount = contains(NumberField, { computeVia: bxl\`.similar | length\` });
  @field similarNext = contains(NumberField, { computeVia: bxl\`.similarCount + 1\` });
}
// Bodies that read the type's name, on a card and in a compound value.
class Named extends FieldDef {
  static displayName = 'Named';
  @field kind = contains(StringField, {
    computeVia: function (this: Named) { return 'A ' + this.constructor.displayName; },
  });
}
export class TypeNames extends CardDef {
  @field kind = contains(StringField, {
    computeVia: function (this: TypeNames) { return this.constructor.displayName; },
  });
  @field named = contains(Named);
}
// Bodies that return a null of their own, and ones that return nothing.
export class Nulls extends CardDef {
  @field on = contains(BooleanField);
  @field ownFlag = contains(BooleanField, {
    computeVia: function (this: Nulls) { if (!this.on) { return null; } return true; },
  });
  @field ownTags = containsMany(StringField, {
    computeVia: function (this: Nulls) { return this.on ? ['a'] : null; },
  });
  @field ownPrice = contains(Money, {
    computeVia: function (this: Nulls) { if (!this.on) { return null; } return this.price; },
  });
  @field ownText = contains(StringField, {
    computeVia: function (this: Nulls) { return noneOf(this.on); },
  });
  @field note = contains(StringField);
  @field ownDefault = contains(BooleanField, {
    computeVia: function (this: Nulls) { return orElse(this.on); },
  });
  @field ownPassed = contains(BooleanField, {
    computeVia: function (this: Nulls) { return orElse(this.on, this.note); },
  });
  @field ownWithin = contains(Line, {
    computeVia: bxl(fx\`{ label: "a", price: null }\`, { as: Line }),
  });
  @field price = contains(Money);
  @field noFlag = contains(BooleanField, {
    computeVia: function (this: Nulls) { if (this.on) { return true; } },
  });
  @field noTags = containsMany(StringField, {
    computeVia: function (this: Nulls) { if (this.on) { return ['a']; } },
  });
  @field noPrice = contains(Money, {
    computeVia: function (this: Nulls) { if (this.on) { return this.price; } },
  });
}
// Bodies whose loops carry an undefined, or a null of their own. A field that
// has an empty value takes it for the first and keeps the second.
class Mark extends FieldDef {
  @field size = contains(NumberField);
}
export class Loops extends CardDef {
  @field marks = containsMany(Mark);
  @field unassigned = contains(BooleanField, {
    computeVia: function (this: Loops) {
      let found: any;
      for (const mark of this.marks) { if (mark.size > 100) { found = true; } }
      return found;
    },
  });
  @field ownFound = contains(BooleanField, {
    computeVia: function (this: Loops) {
      let found: any = null;
      for (const mark of this.marks) { if (mark.size > 100) { found = true; } }
      return found;
    },
  });
  @field lastOfTwo = contains(BooleanField, {
    computeVia: function (this: Loops) {
      let last: any = null;
      let count = 0;
      for (const mark of this.marks) { last = mark.size; count += 1; }
      return count > 5 ? true : last;
    },
  });
  @field ownOfTwo = contains(BooleanField, {
    computeVia: function (this: Loops) {
      let last: any = true;
      let count = 0;
      for (const mark of this.marks) { last = null; count += 1; }
      return count > 5 ? true : last;
    },
  });
  @field pushed = contains(BooleanField, {
    computeVia: function (this: Loops) {
      const sizes: any[] = [];
      for (const mark of this.marks) { sizes.push(mark.size); }
      return sizes[1] as any;
    },
  });
  @field ownPushed = contains(BooleanField, {
    computeVia: function (this: Loops) {
      const sizes: any[] = [];
      for (const mark of this.marks) { sizes.push(mark.size ? null : null); }
      return sizes[1] as any;
    },
  });
  @field spread = contains(BooleanField, {
    computeVia: function (this: Loops) {
      const sizes: any[] = [];
      for (const mark of this.marks) { sizes.push(mark.size); }
      let last: any = null;
      for (const size of [...sizes]) { last = size; }
      return last;
    },
  });
  @field each = contains(BooleanField, {
    computeVia: function (this: Loops) {
      let last: any = null;
      this.marks.map((mark) => mark.size).forEach((size, index) => {
        if (index > 0) { last = size; }
      });
      return last;
    },
  });
  @field sum = contains(NumberField, {
    computeVia: function (this: Loops) {
      let sum = 0;
      for (const mark of this.marks) { sum += mark.size; }
      return sum;
    },
  });
}
// Dates made from a field that may be unset.
export class Dated extends CardDef {
  @field when = contains(DateTimeField);
  @field year = contains(NumberField, {
    computeVia: function (this: Dated) { return new Date(this.when).getUTCFullYear(); },
  });
  @field isPast = contains(BooleanField, {
    computeVia: function (this: Dated) { return new Date(this.when) < new Date('2026-01-01T00:00:00Z'); },
  });
}
// Values made with { as }, and ones JavaScript builds.
export class Built extends CardDef {
  @field on = contains(BooleanField);
  @field price = contains(Money);
  @field prices = containsMany(Money);
  @field kept = contains(Money, { computeVia: bxl(fx\`.price\`, { as: Money }) });
  @field keptAll = containsMany(Money, { computeVia: bxl(fx\`.prices\`, { as: Money }) });
  @field narrowed = contains(TaxedMoney, { computeVia: bxl(fx\`.price\`, { as: TaxedMoney }) });
  @field within = contains(Line, {
    computeVia: bxl(fx\`{ label: "in", price: .price }\`, { as: Line }),
  });
  @field copy = contains(Money, {
    computeVia: function (this: Built) {
      return new Money({ amount: this.price.amount, currency: 'EUR' });
    },
  });
  @field copies = containsMany(Money, {
    computeVia: function (this: Built) {
      return this.prices.map((price) => new Money({ amount: price.amount }));
    },
  });
  @field orPrice = contains(Money, {
    computeVia: function (this: Built) {
      return this.on ? new Money({ amount: 1 }) : this.price;
    },
  });
  @field orNull = contains(Money, {
    computeVia: function (this: Built) {
      return this.on ? new Money({ amount: 1 }) : null;
    },
  });
  @field orNothing = contains(Money, {
    computeVia: function (this: Built) {
      if (this.on) { return new Money({ amount: 1 }); }
    },
  });
  @field orNulls = containsMany(Money, {
    computeVia: function (this: Built) {
      return this.on ? [new Money({ amount: 1 })] : null;
    },
  });
  @field ref = contains(CodeRefField, {
    computeVia: function (this: Built) {
      return { module: './spinner', name: this.on ? 'Slider' : 'Spinner' };
    },
  });
}
function noneOf(on: boolean) { return on ? 'on' : null; }
function orElse(on: boolean, other: any = null) { return on ? true : other; }
// It goes by the name it inherits, 'Card'.
export class Nameless extends CardDef {}
`,
  // Base cards with a field that depends on a query, or theme fields the base
  // realm's own types don't have.
  'overrides.gts': `
import { CardDef, FieldDef, StringField, field, contains, linksToMany } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import MarkdownField from '@cardstack/base/markdown';
import StyleReference from '@cardstack/base/style-reference';
import StructuredTheme from '@cardstack/base/structured-theme';
import ThemeVarField, { ThemeTypographyField } from '@cardstack/base/structured-theme-variables';
import { bxl } from '@cardstack/bxl';
import { Person } from './person';

export class Similar extends StyleReference {
  @field similar = linksToMany(() => Person, { query: { filter: { eq: { nick: 'Ann' } } } });
  @field styleName = contains(StringField, { computeVia: bxl\`"n: " + (.similar | length | tostring)\` });
  @field visualDNA = contains(MarkdownField, { computeVia: bxl\`.styleName\` });
  @field shout = contains(StringField, { computeVia: bxl\`.cardTitle + "!"\` });
}
// Its title is its style's name, and its style is named by its title.
export class SelfNamed extends StyleReference {
  @field styleName = contains(StringField, { computeVia: bxl\`.cardTitle\` });
}
class Vars extends ThemeVarField {
  @field brand = contains(StringField, { computeVia: bxl\`"#123"\` });
  @field extra = contains(StringField);
}
class Type extends ThemeTypographyField {
  @field note = contains(StringField);
}
export class Branded extends StructuredTheme {
  @field rootVariables = contains(Vars);
  @field typography = contains(Type);
}
// Fields that read a translated one an undefined changed.
export class Readers extends StyleReference {
  @field price = contains(NumberField);
  @field tax = contains(NumberField);
  @field total = contains(NumberField, {
    computeVia: function (this: Readers) { return this.price * this.tax; },
  });
  @field next = contains(NumberField, { computeVia: bxl\`.total + 1\` });
  @field styleName = contains(StringField, {
    computeVia: function (this: Readers) { return 'Style ' + this.tax; },
  });
}
`,
  'platform.gts': `
import { CardDef, field, contains, containsMany } from '@cardstack/base/card-api';
import AddressField from '@cardstack/base/address';
import { RichMarkdownField } from '@cardstack/base/rich-markdown';
import { ToolField } from '@cardstack/base/tool-field';
import DateRangeField from '@cardstack/base/date-range-field';
import { ArchiveEntryField } from '@cardstack/base/zip-file-def';
import { CameraCaptureField, CodedValueField, ColorProfileField, GeoLocationField, HtmlMetadataField, QuantityField } from '@cardstack/base/file-formats/metadata-fields';
export class Platform extends CardDef {
  @field address = contains(AddressField);
  @field text = contains(RichMarkdownField);
  @field tool = contains(ToolField);
  @field quantities = containsMany(QuantityField);
  @field code = contains(CodedValueField);
  @field place = contains(GeoLocationField);
  @field cameras = containsMany(CameraCaptureField);
  @field colors = containsMany(ColorProfileField);
  @field pages = containsMany(HtmlMetadataField);
  @field files = containsMany(ArchiveEntryField);
  @field dates = contains(DateRangeField);
}
`,
  // Computed fields that read linked cards, one and two links away.
  'links.gts': `
import { CardDef, FieldDef, StringField, field, contains, containsMany, linksTo, linksToMany } from '@cardstack/base/card-api';
import { bxl } from '@cardstack/bxl';
import { Person } from './person';
export class Team extends CardDef {
  static displayName = 'Team';
  @field name = contains(StringField);
  @field lead = linksTo(() => Person);
  @field leadNick = contains(StringField, { computeVia: bxl\`.lead.nick\` });
}
// It goes by the name it inherits, 'Team'.
export class Squad extends Team {}
class Role extends FieldDef {
  @field label = contains(StringField);
  @field holder = linksTo(() => Person);
  @field holderNick = contains(StringField, { computeVia: bxl\`.holder.nick\` });
}
export class Project extends CardDef {
  @field team = linksTo(() => Team);
  @field members = linksToMany(() => Person);
  @field roles = containsMany(Role);
  @field teamName = contains(StringField, { computeVia: bxl\`.team.name\` });
  @field teamTitle = contains(StringField, { computeVia: bxl\`.team.cardTitle\` });
  @field memberNicks = containsMany(StringField, { computeVia: bxl\`[.members[].nick]\` });
  @field leadNick = contains(StringField, { computeVia: bxl\`.team.lead.nick\` });
  @field viaTeam = contains(StringField, { computeVia: bxl\`.team.leadNick\` });
  @field leadTitle = contains(StringField, {
    computeVia: function (this: Project) { return this.team?.lead?.cardTitle; },
  });
}
`,
  // Links that searchable routes lead through, and ones they don't.
  'trips.gts': `
import { CardDef, FieldDef, StringField, field, contains, containsMany, linksTo, linksToMany } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import { ImageDef } from '@cardstack/base/image-file-def';
import { RouteJsonField } from '@cardstack/base/realm-config';
import { bxl } from '@cardstack/bxl';
import CodeRefField from '@cardstack/base/code-ref';
import { Money } from './fields';
import { Person } from './person';

export class Leg extends FieldDef {
  @field label = contains(StringField);
  @field guide = linksTo(() => Person);
  @field guideNick = contains(StringField, { computeVia: bxl\`.guide.nick\` });
}
export class Stop extends CardDef {
  static displayName = 'Stop';
  @field label = contains(StringField);
  @field price = contains(Money);
  @field nights = contains(NumberField);
  @field ref = contains(CodeRefField);
  @field next = linksTo(() => Stop);
  // An annotation of its own, which only its own search doc follows.
  @field host = linksTo(() => Person, { searchable: true });
  @field leg = contains(Leg);
  @field cost = contains(NumberField, {
    computeVia: function (this: Stop) { return this.nights * this.price.amount; },
  });
  @field hostNick = contains(StringField, { computeVia: bxl\`.host.nick\` });
  @field peers = linksToMany(() => Person, { query: { filter: { eq: { nick: 'Ann' } } } });
  @field peerCount = contains(NumberField, { computeVia: bxl\`.peers | length\` });
}
// Its extra fields aren't those of the type a link to a stop declares, and its
// version of one that is gives the value.
export class Harbor extends Stop {
  static displayName = 'Harbor';
  @field depth = contains(NumberField);
  @field pilot = linksTo(() => Person);
  @field label = contains(StringField, { computeVia: bxl\`"Harbor of " + (.depth | tostring)\` });
}
export class Trip extends CardDef {
  @field start = linksTo(() => Stop, { searchable: ['next.next', 'leg.guide'] });
  @field end = linksTo(() => Stop);
  @field stops = linksToMany(() => Stop, { searchable: true });
  @field others = linksToMany(() => Stop);
  @field legs = containsMany(Leg, { searchable: 'guide' });
  @field photo = linksTo(() => ImageDef, { searchable: true });
  @field map = linksTo(() => ImageDef);
  @field match = contains(RouteJsonField);
  @field borrowed = contains(Leg, { computeVia: bxl\`.start.leg\` });
  @field last = linksTo(() => Stop, { computeVia: bxl\`.end\`, searchable: 'host' });
}
// Subtypes that compute a link the type they extend stores.
export class LedLeg extends Leg {
  @field deputy = linksTo(() => Person);
  @field guide = linksTo(() => Person, { computeVia: bxl\`.deputy\` });
}
export class Tour extends CardDef {
  @field owner = linksTo(() => Person);
  @field crew = linksToMany(() => Person);
}
export class LedTour extends Tour {
  @field deputy = linksTo(() => Person);
  @field spare = linksTo(() => Person);
  @field owner = linksTo(() => Person, { computeVia: bxl\`.deputy\` });
  @field crew = linksToMany(() => Person, { computeVia: bxl\`[.deputy]\` });
}
export class Booking extends CardDef {
  @field tour = linksTo(() => Tour, { searchable: ['owner', 'crew'] });
  @field leg = contains(Leg, { searchable: 'guide' });
}
`,
  'unnamed.gts': `
import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
class Inner extends CardDef {
  @field word = contains(StringField);
}
export { Inner as Outer };
export default class extends CardDef {
  @field word = contains(StringField);
}
`,
};

function card(
  module: string,
  name: string,
  attributes: Record<string, unknown> = {},
  relationships?: Record<string, unknown>,
  fields?: Record<string, unknown>,
): { data: LooseCardResource } {
  return {
    data: {
      type: 'card',
      attributes,
      ...(relationships ? { relationships } : {}),
      meta: { adoptsFrom: { module, name }, ...(fields ? { fields } : {}) },
    },
  } as { data: LooseCardResource };
}

const link = (self: string | null) => ({ links: { self } });
const typed = (name: string, module = '../fields') => ({
  adoptsFrom: { module, name },
});

const ORDER_FIELDS = [
  ...['day', 'days', 'raw', 'on', 'count', 'counts', 'big', 'paid', 'due'],
  ...['at', 'email', 'phone', 'wallet', 'wallets', 'ref', 'absoluteRef'],
  ...['json', 'paths', 'body', 'names', 'shipTo', 'price', 'lines', 'title'],
];

const CARDS: Record<string, { data: LooseCardResource }> = {
  'people/ann.json': card('../person', 'Person', { nick: 'Ann' }),
  'people/bob.json': card(`${REALM}person`, 'Person', { nick: 'Bob' }),
  'orders/full.json': card(
    '../order',
    'Order',
    {
      title: ' Full ',
      notAField: 'dropped',
      day: '2024-02-29',
      days: ['2024-03-02', null, '2024-03-01'],
      raw: { any: ['thing', null, 1] },
      on: 'yes',
      count: '12.50',
      counts: [3, 'not a number', 1, null],
      big: '90071992547409931',
      paid: true,
      due: '2024-12-31',
      at: '2024-05-06T07:08:09.123Z',
      email: ' ann@example.com ',
      phone: '+1 415 555 2671',
      wallet: '0x5AEDA56215b167893e80B4fE645BA6d5Bab767DE',
      wallets: ['0x5AEDA56215b167893e80B4fE645BA6d5Bab767DE', '', 'bad'],
      ref: { module: '../person', name: 'Person' },
      absoluteRef: { module: '../person', name: 'Person' },
      json: { a: null, b: [1, { c: 2 }] },
      paths: ['b/', 'a/'],
      body: 'plain text',
      names: ['z', 'a', null, 'm'],
      shipTo: { street: '1 Main', unknown: 1, homeOwned: null },
      price: { amount: 5 },
      lines: [
        { label: 'second', price: { amount: 2 }, tags: ['x', 'b'] },
        { label: 'first', tags: null },
        null,
      ],
      cardInfo: { name: 'Named', summary: null },
    },
    {
      customer: link('../people/ann'),
      backup: link(null),
      // Renumbered in the order the file has them.
      'watchers.7': link(`${REALM}people/bob`),
      'watchers.2': link('../people/ann'),
      'watchers.4': link(null),
      fans: link(null),
      'shipTo.resident': link('../people/bob'),
      'lines.0.buyer': link('../people/ann'),
      'lines.1.buyer': link(null),
      'lines.1.reviewers.0': link('../people/bob'),
      'lines.1.reviewers.1': link('../people/ann'),
      'cardInfo.theme': link('@cardstack/base/Theme/none'),
      similar: link(null),
    },
  ),
  // Every field missing, and every field null.
  'orders/absent.json': card('../order', 'Order'),
  'orders/null.json': card(
    '../order',
    'Order',
    Object.fromEntries(ORDER_FIELDS.map((name) => [name, null])),
  ),
  'orders/links.json': card(
    '@cardstack/base/card-api',
    'CardDef',
    { cardInfo: {} },
    {
      'cardInfo.theme': link('https://elsewhere.test/themes/none'),
    },
  ),
  'orders/subtypes.json': card(
    '../order',
    'Order',
    {
      title: 'loud',
      names: ['a', 'b'],
      count: 1,
      price: { amount: 5, rate: 0.2, currency: 'EUR' },
      lines: [
        { label: 'long', detail: 'd', price: { amount: 1, rate: 2 } },
        { label: 'short', price: { amount: 3 } },
      ],
    },
    {
      'price.collector': link('../people/ann'),
      'lines.0.price.collector': link('../people/bob'),
    },
    {
      title: typed('LoudField'),
      'names.1': typed('LoudField'),
      // Not a subtype of the field's own type.
      count: typed('LoudField'),
      price: typed('TaxedMoney', `${REALM}fields`),
      lines: [
        {
          ...typed('LongLine'),
          // A primitive inside a compound value keeps its declared type.
          fields: { price: typed('TaxedMoney'), label: typed('LoudField') },
        },
        { fields: { price: typed('Money') } },
      ],
    },
  ),
  // A subtype named where it is the declared type already.
  'orders/same-type.json': card(
    '../order.gts',
    'Order',
    { price: { amount: 5 }, lines: [{ label: 'a' }] },
    undefined,
    { price: typed('Money'), lines: [typed('Line')] },
  ),
  // Compound values that aren't objects.
  'orders/misshapen.json': card('../order', 'Order', {
    price: 'five',
    lines: [7],
  }),
  'computeds/full.json': card(
    '../computeds',
    'Basket',
    {
      owner: 'Ann',
      discount: 5,
      items: [
        { label: 'Pen', price: 2, tax: 1.5 },
        { price: 3, tax: 2, wrap: 'paper' },
      ],
      gift: { label: 'Cup', price: 1, tax: 1, wrap: 'foil' },
      cardInfo: { name: 'Unused', summary: 'Weekly' },
    },
    { buyer: link(null) },
    {
      items: [{}, typed('GiftItem', '../computeds')],
      gift: typed('GiftItem', '../computeds'),
    },
  ),
  'computeds/undefined.json': card('../computeds', 'Basket', {
    items: [{ label: 'Pen', price: 2 }],
    gift: { label: 'Cup', price: 1, tax: 1 },
  }),
  'computeds/nulls.json': card('../computeds', 'Nulls', {
    price: { amount: 1 },
  }),
  'computeds/undated.json': card('../computeds', 'Dated'),
  'computeds/null-date.json': card('../computeds', 'Dated', { when: null }),
  'computeds/loops.json': card('../computeds', 'Loops', {
    marks: [{ size: 1 }, {}],
  }),
  'computeds/type-names.json': card('../computeds', 'TypeNames'),
  'computeds/on.json': card('../computeds', 'Nulls', {
    on: true,
    price: { amount: 1 },
  }),
  'computeds/built.json': card(
    '../computeds',
    'Built',
    {
      price: { amount: 5, rate: 0.2 },
      prices: [{ amount: 1, rate: 2 }, { amount: 3 }],
    },
    undefined,
    {
      price: typed('TaxedMoney'),
      prices: [typed('TaxedMoney'), {}],
    },
  ),
  'computeds/built-on.json': card('../computeds', 'Built', {
    on: true,
    price: { amount: 5 },
  }),
  'computeds/similar.json': card('../overrides', 'Similar'),
  'computeds/named-similar.json': card('../overrides', 'Similar', {
    cardInfo: { name: 'Mine', summary: 'A style' },
  }),
  'computeds/self-named.json': card('../overrides', 'SelfNamed', {
    cardInfo: { name: 'Mine' },
  }),
  'computeds/named-readers.json': card('../overrides', 'Readers', {
    price: 2,
    cardInfo: { name: 'Mine' },
  }),
  'computeds/branded.json': card('../overrides', 'Branded', {
    rootVariables: { background: '#fff', extra: '1px' },
    typography: { note: 'hey', heading: { fontSize: '2rem' } },
  }),
  'computeds/readers.json': card('../overrides', 'Readers', { price: 2 }),
  'computeds/nameless.json': card('../computeds', 'Nameless'),
  'computeds/named.json': card('../computeds', 'Nameless', {
    cardInfo: { name: ' Mine ', cardThumbnailURL: 'https://a.test/a.png' },
  }),
  'computeds/blank.json': card('../computeds', 'Nameless', {
    cardInfo: { name: '  ' },
  }),
  'computeds/platform.json': card('../platform', 'Platform', {
    address: {
      addressLine1: '1 Main',
      city: 'Oslo',
      postalCode: '0150',
      country: { name: 'Norway', code: 'NO' },
      poBoxNumber: '7',
    },
    text: 'See :card[../people/ann] and `:card[./code]` and :file[./a.md]',
    tool: { codeRef: { module: '../tools/send-an_email', name: 'default' } },
    quantities: [
      { value: 48000, unit: 'Hz' },
      { value: 0.12345 },
      { displayText: '1/250 s', value: 0.004 },
      {},
    ],
    code: { scheme: 'exif-flash', code: '25' },
    place: { latitude: -1.5, longitude: 10, city: 'A', country: 'B' },
    cameras: [
      { make: 'Canon', cameraModel: 'canon EOS R5' },
      { make: 'Fujifilm ', cameraModel: 'X-T4' },
      { make: 'Leica' },
    ],
    // A boolean the file leaves out is false, and one it has null for is not.
    colors: [{ hasAlpha: true }, {}, { hasAlpha: null }],
    pages: [{ isInteractive: true }, {}, { isInteractive: null }],
    files: [{ path: 'src/a.ts' }, { path: 'src/' }, { path: '/' }, {}],
  }),
  'computeds/component-spec.json': card('@cardstack/base/spec', 'Spec', {
    ref: { module: '@cardstack/boxel-ui/components', name: 'CardContainer' },
    specType: 'component',
  }),
  'computeds/spec.json': card('@cardstack/base/spec', 'Spec', {
    ref: { module: '../computeds', name: 'Item' },
    specType: 'field',
    cardTitle: 'Item',
  }),
  'computeds/skill.json': card('@cardstack/base/skill-plus', 'SkillPlus', {
    instructions:
      '# One\n\n## 1. Two\n\n```\n## Not one\n```\n### Two\n\n## Two {#two}',
    cardInfo: { summary: 'A skill' },
  }),
  'computeds/theme.json': card('@cardstack/base/structured-theme', 'default', {
    rootVariables: {
      background: '#fff',
      fontSans: "'Inter', sans-serif",
      chart1: 'red; ',
      radius: '4px',
      shadow2xl: '}',
    },
    darkModeVariables: { background: '#000' },
    typography: {
      heading: { fontFamily: 'Lora, serif', fontSize: '2rem', sampleText: 'x' },
      body: { lineHeight: '1.5' },
    },
    customCssImports: ['https://fonts.test/a.css'],
  }),
  'computeds/style.json': card('@cardstack/base/style-reference', 'default', {
    styleName: 'Brutalist',
    visualDNA: 'Raw',
    wallpaperImages: ['https://a.test/w.png'],
  }),
  'computeds/grid.json': card('@cardstack/base/cards-grid', 'CardsGrid'),
  'computeds/workspace.json': card('@cardstack/base/workspace', 'Workspace'),
  'computeds/config.json': card('@cardstack/base/realm-config', 'RealmConfig', {
    cardInfo: { name: ' Mine ' },
  }),
  'computeds/unnamed-config.json': card(
    '@cardstack/base/realm-config',
    'RealmConfig',
  ),
  // A route is stored with only the keys it uses, and always with its link.
  'computeds/routes.json': card(
    '@cardstack/base/realm-config',
    'RealmConfig',
    {
      hostRoutingRules: [
        { path: '/', name: null, where: {}, routes: [] },
        {
          path: '/tags/:slug',
          type: { module: '@cardstack/base/tag', name: 'default' },
          match: { name: ':slug' },
          routes: [{ path: '/old', redirectTo: '/tags', statusCode: 302 }],
        },
      ],
    },
    { 'hostRoutingRules.0.instance': link('./tag') },
  ),
  'computeds/tag.json': card('@cardstack/base/tag', 'default', { name: 'T' }),
  'computeds/country.json': card('@cardstack/base/country', 'Country', {
    name: 'Norway',
  }),
  'computeds/process.json': card('@cardstack/base/process-card', 'ProcessCard'),
  'computeds/remix.json': card('@cardstack/base/remix-card', 'RemixCard'),
  'computeds/remixed.json': card('@cardstack/base/remix-card', 'RemixCard', {
    listingName: 'Chess',
  }),
  'computeds/results.json': card(
    '@cardstack/base/commands/search-card-result',
    'SearchCardsResult',
  ),
  'reports/memo.json': card('../report', 'Memo'),
  'reports/report.json': card('../report', 'Report'),
  'named/outer.json': card('../unnamed', 'Outer', { word: 'w' }),
  'named/default.json': card('../unnamed', 'default', { word: 'w' }),
  'teams/core.json': card(
    '../links',
    'Team',
    { name: 'Core', cardInfo: { name: 'Core team' } },
    { lead: link('../people/ann') },
  ),
  // No name, and a lead with no file.
  'teams/unnamed.json': card(
    '../links',
    'Squad',
    {},
    {
      lead: link('../people/nobody'),
    },
  ),
  'projects/one.json': card(
    '../links',
    'Project',
    { roles: [{ label: 'qa' }, { label: 'none' }] },
    {
      team: link('../teams/core'),
      'members.0': link('../people/ann'),
      'members.1': link(`${REALM}people/bob`),
      'roles.0.holder': link('../people/bob'),
      'roles.1.holder': link(null),
    },
  ),
  'projects/two.json': card(
    '../links',
    'Project',
    {},
    {
      team: link('../teams/unnamed'),
      'members.0': link('../people/nobody'),
      'members.1': link('../people/ann'),
    },
  ),
  'projects/none.json': card(
    '../links',
    'Project',
    {},
    {
      team: link('../teams/none'),
    },
  ),
  // Two stops that lead to each other, and one whose links are broken.
  'stops/north.json': card(
    '../trips',
    'Stop',
    {
      label: 'North',
      nights: 2,
      price: { amount: 5, rate: 0.2 },
      ref: { module: '../person', name: 'Person' },
      leg: { label: 'by boat' },
    },
    {
      next: link('./south'),
      host: link('../people/ann'),
      'leg.guide': link('../people/bob'),
    },
    { price: typed('TaxedMoney') },
  ),
  'stops/south.json': card(
    '../trips',
    'Harbor',
    { depth: 7, price: { amount: 1 } },
    { next: link('./north'), pilot: link('../people/ann') },
  ),
  'stops/alone.json': card(
    '../trips',
    'Stop',
    { label: 'Alone' },
    { next: link('./gone'), host: link('../people/gone') },
  ),
  'stops/self.json': card(
    '../trips',
    'Stop',
    { label: 'Self' },
    { next: link('./self') },
  ),
  'trips/loop.json': card(
    '../trips',
    'Trip',
    {
      legs: [{ label: 'one' }, { label: 'two' }, { label: 'three' }],
      match: { slug: ':slug', nested: [1, null, { a: 'b' }] },
    },
    {
      start: link('../stops/north'),
      end: link(`${REALM}stops/south`),
      'stops.0': link('../stops/south'),
      'stops.1': link(null),
      'stops.2': link('../stops/gone'),
      'stops.3': link('../stops/alone'),
      'others.0': link('../stops/north'),
      'others.1': link('../stops/lost'),
      'legs.0.guide': link('../people/ann'),
      'legs.1.guide': link('../people/nobody'),
      photo: link('../images/hero.svg'),
      map: link('../images/lost.svg'),
    },
  ),
  'trips/broken.json': card(
    '../trips',
    'Trip',
    {},
    {
      start: link('../stops/alone'),
      photo: link('../images/none.svg'),
    },
  ),
  // Its start is in a directory its own references don't share.
  'trips/long/borrower.json': card(
    '../../trips',
    'Trip',
    {},
    { start: link('../../stops/north') },
  ),
  'trips/empty.json': card('../trips', 'Trip'),
  'tours/led.json': card(
    '../trips',
    'LedTour',
    {},
    { deputy: link('../people/bob'), spare: link('../people/gone') },
  ),
  'bookings/led.json': card(
    '../trips',
    'Booking',
    { leg: { label: 'led' } },
    {
      tour: link('../tours/led'),
      'leg.deputy': link('../people/bob'),
    },
    { leg: typed('LedLeg', '../trips') },
  ),
  // Links spelled another way than their targets spell their own ids.
  'trips/spelled.json': card(
    '../trips',
    'Trip',
    {},
    {
      start: link('../stops/north.json'),
      end: link('../stops/south.json'),
      'cardInfo.theme': link(
        'https://cardstack.com/base/Theme/boxel-brand-guide',
      ),
    },
  ),
  // The base realm's cards whose computed fields read linked cards and files.
  'skills/basics.json': card('@cardstack/base/skill', 'Skill', {
    cardInfo: { name: 'Basics' },
    instructions:
      '# Start\n\nRead this first.\n\n## Setup\n\nInstall.\n<!--more-->\n## Advanced\n\nLater.',
  }),
  'skills/notes.json': card('@cardstack/base/skill', 'Skill', {
    cardTitle: 'Notes',
    instructions: '## Notes\n\nNo marker here.',
  }),
  'skills/set.json': card(
    '@cardstack/base/skill-set',
    'SkillSet',
    {
      cardInfo: { name: 'The set' },
      frontMatter: '# Front\n\nWelcome.',
      backMatter: '## Back\n\nBye.',
      relatedSkills: [
        { inclusionMode: 'full' },
        { inclusionMode: 'essential', contentSummary: 'setup steps' },
        { alternateTitle: 'Notes, briefly' },
        { inclusionMode: 'full' },
      ],
    },
    {
      'relatedSkills.0.skill': link('../skills/basics'),
      'relatedSkills.1.skill': link('../skills/basics'),
      'relatedSkills.2.skill': link('../skills/notes'),
      'relatedSkills.3.skill': link('../skills/missing'),
    },
  ),
  'skills/empty-set.json': card('@cardstack/base/skill-set', 'SkillSet'),
  'skills/from-markdown.json': card(
    '@cardstack/base/skill-plus',
    'SkillPlusMarkdown',
    {},
    { instructionsSource: link('../docs/guide.md') },
  ),
  'skills/named-markdown.json': card(
    '@cardstack/base/skill-plus',
    'SkillPlusMarkdown',
    { cardInfo: { name: 'Named' } },
    { instructionsSource: link('../docs/guide.md') },
  ),
  'skills/no-markdown.json': card(
    '@cardstack/base/skill-plus',
    'SkillPlusMarkdown',
  ),
  'brands/full.json': card(
    '@cardstack/base/brand-guide',
    'default',
    {
      functionalPalette: {
        primary: '#ff0000',
        accent: '#0000ff',
        light: '#fafafa',
        dark: '#111111',
      },
      brandColorPalette: [{ name: 'Sky', value: '#00aaff' }],
      typography: {
        heading: { fontFamily: 'Lora, serif', fontSize: '2rem' },
        body: { fontFamily: 'Inter, sans-serif' },
      },
      markUsage: {
        primaryMark1: 'https://example.com/mark-light.svg',
        primaryMark2: 'https://example.com/mark-dark.svg',
        socialMediaProfileIcon: 'https://example.com/icon.png',
      },
      rootVariables: { primaryForeground: '#eeeeee' },
      customCssVariables: [
        { name: 'gap', value: ' 4px ', darkValue: '8px' },
        { name: 'radius', value: '2px' },
      ],
      brandImageAttachments: [{ name: 'Hero' }, { name: 'Lost' }],
    },
    {
      'cardInfo.cardThumbnail': link('../images/hero.svg'),
      'brandImageAttachments.0.image': link('../images/hero.svg'),
      'brandImageAttachments.1.image': link('../images/lost.svg'),
    },
  ),
  'brands/ordered.json': card('@cardstack/base/brand-guide', 'default', {
    functionalPalette: { dark: '#111111', primary: '#ff0000' },
    typography: {
      body: { fontFamily: 'Inter, sans-serif' },
      heading: { fontSize: '2rem', fontFamily: 'Lora, serif' },
    },
  }),
  'brands/icon.json': card('@cardstack/base/brand-guide', 'default', {
    markUsage: { socialMediaProfileIcon: 'https://example.com/icon.png' },
  }),
};

// The files the fixture realm's cards link to.
const FILES: Record<string, string> = {
  'docs/guide.md': '# The guide\n\nIt opens here.\n\n## Part one\n\nText.\n',
  'images/hero.svg':
    '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="2"></svg>',
};

// The cards whose formulas read linked cards, with every target they read.
const LINKED_READS: Record<string, string[]> = {
  'teams/core.json': ['people/ann'],
  'teams/unnamed.json': ['people/nobody'],
  'projects/one.json': ['teams/core', 'people/ann', 'people/bob'],
  'projects/two.json': ['teams/unnamed', 'people/nobody', 'people/ann'],
  'projects/none.json': ['teams/none'],
  'skills/set.json': ['skills/basics', 'skills/notes', 'skills/missing'],
  'skills/from-markdown.json': ['docs/guide.md'],
  'skills/named-markdown.json': ['docs/guide.md'],
  'brands/full.json': ['images/hero.svg', 'images/lost.svg'],
};

// Serves the fixture realm's cards as the snapshot does, by their files.
function linksOf(
  cards: Record<string, { data: LooseCardResource }> = CARDS,
  status: Record<string, 'error' | 'superseded'> = {},
): LinkedCardReader & { asked: string[]; checked: string[][] } {
  let asked: string[] = [];
  let checked: string[][] = [];
  return {
    asked,
    checked,
    offSnapshotReads: [],
    crossRealmReads: [],
    sameRealmReads: [],
    async read(id) {
      asked.push(id);
      let path = id.replace(REALM, '').replace(/\.json$/, '');
      let fileURL = `${REALM}${path}.json`;
      switch (status[path]) {
        case 'error':
          return { status: 'error', reason: 'error-row' };
        case 'superseded':
          return {
            status: 'superseded',
            fileURL,
            fileContentHash: 'new',
            rowContentHash: 'old',
          };
      }
      let file = cards[`${path}.json`];
      return file
        ? {
            status: 'found',
            fileURL,
            content: JSON.stringify(file),
            sourceContentHash: 'same',
            types: null,
            offSnapshot: false,
          }
        : { status: 'not-found' };
    },
    async realmOf() {
      return REALM;
    },
    // Only the fixture realm serves its files' metadata.
    async readFile() {
      return { status: 'not-found' };
    },
    async linkStatuses(targets) {
      checked.push(targets.map(({ id }) => id));
      return targets.map(({ id, kind }) => {
        let path = id.replace(REALM, '');
        if (kind === 'card' && status[path] === 'error') {
          return { status: 'error', reason: 'error-row' };
        }
        let exists = kind === 'file' ? path in FILES : `${path}.json` in cards;
        return { status: exists ? 'found' : 'not-found' };
      });
    },
  };
}

// A value as it is read back from a `jsonb` column, which orders the keys of an
// object by length and then by their bytes.
function asStored<T>(value: T): T {
  return JSON.parse(JSON.stringify(value), (_key, read) =>
    isPlainObject(read)
      ? Object.fromEntries(
          Object.entries(read).sort(
            ([a], [b]) => a.length - b.length || (a < b ? -1 : 1),
          ),
        )
      : read,
  );
}

function inputFor(
  file: string,
  { data } = CARDS[file],
  modules = MODULES,
): CardRowInput {
  let context = contextFor(REALM, modules);
  return {
    id: rri(REALM + file.replace(/\.json$/, '')),
    realmURL: new URL(REALM),
    resource: data,
    async lookupDefinition(codeRef) {
      let entry = await resolveDefinition(codeRef, context);
      if (!entry || 'error' in entry) {
        throw new Error(
          entry?.error.message ?? `no definition ${JSON.stringify(codeRef)}`,
        );
      }
      if (entry.definition.translation.status === 'rejected') {
        throw new Error(`rejected: ${JSON.stringify(entry.definition)}`);
      }
      return asStored(entry.definition);
    },
    resolveURL: (reference, base) =>
      base === undefined ? undefined : new URL(reference, base),
    meta: { lastModified: 0 },
  };
}

// An index pass over the fixture realm that reads its links from `links`.
function passOf(
  links: LinkedCardReader = linksOf(),
  modules = MODULES,
  unresolveURL?: (url: string) => string,
) {
  let { lookupDefinition, resolveURL } = inputFor(
    'a.json',
    card('./person', 'Person'),
    modules,
  );
  return new ComputedFieldsPass({
    lookupDefinition,
    resolveURL,
    links,
    unresolveURL,
  });
}

const linkedRowOf = async (
  file: string,
  pass = passOf(),
  data = CARDS[file],
  modules = MODULES,
) => {
  let row = await computeCardRow({ ...inputFor(file, data, modules), pass });
  return { ...row, attributes: row.serialized.data.attributes! };
};

const ICONS_URL = process.env.ICONS_URL ?? 'http://localhost:4206';

const cellsOf = async (file: string) => {
  let row = await computeCardRow(inputFor(file));
  return { ...row, attributes: row.serialized.data.attributes! };
};

// Where JavaScript's `undefined` gives another value than BXL's `null`.
const UNDEFINED_READS: Record<string, string[]> = {
  'computeds/undefined.json': ['cardTitle', 'first.total', 'items[0].total'],
  'computeds/loops.json': ['sum'],
  'computeds/undated.json': ['year'],
  'stops/south.json': ['cost'],
  'stops/alone.json': ['cost'],
  'stops/self.json': ['cost'],
  'computeds/named-readers.json': ['next', 'styleName', 'total'],
  'computeds/readers.json': [
    'cardTitle',
    'next',
    'styleName',
    'themeName',
    'total',
  ],
};

// The same, by path in the search doc, for the computed fields of the linked
// cards a search doc expands.
const LINKED_UNDEFINED_READS: Record<string, string[]> = {
  'trips/loop.json': [
    'last.cost',
    'start.next.cost',
    'stops[0].cost',
    'stops[2].cost',
  ],
  'trips/broken.json': ['start.cost'],
  'trips/long/borrower.json': ['start.next.cost'],
  'trips/spelled.json': ['last.cost', 'start.next.cost'],
};

// The other differences the comparison allows.
const OTHER_DIFFERENCES: Record<string, string[]> = {
  // Links the tab never tried.
  'stops/alone.json': ['diagnostics.brokenLinks next extra-broken-links'],
  'tours/led.json': ['diagnostics.brokenLinks spare extra-broken-links'],
  'trips/loop.json': [
    'diagnostics.brokenLinks map extra-broken-links',
    'diagnostics.brokenLinks others extra-broken-links',
  ],
  'trips/spelled.json': [
    'pristine_doc data.relationships.end.links.self loaded-link-spelling',
    'pristine_doc data.relationships.start.links.self loaded-link-spelling',
    'search_doc end.id loaded-link-spelling',
  ],
};

function baseModulesWithComputeds(): string[] {
  let dir = REPO_REALMS['@cardstack/base/'];
  return globSync('**/*.gts', { cwd: dir, exclude: ['node_modules'] }).filter(
    (file) => readFileSync(join(dir, file), 'utf8').includes('computeVia'),
  );
}

module(basename(import.meta.filename), function () {
  test('keeps a field the file omits apart from one it holds null for', async function (assert) {
    let absent = await readStoredFields(
      CARDS['orders/absent.json'].data,
      inputFor('orders/absent.json'),
    );
    let explicit = await readStoredFields(
      CARDS['orders/null.json'].data,
      inputFor('orders/null.json'),
    );
    assert.false(absent.values.has('count'));
    assert.deepEqual(explicit.values.get('count'), {
      kind: 'primitive',
      value: null,
    });
    assert.deepEqual(absent.values.get('names'), {
      kind: 'primitives',
      values: [],
    });
    assert.deepEqual(explicit.values.get('names'), {
      kind: 'primitives',
      values: null,
    });
  });

  test('names every type a card adopts from, one its module does not export included', async function (assert) {
    let { types, displayNames } = await computeCardRow(
      inputFor('a.json', card('./report', 'Report'), {
        'report.gts': `
import { CardDef } from '@cardstack/base/card-api';
class Paper extends CardDef {}
export class Report extends Paper {
  static displayName = 'Quarterly Report';
}
`,
      }),
    );
    assert.deepEqual(types, [
      `${REALM}report/Report`,
      `${REALM}report/Report/ancestor`,
      '@cardstack/base/card-api/CardDef',
      '@cardstack/base/card-api/BaseDef',
    ]);
    assert.deepEqual(displayNames, ['Quarterly Report', 'Paper', 'Card']);
  });

  test("gives a type that goes by CardDef's name its class name as the card type", async function (assert) {
    let modules = {
      'types.gts': `
import { CardDef } from '@cardstack/base/card-api';
export class Card extends CardDef {
  static displayName = 'Card';
}
export class Ticket extends CardDef {}
class Invoice extends CardDef {}
export { Invoice as CardDef };
`,
      'own-card-def.gts': `
import { CardDef as Base } from '@cardstack/base/card-api';
class CardDef extends Base {}
export { CardDef as Renamed };
`,
    };
    let cardType = async (type: string, module = './types') =>
      (
        await computeCardRow(
          inputFor('a.json', card(module, type, {}), modules),
        )
      ).searchDoc._cardType;
    assert.strictEqual(await cardType('Card'), 'Card');
    assert.strictEqual(await cardType('Ticket'), 'Ticket');
    assert.strictEqual(await cardType('CardDef'), 'Invoice');
    assert.strictEqual(await cardType('Renamed', './own-card-def'), 'CardDef');
    let { searchDoc } = await computeCardRow(
      inputFor('a.json', card('@cardstack/base/card-api', 'CardDef', {}), {}),
    );
    assert.strictEqual(searchDoc._cardType, 'CardDef');
  });

  test('names a type by its own module, however the file reaches it', async function (assert) {
    let { serialized, types } = await computeCardRow(
      inputFor(
        'a.json',
        {
          data: {
            type: 'card',
            meta: {
              adoptsFrom: {
                type: 'ancestorOf',
                card: { module: rri('./again.gts'), name: 'Again' },
              },
            },
          },
        },
        {
          'again.gts': `export { Report as Again } from './report';`,
          'report.gts': `
import { CardDef } from '@cardstack/base/card-api';
class Paper extends CardDef {}
export class Report extends Paper {}
`,
        },
      ),
    );
    assert.strictEqual(types[0], `${REALM}report/Report/ancestor`);
    assert.deepEqual(serialized.data.meta.adoptsFrom, {
      type: 'ancestorOf',
      card: { module: rri('./report'), name: 'Report' },
    });
  });

  test('finds the module of a card whose folder has the name of the module', async function (assert) {
    let { serialized, types } = await computeCardRow(
      inputFor('report/Report/a.json', card('..', 'Report'), {
        'report.gts': `
import { CardDef } from '@cardstack/base/card-api';
export class Report extends CardDef {}
`,
      }),
    );
    assert.strictEqual(types[0], `${REALM}report/Report`);
    assert.deepEqual(serialized.data.meta.adoptsFrom, {
      module: rri('..'),
      name: 'Report',
    });
  });

  test('finds a module that another imports as its own folder', async function (assert) {
    let { types } = await computeCardRow(
      inputFor('a.json', card('./report/Report/annual', 'Annual'), {
        'report.gts': `
import { CardDef } from '@cardstack/base/card-api';
export class Report extends CardDef {}
`,
        'report/Report/annual.gts': `
import { Report } from '..';
export class Annual extends Report {}
`,
      }),
    );
    assert.deepEqual(types.slice(0, 2), [
      `${REALM}report/Report/annual/Annual`,
      `${REALM}report/Report`,
    ]);
  });

  test("writes a date into text as JavaScript does, in the process's time zone", async function (assert) {
    let { serialized, searchDoc, failedFields } = await computeCardRow(
      inputFor('a.json', card('./task', 'Task', { due: '2026-12-30' }), {
        'task.gts': `
import { CardDef, contains, field } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import DateField from '@cardstack/base/date';
export class Task extends CardDef {
  @field due = contains(DateField);
  @field summary = contains(StringField, {
    computeVia: function (this: Task) {
      return \`Due \${this.due}\`;
    },
  });
}
`,
      }),
    );
    // Midnight in the process's zone, as the browser reads a stored date.
    let summary = `Due ${new Date(2026, 11, 30)}`;
    assert.deepEqual(failedFields, []);
    assert.strictEqual(serialized.data.attributes?.summary, summary);
    assert.strictEqual(searchDoc.summary, summary);
  });

  // The file's spelling, which is what the browser stores for a link it didn't
  // load. For one it loaded, the browser stores the target's own id, so
  // `../themes/dark` would be `@cardstack/catalog/themes/dark`.
  test('spells links from a card in a realm with a prefix as its file does', async function (assert) {
    let themeOf = async (reference: string) => {
      let { serialized } = await computeCardRow({
        ...inputFor(
          'a.json',
          card(
            '@cardstack/base/card-api',
            'CardDef',
            { cardInfo: {} },
            { 'cardInfo.theme': link(reference) },
          ),
        ),
        id: rri('@cardstack/catalog/cards/one'),
        realmURL: new URL('https://catalog.test/catalog/'),
      });
      return serialized.data.relationships?.['cardInfo.theme'];
    };
    for (let [reference, spelled] of [
      ['../themes/dark', '../themes/dark'],
      ['./dark', './dark'],
      ['@cardstack/base/Theme/dark', '@cardstack/base/Theme/dark'],
      ['@cardstack/catalog/themes/dark', '@cardstack/catalog/themes/dark'],
      ['https://elsewhere.test/dark', 'https://elsewhere.test/dark'],
    ]) {
      assert.deepEqual(await themeOf(reference), link(spelled), reference);
    }
  });

  test('throws for a value the card could not be hydrated with', async function (assert) {
    let order = (...args: any[]) =>
      computeCardRow(
        inputFor('orders/bad.json', card('../order', 'Order', ...args)),
      );
    await assert.rejects(order({ names: 'one' }), /Expected array.* names/);
    await assert.rejects(order({ customer: 'ann' }), /'customer'/);
    await assert.rejects(order({ due: 'soon' }), RangeError);
    await assert.rejects(
      order({ price: {} }, undefined, { price: typed('Line') }),
      /'price' holds a .*Line, which is not a .*Money/,
    );
    await assert.rejects(
      order({ lines: [] }, undefined, { lines: [typed('Missing')] }),
      /does not export Missing/,
      'a type past the end of its list',
    );
    await assert.rejects(
      order({ shipTo: {} }, undefined, { shipTo: typed('Money') }),
      (error: unknown) =>
        error instanceof DefinitionUnsupportedError &&
        /cannot tell whether .*Money/.test(error.message),
      'a type for a field whose own is not exported',
    );
    await assert.rejects(
      computeCardRow(inputFor('order1.json', card('order', 'Order'))),
      /bare package specifier "order"/,
    );
    await assert.rejects(
      computeCardRow(
        inputFor('a.json', card('./loop', 'Loop'), {
          'loop.gts': `
import { CardDef, FieldDef, field, contains } from '@cardstack/base/card-api';
import { Tie } from './tie';
export class Knot extends FieldDef {
  @field tie = contains(Tie);
}
export class Loop extends CardDef {
  @field knot = contains(Knot);
}
`,
          'tie.gts': `
import { FieldDef, field, contains } from '@cardstack/base/card-api';
import { Knot } from './loop';
export class Tie extends FieldDef {
  @field knot = contains(Knot);
}
`,
        }),
      ),
      /contains its own type/,
    );
  });

  test('evaluates computed fields, those of compound values included', async function (assert) {
    let { attributes, serialized, undefinedReads } = await cellsOf(
      'computeds/full.json',
    );
    assert.strictEqual(attributes.cardTitle, "Ann's basket");
    assert.strictEqual(attributes.count, 2);
    assert.deepEqual(attributes.labels, ['Pen', 'Untitled Item']);
    assert.deepEqual(attributes.cost, { amount: 2, currency: 'EUR' });
    assert.strictEqual(attributes.first.total, 3);
    assert.strictEqual(attributes.gift.wrapped, 'Cup in foil', 'a subtype');
    assert.strictEqual(attributes.items[1].wrapped, 'Untitled Item in paper');
    assert.strictEqual(
      serialized.data.relationships?.cardTheme,
      undefined,
      'a computed link to nothing',
    );
    assert.deepEqual(undefinedReads, []);
  });

  test('gives null for a computed field that fails, and says which it is', async function (assert) {
    let { attributes, failedFields, nulledFields } = await cellsOf(
      'computeds/full.json',
    );
    assert.strictEqual(attributes.broken, null);
    assert.strictEqual(attributes.count, 2);
    assert.deepEqual(
      failedFields.map(({ field }) => field),
      ['broken'],
    );
    assert.deepEqual(nulledFields, []);
  });

  test('names a failed or cyclic field of a list item by its index', async function (assert) {
    let { failedFields, nulledFields } = await computeCardRow(
      inputFor('a.json', card('./list', 'List', { items: [{ n: 1 }, {}] }), {
        'list.gts': `
import { CardDef, FieldDef, field, contains, containsMany } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import { bxl } from '@cardstack/bxl';
class Item extends FieldDef {
  @field n = contains(NumberField);
  @field checked = contains(NumberField, { computeVia: bxl\`if .n == null then (0 | keys) else .n end\` });
}
export class List extends CardDef {
  @field items = containsMany(Item);
  @field a = contains(NumberField, { computeVia: bxl\`.b\` });
  @field b = contains(NumberField, { computeVia: bxl\`.a\` });
}
`,
      }),
    );
    assert.deepEqual(
      failedFields.map(({ field }) => field),
      ['items[1].checked'],
    );
    assert.true(/keys/.test(failedFields[0].error), failedFields[0].error);
    assert.deepEqual(nulledFields, [
      { field: 'a', reason: 'computed-cycle' },
      { field: 'b', reason: 'computed-cycle' },
    ]);
  });

  test("names a field that is null where the JavaScript's catch returns a fallback", async function (assert) {
    let modules = {
      'contact.gts': `
import { CardDef, FieldDef, StringField, field, contains, containsMany } from '@cardstack/base/card-api';
class Address extends FieldDef {
  @field city = contains(StringField);
  @field shout = contains(StringField, {
    computeVia: function (this: Address) { try { return this.city.toUpperCase(); } catch { return 'NOWHERE'; } },
  });
}
export class Contact extends CardDef {
  @field nick = contains(StringField);
  @field addresses = containsMany(Address);
  @field first = contains(StringField, {
    computeVia: function (this: Contact) { try { return this.addresses[0].city; } catch { return 'No city'; } },
  });
  @field either = contains(StringField, {
    computeVia: function (this: Contact) { try { return this.addresses[0].city; } catch { return 'No city for ' + this.nick; } },
  });
}
`,
    };
    let rowOf = (attributes: Record<string, unknown>) =>
      computeCardRow(
        inputFor('a.json', card('./contact', 'Contact', attributes), modules),
      );
    let empty = await rowOf({ addresses: [] });
    assert.deepEqual(empty.nulledFields, [
      { field: 'first', reason: 'fallback-null', fallback: 'No city' },
      { field: 'either', reason: 'fallback-null' },
    ]);
    assert.strictEqual(empty.serialized.data.attributes!.first, null);
    assert.false('first' in empty.searchDoc, 'as for any value it lacks');
    let listed = await rowOf({ addresses: [{ city: 'Oslo' }, { city: null }] });
    assert.deepEqual(listed.nulledFields, [
      {
        field: 'addresses[1].shout',
        reason: 'fallback-null',
        fallback: 'NOWHERE',
      },
    ]);
    assert.strictEqual(listed.searchDoc.first, 'Oslo');
  });

  test('tests the types of stored values as the JavaScript does', async function (assert) {
    let modules = {
      'task.gts': `
import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
import BigIntegerField from '@cardstack/base/big-integer';
import DateField from '@cardstack/base/date';
import NumberField from '@cardstack/base/number';
export class Task extends CardDef {
  @field due = contains(DateField);
  @field size = contains(NumberField);
  @field serial = contains(BigIntegerField);
  @field types = contains(StringField, {
    computeVia: function (this: Task) {
      return [
        this.due instanceof Date ? 'date' : typeof this.due === 'string' ? 'text' : 'none',
        typeof this.size === 'number' ? 'number' : 'none',
        typeof this.serial === 'bigint' ? 'bigint' : 'none',
      ].join(' ');
    },
  });
}
`,
    };
    let rowOf = (attributes: Record<string, unknown>) =>
      computeCardRow(
        inputFor('a.json', card('./task', 'Task', attributes), modules),
      );
    let full = await rowOf({ due: '2026-12-30', size: 0, serial: '10' });
    assert.strictEqual(full.searchDoc.types, 'date number bigint');
    let empty = await rowOf({});
    assert.strictEqual(empty.searchDoc.types, 'none none none');
    assert.deepEqual(empty.undefinedReads, []);
  });

  test('leaves out a computed field that depends on a query', async function (assert) {
    let { attributes } = await cellsOf('computeds/full.json');
    assert.false('similarCount' in attributes);
    assert.false('similarNext' in attributes, 'through another field');
  });

  test('keeps a computed field that names a query but returns before reading it', async function (assert) {
    let modules = {
      'game.gts': `
import { CardDef, StringField, field, contains, linksTo } from '@cardstack/base/card-api';
export class Game extends CardDef {
  @field nick = contains(StringField);
  @field home = linksTo(() => Game, { query: { filter: { eq: { nick: 'Home' } } } });
  @field label = contains(StringField, {
    computeVia: function (this: Game) { return this.nick ?? this.home?.nick ?? null; },
  });
  @field labelAgain = contains(StringField, {
    computeVia: function (this: Game) { return this.label; },
  });
}
`,
    };
    let rowOf = (attributes: Record<string, unknown>) =>
      computeCardRow(
        inputFor('a.json', card('./game', 'Game', attributes), modules),
      );
    let named = await rowOf({ nick: 'Away' });
    let unnamed = await rowOf({});
    for (let name of ['label', 'labelAgain']) {
      assert.strictEqual(named.serialized.data.attributes![name], 'Away', name);
      assert.strictEqual(named.searchDoc[name], 'Away', name);
      assert.false(name in unnamed.serialized.data.attributes!, name);
      assert.false(name in unnamed.searchDoc, name);
    }
  });

  test('leaves out a computed field that names a query and reads a path nothing is known about', async function (assert) {
    let modules = {
      'game.gts': `
import { CardDef, StringField, field, contains, linksTo } from '@cardstack/base/card-api';
export class Game extends CardDef {
  @field nick = contains(StringField);
  @field home = linksTo(() => Game, { query: { filter: { eq: { nick: 'Home' } } } });
  @field place = linksTo(() => Place);
  @field byArea = contains(StringField, {
    computeVia: function (this: Game) { return this.nick ? this.place?.area : this.home?.nick; },
  });
  @field byZone = contains(StringField, {
    computeVia: function (this: Game) { return this.nick ? this.place?.zone : this.home?.nick; },
  });
}
export class Place extends CardDef {
  @field area = makeField();
  @field zone = makeField();
}
`,
    };
    let { serialized, searchDoc } = await computeCardRow(
      inputFor('a.json', card('./game', 'Game', { nick: 'Away' }), modules),
    );
    for (let name of ['byArea', 'byZone']) {
      assert.false(name in serialized.data.attributes!, name);
      assert.false(name in searchDoc, name);
    }
  });

  test('reads a name no type declares as nothing, and as a value where the linked card has such a field', async function (assert) {
    let modules = {
      'slide.gts': `
import { CardDef, FieldDef, StringField, field, contains, linksTo } from '@cardstack/base/card-api';
import { bxl, jq } from '@cardstack/bxl';
export class Slide extends CardDef {
  @field heading = contains(StringField);
  @field next = linksTo(() => Slide);
  @field cardTitle = contains(StringField, {
    computeVia: function (this: Slide) { return this.cardInfo?.title ?? this.heading ?? 'Untitled'; },
  });
  @field onlyUndeclared = contains(StringField, {
    computeVia: function (this: Slide) { return this.cardInfo?.title; },
  });
  @field nextNote = contains(StringField, {
    computeVia: bxl(jq\`.next.note // "none"\`),
  });
}
export class NotedSlide extends Slide {
  @field note = contains(StringField);
}
export class Inner extends FieldDef { @field a = contains(StringField); }
export class GetterInner extends Inner { get deco() { return 'Getter'; } }
export class GetterSlide extends Slide { get note() { return 'Getter'; } }
export class Reader extends Slide {
  @field inner = contains(Inner);
  @field viaLink = contains(StringField, {
    computeVia: function (this: Reader) { return this.next?.note ?? 'none'; },
  });
  @field viaContains = contains(StringField, {
    computeVia: function (this: Reader) { return this.inner?.deco ?? 'none'; },
  });
  @field through = contains(StringField, {
    computeVia: bxl(jq\`.viaLink\`),
  });
}
`,
    };
    let links = linksOf({
      'noted.json': card('./slide', 'NotedSlide', { note: 'Pause' }),
      'plain.json': card('./slide', 'Slide'),
      'getter.json': card('./slide', 'GetterSlide'),
    });
    let rowOf = (attributes: Record<string, unknown>, next: string) =>
      computeCardRow({
        ...inputFor(
          'a.json',
          card('./slide', 'Slide', attributes, { next: link(next) }),
          modules,
        ),
        pass: passOf(links, modules),
      });
    let { serialized, searchDoc, undefinedReads } = await rowOf(
      { heading: 'Intro' },
      './noted',
    );
    assert.strictEqual(serialized.data.attributes!.cardTitle, 'Intro');
    assert.strictEqual(searchDoc.cardTitle, 'Intro');
    assert.strictEqual(serialized.data.attributes!.nextNote, 'Pause');
    assert.deepEqual(undefinedReads, ['onlyUndeclared']);

    let bare = await rowOf({}, './plain');
    assert.strictEqual(bare.serialized.data.attributes!.cardTitle, 'Untitled');
    assert.strictEqual(bare.serialized.data.attributes!.nextNote, 'none');

    // JavaScript reads the getter of the class the value has, which Node can't.
    let readerOf = async (next: string, inner: string) => {
      let { serialized } = await computeCardRow({
        ...inputFor(
          'a.json',
          card(
            './slide',
            'Reader',
            { inner: {} },
            { next: link(next) },
            { inner: { adoptsFrom: { module: './slide', name: inner } } },
          ),
          modules,
        ),
        pass: passOf(links, modules),
      });
      let { viaLink, viaContains, through, nextNote } =
        serialized.data.attributes!;
      return { viaLink, viaContains, through, nextNote };
    };
    assert.deepEqual(await readerOf('./plain', 'Inner'), {
      viaLink: 'none',
      viaContains: 'none',
      through: 'none',
      nextNote: 'none',
    });
    assert.deepEqual(await readerOf('./getter', 'GetterInner'), {
      viaLink: undefined,
      viaContains: undefined,
      through: undefined,
      nextNote: 'none',
    });
  });

  test("leaves out the base realm's computed fields that read one that depends on a query", async function (assert) {
    let { attributes } = await cellsOf('computeds/similar.json');
    for (let name of ['styleName', 'cardTitle', 'themeName', 'shout']) {
      assert.false(name in attributes, name);
    }
    assert.true('cssVariables' in attributes, 'one that reads none');
  });

  test("reads a fallback of the base realm's computed fields only when it is needed", async function (assert) {
    let similar = await cellsOf('computeds/named-similar.json');
    assert.strictEqual(similar.attributes.cardTitle, 'Mine');
    assert.strictEqual(similar.attributes.themeName, 'Mine');
    assert.strictEqual(similar.attributes.cardDescription, 'A style');
    assert.false('styleName' in similar.attributes);

    let selfNamed = await cellsOf('computeds/self-named.json');
    assert.strictEqual(selfNamed.attributes.cardTitle, 'Mine');
    assert.strictEqual(selfNamed.attributes.styleName, 'Mine');
    assert.deepEqual(selfNamed.nulledFields, []);

    let { undefinedReads } = await cellsOf('computeds/named-readers.json');
    assert.deepEqual(undefinedReads, ['next', 'styleName', 'total']);
  });

  test("keeps a null the JavaScript returns, and gives the type's empty value for nothing", async function (assert) {
    let { attributes, undefinedReads } = await cellsOf('computeds/nulls.json');
    assert.strictEqual(attributes.ownFlag, null);
    assert.strictEqual(attributes.ownTags, null);
    assert.strictEqual(attributes.ownDefault, null);
    assert.strictEqual(attributes.ownPassed, null);
    // card-api leaves a null compound value out of the document.
    assert.false('ownPrice' in attributes);
    assert.strictEqual(attributes.ownWithin.label, 'a');
    assert.false('price' in attributes.ownWithin);
    assert.strictEqual(attributes.ownText, null);
    assert.false(attributes.noFlag);
    assert.deepEqual(attributes.noTags, []);
    assert.deepEqual(attributes.noPrice, { amount: null, currency: null });
    assert.deepEqual(undefinedReads, ['noFlag', 'noPrice', 'noTags']);
  });

  test('keeps the type of a value `{ as }` is given, and makes the ones JavaScript builds', async function (assert) {
    let { serialized } = await computeCardRow(inputFor('computeds/built.json'));
    let { attributes, meta } = serialized.data as {
      attributes: Record<string, any>;
      meta: { fields: Record<string, any> };
    };
    assert.strictEqual(attributes.kept.rate, 0.2);
    assert.strictEqual(meta.fields.kept.adoptsFrom.name, 'TaxedMoney');
    assert.strictEqual(attributes.within.price.rate, 0.2);
    assert.deepEqual(attributes.copy, { amount: 5, currency: 'EUR' });
    assert.false('copy' in meta.fields);
    assert.strictEqual(attributes.orPrice.rate, 0.2);
    assert.false('orNull' in attributes);
    assert.deepEqual(attributes.orNothing, { amount: null, currency: null });
    assert.strictEqual(attributes.orNulls, null);
    assert.deepEqual(attributes.ref, {
      module: `${REALM}computeds/spinner`,
      name: 'Spinner',
    });
  });

  test('gives the address of a package component a spec names as a tab does', async function (assert) {
    let { attributes } = await cellsOf('computeds/component-spec.json');
    assert.strictEqual(
      attributes.moduleHref,
      'https://packages/@cardstack/boxel-ui/components',
    );
  });

  test('tells an undefined from a null of the JavaScript through loops', async function (assert) {
    let { attributes, undefinedReads } = await cellsOf('computeds/loops.json');
    for (let name of ['unassigned', 'lastOfTwo', 'pushed', 'spread', 'each']) {
      assert.false(attributes[name], name);
      assert.notStrictEqual(attributes[name], null, name);
    }
    for (let name of ['ownFound', 'ownOfTwo', 'ownPushed']) {
      assert.strictEqual(attributes[name], null, name);
    }
    assert.deepEqual(undefinedReads, [
      'each',
      'lastOfTwo',
      'ownFound',
      'pushed',
      'spread',
      'sum',
      'unassigned',
    ]);
  });

  test('gives an invalid date for one made from an unset field', async function (assert) {
    let undated = await cellsOf('computeds/undated.json');
    assert.true(Number.isNaN(undated.attributes.year));
    assert.false(undated.attributes.isPast);
    assert.deepEqual(undated.undefinedReads, ['isPast', 'year']);

    let nullDate = await cellsOf('computeds/null-date.json');
    assert.strictEqual(nullDate.attributes.year, 1970);
    assert.true(nullDate.attributes.isPast);
    assert.deepEqual(nullDate.undefinedReads, []);
  });

  // The browser can't index such a card, so there is no row to compare with.
  test('fails a field whose date JavaScript could not write', async function (assert) {
    let { serialized, failedFields } = await computeCardRow(
      inputFor('a.json', card('./dates', 'Dates'), {
        'dates.gts': `
import { CardDef, FieldDef, StringField, field, contains, containsMany } from '@cardstack/base/card-api';
import DateField from '@cardstack/base/date';
import DateTimeField from '@cardstack/base/datetime';
class Slot extends FieldDef {
  @field at = contains(DateTimeField);
}
export class Dates extends CardDef {
  @field start = contains(DateTimeField);
  @field day = contains(DateField, {
    computeVia: function (this: Dates) { return new Date(this.start); },
  });
  @field time = contains(DateTimeField, {
    computeVia: function (this: Dates) { return new Date(this.start); },
  });
  @field times = containsMany(DateTimeField, {
    computeVia: function (this: Dates) { return [new Date(this.start)]; },
  });
  @field slot = contains(Slot, {
    computeVia: function (this: Dates) { return new Slot({ at: new Date(this.start) }); },
  });
  @field text = contains(StringField, {
    computeVia: function (this: Dates) { return new Date(this.start).toISOString(); },
  });
}
`,
      }),
    );
    assert.deepEqual(failedFields.map(({ field }) => field).sort(), [
      'day',
      'slot',
      'text',
      'time',
      'times',
    ]);
    let { day, time, times, text } = serialized.data.attributes!;
    assert.deepEqual([day, time, times, text], [null, null, null, null]);
  });

  // The codemod's helper has `null` where the evaluator's has `js_null`.
  test('keeps a null returned by a function whose BXL helper the module has too', async function (assert) {
    let { serialized } = await computeCardRow(
      inputFor('a.json', card('./flags', 'Flags'), {
        'flags.gts': `
import { CardDef, field, contains } from '@cardstack/base/card-api';
import BooleanField from '@cardstack/base/boolean';
import { bxl, jq } from '@cardstack/bxl';
function noneOf(on: boolean) { return on ? true : null; }
export const helper_noneOf = jq\`def helper_noneOf($on): if js_truthy($on) then true else null end;\`;
export class Flags extends CardDef {
  @field on = contains(BooleanField);
  @field authored = contains(BooleanField, {
    computeVia: bxl.with({ helper_noneOf })(jq\`helper_noneOf(.on)\`),
  });
  @field translated = contains(BooleanField, {
    computeVia: function (this: Flags) { return noneOf(this.on); },
  });
}
`,
      }),
    );
    let { authored, translated } = serialized.data.attributes!;
    assert.strictEqual(authored, null);
    assert.strictEqual(translated, null);
  });

  test("writes only a theme's stored fields as CSS variables", async function (assert) {
    let { attributes } = await cellsOf('computeds/branded.json');
    assert.true(/--extra: 1px/.test(attributes.cssVariables));
    assert.true(
      /--theme-heading-font-size: 2rem/.test(attributes.cssVariables),
    );
    assert.false(/brand|note/.test(attributes.cssVariables));
  });

  test('writes CSS variables in the order their fields are declared', async function (assert) {
    let { attributes } = await cellsOf('brands/ordered.json');
    let names = [
      ...attributes.cssVariables
        .split('.dark')[0]
        .matchAll(/^\s*(--[\w-]+):/gm),
    ].map(([, name]) => name);
    let expected = [
      '--brand-primary',
      '--brand-dark',
      '--theme-heading-font-family',
      '--theme-heading-font-size',
      '--theme-body-font-family',
    ];
    assert.deepEqual(
      names.filter((name) => expected.includes(name)),
      expected,
    );
  });

  test('writes the CSS variables of the fields a subclass adds first', async function (assert) {
    let modules = {
      'quoting.gts': `
import { field, contains } from '@cardstack/base/card-api';
import StructuredTheme from '@cardstack/base/structured-theme';
import { ThemeTypographyField } from '@cardstack/base/structured-theme-variables';
import TypographyField from '@cardstack/base/typography';
class Type extends ThemeTypographyField {
  @field quote = contains(TypographyField);
}
export class Quoting extends StructuredTheme {
  @field typography = contains(Type);
}
`,
    };
    let style = { fontFamily: 'Inter' };
    let { serialized } = await computeCardRow(
      inputFor(
        'a.json',
        card('./quoting', 'Quoting', {
          typography: { body: style, heading: style, quote: style },
        }),
        modules,
      ),
    );
    assert.deepEqual(
      String(serialized.data.attributes!.cssVariables)
        .split('.dark')[0]
        .match(/--theme-\w+-font-family/g),
      [
        '--theme-quote-font-family',
        '--theme-heading-font-family',
        '--theme-body-font-family',
      ],
    );
  });

  test("titles a card by its name, or by its type's", async function (assert) {
    let title = async (file: string) =>
      (await cellsOf(file)).attributes.cardTitle;
    assert.strictEqual(await title('computeds/named.json'), ' Mine ');
    assert.strictEqual(await title('computeds/blank.json'), 'Untitled Card');
    assert.strictEqual(await title('computeds/nameless.json'), 'Untitled Card');
    assert.strictEqual(await title('people/ann.json'), 'Untitled Person');
  });

  test('reports the fields that read a translated one an undefined changed', async function (assert) {
    let { undefinedReads } = await cellsOf('computeds/readers.json');
    assert.deepEqual(undefinedReads, [
      '_title',
      'cardTitle',
      'next',
      'styleName',
      'themeName',
      'total',
    ]);
  });

  test('reports the translated fields whose value an undefined reached', async function (assert) {
    let { undefinedReads } = await cellsOf('computeds/undefined.json');
    assert.deepEqual(undefinedReads, [
      '_title',
      'cardTitle',
      'discounted',
      'first.total',
      'items.total',
    ]);
  });

  test('lists the fields CSS variables come from in the order the base realm declares them', async function (assert) {
    let context = contextFor(REALM, {});
    for (let [module, name, listed] of [
      [
        'structured-theme-variables',
        'ThemeTypographyField',
        themeTypographyFields,
      ],
      ['typography', 'TypographyField', typographyFields],
      [
        'brand-functional-palette',
        'BrandFunctionalPalette',
        brandFunctionalPaletteFields,
      ],
      ['brand-logo', 'BrandLogo', brandLogoFields],
    ] as const) {
      let { ir } = (await context.lookupModule(
        rri(`@cardstack/base/${module}`),
      )) as ModuleSource;
      let declared = ir.classes.find(({ exportedAs, local }) =>
        [exportedAs, local].includes(name),
      )!;
      assert.deepEqual(
        declared.fields.map((field) => field.name),
        listed,
        name,
      );
    }
  });

  test('has every computed field of the base realm', async function (assert) {
    let missing = new Set<string>();
    let context = contextFor(REALM, {});
    for (let file of baseModulesWithComputeds()) {
      let source = await context.lookupModule(
        rri(`@cardstack/base/${file.replace(/\.gts$/, '')}`),
      );
      let resolved = await resolveModuleDefinitions(
        source as ModuleSource,
        context,
      );
      for (let entry of Object.values(
        'definitions' in resolved ? resolved.definitions : {},
      )) {
        if ('error' in entry) {
          continue;
        }
        let { fields, fieldDefs } = entry.definition;
        for (let [name, id] of Object.entries(fields)) {
          let { computedBy } = fieldDefs[id];
          if (computedBy && !baseComputed(computedBy, name)) {
            missing.add(`${internalKeyOf(computedBy)} ${name}`);
          }
        }
      }
    }
    assert.deepEqual([...missing], []);
  });

  test('lists what every computed field of the base realm reads', async function (assert) {
    let context = contextFor(REALM, {});
    let definitions = new Map<string, ResolvedDefinition>();
    let computeds: { definition: ResolvedDefinition; name: string }[] = [];
    // Every compound and linked type is resolved ahead, since the
    // implementations are synchronous.
    let pending: CodeRef[] = [];
    for (let file of baseModulesWithComputeds()) {
      let module = rri(`@cardstack/base/${file.replace(/\.gts$/, '')}`);
      let resolved = await resolveModuleDefinitions(
        (await context.lookupModule(module)) as ModuleSource,
        context,
      );
      for (let entry of Object.values(
        'definitions' in resolved ? resolved.definitions : {},
      )) {
        if ('definition' in entry) {
          pending.push(entry.definition.codeRef);
        }
      }
    }
    for (let ref of pending) {
      let key = internalKeyOf(ref);
      if (definitions.has(key)) {
        continue;
      }
      let resolved = await resolveDefinition(ref, context);
      if (!resolved || !('definition' in resolved)) {
        continue;
      }
      let { definition } = resolved;
      definitions.set(key, definition);
      for (let [name, id] of Object.entries(definition.fields)) {
        let { computedBy, isPrimitive, fieldOrCard } = definition.fieldDefs[id];
        if (computedBy && internalKeyOf(computedBy) === key) {
          computeds.push({ definition, name });
        }
        if (!isPrimitive && !('type' in fieldOrCard)) {
          pending.push(fieldOrCard);
        }
      }
    }

    // Stands in for a card or value, noting each path read of it and which of
    // those hold a link. Every field has a value but the primitives and links
    // that are `absent`: a compound value is never missing.
    function standIn(
      definition: ResolvedDefinition | undefined,
      at: string,
      absent: (path: string) => boolean,
      mode: string,
      reads: Map<string, { isLink: boolean }>,
    ): unknown {
      let { fields = {}, fieldDefs = {} } = definition ?? {};
      return new Proxy(
        {},
        {
          get(_target, name) {
            if (name === Symbol.for('cardstack.getFields')) {
              return () =>
                Object.fromEntries(
                  Object.entries(fields).filter(
                    ([, id]) => !fieldDefs[id].isComputed,
                  ),
                );
            }
            if (typeof name !== 'string' || !Object.hasOwn(fields, name)) {
              return undefined;
            }
            let path = `${at}${name}`;
            let field = fieldDefs[fields[name]];
            let isLink = field.type.startsWith('linksTo');
            reads.set(path, { isLink });
            if ((isLink || field.isPrimitive) && absent(path)) {
              return undefined;
            }
            let key = internalKeyOf(field.fieldOrCard);
            let value =
              name === 'inclusionMode'
                ? mode
                : !field.isPrimitive
                  ? standIn(
                      definitions.get(key),
                      `${path}.`,
                      absent,
                      mode,
                      reads,
                    )
                  : /number/i.test(key)
                    ? 1234.5
                    : /code-ref/.test(key)
                      ? { module: 'https://a.test/b', name: 'c' }
                      : '## text';
            return field.type.endsWith('Many') ? [value] : value;
          },
        },
      );
    }

    let unlisted = new Set<string>();
    let reached = new Set<string>();
    for (let { definition, name } of computeds) {
      let listed = baseComputedReads(definition.codeRef, name);
      let label = `${internalKeyOf(definition.codeRef)} ${name}`;
      if (!listed) {
        unlisted.add(label);
        continue;
      }
      let reads = new Map<string, { isLink: boolean }>();
      let run = (absent: (path: string) => boolean, mode = 'full') =>
        baseComputed(definition.codeRef, name)!(
          standIn(definition, '', absent, mode, reads),
          {
            displayName: 'Name',
            base: 'https://a.test/card',
            meta: undefined,
            resolveURL: (reference, base) => new URL(reference, base),
          },
        );
      run(() => false);
      run(() => false, 'essential');
      let whenPresent = [...reads.keys()];
      // Each absent in turn, then all but what leads to others, for what is
      // read only when something else is missing.
      for (let missing of whenPresent) {
        run((path) => path === missing);
      }
      run((path) => !whenPresent.some((p) => p.startsWith(`${path}.`)));
      for (let path of reads.keys()) {
        let isListed = listed.some((entry) => {
          if (entry === path || entry.startsWith(`${path}.`)) {
            return true;
          }
          // A path to a compound value stands for the fields in it, but not
          // for what is behind a link.
          let links = [...reads].filter(
            ([link, { isLink }]) =>
              isLink && link.length >= entry.length && path.startsWith(link),
          );
          return path.startsWith(`${entry}.`) && links.length === 0;
        });
        if (!isListed) {
          unlisted.add(`${label}: ${path}`);
        }
        if (path.includes('.')) {
          reached.add(path);
        }
      }
    }
    assert.deepEqual([...unlisted], []);
    for (let path of [
      'cardInfo.theme',
      'relatedSkills.skill.instructions',
      'brandImageAttachments.image.url',
    ]) {
      assert.true(reached.has(path), `the check saw ${path} read`);
    }
  });

  test('reads computed fields one and two links away', async function (assert) {
    let { attributes, nulledFields, failedFields } =
      await linkedRowOf('projects/one.json');
    assert.strictEqual(attributes.teamName, 'Core');
    assert.strictEqual(
      attributes.teamTitle,
      'Core team',
      "a linked card's base field",
    );
    assert.deepEqual(attributes.memberNicks, ['Ann', 'Bob']);
    assert.strictEqual(attributes.leadNick, 'Ann', 'two links away');
    assert.strictEqual(attributes.viaTeam, 'Ann', "through the target's own");
    assert.strictEqual(
      attributes.leadTitle,
      'Untitled Person',
      'a translation',
    );
    assert.deepEqual(
      attributes.roles.map((role: any) => role.holderNick),
      ['Bob', null],
      'from a compound value',
    );
    assert.deepEqual([...nulledFields, ...failedFields], []);
  });

  test('reads a missing or broken target as null, and its own type name otherwise', async function (assert) {
    let two = await linkedRowOf('projects/two.json');
    assert.strictEqual(two.attributes.teamTitle, 'Untitled Team', 'inherited');
    assert.strictEqual(two.attributes.teamName, null);
    assert.strictEqual(two.attributes.leadNick, null, 'a lead with no file');
    assert.strictEqual(two.attributes.viaTeam, null);
    assert.deepEqual(two.attributes.memberNicks, [null, 'Ann']);

    let broken = await linkedRowOf(
      'projects/one.json',
      passOf(linksOf(CARDS, { 'teams/core': 'error' })),
    );
    assert.strictEqual(broken.attributes.teamName, null);
    assert.strictEqual(broken.attributes.teamTitle, null);
    assert.strictEqual(broken.attributes.leadNick, null);
    assert.deepEqual(broken.attributes.memberNicks, ['Ann', 'Bob']);
    assert.deepEqual(broken.failedFields, [], 'a broken link is no failure');
  });

  test('every target a formula reads joins the index deps, found or not', async function (assert) {
    let graph = new ModuleGraph({
      ...contextFor(REALM, MODULES),
      iconsURL: ICONS_URL,
    });
    let depsOf = async (file: string, pass = passOf()) => {
      let row = await linkedRowOf(file, pass);
      let { deps } = await computeCardDeps(
        inputFor(file),
        row.linkedReads,
        graph,
      );
      return deps.filter((dep) => dep.endsWith('.json'));
    };
    assert.deepEqual(await depsOf('projects/two.json'), [
      `${REALM}people/ann.json`,
      `${REALM}people/nobody.json`,
      `${REALM}teams/unnamed.json`,
    ]);
    assert.deepEqual(
      await depsOf(
        'teams/core.json',
        passOf(linksOf(CARDS, { 'people/ann': 'error' })),
      ),
      [`${REALM}people/ann.json`],
      'a broken target',
    );
    assert.deepEqual(await depsOf('projects/none.json'), [
      `${REALM}teams/none.json`,
    ]);
    for (let file of Object.keys(LINKED_READS)) {
      let { linkedReads } = await linkedRowOf(file);
      assert.deepEqual(
        linkedReads.map(({ id }) => id.replace(REALM, '')).sort(),
        [...LINKED_READS[file]].sort(),
        file,
      );
    }
  });

  test('reads each linked card once in a pass, and keeps its computed values for the next card', async function (assert) {
    let links = linksOf();
    let pass = passOf(links);
    let first = await linkedRowOf('projects/one.json', pass);
    let asked = [...links.asked];
    let { memoHits } = pass.stats();
    assert.deepEqual(
      [...new Set(asked)].sort(),
      [...asked].sort(),
      'no target is read twice',
    );

    let again = await linkedRowOf(
      'projects/again.json',
      pass,
      CARDS['projects/one.json'],
    );
    assert.deepEqual(links.asked, asked, 'nothing read again');
    assert.true(pass.stats().memoHits > memoHits, 'memo hits');
    assert.deepEqual(again.attributes, first.attributes);
    assert.deepEqual(
      again.linkedReads.map(({ id }) => id).sort(),
      first.linkedReads.map(({ id }) => id).sort(),
      'a memo hit still names what the value was read from',
    );

    // A card the pass read as a target, computed in turn.
    let core = await linkedRowOf('teams/core.json', pass);
    assert.strictEqual(core.attributes.leadNick, 'Ann');
    assert.deepEqual(links.asked, asked);
  });

  test('nulls a computed field whose reads come back to it through links', async function (assert) {
    let modules = {
      'ring.gts': `
import { CardDef, StringField, field, contains, linksTo } from '@cardstack/base/card-api';
import { bxl } from '@cardstack/bxl';
export class Ring extends CardDef {
  @field label = contains(StringField);
  @field next = linksTo(() => Ring);
  @field echo = contains(StringField, { computeVia: bxl\`.next.echo\` });
  @field nextLabel = contains(StringField, { computeVia: bxl\`.next.label\` });
}
`,
    };
    let cards = {
      'rings/a.json': card(
        '../ring',
        'Ring',
        { label: 'A' },
        {
          next: link('./b'),
        },
      ),
      'rings/b.json': card(
        '../ring',
        'Ring',
        { label: 'B' },
        {
          next: link('./a'),
        },
      ),
    };
    let pass = passOf(linksOf(cards), modules);
    let a = await linkedRowOf(
      'rings/a.json',
      pass,
      cards['rings/a.json'],
      modules,
    );
    assert.strictEqual(a.attributes.echo, null);
    assert.deepEqual(a.nulledFields, [
      { field: 'echo', reason: 'computed-cycle' },
    ]);
    assert.strictEqual(
      a.attributes.nextLabel,
      'B',
      'a link cycle is no computed one',
    );

    let b = await linkedRowOf(
      'rings/b.json',
      pass,
      cards['rings/b.json'],
      modules,
    );
    assert.strictEqual(b.attributes.echo, null, 'from the memo');
    assert.deepEqual(b.nulledFields, [
      { field: 'echo', reason: 'computed-cycle' },
    ]);
  });

  test('reads a target whose file changed since its row was built as broken, and names it', async function (assert) {
    let { attributes, supersededReads } = await linkedRowOf(
      'projects/one.json',
      passOf(linksOf(CARDS, { 'teams/core': 'superseded' })),
    );
    assert.strictEqual(attributes.teamName, null);
    assert.deepEqual(supersededReads, [`${REALM}teams/core`]);
  });

  test('a type whose build failed is built again for the next card in the pass, rather than handed out half built', async function (assert) {
    let pass = passOf();
    let input = inputFor('projects/none.json');
    // The project holds no roles, so only its type's build looks up the type
    // of a role, and that lookup fails once.
    let failed = false;
    await assert.rejects(
      computeCardRow({
        ...input,
        pass,
        lookupDefinition: async (codeRef) => {
          if (!failed && /Role|roles/.test(JSON.stringify(codeRef))) {
            failed = true;
            throw new Error('no roles');
          }
          return await input.lookupDefinition(codeRef);
        },
      }),
      /no roles/,
    );
    let { attributes } = await linkedRowOf('projects/two.json', pass);
    let fresh = await linkedRowOf('projects/two.json');
    assert.deepEqual(attributes, fresh.attributes);
  });

  test("computes a skill set's sections from the skills it links to", async function (assert) {
    let { attributes, linkedReads } = await linkedRowOf('skills/set.json');
    let instructions = attributes.instructions as string;
    assert.ok(instructions.startsWith('# Front\n\nWelcome.\n\n'));
    assert.ok(instructions.endsWith('## Back\n\nBye.'));
    assert.ok(
      instructions.includes(
        `id="skill-divider-0" data-card-url="${REALM}skills/basics"`,
      ),
      'a divider links to its skill',
    );
    assert.ok(
      instructions.includes('<div class="skill-divider" id="skill-divider-3">'),
      'a missing skill has a divider without a link',
    );
    assert.ok(
      instructions.includes('📖 Contains: setup steps'),
      'a summary shows in its divider',
    );
    // The essential section stops at the marker, and every section's top
    // heading is level two.
    let essential = instructions.slice(
      instructions.indexOf('id="skill-divider-1"'),
      instructions.indexOf('id="skill-divider-2"'),
    );
    assert.ok(essential.includes('## Start\n\nRead this first.'));
    assert.ok(essential.includes('### Setup\n\nInstall.'));
    assert.false(essential.includes('Advanced'));
    let toc = (items: unknown) =>
      (items as { level: number; text: string; badge?: string | null }[]).map(
        ({ level, text, badge }) => [level, text, badge ?? null],
      );
    assert.deepEqual(toc(attributes.contentToc), [
      [2, 'Basics', '1'],
      [3, 'Start', null],
      [4, 'Setup', null],
      [4, 'Advanced', null],
      [2, 'Basics', '2'],
      [3, 'Start', null],
      [4, 'Setup', null],
      [2, 'Notes, briefly', '3'],
      [2, 'Untitled Skill', '4'],
    ]);
    // The toc takes only second- and third-level headings.
    assert.deepEqual(toc(attributes.frontMatterToc), []);
    assert.deepEqual(toc(attributes.backMatterToc), [[2, 'Back', null]]);
    assert.ok(
      (attributes.tableOfContents as string).includes('Notes, briefly'),
      'the table of contents names each section',
    );
    assert.deepEqual(
      linkedReads.map(({ id }) => id.replace(REALM, '')),
      ['skills/basics', 'skills/notes', 'skills/missing'],
    );
  });

  test("computes a linked card's base computed fields", async function (assert) {
    let cards = {
      'readers/one.json': card(
        '../reader',
        'Reader',
        {},
        {
          set: link('../skills/set'),
        },
      ),
    };
    let modules = {
      'reader.gts': `
import { CardDef, StringField, field, contains, linksTo } from '@cardstack/base/card-api';
import { SkillSet } from '@cardstack/base/skill-set';
import { bxl } from '@cardstack/bxl';
export class Reader extends CardDef {
  @field set = linksTo(() => SkillSet);
  @field setTitle = contains(StringField, { computeVia: bxl\`.set.cardTitle\` });
  @field firstTopic = contains(StringField, { computeVia: bxl\`.set.relatedSkills[0].topicName\` });
}
`,
    };
    let { attributes, failedFields } = await linkedRowOf(
      'readers/one.json',
      passOf(linksOf({ ...CARDS, ...cards }), modules),
      cards['readers/one.json'],
      modules,
    );
    assert.deepEqual(failedFields, []);
    assert.strictEqual(attributes.setTitle, 'The set');
    assert.strictEqual(attributes.firstTopic, 'Basics');
  });

  test('expands the links its searchable routes name, by the fields of the types they declare', async function (assert) {
    let { searchDoc } = await linkedRowOf('trips/loop.json');
    let north = searchDoc.start as Record<string, any>;
    assert.strictEqual(north.id, `${REALM}stops/north`);
    assert.strictEqual(north.label, 'North');
    assert.strictEqual(north.cost, 10, "a target's computed field");
    assert.strictEqual(north.ref, `${REALM}person/Person`);
    assert.deepEqual(
      north.price,
      { amount: 5 },
      "a compound value's subtype adds no fields",
    );
    assert.deepEqual(
      north.host,
      { id: `${REALM}people/ann` },
      "a target's own annotation is not followed",
    );
    assert.strictEqual(north.leg.guide.nick, 'Bob', 'through a compound value');
    assert.false('peers' in north, 'a query field');
    assert.false('peerCount' in north, 'a field that reads one');

    let south = north.next;
    assert.strictEqual(south.id, `${REALM}stops/south`, 'two links away');
    assert.false('depth' in south, "a subtype's own field");
    assert.false('pilot' in south, "a subtype's own link");
    assert.strictEqual(
      south.label,
      'Harbor of 7',
      "a subtype's version of a field",
    );
    assert.deepEqual(
      south.next,
      { id: `${REALM}stops/north` },
      'a card met again on the path',
    );
  });

  test('writes the id of a link that no route names, or whose target is broken', async function (assert) {
    let { searchDoc } = await linkedRowOf('trips/loop.json');
    let stops = searchDoc.stops as Record<string, any>[];
    assert.deepEqual(searchDoc.end, { id: `${REALM}stops/south` });
    assert.deepEqual(searchDoc.others, [
      { id: `${REALM}stops/north` },
      { id: `${REALM}stops/lost` },
    ]);
    assert.strictEqual(stops.length, 3, 'an empty slot is left out');
    assert.strictEqual(stops[0].label, 'Harbor of 7');
    assert.deepEqual(stops[0].next, { id: `${REALM}stops/north` });
    assert.deepEqual(stops[1], { id: `${REALM}stops/gone` });
    assert.strictEqual(stops[2].label, 'Alone');
    assert.deepEqual(
      (searchDoc.legs as Record<string, any>[]).map(({ guide }) =>
        guide && 'nick' in guide ? guide.nick : guide,
      ),
      ['Ann', { id: `${REALM}people/nobody` }, null],
    );
    assert.strictEqual((searchDoc.last as any).label, 'Harbor of 7');
  });

  test('writes null for a stored link that a subtype computes, without following it', async function (assert) {
    let { searchDoc, linkedReads } = await linkedRowOf('bookings/led.json');
    let tour = searchDoc.tour as Record<string, any>;
    assert.strictEqual(tour.id, `${REALM}tours/led`);
    assert.strictEqual(tour.owner, null);
    assert.strictEqual(tour.crew, null);
    assert.deepEqual(
      searchDoc.leg,
      { label: 'led', guide: null, guideNick: 'Bob' },
      'in a compound value of the card itself',
    );
    assert.deepEqual(
      linkedReads.map(({ id }) => id.replace(REALM, '')).sort(),
      ['people/bob', 'tours/led'],
    );
  });

  test('gives a card the same row whichever cards the pass computed before it', async function (assert) {
    for (let status of [undefined, 'error', 'superseded'] as const) {
      for (let [file, target] of [
        ['trips/loop.json', 'stops/north'],
        ['stops/north.json', 'people/ann'],
        ['projects/one.json', 'teams/core'],
        ['trips/loop.json', 'stops/lost'],
      ]) {
        let cards: typeof CARDS = {
          ...CARDS,
          'stops/lost.json': card('../trips', 'Stop', { label: 'Lost' }),
        };
        let pass = () => passOf(linksOf(cards, status && { [target]: status }));
        let first = await linkedRowOf(file, pass());
        let shared = pass();
        await linkedRowOf(`${target}.json`, shared, cards[`${target}.json`]);
        assert.deepEqual(
          await linkedRowOf(file, shared),
          first,
          `${file} after ${target}, ${status ?? 'found'}`,
        );
      }
    }
    let { searchDoc, supersededReads } = await linkedRowOf(
      'trips/loop.json',
      passOf(linksOf(CARDS, { 'stops/north': 'superseded' })),
    );
    assert.deepEqual(searchDoc.start, { id: `${REALM}stops/north` });
    assert.deepEqual(supersededReads, [`${REALM}stops/north`]);
  });

  test('a card whose own row is broken still reads itself through its links', async function (assert) {
    let modules = {
      'ring.gts': `
import { CardDef, StringField, field, contains, linksTo } from '@cardstack/base/card-api';
import { bxl } from '@cardstack/bxl';
export class Ring extends CardDef {
  @field label = contains(StringField);
  @field next = linksTo(() => Ring);
  @field nextLabel = contains(StringField, { computeVia: bxl\`.next.label\` });
  @field round = contains(StringField, { computeVia: bxl\`.next.nextLabel\` });
}
`,
    };
    let cards = {
      'rings/a.json': card(
        '../ring',
        'Ring',
        { label: 'A' },
        { next: link('./b') },
      ),
      'rings/b.json': card(
        '../ring',
        'Ring',
        { label: 'B' },
        { next: link('./a') },
      ),
    };
    for (let order of [
      ['rings/a.json', 'rings/b.json'],
      ['rings/b.json', 'rings/a.json'],
    ] as (keyof typeof cards)[][]) {
      let pass = passOf(linksOf(cards, { 'rings/a': 'error' }), modules);
      let rows: Record<string, Awaited<ReturnType<typeof linkedRowOf>>> = {};
      for (let file of order) {
        rows[file] = await linkedRowOf(file, pass, cards[file], modules);
      }
      let a = rows['rings/a.json'];
      assert.strictEqual(a.attributes.nextLabel, 'B');
      assert.strictEqual(a.attributes.round, 'A', `${order[0]} first`);
      assert.deepEqual(a.brokenLinks, []);
      let b = rows['rings/b.json'];
      assert.strictEqual(b.attributes.nextLabel, null);
      assert.deepEqual(b.brokenLinks, [
        { fieldName: 'next', reference: `${REALM}rings/a`, kind: 'error' },
      ]);
      assert.deepEqual(
        b.errorRowReads,
        [{ id: `${REALM}rings/a`, fields: ['nextLabel', 'round'] }],
        'with the fields that read it',
      );
    }
  });

  test('writes null for an empty field and leaves out one with no value', async function (assert) {
    let { searchDoc } = await linkedRowOf('trips/empty.json');
    assert.strictEqual(searchDoc.start, null);
    assert.strictEqual(searchDoc.stops, null);
    assert.strictEqual(searchDoc.legs, null);
    assert.false('match' in searchDoc);
    assert.strictEqual(searchDoc._cardType, 'Trip');
    assert.strictEqual(searchDoc._title, 'Untitled Card');
    let nulls = await linkedRowOf('orders/null.json');
    assert.strictEqual(nulls.searchDoc.title, null, 'a null in the file');
    assert.false(
      'title' in (await linkedRowOf('orders/absent.json')).searchDoc,
    );
    assert.false(
      'cardDescription' in searchDoc,
      'a computed field that is undefined in JavaScript',
    );
    assert.strictEqual(nulls.searchDoc.names, null);
  });

  test('keeps the whole JSON of a field whose serializer says so, and drops other JSON', async function (assert) {
    let { searchDoc } = await linkedRowOf('trips/loop.json');
    assert.deepEqual(searchDoc.match, {
      slug: ':slug',
      nested: [1, null, { a: 'b' }],
    });
    let order = await linkedRowOf('orders/full.json');
    assert.strictEqual(order.searchDoc.json, null);
  });

  test("a link in a value taken from another card is relative to that card's file", async function (assert) {
    let { searchDoc, serialized } = await linkedRowOf(
      'trips/long/borrower.json',
    );
    let borrowed = searchDoc.borrowed as Record<string, any>;
    assert.strictEqual(borrowed.guideNick, 'Bob');
    assert.deepEqual(borrowed.guide, { id: `${REALM}people/bob` });
    assert.deepEqual(
      serialized.data.relationships?.['borrowed.guide'],
      link('../../people/bob'),
    );
  });

  test('every target a searchable route leads to joins the reads, and no other that is found does', async function (assert) {
    let readsOf = async (file: string) => {
      let { linkedReads, linkChecks } = await linkedRowOf(file);
      let unread = linkChecks.map(({ id }) => id);
      return linkedReads
        .filter(({ id }) => !unread.includes(id))
        .map(({ id }) => id.replace(REALM, ''))
        .sort();
    };
    assert.deepEqual(await readsOf('trips/loop.json'), [
      'images/hero.svg',
      'people/ann',
      'people/bob',
      'people/gone',
      'people/nobody',
      'stops/alone',
      'stops/gone',
      'stops/north',
      'stops/south',
    ]);
    assert.deepEqual(
      await readsOf('trips/spelled.json'),
      ['people/ann', 'people/bob', 'stops/north', 'stops/south'],
      'by the id a target has for itself, however a link spells it',
    );
  });

  test('lists every broken link in the card, and those its reads met in linked cards', async function (assert) {
    let brokenOf = async (file: string, links = linksOf()) =>
      (await linkedRowOf(file, passOf(links))).brokenLinks
        .map(({ fieldName, reference, kind }) => [
          fieldName,
          reference.replace(REALM, ''),
          kind,
        ])
        .sort();
    assert.deepEqual(
      await brokenOf('stops/alone.json'),
      [
        ['host', 'people/gone', 'not-found'],
        ['next', 'stops/gone', 'not-found'],
      ],
      'one that nothing reads included',
    );
    assert.deepEqual(await brokenOf('trips/broken.json'), [
      ['host', 'people/gone', 'not-found'],
      ['next', 'stops/gone', 'not-found'],
      ['photo', 'images/none.svg', 'not-found'],
    ]);
    assert.deepEqual(
      await brokenOf('bookings/led.json'),
      [],
      "not a linked card's that nothing reads",
    );
  });

  test('names the links the search doc does not expand', async function (assert) {
    let { unexpandedLinks } = await linkedRowOf('trips/loop.json');
    for (let path of ['end', 'others[1]', 'stops[1]', 'legs[1].guide']) {
      assert.true(unexpandedLinks.includes(path), path);
    }
    assert.false(unexpandedLinks.includes('start'), 'an expanded one');
    assert.false(unexpandedLinks.some((path) => path.startsWith('match')));
  });

  test('checks a link nothing reads without reading its target', async function (assert) {
    let links = linksOf(CARDS, { 'stops/lost': 'error' });
    let { brokenLinks, linkedReads, linkChecks, errorRowReads } =
      await linkedRowOf('trips/loop.json', passOf(links));
    assert.deepEqual(
      brokenLinks.filter(({ fieldName }) => fieldName === 'others'),
      [{ fieldName: 'others', reference: `${REALM}stops/lost`, kind: 'error' }],
    );
    assert.false(links.asked.includes(`${REALM}stops/lost`));
    assert.strictEqual(links.checked.length, 1, 'all such links together');
    assert.deepEqual(errorRowReads, []);
    assert.deepEqual(
      linkChecks.find(({ id }) => id === `${REALM}stops/lost`),
      { id: `${REALM}stops/lost`, status: 'error', reason: 'error-row' },
      'with the reason it is broken',
    );
    // The row lists each broken one, so mending it has to index the card again.
    let broken = linkChecks.filter(({ status }) => status !== 'found');
    for (let { id } of broken) {
      let read = linkedReads.find((read) => read.id === id);
      assert.ok(read, `${id} joins the deps`);
      assert.false('resource' in read!, `${id} has nothing read from it`);
    }
    let found = await linkedRowOf('bookings/led.json');
    for (let { id, status } of found.linkChecks) {
      assert.strictEqual(
        found.linkedReads.some((read) => read.id === id),
        status !== 'found',
        `${id} is ${status}`,
      );
    }
  });

  test('a failed evaluation leaves no read running', async function (assert) {
    // Formulas read some of these, and only the search doc's walk the others.
    let all = linksOf();
    await linkedRowOf('trips/loop.json', passOf(all));
    for (let failing of new Set(all.asked)) {
      let links = linksOf();
      let read = links.read.bind(links);
      let running = 0;
      links.read = async (id) => {
        running++;
        try {
          if (id === failing) {
            throw new Error('the read failed');
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
          return await read(id);
        } finally {
          running--;
        }
      };
      await assert.rejects(
        linkedRowOf('trips/loop.json', passOf(links)),
        /the read failed/,
      );
      assert.strictEqual(running, 0, failing);
    }
  });

  module('parity with the row a tab builds', function (hooks) {
    let dbAdapter: PgAdapter;
    let virtualNetwork: VirtualNetwork;

    setupPermissionedRealmCached(hooks, {
      realmURL: new URL(REALM),
      permissions: { '*': ['read'] },
      fileSystem: {
        ...MODULES,
        ...(CARDS as Record<string, any>),
        ...FILES,
      },
      onRealmSetup(args) {
        dbAdapter = args.dbAdapter;
        virtualNetwork = args.virtualNetwork;
      },
    });

    test('every card in a fixture realm', async function (assert) {
      let rows = (await dbAdapter.execute(
        `SELECT url, pristine_doc, search_doc, types, display_names, deps, diagnostics, error_doc
         FROM boxel_index WHERE realm_url = $1 AND type = 'instance'`,
        { bind: [REALM] },
      )) as unknown as {
        url: string;
        pristine_doc: SingleCardDocument['data'];
        search_doc: Record<string, unknown>;
        types: string[];
        display_names: string[];
        deps: string[];
        diagnostics: { brokenLinks?: BrokenLinkSummary[] } | null;
        error_doc: { message?: string } | null;
      }[];
      // Every card is computed in one pass, which reads its links from the
      // index's snapshot, as the shadow's pass does.
      let nodeRows = await withLinkedCardSnapshot(
        {
          dbAdapter,
          virtualNetwork,
          realmURL: new URL(REALM),
          realmUserId: '@node-row:localhost',
          fetch: virtualNetwork.fetch,
        },
        async ({ links }) => {
          let pass = passOf(links, MODULES, (url) =>
            virtualNetwork.unresolveURL(url),
          );
          let computed = new Map<string, CardRow>();
          for (let file of Object.keys(CARDS)) {
            computed.set(
              file,
              await computeCardRow({ ...inputFor(file), pass }),
            );
          }
          return computed;
        },
      );
      let graph = new ModuleGraph({
        ...contextFor(REALM, MODULES),
        iconsURL: ICONS_URL,
      });
      for (let file of Object.keys(CARDS)) {
        let row = rows.find(({ url }) => url === REALM + file);
        if (!row || row.error_doc) {
          assert.ok(false, `${file}: ${JSON.stringify(row?.error_doc)}`);
          continue;
        }
        let { attributes, relationships, meta, ...rest } = row.pristine_doc;
        // The indexer adds these to every producer's document.
        let {
          lastModified: _lastModified,
          resourceCreatedAt: _resourceCreatedAt,
          ...producedMeta
        } = meta as unknown as Record<string, unknown>;
        // Only what this row holds is compared.
        let isTarget = (dep: string) => /\.(json|svg|md)$/.test(dep);
        let result = (
          serialized: unknown,
          {
            searchDoc,
            types,
            displayNames,
            brokenLinks,
          }: Pick<
            ComparedCardResult,
            'searchDoc' | 'types' | 'displayNames' | 'brokenLinks'
          >,
        ): ComparedCardResult => ({
          kind: 'card',
          sourceContentHash: 'same',
          serialized,
          types,
          displayNames,
          searchDoc,
          // The targets the browser loaded, which say whether it could have
          // found a link broken. The dependencies are compared below.
          deps: row.deps.filter(isTarget),
          brokenLinks,
        });
        let node = nodeRows.get(file)!;
        let brokenLinks = row.diagnostics?.brokenLinks ?? [];
        let browser = {
          data: {
            ...rest,
            attributes,
            ...(relationships ? { relationships } : {}),
            meta: producedMeta,
          },
        };
        let comparison = compareIndexResults(
          result(browser, {
            searchDoc: row.search_doc,
            types: row.types,
            displayNames: row.display_names,
            brokenLinks,
          }),
          {
            ...result(node.serialized, node),
            undefinedReads: node.undefinedReads,
            unexpandedLinks: node.unexpandedLinks,
          },
          {
            staticImportGraph: new Set(),
            isSchemaModule: () => false,
            isModule: () => false,
            unresolveURL: (url) => virtualNetwork.unresolveURL(url),
          },
        );
        assert.strictEqual(comparison.verdict, 'match', file);
        assert.deepEqual(
          comparison.differences
            .map(({ column, path, code }) => `${column} ${path} ${code}`)
            .sort(),
          [
            ...(UNDEFINED_READS[file] ?? []).flatMap((path) => [
              `pristine_doc data.attributes.${path} undefined-read`,
              `search_doc ${path} undefined-read`,
              ...(path === 'cardTitle'
                ? ['search_doc _title undefined-read']
                : []),
            ]),
            ...(LINKED_UNDEFINED_READS[file] ?? []).map(
              (path) => `search_doc ${path} undefined-read`,
            ),
            ...(OTHER_DIFFERENCES[file] ?? []),
          ].sort(),
          file,
        );
        if (comparison.verdict !== 'match') {
          assert.deepEqual(node.serialized as unknown, browser, file);
          assert.deepEqual(node.searchDoc, row.search_doc, file);
          assert.deepEqual(node.brokenLinks, brokenLinks, file);
          assert.deepEqual(node.types, row.types, file);
          assert.deepEqual(node.displayNames, row.display_names, file);
        }
        assert.deepEqual(node.supersededReads, [], file);
        assert.deepEqual(node.unreadableUnderPolicyReads, [], file);
        assert.deepEqual(node.errorRowReads, [], file);
        // A linked file that has no row is a broken link, so its type's module
        // doesn't join the render edge.
        if (file === 'brands/full.json') {
          assert.deepEqual(
            node.linkedReads.map((read) => [
              read.id.replace(REALM, ''),
              read.kind === 'file' && read.broken === true,
            ]),
            [
              ['images/hero.svg', false],
              ['images/lost.svg', true],
            ],
            `${file} file reads`,
          );
        }
        // The cards and files the browser's row depends on, which its formulas
        // and searchable routes read.
        // A visit doesn't record a missing target that an earlier visit in
        // the same pass already failed to load, though the visit's own broken
        // links name it, so the Node row may have more of those.
        let { deps } = await computeCardDeps(
          inputFor(file),
          node.linkedReads,
          graph,
        );
        // The Node row has those of the broken links no tab tried, too.
        let broken = [...brokenLinks, ...node.brokenLinks].flatMap(
          ({ reference }) => [reference, `${reference}.json`],
        );
        let nodeTargets = deps.filter(isTarget).sort();
        let browserTargets = row.deps.filter(isTarget).sort();
        assert.deepEqual(
          nodeTargets.filter((dep) => !broken.includes(dep)),
          browserTargets.filter((dep) => !broken.includes(dep)),
          `${file} deps`,
        );
        assert.deepEqual(
          browserTargets.filter((dep) => !nodeTargets.includes(dep)),
          [],
          `${file} deps the Node row leaves out`,
        );
      }
    });
  });
});
