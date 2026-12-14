import { runNativeJqAsync } from '../../bxl/src/index.ts';
import { codemodLegacyToSchema, extractLegacyClasses } from './codemod.ts';
import { checkSchemaCompliance } from './compliance.ts';
import type { LoweredDefinition } from './ir.ts';
import { lowerToDefinitions } from './lower-ts.ts';

export interface FieldParityDiff {
  className: string;
  fieldName: string;
  property: string;
  expected: unknown;
  actual: unknown;
}

export interface SchemaParityResult {
  filePath: string;
  ok: boolean;
  classesChecked: number;
  fieldsChecked: number;
  manualReviewCount: number;
  diffs: FieldParityDiff[];
  complianceErrors: string[];
  definitions: LoweredDefinition[];
}

function resolveLegacyRef(
  typeName: string,
  imports: Array<{ localName: string; importedName: string; moduleSpecifier: string }>,
  filePath: string,
): { module: string; name: string } {
  const root = typeName.split('.')[0]!;
  const found = imports.find((i) => i.localName === root);
  if (found) {
    return {
      module: found.moduleSpecifier,
      name: found.importedName === '*' ? typeName : found.importedName,
    };
  }
  return { module: filePath, name: typeName };
}

/**
 * Runs end-to-end structural parity on a legacy `@field` `.gts` file:
 *   1. Extracts legacy `@field` schema via AST
 *   2. Codemods legacy -> `<schema>`
 *   3. Runs compliance checker + `@cardstack/bxl` compilation + loaderless Definition lowering
 *   4. Diffs every field's kind, target CodeRef, searchable annotation, query flag, and computed flag
 */
export function runLegacyToSchemaParity(
  legacySource: string,
  filePath = '<memory>.gts',
): SchemaParityResult {
  const legacyClasses = extractLegacyClasses(legacySource);
  const codemod = codemodLegacyToSchema(legacySource);
  const diffs: FieldParityDiff[] = [];

  if (!codemod.changed) {
    return {
      filePath,
      ok: codemod.manualReview.length > 0 ? true : legacyClasses.length === 0,
      classesChecked: 0,
      fieldsChecked: 0,
      manualReviewCount: codemod.manualReview.length,
      diffs,
      complianceErrors: [],
      definitions: [],
    };
  }

  const compliance = checkSchemaCompliance(codemod.code, filePath);
  const definitions = lowerToDefinitions(compliance.ir);
  const defsByName = new Map(definitions.map((d) => [d.className, d]));

  let classesChecked = 0;
  let fieldsChecked = 0;

  for (const legacy of legacyClasses) {
    const lowered = defsByName.get(legacy.className);
    if (!lowered) continue; // skipped due to manualReview
    classesChecked++;

    for (const lf of legacy.fields) {
      fieldsChecked++;
      const af = lowered.fields[lf.name];
      if (!af) {
        diffs.push({
          className: legacy.className,
          fieldName: lf.name,
          property: 'exists',
          expected: true,
          actual: false,
        });
        continue;
      }
      if (af.type !== lf.kind) {
        diffs.push({
          className: legacy.className,
          fieldName: lf.name,
          property: 'type',
          expected: lf.kind,
          actual: af.type,
        });
      }
      const expectedTargetType =
        lf.kind === 'containsMap' && lf.nestedMapValueKind === 'containsMap'
          ? lf.typeName.split(',')[1]!.trim()
          : lf.typeName;
      const expectedRef = resolveLegacyRef(
        expectedTargetType,
        legacy.imports,
        filePath,
      );
      if (
        af.fieldOrCard.module !== expectedRef.module ||
        af.fieldOrCard.name !== expectedRef.name
      ) {
        diffs.push({
          className: legacy.className,
          fieldName: lf.name,
          property: 'fieldOrCard',
          expected: expectedRef,
          actual: af.fieldOrCard,
        });
      }
      if (af.isComputed !== lf.isComputed) {
        diffs.push({
          className: legacy.className,
          fieldName: lf.name,
          property: 'isComputed',
          expected: lf.isComputed,
          actual: af.isComputed,
        });
      }
      if (JSON.stringify(af.searchable) !== JSON.stringify(lf.searchable)) {
        diffs.push({
          className: legacy.className,
          fieldName: lf.name,
          property: 'searchable',
          expected: lf.searchable,
          actual: af.searchable,
        });
      }
      if (Boolean(af.hasQuery) !== Boolean(lf.hasQuery)) {
        diffs.push({
          className: legacy.className,
          fieldName: lf.name,
          property: 'hasQuery',
          expected: Boolean(lf.hasQuery),
          actual: Boolean(af.hasQuery),
        });
      }
    }
  }

  const complianceErrors = compliance.diagnostics
    .filter((d) => d.severity === 'error')
    .map((d) => `[${d.code}] L${d.line}:${d.column} ${d.message}`);

  return {
    filePath,
    ok: diffs.length === 0 && complianceErrors.length === 0,
    classesChecked,
    fieldsChecked,
    manualReviewCount: codemod.manualReview.length,
    diffs,
    complianceErrors,
    definitions,
  };
}

export interface EvalParityCase {
  name: string;
  schemaGts: string;
  className: string;
  fieldName: string;
  input: Record<string, unknown>;
  jsReference: (input: Record<string, unknown>) => unknown;
}

export interface EvalParityOutcome {
  name: string;
  ok: boolean;
  solidifiedBxl?: string;
  expected: unknown;
  actual: unknown;
  error?: string;
}

/**
 * Executes a `<schema>` card's compiled BXL field in Node via `@cardstack/bxl`
 * and verifies exact value parity against the reference JavaScript implementation.
 */
export async function runBxlEvalParityCase(
  testCase: EvalParityCase,
): Promise<EvalParityOutcome> {
  const report = checkSchemaCompliance(testCase.schemaGts, `${testCase.name}.gts`);
  const expected = testCase.jsReference(testCase.input);

  if (!report.ok) {
    return {
      name: testCase.name,
      ok: false,
      expected,
      actual: undefined,
      error: report.diagnostics.map((d) => `[${d.code}] ${d.message}`).join('; '),
    };
  }

  const defs = lowerToDefinitions(report.ir);
  const def = defs.find((d) => d.className === testCase.className);
  const field = def?.fields[testCase.fieldName];
  if (!field?.solidifiedBxl) {
    return {
      name: testCase.name,
      ok: false,
      expected,
      actual: undefined,
      error: `Missing solidifiedBxl for ${testCase.className}.${testCase.fieldName}`,
    };
  }

  try {
    const result = await runNativeJqAsync(field.solidifiedBxl, testCase.input);
    const actual = result.outputs[0];
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    return {
      name: testCase.name,
      ok,
      solidifiedBxl: field.solidifiedBxl,
      expected,
      actual,
    };
  } catch (err) {
    return {
      name: testCase.name,
      ok: false,
      solidifiedBxl: field.solidifiedBxl,
      expected,
      actual: undefined,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
