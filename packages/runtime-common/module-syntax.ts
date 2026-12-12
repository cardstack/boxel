import * as Babel from '@babel/core';
import { parse as babelParse } from '@babel/parser';
import { parse, print } from 'recast';
import {
  schemaAnalysisPlugin,
  type Options,
  type PossibleCardOrFieldDeclaration,
  type Declaration,
  type BaseDeclaration,
  type ClassReference,
  type FunctionDeclaration,
  type ClassDeclaration,
  type Reexport,
  isInternalReference,
} from './schema-analysis-plugin.ts';
import type { Options as RemoveOptions } from './remove-field-plugin.ts';
import { removeFieldPlugin } from './remove-field-plugin.ts';
import { ImportUtil } from 'babel-import-util';
import camelCase from 'camelcase';
import { isEqual } from 'lodash-es';
import {
  contentTagPreprocessor,
  loadContentTag,
} from './content-tag-loader.ts';
import { lowerSchemaBlocksForRuntime } from './schema-compiler/lower.ts';
import {
  addSchemaFieldToSource,
  ensureSchemaTypeImport,
  removeSchemaFieldFromSource,
} from './schema-compiler/edit.ts';

import {
  baseCardRef,
  baseFieldRef,
  baseRRI,
  codeRefWithAbsoluteIdentifier,
  maybeRelativeReference,
  resolveModuleHref,
  trimExecutableExtension,
  type CodeRef,
  type RealmIdentifier,
  type RealmResourceIdentifier,
  type ResolvedCodeRef,
} from './index.ts';
import { rri } from './realm-identifiers.ts';
import type { VirtualNetwork } from './virtual-network.ts';
//@ts-ignore unsure where these types live
import decoratorsPlugin from '@babel/plugin-syntax-decorators';
//@ts-ignore unsure where these types live
import classPropertiesPlugin from '@babel/plugin-syntax-class-properties';
//@ts-ignore unsure where these types live
import typescriptPlugin from '@babel/plugin-syntax-typescript';

import { getBabelOptions } from './babel-options.ts';

import type { types as t } from '@babel/core';
import type { NodePath } from '@babel/traverse';
import type { FieldType } from '@cardstack/base/card-api';

export type {
  PossibleCardOrFieldDeclaration,
  Declaration,
  BaseDeclaration,
  FunctionDeclaration,
  ClassDeclaration,
  Reexport,
};
export { isInternalReference };

export class ModuleSyntax {
  declare possibleCardsOrFields: PossibleCardOrFieldDeclaration[];
  declare declarations: Declaration[];
  declare private ast: t.File;
  private rawSrc = '';
  private url: URL;
  private virtualNetwork: VirtualNetwork;

  private get isSchemaModule(): boolean {
    return this.rawSrc.includes('<schema>');
  }

  constructor(
    src: string,
    url: RealmResourceIdentifier | URL,
    virtualNetwork: VirtualNetwork,
  ) {
    this.virtualNetwork = virtualNetwork;
    let normalized = url instanceof URL ? url : virtualNetwork.toURL(url);
    // `normalized` is a URL, so its href is one too — trimming it keeps a
    // plain string and there is no identifier here to mis-parse.
    this.url = new URL(trimExecutableExtension(normalized.href));
    this.analyze(src);
  }

  // Parsing a .gts module needs content-tag, which is loaded on first use.
  // The constructor is synchronous, so it can only run once something has
  // loaded it; this loads it first.
  static async create(
    src: string,
    url: RealmResourceIdentifier | URL,
    virtualNetwork: VirtualNetwork,
  ): Promise<ModuleSyntax> {
    await loadContentTag();
    return new ModuleSyntax(src, url, virtualNetwork);
  }

