// Static formula analysis suite.
//
// `analyzeBxlFormula` answers what a formula reads and calls, and why it can't
// be a computed field, without running it. Each case names the field paths a
// person reading the formula would list.

import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import {
  analyzeBxlFormula,
  bxl,
  fx,
  jq,
  type BxlFormulaSource,
  type ReadableSchema,
} from '../../src/index.ts';
import { halve } from './fixtures/cycle-a-helpers.ts';
import { double } from './fixtures/cycle-b-helpers.ts';
import { clampMin, fee, netOf, netWithFee } from './fixtures/money-helpers.ts';

let pass = 0;
let fail = 0;
const failures: string[] = [];

function check(name: string, fn: () => void) {
  try {
    fn();
    pass++;
  } catch (error) {
    fail++;
    failures.push(`  ${name}\n    ${(error as Error).message}`);
  }
}

const HELPERS = {
  netOf: { mode: 'fx', source: netOf.source },
  clampMin: { mode: 'fx', source: clampMin.source },
  fee: { mode: 'fx', source: fee.source },
  netWithFee: { mode: 'jq', source: netWithFee.source },
  halve: { mode: 'fx', source: halve.source },
  double: { mode: 'fx', source: double.source },
} satisfies BxlFormulaSource['with'];

function helpers(...keys: (keyof typeof HELPERS)[]) {
  return Object.fromEntries(keys.map((key) => [key, HELPERS[key]]));
}

const tag = (source: string, rest: Partial<BxlFormulaSource> = {}) =>
  analyzeBxlFormula({ mode: 'tag', source, ...rest });
const fxMode = (source: string, rest: Partial<BxlFormulaSource> = {}) =>
  analyzeBxlFormula({ mode: 'fx', source, ...rest });
const jqMode = (source: string, rest: Partial<BxlFormulaSource> = {}) =>
  analyzeBxlFormula({ mode: 'jq', source, ...rest });

function violations(formula: BxlFormulaSource) {
  return analyzeBxlFormula(formula).violations.map(({ code, helper }) =>
    helper ? `${code} in ${helper}` : code,
  );
}

const INVOICE: ReadableSchema = {
  fields: [
    { key: 'subtotal', label: 'Net Amount' },
    { key: 'taxPct', label: 'Tax' },
    {
      key: 'client',
      label: 'Bill To',
      fields: [{ key: 'fullName', label: 'Name' }],
    },
    {
      key: 'lineItems',
      label: 'Line Items',
      item: {
        fields: [
          { key: 'unitPrice', label: 'Price' },
          { key: 'quantity', label: 'Qty' },
        ],
      },
    },
  ],
};

// ------------------------------------------------- modes and labels

check('the tag, fx and jq modes read the same fields', () => {
  const expected = ['price', 'quantity'];
  deepStrictEqual(tag('Price * Quantity').reads, expected);
  deepStrictEqual(fxMode('Price * Quantity').reads, expected);
  deepStrictEqual(jqMode('.price * .quantity').reads, expected);
});

check('labels resolve to field names, through links and lists', () => {
  const { reads, violations } = fxMode(
    'Bill To.Name + ": " + SUM("Line Items"[].Price) + Net Amount',
    { schema: INVOICE },
  );
  deepStrictEqual(violations, []);
  deepStrictEqual(reads, [
    'client.fullName',
    'lineItems',
    'lineItems.unitPrice',
    'subtotal',
  ]);
});

check('jq mode takes names as written, whatever the labels say', () => {
  deepStrictEqual(jqMode('.Tax', { schema: INVOICE }).reads, ['Tax']);
});

// ------------------------------------------------- what counts as a read

check('a path through links is one path', () => {
  deepStrictEqual(jqMode('.policy.holder.address.city').reads, [
    'policy.holder.address.city',
  ]);
});

check('a value tested on the way to a deeper field is read too', () => {
  deepStrictEqual(
    jqMode('if .policy then .policy.number else null end').reads,
    ['policy', 'policy.number'],
  );
});

check('both branches count', () => {
  deepStrictEqual(tag('IF(Rush; Express.Rate; Standard.Rate)').reads, [
    'express.rate',
    'rush',
    'standard.rate',
  ]);
});

