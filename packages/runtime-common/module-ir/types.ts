// The module IR: what the Node parser writes for one module. It is the first
// of the two layers of a module definition (the resolved definition is the
// second), and it records only what the module's authored source says, never
// what it means. Lint, the shadow and the resolver read it; nothing outside the
// indexer does, so it promises no compatibility beyond one `indexer_version`.
//
// ADR 066 defines the subset of TypeScript these types record, and its §1.9
// the reason codes below. Any change to them changes `indexer_version`, so no code ever reads
// an IR written by different code, and there is no version field.

export interface ModuleIR {
  moduleURL: string;
  // The content hash of the bytes parsed (`computeContentHash`).
  contentHash: string;
  imports: ImportBinding[];
  exports: ExportEntry[];
  // The specifier, as written, of every module that loading this one can load:
  // each import and re-export that isn't only of types, a side-effect import
  // and a literal `import('…')` included, and what the compiler adds an import
  // of. An import that only types use is here although the compiler drops it.
  loads: string[];
  // Exported and module-private, in source order.
  classes: ClassIR[];
  // Exported BXL `def` literals.
  helpers: HelperIR[];
  // Each export whose value is a call to a function the module names, other
  // than `enumField` and `markDefinition`, as `export const Status =
  // statusField(…)`. Whether it is a definition depends on the function,
  // which may be in another module, so the resolver decides (`factories`).
  built: { local: string; callee: Ref; span: Span }[];
  // The module-level functions whose body declares a class that extends
  // something or calls `enumField`, any of which may return a definition.
  factories: string[];
  // Local name → lifted SVG markup, for each template-literal icon a class in
  // the module names or the module exports.
  icons: Record<string, string>;
  // Code that changes a static of a class in another module, by the class's name
  // or through one here that extends it, as `static { this.rename.nonGrantable =
  // true; }` does. Only the resolver, which reads that class, can tell whether
  // the static is an operation, so there is no marker. `name` is absent when the
  // parser can't read it, and the list when it is empty.
  inheritedChanges?: { through: Ref; name?: string; span: Span }[];
  // Every marker, in source order, including those also referenced in place.
  unread: Unread[];
  // Present only when the module doesn't parse at all, or is past a limit of the
  // parser's (`isPastLimit`); every other list is then empty, but for the
  // `loads` of a module that is too large.
  parseError?: { message: string; span: Span };
}

export interface ImportBinding {
  local: string;
  // As written: './money', '@cardstack/base/card-api'.
  specifier: string;
  imported: string | 'default' | '*';
}

export type ExportEntry =
  // export class X, export { A as B }, export default
  | { exported: string; local: string }
  // export { A } from './x'. `export * from './x'` is exported '*' and
  // imported '*'; `export * as ns from './x'` is exported 'ns', imported '*'.
  | { exported: string; from: { specifier: string; imported: string } };

// Every reference to another binding. The resolver turns it into a CodeRef.
export type Ref =
  | { kind: 'local'; name: string }
  | { kind: 'import'; specifier: string; imported: string | 'default' }
  // ns.Name on a namespace import
  | { kind: 'namespace'; specifier: string; member: string };

export interface ClassIR {
  // The binding name; 'default' for `export default class {}` and for a
  // default export built by a call, since no binding can have that name; and
  // `Owner.field` for an `enumField(…)` written as a field's type, which no
  // binding can have either.
  local: string;
  form: 'class' | 'enumField';
  // The name the class's own declaration exports it under, which is the name
  // the compiler tags it with whatever else exports it. Absent for a class
  // that only a separate statement exports, or none does.
  exportedAs?: string;
  // For enumField, the Base argument. A class built by any other call
  // through `markDefinition` is recorded with a `class-factory` marker here.
  // A class expression keeps its parent, and its `class-factory` marker is
  // only in `unread`.
  extends: Ref | Unread;
  // A literal static displayName, or the `non-literal-display-name` marker in
  // place of one; absent when the class inherits its name.
  displayName?: string | Unread;
  // A local name is in `icons` when it is a template-literal icon, and
  // otherwise is left to the icon job. A Ref is an imported name, never a
  // local one, and the resolver finds its markup in the other module's
  // `icons`. Absent when inherited.
  icon?: { local: string } | Ref | Unread;
  // The class's own `static captures`, by name in source order: whether each
  // is the one that feeds the card's thumbnail. Nothing else in a declaration
  // reaches the index row. Absent when the class declares none.
  captures?: Record<string, { useAsThumbnail: boolean }> | Unread;
  // Declaration order.
  fields: FieldIR[];
  operations: OperationIR[];
  // Members whose `field` or `operation` decorator the parser can't read, each
  // holding a `platform-name-not-imported` or `compiled-decorator` marker. A
  // class nearer a definition that declares the same name puts the marker
  // out of its reach. Absent when there are none.
  unreadMembers?: { name: string; span: Span }[];
  // The other names the class body gives its instances: getters, methods and
  // plain properties, once each. JavaScript reads one off a card, where a
  // formula, which sees only fields, reads `null`. A setter alone reads as
  // `undefined`, so it isn't one. Absent when there are none.
  otherMembers?: string[];
  // static [primitive] declared on this class.
  primitive?: true;
  // The static [fieldSerializer] literal; the resolver checks it against the
  // serializer registry (ADR 065).
  serializerName?: string | Unread;
  overrides: ('serialize' | 'deserialize' | 'queryableValue' | 'formatQuery')[];
  span: Span;
}

