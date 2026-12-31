// Drift guard for the card-authoring skill.
//
// The `bxl-authoring` agent skill (`skills/bxl-authoring/SKILL.md` in
// cardstack/boxel-skills, read from the clone of the release this repo pins)
// teaches card authors a set of concrete behaviors — which tag preserves
// `\(…)`, what the derive profile refuses, how an aggregate reads a
// collection, what a blank input produces. It ships to authors who cannot run
// the engine to check, so each behavioral claim is pinned here twice:
//
//   1. The snippet the skill shows must still appear in the skill text, so a
//      rewrite that changes an example has to come through this file.
//   2. The behavior that snippet claims must still hold against the engine.
//
// What that does and does not cover is worth stating plainly, because a guard
// trusted past its reach is worse than none. It covers the engine behaviors
// reachable from plain Node: tag dispatch, every derive refusal and every
// allowed form, the aggregate-collect rules, the blank-input table, sentinel
// versus non-sentinel failure, the date-function zone sweep, the default
// memoization, `{ as: … }` shapes, and self-enumeration. `bxl.with` is covered
// by `expression-factory.ts` instead. Two things it cannot check:
//
//   - Prose. A `shows()` snippet proves the example is still on the page, not
//     that the sentence around it still says the right thing. The reason
//     columns, the guidance paragraphs, and §7/§10's architectural claims are
//     read by people, not by this file.
//   - Anything needing a live card runtime. Query-backed inverse staleness and
//     the `{ id }` clip across a cycle are pinned by the host integration
//     suites the skill names, and the last case here asserts those pointers
//     resolve. §10's stale-paint interaction with Glimmer's render flush is NOT
//     pinned anywhere — it follows from runloop ordering. The per-microtask
//     cache behind it is what is pinned.

import { existsSync, readFileSync } from 'node:fs';
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import {
  BXL_DERIVE_DENIED_CALLS,
  bxl,
  evaluateBxl,
  expr,
  expression,
  fx,
  jq,
  loadAllFormulaExtensions,
} from '../../src/index.ts';
import { categoryForBxlFunction } from '../../src/bxl/profiles/function-safety.ts';
import { ensureBoxelSkills } from '../../../boxel-cli/scripts/boxel-skills.mts';

// The host folds every lazy formula family into the default library set before
// serving `@cardstack/bxl` to card code, so a card reaches `NPV` and `isEmail`
// as readily as `ROUND`. Do the same here or those cases would assert against a
// narrower library than the skill's audience has.
await loadAllFormulaExtensions();

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const SKILL_PATH = join(ensureBoxelSkills(), 'bxl-authoring', 'SKILL.md');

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

if (!existsSync(SKILL_PATH)) {
  console.log(`FAIL: the authoring skill is not at ${SKILL_PATH}`);
  process.exit(1);
}
const skill = readFileSync(SKILL_PATH, 'utf8');
// Runs of whitespace collapse, so rewrapping a paragraph or realigning a table
// column is not a failure — only changing what an example says is.
const flatten = (text: string) => text.replace(/\s+/g, ' ');
const skillFlat = flatten(skill);

/** Asserts the skill still shows this snippet. */
function shows(snippet: string) {
  ok(
    skillFlat.includes(flatten(snippet)),
    `the skill no longer shows \`${snippet}\` — update this case with it`,
  );
}

/**
 * The names the paragraph introduced by `lead` lists, read as its backticked
 * spans. Exact tokens rather than substrings: `env` must not be satisfied by
 * some longer word that happens to contain it, and a name must not count as
 * listed because it appears inside a neighbouring code span.
 */
function listedNames(lead: string): string[] {
  const start = skill.indexOf(lead);
  ok(start !== -1, `the skill no longer has a "${lead}" paragraph`);
  const end = skill.indexOf('\n\n', start);
  const body = flatten(skill.slice(start, end === -1 ? undefined : end));
  return Array.from(body.matchAll(/`([^`]+)`/g), (match) => match[1].trim());
}

/**
 * Asserts the paragraph lists exactly `covered` — every name the cases below
 * exercise, and nothing else. An entry added to the skill without a case, moved
 * between the two lists, or dropped from either fails here.
 */
function listsExactly(lead: string, covered: Array<string | string[]>) {
  deepStrictEqual(
    listedNames(lead).sort(),
    covered.flat().sort(),
    `the "${lead}" list and this suite's cases have diverged`,
  );
}

const REFUSED_LEAD = 'Refused: volatile calls';
const ALLOWED_LEAD = 'Allowed and useful:';

// ------------------------------------------------- tag dispatch

check('a plain string drops the backslash before `(`', () => {
  shows('bxl(\'"\\(.bpSystolic)/\\(.bpDiastolic)"\')');
  // The escape is the subject of the case, so the source is spelled the way an
  // author spells it and the assertion below shows what JS hands on.
  // eslint-disable-next-line no-useless-escape -- the useless escape IS the trap
  const asAuthorTyped = '"\(.bpSystolic)/\(.bpDiastolic)"';
  strictEqual(
    evaluateBxl(asAuthorTyped, { bpSystolic: 120, bpDiastolic: 80 }).value,
    '(.bpSystolic)/(.bpDiastolic)',
    'the interpolation is inert, and nothing throws to say so',
  );
});

check('either tag preserves the interpolation', () => {
  shows('bxl(jq`"\\(.bpSystolic)/\\(.bpDiastolic)"`)');
  shows('Either tag preserves it — both read the raw strings');
  const bp = { bpSystolic: 120, bpDiastolic: 80 };
  strictEqual(
    expression(jq`"\(.bpSystolic)/\(.bpDiastolic)"`).call(bp),
    '120/80',
  );
  strictEqual(
    expression(fx`"\(.bpSystolic)/\(.bpDiastolic)"`).call(bp),
    '120/80',
    'fx reads String.raw too, so the checklist must say tagged, not jq-tagged',
  );
});

check('a PascalCase label inside an interpolation is not resolved', () => {
  shows("throws `'PaidAmount/0' is not defined` the first");
  shows('Write the path — `` fx`"\\(.paidAmount) paid"` ``');
  const card = { paidAmount: 10 };
  // Construction is fine either way; the failure waits for the first read.
  const unresolved = expression(fx`"\(PaidAmount) paid"`);
  let message = '';
  try {
    unresolved.call(card);
  } catch (error) {
    message = (error as Error).message;
  }
  ok(
    message.includes(`'PaidAmount/0' is not defined`),
    `expected an undefined-function throw, got: ${message.split('\n')[0]}`,
  );
  strictEqual(
    expression(fx`"\(.paidAmount) paid"`).call(card),
    '10 paid',
    'the path spelling is what works',
  );
});

