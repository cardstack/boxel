---
name: bxl-engine
description: Architecture of the BXL expression engine (`packages/bxl`) — how a formula gets from readable syntax to a value, how the builtin registry resolves libraries, and the invariants a change must preserve. Leads with the ones that fail silently rather than turning a test red — a coverage recorder that keeps passing while exercising a different dispatch route than production, a second `IF`/`IFS` implementation that registry-enumerated coverage structurally cannot see, a fast-path allowlist that truncates multi-output filters, and execution-profile safety lists that nothing checks against the registry. Also covers `bxl.with({ … })`, which joins imported helper literals into the formula's program callee first and refuses an out-of-scope call when the field is built. Use when editing or reviewing anything under `packages/bxl/src`, adding or fixing a builtin, writing or changing function-coverage cases, or working out why a formula behaves differently in the suite than it does in a card. Also covers evaluating formulas that read through links over stored cards and a host-supplied reader (`createLinkedEvaluationPass`), and its null and `computed-cycle` rules, and the card-input builtins (`cardDisplayName`, `cardMeta`, `resolveURL`, `formatNumber`, `markdownText`) that read the card a formula runs on rather than its fields. Also covers the runtime limits that meter a formula's time, work and memory on the thread that runs it (`maxMillis`, `maxSteps`, `maxAllocation`, `chargeAllocation`, `chargeWork`, regex on re2js and its charged compilation, lazy card views counted as one slot) and the fuzz suite that checks every builtin against them; use when adding a builtin that allocates or loops in proportion to its arguments. Also covers `analyzeBxlFormula`, which finds without running anything the field paths a formula reads (through helper parameters included), the helpers it reaches and its violations by reason code. Lists the computeVia translator's reason codes, what each means and the path to translating it (`references/translator-reasons.md`), for reading the shadow's backlog or a codemod comment. Also covers the codemod core (`convertModules`), with what it edits in a module, how it names and places the BXL helpers it exports for shared JavaScript functions, what it never touches, and its read-back check, and the `@boxel-codemod` comments it leaves on what it can't convert (`commentModule`).
---

# BXL engine — architecture and the invariants a change must preserve

`packages/bxl` is the expression engine: a vendored jq runtime (`src/jqtools/`),
a vendored Excel formula library (`src/formulajs/`), and BXL's own readable
syntax, linter, formatter, registry bridge, authorization and mutation
subsystems (`src/bxl/`, `src/authorization/`, `src/mutation/`). It ships raw
erasable TypeScript with `.ts` import specifiers — Node runs the sources
directly, the host bundles them, and there is no build step to go stale.

This skill is for people changing the engine. Card authors writing formulas
want `packages/bxl/README.md` and `packages/bxl/docs/` instead — the syntax
surface, the tag choice, the profile constraints as an author meets them.

Several of this package's invariants are enforced by the suite; the ones worth
a skill are the ones that are not, because their violation leaves every test
green while the thing under test quietly changes.

## How a formula becomes a value

```
source ── compileReadableSyntax ──▶ canonical jq text     src/bxl/compiler/readable-syntax.ts
       (skipped when readableSyntax: false — the jq tag)
  │  Tokenizer → Parser                                   src/jqtools/parser/
  ▼
AST
  │  annotateBuiltinFilters      resolve each call against the registry
  │  compileScalarExpression     try to compile the WHOLE program to scalars
  ▼
either  compiledScalar(input)        one call, no jq machinery   src/jqtools/evaluate/compiledScalar.ts
or      evaluateWithRegistry(ast)    streaming Item iterators     src/jqtools/evaluate/evaluate.ts
  │  outputs unwrapped, then recordRuntimeOutput
  ▼
outputs[]
```

`annotateBuiltinFilters` (`src/bxl/bridge/native.ts`) walks the AST once and
stamps each `filter` node with the implementation it resolved: `resolvedJq` if
the registry has a jq-source definition at that `NAME/arity`, otherwise
`resolvedNative`. **A jq definition at a key permanently hides a native at the
same key** — in the annotator and in the evaluator both. The same pass marks
each node `singleOutput`, which is what lets the evaluator evaluate an argument
without materializing a stream.

`compileScalarExpression` then tries to compile the entire expression into one
`(input) => unknown` function. It succeeds only if every node compiles;
anything it does not handle — `if`/`try`/`reduce`/`foreach`, a jq-source
builtin other than `IF`/`IFS` (which it intercepts by name; see below), a
native outside its allowlist — makes the whole program fall back to the
streaming evaluator. So the fast path is all-or-nothing per program, and a
formula's route depends on its shape, not on a flag.

`runParsedNativeProgram` picks between them: the compiled scalar runs **only
when the caller passed no explicit `runtimeLimits`**. Explicit limits force the
streaming route, because step metering (`checkRuntimeBudget`) lives in the
evaluator's loops and the compiled scalar has none. Output accounting
(`recordRuntimeOutput`) runs on both routes, and default limits still apply —
`withRuntimeDiagnostics` normalizes `undefined` to the defaults in
`src/jqtools/evaluate/runtimeState.ts`.

Two things follow, and both are load-bearing:

- **Anything added to `compiledScalar.ts` runs unmetered.** It must be bounded
  by the size of its input, never by anything the program controls.
- **The two implementations must agree exactly.** Where the same function
  exists on both routes, a change to one is a change to half of production.

The step budget bounds work, not depth. The streaming evaluator runs jq
recursion on the JavaScript stack, so a builtin defined as one recursive call
per iteration overflows it after a few hundred iterations, long before the
step limit applies, and fails with "Maximum call stack size exceeded" instead
of the runtime-limit error. That is why `until`, `while`, `repeat` and
`recurse` are natives registered through `closureNativeFilters`: the evaluator
hands them one closure per argument instead of evaluated values, and they walk
the recursion on an explicit stack. A new builtin that loops belongs there too,
or in a jq definition built on `reduce`, `foreach` or `range`.

Recursion through a program's own `def` is bounded by `maxDepth` instead, which
counts nested calls while their bodies are on the stack (`CallDepthIterator` in
`evaluate.ts`). Builtin library definitions, the helpers inside them and
filter-parameter closures carry `UNCOUNTED_DEF` and don't count, or a builtin
such as `walk` (three calls per nesting level) would spend the limit on its
data's depth. Its default, 50, sits below the depth at which recursion
overflows a cold V8 stack: about 109 calls for a plain jq `def`, and 68 to 83
for a readable `DEF` recursing through nested `IF`s or an `IFS`. A warm process
reaches about three times that, so a limit set by overflow alone would answer
differently from one run to the next. `IF` and `IFS` are closure natives in
`formula-contrib-native.ts` for this reason: as jq definitions they added a
`def` and a closure per argument to every level, and readable recursion
overflowed at about 52. The stack-overflow conversion catches what gets past
the limit. Raising the default, or adding stack frames per call, means
measuring again in a fresh process. Every runtime-limit error, the converted stack overflow included, is
uncatchable by `try`, or a program could swallow the limit meant to stop it.

### The runtime limits meter time, work and memory on the calling thread

BXL runs on the thread that calls it, in the browser and in the realm
server's request handlers alike (ADR 064 §1.4), so the evaluator stops a
runaway itself. `src/jqtools/evaluate/runtimeState.ts` holds the limits and
their defaults:

| Limit           | Default    | What it bounds                                                                                           |
| --------------- | ---------- | -------------------------------------------------------------------------------------------------------- |
| `maxMillis`     | 250 ms     | Elapsed time, checked every 1,024 steps, on every large value, and after each global regex search        |
| `maxSteps`      | 250,000    | Evaluator steps, plus the work builtins charge through `chargeWork` (8 units per step, about 50 ns each) |
| `maxAllocation` | 64,000,000 | The estimated size of any one value, written out in full                                                 |

- **Charge before allocating.** A builtin whose output can dwarf its inputs
  (`*` on strings, `split`, `explode`, `REPT`, `ROMAN`, the padded radix
  conversions, writes past an array's end, `js_join`, `js_split`,
  `js_spread`, `js_flat`, `js_pad_start`, `js_replace`) calls
  `chargeAllocation` with the output's size before it builds it. Charging
  after would let one call allocate gigabytes and crash the process before
  the check runs. `chargeCreated` checks values the evaluator produced, by
  `sizeOfValue`, which counts a part shared twice as two parts, so a value
  built by doubling a reference is charged at the size `tojson` would see.
- **Charge case mapping.** A builtin that calls `toUpperCase` or
  `toLowerCase` on an argument calls `chargeCaseMapping` first: on text that
  isn't ASCII either one is slow and can make the text longer.
- **Charge loops inside one builtin.** A builtin that loops over its input,
  or over a count its arguments give, calls `chargeWork` so it spends the
  step budget in proportion: deep comparison, `indices`, the Excel
  combinatorics, and the jstat routines (`bridge/jstat-metering.ts`). A
  native sort calls `chargeSort` first, for about n·log2(n) comparisons;
  array subtraction and `contains` charge a unit per comparison they may
  make. Before any native builtin runs, the evaluator charges a unit per 64
  characters of each string of 4,096 characters or more it's given
  (`chargeStringScan`), so a builtin that scans a long string in one step
  can't run 1,024 steps between two reads of the clock.
- **Regex runs on re2js** (`utils/regex.ts`), which matches in linear time,
  so a match is charged before it runs at
  `ceil((length + 1) × programSize / 4)` units, and the clock is checked
  after each search of a global match, which can scan past its match. RE2 has no backreferences
  or lookahead; a pattern that uses them is an evaluation error.
- **There's no heap limit, on purpose.** V8 holds garbage until it
  collects, so a limit on heap growth failed ordinary formulas at random on a
  busy heap. A run can still hold many values under `maxAllocation` by
  binding them in a recursion, so every value of 256 KB or more checks the
  clock when it's charged, and a run holds at most what it can build in
  `maxMillis`. That grows with CPU speed: about 360 MB on a Linux machine
  and 700 to 950 MB on an Apple M1 Max in the fastest case measured. The
  fuzz suite's recursion attack holds at most 160 MB of strings even if it
  finishes, so it passes in a 512 MB heap on any machine.