  private analyze(src: string) {
    this.rawSrc = src;
    let moduleAnalysis: Options = {
      possibleCardsOrFields: [],
      declarations: [],
    };
    let preprocessedSrc = gjsToPlaceholderJS(src);
    // The schema analysis recognizes card-api by its file name, so the module
    // is named by its RRI: the same whether it was loaded from its served URL
    // or a virtual alias.
    let sourceFileName = this.virtualNetwork.unresolveURL(this.url.href);
    let ast: Babel.types.Node = parse(preprocessedSrc, {
      parser: {
        parse: (source: string) => {
          const options = getBabelOptions({ sourceFilename: sourceFileName });
          return babelParse(source, options);
        },
      },
      sourceFileName,
    });

    let r = Babel.transformFromAstSync(ast, preprocessedSrc, {
      code: false,
      ast: true,
      cloneInputAst: false,
      plugins: [
        typescriptPlugin,
        [decoratorsPlugin, { legacy: true }],
        classPropertiesPlugin,
        [schemaAnalysisPlugin, moduleAnalysis],
      ],
    });
    this.ast = r!.ast!;
    this.possibleCardsOrFields = moduleAnalysis.possibleCardsOrFields;
    this.declarations = moduleAnalysis.declarations;
    this.canonicalizeExternalReferences();
  }

  // The schema analysis records each external reference's module as the
  // import specifier written in the source: relative, URL-shaped, or prefix
  // form. Consumers compare these references against code refs, so a
  // reference to a realm module is rewritten to its RRI here, once. A bare
  // package specifier (`@glimmer/component`) names no realm module and is
  // left as written.
  private canonicalizeExternalReferences() {
    let canonicalize = (ref: ClassReference) => {
      if (ref.type === 'external') {
        ref.module = this.canonicalModule(ref.module);
      }
    };
    for (let declaration of new Set<Declaration>([
      ...this.declarations,
      ...this.possibleCardsOrFields,
    ])) {
      if ('super' in declaration && declaration.super) {
        canonicalize(declaration.super);
      }
      if ('possibleFields' in declaration) {
        for (let field of declaration.possibleFields.values()) {
          canonicalize(field.card);
          canonicalize(field.type);
          canonicalize(field.decorator);
        }
      }
    }
  }

  private canonicalModule(specifier: string): string {
    let href: string;
    try {
      href = resolveModuleHref(rri(specifier), this.url, this.virtualNetwork);
    } catch {
      return specifier;
    }
    return this.virtualNetwork.unresolveURL(trimExecutableExtension(rri(href)));
  }

  code(): string {
    if (this.isSchemaModule) {
      return this.rawSrc;
    }
    let preprocessedSrc: string = print(this.ast).code;
    return placeholderJSToGJS(preprocessedSrc);
  }

