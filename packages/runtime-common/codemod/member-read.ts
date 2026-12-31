import type * as t from '@babel/types';

import {
  ResolutionFailure,
  type ClassGraph,
  type ClassNode,
} from '../definition-resolver/class-graph.ts';
import { parseProgram } from '../module-ir/parse.ts';
import type { ClassIR, ModuleIR, Ref, Unread } from '../module-ir/types.ts';

// Finds the paths a formula reads that lead to a class member that isn't a
// field: a getter, a method or a plain property. JavaScript reads one off the
// card, and a formula, which sees only a card's fields, gets `null`.
//
// Types are the declared ones. A name that neither they nor their parents
// declare isn't one of these, since a card of a subtype may have such a field.
export class MemberReads {
  #graph: ClassGraph;
  #members = new Map<ModuleIR, Promise<Map<number, Set<string>>>>();

  constructor(graph: ClassGraph) {
    this.#graph = graph;
  }

  // Whether any of the dotted `paths`, read from a card or field of `node`,
  // leads to one.
  async readsMember(node: ClassNode, paths: string[]): Promise<boolean> {
    for (let path of paths) {
      if (path !== '' && (await this.#leadsToMember(node, path.split('.')))) {
        return true;
      }
    }
    return false;
  }

  async #leadsToMember(start: ClassNode, path: string[]): Promise<boolean> {
    let node: ClassNode | undefined = start;
    for (let name of path) {
      let field: { type: Ref | Unread; ir: ModuleIR } | undefined;
      let seen = new Set<ClassIR>();
      while (node && !field) {
        let { ir, cls }: ClassNode = node;
        if (cls.primitive || seen.has(cls)) {
          return false;
        }
        seen.add(cls);
        let own = cls.fields.find((f) => f.name === name);
        if (own) {
          field = { type: own.type, ir };
        } else if ((await this.#membersOf(node)).has(name)) {
          return true;
        } else {
          node = await this.#classNamed(cls.extends, ir);
        }
      }
      if (!field) {
        return false;
      }
      node = await this.#classNamed(field.type, field.ir);
    }
    return false;
  }

  // The class a reference names, or undefined when it names none or a module
  // on the way there can't be read.
  async #classNamed(
    ref: Ref | Unread,
    from: ModuleIR,
  ): Promise<ClassNode | undefined> {
    if (ref.kind === 'unread') {
      return undefined;
    }
    try {
      let target = await this.#graph.resolve(ref, from);
      return target.kind === 'class' ? target : undefined;
    } catch (error) {
      if (error instanceof ResolutionFailure) {
        return undefined;
      }
      throw error;
    }
  }

  async #membersOf({ ir, cls }: ClassNode): Promise<Set<string>> {
    let members = this.#members.get(ir);
    if (!members) {
      members = readMembers(this.#graph.withSource(ir).source);
      this.#members.set(ir, members);
    }
    return (await members).get(cls.span.start) ?? new Set();
  }
}

// The names each class in a module gives its instances other than by a field,
// by where the class starts.
async function readMembers(source: string): Promise<Map<number, Set<string>>> {
  let classes = new Map<number, Set<string>>();
  let { program } = await parseProgram(source);
  program.traverse({
    Class({ node }) {
      classes.set(
        node.start!,
        new Set(node.body.body.flatMap((member) => memberName(member) ?? [])),
      );
    },
  });
  return classes;
}

function memberName(member: t.ClassBody['body'][number]): string | undefined {
  if (
    (member.type !== 'ClassMethod' &&
      member.type !== 'ClassProperty' &&
      member.type !== 'ClassAccessorProperty') ||
    member.static ||
    member.computed ||
    // A setter alone reads as `undefined`, and `declare` gives no value.
    (member.type === 'ClassMethod' &&
      (member.kind === 'set' || member.kind === 'constructor')) ||
    (member.type !== 'ClassMethod' && member.declare)
  ) {
    return undefined;
  }
  return member.key.type === 'Identifier'
    ? member.key.name
    : member.key.type === 'StringLiteral'
      ? member.key.value
      : undefined;
}
