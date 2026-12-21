/**
 * @cardstack/bxl — public entry.
 *
 * Re-exports the compiler, linter, formatter, and full-runtime evaluator.
 * For size-constrained bundles, use one of the sub-entries:
 *   - '@cardstack/bxl/compiler'     — readable BXL → canonical jq
 *   - '@cardstack/bxl/linter'       — parser-only diagnostics
 *   - '@cardstack/bxl/runtime'      — evaluator + default formula libraries
 *   - '@cardstack/bxl/runtime-bare' — evaluator without default formulas
 */

import {
  parseNativeJq,
  parseNativeJqForRuntime,
  prepareNativeJqAsync,
  prepareNativeJq,
  prepareNativeJqForRuntime,
  prepareParsedNativeJq,
  runNativeJq,
  runNativeJqForRuntime,
  runNativeJqAsync,
  type ParsedNativeProgram,
  type PreparedNativeJq,
  tokenizeNativeJq,
} from './bxl/bridge/native.ts';
import { materializeCardInput, safeFieldMap } from './bxl/bridge/card-input.ts';
import type {
  NativeRuntimeClock,
  NativeRuntimeLimits,
} from './jqtools/evaluate/runtimeState.ts';
import type {
  ReadableSchema,
  ReadableSyntaxCompileResult,
  ReadableSyntaxWarning,
} from './bxl/compiler/readable-syntax.ts';
import { compileReadableSyntax } from './bxl/compiler/readable-syntax.ts';
import {
  bxlToJqExpression,
  bxlToStorageExpression,
  collapseBxlExpression,
  expandBxlExpression,
  jqToReadableBxlExpression,
  solidifyBxlExpression,
  storageToReadableBxlExpression,
} from './bxl/formatter/index.ts';
import type {
  BxlConversionOptions,
  BxlFormatResult,
  BxlRewrite,
  BxlSolidifyResult,
  JqToReadableBxlResult,
} from './bxl/formatter/index.ts';
import { lintBxlExpression } from './bxl/linter/index.ts';
import type {
  BxlLintIssue,
  BxlLintOptions,
  BxlLintResult,
  BxlLintSeverity,
} from './bxl/linter/index.ts';
import type { BuiltinLibraryName } from './bxl/registry/index.ts';
import {
  DEFAULT_BUILTIN_LIBRARIES,
  resolveBuiltinRegistry,
} from './bxl/registry/index.ts';
import { LAZY_BUILTIN_FILTER_SETS } from './bxl/bridge/lazy-formulas.ts';
import {
  assertValidBxlProfile,
  bxlAstChildNodes,
  bxlAstProgramFromNativeParsed,
  parseBxlAst,
  validateBxlAst,
  visitBxlAst,
  type BxlAstNode,
  type BxlAstOptions,
  type BxlAstProgram,
  type BxlAttachment,
  type BxlProfile,
  type BxlProfileIssue,
  type BxlProfileValidationOptions,
} from './bxl/ast/index.ts';
import {
  BxlPredicateSqlError,
  SQL_PREDICATE_MODULE,
  compileBxlPredicateAstToSql,
  compileBxlPredicateToSql,
} from './bxl/sql/index.ts';
import {
  BXL_AGGREGATE_CALLS,
  BXL_AUTHORIZATION_CALLS,
  BXL_AUTHORIZATION_GRAPH_CALLS,
  BXL_CONTROL_OR_SIDE_EFFECT_CALLS,
  BXL_DERIVE_DENIED_CALLS,
  BXL_ERROR_MASKING_CALLS,
  BXL_FUNCTION_SAFETY_CATEGORIES,
  BXL_METADATA_CALLS,
  BXL_MUTATION_DENIED_CALLS,
  BXL_PREDICATE_LOWERABLE_CALLS,
  BXL_PROFILE_FUNCTION_POLICIES,
  BXL_REQUEST_CONTEXT_CALLS,
  BXL_TRANSFORM_DENIED_CALLS,
  BXL_VOLATILE_CALLS,
  categoryForBxlFunction,
  classifyBxlProfileFunction,
} from './bxl/profiles/function-safety.ts';
import type {
  BxlPredicateSqlOptions,
  BxlPredicateSqlPath,
  BxlPredicateSqlPathUsage,
  BxlPredicateSqlResult,
  BxlPredicateSqlValue,
  BxlSqlPredicateMapping,
  BxlSqlPredicateModule,
} from './bxl/sql/index.ts';
import type {
  BxlFunctionSafetyCategory,
  BxlFunctionSafetyDecision,
  BxlProfileFunctionPolicy,
  BxlProfileFunctionSafety,
} from './bxl/profiles/function-safety.ts';
import {
  toBxlErrorRecord,
  type BxlErrorRecord,
  type BxlSafeResult,
} from './error-utils.ts';
export {
  __runBoxelRuntimeWorker,
  getBoxelValue,
  invalidateBoxelRuntimeAsyncCache,
  prepareBoxelGuideAsyncSafe,
  prepareBoxelGuideAsync,
  prepareBoxelGuideSafe,
  prepareBoxelGuide,
  prepareBoxelRuntimeAsyncSafe,
  prepareBoxelRuntimeAsync,
  prepareBoxelRuntimeSafe,
  prepareBoxelRuntime,
} from './boxel-runtime.ts';
export type {
  BoxelAnnotationActor,
  BoxelAnnotationCardDraft,
  BoxelAnnotationEntryDraft,
  BoxelAnnotationKind,
  BoxelAnnotationSpec,
  BoxelConstraintSpec,
  BoxelExpressionValue,
  BoxelFieldGuideSpec,
  BoxelFieldState,
  BoxelFieldSuggestion,
  BoxelFormulaPatch,
  BoxelFormulaSpec,
  BoxelGuideExpression,
  BoxelGuideSpec,
  BoxelGuideViolation,
  BoxelLiteralOrExpression,
  BoxelRuntimeDefinition,
  BoxelRuntimeDelta,
  BoxelRuntimeErrorRecord,
  BoxelRuntimeAsyncOptions,
  BoxelRuntimeAsyncSession,
  BoxelRuntimeOptions,
  BoxelRuntimeResult,
  BoxelRuntimeRuleSummary,
  BoxelRuntimeSession,
  BoxelRuntimeWarning,
  PreparedBoxelRuntimeAsync,
  PreparedBoxelRuntime,
} from './boxel-runtime.ts';

export const VERSION = '0.7.0-unstable.18';

/**
 * Runtime identity: the version plus the set of behaviors this build of the
 * library implements.
 *
 * `features` holds stable machine-readable identifiers, one per behavior a
 * consumer might want to detect rather than assume. A consumer that sees an
 * expected identifier missing is talking to a runtime that predates the
 * behavior.
 *
 * @example
 * ```ts
 * import { BXL_BUILD_INFO } from '@cardstack/bxl';
 *
 * console.log(BXL_BUILD_INFO);
 * // {
 * //   version: <the installed package version>,
 * //   features: ['null-tolerance', 'jq-fx-tags', 'as-materialize',
 * //              'pascalcase-fallback', 'jq-keywords-guard', ...],
 * // }
 * ```
 */