  // A note about incomingRelativeTo and outgoingRelativeTo - path parameters in input (e.g. field module path) and output (e.g. field import path) are
  // relative to some path, and we use these parameters to determine what that path is so that the emitted code has correct relative paths.
  addField({
    cardBeingModified,
    fieldName,
    fieldRef,
    fieldType,
    fieldDefinitionType,
    incomingRelativeTo,
    outgoingRelativeTo,
    outgoingRealmURL,
    addFieldAtIndex,
    computedFieldFunctionSourceCode,
  }: {
    cardBeingModified: CodeRef;
    fieldName: string;
    fieldRef: ResolvedCodeRef; // module could be a relative path
    fieldType: FieldType;
    fieldDefinitionType: 'card' | 'field';
    incomingRelativeTo: RealmResourceIdentifier | undefined; // can be undefined when you know the path is not going to be relative
    outgoingRelativeTo: RealmResourceIdentifier | URL | undefined; // can be undefined when you know url is not going to be relative
    outgoingRealmURL: RealmIdentifier | URL | undefined; // should be provided when the other 2 params are provided
    addFieldAtIndex?: number; // if provided, the field will be added at the specified index in the card's possibleFields map
    computedFieldFunctionSourceCode?: string; // if provided, the field will be added as a computed field
  }) {
    let card = this.getCard(cardBeingModified);
    if (card.possibleFields.has(fieldName)) {
      // At this level, we can only see this specific module. we'll need the
      // upstream caller to perform a field existence check on the card
      // definition to ensure this field does not already exist in the adoption chain
      throw new Error(`the field "${fieldName}" already exists`);
    }

    if (this.isSchemaModule || !/@field\b/.test(this.rawSrc)) {
      let className = card.localName ?? card.exportName;
      if (!className) {
        throw new Error(
          `Could not determine class name for card being modified in <schema> module`,
        );
      }
      let isSelfRef =
        (fieldType === 'linksTo' || fieldType === 'linksToMany') &&
        isEqual(
          codeRefWithAbsoluteIdentifier(
            fieldRef,
            this.url,
            { trimExecutableExtension: true },
            this.virtualNetwork,
          ),
          codeRefWithAbsoluteIdentifier(
            cardBeingModified,
            this.url,
            { trimExecutableExtension: true },
            this.virtualNetwork,
          ),
        );

      let updatedSrc = this.rawSrc;
      let typeName = fieldRef.name;
      if (!isSelfRef) {
        let canonicalFieldModule = this.virtualNetwork.unresolveURL(
          fieldRef.module,
        );
        let relativeFieldModuleRef: string;
        if (incomingRelativeTo && outgoingRelativeTo) {
          let resolved = this.virtualNetwork.resolveURL(
            canonicalFieldModule,
            incomingRelativeTo,
          );
          let canonical = this.virtualNetwork.unresolveURL(resolved.href);
          relativeFieldModuleRef = maybeRelativeReference(
            canonical,
            outgoingRelativeTo,
            outgoingRealmURL,
          );
        } else {
          relativeFieldModuleRef = canonicalFieldModule;
        }
        let programPath = getProgramPath(card.path);
        let existingEquivalentSource = findEquivalentImportSource(
          programPath,
          relativeFieldModuleRef,
          incomingRelativeTo,
          this.virtualNetwork,
        );
        if (existingEquivalentSource) {
          relativeFieldModuleRef = existingEquivalentSource;
        }
        let imported = ensureSchemaTypeImport(
          updatedSrc,
          relativeFieldModuleRef,
          fieldRef.name,
          suggestedCardName(fieldRef, fieldDefinitionType),
        );
        updatedSrc = imported.code;
        typeName = imported.localName;
      }

      updatedSrc = addSchemaFieldToSource(updatedSrc, {
        className,
        fieldName,
        fieldType,
        typeName,
        addFieldAtIndex,
        computedFieldFunctionSourceCode,
      });
      this.analyze(updatedSrc);
      return;
    }

    let newField = makeNewField({
      target: card.path,
      fieldRef,
      fieldType,
      fieldName,
      fieldDefinitionType,
      cardBeingModified,
      incomingRelativeTo,
      outgoingRelativeTo,
      outgoingRealmURL,
      moduleURL: this.url,
      computedFieldFunctionSourceCode,
      virtualNetwork: this.virtualNetwork,
    });

    let src = this.code();
    this.analyze(src); // reanalyze to update node start/end positions based on AST mutation
    card = this.getCard(cardBeingModified); // re-get the card to get the updated node positions

    let insertPosition: number;
    if (
      addFieldAtIndex !== undefined &&
      addFieldAtIndex < card.possibleFields.size
    ) {
      let field = Array.from(card.possibleFields.entries())[addFieldAtIndex][1];
      ({ insertPosition, indentedField: newField } = insertFieldBeforePath(
        newField,
        field.path,
        src,
      ));
    } else {
      let lastField = [...card.possibleFields.values()].pop();
      if (lastField) {
        lastField = [...card.possibleFields.values()].pop()!;
        ({ insertPosition, indentedField: newField } = insertFieldAfterPath(
          newField,
          lastField.path,
          src,
        ));
      } else {
        // calculate the position and indent based on an existing class member
        // and barring that use the class body with an indentation of 2 spaces
        let body = card.path.get('body');
        let [classMember] = body.get('body');
        if (classMember) {
          ({ insertPosition, indentedField: newField } = insertFieldBeforePath(
            newField,
            classMember,
            src,
          ));
        } else {
          if (typeof body.node.start !== 'number') {
            throw new Error(
              `bug: could not determine the string start position of the class body to insert the new field`,
            );
          }
          if (typeof body.node.end !== 'number') {
            throw new Error(
              `bug: could not determine the string start position of the class body to insert the new field`,
            );
          }
          let startOfLine =
            src.substring(0, body.node.start).lastIndexOf('\n') + 1;
          let indent = src.substring(startOfLine).search(/\S/); // location of first non-whitespace char
          insertPosition =
            src.substring(0, body.node.end).lastIndexOf('\n') + 1;
          if (insertPosition < body.node.start + 1) {
            // need to manufacture new lines
            insertPosition = body.node.end - 1;
            newField = `\n${' '.repeat(indent + 2)}${newField}\n${' '.repeat(
              indent,
            )}`;
          } else {
            newField = `${' '.repeat(indent + 2)}${newField}\n`;
          }
        }
      }
    }

    // we use string manipulation to add the field into the src so that we
    // don't have to suffer babel's decorator transpilation
    src = `${src.substring(0, insertPosition)}${newField}${src.substring(
      insertPosition,
    )}`;
    // analyze one more time to incorporate the new field
    this.analyze(src);
  }

