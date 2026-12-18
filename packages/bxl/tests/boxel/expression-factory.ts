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