export const BXL_BUILD_INFO = {
  version: VERSION,
  features: [
    'null-tolerance',
    'jq-fx-tags',
    'as-materialize',
    'pascalcase-fallback',
    'jq-keywords-guard',
    'authorization-kernel',
    'bxl-authorization',
    'mutation-planner',
    'boxel-mutation-adapter',
    'boxel-source-mutation-adapter',
    'boxel-source-structural-lowering',
    'computed-write-skip',
    'mutation-request-context',
  ] as const,
};

export {
  BXL_AGGREGATE_CALLS,
  BXL_AUTHORIZATION_CALLS,
  BXL_AUTHORIZATION_GRAPH_CALLS,
  BXL_CONTROL_OR_SIDE_EFFECT_CALLS,
  BXL_DERIVE_DENIED_CALLS,
  BXL_ERROR_MASKING_CALLS,
  BXL_FUNCTION_SAFETY_CATEGORIES,
  BXL_METADATA_CALLS,
  BXL_MUTATION_DENIED_CALLS,
  BXL_PREDICATE_LOWERABLE_CALLS,
  BXL_PROFILE_FUNCTION_POLICIES,
  BXL_REQUEST_CONTEXT_CALLS,
  BXL_TRANSFORM_DENIED_CALLS,
  BXL_VOLATILE_CALLS,
  categoryForBxlFunction,
  classifyBxlProfileFunction,
  compileReadableSyntax,
  assertValidBxlProfile,
  SQL_PREDICATE_MODULE,
  bxlToJqExpression,
  bxlToStorageExpression,
  collapseBxlExpression,
  compileBxlPredicateAstToSql,
  compileBxlPredicateToSql,
  expandBxlExpression,
  jqToReadableBxlExpression,
  lintBxlExpression,
  parseBxlAst,
  parseNativeJq,
  prepareNativeJq,
  prepareNativeJqAsync,
  runNativeJq,
  runNativeJqAsync,
  solidifyBxlExpression,
  storageToReadableBxlExpression,
  tokenizeNativeJq,
  validateBxlAst,
  visitBxlAst,
  BxlPredicateSqlError,
};

export type {
  BxlAstOptions,
  BxlAstProgram,
  BxlAttachment,
  BxlConversionOptions,
  BxlFormatResult,
  BxlLintIssue,
  BxlLintOptions,
  BxlLintResult,
  BxlLintSeverity,
  BxlRewrite,
  BxlSolidifyResult,
  BxlProfile,
  BxlProfileIssue,
  BxlProfileValidationOptions,
  BxlPredicateSqlOptions,
  BxlPredicateSqlPath,
  BxlPredicateSqlPathUsage,
  BxlPredicateSqlResult,
  BxlPredicateSqlValue,
  BxlSqlPredicateMapping,
  BxlSqlPredicateModule,
  BuiltinLibraryName,
  JqToReadableBxlResult,
  NativeRuntimeClock,
  NativeRuntimeLimits,
  ReadableSchema,
  ReadableSyntaxCompileResult,
  ReadableSyntaxWarning,
  BxlErrorRecord,
  BxlFunctionSafetyCategory,
  BxlFunctionSafetyDecision,
  BxlProfileFunctionPolicy,
  BxlProfileFunctionSafety,
  BxlSafeResult,
};

export { loadAllFormulaExtensions } from './bxl/bridge/lazy-formulas.ts';

export { createLinkedEvaluationPass } from './bxl/bridge/linked-cards.ts';
export type {
  LinkedCard,
  LinkedCardMeta,
  LinkedCardRead,
  LinkedCardReader,
  LinkedCardType,
  LinkedComputed,
  LinkedEvaluationPass,
  LinkedEvaluationPassOptions,
  LinkedEvaluationStats,
  LinkedFieldDefinition,
  LinkedFieldEvaluation,
  LinkedFieldKind,
  LinkedFields,
  LinkedNullReason,
  LinkedStoredFields,
} from './bxl/bridge/linked-cards.ts';

export {
  BXL_AUTHORIZATION_IR_SCHEMA,
  BXL_AUTHORIZATION_SCHEMA,
  OPENFGA_RECURSIVE_PORT_INFO,
  compileAuthorizationGraph,
  prepareBxlAuthorizationSafe,
  prepareAuthorizationGraphSafe,
} from './authorization/index.ts';

export {
  applyBxlMutationPlanToCard,
  applyBxlMutationPlanToCardSource,
  BxlMutationError,
  BxlMutationStatementStream,
  createBxlMutationStatementStream,
  frameBxlMutationStatements,
  isBxlMutationError,
  mutationSchemaForCard,
  mutationSchemaForCardSource,
  mutateBxlCardSource,
  parseBxlMutationValueExpression,
  planBxlMutation,
  prepareBxlMutation,
  prepareBxlMutationOperations,
  printBxlMutationValueExpression,
  snapshotBxlCard,
  snapshotBxlCardSource,
  solidifyBxlMutationOperations,
  updateViaBxl,
} from './mutation/index.ts';
export type {
  BxlBoxelAdapterOptions,
  BxlBoxelCardStore,
  BxlBoxelField,
  BxlBoxelGetFields,
  BxlBoxelGetStore,
  BxlBoxelSourceDefinition,
  BxlBoxelSourceDefinitionLookup,
  BxlBoxelSourceFieldDefinition,
  BxlCardSourceCommitOptions,
  BxlCardSourceContainedValueContext,
  BxlCardSourceContainedValueSerialization,
  BxlCardSourceDocument,
  BxlCardSourceMutationResult,
  BxlCardSourceProjectionOptions,
  BxlCardSourceRelationship,
  BxlCardSourceResource,
  BxlCardSourceSchemaOptions,
  BxlMutationContext,
  BxlMutationErrorDetails,
  BxlMutationErrorPhase,
  BxlMutationField,
  BxlMutationFieldType,
  BxlMutationIntent,
  BxlMutationJson,
  BxlMutationJsonObject,
  BxlMutationOverlayReason,
  BxlMutationOverlays,
  BxlMutationOverlayTier,
  BxlMutationPath,
  BxlMutationPlan,
  BxlMutationPlanOptions,
  BxlMutationPrepareOptions,
  BxlMutationReadEvent,
  BxlMutationReadOutcome,
  BxlMutationReadTier,
  BxlMutationReturning,
  BxlMutationRootField,
  BxlMutationSchema,
  BxlMutationStatementPlan,
  BxlMutationStatementStreamOptions,
  BxlMutationUnavailableOverlay,
  BxlStructuredMutationOperation,
  BxlMutateCardSourceOptions,
  BxlUpdateViaExecutionOptions,
  BxlUpdateViaFunction,
  BxlUpdateViaMetadata,
  BxlUpdateViaOptions,
  PreparedBxlMutation,
} from './mutation/index.ts';
export type {
  AuthorizationCheckRequest,
  AuthorizationCheckResult,
  AuthorizationErrorKind,
  AuthorizationErrorRecord,
  AuthorizationListObjectsRequest,
  AuthorizationListObjectsResult,
  AuthorizationListUsersRequest,
  AuthorizationListUsersResult,
  AuthorizationSafeResult,
  BxlAuthorizationReason,
  BxlAuthorizationCheckRequest,
  BxlAuthorizationCheckResult,
  BxlAuthorizationListCapabilitiesRequest,
  BxlAuthorizationListCapabilitiesResult,
  BxlAuthorizationListResourcesRequest,
  BxlAuthorizationListResourcesResult,
  BxlAuthorizationListPartiesRequest,
  BxlAuthorizationListPartiesResult,
  BxlAuthorizationCapability,
  BxlAuthorizationPolicyData,
  BxlAuthorizationResource,
  BxlAuthorizationDocument,
  BxlAuthorizationLink,
  BxlAuthorizationParty,
  BxlAuthorizationRefusal,
  BxlAuthorizationScope,
  BxlAuthorizationSeatAssignment,
  BxlAuthorizationSeat,
  BxlAuthorizationSnapshot,
  BxlAuthorizationTraceEvent,
  AuthorizationGraphCondition,
  AuthorizationGraphModel,
  AuthorizationGraphRelation,
  AuthorizationGraphRelationDefinition,
  PreparedAuthorizationGraph,
  PreparedBxlAuthorization,
  RelationshipTuple,
  SubjectTypeReference,
} from './authorization/index.ts';

