import type { NodePath } from '@babel/traverse';
import type * as t from '@babel/types';

import { parseModuleIR, parseProgram } from '../module-ir/parse.ts';
import { spanOf } from '../module-ir/syntax.ts';
import type { ModuleIR, Span } from '../module-ir/types.ts';
import type { HelperTranslator, ModuleSource } from '../translator/helpers.ts';
import type { TranslatorReason } from '../translator/translate.ts';

export interface ComputedFieldAt {
  // The class's name in the module, `ClassIR.local`.
  definition: string;
  field: string;
  // The `computeVia` value in the authored source.
  span: Span;
}

export interface ConvertedField extends ComputedFieldAt {
  // The formula, as the translator gave it.
  formula: string;
}

export type LeftField = ComputedFieldAt &
  (
    | {
        why: 'rejected';
        // Each span is an offset into the source of the module `at` names, or
        // of the converted module when it names none.
        reasons: TranslatorReason[];
      }
    // The formula needs these BXL helpers, which the module that declares the
    // JavaScript ones doesn't export.
    | { why: 'calls-helpers'; helpers: string[] }
    // The rewritten module doesn't hold the formula the translator gave.
    | { why: 'read-back-failed' }
    // The field could be converted, but another one in the module failed its
    // read-back.
    | { why: 'module-unchanged' }
  );

export interface ModuleConversion {
  // The module's source after the conversion, which is the authored source
  // when `converted` is empty.
  source: string;
  converted: ConvertedField[];
  // The computed fields that are still JavaScript.
  left: LeftField[];
}

// Rewrites each JavaScript `computeVia` in a module that the translator can
// express as a BXL formula, and changes nothing else but the imports that
// needs: `bxl` and `jq` are imported, and an import that only converted bodies
// used is removed. A comment inside a converted body goes with the body.
//
// The result is parsed again, and the module is left as it was unless every
// converted field reads back as exactly the translator's formula.
//
// `translator` keeps the modules it reads, so converting the result again
// takes a new one.
export async function convertModule(
  module: ModuleSource,
  translator: Pick<HelperTranslator, 'translateComputeVia'>,
): Promise<ModuleConversion> {
  let { ir, source } = module;
  let converted: ConvertedField[] = [];
  let left: LeftField[] = [];
  for (let cls of ir.classes) {
    for (let { name: field, options } of cls.fields) {
      let { computeVia } = options;
      if (
        !computeVia ||
        !('kind' in computeVia) ||
        computeVia.reason !== 'js-compute'
      ) {
        continue;
      }
      let { span } = computeVia;
      let at = { definition: cls.local, field, span };
      let result = await translator.translateComputeVia(
        source.slice(span.start, span.end),
        module,
      );
      if (result.status === 'rejected') {
        let reasons = result.reasons.map((reason) =>
          reason.at ? reason : { ...reason, span: shift(reason.span, span) },
        );
        left.push({ ...at, why: 'rejected', reasons });
      } else if (Object.keys(result.helpers).length > 0) {
        let helpers = Object.keys(result.helpers);
        left.push({ ...at, why: 'calls-helpers', helpers });
      } else {
        converted.push({ ...at, formula: result.formula.source });
      }
    }
  }
  if (converted.length === 0) {
    return { source, converted, left };
  }
  let output = await rewrite(module, converted);
  let failed = notReadBack(
    await parseModuleIR(ir.moduleURL, output),
    converted,
  );
  if (failed.size === 0) {
    return { source: output, converted, left };
  }
  for (let field of converted) {
    let { definition, field: name, span } = field;
    left.push({
      definition,
      field: name,
      span,
      why: failed.has(field) ? 'read-back-failed' : 'module-unchanged',
    });
  }
  left.sort((a, b) => a.span.start - b.span.start);
  return { source, converted: [], left };
}

function shift({ start, end }: Span, by: Span): Span {
  return { start: start + by.start, end: end + by.start };
}

// The fields that a rewritten module doesn't hold the formula of.
function notReadBack(
  ir: ModuleIR,
  converted: ConvertedField[],
): Set<ConvertedField> {
  return new Set(
    converted.filter(({ definition, field, formula }) => {
      let computeVia = ir.classes
        .find((cls) => cls.local === definition)
        ?.fields.find(({ name }) => name === field)?.options.computeVia;
      return !(
        computeVia &&
        'mode' in computeVia &&
        computeVia.mode === 'jq' &&
        computeVia.source === formula
      );
    }),
  );
}

// Replaces `span` of the source with `text`.
interface Edit {
  span: Span;
  text: string;
}