check('the tag table rows still read true', () => {
  // The "Why" column is the reason an author picks a tag, so it is pinned with
  // the row rather than left to prose.
  shows(
    '| `\\(…)` jq interpolation                     | `` jq`…` ``     | A plain string drops the backslash — see trap 4        |',
  );
  shows(
    '| Bare PascalCase field labels (`PaidAmount`) | `` fx`…` ``     | The compiler resolves them to `.paidAmount`            |',
  );
  strictEqual(expression(fx`PaidAmount`).bxl.compiledSource, '.paidAmount');
  strictEqual(
    expression('PaidAmount').bxl.compiledSource,
    '.paidAmount',
    'a plain string compiles like fx, which the row below the table states',
  );
});

check('the bxl tag is the call form with nothing to wrap', () => {
  shows('computeVia: bxl`ROUND((PaidAmount + ReserveAmount) * 100) / 100`');
  shows(
    '| Readable BXL, no options                    | `` bxl`…` ``    | Same as ``bxl(fx`…`)``, with nothing to wrap           |',
  );
  const tagged = bxl`ROUND((PaidAmount + ReserveAmount) * 100) / 100`;
  const called = bxl(fx`ROUND((PaidAmount + ReserveAmount) * 100) / 100`);
  deepStrictEqual(tagged.bxl, called.bxl);
  const card = { paidAmount: 10.256, reserveAmount: 5 };
  strictEqual(tagged.call(card), 15.26);
  strictEqual(called.call(card), 15.26);
});

check('a JavaScript ${…} in the bxl tag throws', () => {
  shows('A `${…}` is a type error, and it throws when the class body runs');
  const rate = 2;
  let message = '';
  try {
    // @ts-expect-error -- the tag types its interpolations as never
    void bxl`Subtotal * ${rate}`;
  } catch (error) {
    message = (error as Error).message;
  }
  ok(
    message.includes('does not accept JavaScript ${…} interpolation'),
    `expected an interpolation throw, got: ${message || '(no throw)'}`,
  );
});

check('expression and expr take only the call form', () => {
  shows(
    "`expression` and `expr` are older aliases of `bxl`, and a definition can't use them",
  );
  // Only the types refuse the tag form, so `lint:types` is what holds this.
  // @ts-expect-error -- the alias is typed without the tag overload
  void expression`Subtotal * 2`;
  // @ts-expect-error -- the alias is typed without the tag overload
  void expr`Subtotal * 2`;
});

check('IF is the Excel function, if/then/end is the jq construct', () => {
  shows(
    '`IF(cond, t, f)` is the Excel function, `if cond then … end` is the jq',
  );
  strictEqual(
    expression(fx`IF(.status == "Open", 1, 0)`).call({ status: 'Open' }),
    1,
  );
  strictEqual(
    expression(fx`if Status == "Open" then 1 else 0 end`).call({
      status: 'Open',
    }),
    1,
  );
});

// ------------------------------------------------- the derive profile

/** The diagnostic code `expression()` throws for a rejected source. */
function rejectionCode(make: () => unknown): string {
  try {
    make();
  } catch (error) {
    const match = /derive-[a-z-]+/.exec((error as Error).message);
    if (match) return match[0];
    return `no derive code in: ${(error as Error).message.split('\n')[0]}`;
  }
  return 'accepted';
}

check('the diagnostic the skill quotes is the one the factory throws', () => {
  shows(
    'derive-call-banned: Profile.derive is for deterministic write/index-time',
  );
  shows('cannot use call TODAY: volatile calls are not stable write-time');
  let message = '';
  try {
    expression(fx`TODAY()`);
  } catch (error) {
    message = (error as Error).message;
  }
  ok(
    message.startsWith('computeVia expression violates the derive profile:'),
    `unexpected preamble: ${message.split('\n')[0]}`,
  );
  ok(
    message.includes(
      'derive-call-banned: Profile.derive is for deterministic write/index-time computation and cannot use call TODAY: volatile calls are not stable write-time derivations.',
    ),
    'the quoted diagnostic no longer matches',
  );
});

check('every call the skill lists as refused is refused', () => {
  shows(
    'Refused: volatile calls (`TODAY`, `NOW`, `RAND`, `RANDBETWEEN`, and the two clock-reading validator helpers `isAfter` / `isBefore`)',
  );
  shows('Compare the `tojson` text of two stored dates instead');
  // Each entry: the names it covers in the skill's list, a source that reaches
  // them, and the diagnostic code the factory must answer with.
  const refused: Array<[string | string[], () => unknown, string]> = [
    ['TODAY', () => expression(fx`TODAY()`), 'derive-call-banned'],
    ['NOW', () => expression(fx`NOW()`), 'derive-call-banned'],
    ['RAND', () => expression(fx`RAND()`), 'derive-call-banned'],
    [
      'RANDBETWEEN',
      () => expression(fx`RANDBETWEEN(1, 6)`),
      'derive-call-banned',
    ],
    ['@User', () => expression(fx`@User.id`), 'derive-context-banned'],
    ['@Env', () => expression(fx`@Env.region`), 'derive-context-banned'],
    ['$new', () => expression(fx`$new.total`), 'derive-context-banned'],
    ['$old', () => expression(fx`$old.total`), 'derive-context-banned'],
    [
      'def',
      () =>
        expression(
          jq`def countdown: if . > 0 then . - 1 | countdown else . end; countdown`,
        ),
      'derive-def-recursive',
    ],
    [
      ['try', 'catch'],
      () => expression(jq`try .a catch "x"`),
      'derive-try-banned',
    ],
    ['error', () => expression(jq`error("boom")`), 'derive-call-banned'],
    [
      ['label', 'break'],
      () => expression(jq`label $out | .a, break $out`),
      'derive-control-flow-banned',
    ],
    ['=', () => expression(jq`.total = 5`), 'derive-assignment-banned'],
    ['|=', () => expression(jq`.total |= . + 1`), 'derive-assignment-banned'],
    [
      '..',
      () => expression(jq`.. | numbers`),
      'derive-recursive-descent-banned',
    ],
    ['@csv', () => expression(jq`[.a, .b] | @csv`), 'derive-format-banned'],
    ['debug', () => expression(jq`debug`), 'derive-call-banned'],
    ['env', () => expression(jq`env`), 'derive-call-banned'],
    ['stderr', () => expression(jq`stderr`), 'derive-call-banned'],
    ['halt', () => expression(jq`halt`), 'derive-call-banned'],
    ['input', () => expression(jq`input`), 'derive-call-banned'],
    ['builtins', () => expression(jq`builtins | length`), 'derive-call-banned'],
    [
      'isAfter',
      () => expression(fx`isAfter(StartDate, EndDate)`),
      'derive-call-banned',
    ],
    [
      'isBefore',
      () => expression(fx`isBefore(StartDate, EndDate)`),
      'derive-call-banned',
    ],
  ];
  listsExactly(
    REFUSED_LEAD,
    refused.map(([names]) => names),
  );
  for (const [names, make, code] of refused) {
    strictEqual(rejectionCode(make), code, `${names} should be ${code}`);
  }
});

