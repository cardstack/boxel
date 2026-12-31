// The reasons the computeVia translator rejects a body. Each code is a stable
// string: the shadow's backlog groups by it, and the codemod writes it into
// the comment it leaves on a body it can't convert. Add a code with a fixture
// in `tests/computed-translator-test.ts` and an entry in the bxl-engine
// skill's translator-reasons reference; never rename or reuse one.
export const TRANSLATOR_REASONS = {
  'parse-error': 'The source is not a function expression that parses.',
  'not-a-function':
    'The computeVia value is not a function, arrow function or method.',
  'async-or-generator':
    'The function, or a callback in it, is async or a generator.',
  'has-parameters':
    'The function declares parameters; a computeVia receives none.',
  'this-escape':
    'The body uses `this` other than to read a field or, directly, `this.constructor.displayName`: alone, passed along, through any other use of `this.constructor`, or in a function whose `this` is not the card.',
  'computed-member':
    "A property is read with a computed key from a value that is not a constant or a lookup table of literals, the key may be `null` and the table has a 'null' or 'undefined' key, or a lookup that may find nothing, or a name in a list pattern that may be past the end of the list, is used where `undefined` and `null` convert differently; `TABLE[key] ?? fallback` translates.",
  'builtin-property':
    'A JavaScript builtin property such as `constructor` is read from a value, or an inherited one such as `toString` from a constant.',
  'method-call':
    'A method the translator does not map is called on a value, such as `toPrecision` or `findIndex`.',
  'helper-call':
    'A function the author wrote is called that the translator cannot read as a helper: one from a package or the host, a function another function built, or a method of the card or another class.',
  'recursive-helper': 'A helper calls itself, directly or through others.',
  'helper-name-conflict':
    'The body reaches two helpers of the same name in different modules, and `bxl.with` takes one helper for each name.',
  'nullable-argument':
    'A parameter with a default, of a helper or of a method such as `slice`, or the parameter of `isNaN` or `Number.isNaN`, is given a value that may be `null` or `undefined`, or for the last two is converted from one, which JavaScript tells apart and BXL does not; `value ?? fallback` translates.',
  'missing-argument':
    'A helper is called with a parameter left `undefined`, and does more with it than `??`, `||`, a condition or a comparison with a literal, where JavaScript tells `undefined` from `null` and BXL does not.',
  'missing-return':
    'The result of a helper that returns nothing, or `undefined`, on some path is used where JavaScript tells `undefined` from `null` and BXL does not; `?? fallback` translates.',
  'parameter-default':
    'The default of a helper parameter is neither a literal nor a constant that holds one.',
  'unsupported-builtin':
    'A JavaScript global the translator does not map is used, such as `Math.hypot`, `parseInt` or `JSON`.',
  'free-variable':
    'An identifier is read that is neither a local variable nor a module constant made of literals, such as a constant built by a call, a table used for more than reading it or an import from a package, or a variable is read before its declaration.',
  'unassigned-variable':
    'A variable that may not have been assigned yet, or another `undefined` the body gives, is converted to text or a number, put in a list, passed as the initial value of `reduce`, or returned from a callback whose value is not only tested, where JavaScript has `undefined` and BXL has `null`.',
  'reads-clock':
    'The body reads the current time (`new Date()`, `Date.now()`).',
  'reads-zone-or-locale':
    'The body reads a date in the time zone of the browser or process it runs in, or formats a value for its locale, such as `getFullYear`, `toLocaleDateString` or `new Date(year, month, day)`; the `getUTC…` methods and `toISOString` translate, and so does `toLocaleString("en-US")` on a number.',
  'reads-random': 'The body reads a random value (`Math.random()`).',
  'array-literal': 'An array literal has a hole.',
  'object-literal':
    'The body builds an object other than the value of its field, or one that a formula cannot build, such as one with a spread or a computed key.',
  'regex-literal': 'The body uses a regular expression.',
  'unsupported-literal': 'The body uses a bigint literal.',
  'loose-equality':
    '`==` or `!=` compares with something other than `null` or `undefined`.',
  'equality-without-literal':
    '`===`, `!==` or a `switch` case compares two non-literals that may both be objects, which JavaScript compares by identity, or may both be empty, which JavaScript may hold as `null` on one side and `undefined` on the other.',
  'strict-nullish-equality':
    '`===`, `!==` or a `switch` case compares with `null` or `undefined`, or `includes` or `indexOf` looks for one, which JavaScript tells apart and BXL does not; `== null` translates.',
  'unsupported-operator':
    "An operator the translator does not map: `in`, `void`, unary `+`, `**`, a bitwise operator, the comma operator, `instanceof` a class other than JavaScript's `Date`, or `typeof` other than compared by `===` or `!==` with 'string', 'number', 'boolean' or 'bigint'.",
  'new-expression':
    'The body constructs an object with `new` other than the value of its field, or of a class other than the type its field declares.',
  callback:
    'The body defines a function other than an inline callback of a list method the translator maps, such as a nested helper.',
  'callback-reference':
    'A list method such as `map` or `find` is passed a function that is neither written inline nor a helper the translator can read.',
  comparator:
    '`sort` is given a comparator other than a plain comparison of the same thing from each element: `a.n - b.n`, `a.name.localeCompare(b.name)`, or `<` and `>` giving a negative number, a positive one and `0`, joined with `||`. Each side can be a variable the comparator declares first.',
  'reduce-without-initial-value':
    '`reduce` is called without an initial value, so JavaScript throws on an empty list.',
  'nullable-separator':
    "`join` is given a separator that may be `null` or `undefined`, which JavaScript tells apart and BXL does not; `separator ?? ','` translates.",
  mutation:
    "The body changes something other than a variable of its own: it assigns to a constant, to a variable from inside a callback, or to a property other than one of a compound value it fills in and returns, deletes, pushes to a list something else may hold, sorts or reverses in place a list it didn't just build, or declares a `var` inside a block. `++` and `--` on a value that may not be a number count too. `[...list].sort()` and `[...list].reverse()` translate.",
  loop: 'The body has a loop other than `for…of` or `forEach`, or leaves one early with `return` or `break`, or uses `break` or a labeled `continue` elsewhere than at the end of a `switch` case.',
  'try-catch':
    'A `try` has a `finally` or a `catch` that does more than return a value, or its block can throw and either would not give `null` there or the `catch` returns something other than text or `null`.',
  throw: 'The body throws.',
  destructuring:
    'A destructuring pattern uses defaults, rest, nesting or computed keys, or a parameter of a callback or helper is a rest parameter, or a callback parameter has a default.',
  'unsupported-statement':
    'A statement the translator does not map, such as a labeled statement or a `switch` case that falls through into the next.',
  'unsupported-expression':
    'An expression the translator does not map, such as `await`, a tagged template, or a spread argument to anything but `Math.max` and `Math.min`.',
  'too-large':
    'The translation grows past the size limit, from branches that each repeat the statements after them.',
} as const;

export type TranslatorReasonCode = keyof typeof TRANSLATOR_REASONS;
