export const CARD_IR_VERSION = 'cardir/1' as const;

export type FieldKind =
  | 'contains'
  | 'containsMany'
  | 'linksTo'
  | 'linksToMany'
  | 'containsMap'
  | 'containsSet';

export type DeclarationOwnerKind =
  | 'card-def'
  | 'field-def'
  | 'file-def'
  | 'interface-def'
  | 'contract-def'
  | 'module-lib';

export type CompilationTier = 'C0' | 'C1' | 'C2' | 'C3';

export interface SourceSpan {
  start: number;
  end: number;
  line: number;
  column: number;
}

export interface ImportBinding {
  localName: string;
  importedName: string; // 'default' | '*' | named export
  moduleSpecifier: string;
}

export interface TypeRefIR {
  name: string;
  /** Optional nested map value kind for `containsMap<K, containsMap<K2, V>>` */
  mapValueKind?: FieldKind;
  keyType?: TypeRefIR;
  valueType?: TypeRefIR;
  span: SourceSpan;
}

export interface ModifierArgIR {
  name?: string;
  rawValue: string;
}

export interface ModifierIR {
  name: string;
  args: ModifierArgIR[];
  blockRaw?: string;
  span: SourceSpan;
}

export interface ParamIR {
  name: string;
  optional: boolean;
  kind?: FieldKind;
  type: TypeRefIR;
  modifiers: ModifierIR[];
  defaultRaw?: string;
  span: SourceSpan;
}

export interface ComputationIR {
  mode: 'computeVia';
  params: ParamIR[];
  readableSource: string;
  /** Populated during compliance/lowering via `@cardstack/bxl` */
  solidifiedSource?: string;
  /** True when the expression traverses linksTo/linksToMany/query/extern view */
  isLinkDependent?: boolean;
  /** Static link-read paths extracted automatically from `computeVia` */
  linkDependencies?: string[];
  span: SourceSpan;
}

export type DefaultMode = 'pure' | 'onCreate';

export interface BacklinkIR {
  targetType: string;
  refField: string;
  isSingular: boolean;
}

export interface FieldIR {
  name: string;
  kind: FieldKind;
  type: TypeRefIR;
  modifiers: ModifierIR[];
  unique?: boolean;
  defaultMode?: DefaultMode;
  defaultRaw?: string;
  onCreateQueryTypes?: TypeRefIR[];
  computation?: ComputationIR;
  backlink?: BacklinkIR;
  span: SourceSpan;
}

export interface ExpressionFnIR {
  name: string;
  exported: boolean;
  params: ParamIR[];
  returnKind?: FieldKind;
  returnType: TypeRefIR;
  readableSource: string;
  solidifiedSource?: string;
  calls: string[];
  span: SourceSpan;
}

export type OperationBase =
  | 'transform'
  | 'transact'
  | 'create'
  | 'delete'
  | 'update'
  | 'appendContainsMany'
  | 'appendLine'
  | 'read'
  | 'query'
  | 'callApi';

export interface OperationIR {
  name: string;
  base: OperationBase;
  allowedBases?: OperationBase[];
  isAbstract?: boolean;
  params: ParamIR[];
  returnType?: TypeRefIR;
  bodyRaw: string;
  canonicalMutationSource?: string;
  span: SourceSpan;
}

export interface InterfaceMapEntryIR {
  key: string;
  isOp?: boolean;
  expr: string;
  span: SourceSpan;
}

export interface InterfaceMapIR {
  interfaceName: string;
  entries: InterfaceMapEntryIR[];
  span: SourceSpan;
}

export interface TargetIR {
  name: string;
  optionsRaw: string;
  span: SourceSpan;
}

export interface SecurityIR {
  rulesRaw: string[];
  span: SourceSpan;
}

export interface LifecycleTransitionIR {
  from: string[];
  to: string[]; // ['terminal'] for terminal states
}

export interface LifecycleIR {
  args: ModifierArgIR[];
  transitions: LifecycleTransitionIR[];
  span: SourceSpan;
}

export interface ConstIR {
  name: string;
  type?: TypeRefIR;
  valueRaw: string;
  span: SourceSpan;
}

export interface EventIR {
  name: string;
  fieldsRaw: string;
  span: SourceSpan;
}

export interface ExternViewIR {
  interfaceName: string;
  methodName: string;
  params: ParamIR[];
  returnType: TypeRefIR;
  modifiers: ModifierIR[];
  span: SourceSpan;
}

export interface InvariantIR {
  name: string;
  readableSource: string;
  solidifiedSource?: string;
  span: SourceSpan;
}

export interface SchemaBlockIR {
  ownerKind: DeclarationOwnerKind;
  className?: string;
  extendsName?: string;
  implementsInterfaces?: string[];
  exported: boolean;
  span: SourceSpan;
  fields: FieldIR[];
  functions: ExpressionFnIR[];
  operations: OperationIR[];
  interfaceMaps?: InterfaceMapIR[];
  targets: TargetIR[];
  security?: SecurityIR;
  lifecycle?: LifecycleIR;
  consts: ConstIR[];
  events: EventIR[];
  externViews: ExternViewIR[];
  invariants: InvariantIR[];
}

export interface ModuleSchemaIR {
  irVersion: typeof CARD_IR_VERSION;
  filePath: string;
  imports: ImportBinding[];
  localTypes: string[];
  blocks: SchemaBlockIR[];
}

export type CardIRModule = ModuleSchemaIR;

export type DiagnosticSeverity = 'error' | 'warning';

export interface SchemaDiagnostic {
  code: string;
  severity: DiagnosticSeverity;
  message: string;
  filePath: string;
  line: number;
  column: number;
}

export interface ComplianceReport {
  ok: boolean;
  filePath: string;
  tier: CompilationTier;
  diagnostics: SchemaDiagnostic[];
  ir: ModuleSchemaIR;
  linkDependencies: Record<string, string[]>;
}

export interface LoweredFieldDef {
  type: FieldKind;
  isComputed: boolean;
  isLinkDependent?: boolean;
  isParameterized?: boolean;
  fieldOrCard: { module: string; name: string };
  keyType?: { module: string; name: string };
  searchable?: boolean | string | string[];
  unique?: boolean;
  hasQuery?: boolean;
  backlink?: BacklinkIR;
  defaultMode?: DefaultMode;
  defaultRaw?: string;
  solidifiedBxl?: string;
  linkDependencies?: string[];
}

export interface LoweredDefinition {
  irVersion: typeof CARD_IR_VERSION;
  type: Exclude<DeclarationOwnerKind, 'module-lib'>;
  className: string;
  extendsName?: string;
  implementsInterfaces?: string[];
  fields: Record<string, LoweredFieldDef>;
  operations: string[];
  invariants: string[];
  linkDependencies: string[];
}