async function rewrite(
  { ir, source }: ModuleSource,
  converted: ConvertedField[],
): Promise<string> {
  let { program, js } = await parseProgram(source);
  let names = new NameUses(program, source, js, converted);
  let declarations = program.node.body.filter(
    (statement) => statement.type === 'ImportDeclaration',
  );
  let unused = new Set(
    declarations
      .flatMap(({ specifiers }) => specifiers)
      .filter(({ local }) => names.onlyInConverted(local.name)),
  );
  let taken = new Set(
    declarations.flatMap(({ specifiers }) =>
      specifiers.map(({ local }) => local.name),
    ),
  );
  let added: string[] = [];
  let nameFor = (imported: 'bxl' | 'jq'): string => {
    let bindings = ir.imports.filter((b) => b.specifier === '@cardstack/bxl');
    let named = bindings.find((b) => b.imported === imported);
    let namespace = bindings.find((b) => b.imported === '*');
    if (named || namespace) {
      return named?.local ?? `${namespace!.local}.${imported}`;
    }
    let local: string = imported;
    for (let n = 2; taken.has(local) || names.isUsed(local); n++) {
      local = `${imported}${n}`;
    }
    added.push(local === imported ? imported : `${imported} as ${local}`);
    return local;
  };
  let bxl = nameFor('bxl');
  let jq = nameFor('jq');

  let methods = methodStarts(program);
  let edits: Edit[] = converted.map(({ span, formula }) => ({
    span,
    text: `${methods.has(span.start) ? 'computeVia: ' : ''}${bxl}(${jq}\`${formula}\`)`,
  }));
  for (let declaration of declarations) {
    edits.push(...withoutSpecifiers(source, declaration, unused));
  }
  if (added.length > 0) {
    edits.push(addImports(source, declarations, unused, added));
  }
  return applyEdits(source, edits);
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

// Where a module uses each name, by spelling alone and types included, so a
// name that is shadowed somewhere counts as used there. An import is not a use.
class NameUses {
  #inCode = new Set<string>();
  #inConverted = new Set<string>();
  // The text of the module's templates.
  #templates: string;

  constructor(
    program: NodePath<t.Program>,
    source: string,
    js: string,
    converted: ComputedFieldAt[],
  ) {
    program.traverse({
      ImportDeclaration(path) {
        path.skip();
      },
      Identifier: ({ node, key, parent }) => {
        let isPropertyName =
          (key === 'property' || key === 'key') &&
          !(parent as { computed?: boolean }).computed;
        if (isPropertyName || key === 'exported') {
          return;
        }
        let inConverted = converted.some(
          ({ span }) => span.start <= node.start! && node.end! <= span.end,
        );
        (inConverted ? this.#inConverted : this.#inCode).add(node.name);
      },
    });
    // `js` is the source with only its templates written over.
    this.#templates = Array.from({ length: source.length }, (_, i) =>
      source[i] === js[i] ? ' ' : source[i],
    ).join('');
  }

  // Whether anything but a converted body uses the name. A template counts
  // when the word is anywhere in it, text included.
  isUsed(name: string): boolean {
    return (
      this.#inCode.has(name) ||
      new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(
        this.#templates,
      )
    );
  }

  onlyInConverted(name: string): boolean {
    return this.#inConverted.has(name) && !this.isUsed(name);
  }
}

type Specifier = t.ImportDeclaration['specifiers'][number];

// Removes the unused specifiers of an import, or all of it when none is left.
// A specifier that can't be cut out without a comment beside it stays.
function withoutSpecifiers(
  source: string,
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
    let close = source.indexOf('}', named.at(-1)!.end!);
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
    let end = leading[1]?.start ?? source.indexOf('{', leading[0].end!);
    spans.push({ start: leading[0].start!, end });
  } else if (leading.length > 1 && !isKept(leading[1])) {
    spans.push({ start: leading[0].end!, end: leading[1].end! });
  }
  return spans
    .filter((span) => !hasComment(source, span, specifiers))
    .map((span) => ({ span, text: '' }));
}

// Whether a span holds anything but specifiers and the punctuation between
// them.
function hasComment(source: string, span: Span, specifiers: Specifier[]) {
  let rest = '';
  let offset = span.start;
  for (let { start, end } of specifiers) {
    if (span.start <= start! && end! <= span.end) {
      rest += source.slice(offset, start!);
      offset = end!;
    }
  }
  return !/^[\s,{}]*$/.test(rest + source.slice(offset, span.end));
}

// A statement's span, with its line break when nothing else is on its lines.
function wholeLines(source: string, { start, end }: Span): Span {
  let startsLine = /(?:^|\n)[ \t]*$/.test(source.slice(0, start));
  let rest = /^[ \t]*(?:\r?\n|$)/.exec(source.slice(end));
  return { start, end: startsLine && rest ? end + rest[0].length : end };
}

// Adds specifiers to the module's import from `@cardstack/bxl`, or, when it
// has none with braces, an import after the last one, written as that one is.
function addImports(
  source: string,
  declarations: t.ImportDeclaration[],
  unused: Set<Specifier>,
  added: string[],
): Edit {
  let kept = declarations.filter(
    ({ specifiers }) =>
      specifiers.length === 0 || specifiers.some((s) => !unused.has(s)),
  );
  let last = kept
    .filter(
      ({ importKind, source }) =>
        source.value === '@cardstack/bxl' && importKind !== 'type',
    )
    .flatMap(({ specifiers }) => specifiers)
    .filter((s) => s.type === 'ImportSpecifier' && !unused.has(s))
    .at(-1);
  if (last) {
    // On a line of its own when the specifier before it is.
    let indent = /\r?\n[ \t]*$/.exec(source.slice(0, last.start!))?.[0] ?? ' ';
    return {
      span: { start: last.end!, end: last.end! },
      text: added.map((specifier) => `,${indent}${specifier}`).join(''),
    };
  }
  // A module with a `@field` imports `field`, so there is always one to follow.
  let anchor = kept.at(-1)!;
  let quote = source[anchor.source.start!];
  let semicolon = source[anchor.end! - 1] === ';' ? ';' : '';
  let newline = source.includes('\r\n') ? '\r\n' : '\n';
  // Past a comment on the anchor's line, which is about the anchor.
  let trailing =
    /^[ \t]*(?:\/\/[^\r\n]*|\/\*[^*\r\n]*\*\/[ \t]*)?(?=\r?\n|$)/.exec(
      source.slice(anchor.end!),
    );
  let at = anchor.end! + (trailing?.[0].length ?? 0);
  return {
    span: { start: at, end: at },
    text: `${newline}import { ${added.join(', ')} } from ${quote}@cardstack/bxl${quote}${semicolon}`,
  };
}

// No two edits overlap. An insertion goes before a removal that starts where
// it does.
function applyEdits(source: string, edits: Edit[]): string {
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
