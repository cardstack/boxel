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
    source: 'function() { return this.constructor.displayName; }',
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
  'array-literal': {
    source: 'function() { return [...this.a, this.b]; }',
    at: '[...this.a, this.b]',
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

// BXL has no `undefined`: a body or a callback that returns nothing gives
// `null`.
function normalize(value: unknown): unknown {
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
) {
  let urlOf = (name: string, extra = ''): string => {
    let js = stripTypeScriptTypes(modules[name] + extra).replace(
      /from '\.\/(\w+)'/g,
      (_, imported) => `from "${urlOf(imported)}"`,
    );
    return `data:text/javascript,${encodeURIComponent(js)}`;
  };
  let loaded = await import(
    urlOf('card', `\nexport const theComputeVia = ${source};`)
  );
  return loaded.theComputeVia.call(structuredClone(input));
}

// As a card would run it once the codemod commits it. `bxl.with` refuses a
// key that isn't its helper's `def` name.
function runWithHelpers(
  { formula, helpers }: ComputeViaTranslation & { status: 'translated' },
  input: Record<string, unknown>,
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
  return computeVia.call(structuredClone(input));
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
}

const translatesHelpers: Record<string, TranslatesHelpers> = {
  'a helper in the same module': {
    modules: {
      card: `function netOf(amount: number, pct: number) {
        return amount - (amount * pct) / 100;
      }`,
    },
    source: `function (this: Invoice) {
      return netOf(this.subtotal, this.discountPercent);
    }`,
    bxl: 'netOf(.subtotal; .discountPercent)',
    helpers: {
      netOf: {
        from: 'card netOf',
        bxl: 'def netOf($amount; $pct): js_sub($amount; js_div(js_mul($amount; $pct); 100));',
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
    bxl: 'netOf(.a; 3)',
    helpers: {
      netOf: {
        from: 'money netOf',
        bxl: 'def netOf($amount; $pct): js_sub($amount; $pct);',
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
    bxl: 'tag(.name; .n)',
    helpers: {
      tag: {
        from: 'text tag',
        bxl: 'def tag($name; $n): if js_truthy(isLarge($n)) then wrap($name) else $name end;',
        calls: ['isLarge', 'wrap'],
      },
      isLarge: {
        from: 'size isLarge',
        bxl: 'def isLarge($n): js_lt(9; $n);',
      },
      wrap: {
        from: 'text wrap',
        bxl: 'def wrap($s): "[\\(js_string($s))]";',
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
    bxl: 'twice(helper_default(third(.n)))',
    helpers: {
      twice: { from: 'math twice', bxl: 'def twice($n): js_mul($n; 2);' },
      helper_default: {
        from: 'half default',
        bxl: 'def helper_default($n): js_div($n; 2);',
      },
      third: { from: 'math third', bxl: 'def third($n): js_div($n; 3);' },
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
    bxl: 'js_add(js_add(js_add(js_add(pad(.s; "<"; ">"); pad(.s; "<"; "!")); pad(.s; if .l == null then "(" else .l end; ">")); pick("none"; null)); pick(1; 2))',
    helpers: {
      pad: {
        from: 'card pad',
        bxl: 'def pad($s; $left; $right): js_add(js_add($left; $s); $right);',
      },
      pick: {
        from: 'card pick',
        bxl: 'def pick($a; $b): if $b == null then $a else $b end;',
      },
    },
    inputs: [
      { s: 'x', l: '{' },
      { s: 'x', l: null },
    ],
  },
  'a helper that destructures a compound field and one with no parameters': {
    modules: {
      card: `function place({ city, country: c }: Address) { return city + ', ' + c; }
        function unit() { return 'km'; }`,
    },
    source: 'function () { return place(this.address) + unit(); }',
    bxl: 'js_add(place(.address); unit)',
    helpers: {
      place: {
        from: 'card place',
        bxl: `def place($value): $value.city as $city | $value.country as $c | js_add(js_add($city; ", "); $c);`,
      },
      unit: { from: 'card unit', bxl: 'def unit: "km";' },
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
    bxl: 'js_add(helper_fmt(.s); other(.s))',
    helpers: {
      helper_fmt: {
        from: 'text fmt',
        bxl: 'def helper_fmt($s): js_add($s; 1);',
      },
      other: { from: 'text other', bxl: 'def other($s): js_add($s; 2);' },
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
    bxl: 'js_add(js_add(if .ts == null then null else js_join([([.ts[] as $t | if js_truthy(isOpen($t)) then $t else empty end] | to_entries[]) as {key: $i, value: $t_2} | numbered($t_2; $i)]; "|") end; if .ts == null then null else reduce .ts[] as $t_3 (.start; . as $sum | plus($sum; $t_3)) end); if .ts == null then null else (. as $card | reduce .ts[] as $t_4 (0; . as $s | js_add($s; total($card.ts; $card.start)))) end)',
    helpers: {
      isOpen: { from: 'card isOpen', bxl: 'def isOpen($t): $t.open;' },
      numbered: {
        from: 'card numbered',
        bxl: 'def numbered($t; $i): js_add($i; $t.name);',
      },
      plus: {
        from: 'card plus',
        bxl: 'def plus($sum; $t): js_add($sum; $t.n);',
      },
      total: {
        from: 'card total',
        bxl: 'def total($list; $k): if $list == null then null else reduce $list[] as $t (0; . as $sum | js_add($sum; js_mul($t.n; $k))) end;',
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
  'a helper that a new export would let hide a re-exported one': {
    modules: {
      card: "import { twice } from './text'; import { fmt } from './text';",
      text: "export * from './other'; const fmt = (s) => s + 1; export const twice = (s) => fmt(fmt(s));",
      other: 'export const fmt = (s) => s + 2;',
    },
    source: 'function () { return twice(this.s) + fmt(this.s); }',
    bxl: 'js_add(twice(.s); fmt(.s))',
    helpers: {
      twice: {
        from: 'text twice',
        bxl: 'def twice($s): helper_fmt(helper_fmt($s));',
        calls: ['helper_fmt'],
      },
      helper_fmt: {
        from: 'text fmt',
        bxl: 'def helper_fmt($s): js_add($s; 1);',
      },
      fmt: { from: 'other fmt', bxl: 'def fmt($s): js_add($s; 2);' },
    },
    inputs: [{ s: 'x' }],
  },
  'values that are never null, given to a parameter with a default': {
    modules: { card: 'const plus = (n, m = 1) => n + m;' },
    source:
      'function () { return [plus(1, Number(this.a)), plus(1, this.a * 2), this.xs.map((x, i) => plus(x, i))]; }',
    bxl: '[plus(1; js_number(.a)), plus(1; js_mul(.a; 2)), if .xs == null then null else [(.xs | to_entries[]) as {key: $i, value: $x} | plus($x; $i)] end]',
    helpers: {
      plus: { from: 'card plus', bxl: 'def plus($n; $m): js_add($n; $m);' },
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
    bxl: '2 as $two | [plus(.a; 2), plus(.a; -2), plus(.a; if .b == null then 2 else .b end), plus(.a; if js_lt(2; .a) then 3 else 4 end), plus(.a; $two)]',
    helpers: {
      plus: { from: 'card plus', bxl: 'def plus($n; $m): js_add($n; $m);' },
    },
    inputs: [
      { a: 5, b: 0 },
      { a: 1, b: null },
    ],
  },
  'only the helpers whose results are used': {
    modules: {
      card: `const inner = (n) => n + 1;
        const outer = (n) => inner(n) * 2;
        const first = (n) => n;`,
    },
    source:
      'function () { outer(1); console.log(outer(2)); return first(this.n, outer(3)); }',
    bxl: 'first(.n)',
    helpers: { first: { from: 'card first', bxl: 'def first($n): $n;' } },
    inputs: [{ n: 4 }],
  },
  'a this annotation, which is not a parameter': {
    modules: {
      card: 'function minus(this: void, a: number, b = 2) { return a - b; }',
    },
    source: 'function () { return minus(this.n); }',
    bxl: 'minus(.n; 2)',
    helpers: {
      minus: { from: 'card minus', bxl: 'def minus($a; $b): js_sub($a; $b);' },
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
    bxl: 'js_add(tagOf(.k; "km"); "mine")',
    helpers: {
      tagOf: {
        from: 'labels tagOf',
        bxl: 'def tagOf($key; $unit): {"a": "A"} as $LABELS | js_add(((js_index($LABELS; $key)) as $value | if $value == null then $key else $value end); $unit);',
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
    bxl: '{"a": "A", "n": 2} as $T | [{"k": "a"}, {"k": "gone"}] as $ROWS | (js_index($T; .k)) as $found | [$found, if js_truthy($found) then "y" else "n" end, ($found == "A"), ($found == null), js_add(if js_truthy($found) then $found else 1 end; 1), js_add(((labelOf(.k)) as $value | if $value == null then "-" else $value end); "!"), js_length($found), [[[$ROWS[] as $r | js_index($T; $r.k)][] as $item | if js_truthy($item) then $item else empty end][] as $v_label | js_add($v_label; ".")], js_join([$found, "z"]; "/")]',
    helpers: {
      labelOf: {
        from: 'card labelOf',
        bxl: 'def labelOf($key): {"a": "A", "n": 2} as $T | js_index($T; $key);',
      },
    },
    inputs: [{ k: 'a' }, { k: 'n' }, { k: 'gone' }],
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
  "a helper's own this, rest and list parameters": {
    modules: {
      card: 'function own() { return this.a; } const rest = (...xs) => xs; const first = ([x]) => x;',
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
  'a list item passed to a default': {
    modules: { card: "const show = (s = '-') => s;" },
    source: 'function () { return this.xs.map(show); }',
    reasons: [['nullable-argument', 'show']],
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
      card: `const A = Object.freeze({ a: 1 }); const B = 60 * 60; const C = { a: B }; const D = { ...C };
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
        [T[this.k]].map(String), ROWS.map((row) => row.n * 2), [T[this.k]][0] + 1, this.s.slice(T[this.k])];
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
  'a constant list of objects searched with includes': {
    modules: { card: 'const ROWS = [{ a: 1 }];' },
    source: 'function () { return ROWS.includes(this.row); }',
    reasons: [['method-call', 'ROWS.includes(this.row)']],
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
      result.helpers,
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
      assert.deepEqual(
        normalize(runWithHelpers(result, input)),
        normalize(await runInModule(modules, source, input)),
        `the JavaScript's value for ${JSON.stringify(input)}`,
      );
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
  // `bxl.with` refuses these or a formula would run a builtin in their place,
  // except `constructor`, which only a plain object holds already.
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
    ['constructor', 'n'],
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
      [name === 'constructor' ? name : `helper_${name}`],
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
    [{ module: `${REALM}b`, name: 'fmt' }],
  );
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
    source: 'function() { return this.a.map(parseFloat).map(Math.round); }',
    reasons: [
      ['unsupported-builtin', 'parseFloat'],
      ['unsupported-builtin', 'Math.round'],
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
  'a function the body declares': {
    source: 'function() { return twice(this.a); function twice(n) {} }',
    reasons: [['helper-call', 'twice(this.a)']],
  },
  'an accumulator that is changed in place': {
    source:
      'function() { return this.a.reduce((seen, x) => { seen.push(x); seen[0] = x; return seen; }, []); }',
    reasons: [
      ['method-call', 'seen.push(x)'],
      ['mutation', 'seen[0] = x'],
    ],
  },
  'an async callback, a default and a list pattern': {
    source:
      'function() { return this.a.map(async (x) => x).map((x = 1) => x).map(([x]) => x); }',
    reasons: [
      ['async-or-generator', 'async (x) => x'],
      ['destructuring', 'x = 1'],
      ['destructuring', '[x]'],
    ],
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
      ['helper-call', 'formatDate(this.d)'],
      ['method-call', 'this.price.toFixed(2)'],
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
    source: 'function() { return this.items.find((i) => i.ok); }',
    reasons: [
      ['method-call', 'this.items.find((i) => i.ok)'],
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
