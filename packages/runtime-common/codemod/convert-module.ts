import type { NodePath, Scope } from '@babel/traverse';
import type * as t from '@babel/types';
import { analyzeBxlFormula } from '@cardstack/bxl';
import { isEqual, uniqBy } from 'lodash-es';

import type { MemberReads } from '../definition-resolver/member-read.ts';
import { parseModuleIR, parseProgram } from '../module-ir/parse.ts';
import { spanOf, unwrap } from '../module-ir/syntax.ts';
import type {
  ClassIR,
  FieldIR,
  ModuleIR,
  Ref,
  Span,
} from '../module-ir/types.ts';
import { isInTemplate, setTemplateNames } from '../translator/constants.ts';
import type { HelperTranslator, ModuleSource } from '../translator/helpers.ts';
import type {
  ComputeViaTranslation,
  ConstantRead,
  TranslatedHelper,
  TranslatorReason,
  UndefinedWhen,
  ValueDifference,
} from '../translator/translate.ts';

export interface ComputedFieldAt {
  // The class's name in the module, `ClassIR.local`.
  definition: string;
  field: string;
  // The `computeVia` value in the authored source.
  span: Span;
}

export interface ConvertedField extends ComputedFieldAt {
  // The formula, as the translator gave it, and the class it takes as
  // `{ as }`.
  formula: string;
  as?: Ref;
  // The names of the BXL helpers it passes to `bxl.with`.
  helpers: string[];
  // The constants the formula and those helpers hold values of.
  constants: ConstantRead[];
  // How its value can differ from the JavaScript's when an input is empty.
  differences: ValueDifference[];
  // When the JavaScript can give it `undefined`, as in `ComputeViaTranslation`.
  undefinedWhen?: UndefinedWhen;
}

export type LeftField = ComputedFieldAt &
  (
    | {
        why: 'rejected';
        // Each span is an offset into the source of the module `at` names, or
        // of the converted module when it names none.
        reasons: TranslatorReason[];
      }
    // A class expression around the field has the name of the class that the
    // formula takes as `{ as }`, so the field can't name that class.
    | { why: 'class-name-hidden' }
    // The JavaScript reads a getter, a method or another member that isn't a
    // field, which a formula can't.
    | { why: 'reads-getter' }
    // These modules declare helpers the formula needs, and loading one of them
    // loads this module. A JavaScript helper is there by the time a card calls
    // it, but `bxl.with` takes a BXL one while the class is being defined,
    // which can be before its module has run.
    | { why: 'import-cycle'; modules: string[] }
    // The formula needs a helper added for each of these functions, in modules
    // that can't be written. `name` is the function's own in its module.
    | {
        why: 'module-not-writable';
        functions: { module: string; name: string }[];
      }
    // The rewritten module doesn't hold the formula the translator gave, or a
    // helper it adds.
    | { why: 'read-back-failed' }
    // The field could be converted, but something else in the module failed its
    // read-back.
    | { why: 'module-unchanged' }
    // The formula needs helpers these modules can't be given, because their
    // rewrite failed its read-back.
    | { why: 'helpers-unwritten'; modules: string[] }
  );

export interface ModuleConversion {
  moduleURL: string;
  // The realm the module belongs to, as `realmOf` gave it.
  realm: string;
  // The module's source after the conversion, which is the authored source
  // when nothing in it changes.
  source: string;
  converted: ConvertedField[];
  // The computed fields that are still JavaScript.
  left: LeftField[];
  // The names of the BXL helpers added to it.
  helpers: string[];
  // The other modules this one imports added helpers from. Each has to be
  // written before this one is.
  needs: string[];
}

