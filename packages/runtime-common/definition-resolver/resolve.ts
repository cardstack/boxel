import type { CodeRef } from '../code-ref.ts';
import type { Definition, FieldDefinition } from '../definitions.ts';
import { internFieldDefinitions } from '../intern-field-definitions.ts';
import type {
  FieldIR,
  JsonLike,
  ModuleIR,
  Ref,
  Span,
} from '../module-ir/types.ts';
import type { Query } from '../query.ts';
import { rri } from '../realm-identifiers.ts';
import { isSerializerName, type SerializerName } from '../serializers/names.ts';
import type { ModuleSource } from '../translator/helpers.ts';
import {
  assertParsed,
  baseDefRef,
  canonical,
  cardDefRef,
  ClassGraph,
  type ClassNode,
  exportedRefOf,
  familyOf,
  lineageRefs,
  moduleOf,
  ResolutionFailure,
  type Lineage,
  type FieldType,
  type ResolvedField,
  type Target,
} from './class-graph.ts';
import { FormulaResolver, HelperTable } from './formulas.ts';
import {
  codeOf,
  fieldTypeReasons,
  hasDefinitionMembers,
  isDefinition,
  isUnread,
  lineageReasons,
  ReasonList,
} from './reasons.ts';
import type {
  RejectReason,
  ResolvedDefinition,
  ResolvedFieldDefinition,
  ResolvedIcon,
  ResolvedModule,
  ResolvedModuleDefinitions,
  ResolverContext,
} from './types.ts';