check('variables, destructuring and objects lead back to fields', () => {
  deepStrictEqual(
    jqMode(
      '.customer as {name: $n, address: $a} | {n: $n, a: $a} | "\\(.n) \\(.a.city)"',
    ).reads,
    ['customer.address.city', 'customer.name'],
  );
});

check('row fields named by text are fields', () => {
  deepStrictEqual(tag('SUMIF_BY(Items; "status"; "amount"; "open")').reads, [
    'items',
    'items.amount',
    'items.status',
  ]);
});

check('a fold keeps its state apart from the rows', () => {
  deepStrictEqual(
    jqMode(
      'reduce .items[] as $i ({sum: 0, n: 0}; {sum: (.sum + $i.price), n: (.n + 1)}) | .sum / .n',
    ).reads,
    ['items', 'items.price'],
  );
});

check('text functions name no field of the text', () => {
  deepStrictEqual(jqMode('.title | index("x")').reads, ['title']);
  deepStrictEqual(jqMode('.title | indices("x")').reads, ['title']);
  deepStrictEqual(jqMode('.title | gsub("(?<a>x)"; .a)').reads, ['title']);
});

check('a value read whole is reported as whole', () => {
  const whole = jqMode('.address | tojson');
  deepStrictEqual(whole.reads, ['address']);
  deepStrictEqual(whole.wholeReads, ['address']);
  deepStrictEqual(jqMode('tojson').wholeReads, ['']);
  deepStrictEqual(jqMode('.address.city').wholeReads, []);
});

check('map_values copies all of what it writes back', () => {
  const { reads, wholeReads } = jqMode(
    '.items | map_values(select(.price > 1))',
  );
  deepStrictEqual(reads, ['items', 'items.price']);
  deepStrictEqual(wholeReads, ['items']);
});

check('a formula that returns the card reads the card', () => {
  deepStrictEqual(jqMode('select(.active)').reads, ['', 'active']);
});

check('flatten leaves the elements it lifts unread', () => {
  const { reads, wholeReads } = jqMode(
    '.sections | map(.items) | flatten | map(.price)',
  );
  deepStrictEqual(reads, [
    'sections',
    'sections.items',
    'sections.items.price',
  ]);
  deepStrictEqual(wholeReads, []);
});

check('walking up a link repeats its fields and reads nothing whole', () => {
  const { reads, wholeReads } = jqMode(
    '[.category | recurse(.parent) | .name]',
  );
  deepStrictEqual(reads.slice(0, 2), ['category.name', 'category.parent.name']);
  deepStrictEqual(wholeReads, []);
});

check('an entry gives no name to a field it may not have', () => {
  deepStrictEqual(jqMode('.pairs | from_entries').reads, ['pairs']);
  const rebuilt = jqMode(
    '.rates | to_entries | map({key, value: .value.pct}) | from_entries',
  );
  deepStrictEqual(rebuilt.violations, []);
  strictEqual(rebuilt.reads.join(), 'rates,rates.pct');
});

check('taking unnamed entries is not a whole read', () => {
  const { wholeReads, elementReads } = jqMode('.items | map(.price)');
  deepStrictEqual(wholeReads, []);
  deepStrictEqual(elementReads, ['items']);
});

check('a returned value is told apart from a tested one', () => {
  const returned = (source: string) => jqMode(source).returnedReads;
  deepStrictEqual(returned('.policy'), ['policy']);
  deepStrictEqual(returned('.policy != null'), []);
  deepStrictEqual(returned('[.claims[] | select(.open)]'), ['claims']);
  deepStrictEqual(returned('[.claims[] | select(.open)] | length'), []);
  deepStrictEqual(returned('{who: .holder, n: (.claims | length)}'), [
    'holder',
  ]);
  deepStrictEqual(returned('select(.active)'), ['']);
});

check('a range of a list leads to its elements', () => {
  const literal = jqMode('.items[{start: 0, end: 2}] | first | .price');
  deepStrictEqual(literal.reads, ['items', 'items.price']);
  deepStrictEqual(literal.wholeReads, []);
  deepStrictEqual(jqMode('.items[.page][0].price').wholeReads, [
    'items',
    'page',
  ]);
});