// Rewrites each JavaScript `computeVia` in the modules that the translator can
// express as a BXL formula, and each JavaScript helper those formulas need as
// an exported BXL helper beside it. Gives a conversion for each module passed
// in, then one for each other module that needs a helper added, in this realm
// or another, when `canWrite` holds for it.
//
// `translator` has to look up every module it can read, whether or not it can
// be written. An import cycle through one it can't look up goes unseen, and
// the converted card may then fail to load.
//
// It changes nothing else but the imports that needs, and a JavaScript helper
// that only what it replaced used, which goes unless the module exports it. An
// import that a formula names as `{ as }` stays. A comment inside what it
// replaces moves ahead of the BXL, unless it is a directive to a tool about the
// JavaScript.
//
// Each result is parsed again, and a module is left as it was unless every
// converted field and added helper reads back as exactly the translator's.
//
// `translator` and `memberReads` keep the modules they read, so converting the
// result again takes new ones. Without `memberReads`, a field that reads a
// getter is converted to a formula that reads `null` there.
export async function convertModules(
  modules: ModuleSource[],
  translator: Pick<
    HelperTranslator,
    'translateComputeVia' | 'moduleAt' | 'specifierOf' | 'loads'
  >,
  realmOf: (moduleURL: string) => string,
  canWrite: (moduleURL: string) => boolean,
  memberReads?: Pick<MemberReads, 'readsMember'>,
): Promise<ModuleConversion[]> {
  let sources = new Map(modules.map((module) => [module.ir.moduleURL, module]));
  let given = new Set(sources.keys());
  let left = new Map<string, LeftField[]>();
  let leave = (url: string, field: LeftField) =>
    left.set(url, [...(left.get(url) ?? []), field]);
  let translated: TranslatedField[] = [];
  for (let module of modules) {
    let { ir, source } = module;
    let url = ir.moduleURL;
    for (let { at, cls, fieldIR } of javaScriptFields(ir)) {
      let { span } = at;
      let result = await translator.translateComputeVia(
        source.slice(span.start, span.end),
        module,
        fieldIR,
      );
      if (result.status === 'rejected') {
        let reasons = result.reasons.map((reason) =>
          reason.at ? reason : { ...reason, span: shift(reason.span, span) },
        );
        leave(url, { ...at, why: 'rejected', reasons });
        continue;
      }
      if (
        memberReads &&
        (await memberReads.readsMember({ ir, cls }, pathsRead(result)))
      ) {
        leave(url, { ...at, why: 'reads-getter' });
        continue;
      }
      let helpers = Object.values(result.helpers);
      let others = modulesOf(helpers).filter((other) => other !== url);
      let { source: formula, as } = result.formula;
      let constants = uniqBy(
        [result, ...helpers].flatMap(({ constants }) => constants),
        ({ module, name }) => JSON.stringify([module, name]),
      );
      let field: TranslatedField = {
        module: url,
        at,
        formula,
        helpers,
        constants,
        differences: result.differences,
        undefinedWhen: result.undefinedWhen,
      };
      if (as) {
        let { program } = await parseProgram(source);
        let name = nameOf(as, ir, classNamesAround(program, [span]));
        if (!name) {
          leave(url, { ...at, why: 'class-name-hidden' });
          continue;
        }
        field.as = { ref: as, name };
      }
      let unwritable = others
        .filter((other) => !given.has(other) && !canWrite(other))
        .flatMap((other) =>
          missingHelpers(translator.moduleAt(other).ir, [field]),
        );
      if (unwritable.length > 0) {
        let functions = unwritable.map(({ defined, function: name }) => ({
          module: defined.module,
          name,
        }));
        leave(url, { ...at, why: 'module-not-writable', functions });
        continue;
      }
      let cyclic: string[] = [];
      for (let other of others) {
        if (await translator.loads(other, url)) {
          cyclic.push(other);
        }
      }
      if (cyclic.length > 0) {
        leave(url, { ...at, why: 'import-cycle', modules: cyclic });
        continue;
      }
      for (let other of others) {
        if (!sources.has(other)) {
          sources.set(other, translator.moduleAt(other));
        }
      }
      translated.push(field);
    }
  }

  // The modules whose rewrite didn't read back, with what in them failed. A
  // field that needs a helper from one can't be converted either, so the rest
  // are written again without it.
  let failed = new Map<string, Set<TranslatedField>>();
  let rewritten: Map<string, Rewritten>;
  let isWritten = ({ module, helpers }: TranslatedField) =>
    [module, ...modulesOf(helpers)].every((url) => !failed.has(url));
  for (let failures = -1; failures < failed.size; ) {
    failures = failed.size;
    rewritten = new Map();
    let fields = translated.filter(isWritten);
    for (let [url, module] of sources) {
      let own = fields.filter((field) => field.module === url);
      let helpers = missingHelpers(module.ir, fields);
      if (own.length === 0 && helpers.length === 0) {
        continue;
      }
      let result = await rewrite(module, own, helpers, (other) =>
        translator.specifierOf(other, url),
      );
      let bad = await notReadBack(url, result, own, helpers);
      if (bad) {
        failed.set(url, bad);
      } else {
        rewritten.set(url, result);
      }
    }
  }

  for (let field of translated) {
    let { module, at, helpers } = field;
    if (failed.has(module)) {
      let why = failed.get(module)!.has(field)
        ? ('read-back-failed' as const)
        : ('module-unchanged' as const);
      leave(module, { ...at, why });
    } else if (!isWritten(field)) {
      let unwritten = modulesOf(helpers).filter((url) => failed.has(url));
      leave(module, { ...at, why: 'helpers-unwritten', modules: unwritten });
    }
  }
  let written = translated.filter(isWritten);
  return [...sources]
    .filter(([url]) => given.has(url) || rewritten.has(url))
    .map(([url, { ir, source }]) => {
      let own = written.filter(({ module }) => module === url);
      let added = (from: string) =>
        missingHelpers(sources.get(from)!.ir, own).length > 0;
      return {
        moduleURL: url,
        realm: realmOf(url),
        source: rewritten.get(url)?.source ?? source,
        converted: own.map(
          ({
            at,
            formula,
            as,
            helpers,
            constants,
            differences,
            undefinedWhen,
          }) => ({
            ...at,
            formula,
            ...(as ? { as: as.ref } : {}),
            helpers: helpers.map(({ defined }) => defined.name),
            constants,
            differences,
            ...(undefinedWhen ? { undefinedWhen } : {}),
          }),
        ),
        left: (left.get(url) ?? []).sort((a, b) => a.span.start - b.span.start),
        helpers: rewritten.has(url)
          ? missingHelpers(ir, written).map(({ defined }) => defined.name)
          : [],
        needs: modulesOf(own.flatMap(({ helpers }) => helpers)).filter(
          (other) => other !== url && added(other),
        ),
      };
    });
}

