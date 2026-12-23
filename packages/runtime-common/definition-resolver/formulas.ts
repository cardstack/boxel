import { analyzeBxlFormula, type BxlFormulaAnalysis } from '@cardstack/bxl';

import type { CodeRef } from '../code-ref.ts';
import type {
  FieldIR,
  FormulaIR,
  HelperIR,
  ModuleIR,
  Span,
} from '../module-ir/types.ts';
import {
  moduleOf,
  ResolutionFailure,
  type ClassGraph,
  type Lineage,
  type ResolvedField,
  type Target,
} from './class-graph.ts';
import { contains, isUnread } from './reasons.ts';
import type {
  ComputedField,
  RejectCode,
  ResolvedHelper,
  Taint,
} from './types.ts';

// A reason a formula rejects the definitions that have it. `ir` is the module
// the span is in: the formula's, or a helper's.
interface FormulaReason {
  code: RejectCode;
  ir: ModuleIR;
  span: Span;
}

interface HelperNode {
  ir: ModuleIR;
  helper: HelperIR;
}

// What can be said of a formula from its source and its helpers' alone, so it
// is the same for every definition that has it.
interface ReadFormula {
  reasons: FormulaReason[];
  // The helpers passed to `bxl.with`, by key.
  helpers: Map<string, HelperNode>;
  // Undefined when a helper can't be read.
  analysis?: BxlFormulaAnalysis;
  // The class `{ as }` names.
  as?: Target;
}

type RefOf = (target: Target) => CodeRef | undefined;

// The helpers of one definition. Helpers are the same entry when they have the
// same declaration and call the same entries: what a helper calls comes from
// the formula's `bxl.with`, so one declaration can call different helpers in
// two formulas.
export class HelperTable {
  entries: { [key: string]: ResolvedHelper } = {};
  #keys = new Map<string, string>();

  // Adds a helper and those it calls, and returns its key. The calls have no
  // cycle: a formula with one is rejected.
  add(
    name: string,
    helpers: Map<string, HelperNode>,
    helperCalls: Record<string, string[]>,
  ): string {
    let calls = helperCalls[name].map((callee) =>
      this.add(callee, helpers, helperCalls),
    );
    let { ir, helper } = helpers.get(name)!;
    let defined = { module: moduleOf(ir), name: helper.exported };
    let identity = JSON.stringify([defined.module, defined.name, calls]);
    let key = this.#keys.get(identity);
    if (key === undefined) {
      key = name;
      for (let n = 2; Object.hasOwn(this.entries, key); n++) {
        key = `${name}#${n}`;
      }
      this.#keys.set(identity, key);
      this.entries[key] = {
        defined,
        mode: helper.mode,
        source: helper.source,
        calls,
      };
    }
    return key;
  }
}

// Reads the BXL formulas of computed fields: the helpers they reach, the paths
// they read, why one can't be a computed field, and whether one depends on a
// query's results.
export class FormulaResolver {
  #graph: ClassGraph;
  #formulas = new Map<FormulaIR, Promise<ReadFormula>>();

  constructor(graph: ClassGraph) {
    this.#graph = graph;
  }

  // Why the field's formula rejects a definition that has it. `refOf` names a
  // class as that definition does. A marker in place of a formula is reported
  // with the class's other markers.
  async reasons(
    { options: { computeVia } }: FieldIR,
    ir: ModuleIR,
    refOf: RefOf,
  ): Promise<FormulaReason[]> {
    if (!computeVia || isUnread(computeVia)) {
      return [];
    }
    let { reasons, as } = await this.#read(computeVia, ir);
    return as && !refOf(as)
      ? [...reasons, { code: 'bxl-options', ir, span: computeVia.span }]
      : reasons;
  }