check('the length of a list, or a search of it, reads no element', () => {
  for (const source of [
    'js_length(.items)',
    'js_length(js_slice(.items; 0; 3))',
    'js_includes(.items; "a")',
    'js_index_of(.items; "a")',
  ]) {
    const { reads, wholeReads, elementReads } = jqMode(source);
    deepStrictEqual(reads, ['items'], source);
    deepStrictEqual(wholeReads, [], source);
    // An object's own `length` field is reached this way, by its type.
    deepStrictEqual(elementReads, ['items'], source);
  }
});

check('a test of a type reads nothing inside the value', () => {
  for (const source of ['js_is_date(.items)', 'js_typeof(.items)']) {
    const { reads, wholeReads, elementReads } = jqMode(source);
    deepStrictEqual(reads, ['items'], source);
    deepStrictEqual(wholeReads, [], source);
    deepStrictEqual(elementReads, [], source);
  }
});

check("an object's own length field leads to what it holds", () => {
  for (const source of [
    'js_length({length: .account}).balance',
    'js_length(if .open then {length: .account} else .tags end).balance',
  ]) {
    ok(jqMode(source).reads.includes('account.balance'), source);
  }
});

check("a translated slice leads to its list's elements", () => {
  const { reads, wholeReads } = jqMode(
    '[js_slice(.items; .from; 3)[] as $item | $item.price]',
  );
  deepStrictEqual(reads, ['from', 'items', 'items.price']);
  deepStrictEqual(wholeReads, ['from']);
});

check('a translated index leads to the element it picks', () => {
  deepStrictEqual(jqMode('js_index(.items; 0) | .price').reads, [
    'items.price',
  ]);
  deepStrictEqual(
    jqMode(
      'js_index(js_sort(js_spread(.items); [.items[] | [.rank]]; "a - b"); 0) | .price',
    ).reads,
    ['items', 'items.price', 'items.rank'],
  );
  deepStrictEqual(
    jqMode(
      '(js_spread(.items)) as $list | js_index($list; 0) as $first | $first.price',
    ),
    jqMode('js_index(js_spread(.items); 0) | .price'),
  );
  // A key that isn't known still names one element, which isn't read whole.
  const atKey = jqMode('js_index(.items; .at) | .price');
  deepStrictEqual(atKey.reads, ['at', 'items', 'items.price']);
  deepStrictEqual(atKey.wholeReads, ['at']);
});

check("a translated loop leads to its list's elements", () => {
  // Each variable the loop changes is a key of its own, so an item one of
  // them holds doesn't make the others' reads.
  const { reads, wholeReads } = jqMode(
    '(reduce js_spread(.items)[] as $item ({n: 0, last: null}; . as {n: $n, last: $last} | {n: js_add($n; $item.price), last: $item})) as {n: $n, last: $last} | $last.name',
  );
  deepStrictEqual(reads, ['items', 'items.name', 'items.price']);
  deepStrictEqual(wholeReads, ['items.price']);
});

check("a translated spread, flat or sort leads to its list's elements", () => {
  for (const source of [
    '[js_spread(.items)[] as $item | $item.price]',
    '[js_flat([.items[]]; 1)[] as $item | $item.price]',
    '[js_flat([.orders[] as $order | $order.items]; 1)[] as $item | $item.price]',
  ]) {
    const { reads, wholeReads } = jqMode(source);
    const path = source.includes('orders') ? 'orders.items' : 'items';
    ok(reads.includes(`${path}.price`), source);
    deepStrictEqual(wholeReads, [], source);
  }
});

check('a sort by keys reads the keys, and one without reads it whole', () => {
  const byKey = jqMode(
    '[js_sort(.items; [.items[] as $a | [$a.rank]]; "a - b")[] as $item | $item.price]',
  );
  deepStrictEqual(byKey.reads, ['items', 'items.price', 'items.rank']);
  deepStrictEqual(byKey.wholeReads, ['items.rank']);
  deepStrictEqual(jqMode('js_sort(.items)').wholeReads, ['items']);
});

check('a list searched for in another reads it whole', () => {
  deepStrictEqual(jqMode('.items[.others]').wholeReads, ['items', 'others']);
  deepStrictEqual(jqMode('.items[[{sku: "a"}]]').wholeReads, ['items']);
});

