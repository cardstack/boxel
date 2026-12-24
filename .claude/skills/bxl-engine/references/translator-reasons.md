# computeVia translator: reason codes

The translator (`packages/runtime-common/translator/`) turns a JavaScript
`computeVia` body into a BXL formula, or rejects it with every reason it
finds. Each reason is a stable code from `reasons.ts`; the shadow's backlog
groups definitions by it, and the codemod writes it into the comment it leaves
on a body it couldn't convert. A code is never renamed or reused. A new one is
added to `reasons.ts`, given a fixture in
`runtime-common/tests/computed-translator-test.ts` (a test fails when a code
has none), given a message in `runtime-common/codemod/reason-messages.ts`, and
listed here.

```ts
import { translateComputeVia } from '@cardstack/runtime-common/translator/translate';

translateComputeVia(source);
// { status: 'translated', formula: { mode: 'jq', source: '…' }, helpers: {} }
// { status: 'rejected', reasons: [{ code: 'helper-call', span: { start, end } }, …] }
```

`source` is the text of the `computeVia` value, a function expression, an
arrow function or a method, TypeScript included. Spans are UTF-16 offsets into
that text, so a caller holding the module IR's span adds its `start`.

`translateComputeVia` reads the body alone, so any call to a function the
author wrote is a `helper-call`. `HelperTranslator` (`helpers.ts`) also reads
the module around the body and the modules it imports; see
[Shared helpers](#shared-helpers).

The reasons come in source order, and a rejected node's children are still
checked, so `formatTitle(this.price.toPrecision(2))` reports `helper-call` and
then `method-call`: the backlog sees everything a body needs, not only its
outermost construct. A loop's own variable and `break` add no reason, and
neither does the body of a function that is already a `callback`. The body of
an inline `map`, `filter` or `reduce` callback is translated, so its reasons
are reported.

## What translates

Field reads through `this`, optional chaining and literal indexes; local
`const`s, `let`s that are never reassigned, and `var`s declared at the top
of the function; object destructuring of `this` or a value; `??`, `&&`,
`||`, `!` and ternaries; `if` chains, including branches that fall through
to the statements after them; `switch`, with cases held to the same rule as
`===`; `try` with a `catch` that returns a value (see
[below](#try-and-catch)); `+ - * / %` and unary `-`; `< > <= >=`; `===` and
`!==` against a literal, or between two values that are always primitives;
`== null` and `!= null`; `Number()`, `String()`, `Boolean()`, and
`Math.round`, `floor`, `ceil`, `trunc`, `abs`, `pow`, `max` and `min`;
`parseFloat`, `isNaN`, `isFinite`, `Number.isNaN` and `Number.isFinite`;
`toFixed`, and `toLocaleString('en-US')`, on a number; `new Date(value)`,
`Date.UTC(…)`, `getTime`, `toISOString` and the `getUTC…` methods; template
literals; array literals without a spread or a hole; and `map`, `filter`,
`reduce` and `join` on a list, where the callback is written inline, is a
helper, or is `Boolean`, `Number`, `String` or `parseFloat`. `.length`
translates, and so do `slice` and `includes`, on a string or a list, and
`trim`, `toUpperCase`, `toLowerCase`, `substring`, `split`, `startsWith`,
`endsWith`, `padStart` and `replace` on a string, with text and never a
regular expression to look for. A callback may take the index and the list,
destructure its parameters as a constant does, and have a block body;
`reduce` needs an initial value. `console` calls and TypeScript type
declarations are dropped.

The output is plain jq, so a field name never resolves against a label, and
JavaScript's coercions come from the js-semantics builtins: `js_truthy` for
every condition, `js_add`, `js_sub`, `js_mul`, `js_div`, `js_mod` and `js_neg`
for arithmetic, `js_lt` and `js_le` for comparisons, `js_eq` for `===` without
a literal, `js_number` and `js_string` for `Number()` and `String()`, and
`js_round`, `js_floor`, `js_ceil`, `js_trunc`, `js_abs`, `js_pow`, `js_max`
and `js_min` for `Math`. `Math.max` and `Math.min` with more than two
arguments reduce pairwise. A numeric index reads through `js_index`, since jq
refuses to index a string where JavaScript gives a character, so
`this.firstName?.[0]` gives an initial.

`.length` becomes `js_length` and each string method the builtin named for it:
`js_trim`, `js_upper`, `js_lower`, `js_slice`, `js_substring`, `js_split`,
`js_includes`, `js_starts_with`, `js_ends_with`, `js_pad_start` and
`js_replace`. Each gives `null` for `null`, so a chain with `?.` needs no test:
`this.owner?.name.trim().length` is `js_length(js_trim(.owner.name))`. An
argument the JavaScript leaves out, or passes as `undefined` to a parameter
with a default, is left out.

`parseFloat`, `isNaN` and `isFinite` become `js_parse_float`, `js_is_nan` and
`js_is_finite`, and `Number.isNaN` and `Number.isFinite`, which don't convert
what they are given, `js_number_is_nan` and `js_number_is_finite`. `toFixed` is
`js_to_fixed`, and `toLocaleString('en-US')` is `js_to_locale_string`.
`new Date(value)` is `js_date`, which gives a date, `Date.UTC(y, m, d)` is
`js_date_utc([y, m, d])`, and a date's methods are `js_get_time`,
`js_to_iso_string` and the `js_get_utc_…` builtins. So
`new Date(this.dueDate).getTime()` is `js_get_time(js_date(.dueDate))`. Dates
compare with `<` and `>` as their times. Nothing here depends on where the
formula runs: a method that reads the host's time zone or locale is
`reads-zone-or-locale`.

A template literal becomes a jq string with a `\(js_string(…))` for each
value, and `join` becomes `js_join`. A callback's parameters become jq
variables, so `.` stays the card inside `map` and `filter`:

| JavaScript                                        | BXL                                                                                       |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `(this.a ?? []).map((x) => x.n * this.k)`         | `[(if .a == null then [] else .a end)[] as $x \| js_mul($x.n; .k)]`                       |
| `[this.a, this.b].filter(Boolean)`                | `[[.a, .b][] as $item \| if js_truthy($item) then $item else empty end]`                  |
| `(this.a ?? []).reduce((sum, x) => sum + x.n, 0)` | `reduce (if .a == null then [] else .a end)[] as $x (0; . as $sum \| js_add($sum; $x.n))` |

In a `reduce` body jq's `.` is the accumulator, so a body that reads the
card's fields reads them through `$card`, bound before the `reduce`. A list
that may be `null` gives `null` for the whole chain, as `?.` does.

### `===` between two values

JavaScript compares two objects by identity, which a BXL value doesn't have,
so `===` without a literal translates only when neither side can be an object.
That is so for arithmetic, a comparison, `!`, string building, `Number()`,
`String()`, `Boolean()`, `Math`, `join`, a callback's index, the number tests
and formats, every date method, and every string method but `slice` and
`split`, which may give a list, and for a constant,
ternary, `??`, `&&` or `||` of nothing else. A field read can be an object, so
`this.a === this.b` and `this.a + 1 === this.b` are
`equality-without-literal`. So can a `.length`, when the value is an object
with a field of that name. A date is an object too: `getTime()` gives a number
to compare. `PRIMITIVE_BUILTINS` in `translate.ts` lists the
builtins that always give a primitive; add a new one there only if it can
never give a list or an object.

### `try` and `catch`

A `try` is dropped and its block translated, when its `catch` does nothing but
return a value (logging is dropped, as everywhere) and it has no `finally`.
What the `catch` returned is lost, so the block has to be one of these:

- **It can't throw.** Every read of a value that may be `null` uses `?.` or
  follows a `??`, it calls no helper, and it does nothing that throws for a
  bigint, an invalid date or a number of digits (see below). The `catch` never runs, so it may return anything and
  the translation is exact.
- **It can throw, and gives `null` where it does.** `.a.b.c` is `null` in BXL
  where `this.a.b.c` throws, so the field is `null` in place of the fallback.
  Row parity allows that as `fallback-null` for a fallback that is text, so
  the `catch` must return text or `null`.

Anything else is `try-catch`. BXL reads a property of `null` as `null` and
goes on, so dropping the `try` from `try { return 'Hi ' + this.a.b; } catch {
return ''; }` would give "Hi null", which is neither JavaScript's value nor
`null`. So the read that throws has to be what the function returns: the value
itself, a property of it, a list or string method on it, or the operand or
branch that decides the result. A `try` in a callback or a helper has to be
the first kind, because its result goes on to something else.

| JavaScript                                                       | BXL                                     |
| ---------------------------------------------------------------- | --------------------------------------- |
| `try { return this.a?.b ?? []; } catch { return []; }`           | `if .a.b == null then [] else .a.b end` |
| `try { return this.a.b; } catch { return 'None'; }`              | `.a.b`, `null` where `a` is empty       |
| `try { return this.a.b; } catch { return 0; }`                   | `try-catch`                             |
| `try { return this.a.b ?? 'None'; } catch { return 'Unknown'; }` | `try-catch`                             |

Any field may hold a bigint, and JavaScript throws for one in `- * / %`, in a
`+` with no text beside it, in every `Math` function, in `isNaN`, `isFinite`,
`new Date` and `Date.UTC`, and in a string method's position, limit or length,
such as `slice(this.n)`. The BXL builtins throw
there too, but only where the formula evaluates them, and a dropped statement,
logged argument or extra argument never is: `try { Math.round(this.n); return
'ok'; } catch { return 'bad'; }` would give "ok" for a bigint. So a `try`
around any of these is `try-catch`. Joining text, comparing, unary `-` and
`Number()` take a bigint, so they don't count.

`toISOString` throws for an invalid date, and `toFixed` for a number of digits
outside 0 to 100, so a `try` around `toISOString`, or around `toFixed` with
digits that aren't a literal in that range, is `try-catch` too.

A new mapping must call `throwsOnNull` if it throws on `null`, and
`throwsOnBigInt` if it throws on a bigint, and a method that throws for another
reason says so in its `throws` in `VALUE_METHODS`, or a `try` around it is dropped as
if it couldn't throw.

## Shared helpers

A helper is a function at the top level of a module, exported or not: a
function declaration, or a binding never assigned again that holds an arrow
function or a function expression. `HelperTranslator` finds the helpers a body
calls, following named, default and namespace imports and re-exports, and
translates each one in the module that declares it.

```ts
let translator = new HelperTranslator(lookupModule);
await translator.translateComputeVia(source, { ir, source: moduleSource });
```

| JavaScript                                                             | BXL                                                                                                          |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `export const netOf = (amount, pct) => amount - (amount * pct) / 100;` | ``export const netOf = jq`def netOf($amount; $pct): js_sub($amount; js_div(js_mul($amount; $pct); 100));` `` |
| `return netOf(this.subtotal, 15);`                                     | ``bxl.with({ netOf })(jq`netOf(.subtotal; 15)`)``                                                            |

- **`helpers` holds every helper the formula reaches,** through other helpers
  too, because `bxl.with` puts nothing else in scope. `defined` is the module
  and the name, and `function` is the JavaScript binding it translates. A
  helper called only where JavaScript ignores the result, such as in an extra
  argument or a logging call, isn't in it, but still has to translate.
- **The `def` name, the export name and the `with` key are one name:** the
  function's own, whatever name the caller imports it by. It is `helper_` and
  the function's name when `bxl.with` refuses that name (a jq keyword such as
  `label`, a name `derive` bans such as `now`, or one such as `round` that a
  readable formula turns into Excel's), when it is a builtin a translation
  calls, or when the module exports something else as it. So is a function the
  module doesn't export when the module has an `export *`, since exporting it
  could hide a name the `export *` brings in.
- **An `export *` that may hold the name ends the search.** The last one that
  holds a name wins, as in the realm's loader, so one that can't be read, such
  as a package's, makes the call a `helper-call` rather than falling back to an
  earlier module's function.
- **A module's own `Math`, `Number` or `NaN` hides JavaScript's.** Using one is
  a `helper-call`, `callback-reference` or `free-variable`, unless it is a
  helper.
- **A helper can stay in the card's own module.** The `def` has to be exported
  and declared above the card: the JavaScript function may be below it, but a
  `const` there isn't initialized when the card's class runs, so the parser
  rejects it as `with-not-literal` (ADR 066 §1.8).
- **Parameters are `$` parameters,** which hold a value, so an argument is
  evaluated once, as in JavaScript. A helper can't read the card: a card field
  reaches it only as an argument.
- **A literal default is written at the call that leaves the argument out.**
  An argument given for such a parameter must be one that can't be `null`.
- **A helper that can't be expressed rejects every body that reaches it,**
  with the helper's own reasons. Each has an `at` naming the module and
  function it sits in, and its span is an offset into that module's source. A
  helper reached twice reports its reasons once.

## Reason codes

What the codemod tells a card's author about each code is in
`TRANSLATOR_MESSAGES` in `runtime-common/codemod/reason-messages.ts`: what the
code does now and what to write instead. A new code needs a message there, and
type checking and `realm-server/tests/comment-module-test.ts` fail without one.
A message is for someone who doesn't know the translator, and has to stay true
as the translator learns more forms, so it doesn't list the methods or globals
that are missing. When a code's meaning widens or narrows, read its message
again.

| Code                           | The body…                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Path to translating it                                                                                                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parse-error`                  | doesn't parse as a function                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Fix the source                                                                                                                                                              |
| `not-a-function`               | isn't a function, arrow function or method, such as a reference to a function defined elsewhere                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Inline the body, or make it a BXL helper                                                                                                                                    |
| `async-or-generator`           | is `async` or a generator, or has a callback that is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | None: a computed value is synchronous                                                                                                                                       |
| `has-parameters`               | declares parameters (a TypeScript `this:` annotation isn't one)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Remove them; `computeVia` receives none                                                                                                                                     |
| `this-escape`                  | uses `this` other than to read a field: alone, passed on, through `this.constructor`, a private name, or in a function whose `this` isn't the card: an arrow `computeVia` or a `function` callback                                                                                                                                                                                                                                                                                                                                                                                                                      | `this.constructor.displayName` is `cardDisplayName`; the rest are rewrites                                                                                                  |
| `computed-member`              | reads a key computed from anything but a string or non-negative integer literal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | A rewrite                                                                                                                                                                   |
| `builtin-property`             | reads a JavaScript builtin property such as `.constructor`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | A new mapping, when the backlog shows it is worth one                                                                                                                       |
| `method-call`                  | calls a method the translator doesn't map on a value: `sort`, `find`, `toPrecision`; calls one without an argument it needs; or calls one with `?.()`, which asks whether the value has the method                                                                                                                                                                                                                                                                                                                                                                                                                      | A new mapping, when the backlog shows it is worth one                                                                                                                       |
| `helper-call`                  | calls a function the author wrote that can't be read as a helper: one from a package or the host, one that another function built, one held by an object, or a method of the card or another class                                                                                                                                                                                                                                                                                                                                                                                                                      | Make it a function at the top level of a realm module                                                                                                                       |
| `recursive-helper`             | reaches a helper that calls itself, directly or through others                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | A list `map`, `filter` or `reduce`                                                                                                                                          |
| `helper-name-conflict`         | reaches two helpers of one name in different modules, and `bxl.with` takes one for each name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Rename one                                                                                                                                                                  |
| `nullable-argument`            | gives a parameter that has a default, of a helper or of a method, a value that may be `null` or `undefined`: the end of `slice`, `substring` or `endsWith`, the separator or limit of `split`, the fill of `padStart`. JavaScript uses the default only for `undefined`, and BXL holds both as `null`. So is `isNaN` of one, which is true for `undefined` and false for `null`, and `isNaN` or `Number.isNaN` of a number or date converted from one, such as `isNaN(new Date(this.due).getTime())`. A helper's parameter or result, a `reduce` accumulator, and an item of a list the body converted all count as one | Give it a fallback before it is converted: `Number(this.n ?? 0)`                                                                                                            |
| `parameter-default`            | reaches a helper with a parameter default that isn't a literal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Apply the default in the body with `??`                                                                                                                                     |
| `unsupported-builtin`          | uses a JavaScript global the translator doesn't map: `Math.hypot`, `parseInt`, `JSON`, `Object.keys`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | A new mapping, when the backlog shows it is worth one                                                                                                                       |
| `free-variable`                | reads an identifier that isn't a local constant, such as a module constant or an import, or reads a name of its own before its declaration                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Inline the value                                                                                                                                                            |
| `reads-clock`                  | reads the current time: `new Date()`, `Date.now()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | None by design: move it to a template                                                                                                                                       |
| `reads-zone-or-locale`         | reads the time zone or locale of the browser or process it runs in: `getFullYear`, `getMonth` and the other local getters, `toLocaleDateString`, `toLocaleString` other than `toLocaleString('en-US')`, `new Date(year, month, day)`                                                                                                                                                                                                                                                                                                                                                                                    | Use the `getUTC…` methods, `toISOString` or `Date.UTC`, or move the formatting to a template. `formatNumber(n)` and `formatNumber(n; decimals)` format a number for `en-US` |
| `reads-random`                 | reads `Math.random()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | None by design: store the value                                                                                                                                             |
| `array-literal`                | builds an array with a spread or a hole                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | A rewrite                                                                                                                                                                   |
| `object-literal`               | builds an object                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `bxl(…, { as })` compound values                                                                                                                                            |
| `regex-literal`                | uses a regular expression                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | A new mapping, when the backlog shows it is worth one                                                                                                                       |
| `unsupported-literal`          | uses a bigint literal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | A rewrite                                                                                                                                                                   |
| `loose-equality`               | uses `==` or `!=` with something other than `null` or `undefined`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Use `===` against a literal                                                                                                                                                 |
| `equality-without-literal`     | compares two non-literals with `===`, `!==` or a `switch` case, either of which may be an object, which JavaScript compares by identity                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | A rewrite, such as `Number(a) === Number(b)`                                                                                                                                |
| `strict-nullish-equality`      | compares with `null` or `undefined` using `===`, `!==` or a `switch`, as its value or a case, or looks for one with `includes`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Use `== null`: JavaScript tells an omitted field from a stored `null`, and BXL holds both as `null`                                                                         |
| `unsupported-operator`         | uses `typeof`, `instanceof`, `in`, `void`, unary `+`, `**`, a bitwise operator or the comma operator. Unary `+` throws on a bigint where `js_number` converts it, and `**` takes two bigints where `js_pow` refuses them                                                                                                                                                                                                                                                                                                                                                                                                | A rewrite                                                                                                                                                                   |
| `new-expression`               | constructs an object with `new`, other than a `Date`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | URL patterns                                                                                                                                                                |
| `callback`                     | defines a function other than an inline `map`, `filter` or `reduce` callback, such as a nested helper or the callback of a method the translator doesn't map                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Inline it, or make it a BXL helper                                                                                                                                          |
| `callback-reference`           | passes `map`, `filter` or `reduce` a function that is neither inline nor a helper: a local constant, a method, or a call's result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Write the callback inline, or make it a helper                                                                                                                              |
| `reduce-without-initial-value` | calls `reduce` without an initial value, which throws on an empty list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Pass the initial value                                                                                                                                                      |
| `nullable-separator`           | gives `join` a separator that may be `null` or `undefined`: JavaScript joins with "null" for one and a comma for the other, and BXL holds both as `null`                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Give it a fallback: `separator ?? ','`                                                                                                                                      |
| `mutation`                     | assigns, increments, decrements or deletes, or declares a `var` inside a block, which assigns to the function's `var` of that name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Rewrite as constants, or a list `reduce`                                                                                                                                    |
| `loop`                         | loops, or uses `break` or `continue` anywhere but at the end of a `switch` case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | A list `map`, `filter` or `reduce`                                                                                                                                          |
| `try-catch`                    | has a `finally` or a `catch` that does more than return a value, or a `try` block that can throw and either wouldn't give `null` there or has a `catch` that returns something other than text or `null`; see [`try` and `catch`](#try-and-catch)                                                                                                                                                                                                                                                                                                                                                                       | Drop the `try`: the Node indexer turns an evaluation error into `null`, so a fallback the `catch` returned becomes a blank field                                            |
| `throw`                        | throws                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | None: a formula can't raise an error                                                                                                                                        |
| `destructuring`                | destructures with defaults, rest, nesting or computed keys, has a callback or helper parameter that is a list pattern or rest, or has a callback parameter with a default                                                                                                                                                                                                                                                                                                                                                                                                                                               | A rewrite                                                                                                                                                                   |
| `unsupported-statement`        | holds a statement the translator doesn't map, such as a labeled statement or a `switch` case that falls through into the next                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | A rewrite                                                                                                                                                                   |
| `unsupported-expression`       | holds an expression the translator doesn't map: `await`, a spread, a tagged template                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | A rewrite                                                                                                                                                                   |
| `too-large`                    | translates past 50,000 characters, from branches that each repeat the statements after them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | A rewrite with fewer fall-through branches                                                                                                                                  |

## Where a translation can still differ

These come from BXL's data model, and row parity will show them if they
matter:

- **`undefined` reads as `null`.** A field the card's JSON omits is
  `undefined` to the JavaScript and `null` to BXL, so `price + tax` with `tax`
  omitted gives `price` where JavaScript gives `NaN`, and `String(x)` gives
  `"null"` where it gave `"undefined"`.
- **So does an `undefined` the code itself makes.** The translator doesn't
  reject either of these, since most uses, such as `b ?? a`, translate
  correctly:
  - An argument a helper call leaves out, for a parameter with no default.
    With `const within = (n, max) => n >= max`, `within(this.n)` is `false` in
    JavaScript and, for `n` of 5, `true` in BXL.
  - The result of a helper that returns nothing on some path. If `score`
    returns only for `'high'` and `'low'`, then for any other level
    `score(this.level) <= 1` is `false` in JavaScript and `true` in BXL.
- **A property of `null` reads as `null`.** Where `this.customer.name`
  throws in JavaScript because `customer` is empty, the translation reads
  `null` and goes on, since a formula can't raise an error.
- **An optional chain on an empty link reads `null`, not `undefined`.** The
  translator can't tell a guarded `?.` from an unguarded one, so it
  translates both, and an unguarded one converts differently: with `invoice`
  empty, `this.invoice?.balance <= 0 ? 'Paid' : 'Due'` gives `'Due'` in
  JavaScript, since `undefined <= 0` is false, and `'Paid'` in BXL, since
  `null <= 0` is true. Arithmetic gives a number for JavaScript's `NaN`, and
  `String()` gives `"null"`. A guard such as `?? 0`, or an `if` that returns
  first, as most surveyed bodies have, avoids it.
- **A card already on the path reads as `{ id }`.** The card input clips a
  cycle where the card reappears, so `this.manager.reports[0].name` reads
  `null` when that report is the card itself, where JavaScript gives its
  name.
- **A date in a string is an error.** A template literal, `+` or `join` over a
  `DateField` value gives JavaScript's text for a date, which depends on the
  host's time zone, so `js_string`, `js_add` and `js_join` refuse one. The
  translator can't tell a date from other values, so it translates the body
  and the evaluation fails.
- **`toLocaleString('en-US')` on a date, a boolean or a list is an error.** A
  date's depends on the host's time zone, and `js_to_locale_string` formats
  numbers and gives back strings alone. The translator rejects a date the body
  builds with `new Date(…)` as `reads-zone-or-locale`, and can't tell what a
  field holds.
- **A date from text without a time zone is an error.** JavaScript reads
  `new Date('2026-12-21T09:00')`, and any text that isn't ISO 8601, in the
  host's zone, so `js_date` refuses it. A date alone, `2026-12-21`, is midnight
  UTC everywhere, and text with `Z` or an offset names one instant.
- **A date whose day or second doesn't exist is an error.** V8 reads
  `2026-02-30` as March 2 and Safari finds it invalid, and they differ the
  other way on `2026-12-21T09:00:60Z` and `2026-12-21T24:00:00.001Z`, so
  `js_date` refuses all three. A month past 12 or a day past 31 is an invalid
  date everywhere, and `24:00:00` is the next midnight.
- **`new Date` of an omitted field is 1970, not an invalid date.** BXL reads the
  field as `null`, and `new Date(null)` is the epoch, where
  `new Date(undefined)` is invalid. A guard such as `if (!this.due)` before it
  avoids the difference. `isNaN` of such a date is a `nullable-argument`, even
  after a guard, since the translator doesn't follow what a condition rules
  out; `new Date(this.due ?? '')`, which is invalid without a `due`, translates.
- **A `DateField`'s time is midnight where the card was read.** The field's
  value is a local midnight, so `getTime`, `toISOString` and the `getUTC…`
  methods on it give what the JavaScript gave in the same time zone, and differ
  between two zones as the JavaScript did. A `DateTimeField` is one instant
  everywhere.
- **`includes` with an object is an error.** JavaScript looks for an object in
  a list by identity, which BXL doesn't keep, so `js_includes` refuses a card,
  a date or another list when the list holds any. The translator can't tell
  what a value is, so it translates the body and the evaluation fails.
- **`includes` with an empty field is an error when the list holds `null`.**
  JavaScript finds a stored `null` there and not an omitted field's
  `undefined`, and BXL holds both as `null`. `this.tags.includes(this.tag)`
  translates, and `js_includes` refuses that one case.
- **A string method on another kind of value is an error,** as it is in
  JavaScript: `this.count.trim()` with a number in `count`.
- **A value of the wrong kind can convert differently.** Reading `.name` from
  a string, a number or an array, or `['0']` from an array, gives a value or
  `undefined` in JavaScript and an evaluation error in BXL. `map`, `filter`
  or `reduce` on an object throws in JavaScript, and in BXL runs over the
  object's values: `this.o.map((x) => x)` with `o` holding `{ z: 1 }` gives
  `[1]`. A typed field holds the kind its type says, so this takes a field
  whose value doesn't match its type.
- **A chain of helpers has a depth limit.** An evaluation stops with an error
  when helper calls nest more than 50 deep.
- **A long list can pass the evaluator's step limit.** An evaluation stops
  with an error after 250,000 steps by default, where JavaScript gives a
  value. A `reduce` that sums a list reaches it at around ten thousand items.
  A callback that goes through the whole list again for each item reaches it
  at around a hundred.
- **The translator doesn't know the card's fields.** `this.anything` reads
  `.anything`; the resolver checks each read against the definition and marks
  a read it can't resolve as tainted.
