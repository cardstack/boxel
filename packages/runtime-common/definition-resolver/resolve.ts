import type { CodeRef } from '../code-ref.ts';
import type { Definition, FieldDefinition } from '../definitions.ts';
import { internFieldDefinitions } from '../intern-field-definitions.ts';
import type {
  FieldIR,
  JsonLike,
  ModuleIR,
  Ref,
  Unread,
  UnreadReason,
} from '../module-ir/types.ts';
import type { Query } from '../query.ts';
import { isSerializerName, type SerializerName } from '../serializers/names.ts';
import {
  assertParsed,
  baseDefRef,
  canonical,
  cardDefRef,
  ClassGraph,
  exportedRefOf,
  familyOf,
  lineageRefs,
  moduleOf,
  ResolutionFailure,
  type Lineage,
  type Target,
} from './class-graph.ts';
import {
  codeOf,
  contains,
  fieldTypeReasons,
  lineageReasons,
  ReasonList,
} from './reasons.ts';
import type {
  ResolvedDefinition,
  ResolvedIcon,
  ResolvedModule,
  ResolvedModuleDefinitions,
  ResolverContext,
} from './types.ts';

// Compiles one module's IR into its resolved definitions, one for each export
// that is a card or field definition. It runs no card code and loads no
// module: what it needs of other modules, the base realm's included, it reads
// from their IRs.
//
// An export is a definition when its `extends` chain reaches a base realm card
// or field class. A definition that reaches a form outside the supported
// syntax (ADR 066) is built as far as it goes and marked `rejected`, with a
// reason for each. One that can't be built at all, because a module it
// reaches is missing or doesn't parse, is an error instead.
export async function resolveModuleDefinitions(
  ir: ModuleIR,
  context: ResolverContext,
): Promise<ResolvedModule> {
  let graph = new ClassGraph(context, ir);
  let builder = new DefinitionResolver(graph, context);
  let names: Set<string>;
  try {
    assertParsed(ir);
    names = await graph.exportedNames(ir);
  } catch (error) {
    return { error: resolutionErrorOf(error) };
  }
  let definitions: ResolvedModuleDefinitions = {};
  for (let exported of names) {
    try {
      let target = await graph.findExport(ir, exported);
      let definition =
        target &&
        (await builder.resolve(target, {
          module: moduleOf(ir),
          name: exported,
        }));
      if (definition) {
        definitions[exported] = { definition };
      }
    } catch (error) {
      definitions[exported] = { error: resolutionErrorOf(error) };
    }
  }
  return { definitions };
}

// Compiles the one definition a code ref names. It serves the refs no module's
// definitions have an entry for: a class its module doesn't export, which is
// named by the field that holds it or the class that extends it. Undefined
// when the ref names something that isn't a card or field definition.
export async function resolveDefinition(
  codeRef: CodeRef,
  context: ResolverContext,
): Promise<ResolvedModuleDefinitions[string] | undefined> {
  let graph = new ClassGraph(context);
  try {
    let definition = await new DefinitionResolver(graph, context).resolveRef(
      codeRef,
    );
    return definition && { definition };
  } catch (error) {
    return { error: resolutionErrorOf(error) };
  }
}

function resolutionErrorOf(error: unknown) {
  if (error instanceof ResolutionFailure) {
    return error.error;
  }
  throw error;
}

// A field as a definition has it: the nearest declaration of its name.
interface ResolvedField {
  field: FieldIR;
  // The place in the lineage of the class that declares it.
  owner: number;
  // Undefined when the type is a marker.
  type?: FieldType;
}

interface FieldType {
  target: Target;
  // Set for a class.
  lineage?: Lineage;
}

// Everything a definition holds but its operations.
interface Shape {
  definition: Definition;
  lineage: Lineage;
  refs: CodeRef[];
  fields: Map<string, ResolvedField>;
  // The code ref of a class as this definition names it, or undefined when
  // nothing can name it.
  refOf(target: Target): CodeRef | undefined;
}