check('an element at a computed number is not a whole read', () => {
  for (const source of [
    '.items | last | .price',
    '.items | .[length - 1] | .price',
    '.items | reverse | first | .price',
  ]) {
    const { reads, wholeReads } = jqMode(source);
    strictEqual(reads.includes('items.price'), true, source);
    deepStrictEqual(wholeReads, [], source);
  }
});

check('a field chosen by a computed name reads all of its owner', () => {
  deepStrictEqual(jqMode('.[.which]').wholeReads, ['', 'which']);
});

// ------------------------------------------------- helpers

check('a field reaches a helper through its parameters', () => {
  const { reads, calls, violations } = tag('netOf(Subtotal; Discount.Pct)', {
    with: helpers('netOf'),
  });
  deepStrictEqual(violations, []);
  deepStrictEqual(calls, ['netOf']);
  deepStrictEqual(reads, ['discount.pct', 'subtotal']);
});

check('a parameter is followed into the fields the helper takes of it', () => {
  const cityOf = { mode: 'jq', source: 'def cityOf(p): p.address.city;' };
  const place = { mode: 'jq', source: 'def place(who): who | cityOf(.);' };
  const { reads, helperCalls } = jqMode('place(.buyer), place(.seller)', {
    with: { place, cityOf } as BxlFormulaSource['with'],
  });
  deepStrictEqual(reads, ['buyer.address.city', 'seller.address.city']);
  deepStrictEqual(helperCalls, { cityOf: [], place: ['cityOf'] });
});

check('a parameter runs where the helper uses it, not on the card', () => {
  const each = { mode: 'jq', source: 'def each(f): .items | map(f);' } as const;
  deepStrictEqual(jqMode('each(.price)', { with: { each } }).reads, [
    'items',
    'items.price',
  ]);
});

check("a helper's own fields count", () => {
  const total = {
    mode: 'fx',
    source: 'def total(rate): Subtotal * rate;',
  } as const;
  deepStrictEqual(tag('total(TaxRate)', { with: { total } }).reads, [
    'subtotal',
    'taxRate',
  ]);
});

check('labels resolve inside fx helpers', () => {
  const taxed = {
    mode: 'fx',
    source: 'def taxed(x): x * Tax;',
  } as const;
  deepStrictEqual(
    fxMode('taxed(Net Amount)', { with: { taxed }, schema: INVOICE }).reads,
    ['subtotal', 'taxPct'],
  );
});

check('calls lists helpers reached through others, and only those', () => {
  const { calls, helperCalls } = tag('netWithFee(Subtotal; 10)', {
    with: helpers('netWithFee', 'clampMin', 'fee', 'netOf'),
  });
  deepStrictEqual(calls, ['fee', 'netOf', 'netWithFee']);
  deepStrictEqual(helperCalls.netWithFee, ['fee', 'netOf']);
  deepStrictEqual(helperCalls.clampMin, []);
});

check('a def in the formula hides a helper of its name', () => {
  const { calls, reads } = jqMode('def netOf(a; b): .other; netOf(.x; .y)', {
    with: helpers('netOf'),
  });
  deepStrictEqual(calls, []);
  deepStrictEqual(reads, ['other']);
});

// ------------------------------------------------- violations