/**
 * Shared options for the BXL surface. Every entry-point function
 * (`evaluateBxl`, `compileBxl`, `prepareBxl`, `bxl`, …) accepts this
 * shape and forwards the relevant fields to the underlying compiler /
 * runtime.
 */
export interface BxlOptions {
  /**
   * Field metadata used by the readable-syntax compiler to resolve
   * label paths (e.g. `"Line Item"` → `.lineItems`). When omitted, the
   * compiler falls back to a single-word PascalCase → camelCase rule
   * for bare identifiers.
   */
  schema?: ReadableSchema;
  /**
   * Which builtin formula libraries to load into the runtime. Defaults
   * to `DEFAULT_BUILTIN_LIBRARIES`. Pass an empty array to use jq + the
   * native filters only, no spreadsheet helpers.
   */
  libraries?: BuiltinLibraryName[];
  /**
   * Whether to run the readable-syntax compiler before evaluation.
   * - `true` — accept `Severity == "High"`, `ROUND(x, 2)`, etc.
   * - `false` — pass the source straight to the jq parser.
   *
   * Default depends on the caller: `evaluateBxl` and plain-string
   * `bxl()` default to `true`; `bxl(jq\`…\`)` defaults to `false`.
   */
  readableSyntax?: boolean;
  /** Per-call runtime caps (output count, wall-clock, …). */
  runtimeLimits?: NativeRuntimeLimits;
  /**
   * Materialize the raw output as an instance of `Class`. When the
   * expression yields:
   * - a plain object → `new Class(); Object.assign(instance, raw)`
   *   — or, if Boxel's `getFields` is reachable, a recursive
   *   `field.fieldType` walk that materializes nested
   *   `contains` / `containsMany` shapes.
   * - an array → each entry gets the same treatment.
   * - `null` / a scalar → returned as-is.
   *
   * A Boxel
   * `contains(BaseField, { computeVia: bxl(..., { as: SubField }) })`
   * therefore gets back a real subclass instance the serializer can
   * identify, rather than a plain object that hits "could not identify
   * card".
   */
  as?: new () => unknown;
  /**
   * Cache `bxl()` / `expression()` results per compute function and
   * card instance. This only affects the Boxel computeVia factory, not
   * `evaluateBxl` or `prepareBxl`.
   *
   * - `true` / `'microtask'` / omitted: cache within the current
   *   microtask. This catches repeated synchronous reads during a
   *   serializer/search pass without holding stale values after the
   *   current turn completes.
   * - `'manual'`: cache until {@link beginBxlComputeCycle} is called.
   *   Boxel can use this for an explicit render/index cycle boundary.
   * - `false`: disable computeVia memoization for this expression.
   */
  memoize?: boolean | BxlComputeMemoizationMode;
}

export type BxlComputeMemoizationMode = 'microtask' | 'manual' | false;

export interface BxlComputeMetadata {
  source: string;
  compiledSource: string;
  warnings: ReadableSyntaxWarning[];
  deps: string[];
  memoize: BxlComputeMemoizationMode;
  /** The helpers `bxl.with` passed, by key, as their authored source. */
  helpers?: Readonly<Record<string, string>>;
}

export interface BxlComputeFunction {
  (this: object): unknown;
  readonly bxl: BxlComputeMetadata;
}

let bxlComputeCycle = 0;
let bxlMicrotaskCycleScheduled = false;

/**
 * Start a new explicit BXL compute cycle and invalidate all per-cycle
 * `expression()` memo entries. Boxel render/index code can call this
 * once around a logical serialization or indexing pass when it wants
 * memoization to span async boundaries inside that pass.
 */
export function beginBxlComputeCycle(): number {
  bxlComputeCycle += 1;
  bxlMicrotaskCycleScheduled = false;
  return bxlComputeCycle;
}

/** Alias for callers that want the operation name to read as invalidation. */
export const clearBxlComputeMemoization = beginBxlComputeCycle;

export function currentBxlComputeCycle(): number {
  return bxlComputeCycle;
}

// Runs on the parsed tree before it is prepared: preparation follows each
// helper call into the helper's body, so a recursive helper must be refused
// first or it overflows the stack there.
function assertComputeViaDeriveProfile(
  parsed: ParsedNativeProgram,
  options: BxlOptions,
) {
  const program = bxlAstProgramFromNativeParsed(parsed, {
    attachment: 'formula',
    libraries: options.libraries,
    profile: 'derive',
    readableSyntax: options.readableSyntax,
    schema: options.schema,
  });
  const issues = program.profileIssues.filter(
    (issue) => issue.severity === 'error',
  );
  if (issues.length === 0) {
    return;
  }

  throw new Error(
    [
      'computeVia expression violates the derive profile:',
      ...issues.map((issue) => `${issue.code}: ${issue.message}`),
    ].join('\n'),
  );
}

export interface CompileBxlOptions extends BxlOptions {
  target?: 'jq' | 'ast';
  profile?: BxlProfile;
  attachment?: BxlAttachment;
}

export function compileBxl(
  expression: string,
  options: CompileBxlOptions & { target: 'ast' },
): BxlAstProgram;
export function compileBxl(
  expression: string,
  options?: CompileBxlOptions & { target?: 'jq' },
): ReadableSyntaxCompileResult;
export function compileBxl(
  expression: string,
  options: CompileBxlOptions = {},
): ReadableSyntaxCompileResult | BxlAstProgram {
  if (options.target === 'ast') {
    return parseBxlAst(expression, options);
  }
  return compileReadableSyntax(expression, options);
}