/**
 * Call names the `derive` profile bans that the skill deliberately does not
 * name, each with the category its refusal falls under. The skill states those
 * categories — "control and side-effect calls", "runtime metadata" — and names
 * the members an author might plausibly reach for; these are the rest.
 *
 * This list exists so the case below can be anchored to the engine instead of
 * to this suite. Comparing the skill's list against the cases above alone is a
 * closed loop: a ban neither of them enumerated is invisible to both, which is
 * how `isAfter` / `isBefore` stayed missing from a page that blessed the
 * validator helpers they sit among.
 */
const REFUSALS_NOT_WORTH_NAMING = new Map<string, string>([
  ['HALT_ERROR', 'controlOrSideEffect'],
  ['INPUT_FILENAME', 'controlOrSideEffect'],
  ['INPUT_LINE_NUMBER', 'controlOrSideEffect'],
  ['GET_JQ_ORIGIN', 'metadata'],
  ['GET_PROG_ORIGIN', 'metadata'],
  ['GET_SEARCH_LIST', 'metadata'],
  // Not a name a card author can even reach: the parser rejects it as an
  // unexpected keyword before the profile gets a say.
  ['MODULEMETA', 'metadata'],
  // The request-context builtins belong to the mutation dialect, and the
  // library that carries them is not in the set a card resolves against — a
  // computed field naming one gets `'params/1' is not defined` before the
  // profile has a say. The `derive` ban is the second line of that defense,
  // not something a card author needs to be taught around.
  ['ACTOR', 'requestContext'],
  ['INSTANCE', 'requestContext'],
  ['PARAMS', 'requestContext'],
  ['REALMCONFIG', 'requestContext'],
  // `policy()` is only meaningful in the policy profile. The authoring skill
  // describes derive and does not need to teach policy-card access there.
  ['POLICY', 'requestContext'],
]);

check('the skill accounts for every call the derive profile bans', () => {
  const listed = new Set(
    listedNames(REFUSED_LEAD).map((name) => name.toUpperCase()),
  );
  const unaccounted: string[] = [];
  for (const denied of BXL_DERIVE_DENIED_CALLS) {
    if (listed.has(denied)) continue;
    const waived = REFUSALS_NOT_WORTH_NAMING.get(denied);
    if (waived) {
      // A waiver is only honest while the ban really falls under the category
      // the skill describes it by.
      strictEqual(
        categoryForBxlFunction(denied),
        waived,
        `${denied} is waived as ${waived} but the engine classes it otherwise`,
      );
      continue;
    }
    unaccounted.push(denied);
  }
  deepStrictEqual(
    unaccounted,
    [],
    `the derive profile bans these and the skill neither names nor waives them: ${unaccounted.join(', ')}`,
  );
});

check(
  'every form the skill lists as allowed runs and produces its value',
  () => {
    shows('Allowed and useful: `IFERROR` / `IFNA` · optional access (`.a?`)');
    // Constructing proves nothing on its own: the derive profile only screens the
    // names it bans, so a name the registry has never heard of constructs too.
    // Each of these therefore evaluates, and an unknown name is the control.
    const card = {
      amount: 4,
      claims: [{ paid: 10 }, { paid: 5 }],
      cashFlows: [-100, 60, 60],
      email: 'ops@example.com',
      items: [1, 2, 3],
      startDate: '2026-04-30',
      status: 'Open',
      a: 7,
    };
    const allowed: Array<[string | string[], () => unknown, unknown]> = [
      ['IFERROR', () => expression(fx`IFERROR(Amount, 0)`).call(card), 4],
      ['IFNA', () => expression(fx`IFNA(Amount, 0)`).call(card), 4],
      ['.a?', () => expression(jq`.a?`).call(card), 7],
      ['SUM', () => expression(fx`SUM([Claims[].Paid])`).call(card), 15],
      [
        'AVERAGE',
        () => expression(fx`AVERAGE([Claims[].Paid])`).call(card),
        7.5,
      ],
      ['COUNT', () => expression(fx`COUNT([Claims[].Paid])`).call(card), 2],
      [
        'NPV',
        () => expression(fx`ROUND(NPV(0.1, CashFlows), 4)`).call(card),
        3.7566,
      ],
      ['isEmail', () => expression(fx`isEmail(Email)`).call(card), true],
      ['isDate', () => expression(fx`isDate(StartDate)`).call(card), true],
      [
        'LET',
        () => expression(fx`LET(t, SUM([Claims[].Paid]), t > 100)`).call(card),
        false,
      ],
      ['. as $x | …', () => expression(jq`. as $x | $x.a`).call(card), 7],
      [
        'reduce',
        () => expression(jq`reduce .items[] as $i (0; . + $i)`).call(card),
        6,
      ],
      [
        'foreach',
        () =>
          expression(jq`[foreach .items[] as $i (0; . + $i)] | last`).call(
            card,
          ),
        6,
      ],
      [
        'def',
        () =>
          expression(jq`def double: . * 2; .items | map(double) | add`).call(
            card,
          ),
        12,
      ],
      [
        'group_by',
        () => expression(jq`[.claims[]] | group_by(.paid) | length`).call(card),
        2,
      ],
      [
        'unique',
        () => expression(jq`[.claims[] | .paid] | unique | length`).call(card),
        2,
      ],
      ['to_entries', () => expression(jq`to_entries | length`).call(card), 8],
      ['keys', () => expression(jq`keys | length`).call(card), 8],
      ['tojson', () => expression(jq`tojson | length > 0`).call(card), true],
    ];
    listsExactly(
      ALLOWED_LEAD,
      allowed.map(([names]) => names),
    );
    for (const [names, run, expected] of allowed) {
      // One evaluation per case: a throw and a wrong value are distinguished by
      // where this lands, not by running the source twice.
      let value: unknown;
      try {
        value = run();
      } catch (error) {
        throw new Error(
          `${names} threw instead of evaluating: ${(error as Error).message.split('\n')[0]}`,
          { cause: error },
        );
      }
      strictEqual(value, expected, `${names} produced the wrong value`);
    }

    const unknown = expression(fx`TOTALLYFAKE(1)`);
    let controlMessage = '';
    try {
      unknown.call(card);
    } catch (error) {
      controlMessage = (error as Error).message;
    }
    ok(
      controlMessage.includes('is not defined'),
      'control: an unknown function name must fail on read, or the cases above prove nothing',
    );
  },
);

