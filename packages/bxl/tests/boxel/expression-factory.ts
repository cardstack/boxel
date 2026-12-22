// Boxel-flavored expression-factory suite.
//
// Validates `expression`, `expr`, `bxl`, `jq`, and `fx` — the public
// surface that .gts files use inside `computeVia`.
//
// Rules:
//   §10  — `jq` tagged template preserves backslashes (sidesteps the
//          JS escape gotcha for `\(...)` interpolation).
//   §11  — `bxl()` defaults `readableSyntax: false` for jq-tagged
//          sources, true otherwise.
//   §11a — tag dispatch (`jq` / `fx` / plain string), `as`
//          materialization, and Excel-error tolerance.
//   §11b — `bxl` as a tag reads as `bxl(fx…)` and refuses a
//          JavaScript `${…}`; the call form is unchanged beside it.
//   §11c — `bxl.with({ … })` puts imported helpers in scope, and
//          only those; keys match def names; helper cycles and
//          derive violations are refused when the formula is built.

import { ok, strictEqual, throws } from 'node:assert';
import {
  beginBxlComputeCycle,
  bxl,
  expr,
  expression,
  fx,
  jq,
} from '../../src/index.ts';
import { baselinePatient, fuzzEmptyVitals } from './fixtures/hospital.ts';
import { halve } from './fixtures/cycle-a-helpers.ts';
import { double } from './fixtures/cycle-b-helpers.ts';
import * as money from './fixtures/money-helpers.ts';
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
    failures.push(`  ${name}\n    ${(error as Error).message.split('\n')[0]}`);
  }
}

// ---------------------------------------------------------------- §10

check('§10 jq`…` preserves backslashes for jq interpolation', () => {
  const tagged = jq`"\(.firstName)/\(.lastName)"`;
  ok(typeof tagged === 'object', 'jq returns a tagged source object');
  ok(
    tagged.source.includes('\\('),
    'backslash before `(` survives the tag — the JS escape gotcha is gone',
  );
});

check('§10 jq`…`.call(card) interpolates fields', () => {
  const compute = expression(jq`"\(.firstName)/\(.lastName)"`);
  strictEqual(compute.call(baselinePatient), 'Margaret/Okonkwo');
});

// ---------------------------------------------------------------- §11

check('§11 plain-string defaults to readable syntax', () => {
  // Bare PascalCase `Severity` only resolves via the readable-syntax
  // compiler's no-schema fallback. If `readableSyntax` had defaulted
  // to false, this would have been parsed as raw jq and missed the
  // field entirely.
  const compute = expression('Severity == "Moderate"');
  strictEqual(compute.call(baselinePatient), true);
});

check('§11 jq tag defaults to raw jq (readable syntax off)', () => {
  // `.severity` with a leading dot is the only valid form in raw jq.
  // PascalCase `Severity` would fail under the jq parser.
  const compute = expression(jq`.severity`);
  strictEqual(compute.call(baselinePatient), 'Moderate');
});

check('§11 explicit { readableSyntax: false } overrides the default', () => {
  const compute = expression('.severity', { readableSyntax: false });
  strictEqual(compute.call(baselinePatient), 'Moderate');
});

check('§11 expression is an alias of bxl', () => {
  strictEqual(expression, bxl);
  strictEqual(expr, bxl);
});

check('§11 expression exposes prepared metadata for invalidation', () => {
  const compute = expression(fx`FirstName & " " & LastName`);
  strictEqual(compute.bxl.source, 'FirstName & " " & LastName');
  ok(compute.bxl.compiledSource.includes('.firstName'));
  ok(compute.bxl.deps.includes('firstName'));
  ok(compute.bxl.deps.includes('lastName'));
  strictEqual(compute.bxl.memoize, 'microtask');
});

check('§11 expression memoizes repeated reads in one compute cycle', () => {
  let reads = 0;
  const card = {
    get firstName() {
      reads++;
      return 'Margo';
    },
    lastName: 'Okonkwo',
  };
  const compute = expression(fx`FirstName & " " & LastName`);
  strictEqual(compute.call(card), 'Margo Okonkwo');
  strictEqual(compute.call(card), 'Margo Okonkwo');
  strictEqual(reads, 1);
});

check('§11 beginBxlComputeCycle invalidates expression memoization', () => {
  const card = { firstName: 'Margo', lastName: 'Okonkwo' };
  const compute = expression(fx`FirstName & " " & LastName`);
  strictEqual(compute.call(card), 'Margo Okonkwo');
  card.firstName = 'Margaret';
  beginBxlComputeCycle();
  strictEqual(compute.call(card), 'Margaret Okonkwo');
});