- **A lazy card view counts as one slot.** Sizing a value never walks a view
  from `materializeCardInput` (`LAZY_VIEW_TARGET`): its fields are read on
  demand, some computed, and walking them would run fields the formula never
  reads, and fail on one that throws.
- **Regex compilation is charged too.** `estimateProgramSize` reads a
  pattern's text, counted repeats multiplying, and refuses one over 20,000
  instructions before re2js compiles it; re2js's own limit is 1.4 million,
  seconds and gigabytes. The cache holds at most 50,000 instructions in all.
  `toRe2Syntax` makes `\s`, `\S`, `.`, `[]` and `[^]` match what JavaScript's
  would, inside a class too; `^` and `$` under `m` still meet only at `\n`,
  `i` folds case by Unicode's rules, and a `.` inside a pattern's own
  `(?s:...)` group still excludes line terminators.
- **Formats are charged before they run** (`applyFormat.ts`), for the most
  characters they can write per character read and the time they take per
  character: `@uri` writes up to nine. JSON encoding (`tojson`, `tostring`,
  `@json`, `@text`) calls `chargeJsonEncoding`, which measures the output
  exactly, escapes included, when six times the value's characters could
  pass `maxAllocation`.
- **The fuzz suite is the check.** `tests/unit/runtime-budget-fuzz-cli.ts`
  runs every registered native builtin with hostile arguments, generated
  programs, and a fixed list of attacks, in a child process with a 512 MB
  heap, and fails on a crash, a hang, a case slower than 1 s, or an engine
  error such as "Invalid string length", which means a builtin built a value
  it never charged for. A new builtin that allocates or loops in proportion
  to its arguments needs a charge, or this suite fails. Reproduce a failure
  with `BXL_FUZZ_SEED` and `BXL_FUZZ_ONLY`.
- **jq-defined loops are slow, and 250 ms shows it.** `gsub`, `range/3` and
  `repeat` run through jq definitions at 20 to 40 µs per iteration, so a
  `gsub` with about 800 matches, or a `range/3` of about 5,000 steps, can
  take longer than the default `maxMillis`. Tests that check such loops for
  depth or correctness pass a larger `maxMillis`.

## The builtin registry

`src/bxl/registry/index.ts` composes `BXL_REGISTRY` from the core jq library
plus BXL's own, and `BUILTIN_LIBRARY_NAMES` is the single roster everything
else derives from: `BuiltinLibraryName`, the lazy list
(`LAZY_BUILTIN_LIBRARIES` = the roster minus the eager ones), the lazy loader's
work list, and the coverage gate's expectations.

`resolveRegistry` (`src/jqtools/evaluate/filters/registry.ts`) copies each
requested library's `jq` and `native` maps in order with `Object.assign`, so
**resolution is last-wins**: a later library's entry hides an earlier one's at
the same key. It then computes `publicNames` (dropping `_`-prefixed helpers and
the sandbox-blocked `env/0`) and **rebuilds `native['builtins/0']`** so the name
list it reports matches the set that resolved. Resolutions are cached per
library set; `registerBuiltinLibrary` clears that cache.

Lazy families (`formula-statistical`, `formula-bessel`, `formula-engineering`,
`formula-financial`, `validation`) register themselves when their chunk loads.
`src/bxl/bridge/lazy-formulas.ts` decides a chunk is needed by matching the
program — its AST for the prepared/async entry points, its source text for the
expression-list entry point — against that family's **manifest**
(`src/bxl/bridge/*-manifest.ts`). Consequences:

- A name the manifest lists but the library does not register sends the loader
  to fetch a chunk that still cannot answer.
- A name the library registers but the manifest omits never triggers the load,
  so the function is simply absent when the program runs.
- Only the async entry points auto-load. Synchronous `evaluateBxl` on a
  financial formula raises `'PMT/3' is not defined` unless
  `loadAllFormulaExtensions()` ran first — which also appends every lazy family
  to `DEFAULT_BUILTIN_LIBRARIES` **in place**, so callers holding that array see
  the additions.

The coverage gate (`tests/unit/fixtures/function-coverage/gate.ts`) checks all
of this before any case runs, in both directions, so a drift fails loudly.

**Shadowing is a decision, not an accident.** The default card set resolves
`core`, then `formula`, then `card-input` and `js-semantics`, so Excel's `INDEX/2` wins over jq's object-builder —
and takes jq's `INDEX/1` with it, since that definition delegates to whichever
`INDEX/2` resolved:

```
libraries: default      INDEX(.[]; .id)  →  throws "Cannot index array with string"
libraries: ['core']     INDEX(.[]; .id)  →  {"1": {...}, "2": {...}}
```

Every such collision is recorded in `SHADOWED_BUILTINS` with which version the
platform answers to, checked in both directions — an unrecorded collision fails,
and so does a recorded one that no longer happens. The linter reports the
two-argument jq call shape as `jq-index-shadowed-by-excel`. A coverage case
reaches a shadowed builtin by narrowing its `libraries`.

## Silent-failure invariants

### The coverage recorder must preserve dispatch shape

`tests/unit/fixtures/function-coverage/runner.ts` credits coverage by observed
invocation: it replaces every library with a recording equivalent before the
registry resolves, so a case naming `ROUND/2` whose program never reaches
`ROUND/2` fails instead of quietly counting.

Native filters come in two shapes. A **bare** filter takes and yields raw
values and carries a `bareNativeFilter` handle stamped by
`wrapBareNativeFilters`; a plain `NativeFilter` takes and yields `Item`s
(`{ value, path }`). Both the streaming evaluator
(`evaluateNativeFilterCall` → `evaluateBareNativeFilterCall`) and the
compiled-scalar path check for that handle and call the bare filter directly
when it is there. So the handle is not a detail of the type — **it selects the
dispatch route**.

A recording wrapper that honors the `NativeFilter` contract but does not carry
the handle forward is behavior-preserving and therefore invisible: results are
identical, every case still passes, and every formula function has moved off the
route production takes. Wrapping the _bare_ function and re-wrapping the result
through `wrapBareNativeFilters` is what keeps the route intact. Confirming the
trap takes one probe: the object `prepareNativeJqForRuntime('ROUND(1.2345, 2)')`
returns carries the compiled scalar, which is a function against the real
registry and `undefined` against a handle-dropping one — while both answer
`1.23`.

`builtins/0` needs a second wrap, on the **resolved** registry: `resolveRegistry`
rebuilds it after copying the libraries in, discarding the recorder installed on
the library entry. That one fails loudly (`the program never invoked
builtins/0`) but not obviously, so the runner does it once per resolved registry,
memoized in a `WeakSet`.

Install the recorder **after** `loadAllFormulaExtensions()`, or the lazy
families register unwrapped copies of themselves after the wrap.

### `SINGLE_OUTPUT_BARE_NATIVE_FILTERS` truncates anything multi-output

`compileBareNativeFilter` takes `iterator.next()` and discards the rest. The
allowlist in `compiledScalar.ts` is a promise that each named filter emits at
most one value; a multi-output filter added to it silently loses every value
after the first, with no test anywhere going red — adding `range/2` turns
`range(0;3)` from `[0,1,2]` into `[0]` and leaves the whole package suite green.
Registry-enumerated coverage cannot see it either: the function is still invoked
and still returns _a_ value.

Adding a name here means checking the implementation yields exactly once on
every path, and adding a case whose program stays wholly scalar so it actually
routes through the fast copy.

### `IF` and `IFS` have a second implementation

`compiledScalar.ts` compiles `IF/2`, `IF/3` and every `IFS/*` arity itself,
ahead of the allowlist check. A wholly scalar-compilable program never reaches
the registry, so for a simple formula those compiled copies are the live
implementation and the closure natives `excelIf` / `excelIfs` in
`src/bxl/bridge/formula-contrib-native.ts` are the dead ones:

```
IF(.count > 3, "big", "small")            → compiled-scalar copy
IF(ISBLANK(.count), "blank", "set")       → registry definition (ISBLANK is not scalar-compilable)
IFS(.count > 3, "big", .count > 1, "mid") → compiled-scalar copy
```

Registry-enumerated coverage structurally cannot reach the fast-path copy — a
case only earns credit by invoking the registry entry, which means forcing the
builtin route (the coverage cases use a blank guard for exactly this). Someone
fixing `IFS` in the registry can therefore leave the version that actually runs
for most card formulas untouched and watch the coverage gate go green.

The exposure is one-directional. Changing the compiled copy is caught, because
other suites assert results from wholly scalar programs and so pin its behavior
incidentally — inverting the branch in `compileExcelIf` turns
`bxl-formula-cli`, `excel-paste-cli`, `boxel-runtime`, `boxel-runtime-async`
and `compiler-readable` red while the coverage gate prints its usual line.
Changing only the registry copy is what nothing notices. Keep the two in step
by hand, and pair a registry-route case with a wholly scalar one when the
behavior matters.

Both copies read a condition with **jq truthiness** — only `null` and `false`
are false, so the number `0` takes the true branch where Excel takes the false
one. That is a documented divergence, not a defect; it must stay the same on
both routes.

### Derive expectations independently; never record what the implementation returns

Nothing enforces this, and it is the whole difference between a coverage matrix
that finds defects and one that ratifies them. Prefer values that are checkable
without running the code: closed forms, exact quotients, hand-worked schedules,
identities, and inversions of a case whose root is known. The financial tables
show the shape — zero-rate TVM results are exact quotients, nonzero-rate anchors
come from hand-amortized two-period loans with repeating decimals written as
fractions, and solver cases (`RATE`, `IRR`, `XIRR`) invert a closed form.

Where references disagree about a function, the published specification and the
answers real Excel gives outrank any second implementation of it. A `tolerance`
must sit **below the smallest term the case exists to prove** — a tolerance wide
enough to admit an implementation that drops that term proves nothing.

