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
checked, so `formatTitle(this.price.toFixed(2))` reports `helper-call` and
then `method-call`: the backlog sees everything a body needs, not only its
outermost construct. The variable and `break` of a loop that is itself
rejected add no reason, and neither does the body of a function that is already
a `callback`. The body of an inline `map`, `filter`, `reduce` or `forEach` callback is translated, so its
reasons are reported.

## What translates

Field reads through `this`, optional chaining and literal indexes; local
`const`s, `let`s, and `var`s declared at the top of the function, assigned
again or not; `for…of` and `forEach` loops that build up a value (see
[below](#loops-and-variables-that-change)); object destructuring of `this` or
a value; `??`, `&&`,
`||`, `!` and ternaries; `if` chains, including branches that fall through
to the statements after them; `switch`, with cases held to the same rule as
`===`; `try` with a `catch` that returns a value (see
[below](#try-and-catch)); `+ - * / %` and unary `-`; `< > <= >=`; `===` and
`!==` against a literal, or between two values that are always primitives;
`== null` and `!= null`; `Number()`, `String()`, `Boolean()`, and `Math.round`, `floor`,
`ceil`, `abs`, `pow`, `max` and `min`; template literals; array literals
without a spread or a hole; and `map`, `filter`, `reduce` and `join` on a
list, where the callback is written inline, is a helper, or is `Boolean`,
`Number` or `String`. `.length` translates, and so do `slice` and `includes`,
on a string or a list, and `trim`, `toUpperCase`, `toLowerCase`, `substring`,
`split`, `startsWith`, `endsWith`, `padStart` and `replace` on a string, with
text and never a regular expression to look for. A callback may take the index and the list, destructure its
parameters as a constant does, and have a block body; `reduce` needs an
initial value. `console` calls and TypeScript type declarations are dropped.

The output is plain jq, so a field name never resolves against a label, and
JavaScript's coercions come from the js-semantics builtins: `js_truthy` for
every condition, `js_add`, `js_sub`, `js_mul`, `js_div`, `js_mod` and `js_neg`
for arithmetic, `js_lt` and `js_le` for comparisons, `js_eq` for `===` without
a literal, `js_number` and `js_string` for `Number()` and `String()`, and
`js_round`, `js_floor`, `js_ceil`, `js_abs`, `js_pow`, `js_max` and `js_min`
for `Math`. `Math.max` and `Math.min` with more than two arguments reduce
pairwise. A numeric index reads through `js_index`, since jq refuses to index
a string where JavaScript gives a character, so `this.firstName?.[0]` gives an
initial.

`.length` becomes `js_length` and each string method the builtin named for it:
`js_trim`, `js_upper`, `js_lower`, `js_slice`, `js_substring`, `js_split`,
`js_includes`, `js_starts_with`, `js_ends_with`, `js_pad_start` and
`js_replace`. Each gives `null` for `null`, so a chain with `?.` needs no test:
`this.owner?.name.trim().length` is `js_length(js_trim(.owner.name))`. An
argument the JavaScript leaves out, or passes as `undefined` to a parameter
with a default, is left out.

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

### Loops and variables that change

A jq variable never changes, so each assignment binds a new one, and the
statements after it read that. Where the paths of an `if`, `switch` or `try`
meet again, the value each path ends with is bound to one variable. When a path
returns instead, each path that goes on repeats the statements after it.

A `for…of` or a `forEach` statement becomes a `reduce` over the variables its
body changes: the variable itself for one, and an object with a key for each
when there are more. `continue`, and `return` in a `forEach` callback, end the
item with the values it has so far. A loop that changes nothing is dropped.

| JavaScript                                                                         | BXL                                                                                                            |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `let l; if (this.a) l = 'x'; else l = 'y'; return l + '!';`                        | `(if js_truthy(.a) then "x" else "y" end) as $l \| js_add($l; "!")`                                            |
| `let t = 0; for (const x of this.xs) { if (!x.ok) continue; t += x.n; } return t;` | `reduce js_spread(.xs)[] as $x (0; . as $t \| if (js_truthy($x.ok) \| not) then $t else js_add($t; $x.n) end)` |
| `const out = []; for (const x of this.xs) out.push(x.n); return out;`              | `reduce js_spread(.xs)[] as $x ([]; . as $out \| $out + [$x.n])`                                               |

`js_spread` gives the list JavaScript goes through, so a string gives its
characters, and `null` or an object is an error as it is in JavaScript.

These stay rejected, because the translation would give another value:

- **A loop left early.** `return` and `break` in a loop are `loop`, and so are
  `for (;;)`, `for…in`, `while` and `do`.
- **A `push` something else would show.** `push` translates as a statement on a
  list the body built (`fresh` in `Out`). It is `mutation` once another name, a
  list or a call may hold that list, on a list being looped over, and on any
  list the card may hold. A new mapping whose result is always a new list
  builds it with `list()`, which sets `fresh`; one that can give back a list it
  was passed must not.
- **A change from inside a callback** other than `forEach`'s, to a variable
  outside it.
- **`++` and `--` on a value that may not be a number.** They convert text to a
  number and keep a bigint, and no builtin does both. A counter that starts
  from a number literal and only adds numbers is known to be one.
- **`unassigned-variable`.** A `let` with no value is `undefined`, which BXL
  holds as `null`. `let t; for (…) t += x.n;` gives `NaN` in JavaScript and
  would give a sum in BXL. The same goes for any `undefined` the body names,
  such as `n = undefined` or `this.a ? undefined : 2`, and for passing one to a
  helper, as `reduce`'s initial value, or as text a string method searches for
  or inserts. It goes for putting one in a list, with a literal or `push`, and
  for returning one from a helper or a callback, since the code that reads it
  there can't tell. Reading one otherwise translates, and so does returning one
  as the field's value.

### `===` between two values

JavaScript compares two objects by identity, which a BXL value doesn't have,
so `===` without a literal translates only when neither side can be an object.
That is so for arithmetic, a comparison, `!`, string building, `Number()`,
`String()`, `Boolean()`, `Math`, `join`, a callback's index and every string
method but `slice` and `split`, which may give a list, and for a constant,
ternary, `??`, `&&` or `||` of nothing else. A field read can be an object, so
`this.a === this.b` and `this.a + 1 === this.b` are
`equality-without-literal`. So can a `.length`, when the value is an object
with a field of that name. `PRIMITIVE_BUILTINS` in `translate.ts` lists the
builtins that always give a primitive; add a new one there only if it can
never give a list or an object.

### `try` and `catch`

A `try` is dropped and its block translated, when its `catch` does nothing but
return a value (logging is dropped, as everywhere) and it has no `finally`.
What the `catch` returned is lost, so the block has to be one of these:

- **It can't throw.** Every read of a value that may be `null` uses `?.` or
  follows a `??`, it calls no helper, and it does nothing that throws for a
  bigint (see below). The `catch` never runs, so it may return anything and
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
`+` with no text beside it, in every `Math` function, and in a string method's
position, limit or length, such as `slice(this.n)`. The BXL builtins throw
there too, but only where the formula evaluates them, and a dropped statement,
logged argument or extra argument never is: `try { Math.round(this.n); return
'ok'; } catch { return 'bad'; }` would give "ok" for a bigint. So a `try`
around any of these is `try-catch`. Joining text, comparing, unary `-` and
`Number()` take a bigint, so they don't count.

A new mapping must call `throwsOnNull` if it throws on `null`, and
`throwsOnBigInt` if it throws on a bigint, or a `try` around it is dropped as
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

| Code                           | The body…                                                                                                                                                                                                                                                                                                                                              | Path to translating it                                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `parse-error`                  | doesn't parse as a function                                                                                                                                                                                                                                                                                                                            | Fix the source                                                                                                                   |
| `not-a-function`               | isn't a function, arrow function or method, such as a reference to a function defined elsewhere                                                                                                                                                                                                                                                        | Inline the body, or make it a BXL helper                                                                                         |
| `async-or-generator`           | is `async` or a generator, or has a callback that is                                                                                                                                                                                                                                                                                                   | None: a computed value is synchronous                                                                                            |
| `has-parameters`               | declares parameters (a TypeScript `this:` annotation isn't one)                                                                                                                                                                                                                                                                                        | Remove them; `computeVia` receives none                                                                                          |
| `this-escape`                  | uses `this` other than to read a field: alone, passed on, through `this.constructor`, a private name, or in a function whose `this` isn't the card: an arrow `computeVia` or a `function` callback                                                                                                                                                     | `this.constructor.displayName` is `cardDisplayName`; the rest are rewrites                                                       |
| `computed-member`              | reads a key computed from anything but a string or non-negative integer literal                                                                                                                                                                                                                                                                        | A rewrite                                                                                                                        |
| `builtin-property`             | reads a JavaScript builtin property such as `.constructor`                                                                                                                                                                                                                                                                                             | A new mapping, when the backlog shows it is worth one                                                                            |
| `method-call`                  | calls a method the translator doesn't map on a value: `toFixed`, `sort`, `find`; calls one without an argument it needs; or calls one with `?.()`, which asks whether the value has the method                                                                                                                                                         | A new mapping, when the backlog shows it is worth one                                                                            |
| `helper-call`                  | calls a function the author wrote that can't be read as a helper: one from a package or the host, one that another function built, one held by an object, or a method of the card or another class                                                                                                                                                     | Make it a function at the top level of a realm module                                                                            |
| `recursive-helper`             | reaches a helper that calls itself, directly or through others                                                                                                                                                                                                                                                                                         | A list `map`, `filter` or `reduce`                                                                                               |
| `helper-name-conflict`         | reaches two helpers of one name in different modules, and `bxl.with` takes one for each name                                                                                                                                                                                                                                                           | Rename one                                                                                                                       |
| `nullable-argument`            | gives a parameter that has a default, of a helper or of a method, a value that may be `null` or `undefined`: the end of `slice`, `substring` or `endsWith`, the separator or limit of `split`, the fill of `padStart`. JavaScript uses the default only for `undefined`, and BXL holds both as `null`                                                  | Give it a fallback: `value ?? fallback`                                                                                          |
| `parameter-default`            | reaches a helper with a parameter default that isn't a literal                                                                                                                                                                                                                                                                                         | Apply the default in the body with `??`                                                                                          |
| `unsupported-builtin`          | uses a JavaScript global the translator doesn't map: `Math.trunc`, `parseFloat`, `JSON`, `Object.keys`                                                                                                                                                                                                                                                 | A new mapping, when the backlog shows it is worth one                                                                            |
| `free-variable`                | reads an identifier that isn't a local constant, such as a module constant or an import, or reads a name of its own before its declaration                                                                                                                                                                                                             | Inline the value                                                                                                                 |
| `reads-clock`                  | reads the current time: `new Date()`, `Date.now()`                                                                                                                                                                                                                                                                                                     | None by design: move it to a template                                                                                            |
| `reads-random`                 | reads `Math.random()`                                                                                                                                                                                                                                                                                                                                  | None by design: store the value                                                                                                  |
| `array-literal`                | builds an array with a spread or a hole                                                                                                                                                                                                                                                                                                                | A rewrite                                                                                                                        |
| `object-literal`               | builds an object                                                                                                                                                                                                                                                                                                                                       | `bxl(…, { as })` compound values                                                                                                 |
| `regex-literal`                | uses a regular expression                                                                                                                                                                                                                                                                                                                              | A new mapping, when the backlog shows it is worth one                                                                            |
| `unsupported-literal`          | uses a bigint literal                                                                                                                                                                                                                                                                                                                                  | A rewrite                                                                                                                        |
| `loose-equality`               | uses `==` or `!=` with something other than `null` or `undefined`                                                                                                                                                                                                                                                                                      | Use `===` against a literal                                                                                                      |
| `equality-without-literal`     | compares two non-literals with `===`, `!==` or a `switch` case, either of which may be an object, which JavaScript compares by identity                                                                                                                                                                                                                | A rewrite, such as `Number(a) === Number(b)`                                                                                     |
| `strict-nullish-equality`      | compares with `null` or `undefined` using `===`, `!==` or a `switch`, as its value or a case, or looks for one with `includes`                                                                                                                                                                                                                         | Use `== null`: JavaScript tells an omitted field from a stored `null`, and BXL holds both as `null`                              |
| `unsupported-operator`         | uses `typeof`, `instanceof`, `in`, `void`, unary `+`, `**`, a bitwise operator or the comma operator. Unary `+` throws on a bigint where `js_number` converts it, and `**` takes two bigints where `js_pow` refuses them                                                                                                                               | A rewrite                                                                                                                        |
| `new-expression`               | constructs an object with `new`, other than `new Date()`                                                                                                                                                                                                                                                                                               | Date and URL patterns                                                                                                            |
| `callback`                     | defines a function other than an inline `map`, `filter`, `reduce` or `forEach` callback, such as a nested helper or the callback of a method the translator doesn't map                                                                                                                                                                                | Inline it, or make it a BXL helper                                                                                               |
| `callback-reference`           | passes `map`, `filter` or `reduce` a function that is neither inline nor a helper: a local constant, a method, or a call's result                                                                                                                                                                                                                      | Write the callback inline, or make it a helper                                                                                   |
| `reduce-without-initial-value` | calls `reduce` without an initial value, which throws on an empty list                                                                                                                                                                                                                                                                                 | Pass the initial value                                                                                                           |
| `nullable-separator`           | gives `join` a separator that may be `null` or `undefined`: JavaScript joins with "null" for one and a comma for the other, and BXL holds both as `null`                                                                                                                                                                                               | Give it a fallback: `separator ?? ','`                                                                                           |
| `unassigned-variable`          | converts a variable that may not have been assigned yet, or another `undefined` the body gives, to text or a number, puts it in a list, passes it to a helper or as `reduce`'s initial value, or returns it from a helper or a callback, where JavaScript has `undefined` and BXL has `null`                                                           | Give it a first value, such as `let total = 0`                                                                                   |
| `mutation`                     | assigns to a property or a constant, changes a variable from inside a callback other than `forEach`'s, deletes, pushes to a list something else may hold, uses `++` or `--` on a value that may not be a number, or declares a `var` inside a block, which assigns to the function's `var` of that name; see [Loops](#loops-and-variables-that-change) | Rewrite as constants, or a list `reduce`                                                                                         |
| `loop`                         | has a loop other than `for…of` or `forEach`, leaves one early with `return` or `break`, or uses `break` or a labeled `continue` elsewhere than at the end of a `switch` case                                                                                                                                                                           | A list `map`, `filter` or `reduce`                                                                                               |
| `try-catch`                    | has a `finally` or a `catch` that does more than return a value, or a `try` block that can throw and either wouldn't give `null` there or has a `catch` that returns something other than text or `null`; see [`try` and `catch`](#try-and-catch)                                                                                                      | Drop the `try`: the Node indexer turns an evaluation error into `null`, so a fallback the `catch` returned becomes a blank field |
| `throw`                        | throws                                                                                                                                                                                                                                                                                                                                                 | None: a formula can't raise an error                                                                                             |
| `destructuring`                | destructures with defaults, rest, nesting or computed keys, has a callback or helper parameter that is a list pattern or rest, or has a callback parameter with a default                                                                                                                                                                              | A rewrite                                                                                                                        |
| `unsupported-statement`        | holds a statement the translator doesn't map, such as a labeled statement or a `switch` case that falls through into the next                                                                                                                                                                                                                          | A rewrite                                                                                                                        |
| `unsupported-expression`       | holds an expression the translator doesn't map: `await`, a spread, a tagged template                                                                                                                                                                                                                                                                   | A rewrite                                                                                                                        |
| `too-large`                    | translates past 50,000 characters, from branches that each repeat the statements after them                                                                                                                                                                                                                                                            | A rewrite with fewer fall-through branches                                                                                       |

## Where a translation can still differ

These come from BXL's data model, and row parity will show them if they
matter:

- **`undefined` reads as `null`.** A field the card's JSON omits is
  `undefined` to the JavaScript and `null` to BXL, so `price + tax` with `tax`
  omitted gives `price` where JavaScript gives `NaN`, and `String(x)` gives
  `"null"` where it gave `"undefined"`.
- **So does an `undefined` a helper call makes.** The translator doesn't
  reject either of these, since most uses, such as `b ?? a`, translate
  correctly:
  - An argument a helper call leaves out, for a parameter with no default.
    With `const within = (n, max) => n >= max`, `within(this.n)` is `false` in
    JavaScript and, for `n` of 5, `true` in BXL.
  - The result of a helper that returns nothing on some path, by a bare
    `return` or by reaching its end. If `score`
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
  value. A `reduce` or a loop that sums a list reaches it at around ten thousand
  items, and a loop with a guard and two variables at around five thousand.
  A callback that goes through the whole list again for each item reaches it
  at around a hundred.
- **The translator doesn't know the card's fields.** `this.anything` reads
  `.anything`; the resolver checks each read against the definition and marks
  a read it can't resolve as tainted.
