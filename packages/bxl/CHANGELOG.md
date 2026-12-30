# Changelog

All notable changes to `@cardstack/bxl` are recorded here.

This file follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Pre-1.0 caveat: the public API is intentionally unstable. Minor and patch
versions may change syntax behavior until `1.0.0`.

## [Unreleased]

### Added

- **`members` on a linked card's type.** `createLinkedEvaluationPass` takes the
  names a type gives its instances other than by a field, such as getters. A
  formula translated from JavaScript that reads one is `tainted`, since the
  JavaScript reads a value the pass doesn't have. Any other formula reads
  `null`, as before.

- **`realmName()`.** A card-input builtin that gives the name of the realm the
  card is in, or, after a path, of the card the path reached. It reads
  card-api's `[realmInfo]`, which makes the card depend on its realm's
  `realm.json`. `createLinkedEvaluationPass` answers it from the reader's
  optional `readRealm(cardId)`, and lists the `source` it returns in
  `cardsRead`.

- **`analyzeBxlFormula`.** Takes a formula's source and mode (`tag`, `fx` or
  `jq`), its `with` helpers' sources and the labels it compiles with, and returns
  the dotted field paths it reads, directly or through its helpers'
  parameters, the helpers it reaches, and its violations with stable codes,
  without running anything. `BXL_FORMULA_VIOLATION_CODES` lists every code.
  A violation has the `name` it is about and its `span` in the source when
  they can be told. `unreadHelpers` names helpers whose source the caller
  lacks, and leaves out the violations they could explain.

- **`bxl.with({ … })` and imported helpers.** A helper is an exported `fx`
  or `jq` literal holding one `def`, and `bxl.with({ netOf })` returns the
  `bxl` tag or `bxl(fx/jq, { as })` call with those helpers in scope:
  ``bxl.with({ netOf })`netOf(Subtotal; 10)` ``. Only the keys passed are in
  scope, and a call to any other non-builtin name throws when the compute
  function is built; each key must equal its helper's `def` name, which
  can't be an Excel function's; a helper cycle across modules is refused as
  `derive-def-recursive`. `bxl.with` takes
  `Record<string, BxlHelper>`, so a non-helper value is a type error. The
  compute function's `.bxl.helpers` holds each helper's source by key.

- **`bxl` as a tag.** `` bxl`Subtotal * 2` `` builds the same
  `computeVia` function as ``bxl(fx`Subtotal * 2`)``. Its
  interpolations are typed `never[]`, so a JavaScript `${…}` fails type
  checking and throws if it reaches the tag; BXL's own `\(…)`
  interpolation is kept. The call form, its `{ as }` option, and the
  `expression` / `expr` aliases are unchanged; the aliases keep the
  call form's type.

