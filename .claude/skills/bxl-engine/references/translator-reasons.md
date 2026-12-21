# computeVia translator: reason codes

The translator (`packages/runtime-common/translator/`) turns a JavaScript
`computeVia` body into a BXL formula, or rejects it with every reason it
finds. Each reason is a stable code from `reasons.ts`; the shadow's backlog
groups definitions by it, and the codemod writes it into the comment it leaves
on a body it couldn't convert. A code is never renamed or reused. A new one is
added to `reasons.ts`, given a fixture in
`runtime-common/tests/computed-translator-test.ts` (a test fails when a code
has none), and listed here.

```ts
import { translateComputeVia } from '@cardstack/runtime-common/translator/translate';

translateComputeVia(source);
// { status: 'translated', formula: { mode: 'jq', source: '…' } }
// { status: 'rejected', reasons: [{ code: 'helper-call', span: { start, end } }, …] }
```

`source` is the text of the `computeVia` value, a function expression, an
arrow function or a method, TypeScript included. Spans are UTF-16 offsets into
that text, so a caller holding the module IR's span adds its `start`.

The reasons come in source order, and a rejected node's children are still
checked, so `` `${formatDate(this.d)}` `` reports `template-literal` and then
`helper-call`: the backlog sees everything a body needs, not only its
outermost construct. A loop's own variable and `break` add no reason, and
neither does the body of a function the body defines, which is already a
`callback`.

## What translates

Field reads through `this`, optional chaining and literal indexes; local
`const`s, `let`s that are never reassigned, and `var`s declared at the top
of the function; object destructuring of `this` or a value; `??`, `&&`,
`||`, `!` and ternaries; `if` chains, including branches that fall through
to the statements after them; `switch` over literal cases; `+ - * / %` and
unary `-`; `< > <= >=`; `===` and `!==` against a literal; `== null` and
`!= null`; `Number()`, `String()`, `Boolean()`, and `Math.round`, `floor`,
`ceil`, `abs`, `pow`, `max` and `min`. `console` calls and TypeScript type
declarations are dropped.

The output is plain jq, so a field name never resolves against a label, and
JavaScript's coercions come from the js-semantics builtins: `js_truthy` for
every condition, `js_add`, `js_sub`, `js_mul`, `js_div`, `js_mod` and
`js_neg` for arithmetic, `js_lt` and `js_le` for comparisons, `js_number`
and `js_string` for `Number()` and `String()`, and `js_round`, `js_floor`,
`js_ceil`, `js_abs`, `js_pow`, `js_max` and `js_min` for `Math`. `Math.max`
and `Math.min` with more than two arguments reduce pairwise. A numeric index
reads through `js_index`, since jq refuses to index a string where
JavaScript gives a character, so `this.firstName?.[0]` gives an initial.

## Reason codes