A function that diverges from its specification keeps the correct assertion and
takes a `knownDefect` note plus a `produces` recording what it returns today.
The runner then inverts the case: it must keep failing, must keep failing the
documented way, and reports itself the moment it starts passing. Fixing the
function means deleting both fields — `produces` exists so a defect cannot
change shape (a different wrong value, or a throw where there was a value) while
the case stays green. Known-defect cases are not skipped: a skipped case invokes
nothing, so it would fall out of the coverage gate and the suite would report
full coverage over untested functions.

### Every case runs under every zone, and module scope escapes the sweep

`COVERAGE_ZONES` spans both ends of the offset range, whole/half/quarter-hour
offsets, and DST in both hemispheres. The sweep is unconditional rather than
opt-in, because a case that reads a date is not always obvious from its source.
This is a product invariant before it is a test one: indexing evaluates
computeds server-side in UTC while a viewer's browser evaluates them locally, so
a result that shifts with the host is a wrong value in a card, not just a flaky
test.

The runner switches zones by assigning `process.env.TZ` between runs — that is,
after this package's modules have loaded. **A host-zone value hoisted to module
scope is frozen at whatever the zone was at process start** and agrees with
itself across every zone the sweep tries, which reads as a pass. Read the zone
inside the function under test. A `check` is handed a `ZoneContext` for the few
filters whose job is to report the host zone.

`process.env.TZ` has no browser equivalent, so this sweep is node-only. A
zone-sensitive claim proven here is not re-proven by the host integration
suites; they prove the plumbing, not the zone matrix.

### Execution-profile safety defaults to "allowed"

`src/bxl/profiles/function-safety.ts` classifies function names into categories
(`aggregate`, `volatile`, `controlOrSideEffect`, `errorMasking`, `metadata`,
`predicateLowerable`, `boundedScalar`, `authorization`) and
`BXL_PROFILE_FUNCTION_POLICIES` turns those into per-profile decisions. The
`predicate` profile uses an **allowlist**, and `validatePredicateNode` bans any
call that does not come back `allow` — so a name with no category at all is
denied there, along with every other unlisted name. Every other profile —
`derive`, `mutation`, `policy`, `authorization` — uses a **denylist**, and their
validators in `src/bxl/ast/index.ts` raise nothing at all for a name that comes
back `unclassified`.

That is the right default for the large majority of names (a pure scalar like
`ABS` needs no entry), and it is why nothing enumerates the registry against
these lists. The cost is that a **newly added function in any of those
categories — volatile, aggregate, side-effecting, error-masking,
metadata-reading — is permitted in every denylist profile until someone adds it
to the right set**, including `derive`, which is what `computeVia` runs under,
where a volatile call means a computed field that changes on every index.

Classification is by base name, case-folded and without arity, so jq's `now`
and Excel's `NOW` are one entry.

### `derive` checks helpers before anything prepares them

`derive` accepts a user `def`. Two things keep that safe, and neither shows up
as a failing test if it breaks.

- **A helper's body is checked only because the profile visitor walks into
  it.** There is no separate rule for "a banned call inside a helper": `NOW()`
  in a helper, or in a helper that a helper calls, is refused by the same
  `derive-call-banned` check as `NOW()` at the top level. A validator that
  skipped `def` bodies would let every banned call through a one-line wrapper.
- **Recursion is refused on the tree, before preparation.** Preparation's
  dependency walk (`collectExpressionDeps` in `src/bxl/bridge/native.ts`)
  follows each helper call into the helper's body, so a recursive helper
  overflows the stack there; the evaluator is not where it fails.
  `validateDeriveHelperRecursion` (`src/bxl/ast/index.ts`) builds the helper
  call graph and reports each cycle as `derive-def-recursive`, and `bxl()`
  parses, checks the profile, then prepares the same tree with
  `prepareParsedNativeJq`. Move the profile check after preparation and a
  recursive `computeVia` throws `RangeError` instead of a diagnostic.

The graph keys helpers by `name/arity` and merges same-named definitions, so a
call links to every helper of that key whatever its scope. That
over-approximates jq's lexical scoping on purpose: the dependency walk resolves
a call by name in the caller's scope, and the graph has to cover every program
the walk would recurse on. A helper nested in another is its own vertex, so a
nested helper that names its parent is recursion only if the parent calls it.
Both checks see only what `childNodes` returns, so a node kind whose
expressions it leaves out is a hole in both. A computed destructuring key
(`. as {(f): $x}`) runs, and preparation walks it, so the binding node carries it
as `keys`. A new AST node kind that holds an expression has
to return it from `childNodes` for the same reason.

Preparation's walk follows a helper call into its body once per calling scope
and origin (`markDefWalked`), not once per call. Walked per call, a chain of
helpers that each call the previous one twice is exponential to prepare, and
preparation has no runtime budget.

### Bound names reach every nested compile, or they read as fields

The readable compiler resolves a bare name against the schema's field labels,
or, with no schema, camelCases a PascalCase name into a field path. A name
bound in the expression is exempt: a `LET` name compiles to `$name`, and a
`def` parameter stays the bare filter `name` inside its body, so a helper reads
the same on every card whatever that card's labels. Both live in the
`Compiler`'s `bindings` map, which `tryCompilePath` consults before it resolves
a label. Only a longer multi-word label that starts with the bound name
(`Discount Percent` beside a parameter `discount`) still wins.

A sub-expression — a call argument, a parenthesized group, a predicate, a `LET`
value or body, a `def` body — is compiled by a new `Compiler`, and the map
reaches it only if that construction passes `bindings`. A site that drops it
breaks nothing for a name no field shares, so most tests stay green; on a card
that has the label, the parameter quietly becomes a read of the card's field.
Thread `bindings` through every new nested compile, and test a bound name that
collides with a label in that position.

`def` parameters are found by `tryCompileDef` and go out of scope at the `;`
that closes the definition, matched by `findDefEnd` past any nested `def`. A
`$x` parameter adds no binding: BXL's evaluator binds only the variable `$x`,
not jq's companion filter `x`, so a bare `x` there is still a field. A
zero-arity helper's name is bound too, in its own body and for the rest of the
enclosing `Compiler`, since it's called as a bare name.

The head of a helper with parameters is spelled through
`analyzeReadableFunctionCall`, the dispatch its calls go through, never as
written: calls uppercase an Excel name (`abs(x)` becomes `ABS(x)`), so a head
spelled `abs` would leave every call running Excel's `ABS` instead of the
helper, with no error. A variadic builtin also repacks its arguments
(`formatFunctionCallSource` turns `sum(a; b)` into `SUM([a, b])`), so a call
can't reach a multi-parameter helper of that name at all; `tryCompileDef`
builds the head the way such a call is built and refuses the definition when
the two differ.

### Vendored divergence is recorded, and the record is prose

`src/jqtools/UPSTREAM-DIFFS.md` and `src/formulajs/UPSTREAM-DIFFS.md` audit,
file by file, how each vendored subsystem diverges from upstream — filters
added, stubs filled, semantics deliberately changed. A divergence this codebase
documents there is not a defect: a coverage case asserts the documented
behavior and notes it.

Nothing executes those files, so they can disagree with the code. Read the
registry entry before trusting a claim about argument order or about how many
entries a name has — `atan2/2` (jq/POSIX `(y; x)`) and `ATAN2/2` (Excel
`(x, y)`) are two separate live entries that differ in argument order and in
what they do with `(0, 0)`, and the readable compiler routes between them by the
name that was written. Update the audit in the same change that moves the code.

### Imported helpers are joined into one program, callee first

`bxl.with({ … })` (`src/index.ts`) has no runtime notion of a helper scope.
`parseWithHelpers` (`src/bxl/bridge/with-helpers.ts`) compiles each helper literal and the formula to jq
separately, because a helper and the formula calling it may be written in
different modes, then joins them into one program, every helper ahead of the
helpers and formula that call it. From there the formula is an ordinary
program with `def`s in it: the `derive` check, the recursion check and
preparation see it exactly as if the author had written the defs inline. These
things hold it together:

- **Order is load-bearing.** jq resolves a call only to a def that comes
  before it, so a helper placed after its caller fails as `'name/n' is not
defined`. The order comes from each helper's body calls, not the key order.
  A cycle has no order; it is placed arbitrarily and left for
  `derive-def-recursive` to refuse, so the cycle check must keep running on
  the joined tree before preparation.
- **Zero-arity helpers are bound in the formula's compiler.** A bare name
  that matches a field label compiles as a read of that field.
  `compileReadableSyntax`'s `boundHelpers` binds each zero-arity helper the
  way an inline `def` binds its name. Drop it and `fee` reads the card's Fee
  field on any card that has one, and stays a helper call everywhere else.
- **The scope check is lexical and knows every builtin, lazy ones
  included.** `callsOutOfScope` walks the joined tree the way jq scopes it,
  a def's name visible in its body and after it and its parameters only in
  its body, and refuses a call nothing in scope or the registry answers. So
  an out-of-scope helper fails when the field is built, not when a card reads
  it. Its builtin set is the resolved registry plus `LAZY_BUILTIN_FILTER_SETS`
  from `lazy-formulas.ts`, because the sync `bxl.with` runs before the host
  loads those chunks; a lazy family left out of that list makes every
  `bxl.with` formula that calls it throw. It runs after the `derive` check,
  so a helper cycle reports as `derive-def-recursive` rather than as the call
  the cycle places later. It runs only under `bxl.with`, so a plain `bxl`
  keeps failing such a call at evaluation as it always has.
- **A helper can't take an Excel function's name.** The readable compiler
  dispatches a call by name in any case, so `sum(a; b)` in an fx formula
  becomes `SUM([a, b])` and an fx `def round(x; n)` is spelled `ROUND`.
  Inline, `tryCompileDef` refuses such a def; across modes nothing would, and
  the formula would quietly run the builtin. `parseWithHelpers` refuses a
  helper whose compiled def name, or whose readable call, differs from its
  key.