check('§11 expression memoization can be disabled', () => {
  let reads = 0;
  const card = {
    get severity() {
      reads++;
      return 'Moderate';
    },
  };
  const compute = expression('Severity', { memoize: false });
  strictEqual(compute.call(card), 'Moderate');
  strictEqual(compute.call(card), 'Moderate');
  strictEqual(reads, 2);
  strictEqual(compute.bxl.memoize, false);
});

check('§11 expression factory enforces derive profile at construction', () => {
  let message = '';
  try {
    expression(jq`now`);
  } catch (error) {
    message = (error as Error).message;
  }
  ok(message.includes('computeVia expression violates the derive profile'));
  ok(message.includes('derive-call-banned'));
  ok(message.includes('now'));
});

// A computed field is stored and reused on later reads, so a value that
// depended on whichever request last wrote the card would be wrong for every
// reader after that one — which is what the derive profile denies the
// request-context builtins for, `realmConfig` among them.
check('§11 expression factory rejects a realm-setting read', () => {
  let message = '';
  try {
    expression(jq`realmConfig("approver")`);
  } catch (error) {
    message = (error as Error).message;
  }
  ok(message.includes('derive-call-banned'), message);
  ok(message.includes('realmConfig'), message);
});

check('§11 expression factory rejects raw jq error()', () => {
  let message = '';
  try {
    expression(jq`error("not a computed field")`);
  } catch (error) {
    message = (error as Error).message;
  }
  ok(message.includes('derive-call-banned'));
  ok(message.includes('error'));
});

// ---------------------------------------------------------------- §11b

check('§11b bxl`…` evaluates the same as bxl(fx`…`)', () => {
  const tag = bxl`ROUND(BpSystolic / BpDiastolic, 2) & " " & Severity`;
  const call = bxl(fx`ROUND(BpSystolic / BpDiastolic, 2) & " " & Severity`);
  const card = { ...baselinePatient.vitals, severity: 'Moderate' };
  strictEqual(tag.call(card), '1.57 Moderate');
  strictEqual(tag.call(card), call.call(card));
  strictEqual(tag.bxl.source, call.bxl.source);
  strictEqual(tag.bxl.compiledSource, call.bxl.compiledSource);
});

check('§11b bxl`…` keeps BXL \\(…) interpolation verbatim', () => {
  const compute = bxl`"\(.firstName)/\(.lastName)"`;
  strictEqual(compute.bxl.source, '"\\(.firstName)/\\(.lastName)"');
  strictEqual(compute.call(baselinePatient), 'Margaret/Okonkwo');
});

check('§11b bxl`…` enforces the derive profile', () => {
  throws(() => bxl`NOW()`, /derive-call-banned/);
});

check('§11b bxl`…` rejects a JavaScript interpolation', () => {
  const label = 'Severity';
  throws(
    // @ts-expect-error the tag types its interpolations as never[]
    () => bxl`${label} & "!"`,
    /does not accept JavaScript \$\{…\} interpolation/,
  );
});

check('§11b the call form is unchanged beside the tag', () => {
  strictEqual(bxl('Severity').call(baselinePatient), 'Moderate');
  strictEqual(bxl(jq`.severity`).call(baselinePatient), 'Moderate');
  strictEqual(
    bxl(fx`Severity`, { memoize: false }).bxl.memoize,
    false,
    'options still reach the call form',
  );
});

// ---------------------------------------------------------------- §11c

const invoice = { subtotal: 200, discountPercent: 10, fee: 99 };

check('§11c bxl.with tag calls an imported helper', () => {
  const compute = bxl.with({ netOf })`netOf(Subtotal; DiscountPercent)`;
  strictEqual(compute.call(invoice), 180);
  strictEqual(compute.bxl.source, 'netOf(Subtotal; DiscountPercent)');
  strictEqual(compute.bxl.helpers?.netOf, netOf.source);
});

check('§11c bxl.with nests helpers, and a parameter shadows a builtin', () => {
  const floored = bxl.with({
    clampMin,
    netOf,
  })`clampMin(netOf(Subtotal; DiscountPercent); 500)`;
  strictEqual(floored.call(invoice), 500);
  const unfloored = bxl.with({
    clampMin,
    netOf,
  })`clampMin(netOf(Subtotal; DiscountPercent); 0)`;
  strictEqual(unfloored.call(invoice), 180);
});

check('§11c bxl.with call form takes jq and { as }', () => {
  class Money {
    net?: number;
  }
  const compute = bxl.with({ netOf })(
    jq`{ net: netOf(.subtotal; .discountPercent) }`,
    { as: Money },
  );
  const value = compute.call(invoice);
  ok(value instanceof Money);
  strictEqual(value.net, 180);
});

