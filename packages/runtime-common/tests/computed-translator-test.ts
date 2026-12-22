import { stripTypeScriptTypes } from 'node:module';

import { bxl, jq } from '@cardstack/bxl';

import type { SharedTests } from '../helpers/index.ts';
import {
  TRANSLATOR_REASONS,
  type TranslatorReasonCode,
} from '../translator/reasons.ts';
import { translateComputeVia } from '../translator/translate.ts';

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
}

const translates: Record<string, Translates> = {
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
};

// Each code is listed with a body that gives exactly that code, and the text
// each reason's span covers.
const rejects: Record<TranslatorReasonCode, { source: string; at: string }> = {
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
    source: 'function() { return this.constructor.displayName; }',
    at: 'this.constructor',
  },
  'computed-member': {
    source: 'function() { return this.items?.[this.index]; }',
    at: 'this.index',
  },
  'builtin-property': {
    source: 'function() { return this.items?.length ?? 0; }',
    at: 'length',
  },
  'method-call': {
    source: 'function() { return this.price.toFixed(2); }',
    at: 'this.price.toFixed(2)',
  },
  'helper-call': {
    source: 'function() { return roundCurrency(this.total); }',
    at: 'roundCurrency(this.total)',
  },
  'unsupported-builtin': {
    source: 'function() { return parseFloat(this.total); }',
    at: 'parseFloat(this.total)',
  },
  'free-variable': {
    source: 'function() { return this.rate * TAX_RATE; }',
    at: 'TAX_RATE',
  },
  'reads-clock': {
    source: 'function() { return new Date() > this.validUntil; }',
    at: 'new Date()',
  },
  'reads-random': {
    source: 'function() { return Math.floor(Math.random() * 6); }',
    at: 'Math.random()',
  },
  'template-literal': {
    source: 'function() { return `${this.first} ${this.last}`; }',
    at: '`${this.first} ${this.last}`',
  },
  'array-literal': {
    source: 'function() { return [this.a, this.b]; }',
    at: '[this.a, this.b]',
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
    source: "function() { return typeof this.value === 'string'; }",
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
  mutation: {
    source: 'function() { let total = 0; total += this.a; return total; }',
    at: 'total += this.a',
  },
  loop: {
    source:
      'function() { let n = 0; for (const item of this.items) {} return n; }',
    at: 'for (const item of this.items) {}',
  },
  'try-catch': {
    source:
      "function() { try { return this.name; } catch (e) { return 'Untitled'; } }",
    at: "try { return this.name; } catch (e) { return 'Untitled'; }",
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

// Runs the authored TypeScript body as JavaScript with `this` bound to the
// card's fields, and a `console` that prints nothing.
function runJavaScript(source: string, input: Record<string, unknown>) {
  let expression = /^\s*(async\s+)?(function|\()/.test(source)
    ? `(${source})`
    : `({ ${source} }).computeVia`;
  let fn = new Function(
    'console',
    `return ${stripTypeScriptTypes(expression)};`,
  )({ log() {} });
  return fn.call(structuredClone(input));
}

// The translation as a card would run it: the formula a `bxl(jq`…`)`
// computeVia holds, called on the card.
function runTranslation(source: string, input: Record<string, unknown>) {
  let strings = Object.assign([source], { raw: [source] });
  let computeVia = bxl(jq(strings), { memoize: false });
  return computeVia.call(structuredClone(input));
}

// BXL has no `undefined`: a body that returns nothing gives `null`.
function normalize(value: unknown) {
  return value === undefined ? null : value;
}

const tests: SharedTests<{}> = {};

for (let [name, fixture] of Object.entries(translates)) {
  tests[`translates ${name}`] = async (assert) => {
    let result = translateComputeVia(fixture.source);
    if (result.status !== 'translated') {
      assert.deepEqual(result.reasons, [], 'the body translates');
      return;
    }
    assert.strictEqual(result.formula.source, fixture.bxl, 'the translation');
    for (let input of fixture.inputs) {
      let expected = normalize(runJavaScript(fixture.source, input));
      let actual = normalize(runTranslation(result.formula.source, input));
      if (typeof expected === 'number' && Number.isNaN(expected)) {
        assert.true(
          Number.isNaN(actual),
          `NaN, as the JavaScript gives, for ${JSON.stringify(input)}`,
        );
      } else {
        assert.deepEqual(
          actual,
          expected,
          `the JavaScript's value for ${JSON.stringify(input)}`,
        );
      }
    }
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
  for (let [code, { source, at }] of Object.entries(rejects)) {
    let result = translateComputeVia(source);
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
      let { start, end } = result.reasons[0].span;
      assert.strictEqual(source.slice(start, end), at, `${code}: the span`);
    }
  }
};

// Bodies that look translatable but would give a different value, so each
// must be rejected, with the reasons and the text they point at.
const mustReject: Record<string, { source: string; reasons: string[][] }> = {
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
  'unary plus, which refuses a bigint where Number() converts one': {
    source: 'function() { return +this.a; }',
    reasons: [['unsupported-operator', '+this.a']],
  },
  'exponentiation, which keeps a bigint where Math.pow refuses one': {
    source: 'function() { return this.a ** 2; }',
    reasons: [['unsupported-operator', 'this.a ** 2']],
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
      'function() { return `${formatDate(this.d)} ${this.price.toFixed(2)}`; }',
    reasons: [
      ['template-literal', '`${formatDate(this.d)} ${this.price.toFixed(2)}`'],
      ['helper-call', 'formatDate(this.d)'],
      ['method-call', 'this.price.toFixed(2)'],
    ],
  },
  'inside a builtin property read': {
    source: 'function() { return this.items.filter((i) => i.ok).length; }',
    reasons: [
      ['method-call', 'this.items.filter((i) => i.ok)'],
      ['callback', '(i) => i.ok'],
      ['builtin-property', 'length'],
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
    source: 'function() { return [helper(this.a), this.b.trim()]; }',
    reasons: [
      ['array-literal', '[helper(this.a), this.b.trim()]'],
      ['helper-call', 'helper(this.a)'],
      ['method-call', 'this.b.trim()'],
    ],
  },
  "inside a loop, whose own variable and break aren't reasons": {
    source:
      'function() { let t = 0; for (const item of this.items) { if (item.ok) { t += lookup(item); } else { break; } } return t; }',
    reasons: [
      [
        'loop',
        'for (const item of this.items) { if (item.ok) { t += lookup(item); } else { break; } }',
      ],
      ['mutation', 't += lookup(item)'],
      ['helper-call', 'lookup(item)'],
    ],
  },
  'inside a try': {
    source:
      'function() { try { return parse(this.a); } catch (e) { return e.message; } }',
    reasons: [
      [
        'try-catch',
        'try { return parse(this.a); } catch (e) { return e.message; }',
      ],
      ['helper-call', 'parse(this.a)'],
    ],
  },
  "with a loop's and a catch's destructured names bound": {
    source:
      'function() { let t = 0; for (const [k, v] of this.m) { t += v; } try { return t; } catch ({ message, ...rest }) { return rest; } }',
    reasons: [
      ['loop', 'for (const [k, v] of this.m) { t += v; }'],
      ['mutation', 't += v'],
      [
        'try-catch',
        'try { return t; } catch ({ message, ...rest }) { return rest; }',
      ],
    ],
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
    return roundCurrency(this.subtotal * rate) + this.items.length;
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
        ['builtin-property', 'length'],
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