  // Note that we will rely on the fact that the card author first updated the
  // card so that the field is unused in the card's templates or computeds or
  // child cards. Removing a field that is consumed by this card or cards that
  // adopt from this card will cause runtime errors. We'd probably need to rely
  // on card compilation to be able to guard for this scenario
  removeField(cardBeingModified: CodeRef, fieldName: string) {
    let card = this.getCard(cardBeingModified);
    let field = card.possibleFields.get(fieldName);
    if (!field) {
      throw new Error(`field "${fieldName}" does not exist`);
    }

    if (this.isSchemaModule) {
      let className = card.localName ?? card.exportName;
      if (!className) {
        throw new Error(
          `Could not determine class name for card being modified in <schema> module`,
        );
      }
      let { code: updatedSrc, fieldIndex } = removeSchemaFieldFromSource(
        this.rawSrc,
        { className, fieldName },
      );
      this.analyze(updatedSrc);
      return fieldIndex;
    }

    let fieldIndex = Array.from(card.possibleFields.entries())
      .map((f) => f[0])
      .indexOf(fieldName);

    // we need to re-parse the AST with recast before we transform it again so
    // that we don't lose the decorations that recast performs on the AST in
    // order to track Node provenance. basically every babel transform needs to
    // be fed an AST from a recast parse
    let preprocessedSrc = gjsToPlaceholderJS(this.code());
    let ast: Babel.types.Node = parse(preprocessedSrc, {
      parser: {
        parse(source: string) {
          const options =
            getBabelOptions(/*optionally pass in option overrides*/);
          return babelParse(source, options);
        },
      },
    });

    this.ast = Babel.transformFromAstSync(ast, undefined, {
      code: false,
      ast: true,
      cloneInputAst: false,
      plugins: [
        typescriptPlugin,
        [decoratorsPlugin, { legacy: true }],
        classPropertiesPlugin,
        [
          removeFieldPlugin,
          {
            card,
            field,
            canonicalModule: (specifier: string) =>
              this.canonicalModule(specifier),
          } as RemoveOptions,
        ],
      ],
    })!.ast!;

    this.analyze(this.code());

    return fieldIndex; // Useful for re-adding a new field in the same position (i.e editing a field, which is composed of removeField and addField)
  }