// A field with the BXL the translator gave for it.
interface TranslatedField {
  module: string;
  at: ComputedFieldAt;
  formula: string;
  // The class it takes as `{ as }`, and how the module names it.
  as?: { ref: Ref; name: string };
  // Every helper it reaches.
  helpers: TranslatedHelper[];
  constants: ConstantRead[];
  differences: ValueDifference[];
  undefinedWhen?: UndefinedWhen;
}

interface Rewritten {
  source: string;
  // What each converted field passes to `bxl.with`.
  passed: Map<TranslatedField, Record<string, Ref>>;
}

function* javaScriptFields(
  ir: ModuleIR,
): Generator<{ at: ComputedFieldAt; cls: ClassIR; fieldIR: FieldIR }> {
  for (let cls of ir.classes) {
    for (let fieldIR of cls.fields) {
      let { name: field, options } = fieldIR;
      let { computeVia } = options;
      if (
        computeVia &&
        'kind' in computeVia &&
        computeVia.reason === 'js-compute'
      ) {
        let at = { definition: cls.local, field, span: computeVia.span };
        yield { at, cls, fieldIR };
      }
    }
  }
}

// Every path the formula reads from the card, through its helpers' parameters
// too.
function pathsRead({
  formula: { mode, source },
  helpers,
}: Extract<ComputeViaTranslation, { status: 'translated' }>): string[] {
  return analyzeBxlFormula({ mode, source, with: helpers }).reads;
}

// The modules that declare the helpers.
function modulesOf(helpers: TranslatedHelper[]): string[] {
  return [...new Set(helpers.map(({ defined }) => defined.module))];
}

// The helpers the fields need from a module that it doesn't have yet.
function missingHelpers(
  ir: ModuleIR,
  fields: TranslatedField[],
): TranslatedHelper[] {
  let found = new Map<string, TranslatedHelper>();
  for (let helper of fields.flatMap(({ helpers }) => helpers)) {
    let { module, name } = helper.defined;
    if (module === ir.moduleURL && !hasHelper(ir, helper)) {
      found.set(name, helper);
    }
  }
  return [...found.values()];
}

function hasHelper(
  ir: ModuleIR,
  { defined, mode, source }: TranslatedHelper,
): boolean {
  return ir.helpers.some(
    (helper) =>
      helper.exported === defined.name &&
      helper.defName === defined.name &&
      helper.mode === mode &&
      helper.source === source,
  );
}

function shift({ start, end }: Span, by: Span): Span {
  return { start: start + by.start, end: end + by.start };
}

// The fields that a rewritten module doesn't hold the formula of, or undefined
// when it holds every one and every helper added to it.
async function notReadBack(
  url: string,
  { source, passed }: Rewritten,
  fields: TranslatedField[],
  helpers: TranslatedHelper[],
): Promise<Set<TranslatedField> | undefined> {
  let ir = await parseModuleIR(url, source);
  let bad = fields.filter((converted) => {
    let { at, formula, as } = converted;
    let computeVia = ir.classes
      .find((cls) => cls.local === at.definition)
      ?.fields.find(({ name }) => name === at.field)?.options.computeVia;
    return !(
      computeVia &&
      'mode' in computeVia &&
      computeVia.mode === 'jq' &&
      computeVia.source === formula &&
      isEqual(computeVia.as, as?.ref) &&
      isEqual(computeVia.with, passed.get(converted))
    );
  });
  return bad.length === 0 && helpers.every((helper) => hasHelper(ir, helper))
    ? undefined
    : new Set(bad);
}

// Replaces `span` of the source with `text`.
export interface Edit {
  span: Span;
  text: string;
}