check('§11c bxl.with takes a namespace import under its def name', () => {
  const compute = bxl.with({ netOf: money.netOf })`netOf(Subtotal; 50)`;
  strictEqual(compute.call(invoice), 100);
});

check(
  '§11c a helper calls another helper the formula passes, in any key order',
  () => {
    // netWithFee calls netOf and fee; the keys list the caller first.
    const compute = bxl.with({
      netWithFee,
      fee,
      netOf,
    })`netWithFee(Subtotal; DiscountPercent)`;
    strictEqual(compute.call(invoice), 185);
  },
);

check('§11c a zero-arity helper wins over a field label it shares', () => {
  const schema = {
    fields: [
      { key: 'subtotal', label: 'Subtotal' },
      { key: 'fee', label: 'Fee' },
    ],
  };
  const compute = bxl.with({ fee })(fx`Subtotal + fee`, { schema });
  strictEqual(compute.call(invoice), 205);
  // The same holds inside another helper's body.
  const plus = fx`def plus(x): x + fee;`;
  const viaHelper = bxl.with({ plus, fee })(fx`plus(Subtotal)`, { schema });
  strictEqual(viaHelper.call(invoice), 205);
});

check('§11c a lazy builtin is in scope before its extension loads', () => {
  // This suite never loads the formula extensions, so PMT isn't registered
  // yet; building the formula must not refuse it.
  const compute = bxl.with({ netOf })`PMT(0.1; 2; netOf(Subtotal; 10))`;
  strictEqual(compute.bxl.source, 'PMT(0.1; 2; netOf(Subtotal; 10))');
});

check('§11c a key must equal its helper def name', () => {
  throws(
    () => bxl.with({ net: netOf })`net(Subtotal; 10)`,
    /key net must equal its helper's def name, netOf/,
  );
});

check('§11c a call to a helper not passed to bxl.with is refused', () => {
  throws(
    () => bxl.with({ clampMin })`netOf(Subtotal; 10)`,
    /netOf\/2 is not a builtin or a helper in scope/,
  );
  // A helper's own calls are in scope only through the formula's keys too.
  throws(
    () => bxl.with({ netWithFee, fee })`netWithFee(Subtotal; 10)`,
    /netOf\/2 is not a builtin or a helper in scope/,
  );
  // A comma makes one argument, so the call misses the two-parameter def.
  throws(
    () => bxl.with({ netOf })`netOf(Subtotal, DiscountPercent)`,
    /netOf takes 2 arguments, but a call passes 1; separate a helper's arguments with ";"/,
  );
});

check('§11c scope is lexical: a call into another def is refused', () => {
  // `amount` is netOf's parameter, visible only inside netOf's body.
  throws(
    () =>
      bxl.with({ netOf, leak: jq`def leak: amount;` })(
        jq`netOf(.subtotal; 10) + leak`,
      ),
    /amount\/0 is not a builtin or a helper in scope/,
  );
  throws(
    () => bxl.with({})(jq`length(1)`),
    /the builtin length takes 0 arguments, but a call passes 1/,
  );
});

check('§11c a helper named like an Excel function is refused', () => {
  // A readable call `sum(a; b)` compiles to SUM([a, b]), so the helper would
  // be silently skipped; an fx `def round(x; n)` compiles to ROUND.
  throws(
    () => bxl.with({ sum: jq`def sum(a; b): a + b;` })`sum(Subtotal; 1)`,
    /helper sum shares its name with a builtin/,
  );
  throws(
    () => bxl.with({ round: fx`def round(x; n): x;` })(jq`round(.subtotal; 2)`),
    /helper round compiles to def ROUND\/2/,
  );
});

check('§11c an fx helper that reads a root field under a schema', () => {
  const schema = {
    fields: [
      { key: 'subtotal', label: 'Subtotal' },
      {
        key: 'items',
        label: 'Items',
        kind: 'array' as const,
        item: { fields: [{ key: 'price', label: 'Price' }] },
      },
    ],
  };
  // Inside the select, `Subtotal` is the card's, so the helper binds $root.
  const overSubtotal = fx`def overSubtotal: [Items[] | select(.price > Subtotal)] | length;`;
  const compute = bxl.with({ overSubtotal })(fx`overSubtotal`, { schema });
  strictEqual(
    compute.call({ subtotal: 10, items: [{ price: 5 }, { price: 20 }] }),
    1,
  );
});

check('§11c a helper may open with a # comment', () => {
  const commented = jq`# the net after a discount
def commented(x): x - 1; # trailing`;
  strictEqual(bxl.with({ commented })`commented(Subtotal)`.call(invoice), 199);
});