check('a def helper follows the derive rules, in its body too', () => {
  shows(
    'def lineTotal: .quantity * .unitPrice; def taxed: lineTotal * 1.2; .lineItems | map(taxed)',
  );
  deepStrictEqual(
    expression(
      jq`def lineTotal: .quantity * .unitPrice; def taxed: lineTotal * 1.2; .lineItems | map(taxed)`,
    ).call({
      lineItems: [
        { quantity: 2, unitPrice: 5 },
        { quantity: 1, unitPrice: 20 },
      ],
    }),
    [12, 24],
  );

  shows('`` jq`def stamp: NOW(); stamp` `` is refused the same way `NOW()` is');
  strictEqual(
    rejectionCode(() => expression(jq`def stamp: NOW(); stamp`)),
    'derive-call-banned',
  );

  shows(
    'A helper that calls itself, directly or through another helper, is refused with `derive-def-recursive`',
  );
  strictEqual(
    rejectionCode(() =>
      expression(
        jq`def even: if . == 0 then true else . - 1 | odd end; def odd: if . == 0 then false else . - 1 | even end; .n | even`,
      ),
    ),
    'derive-def-recursive',
  );
  shows('jq`reduce range(1; .n + 1) as $i (1; . * $i)`');
  strictEqual(
    expression(jq`reduce range(1; .n + 1) as $i (1; . * $i)`).call({ n: 5 }),
    120,
  );
});

check('a helper parameter wins over the field label it matches', () => {
  shows(
    'fx`def netOf(Subtotal): Subtotal - Subtotal * DiscountPercent / 100; netOf(50)`',
  );
  const card = { subtotal: 200, discountPercent: 10 };
  strictEqual(
    expression(
      fx`def netOf(Subtotal): Subtotal - Subtotal * DiscountPercent / 100; netOf(50)`,
    ).call(card),
    45,
  );
  shows('with a parameter `subtotal`, a body that writes `Subtotal` reads the');
  strictEqual(
    expression(fx`def echo(subtotal): Subtotal; echo(50)`).call(card),
    200,
  );
});

// ------------------------------------------------- aggregates over collections

const twoClaims = { claims: [{ paid: 10 }, { paid: 5 }] };

check('an aggregate over a stream runs per element', () => {
  shows(
    '// WRONG — compiles to SUM(.claims[].paid); with two claims the field gets [10, 5]',
  );
  const compute = expression(fx`SUM(Claims[].Paid)`);
  strictEqual(compute.bxl.compiledSource, 'SUM(.claims[].paid)');
  deepStrictEqual(compute.call(twoClaims), [10, 5]);
});

check('collecting first aggregates once', () => {
  shows('computeVia: bxl`SUM([Claims[].Paid])`;');
  const compute = bxl`SUM([Claims[].Paid])`;
  strictEqual(compute.bxl.compiledSource, 'SUM([.claims[].paid])');
  strictEqual(compute.call(twoClaims), 15);
});

check('the WRONG example is the uncollected one', () => {
  // Pinning the two code lines against their comments, not just the sources:
  // swapping them would otherwise leave both snippets on the page and teach the
  // exact inverse of the trap.
  shows(
    '// WRONG — compiles to SUM(.claims[].paid); with two claims the field gets [10, 5]\ncomputeVia: bxl`SUM(Claims[].Paid)`;',
  );
  shows(
    '// RIGHT — collect first, then aggregate: 15\ncomputeVia: bxl`SUM([Claims[].Paid])`;',
  );
  shows(
    '// RIGHT — the jq spelling, with a fallback for the empty case\ncomputeVia: bxl(jq`[.claims[] | .paidAmount] | add // 0`);',
  );
  const compute = expression(jq`[.claims[] | .paidAmount] | add // 0`);
  strictEqual(compute.call({ claims: [] }), 0);
  strictEqual(
    compute.call({ claims: [{ paidAmount: 10 }, { paidAmount: 5 }] }),
    15,
  );
});

check('the collect rule is only for the argument that iterates', () => {
  shows('Collect **the argument that iterates**, and only that one');
  shows(
    '`SUM(Amounts)` over a `containsMany(NumberField)` is correct as it stands',
  );
  strictEqual(
    expression(fx`SUM(Amounts)`).call({ amounts: [10, 5] }),
    15,
    'an array-valued field is one value already',
  );

  shows('`SUM(Paid, Reserve)` compiles to');
  shows('`SUM([.paid, .reserve])`, and even `SUM(Claims[].Paid, 0)` becomes');
  shows('`SUM([.claims[].paid, 0])`');
  strictEqual(
    expression(fx`SUM(Paid, Reserve)`).bxl.compiledSource,
    'SUM([.paid, .reserve])',
  );
  const multiArg = expression(fx`SUM(Claims[].Paid, 0)`);
  strictEqual(multiArg.bxl.compiledSource, 'SUM([.claims[].paid, 0])');
  strictEqual(
    multiArg.call(twoClaims),
    15,
    'a comma list collects, so the multi-argument spelling never showed the trap',
  );

  shows('**Never wrap a scalar parameter.** `ROUND([1.234], 2)` and');
  shows(
    '`NPV([0.1], CashFlows)` hand an array to a function that wants a number',
  );
  strictEqual(
    expression(fx`ROUND([1.234], 2)`).call({}),
    null,
    'a wrapped scalar blanks the field',
  );
  strictEqual(
    expression(fx`NPV([0.1], CashFlows)`).call({ cashFlows: [-100, 60, 60] }),
    null,
  );
  strictEqual(
    expression(fx`ROUND(NPV(0.1, CashFlows), 4)`).call({
      cashFlows: [-100, 60, 60],
    }),
    3.7566,
    'unwrapped, the same call works',
  );
});