async function rewrite(
  { ir, source }: ModuleSource,
  converted: TranslatedField[],
  helpers: TranslatedHelper[],
  specifierOf: (module: string) => string | undefined,
): Promise<Rewritten> {
  let { program, templates } = await parseProgram(source);
  let comments = (program.parent as t.File).comments ?? [];
  let newline = source.includes('\r\n') ? '\r\n' : '\n';
  let bodies = converted.map(({ at }) => at.span);
  setTemplateNames(program.scope, templates);
  let uses = new NameUses(program);
  let statements = program.node.body;
  let translated = new Set(helpers.map((helper) => helper.function));
  let replaced = replacedFunctions(
    ir,
    statements,
    uses,
    bodies,
    // With no helper to take them, its comments would be lost.
    (name, statement) =>
      translated.has(name) ||
      commentsIn(source, comments, statementLines(source, comments, statement))
        .length === 0,
  );
  let gone = [...bodies, ...[...replaced.values()].map(spanOf)];
  let declarations = statements.filter(
    (statement) => statement.type === 'ImportDeclaration',
  );
  // The source with its comments written over.
  let code = applyEdits(
    source,
    comments.map(({ start, end }) => ({
      span: { start: start!, end: end! },
      text: ' '.repeat(end! - start!),
    })),
  );
  let shadowed = classNamesAround(program, bodies);
  let taken = new Set([
    ...declarations.flatMap(({ specifiers }) =>
      specifiers.map(({ local }) => local.name),
    ),
    ...helpers.map(({ defined }) => defined.name),
  ]);
  // The names the BXL uses that the module has already, and the imports to
  // add, by specifier.
  let reused = new Set(
    converted.flatMap(({ as }) => (as ? [as.name.split('.')[0]] : [])),
  );
  let added = new Map<string, string[]>();
  let names = new Map<string, string>();
  let nameFor = (specifier: string, imported: string): string => {
    let key = JSON.stringify([specifier, imported]);
    let known = names.get(key);
    if (known) {
      return known;
    }
    let bindings = ir.imports.filter(
      (b) => b.specifier === specifier && !shadowed.has(b.local),
    );
    let binding =
      bindings.find((b) => b.imported === imported) ??
      bindings.find((b) => b.imported === '*');
    let name = imported;
    if (binding) {
      reused.add(binding.local);
      name =
        binding.imported === '*'
          ? `${binding.local}.${imported}`
          : binding.local;
    } else {
      for (let n = 2; taken.has(name) || uses.isUsed(name, gone); n++) {
        name = `${imported}${n}`;
      }
      taken.add(name);
      added.set(specifier, [
        ...(added.get(specifier) ?? []),
        name === imported ? name : `${imported} as ${name}`,
      ]);
    }
    names.set(key, name);
    return name;
  };
  // Only formulas use `bxl`.
  let bxl = converted.length > 0 ? nameFor('@cardstack/bxl', 'bxl') : '';
  let jq = nameFor('@cardstack/bxl', 'jq');

  let methods = methodStarts(program);
  let passed = new Map<TranslatedField, Record<string, Ref>>();
  let edits: Edit[] = converted.map((field) => {
    let { at, formula, as, helpers } = field;
    let refs: Record<string, Ref> = {};
    let entries = helpers.map(({ defined: { module, name } }) => {
      let specifier = module === ir.moduleURL ? undefined : specifierOf(module);
      let value = specifier === undefined ? name : nameFor(specifier, name);
      refs[name] =
        specifier === undefined
          ? { kind: 'local', name }
          : value.includes('.')
            ? { kind: 'namespace', specifier, member: name }
            : { kind: 'import', specifier, imported: name };
      return value === name ? name : `${name}: ${value}`;
    });
    passed.set(field, refs);
    let callee =
      entries.length > 0 ? `${bxl}.with({ ${entries.join(', ')} })` : bxl;
    return replaceBody(
      source,
      at.span,
      methods.has(at.span.start),
      comments,
      newline,
      `${callee}(${jq}\`${formula}\`${as ? `, { as: ${as.name} }` : ''})`,
    );
  });
  let unused = new Set(
    declarations.flatMap((declaration) =>
      removable(
        source,
        code,
        declaration,
        ({ local }) =>
          !reused.has(local.name) && uses.isUsedOnlyIn(local.name, gone),
      ),
    ),
  );
  edits.push(
    ...importEdits(source, code, statements, comments, unused, added, newline),
    ...helperEdits({
      program,
      source,
      comments,
      newline,
      jq,
      replaced,
      converted,
      helpers,
      own: ir.moduleURL,
    }),
  );
  let output = applyEdits(source, edits);
  // Moving the module's last function up leaves the blank line before it.
  if (!BLANK_LAST_LINES.test(source)) {
    output = output.replace(BLANK_LAST_LINES, '$1');
  }
  return { source: output, passed };
}

const BLANK_LAST_LINES = /(\r?\n)(?:[ \t]*\r?\n)+$/;

// The functions at the top level of the module that go with the bodies being
// replaced, by name: each one that a body calls, directly or through another,
// and that nothing left in the module uses. An exported one always stays,
// since no module can tell who imports it, and so does one that `canGo` is
// false for.
function replacedFunctions(
  ir: ModuleIR,
  statements: t.Statement[],
  uses: NameUses,
  bodies: Span[],
  canGo: (name: string, statement: t.Statement) => boolean,
): Map<string, t.Statement> {
  let candidates = new Map<string, t.Statement>();
  for (let statement of statements) {
    let name = functionDeclaredBy(statement);
    if (
      name !== undefined &&
      canGo(name, statement) &&
      !ir.exports.some((entry) => 'local' in entry && entry.local === name)
    ) {
      candidates.set(name, statement);
    }
  }
  let found = new Map<string, t.Statement>();
  let within = [...bodies];
  for (let span of within) {
    for (let [name, statement] of candidates) {
      if (!found.has(name) && uses.isUsedIn(name, span)) {
        found.set(name, statement);
        within.push(spanOf(statement));
      }
    }
  }
  for (let count = -1; count !== found.size; ) {
    count = found.size;
    let gone = [...bodies, ...[...found.values()].map(spanOf)];
    for (let name of [...found.keys()]) {
      if (uses.isUsed(name, gone)) {
        found.delete(name);
      }
    }
  }
  return found;
}