class DefinitionResolver {
  #graph: ClassGraph;
  #context: ResolverContext;

  constructor(graph: ClassGraph, context: ResolverContext) {
    this.#graph = graph;
    this.#context = context;
  }

  async resolveRef(codeRef: CodeRef): Promise<ResolvedDefinition | undefined> {
    let target = await this.#targetOf(codeRef);
    return (
      target && (await this.resolve(target, await this.#canonicalRef(codeRef)))
    );
  }

  // A code ref as the class it names is identified, whatever module, re-export
  // or extension its author reached the class by.
  async #canonicalRef(codeRef: CodeRef): Promise<CodeRef> {
    let target = await this.#targetOf(codeRef);
    let exported = target?.kind === 'class' ? exportedRefOf(target) : undefined;
    if (exported) {
      return exported;
    }
    return 'type' in codeRef
      ? { ...codeRef, card: await this.#canonicalRef(codeRef.card) }
      : { ...codeRef, module: canonical(codeRef.module) };
  }

  // `address` is where the export was found, which names a definition that
  // has no identity of its own.
  async resolve(
    target: Target,
    address: CodeRef,
  ): Promise<ResolvedDefinition | undefined> {
    if (target.kind === 'base-def') {
      return {
        ...baseDefDefinition(),
        extends: [],
        displayNames: [],
        route: 'browser',
        translation: { status: 'authored' },
      };
    }
    if (target.kind !== 'class') {
      return undefined;
    }
    let lineage = await this.#graph.lineage(target);
    if (!isDefinition(lineage)) {
      return undefined;
    }
    let shape = await this.#shapeOf(lineage, exportedRefOf(target) ?? address);
    let reasons = new ReasonList();
    await this.#addReasons(shape, reasons);
    let operations = await this.#operationsOf(shape, reasons);
    let { depth } = familyOf(lineage);
    let serializerName = serializerNameOf(lineage);
    let icon = await this.#iconOf(shape);
    return {
      ...shape.definition,
      ...(operations ? { operations } : {}),
      extends: [
        ...shape.refs.slice(1, depth),
        ...(depth === undefined && lineage.end === 'base-def'
          ? [baseDefRef]
          : []),
      ],
      displayNames: displayNamesOf(lineage, depth),
      ...(serializerName ? { serializerName } : {}),
      ...(icon ? { icon } : {}),
      route: 'browser',
      translation: reasons.list.length
        ? { status: 'rejected', reasons: reasons.list }
        : { status: 'authored' },
    };
  }

  // The nearest declared icon decides, as it does for a class in a tab. When
  // its markup can't be read, the nearest one beyond it that can stands in.
  async #iconOf({ lineage, refs }: Shape): Promise<ResolvedIcon | undefined> {
    let declared = false;
    for (let [i, node] of lineage.classes.entries()) {
      if (node.cls.icon === undefined) {
        continue;
      }
      let svg = await this.#graph.iconMarkup(node);
      if (svg !== undefined) {
        let literal = { svg, from: refs[i] };
        return declared
          ? { kind: 'pending', fallback: literal }
          : { kind: 'literal', ...literal };
      }
      declared = true;
    }
    // A chain that stops short of `BaseDef` may declare one further on.
    if (!declared && lineage.end === 'base-def') {
      return undefined;
    }
    let cardDef = await this.#graph.resolveCodeRef(cardDefRef);
    let svg =
      cardDef.kind === 'class'
        ? await this.#graph.iconMarkup(cardDef)
        : undefined;
    if (svg === undefined) {
      throw new Error(`the icon of CardDef can't be read from its source`);
    }
    return { kind: 'pending', fallback: { svg, from: cardDefRef } };
  }

  async #shapeOf(lineage: Lineage, codeRef: CodeRef): Promise<Shape> {
    let fields = new Map<string, ResolvedField>();
    // The order the card API reads a class's fields in: its own, then each
    // ancestor's, with a redeclared name read again where it recurs.
    let readOrder: string[] = [];
    for (let [owner, { ir, cls }] of lineage.classes.entries()) {
      for (let field of cls.fields) {
        readOrder.push(field.name);
        if (!fields.has(field.name)) {
          fields.set(field.name, {
            field,
            owner,
            type: await this.#fieldTypeOf(field, ir),
          });
        }
      }
    }

    // A class with no identity of its own is named by a field that holds it.
    // When several do, the card API names it by the last one it read.
    let namedBy = new Map<unknown, string>();
    for (let name of readOrder) {
      let target = fields.get(name)!.type?.target;
      if (target?.kind === 'class') {
        namedBy.set(target.cls, name);
      }
    }
    let refOf = (target: Target): CodeRef | undefined => {
      if (target.kind === 'base-def') {
        return baseDefRef;
      }
      if (target.kind !== 'class') {
        return undefined;
      }
      let exported = exportedRefOf(target);
      if (exported) {
        return exported;
      }
      let field = namedBy.get(target.cls);
      return field === undefined
        ? undefined
        : { type: 'fieldOf', field, card: codeRef };
    };

    let entries: [string, FieldDefinition][] = [];
    for (let [name, { field, type }] of fields) {
      // A type that isn't a class in a realm has no code ref, and its field
      // is left out.
      let fieldOrCard = type && refOf(type.target);
      if (fieldOrCard) {
        entries.push([
          name,
          fieldDefinitionOf(field, fieldOrCard, type?.lineage),
        ]);
      }
    }
    let { type } = familyOf(lineage);
    return {
      definition: {
        type,
        codeRef,
        displayName: type === 'field-def' ? null : displayNameOf(lineage),
        ...internFieldDefinitions(entries),
      },
      lineage,
      refs: lineageRefs(lineage, codeRef),
      fields,
      refOf,
    };
  }