| Code                       | The body…                                                                                                                                                                                                                | Path to translating it                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `parse-error`              | doesn't parse as a function                                                                                                                                                                                              | Fix the source                                                                                                                   |
| `not-a-function`           | isn't a function, arrow function or method, such as a reference to a function defined elsewhere                                                                                                                          | Inline the body, or make it a BXL helper                                                                                         |
| `async-or-generator`       | is `async` or a generator                                                                                                                                                                                                | None: a computed value is synchronous                                                                                            |
| `has-parameters`           | declares parameters (a TypeScript `this:` annotation isn't one)                                                                                                                                                          | Remove them; `computeVia` receives none                                                                                          |
| `this-escape`              | uses `this` other than to read a field: alone, passed on, through `this.constructor`, a private name, or in an arrow function, where `this` isn't the card                                                               | `this.constructor.displayName` is `cardDisplayName`; the rest are rewrites                                                       |
| `computed-member`          | reads a key computed from anything but a string or non-negative integer literal                                                                                                                                          | A rewrite                                                                                                                        |
| `builtin-property`         | reads a JavaScript builtin property such as `.length`                                                                                                                                                                    | String and list patterns                                                                                                         |
| `method-call`              | calls a method on a value: `toFixed`, `trim`, `map`, `filter`, `slice`                                                                                                                                                   | String and list patterns                                                                                                         |
| `helper-call`              | calls a function the author wrote: a module function, an import, or a method of the card or another class                                                                                                                | The helper becomes an exported BXL `def` passed with `bxl.with`                                                                  |
| `unsupported-builtin`      | uses a JavaScript global the translator doesn't map: `Math.trunc`, `parseFloat`, `JSON`, `Object.keys`                                                                                                                   | A new mapping, when the backlog shows it is worth one                                                                            |
| `free-variable`            | reads an identifier that isn't a local constant, such as a module constant or an import, or reads a block's `let` or `const` before its declaration                                                                      | Inline the value                                                                                                                 |
| `reads-clock`              | reads the current time: `new Date()`, `Date.now()`                                                                                                                                                                       | None by design: move it to a template                                                                                            |
| `reads-random`             | reads `Math.random()`                                                                                                                                                                                                    | None by design: store the value                                                                                                  |
| `template-literal`         | interpolates values into a template literal                                                                                                                                                                              | String patterns                                                                                                                  |
| `array-literal`            | builds an array                                                                                                                                                                                                          | List patterns                                                                                                                    |
| `object-literal`           | builds an object                                                                                                                                                                                                         | `bxl(…, { as })` compound values                                                                                                 |
| `regex-literal`            | uses a regular expression                                                                                                                                                                                                | String patterns                                                                                                                  |
| `unsupported-literal`      | uses a bigint literal                                                                                                                                                                                                    | A rewrite                                                                                                                        |
| `loose-equality`           | uses `==` or `!=` with something other than `null` or `undefined`                                                                                                                                                        | Use `===` against a literal                                                                                                      |
| `equality-without-literal` | compares two non-literals with `===`, `!==` or a `switch`, which JavaScript compares by identity when they are objects                                                                                                   | A rewrite                                                                                                                        |
| `strict-nullish-equality`  | compares with `null` or `undefined` using `===`, `!==` or a `switch` case                                                                                                                                                | Use `== null`: JavaScript tells an omitted field from a stored `null`, and BXL holds both as `null`                              |
| `unsupported-operator`     | uses `typeof`, `instanceof`, `in`, `void`, unary `+`, `**`, a bitwise operator or the comma operator. Unary `+` throws on a bigint where `js_number` converts it, and `**` takes two bigints where `js_pow` refuses them | A rewrite                                                                                                                        |
| `new-expression`           | constructs an object with `new`, other than `new Date()`                                                                                                                                                                 | Date and URL patterns                                                                                                            |
| `callback`                 | defines a function, such as a callback or a nested helper                                                                                                                                                                | List patterns, or a BXL helper                                                                                                   |
| `mutation`                 | assigns, increments, decrements or deletes, or declares a `var` inside a block, which assigns to the function's `var` of that name                                                                                       | Rewrite as constants, or a list `reduce`                                                                                         |
| `loop`                     | loops, or uses `break` or `continue` anywhere but at the end of a `switch` case                                                                                                                                          | A list `map`, `filter` or `reduce`                                                                                               |
| `try-catch`                | uses `try`                                                                                                                                                                                                               | Drop the `try`: the Node indexer turns an evaluation error into `null`, so a fallback the `catch` returned becomes a blank field |
| `throw`                    | throws                                                                                                                                                                                                                   | None: a formula can't raise an error                                                                                             |
| `destructuring`            | destructures with defaults, rest, nesting or computed keys                                                                                                                                                               | A rewrite                                                                                                                        |
| `unsupported-statement`    | holds a statement the translator doesn't map, such as a labeled statement or a `switch` case that falls through into the next                                                                                            | A rewrite                                                                                                                        |
| `unsupported-expression`   | holds an expression the translator doesn't map: `await`, a spread, a tagged template                                                                                                                                     | A rewrite                                                                                                                        |
| `too-large`                | translates past 50,000 characters, from branches that each repeat the statements after them                                                                                                                              | A rewrite with fewer fall-through branches                                                                                       |

## Where a translation can still differ

These come from BXL's data model, not from the translator, and row parity
will show them if they matter:

- **`undefined` reads as `null`.** A field the card's JSON omits is
  `undefined` to the JavaScript and `null` to BXL, so `price + tax` with `tax`
  omitted gives `price` where JavaScript gives `NaN`, and `String(x)` gives
  `"null"` where it gave `"undefined"`.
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
- **A property of the wrong kind of value is an error.** Reading `.name` from
  a string, a number or an array, or `['0']` from an array, gives a value or
  `undefined` in JavaScript and an evaluation error in BXL. A typed field
  holds the kind its type says, so this takes a field whose value doesn't
  match its type.
- **The translator doesn't know the card's fields.** `this.anything` reads
  `.anything`; the resolver checks each read against the definition and marks
  a read it can't resolve as tainted.