// The name of the function that a statement declares and nothing else.
function functionDeclaredBy(statement: t.Statement): string | undefined {
  if (statement.type === 'FunctionDeclaration') {
    return statement.id?.name;
  }
  if (
    statement.type !== 'VariableDeclaration' ||
    statement.declarations.length !== 1
  ) {
    return undefined;
  }
  let [{ id, init }] = statement.declarations;
  let value = init && unwrap(init);
  return id.type === 'Identifier' &&
    (value?.type === 'ArrowFunctionExpression' ||
      value?.type === 'FunctionExpression')
    ? id.name
    : undefined;
}

// Adds each helper after the function it translates, or in the function's
// place when that goes. A helper has to be above every class that passes it to
// `bxl.with`, so one whose function is below such a class goes above the class
// instead, and so does a BXL helper the module has there already.
function helperEdits({
  program,
  source,
  comments,
  newline,
  jq,
  replaced,
  converted,
  helpers,
  own,
}: {
  program: NodePath<t.Program>;
  source: string;
  comments: t.Comment[];
  newline: string;
  jq: string;
  replaced: Map<string, t.Statement>;
  converted: TranslatedField[];
  helpers: TranslatedHelper[];
  own: string;
}): Edit[] {
  let statements = program.node.body;
  let statementOf = (name: string): t.Statement => {
    let at = program.scope.bindings[name]?.identifier.start;
    return statements.find((statement) =>
      at === undefined || at === null
        ? statement.type === 'ExportDefaultDeclaration'
        : statement.start! <= at && at < statement.end!,
    )!;
  };
  // The first class that passes each of the module's helpers to `bxl.with`.
  let firstUse = new Map<string, t.Statement>();
  for (let { at, helpers } of converted) {
    let user = statements.find(
      ({ start, end }) => start! <= at.span.start && at.span.end <= end!,
    )!;
    for (let { defined } of helpers) {
      let first = firstUse.get(defined.name);
      if (defined.module === own && !(first && first.start! < user.start!)) {
        firstUse.set(defined.name, user);
      }
    }
  }
  let isAdded = new Set(helpers.map(({ defined }) => defined.name));
  let all = new Map(
    [...helpers, ...converted.flatMap(({ helpers }) => helpers)]
      .filter(({ defined }) => defined.module === own)
      .map((helper) => [helper.defined.name, helper]),
  );
  let gone = new Set(replaced.keys());
  let isStale = ({ value }: t.Comment) =>
    [...replaced.keys()].some((name) => value.startsWith(noteOn(name)));
  let edits: Edit[] = [];
  let moves: { statement: t.Statement; text: string; above: t.Statement }[] =
    [];
  let places = [...all.values()].map((helper) => {
    let { name } = helper.defined;
    let from = statementOf(isAdded.has(name) ? helper.function : name);
    return { helper, name, from };
  });
  places.sort((a, b) => a.from.start! - b.from.start!);
  for (let { helper, name, from } of places) {
    let user = firstUse.get(name);
    let above = user && user.start! < from.start! ? user : undefined;
    if (!isAdded.has(name)) {
      if (above) {
        let start = lineStartAbove(source, comments, from);
        let end = pastTrailingComment(source, from.end!);
        let text = withoutComments(source, comments, { start, end }, isStale);
        moves.push({ statement: from, text, above });
      } else {
        let start = lineStartAbove(source, comments, from);
        let span = { start, end: from.start! };
        let text = withoutComments(source, comments, span, isStale);
        if (text !== source.slice(span.start, span.end)) {
          edits.push({ span, text });
        }
      }
      continue;
    }
    let literal = `export const ${name} = ${jq}\`${helper.source}\`;`;
    let copied = helper.constants.map(({ name }) =>
      name === 'default' ? 'a default export' : name,
    );
    let note =
      noteOn(helper.function) +
      (copied.length > 0
        ? ` It holds the values of ${copied.join(', ')}.`
        : '');
    let noted = `//${note}${newline}${literal}`;
    if (gone.delete(helper.function)) {
      let start = lineStartAbove(source, comments, from);
      let end = pastTrailingComment(source, from.end!);
      let text =
        withoutComments(
          source,
          comments,
          { start, end: from.start! },
          isDirective,
        ) +
        [...commentsIn(source, comments, spanOf(from)), literal].join(newline) +
        withoutComments(
          source,
          comments,
          { start: from.end!, end },
          isDirective,
        ).trimEnd();
      if (above) {
        moves.push({ statement: from, text, above });
      } else {
        edits.push({ span: { start, end }, text });
      }
    } else if (above) {
      let at = lineStartAbove(source, comments, above);
      edits.push({
        span: { start: at, end: at },
        text: noted + newline + newline,
      });
    } else {
      let at = pastTrailingComment(source, from.end!);
      let isLong = source.slice(from.start!, from.end!).includes('\n');
      edits.push({
        span: { start: at, end: at },
        text: newline + (isLong ? newline : '') + noted,
      });
    }
  }
  // A function that goes with no helper in its place was called only where
  // JavaScript ignores the result, or is a comparator whose keys the formula
  // holds.
  for (let name of gone) {
    let span = statementLines(source, comments, replaced.get(name)!);
    edits.push({ span, text: '' });
  }
  for (let { statement, text, above } of moves) {
    let at = lineStartAbove(source, comments, above);
    edits.push(
      { span: statementLines(source, comments, statement), text: '' },
      { span: { start: at, end: at }, text: text + newline + newline },
    );
  }
  return edits;
}