  // This function performs the same job as
  // @cardstack/runtime-common/code-ref.ts#loadCard() but using syntax instead
  // of running code
  private getCard(codeRef: CodeRef): PossibleCardOrFieldDeclaration {
    let cardOrFieldClass: PossibleCardOrFieldDeclaration | undefined;
    if (!('type' in codeRef)) {
      cardOrFieldClass = this.possibleCardsOrFields.find(
        (c) => c.exportName === codeRef.name,
      );
    } else if (codeRef.type === 'ancestorOf') {
      let classRef = this.getCard(codeRef.card).super;
      if (!classRef) {
        throw new Error(
          `Could not determine the ancestor of ${JSON.stringify(
            codeRef,
          )} in module ${this.url.href}`,
        );
      }
      cardOrFieldClass = this.getPossibleCardForClassReference(classRef);
    } else if (codeRef.type === 'fieldOf') {
      let parentCard = this.getCard(codeRef.card);
      let field = parentCard.possibleFields.get(codeRef.field);
      if (!field) {
        throw new Error(
          `interior card ${JSON.stringify(codeRef)} has no field '${
            codeRef.field
          }' in module ${this.url.href}`,
        );
      }
      cardOrFieldClass = this.getPossibleCardForClassReference(field.card);
    }
    if (!cardOrFieldClass) {
      throw new Error(
        `cannot find card ${JSON.stringify(codeRef)} in module ${
          this.url.href
        }`,
      );
    }
    return cardOrFieldClass;
  }

  private getPossibleCardForClassReference(
    classRef: ClassReference,
  ): PossibleCardOrFieldDeclaration | undefined {
    if (classRef.type === 'external') {
      if (classRef.module === this.virtualNetwork.unresolveURL(this.url.href)) {
        return this.possibleCardsOrFields.find(
          (c) => c.exportName === classRef.name,
        );
      }
      throw new Error(
        `Don't know how to resolve external class reference ${JSON.stringify(
          classRef,
        )} into a card/field. Module syntax only has knowledge of this particular module ${
          this.url.href
        }.`,
      );
    } else {
      if (classRef.classIndex == null) {
        throw new Error(
          `Cannot resolve class reference with undefined 'classIndex' when looking up interior card/field in module ${this.url.href}`,
        );
      }
      return this.possibleCardsOrFields[classRef.classIndex];
    }
  }
}

export function gjsToPlaceholderJS(
  src: string,
  params?: { placeholder?: string },
): string {
  src = lowerSchemaBlocksForRuntime(src);
  let placeholder = params?.placeholder ?? 'templatePlaceholder';
  let output = [];
  let offset = 0;
  let matches = contentTagPreprocessor().parse(src);
  const srcArray = Array.from(src); // to be multi-byte character safe, we need to slice on a string converted to an array
  for (let match of matches) {
    output.push(srcArray.slice(offset, match.range.startChar).join(''));
    output.push(`[${placeholder}(`);
    output.push(JSON.stringify(match.contents));
    output.push(',');
    // Adding newlines to preserve the overall line numbers in the file
    for (let line = 0; line < match.contents.split('\n').length - 1; line++) {
      output.push('\n');
    }
    output.push(`"${placeholder}")]`);
    offset = match.range.endChar;
  }
  output.push(srcArray.slice(offset).join(''));
  return output.join('');
}

export function placeholderJSToGJS(src: string): string {
  return src.replace(
    /\[templatePlaceholder\((".*?"),\n*"templatePlaceholder"\)\]/g,
    (_m, group) => `<template>${JSON.parse(group)}</template>`,
  );
}

