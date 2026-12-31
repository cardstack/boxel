import type { BxlFormulaViolationCode } from '@cardstack/bxl';

import type { resolverReasons } from '../definition-resolver/types.ts';
import type { UnreadReason } from '../module-ir/types.ts';
import type { TranslatorReasonCode } from '../translator/reasons.ts';

// The codes of the supported syntax, each with an entry of its own in the
// authoring reference (ADR 066 §1.9).
type SyntaxReasonCode =
  | UnreadReason
  | (typeof resolverReasons)[number]
  | BxlFormulaViolationCode;

// Every code the parser, the resolver and the translator give, those
// `convertModules` leaves a field with that only the card's author can fix,
// and `table-changed`, for code that may change a table a field reads.
export type ReasonCode =
  | SyntaxReasonCode
  | TranslatorReasonCode
  | 'import-cycle'
  | 'class-name-hidden'
  | 'reads-getter'
  | 'table-changed';

const REFERENCE =
  'https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md';

// What the comment the codemod leaves for a reason says: what the code below
// it does now, and what to write instead. They are for the author of a card
// and their agent, who don't know the codemod. The type fails when a code has
// no message. A message can't hold the end of a block comment.
const SYNTAX_MESSAGES: Record<SyntaxReasonCode, string> = {
  'non-literal-extends':
    "This class extends a call or another expression. Extend a class by its name instead: write what the call adds as a class of its own, or put those fields in a FieldDef and contain it. An enumField's first argument follows the same rule.",
  'class-factory':
    "This definition, its parent or a field's type isn't declared as a card or field class: a function builds it, it is a class expression, or it extends no card or field class. Call enumField directly if that is what the function does. Otherwise declare the class: `export class Name extends FieldDef { … }`.",
  'field-initializer':
    'This field is set to something other than a field call. Write the call to contains, containsMany, linksTo or linksToMany here.',
  'non-reference-type':
    "This field's type is an expression. Import the class and use its own name, call enumField here for a choice between values, or write `() => Name` for a link to a class declared later.",
  'js-compute':
    'This computed field runs JavaScript. Write its value as a BXL formula, as in ``computeVia: bxl`Price * Quantity` ``. If the value is only shown, never searched or read by another field, compute it in a getter or a template instead.',
  'bxl-interpolation':
    "This formula is built from JavaScript values, with `${…}` or `+`. Write the values into the formula. To share one between formulas, put it in a BXL helper. BXL's own `\\(…)` is fine.",
  'bxl-string-form':
    "This formula is a plain string, is kept in a constant, or uses the older `expression` or `expr`. Write it here as a tagged literal: bxl`…`, bxl(fx`…`) or bxl(jq`…`). From rollout stage 2 on, lint's autofix changes a string written in the call.",
  'with-not-literal':
    'This formula gets its helpers from something other than a plain object of helpers. Name each one in `bxl.with({ … })`: a helper imported by name, or one this module exports above the class.',
  'options-not-literal':
    "This field's options come from a variable or a spread. Write them out here as an object literal.",
  'unknown-option':
    'This field has an option that does nothing, or `ownRealm` beside a `computeVia` or `query`. Remove it. Settings for how a field is edited or shown go in `configuration`.',
  'non-literal-option':
    "This field's `searchable`, `query`, `description`, `eager` or `ownRealm` isn't written out as one literal, or its `searchable` or `ownRealm` is false. Write the whole value here, with no constant, call, spread or `+`, or leave the option out. In a query, a `'$this.<path>'` string reads one of the card's own fields.",
  'non-literal-display-name':
    'This displayName is computed. Write the whole name as one string literal. For an enumField, also write its second argument out as an object literal with no spread.',
  'non-literal-icon':
    "This icon is written in place, or is a call or a string. Assign the icon's template to a constant in this module, and set the icon to the constant's name.",
  'non-literal-captures':
    "This card's captures come from a variable, a call or a spread. Write them out here as an object literal, one named object for each capture, with `useAsThumbnail` as `true` or `false`. A capture's other settings can still be variables.",
  'serializer-override':
    "This class changes how its value is saved or searched with a function of its own. Name one of the platform's serializers with `[fieldSerializer]` instead. To search or sort by a changed value, add a computed field that holds it.",
  'non-literal-serializer':
    "This serializer's name is computed. Write it as a string literal.",
  'operation-form':
    "This operation isn't a static property, or part of its declaration comes from a call, a spread, an import or another expression. Declare it as `@operation static name = { … }`. Write each value out, take it as a parameter with `params(…)`, or keep it in a constant above the class. If this marks code outside the declaration, that code changes the operation after it is declared: write the final value in the declaration and remove the code.",
  'platform-name-not-static':
    "This code gives one of the card API's functions another name, passes it on, wraps it or reaches it with a computed key. Call the function itself wherever it is needed. To shorten its name, rename it in the import.",
  'platform-name-not-imported':
    "This field or operation gets `field`, `operation` or its field call from somewhere other than the card API's own module, such as a module of this realm that re-exports it. Import it directly from `@cardstack/base/card-api`, or `@cardstack/base/operations` for `operation`.",
  'compiled-decorator':
    'This class is compiled output: its fields are applied in `static { … }` blocks rather than declared with `@field`. Replace the file with its source, where each field is written as `@field name = contains(Type)`.',
  'bxl-options':
    "This formula has an option other than `as`, or an `as` that names a class it can't use. Remove every option but `as`, and export the field definition that `as` names. Before you remove `schema`, change each quoted field name to PascalCase, as in `TaxRate`, or it becomes text.",
  'non-realm-definition':
    "This code uses a class from a package or another site as a parent or a field type. Copy the definition into a realm and import it from there, or use one of the base realm's.",
  'unknown-serializer':
    "This class names a serializer the platform doesn't have, which fails in the browser too. Use one of the names the reference lists, or remove the line to store the value as it is.",
  'helper-name-mismatch':
    'This helper is exported under a different name than its `def`. Give both the same name.',
  'bxl-syntax':
    "This formula isn't valid BXL, so its module doesn't load in the browser either. Correct it. A field whose name is a keyword, such as End, is written with a dot: `.end`.",
  'helper-not-one-def':
    "This code passes a formula a helper that isn't one BXL `def`, which fails in the browser too. Export each `def` as a helper of its own, and pass every one the formula needs. A JavaScript function can't be a helper.",
  'helper-shadows-builtin':
    'This helper has the name of a BXL function, which fails in the browser too. Use the BXL function, or rename the helper.',
  'recursive-helper':
    "This helper calls itself, directly or through another, and a BXL helper can't. Go over a list or a `range` with `map` or `reduce` instead.",
  'unknown-helper':
    "This formula calls a function that isn't one of BXL's or passed to it, or gives one the wrong number of arguments, which fails in the browser too. Correct the call, or add the helper to `bxl.with({ … })`. If the name is a field, write it with a dot, as in `.price`.",
  'with-key-mismatch':
    "This formula passes a helper under a name that isn't its `def`'s, which fails in the browser too. Use the `def`'s name as the key, and call the helper by it.",
  'derive-call-banned':
    'This formula calls a function that reads the time, a random value or something outside the card, or one such as `error` or `debug`, which fails in the browser too. Store the date and work out an age in the template that shows it. For a random value, set a field when the card is created and read that. In place of `error`, return `null`.',
  'derive-context-banned':
    'This formula reads who is making a request, or the card before and after a change, which fails in the browser too. Save the value in a field and read that field.',
  'derive-try-banned':
    'This formula uses `try`, which fails in the browser too. Use `?` with `//` for a default, as in `(.raw | tonumber?) // 0`, or test the value first.',
  'derive-assignment-banned':
    'This formula assigns to a value, which fails in the browser too. Return the new value with a pipe or `map`.',
  'derive-recursive-descent-banned':
    'This formula visits every value in the card with `..`, which fails in the browser too. Name the fields it reads.',
  'derive-control-flow-banned':
    'This formula uses `label` and `break`, which fails in the browser too. Collect the matches in a list and take the first.',
  'derive-format-banned':
    'This formula uses a format such as `@json` or `@csv`, which fails in the browser too. Use a function instead, such as `join` or `tojson`.',
  'derive-def-recursive':
    'This formula has a `def` that calls itself, which fails in the browser too. Use `range`, `reduce` or `map`.',
};