// A statement with its comments, its line break and the blank lines after.
function statementLines(
  source: string,
  comments: t.Comment[],
  statement: t.Statement,
): Span {
  let end = pastTrailingComment(source, statement.end!);
  let blank = /^(?:[ \t]*\r?\n)+/.exec(source.slice(end));
  return {
    start: lineStartAbove(source, comments, statement),
    end: end + (blank?.[0].length ?? 0),
  };
}

// Where the lines of a statement start, with the comments right above it. A
// comment that sets how a tool reads the whole file isn't about the statement.
function lineStartAbove(
  source: string,
  comments: t.Comment[],
  statement: t.Statement,
): number {
  let lineStart = (offset: number): number | undefined => {
    let start = source.lastIndexOf('\n', offset - 1) + 1;
    return /^[ \t]*$/.test(source.slice(start, offset)) ? start : undefined;
  };
  let at = lineStart(statement.start!);
  if (at === undefined) {
    return statement.start!;
  }
  for (let { start, end, value } of [...comments].reverse()) {
    if (end! > at) {
      continue;
    }
    let from = lineStart(start!);
    if (
      from === undefined ||
      !/^[ \t]*\r?\n$/.test(source.slice(end!, at)) ||
      FILE_DIRECTIVE.test(value)
    ) {
      break;
    }
    at = from;
  }
  return at;
}

const FILE_DIRECTIVE =
  /^[\s*]*(?:@(?:ts|glint)-nocheck|eslint-(?:disable|enable)(?!-)|eslint\s)/;

// Past a comment that ends the line `offset` is on, which is about the code
// before it.
function pastTrailingComment(source: string, offset: number): number {
  let trailing =
    /^[ \t]*(?:\/\/[^\r\n]*|\/\*[^*\r\n]*\*\/[ \t]*)?(?=\r?\n|$)/.exec(
      source.slice(offset),
    );
  return offset + (trailing?.[0].length ?? 0);
}

// How the module writes a class it declares or imports. Undefined when a class
// expression hides the name.
function nameOf(
  ref: Ref,
  { imports }: ModuleIR,
  shadowed: Set<string>,
): string | undefined {
  if (ref.kind === 'local') {
    return shadowed.has(ref.name) ? undefined : ref.name;
  }
  let imported = ref.kind === 'namespace' ? '*' : ref.imported;
  let local = imports.find(
    (binding) =>
      binding.specifier === ref.specifier &&
      binding.imported === imported &&
      !shadowed.has(binding.local),
  )?.local;
  return local && ref.kind === 'namespace' ? `${local}.${ref.member}` : local;
}

// Where each `computeVia() { … }` starts. Its span holds the key too.
function methodStarts(program: NodePath<t.Program>): Set<number> {
  let starts = new Set<number>();
  program.traverse({
    ObjectMethod({ node }) {
      starts.add(node.start!);
    },
  });
  return starts;
}

// The own names of the class expressions that hold converted fields. Inside
// `class jq extends CardDef { … }`, `jq` is the class whatever the module
// imports.
function classNamesAround(
  program: NodePath<t.Program>,
  bodies: Span[],
): Set<string> {
  let found = new Set<string>();
  program.traverse({
    ClassExpression({ node }) {
      if (
        node.id &&
        bodies.some(
          (span) => node.start! <= span.start && span.end <= node.end!,
        )
      ) {
        found.add(node.id.name);
      }
    },
  });
  return found;
}

// A comment that tells a type checker, linter or formatter how to treat the
// code after it. It is about the JavaScript, and `@ts-expect-error` is an
// error over code that has none.
export const TOOL_DIRECTIVE =
  /^[\s*]*(?:@(?:ts|glint)-|eslint-|prettier-ignore)/;

// The text of each comment in a span that is to be replaced.
function commentsIn(
  source: string,
  comments: t.Comment[],
  span: Span,
): string[] {
  return comments
    .filter(
      (comment) =>
        span.start <= comment.start! &&
        comment.end! <= span.end &&
        !isDirective(comment),
    )
    .map(({ start, end }) => source.slice(start!, end!));
}

function isDirective({ value }: t.Comment): boolean {
  return TOOL_DIRECTIVE.test(value);
}

// The comment above a helper whose function stays, for whoever edits either.
// The constants the helper copies are named after it.
function noteOn(name: string): string {
  let of = name === 'default' ? 'the default export' : name;
  return ` The BXL form of ${of}, for computed fields. Change both together.`;
}

// The text of a span, less the comments in it that `isDropped` holds for.
function withoutComments(
  source: string,
  comments: t.Comment[],
  { start: from, end: to }: Span,
  isDropped: (comment: t.Comment) => boolean,
): string {
  let dropped = comments.filter(
    (comment) =>
      from <= comment.start! && comment.end! <= to && isDropped(comment),
  );
  return applyEdits(
    source.slice(from, to),
    dropped.map((comment) => {
      let span = { start: comment.start!, end: comment.end! };
      let { start, end } = wholeLines(source, span);
      return { span: { start: start - from, end: end - from }, text: '' };
    }),
  );
}