function makeNewField({
  target,
  fieldRef,
  fieldType,
  fieldName,
  fieldDefinitionType,
  cardBeingModified,
  incomingRelativeTo,
  outgoingRelativeTo,
  outgoingRealmURL,
  moduleURL,
  computedFieldFunctionSourceCode,
  virtualNetwork,
}: {
  target: NodePath<t.Node>;
  fieldRef: ResolvedCodeRef;
  fieldDefinitionType: 'card' | 'field';
  fieldType: FieldType;
  fieldName: string;
  cardBeingModified: CodeRef;
  incomingRelativeTo: RealmResourceIdentifier | undefined;
  outgoingRelativeTo: RealmResourceIdentifier | URL | undefined;
  outgoingRealmURL: RealmIdentifier | URL | undefined;
  moduleURL: URL;
  computedFieldFunctionSourceCode?: string;
  virtualNetwork: VirtualNetwork;
}): string {
  let programPath = getProgramPath(target);
  //@ts-ignore ImportUtil doesn't seem to believe our Babel.types is a
  //typeof Babel.types
  let importUtil = new ImportUtil(Babel.types, programPath);
  // The field decorator (`field`) and the field-type helper (`contains`,
  // `linksTo`, …) both come from base/card-api, which the edited module
  // already imports (its card extends a base def). Reuse that existing
  // card-api import — in whatever specifier form the file uses — so the new
  // identifiers merge into it instead of emitting a second card-api import in
  // a different form.
  let cardApiCanonical = virtualNetwork.unresolveURL(baseRRI('card-api'));
  let cardApiSource =
    findEquivalentImportSource(
      programPath,
      cardApiCanonical,
      undefined,
      virtualNetwork,
    ) ?? cardApiCanonical;
  let fieldDecorator = importUtil.import(
    // there is some type of mismatch here--importUtil expects the
    // target.parentPath to be non-nullable, but unable to express that in types
    target as NodePath<any>,
    cardApiSource,
    'field',
  );

  let fieldTypeIdentifier = importUtil.import(
    target as NodePath<any>,
    cardApiSource,
    fieldType,
  );

  if (
    (fieldType === 'linksTo' || fieldType === 'linksToMany') &&
    isEqual(
      codeRefWithAbsoluteIdentifier(
        fieldRef,
        moduleURL,
        { trimExecutableExtension: true },
        virtualNetwork,
      ),
      codeRefWithAbsoluteIdentifier(
        cardBeingModified,
        moduleURL,
        { trimExecutableExtension: true },
        virtualNetwork,
      ),
    )
  ) {
    // syntax for when a card has a linksTo or linksToMany field to a card with the same type as itself
    return `@${fieldDecorator.name} ${fieldName} = ${fieldTypeIdentifier.name}(() => ${fieldRef.name});`;
  }

  // Canonicalize `fieldRef.module` to the registered RRI prefix form
  // (e.g. `@cardstack/base/X`) so generated import lines use the stable
  // identifier rather than a deployment-specific real URL.
  let canonicalFieldModule = virtualNetwork.unresolveURL(fieldRef.module);

  let relativeFieldModuleRef;
  if (incomingRelativeTo && outgoingRelativeTo) {
    let resolved = virtualNetwork.resolveURL(
      canonicalFieldModule,
      incomingRelativeTo,
    );
    let canonical = virtualNetwork.unresolveURL(resolved.href);
    relativeFieldModuleRef = maybeRelativeReference(
      canonical,
      outgoingRelativeTo,
      outgoingRealmURL,
    );
  } else {
    relativeFieldModuleRef = canonicalFieldModule;
  }

  // `ImportUtil` matches existing imports by exact source string. The
  // file may still use the virtual-alias URL form
  // (`https://cardstack.com/base/X`) for an equivalent module while the
  // canonical form is the RRI prefix (`@cardstack/base/X`). Reuse the
  // existing import specifier when one matches under VN canonicalization
  // so we merge instead of emitting a duplicate import line.
  let existingEquivalentSource = findEquivalentImportSource(
    programPath,
    relativeFieldModuleRef,
    incomingRelativeTo,
    virtualNetwork,
  );
  if (existingEquivalentSource) {
    relativeFieldModuleRef = existingEquivalentSource;
  }

  let fieldCardIdentifier = importUtil.import(
    target as NodePath<any>,
    relativeFieldModuleRef,
    fieldRef.name,
    suggestedCardName(fieldRef, fieldDefinitionType),
  );

  if (computedFieldFunctionSourceCode) {
    let baseIndent = '  '; // Standard 2-space indent
    let functionIndent = baseIndent.repeat(2); // Indent level for function body

    let indentedFunctionCode = computedFieldFunctionSourceCode
      .trim()
      .split('\n')
      .map((line, i) => {
        if (i === 0) return line; // Keep first line as is
        return functionIndent + line; // Add indentation for computed function body
      })
      .join('\n');

    return `@${fieldDecorator.name} ${fieldName} = ${fieldTypeIdentifier.name}(${fieldCardIdentifier.name}, {
              computeVia: ${indentedFunctionCode}
            });`;
  }

  return `@${fieldDecorator.name} ${fieldName} = ${fieldTypeIdentifier.name}(${fieldCardIdentifier.name});`;
}

