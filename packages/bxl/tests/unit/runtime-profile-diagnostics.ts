import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { bxl, evaluateBxl, jq, prepareBxlSafe } from '../../src/index.ts';
import { evaluateBxlBare } from '../../src/runtime-bare.ts';
import {
  currentRequestContext,
  withRequestContext,
} from '../../src/jqtools/evaluate/runtimeState.ts';

const preparedDef = prepareBxlSafe('def twice(x): x * 2; twice(3)');
ok(preparedDef.ok, 'the unrestricted prepare/evaluate surface accepts jq def');
if (preparedDef.ok) {
  strictEqual(preparedDef.value.evaluate({}).value, 6);
}

strictEqual(
  bxl(
    jq`def twice(x): x * 2; def plusTwice: . + twice(.); .n | plusTwice`,
  ).call({ n: 3 }),
  9,
  'computeVia accepts a non-recursive helper, including one that calls another',
);

// Preparation follows each helper call into the helper's body, so a recursive
// helper has to be refused before the program is prepared: the assertions
// match the profile diagnostic, which a stack overflow would not.
for (const [source, cycle] of [
  [
    'def countdown: if . > 0 then . - 1 | countdown else . end; countdown',
    /countdown\/0 may call itself/,
  ],
  [
    'def isEven: if . == 0 then true else . - 1 | def isOdd: if . == 0 then false else . - 1 | isEven end; isOdd end; isEven',
    /isEven\/0 → isOdd\/0 → isEven\/0 may call back into itself/,
  ],
  ['def step(f): f; def loop: step(loop); loop', /loop\/0 may call itself/],
  // A computed destructuring key runs like any other expression.
  ['def f: . as {(f): $x} | $x; f', /f\/0 may call itself/],
  // Not recursive under jq's lexical scoping, but preparation resolves a
  // helper name in the caller's scope and lets no parameter hide a helper, so
  // it would recurse on both. The check must keep refusing them until that
  // walk is scoped the way jq is.
  ['def f: 1; def g: f; def f: g; f', /f\/0 → g\/0 → f\/0/],
  ['def g(f): f; def f: g(1); f', /g\/1 → f\/0 → g\/1/],
] as const) {
  throws(
    () => bxl(source, { readableSyntax: false }),
    (error: Error) =>
      /derive-def-recursive:/.test(error.message) && cycle.test(error.message),
    `computeVia refuses the recursive helper in ${source}`,
  );
}

throws(
  () =>
    bxl(jq`def stamp: NOW(); def caption: "at " + (stamp | tostring); caption`),
  /derive-call-banned:.*NOW/,
  'a volatile call stays banned when it is reached through another helper',
);

throws(
  () => bxl(jq`. as {(now | tostring | .[0:2]): $x} | $x`).call({ '17': 'x' }),
  /derive-call-banned:.*now/,
  'a volatile call in a computed destructuring key is banned',
);

// Preparation walks a helper's body once per calling scope, not once per
// call: walked per call, this program's 2^24 expansions take about a minute.
{
  const helpers = Array.from(
    { length: 24 },
    (_, i) => `def f${i + 1}: f${i} + f${i};`,
  ).join(' ');
  const started = performance.now();
  bxl(`def f0: .; ${helpers} f24`, { readableSyntax: false });
  ok(
    performance.now() - started < 2000,
    'computeVia preparation stays linear in helper fan-out',
  );
}

throws(
  () => evaluateBxlBare('AND([true, true])', {}),
  /runtime-bare contains jq core only; AND\/1 is a spreadsheet formula.*@cardstack\/bxl\/runtime/,
  'runtime-bare points formula callers to the full runtime',
);

strictEqual(
  evaluateBxl('DAYS(DATE(2026, 4, 30), DATE(2026, 4, 22))', {}).value,
  8,
  'DATE and DAYS are supported despite the stale dialect inventory',
);

// A request context is scoped on a synchronous stack, so it is unwound before
// a deferred callback resumes or a lazy result is drained — an evaluation
// inside one would read whatever context is current by then, which under
// concurrent requests is another request's. Evaluation is synchronous
// throughout, so both shapes are refused rather than left as a silent
// cross-request read.
throws(
  () => withRequestContext({ params: { a: 1 } }, async () => 'later'),
  /scopes a request context synchronously.*returned a promise/s,
  'withRequestContext refuses a promise-returning callback',
);

throws(
  () =>
    withRequestContext({ params: { a: 1 } }, function* () {
      yield currentRequestContext();
    }),
  /scopes a request context synchronously.*returned a lazy iterator/s,
  'withRequestContext refuses a callback that returns a lazy iterator',
);

// A refused promise is abandoned, so nothing else will ever settle it. Its
// rejection has to be claimed here or it surfaces as an unhandled rejection
// that terminates the process — after the throw above has been caught, which
// makes the crash look unrelated to its cause.
let unhandled: unknown;
const recordUnhandled = (reason: unknown) => {
  unhandled = reason;
};
process.on('unhandledRejection', recordUnhandled);
throws(
  () =>
    withRequestContext({ params: { a: 1 } }, async () => {
      throw new Error('inner async failure');
    }),
  /returned a promise/,
);
await new Promise((resolve) => setTimeout(resolve, 10));
process.off('unhandledRejection', recordUnhandled);
strictEqual(
  unhandled,
  undefined,
  'the abandoned promise is claimed, so its rejection cannot kill the process',
);

// Iterability alone is not deferral: an array and a string are returned
// as-is, or every ordinary result would be refused.
deepStrictEqual(
  withRequestContext({ params: { a: 1 } }, () => [1, 2, 3]),
  [1, 2, 3],
  'an array result is not mistaken for a lazy iterator',
);

strictEqual(
  withRequestContext({ params: { a: 1 } }, () => 'now'),
  'now',
  'a synchronous callback returns its value',
);

// The scope pops even when the callback throws, so a failed evaluation leaves
// no context behind for the next one to read.
throws(() =>
  withRequestContext({ params: { a: 1 } }, () => {
    throw new Error('boom');
  }),
);
strictEqual(
  currentRequestContext(),
  undefined,
  'a throwing callback still unwinds the request-context scope',
);

console.log('BXL runtime profile diagnostics: all checks passed');