- **`$root` is bound once, at the head.** Under a schema the readable
  compiler prefixes a body that reads a root field from inside a pipe with
  `. as $root |`. Each helper and the formula are stripped of it and the
  joined program binds it once before every def, where `.` is the card.
- **A filter parameter shadows a builtin in the def's body.**
  `annotateBuiltinFilters` adds a def's filter parameters to its local names
  before annotating the body. Without that, a parameter named like a builtin
  (`floor`, `length`) is stamped with the builtin, and the body calls
  `floor/0` on its input instead of reading the argument. A `$x` parameter
  binds only the variable, so it never needed this. The `derive` check
  doesn't scope this way: a parameter spelled like a banned call (`now`) is
  still refused, which is stricter than evaluation but safe.

The joined program is what `.bxl.compiledSource` reports; `.bxl.source` stays
the formula as written and `.bxl.helpers` holds each helper's source by key.

## Static analysis: what a formula reads

`analyzeBxlFormula({ mode, source, with, unreadHelpers, schema })`
(`src/bxl/analysis/`) answers, without running anything, what the definition
resolver and lint need of a formula. Both reach it through
`packages/runtime-common/definition-resolver/formula-reasons.ts`, so they
reject a formula for the same reasons. `mode` is `tag`, `fx` or `jq`; `with` holds each helper's
`{ mode, source }` by key. `schema` holds the field labels the formula is
compiled with, so pass it only where `bxl()` gets it as an option. A
`` bxl`…` `` tag compiles without one: given labels, the analysis would resolve
a name to a field the running formula doesn't read, and miss the one it does.

| Result          | What it holds                                                                                                              |
| --------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `reads`         | Every field path read, dotted, through links and lists alike. A path that only leads to a deeper one isn't listed.         |
| `wholeReads`    | Paths read with everything inside them (`tojson`, a comparison, a computed key). `''` is the whole card.                   |
| `elementReads`  | Paths whose entries are taken without naming them (`.[]`, `map`, `+`). A list's elements, or a single value's every field. |
| `returnedReads` | Paths whose value the formula may return, itself or inside what it builds.                                                 |
| `calls`         | The keys of the helpers the formula reaches, directly or through others.                                                   |
| `helperCalls`   | For each helper in `with`, the helpers it calls itself.                                                                    |
| `violations`    | `{ code, message, helper?, name?, span? }` for each reason the formula can't be a computed field.                          |

It follows no path into another definition: `customer.name` is a path, and
whether `customer` is a link, a list or a query field is for the caller, which
has the types. That is also why `elementReads` is separate. A list there reads
nothing more; any other field is read whole. A path the formula tests or counts
is only in `reads`, where `''` is the card itself. One it returns is in
`returnedReads` too, because whatever takes the result can read everything
inside it: with `{ as }`, `materializeShape` copies its fields one by one,
unless it is already an instance of that class.

A computed key that could be a list (`.items[.others]`) reads the value it
indexes whole, because `access` then searches for the list by comparing
elements in full. `.items[.n]` does too, since only the type of `n` says it is
a number. A key known to be a number, such as `length - 1`, names one element.

The codes are ADR 066 §1.8's. A cycle among the helpers in `with` is
`recursive-helper`, where `bxl()` throws `derive-def-recursive`, which stays
the code for a `def` that recurses inside one formula or helper. A formula or
helper that doesn't parse, or a helper that can't join the program, is the only
violation reported and leaves everything else empty. Recursion leaves the reads
empty. Beside any other violation the results are filled in.

The ESLint rule `definition-syntax` turns each violation into a message at its
`span`, offsets into the formula's source, or the helper's when `helper` is
set. The compiled program has no source positions, so a violation is found by
matching its `name` against the source's tokens, and gets a span only when
there are as many matches as violations, and no string with a `\(…)` holds the name. A syntax error's span comes from the
`position` on `ReadableSyntaxError` or `JqParseError`, which is dropped when the
source was rewritten before it was read. A wrong place is worse than none, so
keep both checks when changing either. A new check in the `derive` profile
needs a `name` on its issue, or its violations are reported at the whole
formula, and a new code needs a message in the rule and an entry in
`docs/card-definition-syntax.md`.

Lint may not have the helpers a module imports: an editor looks none up, and
`_lint` can't follow every import. It names those it lacks in
`unreadHelpers`. A violation one of them could explain is left out: a call by that name, whatever its arguments, and a call to another helper that is only out of order. A name also compiles differently when it is a helper without parameters, and either way can fail to parse where the other doesn't (`Tags[net: 3]`, `End + 1`). So `bxl-syntax` is reported only when the formula fails for every combination of the unread helpers it names, and never when it names more than six. Reporting a formula the resolver accepts is the failure to avoid
here, so a new violation has to hold for every helper the unread one could be.

Past its limits on steps, nesting and paths, the analysis stops and reports the
whole card as read (`wholeReads: ['']`) beside what it found. A path over 32
fields long is read whole at that point. A loop up one link, as
`recurse(.parent)` is, stops growing its path at 24 fields, because by then the
types along it have repeated.

`reads.ts` runs the program over descriptions of values, so a change to the
evaluator can make it wrong with every existing test green:

- **It must never miss a read.** A formula whose read is missed is computed
  from a field the indexer took for unread. A new native with arguments is
  taken to read all of each argument and none of its input. One that reads its
  input, takes its rows' keys as text (add it to `ROW_KEY_ARGS`) or runs a
  closure argument on something other than its input needs a case in `#native`.
  A core jq native is taken to read its input too, unless
  `CORE_IGNORES_INPUT` lists it.
- **It must not invent a path.** The resolver marks a path it can't resolve as
  tainted, so a made-up `title.x` stops the field being indexed. Builtins
  written in jq run through their own definitions. One that indexes a value in
  ways that name no field needs describing instead: a text search such as
  `index("x")` goes in `TEXT_SEARCHES`, and others get a case in `#call`, as
  `from_entries` does.
- **A value read whole is dropped to `computed`.** Everything inside it is
  already covered, and carrying its paths on lets a loop build paths out of
  its own state.

To check a change to it, evaluate formulas over an input wrapped in a proxy
that records each property read, and compare that with the analysis. Every
recorded path has to be a listed path, lead to one, or sit inside a whole read,
and each of the input's own objects in the result has to sit inside a returned
path or a whole read.
The function-coverage cases, with their literals moved into fields of the
input, reach every builtin.

## Cards reaching jq

`bxl()` / `expression()` (`src/index.ts`) builds the `computeVia` function a
card field holds. Between the card graph and the evaluator sits
`materializeCardInput` (`src/bxl/bridge/card-input.ts`): a lazy view that
materializes fields as the program touches them and, on re-entering a value
already on the current traversal path, yields a bounded `{ id }` reference
instead of recursing — the same clip the platform's `queryableValue` applies.
Card graphs are legitimately cyclic; jq's data model is not.

`bxl` takes three entry forms: a plain string, an `fx`/`jq` tagged source
(`BxlTaggedSource`, branded with its mode) plus optional `BxlOptions`, and the
tag itself, `` bxl`…` ``. The tag is detected by its `TemplateStringsArray`
(an array with `raw`), rebuilt from `strings.raw` as an `fx` source, and run
through the call form with no options, so it compiles exactly as
``bxl(fx`…`)``. Its interpolations are typed `never[]`, and a value that
reaches it at runtime throws rather than being stringified into the formula,
so the literal text alone determines the tag's formula. The refusal is the
tag's own: the tag only builds a `computeVia`, which sits in a card's schema,
where a formula must be fixed text. `fx` and `jq` also build formulas outside
the schema, where a `${…}` is legitimate, so they keep stringifying it, and a
`${…}` inside ``bxl(fx`…`)`` in a `computeVia` is not refused at runtime.
`expression` and `expr`
are the same function but are typed as the call form only. Anything that
inspects a `computeVia` sees the same `.bxl` metadata whichever form built it.

Two rules at that boundary:

- **Outputs shed the view before anything measures or stores them.**
  `runParsedNativeProgram` unwraps first and calls `recordRuntimeOutput` on the
  unwrapped value, because output accounting stringifies what it is given —
  measuring the lazy view would materialize every card the value can reach.
- **Field metadata arrives out-of-band.** This package never imports
  `card-api`; a `https:` specifier would break every consumer that runs outside
  a realm. Card-api stamps its own `getFields` onto instances under a
  cross-realm symbol, with `globalThis.__cardstackGetFields` as the ambient
  fallback. Keep both bridges working — the symbol is what stays correct when
  several loader universes are alive at once.

`{ as: Money }` copies each object a program outputs into a new `Money`,
field by field. A value the program read from the card rather than built comes
back as it is when it is already an instance of the class, so a subclass keeps
its own fields, or when its field is primitive, such as a `Date`. A primitive
class is known by `Symbol.for('cardstack-primitive')`, the key card-api marks
it with.

Excel error sentinels thrown out of a program (`#N/A`, `#DIV/0!`, …) are caught
at this boundary and surfaced as `null`, so a bad formula leaves a blank field
instead of tearing down an indexing render. The materialization depth-cap error
is deliberately excluded from that catch, so a fail-fast error is not demoted to
a blank field by a card property named after a sentinel.

## Link evaluation over stored cards

