// Link evaluation suite.
//
// `createLinkedEvaluationPass` evaluates a computed field over cards held as
// stored data, reading linked cards through a host-supplied async reader.
// This suite drives it with an in-memory reader and pins:
//
//   - a formula reads through two links, and reads only the cards on the
//     path it follows;
//   - a missing target and a broken target both read as `null`;
//   - an evaluation error blanks only the field it happened in;
//   - a linked card's computed fields are evaluated on demand, and one memo
//     is shared by every card evaluated through the pass;
//   - a computed field that reaches the same card and field again is `null`
//     with the reason `computed-cycle`.

import { deepStrictEqual, rejects, strictEqual } from 'node:assert';
import {
  createLinkedEvaluationPass,
  type LinkedCardRead,
  type LinkedCardType,
  type LinkedStoredFields,
} from '../../src/index.ts';

let pass = 0;
let fail = 0;
const failures: string[] = [];

async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    pass++;
  } catch (error) {
    fail++;
    failures.push(`  ${name}\n    ${(error as Error).message.split('\n')[0]}`);
  }
}

// ------------------------------------------------------------------ Fixtures

const Country: LinkedCardType = {
  fields: {
    name: { type: 'contains' },
    label: {
      type: 'contains',
      computed: { mode: 'jq', source: '"Country: " + .name' },
    },
  },
};

const Customer: LinkedCardType = {
  fields: {
    name: { type: 'contains' },
    country: { type: 'linksTo' },
  },
};

const Invoice: LinkedCardType = {
  fields: {
    number: { type: 'contains' },
    customer: { type: 'linksTo' },
    customerCountry: {
      type: 'contains',
      computed: { mode: 'jq', source: '.customer.country.name' },
    },
    countryLabel: {
      type: 'contains',
      computed: { mode: 'jq', source: '.customer.country.label' },
    },
    customerName: {
      type: 'contains',
      computed: { mode: 'fx', source: 'UPPER(.customer.name)' },
    },
  },
};

// In-memory reader that records every id it is asked for.
function memoryReader(cards: Record<string, LinkedCardRead>) {
  const reads: string[] = [];
  return {
    reads,
    reader: {
      async read(id: string): Promise<LinkedCardRead> {
        reads.push(id);
        await Promise.resolve();
        return cards[id] ?? { status: 'not-found' };
      },
    },
  };
}

function found(type: LinkedCardType, fields: LinkedStoredFields) {
  return { status: 'found' as const, type, fields };
}

const usa = found(Country, { name: 'USA' });
const alice = found(Customer, { name: 'Alice', country: 'c/usa' });

// ------------------------------------------------------------------ Cases

await check('a formula reads through two links', async () => {
  const { reader, reads } = memoryReader({ 'c/alice': alice, 'c/usa': usa });
  const p = createLinkedEvaluationPass(reader);
  const result = await p.evaluateField(
    {
      id: 'i/1',
      type: Invoice,
      fields: { number: 1, customer: 'c/alice' },
    },
    'customerCountry',
  );
  strictEqual(result.value, 'USA');
  strictEqual(result.reason, undefined);
  deepStrictEqual(result.cardsRead.sort(), ['c/alice', 'c/usa']);
  deepStrictEqual(reads.sort(), ['c/alice', 'c/usa']);
});

await check('only the cards on the path read are loaded', async () => {
  const { reader, reads } = memoryReader({ 'c/alice': alice, 'c/usa': usa });
  const p = createLinkedEvaluationPass(reader);
  const result = await p.evaluateField(
    { id: 'i/1', type: Invoice, fields: { customer: 'c/alice' } },
    'customerName',
  );
  strictEqual(result.value, 'ALICE');
  // The formula never follows `country`, so the country is never read.
  deepStrictEqual(reads, ['c/alice']);
});

await check('a linked card computed field is evaluated on demand', async () => {
  const { reader } = memoryReader({ 'c/alice': alice, 'c/usa': usa });
  const p = createLinkedEvaluationPass(reader);
  const result = await p.evaluateField(
    { id: 'i/1', type: Invoice, fields: { customer: 'c/alice' } },
    'countryLabel',
  );
  strictEqual(result.value, 'Country: USA');
});

