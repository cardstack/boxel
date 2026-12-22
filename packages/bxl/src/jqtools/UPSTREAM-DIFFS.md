# jqtools — Upstream Diff Audit

**Upstream:** `alexxander/jq-tools` @ `v0.0.11` (commit `c58581c`, MIT).
**Audited:** 2026-04-22.

Maps every file in `src/jqtools/` to its upstream source at
`packages/jq/src/lib/...` and records our modifications.

## Verbatim (differ only in import-path `.js` suffixes for ESM resolution)

| File                                            | Upstream path                                   | Status                            |
| ----------------------------------------------- | ----------------------------------------------- | --------------------------------- |
| `parser/AST.ts`                                 | `parser/AST.ts`                                 | ✓ verbatim                        |
| `parser/InputStream.ts`                         | `parser/InputStream.ts`                         | verbatim + `line()`               |
| `parser/Parser.ts`                              | `parser/Parser.ts`                              | jq 1.8 `as`, `$__loc__`           |
| `parser/Tokenizer.ts`                           | `parser/Tokenizer.ts`                           | extension fix, `\r`, `$__loc__`   |
| `evaluate/applyBinary.ts`                       | `evaluate/applyBinary.ts`                       | ✓ near-verbatim                   |
| `evaluate/applyFormat.ts`                       | `evaluate/applyFormat.ts`                       | ✓ near-verbatim                   |
| `evaluate/compare.ts`                           | `evaluate/compare.ts`                           | ✓ near-verbatim                   |
| `evaluate/evaluateErrors.ts`                    | `evaluate/evaluateErrors.ts`                    | near-verbatim + not-defined hints |
| `evaluate/generateCombinations.ts`              | `evaluate/generateCombinations.ts`              | ✓ near-verbatim                   |
| `evaluate/generateObjects.ts`                   | `evaluate/generateObjects.ts`                   | ✓ near-verbatim                   |
| `evaluate/utils/binaryOperator.ts`              | `evaluate/utils/binaryOperator.ts`              | ✓ near-verbatim                   |
| `evaluate/utils/getPath.ts`                     | `evaluate/utils/getPath.ts`                     | ✓ near-verbatim                   |
| `evaluate/utils/nestedIterators.ts`             | `evaluate/utils/nestedIterators.ts`             | ✓ near-verbatim                   |
| `evaluate/utils/setPath.ts`                     | `evaluate/utils/setPath.ts`                     | near-verbatim + jq 1.8 indexes    |
| `evaluate/utils/utils.ts`                       | `evaluate/utils/utils.ts`                       | near-verbatim + jq 1.8 paths      |
| `evaluate/filters/builtinJqFilters.ts`          | `evaluate/filters/builtinJqFilters.ts`          | ✓ near-verbatim                   |
| `evaluate/filters/builtinNativeFilters.ts`      | `evaluate/filters/builtinNativeFilters.ts`      | ✓ near-verbatim                   |
| `evaluate/filters/lib/nativeFilter.ts`          | `evaluate/filters/lib/nativeFilter.ts`          | ✓ verbatim                        |
| `evaluate/filters/lib/parseBuiltinJqFilters.ts` | `evaluate/filters/lib/parseBuiltinJqFilters.ts` | ✓ verbatim                        |
| `errors.ts`                                     | `errors.ts`                                     | verbatim + `JqValueError`         |

## Materially modified

### `evaluate/evaluate.ts`

Upstream: 638 LOC. Ours: 700 LOC. **Delta: ~62 LOC.**

Changes:

1. **Registry parameterization.** `Environment` ctor now takes a
   `ResolvedBuiltinRegistry` parameter. Builtin lookup goes through
   `this.builtins.jq` / `this.builtins.native` instead of closed-over module
   imports.
2. **`evaluateWithRegistry()`** added as a new top-level entry point that
   accepts a pre-resolved registry. Used by BXL to pass the combined jq +
   formula registry.
3. **Runtime-budget hooks.** `checkRuntimeBudget()` called at each iterator
   boundary inside `evaluateForeach`, around expensive builtin calls, and at
   `generateValues` entry. Allows BXL's sandbox layer to enforce step /
   output / byte / wall-clock limits without re-architecting the evaluator.
4. **Call depth.** Each call of the program's own `def`s runs its body inside
   `enterCall`/`exitCall`, which enforce the `maxDepth` runtime limit while
   the body is on the JavaScript stack. Builtin definitions and
   filter-parameter closures carry `UNCOUNTED_DEF` and aren't counted. A stack overflow the limit doesn't
   prevent is turned into a `RuntimeLimitError`, and `try` rethrows every
   runtime-limit error instead of catching it.
5. **Lazy `if`.** Upstream collects every output of the condition and of the
   chosen branch before yielding; this follows jq and yields as it goes.
