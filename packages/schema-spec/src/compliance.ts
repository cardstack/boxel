import {
  BXL_VOLATILE_CALLS,
  compileReadableSyntax,
  parseBxlAst,
  type ReadableField,
  type ReadableSchema,
} from '../../bxl/src/compiler.ts';
import { prepareBxlMutation } from '../../bxl/src/mutation/index.ts';
import type {
  CompilationTier,
  ComplianceReport,
  ExpressionFnIR,
  FieldIR,
  SchemaBlockIR,
  SchemaDiagnostic,
  TypeRefIR,
} from './ir.ts';
import { extractCalledIdentifiers, parseSchemaModule } from './parser.ts';
import {
  maskCommentsAndStrings,
  offsetToLineCol,
  type ScannedSchemaBlock,
} from './scanner.ts';

const CONTRACT_ONLY_MODIFIERS = new Set([
  'seat',
  'custody',
  'bucket',
  'bits',
  'immutable',
  'boundedReturn',
]);

const PURE_DEFAULT_FORBIDDEN_CALLS = new Set([
  ...BXL_VOLATILE_CALLS,
  'ACTOR',
]);

function collectTypeRefs(type: TypeRefIR, out: TypeRefIR[]): void {
  if (type.keyType) collectTypeRefs(type.keyType, out);
  if (type.valueType) {
    collectTypeRefs(type.valueType, out);
  } else {
    out.push(type);
  }
}

function stripStringLiterals(expr: string): string {
  return expr
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
}

function extractLinkReads(
  expr: string,
  linkFields: Set<string>,
  paramNames: Set<string>,
): string[] {
  const stripped = stripStringLiterals(expr);
  const paths = new Set<string>();
  // Match identifiers optionally followed by chained `.prop` or `[]`
  const re =
    /\b([A-Za-z_][\w$]*)((?:\[\s*\]|\.[A-Za-z_][\w$]*)*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const root = m[1]!;
    if (paramNames.has(root)) continue;
    // Skip property names right after a dot (e.g., `.seller` inside `foo.seller`)
    if (m.index > 0 && stripped[m.index - 1] === '.') continue;
    // Skip object literal keys like `{ seller: ... }`
    const afterIdx = m.index + m[0].length;
    const afterRest = stripped.slice(afterIdx).trimStart();
    if (!m[2] && afterRest.startsWith(':') && !afterRest.startsWith('::')) {
      continue;
    }
    if (linkFields.has(root)) {
      paths.add(m[2] ? `${root}${m[2]}` : root);
    }
  }
  return [...paths].sort();
}

function referencesAnyIdentifier(
  expr: string,
  names: Set<string>,
  paramNames: Set<string>,
): string[] {
  if (names.size === 0) return [];
  const stripped = stripStringLiterals(expr);
  const hits = new Set<string>();
  const re = /\b([A-Za-z_][\w$]*)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const id = m[1]!;
    if (paramNames.has(id)) continue;
    if (m.index > 0 && stripped[m.index - 1] === '.') continue;
    if (names.has(id)) hits.add(id);
  }
  return [...hits];
}

function buildReadableSchema(block: SchemaBlockIR): ReadableSchema {
  const fields: ReadableField[] = [
    { key: 'id', kind: 'scalar' },
    {
      key: 'cardInfo',
      kind: 'object',
      fields: [
        { key: 'name', kind: 'scalar' },
        { key: 'title', kind: 'scalar' },
        { key: 'description', kind: 'scalar' },
        { key: 'thumbnailURL', kind: 'scalar' },
      ],
    },
  ];
  for (const f of block.fields) {
    const kind: ReadableField['kind'] =
      f.kind === 'containsMany' || f.kind === 'linksToMany'
        ? 'array'
        : f.kind === 'linksTo' || f.kind === 'containsMap'
          ? 'object'
          : 'scalar';
    fields.push({ key: f.name, kind });
  }
  return { fields };
}