// Compiles one module's IR into its resolved definitions, one for each export
// that is a card or field definition. It runs no card code and loads no
// module: what it needs of other modules, the base realm's included, it reads
// from their IRs. A computed field written in JavaScript is translated to BXL
// from the module's authored source, with the functions it calls.
//
// An export is a definition when its `extends` chain reaches a base realm card
// or field class. A definition that reaches a form outside the supported
// syntax (ADR 066) is built as far as it goes and marked `rejected`, with a
// reason for each. One that can't be built at all, because a module it
// reaches is missing or doesn't parse, is an error instead.
export async function resolveModuleDefinitions(
  module: ModuleSource,
  context: ResolverContext,
): Promise<ResolvedModule> {
  let { ir } = module;
  let graph = new ClassGraph(context, module);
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
      if (target?.kind === 'other' && target.ir) {
        // Whether it is a definition can't be told of a module past a limit.
        assertParsed(target.ir);
      }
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
//
// `declaredAs` is the same for every ref that names the class. A class that
// isn't exported has as many refs as there are ways to reach it.
export async function resolveDefinition(
  codeRef: CodeRef,
  context: ResolverContext,
): Promise<
  (ResolvedModuleDefinitions[string] & { declaredAs?: string }) | undefined
> {
  let graph = new ClassGraph(context);
  try {
    return await new DefinitionResolver(graph, context).resolveRef(codeRef);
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

// What Node needs of a class to index a card with a value of it.
export interface DefinitionNeeds {
  // Why Node rejects the class, inherited reasons included. The modules are the
  // ones to change.
  rejectedFor: Pick<RejectReason, 'module'>[];
  // The types of its fields that Node reads too, a base realm's included. A
  // link that is only stored needs nothing of its type but whether it is a
  // card's or a file's, so its type is here only when its parents don't say.
  types: {
    node: ClassNode;
    // Whether Node reads everything the type needs, as it does for a contained
    // value and for a card that a formula or a searchable route leads to. For
    // a link that is only stored it reads the type's own definition, once a
    // card holds the link.
    whole: boolean;
  }[];
}

// Answers for the classes of `modules`, and for those `needsOf` leads to.
export class DefinitionInspector {
  #resolver: DefinitionResolver;

  constructor(
    modules: ModuleSource[],
    lookupModule: ResolverContext['lookupModule'],
  ) {
    let context: ResolverContext = {
      lookupModule,
      // An icon rejects no definition. A lowered operation can, when it names a
      // field Node left out of another definition, and that isn't reported.
      lookupIconModuleIR: async () => 'missing',
      lowerOperations: async () => ({ operations: {} }),
    };
    this.#resolver = new DefinitionResolver(
      new ClassGraph(context, ...modules),
      context,
    );
  }

  // Undefined when the class isn't a card or field definition. One that can't
  // be built is rejected for the module that is missing or doesn't parse, when
  // its own members say it is a definition: what it extends may be unknown.
  async needsOf(node: ClassNode): Promise<DefinitionNeeds | undefined> {
    try {
      return await this.#resolver.needsOf(node);
    } catch (error) {
      let { module } = resolutionErrorOf(error);
      return hasDefinitionMembers(node, 'other')
        ? { rejectedFor: [{ module: rri(module) }], types: [] }
        : undefined;
    }
  }
}

// Everything a definition holds but its operations and its formulas.
interface Shape {
  definition: Definition;
  lineage: Lineage;
  refs: CodeRef[];
  fields: Map<string, ResolvedField>;
  // The code ref of a class as this definition names it, or undefined when
  // nothing can name it.
  refOf(target: FieldType['target']): CodeRef | undefined;
}

// The names a type gives its instances that no field of it has.
function otherMembersOf(
  { classes }: Lineage,
  fields: Map<string, ResolvedField>,
): string[] {
  let names = new Set(classes.flatMap(({ cls }) => cls.otherMembers ?? []));
  return [...names].filter((name) => !fields.has(name)).sort();
}

class DefinitionResolver {
  #graph: ClassGraph;
  #context: ResolverContext;
  #formulas: FormulaResolver;

  constructor(graph: ClassGraph, context: ResolverContext) {
    this.#graph = graph;
    this.#formulas = new FormulaResolver(graph);
    this.#context = context;
  }

  async resolveRef(
    codeRef: CodeRef,
  ): Promise<
    { definition: ResolvedDefinition; declaredAs?: string } | undefined
  > {
    let target = await this.#targetOf(codeRef);
    let definition =
      target && (await this.resolve(target, await this.#canonicalRef(codeRef)));
    return (
      definition && {
        definition,
        ...(target?.kind === 'class'
          ? { declaredAs: `${moduleOf(target.ir)}#${target.cls.local}` }
          : {}),
      }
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
        typeName: BASE_DEF_DISPLAY_NAME,
        helpers: {},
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
    let thumbnailCapture =
      shape.definition.type === 'card-def'
        ? thumbnailCaptureOf(lineage)
        : undefined;
    let otherMembers = otherMembersOf(lineage, shape.fields);
    let { translated, ...computedFields } = await this.#computedFieldsOf(shape);
    return {
      ...shape.definition,
      ...computedFields,
      ...(operations ? { operations } : {}),
      extends: [
        ...shape.refs.slice(1, depth),
        ...(depth === undefined && lineage.end === 'base-def'
          ? [baseDefRef]
          : []),
      ],
      displayNames: displayNamesOf(lineage, depth),
      typeName:
        displayNameOf(lineage) ??
        (lineage.end === 'base-def' ? BASE_DEF_DISPLAY_NAME : null),
      ...(otherMembers.length > 0 ? { otherMembers } : {}),
      ...(serializerName ? { serializerName } : {}),
      ...(icon ? { icon } : {}),
      ...(thumbnailCapture !== undefined ? { thumbnailCapture } : {}),
      route: 'browser',
      translation: reasons.list.length
        ? { status: 'rejected', reasons: reasons.list }
        : translated.length
          ? { status: 'translated', fields: translated }
          : { status: 'authored' },
    };
  }

  async needsOf(node: ClassNode): Promise<DefinitionNeeds | undefined> {
    let lineage = await this.#graph.lineage(node);
    if (!isDefinition(lineage)) {
      return undefined;
    }
    let shape = await this.#shapeOf(
      lineage,
      exportedRefOf(node) ?? {
        module: moduleOf(node.ir),
        name: node.cls.local,
      },
    );
    let reasons = new ReasonList();
    await this.#addReasons(shape, reasons);
    await this.#operationsOf(shape, reasons);
    let formulas = Object.values(
      (await this.#computedFieldsOf(shape)).fieldDefs,
    ).flatMap(({ computed }) => computed ?? []);
    let reads = formulas.flatMap((formula) => formula.reads);
    let types: DefinitionNeeds['types'] = [];
    for (let [name, { field, type }] of shape.fields) {
      let isLink = field.call === 'linksTo' || field.call === 'linksToMany';
      if (
        type?.target.kind !== 'class' ||
        field.options.query !== undefined ||
        (!isLink && type.lineage?.classes.some(({ cls }) => cls.primitive))
      ) {
        continue;
      }
      let whole =
        !isLink ||
        field.options.searchable !== undefined ||
        reads.some((path) => path === name || path.startsWith(`${name}.`));
      if (whole || familyOf(type.lineage!).type === 'field-def') {
        types.push({ node: type.target, whole });
      }
    }
    for (let { as } of formulas) {
      let target = as && (await this.#targetOf(as));
      if (target?.kind === 'class') {
        types.push({ node: target, whole: true });
      }
    }
    return { rejectedFor: reasons.list, types };
  }

  // The definition's fields with their formulas, the helpers those reach, and
  // the names of the fields whose formula is a translation.
  async #computedFieldsOf({
    definition,
    lineage,
    refs,
    fields,
    refOf,
  }: Shape): Promise<
    Pick<ResolvedDefinition, 'fields' | 'fieldDefs' | 'helpers'> & {
      translated: string[];
    }
  > {
    let helpers = new HelperTable();
    let translated: string[] = [];
    let entries: [string, ResolvedFieldDefinition][] = [];
    for (let [name, id] of Object.entries(definition.fields)) {
      let computed = await this.#formulas.computedField(
        lineage,
        name,
        refOf,
        helpers,
      );
      if (computed && isUnread(fields.get(name)!.field.options.computeVia)) {
        translated.push(name);
      }
      let platformOwner = await this.#formulas.platformOwner(lineage, name);
      entries.push([
        name,
        {
          ...definition.fieldDefs[id],
          ...(computed ? { computed } : {}),
          ...(platformOwner === undefined
            ? {}
            : { computedBy: refs[platformOwner] }),
        },
      ]);
    }
    return {
      ...internFieldDefinitions(entries),
      helpers: helpers.entries,
      translated,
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
    let fields = await this.#graph.fields(lineage);
    // The order the card API reads a class's fields in: its own, then each
    // ancestor's, with a redeclared name read again where it recurs.
    let readOrder = lineage.classes.flatMap(({ cls }) =>
      cls.fields.map(({ name }) => name),
    );

    // A class with no identity of its own is named by a field that holds it.
    // When several do, the card API names it by the last one it read.
    let namedBy = new Map<unknown, string>();
    for (let name of readOrder) {
      let target = fields.get(name)!.type?.target;
      if (target?.kind === 'class') {
        namedBy.set(target.cls, name);
      }
    }
    let refOf = (target: FieldType['target']): CodeRef | undefined => {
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

  // The type's `@operation` declarations, an ancestor's included, lowered
  // against this definition's own fields. One that can't be read is left out,
  // for a reason the marker in its place gives, or that is added here when
  // only following its imports shows it, as it does that a module changes one
  // declared in another.
  async #operationsOf(
    shape: Shape,
    reasons: ReasonList,
  ): Promise<Definition['operations']> {
    let declarations: Record<string, unknown> = {};
    let classes = new Map<unknown, CodeRef | undefined>();
    // Which class of the lineage declares each operation.
    let declaredBy = new Map<string, number>();
    for (let [i, { ir, cls }] of shape.lineage.classes.entries()) {
      for (let { name, declaration, span } of cls.operations) {
        if (declaredBy.has(name)) {
          continue;
        }
        declaredBy.set(name, i);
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
    for (let { name, at, ir, span } of await this.#inheritedChanges(
      shape,
      declaredBy,
    )) {
      delete declarations[name];
      reasons.add(ir, { code: 'operation-form', at, span });
    }
    if (Object.keys(declarations).length === 0) {
      return undefined;
    }
    let others = new Map<Shape, CodeRef>();
    let { operations } = await this.#context.lowerOperations(declarations, {
      definition: shape.definition,
      lookupDefinition: async (codeRef) => {
        let found = await this.#lookupShape(codeRef);
        if (typeof found === 'object' && 'lineage' in found) {
          others.set(found, codeRef);
          return found.definition;
        }
        return found;
      },
      identifyCard: (def) => classes.get(def),
    });
    // When an operation is invalid, it may be because it names a field that
    // Node left out of another definition, so that definition's reasons for
    // leaving fields out are passed on. This also rejects some definitions
    // whose operations a tab finds invalid too.
    if (Object.values(operations).some(({ invalid }) => invalid)) {
      for (let [other, codeRef] of others) {
        let own = new ReasonList();
        await this.#addReasons(other, own);
        own.list = own.list.filter(
          ({ field }) =>
            field === undefined || !(field in other.definition.fields),
        );
        reasons.addThrough(codeRef, own);
      }
    }
    return operations;
  }

  // The changes that the modules of a type's lineage make to the operations it
  // has from another module. The browser runs those modules before it reads the
  // type, and every class that inherits an operation has the same object, so a
  // change made through one of them reaches them all.
  async #inheritedChanges(
    { lineage, refs }: Shape,
    declaredBy: Map<string, number>,
  ) {
    let found: { name: string; at?: CodeRef; ir: ModuleIR; span: Span }[] = [];
    let seen = new Set<ModuleIR>();
    for (let [i, { ir }] of lineage.classes.entries()) {
      if (seen.has(ir)) {
        continue;
      }
      seen.add(ir);
      for (let change of ir.inheritedChanges ?? []) {
        let names = [...declaredBy.keys()].filter(
          (name) => (change.name ?? name) === name,
        );
        if (names.length === 0) {
          continue;
        }
        let target = await this.#graph.resolve(change.through, ir);
        if (target.kind !== 'class') {
          continue;
        }
        let { classes } = await this.#graph.lineage(target);
        for (let name of names) {
          let changed = classes.find(({ cls }) =>
            cls.operations.some((o) => o.name === name),
          );
          if (changed?.cls === lineage.classes[declaredBy.get(name)!].cls) {
            let at = i === 0 ? undefined : refs[i];
            found.push({ name, at, ir, span: change.span });
          }
        }
      }
    }
    return found;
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
  async #lookupShape(
    codeRef: CodeRef,
  ): Promise<Shape | Definition | undefined> {
    try {
      let target = await this.#targetOf(codeRef);
      if (target?.kind === 'base-def') {
        return baseDefDefinition();
      }
      return target?.kind === 'class'
        ? await this.#shapeOf(await this.#graph.lineage(target), codeRef)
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
      let target = fields.get(codeRef.field)?.type?.target;
      return target?.kind === 'missing-export' ? undefined : target;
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
    lineageReasons(lineage, refs, through, reasons);
    for (let [name, { field, owner, type }] of fields) {
      let { ir } = lineage.classes[owner];
      for (let reason of await this.#formulas.reasons(lineage, name)) {
        reasons.add(reason.ir, {
          code: reason.code,
          field: through ?? name,
          at: owner === 0 && through === undefined ? undefined : refs[owner],
          span: reason.span,
        });
      }
      if (!type) {
        // The marker in its place is among the reasons above.
        continue;
      }
      let { target } = type;
      let reachedBy = through ?? name;
      if (
        target.kind === 'non-realm' ||
        target.kind === 'other' ||
        target.kind === 'missing-export'
      ) {
        reasons.add(ir, {
          code:
            target.kind === 'missing-export'
              ? 'missing-export'
              : codeOf(target.kind),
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
  let { computeVia, query, searchable, ownRealm } = field.options;
  let isLink = field.call === 'linksTo' || field.call === 'linksToMany';
  let serializerName = lineage && serializerNameOf(lineage);
  return {
    type: field.call,
    isPrimitive: Boolean(lineage?.classes.some(({ cls }) => cls.primitive)),
    isComputed: computeVia !== undefined || ownRealm === true,
    fieldOrCard,
    ...(serializerName ? { serializerName } : {}),
    ...(isLink && query !== undefined ? { query: query as Query } : {}),
    ...(searchable !== undefined ? { searchable } : {}),
    ...(ownRealm ? { ownRealm } : {}),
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

// What `BaseDef` declares, which a lineage doesn't hold.
const BASE_DEF_DISPLAY_NAME = 'Base';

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

// A class's captures add to those it inherits, and replace one of the same name
// whole, as `getCaptures` in `packages/base/card-api.gts` merges them.
function thumbnailCaptureOf({ classes }: Lineage): string | undefined {
  let merged = new Map<string, { useAsThumbnail: boolean }>();
  for (let { cls } of [...classes].reverse()) {
    if (cls.captures && !isUnread(cls.captures)) {
      for (let [name, capture] of Object.entries(cls.captures)) {
        merged.set(name, capture);
      }
    }
  }
  let thumbnails = [...merged].filter(
    ([, { useAsThumbnail }]) => useAsThumbnail,
  );
  return thumbnails.length === 1 ? thumbnails[0][0] : undefined;
}

function serializerNameOf({ classes }: Lineage): SerializerName | undefined {
  let name = classes.find(({ cls }) => cls.serializerName !== undefined)?.cls
    .serializerName;
  return isSerializerName(name) ? name : undefined;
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
