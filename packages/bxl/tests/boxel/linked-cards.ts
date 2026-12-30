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
//     with the reason `computed-cycle`;
//   - a chain of computeds through `d` links costs O(d) formula runs, and a
//     branch taken on a pending computed is followed no further than a run
//     from the root follows it;
//   - the card-input builtins read a stored card's display name and
//     metadata, and resolve a compound value's URL against the card it sits
//     on;
//   - a translated formula says when a value JavaScript saw as `undefined`
//     reached its value, and an `undefined` becomes the field's empty value;
//   - formulas call helpers, a computed can be a host function, and a compound
//     value can have a type of its own, given by the host or by `{ as }`.

import { deepStrictEqual, rejects, strictEqual } from 'node:assert';
import {
  createLinkedEvaluationPass,
  LinkedCompound,
  type LinkedCardRead,
  type LinkedCardType,
  type LinkedFieldDefinition,
  type LinkedFormula,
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

await check(
  'a formula that goes over a limit says which one, and one that fails otherwise names none',
  async () => {
    const evaluate = async (source: string) =>
      await createLinkedEvaluationPass(memoryReader({}).reader, {
        runtimeLimits: { maxSteps: 5_000 },
      }).evaluateField(
        {
          id: 'x/1',
          type: {
            fields: {
              bad: { type: 'contains', computed: { mode: 'jq', source } },
            },
          },
          fields: {},
        },
        'bad',
      );
    for (const [source, limit] of [
      ['[range(100000)] | length', 'maxSteps'],
      ['"x" * 1000000000 | length', 'maxAllocation'],
      ['"a" | test("(?:a{0,1000}){0,1000}")', 'regexSize'],
      ['"a" | test("(")', undefined],
      ['"a" | tonumber', undefined],
    ] as const) {
      const result = await evaluate(source);
      strictEqual(result.value, null, source);
      strictEqual(result.reason, 'evaluation-error', source);
      strictEqual(result.limit, limit, `${source}: ${result.error}`);
    }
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
    // The loop leads back to n/a itself, which is never one of its link deps.
    deepStrictEqual(result.cardsRead, ['n/b']);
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

await check(
  'a computed chain through 40 cards costs O(d) formula runs',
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
    const d = 40;
    const cards: Record<string, LinkedCardRead> = {};
    for (let i = 1; i < d; i++) {
      cards[`n/${i}`] = found(Node, i < d - 1 ? { next: `n/${i + 1}` } : {});
    }
    const { reader, reads } = memoryReader(cards);
    const p = createLinkedEvaluationPass(reader);
    const result = await p.evaluateField(
      { id: 'n/0', type: Node, fields: { next: 'n/1' } },
      'depth',
    );
    strictEqual(result.value, d - 1);
    strictEqual(result.cardsRead.length, d - 1);
    strictEqual(reads.length, d - 1);
    // Each of the 40 formulas runs about three times: nested in the run that
    // first reaches its card, resumed on its own while its link is read, and
    // once more when the computed below it is kept.
    const { attempts, evaluations } = p.stats();
    strictEqual(evaluations, d);
    strictEqual(attempts <= 3 * d, true, `${attempts} formula runs`);
  },
);

await check(
  'a chain that loops back to the root is a cycle along its whole length',
  async () => {
    // Each hop is read in its own round, so the last computed on the chain
    // runs resumed on its own and re-enters the root while the root is still
    // pending.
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
    const d = 6;
    const cards: Record<string, LinkedCardRead> = {};
    for (let i = 0; i < d; i++) {
      cards[`n/${i}`] = found(Node, { next: `n/${(i + 1) % d}` });
    }
    const { reader } = memoryReader(cards);
    const p = createLinkedEvaluationPass(reader);
    const root = await p.evaluateField(
      { id: 'n/0', type: Node, fields: { next: 'n/1' } },
      'depth',
    );
    strictEqual(root.value, null);
    strictEqual(root.reason, 'computed-cycle');
    deepStrictEqual(root.cardsRead.sort(), ['n/1', 'n/2', 'n/3', 'n/4', 'n/5']);
    const last = await p.evaluateField(
      { id: 'n/5', type: Node, fields: { next: 'n/0' } },
      'depth',
    );
    // The last card's verdict comes from the memo: it read only the link back
    // to the root before re-entering it.
    strictEqual(last.reason, 'computed-cycle');
    deepStrictEqual(last.cardsRead, ['n/0']);
  },
);

await check(
  'the reader decides what a link leads to, even to a card the pass evaluated',
  async () => {
    const shared = createLinkedEvaluationPass(
      memoryReader({ 'c/alice': alice, 'c/usa': usa }).reader,
    );
    const missing = createLinkedEvaluationPass(
      memoryReader({ 'c/alice': alice }).reader,
    );
    const invoice = { type: Invoice, fields: { customer: 'c/alice' } };
    for (const [p, value] of [
      [shared, 'Country: USA'],
      [missing, null],
    ] as const) {
      await p.evaluateField(
        { id: 'c/usa', type: Country, fields: { name: 'USA' } },
        'label',
      );
      const { evaluations } = p.stats();
      const result = await p.evaluateField(
        { id: 'i/1', ...invoice },
        'countryLabel',
      );
      strictEqual(result.value, value);
      strictEqual(p.stats().evaluations - evaluations, 1, 'no second run');
    }
  },
);

await check(
  'a branch taken on a pending computed is not followed further',
  async () => {
    // While `.a.v` waits on its link, `x` takes the `.b.w` branch, which
    // starts down a chain. Once `.a.v` is kept, `x` takes the other branch,
    // so the chain is never read past its first hops, and the reader's
    // failure deeper in it never reaches the evaluation.
    const Chain: LinkedCardType = {
      fields: {
        next: { type: 'linksTo' },
        w: {
          type: 'contains',
          computed: {
            mode: 'jq',
            source: 'if .next == null then 0 else .next.w + 1 end',
          },
        },
      },
    };
    const A: LinkedCardType = {
      fields: {
        c: { type: 'linksTo' },
        v: { type: 'contains', computed: { mode: 'jq', source: '.c.name' } },
      },
    };
    const Root: LinkedCardType = {
      fields: {
        a: { type: 'linksTo' },
        b: { type: 'linksTo' },
        x: {
          type: 'contains',
          computed: {
            mode: 'jq',
            source: 'if .a.v == null then .b.w else .a.v end',
          },
        },
      },
    };
    const cards: Record<string, LinkedCardRead> = {
      a: found(A, { c: 'c' }),
      c: found(Customer, { name: 'hello' }),
    };
    for (let i = 0; i < 6; i++) {
      cards[`b${i}`] = found(Chain, i < 5 ? { next: `b${i + 1}` } : {});
    }
    const reads: string[] = [];
    const p = createLinkedEvaluationPass({
      async read(id) {
        reads.push(id);
        await Promise.resolve();
        if (id === 'b3') {
          throw new Error('unreachable read');
        }
        return cards[id] ?? { status: 'not-found' };
      },
    });
    const result = await p.evaluateField(
      { id: 'r', type: Root, fields: { a: 'a', b: 'b0' } },
      'x',
    );
    strictEqual(result.value, 'hello');
    deepStrictEqual(result.cardsRead.sort(), ['a', 'c']);
    deepStrictEqual(reads.sort(), ['a', 'b0', 'b1', 'c']);
  },
);

await check(
  'a branch taken on an unread link is not followed further',
  async () => {
    // While `.g.h` is unread, `x` takes the `.b.w` branch, and `.b.w` waits
    // on the next card of its chain. `x` must run again from its start once
    // `.g.h` is read, instead of waiting on `.b.w`, so the chain is never read
    // past the hops a run from the root reaches.
    const Chain: LinkedCardType = {
      fields: {
        next: { type: 'linksTo' },
        w: {
          type: 'contains',
          computed: {
            mode: 'jq',
            source: 'if .next == null then 0 else .next.w + 1 end',
          },
        },
      },
    };
    const G: LinkedCardType = { fields: { h: { type: 'linksTo' } } };
    const Root: LinkedCardType = {
      fields: {
        g: { type: 'linksTo' },
        b: { type: 'linksTo' },
        x: {
          type: 'contains',
          computed: {
            mode: 'jq',
            source: 'if .g.h.name == null then .b.w else .g.h.name end',
          },
        },
      },
    };
    const cards: Record<string, LinkedCardRead> = {
      g: found(G, { h: 'h' }),
      h: found(Customer, { name: 'hello' }),
    };
    for (let i = 0; i < 6; i++) {
      cards[`b${i}`] = found(Chain, i < 5 ? { next: `b${i + 1}` } : {});
    }
    const reads: string[] = [];
    const p = createLinkedEvaluationPass({
      async read(id) {
        reads.push(id);
        await Promise.resolve();
        if (id === 'b3') {
          throw new Error('unreachable read');
        }
        return cards[id] ?? { status: 'not-found' };
      },
    });
    const result = await p.evaluateField(
      { id: 'r', type: Root, fields: { g: 'g', b: 'b0' } },
      'x',
    );
    strictEqual(result.value, 'hello');
    deepStrictEqual(result.cardsRead.sort(), ['g', 'h']);
    deepStrictEqual(reads.sort(), ['b0', 'g', 'h']);
  },
);

await check(
  'the outermost frame of a cycle runs again from its start',
  async () => {
    // `b.g` re-enters `a.f` on the branch its unread `.x.y` takes. `a.f` is the
    // outermost frame of that cycle, so it runs again from its start rather
    // than waiting on `b.g`, whose resumed run would only re-enter it.
    const N: LinkedCardType = {
      fields: { name: { type: 'contains' }, y: { type: 'linksTo' } },
    };
    const A: LinkedCardType = {
      fields: {
        b: { type: 'linksTo' },
        f: { type: 'contains', computed: { mode: 'jq', source: '.b.g' } },
      },
    };
    const B: LinkedCardType = {
      fields: {
        a: { type: 'linksTo' },
        x: { type: 'linksTo' },
        g: {
          type: 'contains',
          computed: {
            mode: 'jq',
            source: 'if .a.f == null then .x.y.name else 0 end',
          },
        },
      },
    };
    const { reader } = memoryReader({
      a: found(A, { b: 'b' }),
      b: found(B, { a: 'a', x: 'x' }),
      x: found(N, { y: 'y' }),
      y: found(N, { name: 'Y' }),
    });
    const p = createLinkedEvaluationPass(reader);
    const result = await p.evaluateField(
      { id: 'a', type: A, fields: { b: 'b' } },
      'f',
    );
    strictEqual(result.reason, 'computed-cycle');
    deepStrictEqual(result.cardsRead.sort(), ['b', 'x', 'y']);
    // Waiting on `b.g` instead costs a resumed run that re-enters `a.f` and
    // is discarded, every round the cycle stays pending.
    const { attempts } = p.stats();
    strictEqual(attempts <= 9, true, `${attempts} formula runs`);
  },
);

await check(
  'a map over links whose computeds read further links matches a run from the root',
  async () => {
    // The root's run reaches several pending computeds at once, one per item,
    // each a chain of a different length, so it runs again from its start each
    // round instead of waiting on one of them.
    const Item: LinkedCardType = {
      fields: {
        name: { type: 'contains' },
        next: { type: 'linksTo' },
        w: {
          type: 'contains',
          computed: {
            mode: 'jq',
            source: 'if .next == null then .name else .next.w end',
          },
        },
      },
    };
    const List: LinkedCardType = {
      fields: {
        items: { type: 'linksToMany' },
        all: {
          type: 'contains',
          computed: { mode: 'jq', source: '[.items[] | .w]' },
        },
      },
    };
    const { reader, reads } = memoryReader({
      p1: found(Item, { name: 'P1', next: 'p2' }),
      p2: found(Item, { name: 'P2', next: 'p3' }),
      p3: found(Item, { name: 'P3' }),
      q1: found(Item, { name: 'Q1' }),
      s1: found(Item, { name: 'S1', next: 'missing' }),
    });
    const p = createLinkedEvaluationPass(reader);
    const result = await p.evaluateField(
      { id: 'l', type: List, fields: { items: ['p1', 'q1', 's1'] } },
      'all',
    );
    deepStrictEqual(result.value, ['P3', 'Q1', 'S1']);
    deepStrictEqual(result.cardsRead.sort(), [
      'missing',
      'p1',
      'p2',
      'p3',
      'q1',
      's1',
    ]);
    deepStrictEqual(reads.sort(), ['missing', 'p1', 'p2', 'p3', 'q1', 's1']);
    strictEqual(p.stats().evaluations, 6);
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

await check(
  'a cycle reached through a placeholder branch is not memoized',
  async () => {
    // On the third attempt b/1 is held and B's formula is prepared, but
    // `.x.y.p` is still unread, so A takes the branch that reaches B, and
    // B's formula re-enters A. That verdict came from a placeholder and must
    // not outlive the attempt.
    const Y: LinkedCardType = { fields: { p: { type: 'linksTo' } } };
    const X: LinkedCardType = { fields: { y: { type: 'linksTo' } } };
    const A: LinkedCardType = {
      fields: {
        x: { type: 'linksTo' },
        b: { type: 'linksTo' },
        f: {
          type: 'contains',
          computed: {
            mode: 'jq',
            source: 'if .x.y.p == null then .b.g else 1 end',
          },
        },
      },
    };
    const B: LinkedCardType = {
      fields: {
        a: { type: 'linksTo' },
        g: { type: 'contains', computed: { mode: 'jq', source: '.a.f' } },
      },
    };
    const { reader } = memoryReader({
      'x/1': found(X, { y: 'y/1' }),
      'y/1': found(Y, { p: 'p/1' }),
      'p/1': found(Customer, { name: 'P' }),
      'a/1': found(A, { x: 'x/1', b: 'b/1' }),
      'b/1': found(B, { a: 'a/1' }),
    });
    const p = createLinkedEvaluationPass(reader);
    const a = await p.evaluateField(
      { id: 'a/1', type: A, fields: { x: 'x/1', b: 'b/1' } },
      'f',
    );
    strictEqual(a.value, 1);
    const b = await p.evaluateField(
      { id: 'b/1', type: B, fields: { a: 'a/1' } },
      'g',
    );
    strictEqual(b.value, 1);
    strictEqual(b.reason, undefined);
  },
);

await check(
  'a nested computed that reads an already-queued link is not memoized',
  async () => {
    // The root queues c/usa first; the customer's computed then reads the same
    // unread link, which queues no new key but still saw a placeholder.
    const Person: LinkedCardType = {
      fields: {
        country: { type: 'linksTo' },
        countryLabel: {
          type: 'contains',
          computed: { mode: 'jq', source: '.country.label' },
        },
      },
    };
    const Sheet: LinkedCardType = {
      fields: {
        person: { type: 'linksTo' },
        both: {
          type: 'contains',
          computed: {
            mode: 'jq',
            source: '[.person.country.name, .person.countryLabel]',
          },
        },
      },
    };
    const { reader } = memoryReader({
      'c/alice': found(Person, { country: 'c/usa' }),
      'c/usa': usa,
    });
    const p = createLinkedEvaluationPass(reader);
    // Prepare the customer's formula first, on a customer with no country,
    // so it runs in the same attempt that queues c/usa.
    await p.evaluateField(
      { id: 'c/bob', type: Person, fields: {} },
      'countryLabel',
    );
    const result = await p.evaluateField(
      { id: 's/1', type: Sheet, fields: { person: 'c/alice' } },
      'both',
    );
    deepStrictEqual(result.value, ['USA', 'Country: USA']);
  },
);

await check(
  'cardsRead covers reads made inside nested computeds and memo hits',
  async () => {
    // Each root reads only the customer; the country is read by the
    // customer's computed field, so it must reach the root's cardsRead
    // through every open frame, and again through the memo on a later root.
    const Person: LinkedCardType = {
      fields: {
        country: { type: 'linksTo' },
        countryName: {
          type: 'contains',
          computed: { mode: 'jq', source: '.country.name' },
        },
      },
    };
    const Sheet: LinkedCardType = {
      fields: {
        person: { type: 'linksTo' },
        where: {
          type: 'contains',
          computed: { mode: 'jq', source: '.person.countryName' },
        },
      },
    };
    const { reader } = memoryReader({
      'c/alice': found(Person, { country: 'c/usa' }),
      'c/usa': usa,
    });
    const p = createLinkedEvaluationPass(reader);
    const first = await p.evaluateField(
      { id: 's/1', type: Sheet, fields: { person: 'c/alice' } },
      'where',
    );
    const second = await p.evaluateField(
      { id: 's/2', type: Sheet, fields: { person: 'c/alice' } },
      'where',
    );
    strictEqual(first.value, 'USA');
    deepStrictEqual(first.cardsRead.sort(), ['c/alice', 'c/usa']);
    strictEqual(second.value, 'USA');
    deepStrictEqual(second.cardsRead.sort(), ['c/alice', 'c/usa']);
  },
);

await check('returning a linked card reads only that card', async () => {
  const Chain: LinkedCardType = {
    fields: {
      name: { type: 'contains' },
      next: { type: 'linksTo' },
      ref: { type: 'linksTo', computed: { mode: 'jq', source: '.next' } },
      refName: {
        type: 'contains',
        computed: { mode: 'jq', source: '.ref.name' },
      },
    },
  };
  const { reader, reads } = memoryReader({
    'n/b': found(Chain, { name: 'B', next: 'n/c' }),
    'n/c': found(Chain, { name: 'C' }),
  });
  const p = createLinkedEvaluationPass(reader);
  const card = { id: 'n/a', type: Chain, fields: { name: 'A', next: 'n/b' } };
  const ref = await p.evaluateField(card, 'ref');
  deepStrictEqual(ref.value, { id: 'n/b' });
  deepStrictEqual(ref.cardsRead, ['n/b']);
  deepStrictEqual(reads, ['n/b']);
  // A formula reading through the computed link reaches the card itself,
  // not its `{ id }`.
  const refName = await p.evaluateField(card, 'refName');
  strictEqual(refName.value, 'B');
});

await check(
  'an aborted signal rejects the evaluation and keeps nothing',
  async () => {
    const controller = new AbortController();
    controller.abort('pass cancelled');
    const { reader } = memoryReader({ 'c/alice': alice, 'c/usa': usa });
    const p = createLinkedEvaluationPass(reader, {
      runtimeLimits: { signal: controller.signal },
    });
    const card = { id: 'i/1', type: Invoice, fields: { customer: 'c/alice' } };
    await rejects(p.evaluateField(card, 'countryLabel'), /pass cancelled/);
    strictEqual(p.stats().evaluations, 0);
  },
);

await check(
  '? does not catch a maxMillis abort, so the pass rejects and keeps nothing',
  async () => {
    const B: LinkedCardType = {
      fields: {
        g: {
          type: 'contains',
          computed: { mode: 'jq', source: '[range(0;100000)] | length' },
        },
      },
    };
    const A: LinkedCardType = {
      fields: {
        b: { type: 'linksTo' },
        f: {
          type: 'contains',
          computed: { mode: 'jq', source: '.b.g? // "fallback"' },
        },
      },
    };
    let t = 0;
    const { reader } = memoryReader({ 'b/1': found(B, {}) });
    const p = createLinkedEvaluationPass(reader, {
      runtimeLimits: { maxMillis: 50, clock: () => (t += 1) },
    });
    await rejects(
      p.evaluateField({ id: 'a/1', type: A, fields: { b: 'b/1' } }, 'f'),
      /exceeded/,
    );
    strictEqual(p.stats().evaluations, 0);
  },
);

await check(
  'card-input builtins read stored cards and the compound values on them',
  async () => {
    const Customer: LinkedCardType = {
      displayName: 'Customer',
      fields: { name: { type: 'contains' } },
    };
    const Invoice: LinkedCardType = {
      displayName: 'Invoice',
      fields: {
        customer: { type: 'linksTo' },
        venue: {
          type: 'contains',
          displayName: 'Venue',
          fields: { photo: { type: 'contains' } },
        },
        facts: {
          type: 'contains',
          computed: {
            mode: 'fx',
            source:
              '[cardDisplayName(), cardMeta("lastModified"), ' +
              '(Customer | cardDisplayName()), ' +
              '(Customer | cardMeta("lastModified")), ' +
              '(Venue | cardDisplayName()), resolveURL(Venue.Photo)]',
          },
        },
      },
    };
    const { reader } = memoryReader({
      'https://r.example/customers/c-1': {
        ...found(Customer, { name: 'Alice' }),
        meta: { lastModified: 222 },
      },
    });
    const p = createLinkedEvaluationPass(reader);
    const result = await p.evaluateField(
      {
        id: 'https://r.example/invoices/i-1',
        type: Invoice,
        meta: { lastModified: 111 },
        fields: {
          customer: 'https://r.example/customers/c-1',
          venue: { photo: '../images/hall.jpg' },
        },
      },
      'facts',
    );
    deepStrictEqual(result.value, [
      'Invoice',
      111,
      'Customer',
      222,
      'Venue',
      'https://r.example/images/hall.jpg',
    ]);
  },
);

await check(
  "realmName reads each card's own realm, once, and only when asked",
  async () => {
    const Person: LinkedCardType = {
      fields: {
        name: { type: 'contains' },
        home: {
          type: 'contains',
          computed: { mode: 'fx', source: 'realmName()' },
        },
        title: { type: 'contains', computed: { mode: 'fx', source: 'Name' } },
      },
    };
    const Invoice: LinkedCardType = {
      fields: {
        customer: { type: 'linksTo' },
        own: {
          type: 'contains',
          computed: { mode: 'fx', source: 'realmName()' },
        },
        both: {
          type: 'contains',
          computed: {
            mode: 'fx',
            source: '[realmName(), (Customer | realmName()), Customer.Home]',
          },
        },
        buyer: {
          type: 'contains',
          computed: { mode: 'fx', source: 'Customer.Title' },
        },
        part: { type: 'contains', fields: { of: { type: 'contains' } } },
        within: {
          type: 'contains',
          computed: { mode: 'fx', source: 'Part | realmName()' },
        },
      },
    };
    const { reader } = memoryReader({
      'people/c-1': found(Person, { name: 'Alice' }),
    });
    const asked: string[] = [];
    const p = createLinkedEvaluationPass({
      ...reader,
      async readRealm(cardId) {
        asked.push(cardId);
        const [realm] = cardId.split('/');
        return { name: `The ${realm}`, source: `${realm}/realm.json` };
      },
    });
    const card = {
      id: 'invoices/i-1',
      type: Invoice,
      fields: { customer: 'people/c-1', part: { of: 'x' } },
    };
    const buyer = await p.evaluateField(card, 'buyer');
    strictEqual(buyer.value, 'Alice');
    deepStrictEqual(buyer.cardsRead, ['people/c-1']);
    deepStrictEqual(asked, []);

    const both = await p.evaluateField(card, 'both');
    deepStrictEqual(both.value, ['The invoices', 'The people', 'The people']);
    deepStrictEqual([...both.cardsRead].sort(), [
      'invoices/realm.json',
      'people/c-1',
      'people/realm.json',
    ]);

    const own = await p.evaluateField(card, 'own');
    strictEqual(own.value, 'The invoices');
    deepStrictEqual(own.cardsRead, ['invoices/realm.json']);
    // The second read of the field comes from the pass's memo, with its reads.
    deepStrictEqual(await p.evaluateField(card, 'own'), own);
    deepStrictEqual(asked.sort(), ['invoices/i-1', 'people/c-1']);

    strictEqual((await p.evaluateField(card, 'within')).value, null);
    // A host that doesn't say has no name to give.
    strictEqual(
      (await createLinkedEvaluationPass(reader).evaluateField(card, 'own'))
        .value,
      null,
    );
  },
);

// ------------------------------------------ Undefined reads (ADR 069 §1.3)

const noCards = { read: async () => ({ status: 'not-found' as const }) };

function translated(source: string): LinkedFieldDefinition {
  return {
    type: 'contains',
    computed: { mode: 'jq', source, translated: true },
  };
}

await check(
  'an omitted field is reported when it reaches a translated value',
  async () => {
    const type: LinkedCardType = {
      fields: {
        price: { type: 'contains' },
        tax: { type: 'contains' },
        total: translated('js_add(.price; .tax)'),
        plain: translated('.tax'),
        guarded: translated('if .tax == null then 0 else .tax end'),
        rated: translated(
          'js_index({"a": 1}; .tax) as $rate | ' +
            'if $rate == null then 0 else $rate end',
        ),
        truthy: translated('if js_truthy(.tax) then "taxed" else "free" end'),
        label: translated('js_add("Total "; .total)'),
        whenTotal: translated('if js_truthy(.plain) then 1 else 2 end'),
        authored: {
          type: 'contains',
          computed: { mode: 'jq', source: '.price + .tax' },
        },
        // These read a translated field: one whose value an `undefined`
        // changed, and one that is itself an `undefined`.
        plusOne: {
          type: 'contains',
          computed: { mode: 'jq', source: '.total + 1' },
        },
        titled: {
          type: 'contains',
          computed: { native: ({ total }) => `Total: ${total}` },
        },
        plainOrNone: {
          type: 'contains',
          computed: { mode: 'jq', source: '.plain // "none"' },
        },
      },
    };
    const reported = async (fields: LinkedStoredFields) => {
      const p = createLinkedEvaluationPass(noCards);
      const names: string[] = [];
      for (const [name, { computed }] of Object.entries(type.fields)) {
        if (
          computed &&
          (await p.evaluateField({ id: 'o/1', type, fields }, name))
            .undefinedRead
        ) {
          names.push(name);
        }
      }
      return names;
    };
    deepStrictEqual(await reported({ price: 5 }), [
      'total',
      'plain',
      'label',
      'plusOne',
      'titled',
    ]);
    // JavaScript reads a stored `null` as `null`, as BXL does.
    deepStrictEqual(await reported({ price: 5, tax: null }), []);
    deepStrictEqual(await reported({ price: 5, tax: 1 }), []);
  },
);

await check(
  "a translated value of undefined becomes the field's empty value",
  async () => {
    const type: LinkedCardType = {
      fields: {
        on: { type: 'contains' },
        flag: { ...translated('.on'), emptyValue: false },
        list: { ...translated('.on'), type: 'containsMany' },
        text: translated('.on'),
        seen: translated('js_string(.flag)'),
        own: { ...translated('js_null'), emptyValue: false },
        ownList: { ...translated('js_null'), type: 'containsMany' },
        readsOwn: { ...translated('.own'), emptyValue: false },
        unreturned: {
          ...translated('if js_truthy(.on) then js_null else null end'),
          emptyValue: false,
        },
        authored: {
          type: 'contains',
          computed: { mode: 'jq', source: '.on' },
          emptyValue: false,
        },
      },
    };
    const p = createLinkedEvaluationPass(noCards);
    const card = { id: 'o/1', type, fields: {} };
    const valueOf = async (name: string) =>
      (await p.evaluateField(card, name)).value;
    strictEqual(await valueOf('flag'), false);
    deepStrictEqual(await valueOf('list'), []);
    strictEqual(await valueOf('text'), null);
    strictEqual(await valueOf('seen'), 'false');
    strictEqual(await valueOf('authored'), null, 'BXL gives null itself');
    strictEqual(await valueOf('own'), null, "the JavaScript's own null");
    strictEqual(await valueOf('ownList'), null);
    strictEqual(await valueOf('readsOwn'), null);
    strictEqual(await valueOf('unreturned'), false);
    strictEqual((await p.evaluateField(card, 'own')).undefinedRead, undefined);
    // Only a field with no empty value says that its `null` is an `undefined`.
    const isUndefined = async (name: string) =>
      (await p.evaluateField(card, name)).isUndefined;
    strictEqual(await isUndefined('text'), true);
    strictEqual(await isUndefined('flag'), undefined);
    strictEqual(await isUndefined('own'), undefined);
    strictEqual(await isUndefined('authored'), undefined);
  },
);

await check(
  'an undefined is followed through a pattern and a list that grows',
  async () => {
    const sources = {
      pattern: '{a: .on, b: js_null} as {a: $x, b: $y} | $x',
      ownInPattern: '{a: .on, b: js_null} as {a: $x, b: $y} | $y',
      shorthand: '{x: .on} as {$x} | $x',
      items: '[js_null, .on] as [$x, $y] | $y',
      ownItem: '[js_null, .on] as [$x, $y] | $x',
      grown: '([1] + [.on]) | .[1]',
      grownBefore: '([.on] + [js_null]) | .[0]',
      ownGrown: '([.on] + [js_null]) | .[1]',
      grownByEach: '[([1], [js_null]) + [.on] | .[1]] | .[0]',
      reduced:
        'reduce [1, 2][] as $n ({a: true, b: 0}; . as {a: $x, b: $y} | {a: null, b: $n}) | .a',
    };
    const type: LinkedCardType = {
      fields: Object.fromEntries([
        ['on', { type: 'contains' as const }],
        ...Object.entries(sources).map(
          ([name, source]) =>
            [name, { ...translated(source), emptyValue: false }] as const,
        ),
      ]),
    };
    const p = createLinkedEvaluationPass(noCards);
    const card = { id: 'o/1', type, fields: {} };
    for (const name of Object.keys(sources)) {
      strictEqual(
        (await p.evaluateField(card, name)).value,
        name.startsWith('own') ? null : false,
        name,
      );
    }
  },
);

// ------------------------------------------ Tainted fields

await check(
  'a computed field that reads a tainted one is tainted, through any other',
  async () => {
    let ran = false;
    const { reader } = memoryReader({ 'c/alice': alice, 'c/usa': usa });
    const type: LinkedCardType = {
      fields: {
        name: { type: 'contains' },
        customer: { type: 'linksTo' },
        similar: { type: 'linksToMany', tainted: true },
        count: {
          type: 'contains',
          tainted: true,
          computed: {
            native: () => {
              ran = true;
            },
          },
        },
        title: {
          type: 'contains',
          computed: { native: (card) => card.name ?? card.count ?? 'None' },
        },
        shout: {
          type: 'contains',
          computed: {
            mode: 'fx',
            // The link is read in a later round than the title.
            source: 'UPPER(.title) & .customer.country.label',
          },
        },
        fails: {
          type: 'contains',
          computed: { mode: 'jq', source: '.similar | length | keys' },
        },
        other: { type: 'contains', computed: { mode: 'jq', source: '.name' } },
      },
    };
    const tainted = async (fields: LinkedStoredFields) => {
      const p = createLinkedEvaluationPass(reader);
      const names: string[] = [];
      for (const name of ['title', 'shout', 'fails', 'other']) {
        const card = {
          id: 'o/1',
          type,
          fields: { ...fields, customer: 'c/alice' },
        };
        if ((await p.evaluateField(card, name)).tainted) {
          names.push(name);
        }
      }
      return names;
    };
    deepStrictEqual(await tainted({}), ['title', 'shout', 'fails']);
    // The title doesn't get to the count.
    deepStrictEqual(await tainted({ name: 'A' }), ['fails']);
    strictEqual(ran, false);
  },
);

await check(
  'a translated formula that reads a member of the type is tainted, and an authored one reads null',
  async () => {
    const { reader } = memoryReader({
      'c/member': found(
        { fields: { name: { type: 'contains' } }, members: ['label'] },
        { name: 'A' },
      ),
      'c/plain': found({ fields: { name: { type: 'contains' } } }, {}),
    });
    const source = '.next.label // "none"';
    const type: LinkedCardType = {
      fields: {
        next: { type: 'linksTo' },
        translated: {
          type: 'contains',
          computed: { mode: 'jq', source, translated: true },
        },
        authored: { type: 'contains', computed: { mode: 'jq', source } },
        whole: {
          type: 'contains',
          computed: {
            mode: 'jq',
            source: '.next | tostring | contains("label")',
            translated: true,
          },
        },
      },
    };
    const p = createLinkedEvaluationPass(reader);
    const read = async (next: string, name: string) => {
      const { value, tainted } = await p.evaluateField(
        { id: `o/${next}`, type, fields: { next } },
        name,
      );
      return tainted ? 'tainted' : value;
    };
    strictEqual(await read('c/member', 'translated'), 'tainted');
    strictEqual(await read('c/plain', 'translated'), 'none');
    strictEqual(await read('c/member', 'authored'), 'none');
    strictEqual(await read('c/member', 'whole'), false);
  },
);

// ------------------------------------------ Helpers, functions, typed values

await check('a formula calls helpers, and helpers call helpers', async () => {
  const helpers = {
    withFee: { mode: 'fx' as const, source: 'def withFee(x): double(x) + 1;' },
    double: { mode: 'jq' as const, source: 'def double(x): x * 2;' },
  };
  const type = (source: string, given: LinkedFormula['helpers']) => ({
    fields: {
      price: { type: 'contains' as const },
      total: {
        type: 'contains' as const,
        computed: { mode: 'fx' as const, source, helpers: given },
      },
    },
  });
  const p = createLinkedEvaluationPass(noCards);
  const evaluate = (id: string, given: LinkedFormula['helpers']) =>
    p.evaluateField(
      { id, type: type('withFee(.price)', given), fields: { price: 5 } },
      'total',
    );
  strictEqual((await evaluate('o/1', helpers)).value, 11);
  // The same formula with another helper of that name is another program.
  strictEqual(
    (
      await evaluate('o/2', {
        withFee: { mode: 'jq', source: 'def withFee(x): x + 100;' },
      })
    ).value,
    105,
  );
  const missing = await evaluate('o/3', { withFee: helpers.withFee });
  strictEqual(missing.reason, 'evaluation-error');
  strictEqual(/double/.test(missing.error ?? ''), true);
});

await check(
  'a host function reads fields as JavaScript does, through a link',
  async () => {
    const { reader } = memoryReader({ 'c/alice': alice, 'c/usa': usa });
    let sawUndefined: unknown;
    const type: LinkedCardType = {
      fields: {
        nick: { type: 'contains' },
        customer: { type: 'linksTo' },
        title: {
          type: 'contains',
          computed: {
            native: (card) => {
              sawUndefined = card.nick === undefined;
              return card.nick ?? card.customer?.country?.label;
            },
          },
        },
        shout: {
          type: 'contains',
          computed: { mode: 'fx', source: 'UPPER(.title)' },
        },
        broken: {
          type: 'contains',
          computed: {
            native: () => {
              throw new Error('no title');
            },
          },
        },
        unset: {
          type: 'contains',
          computed: { native: (card) => card.nick },
        },
      },
    };
    const p = createLinkedEvaluationPass(reader);
    const card = { id: 'i/1', type, fields: { customer: 'c/alice' } };
    const title = await p.evaluateField(card, 'title');
    strictEqual(title.value, 'Country: USA');
    strictEqual(sawUndefined, true);
    deepStrictEqual(title.cardsRead.sort(), ['c/alice', 'c/usa']);
    strictEqual((await p.evaluateField(card, 'shout')).value, 'COUNTRY: USA');
    const broken = await p.evaluateField(card, 'broken');
    strictEqual(broken.value, null);
    strictEqual(broken.reason, 'evaluation-error');
    strictEqual(broken.isUndefined, undefined);
    const unset = await p.evaluateField(card, 'unset');
    strictEqual(unset.value, null);
    strictEqual(unset.isUndefined, true);
  },
);

const Money: LinkedCardType = {
  displayName: 'Money',
  keys: ['Money', 'FieldDef'],
  fields: {
    amount: { type: 'contains' },
    label: {
      type: 'contains',
      computed: { mode: 'jq', source: '"\\(.amount) \\(cardDisplayName)"' },
    },
  },
};
const TaxedMoney: LinkedCardType = {
  displayName: 'Taxed',
  keys: ['TaxedMoney', 'Money', 'FieldDef'],
  fields: {
    ...Money.fields,
    rate: { type: 'contains' },
    gross: {
      type: 'contains',
      computed: { mode: 'jq', source: '.amount * (1 + .rate)' },
    },
  },
};

await check('one value of a list can have a type of its own', async () => {
  const type: LinkedCardType = {
    fields: {
      prices: { type: 'containsMany', ...Money },
      labels: {
        type: 'containsMany',
        computed: { mode: 'jq', source: '[.prices[] | .label]' },
      },
      gross: {
        type: 'containsMany',
        computed: { mode: 'jq', source: '[.prices[] | .gross]' },
      },
      last: {
        type: 'contains',
        ...Money,
        computed: { mode: 'jq', source: '.prices[-1]' },
      },
    },
  };
  const taxed = new LinkedCompound(TaxedMoney, { amount: 10, rate: 0.5 });
  const card = {
    id: 'o/1',
    type,
    fields: { prices: [{ amount: 1 }, taxed] },
  };
  const p = createLinkedEvaluationPass(noCards);
  deepStrictEqual((await p.evaluateField(card, 'labels')).value, [
    '1 Money',
    '10 Taxed',
  ]);
  deepStrictEqual((await p.evaluateField(card, 'gross')).value, [null, 15]);
  strictEqual((await p.evaluateField(card, 'last')).value, taxed);
  strictEqual((await p.evaluateField(card, 'gross', taxed)).value, 15);
});

await check('{ as } makes instances of its type', async () => {
  const type: LinkedCardType = {
    fields: {
      price: { type: 'contains', ...Money },
      built: {
        type: 'contains',
        ...Money,
        computed: {
          mode: 'jq',
          source: '{amount: 7, label: "ignored", extra: 1}',
          as: Money,
        },
      },
      kept: {
        type: 'contains',
        ...Money,
        computed: { mode: 'jq', source: '.price', as: Money },
      },
      many: {
        type: 'containsMany',
        ...Money,
        computed: { mode: 'jq', source: '[{amount: 1}, null]', as: Money },
      },
      builtLabel: {
        type: 'contains',
        computed: { mode: 'jq', source: '.built.label' },
      },
    },
  };
  const price = new LinkedCompound(TaxedMoney, { amount: 10, rate: 0.5 });
  const card = { id: 'o/1', type, fields: { price } };
  const p = createLinkedEvaluationPass(noCards);
  const built = (await p.evaluateField(card, 'built')).value as LinkedCompound;
  strictEqual(built.type, Money);
  deepStrictEqual(built.fields, { amount: 7 });
  strictEqual((await p.evaluateField(card, 'builtLabel')).value, '7 Money');
  strictEqual(
    (await p.evaluateField(card, 'kept')).value,
    price,
    'a value of a subtype keeps its own type',
  );
  const many = (await p.evaluateField(card, 'many')).value as LinkedCompound[];
  deepStrictEqual(many[0].fields, { amount: 1 });
  strictEqual(many[1], null);
});

await check('a read that fails leaves none of the others running', async () => {
  const type: LinkedCardType = {
    fields: {
      first: { type: 'linksTo' },
      second: { type: 'linksTo' },
      both: {
        type: 'contains',
        computed: { mode: 'jq', source: '[.first.name, .second.name]' },
      },
    },
  };
  const started: string[] = [];
  let running = 0;
  const p = createLinkedEvaluationPass({
    async read(id) {
      started.push(id);
      running++;
      try {
        if (id === 'c/fails') {
          throw new Error('the read failed');
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { status: 'not-found' };
      } finally {
        running--;
      }
    },
  });
  const card = {
    id: 'i/1',
    type,
    fields: { first: 'c/fails', second: 'c/slow' },
  };
  let error: unknown;
  try {
    await p.evaluateField(card, 'both');
  } catch (e) {
    error = e;
  }
  strictEqual((error as Error | undefined)?.message, 'the read failed');
  deepStrictEqual(started.sort(), ['c/fails', 'c/slow']);
  strictEqual(running, 0);
});

console.log(`BXL link evaluation: ${pass}/${pass + fail} cases passed`);
if (fail > 0) {
  console.log('Failures:');
  for (const f of failures) console.log(f);
  process.exit(1);
}