6. **Default registry** switched to core-only (`resolveCoreRegistry()`). BXL's
   entry points explicitly pass the formula-enabled registry.

### `evaluate/filters/builtinJqFilters.ts` and `builtinNativeFilters.ts`

Upstream signatures preserved. Minor surface additions that should be
contributed upstream:

- `tonumber/0`, `startswith/1`, `endswith/1` — already merged in recent
  upstream versions; our fork predates them.
- Nil-safe path resolution fixes.
- `sort/0` sorts a copy instead of calling `input.sort()` in place —
  upstream mutates the caller's array, which corrupts live inputs (card
  arrays with change subscribers, read-only lazy views).
- `cbrt/0` answers `Math.cbrt`, which is exact on perfect cubes where a
  libm `cbrt` is not: `27|cbrt` is 3 here and 3.0000000000000004 in
  jq 1.7. The exact answer is the one a card author expects, so this is
  the rare place the fork prefers its own result to jq's.
- `sub/3` is jq 1.8.1's definition, which `sub/2`, `gsub/2` and `gsub/3`
  delegate to. Upstream carries jq 1.6's, which recurses once per match and
  so exhausts the stack on a few hundred characters of prose. It also
  re-matches the rest of the input after each match, so `^` matches again
  (`"aaa" | gsub("^a"; "")` gave `""`), and with a replacement that emits
  several values it yields every combination across matches, where jq
  1.7+ yields one result per value. jq 1.8.1's builds the result in one
  `reduce` over `match`.
- `_match_impl/3` drops repeated flags before building its `RegExp`, which
  refuses them. jq accepts them, and jq 1.8.1's `gsub/3` passes `g` twice.
- `until/2`, `while/2`, `repeat/1`, `recurse/1` and `recurse/2` are native
  filters in `builtinNativeFilters.ts` instead of jq definitions. jq defines
  each as one recursive call per iteration, and this evaluator runs jq
  recursion on the JavaScript stack, so they overflowed it after a few
  hundred iterations, before the step limit could stop them. The natives
  take their arguments unevaluated (`closureNativeFilters`, which the
  evaluator calls with one closure per argument), walk the recursion on an
  explicit stack, and keep each jq definition's output order and laziness.
  `_nwise/1` visits upstream's chunk offsets from `range/2` instead of
  recursing once per chunk, for the same reason.

## jq 1.7 and 1.8 semantics

Upstream follows jq 1.6. These follow jq 1.8.2 instead, across the files
named, and `tests/unit/jq-1-8-compat.ts` checks each against jq's answer.

- **`if` without `else`** means `else .` (`evaluate.ts`). Upstream accepted the
  syntax but answered `empty`, dropping the value.
- **`|=` deletes a path whose update yields nothing** (`evaluate.ts`), as jq
  1.7.1's `_modify` does: deletions wait until every path has been updated, so
  removing one array element doesn't shift the paths still to come. Each
  update reads the value as the earlier paths left it. `delpaths` deletes
  deeper paths before shallower ones, deletes everything for the empty path,
  and counts a negative index from the end (`utils.ts`). `..` carries each
  value's path, so `path(..)` and `.. |= f` see where it sits.