/** Result shape returned by {@link evaluateBxl} and `prepared.evaluate(...)`. */
export interface BxlEvaluation {
  /** The original source as passed in (post-tag-extraction). */
  source: string;
  /** Canonical jq source the compiler produced. */
  compiledSource: string;
  /** Lint-style warnings raised during readable-syntax compilation. */
  warnings: ReadableSyntaxWarning[];
  /** Every value the program emitted. jq programs are streams, not single values. */
  outputs: unknown[];
  /**
   * Convenience: `outputs[0]` if there was one output, the array if
   * there were several, `null` for an empty stream.
   */
  value: unknown;
}

export interface PreparedBxlRunOptions {
  runtimeLimits?: NativeRuntimeLimits;
}

export interface PreparedBxl {
  source: string;
  compiledSource: string;
  warnings: ReadableSyntaxWarning[];
  deps: string[];
  evaluate(input: unknown, options?: PreparedBxlRunOptions): BxlEvaluation;
}

function normalizeBxlOutputs(outputs: unknown[]): unknown {
  if (outputs.length === 0) return null;
  if (outputs.length === 1) return outputs[0];
  return outputs;
}

function schemaInputWarnings(
  input: unknown,
  schema: ReadableSchema | undefined,
  path = '$',
): ReadableSyntaxWarning[] {
  if (!schema || !input || typeof input !== 'object' || Array.isArray(input)) {
    return [];
  }

  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  const warnings: ReadableSyntaxWarning[] = [];

  for (const field of schema.fields) {
    if (!Object.prototype.hasOwnProperty.call(record, field.key)) {
      const casingMatch = keys.find(
        (key) =>
          key !== field.key && key.toLowerCase() === field.key.toLowerCase(),
      );
      if (casingMatch) {
        warnings.push({
          code: 'input-key-casing-mismatch',
          message:
            `Input key '${path}.${casingMatch}' differs from schema key ` +
            `'${path}.${field.key}' only by casing; readable BXL compiled for ` +
            `'${field.key}' and will not read '${casingMatch}'.`,
        });
      }
      continue;
    }

    const value = record[field.key];
    if (field.kind === 'array' && Array.isArray(value) && field.item) {
      value.forEach((entry, index) => {
        warnings.push(
          ...schemaInputWarnings(
            entry,
            field.item,
            `${path}.${field.key}[${index}]`,
          ),
        );
      });
    } else if (field.kind === 'object' && field.fields) {
      warnings.push(
        ...schemaInputWarnings(
          value,
          { fields: field.fields },
          `${path}.${field.key}`,
        ),
      );
    }
  }

  return warnings;
}

/**
 * Compile and evaluate a BXL expression against a single input.
 *
 * - `expression` — readable BXL or plain jq, depending on
 *   `options.readableSyntax` (default `true`).
 * - `input` — the JSON value bound to `.` (the jq root). Plain JS
 *   objects, arrays, primitives, and `null` are all valid.
 * - `options` — see {@link BxlOptions}.
 *
 * Returns a {@link BxlEvaluation} with the canonical jq source the
 * compiler produced, the array of all output values, and a normalized
 * `value` (the single output, the array if there were several, or
 * `null` for an empty stream).
 *
 * Throws on parse, compile, or evaluation errors. Use
 * {@link evaluateBxlSafe} for a result-shaped variant.
 *
 * @example
 * ```ts
 * evaluateBxl(
 *   'ROUND(Subtotal * "Tax Rate" / 100, 2)',
 *   { subtotal: 50, taxRate: 8.25 },
 *   { schema: invoiceSchema },
 * );
 * // → { value: 4.13, … }
 * ```
 */
export function evaluateBxl(
  expression: string,
  input: unknown,
  options: BxlOptions = {},
): BxlEvaluation {
  const run = runNativeJqForRuntime(expression, input, {
    schema: options.schema,
    readableSyntax: options.readableSyntax,
    libraries: options.libraries ?? DEFAULT_BUILTIN_LIBRARIES,
    runtimeLimits: options.runtimeLimits,
  });

  return {
    source: run.source,
    compiledSource: run.compiledSource,
    warnings: [
      ...run.readableWarnings,
      ...schemaInputWarnings(input, options.schema),
    ],
    outputs: run.outputs,
    value: normalizeBxlOutputs(run.outputs),
  };
}

/**
 * {@link evaluateBxl} variant that returns a discriminated union
 * instead of throwing. Use when the caller is iterating over
 * user-authored expressions and a single bad apple shouldn't tear
 * down the loop.
 *
 * @example
 * ```ts
 * const r = evaluateBxlSafe('totally bogus', {});
 * if (r.ok) doSomething(r.value);
 * else logger.warn(r.error.phase, r.error.message);
 * ```
 */
export function evaluateBxlSafe(
  expression: string,
  input: unknown,
  options: BxlOptions = {},
): BxlSafeResult<BxlEvaluation> {
  try {
    return {
      ok: true,
      value: evaluateBxl(expression, input, options),
    };
  } catch (error) {
    return {
      ok: false,
      error: toBxlErrorRecord(error),
    };
  }
}

/**
 * Compile a BXL expression once, then evaluate it against many
 * inputs. Returns a {@link PreparedBxl} whose `evaluate(input)` is
 * cheaper than re-running `evaluateBxl` because parse + compile
 * happens up front.
 *
 * `prepared.deps` lists the root-input field keys the expression
 * actually reads — handy for invalidation-tracking inside a reactive
 * runtime.
 */
export function prepareBxl(
  expression: string,
  options: BxlOptions = {},
): PreparedBxl {
  const prepared = prepareNativeJqForRuntime(expression, {
    schema: options.schema,
    readableSyntax: options.readableSyntax,
    libraries: options.libraries ?? DEFAULT_BUILTIN_LIBRARIES,
    runtimeLimits: options.runtimeLimits,
  });

  return preparedBxlFromNative(prepared, options);
}

function preparedBxlFromNative(
  prepared: PreparedNativeJq,
  options: BxlOptions,
): PreparedBxl {
  return {
    source: prepared.source,
    compiledSource: prepared.compiledSource,
    warnings: prepared.readableWarnings,
    deps: prepared.deps,
    evaluate(input: unknown, runOptions: PreparedBxlRunOptions = {}) {
      const run = prepared.run(input, {
        runtimeLimits: runOptions.runtimeLimits ?? options.runtimeLimits,
      });

      return {
        source: run.source,
        compiledSource: run.compiledSource,
        warnings: [
          ...run.readableWarnings,
          ...schemaInputWarnings(input, options.schema),
        ],
        outputs: run.outputs,
        value: normalizeBxlOutputs(run.outputs),
      };
    },
  };
}