const REFUSED: [string, BxlFormulaSource, string[]][] = [
  [
    'a helper that calls itself',
    {
      mode: 'jq',
      source: 'down(.n)',
      with: { down: { mode: 'jq', source: 'def down(x): down(x - 1);' } },
    },
    ['recursive-helper in down'],
  ],
  [
    'helpers that call each other',
    { mode: 'tag', source: 'halve(Price)', with: helpers('halve', 'double') },
    ['recursive-helper in double'],
  ],
  [
    'a recursive def in the formula',
    { mode: 'jq', source: 'def f: f; f' },
    ['derive-def-recursive'],
  ],
  [
    'a recursive def inside a helper',
    {
      mode: 'jq',
      source: 'h',
      with: { h: { mode: 'jq', source: 'def h: def f: f; f;' } },
    },
    ['derive-def-recursive in h'],
  ],
  [
    'a banned function in the formula',
    { mode: 'tag', source: 'YEAR(NOW()) - Year' },
    ['derive-call-banned'],
  ],
  [
    'a banned function in a helper another helper reaches',
    {
      mode: 'jq',
      source: 'age(.born)',
      with: {
        age: { mode: 'jq', source: 'def age(d): current - d;' },
        current: { mode: 'fx', source: 'def current: NOW();' },
      },
    },
    ['derive-call-banned in current'],
  ],
  [
    'a banned form',
    { mode: 'jq', source: '.price = 2' },
    ['derive-assignment-banned'],
  ],
  [
    'a helper the formula never passed',
    { mode: 'tag', source: 'netOf(Subtotal; 10)' },
    ['unknown-helper'],
  ],
  [
    'a helper another helper needs',
    {
      mode: 'tag',
      source: 'netWithFee(Subtotal; 10)',
      with: helpers('netWithFee', 'fee'),
    },
    ['unknown-helper in netWithFee'],
  ],
  [
    'a key that differs from its def',
    { mode: 'jq', source: '.x', with: { net: HELPERS.netOf } },
    ['with-key-mismatch in net'],
  ],
  [
    'a helper that holds more than a def',
    {
      mode: 'jq',
      source: '.x',
      with: { h: { mode: 'jq', source: 'def h: 1; h' } },
    },
    ['helper-not-one-def in h'],
  ],
  [
    'a helper named like a builtin',
    {
      mode: 'jq',
      source: '.x',
      with: { sum: { mode: 'jq', source: 'def sum(a; b): a + b;' } },
    },
    ['helper-shadows-builtin in sum'],
  ],
  [
    'an fx helper named like a builtin',
    {
      mode: 'jq',
      source: '.x',
      with: { sum: { mode: 'fx', source: 'def sum(a; b): a + b;' } },
    },
    ['helper-shadows-builtin in sum'],
  ],
  [
    'a call to a helper that comes later, outside a cycle',
    {
      mode: 'jq',
      source: 'b',
      with: {
        a: { mode: 'jq', source: 'def a(x): def b: 1; def unused: b; x;' },
        b: { mode: 'jq', source: 'def b: a(1);' },
      },
    },
    ['unknown-helper in b'],
  ],
  [
    'a helper that does not parse',
    {
      mode: 'jq',
      source: '.x',
      with: { h: { mode: 'jq', source: 'def h: 1 +;' } },
    },
    ['bxl-syntax in h'],
  ],
  [
    'a formula that does not parse',
    { mode: 'jq', source: '.x |' },
    ['bxl-syntax'],
  ],
];

for (const [name, formula, expected] of REFUSED) {
  check(`refuses ${name}, as bxl() does`, () => {
    deepStrictEqual(violations(formula), expected);
    const literal = (mode: string, source: string) =>
      (mode === 'jq' ? jq : fx)({ raw: [source] } as never);
    // Without helpers, bxl() finds an unknown name only when it runs.
    if (formula.with || expected[0] !== 'unknown-helper') {
      throws(() =>
        bxl.with(
          Object.fromEntries(
            Object.entries(formula.with ?? {}).map(([key, helper]) => [
              key,
              literal(helper.mode, helper.source),
            ]),
          ),
        )(literal(formula.mode, formula.source)),
      );
    }
  });
}

check('every violation is reported, and reads survive a banned call', () => {
  const { reads, violations } = tag('NOW() - Start + mystery(Due)');
  deepStrictEqual(
    violations.map(({ code }) => code),
    ['derive-call-banned', 'unknown-helper'],
  );
  strictEqual(reads.includes('start') && reads.includes('due'), true);
});

check('a formula that recurses is refused without being followed', () => {
  const { reads, calls } = tag('halve(Price)', {
    with: helpers('halve', 'double'),
  });
  deepStrictEqual(reads, []);
  deepStrictEqual(calls, ['double', 'halve']);
});

// The text each violation is about, as `code: text`, or the code alone for one
// with no place.
function places(formula: BxlFormulaSource) {
  return analyzeBxlFormula(formula).violations.map(({ code, helper, span }) => {
    const { source } = helper ? formula.with![helper] : formula;
    return span ? `${code}: ${source.slice(span.start, span.end)}` : code;
  });
}