- **`error(value)` keeps its value** (`errors.ts`'s `JqValueError`): `catch`
  receives the value itself, and only an uncaught error reports it as a string.
- **`E as $x | body` binds all of E up to the nearest `,` or `|`**
  (`Parser.ts`), jq 1.8.0's rule: `1 + 2 as $x` binds 3 and `-1 as $x` binds
  -1, where jq 1.6 bound only the last term. The readable compiler
  parenthesizes a `LET` so it stays one operand under either rule.
- **`last(empty)` and `nth` past the end yield nothing** (jq 1.8's
  definitions), and `walk` is jq 1.8's, so `walk(f)` deletes an object entry
  whose `f` is `empty`.
- **A program may use Windows (CRLF) line breaks** (`Tokenizer.ts`).
- **A fractional index names the element its integer part does**, in reads,
  writes, `has`, `getpath` and `del`; a fractional slice widens to whole
  elements (`utils.ts`, `setPath.ts`, `evaluate.ts`).
- **`$__loc__`** is `{"file": "<top-level>", "line": N}` for the line it is
  written on (`Parser.ts`, `Tokenizer.ts`).

Two deliberate differences from jq 1.8 remain:

- `ltrimstr`/`rtrimstr` answer `null` for `null`, as jq 1.6 and 1.7 do, so a
  following `// "default"` still applies. jq 1.8 raises an error. Other
  non-strings raise an error, as in jq 1.8.
- `tonumber` accepts surrounding spaces (`" 1 " | tonumber` is `1`), which
  suits spreadsheet-style data people type. jq 1.8 rejects them.

## Additions (new files, no upstream equivalent)

### `evaluate/runtimeState.ts`

Sandbox-layer utilities. Exports:

- `NativeRuntimeLimits` — public shape of `{ maxSteps, maxOutputs,
maxOutputBytes, maxWallClockMs, signal }`.
- `withRuntimeDiagnostics(fn, limits)` — runs `fn` within a budgeted
  context, captures diagnostics and halt conditions.
- `checkRuntimeBudget()` — called from `evaluate.ts` at iterator boundaries
  to enforce budgets without corrupting generator state.
- `HaltSignal` — thrown when budgets exceed; callers unwrap the diagnostic.
- `NativeRequestContext` — public shape of the request-scoped values the
  `params`, `actor` and `instance` builtins read.
- `withRequestContext(context, fn)` — scopes one request context to `fn` on a
  stack separate from the diagnostics frames, since a host scopes a context
  around a whole call while entry points inside it open frames of their own.
  Refuses a callback that returns a promise or a lazy iterator: the scope is
  synchronous and would be unwound before either completed.
- `currentRequestContext()` — the innermost scoped context, read by the
  request-context builtins in `bxl/bridge/`.
- `notDefinedHint(name)` — the sentence `notDefinedError` appends for a
  `NAME/arity` that names a request-context builtin at an arity it does not
  have. Resolution is per name _and_ arity, so `actor("id")` is an undefined
  call rather than a bad argument to a defined one, and the bare upstream
  message says only that. The hint names the form that exists. It lives here
  because the accessors' shape is this file's subject.

The request-context trio is BXL's own concept rather than anything jq has, and
it lives here because a native filter is invoked as `(input, ...args)` with no
access to the `Environment` — so a builtin has no other route to a
host-supplied value. It is the one piece of request-scoped state inside this
vendored subsystem; keep that in mind when auditing against upstream.

The budget half is a good candidate for upstream contribution if
`alexxander/jq-tools` adopts a pluggable runtime-hook API.

### `evaluate/dateTime.ts`

Date/time helpers used by `compare.ts` and Excel-adjacent builtins
(`now/0`, `fromdate/0`, etc.). Thin wrapper over JS Date with ISO-8601 serialization and serial-day conversion for Excel parity.

### `evaluate/filters/registry.ts`

The library-registry **mechanism**. Defines `BuiltinLibrary`,
`ResolvedBuiltinRegistry`, `resolveRegistry()`, and `CORE_REGISTRY` (which
only contains jq's own builtins). BXL's formula layer composes on top in
`src/bxl/registry/`.

This file intentionally does not know about Excel formulas. The formula
library is assembled in `src/bxl/registry/index.ts`.

## Filled-in libm / numerical stubs (BXL-specific)

Upstream `@jq-tools/jq@0.0.11` declares 100+ jq native filters but stubs many
libm-style math, special-function, and IEEE-float builtins as
`throw notImplementedError`. BXL fills these in directly inside
`evaluate/filters/builtinNativeFilters.ts` because they're broadly useful for
realm computed fields and have no portable answer outside this layer.

### 7 binary-form additions

Upstream registers the unary form (`pow/1`, `atan2/1`, `hypot/1`, `fdim/1`,
`fmax/1`, `fmin/1`, `copysign/1`) but never the binary form, so calling
`pow(2; .)` (vanilla-jq spelling) errors with `'pow/2' is not defined`. BXL
adds the binary entries:

- `pow/2(base; exp)` — `Math.pow`. No impedance.
- `hypot/2(x; y)` — `Math.hypot`. No impedance.
- `fdim/2(x; y)` — `Math.max(x - y, 0)`.
- `fmax/2(x; y)`, `fmin/2(x; y)` — **NaN-skipping** (C semantics). If one arg
  is NaN, returns the other. Excel `MAX`/`MIN` (different name) propagate
  errors instead.
- `copysign/2(x; y)` — magnitude of x with sign of y.
- `atan2/2(y; x)` — jq/POSIX argument order. Excel's `ATAN2(x, y)` reverses
  it, and the two are separate live registry entries rather than one canonical
  signature: `atan2/2` here, `ATAN2/2` in the formula bridge, which the
  readable compiler routes between by the name that was written. This filter
  returns `0` for `atan2(0; 0)` (POSIX-compat) where `ATAN2` raises Excel's
  `#DIV/0!`.

### 33 stubs filled with libm-equivalent implementations

| Filter                            | Backing impl                              | Notes                                                                                                                                                                 |
| --------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `drem/2`, `remainder/2`           | `ieeeRemainder`                           | x - n·y, n = round-half-to-even(x/y).                                                                                                                                 |
| `nextafter/2`, `nexttoward/2`     | `ieeeNextafter`                           | IEEE 754 step via DataView bits.                                                                                                                                      |
| `ldexp/2`, `scalb/2`, `scalbln/2` | `x * 2^trunc(n)`                          | All three identical in IEEE 754.                                                                                                                                      |
| `fmod/2`                          | JS `%`                                    | Dividend-signed (matches C, NOT Excel `MOD`).                                                                                                                         |
| `fma/3`                           | `a*b + c`                                 | Best-effort; JS lacks a single-rounded FMA.                                                                                                                           |
| `frexp/0`                         | DataView unpack                           | Yields `[mantissa, exponent]` array.                                                                                                                                  |
| `modf/0`                          | `Math.trunc` split                        | Yields `[fracPart, intPart]` array.                                                                                                                                   |
| `logb/0`                          | `Math.floor(Math.log2(\|x\|))`            | With `0`, `±Inf`, `NaN` special cases.                                                                                                                                |
| `significand/0`                   | `x / 2^logb(x)`                           | ∈ [1, 2) for normal x.                                                                                                                                                |
| `nearbyint/0`, `rint/0`           | `roundHalfToEven`                         | Banker's rounding.                                                                                                                                                    |
| `pow10/0`                         | `Math.pow(10, x)`                         |                                                                                                                                                                       |
| `expm1/0`                         | `Math.expm1`                              |                                                                                                                                                                       |
| `scalars_or_empty/0`              | scalars, plus empty collections           | The empty array and empty object are what separate it from `scalars/0`.                                                                                               |
| `erf/0`, `erfc/0`                 | Abramowitz & Stegun 7.1.26                | ~1.5e-7 max error, where a libm `erf` is exact to the last bit. Excel's `ERF`/`ERFC` in the formula bridge are computed to full double precision instead.             |
| `gamma/0`, `tgamma/0`             | Lanczos g=7, n=9                          | **True Γ** (Excel-canonical). POSIX `gamma()` was historically log-Γ on Linux, true Γ on BSD — BXL picks the modern interpretation. Use `lgamma`/`GAMMALN` for log-Γ. |
| `lgamma/0`, `lgamma_r/0`          | Lanczos log form                          | `lgamma_r` yields the `[ln \|Γ(x)\|, sign of Γ(x)]` pair jq does; the sign follows from ⌊x⌋'s parity, and is reported as positive at the poles.                       |
| `j0/0`, `j1/0`, `y0/0`, `y1/0`    | Numerical Recipes polynomial+asymptotic   | Bessel functions of integer orders 0 and 1; J/Y.                                                                                                                      |
| `jn/2`, `yn/2`                    | Recurrence on top of `j0`/`j1`, `y0`/`y1` | C/POSIX argument order: `jn(n; x)`. Excel's `BESSELJ(x, n)` (different name, swapped order) lives in the formula bridge.                                              |

### 4 sandbox-only stubs intentionally kept

`input/0`, `input_filename/0`, `input_line_number/0`, `modulemeta/0` remain
`throw notImplementedError`. These represent jq's stdin-streaming and module
loader, which BXL doesn't (and won't) implement — BXL evaluates a single
expression against a single input value, with no input stream and no `import`
path resolution.

`inputs/0` is native here rather than jq's `repeat(input)`, and yields an empty
stream. jq's definition absorbs the end-of-input signal `input` raises when the
stream runs out; `input/0` above raises a different error, which that `catch`
would let escape. A runtime with no input stream is permanently out of inputs,
so the empty stream is the answer jq would give. Restore the jq-source
definition if `input/0` ever reads a real stream.

### Sentinels standing in for host facts

`get_search_list/0`, `get_jq_origin/0` and `get_prog_origin/0` answer with
BXL-invented values — `[]`, `"bxl://jq-origin"`, `"native-inline"` — because
the module search path and program origin they report are jq CLI concepts with
no BXL equivalent. They are stubs like the four above, but ones that return
rather than raise, since a caller asking where a program came from can be given
an answer.

`builtins/0` returns its names sorted, where jq's order is unspecified. Sorted
is the BXL contract, and the list is built from the libraries a program actually
resolved, so it changes with the library set.

### Cross-references

These design decisions are documented user-facing in
`docs/syntax-reference.md` under "How `ROUND` and `round` resolve to the same
function" and "Linter style nudges". The collision policy (case-fold + arity →
unique entry; same-case-fold-same-arity gets a single canonical signature) is
enforced in code by the linter rule `excel-name-uppercase-preferred`.

## What was removed

- `parser/*.spec.ts`, `parser/__snapshots__/`, `evaluate/spec/` — Jest specs.
  BXL uses `node --test` instead; equivalent coverage lives in `tests/unit/`.
- Nx / Yarn-workspace build files.
- Upstream CommonJS + ts-jest config.

## Version pinning

`v0.0.11` is the audit basis. Future merges from upstream are opt-in; we are
not on a rolling pull. When upstream ships a release with relevant fixes or
features, we cherry-pick into this folder and update this doc.