`createLinkedEvaluationPass(reader)` (`src/bxl/bridge/linked-cards.ts`) is the
entry point for a host that holds cards as stored data rather than card-api
instances, such as the Node indexer. The host supplies a `LinkedCardReader`
whose `read(id)` resolves to `found` (the target's stored fields from its file,
plus its resolved type's flattened fields), `not-found` or `error`. The pass
does what `beginComputePass` does in the browser, with BXL in place of
JavaScript.

**How a synchronous evaluator reads asynchronously.** Each card becomes a
stand-in carrying the `getFields` stamp under the cross-realm symbol, so the
formula meets it through `materializeCardInput` like a live card. An attempt
runs the formula against what the pass already holds. A link whose target
hasn't been read, or a formula not yet prepared, reads as `null` for that
attempt and is queued. If the attempt queued anything, its result is
discarded, the queue drains in parallel, and the formula runs again. Only an
attempt that queued nothing is kept, so a map over many links reads all of them
in one round.

**What a round re-runs.** Each round discovers one more hop, because a hop's
target is known only after the previous hop is read, so a chain through `d`
links takes `d` rounds of reads. A round need not re-run the whole path. A
computed whose run queued anything stays pending (`Pending`), and it waits on
at most one pending computed (`child`), so the pending computeds of an
evaluation form one chain and each round resumes its bottom. It waits on a
pending computed its run reached only when that one child accounts for
everything its run queued (`queuings`). In that case every later run from the
root would reach the child the same way, because the reads before it are all
resolved, so resuming the child on its own (`#resume`) does what that run
would. The parent runs again in the same round the child gets a kept result.
Anything else the run queued may come from a branch taken on the child's
placeholder `null`, so a computed with more than that runs again from its start
next round, as a run from the root would, and never follows a branch further
than a run from the root does.

So each formula on a chain runs about three times: nested in the run that first
reaches its card, resumed while its link is read, and once more when the
computed below it is kept. That is O(d) runs; a 40-card chain takes about 120.
A formula that reaches several pending computeds, such as a map over links
whose targets have computeds that read further links, re-runs from its start
each round, as do the computeds nested in it.

A resumed computed runs with its pending ancestors standing on the stack below
it (frames with `resumes` set), so that reaching one of them is the cycle it
would be in a run from the root. Such a run is discarded and that ancestor runs
again from its start (`#rerunFrom`), so the loop's `computed-cycle` verdicts and
their `cardsRead` come out as a run from the root gives them. For the same
reason the outermost frame of a cycle seen in a run never waits on a child: it
runs again from its start, instead of resuming a computed that would only
re-enter it.

Three rules keep this correct:

- **A nested computed whose run queued anything must not be memoized.** It saw
  a placeholder `null`. The pass counts every queuing (`#queuings`), not just
  new keys, because a key queued earlier in the same attempt still means this
  run saw a placeholder.
- **A `computed-cycle` verdict is kept only if the frame it re-entered is
  kept.** The outer run may have reached the cycle by branching on a
  placeholder `null`, so an inner frame that queued nothing itself still can't
  trust its cycle. Its verdict is deferred to the outermost frame the cycle
  re-entered (`cycleAnchor`) and memoized only when that frame's run is kept.
- **Preparation is queued work too**, because loading a lazy formula family is
  async. Formulas are checked against the `derive` profile on the parsed tree
  before preparing, as `bxl()` does.

**Null rules.** A missing or broken target reads as `null`. An evaluation error
makes only the field it happened in `null`, with `reason: 'evaluation-error'`,
so a bad formula on a linked card blanks that field rather than failing the
card reading it; a formula that violates `derive` is an evaluation error too. A
computed field whose evaluation re-enters the same card and field is a computed
cycle: every frame on the loop is marked, and each of those fields is `null`
with `reason: 'computed-cycle'`. Evaluation through `bxl()` has no such guard
in a live card graph: a cycle there recurses until the render fails, so row
parity counts this `null` as an allowed difference.

**One memo per pass.** Every kept evaluation is stored per card and field and
shared by every card evaluated through the pass. A memo hit re-records the
cards that value read, so each result's `cardsRead` (the card's index deps from
links) is complete however the value was reached. A reader that rejects is a
host failure and rejects the evaluation; it is never turned into `null`. So
does a runtime limit that says nothing about the formula, an aborted `signal`
or `maxMillis`: the evaluator wraps what it catches in `NativeJqDialectError`,
so the pass finds the `RuntimeLimitError` down the `cause` chain and rethrows
it instead of keeping a `null` in the memo. A formula reading the aborted field
can't catch that rethrow: `try`, `?` and destructuring fallbacks rethrow runtime
limits, so the abort rejects the attempt with nothing memoized.

The memo keeps values as the formula produced them, stand-ins included, so a
formula can read through a computed field that returns a card. Values become
JSON only when `evaluateField` returns: a linked card as `{ id }`, a compound
value as its stored data. Each stand-in has a non-enumerable `toJSON` with the
same answer, because output accounting stringifies a run's result, and
stringifying through the getters would read every card the result can
reach. Browser evaluation through `bxl()` does not use this
path. `tests/boxel/linked-cards.ts` pins it with an in-memory reader.

## Package conventions

- **Strict layering**: `jqtools/` and `formulajs/` import neither each other nor
  `bxl/`; `bxl/` imports both. This is a convention, not a lint rule — the
  vendored subsystems stay independently auditable against upstream only as long
  as it holds.
- **Erasable TypeScript only** (no `enum`, no `namespace`, no decorators, no
  `import =`), `.ts` import specifiers throughout. Node's native type stripping
  runs the sources as-is; repo lint enforces the erasable subset.
- **UPPERCASE names are reserved for real Excel functions**, lowercase for
  jq/BXL-native helpers, and preserved upstream APIs (validator.js) keep their
  established casing.
- Any parser or compiler change carries a regression test under `tests/unit/`
  (`tests/unit/compiler-bug-regressions.ts` is the pattern), plus a matching
  note in `docs/grammar.ebnf` when the public surface shifts.

Suites are standalone entry points asserting with `node:assert`. `pnpm test`
runs everything, `pnpm test tests/unit` runs one directory, and
`node tests/unit/function-coverage-cli.ts` runs one suite. CI runs the package suite
on any change under `packages/bxl/**`; the host integration suites
(`packages/host/tests/integration/bxl-*.gts`) cover what only a real card can
prove — the platform module shim, `computeVia` on live instances, each lazy
chunk loading inside the host bundle, and the cyclic-graph guard through the
indexing path.

## Card-input builtins

`src/bxl/bridge/card-input-native.ts` holds the builtins that read what a
JavaScript `computeVia` reached for outside the card's fields:
`cardDisplayName/0`, `cardMeta/0` and `/1`, `realmName/0`, `resolveURL/1` and
`/2`, `formatNumber/1` and `/2`, `markdownText/1`. They live in the eager
`card-input` library, which `DEFAULT_BUILTIN_LIBRARIES` includes, so every
computed field resolves them. Eight rules hold them together:

- **They read the raw card, not the lazy view.** A card reaches a builtin as
  the facade `materializeCardInput` built, which has no class and no
  symbol-keyed state. `cardBehind` (`card-input.ts`) reads through
  `MATERIALIZED_TARGET` to the instance, so `constructor.displayName`,
  `[cardstack-meta]` and `[cardstack-relative-to]` are card-api's own. A
  builtin added here that reads the input directly sees the facade and
  answers `null` on every live card while plain-JSON tests stay green.
- **Two card shapes answer them.** A card-api instance carries its type as
  its class. A stand-in from `createLinkedEvaluationPass` has no class, so the
  pass stamps `CARD_DISPLAY_NAME`, `CARD_META` and `CARD_REALM_INFO` on it, and a compound value
  gets its owning card's id under `cardstack-relative-to`. A change to what a
  builtin reads needs both shapes changed together; the coverage cases cover
  the instance shape and `tests/boxel/linked-cards.ts` the stand-in.
- **Determinism is on the builtin, not the profile.** None is classified in
  `function-safety.ts`, so `derive` allows them as `unclassified` (see
  "Execution-profile safety defaults to allowed"). That is right only while
  each reads nothing but its arguments and the card: `formatNumber` pins
  `en-US` rather than the host locale, and `resolveURL` never fetches.
  Anything here that read the clock, zone, locale or network would need a
  `volatile` entry.
- **Readable dispatch must list them.** `CARD_INPUT_HELPERS` in
  `readable-syntax.ts` maps each lower-cased name to the registry's camelCase
  name and dispatches it as a `bxl-helper`, which is what lets a formula
  separate arguments with commas. A name the registry gains but the map
  lacks still resolves when spelled exactly, but `formatNumber(n, 2)` then
  compiles to the jq comma operator and returns two values.
- **`resolveURL` resolves ids the way the realm does.** bxl can't import
  runtime-common, so `resolveReference` carries its own copy of
  `resolveRRIReference` (`packages/runtime-common/realm-identifiers.ts`): a
  prefix-form reference comes back unchanged, and against a prefix-form base
  the `@scope/name` namespace is split off before the path resolves, so `/`
  and `..` stop at the realm's root, and `$REALM/` starts there. Three answers
  differ on purpose. Where runtime-common hands the reference back unplaced,
  `$REALM/` against a URL base and a protocol-relative `//host` against a
  prefix-form base give `null`. And where it returns an absolute reference
  unchanged, this gives the URL parser's spelling (`a b.png` becomes
  `a%20b.png`). A change to either resolver needs the other,
  and the prefix-form coverage cases, changed with it.
- **`cardMeta` reads only keys whose indexed value is the live one.**
  `STABLE_META_KEYS` holds `lastModified`, the one key the indexing render
  sets as a live read sees it. The realm adds `resourceCreatedAt` after the
  render, `generation` and `renderError` only to served documents, and
  `realmInfo` from its current settings, so a stored computed reading them
  would index `null` or a stale value. Add a key only once the render route
  gives it the live value.
- **`realmName` makes the card depend on the realm's `realm.json`,** so a
  rename indexes again each card that reads the name, and no other. In
  card-api the `[realmInfo]` getter records the dependency while a computed
  field runs, and not for a read from a template. In
  `createLinkedEvaluationPass` the host's `readRealm(cardId)` returns the name
  with the `source` it read, which joins `cardsRead`. The value has to be the
  new name in the very pass the rename starts, so nothing on its way may come
  from the index: `Realm.parseRealmInfo` takes the name from the file, and a
  prerender tab reads realm info again when its render scope moves. Any other
  setting a formula reads needs all of that first.