  async #fieldTypeOf(
    field: FieldIR,
    ir: ModuleIR,
  ): Promise<FieldType | undefined> {
    if (field.type.kind === 'unread') {
      return undefined;
    }
    let target = await this.#graph.resolve(field.type, ir);
    return target.kind === 'class'
      ? { target, lineage: await this.#graph.lineage(target) }
      : { target };
  }

  // The type's `@operation` declarations, an ancestor's included, lowered
  // against this definition's own fields. One that can't be read is left out,
  // for a reason the marker in its place gives, or that is added here when
  // only following its imports shows it.
  async #operationsOf(
    shape: Shape,
    reasons: ReasonList,
  ): Promise<Definition['operations']> {
    let declarations: Record<string, unknown> = {};
    let classes = new Map<unknown, CodeRef | undefined>();
    let seen = new Set<string>();
    for (let [i, { ir, cls }] of shape.lineage.classes.entries()) {
      for (let { name, declaration, span } of cls.operations) {
        if (seen.has(name)) {
          continue;
        }
        seen.add(name);
        if (isUnread(declaration)) {
          continue;
        }
        let value = await this.#withClasses(declaration, ir, shape, classes);
        if (value === undefined) {
          reasons.add(ir, {
            code: 'operation-form',
            at: i === 0 ? undefined : shape.refs[i],
            span,
          });
        } else {
          declarations[name] = value;
        }
      }
    }
    if (Object.keys(declarations).length === 0) {
      return undefined;
    }
    let { operations } = await this.#context.lowerOperations(declarations, {
      definition: shape.definition,
      lookupDefinition: (codeRef) => this.#lookupDefinition(codeRef),
      identifyCard: (def) => classes.get(def),
    });
    return operations;
  }

  // A declaration as lowering reads it at run time, with a function standing
  // for each class. The IR holds `{ $def: Ref }` in their place, and in place
  // of any other import too, since the parser can't tell them apart. The value
  // of one that isn't a class can't be known, so the result is then undefined.
  async #withClasses(
    value: JsonLike,
    ir: ModuleIR,
    shape: Shape,
    classes: Map<unknown, CodeRef | undefined>,
  ): Promise<unknown> {
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (Array.isArray(value)) {
      let items: unknown[] = [];
      for (let item of value) {
        let read = await this.#withClasses(item, ir, shape, classes);
        if (read === undefined) {
          return undefined;
        }
        items.push(read);
      }
      return items;
    }
    if (isRef(value.$def)) {
      let target = await this.#graph.resolve(value.$def, ir);
      if (target.kind !== 'class' && target.kind !== 'base-def') {
        return undefined;
      }
      let standIn = () => undefined;
      classes.set(standIn, shape.refOf(target));
      return standIn;
    }
    let object: Record<string, unknown> = {};
    for (let [key, member] of Object.entries(value)) {
      let read = await this.#withClasses(member, ir, shape, classes);
      if (read === undefined) {
        return undefined;
      }
      object[key] = read;
    }
    return object;
  }

  // The fields of another type, for lowering to check a path against. A type
  // that can't be resolved makes every path through it an issue on the
  // operation, as it does when a tab lowers it.
  async #lookupDefinition(codeRef: CodeRef): Promise<Definition | undefined> {
    try {
      let target = await this.#targetOf(codeRef);
      if (target?.kind === 'base-def') {
        return baseDefDefinition();
      }
      return target?.kind === 'class'
        ? (await this.#shapeOf(await this.#graph.lineage(target), codeRef))
            .definition
        : undefined;
    } catch (error) {
      if (error instanceof ResolutionFailure) {
        return undefined;
      }
      throw error;
    }
  }

  // What a code ref names. A class with no identity of its own is reached
  // through the field that holds it or the class that extends it.
  async #targetOf(codeRef: CodeRef): Promise<Target | undefined> {
    if (!('type' in codeRef)) {
      return await this.#graph.resolveCodeRef(codeRef);
    }
    let from = await this.#targetOf(codeRef.card);
    if (from?.kind !== 'class') {
      return undefined;
    }
    let lineage = await this.#graph.lineage(from);
    if (codeRef.type === 'fieldOf') {
      let { fields } = await this.#shapeOf(lineage, codeRef.card);
      return fields.get(codeRef.field)?.type?.target;
    }
    let parent = lineage.classes[1];
    if (parent) {
      return { kind: 'class', ...parent };
    }
    return lineage.end === 'base-def' ? { kind: 'base-def' } : undefined;
  }

  // `through` is the field of the definition being resolved that leads to
  // this shape, when the shape is a private field type's.
  async #addReasons(
    { lineage, refs, fields, refOf }: Shape,
    reasons: ReasonList,
    through?: string,
    visited = new Set<unknown>(),
  ) {
    visited.add(lineage.classes[0].cls);
    lineageReasons(
      lineage,
      refs,
      (name) => fields.get(name)?.owner,
      through,
      reasons,
    );
    for (let [name, { field, owner, type }] of fields) {
      if (!type) {
        // The marker in its place is among the reasons above.
        continue;
      }
      let { target } = type;
      let reachedBy = through ?? name;
      if (target.kind === 'non-realm' || target.kind === 'other') {
        reasons.add(lineage.classes[owner].ir, {
          code: codeOf(target.kind),
          field: reachedBy,
          at: owner === 0 && through === undefined ? undefined : refs[owner],
          span: field.span,
        });
      } else if (target.kind === 'class' && type.lineage) {
        let ref = refOf(target)!;
        if (exportedRefOf(target)) {
          fieldTypeReasons(
            type.lineage,
            lineageRefs(type.lineage, ref),
            reachedBy,
            reasons,
          );
        } else if (!visited.has(target.cls)) {
          // A type with no entry of its own has nowhere else to say why it is
          // rejected.
          await this.#addReasons(
            await this.#shapeOf(type.lineage, ref),
            reasons,
            reachedBy,
            visited,
          );
        }
      }
    }
  }
}

