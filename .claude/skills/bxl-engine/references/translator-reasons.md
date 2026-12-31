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
author wrote is a `helper-call`, and any module constant a `free-variable`.
`HelperTranslator` (`helpers.ts`) also reads the module around the body and
the modules it imports; see [Shared helpers](#shared-helpers) and
[Constants and lookup tables](#constants-and-lookup-tables).

The reasons come in source order, and a rejected node's children are still
checked, so `formatTitle(this.price.toPrecision(2))` reports `helper-call` and
then `method-call`: the backlog sees everything a body needs, not only its
outermost construct. The variable and `break` of a loop that is itself
rejected add no reason, and neither does the body of a function that is already
a `callback`. The body of an inline callback of `forEach` or a list method is
translated, so its reasons are reported.

## What translates

Field reads through `this`, optional chaining and literal indexes; module
constants made of literals, and lookups in them by a computed key; local
`const`s, `let`s, and `var`s declared at the top of the function, assigned
again or not; `for…of` and `forEach` loops that build up a value (see
[below](#loops-and-variables-that-change)); object destructuring of `this` or
a value, and list destructuring of a value, such as `const [y, , d] = parts`
(see [below](#constants-and-lookup-tables)); `??`, `&&`,
`||`, `!` and ternaries; `if` chains, including branches that fall through
to the statements after them; `switch`, with cases held to the same rule as
`===`; `try` with a `catch` that returns a value (see
[below](#try-and-catch)); `+ - * / %` and unary `-`; `< > <= >=`; `===` and
`!==` against a literal, or where one side is always a primitive (see
[below](#-between-two-values)); `== null` and `!= null`; `instanceof Date`, and
`typeof` compared with a type (see [below](#type-tests)); `Number()`,
`String()`, `Boolean()`, and
`Math.round`, `floor`, `ceil`, `trunc`, `abs`, `pow`, `max` and `min`;
`parseFloat`, `isNaN`, `isFinite`, `Number.isNaN`, `Number.isFinite` and
`Array.isArray`; `toFixed`, and `toLocaleString('en-US')`, on a number; `new Date(value)`,
`Date.UTC(…)`, `getTime`, `toISOString` and the `getUTC…` methods; template
literals; array literals, spreads included; and `map`, `filter`, `reduce`,
`find`, `some`, `every`, `flatMap`, `flat`, `join`, `sort` and `reverse` on a
list, where a callback is written inline, is a helper, or is `Boolean`, `Number`, `String` or
`parseFloat`. `.length` translates, and so do `slice`, `includes` and
`indexOf`, on a string or a list, and `trim`, `toUpperCase`, `toLowerCase`,
`substring`, `split`, `startsWith`, `endsWith`, `padStart` and `replace` on a
string, with text and never a regular expression to look for. A callback may
take the index and the list, destructure its parameters as a constant does, and
have a block body; `reduce` needs an initial value. A field value
the body builds and returns translates too; see
[Compound values](#compound-values). `console` calls and TypeScript type
declarations are dropped.

`this.constructor.displayName`, the name of the card's type, becomes
`cardDisplayName`, which gives a subtype's own name as the JavaScript does. A
TypeScript cast, `?.` or a string key in it changes nothing. Only the display
name read straight from `this.constructor` translates: a class held in a
constant, destructured or passed to a function, its `name`, and the class of a
value the card holds don't.

`this[realmInfo]` doesn't translate. A formula reads the realm's name, and the
other settings in `realm.json`, through a link the card declares,
`@field realmConfig = linksTo(() => RealmConfig, { ownRealm: true })`,
which a translation can't add.

The output is plain jq, so a field name never resolves against a label, and
JavaScript's coercions come from the js-semantics builtins: `js_truthy` for
every condition, `js_add`, `js_sub`, `js_mul`, `js_div`, `js_mod` and `js_neg`
for arithmetic, `js_lt` and `js_le` for comparisons, `js_eq` for `===` without
a literal, `js_number` and `js_string` for `Number()` and `String()`, and
`js_round`, `js_floor`, `js_ceil`, `js_trunc`, `js_abs`, `js_pow`, `js_max`
and `js_min` for `Math`. `Math.max` and `Math.min` with more than two
arguments reduce pairwise, and with a spread list they reduce over its items. A
numeric index reads through `js_index`, since jq
refuses to index a string where JavaScript gives a character, so
`this.firstName?.[0]` gives an initial.

`.length` becomes `js_length` and each string method the builtin named for it:
`js_trim`, `js_upper`, `js_lower`, `js_slice`, `js_substring`, `js_split`,
`js_includes`, `js_index_of`, `js_starts_with`, `js_ends_with`, `js_pad_start`
and `js_replace`. Each gives `null` for `null`, so a chain with `?.` needs no test:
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
compare with `<` and `>` as their times. Only a date put in text depends on
where the formula runs, as the JavaScript does. A method that reads the host's
time zone or locale is `reads-zone-or-locale`.

A template literal becomes a jq string with a `\(js_string(…))` for each
value, and `join` becomes `js_join`. A callback's parameters become jq
variables, so `.` stays the card inside every one but `reduce`. The tables here
leave out the test for a list that may be `null`:

| JavaScript                                        | BXL                                                                                       |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `(this.a ?? []).map((x) => x.n * this.k)`         | `[(if .a == null then [] else .a end)[] as $x \| js_mul($x.n; .k)]`                       |
| `[this.a, this.b].filter(Boolean)`                | `[[.a, .b][] as $item \| if js_truthy($item) then $item else empty end]`                  |
| `(this.a ?? []).reduce((sum, x) => sum + x.n, 0)` | `reduce (if .a == null then [] else .a end)[] as $x (0; . as $sum \| js_add($sum; $x.n))` |
| `this.a.find((x) => x.n > 1)`                     | `first((.a[] as $x \| if js_lt(1; $x.n) then $x else empty end), null)`                   |
| `this.a.some((x) => x.n > 1)`                     | `any(.a[] as $x \| js_lt(1; $x.n); .)`, and `all` for `every`                             |
| `this.a.flatMap((x) => x.tags)`                   | `js_flat([.a[] as $x \| $x.tags]; 1)`                                                     |
| `[...this.a, this.b]`                             | `[js_spread(.a)[], .b]`                                                                   |
| `[...this.a].reverse()`                           | `(js_spread(.a) \| reverse)`                                                              |
| `Math.max(0, ...this.a)`                          | `reduce [0, js_spread(.a)[]][] as $item ((-infinite); js_max(.; $item))`                  |
| `Array.isArray(this.a)`                           | `((.a \| type) == "array")`                                                               |

In a `reduce` body jq's `.` is the accumulator, so a body that reads the
card's fields reads them through `$card`, bound before the `reduce`, and the
type name is `($card | cardDisplayName)`. A list that may be `null` gives
`null` for the whole chain, as `?.` does.

`find`, `some` and `every` stop at the element that decides them, so a later
element that would fail is never reached, as in JavaScript.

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
  list the body built (`fresh` in `Out`) that can't be `null` (`isList`). It is
  `mutation` once another name, a list or a call may hold that list, on a list
  being looped over, and on any list the card may hold. Spreading or slicing a
  list copies it, so the original can still be pushed to. A new mapping whose
  result is always a new list builds it with `list()`, which sets `fresh`; one
  that can give back a list it was passed must not.
- **A change from inside a callback** other than `forEach`'s, to a variable
  outside it.
- **`++` and `--` on a value that may not be a number.** They convert text to a
  number and keep a bigint, and no builtin does both. A counter that starts
  from a number literal and only adds numbers is known to be one.
- **`unassigned-variable`.** A `let` with no value is `undefined`, which BXL
  holds as `null`. `let t; for (…) t += x.n;` gives `NaN` in JavaScript and
  would give a sum in BXL. The same goes for any `undefined` the body names,
  such as `n = undefined` or `this.a ? undefined : 2`, and for passing one as
  `reduce`'s initial value, or as text a string method searches for or inserts.
  It goes for putting one in a list, with a literal or `push`, though not in
  `[a, b].filter(Boolean)`, which drops it before anything reads it. It goes
  for comparing one in a `sort` comparator, and for returning one from a callback such as `map`'s,
  since the code that reads it there can't tell. Reading one otherwise
  translates, and so does returning one as the field's value, unless the body
  builds a [compound value](#compound-values), or from a callback that is only
  tested, such as `filter`'s. So does converting a constant where
  it was just tested, as in ``v ? `(${v})` : ''``. Passing one to a helper is
  `missing-argument`, and returning one from a helper makes its calls
  `missing-return`, when the code there tells `undefined` from `null`.
- **A helper's parameter, changed on some path only,** may still be what the
  call passed, so reading it counts as reading the parameter: after
  `if (!n) n = 0;`, `n + 1` makes a call without `n` a `missing-argument`.
  `n ??= 0` and `n = n ?? 0` don't.

### Sorting

`sort` and `reverse` change their list in place, so they translate only on a
list the expression itself just built, which nothing else can read: a spread, or
what `slice`, `map`, `filter`, `split` and the other methods that give a new list
return. On anything else they are a `mutation`: the card's own list is saved in
the index row in the order it is left in.

A comparator becomes the keys it compares, worked out once for each element,
and the order it puts them in:

| JavaScript                                                | BXL                                                                              |
| --------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `[...this.a].sort()`                                      | `js_sort(js_spread(.a))`                                                         |
| `this.a.slice().sort((a, b) => b.n - a.n)`                | `js_slice(.a; 0) as $list \| js_sort($list; [$list[] as $a \| [$a.n]]; "b - a")` |
| `….sort((a, b) => a.n - b.n \|\| a.s.localeCompare(b.s))` | `js_sort(…; [… \| [$a.n, $a.s]]; "a - b \|\| a.localeCompare(b)")`               |

The forms that translate are `a.n - b.n`, `a.s.localeCompare(b.s)` without a
locale, and `a.n < b.n ? -1 : a.n > b.n ? 1 : 0`, as a conditional or as `if`s
that return, each in either direction and joined with `||`. Both sides must
be the same expression of their element, so `a.n - b.m` is a `comparator`, and so
is `a.n > b.n ? 1 : -1`, whose order for equal elements depends on the
engine's algorithm. A comparator that is a helper is read the same way, and
the formula holds its keys rather than a call to it. JavaScript never calls a
comparator for a list of one item, so when one takes list patterns, whose keys are
an error for an item that isn't a list, the formula tests the list's length first.

A comparator can name its keys, or its result, in variables it declares first,
as in `let at = a.n ?? 0; let bt = b.n ?? 0; return bt - at;`. One it declares
and doesn't use, or uses inside a larger expression, leaves it a `comparator`.

### `===` between two values

JavaScript compares two objects by identity, which a BXL value doesn't have, and
never finds an object equal to anything else. So `===` without a literal
translates to `js_eq` when one side is always text, a number or a boolean,
whatever the other holds: `String(this.a) === this.b` and
`this.a + 1 === this.b` translate, and are `false` when `b` is an object, a list
or a date. `!==` and a `switch` case follow the same rule.

These are always a primitive: arithmetic, a comparison, `!`, string building,
`Number()`, `String()`, `Boolean()`, `Math`, `join`, `some`, `every`,
`indexOf`, a callback's index, the number tests and formats, every date method,
and every string method but `slice` and `split`, which may give a list. So is a
property read from a constant, or from an item of a constant list in `find`,
`filter`, `some` and the like, when every value it can reach is one, and a
ternary, `??`, `&&` or `||` of nothing else. A field read can be an object, so
`this.a === this.b` is `equality-without-literal`. So can what `find` gives, and
a `.length`, when the value is an object with a field of that name. A date is an
object too: `getTime()` gives a number to compare. `PRIMITIVE_BUILTINS` in
`translate.ts` lists the builtins that always give a primitive; add a new one
there only if it can never give a list or an object.

`null` is the exception. BXL holds `null` and `undefined` alike, so it finds an
empty value on each side equal where JavaScript may not (ADR 069 §1.2). When
only one side is known to be a primitive, one of the two must also never be
empty. When both are, each can only be empty where JavaScript has `undefined`,
which it finds equal too.

| JavaScript                                 | Translates | Why                                                   |
| ------------------------------------------ | ---------- | ----------------------------------------------------- |
| `KINDS.find((k) => k.value === this.kind)` | yes        | when every item of `KINDS` has a `value` that is text |
| `KINDS.find((k) => k.value === this.kind)` | no         | when an item's `value` is `null`, missing or a list   |
| `RANK[this.k] === this.n`                  | no         | the key may not be in `RANK`, and `n` may be `null`   |
| `(RANK[this.k] ?? -1) === this.n`          | yes        | the fallback leaves nothing empty                     |
| `RANK[this.k] === RANK[this.j]`            | yes        | a key that isn't there is `undefined` on both sides   |
| `this.a?.trim() === this.b`                | no         | `a` and `b` may both be empty                         |

A fallback added to make a comparison translate must be a value the other side
never holds. For a key that isn't in `RANK` and an `n` of `0`,
`RANK[this.k] === this.n` is `false` and `(RANK[this.k] ?? 0) === this.n` is
`true`.

### Type tests

A type test translates when it answers `undefined` and `null` alike, since BXL
holds both as `null`. Each of these is false for both:

| JavaScript                   | BXL                           |
| ---------------------------- | ----------------------------- |
| `this.a instanceof Date`     | `js_is_date(.a)`              |
| `typeof this.a === 'string'` | `(js_typeof(.a) == "string")` |
| `'number' !== typeof this.a` | `(js_typeof(.a) != "number")` |

`typeof` can be on either side of `===` or `!==`, and the type it is compared
with is `'string'`, `'number'`, `'boolean'` or `'bigint'`, or a constant that
holds one. `NaN` is a number, and an invalid date is a `Date`. Where a test
passed, the value isn't reported as one that may be omitted.

These stay `unsupported-operator`:

- **`typeof x` compared with `'undefined'` or `'object'`.** `typeof undefined`
  is "undefined" and `typeof null` is "object", so the two answer differently
  (ADR 069 §1.2).
- **`typeof x` used as a value,** such as one held in a variable, returned or
  switched on, for the same reason.
- **`typeof x` compared with `'function'`, `'symbol'` or any other text.** No
  BXL value is a function or a symbol. A method the class has is one to the
  JavaScript, and `null` to BXL.
- **`instanceof` any other class.** A BXL value doesn't keep its class. A `Date`
  that the module or the body declares is such a class too.

`typeof x == 'string'` is `loose-equality`, with the `typeof` as
`unsupported-operator` beside it.

### `try` and `catch`

A `try` is dropped and its block translated, when its `catch` does nothing but
return a value (logging is dropped, as everywhere) and it has no `finally`.
What the `catch` returned is lost, so the block has to be one of these:

- **It can't throw.** Every read of a value that may be `null` uses `?.` or
  follows a `??`, it spreads nothing that may be `null`, it calls no helper,
  and it does nothing that throws for a bigint, an invalid date or a number of
  digits (see below). The `catch` never runs, so it may return anything and
  the translation is exact.
- **It can throw, and gives `null` where it does.** `.a.b.c` is `null` in BXL
  where `this.a.b.c` throws, so the field is `null` in place of the fallback.
  Row parity allows that as `fallback-null` for a fallback that is text, so
  the `catch` must return text or `null`. In a body that builds a
  [compound value](#compound-values) it is `try-catch`: JavaScript may give
  the field its empty value there.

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
`new Date` and `Date.UTC`, in a method's position, limit, length or depth, such
as `slice(this.n)` or `flat(this.n)`, and in a `sort` whose comparator
subtracts. The BXL builtins throw
there too, but only where the formula evaluates them, and a dropped statement,
logged argument or extra argument never is: `try { Math.round(this.n); return
'ok'; } catch { return 'bad'; }` would give "ok" for a bigint. So a `try`
around any of these is `try-catch`. Joining text, comparing, unary `-` and
`Number()` take a bigint, so they don't count.

`toISOString` throws for an invalid date, and `toFixed` for a number of digits
outside 0 to 100, so a `try` around `toISOString`, or around `toFixed` with
digits that aren't a literal or a constant in that range, is `try-catch` too.

A new mapping must call `throwsOnNull` if it throws on `null`, and
`throwsOnBigInt` if it throws on a bigint, and a method that throws for another
reason says so in its `throws` in `VALUE_METHODS`, or a `try` around it is dropped as
if it couldn't throw.

## Compound values

A body that returns a compound value it builds becomes a jq object, and
`formula.as` is the class the formula is given to make an instance of:

| JavaScript, for a `contains(Money)`                                                    | BXL                                                     |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `return new Money({ amount: this.a, code: 'USD' });`                                   | ``bxl(jq`{ amount: .a, code: "USD" }`, { as: Money })`` |
| `return { amount: this.a };`                                                           | ``bxl(jq`{ amount: .a }`, { as: Money })``              |
| `return this.rows.map((r) => new Money({ amount: r.n }));` for a `containsMany(Money)` | the list of objects, with the same `{ as: Money }`      |

Only `HelperTranslator` translates one, and only when it is passed the field,
`translateComputeVia(source, module, field)`: the module IR's `FieldIR` says
what the field holds. `as` is a `Ref`, as in the module IR.

- **The object has to be what the body returns,** alone, on a branch of a
  ternary or an `if`, or beside `??` or `||`. One after `&&` is rejected: when
  the left is `undefined`, card-api gives the field its empty value, and when it
  is `null` it doesn't, and BXL holds both as `null`. Use a ternary. For a `containsMany` it is
  an element of a returned array literal, or what the inline callback of a
  returned `map` returns. One held in a variable translates when the
  statements up to its `return` only set its fields:
  `let m = new Money(); m.amount = this.a; return m;` gives `{ amount: .a }`.
  One made with `new` and held in a variable in any other way, filtered,
  sorted, spread into a list, returned from a `flatMap`, read from or nested in
  another is rejected, and so is one a helper returns.
- **The class is the field's declared type,** which an object literal takes
  too. Any other class is rejected, a subclass included: the formula reads its
  class when the card's module loads, where `new` reads it when the field is
  computed, so in modules that import each other it may not be initialized yet.
  The declared type is read at load either way. A type declared through a thunk
  (`contains(() => Money)`) isn't, so it is rejected.
- **A path that returns nothing gives the field's empty value,** as card-api
  does for `undefined`: `{}`, an instance with no values, or `[]` for a
  `containsMany`. That covers `return;`, `return undefined`, the end of the
  body, a returned `list?.map(…)`, `filter`, `flatMap`, `flat`, `slice`, `sort`
  or `reverse` with no list, and a returned `find` that finds nothing, or finds a
  `null`. Any other returned `null` stays `null`, including the result of one of
  those calls that a variable held first, where card-api gives JavaScript's
  `undefined` the empty value.
- **A returned variable that may have no value is `unassigned-variable`,** as
  after `let main; for (…) if (…) main = price;`: the field is empty when
  nothing was assigned and `null` when a `null` was. `main ?? new Money()`
  translates. An item of the field's list may be `undefined`, since the list
  holds it and `null` alike.
- **A lookup that may find nothing needs a fallback,** as one that is converted
  does. As a value's field, `new Money({ amount: RATES[this.code] })` gives
  `undefined` for a code the table lacks, which the search doc leaves out,
  where it keeps a `null`. Returned as the field's value, it gives the empty
  value or a `null` the body chose. Both are `computed-member`, and
  `RATES[this.code] ?? 0` translates.
- **So does a helper that may return nothing,** as the field's value or in one:
  `new Money({ amount: known(this.n) })` is `missing-return`, and
  `known(this.n) ?? 0` translates.
- **The argument is nothing or an object literal,** with plain keys. `{ as }`
  sets the class's fields and ignores any other key.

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

| JavaScript                                                             | BXL                                                                                                                        |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `export const netOf = (amount, pct) => amount - (amount * pct) / 100;` | ``export const helper_netOf = jq`def helper_netOf($amount; $pct): js_sub($amount; js_div(js_mul($amount; $pct); 100));` `` |
| `return netOf(this.subtotal, 15);`                                     | ``bxl.with({ helper_netOf })(jq`helper_netOf(.subtotal; 15)`)``                                                            |

- **`helpers` holds every helper the formula reaches,** through other helpers
  too, because `bxl.with` puts nothing else in scope. `defined` is the module
  and the name, and `function` is the JavaScript binding it translates. A
  helper called only where JavaScript ignores the result, such as in an extra
  argument or a logging call, isn't in it, but still has to translate.
- **The `def` name, the export name and the `with` key are one name:**
  `helper_` and the function's own name, whatever name the caller imports it
  by. A default export with no name gives `helper_default`, and a character
  that BXL doesn't take in a name becomes `_`. The function keeps its name,
  because templates, other code and other realms may still call it. The prefix
  also keeps the helper clear of every jq keyword and BXL builtin. When the
  module already has something else by that name, a class expression's own name
  included, the helper is `helper_<name>_2`, and so on.
- **A BXL helper the module already exports under that name is used,** when it
  is exactly what the function translates to. A realm converted earlier
  therefore serves the realms that import it. One that differs, such as a
  helper written before the function was last edited, is left alone, and the
  function gets the next name.
- **An `export *` that may hold the name ends the search.** The last one that
  holds a name wins, as in the realm's loader, so one that can't be read, such
  as a package's, makes the call a `helper-call` rather than falling back to an
  earlier module's function.
- **A module's own `Math`, `Number` or `NaN` hides JavaScript's.** Using one is
  a `helper-call`, `callback-reference` or `free-variable`, unless it is a
  helper.
- **A helper stays in the module that declares its function,** exported and
  beside the function. In the card's own module it has to be above the card
  even when the function is below it: a `const` there isn't initialized when
  the card's class runs, so the parser rejects it as `with-not-literal` (ADR
  066 §1.8). The [codemod](../SKILL.md#the-codemod-core) places it.
- **Parameters are `$` parameters,** which hold a value, so an argument is
  evaluated once, as in JavaScript. A helper can't read the card: a card field
  reaches it only as an argument.
- **A literal default is written at the call that leaves the argument out.**
  An argument given for such a parameter must be one that can't be `null`.
- **A helper that can't be expressed rejects every body that reaches it,**
  with the helper's own reasons. Each has an `at` naming the module and
  function it sits in, and its span is an offset into that module's source. A
  helper reached twice reports its reasons once.

## Constants and lookup tables

`HelperTranslator` also finds the constants a body or a helper reads, in the
same modules and through the same imports as helpers. A constant is a binding
at the top level of a module that is never assigned again and holds a literal,
or an array or object of literals, nested to any depth. `+`, `-`, `*`, `/` and
`%` on literal numbers count as a literal when the result is finite, so
`const DAY_MS = 24 * 60 * 60 * 1000;` is written as `86400000`.

| JavaScript                                                                      | BXL                                                                                                                           |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `const RATE = 0.2;` … `return this.total * RATE;`                               | `js_mul(.total; 0.2)`                                                                                                         |
| `const LABELS = { open: 'Open' };` … `return LABELS[this.status] ?? 'Unknown';` | `{"open": "Open"} as $LABELS \| ((js_index($LABELS; .status)) as $value \| if $value == null then "Unknown" else $value end)` |

- **A literal is written where it is read,** so it also serves as the literal
  of a `===`, a `switch` case, a property key or a parameter default. A list
  or object is bound once, at the start of the formula or of the helper's
  `def`.
- **A computed key reads only a constant,** or a table of literals the body
  declares, because every value it can reach is then known. A computed key
  into a card's own value could name a method, or a field the resolver can't
  check, so it is `computed-member`.
- **A key that may be `null` can't look in a table with a `null` or
  `undefined` key.** JavaScript turns the two into different names, and BXL
  holds both as `null`. `this.x ?? ''` translates.
- **A table is a constant only when every use of it is a known read.** `const`
  doesn't stop code from changing what a table holds, so `isTableOnlyRead`
  (`constants.ts`) goes through each place the declaring module, and each
  module it is imported through, names the table. `HelperTranslator` checks the
  modules it is given as `others` too, as `convertRealm` does with its realm's. Property reads,
  comparisons, copies, `Object.keys`, `values` and `entries`, `for…of`, and
  methods such as `map`, `find` and `join` are reads. Any other use, such as
  passing the table to a function, returning it, storing it or naming it in a
  template, makes it a `free-variable`, whether or not it changes the table.
  The reason's `changedAt` lists those uses.
  A primitive, or a table's property that holds one, can be used in any way.
- **A lookup that may find nothing translates only where `null` does the
  same.** JavaScript gives `undefined` for a key the table lacks, and BXL
  gives `null`. `??`, `||`, `&&`, a truthiness test, `===` with a literal,
  `== null`, `join` and returning the value treat the two alike. Arithmetic,
  `<`, string building, `String()`, `Number()` and `Math` don't, and neither
  may a helper it is passed to, alone or in a list, so there the lookup is a `computed-member`
  until it has a fallback. `Held` (`translate.ts`) carries what is known of a
  value through names, conditions, list items and what a helper returns. A
  variable that is assigned again, or that a loop changes, may hold any of the
  values it was given, so one assigned a lookup needs the fallback where it is
  converted, and an item pushed to a list may be missing wherever that list's
  items are read.
  `find` on a constant list may find nothing, so it is such a lookup too, and
  so is a key in a `sort` comparator.
- **A name in a list pattern may be past the end of the list,** so it is such a
  lookup too, unless the list is a constant or an array literal that is long
  enough. Each name reads
  `js_index` on `js_spread` of the value, which gives a string's characters and
  is an error for `null`, as in JavaScript. Where the list's items are never
  `null`, as with `split` and `map(Number)`, a `null` can only be a name past the
  end, so arithmetic, `<`, `Number()`, `Math` and dates get the `NaN` that
  JavaScript gives. `+` does only when its other side is known to be a number,
  since it may join text: `m + Number(this.n)` translates, and `m + this.n` is a
  `computed-member`. Text still needs a fallback, and so does any conversion of
  an item of a list the card holds, whose `null` may be stored. A property of a
  name, such as `first.name`, needs none, since JavaScript throws where `first`
  is missing, but `first?.name` does.
- **A list of lookups that may find nothing can't be sorted.** JavaScript puts
  an `undefined` element last without comparing it, and BXL holds it as `null`.

## Reason codes

What the codemod tells a card's author about each code is in
`TRANSLATOR_MESSAGES` in `runtime-common/codemod/reason-messages.ts`: what the
code does now and what to write instead. A new code needs a message there, and
type checking and `realm-server/tests/comment-module-test.ts` fail without one.
A message is for someone who doesn't know the translator, and has to stay true
as the translator learns more forms, so it doesn't list the methods or globals
that are missing. When a code's meaning widens or narrows, read its message
again.

| Code                           | The body…                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Path to translating it                                                                                                                                                      |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parse-error`                  | doesn't parse as a function                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Fix the source                                                                                                                                                              |
| `not-a-function`               | isn't a function, arrow function or method, such as a reference to a function defined elsewhere                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Inline the body, or make it a BXL helper                                                                                                                                    |
| `async-or-generator`           | is `async` or a generator, or has a callback that is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | None: a computed value is synchronous                                                                                                                                       |
| `has-parameters`               | declares parameters (a TypeScript `this:` annotation isn't one)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Remove them; `computeVia` receives none                                                                                                                                     |
| `this-escape`                  | uses `this` other than to read a field or `this.constructor.displayName`: alone, passed on, its class any other way, a private name, or where `this` isn't the card: in an arrow `computeVia` or a `function` callback                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Read `this.constructor.displayName` directly, not through a constant. For `this[realmInfo]`, link to the realm's config with `ownRealm`; the rest are rewrites              |
| `computed-member`              | reads a computed key from a value that isn't a constant or a lookup table of literals; reads a key that may be `null` from a table that has a `null` or `undefined` key; or converts a lookup that may have found nothing, or a name in a list pattern that may be past the end of the list, as arithmetic and string building do                                                                                                                                                                                                                                                                                                                                                                        | Look it up in a table of literals, and give the key or the result a fallback                                                                                                |
| `builtin-property`             | reads a JavaScript builtin property such as `.constructor`, or one a constant inherits, such as `.toString`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | A new mapping, when the backlog shows it is worth one                                                                                                                       |
| `method-call`                  | calls a method the translator doesn't map on a value: `toPrecision`, `findIndex`, `localeCompare` outside a comparator; calls one without an argument it needs; or calls one with `?.()`, which asks whether the value has the method                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | A new mapping, when the backlog shows it is worth one                                                                                                                       |
| `helper-call`                  | calls a function the author wrote that can't be read as a helper: one from a package or the host, one that another function built, one held by an object, or a method of the card or another class                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Make it a function at the top level of a realm module                                                                                                                       |
| `recursive-helper`             | reaches a helper that calls itself, directly or through others                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | A list `map`, `filter` or `reduce`                                                                                                                                          |
| `helper-name-conflict`         | reaches two helpers of one name in different modules, and `bxl.with` takes one for each name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Rename one                                                                                                                                                                  |
| `nullable-argument`            | gives a parameter that has a default, of a helper or of a method, a value that may be `null` or `undefined`: the end of `slice`, `substring` or `endsWith`, the separator or limit of `split`, the fill of `padStart`, the depth of `flat`. JavaScript uses the default only for `undefined`, and BXL holds both as `null`. So is `isNaN` of one, which is true for `undefined` and false for `null`, and `isNaN` or `Number.isNaN` of a number or date converted from one, such as `isNaN(new Date(this.due).getTime())`. A helper's parameter or result, and a `reduce` accumulator, always count as one. A variable, or an item of a list, counts when any value the body gave it does, in a loop too | Give it a fallback before it is converted: `Number(this.n ?? 0)`                                                                                                            |
| `missing-argument`             | calls a helper with a parameter left `undefined`, by leaving the argument out or passing `undefined`, and the helper does more with it than `??`, `\|\|`, a condition or a comparison with a literal. JavaScript gives `NaN` or "undefined" there for every card                                                                                                                                                                                                                                                                                                                                                                                                                                         | Pass the argument, or give the parameter a literal default or a `??` in the helper                                                                                          |
| `missing-return`               | uses the result of a helper that returns nothing, or `undefined`, on some path, for more than `??`, `\|\|`, a condition, a comparison with a literal or the field's own value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Return a value on every path, or give the result a fallback: `bonus(this.n) ?? 0`                                                                                           |
| `parameter-default`            | reaches a helper with a parameter default that is neither a literal nor a constant that holds one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Apply the default in the body with `??`                                                                                                                                     |
| `unsupported-builtin`          | uses a JavaScript global the translator doesn't map: `Math.hypot`, `parseInt`, `JSON`, `Object.keys`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | A new mapping, when the backlog shows it is worth one                                                                                                                       |
| `free-variable`                | reads an identifier that is neither a local variable nor a module constant made of literals, such as one built by a call, reassigned, changed or from a package, or reads a name of its own before its declaration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Inline the value, or write the constant out as literals                                                                                                                     |
| `reads-clock`                  | reads the current time: `new Date()`, `Date.now()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | None by design: move it to a template                                                                                                                                       |
| `reads-zone-or-locale`         | reads the time zone or locale of the browser or process it runs in: `getFullYear`, `getMonth` and the other local getters, `toLocaleDateString`, `toLocaleString` other than `toLocaleString('en-US')`, `new Date(year, month, day)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Use the `getUTC…` methods, `toISOString` or `Date.UTC`, or move the formatting to a template. `formatNumber(n)` and `formatNumber(n; decimals)` format a number for `en-US` |
| `reads-random`                 | reads `Math.random()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | None by design: store the value                                                                                                                                             |
| `array-literal`                | builds an array with a hole                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Write `null`                                                                                                                                                                |
| `object-literal`               | builds an object that isn't the field's value, or one with a spread, a computed key or a method; see [Compound values](#compound-values)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | A rewrite                                                                                                                                                                   |
| `regex-literal`                | uses a regular expression                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | A new mapping, when the backlog shows it is worth one                                                                                                                       |
| `unsupported-literal`          | uses a bigint literal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | A rewrite                                                                                                                                                                   |
| `loose-equality`               | uses `==` or `!=` with something other than `null` or `undefined`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Use `===` against a literal                                                                                                                                                 |
| `equality-without-literal`     | compares two values, neither a literal nor a constant that holds one, with `===`, `!==` or a `switch` case, that may both be objects, which JavaScript compares by identity, or may both be empty                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Make one side always text or a number, never empty, with a fallback the other side never holds: `(RANK[k] ?? -1) === this.n`, where `n` is never negative                   |
| `strict-nullish-equality`      | compares with `null` or `undefined` using `===`, `!==` or a `switch`, as its value or a case, or looks for one with `includes` or `indexOf`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Use `== null`: JavaScript tells an omitted field from a stored `null`, and BXL holds both as `null`                                                                         |
| `unsupported-operator`         | uses `in`, `void`, unary `+`, `**`, a bitwise operator, the comma operator, `instanceof` a class other than JavaScript's `Date`, or `typeof` other than in a test that translates; see [Type tests](#type-tests). Unary `+` throws on a bigint where `js_number` converts it, and `**` takes two bigints where `js_pow` refuses them                                                                                                                                                                                                                                                                                                                                                                     | For `typeof x !== 'undefined'`, `x != null`, which is false for a stored `null` where the `typeof` test is true; otherwise a rewrite                                        |
| `new-expression`               | constructs an object with `new`, other than a `Date`, that isn't the field's value or isn't of its declared type; see [Compound values](#compound-values)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Return it from the body itself; URL patterns                                                                                                                                |
| `callback`                     | defines a function other than an inline callback of `forEach` or a list method the translator maps, such as a nested helper or the callback of a method it doesn't map                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Inline it, or make it a BXL helper                                                                                                                                          |
| `callback-reference`           | passes a list method such as `map`, `find` or `sort` a function that is neither inline nor a helper: a local variable, a method, or a call's result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Write the callback inline, or make it a helper                                                                                                                              |
| `comparator`                   | gives `sort` a comparator that isn't a plain comparison of the same thing from each element; see [Sorting](#sorting)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Write it as one of the forms that translate                                                                                                                                 |
| `reduce-without-initial-value` | calls `reduce` without an initial value, which throws on an empty list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Pass the initial value                                                                                                                                                      |
| `nullable-separator`           | gives `join` a separator that may be `null` or `undefined`: JavaScript joins with "null" for one and a comma for the other, and BXL holds both as `null`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Give it a fallback: `separator ?? ','`                                                                                                                                      |
| `unassigned-variable`          | converts a variable that may not have been assigned yet, or another `undefined` the body gives, to text or a number, puts it in a list, passes it as `reduce`'s initial value, or returns it from a callback whose value isn't only tested, where JavaScript has `undefined` and BXL has `null`                                                                                                                                                                                                                                                                                                                                                                                                          | Give it a first value, such as `let total = 0`                                                                                                                              |
| `mutation`                     | assigns to a constant, or to a property other than one of a compound value it fills in and returns, changes a variable from inside a callback other than `forEach`'s, deletes, pushes to a list something else may hold, sorts or reverses in place a list it didn't just build, such as `this.items.sort()` or a local variable, uses `++` or `--` on a value that may not be a number, or declares a `var` inside a block, which assigns to the function's `var` of that name; see [Loops](#loops-and-variables-that-change)                                                                                                                                                                           | Rewrite as constants, or a list `reduce`; copy a list before sorting or reversing it: `[...list].sort()`                                                                    |
| `loop`                         | has a loop other than `for…of` or `forEach`, leaves one early with `return` or `break`, or uses `break` or a labeled `continue` elsewhere than at the end of a `switch` case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | A list `map`, `filter` or `reduce`                                                                                                                                          |
| `try-catch`                    | has a `finally` or a `catch` that does more than return a value, or a `try` block that can throw and either wouldn't give `null` there or has a `catch` that returns something other than text or `null`; see [`try` and `catch`](#try-and-catch)                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Drop the `try`: the Node indexer turns an evaluation error into `null`, so a fallback the `catch` returned becomes a blank field                                            |
| `throw`                        | throws                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | None: a formula can't raise an error                                                                                                                                        |
| `destructuring`                | destructures with defaults, rest, nesting or computed keys, has a callback or helper parameter that is a rest parameter, or has a callback parameter with a default                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | A rewrite                                                                                                                                                                   |
| `unsupported-statement`        | holds a statement the translator doesn't map, such as a labeled statement or a `switch` case that falls through into the next                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | A rewrite                                                                                                                                                                   |
| `unsupported-expression`       | holds an expression the translator doesn't map: `await`, a spread argument other than to `Math.max` or `Math.min`, a tagged template                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | A rewrite                                                                                                                                                                   |
| `too-large`                    | translates past 50,000 characters, from branches that each repeat the statements after them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | A rewrite with fewer fall-through branches                                                                                                                                  |

## Where a translation can still differ

These come from BXL's data model. Row parity shows one only when an indexed card
has the value that causes it:

- **`undefined` reads as `null`.** A field the card's JSON omits is
  `undefined` to the JavaScript and `null` to BXL, so `price + tax` with `tax`
  omitted gives `price` where JavaScript gives `NaN`, and `String(x)` gives
  `"null"` where it gave `"undefined"`.
  The codemod's report lists the converted fields where that changes a date, a
  number, a comparison, a sort or text and no guard prevents it, as
  `differsWhenEmpty`. It also lists the list, compound and boolean fields
  that become `null` in place of their empty value.
- **So does an `undefined` an inline callback gives by returning nothing** on
  some path, as in `list.map((x) => { if (x.ok) return x.n; })`: adding to one
  of those items gives `NaN` in JavaScript and a number in BXL. The report lists
  it in `differsWhenEmpty` too, unless a guard such as `?? 0` prevents it. Any other
  `undefined` the code makes is rejected where it could tell `undefined` from
  `null`, as `unassigned-variable`, `missing-argument` or `missing-return` (ADR
  069 §1.2).
- **An empty search argument looks for "null", not "undefined".** With `term`
  omitted, `this.title.includes(this.term)` on "null and void" is `false` in
  JavaScript and `true` in BXL. `startsWith`, `endsWith`, `indexOf` and the text
  `replace` looks for do the same. They differ only when the text holds one of
  those words, or part of one, so `differsWhenEmpty` leaves them out.
- **A read after a write, in the same microtask, gives the old value.** A
  formula keeps its result for a card until the current microtask ends, so code
  that reads a computed field, writes a field it depends on and reads it again
  without an `await` gets the first result, where JavaScript works out the new
  one. Indexing doesn't write to a card, so row parity never shows this. Look
  for it in the card's actions and components. `await Promise.resolve()` before
  the second read gives the new value, and so does
  `expression(…, { memoize: false })`, which works the field out on every read.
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
  first, as most surveyed bodies have, avoids it. Returned as a list or a
  compound value, `this.vendor?.price` with `vendor` empty leaves the field
  `null` where JavaScript gives it an empty value.
- **A card already on the path reads as `{ id }`.** The card input clips a
  cycle where the card reappears, so `this.manager.reports[0].name` reads
  `null` when that report is the card itself, where JavaScript gives its
  name.
- **A date in a string has the host's time zone.** A template literal, `+` or
  `join` over a `DateField` value gives JavaScript's text for a date, such as
  `Wed Dec 30 2026 00:00:00 GMT+0000 (Coordinated Universal Time)`. The index
  holds it in UTC, and a viewer's browser computes it in its own zone, as with
  the JavaScript body.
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
- **`sort` treats an `undefined` element as `null`.** JavaScript puts one last
  without comparing it, whether or not there is a comparator. BXL sorts it as
  the text "null", or gives it to the comparator. A missing key is `null` too,
  which subtracts as `0` where `undefined` gives `NaN`.
- **`sort` works out every key.** JavaScript doesn't call a comparator for
  fewer than two elements, and reads what follows `||` only when what precedes
  it finds no difference. A key that fails on an element, such as
  `a.s.trim()` with a number in `s`, fails the sort in BXL even then.
- **`localeCompare` compares as `en-US` does,** wherever it runs. JavaScript
  uses the browser's own language.
- **`indexOf` on a list is an error in the same two cases as `includes`:**
  looking for an object where the list holds one, and for an empty field where
  it holds `null`.
- **A string method on another kind of value is an error,** as it is in
  JavaScript: `this.count.trim()` with a number in `count`.
- **A value of the wrong kind can convert differently.** Reading `.name` from
  a string, a number or an array, or `['0']` from an array, gives a value or
  `undefined` in JavaScript and an evaluation error in BXL. `map`, `filter`,
  `reduce`, `find`, `some`, `every` or `flatMap` on an object throws in JavaScript, and in BXL runs over the
  object's values: `this.o.map((x) => x)` with `o` holding `{ z: 1 }` gives
  `[1]`. A typed field holds the kind its type says, so this takes a field
  whose value doesn't match its type.
- **A lookup by an inherited name gives `null`.** With `status` of
  `'toString'`, `LABELS[this.status]` finds a function in JavaScript, which no
  field can hold, and reads `null` in BXL. A test and a fallback differ too:
  `LABELS[this.status] ? 'yes' : 'no'` is `'yes'` in JavaScript and `'no'` in
  BXL, and `LABELS[this.status] ?? '-'` with `status` of `'__proto__'` is an
  object in JavaScript and `'-'` in BXL.
- **A change made by a module off the import chain isn't seen.** The check
  reads the module that declares a table and the ones the body imports it
  through, and any given to `HelperTranslator` as `others`. When another module
  imports the table and changes it, the formula keeps the values the table was
  declared with. Row parity catches it while the field is still JavaScript, when
  an indexed card's value differs. Once the codemod has written the formula it
  can't, since both producers run the same formula.
- **A chain of helpers has a depth limit.** An evaluation stops with an error
  when helper calls nest more than 50 deep.
- **A long list can pass the evaluator's step limit.** An evaluation stops
  with an error after 250,000 steps by default, where JavaScript gives a
  value. A `reduce` or a loop that sums a list reaches it at around ten thousand
  items, and a loop with a guard and two variables at around five thousand.
  A callback that goes through the whole list again for each item reaches it
  at around a hundred.
- **An object literal for a compound field starts to work.** JavaScript gives
  the field a plain object, which card-api can't serialize, so indexing the
  card fails. The translation gives an instance of the field's type.
- **A `null` list inside a compound value becomes `[]`.** `{ as }` gives `[]` for a
  `containsMany` that is given `null`, where JavaScript keeps the `null`. The
  search doc is the same, and the serialized value isn't. Where the list is
  `undefined`, as `tags` is in `new Money({ tags: this.vendor?.tags })` with
  `vendor` empty, card-api can't serialize the JavaScript's value, so indexing
  the card fails. The translation gives `[]`.
- **Any other field of a compound value holds `null` where JavaScript's holds
  `undefined`,** as `amount` does in `new Money({ amount: this.vendor?.amount })`
  with `vendor` empty. The serialized value is the same. So is the search doc for
  a number or a date, but for a string it holds `null` where JavaScript's leaves
  the key out. A computed field of the compound value that reads `amount`
  coerces a `null`, as above.
- **A field class's own constructor isn't given the values.** `{ as }` makes
  the instance with no arguments and then sets its fields, so a constructor
  that changes what it is passed has nothing to change.
- **A card's value of the wrong class becomes one of the declared type.**
  card-api doesn't check what a `computeVia` returns, so
  `this.price ?? new Fee(…)` for a `contains(Fee)` may give a `Money`. `{ as }`
  copies it into a `Fee`.
- **The translator doesn't know the card's fields.** `this.anything` reads
  `.anything`, and the resolver checks each read against the definition. A name
  no class of the type declares reads as `null`. The resolver rejects the
  definition with `reads-getter` when the name is a getter, a method or a plain
  property, and with `converts-undeclared` when the body converts an undeclared
  name to text, a number or a date. When a class may have a field the parser
  couldn't read, the read is tainted and the field isn't indexed.
