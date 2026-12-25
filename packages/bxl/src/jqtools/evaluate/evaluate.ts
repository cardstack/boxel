import type {
  DefAst,
  DestructuringAst,
  ExpressionAst,
  ForeachAst,
  NormalBinaryOperator,
  ProgAst,
  RuntimeAnnotatedExpressionAst,
} from '../parser/AST.ts';
import {
  applyNormalBinaryOperator,
  evaluateAlternativeOperator,
  evaluateArithmeticUpdateAssignment,
  evaluateBooleanOperator,
  evaluateNormalBinaryOperator,
  evaluateSimpleAssignment,
} from './applyBinary.ts';
import type {
  EvaluateInput,
  EvaluateOutput,
  Item,
  ItemIterator,
  Path,
} from './utils/utils.ts';
import {
  access,
  collectValues,
  createItem,
  createSliceAccessor,
  deepClone,
  delPaths,
  generateItems,
  generatePaths,
  generateValues,
  isAtom,
  isTrue,
  recursiveDescent,
  relativizePath,
  single,
  Type,
  typeIsOneOf,
  typeOf,
  ownValue,
} from './utils/utils.ts';
import { generateObjects } from './generateObjects.ts';
import { generateCombinations } from './generateCombinations.ts';
import { JqEvaluateError, JqValueError } from '../errors.ts';
import { applyFormat } from './applyFormat.ts';
import { Parser } from '../parser/Parser.ts';
import type { NativeFilter } from './filters/lib/nativeFilter.ts';
import {
  getBareNativeFilter,
  isNativeFilter,
  takesFilterArguments,
  type BareNativeFilter,
  type ClosureNativeFilter,
  type FilterArgument,
} from './filters/lib/nativeFilter.ts';
import {
  cannotSliceError,
  notDefinedError,
  notImplementedError,
} from './evaluateErrors.ts';
import { setPath } from './utils/setPath.ts';
import {
  BinaryOperatorType,
  isBinaryOperatorType,
} from './utils/binaryOperator.ts';
import { getPath } from './utils/getPath.ts';
import { UNCOUNTED_DEF } from './filters/lib/parseBuiltinJqFilters.ts';
import type { ResolvedBuiltinRegistry } from './filters/registry.ts';
import { resolveCoreRegistry } from './filters/registry.ts';
import {
  chargeCreated,
  chargeStringScan,
  checkRuntimeBudget,
  enterCall,
  exitCall,
  isRuntimeAbort,
} from './runtimeState.ts';
import type { UndefinedReads } from './undefinedReads.ts';

interface Var<T = any> {
  scope: Environment | null;
  value: T;
  // As on `Item`.
  fromUndefined?: boolean;
}

function* chargeEach<T>(values: Iterable<T>): IterableIterator<T> {
  for (const value of values) yield chargeCreated(value);
}

function cannotIterateError(value: any) {
  const preview = isAtom(value) ? ` "${value}"` : '';
  return new JqEvaluateError(`${typeOf(value)}${preview} is not iterable`);
}

function invalidSliceIndicesError() {
  return new JqEvaluateError('Array slice indices must be numbers');
}

class BreakError extends JqEvaluateError {
  readonly value: string;

  constructor(value: string) {
    super(`Label ${value} is not defined`);
    this.value = value;
  }
}

function accessStaticStringPath(value: unknown, path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (current === null) {
      continue;
    }
    if (typeof current === 'object' && !Array.isArray(current)) {
      current = ownValue(current, key);
      continue;
    }
    current = access(current, key);
  }
  return current;
}

function appendStaticPath(base: Item['path'], path: string[]): Item['path'] {
  return base.length === 0 ? path : [...base, ...path];
}

function hasSingleOutput(
  ast: ExpressionAst | undefined,
): ast is RuntimeAnnotatedExpressionAst {
  return Boolean(
    (ast as RuntimeAnnotatedExpressionAst | undefined)?.singleOutput,
  );
}

function isNormalBinaryOperator(op: string): op is NormalBinaryOperator {
  switch (op) {
    case '==':
    case '!=':
    case '<':
    case '>':
    case '<=':
    case '>=':
    case '+':
    case '-':
    case '*':
    case '/':
    case '%':
      return true;
    default:
      return false;
  }
}

/**
 * Evaluate with jq's core builtins only. BXL's evaluator entry points
 * (see src/bxl/bridge/) pass a BXL_REGISTRY-resolved registry via
 * `evaluateWithRegistry` to enable Excel formula libraries.
 */