/**
 * {@link prepareBxl} variant that returns a discriminated union
 * instead of throwing on parse / compile errors. Run-time errors
 * still propagate from the returned `prepared.evaluate(...)` call —
 * use {@link evaluateBxlSafe} for evaluation-time safety as well.
 */
export function prepareBxlSafe(
  expression: string,
  options: BxlOptions = {},
): BxlSafeResult<PreparedBxl> {
  try {
    return {
      ok: true,
      value: prepareBxl(expression, options),
    };
  } catch (error) {
    return {
      ok: false,
      error: toBxlErrorRecord(error, 'prepare'),
    };
  }
}

/** Brand attached by the `jq` / `fx` tagged templates so `bxl()` can dispatch
 *  on the user's chosen mode. */
const BXL_MODE = Symbol.for('@cardstack/bxl.mode');

/**
 * Branded source produced by the {@link jq} and {@link fx} tagged
 * templates. Carries the chosen mode alongside the raw source so
 * {@link bxl} can dispatch without a `typeof input === 'function'`
 * check at the call site.
 */
export interface BxlTaggedSource {
  readonly [BXL_MODE]: 'jq' | 'fx';
  /** Raw source with `String.raw`-style escape handling. */
  readonly source: string;
  toString(): string;
}

function isTaggedSource(value: unknown): value is BxlTaggedSource {
  return (
    !!value &&
    typeof value === 'object' &&
    BXL_MODE in (value as object) &&
    typeof (value as BxlTaggedSource).source === 'string'
  );
}

function isTemplateStrings(value: unknown): value is TemplateStringsArray {
  return (
    Array.isArray(value) && Array.isArray((value as { raw?: unknown }).raw)
  );
}

function makeTagged(
  mode: 'jq' | 'fx',
  strings: TemplateStringsArray,
  values: unknown[],
): BxlTaggedSource {
  const source = strings.raw.reduce(
    (acc, segment, i) =>
      acc + segment + (i < values.length ? String(values[i]) : ''),
    '',
  );
  return {
    [BXL_MODE]: mode,
    source,
    toString() {
      return source;
    },
  };
}

// Boxel's `getFields` arrives out-of-band via the bridges the card-input
// module owns (instance-carried stamp first, ambient global fallback); the
// same module supplies the lazy cycle-guarded view of a card graph that
// the computeVia factory hands to the jq engine.

function fieldMapForShape(shape: new () => unknown, instance: unknown) {
  for (const target of [instance, shape]) {
    const map = safeFieldMap(target);
    if (map && Object.keys(map).length > 0) return map;
  }
  return null;
}

function hasStructuredFields(value: unknown): value is new () => unknown {
  if (typeof value !== 'function') return false;
  try {
    const probe = new (value as new () => unknown)();
    return !!safeFieldMap(probe);
  } catch {
    return false;
  }
}

function materializeShape(
  raw: unknown,
  ShapeClass: new () => unknown,
): unknown {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const instance = new ShapeClass() as Record<string, unknown>;
  const fieldMap = fieldMapForShape(ShapeClass, instance);
  if (!fieldMap) {
    // No field metadata available — fall back to a plain copy. Boxel's
    // serializer may not accept this (we'd hit "could not identify card"),
    // but it's the best we can do without getFields loaded.
    Object.assign(instance, raw);
    return instance;
  }
  for (const [fieldName, field] of Object.entries(fieldMap)) {
    const value = (raw as Record<string, unknown>)[fieldName];
    if (value === undefined) continue;
    if (field.fieldType === 'containsMany') {
      if (!Array.isArray(value)) {
        instance[fieldName] = [];
        continue;
      }
      if (hasStructuredFields(field.card)) {
        instance[fieldName] = value.map((entry) =>
          materializeShape(entry, field.card as new () => unknown),
        );
      } else {
        instance[fieldName] = value;
      }
      continue;
    }
    if (field.fieldType === 'contains') {
      if (hasStructuredFields(field.card) && value != null) {
        instance[fieldName] = materializeShape(
          value,
          field.card as new () => unknown,
        );
      } else {
        instance[fieldName] = value;
      }
      continue;
    }
    instance[fieldName] = value;
  }
  return instance;
}

function materializeAs(
  raw: unknown,
  ShapeClass: (new () => unknown) | undefined,
): unknown {
  if (!ShapeClass) return raw;
  if (raw == null) return null;
  if (Array.isArray(raw)) {
    return raw.map((entry) => materializeShape(entry, ShapeClass));
  }
  return materializeShape(raw, ShapeClass);
}

function normalizeMemoizationMode(
  value: BxlOptions['memoize'],
): BxlComputeMemoizationMode {
  if (value === false) return false;
  if (value === 'manual') return 'manual';
  return 'microtask';
}

function scheduleMicrotaskCycleBump() {
  if (bxlMicrotaskCycleScheduled) return;
  bxlMicrotaskCycleScheduled = true;
  const run = () => {
    bxlComputeCycle += 1;
    bxlMicrotaskCycleScheduled = false;
  };
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(run);
  } else {
    void Promise.resolve().then(run);
  }
}

function memoEpochFor(mode: BxlComputeMemoizationMode): number | null {
  if (mode === false) return null;
  if (mode === 'microtask') {
    scheduleMicrotaskCycleBump();
  }
  return bxlComputeCycle;
}

function objectMemoKey(value: unknown): object | null {
  return value !== null &&
    (typeof value === 'object' || typeof value === 'function')
    ? (value as object)
    : null;
}

/**
 * Factory that compiles a BXL expression into a function bound to
 * `this` (the value of `.` at evaluation time). The returned
 * `computeViaBxl` is shaped for Boxel's `computeVia` contract — call
 * it via `compute.call(card)` (or let the realm runtime do the
 * binding inside `@field decorator { computeVia: bxl(...) }`).
 *
 * `input` may be:
 * - a plain string — readable BXL syntax, compiled before evaluation.
 * - `` jq`…` `` — plain jq; readable-syntax compilation is skipped.
 * - `` fx`…` `` — Excel-like readable BXL; identical to a plain
 *   string today, explicit at the call site for cross-tag clarity.
 *
 * Beyond plain `evaluateBxl`, the factory adds six behaviors that
 * Boxel realms need:
 * 1. **Prepare-once evaluation** — parse/compile happens when the
 *    compute function is constructed, not on every field access.
 * 2. **Derive-profile validation** — the source must be deterministic
 *    record-local computation before a compute function is returned.
 * 3. **Cycle-guarded lazy materialization** — the card graph reaches jq
 *    through a lazy view that materializes fields as the program touches
 *    them; re-entering a card already on the traversal path (card graphs
 *    are legitimately cyclic — jq's data model is not) yields a bounded
 *    `{ id }` reference instead of recursing, mirroring the platform's
 *    `queryableValue`. The README's "Linked cards, cycles, and bounded
 *    references" section documents the semantics.
 * 4. **Excel-error catch** — a thrown `#N/A`, `#DIV/0!`, `#VALUE!`,
 *    etc. is captured at the boundary and surfaced as `null` so the
 *    indexer doesn't tear down the card mid-render.
 * 5. **`as: SomeFieldDef`** — the raw output is materialized as an
 *    instance of the given class via {@link BxlOptions.as}.
 * 6. **Tag-aware `readableSyntax` default** — `jq` tag → false,
 *    everything else → true. Explicit `options.readableSyntax` always
 *    wins.
 *
 * @example
 * ```ts
 * @field statusPanel = contains(RegularStatusField, {
 *   computeVia: bxl(
 *     jq`if .severity == "Critical" then { label: "ICU CARE", tone: "red" } else { label: "Stable", tone: "blue" } end`,
 *     { as: IcuStatusField },
 *   ),
 * });
 * ```
 *
 * `bxl` is also a tag: `` bxl`Subtotal * 2` `` is the same formula as
 * `` bxl(fx`Subtotal * 2`) `` with no options. Its interpolations are
 * typed `never`, so a JavaScript `${…}` fails type checking, and one
 * that reaches it at runtime throws; BXL's own `\(…)` interpolation is
 * kept verbatim. Use the call form for `jq` or `{ as }`.
 *
 * Aliased as {@link expression} and {@link expr} — pick whichever
 * reads best at the call site.
 */