// Puts `call` in place of a body, after the comments the body holds: on the
// same line when each is a block on one line, and otherwise on lines of their
// own.
function replaceBody(
  source: string,
  span: Span,
  isMethod: boolean,
  comments: t.Comment[],
  newline: string,
  call: string,
): Edit {
  let key = isMethod ? 'computeVia:' : '';
  let kept = commentsIn(source, comments, span);
  let parts = [...kept, call];
  if (kept.every((text) => text.startsWith('/*') && !text.includes('\n'))) {
    return { span, text: `${key && `${key} `}${parts.join(' ')}` };
  }
  let line = source.slice(
    source.lastIndexOf('\n', span.start - 1) + 1,
    span.start,
  );
  let indent = /^[ \t]*/.exec(line)![0];
  if (!isMethod && line === indent) {
    return { span, text: parts.join(newline + indent) };
  }
  let deeper = newline + indent + (indent.includes('\t') ? '\t' : '  ');
  let blanks = isMethod ? 0 : /[ \t]*$/.exec(line)![0].length;
  return {
    span: { start: span.start - blanks, end: span.end },
    text: key + parts.map((part) => deeper + part).join(''),
  };
}

// Where a module uses each name, types included. An import is not a use.
class NameUses {
  // By spelling alone.
  #offsets = new Map<string, number[]>();
  // The ones in types, whose references the scope doesn't track.
  #inTypes = new Map<string, number[]>();
  #scope: Scope;

