import {
  BXL_FORMULA_VIOLATION_CODES,
  type BxlFormulaViolationCode,
} from '@cardstack/bxl';

import type {
  ClassIR,
  FormulaIR,
  ModuleIR,
  Ref,
  Span,
  Unread,
} from '../module-ir/types.ts';
import { isSerializerName } from '../serializers/names.ts';
import {
  isCardAPISpecifier,
  localTarget,
  type Lineage,
} from './class-graph.ts';
import {
  holdsOneDef,
  readAuthoredFormula,
  type PassedHelper,
} from './formula-reasons.ts';
import {
  importedName,
  importedTarget,
  type ImportedTarget,
  type ImportedTargets,
} from './imported-targets.ts';
import {
  codeOf,
  contains,
  declaresField,
  hasDefinitionMembers,
  isRedeclared,
} from './reasons.ts';
import type { RejectCode } from './types.ts';

// The markers of a module that may belong to a card or field definition, for a
// caller that has only that module, such as lint. The parser marks every class
// it can't read, but only what the module's exported definitions reach is held
// to the supported syntax (ADR 066 §1.1). A marker in a component, a command or
// an error is left out, and so is one in a class no definition uses, or in a
// member that every definition declares again. A class whose parent is imported
// from another realm module may be a definition, so its markers are kept unless
// `imported` says it isn't one.
export function definitionMarkers(
  ir: ModuleIR,
  imported: ImportedTargets = {},
): Unread[] {
  let reached = reachedClasses(ir, imported);
  return ir.unread.filter((marker) => {
    let holders = ir.classes.filter((cls) => contains(cls.span, marker.span));
    return (
      marker.reason === 'platform-name-not-static' ||
      holders.length === 0 ||
      holders.some((cls) =>
        reached
          .get(cls)
          ?.some(({ nearer }) => !isRedeclared(marker, cls, nearer)),
      )
    );
  });
}

// A form the parser reads and the resolver rejects, with what a message about
// it says.
export type DefinitionProblem =
  // `span` is the helper's literal.
  | {
      code: 'helper-name-mismatch';
      span: Span;
      exported: string;
      defName: string;
    }
  // `span` is the class.
  | { code: 'unknown-serializer'; span: Span; name: string }
  // A parent or a field type that isn't a definition. `span` is the class or
  // the field, and `name` what it names.
  | {
      code: 'non-realm-definition' | 'class-factory';
      span: Span;
      name: string;
    }
  // An `as` that names a class the formula can't use. `span` is the formula.
  | { code: 'bxl-options'; span: Span }
  // `span` is the formula.
  | { code: 'with-key-mismatch'; span: Span; key: string; defName: string }
  | FormulaProblem;

// What is wrong inside a formula, or inside a helper passed to one.
export interface FormulaProblem {
  code: Exclude<BxlFormulaViolationCode, 'with-key-mismatch'>;
  // The formula, or the literal of a helper this module declares.
  span: Span;
  // The part of the BXL text in `span` that is at fault, as offsets into that
  // text.
  inside?: Span;
  // What the analysis says of it, which `helper-not-one-def` can lack.
  message?: string;
  name?: string;
  helper?: string;
  // The `bxl.with` key at fault: that of a value that isn't a helper, or of a
  // helper another module declares.
  key?: string;
  // Where the fault is, when it is inside a helper another module declares.
  from?: { module: string; span: Span };
}