function baseDefDefinition(): Definition {
  return {
    type: 'field-def',
    codeRef: baseDefRef,
    displayName: null,
    fields: {},
    fieldDefs: {},
  };
}

function fieldDefinitionOf(
  field: FieldIR,
  fieldOrCard: CodeRef,
  // The type's; undefined for `BaseDef`.
  lineage: Lineage | undefined,
): FieldDefinition {
  let { computeVia, query, searchable } = field.options;
  let isLink = field.call === 'linksTo' || field.call === 'linksToMany';
  let serializerName = lineage && serializerNameOf(lineage);
  return {
    type: field.call,
    isPrimitive: Boolean(lineage?.classes.some(({ cls }) => cls.primitive)),
    isComputed: computeVia !== undefined,
    fieldOrCard,
    ...(serializerName ? { serializerName } : {}),
    ...(isLink && query !== undefined ? { query: query as Query } : {}),
    ...(searchable !== undefined ? { searchable } : {}),
  };
}

function displayNameOf({ classes }: Lineage): string | null {
  for (let { cls } of classes) {
    if (typeof cls.displayName === 'string') {
      return cls.displayName;
    }
  }
  return null;
}

// The names the base classes declare, which say nothing about a class that
// inherits one.
const BASE_DISPLAY_NAMES: Record<string, string> = {
  Card: 'CardDef',
  Field: 'FieldDef',
  Base: 'BaseDef',
};