function tryCompileBxl(
  readableExpr: string,
  schema: ReadableSchema,
): { ok: true; solidified: string } | { ok: false; error: string } {
  // Normalize `items[].foo` sugar to jq-friendly `([items[] | .foo])` if present,
  // while leaving standard BXL & jq pipelines untouched.
  const normalized = readableExpr.replace(
    /\b([A-Za-z_][\w$]*)\[\]\.([A-Za-z_][\w$.]*)/g,
    '([.$1[] | .$2])',
  );
  try {
    const compiled = compileReadableSyntax(normalized, { schema });
    // Validate AST parse via @cardstack/bxl
    parseBxlAst(compiled.source);
    return { ok: true, solidified: compiled.source };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function checkAcyclicFunctions(
  functions: ExpressionFnIR[],
  filePath: string,
  diagnostics: SchemaDiagnostic[],
): Map<string, Set<string>> {
  const byName = new Map<string, ExpressionFnIR>();
  for (const fn of functions) {
    byName.set(fn.name, fn);
  }

  // 0 = unvisited, 1 = visiting, 2 = visited
  const state = new Map<string, number>();
  const stack: string[] = [];
  const reported = new Set<string>();

  function dfs(name: string): void {
    state.set(name, 1);
    stack.push(name);
    const fn = byName.get(name)!;
    for (const callee of fn.calls) {
      if (!byName.has(callee)) continue;
      const st = state.get(callee) ?? 0;
      if (st === 1) {
        const cycleStart = stack.indexOf(callee);
        const cycle = [...stack.slice(cycleStart), callee].join(' -> ');
        if (!reported.has(cycle)) {
          reported.add(cycle);
          diagnostics.push({
            code: 'E_SCHEMA_CYCLIC_FN',
            severity: 'error',
            message: `Recursive BXL function cycle detected (${cycle}). Reusable <schema> functions MUST form an acyclic DAG.`,
            filePath,
            line: fn.span.line,
            column: fn.span.column,
          });
        }
      } else if (st === 0) {
        dfs(callee);
      }
    }
    stack.pop();
    state.set(name, 2);
  }

  for (const fn of functions) {
    if ((state.get(fn.name) ?? 0) === 0) {
      dfs(fn.name);
    }
  }

  // Compute transitive volatile calls per fn
  const volatileByFn = new Map<string, Set<string>>();
  function getVolatiles(name: string, seen = new Set<string>()): Set<string> {
    if (volatileByFn.has(name)) return volatileByFn.get(name)!;
    if (seen.has(name)) return new Set();
    seen.add(name);
    const fn = byName.get(name);
    const found = new Set<string>();
    if (!fn) return found;
    for (const call of fn.calls) {
      const upper = call.toUpperCase();
      if (BXL_VOLATILE_CALLS.has(upper)) {
        found.add(upper);
      } else if (byName.has(call)) {
        for (const v of getVolatiles(call, seen)) found.add(v);
      }
    }
    volatileByFn.set(name, found);
    return found;
  }

  for (const fn of functions) {
    getVolatiles(fn.name);
  }
  return volatileByFn;
}

function checkClassOutsideSchema(
  scannedBlock: ScannedSchemaBlock,
  parsedBlock: SchemaBlockIR,
  fullSource: string,
  filePath: string,
  diagnostics: SchemaDiagnostic[],
): void {
  if (!scannedBlock.classBodyOutsideSchema || scannedBlock.classBodyStart === undefined) {
    return;
  }
  const maskedOutside = maskCommentsAndStrings(scannedBlock.classBodyOutsideSchema);

  // 1. Reject legacy @field or @operation mixed with <schema>
  const legacyRe = /@(field|operation)\b/g;
  let m: RegExpExecArray | null;
  while ((m = legacyRe.exec(maskedOutside)) !== null) {
    const absOffset = scannedBlock.classBodyStart + 1 + m.index;
    const { line, column } = offsetToLineCol(fullSource, absOffset);
    diagnostics.push({
      code: 'E_SCHEMA_MIXED_DECORATORS',
      severity: 'error',
      message: `Class '${parsedBlock.className}' mixes <schema> with legacy @${m[1]} decorator outside <schema>. Move all fields/operations into <schema>.`,
      filePath,
      line,
      column,
    });
  }

  // 2. Reject JS constructor() assigning to <schema> fields
  const ctorRe = /\bconstructor\s*\([^)]*\)\s*\{/g;
  const schemaFieldNames = new Set(parsedBlock.fields.map((f) => f.name));
  while ((m = ctorRe.exec(maskedOutside)) !== null) {
    const braceStart = m.index + m[0].length - 1;
    let depth = 0;
    let braceEnd = maskedOutside.length - 1;
    for (let i = braceStart; i < maskedOutside.length; i++) {
      if (maskedOutside[i] === '{') depth++;
      else if (maskedOutside[i] === '}') {
        depth--;
        if (depth === 0) {
          braceEnd = i;
          break;
        }
      }
    }
    const ctorBody = maskedOutside.slice(braceStart, braceEnd + 1);
    const assignRe = /\bthis\.([A-Za-z_$][\w$]*)\s*=(?!=)/g;
    let am: RegExpExecArray | null;
    while ((am = assignRe.exec(ctorBody)) !== null) {
      const targetField = am[1]!;
      if (schemaFieldNames.has(targetField)) {
        const absOffset =
          scannedBlock.classBodyStart + 1 + braceStart + am.index;
        const { line, column } = offsetToLineCol(fullSource, absOffset);
        diagnostics.push({
          code: 'E_JS_CONSTRUCTOR_MUTATES_SCHEMA',
          severity: 'error',
          message: `JS constructor() on '${parsedBlock.className}' mutates <schema> field 'this.${targetField}'. Use <schema> defaults, 'onCreate', or 'op create(...) as create' instead so server and client stay identical.`,
          filePath,
          line,
          column,
        });
      }
    }
  }
}

export function checkSchemaCompliance(
  source: string,
  filePath = '<memory>.gts',
): ComplianceReport {
  const { scanned, ir, diagnostics } = parseSchemaModule(source, filePath);

  // Build known lexical type bindings from ESM imports + local class/field declarations
  const knownTypes = new Set<string>(ir.localTypes);
  for (const imp of ir.imports) {
    knownTypes.add(imp.localName);
  }

  const allFunctions = ir.blocks.flatMap((b) => b.functions);
  const volatileByFn = checkAcyclicFunctions(allFunctions, filePath, diagnostics);

  const linkDependencies: Record<string, string[]> = {};

  // Build local class lookup + transitive impure FieldDef set (for ContractDef profile enforcement)
  const blockByClassName = new Map<string, SchemaBlockIR>();
  for (const b of ir.blocks) {
    if (b.className) blockByClassName.set(b.className, b);
  }
  const CARD_ONLY_MODIFIERS = new Set(['unique', 'searchable', 'query']);
  const impureFieldDefs = new Map<string, { fieldName: string; reason: string }>();
  for (const b of ir.blocks) {
    if (b.ownerKind !== 'field-def' || !b.className) continue;
    for (const f of b.fields) {
      if (f.kind === 'linksTo' || f.kind === 'linksToMany') {
        impureFieldDefs.set(b.className, { fieldName: f.name, reason: `uses '${f.kind}'` });
        break;
      }
      if (f.defaultMode === 'onCreate') {
        impureFieldDefs.set(b.className, { fieldName: f.name, reason: `uses 'onCreate'` });
        break;
      }
      const badMod = f.modifiers.find((mod) => CARD_ONLY_MODIFIERS.has(mod.name));
      if (badMod) {
        impureFieldDefs.set(b.className, { fieldName: f.name, reason: `uses '${badMod.name}'` });
        break;
      }
    }
  }
  let purityChanged = true;
  while (purityChanged) {
    purityChanged = false;
    for (const b of ir.blocks) {
      if (b.ownerKind !== 'field-def' || !b.className || impureFieldDefs.has(b.className)) continue;
      for (const f of b.fields) {
        const refs: TypeRefIR[] = [];
        collectTypeRefs(f.type, refs);
        for (const r of refs) {
          const imp = impureFieldDefs.get(r.name);
          if (imp) {
            impureFieldDefs.set(b.className, {
              fieldName: f.name,
              reason: `references card-only FieldDef '${r.name}' (${imp.reason})`,
            });
            purityChanged = true;
            break;
          }
        }
        if (impureFieldDefs.has(b.className)) break;
      }
    }
  }

  for (let idx = 0; idx < ir.blocks.length; idx++) {
    const block = ir.blocks[idx]!;
    const rawBlock = scanned.blocks[idx];

    // Check class outside <schema>
    if (rawBlock) {
      checkClassOutsideSchema(rawBlock, block, source, filePath, diagnostics);
    }

    // Reject ContractDef inheritance (`class Child extends ParentContract`)
    if (block.extendsName && block.extendsName !== 'ContractDef') {
      const parentBlock = blockByClassName.get(block.extendsName);
      if (parentBlock && parentBlock.ownerKind === 'contract-def') {
        diagnostics.push({
          code: 'E_CONTRACT_INHERITANCE_FORBIDDEN',
          severity: 'error',
          message: `Class '${block.className}' extends ContractDef subclass '${block.extendsName}'. ContractDef inheritance is forbidden; compose via FieldDef fields instead.`,
          filePath,
          line: block.span.line,
          column: block.span.column,
        });
      }
    }

    // Verify `implements` interfaces resolve to imported/local declarations and validate `map` blocks
    const declaredFieldNames = new Set(block.fields.map((f) => f.name));
    const declaredOpNames = new Set(block.operations.map((o) => o.name));
    const interfaceMapsByName = new Map<string, { fields: Set<string>; ops: Set<string> }>();
    for (const ifaceName of block.implementsInterfaces ?? []) {
      if (!knownTypes.has(ifaceName)) {
        diagnostics.push({
          code: 'E_SCHEMA_UNRESOLVED_IDENTIFIER',
          severity: 'error',
          message: `Interface '${ifaceName}' in 'implements ${ifaceName}' is not imported or locally declared.`,
          filePath,
          line: block.span.line,
          column: block.span.column,
        });
      }
    }
    for (const imap of block.interfaceMaps ?? []) {
      if (!(block.implementsInterfaces ?? []).includes(imap.interfaceName)) {
        diagnostics.push({
          code: 'E_INTERFACE_CONTRACT_MISMATCH',
          severity: 'error',
          message: `Class '${block.className}' declares 'map ${imap.interfaceName}' without 'implements ${imap.interfaceName}'.`,
          filePath,
          line: imap.span.line,
          column: imap.span.column,
        });
      }
      const mFields = new Set<string>();
      const mOps = new Set<string>();
      for (const e of imap.entries) {
        if (e.isOp) mOps.add(e.key);
        else mFields.add(e.key);
      }
      interfaceMapsByName.set(imap.interfaceName, { fields: mFields, ops: mOps });
    }
    for (const ifaceName of block.implementsInterfaces ?? []) {
      const ifaceBlock = blockByClassName.get(ifaceName);
      if (!ifaceBlock || ifaceBlock.ownerKind !== 'interface-def') continue;
      const mapped = interfaceMapsByName.get(ifaceName);
      for (const reqField of ifaceBlock.fields) {
        const satisfiedByLifecycle = reqField.name === 'status' && Boolean(block.lifecycle);
        if (!declaredFieldNames.has(reqField.name) && !mapped?.fields.has(reqField.name) && !satisfiedByLifecycle) {
          diagnostics.push({
            code: 'E_INTERFACE_CONTRACT_MISMATCH',
            severity: 'error',
            message: `Class '${block.className}' implements '${ifaceName}' but is missing required field '${reqField.name}'.`,
            filePath,
            line: block.span.line,
            column: block.span.column,
          });
        }
      }
      for (const reqOp of ifaceBlock.operations) {
        if (!declaredOpNames.has(reqOp.name) && !mapped?.ops.has(reqOp.name)) {
          diagnostics.push({
            code: 'E_INTERFACE_CONTRACT_MISMATCH',
            severity: 'error',
            message: `Class '${block.className}' implements '${ifaceName}' but is missing required op '${reqOp.name}'.`,
            filePath,
            line: block.span.line,
            column: block.span.column,
          });
        }
      }
    }

    // Check contract-only directives on non-ContractDef classes
    if (block.ownerKind !== 'contract-def') {
      for (const t of block.targets) {
        diagnostics.push({
          code: 'E_CARD_CONTRACT_ONLY_CONSTRUCT',
          severity: 'error',
          message: `'target ${t.name}' is only valid on ContractDef classes (found on ${block.ownerKind} '${block.className ?? '<module>'}').`,
          filePath,
          line: t.span.line,
          column: t.span.column,
        });
      }
      if (block.security) {
        diagnostics.push({
          code: 'E_CARD_CONTRACT_ONLY_CONSTRUCT',
          severity: 'error',
          message: `'security { ... }' is only valid on ContractDef classes.`,
          filePath,
          line: block.security.span.line,
          column: block.security.span.column,
        });
      }
      if (block.lifecycle && block.ownerKind !== 'field-def') {
        diagnostics.push({
          code: 'E_CARD_CONTRACT_ONLY_CONSTRUCT',
          severity: 'error',
          message: `'lifecycle { ... }' is only valid on FieldDef or ContractDef classes.`,
          filePath,
          line: block.lifecycle.span.line,
          column: block.lifecycle.span.column,
        });
      }
    }

    // Duplicate field check & type import hygiene
    const seenFields = new Set<string>();
    const allTypeRefs: TypeRefIR[] = [];

    for (const f of block.fields) {
      if (seenFields.has(f.name)) {
        diagnostics.push({
          code: 'E_DUPLICATE_FIELD',
          severity: 'error',
          message: `Duplicate field '${f.name}' declared in <schema>.`,
          filePath,
          line: f.span.line,
          column: f.span.column,
        });
      }
      seenFields.add(f.name);
      collectTypeRefs(f.type, allTypeRefs);
      if (f.computation) {
        for (const p of f.computation.params) collectTypeRefs(p.type, allTypeRefs);
      }
      if (f.onCreateQueryTypes) {
        for (const qt of f.onCreateQueryTypes) allTypeRefs.push(qt);
      }
      if (f.defaultMode === 'pure' && f.defaultRaw) {
        if (/^\s*query\b/.test(f.defaultRaw)) {
          diagnostics.push({
            code: 'E_VOLATILE_IN_PURE_DEFAULT',
            severity: 'error',
            message: `Pure '=' default on '${f.name}' cannot execute a query. Use 'onCreate query ...' so it is snapshotted once on card creation.`,
            filePath,
            line: f.span.line,
            column: f.span.column,
          });
        } else {
          const defCalls = extractCalledIdentifiers(f.defaultRaw);
          for (const call of defCalls) {
            if (PURE_DEFAULT_FORBIDDEN_CALLS.has(call.toUpperCase())) {
              diagnostics.push({
                code: 'E_VOLATILE_IN_PURE_DEFAULT',
                severity: 'error',
                message: `Pure '=' default on '${f.name}' calls '${call}()', which depends on creation context/clock. Use 'onCreate ...' so it is snapshotted once on card creation.`,
                filePath,
                line: f.span.line,
                column: f.span.column,
              });
            }
          }
        }
      }
      if (block.ownerKind === 'contract-def') {
        if (f.kind === 'linksTo' || f.kind === 'linksToMany') {
          diagnostics.push({
            code: 'E_CONTRACT_LINKS_FORBIDDEN',
            severity: 'error',
            message: `ContractDef '${block.className}.${f.name}' cannot use off-chain link container '${f.kind}'.`,
            filePath,
            line: f.span.line,
            column: f.span.column,
          });
        }
        if (f.defaultMode === 'onCreate') {
          diagnostics.push({
            code: 'E_CONTRACT_NON_DETERMINISTIC_DEFAULT',
            severity: 'error',
            message: `ContractDef '${block.className}.${f.name}' cannot use server-context 'onCreate' default.`,
            filePath,
            line: f.span.line,
            column: f.span.column,
          });
        }
        for (const mod of f.modifiers) {
          if (CARD_ONLY_MODIFIERS.has(mod.name)) {
            diagnostics.push({
              code: 'E_CONTRACT_LINKS_FORBIDDEN',
              severity: 'error',
              message: `ContractDef '${block.className}.${f.name}' cannot use card-only modifier '${mod.name}'.`,
              filePath,
              line: mod.span.line,
              column: mod.span.column,
            });
          }
        }
        const fRefs: TypeRefIR[] = [];
        collectTypeRefs(f.type, fRefs);
        for (const r of fRefs) {
          const imp = impureFieldDefs.get(r.name);
          if (imp) {
            diagnostics.push({
              code: 'E_CONTRACT_IMPURE_FIELDDEF',
              severity: 'error',
              message: `ContractDef '${block.className}.${f.name}' references card-only FieldDef '${r.name}' (field '${imp.fieldName}' ${imp.reason}).`,
              filePath,
              line: f.span.line,
              column: f.span.column,
            });
          }
        }
      } else {
        for (const mod of f.modifiers) {
          if (CONTRACT_ONLY_MODIFIERS.has(mod.name)) {
            diagnostics.push({
              code: 'E_CARD_CONTRACT_ONLY_CONSTRUCT',
              severity: 'error',
              message: `Modifier '${mod.name}' is only valid on ContractDef classes.`,
              filePath,
              line: mod.span.line,
              column: mod.span.column,
            });
          }
        }
      }
    }

    for (const fn of block.functions) {
      for (const p of fn.params) collectTypeRefs(p.type, allTypeRefs);
      collectTypeRefs(fn.returnType, allTypeRefs);
    }
    for (const op of block.operations) {
      for (const p of op.params) collectTypeRefs(p.type, allTypeRefs);
      if (op.returnType) collectTypeRefs(op.returnType, allTypeRefs);
    }
    for (const ev of block.externViews) {
      for (const p of ev.params) collectTypeRefs(p.type, allTypeRefs);
      collectTypeRefs(ev.returnType, allTypeRefs);
    }

    // Check every TypeRef resolves to an ESM import or local type declaration (zero magic globals!)
    for (const tref of allTypeRefs) {
      const rootName = tref.name.split('.')[0]!;
      if (!knownTypes.has(rootName)) {
        diagnostics.push({
          code: 'E_SCHEMA_UNRESOLVED_IDENTIFIER',
          severity: 'error',
          message: `Type '${tref.name}' is not imported or locally declared. <schema> preserves Boxel's ESM import structure (e.g., import NumberField from '@cardstack/base/number') and allows no magic global types.`,
          filePath,
          line: tref.span.line,
          column: tref.span.column,
        });
      }
    }

    // Build sets for automatic static linkDependencies extraction
    const linkFields = new Set<string>(
      block.fields
        .filter(
          (f) =>
            f.kind === 'linksTo' ||
            f.kind === 'linksToMany' ||
            f.modifiers.some((m) => m.name === 'query'),
        )
        .map((f) => f.name),
    );
    const externIfaces = new Set<string>(
      block.externViews.map((v) => v.interfaceName),
    );

    const readableSchema = buildReadableSchema(block);

    // Compile & validate all functions in this block
    for (const fn of block.functions) {
      const res = tryCompileBxl(fn.readableSource, readableSchema);
      if (res.ok) {
        fn.solidifiedSource = res.solidified;
      } else {
        diagnostics.push({
          code: 'E_BXL_COMPILE',
          severity: 'error',
          message: `BXL compile error in fn '${fn.name}': ${res.error}`,
          filePath,
          line: fn.span.line,
          column: fn.span.column,
        });
      }
    }

    // Validate every computeVia field and automatically extract linkDependencies
    for (const field of block.fields) {
      if (!field.computation) continue;
      const comp = field.computation;
      const paramNames = new Set(comp.params.map((p) => p.name));

      // 1. Compile BXL (skip BXL compilation for VAET backlink `query(Target, .ref == this)` forms)
      if (field.backlink) {
        comp.isLinkDependent = true;
        comp.linkDependencies = [`${field.backlink.targetType}.${field.backlink.refField}`];
        const key = block.className ? `${block.className}.${field.name}` : field.name;
        linkDependencies[key] = comp.linkDependencies;
        continue;
      }
      const compiled = tryCompileBxl(comp.readableSource, readableSchema);
      if (compiled.ok) {
        comp.solidifiedSource = compiled.solidified;
      } else {
        diagnostics.push({
          code: 'E_BXL_COMPILE',
          severity: 'error',
          message: `BXL compile error in '${field.name}': ${compiled.error}`,
          filePath,
          line: comp.span.line,
          column: comp.span.column,
        });
      }

      // 2. Check volatile calls in parameterless (indexed) fields
      if (comp.params.length === 0) {
        const calls = extractCalledIdentifiers(comp.readableSource);
        for (const call of calls) {
          const upper = call.toUpperCase();
          if (BXL_VOLATILE_CALLS.has(upper)) {
            diagnostics.push({
              code: 'E_VOLATILE_IN_INDEXED',
              severity: 'error',
              message: `Indexed computeVia field '${field.name}' calls volatile '${upper}()'. Indexed fields MUST be deterministic — use parameterized 'computeVia(asOf: DateTimeField) => ...' or 'onCreate ${upper}()' for creation-time snapshots.`,
              filePath,
              line: comp.span.line,
              column: comp.span.column,
            });
          } else {
            const transitive = volatileByFn.get(call);
            if (transitive && transitive.size > 0) {
              diagnostics.push({
                code: 'E_VOLATILE_IN_INDEXED',
                severity: 'error',
                message: `Indexed computeVia field '${field.name}' calls '${call}()', which transitively uses volatile ${[...transitive].join(', ')}().`,
                filePath,
                line: comp.span.line,
                column: comp.span.column,
              });
            }
          }
        }
      }

      // 3. Automatically extract linkDependencies
      const linkReads = extractLinkReads(comp.readableSource, linkFields, paramNames);
      const externReads = referencesAnyIdentifier(
        comp.readableSource,
        externIfaces,
        paramNames,
      );
      comp.linkDependencies = linkReads;
      comp.isLinkDependent = linkReads.length > 0 || externReads.length > 0;
      if (linkReads.length > 0) {
        const key = block.className ? `${block.className}.${field.name}` : field.name;
        linkDependencies[key] = linkReads;
      }
    }

    if (block.ownerKind === 'contract-def') {
      for (const op of block.operations) {
        if (op.base !== 'transact') {
          diagnostics.push({
            code: 'E_CONTRACT_UNSUPPORTED_OP_BASE',
            severity: 'error',
            message: `ContractDef '${block.className}.${op.name}' uses unsupported op base 'as ${op.base}'. Only 'as transact' is permitted on ContractDef.`,
            filePath,
            line: op.span.line,
            column: op.span.column,
          });
        }
      }
    }

    // Validate CardDef/FieldDef/FileDef mutation ops directly against @cardstack/bxl/mutation
    if (block.ownerKind !== 'contract-def' && block.ownerKind !== 'interface-def') {
      const blockByClass = new Map<string, SchemaBlockIR>();
      for (const b of ir.blocks) {
        if (b.className) blockByClass.set(b.className, b);
      }
      const mutationSchema = {
        fields: block.fields.map((f) => {
          const nested = blockByClass.get(f.type.name);
          return {
            key: f.name,
            label: f.name,
            ...(f.kind === 'containsMany' || f.kind === 'linksToMany'
              ? { fieldType: f.kind as 'containsMany' | 'linksToMany' }
              : {}),
            ...(nested
              ? {
                  fields: nested.fields.map((nf) => ({
                    key: nf.name,
                    label: nf.name,
                  })),
                }
              : {}),
          };
        }),
      };
      const VALID_MUTATION_CALL_RE =
        /^(?:assert|replace|copy_value_to|del|prepend|append|insert_at|insert_item_before|insert_item_after|move_item_before|move_item_after|move_item_to_start|move_item_to_end|reorder_by)\(/;
      for (const op of block.operations) {
        if (op.base === 'transact') {
          const createRe = /\bcreate\s*:\s*\{([\s\S]*?)\}/g;
          let cm: RegExpExecArray | null;
          while ((cm = createRe.exec(op.bodyRaw)) !== null) {
            const typeMatches = cm[1]!.matchAll(/[A-Za-z_]\w*\s*:\s*([A-Z][A-Za-z0-9_]*)\s*\{/g);
            for (const tm of typeMatches) {
              const tName = tm[1]!;
              if (!knownTypes.has(tName)) {
                diagnostics.push({
                  code: 'E_SCHEMA_UNRESOLVED_IDENTIFIER',
                  severity: 'error',
                  message: `Type '${tName}' in transact create clause is not imported or locally declared.`,
                  filePath,
                  line: op.span.line,
                  column: op.span.column,
                });
              }
            }
          }
          continue;
        }
        if (op.base !== 'transform' && op.base !== 'create') continue;
        try {
          const prepared = prepareBxlMutation(op.bodyRaw, {
            schema: mutationSchema,
            targetKind: 'card',
            syntax: 'readable',
          });
          const stmts = prepared.canonicalSource
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean);
          const badStmt = stmts.find(
            (s) =>
              !VALID_MUTATION_CALL_RE.test(s) &&
              !s.startsWith('.') &&
              !s.startsWith('(.'),
          );
          if (badStmt) {
            throw new Error(
              `Invalid mutation target in '${badStmt}'. BXL mutation uses direct field assignment (e.g. 'sku = params("sku");'), not 'set ...'.`,
            );
          }
          op.canonicalMutationSource = prepared.canonicalSource;
        } catch (err: unknown) {
          diagnostics.push({
            code: 'E_BXL_MUTATION_COMPILE',
            severity: 'error',
            message: `Invalid @cardstack/bxl/mutation program in op '${op.name}': ${err instanceof Error ? err.message : String(err)}`,
            filePath,
            line: op.span.line,
            column: op.span.column,
          });
        }
      }
    }

    // Compile invariants
    for (const inv of block.invariants) {
      const compiled = tryCompileBxl(inv.readableSource, readableSchema);
      if (compiled.ok) {
        inv.solidifiedSource = compiled.solidified;
      } else {
        diagnostics.push({
          code: 'E_BXL_COMPILE',
          severity: 'error',
          message: `BXL compile error in invariant '${inv.name}': ${compiled.error}`,
          filePath,
          line: inv.span.line,
          column: inv.span.column,
        });
      }
    }
  }

  const hasErrors = diagnostics.some((d) => d.severity === 'error');
  let tier: CompilationTier;
  if (ir.blocks.length === 0 || hasErrors || scanned.hasLegacyFields) {
    tier = 'C3';
  } else {
    const hasDerivedOrComputed = ir.blocks.some((b) =>
      b.fields.some((f) => Boolean(f.computation)),
    );
    const hasInteractiveClientCode = scanned.blocks.some(
      (b) =>
        b.classBodyOutsideSchema &&
        /\b(@action|@tracked|navigator|window|document|restartableTask)\b/.test(
          b.classBodyOutsideSchema,
        ),
    );
    if (hasInteractiveClientCode) tier = 'C2';
    else if (hasDerivedOrComputed || scanned.hasAnyTemplate) tier = 'C1';
    else tier = 'C0';
  }

  return {
    ok: !hasErrors,
    filePath,
    tier,
    diagnostics,
    ir,
    linkDependencies,
  };
}