check('§11c a helper cycle across two modules is refused', () => {
  throws(
    () => bxl.with({ halve, double })`halve(Subtotal)`,
    /derive-def-recursive/,
  );
});

check('§11c the derive profile applies inside a helper', () => {
  throws(
    () => bxl.with({ stamp: fx`def stamp: NOW();` })`stamp`,
    /derive-call-banned/,
  );
});

check('§11c bxl.with refuses a value that is not a helper', () => {
  throws(
    // @ts-expect-error bxl.with takes Record<string, BxlHelper>
    () => bxl.with({ fee: 'def fee: 5;' })`fee`,
    /fee is not a BXL helper/,
  );
  throws(
    // @ts-expect-error a compute function is not a helper
    () => bxl.with({ total: bxl`Subtotal` })`total`,
    /total is not a BXL helper/,
  );
  throws(
    () => bxl.with({ fee: fx`def fee: 5; def other: 6;` })`fee`,
    /must hold exactly one def/,
  );
  throws(
    // @ts-expect-error the call form takes an fx or jq literal, not a string
    () => bxl.with({ netOf })('netOf(Subtotal; 10)'),
    /not a plain string/,
  );
});

check('§11c bxl.with tag rejects a JavaScript interpolation', () => {
  const pct = 10;
  throws(
    // @ts-expect-error the tag types its interpolations as never[]
    () => bxl.with({ netOf })`netOf(Subtotal; ${pct})`,
    /does not accept JavaScript \$\{…\} interpolation/,
  );
});

// ---------------------------------------------------------------- §11a

check('§11a fx`…` enables readable BXL (Excel-style)', () => {
  const compute = expression(fx`ROUND(BpSystolic / BpDiastolic, 2)`);
  // 138/88 = 1.5681… → ROUND(2) = 1.57.
  strictEqual(compute.call(baselinePatient.vitals), 1.57);
});

check(
  '§11a Excel #N/A from IFS with no match returns null (not a crash)',
  () => {
    // The realm pattern: a guarded IFS that misses every branch raises
    // `#N/A`. `bxl()` catches Excel sentinels at the boundary and
    // surfaces null, so a StringField/NumberField gets a clean empty
    // value instead of a crashed indexer.
    const compute = expression(
      fx`IFS(BpSystolic >= 200, "crisis", BpSystolic >= 180, "stage2")`,
    );
    strictEqual(compute.call({ bpSystolic: 90 }), null);
  },
);

check('§11a `as: Cls` materializes a plain object as an instance', () => {
  // No Boxel runtime here — `getFields` is unavailable so the factory
  // falls back to `new Cls(); Object.assign(instance, raw)`. That's
  // the contract for non-realm consumers (Node tools, tests).
  class StatusPanel {
    label: string = '';
    tone: string = '';
  }
  const compute = expression(jq`{ label: "Stable", tone: "blue" }`, {
    as: StatusPanel,
  });
  const out = compute.call(baselinePatient) as StatusPanel;
  ok(out instanceof StatusPanel, 'output is an instance of the shape class');
  strictEqual(out.label, 'Stable');
  strictEqual(out.tone, 'blue');
});

check('§11a `as: Cls` over an array materializes each entry', () => {
  class MedSummary {
    name: string = '';
    doseMg: number = 0;
  }
  const compute = expression(
    jq`[.medications[] | { name: .name, doseMg: .doseMg }]`,
    { as: MedSummary },
  );
  const out = compute.call(baselinePatient) as MedSummary[];
  ok(Array.isArray(out));
  strictEqual(out.length, 2);
  ok(out.every((entry) => entry instanceof MedSummary));
  strictEqual(out[0].name, 'Metoprolol');
  strictEqual(out[1].doseMg, 5);
});

check('§11a `as: Cls` returns null for null input (no instance)', () => {
  class StatusPanel {
    label: string = '';
  }
  const compute = expression(jq`null`, { as: StatusPanel });
  strictEqual(compute.call(baselinePatient), null);
});

check('§11a empty-vitals computeVia returns null, not undefined', () => {
  // The factory normalizes empty jq output to null so a Boxel
  // NumberField doesn't render `undefined`.
  const compute = expression(jq`.vitals.bpSystolic / .vitals.bpDiastolic`);
  strictEqual(compute.call(fuzzEmptyVitals), null);
});

// ----------------------------------------------------------------

console.log(
  `BXL Boxel expression factory: ${pass}/${pass + fail} cases passed`,
);
if (fail > 0) {
  console.log('Failures:');
  for (const f of failures) console.log(f);
  process.exit(1);
}