// The names and formulas that the resolver would reject in what a module's
// exported definitions reach, for the same caller. `imported` has what the
// caller could look up. What depends on any other import isn't reported: of a
// formula that passes a helper it can't see, only what no helper could change
// is.
//
// What is wrong with a class or a helper's name in another module is that
// module's to report. What is wrong inside a helper is reported here too, since
// its own module says nothing of one that no formula there passes.
export function definitionProblems(
  ir: ModuleIR,
  imported: ImportedTargets = {},
): DefinitionProblem[] {
  let problems: DefinitionProblem[] = [];
  let reported = new Set<string>();
  for (let helper of ir.helpers) {
    let { exported, defName, span } = helper;
    if (exported !== defName && holdsOneDef(helper)) {
      problems.push({ code: 'helper-name-mismatch', span, exported, defName });
    }
  }
  let byName = classesByName(ir);
  for (let [cls, ways] of reachedClasses(ir, imported)) {
    let { serializerName, fields, span } = cls;
    let checkClassRef = (ref: Ref | Unread, span: Span) => {
      let code = notDefinitionCode(ref, ir, imported);
      if (code && ref.kind !== 'unread') {
        problems.push({ code, span, name: nameOf(ref) });
      }
    };
    checkClassRef(cls.extends, span);
    if (
      typeof serializerName === 'string' &&
      !isSerializerName(serializerName) &&
      // The nearest class that names one decides.
      ways.some(({ nearer }) =>
        nearer.every((c) => c.serializerName === undefined),
      )
    ) {
      problems.push({
        code: 'unknown-serializer',
        span,
        name: serializerName,
      });
    }
    for (let { name, type, options, span } of fields) {
      let lineages = ways
        .filter(({ nearer }) => !declaresField(nearer, name))
        .map(({ lineage }) => lineage);
      if (lineages.length === 0) {
        continue;
      }
      checkClassRef(type, span);
      let { computeVia } = options;
      if (!computeVia || !('with' in computeVia)) {
        continue;
      }
      if (
        computeVia.as &&
        !canUseAs(computeVia.as, lineages, ir, byName, imported)
      ) {
        problems.push({ code: 'bxl-options', span: computeVia.span });
      }
      for (let [key, ref] of Object.entries(computeVia.with)) {
        let defName =
          ref.kind === 'local'
            ? localDefName(ref.name, ir)
            : importedDefName(importedTarget(ref, imported));
        if (defName !== undefined && defName !== key) {
          problems.push({
            code: 'with-key-mismatch',
            span: computeVia.span,
            key,
            defName,
          });
        }
      }
      for (let problem of formulaProblems(computeVia, ir, imported)) {
        // Every formula that passes a helper reports what is wrong with it.
        let { code, span, inside, name, helper, key } = problem;
        let id = JSON.stringify([code, span, inside, name, helper, key]);
        if (!reported.has(id)) {
          reported.add(id);
          problems.push(problem);
        }
      }
    }
  }
  return problems;
}

function formulaProblems(
  formula: FormulaIR,
  ir: ModuleIR,
  imported: ImportedTargets,
): FormulaProblem[] {
  let passed = new Map(
    Object.entries(formula.with).map(([key, ref]): [string, PassedHelper] => [
      key,
      passedHelper(ref, ir, imported),
    ]),
  );
  let fromElsewhere = new Set(
    [...passed].flatMap(([key, target]) =>
      target !== 'unread' && target.kind === 'helper' ? [key] : [],
    ),
  );
  return readAuthoredFormula(formula, ir, passed).reasons.flatMap(
    ({ code, ir: { moduleURL }, span, violation, key }): FormulaProblem[] => {
      if (!isFormulaCode(code)) {
        return [];
      }
      let { message, name, helper, span: inside } = violation ?? {};
      let at = helper ?? key;
      if (at !== undefined && fromElsewhere.has(at)) {
        // Its text is in another module, so this one shows only the key.
        return [
          {
            code,
            span: formula.span,
            message,
            name,
            helper: at,
            key: at,
            ...(moduleURL === ir.moduleURL
              ? {}
              : { from: { module: moduleURL, span } }),
          },
        ];
      }
      return [
        {
          code,
          span,
          message,
          name,
          helper,
          // The key is in the formula, and a helper's literal has none.
          ...(span === formula.span ? { key } : {}),
          // A call a helper makes to an unknown name is reported at the
          // formula, whose text doesn't have it.
          ...(code === 'unknown-helper' && helper !== undefined
            ? {}
            : { inside }),
        },
      ];
    },
  );
}