export function bxl(
  strings: TemplateStringsArray,
  ...values: never[]
): BxlComputeFunction;
export function bxl(
  input: string | BxlTaggedSource,
  options?: BxlOptions,
): BxlComputeFunction;
export function bxl(
  input: string | BxlTaggedSource | TemplateStringsArray,
  ...rest: unknown[]
): BxlComputeFunction {
  if (isTemplateStrings(input)) {
    assertNoTagInterpolation(rest);
    return bxl(makeTagged('fx', input, []));
  }
  return computeViaFor(input, (rest[0] as BxlOptions | undefined) ?? {});
}

function assertNoTagInterpolation(values: unknown[]) {
  if (values.length > 0) {
    throw new Error(
      "bxl`…` does not accept JavaScript ${…} interpolation; write the value into the formula, or use BXL's own \\(…) interpolation",
    );
  }
}

function computeViaFor(
  input: string | BxlTaggedSource,
  options: BxlOptions,
  helpers?: Record<string, BxlHelper>,
): BxlComputeFunction {
  const tagged = isTaggedSource(input) ? input : null;
  const source = tagged ? tagged.source : (input as string);
  // Default readable-syntax mode is determined by the tag:
  //   jq`…`           → readableSyntax false (plain jq, no compile step)
  //   fx`…`           → readableSyntax true  (Excel-like BXL syntax)
  //   '…' plain str   → readableSyntax true  (assume BXL readable syntax)
  // Explicit options.readableSyntax always wins.
  const defaultReadable = tagged?.[BXL_MODE] === 'jq' ? false : true;
  const merged: BxlOptions = {
    ...options,
    readableSyntax: options.readableSyntax ?? defaultReadable,
  };
  const nativeOptions = {
    schema: merged.schema,
    readableSyntax: merged.readableSyntax,
    libraries: merged.libraries ?? DEFAULT_BUILTIN_LIBRARIES,
    runtimeLimits: merged.runtimeLimits,
  };
  const parsedNative = helpers
    ? parseWithHelpers(source, helpers, merged)
    : parseNativeJqForRuntime(source, nativeOptions);
  assertComputeViaDeriveProfile(parsedNative, merged);
  if (helpers) {
    // After the derive check, so a helper cycle reports as one rather than
    // as a call to a helper the cycle places later.
    assertCallsInScope(parsedNative, merged);
  }
  const preparedNative = prepareParsedNativeJq(parsedNative, nativeOptions);
  const prepared = preparedBxlFromNative(preparedNative, merged);
  const ShapeClass = options.as;
  const memoize = normalizeMemoizationMode(merged.memoize);
  const memoCache =
    memoize === false
      ? undefined
      : new WeakMap<object, { cycle: number; value: unknown }>();
  const inFlight = new WeakSet<object>();

  const computeViaBxl = function computeViaBxl(this: object) {
    const memoKey = objectMemoKey(this);
    const cycle = memoEpochFor(memoize);
    if (memoCache && memoKey && cycle !== null) {
      const cached = memoCache.get(memoKey);
      if (cached?.cycle === cycle) {
        return cached.value;
      }
    }

    // A structural operation over `.` enumerates every field of the card —
    // including the one this very compute produces, re-entering it through
    // the field's getter with no completed value to serve. That is a
    // spreadsheet circular reference: the in-flight field reads as blank
    // (the same surface as an Excel error) rather than recursing without
    // bound. Mutual cycles across cards break the same way, since each
    // card's compute is in flight while it enumerates the other.
    if (memoKey) {
      if (inFlight.has(memoKey)) {
        return null;
      }
      inFlight.add(memoKey);
    }

    let raw: unknown;
    try {
      // The card graph reaches jq through a lazy, cycle-guarded view:
      // fields materialize as the program touches them, and re-entering
      // a card already on the traversal path yields a bounded `{ id }`
      // reference instead of recursing — card graphs are legitimately
      // cyclic, jq's data model is not. Outputs are unwrapped back to
      // raw values inside the run, so nothing downstream sees the view.
      raw = prepared.evaluate(materializeCardInput(this)).value;
    } catch (error) {
      // Excel-style errors (#N/A, #DIV/0!, #VALUE!, etc.) are first-class
      // values in spreadsheet semantics — they should land in the field,
      // not crash the indexer. The wrapped error message contains the
      // sentinel string ("#N/A", "#DIV/0!", …); return it as-is so a
      // StringField can render it and a NumberField/BooleanField gets
      // null via Boxel's normal coercion.
      if (isExcelErrorMessage(error)) {
        return null;
      }
      throw error;
    } finally {
      if (memoKey) {
        inFlight.delete(memoKey);
      }
    }
    const value = materializeAs(raw, ShapeClass);
    if (memoCache && memoKey && cycle !== null) {
      memoCache.set(memoKey, { cycle, value });
    }
    return value;
  } as BxlComputeFunction;

  Object.defineProperty(computeViaBxl, 'bxl', {
    value: Object.freeze({
      source: prepared.source,
      compiledSource: prepared.compiledSource,
      warnings: prepared.warnings,
      deps: prepared.deps,
      memoize,
      ...(helpers
        ? {
            helpers: Object.freeze(
              Object.fromEntries(
                Object.entries(helpers).map(([key, helper]) => [
                  key,
                  helper.source,
                ]),
              ),
            ),
          }
        : {}),
    } satisfies BxlComputeMetadata),
    enumerable: false,
  });

  return computeViaBxl;
}

/**
 * A BXL helper: an `fx` or `jq` literal that holds exactly one `def`,
 * exported under the def's name so other modules can import it and pass
 * it to {@link bxl.with}.
 *
 * ```ts
 * export const netOf = fx`def netOf(amount; pct): amount - amount * pct / 100;`;
 * ```
 */
