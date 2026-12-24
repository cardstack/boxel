import {
  BXL_FORMULA_VIOLATION_CODES,
  type BxlFormulaViolationCode,
} from '@cardstack/bxl';

import type {
  ClassIR,
  FormulaIR,
  ModuleIR,
  Span,
  Unread,
} from '../module-ir/types.ts';
import { isSerializerName } from '../serializers/names.ts';
import {
  isCardAPISpecifier,
  localTarget,
  namesRealmModule,
} from './class-graph.ts';
import {
  holdsOneDef,
  readAuthoredFormula,
  type PassedHelper,
} from './formula-reasons.ts';
import { importedHelperKey, type ImportedHelperNames } from './helper-names.ts';
import { contains, hasDefinitionMembers } from './reasons.ts';
import type { RejectCode } from './types.ts';

// The markers of a module that may belong to a card or field definition, for a
// caller that has only that module, such as lint. The parser marks every class
// it can't read, but a component, a command or an error is no definition, and
// the supported syntax doesn't govern it (ADR 066 §1.1). A marker in one is
// left out. A class whose parent is imported from another realm module may be a
// definition, so its markers are kept.
export function definitionMarkers(ir: ModuleIR): Unread[] {
  let reached = definitionClasses(ir);
  return ir.unread.filter((marker) => {
    let holders = ir.classes.filter((cls) => contains(cls.span, marker.span));
    return (
      marker.reason === 'platform-name-not-static' ||
      holders.length === 0 ||
      holders.some((cls) => reached.has(cls))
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
  // `span` is the formula.
  | { code: 'with-key-mismatch'; span: Span; key: string; defName: string }
  | FormulaProblem;

// What is wrong inside a formula, or inside a helper this module declares and
// passes to one.
export interface FormulaProblem {
  code: Exclude<BxlFormulaViolationCode, 'with-key-mismatch'>;
  // The formula, or the helper's literal.
  span: Span;
  // The part of the BXL text in `span` that is at fault, as offsets into that
  // text.
  inside?: Span;
  // What the analysis says of it, which `helper-not-one-def` can lack.
  message?: string;
  name?: string;
  helper?: string;
}

// The names and formulas in a module that the resolver would reject, for the
// same caller. `imported` has the `def` name of each imported helper the
// caller could look up. A key for any other imported helper isn't checked. Of
// a formula with imported helpers, only what they can't change is reported.
export function definitionProblems(
  ir: ModuleIR,
  imported: ImportedHelperNames = {},
): DefinitionProblem[] {
  let problems: DefinitionProblem[] = [];
  let reported = new Set<string>();
  for (let helper of ir.helpers) {
    let { exported, defName, span } = helper;
    if (exported !== defName && holdsOneDef(helper)) {
      problems.push({ code: 'helper-name-mismatch', span, exported, defName });
    }
  }
  for (let { serializerName, fields, span } of definitionClasses(ir)) {
    if (
      typeof serializerName === 'string' &&
      !isSerializerName(serializerName)
    ) {
      problems.push({
        code: 'unknown-serializer',
        span,
        name: serializerName,
      });
    }
    for (let { options } of fields) {
      let { computeVia } = options;
      if (!computeVia || !('with' in computeVia)) {
        continue;
      }
      for (let [key, ref] of Object.entries(computeVia.with)) {
        let defName =
          ref.kind === 'local'
            ? localDefName(ref.name, ir)
            : imported[importedHelperKey(ref)];
        if (defName !== undefined && defName !== key) {
          problems.push({
            code: 'with-key-mismatch',
            span: computeVia.span,
            key,
            defName,
          });
        }
      }
      for (let problem of formulaProblems(computeVia, ir)) {
        // Every formula that passes a helper reports what is wrong with it.
        let { code, span, inside, name, helper } = problem;
        let key = JSON.stringify([code, span, inside, name, helper]);
        if (!reported.has(key)) {
          reported.add(key);
          problems.push(problem);
        }
      }
    }
  }
  return problems;
}

function formulaProblems(formula: FormulaIR, ir: ModuleIR): FormulaProblem[] {
  let passed = new Map(
    Object.entries(formula.with).map(([key, ref]): [string, PassedHelper] => [
      key,
      ref.kind === 'local' ? localTarget(ref.name, ir) : 'unread',
    ]),
  );
  return readAuthoredFormula(formula, ir, passed).reasons.flatMap(
    ({ code, span, violation }): FormulaProblem[] => {
      if (!isFormulaCode(code)) {
        return [];
      }
      let { message, name, helper, span: inside } = violation ?? {};
      return [
        {
          code,
          span,
          message,
          name,
          helper,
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

// The module's classes that may be definitions, and those they lead to.
function definitionClasses(ir: ModuleIR): Set<ClassIR> {
  let byName = new Map(ir.classes.map((cls) => [cls.local, cls]));
  let reached = new Set<ClassIR>();
  let reach = (cls: ClassIR | undefined) => {
    if (!cls || reached.has(cls)) {
      return;
    }
    reached.add(cls);
    // What a definition extends or uses as a type is held to the syntax too.
    for (let ref of [
      cls.extends,
      ...cls.fields.flatMap(({ type, options: { computeVia } }) => [
        type,
        ...(computeVia && 'as' in computeVia && computeVia.as
          ? [computeVia.as]
          : []),
      ]),
    ]) {
      if (ref.kind === 'local') {
        reach(byName.get(ref.name));
      }
    }
  };
  for (let cls of ir.classes) {
    if (mayBeDefinition(cls, ir, byName)) {
      reach(cls);
    }
  }
  return reached;
}

function mayBeDefinition(
  cls: ClassIR,
  ir: ModuleIR,
  byName: Map<string, ClassIR>,
): boolean {
  let lineage: ClassIR[] = [];
  let next: ClassIR | undefined = cls;
  let end: 'unread' | 'other' | 'non-realm' = 'other';
  while (next && !lineage.includes(next)) {
    lineage.push(next);
    let parent: ClassIR['extends'] = next.extends;
    next = undefined;
    if (parent.kind === 'local') {
      next = byName.get(parent.name);
    } else if (parent.kind === 'unread') {
      end = 'unread';
    } else {
      let name = parent.kind === 'import' ? parent.imported : parent.member;
      if (
        namesRealmModule(parent.specifier) &&
        // The one class of the card API that cards extend and isn't a
        // definition: what their templates' components extend.
        !(name === 'Component' && isCardAPISpecifier(parent.specifier))
      ) {
        return true;
      }
      end = 'non-realm';
    }
  }
  return lineage.some((c) => hasDefinitionMembers({ ir, cls: c }, end));
}