- **`markdownText`'s patterns cap every span.** Regex work isn't counted
  against the runtime's step budget, so an uncapped lazy span such as
  `[\s\S]*?` makes a body of unclosed openers (`_a _a …`) quadratic: 15 s at
  240 KB. Each inline pattern caps what it may cross, the emphasis loop stops
  after `EMPHASIS_PASSES`, and the coverage cases include a large body of
  unclosed openers.

## JavaScript-semantics builtins

The `js-semantics` library (`src/bxl/bridge/js-semantics-native.ts`) holds
`js_truthy/1`, `js_string/1`, `js_add/2`, `js_round/1`, `js_number/1`,
`js_neg/1`, `js_sub/2`, `js_mul/2`, `js_div/2`, `js_mod/2`, `js_lt/2`,
`js_le/2`, `js_eq/2`, `js_floor/1`, `js_ceil/1`, `js_abs/1`, `js_pow/2`, `js_max/2`,
`js_min/2`, `js_index/2`, `js_join/2`, `js_length/1`, `js_spread/1`,
`js_flat/2`, `js_sort/1,3`, and the methods in its
`METHODS` table: `js_trim/1`, `js_upper/1`, `js_lower/1`, `js_slice/2,3`,
`js_substring/2,3`, `js_split/2,3`, `js_includes/2,3`, `js_index_of/2,3`,
`js_starts_with/2,3`, `js_ends_with/2,3`, `js_pad_start/2,3`, `js_replace/3`,
`js_to_fixed/2`, `js_get_time/1`, `js_to_iso_string/1` and `js_get_utc_…/1` for
each `getUTC…` method. For numbers and dates it also holds `js_trunc/1`,
`js_parse_float/1`, `js_is_nan/1`, `js_is_finite/1`, `js_number_is_nan/1`,
`js_number_is_finite/1`, `js_to_locale_string/1`, `js_date/1` and
`js_date_utc/1`, and for a value's type `js_typeof/1` and `js_is_date/1`. They reproduce JavaScript's
`Boolean(v)`, `String(v)`, `a + b`, `Math.round(v)`, `Number(v)`, the other
arithmetic operators, `<`, `<=` and `===`, `Math.floor`, `ceil`, `abs`, `pow`, `max`
and `min`, `v[key]` on a string, array or object, an array's
`join(separator)`, `.length`, `[...v]`, an array's `flat(depth)` and `sort`,
the number tests, `typeof v`, `v instanceof Date`, `toLocaleString('en-US')`, `new Date(v)`, `Date.UTC(…)`,
and the methods they are named for,
coercions included, for the translator that turns
JavaScript `computeVia` bodies into BXL: a translation must give the value the JavaScript did, and BXL's own rules differ in
exactly these places. jq truthiness makes `0` and `""` true, `tostring`
prints an array as JSON, `+` refuses a number and a string, Excel's `ROUND`
rounds `-2.5` to `-3` where `Math.round` gives `-2`, `null * 2` fails where
JavaScript gives `0`, `"3" * 2` repeats the string, `%` truncates to
integers, a zero divisor fails, and `<` orders `null` below every number
where JavaScript compares it as `0`. Hand-written formulas aren't expected
to call them.

- The operators and comparisons convert each side with ECMAScript
  ToPrimitive (`jsPrimitive`) and then apply JavaScript's own operator, so
  ToNumeric, the bigint rules and string comparison by UTF-16 code unit hold
  by construction rather than by reimplementation. Keep new ones that way.
- `js_eq` is `===`, which converts nothing, so it is the exception to the rule
  above. jq's `==` agrees with it except on bigints, no two of which `==` finds
  equal, and on two objects, which JavaScript compares by identity and `js_eq`
  refuses. The translator uses it only where neither side can be an object,
  and `==` where one side is a literal.
- `js_spread` gives the list a `for…of` goes through. jq's `v[]` fails on a
  string and goes through an object's values, where JavaScript goes through a
  string's characters and refuses an object. It charges the allocation limit
  before it splits text, since a list of characters is many times its size.
- `js_number` is `Number()`, which converts a bigint, while the `Math`
  builtins use ECMAScript ToNumber (`jsNumber`), which refuses one as `Math`
  does. Unary `+` and `**` follow neither (`+1n` throws, `2n ** 3n` works),
  so the translator rejects them rather than map them onto these.

- They are in `DEFAULT_BUILTIN_LIBRARIES`, so a translated card formula
  resolves them, and they are classified `boundedScalar`, so `derive` allows
  them explicitly rather than by the unclassified default.
- Each yields exactly once, so all of them are in
  `SINGLE_OUTPUT_BARE_NATIVE_FILTERS` and a translated body of nothing but
  paths and calls to them stays on the compiled scalar path. An `if`, a
  template literal or a list method sends the body to the streaming evaluator.
- **A method converts its arguments and calls JavaScript's own.** Add one as a
  row in `METHODS`, which makes a builtin for each number of arguments it
  takes. `null` gives `null`, as optional chaining does, and any other value
  without the method throws. An argument left out is a lower arity, never a
  `null`: `js_slice(v; 0; null)` is empty, as `v.slice(0, null)` is. So the
  translator rejects an argument that may be `null` where JavaScript has a
  default for `undefined`.
  A row is for a method on a string unless its `on` says a number or a date.
- **Only a date's text reads the host's time zone and locale.** `js_string`, `js_add` and `js_join` print a date as JavaScript does,
  so a translated field keeps the text its body gave: the indexer runs in UTC,
  as the prerender's tabs do, and a viewer's browser prints its own zone. The
  worker's and the prerender's Dockerfiles set `TZ=UTC` for this, so change
  them together. The zone's name in that text follows the process's locale. No
  image sets one, so both print `Coordinated Universal Time`; an image that sets
  a locale makes their rows differ unless the other sets the same.
  Everything else must give one answer everywhere. `js_date` takes a
  number, a `Date`, or text whose instant the text itself fixes: a date alone,
  which JavaScript reads as UTC, a date and time with `Z` or an offset,
  or the text a date prints as, which has its offset. It throws on any other text JavaScript finds a date in, and on a day or second
  that doesn't exist, such as `2026-02-30`, which engines read differently. It
  gives an invalid date, as JavaScript does, when the text holds none. The
  local getters and `toLocaleDateString` have no builtin, and
  `js_to_locale_string` formats for `en-US` alone.
- **`js_is_nan` and `js_is_finite` convert their argument; `js_number_is_nan`
  and `js_number_is_finite` don't,** as the global functions and `Number`'s
  differ.
- **`js_typeof` of `null` is `"object"`,** as in JavaScript, but the `null` may
  stand for an `undefined`, whose `typeof` is "undefined". So the translator
  compares it only with `"string"`, `"number"`, `"boolean"` and `"bigint"`,
  which neither of them has. That is also why an `undefined` that reaches only
  `js_typeof` or `js_is_date` isn't one of the `undefinedReads`: both are in
  `TESTS` in `undefinedReads.ts`, with `js_truthy`. `js_is_date` is true for an
  invalid date.
- **`js_slice`, `js_includes` and `js_index_of` take a string or an array,**
  because the translator doesn't know a value's type. `js_includes` and
  `js_index_of` refuse to look for an object in an array that holds one, which
  JavaScript does by identity.
  `js_length` of an object is its own `length` field.
- **`js_sort(list; keys; order)` takes a comparator apart.** `keys` holds a
  list of keys for each element, and `order` says how each key compares,
  written as the comparator would be over `a` and `b`, such as
  `"b - a || a.localeCompare(b)"`. Only the orders in `KEY_ORDERS` exist; the
  string is a name, never evaluated. `localeCompare` uses a pinned `en-US` collator, so a
  sort gives the same order in the indexer and every browser, and it charges
  work for each comparison, since collation is far slower than `<`.
- **A builtin that reads less than all of an argument has a case in
  `analysis/reads.ts`.** Any other is taken to read its arguments whole, and a
  list of cards read whole taints the field when their type has a query field.
  `js_length`, `js_slice`, `js_includes`, `js_index_of`, `js_spread`,
  `js_flat` and `js_sort` have one.
- `js_string` and `js_join` walk arrays element by element instead of calling
  `String()` or `join` on them, so a long result is charged as it is built.
- `LOWERCASE_BXL_HELPERS` in `readable-syntax.ts` lists them, so they
  dispatch as helpers and take `,` or `;` between arguments. Without that
  entry a comma is jq's operator: `js_add(a, b)` fails as `js_add/1`, and
  `js_truthy(a, b)` silently emits two values.
- Two field values aren't JSON and reach them raw: a `Date` (`DateField`,
  `DateTimeField`) and a `bigint` (`BigIntegerField`). Both follow
  JavaScript. A `Date` converts to its epoch milliseconds for `js_round`, and
  to JavaScript's text for `js_string` and `js_add`. A `bigint` throws JavaScript's `TypeError` messages where
  JavaScript does: added to a number, or passed to `js_round`.
- BXL has no `undefined`, and that divergence is accepted rather than
  reproduced (ADR 069). Three reads are `undefined` to the JavaScript and
  `null` to BXL: a field the card's JSON omits (card-api's `emptyValue`; both
  `materializeCardInput` and the Node indexer reading the file give `null`),
  optional chaining through an empty link or compound field, and an index
  past the end of a list. So `price + tax` with `tax` omitted gives `price`
  here where JavaScript gives `NaN` (stored as `null`), and a template literal
  prints `"null"` where JavaScript printed `"undefined"`. Don't add an
  `undefined` sentinel to the value model to close the gap: every builtin,
  `==`, `//`, `tojson` and both evaluator routes would have to treat it as
  `null`. Instead the Node producer reports each translated computed field
  whose value such a read reached (`undefinedReads`), and row parity
  (`compareIndexResults` in `runtime-common/index-runner/`) codes a
  difference there `undefined-read` when it has the shape this divergence
  gives: `null` where BXL has a number, text that prints `"undefined"` for
  BXL's `"null"` or `"NaN"` for its number, `false` where BXL's comparison was
  true, or absent where BXL returned `null`. Any other difference at that
  field is still a mismatch.
  That includes a comparison feeding a condition: with `stock` omitted,
  `stock <= 0 ? "Out" : "In"` is `"In"` in JavaScript and `"Out"` in BXL. So
  a shadow mismatch on a field that read an omitted field or an empty link
  may be this divergence rather than a translator bug.