check('some field names need the dot form', () => {
  shows('`Not` gives `false` with no error');
  strictEqual(bxl`Not`.call({ not: 'v' }), false);
  shows('Write `.end`, `.x`, `.q1`, `.URL` and `.not`');
  const card = { end: 'a', x: 'b', q1: 'c', URL: 'd', not: 'e' };
  deepStrictEqual(bxl`[.end, .x, .q1, .URL, .not]`.call(card), [
    'a',
    'b',
    'c',
    'd',
    'e',
  ]);
});

check('a quoted label with no schema fails loudly', () => {
  shows(
    'A quoted multi-word label is text, and a path through one fails loudly',
  );
  shows('(`Cannot index string with string`)');
  let message = '';
  try {
    evaluateBxl('SUM("Line Item"."Line Total")', { lineItems: [] });
  } catch (error) {
    message = (error as Error).message;
  }
  ok(
    message.includes('Cannot index string with string'),
    `unexpected message: ${message.split('\n')[0]}`,
  );
});

check('the factory exposes the compiled jq and the dependency list', () => {
  shows(
    "// { source, compiledSource: 'SUM([.claims[].paid])', warnings, deps, memoize }",
  );
  const meta = expression(fx`SUM([Claims[].Paid])`).bxl;
  strictEqual(meta.source, 'SUM([Claims[].Paid])');
  strictEqual(meta.compiledSource, 'SUM([.claims[].paid])');
  deepStrictEqual([...meta.deps], ['claims']);
  strictEqual(meta.memoize, 'microtask');
});

// ------------------------------------------------- blank inputs

const noAmounts = {};

check('the blank-input table still reads true', () => {
  // Whole rows, reason column included: the stated mechanism is as much a claim
  // as the value, and a wrong mechanism is what sends an author down a wrong fix.
  const rows: Array<[string, () => unknown, unknown]> = [
    [
      '| `` fx`Paid + Reserve` ``              | `null`  | null propagates through arithmetic          |',
      () => expression(fx`Paid + Reserve`).call(noAmounts),
      null,
    ],
    [
      '| `` fx`Paid + 5` ``                    | `5`     | a null addend contributes nothing           |',
      () => expression(fx`Paid + 5`).call(noAmounts),
      5,
    ],
    [
      '| `` fx`SUM(Paid, Reserve)` ``          | `0`     | aggregates skip blanks, Excel-style         |',
      () => expression(fx`SUM(Paid, Reserve)`).call(noAmounts),
      0,
    ],
    [
      '| `` fx`ROUND(Paid + Reserve)` ``       | `0`     | `ROUND` absorbs a null operand              |',
      () => expression(fx`ROUND(Paid + Reserve)`).call(noAmounts),
      0,
    ],
    [
      '| `` fx`Premium / 0` ``                 | `null`  | division by zero yields null, not `#DIV/0!` |',
      () => expression(fx`Premium / 0`).call({ premium: 100 }),
      null,
    ],
    [
      '| `` jq`[.claims[] \\| .paid] \\| add` `` | `null`  | `add` over an empty array is null           |',
      () => expression(jq`[.claims[] | .paid] | add`).call({ claims: [] }),
      null,
    ],
    [
      '| `` jq`.name \\| startswith("a")` ``    | `false` | string predicates on null are false         |',
      () => expression(jq`.name | startswith("a")`).call(noAmounts),
      false,
    ],
  ];
  for (const [row, run, expected] of rows) {
    shows(row);
    strictEqual(run(), expected, `row changed: ${row}`);
  }
});

check('`//` guards a blank operand', () => {
  shows('`(Paid // 0) + (Reserve // 0)`');
  strictEqual(expression(fx`(Paid // 0) + (Reserve // 0)`).call(noAmounts), 0);
});

check('IFERROR does not rescue a division by zero', () => {
  shows('`IFERROR` does **not** rescue it — guard the divisor instead');
  strictEqual(
    expression(fx`IFERROR(Premium / 0, 0)`).call({ premium: 100 }),
    null,
  );
});

check('`&` renders a blank operand as the text null', () => {
  shows('yields `Acme (null)`');
  strictEqual(
    expression(fx`Name & " (" & Tier & ")"`).call({ name: 'Acme' }),
    'Acme (null)',
  );
  shows('fx`Name & " (" & (Tier // "") & ")"`');
  strictEqual(
    expression(fx`Name & " (" & (Tier // "") & ")"`).call({ name: 'Acme' }),
    'Acme ()',
  );
  shows('use `CONCAT` / `TEXTJOIN`, which');
  strictEqual(
    expression(fx`CONCAT(Name, "-", Tier)`).call({ name: 'Acme' }),
    'Acme-',
  );
  strictEqual(
    expression(fx`TEXTJOIN("-", TRUE, Name, Tier)`).call({ name: 'Acme' }),
    'Acme',
  );
});

// ------------------------------------------------- Excel error sentinels

check('an uncaught sentinel lands as null, not a throw', () => {
  shows('caught at the factory boundary, which returns `null`');
  shows('`` fx`INDEX(Rows, 99)` `` leaves one blank field');
  strictEqual(expression(fx`NA()`).call(noAmounts), null);
  strictEqual(expression(fx`INDEX(Rows, 99)`).call({ rows: [1, 2, 3] }), null);
  // Every sentinel the skill names has to be one this engine actually raises,
  // or an author waits for an error that never comes. #NAME? is deliberately
  // absent from that list: nothing throws it, and the failure it stands for in
  // a spreadsheet — an unknown function — is the non-sentinel case below.
  for (const sentinel of ['#N/A', '#DIV/0!', '#VALUE!', '#REF!', '#NUM!']) {
    shows(sentinel);
  }
  ok(
    !skillFlat.includes('#NAME?'),
    'the skill lists #NAME?, which this engine never raises',
  );
});

check('a sentinel blanks the whole expression, not just its own call', () => {
  shows('`` fx`ROUND(NA()) + 5` `` is null, not 5');
  shows('even though `ROUND` absorbs a null operand');
  strictEqual(
    expression(fx`ROUND(Paid) + 5`).call(noAmounts),
    5,
    'a null operand is absorbed by ROUND, so the addition still runs',
  );
  strictEqual(
    expression(fx`ROUND(NA()) + 5`).call(noAmounts),
    null,
    'a sentinel propagates out of ROUND and blanks the field',
  );
});