  // The `computed` entry of a definition's field, whose helpers it adds to
  // `table`. Undefined when the field has no formula, or one that rejects.
  async computedField(
    lineage: Lineage,
    name: string,
    refOf: RefOf,
    table: HelperTable,
  ): Promise<ComputedField | undefined> {
    let resolved = (await this.#graph.fields(lineage)).get(name)!;
    let formula = resolved.field.options.computeVia;
    let { ir } = lineage.classes[resolved.owner];
    if (
      !formula ||
      isUnread(formula) ||
      (await this.reasons(resolved.field, ir, refOf)).length > 0
    ) {
      return undefined;
    }
    let { helpers, analysis, as } = await this.#read(formula, ir);
    let { calls, helperCalls, reads } = analysis!;
    let asRef = as && refOf(as);
    let tainted = await this.#taintOfField(lineage, name, resolved, '', []);
    return {
      mode: formula.mode,
      source: formula.source,
      with: Object.fromEntries(
        calls.map((call) => [call, table.add(call, helpers, helperCalls)]),
      ),
      ...(asRef ? { as: asRef } : {}),
      reads,
      ...(tainted ? { tainted } : {}),
    };
  }

  async #read(formula: FormulaIR, ir: ModuleIR): Promise<ReadFormula> {
    let read = this.#formulas.get(formula);
    if (!read) {
      read = this.#readFormula(formula, ir);
      this.#formulas.set(formula, read);
    }
    return await read;
  }

  async #readFormula(formula: FormulaIR, ir: ModuleIR): Promise<ReadFormula> {
    let reasons: FormulaReason[] = [];
    let helpers = new Map<string, HelperNode>();
    for (let [key, ref] of Object.entries(formula.with)) {
      let target = await this.#graph.resolve(ref, ir);
      let declaring = target.kind === 'other' ? target.ir : undefined;
      let helper = target.kind === 'other' ? target.helper : undefined;
      if (!declaring || !helper) {
        reasons.push(
          interpolatedHelper(declaring) ?? {
            code: 'helper-not-one-def',
            ir,
            span: formula.span,
          },
        );
        continue;
      }
      helpers.set(key, { ir: declaring, helper });
      if (helper.exported !== helper.defName) {
        reasons.push({
          code: 'helper-name-mismatch',
          ir: declaring,
          span: helper.span,
        });
      }
    }
    let as = formula.as && (await this.#graph.resolve(formula.as, ir));
    if (reasons.length > 0) {
      // The analysis would report the same helpers again, as unknown names or
      // mismatched keys.
      return { reasons, helpers, as };
    }
    let analysis = analyzeBxlFormula({
      mode: formula.mode,
      source: formula.source,
      with: Object.fromEntries(
        [...helpers].map(
          ([
            key,
            {
              helper: { mode, source },
            },
          ]) => [key, { mode, source }],
        ),
      ),
    });
    for (let { code, helper: key } of analysis.violations) {
      // The key is written in the formula, whatever helper it names.
      let at =
        key === undefined || code === 'with-key-mismatch'
          ? undefined
          : helpers.get(key);
      reasons.push(
        at
          ? { code, ir: at.ir, span: at.helper.span }
          : { code, ir, span: formula.span },
      );
    }
    return { reasons, helpers, analysis, as };
  }

