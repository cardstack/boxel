import { checkSchemaCompliance } from './compliance.ts';
import {
  CARD_IR_VERSION,
  type FieldIR,
  type ImportBinding,
  type LoweredDefinition,
  type LoweredFieldDef,
  type ModuleSchemaIR,
  type SchemaBlockIR,
  type TypeRefIR,
} from './ir.ts';
import { scanModuleSource } from './scanner.ts';

function resolveCodeRef(
  typeName: string,
  imports: ImportBinding[],
  selfModulePath: string,
): { module: string; name: string } {
  const root = typeName.split('.')[0]!;
  const found = imports.find((i) => i.localName === root);
  if (found) {
    return {
      module: found.moduleSpecifier,
      name: found.importedName === '*' ? typeName : found.importedName,
    };
  }
  return { module: selfModulePath, name: typeName };
}

function parseSearchableModifier(
  field: FieldIR,
): boolean | string | string[] | undefined {
  const mod = field.modifiers.find((m) => m.name === 'searchable');
  if (!mod) return undefined;
  if (mod.args.length === 0) return true;
  const values = mod.args.map((a) =>
    a.rawValue.replace(/^['"]|['"]$/g, ''),
  );
  return values.length === 1 ? values[0]! : values;
}

export function lowerToDefinitions(ir: ModuleSchemaIR): LoweredDefinition[] {
  const defs: LoweredDefinition[] = [];
  for (const block of ir.blocks) {
    if (block.ownerKind === 'module-lib' || !block.className) continue;
    const fields: Record<string, LoweredFieldDef> = {};
    const allDeps = new Set<string>();

    for (const f of block.fields) {
      const targetType: TypeRefIR =
        f.kind === 'containsMap' && f.type.valueType ? f.type.valueType : f.type;
      const def: LoweredFieldDef = {
        type: f.kind,
        isComputed: Boolean(f.computation),
        fieldOrCard: resolveCodeRef(targetType.name, ir.imports, ir.filePath),
      };
      if (f.kind === 'containsMap' && f.type.keyType) {
        def.keyType = resolveCodeRef(
          f.type.keyType.name,
          ir.imports,
          ir.filePath,
        );
      }
      const searchable = parseSearchableModifier(f);
      if (searchable !== undefined) def.searchable = searchable;
      if (f.unique) def.unique = true;
      if (f.modifiers.some((m) => m.name === 'query')) def.hasQuery = true;
      if (f.backlink) def.backlink = f.backlink;
      if (f.defaultMode) {
        def.defaultMode = f.defaultMode;
        def.defaultRaw = f.defaultRaw;
      }
      if (f.computation) {
        if (f.computation.isLinkDependent) def.isLinkDependent = true;
        if (f.computation.params.length > 0) def.isParameterized = true;
        if (f.computation.solidifiedSource) {
          def.solidifiedBxl = f.computation.solidifiedSource;
        }
        if (
          f.computation.linkDependencies &&
          f.computation.linkDependencies.length > 0
        ) {
          def.linkDependencies = f.computation.linkDependencies;
          for (const d of f.computation.linkDependencies) allDeps.add(d);
        }
      }
      fields[f.name] = def;
    }

    defs.push({
      irVersion: CARD_IR_VERSION,
      type: block.ownerKind,
      className: block.className,
      extendsName: block.extendsName,
      ...(block.implementsInterfaces && block.implementsInterfaces.length > 0
        ? { implementsInterfaces: block.implementsInterfaces }
        : {}),
      fields,
      operations: block.operations.map((o) => o.name),
      invariants: block.invariants.map((i) => i.name),
      linkDependencies: [...allDeps].sort(),
    });
  }
  return defs;
}

function fieldTsType(f: FieldIR): string {
  const base = `InstanceType<typeof ${f.type.name}>`;
  if (f.kind === 'containsMany' || f.kind === 'linksToMany') {
    return `Array<${base}>`;
  }
  if (f.kind === 'containsMap') {
    const k = f.type.keyType ? `InstanceType<typeof ${f.type.keyType.name}>` : 'unknown';
    return `Record<string, ${base}> /* Map<${k}> */`;
  }
  if (f.kind === 'containsSet') {
    return `Set<${base}>`;
  }
  return base;
}

function emitClassBlockLowering(block: SchemaBlockIR, indent: string): string {
  const lines: string[] = [];
  lines.push(`${indent}// Lowered from <schema> by @cardstack/schema-spec`);
  for (const f of block.fields) {
    if (f.computation && f.computation.params.length > 0) {
      const params = f.computation.params
        .map(
          (p) =>
            `${p.name}${p.optional ? '?' : ''}: InstanceType<typeof ${p.type.name}>`,
        )
        .join(', ');
      lines.push(`${indent}declare ${f.name}: (${params}) => ${fieldTsType(f)};`);
    } else if (f.computation) {
      lines.push(`${indent}declare readonly ${f.name}: ${fieldTsType(f)};`);
    } else {
      lines.push(`${indent}declare ${f.name}: ${fieldTsType(f)};`);
    }
  }
  for (const imap of block.interfaceMaps ?? []) {
    for (const entry of imap.entries) {
      if (!entry.isOp) {
        lines.push(`${indent}declare readonly ${entry.key}: unknown;`);
      }
    }
  }
  const irJson = JSON.stringify({
    irVersion: CARD_IR_VERSION,
    ownerKind: block.ownerKind,
    className: block.className,
    ...(block.implementsInterfaces && block.implementsInterfaces.length > 0
      ? { implementsInterfaces: block.implementsInterfaces }
      : {}),
    fields: block.fields.map((f) => ({
      name: f.name,
      kind: f.kind,
      type: f.type.name,
      ...(f.unique ? { unique: true } : {}),
      ...(f.backlink ? { backlink: f.backlink } : {}),
      defaultMode: f.defaultMode,
      defaultRaw: f.defaultRaw,
      isLinkDependent: f.computation?.isLinkDependent,
      solidifiedBxl: f.computation?.solidifiedSource,
      linkDependencies: f.computation?.linkDependencies,
    })),
    operations: block.operations.map((o) => ({
      name: o.name,
      base: o.base,
      canonicalMutationSource: o.canonicalMutationSource,
    })),
    invariants: block.invariants.map((i) => i.name),
  });
  lines.push(
    `${indent}static readonly [Symbol.for('boxel:schema-ir')] = ${irJson} as const;`,
  );
  return lines.join('\n');
}

function emitModuleLibLowering(block: SchemaBlockIR): string {
  const lines: string[] = [];
  lines.push('// Lowered from module <schema> expressionLib by @cardstack/schema-spec');
  for (const fn of block.functions) {
    const params = fn.params
      .map(
        (p) =>
          `${p.name}${p.optional ? '?' : ''}: InstanceType<typeof ${p.type.name}>`,
      )
      .join(', ');
    const ret =
      fn.returnKind === 'containsMany'
        ? `Array<InstanceType<typeof ${fn.returnType.name}>>`
        : `InstanceType<typeof ${fn.returnType.name}>`;
    const exp = fn.exported ? 'export ' : '';
    lines.push(
      `${exp}declare function ${fn.name}(${params}): ${ret};`,
    );
  }
  const metaJson = JSON.stringify(
    block.functions.map((fn) => ({
      name: fn.name,
      exported: fn.exported,
      params: fn.params.map((p) => ({ name: p.name, type: p.type.name })),
      returnType: fn.returnType.name,
      solidifiedBxl: fn.solidifiedSource ?? fn.readableSource,
    })),
  );
  lines.push(`export const __schemaExpressionLib = ${metaJson} as const;`);
  return lines.join('\n');
}

/**
 * `content-tag` pre-pass: replaces every `<schema>...</schema>` block in a `.gts`
 * source file with typed TS declarations + static `[SCHEMA_IR]` descriptor, leaving
 * all ESM imports, client TS methods, `<template>`, and `<style scoped>` intact.
 */
export function lowerSchemaGtsToTypeScript(
  source: string,
  filePath = '<memory>.gts',
): { code: string; definitions: LoweredDefinition[] } {
  const report = checkSchemaCompliance(source, filePath);
  const scanned = scanModuleSource(source, filePath);
  const definitions = lowerToDefinitions(report.ir);

  if (scanned.blocks.length === 0) {
    return { code: source, definitions };
  }

  let out = source;
  // Replace from back to front so offsets stay exact
  for (let i = scanned.blocks.length - 1; i >= 0; i--) {
    const raw = scanned.blocks[i]!;
    const parsed = report.ir.blocks[i];
    if (!parsed) continue;
    const lineStart = source.lastIndexOf('\n', raw.openTagStart) + 1;
    const indent = source.slice(lineStart, raw.openTagStart).match(/^\s*/)?.[0] ?? '';
    const replacement =
      parsed.ownerKind === 'module-lib'
        ? emitModuleLibLowering(parsed)
        : emitClassBlockLowering(parsed, indent);
    out = out.slice(0, raw.openTagStart) + replacement + out.slice(raw.closeTagEnd);
  }

  return { code: out, definitions };
}