- **Card-input builtins.** A computed field can now read what a JavaScript
  `computeVia` reached for outside the card's fields: `cardDisplayName()`
  (the type's display name), `cardMeta("lastModified")` / `cardMeta()` (when
  the card last changed, the one metadata key whose indexed value matches a
  live read), `resolveURL(ref)` /
  `resolveURL(ref, base)` (a URL resolved against the card's id or a field
  value's location, keeping a prefix-form id inside its realm),
  `formatNumber(n)` / `formatNumber(n, decimals)`
  (`toLocaleString('en-US')`, whatever the host's locale) and
  `markdownText(s)` (the plain text of a Markdown body). They read the card
  the formula runs on, or whatever card or field value a path reached, and
  are allowed in `derive`. They live in a new eager `card-input` library
  that `DEFAULT_BUILTIN_LIBRARIES` includes. `createLinkedEvaluationPass`
  answers them too: a `LinkedCardType` and a compound `LinkedFieldDefinition`
  take a `displayName`, and a `LinkedCard` and a found `LinkedCardRead` take
  `meta`.

- **Evaluating formulas that read through links, without card-api.**
  `createLinkedEvaluationPass(reader, options)` evaluates a computed field
  over cards held as stored data, reading each linked card through a
  host-supplied async `LinkedCardReader`. It reads only the cards on the
  paths the formula follows, evaluates a linked card's own computed fields
  when the path reaches them, and keeps one memo for the whole pass. A
  missing or broken target reads as `null`, an evaluation error makes the
  field it happened in `null` with the reason `evaluation-error`, and a
  computed field that reaches the same card and field again is `null` with
  the reason `computed-cycle`. Each result lists every linked card it read.
  A computed field can also be a function of the host's (`LinkedNative`), and
  a formula takes the helpers it calls and the type its `{ as }` names. A
  compound value with a type of its own goes in as a `LinkedCompound`. For a
  formula marked `translated`, a result says when a value JavaScript reads as
  `undefined` reached it.
  Browser evaluation through `bxl()` is unchanged.

- **Request-context builtins for card operations.** A new eager
  `request-context` library gives a program what one request carries:
  `params("key")` reads the payload the caller sent, `actor()` returns the
  authenticated caller's user id as a string, `instance()` /
  `instance("key")` read the stored document,
  `realmConfig()` / `realmConfig("key")` read the settings of the realm the
  edit lands in, and `policy()` reads the policy card a permission is judged
  against. They are allowed in the `mutation` and `transform` profiles and
  denied in `derive`, `policy`, `authorization` and `predicate`. Every failure throws: a missing context, a slot the
  host left out, or an absent key fails the program instead of yielding
  `null`. Only own keys whose value isn't `undefined` are readable. The
  host-supplied context is checked before a program can reach it, and a
  non-string `actor` is refused. Exported as `BXL_REQUEST_CONTEXT_CALLS`
  along with the `BxlMutationContext` types.

- **`@cardstack/bxl/transform` sub-entry and the `transform` profile.**
  `runBxlTransform` runs one BXL expression over one value: a card
  operation's `input` stage, which shapes the payload, and its `output`
  stage, which projects the result. The profile refuses assignment, helpers,
  loops, recursive descent, `try`, `label`/`break`, format filters and every
  side-effecting call (`BXL_TRANSFORM_DENIED_CALLS`).
  `prepareBxlTransform(source, options)` parses and checks a program once
  and returns a `run(input, context)` to call many times; `runBxlTransform`
  is now a prepare followed by one run, so a one-shot call parses once
  instead of twice.

- **JavaScript-semantics helpers for translated computed fields.** A new
  eager `js-semantics` library, in the set cards resolve against, adds
  `js_truthy(v)`, `js_string(v)`, `js_add(a, b)` and `js_round(v)`. They
  reproduce JavaScript's `Boolean(v)`, `String(v)`, `a + b` and
  `Math.round(v)`, coercions included, so a `computeVia` body translated
  from JavaScript gives the value the JavaScript did where BXL's own rules
  differ (jq truthiness, `tostring` on arrays, `+` on a number and a string,
  Excel's half-away-from-zero `ROUND`). A `bigint` throws where JavaScript
  throws, and a `Date` converts to its epoch milliseconds for `js_round`;
  `js_string` and `js_add` refuse a `Date`, whose JavaScript string depends on
  the host time zone. They are allowed in `derive`, run on the scalar fast
  path, and take `,` or `;` between arguments. Hand-written formulas aren't
  expected to use them.

- **JavaScript arithmetic and comparisons for translated computed fields.**
  The `js-semantics` library adds `js_number(v)`, `js_neg(v)`,
  `js_sub(a, b)`, `js_mul(a, b)`, `js_div(a, b)`, `js_mod(a, b)`,
  `js_lt(a, b)` and `js_le(a, b)`, which give `Number(v)`, `-v`, `a - b`,
  `a * b`, `a / b`, `a % b`, `a < b` and `a <= b` as JavaScript does, and
  `js_floor(v)`, `js_ceil(v)`, `js_abs(v)`, `js_pow(a, b)`, `js_max(a, b)`
  and `js_min(a, b)`, which give the `Math` functions of those names and
  refuse a bigint as they do, and `js_index(v, key)`, which gives `v[key]` for
  a property of the value's own, a string's character included, where jq
  refuses to index a string or to read a key of another type. jq's operators differ there: `null * 2` and
  `null - 1` fail where JavaScript reads `null` as `0`, `"3" * 2` repeats
  the string, `%` truncates to integers, a zero divisor fails where JavaScript gives `Infinity` or `NaN`,
  and `<` orders `null` below every number. Each converts its operands as
  JavaScript does and then applies JavaScript's own operator, so bigints,
  dates and string comparison by UTF-16 code unit follow JavaScript too.

- **`js_join(v, separator)` for translated computed fields.** It gives
  `v.join(separator)` as JavaScript does: each element converts as
  `js_string` converts it and a `null` element prints as nothing. A `v` that
  isn't a list throws, as does a date inside one.

- **`js_eq(a, b)` for translated computed fields.** It gives `a === b` as
  JavaScript does, so two equal bigints are equal, which jq's `==` never finds
  them. Comparing two lists, objects or dates throws, since JavaScript compares
  those by identity.

- **`js_length` and the string methods for translated computed fields.**
  `js_length`, `js_slice`, `js_includes`, `js_trim`, `js_upper`, `js_lower`,
  `js_substring`, `js_split`, `js_starts_with`, `js_ends_with`,
  `js_pad_start` and `js_replace` give what `.length` and the JavaScript
  methods give, negative and missing arguments included. `js_slice` and
  `js_includes` work on strings and lists. Each gives `null` for `null`, as
  optional chaining does.

- **Number and date builtins for translated computed fields.** `js_trunc`,
  `js_parse_float`, `js_is_nan`, `js_is_finite`, `js_number_is_nan` and
  `js_number_is_finite` give what `Math.trunc`, `parseFloat`, the global
  `isNaN` and `isFinite`, `Number.isNaN` and `Number.isFinite` give.
  `js_to_fixed(v, digits)` is `toFixed`, and `js_to_locale_string(v)` is
  `toLocaleString('en-US')` on a number. `js_date(v)` is `new Date(v)` and
  gives a `Date`, `js_date_utc([year, month, …])` is `Date.UTC`, and
  `js_get_time`, `js_to_iso_string` and `js_get_utc_full_year`, `_month`,
  `_date`, `_day`, `_hours`, `_minutes`, `_seconds` and `_milliseconds` are the
  methods of those names on a date. None reads the host's time zone or locale:
  `js_date` throws on text that JavaScript would read in the host's zone, such
  as `2026-12-21T15:30`.

- **`js_null` for translated computed fields.** It is `null`, and tells an
  evaluation of a `translated` formula that the JavaScript wrote it, where any
  other `null` stands for `undefined`.

- **List builtins for translated computed fields.** `js_spread(v)` gives
  `[...v]`, a string's characters included, `js_flat(v, depth)` gives
  `v.flat(depth)` and `js_index_of(v, x)` gives `v.indexOf(x)` on a string or
  a list. `js_sort(v)` sorts by text as `v.sort()` does, and
  `js_sort(v; keys; order)` sorts by a list of keys for each element, in an
  order such as `"b - a || a.localeCompare(b)"`. `localeCompare` always uses
  the `en-US` collation.

- **Read-only overlays for computed and linked-card values.** The mutation
  planner's plan options take `overlays: { computeds, linked, unavailable }`,
  so a program can read computed values (from `pristine_doc`) and linked
  cards' searchable fields (from `search_doc`) through the same `.path`
  syntax as stored fields, without instantiating cards. The stored document
  wins and keeps its shape: an overlay answers only where the stored value is
  absent, `null` or an empty list, never retypes a stored scalar, and is
  never followed into a list. An `onRead` hook reports each read's tier and
  outcome (`BxlMutationReadEvent`, `BxlMutationOverlays` and related types).

- **`card(…)` markers inside a written value.** A marker now resolves at any
  depth inside the object or array a statement writes, including through
  `if` branches and `//` operands:
  `append(.comments; {body: params("body"), author: card(…)})` stores the
  value without the link and plans a separate `relate` at the Field the
  marker fills.

- **`file-def` definition kind.** `BxlBoxelSourceDefinition['type']` accepts
  `'file-def'` alongside `'card-def'` and `'field-def'`, mirroring the
  host's definition cache.

- **Runtime limit clock.** Runtime limits take
  `clock: 'wall' | 'cpu' | () => number` (`NativeRuntimeClock`), so a
  `maxMillis` budget can be measured in CPU time. The default stays `'wall'`.

### Changed

- **A date's text is JavaScript's in the `js_…` builtins.** `js_string`, `js_add`, `js_join` and the
  other `js_…` builtins that make text of a value print a `Date` as `String(date)`
  does, in the host's time zone, where they threw. `js_date` reads that text back.

- **`derive` accepts non-recursive `def` helpers.** `bxl()` / `expression()`
  and any `derive` profile check accept a helper whose body passes the
  profile's checks, including one that calls another helper. A helper that
  calls itself, directly or through other helpers, is refused with
  `derive-def-recursive`, and `bxl()` now checks the profile before it
  prepares the program, so a recursive helper is refused instead of
  overflowing the stack. Volatile calls such as `NOW()` stay refused when they
  sit inside a helper. `derive-def-banned` is no longer emitted.

- **Profile checks see computed destructuring keys.** The `f` in
  `. as {(f): $x}` is now checked like the rest of the program, so a banned
  call written there is refused in every profile, and a helper reached only
  through one counts towards recursion.

- **Preparation is linear in helper fan-out.** Preparing a program walks each
  helper's body once per calling scope instead of once per call, so a chain of
  helpers that each call the previous one twice no longer takes exponential
  time to prepare.

- **jq 1.7.1 conformance.** Lookups, `has`, `getpath`, `setpath`, `del` and
  object construction use own-property semantics: `.["toString"]` is `null`,
  `has("toString")` is false, and `setpath(["__proto__", …])` no longer
  writes to the prototype. A keyword glued to the dot reads as a field
  (`.label`); `\\(` in a string is an escaped backslash followed by `(`, not
  interpolation; `\uXXXX` (with surrogate pairs) and `\/` escapes are
  accepted; `strftime` supports the `-` no-padding flag for
  `%d %m %H %I %M %S %j` and reports a bad directive as a format error.

- **jq 1.8.2 semantics.** `if` without `else` keeps the value (`else .`)
  instead of dropping it. `|= empty` deletes the path instead of writing
  `null`. `catch` receives an `error(value)`'s value itself. `E as $x | body`
  binds all of `E` up to the nearest `,` or `|` (`1 + 2 as $x` binds 3), jq
  1.8.0's rule; a program that relied on the old rule computes a different
  value. An operator after a readable `LET` applies to the `LET`'s result:
  `LET(x, 2, x + 1) * 3` is 9, where it was 5. `last(empty)` and `nth` past
  the end yield nothing. `ltrimstr` and `rtrimstr` answer `null` for `null`
  instead of `""`. A fractional index names its integer part's element,
  programs may use CRLF line breaks, and `$__loc__` is defined.

- **A `card(…)` reference is recognised by identity, not shape.** An object
  shaped like `{"kind": "card-reference", "id": …}` no longer writes a link;
  only a `card(…)` the program wrote does. Because the marker doesn't
  survive a recursive merge, `*` refuses a `card(…)` operand.

- **The schema decides what a relationship is inside a written value.** Data
  written at a `linksTo` / `linksToMany` Field (for example the `{"id": …}`
  shape the snapshot projection shows for a link) is refused instead of
  landing in attributes as a frozen copy. A partial update such as
  `.examples[0] |= {key: .key, parts: .parts}` keeps the edges under the
  value it rewrites instead of dropping them. A `null` at a link collection
  reads as no links.

### Fixed

- `analyzeBxlFormula` follows `js_index` to the element it picks, so
  `js_index(.items; 0).price` reads `items.price`. It gave only `items`.

- `js_spread`, `js_sort` and the other list builtins keep a query-backed
  list's cards readable. Such a field returns a tracked array, whose iterator
  handed the builtins raw cards, so every field a formula then read from one
  was `null`: sorting a query's cards by date left them in the query's order.

- A mutation program runs on a card whose source holds `null` for an item of
  a list of compound values. The item reads as an object with no values, as a
  `null` compound field does, and stays `null` in the source unless the program
  writes to it or replaces the list. Planning used to fail with
  `card-source-contained-item-shape`. Writing a member of a compound field or
  list item stored as `null` makes it an object, as it does for an absent
  field, where it used to fail with `card-source-path-missing`.

- `append`, `prepend` and `insert_at` create a list the card's source holds
  no value or `null` for, along with any compound field around it that isn't
  stored either. They used to fail with `card-source-collection-shape`,
  though the program reads such a list as empty and `+=` could already write
  to it. `reorder_by` with an empty order leaves such a list as it is, where
  it used to fail the same way.

- A `def`'s filter parameter shadows a builtin of the same name in its body,
  as in jq: `def clampMin(val; floor): …` reads the argument `floor`, where
  it used to call the builtin `floor/0` on the helper's input.

- `until`, `while`, `repeat`, `recurse/1`, `recurse/2` and everything built
  on them (`range/3`, `paths`, `bsearch`), plus `splits` and `split/2`, run
  any number of iterations up to the runtime limits. They used to recurse
  once per iteration and overflow the JavaScript stack after a few hundred,
  so `0 | until(. >= 200; . + 1)` failed with "Maximum call stack size
  exceeded" and a loop that never ends did the same instead of stopping at
  the step limit. Each now stops with the usual step-limit error, and keeps
  jq's output order and laziness when its condition or update emits several
  values.

- A recursive `def` stops at a new `maxDepth` runtime limit, 50 nested calls
  of the program's own `def`s by default (builtins such as `walk` don't
  count), instead of overflowing the JavaScript stack at a depth that
  depended on the engine and how warm it was. `IF` and `IFS` are native, so a
  readable `DEF` that recurses through them uses about as much stack per
  call as a plain jq `def`, and reaches the limit before the stack too. Recursion the limit
  doesn't count, such as `..` over deeply nested data, still overflows the
  stack, and now surfaces as a runtime-limit error too. `try` and `?` no
  longer catch a runtime-limit error or a stack overflow, so a program can't
  swallow the limit meant to stop it. A host that needs deeper recursion
  raises `maxDepth` through `runtimeLimits`.

- `if` is lazy, as in jq: each output of the condition picks its branch
  before the condition produces the next, and a branch yields each value as
  it comes. `if . > 2 then ., break $out else . end` used to drop the `.`
  before the break, and a condition that errored on a later output failed
  the whole `if` even when a consumer such as `limit` had already stopped.

- Inside a `def`, a parameter takes precedence over a field label of the
  same name. The readable compiler used to compile such a parameter as the
  field's path, in the parameter list and in the body, so
  `def netOf(subtotal; discount): …` failed to parse with "Expecting
  argument name" on any card with a Subtotal field, and a PascalCase
  parameter such as `Severity` did the same without a schema. A label that
  isn't a parameter, including a multi-word label that starts with one
  (`Discount Percent` beside `discount`), still reads the field. One program
  that compiled before changes value: a parameter named like a field of a
  nested item (`def f(price): [Items[] | price]` with an Items field that has
  a Price) used to read that item field and now reads the argument. A
  zero-arity helper's name takes precedence the same way, from its own body
  to the end of the enclosing expression, so `def qty: 5; qty + 1` calls the
  helper on a card with a Qty field instead of failing to compile. A helper
  with several parameters named like a variadic builtin (`def sum(a; b)`) is
  refused with an error naming the builtin, since its calls pack their
  arguments into one array and would run the builtin.
- A slice keeps the type of what it slices, as in jq. The readable compiler
  used to iterate every slice as an array, so `.s[0:3]`, `.s | .[:3]` and
  `Name[#1..#4]` failed on text with "string … is not iterable". A
  positional selector or `[* …]` filter after a slice
  (`"Line Item"[0:3][#first]`) works too. Two results change to match jq:
  a slice of a missing collection is `null` rather than `[]`, and a slice
  after `[]` slices each item on its own (`.items[].tags[0:1]` yields one
  slice per item) rather than collecting every item's slice into one array.
- `sub` and `gsub` follow jq 1.8.1 and build their result in one pass over
  the matches. They no longer exhaust the stack after a few hundred
  characters of prose; the runtime step limit now bounds them instead, at
  roughly 2,000 to 4,000 matches under the default budget. A `^` anchor
  matches only at the start (`"aaa" | gsub("^a"; "")` is `"aa"`), a
  replacement that emits several values yields one result per value, and a
  replacement that emits nothing leaves the input unchanged
  (`"abab" | gsub("b"; empty)` is `"abab"`). `match` accepts a repeated
  flag, as jq does.
- An overlay marked unavailable under a path no longer refuses a read the
  stored document can answer itself, such as a link edge under a linked
  card's unavailable fields; an `assert` over one stays a hard check.
- A card with no resolvable field map reads its own members by path, and
  class methods stay out of that fallback (`.serialize` reads as `null`).

## [0.6.0] — 2026-08-18

### Added

- **Cycle-guarded lazy card materialization in `expression()`.** The
  computeVia factory hands the program a lazy view of the card graph:
  path access materializes only the fields it names, structural
  operations (`unique`, `==`, `tojson`, `keys`, …) enumerate a card's
  real field map on demand, and re-entering a value already on the
  traversal path — card graphs are legitimately cyclic, jq's data model
  is not — reads as a bounded `{ id }` reference instead of recursing.
  Cards clip by object identity and by id (mirroring the platform's
  `queryableValue` clip); ordinary JSON clips by identity alone. A
  256-hop depth cap fails fast on pathological graphs, and
  materialization hops count toward the runtime step/time budget.
  Program outputs are unwrapped back to raw values, so nothing
  downstream ever holds the lazy view. See the README's "Linked cards,
  cycles, and bounded references."

- **`loadAllFormulaExtensions()`.** Loads every lazy formula chunk
  (statistical, Bessel, engineering/financial, validation) and folds it into
  `DEFAULT_BUILTIN_LIBRARIES`, so hosts can serve the module to authors whose
  synchronous `expression()` computeVia expressions may name any function.
  A failed chunk load no longer sticks: the memo clears on rejection so the
  next call retries.

### Changed

- **`sort` no longer mutates its input.** The builtin sorts a copy;
  sorting in place mutated the caller's array — on a live card array,
  its change subscribers fired as a side effect of evaluating an
  expression. Non-array inputs are rejected with a clear error instead
  of failing on a missing `sort` method.

- **`{ as: FieldDef }` field-metadata resolution is instance-carried
  first.** Materialization reads the value's own bridge — card-api stamps
  its `getFields` onto `BaseDef.prototype` under
  `Symbol.for('cardstack.getFields')` — and only then falls back to the
  ambient `globalThis.__cardstackGetFields`, which logs a one-time warning
  when consulted for a card-api-marked value. This keeps materialization
  correct when several card-api copies are loaded at once.

- **The package ships raw erasable TypeScript from `src/`.** The `exports`
  map points at `.ts` sources; there is no build step and no `dist/`.
  Consumers are Node ≥24 (native type stripping) and bundlers that compile
  TypeScript — `engines.node` is now `>=24`.
- Relative import specifiers use `.ts` extensions throughout.

### Fixed

- **Twenty functions that answered something other than their specification.**
  On the jq side: named captures now travel on a match, so `capture`, `sub` and
  `gsub` can read them, and a group that did not participate reports an absent
  capture rather than crashing; `round` ties away from zero; `isinfinite`
  excludes NaN, and `isfinite` with it; `lgamma_r` returns a magnitude and sign
  pair; `scalars_or_empty` keeps empty collections; `max_by` breaks ties
  on the last maximum, as jq does; `inputs` yields an empty stream. On the Excel
  side: `PROPER`, `TRIM`, `SEARCH` (wildcards), `SUBSTITUTE` (an occurrence at
  position 0), `TEXT` (date format codes), `NUMBERVALUE` (percent signs and
  spaces), `CHAR` (bounded to 1–255), `ISEVEN`/`ISODD` (truncation),
  `WEEKDAY`/`WEEKNUM` (every return type), `ISOWEEKNUM`, `TIMEVALUE` (AM/PM),
  `BASE`/`BIN2HEX`/`DEC2HEX`/`OCT2HEX` (upper-case digits), `COMPLEX` (`-i`),
  `ERF`/`ERFC` (full double precision), `WEIBULL_DIST` (shape and scale),
  `T_TEST` (Welch degrees of freedom), `IRR`/`IRR_BY`/`XIRR` (`#NUM!` for a
  series with no root), the `TBILL` family (maturity within a year) and
  `COUPDAYS` (a real coupon period under actual/actual). Each is pinned by a
  case in the function-coverage suite; see `src/*/UPSTREAM-DIFFS.md`.

- **Excel wildcards are matched in linear time.** `SEARCH` and the `COUNTIF`
  family of criteria share one matcher that walks the text once. Compiling `*`
  to a regex's `.*` made a pattern carrying several stars exponential — a stray
  run of asterisks over an ordinary text field took tens of seconds, blocking an
  indexing worker or the browser's main thread.

- **`max_by`/`min_by` on an empty array yield `null`**, as `max`/`min` already
  did, rather than an empty stream.

- **Numeric literals accept an exponent.** `1e3`, `1E-3` and `5e-324` are
  single numbers in both readable and canonical-jq syntax, where the tokenizer
  previously ended the literal at the first digit and read the rest as a name.

- **`ACCRINT` counts quasi-coupon periods on every basis.** Interest accrues per
  period on the schedule `first_interest` anchors: periods a holding covers whole
  each earn one coupon, the period it opens in earns the share of its own length
  it covers, and settlement's distance from a reference coupon date is a signed
  share of a single period. Measuring the holding as a whole instead, as
  `par * rate * YEARFRAC(issue, settlement)`, is what an implementation that
  never reads the schedule answers. The two coincide wherever every period the
  holding touches measures its nominal `year / frequency`, and part where a
  period's own day count differs — which is every actual/360 and actual/365
  period, and a 30/360 one whose boundaries carry different day numbers. An
  actual/360 semiannual period runs 181 to 184 days against a nominal 180; a US
  30/360 semiannual period between two month ends counts 178, 179, 182 or 183.
  The gap is usually a fraction of a coupon and grows with the holding, reaching
  a coupon or more only over decades. The bases also disagree with each other, so
  a basis argument now moves the answer where it used to be inert.

- **`ACCRINT`'s 30/360 reads a February month end as the 30th.** The US 30/360 a
  bond schedule is measured with carries the last-day-of-February rules on top of
  the day-31 rules: February's month end counts as the 30th when it opens a span,
  and when it closes one whose start is a February month end too or whose own
  length is being measured. So a holding from one February month end to the next
  is a whole year and earns exactly one coupon. `DAYS360` keeps the day-31 rules
  alone, since Excel's shipped `DAYS360` parts from the February rules its own
  documentation gives while Excel's bond functions apply them.

- **`YEARFRAC` reads a span the way Excel does, on all five bases.** Basis 4 is
  now the European 30/360 it names: a day-31 endpoint moves onto the 30th at both
  ends before differencing, where leaving both where they stand is a raw 30/360
  that lands a day out in whichever direction the 31 sits — a day short when the
  span opens on the 31st, a day long when it closes on one. Basis 0's US 30/360
  counts a February that a span opens on as a whole 30-day month, and closes the
  same way when the span also ends on the last day of a February. The earlier of
  the two dates opens the span however the arguments arrived, so a reversed pair
  measures a length rather than a negative — and on basis 1 a reversed pair
  produced `NaN`, since the multi-year branch averaged over a year count of zero.
  A time of day is no part of a day count, so a serial carrying one names the
  same day as a serial without one, which is how `NOW()` reaches these functions.
  `DISC` and `PRICEDISC` divide by this fraction and inherit all four; `ACCRINT`
  counts its own schedule and is reached by none of them.

- **`DISC` and `PRICEDISC` raise `#NUM!` unless settlement precedes maturity**,
  as the `TBILL` family already did. A transposed pair used to answer a negative
  discount or a price above redemption, and settling on the maturity date divided
  by a term of zero. Both also parse their basis rather than coercing it, so a
  basis that is not a number is an error instead of a silent US 30/360, and
  `ACCRINT` truncates its frequency and basis as every other function taking
  them does.

### Removed

- **`BXL_BUILD_INFO.buildTime`.** Only a bundling step ever set it; the const
  now carries `version` and the `features` detection list.
- **The `bxl` and `bxl-sync` bins.** The CLI and the per-realm bundle-sync
  flow are not part of this package.

### Infrastructure

- **Published to npm from the monorepo.** Merging a change to anything the
  tarball ships publishes a `-unstable.<n>` prerelease whose version comes from
  the merged pull request's conventional-commit prefix; a stable version under
  `latest` is cut deliberately from one of those prereleases. See the README's
  "Releasing."

- **The published package carries JavaScript.** `pnpm build` emits the sources
  to `dist/` with declarations and source maps, and `publishConfig.exports`
  points the published package there — an installed package lives inside
  `node_modules`, where Node will not strip types, so raw TypeScript could not
  load. In-repo consumers still resolve `src/` directly, unchanged. The npm
  artifact is packed, installed outside the monorepo, and checked — under plain
  Node and under a consumer's type-check — before merge and again after
  publish.

## [0.5.1] — 2026-08-02

### Fixed

- **Computed mutation targets are tolerant no-ops.** Derived Fields—including
  nested Card Info Fields—remain schema-addressable, but attempts to assign,
  replace, delete, or structurally edit them skip without evaluating the value,
  emit no intent, and report zero affected records. Query-backed and other
  read-only Fields continue to reject writes.
- **Relationship serialization cross-product coverage.** Source conformance now
  covers root, Card Info, and nested contained relationships across `linksTo`
  and `linksToMany`, recursive per-value metadata, relationship extensions,
  collection index shifts, and mixed RRI, relative, and absolute references.
  Reference resolution/formatting remains an explicit host boundary.

## [0.4.2] — 2026-08-02

- Superseded immediately by `0.5.1`; the source tag used the wrong release
  number. No npm package was published under `0.4.2`.

## [0.4.1] — 2026-08-02

### Fixed

- **Complete Boxel source serialization lowering.** Card-source mutations now
  coordinate attributes with Boxel's recursive `meta.fields` shapes and
  flattened relationship indexes for contained and relationship collection
  insert/delete/move/reorder operations, whole-value replacement, and copy.
  Composite `containsMany` metadata arrays, primitive `field.N` overrides,
  nested field metadata, compact JSON:API relationship data, empty to-many
  markers, and relationship extensions are preserved or reindexed exactly.
- **Fail-closed polymorphic inserts.** New Spec-like contained values can supply
  source-relative `adoptsFrom` and nested relationship sidecars through
  `serializeContainedValue`; mutations reject an untyped insertion into an
  already-polymorphic collection instead of silently producing invalid source.

## [0.4.0] — 2026-08-02

### Added

- **Immutable Boxel card-source mutation adapter.** Server-side clone/create
  tools can derive mutation schema from loaderless Boxel `Definition` graphs,
  project canonical `.json` source into the loaded-shaped planner model, and
  lower validated scalar and singular-relationship intents back into a cloned
  source document. Logical `cardInfo.theme` writes become dotted Boxel
  relationship records without exposing JSON:API storage paths to authors.
- **Source-preserving commit safety.** Card-source commits retain unknown
  authored data, document extensions, `meta.fields`, relationship metadata,
  and untouched relationships; remove stale relationship `data`; reject stale
  plans; and (as of 0.4.0) fail closed on collection-structural operations that
  require coordinated Boxel metadata or indexed-key rewrites.

## [0.3.1] — 2026-08-02

### Fixed

- **Readable selectors over primitive Card fields.** Primitive array items now
  retain an explicit empty item scope, so natural selectors such as
  `del(Tag[. = "obsolete"])` and their explicit bulk form
  `del(Tag[* . = "obsolete"])` lower to jq predicates on `.` for full Card
  schemas as well as field-root schemas.

## [0.3.0] — 2026-08-02

### Added

- **Mutation execution profile and Card-native DML.** Readable mutation
  statements and structured operations now lower to one typed, pure plan with
  exact-one selectors, explicit bulk intent, atomic sequential evaluation,
  scalar updates, assertions, copy/delete, contained collection operations,
  and loaded Card relationship intents.
- **Boxel `updateViaBxl` adapter.** Realm Cards derive mutation schema through
  `getFields(this)`, resolve relationship values through `getStore(this)`, and
  apply granular intents to their live Card Store-backed model. Contained
  inserts materialize their Field class, structural edits preserve identity,
  detached plans reject stale snapshots, and synchronous setter failures roll
  back earlier writes.
- **Streaming and AI tool-call surfaces.** Semicolon framing accepts arbitrary
  token chunks without releasing partial statements; `bxl-mutation-ops/1`
  offers the equivalent JSON operation encoding. The guide and Boxel handoff
  document model-written tool calls, structural statement shapes, root
  assertions, and source-first value copy.
- **Authorization execution profile.** Relationship rewrites now use an
  explicit `authorization` profile: a strict superset of `policy` that adds
  only the compiler-lowered OpenFGA graph forms (`direct`, `userset`,
  `userset_from`, and `except`) and BXL Authorization's authoring-time `via`
  form. Plain
  policy expressions and tuple conditions reject graph traversal, while
  authorization rewrites reject recursive authorization-kernel calls.

### Fixed

- **`reorder_by` keys use collection-item scope.** Programs such as
  `reorder_by(Bookings, Booking ID, order)` now compile the key to item-relative
  `.bookingId` instead of a root collection projection, so valid exact
  permutations no longer fail.
- **Inherited Card Info relationships are root-readable.** Natural statements
  such as `Theme = card(id)` now compile to the concrete `cardInfo.theme`
  relationship path without adding synthetic properties to snapshots or
  plans. Conflicting real root labels still take precedence.

## [0.2.0] — 2026-07-27

### Added

- **Realm-collaboration regression corpus.** Eighteen runnable examples cover
  the six gateway evaluation stages observed across 88 static declarations:
  admission, rejection diagnostics, state transitions, event projections,
  clock transitions, and decision tests. A source audit command validates a
  live realm checkout and reports raw-jq root-scope hazards.
- **Real-world gateway guide.** Documents the envelope contract, host/runtime
  responsibility boundary, recurring policy patterns, matrix-bot metadata,
  and five unsafe `inside(.config...)` pipelines found in the ledger-lab
  snapshot.
- **Browser corpus runner.** `pnpm demo:realm-collaboration` opens an
  interactive 18-case results page with stage/status filters and expandable
  source, input, expected/actual output, and compiled jq.

## [0.1.0] — 2026-07-27

### Fixed

- **Readable predicates and nested transforms capture the root record.**
  Item fields resolve first inside predicates, `map`, `select`, and object
  construction, with unresolved readable labels falling back to `$root`.
  Expressions such as `Book[Bidder = Intent.Bidder]` no longer fail with an
  undefined `Intent/0` call.
- **Schema-known invalid members no longer fail silently.** Accessing an
  unknown field on a schema-known object or array item raises a readable
  compiler diagnostic. Input keys that differ from schema keys only by casing
  produce a structured `input-key-casing-mismatch` evaluation warning.
- **`present(no-match)` is Boolean.** `present(...)` now materializes an empty
  argument stream as `null`, returning `false` instead of allowing the whole
  expression to disappear and normalize to `null`.
- **Runtime profile failures explain their capability boundary.** The
  jq-core-only `runtime-bare` entry now points spreadsheet-formula callers to
  the full runtime; `computeVia` continues to report derive-profile codes such
  as `derive-def-banned` for unsupported user helpers.

- **Parser: `A - (B + C)` no longer reassociates to `(A - B) + C`.**
  Long-standing bug in `Parser.normalizeBinaryAst` — equal-precedence
  chains were left-associated regardless of whether the right-hand
  side came from a parenthesized expression. Anything shaped like
  `Revenue - (Cost1 + Cost2 + …)` silently flipped the signs of
  every cost past the first. Fix: `BinaryAst` gains a `parenthesized`
  flag that the normalizer treats as a hard grouping boundary.
- **`IFS` helper supports up to 8 condition/value pairs** (16 args).
  Previously capped at 4 pairs, raising `'IFS/10' is not defined`
  for any spreadsheet that hit a 5+ branch classification. The
  jq-side `def IFS` now covers /4, /6, /8, /10, /12, /14, /16.

### Added

- **Boxel realm authoring surface.** New public exports `bxl`,
  `expression`, `expr`, `jq`, and `fx` (the last two as tagged
  templates). `expression('…')` returns a function bound to `this`
  for use inside `@field` `computeVia`. The `as: SomeFieldDef`
  option mirrors jqxl's `{ as: ... }` and uses Boxel's `getFields`
  when reachable, falling back to `Object.assign`.
- **Excel-error tolerance at the boundary.** `bxl()` catches Excel
  sentinels (`#N/A`, `#DIV/0!`, `#VALUE!`, `#NUM!`, `#REF!`,
  `#NAME?`, `#NULL!`, `#ERROR!`, `#GETTING_DATA`) raised inside
  evaluation and surfaces them as `null` instead of crashing the
  indexer.
- **`fx`/`jq` tagged templates.** `` jq`…` `` skips readable-syntax
  compilation and preserves `\(...)` interpolation through JS's
  silent-escape gotcha. `` fx`…` `` is explicit-Excel sugar over a
  plain string (same compilation today).
- **PascalCase → camelCase fallback** in the readable-syntax
  compiler when no schema is in scope. Resolves bare `Severity` to
  `.severity`; skips all-uppercase initialisms, jq keywords, BXL
  literals, and quoted string literals.
- **JQ control-keyword guard** in the function-call dispatch:
  lowercase `if (.x // 0) == 0 then …` no longer collides with the
  Excel `IF()` formula.
- **Realm-bundle entry shim.** `src/realm-bundle-entry.ts` performs
  the `https://cardstack.com/base/card-api` import as the bundle's
  esbuild entry, registering `getFields` on a `globalThis` hook.
  `src/index.ts` looks up the hook lazily, so non-realm consumers
  (Node tests, CLI tooling) load the public API without tripping on
  the `https:` ESM scheme.
- **`tests/boxel/` test suite.** Covers the runtime null-tolerance and
  expression-factory behavior the realm depends on.
  Includes plain-data fixtures mirroring the hospital fixture.
- **Documentation reshuffle.** Migration guide at
  `docs/migration-from-jqxl.md`; full port log moved to
  `docs/internals/port-from-jqxl.md`.
  TypeDoc setup (`typedoc.json`, `pnpm docs:api`) generates an
  API reference from the JSDoc that now annotates every public
  symbol in `src/index.ts`.

### Changed

- **jq runtime tolerates null operands.** Arithmetic operators `-`,
  `*`, `/`, `%` propagate `null` instead of throwing when either
  operand is `null` / `undefined`. Division/modulo by zero returns
  `null`. `+` keeps jq's identity-on-null semantics.
- **Iterating null is empty.** `null | .[]` (or `[null[]]`) yields
  an empty stream instead of `null is not iterable`.
- **`assertString` / `assertNumber` coerce nullish values.** `null`
  and `undefined` become `''` and `0` respectively; filters like
  `ascii_upcase`, `startswith/1`, `endswith/1` no longer surface
  "Got null, string expected".
- **Three-origin `src/` layout** (carried from the original port):
  `jqtools/` (derived from alexxander/jq-tools), `formulajs/`
  (derived from formulajs/formulajs), and `bxl/` (our own
  readable-syntax compiler, linter, formatter, bridge, registry,
  and TextMate grammar). Sub-entry source files
  (`src/compiler.ts`, `src/linter.ts`, `src/runtime.ts`,
  `src/runtime-bare.ts`) wired via `package.json` `exports`.

### Infrastructure

- The computed-field benchmark now registers the same eager extension
  libraries as the Boxel realm bundle. This prevents calibration from silently
  excluding engineering, financial, statistical, Bessel, and validation
  formulas and reports performance over the representative workload.

- `tsconfig.json` relaxed to match ported code realities
  (`noImplicitAny: false`, `noUncheckedIndexedAccess: false`,
  `exactOptionalPropertyTypes: false`). Re-tightening is a follow-up task.
