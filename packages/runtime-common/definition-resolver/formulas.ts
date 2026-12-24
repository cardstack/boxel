import { analyzeBxlFormula, type BxlFormulaAnalysis } from '@cardstack/bxl';

import type { CodeRef } from '../code-ref.ts';
import type {
  ClassIR,
  FieldIR,
  FormulaIR,
  HelperIR,
  ModuleIR,
  Span,
} from '../module-ir/types.ts';
import {
  exportedRefOf,
  inBaseRealm,
  moduleOf,
  ResolutionFailure,
  type ClassGraph,
  type ClassNode,
  type Lineage,
  type ResolvedField,
  type Target,
} from './class-graph.ts';
import { holdsOneDef } from './definition-markers.ts';
import { contains, isDefinition, isUnread } from './reasons.ts';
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
  // What `{ as }` names, and its lineage when that is a class.
  as?: Target;
  shape?: Lineage;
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
    // The keys of the formula's helpers added so far. Many can call the same
    // one, so each is followed once.
    added = new Map<string, string>(),
  ): string {
    let known = added.get(name);
    if (known !== undefined) {
      return known;
    }
    let calls = helperCalls[name].map((callee) =>
      this.add(callee, helpers, helperCalls, added),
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
    added.set(name, key);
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

  // Why the formula of one of a type's fields rejects the type. A marker in
  // place of a formula is reported with the class's other markers.
  async reasons(lineage: Lineage, name: string): Promise<FormulaReason[]> {
    let fields = await this.#graph.fields(lineage);
    let { field, owner } = fields.get(name)!;
    let formula = field.options.computeVia;
    if (!formula || isUnread(formula)) {
      return [];
    }
    let { ir } = lineage.classes[owner];
    let { reasons, as } = await this.#read(formula, ir);
    return as?.kind === 'class' && !canName(as, fields)
      ? [...reasons, { code: 'bxl-options', ir, span: formula.span }]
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
      (await this.reasons(lineage, name)).length > 0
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
    let misnamed = false;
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
        misnamed = true;
        reasons.push({
          code: holdsOneDef(helper)
            ? 'helper-name-mismatch'
            : 'helper-not-one-def',
          ir: declaring,
          span: helper.span,
        });
      }
    }
    let as = formula.as && (await this.#graph.resolve(formula.as, ir));
    let shape =
      as?.kind === 'class' ? await this.#graph.lineage(as) : undefined;
    if (as && as.kind !== 'base-def' && !(shape && isDefinition(shape))) {
      reasons.push({ code: 'bxl-options', ir, span: formula.span });
    }
    if (helpers.size < Object.keys(formula.with).length || misnamed) {
      // The analysis would report the same helpers again, as unknown names or
      // mismatched keys.
      return { reasons, helpers, as, shape };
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
      // What a helper is called by and what it can call are both up to the
      // formula's `bxl.with`.
      let at =
        key === undefined ||
        code === 'with-key-mismatch' ||
        code === 'unknown-helper'
          ? undefined
          : helpers.get(key);
      reasons.push(
        at
          ? { code, ir: at.ir, span: at.helper.span }
          : { code, ir, span: formula.span },
      );
    }
    return { reasons, helpers, analysis, as, shape };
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
    if (!formula || !visit(seen, lineage, name)) {
      return undefined;
    }
    let { ir } = lineage.classes[owner];
    if (isUnread(formula) && inBaseRealm(ir)) {
      // The base realm's JavaScript is platform code, which reads no query
      // field.
      return undefined;
    }
    // A field with no formula to evaluate has no value to read, even though
    // the definition that reads it isn't the one rejected for it.
    let read = isUnread(formula)
      ? undefined
      : await orUnresolved(this.#read(formula, ir));
    let reasons = read && (await orUnresolved(this.reasons(lineage, name)));
    if (!read?.analysis || !reasons || reasons.length > 0) {
      return unresolved(pathTo(base, name));
    }
    let { reads, wholeReads, elementReads, returnedReads } = read.analysis;
    // Returning a value reads nothing inside it unless `{ as }` copies its
    // fields into an instance of another class. Without `{ as }` the field holds the value
    // itself, and the row leaves out that value's own query fields, as it does
    // for the field the value came from.
    let extents: [Extent, string[]][] = [
      ['value', reads],
      ['whole', wholeReads],
      ['elements', elementReads],
      [await this.#shapesIn(read.shape), read.shape ? returnedReads : []],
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
    if (Array.isArray(extent)) {
      let value = last ? last.type?.lineage : lineage;
      for (let shape of value ? extent : []) {
        let taint = await this.#taintOfShape(value!, shape, at, seen);
        if (taint) {
          return taint;
        }
      }
      return undefined;
    }
    return last
      ? await this.#taintInsideField(last, at, seen)
      : await this.#taintInside(lineage, at, seen);
  }

  // The class `{ as }` names and those its fields contain, each of which part
  // of the formula's value is made an instance of.
  async #shapesIn(shape: Lineage | undefined): Promise<Lineage[]> {
    let shapes = shape ? [shape] : [];
    for (let lineage of shapes) {
      let fields = await orUnresolved(this.#graph.fields(lineage));
      for (let { field, type } of fields?.values() ?? []) {
        let inner = type?.lineage;
        if (
          isContained(field) &&
          inner &&
          !shapes.some((s) => s.classes[0].cls === inner.classes[0].cls)
        ) {
          shapes.push(inner);
        }
      }
    }
    return shapes;
  }

  // The taint of a value made an instance of `shape`, which reads only the
  // fields `shape` stores, and nothing inside a link. A value that is already
  // one is kept as it is, which reads nothing.
  async #taintOfShape(
    value: Lineage,
    shape: Lineage,
    path: string,
    seen: Seen,
  ): Promise<Taint | undefined> {
    let { cls: target } = shape.classes[0];
    if (
      value.classes.some(({ cls }) => cls === target) ||
      !visit(seen, value, target)
    ) {
      return undefined;
    }
    let from = await orUnresolved(this.#graph.fields(value));
    let to = await orUnresolved(this.#graph.fields(shape));
    if (!from || !to) {
      return unresolved(path);
    }
    for (let [name, { field, type }] of to) {
      let resolved = from.get(name);
      if (!resolved || field.options.computeVia) {
        continue;
      }
      let taint = await this.#taintOfStep(value, name, resolved, path, seen);
      if (
        !taint &&
        isContained(field) &&
        resolved.type?.lineage &&
        type?.lineage
      ) {
        taint = await this.#taintOfShape(
          resolved.type.lineage,
          type.lineage,
          pathTo(path, name),
          seen,
        );
      }
      if (taint) {
        return taint;
      }
    }
    return undefined;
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
// it, its elements, which are its fields when it isn't a list, everything, or
// what making it an instance of any of some classes reads.
type Extent = 'value' | 'elements' | 'whole' | Lineage[];

// What a search has followed on each class: a computed field, by name; the
// value made an instance of another class; or, with no `what`, all of it.
type Seen = { cls: ClassIR; what?: string | ClassIR }[];

function visit(seen: Seen, lineage: Lineage, what?: string | ClassIR) {
  let { cls } = lineage.classes[0];
  if (seen.some((s) => s.cls === cls && s.what === what)) {
    return false;
  }
  seen.push({ cls, what });
  return true;
}

// Whether a type with these fields can refer to a class: by its export, or by
// a field that holds it.
function canName(node: ClassNode, fields: Map<string, ResolvedField>) {
  return (
    exportedRefOf(node) !== undefined ||
    [...fields.values()].some(
      ({ type }) =>
        type?.target.kind === 'class' && type.target.cls === node.cls,
    )
  );
}

function isContained({ call }: FieldIR): boolean {
  return call === 'contains' || call === 'containsMany';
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
