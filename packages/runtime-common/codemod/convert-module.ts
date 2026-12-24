import type { NodePath } from '@babel/traverse';
import type * as t from '@babel/types';
import { isEqual } from 'lodash-es';

import { parseModuleIR, parseProgram } from '../module-ir/parse.ts';
import { spanOf } from '../module-ir/syntax.ts';
import type { ModuleIR, Ref, Span } from '../module-ir/types.ts';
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
  // The formula, as the translator gave it, and the class it takes as
  // `{ as }`.
  formula: string;
  as?: Ref;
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
    // A class expression around the field has the name of the class that the
    // formula takes as `{ as }`, so the field can't name that class.
    | { why: 'class-name-hidden' }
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
// used is removed, unless a formula names it as `{ as }`. A comment inside a
// converted body moves ahead of the formula, unless it is a directive to a tool
// about the JavaScript.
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
    for (let fieldIR of cls.fields) {
      let { name: field, options } = fieldIR;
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
        fieldIR,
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
        let { source: formula, as } = result.formula;
        converted.push({ ...at, formula, ...(as ? { as } : {}) });
      }
    }
  }
  if (converted.length === 0) {
    return { source, converted, left };
  }
  let parsed = await parseProgram(source);
  let named = converted.map((field) => ({
    field,
    asName:
      field.as &&
      nameOf(field.as, ir, classNamesAround(parsed.program, [field])),
  }));
  for (let { field, asName } of named) {
    if (field.as && !asName) {
      let { definition, field: name, span } = field;
      left.push({ definition, field: name, span, why: 'class-name-hidden' });
    }
  }
  left.sort((a, b) => a.span.start - b.span.start);
  named = named.filter(({ field, asName }) => !field.as || asName);
  converted = named.map(({ field }) => field);
  if (converted.length === 0) {
    return { source, converted, left };
  }
  let output = rewrite(
    module,
    parsed,
    converted,
    named.map(({ asName }) => asName),
  );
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
    converted.filter(({ definition, field, formula, as }) => {
      let computeVia = ir.classes
        .find((cls) => cls.local === definition)
        ?.fields.find(({ name }) => name === field)?.options.computeVia;
      return !(
        computeVia &&
        'mode' in computeVia &&
        computeVia.mode === 'jq' &&
        computeVia.source === formula &&
        isEqual(computeVia.as, as)
      );
    }),
  );
}

// Replaces `span` of the source with `text`.
export interface Edit {
  span: Span;
  text: string;
}

// `asNames` is what each converted field's formula names as `{ as }`.
function rewrite(
  { ir, source }: ModuleSource,
  { program, js }: Awaited<ReturnType<typeof parseProgram>>,
  converted: ConvertedField[],
  asNames: (string | undefined)[],
): string {
  let comments = (program.parent as t.File).comments ?? [];
  let newline = source.includes('\r\n') ? '\r\n' : '\n';
  let names = new NameUses(program, source, js, converted);
  let declarations = program.node.body.filter(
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
  let shadowed = classNamesAround(program, converted);
  let kept = new Set(asNames.map((name) => name?.split('.')[0]));
  let unused = new Set(
    declarations.flatMap((declaration) =>
      removable(
        source,
        code,
        declaration,
        ({ local }) =>
          names.onlyInConverted(local.name) && !kept.has(local.name),
      ),
    ),
  );
  let taken = new Set(
    declarations.flatMap(({ specifiers }) =>
      specifiers.map(({ local }) => local.name),
    ),
  );
  let added: string[] = [];
  let nameFor = (imported: 'bxl' | 'jq'): string => {
    let bindings = ir.imports.filter(
      (b) => b.specifier === '@cardstack/bxl' && !shadowed.has(b.local),
    );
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
  let edits: Edit[] = converted.map(({ span, formula }, i) =>
    replaceBody(
      source,
      span,
      methods.has(span.start),
      comments,
      newline,
      `${bxl}(${jq}\`${formula}\`${asNames[i] ? `, { as: ${asNames[i]} }` : ''})`,
    ),
  );
  for (let declaration of declarations) {
    edits.push(...withoutSpecifiers(source, code, declaration, unused));
  }
  if (added.length > 0) {
    edits.push(
      ...addImports(source, code, declarations, unused, added, newline),
    );
  }
  return applyEdits(source, edits);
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
  converted: ComputedFieldAt[],
): Set<string> {
  let found = new Set<string>();
  program.traverse({
    ClassExpression({ node }) {
      if (
        node.id &&
        converted.some(
          ({ span }) => node.start! <= span.start && span.end <= node.end!,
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
  let kept = comments.filter(
    ({ start, end, value }) =>
      span.start <= start! && end! <= span.end && !TOOL_DIRECTIVE.test(value),
  );
  let parts = [
    ...kept.map(({ start, end }) => source.slice(start!, end!)),
    call,
  ];
  if (kept.every((c) => c.type === 'CommentBlock' && !c.value.includes('\n'))) {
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

// Adds specifiers to the module's import from `@cardstack/bxl`, or, when it
// has none with braces, an import after the last one still in use, written as
// that one is.
function addImports(
  source: string,
  code: string,
  declarations: t.ImportDeclaration[],
  unused: Set<Specifier>,
  added: string[],
  newline: string,
): Edit[] {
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
  // A module with a `@field` imports `field`, so there is always one to follow.
  let anchor = kept.at(-1)!;
  let quote = source[anchor.source.start!];
  let semicolon = source[anchor.end! - 1] === ';' ? ';' : '';
  // Past a comment on the anchor's line, which is about the anchor.
  let trailing =
    /^[ \t]*(?:\/\/[^\r\n]*|\/\*[^*\r\n]*\*\/[ \t]*)?(?=\r?\n|$)/.exec(
      source.slice(anchor.end!),
    );
  let at = anchor.end! + (trailing?.[0].length ?? 0);
  return [
    {
      span: { start: at, end: at },
      text: `${newline}import { ${added.join(', ')} } from ${quote}@cardstack/bxl${quote}${semicolon}`,
    },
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