export function* evaluate(ast: ProgAst, input: EvaluateInput): EvaluateOutput {
  const env = new Environment(null, resolveCoreRegistry());
  yield* generateValues(env.evaluate(ast.expr, generateItems(input)));
}

export function* evaluateWithRegistry(
  ast: ProgAst,
  input: EvaluateInput,
  registry: ResolvedBuiltinRegistry,
  undefinedReads?: UndefinedReads,
): EvaluateOutput {
  const env = new Environment(null, registry, undefinedReads);
  for (const item of env.evaluate(ast.expr, generateItems(input))) {
    undefinedReads?.returned(item);
    yield item.value;
  }
}

/**
 * Evaluate an AST while retaining jq's concrete result paths.
 *
 * Most runtime callers only need values, so `evaluateWithRegistry` deliberately
 * strips the internal Item wrapper. Mutation planning is different: it must
 * authorize and persist the exact locations selected by the source program.
 * Keeping this as an internal evaluator seam lets the mutation planner reuse
 * jq's selector implementation without reconstructing paths from a JSON diff.
 */
export function* evaluateItemsWithRegistry(
  ast: ProgAst | ExpressionAst,
  input: ItemIterator | Item[],
  registry: ResolvedBuiltinRegistry,
): ItemIterator {
  const env = new Environment(null, registry);
  const expression = ast.type === 'root' ? ast.expr : ast;
  yield* env.evaluate(
    expression,
    Array.isArray(input) ? input[Symbol.iterator]() : input,
  );
}

// A jq function call's outputs, counted against `maxDepth` only while its body
// runs: each `next()` is one level deeper on the JavaScript stack, and a call
// suspended between lazy outputs holds no stack, so it doesn't count.
class CallDepthIterator implements ItemIterator {
  private readonly inner: ItemIterator;

  constructor(inner: ItemIterator) {
    this.inner = inner;
  }

  next(): IteratorResult<Item> {
    enterCall();
    try {
      return this.inner.next();
    } finally {
      exitCall();
    }
  }

  return(value?: unknown): IteratorResult<Item> {
    return this.inner.return?.(value) ?? { done: true, value };
  }

  [Symbol.iterator](): ItemIterator {
    return this;
  }
}

class Environment {
  private readonly vars: Record<string, Var>;
  private parent: Environment | null;
  private readonly builtins: ResolvedBuiltinRegistry;
  private readonly undefinedReads: UndefinedReads | undefined;

  constructor(
    parent: Environment | null = null,
    builtins: ResolvedBuiltinRegistry = parent?.builtins ??
      resolveCoreRegistry(),
    undefinedReads: UndefinedReads | undefined = parent?.undefinedReads,
  ) {
    this.parent = parent;
    this.builtins = builtins;
    this.undefinedReads = undefinedReads;
    this.vars = Object.create(this.parent ? this.parent.vars : null);
  }

  extend() {
    return new Environment(this, this.builtins);
  }

  // The item a variable gives, or a `null` written in the formula.
  private boundItem(value: any, fromUndefined?: boolean): Item {
    const item: Item = createItem(value);
    if (this.undefinedReads && fromUndefined) {
      item.fromUndefined = true;
    }
    return item;
  }

  private readStaticPath(item: Item, path: string[]): Item {
    return this.undefinedReads
      ? this.undefinedReads.readPath(item, path)
      : createItem(
          accessStaticStringPath(item.value, path),
          appendStaticPath(item.path, path),
        );
  }

  // `value`, which `container` holds at `key`.
  private heldItem(container: any, path: Path, key: any, value: any): Item {
    const item: Item = createItem(value, [...path, key]);
    if (
      this.undefinedReads &&
      value == null &&
      this.undefinedReads.isUndefined(container, key)
    ) {
      item.fromUndefined = true;
    }
    return item;
  }

  private readIndex(target: Item, index: any): Item {
    return this.heldItem(
      target.value,
      target.path,
      index,
      access(target.value, index),
    );
  }

  private readVar(name: string): Item {
    const { value, fromUndefined } = this.getVar(name);
    return this.boundItem(value, fromUndefined);
  }

  // A builtin's result, given the arguments it was called with.
  private callResult(name: string, args: Item[], value: any): Item {
    return this.undefinedReads
      ? this.undefinedReads.called(name, args, value)
      : createItem(value);
  }