await check('a missing target reads as null', async () => {
  const { reader, reads } = memoryReader({ 'c/alice': alice });
  const p = createLinkedEvaluationPass(reader);
  const result = await p.evaluateField(
    { id: 'i/1', type: Invoice, fields: { customer: 'c/alice' } },
    'customerCountry',
  );
  strictEqual(result.value, null);
  strictEqual(result.reason, undefined);
  deepStrictEqual(reads.sort(), ['c/alice', 'c/usa']);
  deepStrictEqual(result.cardsRead.sort(), ['c/alice', 'c/usa']);
});

await check('a broken target reads as null', async () => {
  const { reader } = memoryReader({
    'c/alice': alice,
    'c/usa': { status: 'error' },
  });
  const p = createLinkedEvaluationPass(reader);
  const result = await p.evaluateField(
    { id: 'i/1', type: Invoice, fields: { customer: 'c/alice' } },
    'customerCountry',
  );
  strictEqual(result.value, null);
});

await check(
  'an evaluation error on a linked card blanks only its field',
  async () => {
    const Broken: LinkedCardType = {
      fields: {
        name: { type: 'contains' },
        bad: {
          type: 'contains',
          computed: { mode: 'jq', source: '.name | tonumber' },
        },
      },
    };
    const Reader: LinkedCardType = {
      fields: {
        target: { type: 'linksTo' },
        summary: {
          type: 'contains',
          computed: { mode: 'jq', source: '[.target.name, .target.bad]' },
        },
      },
    };
    const { reader } = memoryReader({ 'b/1': found(Broken, { name: 'ok' }) });
    const p = createLinkedEvaluationPass(reader);
    const result = await p.evaluateField(
      { id: 'r/1', type: Reader, fields: { target: 'b/1' } },
      'summary',
    );
    deepStrictEqual(result.value, ['ok', null]);
    strictEqual(result.reason, undefined);
  },
);

await check(
  'an evaluation error at the root is null with its reason',
  async () => {
    const Card: LinkedCardType = {
      fields: {
        name: { type: 'contains' },
        bad: {
          type: 'contains',
          computed: { mode: 'jq', source: '.name | tonumber' },
        },
      },
    };
    const p = createLinkedEvaluationPass(memoryReader({}).reader);
    const result = await p.evaluateField(
      { id: 'x/1', type: Card, fields: { name: 'ok' } },
      'bad',
    );
    strictEqual(result.value, null);
    strictEqual(result.reason, 'evaluation-error');
    strictEqual(result.error, 'string (ok) cannot be parsed as number');
  },
);

await check('one memo is shared across two cards in a pass', async () => {
  const { reader, reads } = memoryReader({ 'c/alice': alice, 'c/usa': usa });
  const p = createLinkedEvaluationPass(reader);
  const first = await p.evaluateField(
    { id: 'i/1', type: Invoice, fields: { customer: 'c/alice' } },
    'countryLabel',
  );
  const before = p.stats();
  const second = await p.evaluateField(
    { id: 'i/2', type: Invoice, fields: { customer: 'c/alice' } },
    'countryLabel',
  );
  const after = p.stats();
  strictEqual(first.value, 'Country: USA');
  strictEqual(second.value, 'Country: USA');
  // Each linked card is read once for the whole pass.
  deepStrictEqual(reads.sort(), ['c/alice', 'c/usa']);
  // The second invoice evaluates its own field, and reuses the country's
  // `label` from the memo instead of evaluating it again.
  strictEqual(after.evaluations - before.evaluations, 1);
  strictEqual(after.memoHits - before.memoHits, 1);
  // A memo hit still reports the cards the memoized value read.
  deepStrictEqual(second.cardsRead.sort(), ['c/alice', 'c/usa']);
});

await check(
  'a computed cycle through links is null with computed-cycle',
  async () => {
    const Node: LinkedCardType = {
      fields: {
        next: { type: 'linksTo' },
        depth: {
          type: 'contains',
          computed: { mode: 'jq', source: '.next.depth + 1' },
        },
      },
    };
    const { reader } = memoryReader({
      'n/a': found(Node, { next: 'n/b' }),
      'n/b': found(Node, { next: 'n/a' }),
    });
    const p = createLinkedEvaluationPass(reader);
    const result = await p.evaluateField(
      { id: 'n/a', type: Node, fields: { next: 'n/b' } },
      'depth',
    );
    strictEqual(result.value, null);
    strictEqual(result.reason, 'computed-cycle');
    // The other card on the loop is a cycle too, not a value built on it.
    const other = await p.evaluateField(
      { id: 'n/b', type: Node, fields: { next: 'n/a' } },
      'depth',
    );
    strictEqual(other.value, null);
    strictEqual(other.reason, 'computed-cycle');
  },
);