// The other codes, all for a JavaScript body or a function it calls. A computed field has to be a formula either way, so each says what
// keeps the codemod from writing the formula itself. The codemod learns more
// JavaScript over time, so none says that BXL can't express something it can.
const TRANSLATOR_MESSAGES: Record<
  Exclude<ReasonCode, SyntaxReasonCode>,
  string
> = {
  'parse-error':
    "This computed field's function can't be read outside its class, as when an arrow function uses `super`. Write the value as a BXL formula.",
  'not-a-function':
    "This computed field's value isn't a function or a whole formula: it names something defined elsewhere, or is an `fx` or `jq` literal alone. Write the formula itself here, with its `bxl`, as in ``bxl(jq`.price * 2`)``.",
  'async-or-generator':
    'This code is async or a generator, and a computed field has to have its value at once. Write it as a BXL formula over fields the card stores.',
  'has-parameters':
    "This computed field's function declares parameters, and it is called with none. Remove them, and read the card's fields in a BXL formula.",
  'this-escape':
    "This code uses `this` for more than reading a field by name: it passes `this` on, reads a private member such as `this.#rate`, looks up a name it works out, uses the card's class, or uses `this` in a function where it isn't the card. Write a BXL formula that names each field it needs. For the name of the card's type, call `cardDisplayName`. For the name of its realm, or another setting in `realm.json`, add a link to the realm's config, `@field realmConfig = linksTo(() => RealmConfig, { ownRealm: true })`, and read `.realmConfig.cardInfo.name`.",
  'computed-member':
    "This code looks a property up by a name it works out, or uses an item a list may not have, in a way the codemod can't translate. If it looks in a constant table of plain values, give the name and the result a fallback, as in `LABELS[this.status ?? ''] ?? 'Unknown'`. If it takes a list apart, as in `const [first, last] = names`, give each name a fallback where it is used, as in `last ?? ''`. Otherwise write a BXL formula that names each field, or that chooses between the values with `if`.",
  'builtin-property':
    'This code reads a property that every JavaScript value has, such as `constructor`. A formula reads only fields. Store what you need in a field, and read that.',
  'method-call':
    "This code calls a JavaScript method the codemod can't translate. Use a BXL function that does the same in a formula. If the value is only shown, format it in the template instead.",
  'helper-call':
    "This code calls a function the codemod can't read: one from a package, a method, or one that another function built. Write what it does as a BXL helper, and pass that to the formula with `bxl.with({ … })`.",
  'helper-name-conflict':
    'This code uses two functions of the same name from different modules, and a formula takes one helper for each name. Rename one of them.',
  'import-cycle':
    "This computed field calls a function from a module that imports this one, directly or through others. As a BXL helper it might not exist yet when this class is defined. Move the function to a module that doesn't import this one, or write the value here as a BXL formula.",
  'class-name-hidden':
    'This computed field builds a value of a class that has the same name as the class expression around the field, so a formula here would name the wrong one. Rename the class expression.',
  'reads-getter':
    "This code reads a getter, a method or a property that isn't a field, on this card or on one it reaches. A formula reads only fields, so it would get null there. Make it a computed field with a formula of its own, or write what it gives into this one.",
  'table-changed':
    'This code changes a list or object that a computed field reads, or uses it in a way that could, such as returning it, or passing it to a function or a template. A formula would hold a copy that misses the change, so the field is still JavaScript. Only read the list or object here, or write the field as a BXL formula.',
  'missing-argument':
    'This code calls a function with an argument left out or `undefined`, which JavaScript can turn into `NaN` or the text `undefined`, and a formula has only null. Pass the argument, or give the parameter a default, as in `rate = 0`.',
  'missing-return':
    'This code uses the result of a function that can end without returning a value, and a formula has only null. Return a value on every path, or give the result a fallback, as in `bonus(this.years) ?? 0`.',
  'nullable-argument':
    "This code passes a value that may be empty, or was worked out from one, where JavaScript treats null and undefined differently, and a formula has only null. If the code can treat the two alike, give the empty value a fallback: the parameter's own default, as in `padStart(5, fill ?? ' ')`, or, for `isNaN`, one given before the value is converted, as in `isNaN(Number(price ?? 0))`. To test a total or a function's result, write the value as a BXL formula.",
  'parameter-default':
    "This function has a parameter whose default isn't a plain value or a constant that holds one. Apply the default inside the function with `??`.",
  'unsupported-builtin':
    "This code uses a JavaScript global the codemod can't translate. Use a BXL function that does the same in a formula.",
  'free-variable':
    "This code reads a variable or an import the codemod can't follow, such as one from a package or a constant built by a call. Write its value into the formula. To share it between formulas, put it in a BXL helper.",
  'unassigned-variable':
    "This code uses a variable that may have no value yet, or another undefined value. JavaScript treats undefined and null differently, and a formula has only null. Give the variable a first value, as in `let total = 0`, or give the value a fallback where it is used, as in `last ?? ''`.",
  'reads-clock':
    'This code reads the current time, but a computed field is stored when its card is indexed and keeps that value as time passes. Store the date, and move the calculation into the template that shows it.',
  'reads-zone-or-locale':
    'This code uses the time zone or language of the computer it runs on, so the stored value depends on where the card was indexed. Format the date or number in the template that shows it. To store part of a date that has a time, read it in UTC, as with `getUTCFullYear()` or `toISOString()`. To store a number as text, use `formatNumber(.price; 2)` in a formula.',
  'reads-random':
    'This code reads a random value, so the field would change each time its card is indexed. Set a stored field when the card is created, and read that.',
  'array-literal':
    'This code builds a list with a gap in it, as in `[a, , b]`. Build the list in a BXL formula, with `null` in place of the gap: `[.first, null, .last]`.',
  'object-literal':
    "This code builds an object the codemod can't translate: one that isn't the field's own value, or one with a spread, a computed key or a method. If the field holds a compound value, name each part in a formula, as in ``bxl(jq`{ low: .a, high: .b }`, { as: RangeField })``, where `as` names the field's class.",
  'regex-literal':
    'This code uses a JavaScript regular expression. Use `test` or `gsub` in a jq formula, as in ``bxl(jq`.code | gsub("[^0-9]"; "")`)``.',
  'unsupported-literal':
    'This code uses a bigint literal, such as `10n`. Write it as an ordinary number in a BXL formula, or as text if it has more digits than a number keeps.',
  'loose-equality':
    'This code compares with `==` or `!=`, which convert the values first. Compare with `===`, or write the comparison in a BXL formula.',
  'equality-without-literal':
    'This code compares two values that may both be objects, where JavaScript asks whether they are the same object, or may both be empty, where it tells null from undefined. In a BXL formula, compare numbers and text with `==`, as in ``bxl(jq`.a == .b`)``, and compare objects by something that identifies each one, such as its `id`.',
  'strict-nullish-equality':
    "This code tells null from undefined, and a formula has only null. If the code doesn't need to tell a stored null from an unset field, compare with `== null`. If it does, store what tells them apart in a field of its own, and read that.",
  'unsupported-operator':
    "This code uses a JavaScript operator the codemod can't translate. If it uses `typeof` to ask whether a field is set, and doesn't need to tell a stored null from an unset field, compare the field with `!= null` instead. Otherwise write the value as a BXL formula.",
  'new-expression':
    "This code uses `new` in a way the codemod can't translate, such as for a class other than the field's own, or for an object the code goes on to read. If the field holds a compound value, build it in a formula, as in ``bxl(jq`{ amount: .price }`, { as: MoneyField })``, where `as` names the field's class. Otherwise work the value out from the card's fields.",
  callback:
    "This code defines a function inside the computed field. Write the function's steps in the formula, or make it a BXL helper.",
  'callback-reference':
    "This code passes a list method a function the codemod can't read. Write out what the function does in a BXL formula, as in ``bxl(jq`[.lines[] | select(.done)]`)``.",
  comparator:
    "This code sorts a list with a comparator the codemod can't translate. Sort it in a BXL formula with `sort_by`, as in ``bxl(jq`.lines | sort_by(.price)`)``, and add `| reverse` to put the largest first.",
  'reduce-without-initial-value':
    'This code calls `reduce` with no starting value, which fails on an empty list. Pass one, as in `reduce((sum, n) => sum + n, 0)`.',
  'nullable-separator':
    "This code joins a list with a separator that may be empty. JavaScript joins with a comma when it is undefined, and with the text `null` when it is null. If the code can treat the two alike, give it a fallback, as in `join(separator ?? ',')`.",
  mutation:
    "This code changes a variable, a property or a list in a way the codemod can't translate. A formula can't change a value: build the new one with `map`, `reduce` or `sort_by`.",
  loop: "This code has a loop the codemod can't translate. Go over the list in a BXL formula with `map`, `select` or `reduce`.",
  'try-catch':
    "This code uses `try` in a way the codemod can't translate. In a formula, put `?` after the part that can fail, and give a default with `//`, as in `(.raw | tonumber?) // 0`.",
  throw:
    "This code throws an error, and a formula can't. Return null for a value that can't be worked out.",
  destructuring:
    "This code takes a value apart in a way the codemod can't translate. Read each field by its path in a BXL formula, as in `.address.city`.",
  'unsupported-statement':
    "This code uses a JavaScript statement the codemod can't translate. Write the value as a BXL formula.",
  'unsupported-expression':
    "This code uses a JavaScript expression the codemod can't translate. Write the value as a BXL formula.",
  'too-large':
    'This code has so many branches that its formula would be too long. Split the value into several computed fields, or write a shorter BXL formula.',
};

// What to tell the author about a reason, and where to read more.
export function messageFor(code: ReasonCode): { text: string; link: string } {
  let isSyntax = Object.hasOwn(SYNTAX_MESSAGES, code);
  let messages: Record<string, string> = isSyntax
    ? SYNTAX_MESSAGES
    : TRANSLATOR_MESSAGES;
  // The reference explains JavaScript bodies in one entry.
  return {
    text: messages[code],
    link: `${REFERENCE}#${isSyntax ? code : 'js-compute'}`,
  };
}
