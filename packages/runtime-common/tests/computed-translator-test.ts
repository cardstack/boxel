import { stripTypeScriptTypes } from 'node:module';

import { bxl, jq } from '@cardstack/bxl';

import type { SharedTests } from '../helpers/index.ts';
import {
  TRANSLATOR_REASONS,
  type TranslatorReasonCode,
} from '../translator/reasons.ts';
import { HelperTranslator, type ModuleSource } from '../translator/helpers.ts';
import {
  translateComputeVia,
  type ComputeViaTranslation,
} from '../translator/translate.ts';
import { parseModuleIR } from '../module-ir/parse.ts';

// The translator's contract is that a translated body gives the value the
// JavaScript did. Each fixture below has the shape of one of the
// computed-fields survey's most common production bodies, with its names and
// text replaced by synthetic ones; the mortgage bodies are the public
// catalog's. Each input's expected value comes from running that JavaScript
// on it, never from the translation. The translation runs through the same
// `bxl(jq`…`)` factory a card's formula does, so it also has to pass the
// `derive` profile. `bxl` pins the translation itself, since it is what the
// codemod will commit.
interface Translates {
  source: string;
  bxl: string;
  inputs: Record<string, unknown>[];
  // The card types to run each input as, for a body that reads its type.
  types?: CardType[];
}

type CardType = new () => object;

// What the BXL runtime needs to take a value for a card: its class, and the
// `getFields` card-api stamps on every card.
class Booking {
  static displayName = 'Booking';
}
Object.defineProperty(Booking.prototype, Symbol.for('cardstack.getFields'), {
  value: (card: object) =>
    Object.fromEntries(
      Object.keys(card).map((name) => [name, { fieldType: 'contains' }]),
    ),
});
class GroupBooking extends Booking {
  static displayName = 'Group Booking';
}
class UnnamedBooking extends GroupBooking {}

const BOOKING_TYPES = [Booking, GroupBooking, UnnamedBooking];

// A value of each kind a field can hold, and a card that omits the field.
const VALUES_BY_TYPE: Record<string, unknown>[] = [
  ...[
    'text',
    '',
    5,
    0,
    NaN,
    10n,
    true,
    false,
    new Date('2026-12-21T09:00:00Z'),
    new Date('soon'),
    '2026-12-21T09:00:00.000Z',
    ['text'],
    [],
    { name: 'Example Co' },
    null,
  ].map((v) => ({ v })),
  {},
];

const translates: Record<string, Translates> = {
  'a test for a date': {
    source: 'function() { return this.v instanceof Date; }',
    bxl: 'js_is_date(.v)',
    inputs: VALUES_BY_TYPE,
  },
  'a test for anything but a date': {
    source:
      "function() { return !(this.v instanceof Date) ? 'other' : 'date'; }",
    bxl: 'if (js_is_date(.v) | not) then "other" else "date" end',
    inputs: VALUES_BY_TYPE,
  },
  'a typeof test for text': {
    source: "function() { return typeof this.v === 'string'; }",
    bxl: '(js_typeof(.v) == "string")',
    inputs: VALUES_BY_TYPE,
  },
  'a typeof test for a number': {
    source: "function() { return typeof this.v === 'number'; }",
    bxl: '(js_typeof(.v) == "number")',
    inputs: VALUES_BY_TYPE,
  },
  'a typeof test for a boolean, with the type first': {
    source: "function() { return 'boolean' === typeof this.v; }",
    bxl: '(js_typeof(.v) == "boolean")',
    inputs: VALUES_BY_TYPE,
  },
  'a typeof test for a bigint': {
    source: "function() { return typeof this.v === 'bigint'; }",
    bxl: '(js_typeof(.v) == "bigint")',
    inputs: VALUES_BY_TYPE,
  },
  'typeof tests with !==, in either order': {
    source:
      "function() { return [typeof this.v !== 'string', 'number' !== typeof (this.v as any), typeof this.v !== `boolean`, 'bigint' !== typeof this.v]; }",
    bxl: '[(js_typeof(.v) != "string"), (js_typeof(.v) != "number"), (js_typeof(.v) != "boolean"), (js_typeof(.v) != "bigint")]',
    inputs: VALUES_BY_TYPE,
  },
  'type tests of an empty link, a converted value and an unset variable': {
    source:
      "function() { let unset; return [typeof this.link?.v === 'string', this.link?.v instanceof Date, new Date(this.v) instanceof Date, typeof (this.n * 2) === 'number', typeof `${this.n}` === 'string', typeof unset === 'string', unset instanceof Date]; }",
    bxl: 'null as $unset | [(js_typeof(.link.v) == "string"), js_is_date(.link.v), js_is_date(js_date(.v)), (js_typeof(js_mul(.n; 2)) == "number"), (js_typeof("\\(js_string(.n))") == "string"), (js_typeof($unset) == "string"), js_is_date($unset)]',
    inputs: [
      { link: { v: 'a' }, v: 'soon', n: 2 },
      { link: { v: new Date(0) }, v: '2026-12-21', n: '3' },
      { link: null, v: null, n: null },
      {},
    ],
  },
  'a date or the text of one': {
    source: `function() {
      const d = this.v;
      if (!d) return '';
      if (typeof d === 'string') return d.slice(0, 10);
      return d instanceof Date ? d.toISOString() : 'Unknown';
    }`,
    bxl: '.v as $d | if (js_truthy($d) | not) then "" else if (js_typeof($d) == "string") then js_slice($d; 0; 10) else if js_is_date($d) then js_to_iso_string($d) else "Unknown" end end end',
    // `toISOString` throws for an invalid date.
    inputs: VALUES_BY_TYPE.filter(
      ({ v }) => !(v instanceof Date && Number.isNaN(v.getTime())),
    ),
  },
  'the numbers in a list': {
    source:
      "function() { return (this.xs ?? []).filter((x): x is number => typeof x === 'number').map((x) => x * 2); }",
    bxl: '[[(if .xs == null then [] else .xs end)[] as $x | if (js_typeof($x) == "number") then $x else empty end][] as $x_2 | js_mul($x_2; 2)]',
    inputs: [{ xs: [1, '2', null, 3n, new Date(0), 4.5] }, { xs: null }, {}],
  },
  'a try around type tests, which cannot throw': {
    source:
      "function() { try { return this.v instanceof Date || typeof this.v === 'number'; } catch { return 0; } }",
    bxl: '(js_is_date(.v) or (js_typeof(.v) == "number"))',
    inputs: VALUES_BY_TYPE,
  },
  'a field pick': {
    source: `function(this: Widget) {
      return this.name;
    }`,
    bxl: '.name',
    inputs: [{ name: 'Sample' }, { name: null }, { name: '' }],
  },
  'a constant, as a method': {
    source: `computeVia () {
      return 'Sample Title';
    }`,
    bxl: '"Sample Title"',
    inputs: [{}],
  },
  'a constant template literal': {
    source: 'function() { return `Untitled Widget`; }',
    bxl: '"Untitled Widget"',
    inputs: [{}],
  },
  'an arrow function': {
    source: "(): string => 'Sample Label'",
    bxl: '"Sample Label"',
    inputs: [{}],
  },
  'a read through a link': {
    source: `function(this: Order) {
      return this.customer?.name;
    }`,
    bxl: '.customer.name',
    inputs: [{ customer: { name: 'Example Co' } }, { customer: null }],
  },
  'the first item of a list': {
    source: `computeVia (this: Product) {
      return this.images?.[0];
    }`,
    bxl: 'js_index(.images; 0)',
    inputs: [{ images: ['a.png', 'b.png'] }, { images: [] }, { images: null }],
  },
  'initials from a string': {
    source: `function(this: Member) {
      return this.firstName?.[0] ?? '?';
    }`,
    bxl: '((js_index(.firstName; 0)) as $value | if $value == null then "?" else $value end)',
    inputs: [{ firstName: 'Sample' }, { firstName: '' }, { firstName: null }],
  },
  'fields named for jq literals': {
    source: `function() {
      return this.true || this.null;
    }`,
    bxl: 'if js_truthy(."true") then ."true" else ."null" end',
    inputs: [
      { true: 'yes', null: 'no' },
      { true: '', null: 'no' },
    ],
  },
  'a var redeclared without a value': {
    source: `function() {
      var label = this.name;
      var label;
      return label;
    }`,
    bxl: '.name as $v_label | $v_label',
    inputs: [{ name: 'Sample' }, { name: null }],
  },
  '|| with a fallback': {
    source: `function(this: Member) {
      return this.profile?.displayName || 'Unknown Member';
    }`,
    bxl: 'if js_truthy(.profile.displayName) then .profile.displayName else "Unknown Member" end',
    inputs: [
      { profile: { displayName: 'Sample Name' } },
      { profile: { displayName: '' } },
      { profile: null },
    ],
  },
  '|| with a number fallback': {
    source: `function(this: Member) {
      return this.profile?.age || 0;
    }`,
    bxl: 'if js_truthy(.profile.age) then .profile.age else 0 end',
    inputs: [
      { profile: { age: 12 } },
      { profile: { age: 0 } },
      { profile: { age: null } },
    ],
  },
  '|| with a boolean fallback': {
    source: `function(this: Member) {
      return this.settings?.isVerified || false;
    }`,
    bxl: 'if js_truthy(.settings.isVerified) then .settings.isVerified else false end',
    inputs: [
      { settings: { isVerified: true } },
      { settings: { isVerified: false } },
      { settings: null },
    ],
  },
  '?? through a chain of links': {
    source: `function(this: Member) {
      return this.account?.profile?.memberId ?? '';
    }`,
    bxl: 'if .account.profile.memberId == null then "" else .account.profile.memberId end',
    inputs: [
      { account: { profile: { memberId: 'M-1' } } },
      { account: { profile: { memberId: '' } } },
      { account: { profile: null } },
      { account: null },
    ],
  },
  '?? keeping false where || would not': {
    source: `function(this: Member) {
      return this.account?.profile?.active ?? true;
    }`,
    bxl: 'if .account.profile.active == null then true else .account.profile.active end',
    inputs: [
      { account: { profile: { active: false } } },
      { account: { profile: { active: null } } },
    ],
  },
  'a chain of ??': {
    source: `function(this: Report) {
      return this.cardInfo?.name ?? this.template?.title ?? 'Report';
    }`,
    bxl: '((if .cardInfo.name == null then .template.title else .cardInfo.name end) as $value | if $value == null then "Report" else $value end)',
    inputs: [
      { cardInfo: { name: 'Mine' }, template: { title: 'T' } },
      { cardInfo: { name: null }, template: { title: 'T' } },
      { cardInfo: null, template: null },
    ],
  },
  'a field named for a jq keyword': {
    source: `function(this: Session) {
      return this.slot?.label || this.label || 'Session';
    }`,
    bxl: '((if js_truthy(.slot.label) then .slot.label else .label end) as $value | if js_truthy($value) then $value else "Session" end)',
    inputs: [
      { slot: { label: 'Slot A' }, label: 'L' },
      { slot: { label: '' }, label: 'L' },
      { slot: null, label: '' },
    ],
  },
  '!== against literals, joined with &&': {
    source: `function(this: Ticket) {
      return (this.status.label !== 'Done' && this.status.label !== 'Canceled');
    }`,
    bxl: '((.status.label != "Done") and (.status.label != "Canceled"))',
    inputs: [
      { status: { label: 'Open' } },
      { status: { label: 'Done' } },
      { status: { label: 'Canceled' } },
    ],
  },
  '&& returns its operand rather than a boolean': {
    source: `function(this: Entry) {
      return this.author && this.category;
    }`,
    bxl: 'if js_truthy(.author) then .category else .author end',
    inputs: [
      { author: 'Sample Author', category: 'Notes' },
      { author: '', category: 'Notes' },
      { author: null, category: 'Notes' },
    ],
  },
  'loose equality with null': {
    source: `function(this: Item) {
      return this.verifiedOn != null;
    }`,
    bxl: '(.verifiedOn != null)',
    inputs: [{ verifiedOn: '2026-01-01' }, { verifiedOn: null }],
  },
  'an if chain over thresholds': {
    source: `function(this: Goal) {
      const pct = this.progressPercent ?? 0;
      if (pct >= 90) return 'Complete';
      if (pct >= 75) return 'Nearly there';
      if (pct >= 50) return 'Halfway';
      if (pct >= 25) return 'Started';
      return 'Not started';
    }`,
    bxl: '(if .progressPercent == null then 0 else .progressPercent end) as $pct | if js_le(90; $pct) then "Complete" else if js_le(75; $pct) then "Nearly there" else if js_le(50; $pct) then "Halfway" else if js_le(25; $pct) then "Started" else "Not started" end end end end',
    inputs: [
      { progressPercent: 95 },
      { progressPercent: 90 },
      { progressPercent: 74.9 },
      { progressPercent: 25 },
      { progressPercent: null },
      { progressPercent: '80' },
    ],
  },
  'a guard, a constant and an if chain': {
    source: `function(this: Score) {
      if (!this.denominator || this.denominator === 0) return '';
      const pct = ((this.numerator ?? 0) / this.denominator) * 100;
      if (pct >= 80) return 'high';
      if (pct >= 60) return 'medium';
      return 'low';
    }`,
    bxl: 'if ((js_truthy(.denominator) | not) or (.denominator == 0)) then "" else (js_mul(js_div(if .numerator == null then 0 else .numerator end; .denominator); 100)) as $pct | if js_le(80; $pct) then "high" else if js_le(60; $pct) then "medium" else "low" end end end',
    inputs: [
      { numerator: 9, denominator: 10 },
      { numerator: 6, denominator: 10 },
      { numerator: null, denominator: 10 },
      { numerator: 3, denominator: 0 },
      { numerator: 3, denominator: null },
    ],
  },
  'Math.round of a ratio': {
    source: `function(this: Score) {
      if (!this.denominator || this.denominator === 0) return 0;
      return Math.round(((this.numerator ?? 0) / this.denominator) * 100);
    }`,
    bxl: 'if ((js_truthy(.denominator) | not) or (.denominator == 0)) then 0 else js_round(js_mul(js_div(if .numerator == null then 0 else .numerator end; .denominator); 100)) end',
    inputs: [
      { numerator: 2, denominator: 3 },
      { numerator: 1, denominator: 8 },
      { numerator: null, denominator: 4 },
      { numerator: 1, denominator: 0 },
    ],
  },
  'a guard that returns null, then a percentage': {
    source: `function(this: Forecast) {
      if (!this.actual?.amount || !this.target?.amount) {
        return null;
      }
      return (this.actual?.amount / this.target?.amount) * 100;
    }`,
    bxl: 'if ((js_truthy(.actual.amount) | not) or (js_truthy(.target.amount) | not)) then null else js_mul(js_div(.actual.amount; .target.amount); 100) end',
    inputs: [
      { actual: { amount: 50 }, target: { amount: 200 } },
      { actual: { amount: 0 }, target: { amount: 200 } },
      { actual: null, target: { amount: 200 } },
    ],
  },
  'mortgage: down payment': {
    source: `computeVia (this: MortgageCalculator) {
      return this.homePrice * (this.downPaymentPercentage / 100);
    }`,
    bxl: 'js_mul(.homePrice; js_div(.downPaymentPercentage; 100))',
    inputs: [
      { homePrice: 400000, downPaymentPercentage: 20 },
      { homePrice: 400000, downPaymentPercentage: null },
      { homePrice: null, downPaymentPercentage: 20 },
    ],
  },
  'mortgage: loan amount': {
    source: `computeVia (this: MortgageCalculator) {
      return this.homePrice - this.downPayment;
    }`,
    bxl: 'js_sub(.homePrice; .downPayment)',
    inputs: [
      { homePrice: 400000, downPayment: 80000 },
      { homePrice: null, downPayment: 80000 },
      { homePrice: '400000', downPayment: '80000' },
    ],
  },
  'mortgage: monthly interest rate': {
    source: `computeVia (this: MortgageCalculator) {
      return this.interestRatePercentage / 100 / 12;
    }`,
    bxl: 'js_div(js_div(.interestRatePercentage; 100); 12)',
    inputs: [{ interestRatePercentage: 6.5 }, { interestRatePercentage: null }],
  },
  'mortgage: monthly payment with Math.pow': {
    source: `computeVia (this: MortgageCalculator) {
      return (this.loanAmount * ((this.monthlyInterestRate * Math.pow(1 + this.monthlyInterestRate, this.numberOfPayments)) / (Math.pow(1 + this.monthlyInterestRate, this.numberOfPayments) - 1)));
    }`,
    bxl: 'js_mul(.loanAmount; js_div(js_mul(.monthlyInterestRate; js_pow(js_add(1; .monthlyInterestRate); .numberOfPayments)); js_sub(js_pow(js_add(1; .monthlyInterestRate); .numberOfPayments); 1)))',
    inputs: [
      {
        loanAmount: 320000,
        monthlyInterestRate: 0.065 / 12,
        numberOfPayments: 360,
      },
      { loanAmount: 320000, monthlyInterestRate: 0, numberOfPayments: 360 },
      { loanAmount: null, monthlyInterestRate: null, numberOfPayments: null },
    ],
  },
  'mortgage: guarded monthly payment': {
    source: `computeVia (this: MortgageCalculator) {
      const r = this.monthlyInterestRate ?? 0;
      const n = this.numberOfPayments ?? 0;
      const L = this.loanAmount ?? 0;
      if (!L || !n) return 0;
      if (r === 0) return L / n;
      return L * ((r * Math.pow(1 + r, n)) / (Math.pow(1 + r, n) - 1));
    }`,
    bxl: '(if .monthlyInterestRate == null then 0 else .monthlyInterestRate end) as $r | (if .numberOfPayments == null then 0 else .numberOfPayments end) as $n | (if .loanAmount == null then 0 else .loanAmount end) as $L | if ((js_truthy($L) | not) or (js_truthy($n) | not)) then 0 else if ($r == 0) then js_div($L; $n) else js_mul($L; js_div(js_mul($r; js_pow(js_add(1; $r); $n)); js_sub(js_pow(js_add(1; $r); $n); 1))) end end',
    inputs: [
      { loanAmount: 320000, monthlyInterestRate: 0.005, numberOfPayments: 360 },
      { loanAmount: 320000, monthlyInterestRate: 0, numberOfPayments: 360 },
      { loanAmount: 320000, monthlyInterestRate: null, numberOfPayments: 0 },
    ],
  },
  'a let that is never reassigned': {
    source: `function(this: Quote) {
      let subtotal = this.subtotal ?? 0;
      return subtotal - (subtotal * (this.discountPercent ?? 0)) / 100;
    }`,
    bxl: '(if .subtotal == null then 0 else .subtotal end) as $subtotal | js_sub($subtotal; js_div(js_mul($subtotal; if .discountPercent == null then 0 else .discountPercent end); 100))',
    inputs: [
      { subtotal: 200, discountPercent: 15 },
      { subtotal: null, discountPercent: 15 },
      { subtotal: 99.99, discountPercent: null },
    ],
  },
  'Number() on each side of +': {
    source: `function(this: Slot) {
      return Number(this.startMinutes ?? 0) + Number(this.durationMinutes ?? 0);
    }`,
    bxl: 'js_add(js_number(if .startMinutes == null then 0 else .startMinutes end); js_number(if .durationMinutes == null then 0 else .durationMinutes end))',
    inputs: [
      { startMinutes: 540, durationMinutes: 45 },
      { startMinutes: '540', durationMinutes: '45' },
      { startMinutes: null, durationMinutes: '' },
    ],
  },
  '+ on a string and a number concatenates': {
    source: `computeVia () {
      return this.unitNumber + ' in building ' + this.building;
    }`,
    bxl: 'js_add(js_add(.unitNumber; " in building "); .building)',
    inputs: [
      { unitNumber: 12, building: 'B' },
      { unitNumber: null, building: 3 },
    ],
  },
  'String() of a fallback': {
    source: `function(this: Board) {
      return String(this.team?.id ?? '');
    }`,
    bxl: 'js_string(if .team.id == null then "" else .team.id end)',
    inputs: [{ team: { id: 42 } }, { team: null }],
  },
  'Math.abs in a comparison, in a ternary': {
    source: `function(this: Ledger) {
      return Math.abs((this.debits ?? 0) - (this.credits ?? 0)) < 0.005 ? 'balanced' : 'unbalanced';
    }`,
    bxl: 'if js_lt(js_abs(js_sub(if .debits == null then 0 else .debits end; if .credits == null then 0 else .credits end)); 0.005) then "balanced" else "unbalanced" end',
    inputs: [
      { debits: 100, credits: 100.001 },
      { debits: 100, credits: 90 },
      { debits: null, credits: -5 },
    ],
  },
  'Math.max, Math.min and Math.floor': {
    source: `function(this: Invoice) {
      const balance = Math.max(0, (this.total ?? 0) - (this.paid ?? 0));
      return Math.floor(Math.min(balance, this.cap ?? Infinity, 1000) * 100) / 100;
    }`,
    bxl: '(js_max(0; js_sub(if .total == null then 0 else .total end; if .paid == null then 0 else .paid end))) as $balance | js_div(js_floor(js_mul(js_min(js_min($balance; if .cap == null then infinite else .cap end); 1000); 100)); 100)',
    inputs: [
      { total: 120.456, paid: 20, cap: null },
      { total: 50, paid: 80, cap: 10 },
      { total: 5000, paid: '0', cap: null },
      { total: null, paid: null, cap: 3 },
    ],
  },
  'Math.max and Math.min of a spread list': {
    source: `function(this: Day) {
      const starts = this.blocks.map((block) => block.start ?? 0);
      return [Math.min(...starts), Math.max(this.floor ?? 0, ...starts, ...this.extra), Math.max(...this.extra) > 3];
    }`,
    bxl: '(if .blocks == null then null else [.blocks[] as $block | if $block.start == null then 0 else $block.start end] end) as $starts | [reduce (js_spread($starts))[] as $item (infinite; js_min(.; $item)), reduce [if .floor == null then 0 else .floor end, js_spread($starts)[], js_spread(.extra)[]][] as $item_2 ((-infinite); js_max(.; $item_2)), js_lt(3; reduce (js_spread(.extra))[] as $item_3 ((-infinite); js_max(.; $item_3)))]',
    inputs: [
      { blocks: [{ start: 9 }, { start: 2 }, {}], extra: [4, '12'] },
      { blocks: [{ start: -9 }, { start: -2 }], extra: [], floor: -20 },
      { blocks: [], extra: [-5, null] },
      { blocks: [{ start: 1 }], extra: ['x', 7] },
    ],
  },
  'a switch over string literals': {
    source: `function(this: Attachment) {
      switch(this.kind){
        case 'image':
          return this.image?.summary ?? '';
        case 'video':
        case 'audio':
          return this.media?.summary ?? '';
        default:
          return '';
      }
    }`,
    bxl: 'if .kind == "image" then if .image.summary == null then "" else .image.summary end else if .kind == "video" or .kind == "audio" then if .media.summary == null then "" else .media.summary end else "" end end',
    inputs: [
      { kind: 'image', image: { summary: 'A photo' } },
      { kind: 'audio', media: { summary: 'A clip' } },
      { kind: 'other' },
    ],
  },
  'a switch case that breaks to the statements after it': {
    source: `function(this: Task) {
      switch (this.priority) {
        case 1:
          return 'High';
        case 2:
          break;
      }
      return 'Normal';
    }`,
    bxl: 'if .priority == 1 then "High" else if .priority == 2 then "Normal" else "Normal" end end',
    inputs: [{ priority: 1 }, { priority: 2 }, { priority: '1' }],
  },
  'destructuring fields of the card': {
    source: `function(this: Recipe) {
      const { prepTime, cookTime } = this;
      return (prepTime ?? 0) + (cookTime ?? 0);
    }`,
    bxl: '.prepTime as $prepTime | .cookTime as $cookTime | js_add(if $prepTime == null then 0 else $prepTime end; if $cookTime == null then 0 else $cookTime end)',
    inputs: [
      { prepTime: 10, cookTime: 25 },
      { prepTime: null, cookTime: 25 },
    ],
  },
  'a list pattern, whose names past the end are NaN as numbers': {
    source: `function(this: Trip) {
      const [year, month, day] = this.day.split('-').map(Number);
      return new Date(Date.UTC(year, month - 1, day));
    }`,
    bxl: '(js_spread(((js_split(.day; "-")) as $list | if $list == null then null else [$list[] as $item | js_number($item)] end))) as $list_2 | (js_index($list_2; 0)) as $year | (js_index($list_2; 1)) as $month | (js_index($list_2; 2)) as $day | js_date(js_date_utc([if $year == null then nan else $year end, js_sub(if $month == null then nan else $month end; 1), if $day == null then nan else $day end]))',
    inputs: ['2026-05-12', '2026-05', '2026', '', '2026-05-12-07', 'a-b-c'].map(
      (day) => ({ day }),
    ),
  },
  'a list pattern whose names have fallbacks': {
    source: `function(this: Trip) {
      const [year, month, day] = (this.day ?? '').split('-').map(Number) as number[];
      return Date.UTC(year, (month || 1) - 1, day || 1);
    }`,
    bxl: '[(js_split(if .day == null then "" else .day end; "-"))[] as $item | js_number($item)] as $list | (js_index($list; 0)) as $year | (js_index($list; 1)) as $month | (js_index($list; 2)) as $day | js_date_utc([if $year == null then nan else $year end, js_sub(if js_truthy($month) then $month else 1 end; 1), if js_truthy($day) then $day else 1 end])',
    inputs: ['2026-05-12', '2026', '2026-05-12-07', '', null].map((day) => ({
      day,
    })),
  },
  'every conversion to a number of a name past the end': {
    source: `function() {
      const [h, m] = this.time.split(':').map(Number);
      const [p, q] = this.time.split(':');
      return [h * 60 + m, h + m, m - h, m / 2, m % 2, -m, m < 30, m >= 0, Number(m), Math.max(h, m), Math.round(m), new Date(m), isFinite(m), Number.isFinite(m), 60 + m, q * 1, p < q, q + h * 60, p === q, m === 30];
    }`,
    bxl: '(js_spread(((js_split(.time; ":")) as $list | if $list == null then null else [$list[] as $item | js_number($item)] end))) as $list_2 | (js_index($list_2; 0)) as $h | (js_index($list_2; 1)) as $m | (js_spread(js_split(.time; ":"))) as $list_3 | (js_index($list_3; 0)) as $p | (js_index($list_3; 1)) as $q | [js_add(js_mul(if $h == null then nan else $h end; 60); if $m == null then nan else $m end), js_add(if $h == null then nan else $h end; if $m == null then nan else $m end), js_sub(if $m == null then nan else $m end; if $h == null then nan else $h end), js_div(if $m == null then nan else $m end; 2), js_mod(if $m == null then nan else $m end; 2), js_neg(if $m == null then nan else $m end), js_lt(if $m == null then nan else $m end; 30), js_le(0; if $m == null then nan else $m end), js_number(if $m == null then nan else $m end), js_max(if $h == null then nan else $h end; if $m == null then nan else $m end), js_round(if $m == null then nan else $m end), js_date(if $m == null then nan else $m end), js_is_finite(if $m == null then nan else $m end), js_number_is_finite($m), js_add(60; if $m == null then nan else $m end), js_mul(if $q == null then nan else $q end; 1), js_lt(if $p == null then nan else $p end; if $q == null then nan else $q end), js_add(if $q == null then nan else $q end; js_mul(if $h == null then nan else $h end; 60)), js_eq($p; $q), ($m == 30)]',
    inputs: ['7:30', '7', '', '7:30:15', 'x:y'].map((time) => ({ time })),
  },
  'text and a list the card holds taken apart, with a place skipped': {
    source: `function() {
      const [first, , third] = this.name, [, second] = this.xs;
      return [first, third, second, (second ?? 0) + 1, \`\${third ?? ''}\`, second == null, first?.length];
    }`,
    bxl: '(js_spread(.name)) as $list | (js_index($list; 0)) as $first | (js_index($list; 2)) as $third | (js_spread(.xs)) as $list_2 | (js_index($list_2; 1)) as $second | [$first, $third, $second, js_add(if $second == null then 0 else $second end; 1), "\\(js_string(if $third == null then "" else $third end))", ($second == null), js_length($first)]',
    inputs: [
      { name: '😀bc', xs: [1, 2] },
      { name: 'a', xs: [1] },
      { name: '', xs: [] },
      { name: ['x', 'y', null, 'z'], xs: [1, null, 3] },
    ],
  },
  'a let list pattern whose names are assigned again': {
    source: `function() {
      let [hour, minute] = this.time.split(':');
      if (this.late) hour = 23;
      minute = minute ?? '00';
      for (const x of this.xs) { minute += x; }
      return (hour ?? '') + ':' + minute;
    }`,
    bxl: '(js_spread(js_split(.time; ":"))) as $list | (js_index($list; 0)) as $hour | (js_index($list; 1)) as $minute | (if js_truthy(.late) then 23 else $hour end) as $hour_2 | (if $minute == null then "00" else $minute end) as $minute_2 | (reduce js_spread(.xs)[] as $x ($minute_2; . as $minute_3 | js_add($minute_3; $x))) as $minute_5 | js_add(js_add(if $hour_2 == null then "" else $hour_2 end; ":"); $minute_5)',
    inputs: [
      { time: '7:30', late: false, xs: [] },
      { time: '7', late: true, xs: ['a', 1] },
      { time: '7:1:2', late: null, xs: [0] },
    ],
  },
  'a list pattern in a loop': {
    source: `function() {
      let total = 0; let last = '';
      for (const [label, amount] of this.rows ?? []) { total += amount ?? 0; last = label; }
      this.rows.forEach(([, amount]) => { total += amount ?? 1; });
      return [total, last];
    }`,
    bxl: '(reduce js_spread(if .rows == null then [] else .rows end)[] as $item ({total: 0, last: ""}; . as {total: $total, last: $last} | (js_spread($item)) as $list | (js_index($list; 0)) as $v_label | (js_index($list; 1)) as $amount | (js_add($total; if $amount == null then 0 else $amount end)) as $total_2 | $v_label as $last_2 | {total: $total_2, last: $last_2})) as {total: $total_3, last: $last_3} | (reduce .rows[] as $item_2 ($total_3; . as $total_4 | (js_spread($item_2)) as $list_2 | (js_index($list_2; 1)) as $amount_2 | js_add($total_4; if $amount_2 == null then 1 else $amount_2 end))) as $total_6 | [$total_6, $last_3]',
    inputs: [
      { rows: [['a', 1], ['b'], [null, 3, 4]] },
      { rows: [[], 'xy'] },
      { rows: [] },
    ],
  },
  'list patterns in callbacks': {
    source: `function() {
      return [
        this.rows.map(([label, amount], i) => (amount ?? i) * 2),
        this.rows.filter(([, amount]) => amount).length,
        this.rows.find(([label]) => label === 'b'),
        this.rows.reduce((sum, [, amount]) => sum + (amount ?? 0), 0),
        [...this.rows].sort(([, a], [, b]) => (b ?? 0) - (a ?? 0)),
        [...this.none].sort(([a], [b]) => (a ?? 0) - (b ?? 0)),
        this.days.map((day) => day.split('-').map(Number)).map(([y, m]) => y * 12 + m),
      ];
    }`,
    bxl: '[if .rows == null then null else [(.rows | to_entries[]) as {key: $i, value: $item} | (js_spread($item)) as $list | (js_index($list; 0)) as $v_label | (js_index($list; 1)) as $amount | js_mul(if $amount == null then $i else $amount end; 2)] end, js_length(if .rows == null then null else [.rows[] as $item_2 | if js_truthy((js_spread($item_2)) as $list_2 | (js_index($list_2; 1)) as $amount_2 | $amount_2) then $item_2 else empty end] end), if .rows == null then null else first((.rows[] as $item_3 | if (js_spread($item_3)) as $list_3 | (js_index($list_3; 0)) as $v_label_2 | ($v_label_2 == "b") then $item_3 else empty end), null) end, if .rows == null then null else reduce .rows[] as $item_4 (0; . as $sum | (js_spread($item_4)) as $list_4 | (js_index($list_4; 1)) as $amount_3 | js_add($sum; if $amount_3 == null then 0 else $amount_3 end)) end, ((js_spread(.rows)) as $list_5 | if ($list_5 | length) < 2 then $list_5 else js_sort($list_5; [$list_5[] as $item_5 | [((js_index(js_spread($item_5); 1)) as $value | if $value == null then 0 else $value end)]]; "b - a") end), ((js_spread(.none)) as $list_6 | if ($list_6 | length) < 2 then $list_6 else js_sort($list_6; [$list_6[] as $item_6 | [((js_index(js_spread($item_6); 0)) as $value_2 | if $value_2 == null then 0 else $value_2 end)]]; "a - b") end), if .days == null then null else [[.days[] as $day | ((js_split($day; "-")) as $list_7 | if $list_7 == null then null else [$list_7[] as $item_7 | js_number($item_7)] end)][] as $item_8 | (js_spread($item_8)) as $list_8 | (js_index($list_8; 0)) as $y | (js_index($list_8; 1)) as $m | js_add(js_mul(if $y == null then nan else $y end; 12); if $m == null then nan else $m end)] end]',
    inputs: [
      {
        rows: [['a', 1], ['b', 5, 9], ['c'], ['b', null]],
        none: [null],
        days: ['2026-05', '2026', ''],
      },
      { rows: [], none: [], days: [] },
    ],
  },
  'list patterns in a comparator, which a list of one item never calls': {
    source:
      'function() { return [...this.rows].sort(([a], [b]) => (a ?? 0) - (b ?? 0)); }',
    bxl: '((js_spread(.rows)) as $list | if ($list | length) < 2 then $list else js_sort($list; [$list[] as $item | [((js_index(js_spread($item); 0)) as $value | if $value == null then 0 else $value end)]]; "a - b") end)',
    inputs: [[5], [{}], [true], [null], [[3]], [], [[2], [1]], ['b', []]].map(
      (rows) => ({ rows }),
    ),
  },
  'properties of a name in a list pattern': {
    source: `function() {
      const [first] = this.people;
      return [\`Hi \${first.name}\`, first.pets[0] + '!', first.address.zip * 2];
    }`,
    bxl: '(js_spread(.people)) as $list | (js_index($list; 0)) as $first | ["Hi \\(js_string($first.name))", js_add(js_index($first.pets; 0); "!"), js_mul($first.address.zip; 2)]',
    inputs: [
      { people: [{ name: 'Mango', pets: ['Paper'], address: { zip: 5 } }] },
    ],
  },
  'a list pattern of a list the body writes out': {
    source: `function() {
      const [a, b] = [this.n, this.s];
      const [x, y] = this.n > 2 ? [a, 1] : [3, a, 5];
      return [a * 2, \`\${b}\`, x - y];
    }`,
    bxl: '[.n, .s] as $list | (js_index($list; 0)) as $a | (js_index($list; 1)) as $b | (if js_lt(2; .n) then [$a, 1] else [3, $a, 5] end) as $list_2 | (js_index($list_2; 0)) as $x | (js_index($list_2; 1)) as $y | [js_mul($a; 2), "\\(js_string($b))", js_sub($x; $y)]',
    inputs: [
      { n: 3, s: 'x' },
      { n: null, s: null },
      { n: 1, s: 4 },
    ],
  },
  'a branch that falls through to the statements after it': {
    source: `function(this: Reading) {
      const unit = this.unit ?? 'C';
      if (unit === 'F') {
        const celsius = (this.value - 32) / 1.8;
        if (celsius > 100) return 'boiling';
      }
      return unit === 'C' && this.value > 100 ? 'boiling' : 'liquid';
    }`,
    bxl: '(if .unit == null then "C" else .unit end) as $unit | if ($unit == "F") then (js_div(js_sub(.value; 32); 1.8)) as $celsius | if js_lt(100; $celsius) then "boiling" else if (($unit == "C") and js_lt(100; .value)) then "boiling" else "liquid" end end else if (($unit == "C") and js_lt(100; .value)) then "boiling" else "liquid" end end',
    inputs: [
      { unit: 'F', value: 250 },
      { unit: 'F', value: 150 },
      { unit: null, value: 101 },
      { unit: 'C', value: 20 },
    ],
  },
  'a body that falls off the end': {
    source: `function(this: Badge) {
      if (this.level > 3) {
        return 'Gold';
      }
    }`,
    bxl: 'if js_lt(3; .level) then "Gold" else null end',
    inputs: [{ level: 4 }, { level: 2 }],
  },
  'a template literal': {
    source: `function(this: Visit) {
      if (!this.kind || !this.place) {
        return '';
      }
      return \`\${this.kind} at \${this.place} (\${this.count})\`;
    }`,
    bxl: 'if ((js_truthy(.kind) | not) or (js_truthy(.place) | not)) then "" else "\\(js_string(.kind)) at \\(js_string(.place)) (\\(js_string(.count)))" end',
    inputs: [
      { kind: 'Tour', place: 'Harbor', count: 3 },
      { kind: 'Tour', place: 'Harbor', count: null },
      { kind: 'Tour', place: ['a', null, 'b'], count: {} },
      { kind: '', place: 'Harbor', count: 3 },
    ],
  },
  'template literals over a switch': {
    source: `function(this: ContactLink) {
      switch (this.item?.type) {
        case 'email':
          return \`mailto:\${this.value}\`;
        case 'tel':
          return \`tel:\${this.value}\`;
        default:
          return this.value;
      }
    }`,
    bxl: 'if .item.type == "email" then "mailto:\\(js_string(.value))" else if .item.type == "tel" then "tel:\\(js_string(.value))" else .value end end',
    inputs: [
      { item: { type: 'email' }, value: 'a@example.com' },
      { item: { type: 'tel' }, value: 5550100 },
      { item: null, value: 'x' },
    ],
  },
  'a template literal nested in another, with + inside it': {
    source: `function(this: Bill) {
      return \`Bill \${this.number ?? ''}\${this.vendor ? ' · ' + this.vendor : ''}\${this.note ? \` (\${this.note})\` : ''}\`;
    }`,
    bxl: '"Bill \\(js_string(if .number == null then "" else .number end))\\(if js_truthy(.vendor) then js_add(" · "; .vendor) else "" end)\\(if js_truthy(.note) then " (\\(js_string(.note)))" else "" end)"',
    inputs: [
      { number: 7, vendor: 'V-1', note: 'late' },
      { number: null, vendor: '', note: null },
    ],
  },
  'text that jq or a tagged template would read as syntax': {
    source: `function() {
      return \`\\\\(\${this.name}) "\\\`$\\n\\\\\` + "\\\\(.name)";
    }`,
    bxl: 'js_add("\\\\(\\(js_string(.name))) \\"\\u0060\\u0024\\n\\\\"; "\\\\(.name)")',
    inputs: [{ name: 'Sample' }, { name: '\\("x")' }],
  },
  'a list joined into a string': {
    source: `function(this: Person) {
      return [this.firstName, this.lastName].filter(Boolean).join(' ');
    }`,
    bxl: 'js_join([[.firstName, .lastName][] as $item | if js_truthy($item) then $item else empty end]; " ")',
    inputs: [
      { firstName: 'Ada', lastName: 'Sample' },
      { firstName: '', lastName: 'Sample' },
      { firstName: null, lastName: null },
    ],
  },
  'join without a separator, and with undefined': {
    source: `function(this: Post) {
      const tags = this.tags || [];
      return tags.join() + tags.join(undefined) + tags.join(this.separator ?? '-');
    }`,
    bxl: '(if js_truthy(.tags) then .tags else [] end) as $tags | js_add(js_add(js_join($tags; ","); js_join($tags; ",")); js_join($tags; if .separator == null then "-" else .separator end))',
    inputs: [
      { tags: ['a', null, 2, [3, 4]], separator: '' },
      { tags: ['a', 'b'], separator: null },
      { tags: null, separator: '-' },
    ],
  },
  'a sum over a list': {
    source: `function(this: Layout) {
      return (this.tables ?? []).reduce((n, t) => n + (t?.seatCount ?? 0), 0);
    }`,
    bxl: 'reduce (if .tables == null then [] else .tables end)[] as $t (0; . as $n | js_add($n; if $t.seatCount == null then 0 else $t.seatCount end))',
    inputs: [
      {
        tables: [{ seatCount: 4 }, { seatCount: null }, null, { seatCount: 2 }],
      },
      { tables: [] },
      { tables: null },
    ],
  },
  'a filter and a map': {
    source: `function(this: Report) {
      return (this.accounts ?? []).filter((a) => a?.type === 'bank').map((a) => a!.code ?? '');
    }`,
    bxl: '[[(if .accounts == null then [] else .accounts end)[] as $a | if ($a.type == "bank") then $a else empty end][] as $a_2 | if $a_2.code == null then "" else $a_2.code end]',
    inputs: [
      {
        accounts: [
          { type: 'bank', code: '1' },
          { type: 'cash', code: '2' },
          null,
          { type: 'bank', code: null },
        ],
      },
      { accounts: null },
    ],
  },
  'an optional chain that skips every method after it': {
    source: `function(this: Recipe) {
      return this.steps?.filter((step) => step.active).map((step) => step.label).join(', ') ?? 'None';
    }`,
    bxl: '((if .steps == null then null else js_join([[.steps[] as $step | if js_truthy($step.active) then $step else empty end][] as $step_2 | $step_2.label]; ", ") end) as $value | if $value == null then "None" else $value end)',
    inputs: [
      {
        steps: [
          { active: true, label: 'Mix' },
          { active: 0, label: 'Rest' },
          { active: 'yes', label: 'Bake' },
        ],
      },
      { steps: [] },
      { steps: null },
    ],
  },
  'an optional chain on a value that is not a path': {
    source: `function(this: Recipe) {
      return (this.steps ?? this.stages)?.map(String);
    }`,
    bxl: '((if .steps == null then .stages else .steps end) as $list | if $list == null then null else [$list[] as $item | js_string($item)] end)',
    inputs: [
      { steps: null, stages: [1, null] },
      { steps: null, stages: null },
      { steps: [true], stages: null },
    ],
  },
  "a reduce that reads the card's fields": {
    source: `function(this: Order) {
      return this.lines.reduce((sum, line) => sum + line.quantity * this.rate, this.fee);
    }`,
    bxl: 'if .lines == null then null else (. as $card | reduce .lines[] as $line (.fee; . as $sum | js_add($sum; js_mul($line.quantity; $card.rate)))) end',
    inputs: [
      { lines: [{ quantity: 2 }, { quantity: 3 }], rate: 10, fee: 1 },
      { lines: [], rate: 10, fee: 1 },
    ],
  },
  "a list method inside another's callback": {
    source: `function(this: Order) {
      return this.groups.reduce((sum, group) => {
        const lines = group.lines.map((line) => line.quantity * this.rate);
        return sum + lines.reduce((inner, n) => inner + n + this.fee, 0);
      }, 0);
    }`,
    bxl: 'if .groups == null then null else (. as $card | reduce .groups[] as $group (0; . as $sum | (if $group.lines == null then null else [$group.lines[] as $line | js_mul($line.quantity; $card.rate)] end) as $lines | js_add($sum; if $lines == null then null else reduce $lines[] as $n (0; . as $inner | js_add(js_add($inner; $n); $card.fee)) end))) end',
    inputs: [
      {
        groups: [
          { lines: [{ quantity: 1 }, { quantity: 2 }] },
          { lines: [] },
          { lines: [{ quantity: 5 }] },
        ],
        rate: 10,
        fee: 0.5,
      },
    ],
  },
  "a callback's index and list parameters": {
    source: `function(this: Playlist) {
      const names = this.songs.map((song, i, all) => \`\${i + 1}. \${song} of \${all.join('/')}\`);
      return names.filter((_, i) => i < 2).reduce((text, name, i) => text + i + name, '') + this.songs.reduce((text, song, i, all) => text + song + all.join(), '');
    }`,
    bxl: '(if .songs == null then null else [.songs as $list | ($list | to_entries[]) as {key: $i, value: $song} | "\\(js_string(js_add($i; 1))). \\(js_string($song)) of \\(js_join($list; "/"))"] end) as $names | js_add(if $names == null then null else reduce ([($names | to_entries[]) as {key: $i_2, value: $_} | if js_lt($i_2; 2) then $_ else empty end] | to_entries[]) as $entry (""; . as $text | $entry.key as $i_3 | $entry.value as $name | js_add(js_add($text; $i_3); $name)) end; if .songs == null then null else (.songs as $list_2 | reduce ($list_2 | to_entries[]) as $entry_2 (""; . as $text_2 | $entry_2.key as $i_4 | $entry_2.value as $song_2 | js_add(js_add($text_2; $song_2); js_join($list_2; ",")))) end)',
    inputs: [{ songs: ['One', 'Two', 'Three'] }, { songs: [] }],
  },
  "a callback parameter's destructured properties": {
    source: `function(this: Order) {
      return this.lines.map(({ quantity, price: each }) => quantity * each).reduce((a, b) => a + b, 0);
    }`,
    bxl: 'if .lines == null then null else reduce [.lines[] as $item | $item.quantity as $quantity | $item.price as $each | js_mul($quantity; $each)][] as $b (0; . as $a | js_add($a; $b)) end',
    inputs: [
      {
        lines: [
          { quantity: 2, price: 3 },
          { quantity: 1, price: '4' },
        ],
      },
    ],
  },
  'a callback with a block body, one path of which returns nothing': {
    source: `function(this: Order) {
      return this.lines.map(function (line) {
        const label = line.label || 'Item';
        if (line.quantity > 1) {
          return \`\${label} x\${line.quantity}\`;
        }
        if (line.quantity === 1) return label;
      });
    }`,
    bxl: 'if .lines == null then null else [.lines[] as $line | (if js_truthy($line.label) then $line.label else "Item" end) as $v_label | if js_lt(1; $line.quantity) then "\\(js_string($v_label)) x\\(js_string($line.quantity))" else if ($line.quantity == 1) then $v_label else null end end] end',
    inputs: [
      {
        lines: [
          { label: 'Pen', quantity: 3 },
          { label: '', quantity: 1 },
          { label: 'Cap', quantity: 0 },
        ],
      },
    ],
  },
  'a callback parameter that shadows a constant': {
    source: `function(this: Order) {
      const line = this.label;
      const card = this.lines.map((line) => line.label);
      return card.reduce((text, line) => text + line + this.label, line) + line;
    }`,
    bxl: '.label as $line | (if .lines == null then null else [.lines[] as $line_2 | $line_2.label] end) as $card | js_add(if $card == null then null else (. as $card_2 | reduce $card[] as $line_3 ($line; . as $text | js_add(js_add($text; $line_3); $card_2.label))) end; $line)',
    inputs: [{ label: 'L', lines: [{ label: 'a' }, { label: 'b' }] }],
  },
  'Number and Boolean as callbacks': {
    source: `function(this: Survey) {
      return this.answers.filter(Boolean).map(Number);
    }`,
    bxl: 'if .answers == null then null else [[.answers[] as $item | if js_truthy($item) then $item else empty end][] as $item_2 | js_number($item_2)] end',
    inputs: [{ answers: ['3', '', 0, null, true, '4.5'] }],
  },
  'a reduce that gives null, before an optional chain': {
    source: `function(this: Playlist) {
      return this.songs.reduce((first, song) => first ?? song.tags, null)?.map((tag) => tag).join(', ') ?? 'None';
    }`,
    bxl: '((((if .songs == null then null else reduce .songs[] as $song (null; . as $first | if $first == null then $song.tags else $first end) end) as $list | if $list == null then null else js_join([$list[] as $tag | $tag]; ", ") end)) as $value | if $value == null then "None" else $value end)',
    inputs: [
      { songs: [] },
      { songs: [{ tags: null }] },
      { songs: [{ tags: [] }] },
      { songs: [{ tags: null }, { tags: ['a', 'b'] }] },
    ],
  },
  'the length of a string, of a list and of an optional chain': {
    source: `function() {
      return [this.name.length, this.tags.length, this.owner?.name.length, this.tags.filter((t) => t.length > 1).length];
    }`,
    bxl: '[js_length(.name), js_length(.tags), js_length(.owner.name), js_length(if .tags == null then null else [.tags[] as $t | if js_lt(1; js_length($t)) then $t else empty end] end)]',
    inputs: [
      {
        name: 'Zo\u00eb \u{1F600}',
        tags: ['a', 'bc'],
        owner: { name: 'Sample' },
      },
      { name: '', tags: [], owner: null },
    ],
  },
  "a length that isn't a string's or a list's": {
    source: `function() {
      const { length: size } = this.box;
      const { length } = this.tags;
      return [size, length, this.box.length * 2, this.count.length ?? 'none', this.crate.length.unit];
    }`,
    bxl: '(js_length(.box)) as $size | (js_length(.tags)) as $length | [$size, $length, js_mul(js_length(.box); 2), ((js_length(.count)) as $value | if $value == null then "none" else $value end), (js_length(.crate)).unit]',
    inputs: [
      {
        box: { length: 4 },
        tags: ['a'],
        count: 5,
        crate: { length: { unit: 'cm' } },
      },
      { box: { length: null }, tags: [], count: true, crate: { length: {} } },
    ],
  },
  'a guard on the length of a list': {
    source: `function() {
      if (!this.items?.length) return 'No items';
      return this.items.length === 1 ? '1 item' : \`\${this.items.length} items\`;
    }`,
    bxl: 'if (js_truthy(js_length(.items)) | not) then "No items" else if (js_length(.items) == 1) then "1 item" else "\\(js_string(js_length(.items))) items" end end',
    inputs: [{ items: [] }, { items: null }, { items: [1] }, { items: [1, 2] }],
  },
  'a trimmed title with a fallback': {
    source: `function() {
      return this.title?.trim() || 'Untitled';
    }`,
    bxl: '((js_trim(.title)) as $value | if js_truthy($value) then $value else "Untitled" end)',
    inputs: [{ title: '  Sample\u00a0\n' }, { title: '   ' }, { title: null }],
  },
  'slice, on a string and on a list, from each end': {
    source: `function() {
      return [this.v.slice(), this.v.slice(1), this.v.slice(-2), this.v.slice(0, -1), this.v.slice(this.from, 2), this.v.slice(1, undefined), this.v.slice(1.9, 99)];
    }`,
    bxl: '[js_slice(.v; 0), js_slice(.v; 1), js_slice(.v; -2), js_slice(.v; 0; -1), js_slice(.v; .from; 2), js_slice(.v; 1), js_slice(.v; 1.9; 99)]',
    inputs: [
      { v: 'a\u{1F600}bc', from: null },
      { v: ['a', 'b', 'c'], from: -2 },
      { v: '', from: 1 },
      { v: [], from: 0 },
    ],
  },
  'a slice, then a list method, and one end from a length': {
    source: `function() {
      return this.tags?.slice(0, 2).map((t) => t.toUpperCase()).join(', ') ?? this.name.slice(0, this.name.length - 1);
    }`,
    bxl: '((((js_slice(.tags; 0; 2)) as $list | if $list == null then null else js_join([$list[] as $t | js_upper($t)]; ", ") end)) as $value | if $value == null then js_slice(.name; 0; js_sub(js_length(.name); 1)) else $value end)',
    inputs: [
      { tags: ['a', 'b', 'c'], name: 'Sample' },
      { tags: null, name: 'Sample' },
    ],
  },
  'substring, which swaps its ends and has no negative one': {
    source: `function() {
      return [this.v.substring(3), this.v.substring(3, 1), this.v.substring(-2, 2), this.v.substring(this.from, undefined)];
    }`,
    bxl: '[js_substring(.v; 3), js_substring(.v; 3; 1), js_substring(.v; -2; 2), js_substring(.v; .from)]',
    inputs: [
      { v: 'Sample', from: 2 },
      { v: 'ab', from: null },
    ],
  },
  'initials from split names, in upper and lower case': {
    source: `function() {
      const parts = (this.name ?? '').trim().split(' ');
      return \`\${parts.map((p) => p[0]?.toUpperCase() ?? '').join('')} \${this.name?.toLowerCase() ?? ''}\`;
    }`,
    bxl: '(js_split(js_trim(if .name == null then "" else .name end); " ")) as $parts | "\\(js_join([$parts[] as $p | ((js_upper(js_index($p; 0))) as $value | if $value == null then "" else $value end)]; "")) \\(js_string(((js_lower(.name)) as $value_2 | if $value_2 == null then "" else $value_2 end)))"',
    inputs: [{ name: ' Sample Stra\u00dfe ' }, { name: '' }, { name: null }],
  },
  'split with a limit, and into characters': {
    source: `function() {
      return [this.path.split('/', 2), this.path.split(''), this.path.split('/', undefined), this.path.split('/', -1)];
    }`,
    bxl: '[js_split(.path; "/"; 2), js_split(.path; ""), js_split(.path; "/"), js_split(.path; "/"; -1)]',
    inputs: [{ path: 'a/b/c' }, { path: '' }, { path: '\u{1F600}' }],
  },
  'includes, on a string and on a list': {
    source: `function() {
      return [this.v.includes('b'), this.v.includes(this.search), this.v.includes('a', 1), !this.v.includes('z'), this.w?.includes('a') ? 'in' : 'out'];
    }`,
    bxl: '[js_includes(.v; "b"), js_includes(.v; .search), js_includes(.v; "a"; 1), (js_truthy(js_includes(.v; "z")) | not), if js_truthy(js_includes(.w; "a")) then "in" else "out" end]',
    inputs: [
      { v: 'abc', search: 5, w: 'cat' },
      { v: 'a5', search: 5, w: ['cat'] },
      { v: ['a', 'b', '5'], search: 5, w: ['a'] },
      { v: ['ab', 5, NaN], search: NaN, w: null },
      { v: [5], search: [5], w: [] },
    ],
  },
  'startsWith and endsWith, with and without a position': {
    source: `function() {
      return [this.v.startsWith('ab'), this.v.startsWith('b', 1), this.v.endsWith('bc'), this.v.endsWith('ab', 2), this.v.endsWith('bc', undefined), \`\${String(this.v).startsWith('a')}\`];
    }`,
    bxl: '[js_starts_with(.v; "ab"), js_starts_with(.v; "b"; 1), js_ends_with(.v; "bc"), js_ends_with(.v; "ab"; 2), js_ends_with(.v; "bc"), "\\(js_string(js_starts_with(js_string(.v); "a")))"]',
    inputs: [{ v: 'abc' }, { v: 'bc' }, { v: '' }],
  },
  'padStart, with and without a fill': {
    source: `function() {
      return [String(this.n).padStart(3, '0'), String(this.n).padStart(3), String(this.n).padStart(-1, 'x'), String(this.n).padStart(7, 'ab'), String(this.n).padStart(3, '')];
    }`,
    bxl: '[js_pad_start(js_string(.n); 3; "0"), js_pad_start(js_string(.n); 3), js_pad_start(js_string(.n); -1; "x"), js_pad_start(js_string(.n); 7; "ab"), js_pad_start(js_string(.n); 3; "")]',
    inputs: [{ n: 7 }, { n: 1234 }, { n: null }],
  },
  'replace with a string, which replaces the first and reads $ patterns': {
    source: `function() {
      return [this.v.replace('-', ' '), this.v.replace('b', '[$&$$]'), this.v.replace('.', this.w), this.v.replace('', '>')];
    }`,
    bxl: '[js_replace(.v; "-"; " "), js_replace(.v; "b"; "[\\u0024&\\u0024\\u0024]"), js_replace(.v; "."; .w), js_replace(.v; ""; ">")]',
    inputs: [
      { v: 'a-b-c', w: 'x' },
      { v: 'a.b.c', w: null },
      { v: '', w: 1 },
    ],
  },
  'toFixed, back to a number and in text': {
    source: `function(this: Photo) {
      if (!this.width || !this.height) return undefined;
      return [Number((this.width / this.height).toFixed(4)), \`\${Math.abs(this.width).toFixed(1)}°\`, this.width.toFixed(), this.width.toFixed(undefined), this.depth?.toFixed(this.digits)];
    }`,
    bxl: 'if ((js_truthy(.width) | not) or (js_truthy(.height) | not)) then null else [js_number(js_to_fixed(js_div(.width; .height); 4)), "\\(js_to_fixed(js_abs(.width); 1))°", js_to_fixed(.width; 0), js_to_fixed(.width; null), js_to_fixed(.depth; .digits)] end',
    inputs: [
      { width: 16, height: 9, depth: 1.005, digits: 2 },
      { width: 1e21, height: 3, depth: -0.5, digits: null },
      { width: NaN, height: 3, depth: 1, digits: 1 },
      { width: -2.5, height: Infinity, depth: null, digits: 1 },
      { width: 0, height: 1, depth: 1, digits: 1 },
    ],
  },
  'toLocaleString for a pinned locale': {
    source: `function(this: Grant) {
      return \`\${(this.shares ?? 0).toLocaleString('en-US')} shares\`;
    }`,
    bxl: '"\\(js_to_locale_string(if .shares == null then 0 else .shares end)) shares"',
    inputs: [
      { shares: 1234567.8915 },
      { shares: -1200 },
      { shares: NaN },
      { shares: null },
    ],
  },
  'tests for a number, which convert it or do not': {
    source: `function(this: Reading) {
      return [Number.isFinite(this.v), isFinite(this.v), Number.isNaN(this.v), isNaN(this.v ?? 'x'), isNaN(Number(this.v ?? 'x')), Math.trunc(this.v)];
    }`,
    bxl: '[js_number_is_finite(.v), js_is_finite(.v), js_number_is_nan(.v), js_is_nan(if .v == null then "x" else .v end), js_is_nan(js_number(if .v == null then "x" else .v end)), js_trunc(.v)]',
    inputs: [
      { v: 1.9 },
      { v: -1.9 },
      { v: '1.9' },
      { v: 'x' },
      { v: '' },
      { v: NaN },
      { v: -Infinity },
      { v: true },
      { v: null },
      { v: [] },
      { v: new Date(NaN) },
      { v: new Date(5) },
    ],
  },
  'a guard with Number.isFinite, whose result is a boolean': {
    source: `function(this: Reading) {
      if (!Number.isFinite(this.v)) return 'none';
      return this.v;
    }`,
    bxl: 'if (js_number_is_finite(.v) | not) then "none" else .v end',
    inputs: [{ v: 1 }, { v: NaN }, { v: '1' }, { v: null }],
  },
  'parseFloat, called and as a callback': {
    source: `function(this: Reading) {
      return [parseFloat(this.v), Number.parseFloat(this.v), Number.isNaN(parseFloat(this.v)), (this.list ?? []).map(parseFloat)];
    }`,
    bxl: '[js_parse_float(.v), js_parse_float(.v), js_number_is_nan(js_parse_float(.v)), [(if .list == null then [] else .list end)[] as $item | js_parse_float($item)]]',
    inputs: [
      { v: ' 12.5kg', list: ['1e3x', '.5', '-', 7, null, [3, 4]] },
      { v: '$5', list: null },
      { v: null, list: [] },
      { list: [] },
    ],
  },
  'a stored date read as a number and in UTC': {
    source: `function(this: Shift) {
      const d = new Date(this.at);
      return [d.getTime(), d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCDay(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()];
    }`,
    bxl: '(js_date(.at)) as $d | [js_get_time($d), js_get_utc_full_year($d), js_get_utc_month($d), js_get_utc_date($d), js_get_utc_day($d), js_get_utc_hours($d), js_get_utc_minutes($d), js_get_utc_seconds($d), js_get_utc_milliseconds($d)]',
    inputs: [
      { at: '2026-12-21' },
      { at: '2026-12-21T23:30:05.125-05:30' },
      { at: new Date('2026-01-31T23:59:59.999Z') },
      { at: 1700000000123.7 },
      { at: 9e15 },
      { at: 'not a date' },
      { at: '' },
      { at: new Date(NaN) },
      { at: null },
    ],
  },
  'a stored date given as the value': {
    source: `function(this: Shift) {
      return new Date(this.at);
    }`,
    bxl: 'js_date(.at)',
    inputs: [
      { at: '2026-12-21T09:00:00Z' },
      { at: 'soon' },
      { at: new Date(5) },
    ],
  },
  'a day from toISOString': {
    source: `function(this: Entry) {
      return this.createdAt ? this.createdAt.toISOString().slice(0, 10) : '';
    }`,
    bxl: 'if js_truthy(.createdAt) then js_slice(js_to_iso_string(.createdAt); 0; 10) else "" end',
    inputs: [
      { createdAt: new Date('2026-12-21T23:30:00Z') },
      { createdAt: null },
    ],
  },
  'the last day of a quarter with Date.UTC': {
    source: `function(this: Quarter) {
      return new Date(Date.UTC(this.year, this.quarter * 3, 0)).toISOString().slice(0, 10);
    }`,
    bxl: 'js_slice(js_to_iso_string(js_date(js_date_utc([.year, js_mul(.quarter; 3), 0]))); 0; 10)',
    inputs: [
      { year: 2026, quarter: 1 },
      { year: 2028, quarter: 4 },
      { year: 26, quarter: 2 },
    ],
  },
  'minutes between two dates, with a guard for an invalid one': {
    source: `function(this: Shift) {
      const from = new Date(this.from ?? '').getTime();
      const to = new Date(this.to ?? '');
      if (isNaN(from) || isNaN(to.getTime()) || isNaN(to)) return 'invalid';
      return Math.round((to.getTime() - from) / 60000);
    }`,
    bxl: '(js_get_time(js_date(if .from == null then "" else .from end))) as $from | (js_date(if .to == null then "" else .to end)) as $to | if ((js_is_nan($from) or js_is_nan(js_get_time($to))) or js_is_nan($to)) then "invalid" else js_round(js_div(js_sub(js_get_time($to); $from); 60000)) end',
    inputs: [
      { from: '2026-12-21T09:00Z', to: '2026-12-21T17:45Z' },
      { from: '2026-12-21', to: 'later' },
      { from: new Date(NaN), to: '2026-12-21' },
      { to: '2026-12-21' },
      { from: '2026-12-21', to: null },
    ],
  },
  'a guard on the time of a field that is a date already': {
    source: `function(this: Shift) {
      return !this.at || isNaN(this.at.getTime()) ? 'none' : this.at.getUTCFullYear();
    }`,
    bxl: 'if ((js_truthy(.at) | not) or js_is_nan(js_get_time(.at))) then "none" else js_get_utc_full_year(.at) end',
    inputs: [
      { at: new Date('2026-12-21') },
      { at: new Date(NaN) },
      { at: null },
    ],
  },
  'dates compared by their instants': {
    source: `function(this: Term) {
      return [new Date(this.a) < new Date(this.b), new Date(this.a) >= new Date(this.b), new Date(this.a).getTime() === 1797811200000, this.a > this.b];
    }`,
    bxl: '[js_lt(js_date(.a); js_date(.b)), js_le(js_date(.b); js_date(.a)), (js_get_time(js_date(.a)) == 1797811200000), js_lt(.b; .a)]',
    inputs: [
      { a: new Date('2026-12-21'), b: new Date('2026-12-22') },
      { a: new Date('2026-12-21'), b: new Date('2026-12-21') },
      { a: new Date('2026-12-22'), b: new Date('2026-12-21') },
      { a: new Date('2026-12-21'), b: new Date(NaN) },
    ],
  },
  'an optional chain that skips a date method': {
    source: `function(this: Entry) {
      return this.at?.getTime() ?? 'none';
    }`,
    bxl: '((js_get_time(.at)) as $value | if $value == null then "none" else $value end)',
    inputs: [{ at: new Date(5) }, { at: null }],
  },
  'an optional chain that skips every string method after it': {
    source: `function() {
      return this.owner?.email.trim().split('@')[0].slice(0, 3).padStart(5, '.') ?? 'none';
    }`,
    bxl: '((js_pad_start(js_slice(js_index(js_split(js_trim(.owner.email); "@"); 0); 0; 3); 5; ".")) as $value | if $value == null then "none" else $value end)',
    inputs: [{ owner: { email: ' sample@example.com ' } }, { owner: null }],
  },
  'arguments past the last parameter': {
    source: `function() {
      return this.v.trim(1) + this.v.toUpperCase(this.w) + this.v.slice(0, 1, 2);
    }`,
    bxl: 'js_add(js_add(js_trim(.v); js_upper(.v)); js_slice(.v; 0; 1))',
    inputs: [{ v: ' ab ', w: 'x' }],
  },
  'find, some and every, which stop at the element that decides them': {
    source: `function() {
      const late = this.items.find((i) => i.due > this.now);
      return [late?.name ?? 'none', this.items.some((i) => i.due > this.now), this.items.every(({ due }, index) => due > index), this.items.some((i, x, all) => i.due === 5 && x === 0) ? 'y' : 'n'];
    }`,
    bxl: '(if .items == null then null else first((.items[] as $i | if js_lt(.now; $i.due) then $i else empty end), null) end) as $late | [if $late.name == null then "none" else $late.name end, if .items == null then null else any(.items[] as $i_2 | js_lt(.now; $i_2.due); .) end, if .items == null then null else all((.items | to_entries[]) as {key: $index_3, value: $item} | $item.due as $due | js_lt($index_3; $due); .) end, if js_truthy(if .items == null then null else any(.items as $list | ($list | to_entries[]) as {key: $x, value: $i_3} | (($i_3.due == 5) and ($x == 0)); .) end) then "y" else "n" end]',
    inputs: [
      {
        now: 3,
        items: [
          { due: 2, name: 'A' },
          { due: 5, name: 'B' },
          { due: 6, name: 'C' },
        ],
      },
      {
        now: 9,
        items: [
          { due: 5, name: 'A' },
          { due: 0, name: 'B' },
        ],
      },
      { now: 0, items: [] },
    ],
  },
  "a list search that stops before an element it can't read": {
    source: `function() {
      return [this.items.find((i) => i.tags.length > 0).name, this.items.some((i) => i.n.code === 'A'), this.items.every((i) => i.n.code === 'B')];
    }`,
    bxl: '[(if .items == null then null else first((.items[] as $i | if js_lt(0; js_length($i.tags)) then $i else empty end), null) end).name, if .items == null then null else any(.items[] as $i_2 | ($i_2.n.code == "A"); .) end, if .items == null then null else all(.items[] as $i_3 | ($i_3.n.code == "B"); .) end]',
    inputs: [
      {
        items: [
          { tags: ['x'], name: 'A', n: { code: 'A' } },
          { tags: [], name: 'B', n: 'text' },
        ],
      },
    ],
  },
  'list searches through an optional chain, and by Boolean': {
    source: `function() {
      return [this.items?.find((i) => i.ok)?.name ?? 'none', this.items?.some(Boolean) ?? 'none', this.items?.every(Boolean) ? 'all' : 'some', !this.items?.some((i) => i.ok)];
    }`,
    bxl: '[(((if .items == null then null else first((.items[] as $i | if js_truthy($i.ok) then $i else empty end), null) end).name) as $value | if $value == null then "none" else $value end), ((if .items == null then null else any(.items[] as $item | js_truthy($item); .) end) as $value_2 | if $value_2 == null then "none" else $value_2 end), if js_truthy(if .items == null then null else all(.items[] as $item_2 | js_truthy($item_2); .) end) then "all" else "some" end, (js_truthy(if .items == null then null else any(.items[] as $i_2 | js_truthy($i_2.ok); .) end) | not)]',
    inputs: [
      { items: [{ ok: true, name: 'A' }, null] },
      { items: [] },
      { items: null },
    ],
  },
  'flatMap and flat, which flatten one level unless told': {
    source: `function() {
      return [this.rows.flatMap((r) => r.tags ?? r.name), this.rows.map((r) => r.nested ?? []).flat(), this.deep.flat(), this.deep.flat(undefined), this.deep.flat(2), this.deep.flat(Infinity), this.deep.flat(0), this.gone?.flatMap((g) => g.tags) ?? 'none'];
    }`,
    bxl: '[if .rows == null then null else js_flat([.rows[] as $r | if $r.tags == null then $r.name else $r.tags end]; 1) end, js_flat(if .rows == null then null else [.rows[] as $r_2 | if $r_2.nested == null then [] else $r_2.nested end] end; 1), js_flat(.deep; 1), js_flat(.deep; 1), js_flat(.deep; 2), js_flat(.deep; infinite), js_flat(.deep; 0), ((if .gone == null then null else js_flat([.gone[] as $g | $g.tags]; 1) end) as $value | if $value == null then "none" else $value end)]',
    inputs: [
      {
        rows: [
          { tags: ['a', 'b'] },
          { name: 'c', tags: null },
          { tags: [['d']], nested: [[1], 2] },
        ],
        deep: [1, [2, [3, [4, []]]], null],
        gone: null,
      },
    ],
  },
  'indexOf, on a string and on a list': {
    source: `function() {
      return [this.v.indexOf('b'), this.v.indexOf('a', 1), this.v.indexOf(this.search), this.v.indexOf('z') === -1 ? 'out' : 'in', this.w?.indexOf('a') ?? 'none'];
    }`,
    bxl: '[js_index_of(.v; "b"), js_index_of(.v; "a"; 1), js_index_of(.v; .search), if (js_index_of(.v; "z") == -1) then "out" else "in" end, ((js_index_of(.w; "a")) as $value | if $value == null then "none" else $value end)]',
    inputs: [
      { v: 'abca', search: 5, w: 'cat' },
      { v: ['a', 'b', '5', 'a'], search: 5, w: ['cat'] },
      { v: [NaN, 5], search: NaN, w: null },
      { v: ['5'], search: ['5'], w: [] },
    ],
  },
  'a spread, of a list and of a string': {
    source: `function() {
      return [[...this.a], [...this.a, 'x', ...this.s], [...(this.none ?? [])].length];
    }`,
    bxl: '[js_spread(.a), [js_spread(.a)[], "x", js_spread(.s)[]], js_length(js_spread(if .none == null then [] else .none end))]',
    inputs: [
      { a: [1, null, [2]], s: 'a\u{1F600}', none: null },
      { a: [], s: '', none: [1] },
    ],
  },
  'sort without a comparator, which compares as text': {
    source: `function() {
      return [[...this.v].sort(), this.v.slice().sort(undefined), this.v.map((x) => String(x)).sort().slice(-1)[0] ?? 'none'];
    }`,
    bxl: '[js_sort(js_spread(.v)), ((js_slice(.v; 0)) as $list | if $list == null then null else js_sort($list) end), ((js_index(js_slice(if .v == null then null else js_sort([.v[] as $x | js_string($x)]) end; -1); 0)) as $value | if $value == null then "none" else $value end)]',
    inputs: [
      { v: [10, 9, 1, 'b', 'B', '\u{1F600}', '\uffff', true, null, [2, 1]] },
      { v: ['only'] },
      { v: [] },
    ],
  },
  'sort by keys the comparator names first': {
    source: `function() {
      return [
        ...[...this.items].sort((a, b) => {
          let aTime = a?.at ? new Date(a.at).getTime() : 0;
          let bTime = b?.at ? new Date(b.at).getTime() : 0;
          return bTime - aTime;
        }).slice(0, 3).map((i) => i.id),
        ...[...this.items].sort((a, b) => { const d = a.rank - b.rank; return d; }).map((i) => i.id),
        ...[...this.items].sort((a, b) => { const x = a.id, y = b.id; if (x < y) return 1; return x > y ? -1 : 0; }).map((i) => i.id),
      ];
    }`,
    bxl: '[js_spread([(js_slice(((js_spread(.items)) as $list | js_sort($list; [$list[] as $a | [if js_truthy($a.at) then js_get_time(js_date($a.at)) else 0 end]]; "b - a")); 0; 3))[] as $i | $i.id])[], js_spread([(((js_spread(.items)) as $list_2 | js_sort($list_2; [$list_2[] as $a_2 | [$a_2.rank]]; "a - b")))[] as $i_2 | $i_2.id])[], js_spread([(((js_spread(.items)) as $list_3 | js_sort($list_3; [$list_3[] as $a_3 | [$a_3.id]]; "b < a")))[] as $i_3 | $i_3.id])[]]',
    inputs: [
      {
        items: [
          { id: 'a', rank: 3, at: '2026-01-02T00:00:00Z' },
          { id: 'b', rank: 1 },
          { id: 'c', rank: 2, at: '2026-03-02T00:00:00Z' },
          { id: 'd', rank: 1, at: '2025-03-02T00:00:00Z' },
        ],
      },
      { items: [] },
    ],
  },
  'arithmetic in a constant': {
    source: `function() {
      const LIMITS = { day: 24 * 60, half: 1 / 2 };
      return [LIMITS[this.k] ?? 'none', this.n * LIMITS.day];
    }`,
    bxl: '({"day": 1440, "half": 0.5}) as $LIMITS | [((js_index($LIMITS; .k)) as $value | if $value == null then "none" else $value end), js_mul(.n; $LIMITS.day)]',
    inputs: [
      { k: 'day', n: 2 },
      { k: 'half', n: 1 },
      { k: 'x', n: 0 },
    ],
  },
  'sort by a difference, keeping the order of equals': {
    source: `function() {
      const byRank = [...this.items].sort((a, b) => a.rank - b.rank);
      return [byRank.map((i) => i.id).join(), [...this.items].sort((a, b) => (b.rank ?? 2) - (a.rank ?? 2)).map((i) => i.id).join(), this.items.filter((i) => i.rank).sort((x, y) => Number(x.rank) * this.k - Number(y.rank) * this.k)[0]?.id ?? 'none'];
    }`,
    bxl: '(((js_spread(.items)) as $list | js_sort($list; [$list[] as $a | [$a.rank]]; "a - b"))) as $byRank | [js_join([$byRank[] as $i | $i.id]; ","), js_join([(((js_spread(.items)) as $list_2 | js_sort($list_2; [$list_2[] as $a_2 | [if $a_2.rank == null then 2 else $a_2.rank end]]; "b - a")))[] as $i_2 | $i_2.id]; ","), (((js_index(if .items == null then null else ([.items[] as $i_3 | if js_truthy($i_3.rank) then $i_3 else empty end] as $list_3 | js_sort($list_3; [$list_3[] as $x | [js_mul(js_number($x.rank); .k)]]; "a - b")) end; 0)).id) as $value | if $value == null then "none" else $value end)]',
    inputs: [
      {
        k: -1,
        items: [
          { id: 'a', rank: 2 },
          { id: 'b', rank: '1' },
          { id: 'c', rank: 2 },
          { id: 'd', rank: null },
          { id: 'e', rank: 'x' },
          { id: 'f', rank: 1 },
        ],
      },
      { k: 1, items: [] },
    ],
  },
  'sort by text, then by another key': {
    source: `function() {
      return this.items.slice().sort((a, b) => a.name.localeCompare(b.name) || b.n - a.n).map((i) => \`\${i.name}\${i.n}\`).join(' ');
    }`,
    bxl: '((js_slice(.items; 0)) as $list | if $list == null then null else js_join([(js_sort($list; [$list[] as $a | [$a.name, $a.n]]; "a.localeCompare(b) || b - a"))[] as $i | "\\(js_string($i.name))\\(js_string($i.n))"]; " ") end)',
    inputs: [
      {
        items: [
          { name: 'b', n: 1 },
          { name: 'B', n: 1 },
          { name: '\u00e9', n: 1 },
          { name: 'a', n: 1 },
          { name: 'a', n: 2 },
          { name: 'f', n: 0 },
        ],
      },
    ],
  },
  'sort by < and >, as a conditional and as ifs, up and down': {
    source: `function() {
      const up = [...this.items].sort((a, b) => (a.v < b.v ? -1 : a.v > b.v ? 1 : 0));
      const down = [...this.items].sort(({ v: left }, { v: right }) => {
        if (left > right) return -1;
        else if (left < right) { return 1; }
        return 0;
      });
      const flipped = [...this.items].sort((a, b) => (b.v > a.v ? 1 : b.v < a.v ? -1 : 0));
      return [up, down, flipped].map((l) => l.map((i) => i.id).join(''));
    }`,
    bxl: '(((js_spread(.items)) as $list | js_sort($list; [$list[] as $a | [$a.v]]; "a < b"))) as $up | (((js_spread(.items)) as $list_2 | js_sort($list_2; [$list_2[] as $item | [$item.v]]; "b < a"))) as $down | (((js_spread(.items)) as $list_3 | js_sort($list_3; [$list_3[] as $a_2 | [$a_2.v]]; "b < a"))) as $flipped | [[$up, $down, $flipped][] as $l | if $l == null then null else js_join([$l[] as $i | $i.id]; "") end]',
    inputs: [
      {
        items: [
          { id: 1, v: 'b' },
          { id: 2, v: 'a' },
          { id: 3, v: 'b' },
          { id: 4, v: 'B' },
        ],
      },
      {
        items: [
          { id: 1, v: 2 },
          { id: 2, v: null },
          { id: 3, v: '10' },
          { id: 4, v: 'x' },
          { id: 5, v: 1 },
        ],
      },
    ],
  },
  'reverse of a list the body just built': {
    source: `function() {
      const names = this.names.map((name) => name.first);
      return [[...this.tags].reverse(), names.slice().reverse().join(' '), this.tags.filter(Boolean).reverse(), this.extra?.slice().reverse()];
    }`,
    bxl: '(if .names == null then null else [.names[] as $name | $name.first] end) as $names | [(js_spread(.tags) | reverse), ((js_slice($names; 0)) as $list | if $list == null then null else js_join(($list | reverse); " ") end), if .tags == null then null else ([.tags[] as $item | if js_truthy($item) then $item else empty end] | reverse) end, ((js_slice(.extra; 0)) as $list_2 | if $list_2 == null then null else ($list_2 | reverse) end)]',
    inputs: [
      { names: [{ first: 'A' }, { first: 'B' }], tags: ['x', '', 'y'] },
      { names: [], tags: [], extra: [] },
      { names: [{ first: null }], tags: [3, 1, 2], extra: [1, 2] },
    ],
  },
  'Array.isArray of a list, text, an object and nothing': {
    source: `function() {
      if (Array.isArray(this.value) && this.value.length > 0) { return this.value[0]; }
      return [Array.isArray(this.value), !Array.isArray(this.value) || this.none, Array.isArray(undefined)];
    }`,
    bxl: 'if (((.value | type) == "array") and js_lt(0; js_length(.value))) then js_index(.value; 0) else [((.value | type) == "array"), (((((.value | type) == "array") | not)) as $value | if $value then $value else .none end), ((null | type) == "array")] end',
    inputs: [
      { value: ['first', 'second'] },
      { value: [] },
      { value: 'text' },
      { value: { length: 2, 0: 'a' } },
      { value: 4 },
      { value: null },
      {},
    ],
  },
  'a list of variables that may have no value, keeping the ones that do': {
    source: `function() {
      let route;
      let flight;
      if (this.from && this.to) { route = \`${'${this.from}'} to ${'${this.to}'}\`; }
      if (this.number) { flight = 'Flt. ' + this.number; }
      return [route, flight, undefined].filter(Boolean).join(' ');
    }`,
    bxl: '(if js_truthy(if js_truthy(.from) then .to else .from end) then "\\(js_string(.from)) to \\(js_string(.to))" else null end) as $route_2 | (if js_truthy(.number) then js_add("Flt. "; .number) else null end) as $flight_2 | js_join([[$route_2, $flight_2, null][] as $item | if js_truthy($item) then $item else empty end]; " ")',
    inputs: [
      { from: 'JFK', to: 'LAX', number: '101' },
      { from: 'JFK', number: '101' },
      { from: 'JFK', to: 'LAX' },
      {},
    ],
  },
  'sort through an optional chain and inside a reduce': {
    source: `function() {
      return [this.gone?.map((x) => x).sort((a, b) => a - b) ?? 'none', this.items.reduce((acc, i) => [...acc, i].sort((a, b) => b * this.k - a * this.k).slice(0, 2), [])];
    }`,
    bxl: '[((if .gone == null then null else ([.gone[] as $x | $x] as $list | js_sort($list; [$list[] as $a | [$a]]; "a - b")) end) as $value | if $value == null then "none" else $value end), if .items == null then null else (. as $card | reduce .items[] as $i ([]; . as $acc | js_slice(([js_spread($acc)[], $i] as $list_2 | js_sort($list_2; [$list_2[] as $a_2 | [js_mul($a_2; $card.k)]]; "b - a")); 0; 2))) end]',
    inputs: [
      { gone: null, k: 2, items: [3, 1, 2] },
      { gone: [2, 1], k: -1, items: [3, 1, 2] },
    ],
  },
  'TypeScript casts and logging': {
    source: `function(this: Note) {
      console.log('computing');
      type Name = string;
      const authorName: Name = (this.author as any)?.cardInfo?.title || 'Author';
      return authorName!;
    }`,
    bxl: '(if js_truthy(.author.cardInfo.title) then .author.cardInfo.title else "Author" end) as $authorName | $authorName',
    inputs: [
      { author: { cardInfo: { title: 'Sample Author' } } },
      { author: null },
    ],
  },
  "the card's type name": {
    source: 'function() { return this.constructor.displayName; }',
    bxl: 'cardDisplayName',
    inputs: [{}],
    types: BOOKING_TYPES,
  },
  'the type name in a fallback title': {
    source: `function(this: Booking) {
      return this.holder?.name ?? \`Untitled \${this.constructor.displayName}\`;
    }`,
    bxl: 'if .holder.name == null then "Untitled \\(cardDisplayName)" else .holder.name end',
    inputs: [{ holder: { name: 'Sample' } }, { holder: null }],
    types: BOOKING_TYPES,
  },
  'the type name through a cast, held in a constant': {
    source: `function(this: Booking) {
      let name = (this.constructor as typeof Booking).displayName;
      return \`\${name} · \${this.period ?? ''}\`;
    }`,
    bxl: 'cardDisplayName as $name | "\\($name) · \\(js_string(if .period == null then "" else .period end))"',
    inputs: [{ period: 'May' }, { period: null }],
    types: BOOKING_TYPES,
  },
  'the type name through optional chains, casts and string keys': {
    source: `function(this: Booking) {
      return [
        this.constructor?.displayName,
        (this as any)?.constructor!.displayName,
        (this.constructor as unknown as typeof Booking)?.['displayName'],
        this['constructor'].displayName?.[0],
      ];
    }`,
    bxl: '[cardDisplayName, cardDisplayName, cardDisplayName, js_index(cardDisplayName; 0)]',
    inputs: [{}],
    types: BOOKING_TYPES,
  },
  'the type name as an operand': {
    source: `function(this: Booking) {
      return this.constructor.displayName === 'Booking'
        ? this.constructor.displayName || 'None'
        : this.code + this.constructor.displayName;
    }`,
    bxl: 'if (cardDisplayName == "Booking") then if js_truthy(cardDisplayName) then cardDisplayName else "None" end else js_add(.code; cardDisplayName) end',
    inputs: [{ code: 7 }],
    types: BOOKING_TYPES,
  },
  'string methods on the type name': {
    source: `function(this: Booking) {
      return this.seats.reduce(
        (text, seat) => text + this.constructor.displayName.slice(0, 4) + seat,
        this.constructor.displayName.toUpperCase() + this.constructor.displayName.length,
      );
    }`,
    bxl: 'if .seats == null then null else (. as $card | reduce .seats[] as $seat (js_add(js_upper(cardDisplayName); js_length(cardDisplayName)); . as $text | js_add(js_add($text; js_slice(($card | cardDisplayName); 0; 4)); $seat))) end',
    inputs: [{ seats: [1, 2] }, { seats: [] }],
    types: BOOKING_TYPES,
  },
  'the type name in list callbacks, where a reduce replaces the card': {
    source: `function(this: Booking) {
      return this.seats.map((seat) => this.constructor.displayName + seat)
        .reduce((text, seat) => text + seat + this.constructor.displayName, '');
    }`,
    bxl: 'if .seats == null then null else (. as $card | reduce [.seats[] as $seat | js_add(cardDisplayName; $seat)][] as $seat_2 (""; . as $text | js_add(js_add($text; $seat_2); ($card | cardDisplayName)))) end',
    inputs: [{ seats: [1, 2] }, { seats: [] }],
    types: BOOKING_TYPES,
  },
  'the type name in list searches, a spread and the keys of a sort': {
    source: `function(this: Booking) {
      const type = this.constructor.displayName;
      return [
        ...this.names,
        this.names.find((name) => name.includes(this.constructor.displayName)),
        this.names.some((name) => name.startsWith(this.constructor.displayName)),
        this.names.indexOf(this.constructor.displayName),
        ...this.names.flatMap((name) => [name, this.constructor.displayName]),
        ...[...this.names].sort((a, b) =>
          a.replace(this.constructor.displayName, '').length - b.replace(this.constructor.displayName, '').length),
        this.names.reduce((text, name) => text + [name].some((n) => n < this.constructor.displayName), type),
      ];
    }`,
    bxl: 'cardDisplayName as $type | [js_spread(.names)[], if .names == null then null else first((.names[] as $name | if js_truthy(js_includes($name; cardDisplayName)) then $name else empty end), null) end, if .names == null then null else any(.names[] as $name_2 | js_truthy(js_starts_with($name_2; cardDisplayName)); .) end, js_index_of(.names; cardDisplayName), js_spread(if .names == null then null else js_flat([.names[] as $name_3 | [$name_3, cardDisplayName]]; 1) end)[], js_spread(((js_spread(.names)) as $list | js_sort($list; [$list[] as $a | [js_length(js_replace($a; cardDisplayName; ""))]]; "a - b")))[], if .names == null then null else (. as $card | reduce .names[] as $name_4 ($type; . as $text | js_add($text; any([$name_4][] as $n | js_lt($n; ($card | cardDisplayName)); .)))) end]',
    inputs: [
      { names: ['Group Booking 1', 'Booking', 'Group Booking', 'Tour'] },
      { names: [] },
    ],
    types: BOOKING_TYPES,
  },
  'a table looked up by the type name, which is never null': {
    source: `function(this: Booking) {
      const CODES = { Booking: 'B', 'Group Booking': 'G', null: 'N' };
      const PLURALS = { Booking: 'Bookings' };
      return this.seats.reduce(
        (text, seat) => text + (CODES[this.constructor.displayName] ?? '-') + seat,
        PLURALS[this.constructor.displayName] ?? this.constructor.displayName,
      ) + ['Booking', 'Tour'].includes(this.constructor.displayName);
    }`,
    bxl: '({"Booking": "B", "Group Booking": "G", "null": "N"}) as $CODES | ({"Booking": "Bookings"}) as $PLURALS | js_add(if .seats == null then null else (. as $card | reduce .seats[] as $seat (((js_index($PLURALS; cardDisplayName)) as $value | if $value == null then cardDisplayName else $value end); . as $text | js_add(js_add($text; ((js_index($CODES; ($card | cardDisplayName))) as $value_2 | if $value_2 == null then "-" else $value_2 end)); $seat))) end; js_includes(["Booking", "Tour"]; cardDisplayName))',
    inputs: [{ seats: [1, 2] }, { seats: [] }],
    types: BOOKING_TYPES,
  },
  'the type name converted to a number, and beside a date and a formatted number':
    {
      source: `function(this: Booking) {
      return [
        isNaN(this.constructor.displayName as any),
        Number.isNaN(Number(this.constructor.displayName)),
        this.constructor.displayName.length.toFixed(1),
        this.constructor.displayName + ' ' + new Date(this.start).toISOString().slice(0, 10),
      ];
    }`,
      bxl: '[js_is_nan(cardDisplayName), js_number_is_nan(js_number(cardDisplayName)), js_to_fixed(js_length(cardDisplayName); 1), js_add(js_add(cardDisplayName; " "); js_slice(js_to_iso_string(js_date(.start)); 0; 10))]',
      inputs: [{ start: '2026-03-04T05:06:07.000Z' }],
      types: BOOKING_TYPES,
    },
  'the type name in a try and beside ===, where it cannot throw and is text': {
    source: `function(this: Booking) {
      try {
        const name = this.constructor.displayName;
        return this.constructor.displayName.toLowerCase() === String(this.kind)
          ? name
          : name === \`\${this.label} Booking\`;
      } catch {
        return 0;
      }
    }`,
    bxl: 'cardDisplayName as $name | if js_eq(js_lower(cardDisplayName); js_string(.kind)) then $name else js_eq($name; "\\(js_string(.label)) Booking") end',
    inputs: [
      { kind: 'booking', label: 'Group' },
      { kind: 'group booking', label: null },
    ],
    types: BOOKING_TYPES,
  },
  'a constant that may be undefined, converted only where it was tested': {
    source: `function() {
      const v = this.n ? \`v\${this.n}\` : undefined;
      const w = this.m ? this.m : undefined;
      if (v && w) return v + w;
      return [v ? \`(\${v})\` : 'none', (w && w + 1) || 0];
    }`,
    bxl: '(if js_truthy(.n) then "v\\(js_string(.n))" else null end) as $v | (if js_truthy(.m) then .m else null end) as $w | if js_truthy(if js_truthy($v) then $w else $v end) then js_add($v; $w) else [if js_truthy($v) then "(\\(js_string($v)))" else "none" end, ((if js_truthy($w) then js_add($w; 1) else $w end) as $value | if js_truthy($value) then $value else 0 end)] end',
    inputs: [
      { n: 1, m: 2 },
      { n: 3, m: 0 },
      { n: null, m: 4 },
      { n: 0, m: 0 },
    ],
  },
  'the type name in loops, and in a variable a loop reads or changes': {
    source: `function(this: Booking) {
      let type = this.constructor.displayName;
      let text = '', last = '';
      for (const seat of this.seats) {
        text += type + this.constructor.displayName + seat;
        last = this.constructor.displayName;
      }
      type = 'x';
      this.seats.forEach((seat) => { type += seat + this.constructor.displayName; });
      return [text, last, type];
    }`,
    bxl: 'cardDisplayName as $type | (. as $card | reduce js_spread(.seats)[] as $seat ({text: "", last: ""}; . as {text: $text, last: $last} | (js_add($text; js_add(js_add($type; ($card | cardDisplayName)); $seat))) as $text_2 | ($card | cardDisplayName) as $last_2 | {text: $text_2, last: $last_2})) as {text: $text_3, last: $last_3} | (. as $card_2 | reduce .seats[] as $seat_2 ("x"; . as $type_2 | js_add($type_2; js_add($seat_2; ($card_2 | cardDisplayName))))) as $type_4 | [$text_3, $last_3, $type_4]',
    inputs: [{ seats: [1, 2] }, { seats: [] }],
    types: BOOKING_TYPES,
  },
  'a try whose block cannot throw, whatever its catch returns': {
    source: `function(this: Model) {
      try {
        const name = this.model?.name ?? this.name ?? 'Unnamed Model';
        if (this.short) {
          return name;
        }
      } catch (e) {
        console.error('Model: no title', e);
        return [e.message];
      }
      return (this.model?.tags ?? []).map((t) => t?.name).join(', ');
    }`,
    bxl: '(((if .model.name == null then .name else .model.name end) as $value | if $value == null then "Unnamed Model" else $value end)) as $name | if js_truthy(.short) then $name else js_join([(if .model.tags == null then [] else .model.tags end)[] as $t | $t.name]; ", ") end',
    inputs: [
      { model: { name: 'M', tags: [{ name: 'a' }, null] }, short: true },
      { model: { name: 'M', tags: [{ name: 'a' }, null] }, short: false },
      { model: null, name: null, short: 1 },
      { model: null, name: null, short: 0 },
    ],
  },
  // Joining text and comparing take a bigint beside anything.
  'a try whose block works on a bigint without throwing': {
    source: `function() {
      try {
        if (this.count > 1) return this.count + ' items';
        return \`\${Number(this.count)} of \${-this.count}\`;
      } catch {
        return 'None';
      }
    }`,
    bxl: 'if js_lt(1; .count) then js_add(.count; " items") else "\\(js_string(js_number(.count))) of \\(js_string(js_neg(.count)))" end',
    inputs: [{ count: 3n }, { count: 1n }, { count: 2 }, { count: null }],
  },
  'a try whose string methods are called on text, at positions that are not bigints':
    {
      source: `function() {
        try {
          return (this.name ?? 'None').trim().slice(0, -1).padStart(4, this.fill ?? '-');
        } catch {
          return 0;
        }
      }`,
      bxl: 'js_pad_start(js_slice(js_trim(if .name == null then "None" else .name end); 0; -1); 4; if .fill == null then "-" else .fill end)',
      inputs: [
        { name: ' abc ', fill: '*' },
        { name: 'abcdefg', fill: 1n },
        { name: null, fill: null },
      ],
    },
  'a read after a try, which its catch does not cover': {
    source:
      "function() { try { if (this.a) return this.a; } catch { return 'x'; } return 'b' + this.b.c; }",
    bxl: 'if js_truthy(.a) then .a else js_add("b"; .b.c) end',
    inputs: [
      { a: 1, b: null },
      { a: 0, b: { c: 2 } },
    ],
  },
  'a try in a switch case and in a callback': {
    source:
      "function() { switch (this.k) { case 'a': try { return this.xs?.map((x) => { try { return x?.n; } catch { return 0; } }); } catch { return []; } case 'b': return 'B'; } return 'C'; }",
    bxl: 'if .k == "a" then if .xs == null then null else [.xs[] as $x | $x.n] end else if .k == "b" then "B" else "C" end end',
    inputs: [
      { k: 'a', xs: [{ n: 1 }, null] },
      { k: 'a', xs: null },
      { k: 'b' },
      { k: 'c' },
    ],
  },
  '=== between two values that are always primitives': {
    source: `function() {
      const name = String(this.name);
      return [
        this.a + this.b === this.c * 2,
        Number(this.a) !== Math.round(this.c),
        name === \`${'${this.first}'} x\`,
        (this.a > 1) === !this.c,
        (this.flag ? 'on' : 0) === this.a - 1,
        this.xs?.join('-') === this.ys?.join('-'),
        -this.a === -this.b,
      ];
    }`,
    bxl: '(js_string(.name)) as $name | [js_eq(js_add(.a; .b); js_mul(.c; 2)), (js_eq(js_number(.a); js_round(.c)) | not), js_eq($name; "\\(js_string(.first)) x"), js_eq(js_lt(1; .a); (js_truthy(.c) | not)), js_eq(if js_truthy(.flag) then "on" else 0 end; js_sub(.a; 1)), js_eq(if .xs == null then null else js_join(.xs; "-") end; if .ys == null then null else js_join(.ys; "-") end), js_eq(js_neg(.a); js_neg(.b))]',
    inputs: [
      {
        a: 1,
        b: 3,
        c: 2,
        name: 'A x',
        first: 'A',
        flag: false,
        xs: [1, 2],
        ys: ['1', '2'],
      },
      { a: 0, b: -0, c: 0, name: 0, first: 0, flag: true, xs: null, ys: null },
      {
        a: 'x',
        b: 'y',
        c: 'z',
        name: null,
        first: null,
        flag: 1,
        xs: [],
        ys: null,
      },
      {
        a: '1',
        b: 3,
        c: 6.5,
        name: '1 x',
        first: 1,
        flag: '',
        xs: [null],
        ys: [],
      },
    ],
  },
  '=== where one side is always text, a number or a boolean': {
    source: `function() {
      return [
        String(this.name) === this.a,
        this.a !== this.n * 2,
        this.a === !this.off,
        this.a === (this.off ? 'on' : 0),
        [this.a] === String(this.a),
        new Date(this.at ?? 0) === String(this.a),
        this.xs?.[0] === String(this.a),
        this.xs?.find((x) => x) === String(this.a),
        this.a?.length === Number(this.n),
        (this.off ? null : this.a) === String(this.a),
        this.name?.trim() === [this.a],
      ];
    }`,
    bxl: '[js_eq(js_string(.name); .a), (js_eq(.a; js_mul(.n; 2)) | not), js_eq(.a; (js_truthy(.off) | not)), js_eq(.a; if js_truthy(.off) then "on" else 0 end), js_eq([.a]; js_string(.a)), js_eq(js_date(if .at == null then 0 else .at end); js_string(.a)), js_eq(js_index(.xs; 0); js_string(.a)), js_eq(if .xs == null then null else first((.xs[] as $x | if js_truthy($x) then $x else empty end), null) end; js_string(.a)), js_eq(js_length(.a); js_number(.n)), js_eq(if js_truthy(.off) then null else .a end; js_string(.a)), js_eq(js_trim(.name); [.a])]',
    inputs: [
      { name: 'x', a: 'x', n: 1, off: false, at: 0, xs: ['x'] },
      { name: null, a: null, n: null, off: true, at: null, xs: null },
      { name: 'null', a: 4, n: 2, off: true, xs: [null, 4] },
      { name: 'true', a: true, n: 1, off: null, xs: [] },
      { name: '', a: 0, n: 0, off: 1, xs: ['0'] },
      { name: 'x', a: 'on', n: 2, off: true, xs: [[], 'on'] },
      { name: '[object Object]', a: {}, n: 0, off: '', xs: [{}] },
      { name: 'x', a: ['x'], n: 1, off: false, xs: [['x']] },
      {
        name: '2026-12-31T00:00:00.000Z',
        a: new Date('2026-12-31'),
        n: Date.UTC(2026, 11, 31) / 2,
        off: false,
        xs: [new Date('2026-12-31')],
      },
      { name: 'x', a: 10n, n: 5, off: false, xs: [10n] },
      { name: 'x', n: 1, off: false },
    ],
  },
  'a switch where one side is always text or a number': {
    source: `function() {
      switch (this.a) {
        case String(this.name): return 'name';
        case this.n * 2: return 'double';
      }
      switch (String(this.name)) {
        case this.b: return 'b';
        case this.xs?.[0]: return 'first';
        default: return 'other';
      }
    }`,
    bxl: 'if js_eq(.a; js_string(.name)) then "name" else if js_eq(.a; js_mul(.n; 2)) then "double" else (js_string(.name)) as $value | if js_eq($value; .b) then "b" else if js_eq($value; js_index(.xs; 0)) then "first" else "other" end end end end',
    inputs: [
      { a: 'x', name: 'x', n: 1 },
      { a: 4, name: 'x', n: 2 },
      { a: ['x'], name: 'x', n: 1, b: 'x' },
      { a: { x: 1 }, name: 'x', n: 1, b: ['x'], xs: ['x'] },
      { a: new Date(4), name: 'null', n: 2, b: null, xs: [null] },
      { name: 'y', n: 1, xs: [] },
    ],
  },
  '=== between the results of string methods': {
    source: `function() {
      return [
        this.a?.trim().toLowerCase() === this.b?.trim().toLowerCase(),
        this.a?.startsWith('x') !== this.b?.includes('x'),
        this.a?.replace('x', this.b).toUpperCase() === this.b?.substring(1).padStart(3),
      ];
    }`,
    bxl: '[js_eq(js_lower(js_trim(.a)); js_lower(js_trim(.b))), (js_eq(js_starts_with(.a; "x"); js_includes(.b; "x")) | not), js_eq(js_upper(js_replace(.a; "x"; .b)); js_pad_start(js_substring(.b; 1); 3))]',
    inputs: [
      { a: ' Xy', b: 'xY ' },
      { a: 'x', b: 'ax' },
      { a: 'x', b: '1  X' },
      { a: null, b: null },
      { a: 'x', b: null },
    ],
  },
  '=== between number formats, number tests and dates as numbers or text': {
    source: `function() {
      return [
        this.n?.toFixed(1) === this.m?.toLocaleString('en-US'),
        parseFloat(this.s) === Math.trunc(this.n),
        Number.isFinite(this.n) === isFinite(this.m),
        this.at?.getTime() === Date.UTC(2026, 11, 21),
        this.at?.toISOString() === String(this.s),
        this.at?.getUTCDate() !== new Date(this.on ?? 0).getUTCDate(),
      ];
    }`,
    bxl: '[js_eq(js_to_fixed(.n; 1); js_to_locale_string(.m)), js_eq(js_parse_float(.s); js_trunc(.n)), js_eq(js_number_is_finite(.n); js_is_finite(.m)), js_eq(js_get_time(.at); js_date_utc([2026, 11, 21])), js_eq(js_to_iso_string(.at); js_string(.s)), (js_eq(js_get_utc_date(.at); js_get_utc_date(js_date(if .on == null then 0 else .on end))) | not)]',
    inputs: [
      {
        n: 1.5,
        m: 1.5,
        s: '1 kg',
        at: new Date('2026-12-21'),
        on: '2026-12-21',
      },
      {
        n: 1.54,
        m: 2,
        s: '2026-12-21T09:00:00.000Z',
        at: new Date('2026-12-21T09:00:00Z'),
        on: null,
      },
      { n: null, m: 0, s: null, at: null, on: 1 },
    ],
  },
  'a sort by a stored date or a parsed number': {
    source: `function() {
      return [
        [...this.items].sort((a, b) => new Date(a.on) - new Date(b.on)).map((i) => i.id).join(),
        [...this.items].sort((a, b) => b.at.getTime() - a.at.getTime()).map((i) => i.id).join(),
        [...this.items].sort((a, b) => a.at.toISOString().localeCompare(b.at.toISOString())).map((i) => i.id).join(),
        [...this.items].sort((a, b) => parseFloat(a.size) - parseFloat(b.size)).map((i) => i.id).join(),
      ];
    }`,
    bxl: '[js_join([(((js_spread(.items)) as $list | js_sort($list; [$list[] as $a | [js_date($a.on)]]; "a - b")))[] as $i | $i.id]; ","), js_join([(((js_spread(.items)) as $list_2 | js_sort($list_2; [$list_2[] as $a_2 | [js_get_time($a_2.at)]]; "b - a")))[] as $i_2 | $i_2.id]; ","), js_join([(((js_spread(.items)) as $list_3 | js_sort($list_3; [$list_3[] as $a_3 | [js_to_iso_string($a_3.at)]]; "a.localeCompare(b)")))[] as $i_3 | $i_3.id]; ","), js_join([(((js_spread(.items)) as $list_4 | js_sort($list_4; [$list_4[] as $a_4 | [js_parse_float($a_4.size)]]; "a - b")))[] as $i_4 | $i_4.id]; ",")]',
    inputs: [
      {
        items: [
          { id: 1, on: '2026-12-21', at: new Date(3e12), size: '10 kg' },
          { id: 2, on: null, at: new Date(1e12), size: '9 kg' },
          { id: 3, on: '2026-02-01T00:00Z', at: new Date(2e12), size: '9.5' },
        ],
      },
      { items: [] },
    ],
  },
  '=== between the results of list searches': {
    source: `function() {
      return [
        this.a?.some((x) => x.ok) === this.b?.every((x) => x.ok),
        this.xs?.indexOf(this.n) !== this.ys?.indexOf(this.n),
      ];
    }`,
    bxl: '[js_eq(if .a == null then null else any(.a[] as $x | js_truthy($x.ok); .) end; if .b == null then null else all(.b[] as $x_2 | js_truthy($x_2.ok); .) end), (js_eq(js_index_of(.xs; .n); js_index_of(.ys; .n)) | not)]',
    inputs: [
      { a: [{ ok: 1 }], b: [{ ok: true }], xs: [1, 2n], ys: [2n], n: 2n },
      { a: [{ ok: 0 }], b: [], xs: ['a', 1], ys: [0, 1], n: 1 },
      { a: null, b: null, xs: null, ys: null, n: 1 },
      { a: null, b: [{ ok: 0 }], xs: null, ys: [], n: 1 },
    ],
  },
  'a try whose block builds, sorts and searches a list without throwing': {
    source: `function() {
      try {
        const list = [...(this.xs ?? []), 'b'].sort();
        return [list.indexOf('b'), list.some(Boolean), list.flat(1).length];
      } catch {
        return [];
      }
    }`,
    bxl: '(js_sort([js_spread(if .xs == null then [] else .xs end)[], "b"])) as $list | [js_index_of($list; "b"), any($list[] as $item | js_truthy($item); .), js_length(js_flat($list; 1))]',
    inputs: [{ xs: null }, { xs: ['c', 'a'] }, { xs: [2n, [3, 4]] }],
  },
  "a callback's index compared with another": {
    source:
      'function() { return this.xs.map((x, i) => this.xs.filter((y, j) => i !== j && i === j + 1)); }',
    bxl: 'if .xs == null then null else [(.xs | to_entries[]) as {key: $i, value: $x} | if .xs == null then null else [(.xs | to_entries[]) as {key: $j, value: $y} | if ((js_eq($i; $j) | not) and js_eq($i; js_add($j; 1))) then $y else empty end] end] end',
    inputs: [{ xs: ['a', 'b', 'c'] }],
  },
  'a switch over true, and one over two values that are always primitives': {
    source: `function() {
      switch (true) {
        case this.n > 10: return 'high';
        case this.special: return 'special';
      }
      switch (this.n % 3) {
        case this.m % 3: return 'same';
        case 1:
        case Number(this.k): return 'one or k';
        default: return 'other';
      }
    }`,
    bxl: 'if true == js_lt(10; .n) then "high" else if true == .special then "special" else (js_mod(.n; 3)) as $value | if js_eq($value; js_mod(.m; 3)) then "same" else if $value == 1 or js_eq($value; js_number(.k)) then "one or k" else "other" end end end end',
    inputs: [
      { n: 11, special: true, m: 0, k: 0 },
      { n: 5, special: true, m: 0, k: 0 },
      { n: 5, special: 1, m: 2, k: 0 },
      { n: 4, special: null, m: 2, k: 0 },
      { n: 3, special: false, m: 2, k: '0' },
      { n: 5, special: false, m: 0, k: 0 },
      { n: 'x', special: false, m: 'x', k: 'x' },
    ],
  },
  'a push onto a list copied, split from text, or read for its length': {
    source:
      "function() { let a = [1]; const b = a.slice(); let n = a.length; n++; b.push(n); a.push(3); const parts = `${this.b},z`.split(','); parts.push('y'); return [a, b, parts]; }",
    bxl: '[1] as $a | (js_slice($a; 0)) as $b | (js_length($a)) as $n | (js_add($n; 1)) as $n_2 | ($b + [$n_2]) as $b_2 | ($a + [3]) as $a_2 | (js_split("\\(js_string(.b)),z"; ",")) as $parts | ($parts + ["y"]) as $parts_2 | [$a_2, $b_2, $parts_2]',
    inputs: [{ b: 'q' }, { b: 4 }],
  },
  'a push onto a list that was spread, sorted as a copy, or given a fallback': {
    source:
      'function() { const a = [3, 1]; const b = [...a].sort(); const c = a.slice().sort((x, y) => y - x); a.push(2); b.push(4); const d = this.xs?.map((x) => x.n) ?? []; d.push(5); return [a, b, c, d]; }',
    bxl: '[3, 1] as $a | (js_sort(js_spread($a))) as $b | (((js_slice($a; 0)) as $list | js_sort($list; [$list[] as $x | [$x]]; "b - a"))) as $c | ($a + [2]) as $a_2 | ($b + [4]) as $b_2 | (((if .xs == null then null else [.xs[] as $x_2 | $x_2.n] end) as $value | if $value == null then [] else $value end)) as $d | ($d + [5]) as $d_2 | [$a_2, $b_2, $c, $d_2]',
    inputs: [{ xs: [{ n: 1 }] }, { xs: [] }, { xs: null }],
  },
  'a loop over a slice, which may be text, and one over a sorted copy': {
    source:
      "function() { let s = ''; for (const c of this.b.slice(1)) s += c + '.'; for (const x of [...this.xs].sort((p, q) => p.n - q.n)) s += x.n; return s; }",
    bxl: '(reduce js_spread(js_slice(.b; 1))[] as $c (""; . as $s | js_add($s; js_add($c; ".")))) as $s_3 | reduce (((js_spread(.xs)) as $list | js_sort($list; [$list[] as $p | [$p.n]]; "a - b")))[] as $x ($s_3; . as $s_4 | js_add($s_4; $x.n))',
    inputs: [
      { b: 'a👋c', xs: [{ n: 2 }, { n: 1 }] },
      { b: ['x', 'y', 'z'], xs: [] },
    ],
  },
  'a sum over a loop, with a guard that continues': {
    source:
      'function() { let total = 0; for (const x of this.xs ?? []) { if (!x.ok) { continue; } total += x.n; } return total; }',
    bxl: 'reduce js_spread(if .xs == null then [] else .xs end)[] as $x (0; . as $total | if (js_truthy($x.ok) | not) then $total else js_add($total; $x.n) end)',
    inputs: [
      {
        xs: [
          { n: 2, ok: true, s: 'a' },
          { n: '3', ok: false, s: '' },
          { n: null, ok: 1, s: null },
        ],
      },
      { xs: [] },
      { xs: null },
    ],
  },
  'a count': {
    source:
      'function() { let count = 0; for (const x of this.xs ?? []) if (x.ok) count++; return count; }',
    bxl: 'reduce js_spread(if .xs == null then [] else .xs end)[] as $x (0; . as $count | if js_truthy($x.ok) then js_add($count; 1) else $count end)',
    inputs: [
      {
        xs: [
          { n: 2, ok: true, s: 'a' },
          { n: '3', ok: false, s: '' },
          { n: null, ok: 1, s: null },
        ],
      },
      { xs: [] },
      { xs: null },
    ],
  },
  'a string built by a loop': {
    source:
      "function() { let out = ''; for (const { s } of this.xs ?? []) { if (out) out += ', '; out += s ?? 'none'; } return out; }",
    bxl: 'reduce js_spread(if .xs == null then [] else .xs end)[] as $item (""; . as $out | $item.s as $s | (if js_truthy($out) then js_add($out; ", ") else $out end) as $out_3 | js_add($out_3; if $s == null then "none" else $s end))',
    inputs: [
      {
        xs: [
          { n: 2, ok: true, s: 'a' },
          { n: '3', ok: false, s: '' },
          { n: null, ok: 1, s: null },
        ],
      },
      { xs: [] },
      { xs: null },
    ],
  },
  'a list built by a loop': {
    source:
      'function() { const out: number[] = []; for (const x of this.xs ?? []) { if (x.ok) out.push(x.n, x.s); } return out; }',
    bxl: 'reduce js_spread(if .xs == null then [] else .xs end)[] as $x ([]; . as $out | if js_truthy($x.ok) then $out + [$x.n, $x.s] else $out end)',
    inputs: [
      {
        xs: [
          { n: 2, ok: true, s: 'a' },
          { n: '3', ok: false, s: '' },
          { n: null, ok: 1, s: null },
        ],
      },
      { xs: [] },
      { xs: null },
    ],
  },
  'a list of lists built by nested loops': {
    source:
      'function() { const rows = []; for (const x of this.xs ?? []) { const row = []; for (const y of this.xs) { row.push(x.n * y.n * this.k); } rows.push(row); } return rows; }',
    bxl: '. as $card | reduce js_spread(if .xs == null then [] else .xs end)[] as $x ([]; . as $rows | (reduce js_spread($card.xs)[] as $y ([]; . as $row | $row + [js_mul(js_mul($x.n; $y.n); $card.k)])) as $row_3 | $rows + [$row_3])',
    inputs: [
      {
        k: 2,
        xs: [
          { n: 2, ok: true, s: 'a' },
          { n: '3', ok: false, s: '' },
          { n: null, ok: 1, s: null },
        ],
      },
      { k: 1, xs: [] },
    ],
  },
  'two variables a loop changes, read after it': {
    source:
      'function() { let total = 0; let count = 0; for (const x of this.xs ?? []) { total += Number(x.n); count += 1; } return count > 0 ? total / count : null; }',
    bxl: '(reduce js_spread(if .xs == null then [] else .xs end)[] as $x ({total: 0, count: 0}; . as {total: $total, count: $count} | (js_add($total; js_number($x.n))) as $total_2 | (js_add($count; 1)) as $count_2 | {total: $total_2, count: $count_2})) as {total: $total_3, count: $count_3} | if js_lt(0; $count_3) then js_div($total_3; $count_3) else null end',
    inputs: [
      {
        xs: [
          { n: 2, ok: true, s: 'a' },
          { n: '3', ok: false, s: '' },
          { n: null, ok: 1, s: null },
        ],
      },
      { xs: [] },
      { xs: null },
    ],
  },
  'a loop over the characters of a string': {
    source:
      "function() { let out = ''; for (const c of this.name) { out = c + out; } return out; }",
    bxl: 'reduce js_spread(.name)[] as $c (""; . as $out | js_add($c; $out))',
    inputs: [{ name: 'abc' }, { name: 'a👋é' }, { name: '' }],
  },
  'a forEach with an index, whose callback returns early': {
    source:
      "function() { let out = ''; this.xs?.forEach((x, i) => { if (!x.ok) return; out += i + ':' + this.k + ' '; }); return out; }",
    bxl: '. as $card | reduce ((if .xs == null then [] else .xs end) | to_entries[]) as $entry (""; . as $out | $entry.key as $i | $entry.value as $x | if (js_truthy($x.ok) | not) then $out else js_add($out; js_add(js_add(js_add($i; ":"); $card.k); " ")) end)',
    inputs: [
      {
        k: 'q',
        xs: [
          { n: 2, ok: true, s: 'a' },
          { n: '3', ok: false, s: '' },
          { n: null, ok: 1, s: null },
        ],
      },
      { k: null, xs: [] },
      { k: 1, xs: null },
    ],
  },
  'the largest value, kept by a loop': {
    source:
      'function() { let max = null; for (const x of this.xs ?? []) { if (max == null || x.n > max) { max = x.n; } } return max; }',
    bxl: 'reduce js_spread(if .xs == null then [] else .xs end)[] as $x (null; . as $max | if (($max == null) or js_lt($max; $x.n)) then $x.n else $max end)',
    inputs: [
      {
        xs: [
          { n: 2, ok: true, s: 'a' },
          { n: '3', ok: false, s: '' },
          { n: null, ok: 1, s: null },
        ],
      },
      { xs: [] },
      { xs: null },
    ],
  },
  'a variable each branch assigns before it is read': {
    source:
      "function() { let label; if (this.a > 1) { label = 'many'; } else if (this.a === 1) { label = 'one'; } else { label = 'no'; } return `${label} items`; }",
    bxl: '(if js_lt(1; .a) then "many" else if (.a == 1) then "one" else "no" end end) as $v_label_2 | "\\($v_label_2) items"',
    inputs: [{ a: 3 }, { a: 1 }, { a: 0 }, { a: null }],
  },
  'a branch that returns beside one that assigns': {
    source:
      "function() { let n = this.a; if (this.b) { n = n * 2; } else if (n > 5) { return 'big'; } n += 1; return n; }",
    bxl: '.a as $n | if js_truthy(.b) then (js_mul($n; 2)) as $n_3 | js_add($n_3; 1) else if js_lt(5; $n) then "big" else $n as $n_3 | js_add($n_3; 1) end end',
    inputs: [
      { a: 2, b: true },
      { a: 6, b: false },
      { a: 3, b: null },
      { a: '4', b: 0 },
    ],
  },
  'a variable a switch in a loop assigns': {
    source:
      'function() { let n = 1; for (const x of this.xs ?? []) { switch (x.ok) { case true: n += 1; continue; case 1: n *= 10; break; default: n -= 4; } n *= 2; } return n; }',
    bxl: 'reduce js_spread(if .xs == null then [] else .xs end)[] as $x (1; . as $n | if $x.ok == true then js_add($n; 1) else if $x.ok == 1 then (js_mul($n; 10)) as $n_5 | js_mul($n_5; 2) else (js_sub($n; 4)) as $n_5 | js_mul($n_5; 2) end end)',
    inputs: [
      {
        xs: [
          { n: 2, ok: true, s: 'a' },
          { n: '3', ok: false, s: '' },
          { n: null, ok: 1, s: null },
        ],
      },
      { xs: [] },
      { xs: null },
    ],
  },
  'parts pushed one at a time and joined': {
    source:
      "function() { const parts = [this.type, this.format].filter(Boolean); if (this.required) { parts.push('required'); } return parts.join(' | '); }",
    bxl: '[[.type, .format][] as $item | if js_truthy($item) then $item else empty end] as $parts | (if js_truthy(.required) then $parts + ["required"] else $parts end) as $parts_3 | js_join($parts_3; " | ")',
    inputs: [
      { type: 'a', format: 'b', required: true },
      { type: null, format: 'b', required: false },
      { type: '', format: null, required: 1 },
    ],
  },
  'logical assignments': {
    source:
      "function() { let a = this.a; let b = this.b; let c = this.c; a ??= 'none'; b ||= 'empty'; c &&= c + 1; return [a, b, c]; }",
    bxl: '.a as $a | .b as $b | .c as $c | (if $a == null then "none" else $a end) as $a_2 | (if js_truthy($b) then $b else "empty" end) as $b_2 | (if js_truthy($c) then js_add($c; 1) else $c end) as $c_2 | [$a_2, $b_2, $c_2]',
    inputs: [
      { a: null, b: '', c: 1 },
      { a: '', b: 0, c: 0 },
      { a: 1, b: 2, c: 'x' },
    ],
  },
  'a reduce callback that returns an assignment': {
    source:
      'function() { return (this.xs ?? []).reduce((sum, x) => (sum += x.n), 0); }',
    bxl: 'reduce (if .xs == null then [] else .xs end)[] as $x (0; . as $sum | js_add($sum; $x.n))',
    inputs: [
      {
        xs: [
          { n: 2, ok: true, s: 'a' },
          { n: '3', ok: false, s: '' },
          { n: null, ok: 1, s: null },
        ],
      },
      { xs: [] },
      { xs: null },
    ],
  },
  'a name an inner block declares again': {
    source:
      'function() { let n = this.a; { let n = 5; n += 1; } for (const x of this.xs ?? []) { let n = x.n; n += 1; } n += 1; return n; }',
    bxl: '.a as $n | (js_add(5; 1)) as $n_2 | js_add($n; 1)',
    inputs: [
      {
        a: 1,
        xs: [
          { n: 2, ok: true, s: 'a' },
          { n: '3', ok: false, s: '' },
          { n: null, ok: 1, s: null },
        ],
      },
      { a: null, xs: null },
    ],
  },
  'a try around a loop that cannot throw': {
    source:
      "function() { try { let n = 0; for (const x of this.xs ?? []) { n++; } return n; } catch { return 'none'; } }",
    bxl: 'reduce js_spread(if .xs == null then [] else .xs end)[] as $x (0; . as $n | js_add($n; 1))',
    inputs: [
      {
        xs: [
          { n: 2, ok: true, s: 'a' },
          { n: '3', ok: false, s: '' },
          { n: null, ok: 1, s: null },
        ],
      },
      { xs: [] },
      { xs: null },
    ],
  },
};

// Each code is listed with a body that gives exactly that code, and the text
// each reason's span covers.
const rejects: Record<
  TranslatorReasonCode,
  { source: string; at: string; modules?: Modules }
> = {
  'parse-error': { source: 'function( {', at: 'function( {' },
  'not-a-function': { source: 'formatTitle', at: 'formatTitle' },
  'async-or-generator': {
    source: 'async function() { return 1; }',
    at: 'async function() { return 1; }',
  },
  'has-parameters': {
    source: 'function(this: Card, card) { return 1; }',
    at: 'card',
  },
  'this-escape': {
    source: 'function() { return this.constructor.name; }',
    at: 'this.constructor',
  },
  'computed-member': {
    source: 'function() { return this.items?.[this.index]; }',
    at: 'this.index',
  },
  'builtin-property': {
    source: 'function() { return this.items?.constructor; }',
    at: 'constructor',
  },
  'method-call': {
    source: 'function() { return this.price.toPrecision(2); }',
    at: 'this.price.toPrecision(2)',
  },
  'helper-call': {
    source: 'function() { return roundCurrency(this.total); }',
    at: 'roundCurrency(this.total)',
  },
  'unsupported-builtin': {
    source: 'function() { return parseInt(this.total); }',
    at: 'parseInt(this.total)',
  },
  'free-variable': {
    source: 'function() { return this.rate * TAX_RATE; }',
    at: 'TAX_RATE',
  },
  'reads-clock': {
    source: 'function() { return new Date() > this.validUntil; }',
    at: 'new Date()',
  },
  'reads-zone-or-locale': {
    source: 'function() { return this.birthday.getFullYear(); }',
    at: 'this.birthday.getFullYear()',
  },
  'reads-random': {
    source: 'function() { return Math.floor(Math.random() * 6); }',
    at: 'Math.random()',
  },
  'array-literal': {
    source: 'function() { return [this.a, , this.b]; }',
    at: '[this.a, , this.b]',
  },
  'object-literal': {
    source: 'function() { return { label: this.name }; }',
    at: '{ label: this.name }',
  },
  'regex-literal': {
    source: 'function() { const pattern = /\\d+/; return 1; }',
    at: '/\\d+/',
  },
  'unsupported-literal': {
    source: 'function() { return this.big ?? 0n; }',
    at: '0n',
  },
  'loose-equality': {
    source: "function() { return this.count == '0'; }",
    at: "this.count == '0'",
  },
  'equality-without-literal': {
    source: 'function() { return this.startDate === this.endDate; }',
    at: 'this.startDate === this.endDate',
  },
  'strict-nullish-equality': {
    source: 'function() { return this.notes !== undefined; }',
    at: 'this.notes !== undefined',
  },
  'unsupported-operator': {
    source: "function() { return typeof this.value === 'object'; }",
    at: 'typeof this.value',
  },
  'new-expression': {
    source: 'function() { return new URL(this.logoURL).href; }',
    at: 'new URL(this.logoURL)',
  },
  callback: {
    source: 'function() { const twice = (n) => n * 2; return 1; }',
    at: '(n) => n * 2',
  },
  comparator: {
    source:
      'function() { return [...this.items].sort((a, b) => (a.n > b.n ? 1 : -1)); }',
    at: '(a, b) => (a.n > b.n ? 1 : -1)',
  },
  'callback-reference': {
    source: 'function() { return this.items.filter(isOpen); }',
    at: 'isOpen',
  },
  'reduce-without-initial-value': {
    source: 'function() { return this.items.reduce((a, b) => a + b); }',
    at: '(a, b) => a + b',
  },
  'nullable-separator': {
    source: 'function() { return this.tags.join(this.separator); }',
    at: 'this.separator',
  },
  mutation: {
    source: 'function() { this.total += this.a; return this.total; }',
    at: 'this.total += this.a',
  },
  loop: {
    source:
      'function() { let n = 0; for (const item of this.items) { if (item.last) break; n += 1; } return n; }',
    at: 'break;',
  },
  'try-catch': {
    source:
      "function() { try { return 'By ' + this.author.name; } catch (e) { return 'Unsigned'; } }",
    at: "try { return 'By ' + this.author.name; } catch (e) { return 'Unsigned'; }",
  },
  'unassigned-variable': {
    source:
      "function() { let label; if (this.a) { label = 'x'; } return 'Is ' + label; }",
    at: 'label',
  },
  throw: {
    source: "function() { throw 'unset'; }",
    at: "throw 'unset';",
  },
  destructuring: {
    source: 'function() { const { a = 1 } = this; return 1; }',
    at: 'a = 1',
  },
  'unsupported-statement': {
    source:
      "function() { switch (this.kind) { case 'a': this.a; case 'b': return 2; } }",
    at: "switch (this.kind) { case 'a': this.a; case 'b': return 2; }",
  },
  'unsupported-expression': {
    source: 'function() { return String.raw`x`; }',
    at: 'String.raw`x`',
  },
  'recursive-helper': {
    modules: { card: 'const down = (n) => n > 0 ? down(n - 1) : n;' },
    source: 'function() { return down(this.n); }',
    at: 'down(n - 1)',
  },
  'helper-name-conflict': {
    modules: {
      card: "import { fmt } from './a'; import { fmt as other } from './b';",
      a: 'export const fmt = (s) => s;',
      b: 'export const fmt = (s) => s;',
    },
    source: 'function() { return fmt(this.a) + other(this.b); }',
    at: 'other(this.b)',
  },
  'nullable-argument': {
    modules: { card: "const show = (n, unit = 'km') => n + unit;" },
    source: 'function() { return show(this.n, this.unit); }',
    at: 'this.unit',
  },
  'missing-argument': {
    modules: { card: 'const add = (n, m) => n + m;' },
    source: 'function() { return add(this.n); }',
    at: 'add(this.n)',
  },
  'missing-return': {
    modules: { card: 'const bonus = (n) => { if (n > 10) return 3; };' },
    source: 'function() { return this.n + bonus(this.n); }',
    at: 'bonus(this.n)',
  },
  'parameter-default': {
    modules: { card: 'const show = (n, m = n) => n + m;' },
    source: 'function() { return show(this.n); }',
    at: 'm = n',
  },
  'too-large': {
    // Each `if` falls through, so the statements after it appear in both
    // of its branches, doubling at every level.
    source: `function() {
        ${Array.from({ length: 16 }, (_, i) => `if (this.f${i}) { const x${i} = 1; }`).join('\n')}
        return 'a long tail of text that every branch repeats';
      }`,
    at: '',
  },
};

// Bodies whose `catch` returns something for an input that makes the
// JavaScript throw. A translation has no `try`, so it gives `null` there: row
// parity's `fallback-null`, which allows `null` for a fallback that is text.
// `caught` holds those inputs with what the JavaScript gives, and `inputs` the
// ones where nothing throws and the two agree.
const nullsFallback: Record<
  string,
  Translates & { caught: [input: Record<string, unknown>, fallback: unknown][] }
> = {
  'a property of an empty link': {
    source: `function(this: Invoice) {
      try {
        return this.customer.address.city;
      } catch (e) {
        return 'No city';
      }
    }`,
    bxl: '.customer.address.city',
    inputs: [{ customer: { address: { city: 'Example City' } } }],
    caught: [
      [{ customer: null }, 'No city'],
      [{ customer: { address: null } }, 'No city'],
    ],
  },
  'the branch, operand, item or list that decides the result': {
    source: `function() {
      try {
        if (this.kind === 'link') return this.link?.target.name;
        if (this.kind === 'and') return this.link.on && this.link.name;
        if (this.kind === 'item') return this.items[0].name;
        return this.items.map((i) => i?.name).join('/');
      } catch (e) {
        console.error('No label', e);
        return 'Error: ' + (e ? 'failed' : 'none');
      }
    }`,
    bxl: 'if (.kind == "link") then .link.target.name else if (.kind == "and") then if js_truthy(.link.on) then .link.name else .link.on end else if (.kind == "item") then (js_index(.items; 0)).name else if .items == null then null else js_join([.items[] as $i | $i.name]; "/") end end end end',
    inputs: [
      { kind: 'link', link: null },
      { kind: 'link', link: { target: { name: 'T' } } },
      { kind: 'and', link: { on: 0, name: 'L' } },
      { kind: 'and', link: { on: true, name: 'L' } },
      { kind: 'item', items: [{ name: 'I' }] },
      { kind: 'list', items: [{ name: 'I' }, null, { name: 'J' }] },
    ],
    caught: [
      [{ kind: 'link', link: { target: null } }, 'Error: failed'],
      [{ kind: 'and', link: null }, 'Error: failed'],
      [{ kind: 'item', items: null }, 'Error: failed'],
      [{ kind: 'item', items: [] }, 'Error: failed'],
      [{ kind: 'list', items: null }, 'Error: failed'],
    ],
  },
  'a string method or a length whose result is returned': {
    source: `function() {
      try {
        if (this.kind === 'length') return this.name.length;
        if (this.kind === 'has') return this.name.includes('b');
        return this.name.trim().split(',')[1].toUpperCase();
      } catch {
        return 'None';
      }
    }`,
    bxl: 'if (.kind == "length") then js_length(.name) else if (.kind == "has") then js_includes(.name; "b") else js_upper(js_index(js_split(js_trim(.name); ","); 1)) end end',
    inputs: [
      { kind: 'length', name: 'ab' },
      { kind: 'has', name: 'ab' },
      { kind: 'part', name: ' a,b ' },
    ],
    caught: [
      [{ kind: 'length', name: null }, 'None'],
      [{ kind: 'has', name: null }, 'None'],
      [{ kind: 'part', name: null }, 'None'],
      [{ kind: 'part', name: 'a' }, 'None'],
    ],
  },
  'a number format or a date method whose result is returned': {
    source: `function() {
      try {
        if (this.kind === 'fixed') return this.n.toFixed(2);
        if (this.kind === 'local') return this.n.toLocaleString('en-US');
        return this.at.getUTCFullYear();
      } catch {
        return 'None';
      }
    }`,
    bxl: 'if (.kind == "fixed") then js_to_fixed(.n; 2) else if (.kind == "local") then js_to_locale_string(.n) else js_get_utc_full_year(.at) end end',
    inputs: [
      { kind: 'fixed', n: 1.005 },
      { kind: 'local', n: 1234.5 },
      { kind: 'year', at: new Date('2026-12-21T09:00:00Z') },
    ],
    caught: [
      [{ kind: 'fixed', n: null }, 'None'],
      [{ kind: 'local', n: null }, 'None'],
      [{ kind: 'year', at: null }, 'None'],
    ],
  },
  'a catch that returns null, which the translation gives exactly': {
    source: 'function() { try { return this.a.b; } catch { return null; } }',
    bxl: '.a.b',
    inputs: [{ a: { b: 1 } }],
    caught: [[{ a: null }, null]],
  },
};

// An input as JSON, which has no bigint.
function describeInput(input: Record<string, unknown>) {
  return JSON.stringify(input, (_key, value) =>
    typeof value === 'bigint' ? `${value}n` : value,
  );
}

// Runs the authored TypeScript body as JavaScript with `this` bound to the
// card's fields, and a `console` that prints nothing.
function runJavaScript(
  source: string,
  input: Record<string, unknown>,
  type?: CardType,
) {
  let expression = /^\s*(async\s+)?(function|\()/.test(source)
    ? `(${source})`
    : `({ ${source} }).computeVia`;
  let fn = new Function(
    'console',
    `return ${stripTypeScriptTypes(expression)};`,
  )({ log() {}, error() {} });
  return fn.call(cardOf(input, type));
}

function cardOf(input: Record<string, unknown>, type?: CardType): object {
  let fields = structuredClone(input);
  return type ? Object.assign(new type(), fields) : fields;
}

// The translation as a card would run it: the formula a `bxl(jq`…`)`
// computeVia holds, called on the card.
function runTranslation(
  source: string,
  input: Record<string, unknown>,
  type?: CardType,
) {
  let strings = Object.assign([source], { raw: [source] });
  let computeVia = bxl(jq(strings), { memoize: false });
  return computeVia.call(cardOf(input, type));
}

// BXL has no `undefined`: a body or a callback that returns nothing gives
// `null`. A date is its time, so that two invalid ones are equal.
function normalize(value: unknown): unknown {
  if (value instanceof Date) {
    return { date: value.getTime() };
  }
  return Array.isArray(value) ? value.map(normalize) : (value ?? null);
}

// Helper fixtures are written as modules by file name. `card` holds the
// computeVia, whose text is passed apart from it.
type Modules = Record<string, string>;

const REALM = 'https://realm.example/';

async function translateIn(
  modules: Modules,
  source: string,
): Promise<ComputeViaTranslation> {
  return await (
    await helperTranslator(modules)
  )(source);
}

async function helperTranslator(modules: Modules) {
  let sources = new Map<string, ModuleSource>();
  for (let [name, source] of Object.entries(modules)) {
    let ir = await parseModuleIR(REALM + name, source);
    sources.set(ir.moduleURL, { ir, source });
  }
  let translator = new HelperTranslator(async (specifier, from) =>
    specifier.startsWith('.')
      ? sources.get(new URL(specifier, from).href)
      : undefined,
  );
  return (source: string, module = 'card') =>
    translator.translateComputeVia(source, sources.get(REALM + module)!);
}

// The JavaScript's value, with each module loaded as one: an import becomes
// the `data:` URL of the module it names.
async function runInModule(
  modules: Modules,
  source: string,
  input: Record<string, unknown>,
  type?: CardType,
) {
  let urlOf = (name: string, extra = ''): string => {
    let js = stripTypeScriptTypes(modules[name] + extra)
      .replace(
        /from '\.\/(\w+)'/g,
        (_, imported) => `from "${urlOf(imported)}"`,
      )
      .replace(
        /from '@cardstack\/base\/card-api'/g,
        `from "data:text/javascript,export const realmInfo = Symbol.for('cardstack-realm-info');"`,
      )
      // The JavaScript never reads a BXL literal beside it.
      .replace(
        "from '@cardstack/bxl'",
        'from "data:text/javascript,export const jq = String.raw;"',
      );
    return `data:text/javascript,${encodeURIComponent(js)}`;
  };
  let loaded = await import(
    urlOf('card', `\nexport const theComputeVia = ${source};`)
  );
  return loaded.theComputeVia.call(cardOf(input, type));
}

// As a card would run it once the codemod commits it. `bxl.with` refuses a
// key that isn't its helper's `def` name.
function runWithHelpers(
  { formula, helpers }: ComputeViaTranslation & { status: 'translated' },
  input: Record<string, unknown>,
  type?: CardType,
) {
  let literal = (source: string) =>
    jq(Object.assign([source], { raw: [source] }));
  let computeVia = bxl.with(
    Object.fromEntries(
      Object.values(helpers).map(({ defined, source }) => [
        defined.name,
        literal(source),
      ]),
    ),
  )(literal(formula.source), { memoize: false });
  return computeVia.call(cardOf(input, type));
}

// Each reason as its code, the text it points at and, for one in a helper,
// the module and function it sits in.
function describeReasons(
  result: ComputeViaTranslation,
  source: string,
  modules: Modules = {},
) {
  return result.status === 'rejected'
    ? result.reasons.map(({ code, span, at }) => [
        code,
        (at ? modules[at.module.slice(REALM.length)] : source).slice(
          span.start,
          span.end,
        ),
        ...(at ? [`${at.module.slice(REALM.length)} ${at.name}`] : []),
      ])
    : result;
}

interface TranslatesHelpers {
  modules: Modules;
  source: string;
  bxl: string;
  // By `def` name: the module and function it comes from, and its literal.
  helpers: Record<string, { from: string; bxl: string; calls?: string[] }>;
  inputs: Record<string, unknown>[];
  // The card types to run each input as, for a body that reads its realm.
  types?: CardType[];
}

const translatesHelpers: Record<string, TranslatesHelpers> = {
  'a helper that tests a type, called without the value too': {
    modules: {
      card: `const TEXT = 'string';
        const isText = (value?: unknown) => typeof value === TEXT;
        const isDate = (value?: unknown) => value instanceof Date;`,
    },
    source:
      'function () { return [isText(this.a), isText(), isDate(this.a), isDate()]; }',
    bxl: '[helper_isText(.a), helper_isText(null), helper_isDate(.a), helper_isDate(null)]',
    helpers: {
      helper_isText: {
        from: 'card isText',
        bxl: 'def helper_isText($value): (js_typeof($value) == "string");',
      },
      helper_isDate: {
        from: 'card isDate',
        bxl: 'def helper_isDate($value): js_is_date($value);',
      },
    },
    inputs: [{ a: 'text' }, { a: new Date(0) }, { a: 5 }, { a: null }, {}],
  },
  'a helper in the same module': {
    modules: {
      card: `function netOf(amount: number, pct: number) {
        return amount - (amount * pct) / 100;
      }`,
    },
    source: `function (this: Invoice) {
      return netOf(this.subtotal, this.discountPercent);
    }`,
    bxl: 'helper_netOf(.subtotal; .discountPercent)',
    helpers: {
      helper_netOf: {
        from: 'card netOf',
        bxl: 'def helper_netOf($amount; $pct): js_sub($amount; js_div(js_mul($amount; $pct); 100));',
      },
    },
    inputs: [
      { subtotal: 200, discountPercent: 15 },
      { subtotal: null, discountPercent: 15 },
      { subtotal: '80', discountPercent: 25 },
    ],
  },
  'a helper imported from another module under another name': {
    modules: {
      card: "import { netOf as net } from './money';",
      money:
        'export const netOf = (amount: number, pct: number) => amount - pct;',
    },
    source: 'function () { return net(this.a, 3); }',
    bxl: 'helper_netOf(.a; 3)',
    helpers: {
      helper_netOf: {
        from: 'money netOf',
        bxl: 'def helper_netOf($amount; $pct): js_sub($amount; $pct);',
      },
    },
    inputs: [{ a: 10 }, { a: null }],
  },
  'a helper that calls helpers in its own module and a third one': {
    modules: {
      card: "import { tag } from './text';",
      text: `import { isLarge } from './size';
        const wrap = (s: string) => { return \`[\${s}]\`; };
        export function tag(name: string, n: number) {
          if (isLarge(n)) return wrap(name);
          return name;
        }`,
      size: 'export function isLarge(n: number): boolean { return n > 9; }',
    },
    source: 'function () { return tag(this.name, this.n); }',
    bxl: 'helper_tag(.name; .n)',
    helpers: {
      helper_tag: {
        from: 'text tag',
        bxl: 'def helper_tag($name; $n): if js_truthy(helper_isLarge($n)) then helper_wrap($name) else $name end;',
        calls: ['helper_isLarge', 'helper_wrap'],
      },
      helper_isLarge: {
        from: 'size isLarge',
        bxl: 'def helper_isLarge($n): js_lt(9; $n);',
      },
      helper_wrap: {
        from: 'text wrap',
        bxl: 'def helper_wrap($s): "[\\(js_string($s))]";',
      },
    },
    inputs: [
      { name: 'A', n: 10 },
      { name: 'A', n: 9 },
      { name: '', n: null },
    ],
  },
  'a namespace import, a re-export and a default export': {
    modules: {
      card: "import * as math from './index'; import half from './half';",
      index: "export * from './math'; export { third as part } from './math';",
      math: 'export function twice(n) { return n * 2; } export function third(n) { return n / 3; }',
      half: 'export default (n) => n / 2;',
    },
    source: 'function () { return math.twice(half(math.part(this.n))); }',
    bxl: 'helper_twice(helper_default(helper_third(.n)))',
    helpers: {
      helper_twice: {
        from: 'math twice',
        bxl: 'def helper_twice($n): js_mul($n; 2);',
      },
      helper_default: {
        from: 'half default',
        bxl: 'def helper_default($n): js_div($n; 2);',
      },
      helper_third: {
        from: 'math third',
        bxl: 'def helper_third($n): js_div($n; 3);',
      },
    },
    inputs: [{ n: 9 }],
  },
  'arguments left out, passed for a default and past the last parameter': {
    modules: {
      card: `const pad = (s, left = '<', right = '>') => left + s + right;
        const pick = (a, b) => b ?? a;`,
    },
    source:
      "function () { return pad(this.s) + pad(this.s, undefined, '!') + pad(this.s, this.l ?? '(') + pick('none') + pick(1, 2, 3); }",
    bxl: 'js_add(js_add(js_add(js_add(helper_pad(.s; "<"; ">"); helper_pad(.s; "<"; "!")); helper_pad(.s; if .l == null then "(" else .l end; ">")); helper_pick("none"; null)); helper_pick(1; 2))',
    helpers: {
      helper_pad: {
        from: 'card pad',
        bxl: 'def helper_pad($s; $left; $right): js_add(js_add($left; $s); $right);',
      },
      helper_pick: {
        from: 'card pick',
        bxl: 'def helper_pick($a; $b): if $b == null then $a else $b end;',
      },
    },
    inputs: [
      { s: 'x', l: '{' },
      { s: 'x', l: null },
    ],
  },
  "a left-out argument and a missing return, where undefined and null don't differ":
    {
      modules: {
        card: `const show = (n, unit, wide) => { if (!wide && unit !== 'kg') return n + (unit ?? 'cm'); return n; };
        const bonus = (n) => { if (n > 10) return 3; };
        const size = (n) => { switch (n) { case 1: return 'one'; default: return 'many'; } };`,
      },
      source: `function () {
        if (bonus(this.n) === 3 || this.xs.filter(bonus).length > 1) return show(this.n) + size(this.n) + (bonus(this.n) || 1);
        return this.x ? bonus(this.n) : show(this.n, undefined, true);
      }`,
      bxl: 'if ((helper_bonus(.n) == 3) or js_lt(1; js_length(if .xs == null then null else [.xs[] as $n | if js_truthy(helper_bonus($n)) then $n else empty end] end))) then js_add(js_add(helper_show(.n; null; null); helper_size(.n)); ((helper_bonus(.n)) as $value | if js_truthy($value) then $value else 1 end)) else if js_truthy(.x) then helper_bonus(.n) else helper_show(.n; null; true) end end',
      helpers: {
        helper_show: {
          from: 'card show',
          bxl: 'def helper_show($n; $unit; $wide): if ((js_truthy($wide) | not) and ($unit != "kg")) then js_add($n; if $unit == null then "cm" else $unit end) else $n end;',
        },
        helper_bonus: {
          from: 'card bonus',
          bxl: 'def helper_bonus($n): if js_lt(10; $n) then 3 else null end;',
        },
        helper_size: {
          from: 'card size',
          bxl: 'def helper_size($n): if $n == 1 then "one" else "many" end;',
        },
      },
      inputs: [
        { n: 12, xs: [], x: true },
        { n: 5, xs: [11, 12, 3], x: true },
        { n: 5, xs: [11], x: true },
        { n: 5, xs: [], x: false },
      ],
    },
  'a helper that destructures a compound field and one with no parameters': {
    modules: {
      card: `function place({ city, country: c }: Address) { return city + ', ' + c; }
        function unit() { return 'km'; }`,
    },
    source: 'function () { return place(this.address) + unit(); }',
    bxl: 'js_add(helper_place(.address); helper_unit)',
    helpers: {
      helper_place: {
        from: 'card place',
        bxl: `def helper_place($value): $value.city as $city | $value.country as $c | js_add(js_add($city; ", "); $c);`,
      },
      helper_unit: { from: 'card unit', bxl: 'def helper_unit: "km";' },
    },
    inputs: [{ address: { city: 'Example City', country: 'EX' } }],
  },
  'helpers named for a builtin or a jq keyword, or with no jq name': {
    modules: {
      card: `const round = (n) => Math.round(n * 10) / 10;
        const not = (v) => !v;
        const empty = () => 'none';
        const js_add = (a, b) => a - b;
        const $up = (n) => n + 1;
        const helper_round = 1;`,
    },
    source:
      'function () { return [round(this.n), not(this.n), empty(), js_add(3, 1) + 1, $up(1)]; }',
    bxl: '[helper_round_2(.n), helper_not(.n), helper_empty, js_add(helper_js_add(3; 1); 1), helper__up(1)]',
    helpers: {
      helper_round_2: {
        from: 'card round',
        bxl: 'def helper_round_2($n): js_div(js_round(js_mul($n; 10)); 10);',
      },
      helper_not: {
        from: 'card not',
        bxl: 'def helper_not($v): (js_truthy($v) | not);',
      },
      helper_empty: { from: 'card empty', bxl: 'def helper_empty: "none";' },
      helper_js_add: {
        from: 'card js_add',
        bxl: 'def helper_js_add($a; $b): js_sub($a; $b);',
      },
      helper__up: {
        from: 'card $up',
        bxl: 'def helper__up($n): js_add($n; 1);',
      },
    },
    inputs: [{ n: 1.26 }],
  },
  'a function whose name the module exports something else as': {
    modules: {
      card: "import { a, fmt } from './text';",
      text: 'function fmt(s) { return s + 1; } const other = (s) => s + 2; export { fmt as a, other as fmt };',
    },
    source: 'function () { return a(this.s) + fmt(this.s); }',
    bxl: 'js_add(helper_fmt(.s); helper_other(.s))',
    helpers: {
      helper_fmt: {
        from: 'text fmt',
        bxl: 'def helper_fmt($s): js_add($s; 1);',
      },
      helper_other: {
        from: 'text other',
        bxl: 'def helper_other($s): js_add($s; 2);',
      },
    },
    inputs: [{ s: 'x' }],
  },
  'helpers as list callbacks, and a list callback in a helper': {
    modules: {
      card: `const isOpen = (t) => t.open;
        const numbered = (t, i) => i + t.name;
        const plus = (sum, t) => sum + t.n;
        const total = (list, k) => list.reduce((sum, t) => sum + t.n * k, 0);`,
    },
    source:
      "function () { return this.ts.filter(isOpen).map(numbered).join('|') + this.ts.reduce(plus, this.start) + this.ts.reduce((s, t) => s + total(this.ts, this.start), 0); }",
    bxl: 'js_add(js_add(if .ts == null then null else js_join([([.ts[] as $t | if js_truthy(helper_isOpen($t)) then $t else empty end] | to_entries[]) as {key: $i, value: $t_2} | helper_numbered($t_2; $i)]; "|") end; if .ts == null then null else reduce .ts[] as $t_3 (.start; . as $sum | helper_plus($sum; $t_3)) end); if .ts == null then null else (. as $card | reduce .ts[] as $t_4 (0; . as $s | js_add($s; helper_total($card.ts; $card.start)))) end)',
    helpers: {
      helper_isOpen: {
        from: 'card isOpen',
        bxl: 'def helper_isOpen($t): $t.open;',
      },
      helper_numbered: {
        from: 'card numbered',
        bxl: 'def helper_numbered($t; $i): js_add($i; $t.name);',
      },
      helper_plus: {
        from: 'card plus',
        bxl: 'def helper_plus($sum; $t): js_add($sum; $t.n);',
      },
      helper_total: {
        from: 'card total',
        bxl: 'def helper_total($list; $k): if $list == null then null else reduce $list[] as $t (0; . as $sum | js_add($sum; js_mul($t.n; $k))) end;',
      },
    },
    inputs: [
      {
        start: 2,
        ts: [
          { open: false, name: 'a', n: 1 },
          { open: true, name: 'b', n: 5 },
          { open: true, name: 'c', n: 7 },
        ],
      },
    ],
  },
  'helpers as the callbacks of list searches and flatMap': {
    modules: {
      card: `import { isOpen } from './task';
        const tagsOf = (t) => t.tags;
        const first = (list) => list[0];`,
      task: 'export const isOpen = (t, i) => t.open && i > 0;',
    },
    source:
      "function () { return [this.ts.find(isOpen)?.name ?? 'none', this.ts.some(isOpen), this.ts.every(isOpen), first(this.ts.flatMap(tagsOf))]; }",
    bxl: '[(((if .ts == null then null else first(((.ts | to_entries[]) as {key: $i, value: $t} | if js_truthy(helper_isOpen($t; $i)) then $t else empty end), null) end).name) as $value | if $value == null then "none" else $value end), if .ts == null then null else any((.ts | to_entries[]) as {key: $i_2, value: $t_2} | js_truthy(helper_isOpen($t_2; $i_2)); .) end, if .ts == null then null else all((.ts | to_entries[]) as {key: $i_3, value: $t_3} | js_truthy(helper_isOpen($t_3; $i_3)); .) end, helper_first(if .ts == null then null else js_flat([.ts[] as $t_4 | helper_tagsOf($t_4)]; 1) end)]',
    helpers: {
      helper_isOpen: {
        from: 'task isOpen',
        bxl: 'def helper_isOpen($t; $i): if js_truthy($t.open) then js_lt(0; $i) else $t.open end;',
      },
      helper_first: {
        from: 'card first',
        bxl: 'def helper_first($list): js_index($list; 0);',
      },
      helper_tagsOf: {
        from: 'card tagsOf',
        bxl: 'def helper_tagsOf($t): $t.tags;',
      },
    },
    inputs: [
      {
        ts: [
          { open: true, name: 'a', tags: ['x'] },
          { open: true, name: 'b', tags: [] },
        ],
      },
      { ts: [] },
    ],
  },
  'a comparator that is a helper, read where it is declared': {
    modules: {
      card: `import { byPlace as order } from './sorts'; const Number = (n) => 0;`,
      sorts: `import { rankOf } from './rank';
        const Math = 1;
        export function byPlace(a: Place, b: Place) {
          return rankOf(a, 5) - rankOf(b, 5) || Number(b.n) - Number(a.n);
        }`,
      rank: 'export const rankOf = (p, other) => p.rank ?? other;',
    },
    source:
      "function () { return [...this.places].sort(order).map((p) => p.name).join(''); }",
    bxl: 'js_join([(((js_spread(.places)) as $list | js_sort($list; [$list[] as $a | [helper_rankOf($a; 5), js_number($a.n)]]; "a - b || b - a")))[] as $p | $p.name]; "")',
    helpers: {
      helper_rankOf: {
        from: 'rank rankOf',
        bxl: 'def helper_rankOf($p; $other): if $p.rank == null then $other else $p.rank end;',
      },
    },
    inputs: [
      {
        places: [
          { name: 'a', rank: null, n: 1 },
          { name: 'b', rank: 5, n: '2' },
          { name: 'c', rank: 1, n: 1 },
        ],
      },
    ],
  },
  "left-out arguments and unassigned results of loops, where undefined and null don't differ":
    {
      modules: {
        card: `const sum = (xs, start, skip) => { start ??= 10; for (const x of xs) { if (skip) continue; start += x; } return start; };
          const last = (xs) => { let t; for (const x of xs) if (x > 1) t = x; return t; };
          const near = (n, m) => { if (n > 5) m = 1; return m === 1 || !m; };`,
      },
      source: `function () {
        let t; for (const x of this.xs) if (x > 9) t = x;
        return [sum(this.xs), sum(this.xs, t, true), last(this.xs) ?? 'none', near(this.n), this.xs.filter((x) => x > 2 ? true : undefined).length];
      }`,
      bxl: '(reduce js_spread(.xs)[] as $x (null; . as $t | if js_lt(9; $x) then $x else $t end)) as $t_4 | [helper_sum(.xs; null; null), helper_sum(.xs; $t_4; true), ((helper_last(.xs)) as $value | if $value == null then "none" else $value end), helper_near(.n; null), js_length(if .xs == null then null else [.xs[] as $x_2 | if js_truthy(if js_lt(2; $x_2) then true else null end) then $x_2 else empty end] end)]',
      helpers: {
        helper_sum: {
          from: 'card sum',
          bxl: 'def helper_sum($xs; $start; $skip): (if $start == null then 10 else $start end) as $start_2 | reduce js_spread($xs)[] as $x ($start_2; . as $start_3 | if js_truthy($skip) then $start_3 else js_add($start_3; $x) end);',
        },
        helper_last: {
          from: 'card last',
          bxl: 'def helper_last($xs): reduce js_spread($xs)[] as $x (null; . as $t | if js_lt(1; $x) then $x else $t end);',
        },
        helper_near: {
          from: 'card near',
          bxl: 'def helper_near($n; $m): (if js_lt(5; $n) then 1 else $m end) as $m_2 | (($m_2 == 1) or (js_truthy($m_2) | not));',
        },
      },
      inputs: [
        { n: 6, xs: [1, 2, 3] },
        { n: 5, xs: [1, 12] },
        { n: 5, xs: [1] },
        { n: 6, xs: [] },
      ],
    },
  'predicates that may return nothing, and a default in a key': {
    modules: {
      card: `const done = (t) => { if (t.n > 1) return true; };
        const plus = (t, by = 2) => t.n * by;
        const byPlus = (a, b) => plus(b) - plus(a);`,
    },
    source:
      'function () { return [this.ts.find(done)?.n ?? 0, this.ts.some(done), this.ts.every(done), [...this.ts].sort(byPlus)[0]?.n ?? 0]; }',
    bxl: '[(((if .ts == null then null else first((.ts[] as $t | if js_truthy(helper_done($t)) then $t else empty end), null) end).n) as $value | if $value == null then 0 else $value end), if .ts == null then null else any(.ts[] as $t_2 | js_truthy(helper_done($t_2)); .) end, if .ts == null then null else all(.ts[] as $t_3 | js_truthy(helper_done($t_3)); .) end, (((js_index(((js_spread(.ts)) as $list | js_sort($list; [$list[] as $a | [helper_plus($a; 2)]]; "b - a")); 0)).n) as $value_2 | if $value_2 == null then 0 else $value_2 end)]',
    helpers: {
      helper_done: {
        from: 'card done',
        bxl: 'def helper_done($t): if js_lt(1; $t.n) then true else null end;',
      },
      helper_plus: {
        from: 'card plus',
        bxl: 'def helper_plus($t; $by): js_mul($t.n; $by);',
      },
    },
    inputs: [
      { ts: [{ n: 1 }, { n: 2 }, { n: 3 }] },
      { ts: [{ n: 2 }] },
      { ts: [] },
    ],
  },
  'functions whose own names BXL would share': {
    modules: {
      card: `const $a$ = (n) => n + 1;
        const $a_ = (n) => n + 2;`,
    },
    source: 'function () { return $a$(this.n) * $a_(this.n); }',
    bxl: 'js_mul(helper__a_(.n); helper__a__2(.n))',
    helpers: {
      helper__a_: {
        from: 'card $a$',
        bxl: 'def helper__a_($n): js_add($n; 1);',
      },
      helper__a__2: {
        from: 'card $a_',
        bxl: 'def helper__a__2($n): js_add($n; 2);',
      },
    },
    inputs: [{ n: 3 }],
  },
  'helpers the module holds as BXL already, one of them out of date': {
    modules: {
      card: "import { total } from './money';",
      money: `import { jq } from '@cardstack/bxl';
        const cents = (n) => n * 100;
        const net = (n, pct) => cents(n) - pct;
        const total = (n) => net(n, 5);
        const helper_cents = jq\`def helper_cents($n): js_mul($n; 100);\`;
        const helper_net = jq\`def helper_net($n; $pct): js_sub($n; $pct);\`;
        const helper_total = 1;
        export { total, helper_cents, helper_net };`,
    },
    source: 'function () { return total(this.n); }',
    bxl: 'helper_total_2(.n)',
    helpers: {
      helper_total_2: {
        from: 'money total',
        bxl: 'def helper_total_2($n): helper_net_2($n; 5);',
        calls: ['helper_net_2'],
      },
      helper_net_2: {
        from: 'money net',
        bxl: 'def helper_net_2($n; $pct): js_sub(helper_cents($n); $pct);',
        calls: ['helper_cents'],
      },
      helper_cents: {
        from: 'money cents',
        bxl: 'def helper_cents($n): js_mul($n; 100);',
      },
    },
    inputs: [{ n: 3 }],
  },
  'values that are never null, given to a parameter with a default': {
    modules: { card: 'const plus = (n, m = 1) => n + m;' },
    source:
      'function () { return [plus(1, Number(this.a)), plus(1, this.a * 2), this.xs.map((x, i) => plus(x, i))]; }',
    bxl: '[helper_plus(1; js_number(.a)), helper_plus(1; js_mul(.a; 2)), if .xs == null then null else [(.xs | to_entries[]) as {key: $i, value: $x} | helper_plus($x; $i)] end]',
    helpers: {
      helper_plus: {
        from: 'card plus',
        bxl: 'def helper_plus($n; $m): js_add($n; $m);',
      },
    },
    inputs: [
      { a: '4', xs: [5, 6] },
      { a: null, xs: [] },
    ],
  },
  'numbers given to a parameter with a default': {
    modules: { card: 'const plus = (n, m = 1) => n + m;' },
    source:
      'function () { const two = 2; return [plus(this.a, 2), plus(this.a, -2), plus(this.a, this.b ?? 2), plus(this.a, this.a > 2 ? 3 : 4), plus(this.a, two)]; }',
    bxl: '2 as $two | [helper_plus(.a; 2), helper_plus(.a; -2), helper_plus(.a; if .b == null then 2 else .b end), helper_plus(.a; if js_lt(2; .a) then 3 else 4 end), helper_plus(.a; $two)]',
    helpers: {
      helper_plus: {
        from: 'card plus',
        bxl: 'def helper_plus($n; $m): js_add($n; $m);',
      },
    },
    inputs: [
      { a: 5, b: 0 },
      { a: 1, b: null },
    ],
  },
  'a list pattern in a helper and its parameter': {
    modules: {
      card: `const span = ([from, to], scale) => ((to ?? 0) - (from ?? 0)) * scale;
        function monthOf(day) { const [, month] = day.split('-').map(Number); return month; }`,
    },
    source:
      'function () { return [span(this.range, 2), monthOf(this.day) - 1, monthOf(this.day)]; }',
    bxl: '[helper_span(.range; 2), js_sub(((helper_monthOf(.day)) as $value | if $value == null then nan else $value end); 1), helper_monthOf(.day)]',
    helpers: {
      helper_span: {
        from: 'card span',
        bxl: 'def helper_span($value; $scale): (js_spread($value)) as $list | (js_index($list; 0)) as $from | (js_index($list; 1)) as $to | js_mul(js_sub(if $to == null then 0 else $to end; if $from == null then 0 else $from end); $scale);',
      },
      helper_monthOf: {
        from: 'card monthOf',
        bxl: 'def helper_monthOf($day): (js_spread(((js_split($day; "-")) as $list | if $list == null then null else [$list[] as $item | js_number($item)] end))) as $list_2 | (js_index($list_2; 1)) as $month | $month;',
      },
    },
    inputs: [
      { range: [1, 5], day: '2026-05-12' },
      { range: [1], day: '2026' },
      { range: '37', day: '' },
    ],
  },
  'only the helpers whose results are used': {
    modules: {
      card: `const inner = (n) => n + 1;
        const outer = (n) => inner(n) * 2;
        const same = (xs) => xs;
        const only = (n) => n;`,
    },
    source:
      'function () { outer(1); console.log(outer(2)); for (const x of same(this.xs)) {} same(this.xs).forEach((x) => {}); return only(this.n, outer(3)); }',
    bxl: 'helper_only(.n)',
    helpers: {
      helper_only: { from: 'card only', bxl: 'def helper_only($n): $n;' },
    },
    inputs: [{ n: 4, xs: [1] }],
  },
  'a this annotation, which is not a parameter': {
    modules: {
      card: 'function minus(this: void, a: number, b = 2) { return a - b; }',
    },
    source: 'function () { return minus(this.n); }',
    bxl: 'helper_minus(.n; 2)',
    helpers: {
      helper_minus: {
        from: 'card minus',
        bxl: 'def helper_minus($a; $b): js_sub($a; $b);',
      },
    },
    inputs: [{ n: 9 }],
  },
};

// Constants at the top level of a module, and lookup tables. `helpers` is as
// in the fixtures above, and left out when the body reaches none.
const translatesConstants: Record<
  string,
  Omit<TranslatesHelpers, 'helpers'> & Partial<TranslatesHelpers>
> = {
  'a lookup with a fallback': {
    modules: {
      card: "const LABELS: Record<string, string> = { open: 'Open', 'in-review': 'In review', constructor: 'Own' };",
    },
    source: "function () { return LABELS[this.status] ?? 'Unknown'; }",
    bxl: '{"open": "Open", "in-review": "In review", "constructor": "Own"} as $LABELS | ((js_index($LABELS; .status)) as $value | if $value == null then "Unknown" else $value end)',
    inputs: [
      { status: 'open' },
      { status: 'in-review' },
      { status: 'constructor' },
      { status: 'gone' },
      { status: '' },
      { status: null },
      { status: 0 },
    ],
  },
  'a constant list taken apart, whose length is known': {
    modules: { card: "const RANGE = [2, 5]; const CODE = 'xy';" },
    source:
      'function () { const [low, high] = RANGE; const [x, , z] = CODE; return [this.n * high - low, `${x}`, z ?? 0]; }',
    bxl: '[2, 5] as $RANGE | (js_index($RANGE; 0)) as $low | (js_index($RANGE; 1)) as $high | (js_spread("xy")) as $list | (js_index($list; 0)) as $x | (js_index($list; 2)) as $z | [js_sub(js_mul(.n; $high); $low), "\\(js_string($x))", if $z == null then 0 else $z end]',
    inputs: [{ n: 3 }],
  },
  'number, boolean and list keys': {
    modules: {
      card: "const NAMES = { 1: 'one', 0.5: 'half', '-1': 'minus', true: 'yes', false: 'no', 'a,b': 'both' };",
    },
    source: 'function () { return NAMES[this.key]; }',
    bxl: '{"1": "one", "0.5": "half", "-1": "minus", "true": "yes", "false": "no", "a,b": "both"} as $NAMES | js_index($NAMES; .key)',
    inputs: [1, 1.0, 0.5, -1, 2, true, false, '1', '01', ['a', 'b'], [1]].map(
      (key) => ({ key }),
    ),
  },
  'a computed index into a list, and its length': {
    modules: { card: "const MONTHS = ['Jan', 'Feb', 'Mar'] as const;" },
    source:
      'function () { return [MONTHS[this.month - 1], MONTHS[this.key], MONTHS[1], MONTHS[9], MONTHS.length]; }',
    bxl: '["Jan", "Feb", "Mar"] as $MONTHS | [js_index($MONTHS; js_sub(.month; 1)), js_index($MONTHS; .key), "Feb", null, 3]',
    inputs: [
      { month: 1, key: '2' },
      { month: 3, key: 'length' },
      { month: 0, key: '02' },
      { month: 1.5, key: -0 },
      { month: 4, key: null },
    ],
  },
  'a table of objects, one of lists and a lookup in a lookup': {
    modules: {
      card: `const TYPES = { bank: { label: 'Bank', tags: ['a', 'b'] }, cash: { label: null } };
        const RATES = { eu: { low: 1, high: -2.5 }, us: 'none' };`,
    },
    source:
      'function () { return [TYPES[this.type]?.label, TYPES[this.type]?.tags?.[this.i], RATES[this.zone]?.[this.band], RATES[this.zone]?.low]; }',
    bxl: '{"bank": {"label": "Bank", "tags": ["a", "b"]}, "cash": {"label": null}} as $TYPES | {"eu": {"low": 1, "high": -2.5}, "us": "none"} as $RATES | [(js_index($TYPES; .type)).label, js_index((js_index($TYPES; .type)).tags; .i), js_index(js_index($RATES; .zone); .band), js_index(js_index($RATES; .zone); "low")]',
    inputs: [
      { type: 'bank', i: 1, zone: 'eu', band: 'high' },
      { type: 'cash', i: 0, zone: 'us', band: 0 },
      { type: 'gone', i: 0, zone: 'gone', band: 'low' },
    ],
  },
  'names destructured from a table and from a lookup': {
    modules: { card: "const T = { a: { n: 1 }, b: 'x' };" },
    source:
      'function () { const { b, gone } = T; const { n } = T[this.k]; return [b, gone, n]; }',
    bxl: '{"a": {"n": 1}, "b": "x"} as $T | $T.b as $b | $T.gone as $gone | (js_index($T; .k)) as $value | (js_index($value; "n")) as $n | [$b, $gone, $n]',
    inputs: [{ k: 'a' }, { k: 'b' }],
  },
  "a key that JavaScript doesn't evaluate, which would fail": {
    modules: { card: "const T = { a: { x1: 'one' } };" },
    source: "function () { return T[this.k]?.['x' + this.n] ?? 'none'; }",
    bxl: '{"a": {"x1": "one"}} as $T | ((((js_index($T; .k)) as $table | if $table == null then null else js_index($table; js_add("x"; .n)) end)) as $value | if $value == null then "none" else $value end)',
    inputs: [
      { k: 'a', n: 1 },
      // `js_add` refuses to join a date to a string.
      { k: 'gone', n: new Date(0) },
    ],
  },
  'literals where they are read, by name and by a constant key': {
    modules: {
      card: `let RATE = 0.2; const FIELD = 'total'; const URL = 'https://example.com/"q"';
        const LIMITS = { max: -1, on: false, none: null, rate: { eu: 5 }, total: 7 };`,
    },
    source:
      'function () { return [this[FIELD] * RATE, `${URL}/${this.id}`, LIMITS.max, LIMITS.on, LIMITS.none, LIMITS.gone, LIMITS.rate.eu, LIMITS[FIELD]]; }',
    bxl: '[js_mul(.total; 0.2), "https://example.com/\\"q\\"/\\(js_string(.id))", -1, false, null, null, 5, 7]',
    inputs: [{ total: 10, id: 'x' }],
  },
  'constants on one side of an equality and in a switch': {
    modules: {
      card: "const DONE = 'done'; const STATES = { open: 'open', held: 'held' };",
    },
    source: `function () {
      if (this.a === DONE) return 1;
      switch (this.a) { case STATES.open: return 2; case STATES.held: return 3; }
      return this.a !== DONE;
    }`,
    bxl: 'if (.a == "done") then 1 else if .a == "open" then 2 else if .a == "held" then 3 else (.a != "done") end end end',
    inputs: [
      { a: 'done' },
      { a: 'open' },
      { a: 'held' },
      { a: 'x' },
      { a: null },
    ],
  },
  'list methods on a constant list': {
    modules: {
      card: "const ROLES = [{ id: 1, name: 'Admin' }, { id: 2, name: 'Guest' }];",
    },
    source:
      "function () { return ROLES.filter((r) => r.id > this.n).map((r) => r.name).join('/'); }",
    bxl: '[{"id": 1, "name": "Admin"}, {"id": 2, "name": "Guest"}] as $ROLES | js_join([[$ROLES[] as $r | if js_lt(.n; $r.id) then $r else empty end][] as $r_2 | $r_2.name]; "/")',
    inputs: [{ n: 0 }, { n: 1 }, { n: 5 }],
  },
  'imported constants, through a namespace, a re-export and a default': {
    modules: {
      card: "import { LABELS as names, MAX } from './index'; import * as c from './constants'; import table from './table';",
      index: "export * from './constants';",
      constants:
        "export const LABELS = { a: 'A' }; export const MAX = 9; export const KINDS = { b: 'B' };",
      table: "export default { x: 'X' };",
    },
    source:
      'function () { return [names[this.k], this.n > MAX, c.KINDS[this.k], c.KINDS.b, c.MAX, table[this.k]]; }',
    bxl: '{"a": "A"} as $names | {"b": "B"} as $KINDS | {"x": "X"} as $table | [js_index($names; .k), js_lt(9; .n), js_index($KINDS; .k), "B", 9, js_index($table; .k)]',
    inputs: [
      { k: 'a', n: 10 },
      { k: 'b', n: 9 },
      { k: 'x', n: null },
    ],
  },
  "a helper's own constants, and one as a parameter's default": {
    modules: {
      card: "import { tagOf } from './labels'; const LABELS = 'mine';",
      labels: `import { UNIT } from './units';
        const LABELS = { a: 'A' };
        export const tagOf = (key, unit = UNIT) => (LABELS[key] ?? key) + unit;`,
      units: "export const UNIT = 'km';",
    },
    source: 'function () { return tagOf(this.k) + LABELS; }',
    bxl: 'js_add(helper_tagOf(.k; "km"); "mine")',
    helpers: {
      helper_tagOf: {
        from: 'labels tagOf',
        bxl: 'def helper_tagOf($key; $unit): {"a": "A"} as $LABELS | js_add(((js_index($LABELS; $key)) as $value | if $value == null then $key else $value end); $unit);',
      },
    },
    inputs: [{ k: 'a' }, { k: 'b' }],
  },
  'a table read inside a reduce, a callback and a local name': {
    modules: { card: 'const POINTS = { a: 1, b: 2 };' },
    source:
      'function () { const points = POINTS; return this.xs.reduce((sum, x) => sum + (points[x] ?? this.other), 0); }',
    bxl: '{"a": 1, "b": 2} as $POINTS | $POINTS as $points | if .xs == null then null else (. as $card | reduce .xs[] as $x (0; . as $sum | js_add($sum; ((js_index($points; $x)) as $value | if $value == null then $card.other else $value end)))) end',
    inputs: [{ xs: ['a', 'b', 'c'], other: 10 }],
  },
  'lengths and string methods of constants, and constants given to methods': {
    modules: {
      card: "const LABELS = { a: 'Alpha', b: ['x', 'yy'], length: 9 }; const ORDER = ['a', 'b']; const PREFIX = ' $x '; const MAX = 2;",
    },
    source: `function () {
      const { length } = ORDER;
      const { length: own } = LABELS;
      return [length, own, PREFIX.length, LABELS[this.k]?.length, LABELS[this.k]?.slice(0, MAX), PREFIX.trim(),
        ORDER.includes(this.k), ORDER.slice(1).join(PREFIX), this.s.replace('-', PREFIX), this.s.slice(0, ORDER.length)];
    }`,
    bxl: '["a", "b"] as $ORDER | {"a": "Alpha", "b": ["x", "yy"], "length": 9} as $LABELS | (js_length($ORDER)) as $length | (js_length($LABELS)) as $own | [$length, $own, 4, js_length(js_index($LABELS; .k)), js_slice(js_index($LABELS; .k); 0; 2), js_trim(" \\u0024x "), js_includes($ORDER; .k), js_join(js_slice($ORDER; 1); " \\u0024x "), js_replace(.s; "-"; " \\u0024x "), js_slice(.s; 0; 2)]',
    inputs: [
      { k: 'a', s: 'a-b' },
      { k: 'b', s: '-' },
      { k: 'gone', s: 'abc' },
    ],
  },
  'a lookup of a key the table may not have, where null does the same': {
    modules: {
      card: `const T = { a: 'A', n: 2 }; const ROWS = [{ k: 'a' }, { k: 'gone' }];
        const labelOf = (key) => T[key];`,
    },
    source: `function () {
      const found = T[this.k];
      return [found, found ? 'y' : 'n', found === 'A', found == null, (found || 1) + 1, (labelOf(this.k) ?? '-') + '!',
        found?.length, ROWS.map((r) => T[r.k]).filter(Boolean).map((label) => label + '.'), [found, 'z'].join('/')];
    }`,
    bxl: '{"a": "A", "n": 2} as $T | [{"k": "a"}, {"k": "gone"}] as $ROWS | (js_index($T; .k)) as $found | [$found, if js_truthy($found) then "y" else "n" end, ($found == "A"), ($found == null), js_add(if js_truthy($found) then $found else 1 end; 1), js_add(((helper_labelOf(.k)) as $value | if $value == null then "-" else $value end); "!"), js_length($found), [[[$ROWS[] as $r | js_index($T; $r.k)][] as $item | if js_truthy($item) then $item else empty end][] as $v_label | js_add($v_label; ".")], js_join([$found, "z"]; "/")]',
    helpers: {
      helper_labelOf: {
        from: 'card labelOf',
        bxl: 'def helper_labelOf($key): {"a": "A", "n": 2} as $T | js_index($T; $key);',
      },
    },
    inputs: [{ k: 'a' }, { k: 'n' }, { k: 'gone' }],
  },
  'two lookups compared, and lookups in a try': {
    modules: {
      card: "const RANK = { a: 1, b: 2, c: 1 }; const TYPES = { a: { label: 'A' } };",
    },
    source: `function () {
      const compared = [RANK[this.k] === RANK[this.j], RANK[this.k] !== this.n * 1, RANK[this.k] === RANK.b];
      try { return [compared, TYPES[this.k]?.label]; } catch { return null; }
    }`,
    bxl: '{"a": 1, "b": 2, "c": 1} as $RANK | {"a": {"label": "A"}} as $TYPES | [js_eq(js_index($RANK; .k); js_index($RANK; .j)), (js_eq(js_index($RANK; .k); js_mul(.n; 1)) | not), (js_index($RANK; .k) == 2)] as $compared | [$compared, (js_index($TYPES; .k)).label]',
    inputs: [
      { k: 'a', j: 'c', n: 1 },
      { k: 'a', j: 'b', n: 2 },
      { k: 'gone', j: 'none', n: 0 },
      { k: 'gone', j: 'a', n: 0 },
    ],
  },
  "a constant list searched for an item whose property is a field's value": {
    modules: {
      card: `const KINDS = [{ value: 'a', rank: 1, on: true, label: 'Alpha' }, { value: '5', rank: 5, on: false, label: 'Five' }];
        const labelOf = (kind) => KINDS.find((k) => k.value === kind)?.label;`,
    },
    source: `function () {
      return [
        KINDS.find((k) => k.value === this.kind)?.label ?? '',
        KINDS.find(({ rank }) => this.kind === rank)?.label ?? '',
        KINDS.filter((k) => k.on !== this.kind).map((k) => k.label),
        KINDS.some((k) => k.value === this.link?.kind),
        KINDS.every((k) => k.value !== this.kinds?.[0]),
        this.kinds?.filter((kind) => kind === KINDS[1].value).length,
        labelOf(this.kind) ?? '-',
      ];
    }`,
    bxl: '[{"value": "a", "rank": 1, "on": true, "label": "Alpha"}, {"value": "5", "rank": 5, "on": false, "label": "Five"}] as $KINDS | [(((first(($KINDS[] as $k | if js_eq($k.value; .kind) then $k else empty end), null)).label) as $value | if $value == null then "" else $value end), (((first(($KINDS[] as $item | if $item.rank as $rank | js_eq(.kind; $rank) then $item else empty end), null)).label) as $value_2 | if $value_2 == null then "" else $value_2 end), [[$KINDS[] as $k_2 | if (js_eq($k_2.on; .kind) | not) then $k_2 else empty end][] as $k_3 | $k_3.label], any($KINDS[] as $k_4 | js_eq($k_4.value; .link.kind); .), all($KINDS[] as $k_5 | (js_eq($k_5.value; js_index(.kinds; 0)) | not); .), js_length(if .kinds == null then null else [.kinds[] as $kind | if ($kind == "5") then $kind else empty end] end), ((helper_labelOf(.kind)) as $value_3 | if $value_3 == null then "-" else $value_3 end)]',
    helpers: {
      helper_labelOf: {
        from: 'card labelOf',
        bxl: 'def helper_labelOf($kind): [{"value": "a", "rank": 1, "on": true, "label": "Alpha"}, {"value": "5", "rank": 5, "on": false, "label": "Five"}] as $KINDS | (first(($KINDS[] as $k | if js_eq($k.value; $kind) then $k else empty end), null)).label;',
      },
    },
    inputs: [
      { kind: 'a', link: { kind: '5' }, kinds: ['5', 'a', '5'] },
      { kind: '5', link: { kind: null }, kinds: ['a'] },
      { kind: 5, link: null, kinds: [5] },
      { kind: true, link: {}, kinds: [] },
      { kind: null, kinds: null },
      { kind: { value: 'a' }, link: { kind: ['a'] }, kinds: [['5']] },
      { kind: ['a'], kinds: [null, '5'] },
      { kind: new Date(5), link: { kind: new Date(5) }, kinds: [new Date(5)] },
      { kind: 5n },
      {},
    ],
  },
  'a constant that is not always text or a number, against one that is': {
    modules: {
      card: "const ROWS = [{ k: 'a' }, { k: null }, { k: ['a'] }, {}]; const NOTES = { a: null, b: 'b' };",
    },
    source: `function () {
      return [ROWS.filter((row) => row.k === String(this.a)).length, NOTES[this.a] === String(this.b)];
    }`,
    bxl: '[{"k": "a"}, {"k": null}, {"k": ["a"]}, {}] as $ROWS | {"a": null, "b": "b"} as $NOTES | [js_length([$ROWS[] as $row | if js_eq($row.k; js_string(.a)) then $row else empty end]), js_eq(js_index($NOTES; .a); js_string(.b))]',
    inputs: [
      { a: 'a', b: null },
      { a: null, b: 'b' },
      { a: 'b', b: 'b' },
      { a: 'gone', b: 'null' },
      { b: 'undefined' },
    ],
  },
  'constants searched, sorted and flattened, and lists sorted by a lookup': {
    modules: {
      card: `const RANK = { high: 1, low: 2 }; const ORDER = ['b', 'a']; const GROUPS = [['x', 'y'], ['z']];
        const ROWS = [{ n: 1, label: 'one' }, { n: 5, label: 'five' }];
        const byRank = (a, b) => (RANK[b.p] ?? 9) - (RANK[a.p] ?? 9);`,
    },
    source: `function () {
      return [
        [...this.items].sort((a, b) => (RANK[a.p] ?? 9) - (RANK[b.p] ?? 9)).map((i) => i.id),
        [...this.items].sort(byRank).map((i) => i.id),
        [...ORDER].sort(),
        ORDER.indexOf(this.k),
        ROWS.find((row) => row.n > this.n)?.label ?? 'none',
        GROUPS.flat().map((name) => name + '!'),
        this.items.flatMap((i) => RANK[i.p] ?? []),
      ];
    }`,
    bxl: '{"high": 1, "low": 2} as $RANK | ["b", "a"] as $ORDER | [{"n": 1, "label": "one"}, {"n": 5, "label": "five"}] as $ROWS | [["x", "y"], ["z"]] as $GROUPS | [[(((js_spread(.items)) as $list | js_sort($list; [$list[] as $a | [((js_index($RANK; $a.p)) as $value | if $value == null then 9 else $value end)]]; "a - b")))[] as $i | $i.id], [(((js_spread(.items)) as $list_2 | js_sort($list_2; [$list_2[] as $a_2 | [((js_index($RANK; $a_2.p)) as $value_2 | if $value_2 == null then 9 else $value_2 end)]]; "b - a")))[] as $i_2 | $i_2.id], js_sort(js_spread($ORDER)), js_index_of($ORDER; .k), (((first(($ROWS[] as $row | if js_lt(.n; $row.n) then $row else empty end), null)).label) as $value_3 | if $value_3 == null then "none" else $value_3 end), [(js_flat($GROUPS; 1))[] as $name | js_add($name; "!")], if .items == null then null else js_flat([.items[] as $i_3 | ((js_index($RANK; $i_3.p)) as $value_4 | if $value_4 == null then [] else $value_4 end)]; 1) end]',
    inputs: [
      {
        items: [{ id: 1, p: 'low' }, { id: 2 }, { id: 3, p: 'high' }],
        k: 'a',
        n: 0,
      },
      { items: [], k: 'gone', n: 9 },
    ],
  },
  'a lookup table the body declares': {
    modules: { card: '' },
    source:
      "function () { const colors = { hot: 'red', cold: 'blue' }; const days = ['Mon', 'Tue']; return (colors[this.t] || 'grey') + (days[this.d] ?? ''); }",
    bxl: '({"hot": "red", "cold": "blue"}) as $colors | ["Mon", "Tue"] as $days | js_add(((js_index($colors; .t)) as $value | if js_truthy($value) then $value else "grey" end); ((js_index($days; .d)) as $value_2 | if $value_2 == null then "" else $value_2 end))',
    inputs: [
      { t: 'hot', d: 0 },
      { t: 'gone', d: 1 },
    ],
  },
  'loops over constant lists, and lookups a loop builds up': {
    modules: {
      card: "const RATES = { a: 2, b: 3 }; const STEPS = ['x', 'y']; const LINES = [{ n: 1, k: 'a' }, { n: 2, k: 'gone' }];",
    },
    source: `function () {
      let total = 0;
      for (const { n, k } of LINES) total += n * (RATES[k] ?? 1);
      let text = '';
      STEPS.forEach((step, i) => { text += i + step + this.sep; });
      const found = [];
      for (const k of this.ks) found.push(RATES[k]);
      return [total, text, found, found.join()];
    }`,
    bxl: '[{"n": 1, "k": "a"}, {"n": 2, "k": "gone"}] as $LINES | {"a": 2, "b": 3} as $RATES | ["x", "y"] as $STEPS | (reduce $LINES[] as $item (0; . as $total | $item.n as $n | $item.k as $k | js_add($total; js_mul($n; ((js_index($RATES; $k)) as $value | if $value == null then 1 else $value end))))) as $total_3 | (. as $card | reduce ($STEPS | to_entries[]) as $entry (""; . as $text | $entry.key as $i | $entry.value as $step | js_add($text; js_add(js_add($i; $step); $card.sep)))) as $text_3 | (reduce js_spread(.ks)[] as $k_2 ([]; . as $found | $found + [js_index($RATES; $k_2)])) as $found_3 | [$total_3, $text_3, $found_3, js_join($found_3; ",")]',
    inputs: [
      { sep: ';', ks: ['a', 'gone', 'b'] },
      { sep: null, ks: [] },
    ],
  },
  'a table first read in a loop, with a constant of the body named like it': {
    modules: { card: 'const T = { a: 1, b: 2 };' },
    source: `function () {
      let sum = 0;
      for (const k of this.ks) {
        const n = T[k] ?? 0;
        { const T = n + 1; sum += T; }
        sum += T[k] ?? 0;
      }
      return sum;
    }`,
    bxl: '{"a": 1, "b": 2} as $T | reduce js_spread(.ks)[] as $k (0; . as $sum | (((js_index($T; $k)) as $value | if $value == null then 0 else $value end)) as $n | (js_add($n; 1)) as $T_2 | (js_add($sum; $T_2)) as $sum_2 | js_add($sum_2; ((js_index($T; $k)) as $value_2 | if $value_2 == null then 0 else $value_2 end)))',
    inputs: [{ ks: ['a', 'b', 'gone'] }, { ks: [] }],
  },
  'a table a variable may hold in place of null': {
    modules: { card: '' },
    source: `function () {
      const own = { a: { n: 1 } };
      let best = null;
      if (this.k === 'a') best = own.a;
      return [best?.n, best?.[this.key], (best?.n ?? 0) + 1];
    }`,
    bxl: '({"a": {"n": 1}}) as $own | (if (.k == "a") then $own.a else null end) as $best_2 | [$best_2.n, js_index($best_2; .key), js_add(if $best_2.n == null then 0 else $best_2.n end; 1)]',
    inputs: [
      { k: 'a', key: 'n' },
      { k: 'b', key: 'n' },
      { k: 'a', key: 'gone' },
    ],
  },
  'numbers and dates a loop builds up, formatted and tested for NaN': {
    modules: { card: 'const RATES = { a: 1.5, b: 2 };' },
    source: `function () {
      let total = 0, latest = new Date(0);
      const prices = [];
      for (const x of this.xs) {
        const n = Number(x.n ?? 0);
        total += n * (RATES[x.k] ?? 1);
        prices.push(n.toFixed(2));
        if (x.at) latest = new Date(x.at);
      }
      return [Number.isNaN(total), total.toLocaleString('en-US'), prices, latest.toISOString()];
    }`,
    bxl: '{"a": 1.5, "b": 2} as $RATES | (js_date(0)) as $latest | (reduce js_spread(.xs)[] as $x ({total: 0, latest_2: $latest, prices: []}; . as {total: $total, latest_2: $latest_2, prices: $prices} | (js_number(if $x.n == null then 0 else $x.n end)) as $n | (js_add($total; js_mul($n; ((js_index($RATES; $x.k)) as $value | if $value == null then 1 else $value end)))) as $total_2 | ($prices + [js_to_fixed($n; 2)]) as $prices_2 | (if js_truthy($x.at) then js_date($x.at) else $latest_2 end) as $latest_4 | {total: $total_2, latest_2: $latest_4, prices: $prices_2})) as {total: $total_3, latest_2: $latest_5, prices: $prices_3} | [js_number_is_nan($total_3), js_to_locale_string($total_3), $prices_3, js_to_iso_string($latest_5)]',
    inputs: [
      { xs: [{ n: '1200.5', k: 'a', at: '2026-01-02' }, { k: 'gone' }] },
      { xs: [{ n: 'x', k: 'b' }] },
      { xs: [] },
    ],
  },
  'constants and lookups formatted, tested and read as dates': {
    modules: {
      card: "const RATE = 1.005; const DIGITS = 2; const LOCALE = 'en-US'; const START = '2026-01-02'; const WEIGHTS = { a: 2.5, b: 1234.5 };",
    },
    source: `function () {
      const texts = [RATE.toFixed(DIGITS), (WEIGHTS[this.k] ?? this.n).toLocaleString(LOCALE), new Date(START).toISOString()];
      const tests = [isNaN(RATE), Number.isNaN(WEIGHTS[this.k]), Number.isFinite(WEIGHTS[this.k]), Number.isNaN(Number(WEIGHTS[this.k] ?? 0)), parseFloat(WEIGHTS[this.k] ?? '3.5kg')];
      if (this.k) return [texts, tests];
      try { return this.n.toFixed(DIGITS); } catch { return ''; }
    }`,
    bxl: '{"a": 2.5, "b": 1234.5} as $WEIGHTS | [js_to_fixed(1.005; 2), js_to_locale_string(((js_index($WEIGHTS; .k)) as $value | if $value == null then .n else $value end)), js_to_iso_string(js_date("2026-01-02"))] as $texts | [js_is_nan(1.005), js_number_is_nan(js_index($WEIGHTS; .k)), js_number_is_finite(js_index($WEIGHTS; .k)), js_number_is_nan(js_number(((js_index($WEIGHTS; .k)) as $value_2 | if $value_2 == null then 0 else $value_2 end))), js_parse_float(((js_index($WEIGHTS; .k)) as $value_3 | if $value_3 == null then "3.5kg" else $value_3 end))] as $tests | if js_truthy(.k) then [$texts, $tests] else js_to_fixed(.n; 2) end',
    inputs: [
      { k: 'a', n: 1 },
      { k: 'b', n: 2.345 },
      { k: 'gone', n: 98765.4321 },
      { k: '', n: 2.345 },
    ],
  },
  'tables that code copies, or reads, without changing them': {
    modules: {
      card: `export const ORDER = ['b', 'a']; const BASE = { a: 1 }; const ROWS = [{ id: 1, tags: ['x'] }];
        const sorted = [...ORDER].sort(); const keys = Object.keys(BASE).sort();
        const mapped = ORDER.map((o) => o).reverse(); const text = JSON.stringify(ROWS, null, 2) + \`\${ROWS}\`;
        const copy = { ...BASE }; copy.b = 2; let n = BASE.a; n += 1; type Row = (typeof ROWS)[number];
        const rowOf = (id) => { const row = ROWS.find((r) => r.id === id); const { tags } = row; return row?.id + tags.join(); };
        function ids() { for (const row of ROWS) { if (row.tags.length) return row.id; } return ROWS.filter((r) => r.id).map(({ id }) => id); }
        const TYPES = { a: { label: 'A', tags: [] } }; const options = Object.entries(TYPES).map(([value, type]) => ({ value, label: type.label }));
        const [first] = ROWS; const id = first.id; const labels = Object.values(TYPES).map((type) => type.label);
        function show(BASE) { BASE.a = 2; } show({}); class Other { ORDER = []; clear() { this.ORDER.pop(); } }`,
    },
    source:
      'function () { return [ORDER[this.i], BASE[this.k], ROWS[this.i]?.id, TYPES[this.k]?.label]; }',
    bxl: '["b", "a"] as $ORDER | {"a": 1} as $BASE | [{"id": 1, "tags": ["x"]}] as $ROWS | {"a": {"label": "A", "tags": []}} as $TYPES | [js_index($ORDER; .i), js_index($BASE; .k), js_index(js_index($ROWS; .i); "id"), (js_index($TYPES; .k)).label]',
    inputs: [{ i: 0, k: 'a' }],
  },
};

const rejectsHelpers: Record<
  string,
  { modules: Modules; source: string; reasons: string[][] }
> = {
  'instanceof a class named Date that the module declares or imports': {
    modules: {
      card: "import { Date } from './dates';",
      dates: 'export class Date {}',
    },
    source: 'function () { return this.a instanceof Date; }',
    reasons: [
      ['unsupported-operator', 'this.a instanceof Date'],
      ['free-variable', 'Date'],
    ],
  },
  'an enum or a namespace named as a JavaScript global': {
    modules: {
      card: 'export enum Date { Due } namespace Math { export const zero = 0; }',
    },
    source:
      'function () { return [this.a instanceof Date, new Date(this.a), Math.round(this.b)]; }',
    reasons: [
      ['unsupported-operator', 'this.a instanceof Date'],
      ['free-variable', 'Date'],
      ['new-expression', 'new Date(this.a)'],
      ['helper-call', 'Math.round(this.b)'],
    ],
  },
  "the realm's info": {
    modules: {
      card: `import { realmInfo, realmURL } from '@cardstack/base/card-api';
        import { realmInfo as own } from './text';`,
      text: "export const realmInfo = Symbol('own');",
    },
    source:
      'function () { const info = this[realmInfo]; return [this[realmInfo]?.name, this[realmInfo]?.visibility, this[realmURL]?.name, this[own]?.name, this.names.map((realmInfo) => this[realmInfo]?.name)]; }',
    reasons: [
      ['this-escape', 'this[realmInfo]'],
      ['this-escape', 'this[realmInfo]'],
      ['this-escape', 'this[realmInfo]'],
      ['this-escape', 'this[realmURL]'],
      ['this-escape', 'this[own]'],
      ['this-escape', 'this[realmInfo]'],
    ],
  },
  "a helper it can't express, with the helper's reasons once": {
    modules: {
      card: "import { slug } from './text'; const twice = (s) => slug(s) + slug(s);",
      text: 'export function slug(s) { return s.normalize() + TAIL; } const TAIL = tail();',
    },
    source:
      'function () { return this.a.constructor + twice(this.b) + slug(this.c) + Date.now(); }',
    reasons: [
      ['builtin-property', 'constructor'],
      ['method-call', 's.normalize()', 'text slug'],
      ['free-variable', 'TAIL', 'text slug'],
      ['reads-clock', 'Date.now()'],
    ],
  },
  'arguments left undefined for a parameter that is more than tested': {
    modules: {
      card: `const add = (a, b) => a + b; const last = (a, b) => b; const both = (a, b) => b && a; const plus = (a, b = undefined) => a + b;
        const name = (a, { b }) => a; const pass = (a) => add(a);`,
    },
    source:
      'function () { return [add(this.a), add(this.a, undefined), add(this.a, this.b ? 1 : undefined), add(this.a, this.b), last(this.a), both(this.a), plus(this.a), name(this.a), pass(this.a)]; }',
    reasons: [
      ['missing-argument', 'add(this.a)'],
      ['missing-argument', 'add(this.a, undefined)'],
      ['missing-argument', 'add(this.a, this.b ? 1 : undefined)'],
      ['missing-argument', 'last(this.a)'],
      ['missing-argument', 'both(this.a)'],
      ['missing-argument', 'plus(this.a)'],
      ['missing-argument', 'name(this.a)'],
      ['missing-argument', 'add(a)', 'card pass'],
    ],
  },
  'an undefined that a helper call makes, read as a date or tested as a number':
    {
      modules: {
        card: `const day = (a, at) => new Date(at).getUTCDay(); const finite = (a, b) => isFinite(b); const bad = (a, b) => Number.isNaN(b * 1);
        const score = (n) => { if (n > 1) return n; }; const from = (a, at) => new Date(at ?? 0).getTime();`,
      },
      source:
        'function () { return [day(this.a), finite(this.a), bad(this.a), isFinite(score(this.a)), new Date(score(this.a)).getTime(), from(this.a), isFinite(score(this.a) ?? 0)]; }',
      reasons: [
        ['missing-argument', 'day(this.a)'],
        ['missing-argument', 'finite(this.a)'],
        ['missing-argument', 'bad(this.a)'],
        ['nullable-argument', 'b * 1', 'card bad'],
        ['missing-return', 'score(this.a)'],
        ['missing-return', 'score(this.a)'],
      ],
    },
  "lookups that may find nothing given to a helper or converted from one, and nothing where a constant isn't a test":
    {
      modules: {
        card: `const T = { a: 1 }; const ONE = 1; const rate = (k) => T[k]; const add = (a, b) => a + b;
        const is = (a, b) => b === ONE; const pick = (a, b) => { switch (ONE) { case b: return a; } }; const at = (a, k) => T[k];`,
      },
      source:
        'function () { return [is(this.a), pick(this.a) === ONE, pick(this.a) + 1, at(this.a), rate(this.k) * 2, rate(this.k) ?? 0, add(this.a, T[this.k]), add(this.a, rate(this.k))]; }',
      reasons: [
        ['missing-return', 'pick(this.a)'],
        ['missing-argument', 'at(this.a)'],
        ['computed-member', 'rate(this.k)'],
        ['computed-member', 'T[this.k]'],
        ['computed-member', 'rate(this.k)'],
      ],
    },
  "a comparator helper's keys that leave out an argument or may be nothing": {
    modules: {
      card: `const plus = (t, by) => t.n + by; const rank = (t) => { if (t.n > 1) return t.n; };
        const byPlus = (a, b) => plus(a) - plus(b); const byRank = (a, b) => rank(a) - rank(b);`,
    },
    source:
      'function () { return [[...this.a].sort(byPlus), [...this.a].sort(byRank)]; }',
    reasons: [
      // Once for each side of the comparison.
      ['missing-argument', 'byPlus'],
      ['missing-argument', 'byPlus'],
      ['missing-return', 'byRank'],
      ['missing-return', 'byRank'],
    ],
  },
  'results of helpers that may return nothing': {
    modules: {
      card: `const bonus = (n) => { if (n > 10) return 3; }; const none = (n) => { return; }; const some = (n) => n > 1 ? n : undefined;
        const kind = (n) => { switch (n) { case 1: return 'a'; } }; const pass = (n) => bonus(n);`,
    },
    source:
      'function () { const b = bonus(this.a); return [this.a + bonus(this.a), none(this.a), some(this.a), kind(this.a), this.xs.map(bonus), this.xs.flatMap(bonus), pass(this.a)]; }',
    reasons: [
      ['missing-return', 'bonus(this.a)'],
      ['missing-return', 'bonus(this.a)'],
      ['missing-return', 'none(this.a)'],
      ['missing-return', 'some(this.a)'],
      ['missing-return', 'kind(this.a)'],
      ['missing-return', 'bonus'],
      ['missing-return', 'bonus'],
      ['missing-return', 'bonus(n)', 'card pass'],
    ],
  },
  'a helper called in a try, whose own reads can throw': {
    modules: {
      card: "const full = (p) => p.first + '!'; const safe = (p) => { try { return p.first; } catch { return 'x'; } };",
    },
    source:
      "function () { try { return full(this.a); } catch { return safe(this.a) + '!'; } }",
    reasons: [
      [
        'try-catch',
        "try { return full(this.a); } catch { return safe(this.a) + '!'; }",
      ],
      [
        'try-catch',
        "try { return p.first; } catch { return 'x'; }",
        'card safe',
      ],
    ],
  },
  'helpers that call each other': {
    modules: {
      card: 'const isEven = (n) => n ? isOdd(n - 1) : true; const isOdd = (n) => n ? isEven(n - 1) : false; const start = (n) => isEven(n);',
    },
    source: 'function () { return start(this.n); }',
    reasons: [
      ['recursive-helper', 'isOdd(n - 1)', 'card isEven'],
      ['recursive-helper', 'isEven(n - 1)', 'card isOdd'],
    ],
  },
  "a comparator helper that isn't a plain comparison, or can't be expressed": {
    modules: {
      card: `const byName = (a, b) => (a.name > b.name ? 1 : -1);
        const bySlug = (a, b) => a.slug.normalize() - b.slug.normalize();`,
    },
    source:
      'function () { return [[...this.a].sort(byName), [...this.a].sort(bySlug)]; }',
    reasons: [
      ['comparator', 'byName'],
      ['comparator', 'bySlug'],
      ['method-call', 'a.slug.normalize()', 'card bySlug'],
      ['method-call', 'b.slug.normalize()', 'card bySlug'],
    ],
  },
  "functions that can't be read as helpers": {
    modules: {
      card: "import { format } from 'date-fns'; import { gone } from './text'; let swap = (n) => n; swap = (n) => n + 1; const made = memo((n) => n); const utils = { up: (n) => n };",
      text: 'export const here = 1;',
    },
    source:
      'function () { return [format(this.a), gone(this.a), swap(this.a), made(this.a), utils.up(this.a), this.up(this.a)]; }',
    reasons: [
      ['helper-call', 'format(this.a)'],
      ['helper-call', 'gone(this.a)'],
      ['helper-call', 'swap(this.a)'],
      ['helper-call', 'made(this.a)'],
      ['helper-call', 'utils.up(this.a)'],
      ['helper-call', 'this.up(this.a)'],
    ],
  },
  "a helper's own this, and rest and nested parameters": {
    modules: {
      card: 'function own() { return this.a; } const rest = (...xs) => xs; const first = ([[x]]) => x;',
    },
    source: 'function () { return [own(), rest(1), first(this.xs)]; }',
    reasons: [
      ['this-escape', 'this.a', 'card own'],
      ['destructuring', '...xs', 'card rest'],
      ['destructuring', '[x]', 'card first'],
    ],
  },
  'a constant of the body that hides a helper': {
    modules: { card: 'const pick = (n) => n;' },
    source:
      'function () { const pick = this.pick; return pick(this.a) + this.xs.map(pick); }',
    reasons: [
      ['method-call', 'pick(this.a)'],
      ['callback-reference', 'pick'],
    ],
  },
  'a helper argument that may be unassigned': {
    modules: { card: 'const inc = (a) => a + 1;' },
    source:
      'function () { let t; for (const x of this.xs) t = x.n; return inc(t) + inc(this.a ? undefined : 2); }',
    reasons: [
      ['missing-argument', 'inc(t)'],
      ['missing-argument', 'inc(this.a ? undefined : 2)'],
    ],
  },
  'a helper whose loop or branch may assign nothing': {
    modules: {
      card: `function lastOf(xs) { let t; for (const x of xs) t = x; return t; }
        function flag(n) { let f; if (n) f = 1; return f; }`,
    },
    source: 'function () { return lastOf(this.xs) + flag(this.a) + 1; }',
    reasons: [
      ['missing-return', 'lastOf(this.xs)'],
      ['missing-return', 'flag(this.a)'],
    ],
  },
  'left-out arguments for parameters that a branch or a loop changes': {
    modules: {
      card: `const branch = (n, m) => { if (n > 1) m = 2; return n + m; };
        const last = (xs, m) => { for (const x of xs) if (x > 1) m = x; return m + 1; };
        const sum = (xs, m) => { xs.forEach((x) => { m += x; }); return m; };
        const and = (n, m) => { m &&= 2; return n; };
        const given = (n, m) => { if (n > 1) m = 2; return m; };
        const each = (n, ms) => { if (n > 1) ms = [2]; let t = 0; for (const m of ms) t += m; return t; };`,
    },
    source:
      'function () { return [branch(this.a), last(this.xs), sum(this.xs), and(this.a), given(this.a), each(this.a)]; }',
    reasons: [
      ['missing-argument', 'branch(this.a)'],
      ['missing-argument', 'last(this.xs)'],
      ['missing-argument', 'sum(this.xs)'],
      ['missing-argument', 'and(this.a)'],
      ['missing-argument', 'given(this.a)'],
      ['missing-argument', 'each(this.a)'],
    ],
  },
  'a list item passed to a default': {
    modules: { card: "const show = (s = '-') => s;" },
    source: 'function () { return this.xs.map(show); }',
    reasons: [['nullable-argument', 'show']],
  },
  'a NaN test in a helper, and of what a helper gives': {
    modules: {
      card: "const safe = (x) => Number.isNaN(x) ? 'bad' : 'ok'; const twice = (n) => n * 2;",
    },
    source:
      'function () { return [safe(this.n * 1), Number.isNaN(twice(this.n)), Number.isNaN(this.xs.map(twice)[0])]; }',
    reasons: [
      ['nullable-argument', 'x', 'card safe'],
      ['nullable-argument', 'twice(this.n)'],
      ['nullable-argument', 'this.xs.map(twice)[0]'],
    ],
  },
  'arguments that may be null, or are rejected already, for a default': {
    modules: { card: "const show = (s = '-') => s;" },
    source:
      'function () { return show(this.xs.map((x) => x)[0]) + show(this.a.length) + show(this.a.constructor); }',
    reasons: [
      ['nullable-argument', 'this.xs.map((x) => x)[0]'],
      ['nullable-argument', 'this.a.length'],
      ['builtin-property', 'constructor'],
    ],
  },
  "names of JavaScript globals that are the module's own": {
    modules: {
      card: "import { Number } from 'numbers'; const Math = { round: (n) => 0 }; const NaN = nan(); const show = (n) => Math.round(n);",
    },
    source:
      'function () { return [Math.round(this.a), Number(this.a), this.xs.map(Number), NaN, show(this.a)]; }',
    reasons: [
      ['helper-call', 'Math.round(this.a)'],
      ['helper-call', 'Number(this.a)'],
      ['callback-reference', 'Number'],
      ['free-variable', 'NaN'],
      ['helper-call', 'Math.round(n)', 'card show'],
    ],
  },
  "an export that can't be read, after a helper of its name": {
    modules: {
      card: "import { a } from './made'; import { b } from './packaged';",
      made: "export * from './helpers'; export * from './factory';",
      packaged: "export * from './helpers'; export * from 'package';",
      helpers: 'export const a = (n) => n; export const b = (n) => n;',
      factory: 'export const a = memo((n) => n + 1);',
    },
    source: 'function () { return a(this.n) + b(this.n); }',
    reasons: [
      ['helper-call', 'a(this.n)'],
      ['helper-call', 'b(this.n)'],
    ],
  },
  'a name neither of two modules that re-export each other holds': {
    modules: {
      card: "import { gone } from './a';",
      a: "export * from './b';",
      b: "export * from './a';",
    },
    source: 'function () { return gone(this.n); }',
    reasons: [['helper-call', 'gone(this.n)']],
  },
  "a function's own name that hides a helper": {
    modules: {
      card: 'const pick = (n) => n; const outer = function pick(n) { return pick(n); };',
    },
    source: 'function pick() { return pick(this.n) + outer(this.n); }',
    reasons: [
      ['helper-call', 'pick(this.n)'],
      ['helper-call', 'pick(n)', 'card outer'],
    ],
  },
  "constants that aren't literals": {
    modules: {
      card: `const A = Object.freeze({ a: 1 }); const B = 1 / 0; const C = { a: B }; const D = { ...C };
        const E = [1, , 2]; const F = { ['a']: 1 }; const G = { __proto__: null }; const H = { get a() { return 1; } };
        let I = 1; I = 2; const J = { a() {} }; const [K] = [1]; let L;`,
    },
    source: 'function () { return [A, B, C, D, E, F, G, H, I, J, K, L]; }',
    reasons: 'ABCDEFGHIJKL'.split('').map((name) => ['free-variable', name]),
  },
  'inherited names, and a key a lookup cannot tell from null': {
    modules: {
      card: "const T = { a: 1 }; const L = [1]; const S = 'x'; const N = { null: 'none' }; const NONE = null;",
    },
    source:
      "function () { return [T.toString, L.map, S.at, N[this.k], N[this.k ?? ''], this.a === NONE, this[NONE], this.o[this.k], (this.c ? T : N)[this.k]]; }",
    reasons: [
      ['builtin-property', 'toString'],
      ['builtin-property', 'map'],
      ['builtin-property', 'at'],
      ['computed-member', 'this.k'],
      ['strict-nullish-equality', 'this.a === NONE'],
      ['this-escape', 'this[NONE]'],
      ['computed-member', 'this.k'],
      ['computed-member', 'this.k'],
    ],
  },
  'constants that are null, or that a table lacks, given to a method': {
    modules: {
      card: "const NONE = null; const LIMITS = { low: 1 }; const KINDS = ['a'];",
    },
    source:
      'function () { return [KINDS.includes(NONE), KINDS.slice(0, NONE), this.s.slice(0, LIMITS.high)]; }',
    reasons: [
      ['strict-nullish-equality', 'KINDS.includes(NONE)'],
      ['nullable-argument', 'NONE'],
      ['nullable-argument', 'LIMITS.high'],
    ],
  },
  'a lookup that may find nothing, where null converts differently': {
    modules: {
      card: `const T = { a: 1 }; const P = { a: { x: 1 } }; const ROWS = [{ n: 1 }, {}];
        const twice = (v) => v * 2; const rank = (k) => { if (k === 'b') return 2; const found = T[k]; return found; };`,
    },
    source: `function () {
      const found = T[this.k];
      return [T[this.a] > T[this.b], found * 3, found + 1, -found, \`v:\${found}\`, String(found), Number(found),
        Math.max(found, 0), twice(T[this.k]), rank(this.k) + 1, T.gone + 1, P[this.k]?.x + 1, (this.n ? found : 0) + 1,
        [this.k].reduce((sum, k) => T[k], 0) + 1, [T[this.k]].map((v) => v + 1), [T[this.k]].map(twice),
        [T[this.k]].map(String), ROWS.map((row) => row.n * 2), [T[this.k]][0] + 1, this.s.slice(T[this.k]),
        Math.min(1, ...this.ks.map((k) => T[k]))];
    }`,
    reasons: [
      ['computed-member', 'T[this.a]'],
      ['computed-member', 'T[this.b]'],
      ['computed-member', 'found'],
      ['computed-member', 'found'],
      ['computed-member', 'found'],
      ['computed-member', 'found'],
      ['computed-member', 'found'],
      ['computed-member', 'found'],
      ['computed-member', 'found'],
      ['computed-member', 'T[this.k]'],
      ['computed-member', 'rank(this.k)'],
      ['computed-member', 'T.gone'],
      ['computed-member', 'P[this.k]?.x'],
      ['computed-member', 'this.n ? found : 0'],
      ['computed-member', '(sum, k) => T[k]'],
      ['computed-member', 'v'],
      ['computed-member', 'twice'],
      ['computed-member', 'String'],
      ['computed-member', 'row.n'],
      ['computed-member', '[T[this.k]][0]'],
      ['computed-member', 'T[this.k]'],
      ['computed-member', 'Math.min(1, ...this.ks.map((k) => T[k]))'],
    ],
  },
  'a name past the end of a list pattern, where null converts differently': {
    modules: {
      card: 'const RANGE = [2]; const twice = (v) => v * 2; const twiceAll = ([v]) => v * 2;',
    },
    source: `function () {
      const [low, high] = RANGE; const [a, b] = this.name.split(' '); const [x] = this.xs;
      return [low * 2, high * 2, a + b, a + 1, \`\${b}\`, String(b), 'Dr ' + b, x * 2, x < 1, twice(b), twiceAll(this.xs),
        [b].map(String), [...this.rows].sort(([p], [q]) => p - q)];
    }`,
    reasons: [
      ['computed-member', 'high'],
      ['computed-member', 'a'],
      ['computed-member', 'b'],
      ['computed-member', 'b'],
      ['computed-member', 'b'],
      ['computed-member', 'b'],
      ['computed-member', 'x'],
      ['computed-member', 'x'],
      ['computed-member', 'b'],
      ['computed-member', 'v', 'card twiceAll'],
      ['computed-member', 'String'],
      ['computed-member', 'p'],
      ['computed-member', 'q'],
    ],
  },
  'a name in a list pattern whose null may be a real one, or that joins text': {
    modules: { card: '' },
    source: `function () {
      const [a] = [this.ok ? 1 : null].slice(); const [, b] = this.s.split('-'); const [m] = this.xs.map(Number);
      const [p] = this.people; const [x, , z] = this.ok ? [this.n, 1] : [this.n, 1, 2];
      return [a * 2, m + (b + 1), m + this.n, \`\${p?.name}\`, p?.address.zip * 2, z * 2];
    }`,
    reasons: [
      ['computed-member', 'a'],
      ['computed-member', 'm'],
      ['computed-member', 'm'],
      ['computed-member', 'p?.name'],
      ['computed-member', 'p?.address.zip'],
      ['computed-member', 'z'],
    ],
  },
  'a list whose items a lookup may not have found, given to a helper': {
    modules: {
      card: `const T = { a: 1 };
        const twice = (list) => list.map((v) => v * 2); const all = (lists) => lists.flat().map((v) => v * 2);`,
    },
    source: `function () {
      const found = [T[this.k]];
      return [twice(found), twice([1, T[this.k]].reverse()), twice(found.slice()), twice(this.ks.map((k) => T[k])),
        twice(found.filter((v) => v !== 3)), all([[1], found]), [found].map(twice),
        twice([T[this.k] ?? 0]), twice([T[this.k]].filter(Boolean)), twice([T.a])];
    }`,
    reasons: [
      ['computed-member', 'found'],
      ['computed-member', '[1, T[this.k]].reverse()'],
      ['computed-member', 'found.slice()'],
      ['computed-member', 'this.ks.map((k) => T[k])'],
      ['computed-member', 'found.filter((v) => v !== 3)'],
      ['computed-member', '[[1], found]'],
      ['computed-member', 'twice'],
    ],
  },
  'a lookup that may find nothing given to a number or date function, and constants that toFixed or a locale refuses':
    {
      modules: {
        card: "const T = { a: 1 }; const DIGITS = 200; const LOCALE = 'de-DE';",
      },
      source: `function () {
      const all = [new Date(T[this.k]).getTime(), Date.UTC(T[this.k], 0), isFinite(T[this.k]), isNaN(T[this.k]),
        this.n.toFixed(T[this.k]), Number.isNaN(Number(T[this.k])), this.n.toLocaleString(LOCALE)];
      try { return this.n.toFixed(DIGITS); } catch { return 'none'; }
    }`,
      reasons: [
        ['computed-member', 'T[this.k]'],
        ['computed-member', 'T[this.k]'],
        ['computed-member', 'T[this.k]'],
        ['nullable-argument', 'T[this.k]'],
        ['computed-member', 'T[this.k]'],
        ['computed-member', 'T[this.k]'],
        ['reads-zone-or-locale', 'this.n.toLocaleString(LOCALE)'],
        [
          'try-catch',
          "try { return this.n.toFixed(DIGITS); } catch { return 'none'; }",
        ],
      ],
    },
  'a list whose items a lookup may not have found, sorted, searched or joined to another':
    {
      modules: {
        card: `const T = { a: 1 }; const ROWS = [{ n: 1, s: 'x' }, { s: 'y' }]; const GROUPS = [[{ n: 1 }], [{}]];
        const byLookup = (a, b) => T[a] - T[b];`,
      },
      source: `function () {
      return [this.ks.map((k) => T[k]).sort(), [...this.ks].sort((a, b) => T[a] - T[b]), [...this.ks].sort(byLookup),
        ROWS.find((row) => row.s === 'z')?.s + '!', this.ks.flatMap((k) => T[k]).map((v) => v + 1),
        [0, ...this.ks.map((k) => T[k])].map((v) => v * 2), [...ROWS][this.n ? 0 : 1], [...ROWS][5].s + '!',
        GROUPS.flat().map((g) => g.n + 1), GROUPS.flat(this.n ?? 1)];
    }`,
      reasons: [
        ['computed-member', 'this.ks.map((k) => T[k]).sort()'],
        ['computed-member', 'T[a]'],
        ['computed-member', 'T[b]'],
        ['comparator', 'byLookup'],
        ['computed-member', 'T[a]', 'card byLookup'],
        ['computed-member', 'T[b]', 'card byLookup'],
        ['computed-member', "ROWS.find((row) => row.s === 'z')?.s"],
        ['computed-member', 'v'],
        ['computed-member', 'v'],
        ['computed-member', 'this.n ? 0 : 1'],
        ['computed-member', '[...ROWS][5].s'],
        ['computed-member', 'g.n'],
        ['method-call', 'GROUPS.flat(this.n ?? 1)'],
      ],
    },
  'a lookup a loop carries to where null converts differently': {
    modules: {
      card: 'const T = { a: 1 }; const ROWS = [{ n: 1 }, {}];',
    },
    source: `function () {
      const own = { a: { n: 1 } };
      let last = 0, sum = 0, best = null;
      const out = [];
      for (const k of this.ks) {
        last = T[k];
        out.push(T[k]);
        if (k === 'a') best = own.a;
      }
      for (const row of ROWS) sum += row.n;
      ROWS.forEach((row) => { sum += row.n; });
      return [last + 1, out.map((v) => v * 2), out[0] + 1, best?.n + 1, sum];
    }`,
    reasons: [
      ['computed-member', 'row.n'],
      ['computed-member', 'row.n'],
      ['computed-member', 'last'],
      ['computed-member', 'v'],
      ['computed-member', 'out[0]'],
      ['computed-member', 'best?.n'],
    ],
  },
  'a NaN test on a variable or list a loop filled from what may be undefined': {
    modules: { card: '' },
    source: `function () {
      let total = 0, last = 0, unset;
      const out = [];
      for (const x of this.xs) {
        total += x.n;
        last = Number(x.n);
        out.push(Number(x.n));
      }
      if (this.a) unset = 1;
      let bad = 0;
      for (const v of out) if (Number.isNaN(v)) bad++;
      out.forEach((v) => { if (Number.isNaN(v)) bad++; });
      return [Number.isNaN(total), isNaN(last), Number.isNaN(out[0]), isFinite(unset), bad];
    }`,
    reasons: [
      ['nullable-argument', 'v'],
      ['nullable-argument', 'v'],
      ['nullable-argument', 'total'],
      ['nullable-argument', 'last'],
      ['nullable-argument', 'out[0]'],
      ['unassigned-variable', 'unset'],
    ],
  },
  'a push onto a constant list, and onto a list a table holds': {
    modules: { card: 'const LIST = [1];' },
    source:
      'function () { const own = { list: [1] }; own.list.push(2); const list = own.list; list.push(3); LIST.push(4); return list; }',
    reasons: [
      ['mutation', 'own.list.push(2)'],
      ['mutation', 'list.push(3)'],
      ['mutation', 'LIST.push(4)'],
    ],
  },
  "a computed key into a value that is a constant's or the card's": {
    modules: { card: 'const ROWS = [{ a: 1 }];' },
    source:
      'function () { return [(this.rows ?? []).map((r) => r[this.k]), (this.rows ?? ROWS).map((r) => r[this.k]), (this.n ? ROWS[0] : this.row)[this.k]]; }',
    reasons: [
      ['computed-member', 'this.k'],
      ['computed-member', 'this.k'],
      ['computed-member', 'this.k'],
    ],
  },
  'a constant list of objects searched with includes or indexOf': {
    modules: { card: 'const ROWS = [{ a: 1 }];' },
    source:
      'function () { return [ROWS.includes(this.row), ROWS.indexOf(this.row)]; }',
    reasons: [
      ['method-call', 'ROWS.includes(this.row)'],
      ['method-call', 'ROWS.indexOf(this.row)'],
    ],
  },
  'a constant list sorted in place': {
    modules: { card: "const ORDER = ['b', 'a'];" },
    source: 'function () { return ORDER.sort(); }',
    reasons: [['mutation', 'ORDER.sort()']],
  },
  'lookups that may be an object or null compared, or that throw in a try': {
    modules: {
      card: "const TYPES = { a: { label: 'A' } }; const NOTES = { a: null, b: 'b' };",
    },
    source: `function () {
      const both = [TYPES[this.k] === TYPES[this.j], NOTES[this.k] === NOTES[this.j]];
      try { return 'Type ' + (TYPES[this.k].label ?? '-'); } catch (e) { return 'None'; }
    }`,
    reasons: [
      ['equality-without-literal', 'TYPES[this.k] === TYPES[this.j]'],
      ['equality-without-literal', 'NOTES[this.k] === NOTES[this.j]'],
      [
        'try-catch',
        "try { return 'Type ' + (TYPES[this.k].label ?? '-'); } catch (e) { return 'None'; }",
      ],
    ],
  },
  'a constant that may be null or missing compared with a value that may be': {
    modules: {
      card: "const RANK = { a: 1 }; const ROWS = [{ k: 'a' }, { k: null }]; const PART = [{ k: 'a' }, {}]; const MIX = [{ k: 'a' }, { k: ['a'] }];",
    },
    source: `function () {
      return [RANK[this.k] === this.n, ROWS.some((row) => row.k === this.k), PART.some((row) => row.k === this.k),
        MIX.some((row) => row.k === this.k), ROWS.find((row) => row.k === 'a')?.k === this.k];
    }`,
    reasons: [
      ['equality-without-literal', 'RANK[this.k] === this.n'],
      ['equality-without-literal', 'row.k === this.k'],
      ['equality-without-literal', 'row.k === this.k'],
      ['equality-without-literal', 'row.k === this.k'],
      [
        'equality-without-literal',
        "ROWS.find((row) => row.k === 'a')?.k === this.k",
      ],
    ],
  },
  'a constant beside a null or an undefined, compared with a value that may be null':
    {
      modules: {
        card: "const T = { none: null, big: 1e999 }; const KEYS = ['a', 'b'];",
      },
      source: `function () {
        return [(this.t ? T.none : T.big) === this.b, (this.t ? T.big : T.none) === this.b,
          KEYS.map((k) => { if (this.t) return k; }).some((key) => key === this.b)];
      }`,
      reasons: [
        ['equality-without-literal', '(this.t ? T.none : T.big) === this.b'],
        ['equality-without-literal', '(this.t ? T.big : T.none) === this.b'],
        ['equality-without-literal', 'key === this.b'],
      ],
    },
  'inherited names of a value a lookup gives': {
    modules: {
      card: "const T = { a: { n: 1 }, b: 'x' };",
    },
    source:
      'function () { const { at, n } = T[this.k]; return [T[this.k]?.toString, T[this.k].at, T[this.k]?.n, at, n]; }',
    reasons: [
      ['builtin-property', 'at'],
      ['builtin-property', 'toString'],
      ['builtin-property', 'at'],
    ],
  },
  'names that hide a constant': {
    modules: {
      card: "import { get } from './table'; const T = { a: 1 }; const read = (T) => T[0] + get(1);",
      table: 'const T = { a: 1 }; export const get = (k, T = T) => k;',
    },
    source:
      'function () { const own = (T) => 1; { const x = T; const T = this.t; } return this.ts.map((T) => T[this.k]) + read(this.t); }',
    reasons: [
      ['callback', '(T) => 1'],
      ['free-variable', 'T'],
      ['computed-member', 'this.k'],
      ['parameter-default', 'T = T', 'table get'],
    ],
  },
  'a table that a module it is imported through changes': {
    modules: {
      card: "import { A } from './a'; import * as b from './b'; import { C } from './c'; b.B.x = 1;",
      a: 'export const A = { a: 1 }; A.b = 2;',
      b: 'export const B = { a: 1 };',
      c: "import { C } from './d'; C.push(1); export { C };",
      d: 'export const C = [1];',
    },
    source: 'function () { return [A[this.k], b.B[this.k], C[this.k]]; }',
    reasons: [
      ['free-variable', 'A'],
      ['computed-member', 'this.k'],
      ['free-variable', 'b'],
      ['computed-member', 'this.k'],
      ['free-variable', 'C'],
      ['computed-member', 'this.k'],
    ],
  },
  'a table that a module changes by another import of it': {
    modules: {
      card: `import { A, B, C, D } from './tables'; import { A as other } from './a'; import * as ns from './tables';
        import * as whole from './d'; import { c } from './tables';
        other.x = 1; ns.B.x = 1; c.C.x = 1; use(whole);`,
      tables:
        "export * from './a'; export const B = { a: 1 }; export { C } from './c'; export * as c from './c'; export * from './d';",
      a: 'export const A = { a: 1 };',
      c: 'export const C = { a: 1 };',
      d: 'export const D = { a: 1 };',
    },
    source:
      'function () { return [A[this.k], B[this.k], C[this.k], D[this.k]]; }',
    reasons: ['A', 'B', 'C', 'D'].flatMap((name) => [
      ['free-variable', name],
      ['computed-member', 'this.k'],
    ]),
  },
  'names that hide a namespace import': {
    modules: {
      card: "import * as text from './text'; const show = (text) => text.fmt(1);",
      text: 'export const fmt = (n) => n;',
    },
    source:
      'function () { const text = this.text; return text.fmt(this.n) + show(this.text); }',
    reasons: [
      ['method-call', 'text.fmt(this.n)'],
      ['method-call', 'text.fmt(1)', 'card show'],
    ],
  },
};

const tests: SharedTests<{}> = {};

for (let [name, fixture] of Object.entries({
  ...translatesHelpers,
  ...translatesConstants,
})) {
  tests[`translates ${name}`] = async (assert) => {
    let { modules, source, helpers = {} } = fixture;
    let result = await translateIn(modules, source);
    if (result.status !== 'translated') {
      assert.deepEqual(
        describeReasons(result, source, modules),
        [],
        'the body translates',
      );
      return;
    }
    assert.strictEqual(result.formula.source, fixture.bxl, 'the call site');
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(result.helpers).map(
          ([name, { constants: _constants, ...helper }]) => [name, helper],
        ),
      ),
      Object.fromEntries(
        Object.entries(helpers).map(([name, { from, bxl, calls = [] }]) => [
          name,
          {
            defined: { module: REALM + from.split(' ')[0], name },
            function: from.split(' ')[1],
            mode: 'jq',
            source: bxl,
            calls,
          },
        ]),
      ),
      'the helpers',
    );
    for (let input of fixture.inputs) {
      for (let type of fixture.types ?? [undefined]) {
        assert.deepEqual(
          normalize(runWithHelpers(result, input, type)),
          normalize(await runInModule(modules, source, input, type)),
          `the JavaScript's value for ${describeInput(input)}${type ? ` as ${type.name}` : ''}`,
        );
      }
    }
  };
}

for (let [name, { modules, source, reasons }] of Object.entries(
  rejectsHelpers,
)) {
  tests[`rejects ${name}`] = async (assert) => {
    assert.deepEqual(
      describeReasons(await translateIn(modules, source), source, modules),
      reasons,
    );
  };
}

// A body, the kinds of difference reported for it and a card that omits
// something it reads. The JavaScript and the formula give that card different
// values exactly when a kind is reported.
const differsWhenEmpty: Record<
  string,
  {
    modules?: Modules;
    source: string;
    input: Record<string, unknown>;
    kinds: string[];
  }
> = {
  'a date': {
    source: 'function () { return new Date(this.due).getUTCFullYear(); }',
    input: {},
    kinds: ['date'],
  },
  'a date after a return without one': {
    source:
      'function () { if (!this.due) { return null; } return new Date(this.due).getUTCFullYear(); }',
    input: {},
    kinds: [],
  },
  'a date in a branch that has one': {
    source:
      'function () { return this.due ? new Date(this.due).getTime() : 0; }',
    input: {},
    kinds: [],
  },
  'a date in the other branch': {
    source:
      'function () { return this.paid ? 0 : new Date(this.due).getTime(); }',
    input: { paid: false },
    kinds: ['date'],
  },
  'a date in a branch that tests for text': {
    source:
      "function () { return typeof this.due === 'string' ? new Date(this.due).getTime() : 0; }",
    input: {},
    kinds: [],
  },
  'a sum after a return that tests for a number': {
    source:
      "function () { if ('number' !== typeof this.price) { return 0; } return this.price + 1; }",
    input: {},
    kinds: [],
  },
  'a sum where a type test failed': {
    source:
      "function () { return typeof this.price === 'string' ? 0 : this.price + 1; }",
    input: {},
    kinds: ['number'],
  },
  'a sum where a test for a date passed': {
    source:
      'function () { return this.due instanceof Date ? this.due - 1 : 0; }',
    input: {},
    kinds: [],
  },
  'a sum where a test for a date failed': {
    source:
      'function () { return this.due instanceof Date ? 0 : this.due - 1; }',
    input: {},
    kinds: ['number'],
  },
  'a product whose type is tested': {
    source:
      "function () { return typeof (this.price * this.count) === 'number'; }",
    input: { price: 2 },
    kinds: [],
  },
  'a sum': {
    source: 'function () { return this.price + this.tax; }',
    input: { price: 2 },
    kinds: ['number'],
  },
  'a sum with fallbacks': {
    source: 'function () { return (this.price ?? 0) + (this.tax || 0); }',
    input: { price: 2 },
    kinds: [],
  },
  'a sum after a return that tests one part': {
    source:
      'function () { if (this.price == null) { return 0; } return this.price + this.tax; }',
    input: { price: 2 },
    kinds: ['number'],
  },
  'a sum after a return that tests both parts': {
    source:
      'function () { if (!this.price || !this.tax) { return 0; } return this.price + this.tax; }',
    input: { price: 2 },
    kinds: [],
  },
  'a sum after a return that needs both parts empty': {
    source:
      'function () { if (!this.price && !this.tax) { return 0; } return this.price + this.tax; }',
    input: { price: 2 },
    kinds: ['number'],
  },
  'a product that is only tested': {
    source: "function () { return this.price * this.count ? 'some' : 'none'; }",
    input: { price: 2 },
    kinds: [],
  },
  'a sum that is only tested': {
    source: "function () { return this.price + this.tax ? 'some' : 'none'; }",
    input: { price: 2 },
    kinds: ['number'],
  },
  'a comparison that 0 passes': {
    source: 'function () { return this.price < 5; }',
    input: {},
    kinds: ['comparison'],
  },
  'a comparison that 0 fails': {
    source: 'function () { return this.price > 0; }',
    input: {},
    kinds: [],
  },
  'a comparison with a fallback': {
    source: 'function () { return (this.price ?? 0) < 5; }',
    input: {},
    kinds: [],
  },
  'an optional length': {
    source: 'function () { return this.tags?.length < 1; }',
    input: {},
    kinds: ['comparison'],
  },
  'a sort key': {
    source:
      'function () { return [...this.items].sort((a, b) => a.rank - b.rank).map((i) => i.name); }',
    input: {
      items: [{ name: 'a', rank: 1 }, { name: 'b' }, { name: 'c', rank: -1 }],
    },
    kinds: ['sort'],
  },
  'a sort key with a fallback': {
    source:
      'function () { return [...this.items].sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0)).map((i) => i.name); }',
    input: {
      items: [{ name: 'a', rank: 1 }, { name: 'b' }, { name: 'c', rank: -1 }],
    },
    kinds: [],
  },
  text: {
    source: "function () { return 'Note: ' + this.note; }",
    input: {},
    kinds: ['text'],
  },
  'a template literal': {
    source: 'function () { return `${this.first} ${this.last}`; }',
    input: { first: 'Ada' },
    kinds: ['text'],
  },
  'text with a fallback': {
    source: "function () { return `Note: ${this.note ?? ''}`; }",
    input: {},
    kinds: [],
  },
  'text that String converts': {
    source: 'function () { return String(this.note); }',
    input: {},
    kinds: ['text'],
  },
  'a name given the value': {
    source:
      'function () { let due = this.due; if (!due) { return null; } return new Date(due).getTime(); }',
    input: {},
    kinds: [],
  },
  'items a loop skips': {
    source:
      'function () { let total = 0; for (let i of this.items) { if (!i.price) { continue; } total += i.price; } return total; }',
    input: { items: [{ price: 2 }, {}] },
    kinds: [],
  },
  'items a loop adds': {
    source:
      'function () { let total = 0; for (let i of this.items) { total += i.price; } return total; }',
    input: { items: [{ price: 2 }, {}] },
    kinds: ['number'],
  },
  'a sum after a condition that goes on to it': {
    source:
      "function () { if (this.price) { console.log('priced'); } return this.price + 1; }",
    input: {},
    kinds: ['number'],
  },
  'a sum after a condition that changes something else': {
    source:
      'function () { let rate = 1; if (this.price) { rate = 2; } return this.price * rate; }',
    input: {},
    kinds: ['number'],
  },
  'a variable given a value where it is empty': {
    source:
      'function () { let price = this.price; if (!price) { price = 0; } return price + 1; }',
    input: {},
    kinds: [],
  },
  'a variable given a value where another is empty': {
    source:
      'function () { let price = this.price; if (!this.tax) { price = 0; } return price + 1; }',
    input: { tax: 1 },
    kinds: ['number'],
  },
  "a constant's property": {
    modules: { card: 'const RATES = [{ rate: 1 }, { rate: 2 }];' },
    source: 'function () { return RATES.map((r) => r.rate * 2); }',
    input: {},
    kinds: [],
  },
  'a value a function converts': {
    modules: {
      card: "import { yearOf } from './dates';",
      dates: 'export const yearOf = (day) => new Date(day).getUTCFullYear();',
    },
    source: 'function () { return yearOf(this.due); }',
    input: {},
    kinds: ['date in dates'],
  },
  'a value a function converts, with a fallback in the call': {
    modules: { card: 'const double = (n) => n * 2;' },
    source: 'function () { return double(this.price ?? 0); }',
    input: {},
    kinds: [],
  },
  'a value a function converts, after a return in the function': {
    modules: {
      card: 'const double = (n) => { if (!n) { return 0; } return n * 2; };',
    },
    source: 'function () { return double(this.price); }',
    input: {},
    kinds: [],
  },
  'a value two functions pass on': {
    modules: {
      card: "import { outer } from './outer';",
      outer:
        "import { inner } from './inner'; export const outer = (a, b) => inner(b, a);",
      inner: 'export const inner = (a, b) => a * 2 + (b ?? 0);',
    },
    source: 'function () { return outer(this.price ?? 0, this.tax); }',
    input: {},
    kinds: ['number in inner'],
  },
  'a value two functions pass on where it has a fallback': {
    modules: {
      card: "import { outer } from './outer';",
      outer:
        "import { inner } from './inner'; export const outer = (a, b) => inner(b, a);",
      inner: 'export const inner = (a, b) => a * 2 + (b ?? 0);',
    },
    source: 'function () { return outer(this.price, this.tax ?? 0); }',
    input: {},
    kinds: [],
  },
  'a value a function gives back': {
    modules: { card: 'const same = (n) => n;' },
    source: 'function () { return same(this.price) + 1; }',
    input: {},
    kinds: ['number'],
  },
  'a value a function gives back with a fallback': {
    modules: { card: 'const orZero = (n) => n ?? 0;' },
    source: 'function () { return orZero(this.price) + 1; }',
    input: {},
    kinds: [],
  },
  'the items of a list a function adds': {
    modules: {
      card: 'const sum = (list) => list.reduce((total, n) => total + n, 0);',
    },
    source: 'function () { return sum(this.items.map((i) => i.price)); }',
    input: { items: [{ price: 2 }, {}] },
    kinds: ['number'],
  },
  'the items of a list a function adds, with fallbacks': {
    modules: {
      card: 'const sum = (list) => list.reduce((total, n) => total + n, 0);',
    },
    source: 'function () { return sum(this.items.map((i) => i.price ?? 0)); }',
    input: { items: [{ price: 2 }, {}] },
    kinds: [],
  },
  'an index past the end of a list a function takes': {
    modules: { card: 'const first = (list) => list?.[0];' },
    source: 'function () { return first(this.nums) + 1; }',
    input: { nums: [] },
    kinds: ['number'],
  },
  'an index past the end of a list with fallbacks': {
    source:
      'function () { return this.items.map((i) => i.price ?? 0).sort((a, b) => b - a)[0] * 2; }',
    input: { items: [] },
    kinds: ['number'],
  },
  'an index past the end of a list, with a fallback': {
    source:
      'function () { return (this.items.map((i) => i.price ?? 0)[0] ?? 0) * 2; }',
    input: { items: [] },
    kinds: [],
  },
  'items that Number converts': {
    source:
      'function () { return [this.price, this.tax].map(Number).reduce((total, n) => total + n, 0); }',
    input: { price: 2 },
    kinds: ['number'],
  },
  'items that Number converts, with fallbacks': {
    source:
      'function () { return [this.price ?? 0, this.tax ?? 0].map(Number).reduce((total, n) => total + n, 0); }',
    input: { price: 2 },
    kinds: [],
  },
  'items that parseFloat converts': {
    source: 'function () { return [this.price, this.tax].map(parseFloat); }',
    input: { price: 2 },
    kinds: [],
  },
  'items that String converts': {
    source:
      "function () { return this.items.map((i) => i.name).map(String).join(' '); }",
    input: { items: [{ name: 'a' }, {}] },
    kinds: ['text'],
  },
  'items that Number only tests': {
    source: 'function () { return [this.price, this.tax].filter(Number); }',
    input: { price: 2 },
    kinds: [],
  },
  'the last value a reduce gives': {
    source:
      'function () { return this.items.reduce((last, i) => i.price, 0) + 1; }',
    input: { items: [{ price: 2 }, {}] },
    kinds: ['number'],
  },
  'the last value a reduce gives, with a fallback': {
    source:
      'function () { return this.items.reduce((last, i) => i.price ?? last, 0) + 1; }',
    input: { items: [{ price: 2 }, {}] },
    kinds: [],
  },
  'the greatest value a reduce finds': {
    source:
      'function () { return this.items.reduce((most, i) => (i.price && i.price > most ? i.price : most), 0) + 1; }',
    input: { items: [{ price: 2 }, {}] },
    kinds: [],
  },
  'the items of a list a reduce builds': {
    source:
      'function () { return this.items.reduce((list, i) => [...list, i.price], []).reduce((total, n) => total + n, 0); }',
    input: { items: [{ price: 2 }, {}] },
    kinds: ['number'],
  },
  'a value a reduce passes to its next item': {
    source:
      "function () { return this.items.reduce((name, i) => (i.last ? `${name}!` : i.name), ''); }",
    input: { items: [{}, { last: true }] },
    kinds: ['text'],
  },
  'a value a reduce passes to its next item, with a fallback': {
    source:
      "function () { return this.items.reduce((name, i) => (i.last ? `${name}!` : i.name ?? ''), ''); }",
    input: { items: [{}, { last: true }] },
    kinds: [],
  },
  'the items of the lists in a list a function adds': {
    modules: {
      card: 'const sum = (rows) => rows.flat().reduce((total, n) => total + n, 0);',
    },
    source: 'function () { return sum([[this.price, this.tax]]); }',
    input: { price: 2 },
    kinds: ['number'],
  },
  'the items of the lists in a list a function loops over': {
    modules: {
      card: 'const sum = (rows) => { let total = 0; for (const row of rows) { for (const n of row) { total += n; } } return total; };',
    },
    source: 'function () { return sum([[this.price, this.tax]]); }',
    input: { price: 2 },
    kinds: ['number'],
  },
  'the items of the lists in a list a function adds, with fallbacks': {
    modules: {
      card: 'const sum = (rows) => rows.flat().reduce((total, n) => total + n, 0);',
    },
    source: 'function () { return sum([[this.price ?? 0, this.tax ?? 0]]); }',
    input: { price: 2 },
    kinds: [],
  },
  'a date after an else if that returns without one': {
    source:
      "function () { if (this.done) { return 'x'; } else if (!this.due) { return ''; } return new Date(this.due).getTime(); }",
    input: {},
    kinds: [],
  },
  'a sum after an else if for each part': {
    source:
      'function () { if (!this.price) { return 0; } else if (!this.tax) { return 1; } return this.price + this.tax; }',
    input: { price: 2 },
    kinds: [],
  },
  'a date after an else if that goes on to it': {
    source:
      "function () { if (this.done) { return 'x'; } else if (!this.due) { console.log('none'); } return new Date(this.due).getTime(); }",
    input: {},
    kinds: ['date'],
  },
  'a date after an if that goes on past its else if': {
    source:
      "function () { if (this.open) { console.log('open'); } else if (!this.due) { return ''; } return new Date(this.due).getTime(); }",
    input: { open: true },
    kinds: ['date'],
  },
  'a comparison with text that is not a number': {
    source: "function () { return this.due > '2024-01-01'; }",
    input: {},
    kinds: [],
  },
  'the largest of a spread list with an empty item': {
    source:
      'function () { return Math.max(...this.items.map((i) => i.rank)); }',
    input: { items: [{ rank: -3 }, {}] },
    kinds: ['number'],
  },
  'the largest of a spread list whose items have a fallback': {
    source:
      'function () { return Math.max(...this.items.map((i) => i.rank ?? 0)); }',
    input: { items: [{ rank: -3 }, {}] },
    kinds: [],
  },
  'the largest of a spread list whose callback may give nothing': {
    source:
      'function () { return Math.max(...this.items.map((i) => { if (i.open) { return i.rank ?? 0; } })); }',
    input: { items: [{ open: true, rank: -3 }, {}] },
    kinds: ['number'],
  },
  'a sum of what a callback may not give': {
    source:
      'function () { return this.items.map((i) => { if (i.open) { return 1; } }).reduce((sum, n) => sum + n, 0); }',
    input: { items: [{ open: true }, {}] },
    kinds: ['number'],
  },
  'a sum of what a callback may not give, with a fallback': {
    source:
      'function () { return this.items.map((i) => { if (i.open) { return 1; } }).reduce((sum, n) => sum + (n ?? 0), 0); }',
    input: { items: [{ open: true }, {}] },
    kinds: [],
  },
  'a sum of what a callback gives on every path': {
    source:
      'function () { return this.items.map((i) => { if (i.open) { return 1; } else { return 2; } }).reduce((sum, n) => sum + n, 0); }',
    input: { items: [{ open: true }, {}] },
    kinds: [],
  },
  'a sum of a name past the end of a list pattern': {
    source:
      "function () { const [a, b] = this.range.split('-').map(Number); return a + b; }",
    input: { range: '1' },
    kinds: [],
  },
  'a comparison with the text of a number': {
    source: "function () { return this.price < '5'; }",
    input: {},
    kinds: ['comparison'],
  },
  'a comparator from another module': {
    modules: {
      card: "import { byRank } from './order';",
      order: 'export const byRank = (a, b) => a.rank - b.rank;',
    },
    source:
      'function () { return [...this.items].sort(byRank).map((i) => i.name); }',
    input: {
      items: [{ name: 'a', rank: 1 }, { name: 'b' }, { name: 'c', rank: -1 }],
    },
    kinds: ['sort in order'],
  },
};

for (let [
  name,
  { modules = { card: '' }, source, input, kinds },
] of Object.entries(differsWhenEmpty)) {
  tests[`says how ${name} differs when an input is empty`] = async (assert) => {
    let result = await translateIn(modules, source);
    if (result.status !== 'translated') {
      assert.deepEqual(result.reasons, [], 'the body translates');
      return;
    }
    assert.deepEqual(
      result.differences.map(({ kind, module }) =>
        module ? `${kind} in ${module.slice(REALM.length)}` : kind,
      ),
      kinds,
    );
    let stored = (value: unknown) => JSON.stringify(normalize(value));
    let expected = stored(await runInModule(modules, source, input));
    let actual = stored(runWithHelpers(result, input));
    assert.strictEqual(
      actual !== expected,
      kinds.length > 0,
      `the JavaScript gives ${expected}, and the formula ${actual}`,
    );
  };
}

// `input` gives the JavaScript an `undefined` result wherever `when` says that
// one is possible, and the emptiest card it runs on otherwise.
const undefinedWhen: Record<
  string,
  {
    modules?: Modules;
    source: string;
    input: Record<string, unknown>;
    when: true | string[] | undefined;
  }
> = {
  'a field': {
    source: 'function () { return this.pets; }',
    input: {},
    when: ['pets'],
  },
  'a field of an optional link': {
    source: 'function () { return this.friend?.pets; }',
    input: {},
    when: ['friend', 'friend.pets'],
  },
  'an optional link with a fallback': {
    source: 'function () { return this.friend?.pets ?? []; }',
    input: {},
    when: undefined,
  },
  'a bare return for an empty link': {
    source:
      'function () { if (!this.friend) return; return this.friend.pets; }',
    input: {},
    when: true,
  },
  'a returned list for an empty link': {
    source:
      'function () { if (!this.friend) { return []; } return this.friend?.pets; }',
    input: { friend: {} },
    when: ['friend.pets'],
  },
  'a name in a list pattern': {
    source: 'function () { const [first] = this.pets; return first; }',
    input: { pets: [] },
    when: true,
  },
  'an if that nothing follows': {
    source: 'function () { if (this.friend) { return this.friend.pets; } }',
    input: {},
    when: true,
  },
  'a link tested by &&': {
    source: 'function () { return this.friend && this.friend.pets; }',
    input: {},
    when: ['friend', 'friend.pets'],
  },
  'null for an empty link': {
    source:
      'function () { return this.friend ? this.friend.pets ?? null : null; }',
    input: {},
    when: undefined,
  },
  'a list method on an optional list': {
    source: 'function () { return this.pets?.map((pet) => pet.name); }',
    input: {},
    when: ['pets'],
  },
  'a reversed copy of an optional list': {
    source: 'function () { return this.pets?.slice().reverse(); }',
    input: {},
    when: ['pets'],
  },
  'the first variable of a list that has a value': {
    source:
      'function () { let main; if (this.friend) { main = this.friend; } return [main].filter(Boolean)[0]; }',
    input: {},
    when: true,
  },
  'a test of whether an empty field is a list': {
    source: 'function () { return Array.isArray(this.pets); }',
    input: {},
    when: undefined,
  },
  'an item found in a list': {
    source: 'function () { return this.prices.find((price) => price.main); }',
    input: { prices: [] },
    when: true,
  },
  'an item at an index': {
    source: 'function () { return this.prices[0]; }',
    input: { prices: [] },
    when: true,
  },
  'a callback that can end without a value': {
    source:
      'function () { return this.pets.map((pet) => { if (pet.x) return pet.y; }); }',
    input: { pets: [{}] },
    when: undefined,
  },
  'a variable set only for a link': {
    source:
      'function () { let pets; if (this.friend) { pets = this.friend.pets; } return pets; }',
    input: {},
    when: true,
  },
  'a function given an optional link': {
    modules: { card: 'const petsOf = (friend) => friend?.pets ?? [];' },
    source: 'function () { return petsOf(this.friend); }',
    input: {},
    when: undefined,
  },
  'a function that returns nothing for an empty link': {
    modules: {
      card: "import { petsOf } from './pets';",
      pets: 'export function petsOf(friend) { if (!friend) return; return friend.pets; }',
    },
    source: 'function () { return petsOf(this.friend); }',
    input: {},
    when: true,
  },
  'a function that returns what it is given': {
    modules: { card: 'const same = (value) => value;' },
    source: 'function () { return same(this.friend?.pets); }',
    input: {},
    when: ['friend', 'friend.pets'],
  },
};

for (let [
  name,
  { modules = { card: '' }, source, input, when },
] of Object.entries(undefinedWhen)) {
  tests[`says when ${name} gives undefined`] = async (assert) => {
    let result = await translateIn(modules, source);
    if (result.status !== 'translated') {
      assert.deepEqual(result.reasons, [], 'the body translates');
      return;
    }
    assert.deepEqual(result.undefinedWhen, when);
    assert.strictEqual(
      (await runInModule(modules, source, input)) === undefined,
      when !== undefined,
    );
  };
}

// Each of these changes `T`, through whatever names lead to it, so a formula
// that holds its first value would be wrong.
tests['rejects a table that code in its module changes'] = async (assert) => {
  for (let change of [
    'T.a = 1;',
    'T.list[0].n++;',
    'delete T.a;',
    '(T as any).a ||= 1;',
    '[T.a] = [1];',
    '({ x: T.a, ...T.b } = {});',
    'for (T.a of [1]) {}',
    'T.list.push(1);',
    "T?.list['sort']();",
    'Object.assign(T, { b: 1 });',
    "Reflect.set(T.list, 0, 'x');",
    'const alias = T; alias.a = 1;',
    'let later; later = T.list; later.pop();',
    'const { list } = T; list.reverse();',
    'const [first] = T.list; first.n = 1;',
    'const held = { t: [T] }; held.t[0].a = 1;',
    'const copy = { ...T }; copy.list.pop();',
    'const either = maybe ? {} : T; either.a = 1;',
    '(maybe || T).a = 1;',
    'for (const item of T.list) { item.n = 1; }',
    'T.list.forEach((item) => { item.n = 1; });',
    'T.list.filter(Boolean)[0].n = 1;',
    'T.list.find((item) => item.n).n = 1;',
    'T.list.sort();',
    '[T.list].flat()[0].n = 1;',
    'T.list.flat()[0].n = 1;',
    'T.list.flatMap((item) => item)[0].n = 1;',
    'T.list.flatMap((item) => { item.n = 1; return []; });',
    'Object.values(T).forEach((v) => v.push(1));',
    'Object.entries(T).forEach(([key, v]) => { v.n = 1; });',
    'const set = (to, key) => { to[key] = 1; }; set(T, "a");',
    'function mark(item) { item.n = 1; } T.list.map(mark);',
    'const get = () => { return T; }; get().a = 1;',
    '[1].map(() => T)[0].a = 1;',
    'class Other { static reset() { T.a = 1; } }',
    'let node = T; while (node) { node = node.next; } node.a = 1;',
    'const a = maybe || b; const b = maybe || a; const c = maybe ? T : a; c.a = 1;',
    'const a = maybe || b || T; const b = maybe || a;',
    'function set(t = T) { t.a = 1; } set();',
    'function set(t) { t.a = 1; } const alias = set; alias(T);',
    'function set() { this.a = 1; } set.call(T);',
    'function set() { arguments[0].a = 1; } set(T);',
    'class Edit { options = T; add() { this.options.a = 1; } }',
    'class Edit { constructor(t) { t.a = 1; } } new Edit(T);',
    'const o = { t: T, reset() { this.t.a = 1; } }; o.reset();',
    'const o = { get t() { return T; } }; o.t.a = 1;',
    'const o = {}; o.t = T; o.t.a = 1;',
    'const all = [T]; all.at(0).a = 1;',
    'T.list.at(0).n = 1;',
    'T.list.map((item, i, list) => list.pop());',
    'T.list.reduce((first, item) => { first.n = 1; return first; });',
    "new Map([['k', T]]).get('k').a = 1;",
    'Array.prototype.push.call(T.list, 1);',
    'Reflect.apply(Array.prototype.push, T.list, [1]);',
    'const { assign } = Object; assign(T, { a: 1 });',
    'T.list.__proto__.x = 1;',
    'const tag = (text, t) => { t.a = 1; }; tag`${T}`;',
    'export const alias = T.list;',
    'Object.entries(T).forEach(([key, value]) => { value.n = 1; });',
    'const [[first]] = Object.values(T).filter(Array.isArray); first.n = 1;',
    'const [...rest] = T.list; rest[0].n = 1;',
    'JSON.stringify(T, (key, value) => { value.n = 1; return value; });',
    'const Edit = <template><button {{on "click" (fn change T)}}></button></template>;',
    'class Edit extends Component { <template><Rows @rows={{rows}} /></template> } const rows = T.list;',
  ]) {
    let modules = {
      card: `const T = { a: 0, list: [{ n: 0 }] }; const U = { a: 0 }; ${change}`,
    };
    let source = 'function () { return [T[this.k], U[this.k]]; }';
    assert.deepEqual(
      describeReasons(await translateIn(modules, source), source, modules),
      [
        ['free-variable', 'T'],
        ['computed-member', 'this.k'],
      ],
      change,
    );
  }
};

// JavaScript finds `Object.prototype.toString`, a function, which no field
// can hold.
tests['an inherited name is a key a table lacks'] = async (assert) => {
  let result = await translateIn(
    { card: "const T = { a: 'A' };" },
    "function () { return T[this.k] ?? 'none'; }",
  );
  for (let k of ['toString', 'hasOwnProperty', '__proto__', 'constructor']) {
    assert.strictEqual(
      result.status === 'translated' && runWithHelpers(result, { k }),
      'none',
      k,
    );
  }
};

tests[
  'one translator gives each body of a realm the same answer in any order'
] = async (assert) => {
  let modules = {
    card: "import { isEven } from './parity'; import { twice } from './math';",
    other: "import { isOdd } from './parity'; import { twice } from './math';",
    parity:
      'export const isEven = (n) => n ? isOdd(n - 1) : true; export const isOdd = (n) => n ? isEven(n - 1) : false;',
    math: 'export const twice = (n) => n * 2;',
  };
  let bodies: [string, string][] = [
    ['function () { return isEven(this.n); }', 'card'],
    ['function () { return isOdd(this.n); }', 'other'],
    ['function () { return twice(this.n); }', 'card'],
    ['function () { return twice(this.m); }', 'other'],
  ];
  let alone = await Promise.all(
    bodies.map(async ([source, module]) =>
      (await helperTranslator(modules))(source, module),
    ),
  );
  let shared = await helperTranslator(modules);
  let together = await Promise.all(
    [...bodies].reverse().map(([source, module]) => shared(source, module)),
  );
  assert.deepEqual(together.reverse(), alone);
  assert.deepEqual(
    alone.map(({ status }) => status),
    ['rejected', 'rejected', 'translated', 'translated'],
  );
};

tests['names a helper so that a formula can call it'] = async (assert) => {
  // `bxl.with` refuses these or a formula would run a builtin in their place.
  for (let [name, params] of [
    ['startsWith', 'n'],
    ['LET', 'n'],
    ['params', 'n'],
    ['now', 'n'],
    ['module', 'n'],
    ['__proto__', 'n'],
    ['nan', ''],
    ['infinite', ''],
    ['to_entries', ''],
    ['cardDisplayName', ''],
  ]) {
    let modules = { card: `const ${name} = (${params}) => 'own';` };
    let source = `function () { return ${name}(${params && '1'}); }`;
    let result = await translateIn(modules, source);
    if (result.status !== 'translated') {
      assert.ok(false, `${name} was rejected`);
      continue;
    }
    assert.deepEqual(
      Object.values(result.helpers).map(({ defined }) => defined.name),
      [`helper_${name}`],
      name,
    );
    assert.strictEqual(runWithHelpers(result, {}), 'own', name);
  }
};

// The realm's loader installs the last one's, where a JavaScript module
// refuses to link, so `runInModule` can't give the expected value.
tests['two export * of one name give the last'] = async (assert) => {
  let modules = {
    card: "import { fmt } from './index';",
    index: "export * from './a'; export * from './b';",
    a: 'export const fmt = (s) => s + 1;',
    b: 'export const fmt = (s) => s + 2;',
  };
  let result = await translateIn(
    modules,
    'function () { return fmt(this.s); }',
  );
  assert.deepEqual(
    result.status === 'translated' &&
      Object.values(result.helpers).map(({ defined }) => defined),
    [{ module: `${REALM}b`, name: 'helper_fmt' }],
  );
};

// `cardOf` copies its input, and a copy of a card isn't one.
tests['a type test of a card the field links to'] = async (assert) => {
  let linked = Object.assign(new Booking(), { name: 'Example Co' });
  for (let test of [
    'this.v instanceof Date',
    "typeof this.v === 'string'",
    "typeof this.v !== 'number'",
  ]) {
    let source = `function () { return ${test}; }`;
    let result = translateComputeVia(source);
    if (result.status !== 'translated') {
      assert.ok(false, `${test} was rejected`);
      continue;
    }
    let formula = result.formula.source;
    let card = Object.assign(new Booking(), { v: linked });
    assert.strictEqual(
      bxl(jq(Object.assign([formula], { raw: [formula] }))).call(card),
      new Function(`return (${source});`)().call(card),
      test,
    );
  }
};

tests['reads a helper below a template at its place in the authored source'] =
  async (assert) => {
    let modules = {
      card: `const Icon = <template><svg>{{@é}}</svg></template>;
        const tidy = (s) => s.normalize();`,
    };
    let source = 'function () { return tidy(this.a); }';
    assert.deepEqual(
      describeReasons(await translateIn(modules, source), source, modules),
      [['method-call', 's.normalize()', 'card tidy']],
    );
  };

for (let [name, fixture] of Object.entries({
  ...translates,
  ...nullsFallback,
})) {
  tests[`translates ${name}`] = async (assert) => {
    let result = translateComputeVia(fixture.source);
    if (result.status !== 'translated') {
      assert.deepEqual(result.reasons, [], 'the body translates');
      return;
    }
    assert.strictEqual(result.formula.source, fixture.bxl, 'the translation');
    for (let type of fixture.types ?? [undefined]) {
      for (let input of fixture.inputs) {
        let expected = normalize(runJavaScript(fixture.source, input, type));
        let actual = normalize(
          runTranslation(result.formula.source, input, type),
        );
        let given = `${type?.name ?? ''}${describeInput(input)}`;
        if (typeof expected === 'number' && Number.isNaN(expected)) {
          assert.true(
            Number.isNaN(actual),
            `NaN, as the JavaScript gives, for ${given}`,
          );
        } else {
          assert.deepEqual(
            actual,
            expected,
            `the JavaScript's value for ${given}`,
          );
        }
      }
    }
  };
}

for (let [name, { caught, ...fixture }] of Object.entries(nullsFallback)) {
  tests[`gives null for a catch's fallback: ${name}`] = async (assert) => {
    for (let [input, fallback] of caught) {
      assert.deepEqual(
        normalize(runJavaScript(fixture.source, input)),
        fallback,
        `the catch's value for ${describeInput(input)}`,
      );
      assert.strictEqual(
        runTranslation(fixture.bxl, input),
        null,
        `null for ${describeInput(input)}`,
      );
    }
  };
}

tests['a list pattern given null is an error, as in JavaScript'] = async (
  assert,
) => {
  let source = 'function() { const [first] = this.names; return first ?? 1; }';
  let result = translateComputeVia(source);
  let fails = (run: () => unknown) => {
    try {
      run();
      return false;
    } catch {
      return true;
    }
  };
  for (let names of [null, 5, ['a'], []]) {
    let expected = fails(() => runJavaScript(source, { names }));
    assert.strictEqual(
      result.status === 'translated' &&
        fails(() => runTranslation(result.formula.source, { names })),
      expected,
      describeInput({ names }),
    );
  }
};

tests['says what a catch returns where the formula gives null'] = async (
  assert,
) => {
  let modules = {
    card: `const NONE = 'None';`,
  };
  let cases: [body: string, caught: { text?: string } | undefined][] = [
    [`try { return this.a.b; } catch { return 'No "b"'; }`, { text: 'No "b"' }],
    [`try { return this.a.b; } catch { return NONE; }`, { text: 'None' }],
    [
      `if (this.k) { try { return this.a.b; } catch { return 'x'; } }
       try { return this.c.d; } catch { return 'x'; }`,
      { text: 'x' },
    ],
    [
      `if (this.k) { try { return this.a.b; } catch { return 'x'; } }
       try { return this.c.d; } catch { return 'y'; }`,
      {},
    ],
    [`try { return this.a.b; } catch { return 'No ' + this.k; }`, {}],
    // The formula gives these exactly.
    [`try { return this.a.b; } catch { return null; }`, undefined],
    [`try { return this.a?.b; } catch { return 'x'; }`, undefined],
    [`return this.a?.b;`, undefined],
  ];
  for (let [body, caught] of cases) {
    let result = await translateIn(modules, `function () { ${body} }`);
    assert.strictEqual(result.status, 'translated', body);
    if (result.status === 'translated') {
      assert.deepEqual(result.caught, caught, body);
    }
  }
};

// Bodies that build a compound value. `field` is the call the field is
// declared with, and `as` the class the formula names, both as the card's
// module writes them. The classes only keep what they are given: that a real
// one serializes and indexes alike is for a test on real cards.
interface Builds {
  modules: Modules;
  // The realm of the card's module.
  realm?: string;
  field: string;
  source: string;
}

const API =
  'export class FieldDef { constructor(data) { Object.assign(this, data); } }';
const FIELDS = `import { FieldDef } from './api';
  export class Money extends FieldDef {}
  export class Fee extends Money {}
  export const rate = 2;`;
const BASE = "import { FieldDef } from './api';";
const IMPORTS = `${BASE} import { Money, Fee } from './fields';`;
const MODULES: Modules = { card: IMPORTS, fields: FIELDS, api: API };

const buildsValues: Record<
  string,
  Builds & {
    bxl: string;
    as: string;
    inputs: Record<string, unknown>[];
    // The card type to run each input as, for a body that reads its type.
    type?: CardType;
  }
> = {
  "the field's own type, declared in the module": {
    modules: {
      card: `${BASE} class Tag extends FieldDef {}`,
      api: API,
    },
    field: 'contains(Tag)',
    source: `function (this: Lead) {
      return new Tag({ label: 'Lead', 'dark-color': '#0090FF', if: true });
    }`,
    bxl: '{ "label": "Lead", "dark-color": "#0090FF", "if": true }',
    as: 'Tag',
    inputs: [{}],
  },
  'an imported class, from computed values': {
    modules: MODULES,
    field: 'contains(Money)',
    source: `function (this: Order) {
      const code = this.code ?? 'USD';
      return new Money({ amount: (this.price ?? 0) * this.count, code, tags: this.tags });
    }`,
    bxl: '(if .code == null then "USD" else .code end) as $code | { amount: (js_mul(if .price == null then 0 else .price end; .count)), code: $code, tags: .tags }',
    as: 'Money',
    inputs: [
      { price: 2, count: 3, code: null, tags: ['a'] },
      { price: null, count: 3, code: 'EUR', tags: [] },
    ],
  },
  'a value held in a variable and filled in by assignment': {
    modules: MODULES,
    field: 'contains(Money)',
    source: `function (this: Order) {
      if (this.free) { const none = new Money(); return none; }
      let price = new Money({ amount: 0, code: 'USD' });
      price.amount = this.price ?? 1;
      price['tags'] = this.tags;
      return price;
    }`,
    bxl: 'if js_truthy(.free) then {} else { amount: 0, code: "USD", amount: (if .price == null then 1 else .price end), tags: .tags } end',
    as: 'Money',
    inputs: [
      { price: 2, tags: ['a'] },
      { price: null, tags: [] },
      { free: true, price: 2, tags: [] },
    ],
  },
  'values filled in by assignment in a map': {
    modules: MODULES,
    field: 'containsMany(Money)',
    source: `function () {
      return this.lines.map((line) => { const m = new Money(); m.amount = line.n; return m; });
    }`,
    bxl: 'if .lines == null then null else [.lines[] as $line | { amount: $line.n }] end',
    as: 'Money',
    inputs: [{ lines: [{ n: 1 }, { n: 2 }] }, { lines: [] }],
  },
  'a class with no values, through a namespace': {
    modules: { ...MODULES, card: `${BASE} import * as f from './fields';` },
    field: 'contains(f.Money)',
    source: 'function () { return new f.Money(); }',
    bxl: '{}',
    as: 'f.Money',
    inputs: [{}],
  },
  "the field's empty value where the body returns nothing": {
    modules: MODULES,
    field: 'contains(Money)',
    source: `function () {
      if (this.amount == null) { return; }
      if (this.amount === 0) { return null; }
      if (this.amount > 9) { return this.amount > 99 ? undefined : new Money({ amount: 9 }); }
      if (this.amount > 0) { return new Money({ amount: this.amount }); }
    }`,
    bxl: 'if (.amount == null) then {} else if (.amount == 0) then null else if js_lt(9; .amount) then if js_lt(99; .amount) then {} else { amount: 9 } end else if js_lt(0; .amount) then { amount: .amount } else {} end end end end',
    as: 'Money',
    inputs: [null, 0, 5, 50, 500, -1].map((amount) => ({ amount })),
  },
  'an empty list where the body returns nothing, whose items may be nothing': {
    modules: MODULES,
    field: 'containsMany(Money)',
    source: `function () {
      if (this.off) { return undefined; }
      return this.lines?.map((line) => {
        if (line.n === 0) { return; }
        return line.n > 1 ? new Money({ amount: line.n }) : undefined;
      });
    }`,
    bxl: 'if js_truthy(.off) then [] else (if .lines == null then null else [.lines[] as $line | if ($line.n == 0) then null else if js_lt(1; $line.n) then { amount: $line.n } else null end end] end) // [] end',
    as: 'Money',
    inputs: [
      { off: true, lines: [{ n: 2 }] },
      { off: false, lines: [{ n: 0 }, { n: 1 }, { n: 2 }] },
      { off: false },
    ],
  },
  'a list from the first source that has one': {
    modules: MODULES,
    field: 'containsMany(Money)',
    source: `function () {
      return this.a?.map((n) => new Money({ amount: n })) ?? this.b?.map((n) => new Money({ amount: n }));
    }`,
    bxl: '((if .a == null then null else [.a[] as $n | { amount: $n }] end) as $value | if $value == null then (if .b == null then null else [.b[] as $n_2 | { amount: $n_2 }] end) // [] else $value end)',
    as: 'Money',
    inputs: [{ a: [1], b: [2] }, { b: [2] }, {}],
  },
  'a list through map, with a block body and the index': {
    modules: MODULES,
    field: 'containsMany(Money)',
    source: `function () {
      return (this.lines ?? []).map((line, index) => {
        const amount = line.price * line.qty;
        return new Money({ amount, index });
      });
    }`,
    bxl: '[(if .lines == null then [] else .lines end | to_entries[]) as {key: $index, value: $line} | (js_mul($line.price; $line.qty)) as $amount | { amount: $amount, index: $index }]',
    as: 'Money',
    inputs: [
      {
        lines: [
          { price: 2, qty: 3 },
          { price: 5, qty: 1 },
        ],
      },
      { lines: [] },
      { lines: null },
    ],
  },
  'a value in a try that cannot throw': {
    modules: MODULES,
    field: 'contains(Money)',
    source: `function () {
      try {
        if (this.vendor?.amount == null) { return; }
        return new Money({ amount: this.vendor?.amount });
      } catch (e) {
        return new Money();
      }
    }`,
    bxl: 'if (.vendor.amount == null) then {} else { amount: .vendor.amount } end',
    as: 'Money',
    inputs: [{ vendor: { amount: 2 } }, { vendor: {} }, { vendor: null }],
  },
  'a list written out': {
    modules: MODULES,
    field: 'containsMany(Money)',
    source:
      'function () { return [new Money({ amount: this.a }), new Money({ amount: this.b, amount: 7 })]; }',
    bxl: '[{ amount: .a }, { amount: .b, amount: 7 }]',
    as: 'Money',
    inputs: [{ a: 1, b: 2 }],
  },
  'a list with another spread into it, or a list a method gives': {
    modules: MODULES,
    field: 'containsMany(Money)',
    source: `function () {
      if (this.a) { return [new Money({ amount: this.a }), ...(this.b ?? [])]; }
      return this.c?.filter((n) => n);
    }`,
    bxl: 'if js_truthy(.a) then [{ amount: .a }, js_spread(if .b == null then [] else .b end)[]] else (if .c == null then null else [.c[] as $n | if js_truthy($n) then $n else empty end] end) // [] end',
    as: 'Money',
    inputs: [{ a: 1, b: [] }, { a: 1 }, { c: [] }, { c: null }, {}],
  },
  'values from constants, with a table the body declares': {
    modules: {
      ...MODULES,
      card: `${IMPORTS} const TAGS = ['a', 'b']; const FEE = { flat: 3 };`,
    },
    field: 'contains(Money)',
    source: `function () {
      const RATES = { usd: 1, eur: 2 };
      return new Money({ amount: RATES[this.code] ?? 0, flat: FEE.flat, tags: TAGS });
    }`,
    bxl: '["a", "b"] as $TAGS | ({"usd": 1, "eur": 2}) as $RATES | { amount: (((js_index($RATES; .code)) as $value | if $value == null then 0 else $value end)), flat: 3, tags: $TAGS }',
    as: 'Money',
    inputs: [{ code: 'eur' }, { code: 'gbp' }, {}],
  },
  'the value a find gives, or an empty one when it finds nothing': {
    modules: MODULES,
    field: 'contains(Money)',
    source: `function () {
      if (this.amount) { return new Money({ amount: this.amount }); }
      return this.off ? this.lines.find((line) => line.n > 1)?.price : this.prices?.find((price) => price.main);
    }`,
    bxl: 'if js_truthy(.amount) then { amount: .amount } else if js_truthy(.off) then (if .lines == null then null else first((.lines[] as $line | if js_lt(1; $line.n) then $line else empty end), null) end).price else (if .prices == null then null else first((.prices[] as $price | if js_truthy($price.main) then $price else empty end), null) end) // {} end end',
    as: 'Money',
    inputs: [
      { amount: 1 },
      { prices: [] },
      { prices: null },
      {},
      { off: true, lines: [{ n: 2, price: null }] },
    ],
  },
  "the card's type name, which a reduce reads from the card": {
    modules: MODULES,
    field: 'contains(Money)',
    source: `function () {
      return new Money({ kind: this.constructor.displayName, text: this.names.reduce((all, name) => all + name + this.constructor.displayName, '') });
    }`,
    bxl: '{ kind: cardDisplayName, text: (if .names == null then null else (. as $card | reduce .names[] as $name (""; . as $all | js_add(js_add($all; $name); ($card | cardDisplayName)))) end) }',
    as: 'Money',
    inputs: [{ names: ['a', 'b'] }, { names: [] }],
    type: GroupBooking,
  },
  'a value from what a loop built up, or an empty one after the loop': {
    modules: MODULES,
    field: 'contains(Money)',
    source: `function () {
      let total = 0;
      const tags = [];
      for (const line of this.lines) {
        if (!line.n) continue;
        total += line.n;
        tags.push(line.tag);
      }
      if (total < 0) { return null; }
      if (total > 0) { return new Money({ amount: total, tags }); }
    }`,
    bxl: '(reduce js_spread(.lines)[] as $line ({total: 0, tags: []}; . as {total: $total, tags: $tags} | if (js_truthy($line.n) | not) then {total: $total, tags: $tags} else (js_add($total; $line.n)) as $total_2 | ($tags + [$line.tag]) as $tags_2 | {total: $total_2, tags: $tags_2} end)) as {total: $total_3, tags: $tags_3} | if js_lt($total_3; 0) then null else if js_lt(0; $total_3) then { amount: $total_3, tags: $tags_3 } else {} end end',
    as: 'Money',
    inputs: [
      {
        lines: [
          { n: 2, tag: 'a' },
          { n: 0, tag: 'b' },
          { n: 3, tag: null },
        ],
      },
      { lines: [{ n: -1, tag: 'a' }] },
      { lines: [] },
    ],
  },
  'a list from the items a loop kept, one of which may be nothing': {
    modules: MODULES,
    field: 'containsMany(Money)',
    source: `function () {
      const kept = [];
      this.lines?.forEach((line) => { if (line.n) kept.push(line); });
      if (kept.length === 0) { return; }
      return kept.map((line) => {
        let other;
        if (line.price) { other = line.price; }
        return line.n > 1 ? new Money({ amount: line.n }) : other;
      });
    }`,
    bxl: '(reduce (if .lines == null then [] else .lines end)[] as $line ([]; . as $kept | if js_truthy($line.n) then $kept + [$line] else $kept end)) as $kept_4 | if (js_length($kept_4) == 0) then [] else [$kept_4[] as $line_2 | (if js_truthy($line_2.price) then $line_2.price else null end) as $other_2 | if js_lt(1; $line_2.n) then { amount: $line_2.n } else $other_2 end] end',
    as: 'Money',
    inputs: [
      { lines: [{ n: 0 }, { n: 1 }, { n: 1, price: null }, { n: 2 }] },
      { lines: [{ n: 0 }] },
      { lines: null },
    ],
  },
  'dates and formatted numbers': {
    modules: MODULES,
    field: 'contains(Money)',
    source: `function () {
      return new Money({ due: new Date(this.due), day: new Date(this.due).toISOString(), text: this.amount.toFixed(2) });
    }`,
    bxl: '{ due: (js_date(.due)), day: (js_to_iso_string(js_date(.due))), text: (js_to_fixed(.amount; 2)) }',
    as: 'Money',
    inputs: [
      { due: '2026-12-21', amount: 1.5 },
      { due: '2026-12-21T09:00:00+02:00', amount: 1234.567 },
      { due: null, amount: 0 },
    ],
  },
};
// The module that holds the card, with the field and the classes it names.
async function translateBuild(
  { modules, field, source, realm = REALM }: Builds,
  as?: string,
) {
  let card = `import { contains, containsMany, field, linksTo } from '@cardstack/base/card-api';
    ${modules.card}
    class Holder extends FieldDef {
      @field value = ${field};
      ${as ? `@field as = contains(${as});` : ''}
    }`;
  let sources = new Map<string, ModuleSource>();
  for (let [name, source] of Object.entries({ ...modules, card })) {
    let ir = await parseModuleIR(realm + name, source);
    sources.set(ir.moduleURL, { ir, source });
  }
  let home = sources.get(`${realm}card`)!;
  let [value, named] = home.ir.classes.find(
    ({ local }) => local === 'Holder',
  )!.fields;
  let translator = new HelperTranslator(async (specifier, from) =>
    specifier.startsWith('.')
      ? sources.get(new URL(specifier, from).href)
      : undefined,
  );
  return {
    result: await translator.translateComputeVia(source, home, value),
    asRef: named?.type,
  };
}

for (let [name, fixture] of Object.entries(buildsValues)) {
  tests[`builds ${name}`] = async (assert) => {
    let { modules, source, as, inputs, type } = fixture;
    let { result, asRef } = await translateBuild(fixture, as);
    if (result.status !== 'translated') {
      assert.deepEqual(result.reasons, [], 'the body translates');
      return;
    }
    let { formula } = result;
    assert.strictEqual(formula.source, fixture.bxl, 'the translation');
    assert.deepEqual(formula.as, asRef, 'the class');
    let literal = Object.assign([formula.source], { raw: [formula.source] });
    for (let input of inputs) {
      // In one module, so that both make instances of the same class.
      let [classOf, returned] = (await runInModule(
        modules,
        `function () { return [${as}, (${source}).call(this)]; }`,
        input,
        type,
      )) as [new () => object, unknown];
      // As card-api does with what a `computeVia` returns.
      let isList = fixture.field.startsWith('containsMany');
      let expected =
        returned === undefined ? (isList ? [] : new classOf()) : returned;
      let computeVia = bxl(jq(literal), { as: classOf, memoize: false });
      let actual = computeVia.call(cardOf(input, type));
      let message = `the JavaScript's value for ${JSON.stringify(input)}`;
      assert.deepEqual(normalize(actual), normalize(expected), message);
      let classes = (value: unknown) =>
        [value].flat().map((item) => (item as object | null)?.constructor);
      assert.deepEqual(classes(actual), classes(expected), 'its class');
    }
  };
}

// JavaScript can't serialize a plain object as a compound field, so only what
// it holds can be compared.
tests["builds the field's type from an object literal"] = async (assert) => {
  let modules = MODULES;
  for (let [field, source, input] of [
    [
      'contains(Money)',
      "function () { return { amount: this.a, code: 'USD' }; }",
      { a: 1 },
    ],
    [
      'containsMany(Money)',
      'function () { return this.lines.map((line) => ({ amount: line.n })); }',
      { lines: [{ n: 1 }, { n: 2 }] },
    ],
    [
      'contains(Money)',
      'function () { const none = { amount: 0 }; return this.a ? { amount: this.a } : none; }',
      { a: null },
    ],
  ] as const) {
    let { result, asRef } = await translateBuild(
      { modules, field, source },
      'Money',
    );
    if (result.status !== 'translated') {
      assert.deepEqual(result.reasons, [], 'the body translates');
      continue;
    }
    assert.deepEqual(result.formula.as, asRef, 'the class');
    assert.deepEqual(
      runTranslation(result.formula.source, input),
      runJavaScript(source, input),
    );
  }
};

const buildsRejected: Record<string, Builds & { reasons: string[][] }> = {
  "a class other than the field's declared type": {
    modules: { ...MODULES, card: `${IMPORTS} class Other extends FieldDef {}` },
    field: 'contains(Money)',
    source:
      'function () { return this.a ? new Other() : this.b ? new Fee() : this.c ? new Map() : new Money(); }',
    reasons: [
      ['new-expression', 'new Other()'],
      ['new-expression', 'new Fee()'],
      ['new-expression', 'new Map()'],
    ],
  },
  'a value filled in on some path only, from itself, or by a computed key': {
    modules: MODULES,
    field: 'contains(Money)',
    source: `function () {
      if (this.a) { const m = new Money(); if (this.b) { m.amount = 1; } return m; }
      if (this.b) { const m = new Money({ amount: 1 }); m.code = m.amount; return m; }
      const m = new Money(); m[this.key] = 1; return m;
    }`,
    reasons: [
      ['new-expression', 'new Money()'],
      ['mutation', 'm.amount = 1'],
      ['new-expression', 'new Money({ amount: 1 })'],
      ['object-literal', '{ amount: 1 }'],
      ['mutation', 'm.code = m.amount'],
      ['new-expression', 'new Money()'],
      ['mutation', 'm[this.key] = 1'],
    ],
  },
  "a local that hides the field's type": {
    modules: MODULES,
    field: 'contains(Money)',
    source: 'function () { const Money = this.a; return new Money(); }',
    reasons: [['new-expression', 'new Money()']],
  },
  'a type declared through a thunk, which may not be initialized': {
    modules: { card: `${BASE} class Tag extends FieldDef {}`, api: API },
    field: 'contains(() => Tag)',
    source: 'function () { return this.a ? new Tag() : {}; }',
    reasons: [
      ['new-expression', 'new Tag()'],
      ['object-literal', '{}'],
    ],
  },
  'a type the base realm declares through a thunk': {
    modules: { card: `${BASE} class Tag extends FieldDef {}`, api: API },
    realm: '@cardstack/base/',
    field: 'contains(() => Tag)',
    source: 'function () { return new Tag(); }',
    reasons: [['new-expression', 'new Tag()']],
  },
  'a value after `&&`, whose left may be `undefined` or `null`': {
    modules: MODULES,
    field: 'contains(Money)',
    source: 'function () { return this.a && new Money(); }',
    reasons: [['new-expression', 'new Money()']],
  },
  'a value beside a try that can throw, whose field may be `null` or empty': {
    modules: MODULES,
    field: 'containsMany(Money)',
    source: `function () {
      if (this.off) { return [new Money()]; }
      try { return this.vendor.lines; } catch { return; }
    }`,
    reasons: [
      ['try-catch', 'try { return this.vendor.lines; } catch { return; }'],
    ],
  },
  'a list mapped in a try that can throw': {
    modules: MODULES,
    field: 'containsMany(Money)',
    source: `function () {
      try { return this.vendor.lines?.map((n) => new Money({ amount: n })); } catch { return null; }
    }`,
    reasons: [
      [
        'try-catch',
        'try { return this.vendor.lines?.map((n) => new Money({ amount: n })); } catch { return null; }',
      ],
    ],
  },
  'a value beside a try that spreads a list that may be null': {
    modules: MODULES,
    field: 'containsMany(Money)',
    source: `function () {
      if (this.off) { return [new Money()]; }
      try { return [...this.lines]; } catch { return null; }
    }`,
    reasons: [
      ['try-catch', 'try { return [...this.lines]; } catch { return null; }'],
    ],
  },
  'a value from a lookup that may find nothing, or beside one': {
    modules: {
      ...MODULES,
      card: `${IMPORTS} const RATES = { usd: 1 }; const DEFAULTS = { usd: { amount: 1 } };`,
    },
    field: 'contains(Money)',
    source: `function () {
      if (this.a) { return new Money({ amount: RATES[this.code] }); }
      return this.b ? null : DEFAULTS[this.code];
    }`,
    reasons: [
      ['computed-member', 'RATES[this.code]'],
      ['computed-member', 'this.b ? null : DEFAULTS[this.code]'],
    ],
  },
  'a helper that may return nothing, as the value or in one': {
    modules: {
      ...MODULES,
      card: `${IMPORTS} function known(n) { if (n) { return n; } }`,
    },
    field: 'contains(Money)',
    source: `function () {
      if (this.a) { return new Money({ amount: known(this.a), flat: known(this.b) ?? 0 }); }
      return known(this.c);
    }`,
    reasons: [
      ['missing-return', 'known(this.a)'],
      ['missing-return', 'known(this.c)'],
    ],
  },
  'a variable that may have no value, whose field may be `null` or empty': {
    modules: MODULES,
    field: 'contains(Money)',
    source: `function () {
      let main;
      for (const price of this.prices) { if (price.main) main = price; }
      if (this.off) { return main; }
      return main ?? new Money();
    }`,
    reasons: [['unassigned-variable', 'main']],
  },
  'a value a variable holds or a loop pushes': {
    modules: MODULES,
    field: 'containsMany(Money)',
    source: `function () {
      let last;
      const all = [];
      for (const n of this.a) { last = new Money(); all.push(new Money({ amount: n })); }
      return all;
    }`,
    reasons: [
      ['new-expression', 'new Money()'],
      ['new-expression', 'new Money({ amount: n })'],
      ['object-literal', '{ amount: n }'],
    ],
  },
  'a value in a list the body goes on to spread, flatten or sort': {
    modules: MODULES,
    field: 'containsMany(Money)',
    source: `function () {
      if (this.a) { return [...[new Money()]]; }
      return this.b ? this.c.flatMap(() => [new Money()]) : [new Money()].sort();
    }`,
    reasons: [
      ['new-expression', 'new Money()'],
      ['new-expression', 'new Money()'],
      ['new-expression', 'new Money()'],
    ],
  },
  'a value inside another': {
    modules: MODULES,
    field: 'contains(Money)',
    source:
      'function () { return new Money({ fee: new Fee(), meta: { a: 1 } }); }',
    reasons: [
      ['new-expression', 'new Fee()'],
      ['object-literal', '{ a: 1 }'],
    ],
  },
  'a value the body goes on to read': {
    modules: MODULES,
    field: 'containsMany(Money)',
    source:
      'function () { const one = new Money(); return this.a.map(() => new Money()).filter((m) => m.amount); }',
    reasons: [
      ['new-expression', 'new Money()'],
      ['new-expression', 'new Money()'],
    ],
  },
  'arguments a formula has no form for': {
    modules: MODULES,
    field: 'contains(Money)',
    source:
      'function () { return this.a ? new Money(this.b) : this.c ? new Money({ ...this.d }) : { [this.e]: 1 }; }',
    reasons: [
      ['new-expression', 'new Money(this.b)'],
      ['new-expression', 'new Money({ ...this.d })'],
      ['object-literal', '{ ...this.d }'],
      ['object-literal', '{ [this.e]: 1 }'],
    ],
  },
  'one value for a list': {
    modules: MODULES,
    field: 'containsMany(Money)',
    source: 'function () { return new Money(); }',
    reasons: [['new-expression', 'new Money()']],
  },
  'a value a linksTo computes': {
    modules: MODULES,
    field: 'linksTo(Money)',
    source: 'function () { return new Money(); }',
    reasons: [['new-expression', 'new Money()']],
  },
};

for (let [name, fixture] of Object.entries(buildsRejected)) {
  tests[`rejects building ${name}`] = async (assert) => {
    let { result } = await translateBuild(fixture);
    assert.deepEqual(describeReasons(result, fixture.source), fixture.reasons);
  };
}

tests['every reason code has a fixture that gives exactly that code'] = async (
  assert,
) => {
  assert.deepEqual(
    Object.keys(rejects).sort(),
    Object.keys(TRANSLATOR_REASONS).sort(),
    'a fixture for each code',
  );
  for (let [code, { source, at, modules }] of Object.entries(rejects)) {
    let result = modules
      ? await translateIn(modules, source)
      : translateComputeVia(source);
    if (result.status !== 'rejected') {
      assert.ok(
        false,
        `${code}: the body translated to ${result.formula.source}`,
      );
      continue;
    }
    assert.deepEqual(
      result.reasons.map((reason) => reason.code),
      [code],
      `${code}: the reasons`,
    );
    if (code !== 'too-large') {
      let [[, text]] = describeReasons(result, source, modules) as string[][];
      assert.strictEqual(text, at, `${code}: the span`);
    }
  }
};

// Bodies that look translatable but would give a different value, so each
// must be rejected, with the reasons and the text they point at.
const mustReject: Record<string, { source: string; reasons: string[][] }> = {
  'a spread to a Math the body declares, and a try around one': {
    source: `function() {
      if (this.k) { const Math = this.m; return Math.max(...this.l); }
      try { return String(Math.max(...(this.l ?? []))); } catch { return 'x'; }
    }`,
    reasons: [
      ['unsupported-expression', 'Math.max(...this.l)'],
      [
        'try-catch',
        "try { return String(Math.max(...(this.l ?? []))); } catch { return 'x'; }",
      ],
    ],
  },
  'a var redeclared in a block assigns the outer one': {
    source: 'function() { var x = 1; if (this.c) { var x = 2; } return x; }',
    reasons: [['mutation', 'var x = 2;']],
  },
  'an argument JavaScript evaluates and ignores': {
    source: 'function() { return String(this.a, helper()); }',
    reasons: [['helper-call', 'helper()']],
  },
  'an argument of a logging call': {
    source: 'function() { console.log(this.n++); return this.n; }',
    reasons: [['mutation', 'this.n++']],
  },
  'a constant read before its declaration in a block': {
    source:
      'function() { const x = this.a; { const y = x + 1; const x = 2; return y; } }',
    reasons: [['free-variable', 'x']],
  },
  'a switch case that falls through, with the reasons inside it': {
    source:
      "function() { switch (this.k) { case 'a': foo(); case 'b': return 2; } }",
    reasons: [
      [
        'unsupported-statement',
        "switch (this.k) { case 'a': foo(); case 'b': return 2; }",
      ],
      ['helper-call', 'foo()'],
    ],
  },
  'a getter': {
    source: 'get computeVia() { return this.a; }',
    reasons: [['not-a-function', 'get computeVia() { return this.a; }']],
  },
  "a callback's constant of the body, a method and a call's result": {
    source:
      'function() { const byKind = this.k; return this.a.map(byKind).filter(this.isOpen).map(pick("x")).map(toString); }',
    reasons: [
      ['callback-reference', 'byKind'],
      ['callback-reference', 'this.isOpen'],
      ['helper-call', 'pick("x")'],
      ['callback-reference', 'pick("x")'],
      ['callback-reference', 'toString'],
    ],
  },
  'a JavaScript global as a callback': {
    source: 'function() { return this.a.map(parseInt).map(Math.round); }',
    reasons: [
      ['unsupported-builtin', 'parseInt'],
      ['unsupported-builtin', 'Math.round'],
    ],
  },
  "a private member, whose class isn't in the source": {
    source: 'function() { return this.#rate + Date.now(); }',
    reasons: [
      ['this-escape', 'this.#rate'],
      ['reads-clock', 'Date.now()'],
    ],
  },
  'a private member read in a method': {
    source: 'computeVia() { return this.#rate; }',
    reasons: [['this-escape', 'this.#rate']],
  },
  'a private member beside code that does not parse': {
    source: 'function() { const a = this.#rate; const a = 1; return a; }',
    reasons: [
      [
        'parse-error',
        'function() { const a = this.#rate; const a = 1; return a; }',
      ],
    ],
  },
  "a function callback's this, which is not the card": {
    source:
      'function() { return this.a.map(function (x) { return x * this.rate; }); }',
    reasons: [['this-escape', 'this.rate']],
  },
  "a callback's var read before it is assigned, which hides the outer one": {
    source:
      'function() { const n = 1; return this.a.map((x) => { const y = n; var n = x; return y; }); }',
    reasons: [['free-variable', 'n']],
  },
  'a function or a nested var a callback declares after its return, which hides the outer constant':
    {
      source:
        'function() { const n = 1; const m = 2; return this.a.map((x) => { return n; function n() {} }).map((x) => { return m; if (x) { var m = 3; } }); }',
      reasons: [
        ['free-variable', 'n'],
        ['free-variable', 'm'],
      ],
    },
  'an optional call, which asks whether the value has the method': {
    source:
      "function() { return this.tags?.join?.(', ') ?? this.o.map?.((x) => x); }",
    reasons: [
      ['method-call', "this.tags?.join?.(', ')"],
      ['method-call', 'this.o.map?.((x) => x)'],
      ['callback', '(x) => x'],
    ],
  },
  "a member of a call's result as a callback": {
    source: 'function() { return this.a.filter(getHelpers(this.k).is.open); }',
    reasons: [
      ['callback-reference', 'getHelpers(this.k).is.open'],
      ['helper-call', 'getHelpers(this.k)'],
    ],
  },
  'a join separator that is undefined on one path or through a constant': {
    source:
      "function() { const none = undefined; return this.a.join(this.wide ? ' | ' : undefined) + this.a.join(none); }",
    reasons: [
      ['nullable-separator', "this.wide ? ' | ' : undefined"],
      ['nullable-separator', 'none'],
    ],
  },
  'an argument that may be undefined, where a method has a default': {
    source:
      "function() { return this.a.slice(0, this.n) + this.a.substring(1, this.n) + this.a.split(this.s) + this.a.split(',', this.n) + this.a.endsWith('x', this.n) + this.a.padStart(3, this.s) + this.a.slice(0, null); }",
    reasons: [
      ['nullable-argument', 'this.n'],
      ['nullable-argument', 'this.n'],
      ['nullable-argument', 'this.s'],
      ['nullable-argument', 'this.n'],
      ['nullable-argument', 'this.n'],
      ['nullable-argument', 'this.s'],
      ['nullable-argument', 'null'],
    ],
  },
  'split on undefined, which gives the whole string': {
    source:
      'function() { return [this.a.split(undefined), this.a.split(undefined, undefined)]; }',
    reasons: [
      ['nullable-argument', 'undefined'],
      ['nullable-argument', 'undefined'],
    ],
  },
  'includes looking for null or undefined, which a list tells apart': {
    source:
      'function() { return this.a.includes(null) || this.a.includes(undefined); }',
    reasons: [
      ['strict-nullish-equality', 'this.a.includes(null)'],
      ['strict-nullish-equality', 'this.a.includes(undefined)'],
    ],
  },
  'a method without an argument it needs': {
    source:
      "function() { return [this.a.includes(), this.a.split(), this.a.replace('x')]; }",
    reasons: [
      ['method-call', 'this.a.includes()'],
      ['method-call', 'this.a.split()'],
      ['method-call', "this.a.replace('x')"],
    ],
  },
  'a regular expression or a function given to a string method': {
    source:
      "function() { return this.a.replace(/x/g, '') + this.a.split(/,/) + this.a.replace('x', (m) => m); }",
    reasons: [
      ['regex-literal', '/x/g'],
      ['regex-literal', '/,/'],
      ['callback', '(m) => m'],
    ],
  },
  'an optional call of a string method, and the length of the card': {
    source: 'function() { return this.a.trim?.() + this.length; }',
    reasons: [
      ['method-call', 'this.a.trim?.()'],
      ['this-escape', 'this.length'],
    ],
  },
  "values that read the host's time zone or locale": {
    source:
      "function() { return [this.d.getMonth(), this.d?.toLocaleDateString('en-US'), this.n.toLocaleString(), this.n.toLocaleString(this.locale), this.n.toLocaleString('en-US', OPTIONS), new Date(this.year, 0, 1), new Date(this.d).toLocaleString('en-US')]; }",
    reasons: [
      ['reads-zone-or-locale', 'this.d.getMonth()'],
      ['reads-zone-or-locale', "this.d?.toLocaleDateString('en-US')"],
      ['reads-zone-or-locale', 'this.n.toLocaleString()'],
      ['reads-zone-or-locale', 'this.n.toLocaleString(this.locale)'],
      ['reads-zone-or-locale', "this.n.toLocaleString('en-US', OPTIONS)"],
      ['free-variable', 'OPTIONS'],
      ['reads-zone-or-locale', 'new Date(this.year, 0, 1)'],
      ['reads-zone-or-locale', "new Date(this.d).toLocaleString('en-US')"],
    ],
  },
  'the clock, through a date and as a number': {
    source:
      'function() { return new Date().getTime() - new Date(Date.now()).getTime(); }',
    reasons: [
      ['reads-clock', 'new Date()'],
      ['reads-clock', 'Date.now()'],
    ],
  },
  'isNaN of a value that may be undefined, which is not a number, or null, which is':
    {
      source:
        'function() { return isNaN(this.n) || isNaN(this.d?.getTime()); }',
      reasons: [
        ['nullable-argument', 'this.n'],
        ['nullable-argument', 'this.d?.getTime()'],
      ],
    },
  'a NaN test of a number or a date converted from a value that may be undefined':
    {
      source:
        'function() { const d = new Date(this.at); return [isNaN(d), isNaN(d.getTime()), isNaN(Number(this.v)), Number.isNaN(this.v * 2), Number.isNaN(this.ok ? Date.UTC(this.y) : 1), isNaN(Number((this.v - 1).toFixed(2))), isNaN(Number(`${-this.v}`)), Number.isNaN(this.v), isNaN(Number(this.a < this.b))]; }',
      reasons: [
        ['nullable-argument', 'd'],
        ['nullable-argument', 'd.getTime()'],
        ['nullable-argument', 'Number(this.v)'],
        ['nullable-argument', 'this.v * 2'],
        ['nullable-argument', 'this.ok ? Date.UTC(this.y) : 1'],
        ['nullable-argument', 'Number((this.v - 1).toFixed(2))'],
        ['nullable-argument', 'Number(`${-this.v}`)'],
      ],
    },
  'a NaN test of a sum over items that may leave a number out': {
    source:
      "function() { const total = this.items.reduce((s, i) => s + i.price * i.qty, 0); return Number.isNaN(total) ? 'check prices' : total.toFixed(2); }",
    reasons: [['nullable-argument', 'total']],
  },
  'a NaN test of a list item, or of what a callback is given or returns': {
    source: `function() {
      const list = [this.n * 1];
      return [
        Number.isNaN(list[0]),
        Number.isNaN(Number(list.join())),
        list.filter((a) => !Number.isNaN(a)),
        list.map((b, i, all) => Number.isNaN(all[0])),
        this.items.map((c) => { if (c.ok) { return c.n * 1; } return 0; }).map((d) => Number.isNaN(d)),
        (this.items ?? this.others)?.map(Number).map((e) => Number.isNaN(e)),
        this.items.reduce((sum, f) => Number.isNaN(sum) ? 0 : sum + f.n * 1, 0),
        Number.isNaN(this.items.length),
        this.items.map((g) => Number.isNaN(g.n)),
      ];
    }`,
    reasons: [
      ['nullable-argument', 'list[0]'],
      ['nullable-argument', 'Number(list.join())'],
      ['nullable-argument', 'a'],
      ['nullable-argument', 'all[0]'],
      ['nullable-argument', 'd'],
      ['nullable-argument', 'e'],
      ['nullable-argument', 'sum'],
    ],
  },
  'a number test given nothing, and one passed by a name with a dot': {
    source:
      'function() { return [isNaN(), Date.UTC(), this.a.filter(Number.isFinite)]; }',
    reasons: [
      ['unsupported-builtin', 'isNaN()'],
      ['unsupported-builtin', 'Date.UTC()'],
      ['unsupported-builtin', 'Number.isFinite'],
    ],
  },
  'a date that is changed in place': {
    source:
      'function() { const d = new Date(this.d); d.setUTCDate(1); return d; }',
    reasons: [['method-call', 'd.setUTCDate(1)']],
  },
  'a function the body declares': {
    source: 'function() { return twice(this.a); function twice(n) {} }',
    reasons: [['helper-call', 'twice(this.a)']],
  },
  'an accumulator that is changed in place': {
    source:
      'function() { return this.a.reduce((seen, x) => { seen.push(x); seen[0] = x; return seen; }, []); }',
    reasons: [
      ['mutation', 'seen.push(x)'],
      ['mutation', 'seen[0] = x'],
    ],
  },
  "a sort of a list that isn't the body's own, which changes it in place": {
    source: `function() {
      const own = this.a.map((x) => x.n);
      own.sort();
      return [this.a.sort((a, b) => a.n - b.n), this.a[0], own.sort(), (this.a ?? []).sort(), (this.open ? this.a : []).sort(), this.a.map((x) => x.tags.sort())];
    }`,
    reasons: [
      ['mutation', 'own.sort()'],
      ['mutation', 'this.a.sort((a, b) => a.n - b.n)'],
      ['mutation', 'own.sort()'],
      ['mutation', '(this.a ?? []).sort()'],
      ['mutation', '(this.open ? this.a : []).sort()'],
      ['mutation', 'x.tags.sort()'],
    ],
  },
  'comparators that compare anything but one key of each element': {
    source: `function() {
      return [
        [...this.a].sort((a, b) => a.n - b.m),
        [...this.a].sort((a, b) => a.n - a.m),
        [...this.a].sort((a, b) => a.n - a.n),
        [...this.a].sort((a, b) => this.n - b.n),
        [...this.a].sort((a) => a.n),
        [...this.a].sort((a, b) => (a.n < b.n ? -1 : 1)),
        [...this.a].sort((a, b) => (a.n < b.n ? -1 : a.n > b.n ? 1 : 2)),
        [...this.a].sort((a, b) => (a.n < b.n ? -1 : a.n < b.n ? 1 : 0)),
        [...this.a].sort((a, b) => (a.n < b.n ? -1 : a.n > b.n ? -1 : 0)),
        [...this.a].sort((a, b) => (a.n < b.n ? -1 : a.m > b.m ? 1 : 0)),
        [...this.a].sort((a, b) => { const x = a.n; const y = x * 2; return y - b.n * 2; }),
        [...this.a].sort((a, b) => { const n = this.seen.push(a.n); return a.n - b.n; }),
        [...this.a].sort((a, b) => { const { n } = a; return n - b.n; }),
        [...this.a].sort((a, b) => a.s.localeCompare(b.s, 'de')),
        [...this.a].sort((a, b) => a.s?.localeCompare(b.s)),
      ];
    }`,
    reasons: [
      ['comparator', '(a, b) => a.n - b.m'],
      ['comparator', '(a, b) => a.n - a.m'],
      ['comparator', '(a, b) => a.n - a.n'],
      ['comparator', '(a, b) => this.n - b.n'],
      ['comparator', '(a) => a.n'],
      ['comparator', '(a, b) => (a.n < b.n ? -1 : 1)'],
      ['comparator', '(a, b) => (a.n < b.n ? -1 : a.n > b.n ? 1 : 2)'],
      ['comparator', '(a, b) => (a.n < b.n ? -1 : a.n < b.n ? 1 : 0)'],
      ['comparator', '(a, b) => (a.n < b.n ? -1 : a.n > b.n ? -1 : 0)'],
      ['comparator', '(a, b) => (a.n < b.n ? -1 : a.m > b.m ? 1 : 0)'],
      [
        'comparator',
        '(a, b) => { const x = a.n; const y = x * 2; return y - b.n * 2; }',
      ],
      [
        'comparator',
        '(a, b) => { const n = this.seen.push(a.n); return a.n - b.n; }',
      ],
      ['method-call', 'this.seen.push(a.n)'],
      ['comparator', '(a, b) => { const { n } = a; return n - b.n; }'],
      ['comparator', "(a, b) => a.s.localeCompare(b.s, 'de')"],
      ['method-call', "a.s.localeCompare(b.s, 'de')"],
      ['comparator', '(a, b) => a.s?.localeCompare(b.s)'],
      ['method-call', 'a.s?.localeCompare(b.s)'],
    ],
  },
  'list searches without a function, or for null': {
    source:
      'function() { return [this.a.find(), this.a.some(this.isOpen), this.a.indexOf(null), this.a.indexOf(), this.a.flat(this.depth), this.a.find?.(Boolean), [...this.a].sort(this.byName)]; }',
    reasons: [
      ['method-call', 'this.a.find()'],
      ['callback-reference', 'this.isOpen'],
      ['strict-nullish-equality', 'this.a.indexOf(null)'],
      ['method-call', 'this.a.indexOf()'],
      ['nullable-argument', 'this.depth'],
      ['method-call', 'this.a.find?.(Boolean)'],
      ['unsupported-builtin', 'Boolean'],
      ['callback-reference', 'this.byName'],
    ],
  },
  'a comparison where both sides may be objects, or null in one and undefined in the other':
    {
      source:
        'function() { return [this.a === this.b, [this.a] === [this.a], (this.a ? this.a + 1 : null) === this.xs?.join(), this.xs?.[0] === this.s?.trim(), (this.a ? "a" : null) === this.b]; }',
      reasons: [
        ['equality-without-literal', 'this.a === this.b'],
        ['equality-without-literal', '[this.a] === [this.a]'],
        [
          'equality-without-literal',
          '(this.a ? this.a + 1 : null) === this.xs?.join()',
        ],
        ['equality-without-literal', 'this.xs?.[0] === this.s?.trim()'],
        ['equality-without-literal', '(this.a ? "a" : null) === this.b'],
      ],
    },
  'a switch over null, or over a value that may be an object or null, as its case may':
    {
      source:
        'function() { switch (null) { case this.a: return 1; case 1: return 2; } switch (undefined) { case helper(): return 3; } switch (this.a) { case this.b: return 4; case this.s?.trim(): return 5; } }',
      reasons: [
        ['strict-nullish-equality', 'this.a'],
        ['strict-nullish-equality', '1'],
        ['helper-call', 'helper()'],
        ['strict-nullish-equality', 'helper()'],
        ['equality-without-literal', 'this.b'],
        ['equality-without-literal', 'this.s?.trim()'],
      ],
    },
  'a try with a read that is null in BXL and goes on to another value': {
    source: `function() {
      if (this.k === 1) { try { return 'Hi ' + this.a.b; } catch { return 'x'; } }
      if (this.k === 2) { try { return this.a.b ?? 'y'; } catch { return 'x'; } }
      if (this.k === 3) { try { const { b } = this.a; return b; } catch { return 'x'; } }
      if (this.k === 4) { try { if (this.a.b) return 1; } catch { return 'x'; } }
      if (this.k === 5) { try { return this.a?.b.c + 1; } catch { return 'x'; } }
      if (this.k === 6) { try { return this.xs?.map((x) => x.n); } catch { return 'x'; } }
      try { console.log(this.xs.join()); return 'z'; } catch { return 'x'; }
    }`,
    reasons: [
      ['try-catch', "try { return 'Hi ' + this.a.b; } catch { return 'x'; }"],
      ['try-catch', "try { return this.a.b ?? 'y'; } catch { return 'x'; }"],
      [
        'try-catch',
        "try { const { b } = this.a; return b; } catch { return 'x'; }",
      ],
      ['try-catch', "try { if (this.a.b) return 1; } catch { return 'x'; }"],
      ['try-catch', "try { return this.a?.b.c + 1; } catch { return 'x'; }"],
      [
        'try-catch',
        "try { return this.xs?.map((x) => x.n); } catch { return 'x'; }",
      ],
      [
        'try-catch',
        "try { console.log(this.xs.join()); return 'z'; } catch { return 'x'; }",
      ],
    ],
  },
  // JavaScript throws at each of these for a bigint, and BXL only where the
  // formula evaluates it, which a dropped statement or argument never is.
  'a try with arithmetic, which throws for a bigint beside a number': {
    source: `function() {
      if (this.k === 1) { try { Math.round(this.n); return 'ok'; } catch { return 'x'; } }
      if (this.k === 2) { try { console.log(this.n - 1); return 'ok'; } catch { return 'x'; } }
      if (this.k === 3) { try { return Math.round(1, this.n * 2); } catch { return 'x'; } }
      if (this.k === 4) { try { return this.xs?.join(',', this.n / 2); } catch { return 'x'; } }
      if (this.k === 5) { try { return this.n + this.m; } catch { return 'x'; } }
      if (this.k === 6) { try { return Math.max(this.n, 0); } catch { return 0; } }
      try { return (this.xs ?? []).map((x) => x % 2); } catch { return []; }
    }`,
    reasons: [
      [
        'try-catch',
        "try { Math.round(this.n); return 'ok'; } catch { return 'x'; }",
      ],
      [
        'try-catch',
        "try { console.log(this.n - 1); return 'ok'; } catch { return 'x'; }",
      ],
      [
        'try-catch',
        "try { return Math.round(1, this.n * 2); } catch { return 'x'; }",
      ],
      [
        'try-catch',
        "try { return this.xs?.join(',', this.n / 2); } catch { return 'x'; }",
      ],
      ['try-catch', "try { return this.n + this.m; } catch { return 'x'; }"],
      ['try-catch', 'try { return Math.max(this.n, 0); } catch { return 0; }'],
      [
        'try-catch',
        'try { return (this.xs ?? []).map((x) => x % 2); } catch { return []; }',
      ],
    ],
  },
  'a try with a string method on null whose result goes on to another value': {
    source: `function() {
      if (this.k === 1) { try { return 'Hi ' + this.a.trim(); } catch { return 'x'; } }
      if (this.k === 2) { try { if (this.a.includes('b')) return 'y'; } catch { return 'x'; } }
      try { return this.a.length === 0; } catch { return 'x'; }
    }`,
    reasons: [
      [
        'try-catch',
        "try { return 'Hi ' + this.a.trim(); } catch { return 'x'; }",
      ],
      [
        'try-catch',
        "try { if (this.a.includes('b')) return 'y'; } catch { return 'x'; }",
      ],
      [
        'try-catch',
        "try { return this.a.length === 0; } catch { return 'x'; }",
      ],
    ],
  },
  "a try with a string method's position or length, which throws for a bigint":
    {
      source: `function() {
      if (this.k === 1) { try { return this.a?.slice(this.n ?? 0); } catch { return 'x'; } }
      if (this.k === 2) { try { return this.a?.substring(0, this.n ?? 0); } catch { return 'x'; } }
      if (this.k === 3) { try { return this.a?.split(',', this.n ?? 0); } catch { return 'x'; } }
      if (this.k === 4) { try { return this.a?.padStart(this.n); } catch { return 'x'; } }
      if (this.k === 5) { try { return this.a?.includes('b', this.n); } catch { return 'x'; } }
      if (this.k === 6) { try { return this.a?.startsWith('b', this.n); } catch { return 'x'; } }
      try { return this.a?.endsWith('b', this.n ?? 0); } catch { return 'x'; }
    }`,
      reasons: [
        [
          'try-catch',
          "try { return this.a?.slice(this.n ?? 0); } catch { return 'x'; }",
        ],
        [
          'try-catch',
          "try { return this.a?.substring(0, this.n ?? 0); } catch { return 'x'; }",
        ],
        [
          'try-catch',
          "try { return this.a?.split(',', this.n ?? 0); } catch { return 'x'; }",
        ],
        [
          'try-catch',
          "try { return this.a?.padStart(this.n); } catch { return 'x'; }",
        ],
        [
          'try-catch',
          "try { return this.a?.includes('b', this.n); } catch { return 'x'; }",
        ],
        [
          'try-catch',
          "try { return this.a?.startsWith('b', this.n); } catch { return 'x'; }",
        ],
        [
          'try-catch',
          "try { return this.a?.endsWith('b', this.n ?? 0); } catch { return 'x'; }",
        ],
      ],
    },
  'a try with a date or a number function that throws for a bigint, an invalid date or a number of digits':
    {
      source: `function() {
      if (this.k === 1) { try { return new Date(this.d ?? 0).getTime(); } catch { return 'x'; } }
      if (this.k === 2) { try { return Date.UTC(this.n); } catch { return 'x'; } }
      if (this.k === 3) { try { return isNaN(this.n ?? 0); } catch { return 'x'; } }
      if (this.k === 4) { try { return isFinite(this.n); } catch { return 'x'; } }
      if (this.k === 5) { try { return Math.trunc(this.n); } catch { return 'x'; } }
      if (this.k === 6) { try { this.d?.toISOString(); return 'ok'; } catch { return 'x'; } }
      if (this.k === 7) { try { this.n?.toFixed(this.digits); return 'ok'; } catch { return 'x'; } }
      try { this.n?.toFixed(101); return 'ok'; } catch { return 'x'; }
    }`,
      reasons: [
        [
          'try-catch',
          "try { return new Date(this.d ?? 0).getTime(); } catch { return 'x'; }",
        ],
        ['try-catch', "try { return Date.UTC(this.n); } catch { return 'x'; }"],
        [
          'try-catch',
          "try { return isNaN(this.n ?? 0); } catch { return 'x'; }",
        ],
        ['try-catch', "try { return isFinite(this.n); } catch { return 'x'; }"],
        [
          'try-catch',
          "try { return Math.trunc(this.n); } catch { return 'x'; }",
        ],
        [
          'try-catch',
          "try { this.d?.toISOString(); return 'ok'; } catch { return 'x'; }",
        ],
        [
          'try-catch',
          "try { this.n?.toFixed(this.digits); return 'ok'; } catch { return 'x'; }",
        ],
        [
          'try-catch',
          "try { this.n?.toFixed(101); return 'ok'; } catch { return 'x'; }",
        ],
      ],
    },
  'Number.isNaN of a number converted from undefined, through a list method or a spread':
    {
      source: `function() {
      const list = this.items.map((i) => i.n * 1);
      return [
        Number.isNaN([...list][0]),
        Number.isNaN([1, ...list][1]),
        Number.isNaN(this.items.flatMap((i) => [i.n * 2])[0]),
        Number.isNaN(list.find((n) => n !== 1)),
        Number.isNaN([...list].sort()[2]),
        Number.isNaN([...list].sort((a, b) => a - b)[3]),
        Number.isNaN([list].flat()[4]),
        list.some((m) => Number.isNaN(m)),
        Number.isNaN([...this.items][0]),
        this.items.some((p) => Number.isNaN(p.n)),
      ];
    }`,
      reasons: [
        ['nullable-argument', '[...list][0]'],
        ['nullable-argument', '[1, ...list][1]'],
        ['nullable-argument', 'this.items.flatMap((i) => [i.n * 2])[0]'],
        ['nullable-argument', 'list.find((n) => n !== 1)'],
        ['nullable-argument', '[...list].sort()[2]'],
        ['nullable-argument', '[...list].sort((a, b) => a - b)[3]'],
        ['nullable-argument', '[list].flat()[4]'],
        ['nullable-argument', 'm'],
      ],
    },
  '=== between two dates, which JavaScript compares by identity': {
    source: 'function() { return new Date(this.a) === new Date(this.b); }',
    reasons: [
      ['equality-without-literal', 'new Date(this.a) === new Date(this.b)'],
    ],
  },
  '=== with a slice, a split or a length, which may be a list or an object': {
    source:
      'function() { return [this.a?.slice(1) === this.b, this.a?.split(1) === this.b, this.a?.length === this.b]; }',
    reasons: [
      ['equality-without-literal', 'this.a?.slice(1) === this.b'],
      ['equality-without-literal', 'this.a?.split(1) === this.b'],
      ['equality-without-literal', 'this.a?.length === this.b'],
    ],
  },
  '=== with what find gives, or a list the body builds': {
    source:
      'function() { return [this.a?.find((x) => x.ok) === this.b, [...(this.a ?? [])] === this.a?.flat()]; }',
    reasons: [
      ['equality-without-literal', 'this.a?.find((x) => x.ok) === this.b'],
      ['equality-without-literal', '[...(this.a ?? [])] === this.a?.flat()'],
    ],
  },
  'a try with a spread of null, or a list method that throws for some values': {
    source: `function() {
      if (this.k === 1) { try { [...this.a]; return 'ok'; } catch { return 'x'; } }
      if (this.k === 2) { try { return [0, ...this.a]; } catch { return 'x'; } }
      if (this.k === 3) { try { return [...(this.a ?? [])].sort((p, q) => p - q); } catch { return 'x'; } }
      if (this.k === 4) { try { return [...(this.a ?? [])].sort((p, q) => p.localeCompare(q)); } catch { return 'x'; } }
      if (this.k === 5) { try { return this.a?.flat(this.n ?? 1); } catch { return 'x'; } }
      try { return this.a?.indexOf('b', this.n); } catch { return 'x'; }
    }`,
    reasons: [
      ['try-catch', "try { [...this.a]; return 'ok'; } catch { return 'x'; }"],
      ['try-catch', "try { return [0, ...this.a]; } catch { return 'x'; }"],
      [
        'try-catch',
        "try { return [...(this.a ?? [])].sort((p, q) => p - q); } catch { return 'x'; }",
      ],
      [
        'try-catch',
        "try { return [...(this.a ?? [])].sort((p, q) => p.localeCompare(q)); } catch { return 'x'; }",
      ],
      [
        'try-catch',
        "try { return this.a?.flat(this.n ?? 1); } catch { return 'x'; }",
      ],
      [
        'try-catch',
        "try { return this.a?.indexOf('b', this.n); } catch { return 'x'; }",
      ],
    ],
  },
  'a try that can throw, whose fallback is not text or whose result is not the field':
    {
      source:
        "function() { if (this.k) { try { return this.a.b; } catch { return 0; } } return this.xs.map((x) => { try { return x.n; } catch { return 'x'; } }); }",
      reasons: [
        ['try-catch', 'try { return this.a.b; } catch { return 0; }'],
        ['try-catch', "try { return x.n; } catch { return 'x'; }"],
      ],
    },
  'a catch that does more than return a value, or a finally': {
    source:
      'function() { if (this.a) { try { return 1; } catch {} } if (this.b) { try { return 1; } catch { if (this.c) return 2; return 3; } } try { return 1; } catch { return 2; } finally { this.d; } }',
    reasons: [
      ['try-catch', 'try { return 1; } catch {}'],
      [
        'try-catch',
        'try { return 1; } catch { if (this.c) return 2; return 3; }',
      ],
      [
        'try-catch',
        'try { return 1; } catch { return 2; } finally { this.d; }',
      ],
    ],
  },
  '=== between names of list patterns, whose nulls may differ': {
    source:
      'function() { const [a] = this.xs, [b] = this.ys; return a === b; }',
    reasons: [['equality-without-literal', 'a === b']],
  },
  'an async callback, a default and a nested list pattern': {
    source:
      'function() { return this.a.map(async (x) => x).map((x = 1) => x).map(([[x]]) => x); }',
    reasons: [
      ['async-or-generator', 'async (x) => x'],
      ['destructuring', 'x = 1'],
      ['destructuring', '[x]'],
    ],
  },
  "the card's class, other than to read its display name": {
    source:
      'function() { const type = this.constructor; const { displayName } = this.constructor; return [type.displayName, displayName, this.constructor.name, this.constructor[this.key], titleOf(this.constructor), titleOf(this)]; }',
    reasons: [
      ['this-escape', 'this.constructor'],
      ['this-escape', 'this.constructor'],
      ['this-escape', 'this.constructor'],
      ['this-escape', 'this.constructor'],
      ['computed-member', 'this.key'],
      ['helper-call', 'titleOf(this.constructor)'],
      ['this-escape', 'this.constructor'],
      ['helper-call', 'titleOf(this)'],
      ['this-escape', 'this'],
    ],
  },
  "the class of a value the card holds, and a call to the class's name": {
    source:
      'function() { return [this.a.constructor.displayName, this.constructor.displayName()]; }',
    reasons: [
      ['builtin-property', 'constructor'],
      ['method-call', 'this.constructor.displayName()'],
      ['this-escape', 'this.constructor'],
    ],
  },
  "a type name through a function callback's this, which is not the card": {
    source:
      'function() { return this.a.map(function () { return this.constructor.displayName; }); }',
    reasons: [['this-escape', 'this.constructor']],
  },
  "a type name through an arrow function's this, which is not the card": {
    source: '() => this.constructor.displayName',
    reasons: [['this-escape', 'this.constructor']],
  },
  'a typeof test that undefined and null answer differently': {
    source:
      "function() { return [typeof this.a === 'undefined', 'object' !== typeof this.b]; }",
    reasons: [
      ['unsupported-operator', 'typeof this.a'],
      ['unsupported-operator', 'typeof this.b'],
    ],
  },
  'typeof used as a value': {
    source:
      "function() { const type = typeof this.a; switch (typeof this.b) { case 'string': return type; } return typeof this.c === typeof this.d; }",
    reasons: [
      ['unsupported-operator', 'typeof this.a'],
      ['unsupported-operator', 'typeof this.b'],
      ['equality-without-literal', 'typeof this.c === typeof this.d'],
      ['unsupported-operator', 'typeof this.c'],
      ['unsupported-operator', 'typeof this.d'],
    ],
  },
  'a typeof test for a type no field holds, or with ==': {
    source:
      "function() { return [typeof this.a === 'function', typeof this.b === 'date', typeof this.c == 'string']; }",
    reasons: [
      ['unsupported-operator', 'typeof this.a'],
      ['unsupported-operator', 'typeof this.b'],
      ['loose-equality', "typeof this.c == 'string'"],
      ['unsupported-operator', 'typeof this.c'],
    ],
  },
  'a type test of something the translator rejects': {
    source:
      "function() { return [typeof find(this.a) === 'string', this instanceof Date]; }",
    reasons: [
      ['helper-call', 'find(this.a)'],
      ['this-escape', 'this'],
    ],
  },
  'instanceof any other class': {
    source:
      'function() { return [this.a instanceof Array, this.b instanceof Money]; }',
    reasons: [
      ['unsupported-operator', 'this.a instanceof Array'],
      ['unsupported-builtin', 'Array'],
      ['unsupported-operator', 'this.b instanceof Money'],
      ['free-variable', 'Money'],
    ],
  },
  'instanceof a Date the body declares': {
    source:
      'function() { const Date = this.type; return this.a instanceof Date; }',
    reasons: [['unsupported-operator', 'this.a instanceof Date']],
  },
  'unary plus, which refuses a bigint where Number() converts one': {
    source: 'function() { return +this.a; }',
    reasons: [['unsupported-operator', '+this.a']],
  },
  'exponentiation, which keeps a bigint where Math.pow refuses one': {
    source: 'function() { return this.a ** 2; }',
    reasons: [['unsupported-operator', 'this.a ** 2']],
  },
  'a loop that returns, counts, or goes over the keys of an object': {
    source:
      'function() { for (const x of this.xs) { if (x.ok) return x.n; } let n = 0; for (let i = 0; i < 3; i++) { n += i; } for (const k in this.o) { n += 1; } return n; }',
    reasons: [
      ['loop', 'return x.n;'],
      ['loop', 'for (let i = 0; i < 3; i++) { n += i; }'],
      ['loop', 'for (const k in this.o) { n += 1; }'],
    ],
  },
  'a push that another name for the list would show': {
    source:
      'function() { const a = []; const b = a; a.push(1); const c = []; const rows = [c]; c.push(2); return [b, rows]; }',
    reasons: [
      ['mutation', 'a.push(1)'],
      ['mutation', 'c.push(2)'],
    ],
  },
  'a push onto a list an earlier item of the loop gave away': {
    source:
      'function() { const row = []; const rows = []; for (const x of this.xs) { row.push(x.n); rows.push(row); } return rows; }',
    reasons: [['mutation', 'row.push(x.n)']],
  },
  'a push onto the list being looped over': {
    source:
      'function() { const a = [1]; for (const x of a) { a.push(x); } return a; }',
    reasons: [['mutation', 'a.push(x)']],
  },
  'a push onto a list the card holds': {
    source:
      'function() { const a = this.xs; a.push(1); this.ys.push(2); return a; }',
    reasons: [
      ['mutation', 'a.push(1)'],
      ['mutation', 'this.ys.push(2)'],
    ],
  },
  'a push whose result is read, or in a callback': {
    source:
      'function() { const a = []; const n = a.push(1); this.xs.map((x) => a.push(x)); return n; }',
    reasons: [
      ['method-call', 'a.push(1)'],
      ['method-call', 'a.push(x)'],
    ],
  },
  'a callback that changes a variable outside it': {
    source:
      'function() { let n = 0; return this.xs.map((x) => { n += x; return n; }); }',
    reasons: [['mutation', 'n += x']],
  },
  'an increment of a value that may be text or a bigint': {
    source: 'function() { let n = this.n; n++; return n; }',
    reasons: [['mutation', 'n++']],
  },
  'a constant assigned again': {
    source: 'function() { const n = 1; n = 2; return n; }',
    reasons: [['mutation', 'n = 2']],
  },
  'a total that starts undefined': {
    source:
      'function() { let n; for (const x of this.xs) { n += x; } return n; }',
    reasons: [['unassigned-variable', 'n']],
  },
  'an undefined the body names, or copies from a variable': {
    source:
      'function() { let m; let n = 1; n = undefined; const o = this.a ? undefined : 2; const p = m; return [n + 1, o + 1, `${p}`]; }',
    reasons: [
      ['unassigned-variable', 'n'],
      ['unassigned-variable', 'o'],
      ['unassigned-variable', 'p'],
    ],
  },
  'an undefined a later item of a loop assigns': {
    source:
      'function() { let n = 1; for (const x of this.xs) { n = undefined; } return n + 1; }',
    reasons: [['unassigned-variable', 'n']],
  },
  'a reduce that starts from an unassigned variable': {
    source:
      'function() { let t; for (const x of this.xs) t = x.n; return [1, 2].reduce((sum, x) => sum + x, t); }',
    reasons: [['unassigned-variable', 't']],
  },
  'a list element or a push that may be unassigned': {
    source:
      'function() { let n; const out = []; for (const x of this.xs) { out.push(n); n = x.n; } return [out, [n]]; }',
    reasons: [
      ['unassigned-variable', 'n'],
      ['unassigned-variable', 'n'],
    ],
  },
  'a callback whose result may be unassigned': {
    source:
      'function() { let n; for (const x of this.xs) n = x.n; return [this.ys.map((y) => n), this.ys.reduce((sum, y) => { return n; }, 0)]; }',
    reasons: [
      ['unassigned-variable', 'n'],
      ['unassigned-variable', 'n'],
    ],
  },
  'an unassigned variable beside a spread, or from a callback whose value is kept':
    {
      source:
        'function() { let n; for (const x of this.xs) n = x.n; return [[...this.ys, n], this.ys.find((y) => n), this.ys.flatMap((y) => n), [...this.ys].sort((a, b) => (a ?? n) - (b ?? n))]; }',
      reasons: [
        ['unassigned-variable', 'n'],
        ['unassigned-variable', 'n'],
        ['unassigned-variable', 'a ?? n'],
        ['unassigned-variable', 'b ?? n'],
      ],
    },
  'a constant that may be undefined, converted where its test failed': {
    source:
      'function() { const v = this.n ? 1 : undefined; return [v ? 0 : v + 1, v || v + 2, !v ? v + 3 : 0]; }',
    reasons: [
      ['unassigned-variable', 'v'],
      ['unassigned-variable', 'v'],
      ['unassigned-variable', 'v'],
    ],
  },
  'a string method argument that may be unassigned, but for a position': {
    source:
      "function() { let s; return [this.b.includes(s), this.b.replace('-', s), this.b.endsWith(undefined), this.b.slice(s)]; }",
    reasons: [
      ['unassigned-variable', 's'],
      ['unassigned-variable', 's'],
      ['unassigned-variable', 'undefined'],
    ],
  },
  'a push onto a new list that may be null, and a sort of a built list': {
    source:
      'function() { const a = this.xs?.slice(); a.push(1); const b = [2, 1]; b.sort(); return [a, b]; }',
    reasons: [
      ['mutation', 'a.push(1)'],
      ['mutation', 'b.sort()'],
    ],
  },
  'a reverse of a list the card holds, or one with a name': {
    source:
      'function() { const a = [1, 2]; return [this.xs.reverse(), a.reverse(), this.xs?.reverse()]; }',
    reasons: [
      ['mutation', 'this.xs.reverse()'],
      ['mutation', 'a.reverse()'],
      ['mutation', 'this.xs?.reverse()'],
    ],
  },
  'an unassigned element that a callback reads, or a later filter drops': {
    source:
      'function() { let n; if (this.a) n = 1; const all = [n]; return [[n].filter((x) => x !== 0), all.filter(Boolean)]; }',
    reasons: [
      ['unassigned-variable', 'n'],
      ['unassigned-variable', 'n'],
    ],
  },
  'a push through another name for a list': {
    source: 'function() { const a = [1]; const b = a; b.push(2); return a; }',
    reasons: [['mutation', 'b.push(2)']],
  },
  'a push through a name each item gives the same list': {
    source:
      'function() { const none = []; const rows = []; for (const x of this.xs) { const row = none; row.push(x.n); rows.push(row); } return rows; }',
    reasons: [['mutation', 'row.push(x.n)']],
  },
  'a push onto a list a callback was given': {
    source:
      'function() { const a = [1]; const b = a.map((x, i, l) => l); a.push(2); return b; }',
    reasons: [['mutation', 'a.push(2)']],
  },
  'a push onto a list a forEach callback was given': {
    source:
      'function() { const a = [1]; let b = null; a.forEach((x, i, l) => { b = l; }); a.push(2); return b; }',
    reasons: [['mutation', 'a.push(2)']],
  },
  'a push onto a list only the first item owns': {
    source:
      'function() { let a = []; const rows = []; for (const x of this.xs) { a.push(x.n); rows.push(a); a = this.ys; } return rows; }',
    reasons: [['mutation', 'a.push(x.n)']],
  },
  'an increment of a counter an earlier item made text': {
    source:
      'function() { let n = 0; const out = []; for (const x of this.xs) { n++; out.push(n); n = x.s; } return out; }',
    reasons: [['mutation', 'n++']],
  },
  'an increment of a counter that is text two items later': {
    source:
      'function() { let n = 0, next = 0; const out = []; for (const x of this.xs) { n++; out.push(n); n = next; next = x.s; } return out; }',
    reasons: [['mutation', 'n++']],
  },
};

// A rejected node's children are still translated, so the backlog sees
// everything a body needs, in source order.
const reportsEveryReason: Record<
  string,
  { source: string; reasons: string[][] }
> = {
  'inside a template literal': {
    source:
      'function() { return `${formatDate(this.d)} ${this.price.toPrecision(2)}`; }',
    reasons: [
      ['helper-call', 'formatDate(this.d)'],
      ['method-call', 'this.price.toPrecision(2)'],
    ],
  },
  'inside a builtin property read': {
    source: 'function() { return find(this.items).constructor; }',
    reasons: [
      ['helper-call', 'find(this.items)'],
      ['builtin-property', 'constructor'],
    ],
  },
  'inside a list method and its callback': {
    source:
      'function() { return lookup(this.a).map((x) => format(x.name)).join(SEPARATOR); }',
    reasons: [
      ['helper-call', 'lookup(this.a)'],
      ['helper-call', 'format(x.name)'],
      ['free-variable', 'SEPARATOR'],
    ],
  },
  "in a method the translator doesn't map, and its callback": {
    source: 'function() { return this.items.findIndex((i) => i.ok); }',
    reasons: [
      ['method-call', 'this.items.findIndex((i) => i.ok)'],
      ['callback', '(i) => i.ok'],
    ],
  },
  "in a helper's arguments": {
    source: 'function() { return formatTitle(TAX_RATE, new Date()); }',
    reasons: [
      ['helper-call', 'formatTitle(TAX_RATE, new Date())'],
      ['free-variable', 'TAX_RATE'],
      ['reads-clock', 'new Date()'],
    ],
  },
  'inside an array literal': {
    source: 'function() { return [helper(this.a), this.b.normalize()]; }',
    reasons: [
      ['helper-call', 'helper(this.a)'],
      ['method-call', 'this.b.normalize()'],
    ],
  },
  "inside a loop, whose own variable and break aren't reasons": {
    source:
      'function() { let i = this.k; while (i < this.n) { i++; if (lookup(i)) { break; } } return i; }',
    reasons: [
      ['loop', 'while (i < this.n) { i++; if (lookup(i)) { break; } }'],
      ['mutation', 'i++'],
      ['helper-call', 'lookup(i)'],
    ],
  },
  'inside a try': {
    source:
      'function() { try { return parse(this.a.b); } catch (e) { return e.message; } }',
    reasons: [
      [
        'try-catch',
        'try { return parse(this.a.b); } catch (e) { return e.message; }',
      ],
      ['helper-call', 'parse(this.a.b)'],
    ],
  },
  "with a loop's and a catch's destructured names bound": {
    source:
      'function() { let t = 0; for (const [k, [v]] of this.m) { t += v; } try { return t + this.a.b; } catch ({ message, ...rest }) { return rest; } }',
    reasons: [
      ['destructuring', '[v]'],
      [
        'try-catch',
        'try { return t + this.a.b; } catch ({ message, ...rest }) { return rest; }',
      ],
    ],
  },
  'in list patterns with a default, a rest and a nested pattern': {
    source:
      'function() { const [a, b = 2, ...c] = this.xs; let [[d], { e }] = this.ys; const [f] = this; return [a, b, c, d, e, f]; }',
    reasons: [
      ['destructuring', 'b = 2'],
      ['destructuring', '...c'],
      ['destructuring', '[d]'],
      ['destructuring', '{ e }'],
      ['this-escape', 'this'],
    ],
  },
  "with a list pattern's name read before it is declared": {
    source:
      'function() { const y = this.a; { const z = y; const [y] = this.xs; return z; } }',
    reasons: [['free-variable', 'y']],
  },
  'after a rejected destructuring, whose names stay bound': {
    source: 'function() { const { a = 1 } = this; return a; }',
    reasons: [['destructuring', 'a = 1']],
  },
};

for (let [name, { source, reasons }] of Object.entries(reportsEveryReason)) {
  mustReject[`a body with reasons ${name}`] = { source, reasons };
}

for (let [name, { source, reasons }] of Object.entries(mustReject)) {
  tests[`rejects ${name}`] = async (assert) => {
    let result = translateComputeVia(source);
    assert.deepEqual(
      result.status === 'rejected'
        ? result.reasons.map(({ code, span }) => [
            code,
            source.slice(span.start, span.end),
          ])
        : result,
      reasons,
    );
  };
}

tests['a rejected body reports every reason it holds'] = async (assert) => {
  let source = `computeVia (this: Invoice) {
    const rate = TAX_RATE;
    return roundCurrency(this.subtotal * rate) + this.items.at(0);
  }`;
  let result = translateComputeVia(source);
  assert.strictEqual(result.status, 'rejected');
  if (result.status === 'rejected') {
    assert.deepEqual(
      result.reasons.map(({ code, span }) => [
        code,
        source.slice(span.start, span.end),
      ]),
      [
        ['free-variable', 'TAX_RATE'],
        ['helper-call', 'roundCurrency(this.subtotal * rate)'],
        ['method-call', 'this.items.at(0)'],
      ],
      'each reason, with a span into the source as given, a method included',
    );
  }
};

tests['an expression too deep to translate is too-large'] = async (assert) => {
  let source = `function() { return ${Array(2000).fill('this.a').join(' + ')}; }`;
  let result = translateComputeVia(source);
  assert.deepEqual(
    result.status === 'rejected'
      ? result.reasons.map((reason) => reason.code)
      : result,
    ['too-large'],
  );
};

tests["an arrow function's this is not the card"] = async (assert) => {
  let source = '() => this.title';
  let result = translateComputeVia(source);
  assert.deepEqual(
    result.status === 'rejected'
      ? result.reasons.map(({ code, span }) => [
          code,
          source.slice(span.start, span.end),
        ])
      : result,
    [['this-escape', 'this.title']],
  );
};

export default tests;