export interface FieldIR {
  name: string;
  call: 'contains' | 'containsMany' | 'linksTo' | 'linksToMany';
  type: Ref | Unread;
  // linksTo(() => Customer)
  thunk: boolean;
  options: {
    computeVia?: FormulaIR | Unread;
    // As written, so a definition holds what the tab-built one does.
    searchable?: true | string | string[];
    // $this.<path> interpolations kept as strings.
    query?: JsonLike;
    description?: string;
    eager?: boolean;
    // On a `linksTo`: the link's target is the card's own realm's `realm.json`.
    ownRealm?: true;
  };
  // Keys outside the supported options; `configuration` is not recorded.
  unknownOptions: Unread[];
  span: Span;
}

export interface FormulaIR {
  // bxl`…`, bxl(fx`…`), bxl(jq`…`)
  mode: 'tag' | 'fx' | 'jq';
  // The literal's text; BXL's own \(…) kept verbatim.
  source: string;
  // bxl.with({ … }) keys, in source order; {} without with.
  with: Record<string, Ref>;
  // { as: X } on the call form.
  as?: Ref;
  span: Span;
}

export interface HelperIR {
  // Must equal defName; lint enforces it, the resolver rejects otherwise.
  exported: string;
  // Read from the def in the literal.
  defName: string;
  mode: 'fx' | 'jq';
  source: string;
  span: Span;
}

export interface OperationIR {
  name: string;
  // The object literal, handed to today's operation lowering. The marker of one
  // that other code changes is at that code, which may be outside the class.
  declaration: JsonLike | Unread;
  span: Span;
}

export interface Unread {
  kind: 'unread';
  reason: UnreadReason;
  span: Span;
}

// UTF-16 offsets into the authored source.
export interface Span {
  start: number;
  end: number;
}

export type JsonLike =
  | null
  | boolean
  | number
  | string
  | JsonLike[]
  | { [key: string]: JsonLike };

// One code per rejecting form of the supported definition syntax. These codes
// reach lint messages, the backlog and the codemod's comments, so each is a
// stable string.
export const unreadReasons = [
  // `extends` is a call, a class expression or any non-reference
  'non-literal-extends',
  // A class expression, or a class built by a function other than enumField /
  // markDefinition
  'class-factory',
  // A @field whose initializer isn't one of the four field calls
  'field-initializer',
  // A field type that isn't an identifier, a thunk or ns.Name
  'non-reference-type',
  // computeVia is a JavaScript function
  'js-compute',
  // ${} inside a BXL literal, or BXL built by concatenation
  'bxl-interpolation',
  // bxl('…'), expression or expr
  'bxl-string-form',
  // bxl.with argument isn't a spread-free object of helper references
  'with-not-literal',
  // Field options aren't a spread-free object literal
  'options-not-literal',
  // An option key outside the supported options
  'unknown-option',
  // searchable, query, description or eager holds a non-literal
  'non-literal-option',
  // static displayName isn't a string literal
  'non-literal-display-name',
  // static icon isn't a reference
  'non-literal-icon',
  // static captures isn't an object literal of named object literals, or its
  // useAsThumbnail isn't true or false
  'non-literal-captures',
  // [serialize], [deserialize], [queryableValue] or [formatQuery] outside the
  // base realm (ADR 065)
  'serializer-override',
  // static [fieldSerializer] isn't a string literal
  'non-literal-serializer',
  // An @operation outside the forms operation lowering accepts, or one that
  // other code in the module changes
  'operation-form',
  // A platform function assigned to another binding, passed as an argument,
  // wrapped, or reached through a computed member (ADR 066 §1.3)
  'platform-name-not-static',
  // A `field` or `operation` decorator, or a `contains`, `containsMany`,
  // `linksTo` or `linksToMany` call under a platform `@field`, spelled as the
  // platform's but not imported from its module, such as one a realm module
  // re-exports
  'platform-name-not-imported',
  // A static block that applies `field` or `operation` the way compiled output
  // does, `dt7948.g(this.prototype, "name", [field], …)`
  'compiled-decorator',
  // A bxl(fx/jq, …) call whose second argument isn't { as: Identifier }
  // (ADR 066 §1.8)
  'bxl-options',
] as const;

export type UnreadReason = (typeof unreadReasons)[number];