export type BxlHelper = BxlTaggedSource;

/** What {@link bxl.with} returns: the `bxl` tag or call, with helpers in scope. */
export interface BxlWithHelpers {
  (strings: TemplateStringsArray, ...values: never[]): BxlComputeFunction;
  (input: BxlTaggedSource, options?: BxlOptions): BxlComputeFunction;
}

/**
 * `bxl.with({ netOf })` returns the `bxl` tag, or the `bxl(fx/jq, { as })`
 * call, with the named helpers in scope:
 *
 * ```ts
 * computeVia: bxl.with({ netOf })`netOf(Subtotal; "Discount Percent")`,
 * computeVia: bxl.with({ netOf })(jq`netOf(.subtotal; 10)`, { as: Money }),
 * ```
 *
 * Only the helpers passed here are in scope: a call to any other name that
 * isn't a builtin fails when the compute function is built. Each key must
 * equal its helper's `def` name. A helper that calls another helper reaches
 * it only when the formula passes both, and the calls between them must not
 * form a cycle. Every helper is checked against the `derive` profile with
 * the formula.
 */
bxl.with = function bxlWith(
  helpers: Record<string, BxlHelper>,
): BxlWithHelpers {
  return function bxlWithHelpers(
    input: BxlTaggedSource | TemplateStringsArray,
    ...rest: unknown[]
  ): BxlComputeFunction {
    if (isTemplateStrings(input)) {
      assertNoTagInterpolation(rest);
      return computeViaFor(makeTagged('fx', input, []), {}, helpers);
    }
    if (!isTaggedSource(input)) {
      throw new Error(
        'bxl.with({ … }) takes a bxl tag or an fx or jq literal, not a plain string',
      );
    }
    return computeViaFor(
      input,
      (rest[0] as BxlOptions | undefined) ?? {},
      helpers,
    );
  } as BxlWithHelpers;
};