await check(
  'an acyclic chain through the same type is not a cycle',
  async () => {
    const Node: LinkedCardType = {
      fields: {
        next: { type: 'linksTo' },
        depth: {
          type: 'contains',
          computed: {
            mode: 'jq',
            source: 'if .next == null then 0 else .next.depth + 1 end',
          },
        },
      },
    };
    const { reader } = memoryReader({
      'n/b': found(Node, { next: 'n/c' }),
      'n/c': found(Node, {}),
    });
    const p = createLinkedEvaluationPass(reader);
    const result = await p.evaluateField(
      { id: 'n/a', type: Node, fields: { next: 'n/b' } },
      'depth',
    );
    strictEqual(result.value, 2);
    strictEqual(result.reason, undefined);
  },
);

await check('linksToMany targets are read in one round', async () => {
  const Order: LinkedCardType = {
    fields: {
      customers: { type: 'linksToMany' },
      names: {
        type: 'contains',
        computed: { mode: 'jq', source: '[.customers[] | .name]' },
      },
    },
  };
  const bob = found(Customer, { name: 'Bob' });
  const { reader, reads } = memoryReader({ 'c/alice': alice, 'c/bob': bob });
  const p = createLinkedEvaluationPass(reader);
  const result = await p.evaluateField(
    {
      id: 'o/1',
      type: Order,
      fields: { customers: ['c/alice', 'c/missing', 'c/bob'] },
    },
    'names',
  );
  deepStrictEqual(result.value, ['Alice', null, 'Bob']);
  deepStrictEqual(reads.sort(), ['c/alice', 'c/bob', 'c/missing']);
  // Two attempts: one that queued all three reads, one that used them.
  strictEqual(p.stats().attempts, 2);
});

await check('a linked card in the output is written as { id }', async () => {
  const Ref: LinkedCardType = {
    fields: {
      customer: { type: 'linksTo' },
      who: { type: 'contains', computed: { mode: 'jq', source: '.customer' } },
    },
  };
  const { reader } = memoryReader({ 'c/alice': alice });
  const p = createLinkedEvaluationPass(reader);
  const result = await p.evaluateField(
    { id: 'r/1', type: Ref, fields: { customer: 'c/alice' } },
    'who',
  );
  deepStrictEqual(result.value, { id: 'c/alice' });
});

await check('a compound value reads its own computed fields', async () => {
  const Address = {
    city: { type: 'contains' as const },
    line: {
      type: 'contains' as const,
      computed: { mode: 'jq' as const, source: '"City of " + .city' },
    },
  };
  const Place: LinkedCardType = {
    fields: {
      address: { type: 'contains', fields: Address },
      title: {
        type: 'contains',
        computed: { mode: 'jq', source: '.address.line' },
      },
    },
  };
  const p = createLinkedEvaluationPass(memoryReader({}).reader);
  const result = await p.evaluateField(
    { id: 'p/1', type: Place, fields: { address: { city: 'Lima' } } },
    'title',
  );
  strictEqual(result.value, 'City of Lima');
});

await check(
  'a formula outside the derive profile is an evaluation error',
  async () => {
    const Card: LinkedCardType = {
      fields: {
        stamp: { type: 'contains', computed: { mode: 'fx', source: 'NOW()' } },
      },
    };
    const p = createLinkedEvaluationPass(memoryReader({}).reader);
    const result = await p.evaluateField(
      { id: 'x/1', type: Card, fields: {} },
      'stamp',
    );
    strictEqual(result.value, null);
    strictEqual(result.reason, 'evaluation-error');
    strictEqual(result.error?.includes('derive-call-banned'), true);
  },
);

await check('a reader failure rejects the evaluation', async () => {
  const p = createLinkedEvaluationPass({
    read: async () => {
      throw new Error('database unavailable');
    },
  });
  await rejects(
    p.evaluateField(
      { id: 'i/1', type: Invoice, fields: { customer: 'c/alice' } },
      'customerCountry',
    ),
    /database unavailable/,
  );
});

console.log(`BXL link evaluation: ${pass}/${pass + fail} cases passed`);
if (fail > 0) {
  console.log('Failures:');
  for (const f of failures) console.log(f);
  process.exit(1);
}