check(
  'a non-sentinel failure fails the card instead of blanking a field',
  () => {
    shows("gives `'SUMM/1' is not defined`");
    shows('surface as an indexing error on the instance, not as a blank field');
    // A misspelled name passes the profile check — nothing validates that a name
    // exists — and throws on first read, which is what reaches the indexer.
    const misspelled = expression(fx`SUMM([Amounts])`);
    let message = '';
    try {
      misspelled.call({ amounts: [1, 2] });
    } catch (error) {
      message = (error as Error).message;
    }
    ok(
      message.includes(`'SUMM/1' is not defined`),
      `expected an undefined-function throw, got: ${message.split('\n')[0] || '(no throw)'}`,
    );

    shows('(`` jq`unique` `` over an object rather than an array)');
    let structuralMessage = '';
    try {
      expression(jq`unique`).call({ a: 1 });
    } catch (error) {
      structuralMessage = (error as Error).message;
    }
    ok(
      structuralMessage.length > 0,
      'a structural op on the wrong shape must throw rather than blank the field',
    );
  },
);

check('the catch-it-deliberately examples still work', () => {
  shows('fx`IFERROR(VLOOKUP(Sku, Rows, 2, FALSE), "unlisted")`');
  strictEqual(
    expression(fx`IFERROR(VLOOKUP(Sku, Rows, 2, FALSE), "unlisted")`).call({
      sku: 'x',
      rows: [],
    }),
    'unlisted',
  );
  shows('fx`IFNA(NA(), "none")`');
  strictEqual(expression(fx`IFNA(NA(), "none")`).call(noAmounts), 'none');
  shows('An `AVERAGE` over an empty collection raises');
  strictEqual(
    expression(fx`AVERAGE([Claims[].Paid])`).call({ claims: [] }),
    null,
  );
});

// ------------------------------------------------- dates