  constructor(program: NodePath<t.Program>) {
    this.#scope = program.scope;
    program.traverse({
      ImportDeclaration(path) {
        path.skip();
      },
      Identifier: (path) => {
        let { node, key, parent } = path;
        let isPropertyName =
          (key === 'property' || key === 'key') &&
          !(parent as { computed?: boolean }).computed;
        if (isPropertyName || key === 'exported') {
          return;
        }
        let isInType = path.findParent(
          (parent) =>
            parent.isTSType() || parent.isTSExpressionWithTypeArguments(),
        );
        for (let found of [
          this.#offsets,
          ...(isInType ? [this.#inTypes] : []),
        ]) {
          found.set(node.name, [...(found.get(node.name) ?? []), node.start!]);
        }
      },
    });
  }

  // Whether the span uses what the module declares or imports by the name. A
  // variable of its own by that name is something else.
  isUsedIn(name: string, { start, end }: Span): boolean {
    let references = this.#scope.bindings[name]?.referencePaths ?? [];
    return [
      ...references.map(({ node }) => node.start!),
      ...(this.#inTypes.get(name) ?? []),
    ].some((offset) => start <= offset && offset < end);
  }

  // Whether anything outside the spans may use the name. One that is shadowed
  // there counts, and so does the word anywhere in a template, text included.
  isUsed(name: string, outside: Span[]): boolean {
    return (
      (this.#offsets.get(name) ?? []).some(
        (offset) =>
          !outside.some(({ start, end }) => start <= offset && offset < end),
      ) || isInTemplate(this.#scope, name)
    );
  }

  isUsedOnlyIn(name: string, spans: Span[]): boolean {
    return (
      spans.some((span) => this.isUsedIn(name, span)) &&
      !this.isUsed(name, spans)
    );
  }
}

type Specifier = t.ImportDeclaration['specifiers'][number];

// The specifiers of an import that `isUnused` holds for and that can go
// without taking a comment along or leaving one beside another name.
function removable(
  source: string,
  code: string,
  { start, end, specifiers, source: from }: t.ImportDeclaration,
  isUnused: (specifier: Specifier) => boolean,
): Specifier[] {
  let hasComment = (start: number, end: number) =>
    source.slice(start, end) !== code.slice(start, end);
  if (specifiers.every(isUnused)) {
    // A comment after the import on its line is about the import too.
    let newline = source.indexOf('\n', end!);
    let lineEnd = newline === -1 ? source.length : newline;
    return hasComment(start!, lineEnd) ? [] : specifiers;
  }
  return specifiers.filter(
    (specifier, i) =>
      isUnused(specifier) &&
      !hasComment(
        specifiers[i - 1]?.end ?? start!,
        specifiers[i + 1]?.start ?? from.start!,
      ),
  );
}

// Removes the unused specifiers of an import, or all of it when none is left.
function withoutSpecifiers(
  source: string,
  code: string,
  declaration: t.ImportDeclaration,
  unused: Set<Specifier>,
): Edit[] {
  let { specifiers } = declaration;
  let isKept = (specifier: Specifier) => !unused.has(specifier);
  if (specifiers.every(isKept)) {
    return [];
  }
  if (!specifiers.some(isKept)) {
    return [{ span: wholeLines(source, spanOf(declaration)), text: '' }];
  }
  let spans: Span[] = [];
  let named = specifiers.filter((s) => s.type === 'ImportSpecifier');
  // A default import, a namespace, or one and then the other.
  let leading = specifiers.filter((s) => s.type !== 'ImportSpecifier');
  if (named.length > 0 && !named.some(isKept)) {
    let close = code.indexOf('}', named.at(-1)!.end!);
    spans.push({ start: leading.at(-1)!.end!, end: close + 1 });
  } else {
    for (let [i, { start, end }] of named.entries()) {
      if (isKept(named[i])) {
        continue;
      }
      spans.push(
        named.slice(0, i).some(isKept)
          ? { start: named[i - 1].end!, end: end! }
          : { start: start!, end: named[i + 1].start! },
      );
    }
  }
  if (leading.length > 0 && !isKept(leading[0])) {
    let end = leading[1]?.start ?? code.indexOf('{', leading[0].end!);
    spans.push({ start: leading[0].start!, end });
  } else if (leading.length > 1 && !isKept(leading[1])) {
    spans.push({ start: leading[0].end!, end: leading[1].end! });
  }
  return spans.map((span) => ({ span, text: '' }));
}

// A statement's span, with its line break when nothing else is on its lines.
export function wholeLines(source: string, { start, end }: Span): Span {
  let startsLine = /(?:^|\n)[ \t]*$/.test(source.slice(0, start));
  let rest = /^[ \t]*(?:\r?\n|$)/.exec(source.slice(end));
  return { start, end: startsLine && rest ? end + rest[0].length : end };
}

// Removes the unused names from the module's imports and adds the new ones.
function importEdits(
  source: string,
  code: string,
  statements: t.Statement[],
  comments: t.Comment[],
  unused: Set<Specifier>,
  added: Map<string, string[]>,
  newline: string,
): Edit[] {
  let declarations = statements.filter(
    (statement) => statement.type === 'ImportDeclaration',
  );
  let edits: Edit[] = [];
  let lines: [specifier: string, names: string[]][] = [];
  // The imports whose names are all replaced.
  let refilled = new Set<t.ImportDeclaration>();
  for (let [specifier, names] of added) {
    let from = declarations.filter(
      ({ importKind, source }) =>
        source.value === specifier && importKind !== 'type',
    );
    let last = from
      .flatMap(({ specifiers }) => specifiers)
      .filter((s) => s.type === 'ImportSpecifier' && !unused.has(s))
      .at(-1);
    let emptied = from.find(
      ({ specifiers }) =>
        specifiers.length > 0 && specifiers.every((s) => unused.has(s)),
    );
    if (last) {
      edits.push(...extendImport(source, code, last, names, newline));
    } else if (emptied) {
      refilled.add(emptied);
      edits.push({
        span: {
          start: emptied.start! + 'import'.length,
          end: code.lastIndexOf('from', emptied.source.start!),
        },
        text: ` { ${names.join(', ')} } `,
      });
    } else {
      lines.push([specifier, names]);
    }
  }
  for (let declaration of declarations) {
    if (!refilled.has(declaration)) {
      edits.push(...withoutSpecifiers(source, code, declaration, unused));
    }
  }
  if (lines.length === 0) {
    return edits;
  }
  // After the last import still in use, written as that one is.
  let anchor = declarations
    .filter(
      (declaration) =>
        refilled.has(declaration) ||
        declaration.specifiers.length === 0 ||
        declaration.specifiers.some((s) => !unused.has(s)),
    )
    .at(-1);
  let quote = anchor ? source[anchor.source.start!] : "'";
  let semicolon = !anchor || source[anchor.end! - 1] === ';' ? ';' : '';
  let texts = lines.map(
    ([specifier, names]) =>
      `import { ${names.join(', ')} } from ${quote}${specifier}${quote}${semicolon}`,
  );
  let at = anchor
    ? pastTrailingComment(source, anchor.end!)
    : lineStartAbove(source, comments, statements[0]);
  edits.push({
    span: { start: at, end: at },
    text: anchor
      ? texts.map((text) => newline + text).join('')
      : texts.join(newline) + newline + newline,
  });
  return edits;
}

// Adds names after the last one of an import with braces.
function extendImport(
  source: string,
  code: string,
  last: Specifier,
  added: string[],
  newline: string,
): Edit[] {
  // On a line of its own when the specifier before it is.
  let indent = /\r?\n[ \t]*$/.exec(source.slice(0, last.start!))?.[0];
  let end = last.end!;
  let rest = source.slice(end, code.indexOf('}', end)).trimEnd();
  let restOfCode = code.slice(end, end + rest.length);
  if (rest === restOfCode) {
    return [
      {
        span: { start: end, end },
        text: added.map((name) => `,${indent ?? ' '}${name}`).join(''),
      },
    ];
  }
  // Past the comments after the last name, which are about it.
  let at = end + rest.length;
  let onLastLine = source.slice(at, code.indexOf('}', at)).includes('\n');
  indent ??= onLastLine ? `${newline}  ` : ' ';
  let hasComma = restOfCode.includes(',');
  let text = added.map((name) => indent + name).join(',');
  return [
    ...(hasComma ? [] : [{ span: { start: end, end }, text: ',' }]),
    { span: { start: at, end: at }, text: hasComma ? `${text},` : text },
  ];
}

// No two edits overlap. An insertion goes before a removal that starts where
// it does.
export function applyEdits(source: string, edits: Edit[]): string {
  let output = '';
  let offset = 0;
  for (let { span, text } of edits.sort(
    (a, b) => a.span.start - b.span.start || a.span.end - b.span.end,
  )) {
    output += source.slice(offset, span.start) + text;
    offset = span.end;
  }
  return output + source.slice(offset);
}