  getVar(name: string): Var {
    if (name in this.vars) return this.vars[name];
    if (name in this.builtins.jq)
      return { scope: null, value: this.builtins.jq[name] };
    if (name in this.builtins.native)
      return { scope: null, value: this.builtins.native[name] };
    throw notDefinedError(name);
  }

  setVar(
    name: string,
    value: any,
    scope: Environment = this,
    fromUndefined?: boolean,
  ) {
    this.vars[name] = fromUndefined
      ? { scope, value, fromUndefined }
      : { scope, value };
  }

  getVarValue(name: string) {
    return this.getVar(name).value;
  }

  evaluateSingle(ast: RuntimeAnnotatedExpressionAst, item: Item): Item {
    switch (ast.type) {
      case 'identity':
        return item;
      case 'num':
      case 'bool':
      case 'null':
        return this.boundItem(ast.value, ast.type === 'null');
      case 'str':
        if (!ast.interpolated) {
          return createItem(ast.value);
        }
        break;
      case 'format':
        return createItem(applyFormat(ast, item.value));
      case 'var':
        return this.readVar(ast.name);
      case 'index':
        if (ast.staticPath) {
          return this.readStaticPath(item, ast.staticPath);
        }
        if (hasSingleOutput(ast.expr)) {
          const target = this.evaluateSingle(ast.expr, item);
          if (typeof ast.index === 'string') {
            return this.readIndex(target, ast.index);
          }
          if (hasSingleOutput(ast.index)) {
            const index = this.evaluateSingle(ast.index, item);
            return this.readIndex(target, index.value);
          }
        }
        break;
      case 'unary':
        if (ast.operator === '-' && hasSingleOutput(ast.expr)) {
          return createItem(-this.evaluateSingle(ast.expr, item).value);
        }
        break;
      case 'binary':
        if (
          isNormalBinaryOperator(ast.operator) &&
          hasSingleOutput(ast.left) &&
          hasSingleOutput(ast.right)
        ) {
          const right = this.evaluateSingle(ast.right, item);
          const left = this.evaluateSingle(ast.left, item);
          return createItem(
            applyNormalBinaryOperator(ast.operator, left.value, right.value),
          );
        }
        break;
    }

    throw new Error(
      `Cannot evaluate ${ast.type} as a single-output expression`,
    );
  }

  evaluateFilterArg(arg: ExpressionAst, rootItem: Item): Item[] {
    return hasSingleOutput(arg)
      ? [this.evaluateSingle(arg, rootItem)]
      : Array.from(this.evaluate(arg, single(rootItem)));
  }

  *evaluateNativeFilterCall(
    nativeFilter: NativeFilter,
    ast: Extract<ExpressionAst, { type: 'filter' }>,
    arity: number,
    item: Item,
  ): ItemIterator {
    if (takesFilterArguments(nativeFilter)) {
      const args: FilterArgument[] = ast.args
        .slice(0, arity)
        .map((arg) => (input: Item) => this.evaluate(arg, single(input)));
      const closureFilter = nativeFilter as unknown as ClosureNativeFilter;
      for (const nativeItem of closureFilter(item, ...args)) {
        checkRuntimeBudget();
        chargeCreated(nativeItem.value);
        yield nativeItem;
      }
      return;
    }

    const bareFilter = getBareNativeFilter(nativeFilter);
    if (bareFilter) {
      yield* this.evaluateBareNativeFilterCall(bareFilter, ast, arity, item);
      return;
    }

    if (arity === 0) {
      chargeStringScan(item.value);
      for (const nativeItem of nativeFilter(item)) {
        checkRuntimeBudget();
        chargeCreated(nativeItem.value);
        yield nativeItem;
      }
      return;
    }

    const rootItem = this.boundItem(item.value, item.fromUndefined);

    if (arity === 1) {
      const arg0 = this.evaluateFilterArg(ast.args[0], rootItem);
      for (const a0 of arg0) {
        checkRuntimeBudget();
        chargeStringScan(item.value);
        chargeStringScan(a0.value);
        for (const nativeItem of nativeFilter(item, a0)) {
          checkRuntimeBudget();
          chargeCreated(nativeItem.value);
          yield nativeItem;
        }
      }
      return;
    }

    if (arity === 2) {
      const arg0 = this.evaluateFilterArg(ast.args[0], rootItem);
      const arg1 = this.evaluateFilterArg(ast.args[1], rootItem);
      for (const a0 of arg0) {
        for (const a1 of arg1) {
          checkRuntimeBudget();
          chargeStringScan(item.value);
          chargeStringScan(a0.value);
          chargeStringScan(a1.value);
          for (const nativeItem of nativeFilter(item, a0, a1)) {
            checkRuntimeBudget();
            chargeCreated(nativeItem.value);
            yield nativeItem;
          }
        }
      }
      return;
    }

    const argSets: any[][] = [];
    for (let i = 0; i < arity; i++) {
      const argExprAst = ast.args[i];
      argSets.push(this.evaluateFilterArg(argExprAst, rootItem));
    }
    for (const combination of generateCombinations(argSets)) {
      checkRuntimeBudget();
      chargeStringScan(item.value);
      for (const arg of combination) chargeStringScan(arg.value);
      for (const nativeItem of nativeFilter(item, ...combination)) {
        checkRuntimeBudget();
        chargeCreated(nativeItem.value);
        yield nativeItem;
      }
    }
  }

