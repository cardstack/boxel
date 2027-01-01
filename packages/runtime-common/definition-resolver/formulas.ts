import type { BxlFormulaAnalysis } from '@cardstack/bxl';

import type { CodeRef } from '../code-ref.ts';
import type {
  ClassIR,
  FieldIR,
  FormulaIR,
  ModuleIR,
  Ref,
  Unread,
} from '../module-ir/types.ts';
import { HelperTranslator } from '../translator/helpers.ts';
import {
  asTrackedBxl,
  type CaughtFallback,
  type UndefinedWhen,
} from '../translator/translate.ts';
import {
  canonical,
  exportedRefOf,
  inBaseRealm,
  ResolutionFailure,
  type ClassGraph,
  type ClassNode,
  type Lineage,
  type ResolvedField,
  type Target,
} from './class-graph.ts';
import {
  analyzeFormula,
  readAuthoredFormula,
  type FormulaReason,
  type HelperNode,
  type Literal,
  type PassedHelper,
} from './formula-reasons.ts';
import { MemberReads } from './member-read.ts';
import { isDefinition, isUnread, mayHideField } from './reasons.ts';
import type { ComputedField, ResolvedHelper, Taint } from './types.ts';

// What can be said of a formula from its source and its helpers' alone, so it
// is the same for every definition that has it.
interface ReadFormula {
  reasons: FormulaReason[];
  // Undefined for a JavaScript body that doesn't translate.
  literal?: Literal;
  // The helpers passed to `bxl.with`, by key.
  helpers: Map<string, HelperNode>;
  // Undefined when the formula or a helper can't be read.
  analysis?: BxlFormulaAnalysis;
  // What `{ as }` names, and its lineage when that is a class.
  as?: Target;
  shape?: Lineage;
  caught?: CaughtFallback;
  // On a JavaScript body, which reads it converts where they may be `undefined`.
  converts?: UndefinedWhen;
}

type RefOf = (target: Target) => CodeRef | undefined;

// The helpers of one definition. Helpers are the same entry when they have the
// same declaration and source and call the same entries: what a helper calls
// comes from the formula's `bxl.with`, so one declaration can call different
// helpers in two formulas, and a helper the translator gives has `js_null`
// where the one a codemod wrote under its name has `null`.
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
    let { defined, mode, source } = helpers.get(name)!;
    let identity = JSON.stringify([
      defined.module,
      defined.name,
      source,
      calls,
    ]);
    let key = this.#keys.get(identity);
    if (key === undefined) {
      key = name;
      for (let n = 2; Object.hasOwn(this.entries, key); n++) {
        key = `${name}#${n}`;
      }
      this.#keys.set(identity, key);
      this.entries[key] = { defined, mode, source, calls };
    }
    added.set(name, key);
    return key;
  }
}

// Reads the BXL formulas of computed fields: the helpers they reach, the paths
// they read, why one can't be a computed field, and whether one depends on a
// query's results. A JavaScript body is read as the formula the translator
// gives for it, which is the one the codemod writes in its place but for
// `js_null`, which says that a `null` is the JavaScript's own.
export class FormulaResolver {
  #graph: ClassGraph;
  #translator: HelperTranslator;
  #memberReads: MemberReads;
  #formulas = new Map<FormulaIR | Unread, Promise<ReadFormula>>();