// Leading whitespace and `#` comments, then `def name`, then `(` when the
// helper takes parameters.
const HELPER_HEAD =
  /^(?:\s+|#[^\n]*(?:\n|$))*def\s+([A-Za-z_][A-Za-z0-9_]*)\s*(\()?/;

const ROOT_BINDING = /^\s*\. as \$root \|\s*/;

interface PreparedHelper {
  key: string;
  jq: string;
  defines: string;
  calls: Set<string>;
  warnings: ReadableSyntaxWarning[];
}

// Compiles each helper and the formula to jq separately, since a helper and
// the formula that calls it may use different modes, then joins them into
// one program with every helper defined ahead of the helpers and the formula
// that call it. The derive check then runs on that program as it does on a
// `def` written in the formula, which refuses a cycle among the helpers.
function parseWithHelpers(
  source: string,
  helpers: Record<string, BxlHelper>,
  options: BxlOptions,
): ParsedNativeProgram {
  const heads = Object.entries(helpers).map(([key, helper]) => {
    if (!isTaggedSource(helper)) {
      throw new Error(
        `bxl.with: ${key} is not a BXL helper; pass an fx or jq literal that holds one def`,
      );
    }
    const head = HELPER_HEAD.exec(helper.source);
    if (!head) {
      throw new Error(
        `bxl.with: helper ${key} must hold one def, as in fx\`def ${key}(x): …;\``,
      );
    }
    if (head[1] !== key) {
      throw new Error(
        `bxl.with: key ${key} must equal its helper's def name, ${head[1]}; write bxl.with({ ${head[1]}: ${key} }) or export the helper as ${head[1]}`,
      );
    }
    return { key, helper, zeroArity: !head[2] };
  });
  const boundHelpers = heads
    .filter((head) => head.zeroArity)
    .map((head) => head.key);

  // A readable call that names an Excel function in any case is dispatched
  // to it (`sum(a; b)` becomes `SUM([a, b])`), and an fx `def round(x; n)`
  // is spelled `ROUND`. Inline, the readable compiler refuses such a def;
  // across modes nothing would, so the formula would quietly run the builtin
  // or miss the helper. Refuse the name instead.
  const assertNameReachable = (key: string, arity: number) => {
    if (arity === 0) {
      return;
    }
    const args = Array.from({ length: arity }, (_, i) => `a${i}`).join('; ');
    const call = compileReadableSyntax(`${key}(${args})`).source;
    if (call.replace(/\s+/g, '') !== `${key}(${args})`.replace(/\s+/g, '')) {
      throw new Error(
        `bxl.with: helper ${key} shares its name with a builtin, so a readable formula's call ${key}(…) compiles to ${call}; rename the helper`,
      );
    }
  };

  let needsRoot = false;
  const withoutRoot = (jq: string) => {
    if (!ROOT_BINDING.test(jq)) {
      return jq;
    }
    needsRoot = true;
    return jq.replace(ROOT_BINDING, '');
  };

  const prepared = new Map<string, PreparedHelper>();
  for (const { key, helper } of heads) {
    const compiled =
      helper[BXL_MODE] === 'fx'
        ? compileReadableSyntax(helper.source, {
            schema: options.schema,
            boundHelpers,
          })
        : { source: helper.source, warnings: [] };
    const jq = withoutRoot(compiled.source);
    // The newline keeps a trailing `#` comment from swallowing the probe.
    const body = bxlAstProgramFromNativeParsed(
      parseNativeJqForRuntime(`${jq}\n.`, { readableSyntax: false }),
    ).body;
    const next = body?.type === 'def' ? body.next : undefined;
    if (
      body?.type !== 'def' ||
      next?.type !== 'path' ||
      next.root !== 'current' ||
      next.parts.length > 0
    ) {
      throw new Error(
        `bxl.with: helper ${key} must hold exactly one def and nothing else`,
      );
    }
    const arity = body.args.length;
    if (body.name !== `${key}/${arity}`) {
      throw new Error(
        `bxl.with: helper ${key} compiles to def ${body.name}, which shares its name with a builtin; rename the helper`,
      );
    }
    assertNameReachable(key, arity);
    const calls = new Set<string>();
    visitBxlAst(body.body, (node) => {
      if (node.type === 'call') {
        calls.add(`${node.name}/${node.arity}`);
      }
    });
    prepared.set(key, {
      key,
      jq,
      defines: body.name,
      calls,
      warnings: compiled.warnings,
    });
  }

  // jq resolves a call only to a def that comes before it, so each helper
  // goes after the helpers it calls. A back edge is a cycle; the derive
  // check reports it, so the order there doesn't matter.
  const ordered: PreparedHelper[] = [];
  const placed = new Set<string>();
  const visiting = new Set<string>();
  const place = (helper: PreparedHelper) => {
    if (placed.has(helper.key) || visiting.has(helper.key)) {
      return;
    }
    visiting.add(helper.key);
    for (const callee of prepared.values()) {
      if (callee !== helper && helper.calls.has(callee.defines)) {
        place(callee);
      }
    }
    visiting.delete(helper.key);
    placed.add(helper.key);
    ordered.push(helper);
  };
  for (const helper of prepared.values()) {
    place(helper);
  }

  const formula = options.readableSyntax
    ? compileReadableSyntax(source, { schema: options.schema, boundHelpers })
    : { source, warnings: [] };
  const formulaJq = withoutRoot(formula.source);
  // A readable body that reads a root field from inside a pipe binds `$root`
  // at its head; one binding at the head of the joined program serves the
  // helpers and the formula alike, since `.` there is the card.
  const program = [
    ...(needsRoot ? ['. as $root |'] : []),
    ...ordered.map((helper) => helper.jq),
    formulaJq,
  ].join('\n');
  return {
    ...parseNativeJqForRuntime(program, { readableSyntax: false }),
    source,
    readableWarnings: [
      ...ordered.flatMap((helper) => helper.warnings),
      ...formula.warnings,
    ],
  };
}

// Only the helpers passed to `bxl.with` are in scope, so a call that names
// neither a builtin, a lazily loaded builtin, nor a def or parameter in scope
// where it is made fails here, when the compute function is built, rather
// than when a card first reads the field. Scope is jq's: a def's name is
// visible in its own body and after it, and its parameters only in its body.
function assertCallsInScope(parsed: ParsedNativeProgram, options: BxlOptions) {
  const registry = resolveBuiltinRegistry(
    options.libraries ?? DEFAULT_BUILTIN_LIBRARIES,
  );
  const isBuiltin = (name: string) =>
    name in registry.jq ||
    name in registry.native ||
    LAZY_BUILTIN_FILTER_SETS.some((filters) => filters.has(name));
  const problems: string[] = [];
  const visit = (node: BxlAstNode, scope: ReadonlySet<string>) => {
    if (node.type === 'def') {
      const named = new Set(scope).add(node.name);
      const inBody = new Set(named);
      for (const arg of node.args) {
        if (arg.type === 'filter') {
          inBody.add(arg.name);
        }
      }
      visit(node.body, inBody);
      if (node.next) {
        visit(node.next, named);
      }
      return;
    }
    if (node.type === 'call') {
      const name = `${node.name}/${node.arity}`;
      if (!scope.has(name) && !isBuiltin(name)) {
        problems.push(
          unknownCallMessage(node.name, node.arity, scope, registry),
        );
      }
    }
    for (const child of bxlAstChildNodes(node)) {
      visit(child, scope);
    }
  };
  const body = bxlAstProgramFromNativeParsed(parsed).body;
  if (body) {
    visit(body, new Set());
  }
  if (problems.length > 0) {
    throw new Error([...new Set(problems)].join('\n'));
  }
}

function unknownCallMessage(
  name: string,
  arity: number,
  scope: ReadonlySet<string>,
  registry: { jq: object; native: object },
): string {
  const aritiesIn = (names: Iterable<string>) => [
    ...new Set(
      [...names]
        .filter((defined) => defined.startsWith(`${name}/`))
        .map((defined) => defined.slice(name.length + 1)),
    ),
  ];
  const helperArities = aritiesIn(scope);
  if (helperArities.length > 0) {
    return `bxl.with: ${name} takes ${helperArities.join(' or ')} arguments, but a call passes ${arity}; separate a helper's arguments with ";"`;
  }
  const builtinArities = aritiesIn([
    ...Object.keys(registry.jq),
    ...Object.keys(registry.native),
  ]);
  if (builtinArities.length > 0) {
    return `bxl.with: the builtin ${name} takes ${builtinArities.join(' or ')} arguments, but a call passes ${arity}`;
  }
  return `bxl.with: ${name}/${arity} is not a builtin or a helper in scope; only the helpers passed to bxl.with are, as in bxl.with({ ${name} })`;
}

const EXCEL_ERROR_SENTINELS = new Set([
  '#NULL!',
  '#DIV/0!',
  '#VALUE!',
  '#REF!',
  '#NAME?',
  '#NUM!',
  '#N/A',
  '#ERROR!',
  '#GETTING_DATA',
]);

function isExcelErrorMessage(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const message = (error as { message?: unknown }).message;
  if (typeof message !== 'string') return false;
  // The depth-cap error embeds user property names in its path, and a
  // property named after a sentinel must not demote that fail-fast error
  // to a blank field.
  if (message.includes('BXL input materialization exceeded')) {
    return false;
  }
  // Native dialect errors wrap the Excel sentinel as their message; the
  // sentinel may appear alone or with surrounding context.
  return Array.from(EXCEL_ERROR_SENTINELS).some((sentinel) =>
    message.includes(sentinel),
  );
}

/**
 * Alias of {@link bxl}. Reads more naturally than `bxl(...)` inside
 * Boxel `@field` decorators where the surrounding code talks about
 * "expressions".
 *
 * @example
 * ```ts
 * @field total = contains(NumberField, {
 *   computeVia: expression('ROUND(.subtotal * (1 + .taxRate), 2)'),
 * });
 * ```
 */
export const expression: (
  input: string | BxlTaggedSource,
  options?: BxlOptions,
) => BxlComputeFunction = bxl;
/** Shorthand alias of {@link bxl}. */
export const expr: typeof expression = bxl;

/**
 * Tagged template marking the expression as plain jq. Two purposes:
 *
 * 1. Tells {@link bxl} / {@link expression} to skip readable-syntax
 *    compilation and hand the source straight to the jq parser.
 * 2. Backticks preserve `\(...)` interpolation verbatim — a regular
 *    JS string literal silently drops the backslash before `(`, and
 *    the runtime never sees the interpolation.
 *
 * Reach for `` jq`…` `` when the expression uses `\(...)` or any
 * character JS string-escaping would mangle. Plain prose paths stay
 * simple as a string:
 *
 * @example
 * ```ts
 * expression(jq`"\(.bpSystolic)/\(.bpDiastolic)"`)        // ✓
 * expression('"\(.bpSystolic)/\(.bpDiastolic)"')          // ✗ — backslashes stripped
 * expression('.firstName + " " + .lastName')              // ✓ — no escape needed
 * ```
 */
export function jq(
  strings: TemplateStringsArray,
  ...values: unknown[]
): BxlTaggedSource {
  return makeTagged('jq', strings, values);
}

/**
 * Tagged template marking the expression as Excel-like readable BXL
 * syntax. Identical to passing a plain string today (the readable-
 * syntax compiler runs in both cases), but the `fx` tag is explicit
 * at the call site — useful when a file mixes `jq` and `fx` sources
 * and you want the casing/PascalCase intent to be obvious.
 *
 * The name mirrors a spreadsheet's `fx` button.
 *
 * @example
 * ```ts
 * expression(fx`ROUND(Salary / 2080, 2)`)
 * expression(fx`PatientId & " — " & FirstName & " " & LastName`)
 * ```
 */
export function fx(
  strings: TemplateStringsArray,
  ...values: unknown[]
): BxlTaggedSource {
  return makeTagged('fx', strings, values);
}