  *evaluateBareNativeFilterCall(
    bareFilter: BareNativeFilter,
    ast: Extract<ExpressionAst, { type: 'filter' }>,
    arity: number,
    item: Item,
  ): ItemIterator {
    if (arity === 0) {
      chargeStringScan(item.value);
      for (const value of bareFilter(item.value)) {
        checkRuntimeBudget();
        yield createItem(chargeCreated(value));
      }
      return;
    }

    const rootItem = this.boundItem(item.value, item.fromUndefined);

    if (arity === 1) {
      const arg0 = this.evaluateFilterArg(ast.args[0], rootItem);
      for (const a0 of arg0) {
        checkRuntimeBudget();
        chargeStringScan(item.value);
        chargeStringScan(a0.value);
        for (const value of bareFilter(item.value, a0.value)) {
          checkRuntimeBudget();
          yield this.callResult(ast.name, [a0], chargeCreated(value));
        }
      }
      return;
    }

    if (arity === 2) {
      const arg0 = this.evaluateFilterArg(ast.args[0], rootItem);
      const arg1 = this.evaluateFilterArg(ast.args[1], rootItem);
      for (const a0 of arg0) {
        for (const a1 of arg1) {
          checkRuntimeBudget();
          chargeStringScan(item.value);
          chargeStringScan(a0.value);
          chargeStringScan(a1.value);
          for (const value of bareFilter(item.value, a0.value, a1.value)) {
            checkRuntimeBudget();
            yield this.callResult(ast.name, [a0, a1], chargeCreated(value));
          }
        }
      }
      return;
    }

    const argSets: Item[][] = [];
    for (let i = 0; i < arity; i++) {
      const argExprAst = ast.args[i];
      argSets.push(this.evaluateFilterArg(argExprAst, rootItem));
    }
    for (const combination of generateCombinations(argSets)) {
      checkRuntimeBudget();
      chargeStringScan(item.value);
      for (const arg of combination) chargeStringScan(arg.value);
      for (const value of bareFilter(
        item.value,
        ...combination.map((arg) => arg.value),
      )) {
        checkRuntimeBudget();
        yield this.callResult(ast.name, combination, chargeCreated(value));
      }
    }
  }

  *evaluateForeach(
    ast: ForeachAst,
    input: ItemIterator,
    reduceMode = false,
  ): ItemIterator {
    for (const inputItem of input) {
      checkRuntimeBudget();
      let first = true;
      const memorizedStepItems: Item[] = [];
      for (const initialValue of this.evaluate(ast.init, single(inputItem))) {
        checkRuntimeBudget();
        let res = initialValue;
        const stepItems = first
          ? this.evaluate(ast.expr, single(inputItem))
          : memorizedStepItems;
        for (const stepItem of stepItems) {
          checkRuntimeBudget();
          const scope = this.extend();
          scope.setVar(ast.var, stepItem.value, scope, stepItem.fromUndefined);
          let empty = true;
          for (const update of scope.evaluate(ast.update, single(res))) {
            checkRuntimeBudget();
            empty = false;
            res = update;
            if (!reduceMode) {
              if (ast.extract) {
                yield* scope.evaluate(ast.extract, single(update));
              } else {
                yield update;
              }
            }
          }
          if (empty) res = createItem(null);

          if (first) memorizedStepItems.push(stepItem);
        }
        first = false;
        if (reduceMode) yield res;
      }
    }
  }