// The other codes a formula gives are the parser's, or a name's that
// `definitionProblems` checks itself.
function isFormulaCode(code: RejectCode): code is FormulaProblem['code'] {
  return (
    code !== 'with-key-mismatch' &&
    (BXL_FORMULA_VIOLATION_CODES as readonly string[]).includes(code)
  );
}

// Undefined for a helper with no export of its `def` name, whose own
// `helper-name-mismatch` is reported in this module already.
function localDefName(local: string, ir: ModuleIR): string | undefined {
  return ir.helpers.find(
    ({ exported, defName }) =>
      exported === defName &&
      ir.exports.some(
        (e) => 'local' in e && e.local === local && e.exported === exported,
      ),
  )?.defName;
}

// Undefined too for one exported under another name than its `def`, whose own
// module reports that.
function importedDefName(
  target: ImportedTarget | undefined,
): string | undefined {
  return target?.kind === 'helper' &&
    target.helper.exported === target.helper.defName
    ? target.helper.defName
    : undefined;
}

function passedHelper(
  ref: Ref,
  ir: ModuleIR,
  imported: ImportedTargets,
): PassedHelper {
  if (ref.kind === 'local') {
    return localTarget(ref.name, ir);
  }
  let target = importedTarget(ref, imported);
  if (!target) {
    return 'unread';
  }
  if (target.kind !== 'helper') {
    // Whatever it is, it isn't a helper.
    return { kind: 'non-realm' };
  }
  let { moduleURL, helper } = target;
  return importedDefName(target) === undefined && holdsOneDef(helper)
    ? 'unread'
    : { kind: 'helper', ir: { moduleURL }, helper };
}

// The reason a parent or a field type isn't a definition, or undefined when it
// is one or only another module, which couldn't be read, can tell.
function notDefinitionCode(
  ref: Ref | Unread,
  ir: ModuleIR,
  imported: ImportedTargets,
): ReturnType<typeof codeOf> | undefined {
  if (ref.kind === 'unread') {
    // A marker already.
    return undefined;
  }
  if (ref.kind === 'local') {
    return localTarget(ref.name, ir).kind === 'other'
      ? codeOf('other')
      : undefined;
  }
  let target = importedTarget(ref, imported);
  switch (target?.kind) {
    case 'class':
      return target.end === 'non-realm' || target.end === 'other'
        ? codeOf(target.end)
        : undefined;
    case 'non-realm':
      return codeOf('non-realm');
    case 'helper':
    case 'other':
      return codeOf('other');
    default:
      return undefined;
  }
}

// Whether a formula can use the class its `as` names, or may be able to when
// only another module can tell. It has to be a definition, and one the index can
// name: by an export, or by a field of the definition that has the formula.
// `lineages` are those definitions'.
function canUseAs(
  as: Ref,
  lineages: ClassIR[][],
  ir: ModuleIR,
  byName: Map<string, ClassIR>,
  imported: ImportedTargets,
): boolean {
  if (as.kind !== 'local') {
    let target = importedTarget(as, imported);
    // A class another module exports has a name, but for an `enumField` with no
    // `markDefinition`, which the compiler refuses to export.
    return (
      !target ||
      target.kind === 'base-def' ||
      (target.kind === 'class' && target.isDefinition)
    );
  }
  let shape = byName.get(as.name);
  if (shape && endsUnread(shape, byName)) {
    // Its marker is reported instead.
    return true;
  }
  if (!shape || !mayBeDefinition(shape, ir, byName, imported)) {
    return false;
  }
  if (isExported(shape, ir)) {
    return true;
  }
  return lineages.every((lineage) =>
    lineage.some(({ fields }, i) =>
      fields.some(
        ({ name, type }) =>
          type.kind === 'local' &&
          type.name === as.name &&
          !declaresField(lineage.slice(0, i), name),
      ),
    ),
  );
}