const PLACED: [string, BxlFormulaSource, string[]][] = [
  [
    'each of several banned calls, however they are written',
    { mode: 'tag', source: 'YEAR(today()) - Year + YEAR(TODAY())' },
    ['derive-call-banned: today', 'derive-call-banned: TODAY'],
  ],
  [
    'an unknown name and not a field path that ends in it',
    { mode: 'tag', source: 'Order.fee + fee(Price)' },
    ['unknown-helper: fee'],
  ],
  [
    'a call inside a helper',
    {
      mode: 'tag',
      source: 'age(Born)',
      with: { age: { mode: 'jq', source: 'def age(d): now - d;' } },
    },
    ['derive-call-banned: now'],
  ],
  [
    'a banned form',
    { mode: 'jq', source: 'try (.raw | tonumber) catch 0' },
    ['derive-try-banned: try'],
  ],
  [
    'the token a jq formula stops parsing at',
    { mode: 'jq', source: '.a\n| .b ) 1' },
    ['bxl-syntax: )'],
  ],
  [
    'the bracket a readable formula leaves open',
    { mode: 'tag', source: 'Price * (Quantity' },
    ['bxl-syntax: ('],
  ],
  // The places below can't be told, and a wrong one is worse than none.
  [
    'a name that is also a key',
    { mode: 'jq', source: '{now: now}' },
    ['derive-call-banned'],
  ],
  [
    'a name inside a string',
    { mode: 'jq', source: '"\\(now)"' },
    ['derive-call-banned'],
  ],
  [
    'a name inside a string, beside a field with that name',
    { mode: 'tag', source: 'Today & " as of \\(TODAY())"' },
    ['derive-call-banned'],
  ],
  [
    'a formula that ends too soon',
    { mode: 'jq', source: '.x |' },
    ['bxl-syntax'],
  ],
  [
    'a readable formula that fails once compiled',
    { mode: 'tag', source: 'End + 1' },
    ['bxl-syntax'],
  ],
];

for (const [name, formula, expected] of PLACED) {
  check(`places ${name}`, () => deepStrictEqual(places(formula), expected));
}

const UNREAD: [string, BxlFormulaSource, string[]][] = [
  [
    'a call to it, whatever its arguments',
    { mode: 'tag', source: 'net + net(Price) + net(Price; 10)' },
    [],
  ],
  [
    'a helper that calls it',
    {
      mode: 'tag',
      source: 'total(Price)',
      with: { total: { mode: 'fx', source: 'def total(x): net(x) + 1;' } },
    },
    [],
  ],
  [
    'a call to a banned name it may have',
    { mode: 'jq', source: 'now', unreadHelpers: ['now'] },
    [],
  ],
  [
    'a call it would be refused for, as the Excel function of its name',
    { mode: 'tag', source: 'today(Born) + today()', unreadHelpers: ['today'] },
    [],
  ],
  [
    'a jq call that differs from it in case',
    { mode: 'jq', source: 'NOW', unreadHelpers: ['now'] },
    ['derive-call-banned'],
  ],
  // Each of these parses only when the helper takes parameters, or only when it
  // takes none.
  [
    'a name that parses only as a field',
    { mode: 'tag', source: 'Tags[net: 3]' },
    [],
  ],
  [
    'a name that parses only as a call',
    { mode: 'tag', source: 'End + 1', unreadHelpers: ['End'] },
    [],
  ],
  [
    'one of each',
    {
      mode: 'tag',
      source: 'Tags[net: 3] & End',
      unreadHelpers: ['End', 'net'],
    },
    [],
  ],
  [
    'a formula that parses neither way',
    { mode: 'tag', source: 'net(Price' },
    ['bxl-syntax'],
  ],
  [
    'what it does not explain',
    { mode: 'tag', source: 'net(NOW()) + fee(Price)' },
    ['derive-call-banned', 'unknown-helper'],
  ],
];

for (const [name, formula, expected] of UNREAD) {
  check(`with an unread helper, judges ${name}`, () =>
    deepStrictEqual(
      violations({ unreadHelpers: ['net'], ...formula }),
      expected,
    ),
  );
}

console.log(`BXL formula analysis: ${pass}/${pass + fail} cases passed`);
if (fail > 0) {
  console.log('Failures:');
  for (const f of failures) console.log(f);
  process.exit(1);
}