  *evaluate(ast: ExpressionAst | undefined, input: ItemIterator): ItemIterator {
    checkRuntimeBudget();
    if (ast === undefined) {
      yield* input;
      return;
    }

    switch (ast.type) {
      case 'identity':
        yield* input;
        break;
      case 'binary':
        if (ast.type === 'binary' && ast.operator === '|') {
          yield* this.evaluate(ast.right, this.evaluate(ast.left, input));
          break;
        }
        if (
          isNormalBinaryOperator(ast.operator) &&
          hasSingleOutput(ast.left) &&
          hasSingleOutput(ast.right)
        ) {
          for (const item of input) {
            checkRuntimeBudget();
            const right = this.evaluateSingle(ast.right, item);
            const left = this.evaluateSingle(ast.left, item);
            const value = applyNormalBinaryOperator(
              ast.operator,
              left.value,
              right.value,
            );
            this.undefinedReads?.joined(left.value, right.value, value);
            yield createItem(value);
          }
          break;
        }
        for (const item of input) {
          checkRuntimeBudget();
          const left = this.evaluate(ast.left, single(item));
          const right = this.evaluate(ast.right, single(item));
          if (isBinaryOperatorType(ast.operator, BinaryOperatorType.comma)) {
            yield* left;
            yield* right;
          } else if (
            isBinaryOperatorType(ast.operator, BinaryOperatorType.normal)
          ) {
            yield* evaluateNormalBinaryOperator(
              ast.operator,
              left,
              right,
              this.undefinedReads,
            );
          } else if (
            isBinaryOperatorType(ast.operator, BinaryOperatorType.boolean)
          ) {
            yield* evaluateBooleanOperator(ast.operator, left, right);
          } else if (
            isBinaryOperatorType(ast.operator, BinaryOperatorType.alternative)
          ) {
            yield* evaluateAlternativeOperator(left, right);
          } else if (
            isBinaryOperatorType(ast.operator, BinaryOperatorType.assignment)
          ) {
            if (ast.operator === '|=') {
              // jq 1.7.1's `_modify`: each path is updated in turn from the
              // value so far, and a path whose update yields nothing is
              // deleted once every path has been visited, so deleting one
              // array element doesn't shift the paths still to come.
              let out = item.value;
              const deletions: Path[] = [];
              for (const path of generatePaths(left)) {
                const relativePath = relativizePath(path, item.path);
                let updated = false;
                for (const valItem of this.evaluate(
                  ast.right,
                  single(createItem(getPath(out, relativePath))),
                )) {
                  out = setPath(out, relativePath, deepClone(valItem.value));
                  updated = true;
                  break;
                }
                if (!updated) deletions.push(relativePath);
              }
              yield createItem(
                deletions.length > 0 ? delPaths(out, deletions) : out,
              );
            } else if (ast.operator === '=') {
              yield* evaluateSimpleAssignment(item, left, right);
            } else {
              yield* evaluateArithmeticUpdateAssignment(
                ast.operator,
                item,
                left,
                right,
              );
            }
          } else {
            throw new JqEvaluateError(`Unexpected operator ${ast.operator}`);
          }
        }
        break;
      case 'def': {
        const scope = this.extend();
        scope.setVar(ast.name, ast);
        yield* scope.evaluate(ast.next, input);
        break;
      }
      case 'str':
        for (const inputItem of input) {
          checkRuntimeBudget();
          if (ast.interpolated) {
            const parts = ast.parts
              .map((part) =>
                typeof part === 'string'
                  ? [part]
                  : Array.from(this.evaluate(part, single(inputItem))).map(
                      (item) => applyFormat(ast.format, item.value),
                    ),
              )
              .reverse();
            for (const combination of generateCombinations(parts)) {
              checkRuntimeBudget();
              yield createItem(chargeCreated(combination.reverse().join('')));
            }
          } else {
            yield createItem(ast.value);
          }
        }
        break;
      case 'num':
      case 'bool':
      case 'null':
        for (const _item of input) {
          checkRuntimeBudget();
          yield this.boundItem(ast.value, ast.type === 'null');
        }
        break;
      case 'format':
        for (const item of input) {
          checkRuntimeBudget();
          yield createItem(chargeCreated(applyFormat(ast, item.value)));
        }
        break;
      case 'filter':
        for (const item of input) {
          checkRuntimeBudget();
          const arity = ast.arity ?? Parser.getFilterArity(ast.name);
          const resolvedNative = ast.resolvedNative as NativeFilter | undefined;

          if (resolvedNative) {
            yield* this.evaluateNativeFilterCall(
              resolvedNative,
              ast,
              arity,
              item,
            );
          } else {
            const def: Var<DefAst | NativeFilter> = ast.resolvedJq
              ? { scope: null, value: ast.resolvedJq }
              : this.getVar(ast.name);
            if (isNativeFilter(def.value)) {
              yield* this.evaluateNativeFilterCall(def.value, ast, arity, item);
              continue;
            }
            const argSets: ([ExpressionAst] | any[])[] = [];
            for (let i = 0; i < arity; i++) {
              const argDefAst = def.value.args[i];
              const argExprAst = ast.args[i];
              switch (argDefAst.type) {
                case 'varArg':
                  argSets.push(
                    Array.from(this.evaluate(argExprAst, single(item))),
                  );
                  break;
                case 'filterArg': {
                  const def: DefAst & { [UNCOUNTED_DEF]: true } = {
                    type: 'def',
                    name: argDefAst.name,
                    args: [],
                    body: argExprAst,
                    [UNCOUNTED_DEF]: true,
                  };
                  argSets.push([def]);
                  break;
                }
              }
            }
            for (const combination of generateCombinations(argSets)) {
              checkRuntimeBudget();
              const scope =
                def.scope?.extend() ??
                new Environment(null, this.builtins, this.undefinedReads);
              for (let i = 0; i < arity; i++) {
                const argDefAst = def.value.args[i];
                if (argDefAst.type === 'varArg') {
                  const { value, fromUndefined }: Item = combination[i];
                  scope.setVar(argDefAst.name, value, this, fromUndefined);
                } else {
                  scope.setVar(argDefAst.name, combination[i], this);
                }
              }
              const body = scope.evaluate(def.value.body, single(item));
              yield* (def.value as { [UNCOUNTED_DEF]?: true })[UNCOUNTED_DEF]
                ? body
                : new CallDepthIterator(body);
            }
          }
        }
        break;
      case 'if': {
        // Lazy, as jq is: each output of a condition picks its branch before
        // the condition produces the next one, and a branch yields each value
        // as it comes, so `., break $out` emits `.` before it breaks. `elif`
        // is an `if` nested in the `else`.
        const branches = [
          { cond: ast.cond, then: ast.then },
          ...(ast.elifs ?? []),
        ];
        // A missing `else` means `else .`, as in jq 1.7 and later.
        const otherwise: ExpressionAst = ast.else ?? { type: 'identity' };
        const evaluateBranch = function* (
          env: Environment,
          i: number,
          item: Item,
        ): ItemIterator {
          if (i >= branches.length) {
            yield* env.evaluate(otherwise, single(item));
            return;
          }
          for (const cond of env.evaluate(branches[i].cond, single(item))) {
            checkRuntimeBudget();
            if (isTrue(cond.value)) {
              yield* env.evaluate(branches[i].then, single(item));
            } else {
              yield* evaluateBranch(env, i + 1, item);
            }
          }
        };
        for (const item of input) {
          checkRuntimeBudget();
          yield* evaluateBranch(this, 0, item);
        }
        break;
      }
      case 'try':
        for (const item of input) {
          checkRuntimeBudget();
          try {
            for (const val of this.evaluate(ast.body, single(item))) {
              checkRuntimeBudget();
              yield val;
            }
          } catch (e: any) {
            if (e instanceof BreakError || isRuntimeAbort(e)) throw e;
            if (ast.catch) {
              const caught = e instanceof JqValueError ? e.value : e.message;
              yield* this.evaluate(ast.catch, single(createItem(caught)));
            }
          }
        }
        break;
      case 'reduce':
        yield* this.evaluateForeach({ ...ast, type: 'foreach' }, input, true);
        break;
      case 'var':
        for (const _item of input) {
          checkRuntimeBudget();
          yield this.readVar(ast.name);
        }
        break;
      case 'varDeclaration':
        for (const item of input) {
          checkRuntimeBudget();
          for (const val of this.evaluate(ast.expr, single(item))) {
            checkRuntimeBudget();
            const allVarNames = new Set(
              Environment.extractVariableNames(ast.destructuring),
            );
            for (let i = 0; i < ast.destructuring.length; i++) {
              const destructuring = ast.destructuring[i];
              try {
                for (const vars of this.destructure(val, destructuring)) {
                  checkRuntimeBudget();
                  const scope = this.extend();
                  for (const varName of allVarNames) {
                    scope.setVar(varName, null);
                  }
                  for (const [varName, held] of Object.entries(vars)) {
                    scope.setVar(
                      varName,
                      held.value,
                      scope,
                      held.fromUndefined,
                    );
                  }
                  yield* scope.evaluate(ast.next, single(item));
                }
                break;
              } catch (e) {
                if (isRuntimeAbort(e) || i + 1 >= ast.destructuring.length) {
                  throw e;
                }
              }
            }
          }
        }
        break;
      case 'foreach':
        yield* this.evaluateForeach(ast, input);
        break;
      case 'label':
        try {
          yield* this.evaluate(ast.next, input);
        } catch (e) {
          if (e instanceof BreakError) {
            if (e.value !== ast.value) throw e;
            break;
          } else {
            throw e;
          }
        }
        break;
      case 'break':
        throw new BreakError(ast.value);
      case 'unary': {
        const { operator, type } = ast;
        if (ast.operator === '-') {
          for (const item of input) {
            checkRuntimeBudget();
            for (const val of this.evaluate(ast.expr, single(item))) {
              checkRuntimeBudget();
              yield createItem(-val.value);
            }
          }
          break;
        }

        throw notImplementedError(`${type}:${operator}`);
      }
      case 'index':
        if (ast.staticPath) {
          for (const item of input) {
            checkRuntimeBudget();
            yield this.readStaticPath(item, ast.staticPath);
          }
          break;
        }
        for (const item of input) {
          checkRuntimeBudget();
          for (const val of this.evaluate(ast.expr, single(item))) {
            checkRuntimeBudget();
            if (typeof ast.index === 'string') {
              yield this.readIndex(val, ast.index);
            } else {
              for (const index of this.evaluate(ast.index, single(item))) {
                checkRuntimeBudget();
                yield this.readIndex(val, index.value);
              }
            }
          }
        }
        break;
      case 'slice':
        for (const item of input) {
          checkRuntimeBudget();
          const fromItems = ast.from
            ? Array.from(this.evaluate(ast.from, single(item)))
            : [undefined];
          const toItems = ast.to
            ? Array.from(this.evaluate(ast.to, single(item)))
            : [undefined];
          for (const val of this.evaluate(ast.expr, single(item))) {
            checkRuntimeBudget();
            if (!typeIsOneOf(val.value, Type.array, Type.string, Type.null)) {
              throw cannotSliceError(val.value);
            }
            for (const from of fromItems) {
              checkRuntimeBudget();
              if (from !== undefined && typeOf(from.value) !== Type.number) {
                throw invalidSliceIndicesError();
              }
              for (const to of toItems) {
                checkRuntimeBudget();
                if (to !== undefined && typeOf(to.value) !== Type.number) {
                  throw invalidSliceIndicesError();
                }
                // A fractional bound widens the slice, as in jq: the start
                // rounds down and the end rounds up.
                const accessor = createSliceAccessor(
                  from === undefined || from.value === null
                    ? null
                    : Math.floor(from.value),
                  to === undefined || to.value === null
                    ? null
                    : Math.ceil(to.value),
                );
                yield createItem(access(val.value, accessor), [
                  ...val.path,
                  accessor,
                ]);
              }
            }
          }
        }
        break;
      case 'iterator':
        if (ast.expr.type === 'index' && ast.expr.staticPath) {
          for (const item of input) {
            checkRuntimeBudget();
            const value = accessStaticStringPath(
              item.value,
              ast.expr.staticPath,
            );
            const basePath = appendStaticPath(item.path, ast.expr.staticPath);
            switch (typeOf(value)) {
              case 'array':
                for (let i = 0; i < (value as unknown[]).length; i++) {
                  checkRuntimeBudget();
                  yield this.heldItem(
                    value,
                    basePath,
                    i,
                    (value as unknown[])[i],
                  );
                }
                break;
              case 'object':
                for (const [key, entryValue] of Object.entries(
                  value as Record<string, unknown>,
                )) {
                  checkRuntimeBudget();
                  yield this.heldItem(value, basePath, key, entryValue);
                }
                break;
              case 'null':
                break;
              default:
                throw cannotIterateError(value);
            }
          }
          break;
        }
        for (const item of input) {
          checkRuntimeBudget();
          for (const val of this.evaluate(ast.expr, single(item))) {
            checkRuntimeBudget();
            switch (typeOf(val.value)) {
              case 'array':
                for (let i = 0; i < val.value.length; i++) {
                  checkRuntimeBudget();
                  yield this.heldItem(val.value, val.path, i, val.value[i]);
                }
                break;
              case 'object':
                for (const [key, value] of Object.entries(val.value)) {
                  checkRuntimeBudget();
                  yield this.heldItem(val.value, val.path, key, value);
                }
                break;
              case 'null':
                break;
              default:
                throw cannotIterateError(val.value);
            }
          }
        }
        break;
      case 'array':
        for (const item of input) {
          checkRuntimeBudget();
          if (ast.expr) {
            const elements = Array.from(this.evaluate(ast.expr, single(item)));
            const list = elements.map((element) => element.value);
            this.undefinedReads?.built(list, elements.entries());
            yield createItem(chargeCreated(list));
          } else {
            yield createItem([]);
          }
        }
        break;
      case 'object':
        for (const item of input) {
          checkRuntimeBudget();
          if (this.undefinedReads) {
            // Each key and value kept as an item, so the object can be told
            // which of its values were `undefined`.
            const parts = ast.entries.flatMap(({ key, value }) => [
              typeof key === 'string'
                ? [createItem(key)]
                : Array.from(this.evaluate(key, single(item))),
              value === undefined
                ? [this.readIndex(item, key)]
                : Array.from(this.evaluate(value, single(item))),
            ]);
            for (const combination of generateCombinations(parts)) {
              const entries: [string, Item][] = [];
              for (let i = 0; i < combination.length; i += 2) {
                entries.push([combination[i].value, combination[i + 1]]);
              }
              const object = Object.fromEntries(
                entries.map(([key, { value }]) => [key, value]),
              );
              this.undefinedReads.built(
                object,
                Object.entries(Object.fromEntries(entries)),
              );
              yield createItem(chargeCreated(object));
            }
            continue;
          }
          yield* generateItems(
            chargeEach(
              generateObjects(
                ast.entries.map(({ key, value }) => {
                  return [
                    typeof key === 'string'
                      ? [key]
                      : collectValues(this.evaluate(key, single(item))),
                    value === undefined
                      ? [access(item.value, key)]
                      : collectValues(this.evaluate(value, single(item))),
                  ];
                }),
              ),
            ),
          );
        }
        break;
      case 'recursiveDescent':
        for (const item of input) {
          checkRuntimeBudget();
          for (const descendant of recursiveDescent(item)) {
            checkRuntimeBudget();
            yield descendant;
          }
        }
        break;
    }
  }