  // The first query field or unresolvable path that a computed field's value
  // depends on, itself or through other computed fields. The taint's path
  // starts at `base`, the path of the value that has the field. `seen` is
  // what the search has visited, so types and formulas that lead back to
  // themselves stop.
  //
  // Types are the declared ones: a card of a subtype may hold a query field
  // that its declared type doesn't have.
  async #taintOfField(
    lineage: Lineage,
    name: string,
    { field, owner }: ResolvedField,
    base: string,
    seen: Seen,
  ): Promise<Taint | undefined> {
    let formula = field.options.computeVia;
    // What a JavaScript computed field reads isn't known. One in a realm
    // rejects its own definition; the base realm's are platform code.
    if (!formula || isUnread(formula) || !visit(seen, lineage, name)) {
      return undefined;
    }
    let read = await orUnresolved(
      this.#read(formula, lineage.classes[owner].ir),
    );
    if (!read) {
      return unresolved(pathTo(base, name));
    }
    if (!read.analysis) {
      return undefined;
    }
    let { reads, wholeReads, elementReads, returnedReads } = read.analysis;
    let extents: [Extent, string[]][] = [
      ['value', reads],
      ['whole', wholeReads],
      ['elements', elementReads],
      // Making an instance of a class reads everything in the value.
      ['whole', read.as ? returnedReads : []],
    ];
    for (let [extent, paths] of extents) {
      for (let path of paths) {
        let taint = await this.#taintOfRead(lineage, base, path, extent, seen);
        if (taint) {
          return taint;
        }
      }
    }
    return undefined;
  }

  async #taintOfRead(
    lineage: Lineage,
    base: string,
    path: string,
    extent: Extent,
    seen: Seen,
  ): Promise<Taint | undefined> {
    let at = base;
    let from: Lineage | undefined = lineage;
    let last: ResolvedField | undefined;
    for (let name of path === '' ? [] : path.split('.')) {
      let container = at;
      at = pathTo(at, name);
      if (last?.type?.target.kind === 'class' && isPrimitive(from!)) {
        // A primitive's value is plain data, whatever is in it.
        return undefined;
      }
      let resolved: ResolvedField | undefined =
        from && (await orUnresolved(this.#graph.fields(from)))?.get(name);
      if (!resolved) {
        return unresolved(at);
      }
      let taint = await this.#taintOfStep(
        from!,
        name,
        resolved,
        container,
        seen,
      );
      if (taint) {
        return taint;
      }
      last = resolved;
      from = resolved.type?.lineage;
    }
    let isList =
      last?.field.call === 'containsMany' || last?.field.call === 'linksToMany';
    if (extent === 'value' || (extent === 'elements' && isList)) {
      return undefined;
    }
    return last
      ? await this.#taintInsideField(last, at, seen)
      : await this.#taintInside(lineage, at, seen);
  }

  // The taint of one field's own value.
  async #taintOfStep(
    lineage: Lineage,
    name: string,
    resolved: ResolvedField,
    base: string,
    seen: Seen,
  ): Promise<Taint | undefined> {
    return isQueryField(resolved.field)
      ? { reason: 'reads-query-field', path: pathTo(base, name) }
      : await this.#taintOfField(lineage, name, resolved, base, seen);
  }

  async #taintInsideField(
    { type }: ResolvedField,
    path: string,
    seen: Seen,
  ): Promise<Taint | undefined> {
    if (type?.target.kind === 'base-def') {
      return undefined;
    }
    return type?.lineage
      ? await this.#taintInside(type.lineage, path, seen)
      : unresolved(path);
  }

  // The taint of a value read whole: every field of it, and of what those
  // hold.
  async #taintInside(
    lineage: Lineage,
    path: string,
    seen: Seen,
  ): Promise<Taint | undefined> {
    if (!visit(seen, lineage)) {
      return undefined;
    }
    let fields = await orUnresolved(this.#graph.fields(lineage));
    if (!fields || lineage.end !== 'base-def') {
      return unresolved(path);
    }
    for (let [name, resolved] of fields) {
      let taint =
        (await this.#taintOfStep(lineage, name, resolved, path, seen)) ??
        (await this.#taintInsideField(resolved, pathTo(path, name), seen));
      if (taint) {
        return taint;
      }
    }
    return undefined;
  }
}

// How much of the value at a path is read: the value without what is inside
// it, its elements, which are its fields when it isn't a list, or everything.
type Extent = 'value' | 'elements' | 'whole';

// The computed fields a search has followed, by name, and the classes it has
// read whole, with no name.
type Seen = { cls: unknown; name?: string }[];

function visit(seen: Seen, lineage: Lineage, name?: string): boolean {
  let { cls } = lineage.classes[0];
  if (seen.some((s) => s.cls === cls && s.name === name)) {
    return false;
  }
  seen.push({ cls, name });
  return true;
}

function unresolved(path: string): Taint {
  return { reason: 'unresolved-read', path };
}

function pathTo(base: string, name: string): string {
  return base === '' ? name : `${base}.${name}`;
}

function isQueryField({ call, options }: FieldIR): boolean {
  return (
    (call === 'linksTo' || call === 'linksToMany') &&
    options.query !== undefined
  );
}

function isPrimitive({ classes }: Lineage): boolean {
  return classes.some(({ cls }) => cls.primitive);
}

// Undefined when a module it needs is missing or doesn't parse. The definition
// that reaches such a module can't be built, but one that only reads through
// it can.
async function orUnresolved<T>(pending: Promise<T>): Promise<T | undefined> {
  try {
    return await pending;
  } catch (error) {
    if (error instanceof ResolutionFailure) {
      return undefined;
    }
    throw error;
  }
}

// The parser keeps no entry for a helper literal with a `${…}` in it, only the
// marker, which nothing ties to the export's name. So a value that isn't a
// helper is taken for one when its module has such a marker outside every
// class.
function interpolatedHelper(
  ir: ModuleIR | undefined,
): FormulaReason | undefined {
  let marker = ir?.unread.find(
    ({ reason, span }) =>
      reason === 'bxl-interpolation' &&
      !ir.classes.some((cls) => contains(cls.span, span)),
  );
  return marker && { code: marker.reason, ir: ir!, span: marker.span };
}