// Returns the source string of an existing `ImportDeclaration` that
// resolves to the same module as `targetSpecifier` under VN
// canonicalization (RRI prefix vs. registered URL alias), so callers
// can merge new identifiers into the existing import line rather than
// emitting a duplicate. Returns undefined when no existing import
// matches or when the file is being authored against the canonical
// specifier directly.
function findEquivalentImportSource(
  programPath: NodePath<t.Program>,
  targetSpecifier: string,
  relativeTo: RealmResourceIdentifier | URL | undefined,
  virtualNetwork: VirtualNetwork,
): string | undefined {
  let targetCanonical: string;
  try {
    targetCanonical = virtualNetwork.unresolveURL(
      virtualNetwork.resolveURL(targetSpecifier, relativeTo).href,
    );
  } catch {
    return undefined;
  }
  for (let node of programPath.node.body) {
    if (node.type !== 'ImportDeclaration') {
      continue;
    }
    let source = node.source.value;
    if (source === targetSpecifier) {
      // already exact-match — importUtil will merge without help
      return undefined;
    }
    let sourceCanonical: string;
    try {
      sourceCanonical = virtualNetwork.unresolveURL(
        virtualNetwork.resolveURL(source, relativeTo).href,
      );
    } catch {
      continue;
    }
    if (sourceCanonical === targetCanonical) {
      return source;
    }
  }
  return undefined;
}

function getProgramPath(path: NodePath<any>): NodePath<t.Program> {
  let currentPath: NodePath | null = path;
  while (currentPath && currentPath.type !== 'Program') {
    currentPath = currentPath.parentPath;
  }
  if (!currentPath) {
    throw new Error(`bug: could not determine program path for module`);
  }
  return currentPath as NodePath<t.Program>;
}

function suggestedCardName(
  ref: { name: string; module: string },
  type: 'card' | 'field',
): string {
  if (
    ref.name.toLowerCase().endsWith(type) ||
    isEqual(ref, baseCardRef) ||
    isEqual(ref, baseFieldRef)
  ) {
    return ref.name;
  }

  let name = ref.name;
  if (name === 'default') {
    name = ref.module.split('/').pop()!;
  }
  return camelCase(`${name} ${type}`, { pascalCase: true });
}

function insertFieldBeforePath(
  field: string,
  path: NodePath,
  src: string,
): { insertPosition: number; indentedField: string } {
  if (typeof path.node.start !== 'number') {
    throw new Error(
      `bug: could not determine the string start position of the class member prior to the new field`,
    );
  }
  let startOfLine = src.substring(0, path.node.start).lastIndexOf('\n');
  let insertPosition = startOfLine + 1; // add new field before the existing field
  let indent = path.node.start - startOfLine - 1;
  let indentedField = `${' '.repeat(indent)}${field}\n`;
  return { insertPosition, indentedField };
}

function insertFieldAfterPath(
  field: string,
  path: NodePath,
  src: string,
): { insertPosition: number; indentedField: string } {
  if (typeof path.node.start !== 'number') {
    throw new Error(
      `bug: could not determine the string start position of the field prior to the new field`,
    );
  }
  if (typeof path.node.end !== 'number') {
    throw new Error(
      `bug: could not determine the string end position to the field prior to the new field`,
    );
  }
  let insertPosition = src.indexOf('\n', path.node.end);
  let indent =
    path.node.start - src.substring(0, path.node.start).lastIndexOf('\n') - 1;
  let indentedField = `\n${' '.repeat(indent)}${field}`;
  return { insertPosition, indentedField };
}
