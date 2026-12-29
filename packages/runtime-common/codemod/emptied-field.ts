import {
  ResolutionFailure,
  inBaseRealm,
  type ClassGraph,
  type ClassNode,
} from '../definition-resolver/class-graph.ts';
import type { FieldIR, ModuleIR } from '../module-ir/types.ts';
import type { UndefinedWhen } from '../translator/translate.ts';

// Which empty value card-api gives a computed field that has one when its
// JavaScript returns `undefined`: an empty list, or a new instance of a
// compound type.
export type EmptiedKind = 'list' | 'compound';

// Whether a computed field of `node` goes from its empty value to `null` once
// it is a formula, since a formula has only `null` for `undefined`.
// `undefinedWhen` says when its JavaScript gives `undefined`.
//
// A `contains` whose type can't be followed to a base class isn't one, since
// most such types are primitive. `onUnread` is told of the import that couldn't
// be read, when that is why. A path that can't be followed counts as one that
// may be empty.
export async function emptiedField(
  graph: ClassGraph,
  node: ClassNode,
  field: FieldIR,
  undefinedWhen: UndefinedWhen,
  onUnread: (specifier: string, from: ModuleIR) => Promise<void>,
): Promise<EmptiedKind | undefined> {
  let kind = await emptyValueOf(graph, field, node.ir, onUnread);
  if (!kind || undefinedWhen === true) {
    return kind;
  }
  for (let path of undefinedWhen) {
    if (await mayBeEmpty(graph, node, path.split('.'))) {
      return kind;
    }
  }
  return undefined;
}

// `ir` is the module that declares the field.
async function emptyValueOf(
  graph: ClassGraph,
  field: FieldIR,
  ir: ModuleIR,
  onUnread?: (specifier: string, from: ModuleIR) => Promise<void>,
): Promise<EmptiedKind | undefined> {
  if (field.call === 'containsMany' || field.call === 'linksToMany') {
    return 'list';
  }
  if (field.call !== 'contains') {
    return undefined;
  }
  let ref = field.type;
  let seen = new Set<ClassNode['cls']>();
  while (ref.kind !== 'unread') {
    let target = await found(graph.resolve(ref, ir));
    if (!target && 'specifier' in ref) {
      await onUnread?.(ref.specifier, ir);
    }
    if (target?.kind === 'base-def') {
      return 'compound';
    }
    if (
      target?.kind !== 'class' ||
      target.cls.primitive ||
      seen.has(target.cls)
    ) {
      return undefined;
    }
    seen.add(target.cls);
    ({ ir } = target);
    ref = target.cls.extends;
  }
  return undefined;
}

// Whether the last field of a path may be `undefined` or `null` on a card that
// has the ones before it: a link, a primitive value other than a boolean, or a
// computed field, whose formula may give `null` whatever its type.
async function mayBeEmpty(
  graph: ClassGraph,
  node: ClassNode,
  [name, ...rest]: string[],
): Promise<boolean> {
  let classes = (await found(graph.lineage(node)))?.classes ?? [node];
  for (let { ir, cls } of classes) {
    let field = cls.fields.find((field) => field.name === name);
    if (!field) {
      continue;
    }
    if (rest.length === 0) {
      return (
        field.options.computeVia !== undefined ||
        ((await emptyValueOf(graph, field, ir)) === undefined &&
          !(await isBoolean(graph, field, ir)))
      );
    }
    let type = await typeOf(graph, field, ir);
    return type ? await mayBeEmpty(graph, type, rest) : true;
  }
  return true;
}

// card-api gives an unset boolean `false`.
async function isBoolean(
  graph: ClassGraph,
  field: FieldIR,
  ir: ModuleIR,
): Promise<boolean> {
  let type =
    field.call === 'contains' ? await typeOf(graph, field, ir) : undefined;
  let lineage = type && (await found(graph.lineage(type)));
  return !!lineage?.classes.some(
    ({ ir, cls }) => cls.local === 'BooleanField' && inBaseRealm(ir),
  );
}

async function typeOf(
  graph: ClassGraph,
  { type }: FieldIR,
  ir: ModuleIR,
): Promise<ClassNode | undefined> {
  let target =
    type.kind === 'unread' ? undefined : await found(graph.resolve(type, ir));
  return target?.kind === 'class' ? target : undefined;
}

// What the graph finds, or undefined when a module on the way there can't be
// read.
async function found<T>(finding: Promise<T>): Promise<T | undefined> {
  try {
    return await finding;
  } catch (error) {
    if (error instanceof ResolutionFailure) {
      return undefined;
    }
    throw error;
  }
}