  static *extractVariableNames(
    destructurings: DestructuringAst[],
  ): IterableIterator<string> {
    for (const destructuring of destructurings) {
      switch (destructuring.type) {
        case 'var':
          yield destructuring.name;
          break;
        case 'arrayDestructuring': {
          for (const item of destructuring.destructuring) {
            yield* Environment.extractVariableNames([item]);
          }
          break;
        }
        case 'objectDestructuring':
          for (const entry of destructuring.entries) {
            if (entry.destructuring) {
              yield* Environment.extractVariableNames([entry.destructuring]);
            } else {
              yield entry.key.name;
            }
          }
          break;
      }
    }
  }

  *destructure(
    item: Item,
    destructuring: DestructuringAst,
  ): IterableIterator<Record<string, Item>> {
    const val = item.value;
    const held = (key: any) => this.heldItem(val, item.path, key, val[key]);
    switch (destructuring.type) {
      case 'var':
        yield { [destructuring.name]: item };
        break;
      case 'arrayDestructuring': {
        if (typeOf(val) !== 'array') {
          throw new JqEvaluateError(
            `${typeOf(val)} cannot be destructured as an array`,
          );
        }
        const results = destructuring.destructuring.map((_item, i) =>
          Array.from(this.destructure(held(i), destructuring.destructuring[i])),
        );
        for (const combination of generateCombinations(results)) {
          yield Object.assign({}, ...combination);
        }
        break;
      }
      case 'objectDestructuring': {
        if (typeOf(val) !== 'object') {
          throw new JqEvaluateError(
            `${typeOf(val)} cannot be destructured as an object`,
          );
        }

        const results = destructuring.entries.map((entry) => {
          if (entry.destructuring) {
            if (typeof entry.key === 'string') {
              return Array.from(
                this.destructure(held(entry.key), entry.destructuring),
              );
            } else {
              const keys = collectValues(
                this.evaluate(entry.key, single(createItem(val))),
              );
              return keys
                .map((key) =>
                  Array.from(this.destructure(held(key), entry.destructuring)),
                )
                .flat();
            }
          } else {
            const varName = entry.key.name;
            // Remove the initial $ sign to get the key
            const key = entry.key.name.substring(1);

            return [{ [varName]: held(key) }];
          }
        });

        for (const combination of generateCombinations(results)) {
          yield Object.assign({}, ...combination.reverse());
        }
        break;
      }
    }
  }
}