- Their coverage cases (`tests/unit/fixtures/function-coverage/js-semantics.ts`)
  compute every expected value, or the error expected, by running the
  JavaScript operator on the same input. A case that prints a date
  runs the JavaScript under the zone the program ran in (`inHostZone`), and
  `js_date`'s refusals, of text engines or zones read differently, are the
  written-down exception. Keep it that way: a case written down from what the helper returned
  would ratify a divergence from JavaScript, which is the one defect these
  helpers exist to prevent.

## The computeVia translator

`packages/runtime-common/translator/translate.ts` turns a JavaScript
`computeVia` body into plain jq that calls the builtins above, or rejects it
with stable reason codes. The shadow and the codemod share it, and the
codemod's comments and the shadow's backlog are made of its codes.
A shared JavaScript helper a body calls becomes a BXL `def` passed with
`bxl.with` (`translator/helpers.ts`).
The definition resolver (`definition-resolver/formulas.ts`) runs the translator
on each JavaScript body outside the base realm, and analyzes and stores the
result as it does an authored formula.
[`references/translator-reasons.md`](references/translator-reasons.md) lists
every code, what it means and the path to translating it, and the places a
translation can still differ from the JavaScript. Its tests
(`runtime-common/tests/computed-translator-test.ts`) run each fixture body as
JavaScript for the expected value, so a fixture can't ratify a wrong
translation.

Every translated read of a card field is a path from `.`, so `.` has to stay
the card. A list callback therefore binds its item with
`.items[] as $item | …` rather than piping into it. `reduce` is the one form
where jq replaces `.`, with the accumulator, so inside its body a card field
reads through `$card`, bound before the `reduce`. `cardDisplayName`, the
translation of `this.constructor.displayName`, and `realmName`, that of
`this[realmInfo]?.name`, read the card from `.` too, so there they are
`($card | cardDisplayName)` and `($card | realmName)`. A new form that changes `.` needs the
same treatment, or its card reads silently read something else.

## The codemod core

`convertModules` in `packages/runtime-common/codemod/convert-module.ts` takes
the IR and authored source of some modules and gives back each one's source
with every JavaScript `computeVia` the translator can express written as
``bxl(jq`…`)``, or ``bxl.with({ … })(jq`…`)`` when it calls shared helpers. It
calls the same `HelperTranslator` as everything else that translates, so what
it writes is what the shadow measured. It reads and writes no files.

- **It finds bodies from the module IR.** Each field whose `computeVia` is a
  `js-compute` marker is one, and the marker's span is the text it replaces.
  A method's span includes its key, so `computeVia() { … }` becomes
  ``computeVia: bxl(jq`…`)``. A comment inside a body moves ahead of the
  formula, except a directive such as `@ts-expect-error` or `eslint-disable`,
  which is about the JavaScript.
- **It writes a compound value's class as the module does.** A formula with an
  `as` becomes ``bxl(jq`…`, { as: Money })``, by the class's local or
  imported name, and that import stays.