// The name JavaScript gives an `export default class {}`: the variable the
// compiler assigns it to (`amd-transpile`).
const NAMELESS_DEFAULT = '__default$0';

// `depth` is how many of the classes to name; undefined for all of them.
function displayNamesOf(
  { classes, end }: Lineage,
  depth: number | undefined,
): string[] {
  return classes.slice(0, depth).map(({ cls }, i) => {
    let name = displayNameOf({ classes: classes.slice(i), end });
    return name === null ||
      (Object.hasOwn(BASE_DISPLAY_NAMES, name) &&
        BASE_DISPLAY_NAMES[name] !== cls.local)
      ? cls.local === 'default'
        ? NAMELESS_DEFAULT
        : cls.local
      : name;
  });
}

function serializerNameOf({ classes }: Lineage): SerializerName | undefined {
  let name = classes.find(({ cls }) => cls.serializerName !== undefined)?.cls
    .serializerName;
  return isSerializerName(name) ? name : undefined;
}

// Markers only a card or field class has.
const DEFINITION_MARKERS = new Set<UnreadReason>([
  'field-initializer',
  'operation-form',
  'non-literal-serializer',
  'serializer-override',
]);

// Whether a class is a card or field definition. A chain that reaches
// `BaseDef` always is. One that stops anywhere else is usually an ordinary
// class, such as a component, a command or an error, so it counts only when a
// class in it has members that belong to a definition; it is then a
// definition to reject.
function isDefinition({ classes, end }: Lineage): boolean {
  return (
    end === 'base-def' ||
    classes.some(
      ({ ir, cls }) =>
        cls.form === 'enumField' ||
        cls.fields.length > 0 ||
        cls.operations.length > 0 ||
        cls.primitive === true ||
        cls.serializerName !== undefined ||
        (cls.extends.kind === 'unread' &&
          cls.extends.reason === 'class-factory') ||
        // Commands have display names too, but they extend a package's class.
        (end !== 'non-realm' && cls.displayName !== undefined) ||
        ir.unread.some(
          ({ reason, span }) =>
            DEFINITION_MARKERS.has(reason) && contains(cls.span, span),
        ),
    )
  );
}

function isUnread(value: JsonLike | Unread): value is Unread {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as { kind?: unknown }).kind === 'unread'
  );
}

// An author may write a `$def` key of their own, holding anything.
function isRef(value: unknown): value is Ref {
  let ref = value as Partial<Record<string, unknown>> | null | undefined;
  switch (ref?.kind) {
    case 'local':
      return typeof ref.name === 'string';
    case 'import':
      return (
        typeof ref.specifier === 'string' && typeof ref.imported === 'string'
      );
    case 'namespace':
      return (
        typeof ref.specifier === 'string' && typeof ref.member === 'string'
      );
    default:
      return false;
  }
}
