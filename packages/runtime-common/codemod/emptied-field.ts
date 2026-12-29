import {
  ResolutionFailure,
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
// most such types are primitive. A path that can't be followed counts as one
// that may be empty.
export async function emptiedField(
  graph: ClassGraph,
  node: ClassNode,
  field: FieldIR,
  undefinedWhen: UndefinedWhen,
): Promise<EmptiedKind | undefined> {
  let kind = await emptyValueOf(graph, field, node.ir);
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
): Promise<EmptiedKind | undefined> {
  if (field.call === 'containsMany' || field.call === 'linksToMany') {
    return 'list';
  }
  let type =
    field.call === 'contains' ? await typeOf(graph, field, ir) : undefined;
  let lineage = type && (await found(graph.lineage(type)));
  return lineage?.end === 'base-def' &&
    !lineage.classes.some(({ cls }) => cls.primitive)
    ? 'compound'
    : undefined;
}

// Whether the last field of a path may be `undefined` on a card that has the
// ones before it: a link, or a primitive value.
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
      return (await emptyValueOf(graph, field, ir)) === undefined;
    }
    let type = await typeOf(graph, field, ir);
    return type ? await mayBeEmpty(graph, type, rest) : true;
  }
  return true;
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