  constructor(graph: ClassGraph) {
    this.#graph = graph;
    this.#memberReads = new MemberReads(graph);
    this.#translator = new HelperTranslator(
      (specifier, from) => graph.importedModule(specifier, from),
      [],
      asTrackedBxl,
    );
  }

  // Why the formula of one of a type's fields rejects the type. Any marker in
  // place of a formula but a JavaScript body's is reported with the class's
  // other markers.
  async reasons(lineage: Lineage, name: string): Promise<FormulaReason[]> {
    let fields = await this.#graph.fields(lineage);
    let { field, owner } = fields.get(name)!;
    let { ir } = lineage.classes[owner];
    let formula = formulaOf(field, ir);
    if (!formula) {
      return [];
    }
    let { reasons, analysis, as, converts } = await this.#read(
      formula,
      field,
      ir,
    );
    // An authored formula reads `null` there in the browser too.
    if (isUnread(formula) && analysis) {
      let { reads } = analysis;
      let { span } = formula;
      if (await this.#memberReads.readsMember(lineage.classes[0], reads)) {
        reasons = [...reasons, { code: 'reads-getter', ir, span }];
      } else if (await this.#convertsUndeclared(lineage, reads, converts)) {
        reasons = [...reasons, { code: 'converts-undeclared', ir, span }];
      }
    }
    return as?.kind === 'class' && !canName(as, fields)
      ? [...reasons, { code: 'bxl-options', ir, span: formula.span }]
      : reasons;
  }

  // Whether JavaScript converts a value read from a name that no class of the
  // type declares.
  async #convertsUndeclared(
    lineage: Lineage,
    reads: string[],
    converts: UndefinedWhen | undefined,
  ): Promise<boolean> {
    if (converts) {
      for (let path of converts === true ? reads : converts) {
        if (await this.#leadsToUndeclared(lineage, path)) {
          return true;
        }
      }
    }
    return false;
  }

  async #leadsToUndeclared(start: Lineage, path: string): Promise<boolean> {
    let from: Lineage | undefined = start;
    for (let name of path === '' ? [] : path.split('.')) {
      if (!from || isPrimitive(from)) {
        return false;
      }
      let fields: Map<string, ResolvedField> | undefined = await orUnresolved(
        this.#graph.fields(from),
      );
      let field: ResolvedField | undefined = fields?.get(name);
      if (!field) {
        return fields !== undefined && declaresAllItsFields(from);
      }
      from = field.type?.lineage;
    }
    return false;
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
    let { ir } = lineage.classes[resolved.owner];
    let formula = formulaOf(resolved.field, ir);
    if (!formula || (await this.reasons(lineage, name)).length > 0) {
      return undefined;
    }
    let read = await this.#read(formula, resolved.field, ir);
    let { literal, helpers, analysis, as, caught } = read;
    let { calls, helperCalls, reads } = analysis!;
    let wholeReads = await this.#wholeReads(lineage, read);
    let returnedReads = await this.#returnedReads(lineage, read);
    let asRef = as && refOf(as);
    let tainted = await this.#taintOfField(lineage, name, resolved, '', []);
    return {
      ...literal!,
      with: Object.fromEntries(
        calls.map((call) => [call, table.add(call, helpers, helperCalls)]),
      ),
      ...(asRef ? { as: asRef } : {}),
      reads,
      ...(wholeReads.length > 0 ? { wholeReads } : {}),
      ...(returnedReads.length > 0 ? { returnedReads } : {}),
      ...(tainted ? { tainted } : {}),
      ...(caught ? { caught } : {}),
    };
  }

  // The paths whose value a formula may read everything inside of. Taking a
  // list's elements reads nothing in them, and taking the entries of anything
  // else reads all of it.
  //
  // `{ as }` copies the stored fields of any part of the formula's value that
  // isn't yet an instance of the class that part becomes. The analysis doesn't
  // say which part a returned value is, so one counts as read whole unless it
  // is an instance of every class a part can become.
  async #wholeReads(
    lineage: Lineage,
    { analysis, shape }: ReadFormula,
  ): Promise<string[]> {
    let { wholeReads, elementReads, returnedReads } = analysis!;
    let shapes = (await this.#shapesIn(shape)).filter((s) => !isPrimitive(s));
    let whole: string[] = [];
    for (let path of new Set([
      ...wholeReads,
      ...elementReads,
      ...(shapes.length > 0 ? returnedReads : []),
    ])) {
      let field = await this.#fieldAt(lineage, path);
      let value = path === '' ? lineage : field?.type?.lineage;
      let isList =
        field?.field.call === 'containsMany' ||
        field?.field.call === 'linksToMany';
      if (
        !isStoredPrimitive(field) &&
        (wholeReads.includes(path) ||
          (elementReads.includes(path) && !isList) ||
          (returnedReads.includes(path) &&
            shapes.some(
              ({ classes: [{ cls: target }] }) =>
                !value?.classes.some(({ cls }) => cls === target),
            )))
      ) {
        whole.push(path);
      }
    }
    return whole.sort();
  }

  async #returnedReads(
    lineage: Lineage,
    { analysis }: ReadFormula,
  ): Promise<string[]> {
    let returned: string[] = [];
    for (let path of analysis!.returnedReads) {
      if (!isStoredPrimitive(await this.#fieldAt(lineage, path))) {
        returned.push(path);
      }
    }
    return returned.sort();
  }

  // The field at the end of a path. Undefined for the card itself, and for a
  // path that leads to no field.
  async #fieldAt(
    lineage: Lineage,
    path: string,
  ): Promise<ResolvedField | undefined> {
    let from: Lineage | undefined = lineage;
    let field: ResolvedField | undefined;
    for (let name of path === '' ? [] : path.split('.')) {
      field = from && (await orUnresolved(this.#graph.fields(from)))?.get(name);
      from = field?.type?.lineage;
    }
    return field;
  }

  // The index in the lineage of the base realm class whose JavaScript computes
  // the field, or undefined when that isn't how the field is computed.
  async platformOwner(
    lineage: Lineage,
    name: string,
  ): Promise<number | undefined> {
    let { field, owner } = (await this.#graph.fields(lineage)).get(name)!;
    let { computeVia } = field.options;
    return isUnread(computeVia) &&
      computeVia.reason === 'js-compute' &&
      inBaseRealm(lineage.classes[owner].ir)
      ? owner
      : undefined;
  }

  async #read(
    formula: FormulaIR | Unread,
    field: FieldIR,
    ir: ModuleIR,
  ): Promise<ReadFormula> {
    let read = this.#formulas.get(formula);
    if (!read) {
      read = isUnread(formula)
        ? this.#translate(formula, field, ir)
        : this.#readFormula(formula, ir);
      this.#formulas.set(formula, read);
    }
    return await read;
  }

  // The formula the JavaScript body of a field translates to.
  async #translate(
    { span }: Unread,
    field: FieldIR,
    ir: ModuleIR,
  ): Promise<ReadFormula> {
    let module = this.#graph.withSource(ir);
    let translation = await this.#translator.translateComputeVia(
      module.source.slice(span.start, span.end),
      module,
      field,
    );
    if (translation.status === 'rejected') {
      let reasons = translation.reasons.map(
        ({ code, span: { start, end }, at }) =>
          at
            ? { code, ir: { moduleURL: at.module }, span: { start, end } }
            : {
                code,
                ir,
                span: { start: span.start + start, end: span.start + end },
              },
      );
      return { reasons, helpers: new Map() };
    }
    let at = { ir, span };
    let { as, ...literal } = translation.formula;
    let helpers = new Map(
      Object.entries(translation.helpers).map(
        ([key, { defined, mode, source }]): [string, HelperNode] => [
          key,
          {
            defined: { ...defined, module: canonical(defined.module) },
            mode,
            source,
            at,
          },
        ],
      ),
    );
    let built = await this.#shapeOf(as, ir);
    return {
      literal,
      helpers,
      ...analyzeFormula(literal, helpers, at),
      // An object returned for a primitive field is the value itself.
      ...(built.shape && isPrimitive(built.shape) ? {} : built),
      ...(translation.caught ? { caught: translation.caught } : {}),
      converts: translation.converts,
    };
  }

  // What a formula's `as` names, and its lineage when that is a class.
  async #shapeOf(
    ref: Ref | undefined,
    ir: ModuleIR,
  ): Promise<Pick<ReadFormula, 'as' | 'shape'>> {
    let as = ref && (await this.#graph.resolve(ref, ir));
    let shape =
      as?.kind === 'class' ? await this.#graph.lineage(as) : undefined;
    return { as, shape };
  }

  async #readFormula(formula: FormulaIR, ir: ModuleIR): Promise<ReadFormula> {
    let passed = new Map<string, PassedHelper>();
    for (let [key, ref] of Object.entries(formula.with)) {
      passed.set(key, await this.#graph.resolve(ref, ir));
    }
    let read = readAuthoredFormula(formula, ir, passed);
    let { as, shape } = await this.#shapeOf(formula.as, ir);
    if (as && as.kind !== 'base-def' && !(shape && isDefinition(shape))) {
      read.reasons.push({ code: 'bxl-options', ir, span: formula.span });
    }
    return { ...read, as, shape };
  }

  // The first unresolvable path that a computed field's value depends on, itself
  // or through other computed fields, or else the first query field: a formula
  // with only query fields is run, and one with both isn't. The taint's path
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
    let { computeVia } = field.options;
    if (!computeVia || !visit(seen, lineage, name)) {
      return undefined;
    }
    let { ir } = lineage.classes[owner];
    if (isUnread(computeVia) && inBaseRealm(ir)) {
      // What the base realm's JavaScript reads isn't known here. It reads no
      // query field of its own, but a subclass can override a field it does
      // read with one that depends on a query. The evaluator finds that when
      // the field runs.
      return undefined;
    }
    // A field with no formula to evaluate has no value to read, even though
    // the definition that reads it isn't the one rejected for it.
    let formula = formulaOf(field, ir);
    let read = formula && (await orUnresolved(this.#read(formula, field, ir)));
    let reasons = read && (await orUnresolved(this.reasons(lineage, name)));
    if (!read?.analysis || !reasons || reasons.length > 0) {
      return unresolved(pathTo(base, name));
    }
    let { reads, wholeReads, elementReads, returnedReads } = read.analysis;
    // Returning a value reads nothing inside it unless `{ as }` copies its
    // fields into an instance of another class. Without `{ as }` the field holds
    // the value itself, and the row leaves out that value's own query fields, as
    // it does for the field the value came from.
    let extents: [Extent, string[]][] = [
      ['value', reads],
      ['whole', wholeReads],
      ['elements', elementReads],
      [await this.#shapesIn(read.shape), read.shape ? returnedReads : []],
    ];
    let taint: Taint | undefined;
    for (let [extent, paths] of extents) {
      for (let path of paths) {
        taint = worseTaint(
          taint,
          await this.#taintOfRead(lineage, base, path, extent, seen),
        );
      }
    }
    return taint;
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
    let taint: Taint | undefined;
    for (let name of path === '' ? [] : path.split('.')) {
      let container = at;
      at = pathTo(at, name);
      if (last?.type?.target.kind === 'class' && isPrimitive(from!)) {
        // A primitive's value is plain data, whatever is in it.
        return taint;
      }
      let fields: Map<string, ResolvedField> | undefined =
        from && (await orUnresolved(this.#graph.fields(from)));
      let resolved: ResolvedField | undefined = fields?.get(name);
      if (!resolved) {
        // A name that no class of a type declares reads as `null`, as
        // JavaScript reads `undefined`. A linked card or a contained value may
        // be of a subtype that has the field, which the run then reads, or that
        // has a getter by that name, which taints the run.
        return fields && declaresAllItsFields(from!) ? taint : unresolved(at);
      }
      taint = worseTaint(
        taint,
        await this.#taintOfStep(from!, name, resolved, container, seen),
      );
      if (isQueryField(resolved.field)) {
        // A run that gets this far leaves the field out, whatever comes next.
        return taint;
      }
      last = resolved;
      from = resolved.type?.lineage;
    }
    let isList =
      last?.field.call === 'containsMany' || last?.field.call === 'linksToMany';
    if (extent === 'value' || (extent === 'elements' && isList)) {
      return taint;
    }
    if (Array.isArray(extent)) {
      let value = last ? last.type?.lineage : lineage;
      for (let shape of value ? extent : []) {
        taint = worseTaint(
          taint,
          await this.#taintOfShape(value!, shape, at, seen),
        );
      }
      return taint;
    }
    return worseTaint(
      taint,
      last
        ? await this.#taintInsideField(last, at, seen)
        : await this.#taintInside(lineage, at, seen),
    );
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
    let taint: Taint | undefined;
    for (let [name, { field, type }] of to) {
      let resolved = from.get(name);
      if (!resolved || field.options.computeVia) {
        continue;
      }
      taint = worseTaint(
        taint,
        await this.#taintOfStep(value, name, resolved, path, seen),
      );
      if (
        !isQueryField(resolved.field) &&
        isContained(field) &&
        resolved.type?.lineage &&
        type?.lineage
      ) {
        taint = worseTaint(
          taint,
          await this.#taintOfShape(
            resolved.type.lineage,
            type.lineage,
            pathTo(path, name),
            seen,
          ),
        );
      }
    }
    return taint;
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
    let taint: Taint | undefined;
    for (let [name, resolved] of fields) {
      taint = worseTaint(
        taint,
        await this.#taintOfStep(lineage, name, resolved, path, seen),
      );
      if (!isQueryField(resolved.field)) {
        taint = worseTaint(
          taint,
          await this.#taintInsideField(resolved, pathTo(path, name), seen),
        );
      }
    }
    return taint;
  }
}

// What a field's formula is read from: the BXL its author wrote, or the marker
// of a JavaScript body, which is translated. Undefined when there is neither.
// The base realm's JavaScript is platform code and isn't translated.
function formulaOf(
  { options: { computeVia } }: FieldIR,
  ir: ModuleIR,
): FormulaIR | Unread | undefined {
  return isUnread(computeVia) &&
    (computeVia.reason !== 'js-compute' || inBaseRealm(ir))
    ? undefined
    : computeVia;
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

// Whether a name that no class of a type declares is one the type lacks.
function declaresAllItsFields({ classes, end }: Lineage): boolean {
  return end === 'base-def' && !classes.some(mayHideField);
}

function unresolved(path: string): Taint {
  return { reason: 'unresolved-read', path };
}

// Of two taints, the one that decides what the indexer does: an unresolvable
// path over a query field, and the first of two alike.
function worseTaint(
  first: Taint | undefined,
  second: Taint | undefined,
): Taint | undefined {
  return first?.reason !== 'unresolved-read' &&
    second?.reason === 'unresolved-read'
    ? second
    : (first ?? second);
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

// Whether a field holds a value with nothing more inside it. A computed field
// of a primitive type can hold any value its formula returns.
function isStoredPrimitive(resolved: ResolvedField | undefined): boolean {
  let type = resolved?.type?.lineage;
  return (
    type !== undefined &&
    isPrimitive(type) &&
    !resolved!.field.options.computeVia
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
