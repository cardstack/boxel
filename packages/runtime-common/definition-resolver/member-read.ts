import type { ClassIR, ModuleIR, Ref, Unread } from '../module-ir/types.ts';
import {
  ResolutionFailure,
  type ClassGraph,
  type ClassNode,
} from './class-graph.ts';

// Finds the paths a formula reads that lead to a class member that isn't a
// field: a getter, a method or a plain property. JavaScript reads one off the
// card, and a formula, which sees only a card's fields, gets `null`.
//
// Types are the declared ones. A name that neither they nor their parents
// declare isn't one of these, since a card of a subtype may have such a field.
export class MemberReads {
  #graph: ClassGraph;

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
        } else if (cls.otherMembers?.includes(name)) {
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
}