- **It exports a BXL helper for each JavaScript helper a formula needs,** as
  `helper_<name>` in the module that declares the function (naming is the
  translator's, see [Shared
  helpers](references/translator-reasons.md#shared-helpers)). The helper goes
  right after the function, or above the first card in the module that uses it
  when the function is below that card. `bxl.with` reads a helper while the
  class is being defined, so a helper below the card would fail to load.
- **The JavaScript function stays** unless the module doesn't export it and
  nothing but converted code uses it; then the helper takes its place, comments
  included, except a directive to a tool. One whose helper the module has
  already goes too, unless it has comments, which would be lost. An exported
  function always stays, because no module can tell which realms import it.
- **A `sort` comparator gets no helper,** because the formula holds the keys it
  compares. Helpers that a key calls are exported as any other is, and the
  comparator itself goes or stays by the rule above.
- **A function that stays and its helper are two copies.** A comment above the
  helper names the function and the constants whose values the helper holds,
  and says to change them together. Fields already
  converted don't follow a later edit to the function alone, and the next run
  leaves the old helper as it is and adds `helper_<name>_2` for the fields it
  converts then.
- **A formula or helper holds its own copy of each constant it reads.** The
  codemod removes the import of a constant that nothing else in the module
  uses, and never a constant the module declares. Fields already converted
  don't follow a later edit to the constant.
- **Two modules can export the same helper name,** when each has a function of
  that name. The codemod imports a helper from the module that declares it, so
  nothing it writes breaks. A barrel that has `export *` from both does get a
  type error, TS2308, though it still loads. Rename one of the functions before
  converting, or name the barrel's exports.
- **A helper's module can be another module, or in another realm.** The result
  has a conversion for every module passed in and for every other module that
  needs a helper added. `realm` is what the caller's `realmOf` gave, and
  `needs` lists the modules to write before this one. A module that the caller's
  `canWrite` is false for gets no helpers, though those it has already are used.
  The translator's lookup still has to give that module, as it does every module
  it can read: an import cycle through a module it can't give goes
  unseen, and the converted card may then fail to load.
- **It imports a helper from the module that declares it,** never through a
  re-export, since `export { fmt } from './text'` doesn't pass `helper_fmt` on.
  The specifier joins the ones the author wrote along the way.
- **It edits imports.** It reuses the module's bindings of what the formulas
  use, aliased or through a namespace, and otherwise adds them to the module's
  import from the same place or writes a new one, as `bxl2` or `jq2` when the
  name is taken, or when a class expression that holds a converted field has it
  as its own name. It removes an imported name, types included, when only what
  it replaced used it. A name that appears anywhere in a template counts as
  used, and one with a comment beside it in the import list stays, as does a
  whole import with a comment in it or after it on its line.
- **It never touches anything else:** other comments, formatting, templates,
  methods, functions that code it leaves still uses, or a `computeVia` it can't
  convert. It doesn't run a formatter.
- **It converts field by field.** `left` lists each field that is still
  JavaScript, and `why`: `rejected`, with the translator's reasons;
  `module-not-writable`, for a field that needs a helper added to a module
  `canWrite` is false for, with the functions that need one; `import-cycle`;
  `class-name-hidden`, for a compound value whose class has the name of a class
  expression around the field, so the formula can't name it; `reads-getter`;
  `read-back-failed`;
  `module-unchanged`; or `helpers-unwritten`, for a field whose helper's module
  failed its read-back.
- **`import-cycle` is a field whose helper's module imports the card's module
  back,** directly or through others. A JavaScript helper is only called later,
  so the cycle did no harm, but when the helper's module loads first the card's
  class runs before the BXL helper exists and the module throws. Move the
  function to a module that doesn't import the card, and it converts.
- **`reads-getter` is a field whose formula would read a class member that isn't
  a field:** a getter, a method or a plain property. JavaScript reads it off the
  card, and a formula sees only fields, so it would give `null` with no error.
  `MemberReads` (`codemod/member-read.ts`) follows each path the formula reads
  through the declared types: the card's own members, its parents', and those
  of what it links to or contains. A name nothing declares isn't one, since a
  subtype may have a field by that name, and nor is a `static`, a setter or a
  `declare`. The modules it reads only for their types aren't in the report's
  `files`.
- **It reads its output back.** The result is parsed again, and each converted
  field, with its `{ as }` class, and each added helper must be exactly what
  the translator gave. If one
  isn't, it returns the authored source: that field is `read-back-failed` and
  the others it would have converted are `module-unchanged`. A
  `read-back-failed` is a bug in the codemod or the parser, never in the card.
- **A second run converts nothing more,** since a converted field is no longer
  a `js-compute` marker. The exception is an `import-cycle` field: a conversion
  can remove the import that made the cycle, and the next run then converts it.
  A `HelperTranslator` keeps the modules it reads, so use a new one after
  writing a module.

Its tests (`realm-server/tests/convert-module-test.ts`) need no stack. One of
them compiles and loads a module before and after conversion, as the browser
does, and compares what its fields compute.

### The comments it leaves

`commentModule` in `codemod/comment-module.ts` takes a module and the reasons
that are in its own source, and writes a comment above the class member, class,
helper or other top-level statement that holds each one.

- **The caller gathers the reasons,** as `convertRealm` does from the parser's
  markers and `convertModules`' `left`, after converting. Their spans are offsets into
  the source it passes. A reason in another module goes to that module's call,
  so a card rejected only for a helper elsewhere gets no comment. A field left
  with `import-cycle`, `class-name-hidden` or `reads-getter` gives a reason of
  that name at its own span, because only the card's author can move the
  function, rename the class expression or make the getter a field.
- **`reason-messages.ts` holds one message for each code** the parser, the
  resolver and the translator give, and for `import-cycle`,
  `class-name-hidden`, `reads-getter` and `table-changed`, with the link to its
  entry in `docs/card-definition-syntax.md`. Those four and a code only the
  translator
  gives link to `js-compute`.
- **A comment is a block that starts with `@boxel-codemod`.** Each run removes
  every one and writes those its reasons call for, so none is stale or
  repeated, and a run with no reasons leaves none. The author's comments are
  never touched. One comment covers all the reasons of its member.
- **It goes above directives** such as `// eslint-disable-next-line`, which
  apply to the line after them.

Its tests are in `realm-server/tests/comment-module-test.ts`, and need no stack.

### Converting a whole realm, and its report

`convertRealm` in `codemod/convert-realm.ts` runs the codemod over every module
of one realm. It takes the realm's URL, the URLs of its modules and
`lookupModule`, which gives the module an identifier names with the realm that
serves it. It returns the `files` that change and a `report`. It reads nothing
but through `lookupModule` and writes nothing, so a command line, a dry run and
a platform job can all call it. The command line is `mise run codemod:bxl`, in
`realm-server/lib/codemod-directory.ts` for a realm's files on this machine and
`codemod-served-realm.ts` for a realm a local realm server serves; the
`bxl-codemod` skill says how to use it.

- **It converts, then comments.** It removes the comments of an earlier run,
  converts until a round converts nothing more (one round can remove the import
  behind another field's `import-cycle`), and comments what is left. Converting
  the result again changes nothing.
- **It writes only the modules it is given** and, when `canWriteRealm` says so,
  helpers in another realm's. To leave a file of the realm alone, leave it out
  of `modules`. A field that needs a helper added to a module it can't write is
  `module-not-writable`, and `convertFirst` names the module and the functions.
- **A changed file can rely on others.** `needs`, in the report's `files`, lists
  them: those with a helper it imports, and for a field that a later round
  converted, every file the earlier rounds changed, since one of them may have
  lost the import that made a cycle. When a file isn't written, don't write any
  file that needs it, or one that needs that one, and so on.
- **It checks every module it is given for changes to a lookup table.** When
  one imports a table and does more with it than read it, each field that reads
  the table is left, even if the card never imports that module. The reason is
  `table-changed`, and it and its comment are in the module that may change the
  table, at each place that does, since that is the code to fix. The translator
  gives those places as `changedAt` on its `free-variable`. A namespace import counts only when
  its module's exports, re-exports included, hold the table. The check can't see
  a change made in another realm, or in a module of this one that isn't in
  `modules` or can't be read, unless the table is imported through that module.
  Nor does it follow a dynamic `import(…)`, or a re-export by a module that
  can't be read. Then the formula holds the values the table was declared
  with, and row parity doesn't show it, since the converted field is the same
  formula in Node and in the tab. `inlined` says which fields to check.
- **A module it can't read stops nothing.** One nested too deeply for the
  parser's stack, such as a sum of thousands of terms, is left alone like one
  with a syntax error.
- **Converting the other realm by itself may not add the helper,** since a realm
  gets only the helpers its own fields call. To get it, convert this realm with
  `canWriteRealm` true for the other. `files` then has the other realm's
  modules too, each with its `realm`, and those are written first. Once the
  helper is there, this realm converts with no such permission.
- **It comments what lint finds:** the translator's reasons, the parser's
  markers, and what `definitionProblems` finds wrong with a name, a class or a
  formula, given what the module's imports lead to. It doesn't run the
  definition resolver, so a reason a definition gets from a class in another
  module, such as a parent's `non-literal-display-name`, is in the report only
  for that class. A fault inside an imported helper is the exception: each field
  that passes the helper has the reason, which names the helper's module, and
  the comment goes in that module when it is one to convert. `converted` says
  the codemod has nothing left to do in a definition, not that the definition
  routes to Node.

The report is plain data. `realmReportMarkdown` in `codemod/realm-report.ts`
renders it for the realm's owner. It holds names, module URLs, codes, counts and
hashes, never source text or a card's values, and the same modules give the same
report byte for byte.

| Field                | What it holds                                                                                                                                                                                                                                                                                                   |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `realm`              | The realm's URL, as the caller gave it                                                                                                                                                                                                                                                                          |
| `summary`            | Counts of `definitions` by outcome and of `fields` by outcome, and for each code in `reasons`, how many definitions have it                                                                                                                                                                                     |
| `definitions`        | Each definition with something to convert or change: `module`, `definition` (its class's name), `outcome`, its `fields`, and the `reasons` that are in no field. One that needs nothing isn't listed                                                                                                            |
| `outsideDefinitions` | Codes in a module's code that belong to no definition                                                                                                                                                                                                                                                           |
| `skipped`            | The modules to convert that were left alone, with `why`: `parse-error`, with the line; `too-deep`, for one nested too deeply to parse; or `missing`, for one the reader has no file for                                                                                                                         |
| `convertFirst`       | By realm and module, the `functions` that need a helper before the fields that call them can be converted                                                                                                                                                                                                       |
| `unreadImports`      | Imports the codemod followed to a module it couldn't read, with the same `why`, or `unmapped` when the reader wasn't told where that realm is. A field that calls something from one is left with `helper-call` or `free-variable`, as if it came from a package, so check this list before applying the result |
| `files`              | Every file read, other realms' included: `module`, `realm`, `contentHash` of the text it was read with, whether it was `listed` in `modules`, whether it `changed`, and the changed files it `needs`                                                                                                            |

A definition's `outcome` is one of:

- `converted`: at least one field was converted, and nothing is left.
- `partly-converted`: at least one field was converted, and something is left.
- `commented`: nothing was converted, and a comment in the realm says what to
  change.
- `not-converted`: nothing was converted, and there is no comment, because each
  reason is in a module that wasn't to be converted or is one of the codemod's
  own (`module-not-writable`, `read-back-failed`, `module-unchanged`,
  `helpers-unwritten`).

A field's `outcome` is `converted` or `left`, with its `reasons`, and `inlined`,
the `module` and `name` of each constant whose value its formula or a helper it
calls was written with. A later edit to one doesn't reach the field. A converted
field also has `differsWhenEmpty`, described below, and can have reasons too, for
another of its options. A reason is a `code`,
and a `module` when it isn't in the definition's own: the module of a shared
function that can't be translated, the one that may change a table, or the one
that needs the helper.

`differsWhenEmpty` says how a converted field's value can differ from the
JavaScript's when the card's JSON omits something it reads. Each entry has a
`kind`, and a `module` when a shared function in another module does it:

- `date`, `number`, `comparison` and `sort`: the formula makes 1970 or 0 of the
  value, where JavaScript has an invalid date or `NaN`.
- `text`: the formula says "null" where JavaScript says "undefined".
- `list`, `compound` and `boolean`: the field itself is `null` where the JavaScript gives
  `undefined`, for which card-api gives the field its empty value: an empty list
  for `containsMany` and `linksToMany`, a new instance for a `contains` of a
  compound type, and `false` for a `BooleanField`. These have no `module`.

The translator finds the first two groups (`differences` on its result) as it
translates. It lists a field only when no guard rules the empty value out and
the result can differ, because most converted fields read something that could
be empty and a list of them all would bury the few to fix:

- **It follows guards:** `??`, `||`, `&&`, `?:`, an `if` around the code, and one
  that returns or continues before it. `Translator.present` holds the paths that
  can't be empty at the point it has reached.
- **It skips a use that gives the same result for `NaN` and 0,** such as
  `this.price > 0`, `this.due > '2024-01-01'` or a product that is only tested
  (`zeroAlike`).
- **It follows a value through shared functions,** as an argument, an item of a
  list, or a result (`Held.omitted`), so a function is listed only for a call
  that can give it an empty value.
- **It doesn't follow a guard on another name for the value.** These are listed
  though they need no change: `const p = this.price; if (!p) { return 0; }`
  before a use of `this.price`, a test held in a variable
  (`const has = !!this.price`), and a `case` of a `switch`.
- **It doesn't follow a guard on how long a list is,** such as
  `this.tags.length > 0` before `this.tags[0]`. Any item read by its index can be
  past the end.
- **It doesn't follow a guard that depends on which items a list holds,** such as
  a `filter` on a property before a sum, so a few listed fields need no change.

The last group takes two steps, because the translator doesn't know the types of
the card's fields:

- **The translator says when the JavaScript gives `undefined`,** as
  `undefinedWhen` on its result: `true`, or the paths of the fields that decide
  it, such as `friend` and `friend.pets`. It is absent when a fallback or an
  early return rules `undefined` out. In a body that builds its values with
  `new`, a path that returns nothing doesn't count, because there the formula
  gives the empty value itself.
- **`codemod/emptied-field.ts` reads the types.** It lists the field when it has
  an empty value and a path ends in a field that can be empty: a link, a
  primitive other than a boolean, or a computed field, since a formula can give
  `null` whatever its type. So `return this.pets` of a stored list isn't listed.
  A path it can't follow counts as one that can be empty. A `contains` whose type
  it can't follow isn't listed, and `unreadImports` has the import it couldn't
  read.
- **A property of anything but the card isn't followed,** as in
  `this.prices.find((p) => p.main).amounts`, so a field that is `undefined` only
  because of one isn't listed.

A stored report without `differsWhenEmpty` was made before the codemod checked
for it, which doesn't mean there is nothing to list.

Its tests are in `realm-server/tests/convert-realm-test.ts`, and need no stack.

## Key files

Paths are relative to `packages/bxl/`.

- `src/bxl/bridge/native.ts` — parse, annotate, choose a route, run
- `src/jqtools/evaluate/compiledScalar.ts` — the scalar fast path and its allowlist
- `src/jqtools/evaluate/evaluate.ts` — the streaming evaluator and native dispatch
- `src/jqtools/evaluate/filters/lib/nativeFilter.ts` — `NativeFilter` vs bare, and the handle
- `src/jqtools/evaluate/filters/registry.ts` — `resolveRegistry`, `publicNames`, `builtins/0`
- `src/bxl/registry/index.ts` — `BXL_REGISTRY`, the library roster, resolution cache
- `src/bxl/bridge/lazy-formulas.ts` + `src/bxl/bridge/*-manifest.ts` — chunk loading
- `src/bxl/bridge/formula-contrib-jq.ts` / `-native.ts` — the Excel library
- `src/bxl/profiles/function-safety.ts` — per-profile call classification
- `src/bxl/bridge/card-input.ts` — the lazy, cycle-guarded card view
- `src/bxl/bridge/linked-cards.ts` — link evaluation over stored cards and a host reader
- `src/bxl/bridge/card-input-native.ts` — the card-input builtins
- `src/jqtools/evaluate/runtimeState.ts` — limits, budget, output accounting
- `tests/unit/function-coverage-cli.ts` — the registry-enumerated coverage gate
- `tests/unit/fixtures/function-coverage/` — `runner.ts` (recording, zones),
  `gate.ts` (registry invariants), `case.ts` (the case contract), family tables
- `tests/README.md` — what to know before writing a coverage case