function isExported({ local }: ClassIR, ir: ModuleIR): boolean {
  return ir.exports.some((e) => 'local' in e && e.local === local);
}

function nameOf(ref: Ref): string {
  return ref.kind === 'local' ? ref.name : importedName(ref);
}

function classesByName(ir: ModuleIR): Map<string, ClassIR> {
  return new Map(ir.classes.map((cls) => [cls.local, cls]));
}

// How a definition reaches a class: `lineage` has the definition's own class
// and those of the module it extends, nearest first, and `nearer` those before
// the class.
interface Way {
  lineage: ClassIR[];
  nearer: ClassIR[];
}

// The classes the module's exported definitions lead to, as the resolver
// follows them: what each extends, and the types of the fields it has.
function reachedClasses(
  ir: ModuleIR,
  imported: ImportedTargets,
): Map<ClassIR, Way[]> {
  let byName = classesByName(ir);
  let reached = new Map<ClassIR, Way[]>();
  let followed = new Set<ClassIR>();
  let follow = (cls: ClassIR | undefined) => {
    if (!cls || followed.has(cls)) {
      return;
    }
    followed.add(cls);
    let lineage = localChain(cls, byName).classes;
    for (let [i, ancestor] of lineage.entries()) {
      let nearer = lineage.slice(0, i);
      reached.set(ancestor, [
        ...(reached.get(ancestor) ?? []),
        { lineage, nearer },
      ]);
      for (let { name, type, options } of ancestor.fields) {
        if (declaresField(nearer, name)) {
          continue;
        }
        if (type.kind === 'local') {
          follow(byName.get(type.name));
        }
        // What an `as` names is held to the syntax too when only a marker keeps
        // it from being read. Any other class there that isn't a definition is
        // the formula's problem.
        let { computeVia } = options;
        let as = computeVia && 'as' in computeVia ? computeVia.as : undefined;
        let shape = as?.kind === 'local' ? byName.get(as.name) : undefined;
        if (shape && endsUnread(shape, byName)) {
          follow(shape);
        }
      }
    }
  };
  for (let cls of ir.classes) {
    if (isExported(cls, ir) && mayBeDefinition(cls, ir, byName, imported)) {
      follow(cls);
    }
  }
  return reached;
}

// A class and those of its module it extends, nearest first, with the first
// `extends` that leads to none of them.
function localChain(
  cls: ClassIR,
  byName: Map<string, ClassIR>,
): { classes: ClassIR[]; next: ClassIR['extends'] } {
  let classes = [cls];
  for (;;) {
    let next = classes[classes.length - 1].extends;
    let parent = next.kind === 'local' ? byName.get(next.name) : undefined;
    if (!parent || classes.includes(parent)) {
      return { classes, next };
    }
    classes.push(parent);
  }
}

function endsUnread(cls: ClassIR, byName: Map<string, ClassIR>): boolean {
  return localChain(cls, byName).next.kind === 'unread';
}

function mayBeDefinition(
  cls: ClassIR,
  ir: ModuleIR,
  byName: Map<string, ClassIR>,
  imported: ImportedTargets,
): boolean {
  let { classes, next } = localChain(cls, byName);
  let end: Lineage['end'] = 'other';
  if (next.kind === 'unread') {
    end = 'unread';
  } else if (next.kind !== 'local') {
    let target = importedTarget(next, imported);
    if (target?.kind === 'non-realm') {
      end = 'non-realm';
    } else if (target?.kind === 'class' && !target.isDefinition) {
      end = target.end;
    } else if (target?.kind === 'class' || target?.kind === 'base-def') {
      return true;
    } else if (!target) {
      // The one class of the card API that cards extend and isn't a
      // definition: what their templates' components extend.
      if (
        importedName(next) !== 'Component' ||
        !isCardAPISpecifier(next.specifier)
      ) {
        return true;
      }
      end = 'non-realm';
    }
  }
  return classes.some((c) => hasDefinitionMembers({ ir, cls: c }, end));
}