check('the date functions the skill calls safe agree across host zones', () => {
  shows(
    '`DATE`, `EDATE`, `EOMONTH`, `WEEKDAY`, `YEARFRAC`, `DAYS` and `NETWORKDAYS` over serials such as `DATE(2026, 3, 1)` give one answer in every time zone',
  );
  const sources = [
    'DATE(2026, 2, 5)',
    'EDATE(DATE(2026, 2, 5), 1)',
    'EOMONTH(DATE(2026, 2, 5), 1)',
    'WEEKDAY(DATE(2026, 4, 30))',
    'YEARFRAC(DATE(2026, 1, 31), DATE(2026, 3, 31), 0)',
    'DAYS(DATE(2026, 4, 30), DATE(2026, 4, 22))',
    'NETWORKDAYS(DATE(2026, 4, 1), DATE(2026, 4, 30))',
  ];
  // The whole-suite sweep in tests/unit/fixtures/function-coverage runs every
  // registry case under six zones; these two are the pair that moved a
  // calendar day apart when the anchoring was wrong.
  const zones = ['UTC', 'Pacific/Kiritimati'];
  const original = process.env.TZ;
  try {
    const perZone = zones.map((zone) => {
      process.env.TZ = zone;
      return sources.map((source) => evaluateBxl(source, null).value);
    });
    deepStrictEqual(
      perZone[0],
      perZone[1],
      `a date function answers differently under ${zones[1]}`,
    );
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

check('unconverted date fields go wrong the way the table says', () => {
  const span = {
    startDate: new Date('2026-03-01T00:00:00Z'),
    endDate: new Date('2026-03-31T00:00:00Z'),
  };
  shows('| `StartDate < EndDate`, `StartDate > EndDate` | always `false` |');
  strictEqual(bxl`StartDate < EndDate`.call(span), false);
  strictEqual(bxl`StartDate > EndDate`.call(span), false);
  shows('| `StartDate = EndDate` | always `true` |');
  strictEqual(bxl`StartDate = EndDate`.call(span), true);
  shows('| `DAYS(EndDate, StartDate)`, `EDATE(StartDate, 1)` | `null` |');
  strictEqual(bxl`DAYS(EndDate, StartDate)`.call(span), null);
  strictEqual(bxl`EDATE(StartDate, 1)`.call(span), null);
  shows('| `EndDate - StartDate` | throws, and the card fails to index |');
  throws(() => bxl`EndDate - StartDate`.call(span));
});

check('the date conversions the skill shows give the right answers', () => {
  const start = new Date('2026-03-01T00:00:00Z');
  const end = new Date('2026-03-31T00:00:00Z');

  shows(
    'bxl`.startDate != null and .endDate != null and (.startDate | tojson) < (.endDate | tojson)`',
  );
  const isLater = bxl`.startDate != null and .endDate != null and (.startDate | tojson) < (.endDate | tojson)`;
  strictEqual(isLater.call({ startDate: start, endDate: end }), true);
  strictEqual(isLater.call({ startDate: end, endDate: start }), false);
  strictEqual(isLater.call({ startDate: start, endDate: null }), false);

  shows(`bxl(jq\`
    def seconds(d): d | tojson | fromjson | .[0:19] + "Z" | fromdateiso8601;
    if .startDate and .endDate
    then (seconds(.endDate) - seconds(.startDate)) / 86400 | round
    else null end
  \`)`);
  const wholeDays = bxl(jq`
    def seconds(d): d | tojson | fromjson | .[0:19] + "Z" | fromdateiso8601;
    if .startDate and .endDate
    then (seconds(.endDate) - seconds(.startDate)) / 86400 | round
    else null end
  `);
  strictEqual(wholeDays.call({ startDate: start, endDate: end }), 30);
  strictEqual(wholeDays.call({ startDate: start, endDate: null }), null);

  shows(
    'it is a day out in some time zones when the clocks change between the two dates',
  );
  const original = process.env.TZ;
  try {
    // A date field holds local midnight, so the clock change between these two
    // leaves them an hour short of 214 days apart.
    process.env.TZ = 'Europe/London';
    const summer = {
      startDate: new Date(2026, 2, 1),
      endDate: new Date(2026, 9, 1),
    };
    strictEqual(wholeDays.call(summer), 214);
    strictEqual(
      bxl`DATEVALUE(EndDate) - DATEVALUE(StartDate)`.call(summer),
      213,
    );
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }

  shows('bxl(jq`[.notes[].createdAt | values] | max_by(tojson)`)');
  const latest = bxl(jq`[.notes[].createdAt | values] | max_by(tojson)`);
  deepStrictEqual(
    latest.call({
      notes: [{ createdAt: end }, { createdAt: null }, { createdAt: start }],
    }),
    end,
  );
});

check('TODAY and NOW are unavailable in a computed', () => {
  shows('`TODAY` and `NOW` are not available in a computed at all');
  strictEqual(
    rejectionCode(() => expression(fx`TODAY()`)),
    'derive-call-banned',
  );
  strictEqual(
    rejectionCode(() => expression(fx`NOW()`)),
    'derive-call-banned',
  );
});

// ------------------------------------------------- memoization

check('a computed caches within the microtask', () => {
  shows('caches its result per card instance until the current microtask ends');
  const card = { status: 'Open' };
  const memoized = expression(jq`{ label: .status }`);
  strictEqual(
    memoized.call(card),
    memoized.call(card),
    'the default caches within the microtask',
  );
});

// ------------------------------------------------- { as: FieldDef }

check(
  '{ as: … } materializes objects and array elements, passes scalars',
  () => {
    shows('Scalars and null pass through untouched');
    class RiskBand {
      label?: string;
      score?: number;
    }
    const single = expression(jq`{ label: "High", score: 8 }`, {
      as: RiskBand,
    });
    const band = single.call({}) as RiskBand;
    ok(band instanceof RiskBand, 'an object output becomes an instance');
    strictEqual(band.label, 'High');

    const many = expression(jq`[{ label: "a" }, { label: "b" }]`, {
      as: RiskBand,
    });
    const bands = many.call({}) as RiskBand[];
    strictEqual(bands.length, 2);
    ok(
      bands.every((entry) => entry instanceof RiskBand),
      'every element is materialized',
    );

    strictEqual(
      expression(jq`.subtotal`, { as: RiskBand }).call({ subtotal: 3 }),
      3,
      'a scalar passes through',
    );
    strictEqual(
      expression(jq`.missing`, { as: RiskBand }).call({}),
      null,
      'null passes through',
    );
  },
);

// ------------------------------------------------- reading the card itself

/**
 * A value the engine reads as a card: the `getFields` stamp card-api puts on a
 * card's prototype, and a class carrying the type's `displayName`.
 */
function cardOf(
  displayName: string,
  values: Record<string, unknown>,
  lastModified?: number,
): object {
  class Card {
    static displayName = displayName;
  }
  Object.defineProperty(Card.prototype, Symbol.for('cardstack.getFields'), {
    value: () =>
      Object.fromEntries(
        Object.keys(values).map((name) => [name, { fieldType: 'contains' }]),
      ),
  });
  return Object.assign(new Card(), values, {
    [Symbol.for('cardstack-meta')]: { lastModified, realmURL: 'https://x/' },
  });
}

check('the cardTitle example prefers cardInfo.name, then the headline', () => {
  const formula =
    'IF(LEN(TRIM(CardInfo.Name)) > 0, CardInfo.Name, IF(LEN(TRIM(Headline)) > 0, TRIM(Headline), "Untitled " & cardDisplayName()))';
  shows(`bxl\`${formula}\``);
  const title = expression(formula);
  const titleOf = (name: string | null, headline: string | null) =>
    title.call(cardOf('Article', { cardInfo: { name }, headline }));
  strictEqual(titleOf('Chosen', 'Headline'), 'Chosen');
  strictEqual(titleOf(null, ' Headline '), 'Headline');
  for (const blank of [null, '', '  ']) {
    strictEqual(titleOf(blank, 'Headline'), 'Headline');
    strictEqual(titleOf(null, blank), 'Untitled Article');
  }

  shows('`ISBLANK` is false for `""` and for whitespace');
  for (const blank of ['', '  ']) {
    strictEqual(
      expression(fx`ISBLANK(Headline)`).call({ headline: blank }),
      false,
    );
  }
});

check('cardDisplayName names the type of the card it is handed', () => {
  shows('a bare PascalCase `CardDisplayName` is read as a field label');
  const booking = cardOf('Booking', {
    title: 'Gala',
    customer: cardOf('Customer', { name: 'Acme' }),
  });
  strictEqual(expression(fx`CardDisplayName`).call(booking), null);
  strictEqual(expression(fx`CardDisplayName()`).call(booking), 'Booking');
  strictEqual(expression(fx`cardDisplayName()`).call(booking), 'Booking');
  strictEqual(expression(fx`cardDisplayName`).call(booking), 'Booking');

  shows("`Customer | cardDisplayName()` names the linked card's type");
  strictEqual(
    expression(fx`Customer | cardDisplayName()`).call(booking),
    'Customer',
  );
  shows('`[(Customer | cardDisplayName()), Title]`');
  deepStrictEqual(
    expression(fx`[(Customer | cardDisplayName()), Title]`).call(booking),
    ['Customer', 'Gala'],
  );
  shows('**Plain data reads as `null`.**');
  strictEqual(expression(fx`cardDisplayName()`).call({ title: 'x' }), null);
});

check('cardMeta reads lastModified and refuses any other key', () => {
  shows('**`cardMeta` reads only `lastModified`.**');
  const card = cardOf('Booking', { title: 'Gala' }, 1765000000);
  strictEqual(expression(fx`cardMeta("lastModified")`).call(card), 1765000000);
  let message = '';
  try {
    expression(fx`cardMeta("realmURL")`).call(card);
  } catch (error) {
    message = (error as Error).message;
  }
  ok(
    message.includes('cardMeta(key) reads "lastModified", not "realmURL"'),
    `expected a refused key, got: ${message || '(no throw)'}`,
  );
});

check('resolveURL keeps a prefix-form id in its realm', () => {
  shows(
    '`resolveURL("/images/a.png")` on `@cardstack/catalog/Listing/l-1` gives `@cardstack/catalog/images/a.png`',
  );
  const resolve = expression(fx`resolveURL("/images/a.png")`);
  strictEqual(
    resolve.call(cardOf('Listing', { id: '@cardstack/catalog/Listing/l-1' })),
    '@cardstack/catalog/images/a.png',
  );
  shows('a relative reference with nothing to resolve against gives `null`');
  strictEqual(resolve.call({}), null);
  shows('`resolveURL(ref, base)` takes an explicit base');
  strictEqual(
    expression(fx`resolveURL("b.png", "https://x.example/a/")`).call({}),
    'https://x.example/a/b.png',
  );
});

check('a field value names its own type and resolves from its card', () => {
  shows('inside a `FieldDef` `cardDisplayName()` names the field type');
  shows('`resolveURL(LogoURL)`');
  const venue = Object.assign(cardOf('Venue', { logoURL: '../logo.png' }), {
    [Symbol.for('cardstack-relative-to')]: '@cardstack/catalog/events/e-1',
  });
  strictEqual(expression(fx`cardDisplayName()`).call(venue), 'Venue');
  strictEqual(
    expression(fx`resolveURL(LogoURL)`).call(venue),
    '@cardstack/catalog/logo.png',
  );
  shows('returns a `@scope/name/…` reference unchanged');
  strictEqual(
    expression(fx`resolveURL("@cardstack/base/x.png")`).call(venue),
    '@cardstack/base/x.png',
  );
  shows("`..` stop at the realm's root");
  strictEqual(
    expression(fx`resolveURL("../../../x.png")`).call(venue),
    '@cardstack/catalog/x.png',
  );
});

check('the formatting builtins give the values the table states', () => {
  shows(
    '`formatNumber(Amount)` or `formatNumber(Amount, 2)` | `1,234,567.5` / `1,234,567.50`',
  );
  const card = {
    amount: 1234567.5,
    body: '## Big news\n\n1. It is **really** [here](https://example.com/a).',
  };
  strictEqual(expression(fx`formatNumber(Amount)`).call(card), '1,234,567.5');
  strictEqual(
    expression(fx`formatNumber(Amount, 2)`).call(card),
    '1,234,567.50',
  );
  shows('`words(markdownText(Body))`');
  strictEqual(expression(fx`words(markdownText(Body))`).call(card), 6);
});

check('formatNumber is en-US on a host with another locale', () => {
  shows('**`formatNumber` is always `en-US`.**');
  // Node reads its default locale once, at startup, so this needs a process of
  // its own. The plain toLocaleString shows that the locale took effect.
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import { expression } from ${JSON.stringify(import.meta.resolve('../../src/index.ts'))};
       const amount = 1234567.5;
       console.log(JSON.stringify([
         amount.toLocaleString(),
         expression('formatNumber(Amount)').call({ amount }),
         expression('formatNumber(Amount, 2)').call({ amount }),
       ]));`,
    ],
    { encoding: 'utf8', env: { ...process.env, LC_ALL: 'de_DE.UTF-8' } },
  );
  deepStrictEqual(JSON.parse(output), [
    '1.234.567,5',
    '1,234,567.5',
    '1,234,567.50',
  ]);
});

// ------------------------------------------------- self-referential compute

/**
 * Installs `source` as a computed getter on a record and reads it, counting how
 * many times the getter is entered — one entry is the read itself, a second is
 * the program re-entering the field it is producing.
 */
function selfRead(source: unknown) {
  const compute = expression(source as never);
  let entries = 0;
  const record: Record<string, unknown> = {
    a: 1,
    get derived() {
      entries += 1;
      return compute.call(this);
    },
  };
  try {
    return { value: record.derived, entries, threw: false };
  } catch (error) {
    return { value: (error as Error).message, entries, threw: true };
  }
}

check(
  'reading a record’s own values re-enters and reads the field blank',
  () => {
    shows('`` jq`tojson` `` on a card yields `{"a":1,"derived":null}`');
    const serialized = selfRead(jq`tojson`);
    strictEqual(serialized.threw, false);
    strictEqual(serialized.value, '{"a":1,"derived":null}');
    strictEqual(serialized.entries, 2, 'the program re-entered the field');
  },
);

check('`keys` reads field names, so nothing re-enters', () => {
  shows('it reads the field names, never their values, so nothing re-enters');
  const named = selfRead(jq`keys`);
  strictEqual(named.threw, false);
  deepStrictEqual(named.value, ['a', 'derived']);
  strictEqual(named.entries, 1, 'no re-entry — the values were never read');
});

check('`unique` over a record throws rather than reading blank', () => {
  shows('is not a self-reference problem at all — it throws, because `unique`');
  const deduped = selfRead(jq`unique`);
  strictEqual(deduped.threw, true, 'unique over an object must throw');
});

// ------------------------------------------------- the skill's own pointers

check('every repo path the skill cites exists', () => {
  const cited = new Set(
    Array.from(
      skill.matchAll(/`(packages\/[A-Za-z0-9._/-]+)`/g),
      (match) => match[1],
    ),
  );
  // A floor on the count would let a citation be dropped silently, so the
  // pointers the skill's pinned-rules list is built on are named here.
  for (const required of [
    'packages/bxl/tests/boxel/authoring-skill-claims.ts',
    'packages/host/tests/helpers/cards/bxl-tracking.ts',
    'packages/host/tests/integration/bxl-expression-test.gts',
    'packages/host/tests/integration/bxl-platform-module-test.gts',
    'packages/host/tests/integration/bxl-cyclic-graph-test.gts',
    'packages/bxl/tests/boxel/',
    'packages/bxl/docs/',
  ]) {
    ok(cited.has(required), `the skill no longer cites ${required}`);
  }
  for (const path of cited) {
    ok(existsSync(join(REPO_ROOT, path)), `the skill cites a missing ${path}`);
  }
  // The docs are cited by bare filename, relative to the `packages/bxl/docs/`
  // entry above, so a rename there would otherwise slip through. A filename
  // that is a link's text names a file in boxel-skills, which
  // the next case checks.
  for (const doc of Array.from(
    skill.matchAll(/(?<!\[)`([a-z-]+\.md)`/g),
    (match) => match[1],
  )) {
    ok(
      existsSync(join(REPO_ROOT, 'packages/bxl/docs', doc)),
      `the skill cites a missing packages/bxl/docs/${doc}`,
    );
  }
});

check('every file the skill links exists in the release', () => {
  for (const [, target] of skill.matchAll(/\]\((\.\.?\/[^)#\s]+)/g)) {
    ok(
      existsSync(join(SKILL_PATH, '..', target)),
      `the skill links a missing ${target}`,
    );
  }
});

// ----------------------------------------------------------------

console.log(`BXL authoring-skill claims: ${pass}/${pass + fail} cases passed`);
if (fail > 0) {
  console.log('Failures:');
  for (const f of failures) console.log(f);
  process.exit(1);
}
