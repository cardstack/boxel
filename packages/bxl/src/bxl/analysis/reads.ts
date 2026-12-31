// Which field paths a formula reads, worked out from its tree.
//
// This runs the program over descriptions of values instead of values. The
// card is the path `''`, `.customer.name` is the path `customer.name`, and a
// constructed object or array is described by what it holds. A helper's
// parameter is a closure over its caller, as in the evaluator, so a path that
// reaches a field through a parameter comes out as the field. Builtins written
// in jq (`map`, `select`, `sort_by`) run through their own definitions; native
// ones are described in `#native`.
//
// Every description covers at least what the value could be, so a read is
// never missed: both branches of an `if` count, and a native builtin nothing
// here describes is taken to read all of its input and arguments.

import type {
  DefAst,
  DestructuringAst,
  ExpressionAst,
  FilterAst,
} from '../../jqtools/parser/AST.ts';
import { coreLibrary } from '../../jqtools/evaluate/filters/registry.ts';
import type { ResolvedBuiltinRegistry } from '../registry/index.ts';
import { ROW_KEY_ARGS } from '../bridge/row-key-args.ts';
import { isBuiltin } from '../bridge/with-helpers.ts';

export interface FormulaReads {
  /**
   * Every field path the formula reads, joined with `.`, through links and
   * list fields alike: `items.price` is each item's price. A path that only
   * leads to a deeper one isn't listed. `''` is the card itself, for a formula
   * that returns or tests it.
   */
  reads: string[];
  /**
   * The paths whose value the formula may read everything inside of, as
   * `tostring` or a comparison does. `''` is the card itself, for a formula
   * that reads its fields without naming them.
   */
  wholeReads: string[];
  /**
   * The paths whose entries the formula takes or copies without naming them,
   * as `.[]` and `map` do. For a list field these are its elements, and
   * nothing more is read. For any other field they are its fields, so the
   * path is read whole; only the field's type tells the two apart.
   */
  elementReads: string[];
  /**
   * The paths whose value the formula may return, itself or inside an object
   * or array it builds. The formula reads no more of them than the other
   * lists say, but whatever takes its result can read everything inside, as
   * `{ as }` does. `.policy` returns `policy`; `.policy != null` only tests it.
   */
  returnedReads: string[];
}

// Limits past which the analysis stops and reports the whole card as read.
// Only a program that builds ever-new closures or paths comes near them.
const MAX_STEPS = 50_000;
const MAX_DEPTH = 800;
const MAX_ROUNDS = 100;
const MAX_PATH_FIELDS = 32;
const FOLD_PATH_FIELDS = 24;
const FOLD_WINDOW = 16;
const MAX_PATHS = 200;
const MAX_VALUE_DEPTH = 8;
const MAX_STRINGS = 32;

class AnalysisLimitError extends Error {}

/**
 * What a value could be: any of the alternatives its members describe. One
 * with no members is no value at all, what `empty` gives.
 */
interface Value {
  id: number;
  depth: number;
  /**
   * Card paths. Fields are joined with `.`, and `[]` after a field is one
   * element of it, so `items[].price` is the price of one item.
   */
  paths: readonly string[];
  /** String literals. */
  strings: readonly string[];
  /** A number, boolean or null, written out or computed. */
  literal: boolean;
  /** A computed value that holds nothing of the card's. */
  computed: boolean;
  /** An object the program built, by key. */
  fields?: ReadonlyMap<string, Value>;
  /** An array the program built: any of its elements. */
  items?: Value;
  /**
   * What might sit anywhere inside, where a program wrote to a path. It has no
   * shape of its own, so a loop that writes to its state can't nest it deeper
   * at every step.
   */
  anywhere?: Value;
}

type ValueParts = Partial<Omit<Value, 'id' | 'depth'>>;

type Binding =
  | { type: 'value'; value: Value }
  | { type: 'closure'; node: ExpressionAst; env: Env }
  | { type: 'def'; def: DefAst };

/** A scope, as the chain of names bound to reach it. */
interface Env {
  id: number;
  parent?: Env;
  name?: string;
  binding?: Binding;
}

// Core natives with arguments that never look at their input. Any other core
// native is taken to read it.
const CORE_IGNORES_INPUT = new Set([
  'atan2/2',
  'copysign/2',
  'drem/2',
  'fdim/2',
  'fma/3',
  'fmax/2',
  'fmin/2',
  'fmod/2',
  'hypot/2',
  'jn/2',
  'ldexp/2',
  'nextafter/2',
  'nexttoward/2',
  'pow/2',
  'range/2',
  'remainder/2',
  'scalb/2',
  'scalbln/2',
  'yn/2',
]);

const CONSTANTS = new Set([
  'NOW/0',
  'PI/0',
  'RAND/0',
  'TODAY/0',
  'builtins/0',
  'env/0',
  'get_jq_origin/0',
  'get_prog_origin/0',
  'get_search_list/0',
  'halt/0',
  'have_decnum/0',
  'have_literal_numbers/0',
  'infinite/0',
  'input/0',
  'input_filename/0',
  'input_line_number/0',
  'inputs/0',
  'js_null/0',
  'modulemeta/0',
  'nan/0',
  'now/0',
]);

// Natives that ask what kind of value they have, or how many, without
// reading any field inside it.
const TESTS_INPUT = new Set([
  'cardDisplayName/0',
  'cardMeta/0',
  'keys/0',
  'keys_unsorted/0',
  'realmName/0',
  'type/0',
]);
// The same, for those that answer with a number or a boolean.
const MEASURES_INPUT = new Set(['length/0', 'not/0']);
// Builtins written in jq that search text. Their definitions index what they
// are given in ways that name no field: `index("x")` tries `.["x"]`.
const TEXT_SEARCHES = new Set([
  'gsub/2',
  'gsub/3',
  'index/1',
  'indices/1',
  'rindex/1',
  'sub/2',
  'sub/3',
]);
const TESTS_ARGUMENT = new Set([
  'COLUMNS/1',
  'COUNT/1',
  'COUNTA/1',
  'ISBLANK/1',
  'ISLOGICAL/1',
  'ISNONTEXT/1',
  'ISNUMBER/1',
  'ISTEXT/1',
  'NOT/1',
  'ROWS/1',
  'js_is_date/1',
  'js_number_is_finite/1',
  'js_number_is_nan/1',
  'js_truthy/1',
  'js_typeof/1',
]);

/**
 * Whether a native builtin may read the value it is piped, as well as its
 * arguments. Only jq's own do: every function BXL adds takes what it reads as
 * an argument, or reads nothing but the card's type and metadata.
 */
function nativeReadsInput(name: string): boolean {
  if (name.endsWith('/0')) {
    return !CONSTANTS.has(name);
  }
  return (
    Object.hasOwn(coreLibrary.native, name) && !CORE_IGNORES_INPUT.has(name)
  );
}

/** The card itself, or one element of a field: a value with fields. */
function isCardOrElement(path: string): boolean {
  return path === '' || path.endsWith('[]');
}

/**
 * Where a long path that keeps repeating one or two fields goes next, as one
 * grown by `recurse(.parent)` does: back to the shorter path that ends in the
 * same field. The types along it have repeated by then too, so the two reach
 * the same fields.
 */
function foldedPath(steps: string[], name: string): string | undefined {
  const names = [...steps.slice(-FOLD_WINDOW).map(fieldPath), name];
  const period = [1, 2].find((length) =>
    names.every((step, i) => i < length || step === names[i - length]),
  );
  return period === undefined
    ? undefined
    : [...steps.slice(0, -period), name].join('.');
}

function fieldPath(path: string): string {
  return path.replaceAll('[]', '');
}

export function readsOf(
  program: ExpressionAst | undefined,
  registry: ResolvedBuiltinRegistry,
): FormulaReads {
  return new ReadAnalysis(registry).run(program);
}

class ReadAnalysis {
  readonly #registry: ResolvedBuiltinRegistry;

  // Everything a memo key names is interned, so equal scopes and values share
  // an id and a repeated call costs one lookup.
  readonly #values = new Map<string, Value>();
  readonly #flattened = new Map<Value, Value>();
  readonly #envs = new Map<string, Env>();
  readonly #nodeIds = new Map<object, number>();

  readonly #none = this.#value({});
  readonly #literal = this.#value({ literal: true });
  readonly #computed = this.#value({ computed: true });
  readonly #topLevel: Env = { id: 0 };

  // A recursive evaluation answers with what the previous round found, and
  // rounds repeat until none of those answers changes.
  #done = new Map<string, Value>();
  readonly #running = new Set<string>();
  readonly #assumed = new Map<string, Value>();
  #assumedThisRound = new Set<string>();
  #steps = 0;
  #depth = 0;

  // `#reached` holds every path stepped to. A path that only led to a deeper
  // one isn't reported, so `#used` marks those a formula looks at.
  readonly #reached = new Set<string>();
  readonly #used = new Set<string>();
  readonly #whole = new Set<string>();
  readonly #elements = new Set<string>();
  readonly #returned = new Set<string>();

  constructor(registry: ResolvedBuiltinRegistry) {
    this.#registry = registry;
  }

  run(program: ExpressionAst | undefined): FormulaReads {
    if (program) {
      try {
        const result = this.#settle(program);
        this.#use(result);
        for (const path of this.#flat(result).paths) {
          this.#returned.add(fieldPath(path));
        }
      } catch (error) {
        if (!(error instanceof AnalysisLimitError)) {
          throw error;
        }
        this.#whole.add('');
      }
    }
    const reached = [
      ...(this.#used.has('') ? [''] : []),
      ...[...this.#reached].sort(),
    ];
    const ledDeeper = new Set<string>();
    for (const path of reached) {
      for (
        let dot = path.lastIndexOf('.');
        dot !== -1;
        dot = path.lastIndexOf('.', dot - 1)
      ) {
        ledDeeper.add(path.slice(0, dot));
      }
    }
    return {
      reads: reached.filter(
        (path) => this.#used.has(path) || !ledDeeper.has(path),
      ),
      wholeReads: [...this.#whole].sort(),
      elementReads: [...this.#elements].sort(),
      returnedReads: [...this.#returned].sort(),
    };
  }

  #settle(program: ExpressionAst): Value {
    const card = this.#value({ paths: [''] });
    for (let round = 0; round < MAX_ROUNDS; round++) {
      this.#done = new Map();
      this.#assumedThisRound = new Set();
      const result = this.#eval(program, this.#topLevel, card);
      let changed = false;
      for (const key of this.#assumedThisRound) {
        const before = this.#assumed.get(key) ?? this.#none;
        const after = this.#join(before, this.#done.get(key)!);
        if (after !== before) {
          this.#assumed.set(key, after);
          changed = true;
        }
      }
      if (!changed) {
        return result;
      }
    }
    throw new AnalysisLimitError();
  }

  // ── Values ─────────────────────────────────────────────────────────

  #value(parts: ValueParts): Value {
    let {
      paths = [],
      strings = [],
      literal = false,
      computed = false,
      fields,
      items,
      anywhere,
    } = parts;
    if (strings.length > MAX_STRINGS) {
      strings = [];
      computed = true;
    }
    paths = [...new Set(paths)].sort();
    if (paths.length > MAX_PATHS) {
      throw new AnalysisLimitError();
    }
    strings = [...new Set(strings)].sort();
    const inside = [...(fields?.values() ?? []), items, anywhere].filter(
      (value) => value !== undefined,
    );
    const depth =
      inside.length === 0 ? 0 : 1 + Math.max(...inside.map((v) => v.depth));
    if (depth > MAX_VALUE_DEPTH) {
      // Forget the shape and keep what it held.
      return this.#join(
        this.#value({ paths, strings, literal, computed }),
        this.#withAnywhere(this.#computed, this.#join(...inside)),
      );
    }
    const key = JSON.stringify([
      paths,
      strings,
      literal,
      computed,
      fields
        ? [...fields].map(([name, value]) => [name, value.id]).sort()
        : null,
      items?.id ?? null,
      anywhere?.id ?? null,
    ]);
    let value = this.#values.get(key);
    if (!value) {
      value = {
        id: this.#values.size,
        depth,
        paths,
        strings,
        literal,
        computed,
        ...(fields ? { fields } : {}),
        ...(items ? { items } : {}),
        ...(anywhere ? { anywhere } : {}),
      };
      this.#values.set(key, value);
    }
    return value;
  }

  #join(...values: Value[]): Value {
    const parts = [...new Set(values)].filter((value) => value !== this.#none);
    if (parts.length < 2) {
      return parts[0] ?? this.#none;
    }
    const joined = (pick: (value: Value) => Value | undefined) => {
      const picked = parts.map(pick).filter((value) => value !== undefined);
      return picked.length > 0 ? this.#join(...picked) : undefined;
    };
    let fields: Map<string, Value> | undefined;
    for (const part of parts) {
      for (const [name, value] of part.fields ?? []) {
        fields ??= new Map();
        const held = fields.get(name);
        fields.set(name, held ? this.#join(held, value) : value);
      }
      if (part.fields) {
        fields ??= new Map();
      }
    }
    return this.#value({
      paths: parts.flatMap((part) => part.paths),
      strings: parts.flatMap((part) => part.strings),
      literal: parts.some((part) => part.literal),
      computed: parts.some((part) => part.computed),
      fields,
      items: joined((part) => part.items),
      anywhere: joined((part) => part.anywhere),
    });
  }

  #withAnywhere(value: Value, held: Value): Value {
    return held === this.#none
      ? value
      : this.#value({
          ...value,
          anywhere: this.#join(value.anywhere ?? this.#none, this.#flat(held)),
        });
  }

  /** The value and everything inside it, with the shape forgotten. */
  #flat(value: Value): Value {
    let flat = this.#flattened.get(value);
    if (!flat) {
      const { paths, strings, literal, computed } = value;
      flat = this.#join(
        this.#value({ paths, strings, literal, computed }),
        ...this.#inside(value).map((held) => this.#flat(held)),
      );
      this.#flattened.set(value, flat);
    }
    return flat;
  }

  #inside(value: Value): Value[] {
    return [
      ...(value.fields?.values() ?? []),
      ...(value.items ? [value.items] : []),
      ...(value.anywhere ? [value.anywhere] : []),
    ];
  }

  #isScalarLiteral(value: Value): boolean {
    return (
      value.paths.length === 0 &&
      !value.computed &&
      this.#inside(value).length === 0 &&
      !value.fields
    );
  }

  /** A number, boolean or null, and nothing else. */
  #isNumeric(value: Value): boolean {
    return this.#isScalarLiteral(value) && value.strings.length === 0;
  }

  // ── What a program does with a value ───────────────────────────────

  /** The program looks at the value, but not at the fields inside it. */
  #use(value: Value) {
    for (const path of this.#flat(value).paths) {
      this.#used.add(fieldPath(path));
    }
  }

  /**
   * The program may read everything inside the value. What it makes of the
   * value then holds nothing more to read, so callers go on with a computed
   * value.
   */
  #readWhole(value: Value) {
    this.#use(value);
    for (const path of this.#flat(value).paths) {
      this.#whole.add(fieldPath(path));
    }
  }

  /**
   * The program takes entries out of the value, or copies them, without
   * naming them. In a card or an element those are fields. In a field they
   * are elements when it is plural and fields when it isn't, which only the
   * field's type says, so the caller is told.
   */
  #readEntries(value: Value) {
    this.#use(value);
    for (const path of value.paths) {
      (isCardOrElement(path) ? this.#whole : this.#elements).add(
        fieldPath(path),
      );
    }
  }

  /** One entry of the value: an element, or a field nothing names. */
  #entry(value: Value): Value {
    this.#readEntries(value);
    return this.#join(
      ...(value.fields?.values() ?? []),
      value.items ?? this.#none,
      this.#deeper(value),
      this.#value({
        paths: value.paths
          .filter((path) => !isCardOrElement(path))
          .map((path) => `${path}[]`),
        computed: value.computed || value.paths.some(isCardOrElement),
      }),
    );
  }

  #deeper(value: Value): Value {
    return value.anywhere
      ? this.#withAnywhere(value.anywhere, value.anywhere)
      : this.#none;
  }

  #field(value: Value, name: string): Value {
    const paths: string[] = [];
    let computed = value.computed;
    for (const path of value.paths) {
      const steps = path.split('.');
      const folded =
        steps.length >= FOLD_PATH_FIELDS ? foldedPath(steps, name) : undefined;
      if (folded !== undefined) {
        paths.push(folded);
        continue;
      }
      if (
        /[.[\]]/.test(name) ||
        steps.length >= MAX_PATH_FIELDS ||
        name === ''
      ) {
        this.#readWhole(this.#value({ paths: [path] }));
        computed = true;
        continue;
      }
      const next = path === '' ? name : `${path}.${name}`;
      this.#reached.add(fieldPath(next));
      paths.push(next);
    }
    const found = this.#join(
      this.#value({ paths, computed }),
      value.fields?.get(name) ?? this.#none,
      this.#deeper(value),
    );
    return found === this.#none && value !== this.#none ? this.#literal : found;
  }

  #element(value: Value): Value {
    // Only an array has a numbered entry, so this never reads a card's field.
    const plural = value.paths.filter((path) => !isCardOrElement(path));
    return this.#join(
      this.#literal,
      value.items ?? this.#none,
      this.#deeper(value),
      this.#value({
        paths: plural.map((path) => `${path}[]`),
        computed: value.computed || plural.length < value.paths.length,
      }),
    );
  }

  /**
   * A range of the value. Part of an array is described as the array is; part
   * of a string is computed.
   */
  #part(value: Value): Value {
    this.#use(value);
    return value === this.#none ? value : this.#join(value, this.#computed);
  }

  #lookup(value: Value, key: Value): Value {
    this.#readWhole(key);
    if (key.paths.length > 0 || key.computed || key.items || key.anywhere) {
      // The key may be a list, which is searched for in the value by
      // comparing elements in full.
      this.#readWhole(value);
      return this.#computed;
    }
    return this.#join(
      ...key.strings.map((name) => this.#field(value, name)),
      key.literal ? this.#element(value) : this.#none,
      key.fields ? this.#part(value) : this.#none,
    );
  }

  // ── Scopes ─────────────────────────────────────────────────────────

  #nodeId(node: object): number {
    let id = this.#nodeIds.get(node);
    if (id === undefined) {
      id = this.#nodeIds.size;
      this.#nodeIds.set(node, id);
    }
    return id;
  }

  #bind(parent: Env, name: string, binding: Binding): Env {
    const bound =
      binding.type === 'value'
        ? `v${binding.value.id}`
        : binding.type === 'def'
          ? `d${this.#nodeId(binding.def)}`
          : `c${this.#nodeId(binding.node)}@${binding.env.id}`;
    const key = `${parent.id} ${name} ${bound}`;
    let env = this.#envs.get(key);
    if (!env) {
      env = { id: this.#envs.size + 1, parent, name, binding };
      this.#envs.set(key, env);
    }
    return env;
  }

  #find(env: Env, name: string): Env | undefined {
    for (let at: Env | undefined = env; at; at = at.parent) {
      if (at.name === name) {
        return at;
      }
    }
    return undefined;
  }

  #closure(node: ExpressionAst, env: Env): Binding {
    // A parameter passed straight on is the same closure, so a helper that
    // forwards its parameters doesn't make a new scope at every call.
    if (node.type === 'filter' && node.args.length === 0) {
      const binding = this.#find(env, node.name)?.binding;
      if (binding?.type === 'closure') {
        return binding;
      }
    }
    return { type: 'closure', node, env };
  }

  // ── Expressions ────────────────────────────────────────────────────

  #eval(node: ExpressionAst, env: Env, input: Value): Value {
    if (input === this.#none) {
      return this.#none;
    }
    const key = `${this.#nodeId(node)} ${env.id} ${input.id}`;
    const done = this.#done.get(key);
    if (done) {
      return done;
    }
    if (this.#running.has(key)) {
      this.#assumedThisRound.add(key);
      return this.#assumed.get(key) ?? this.#none;
    }
    if (++this.#steps > MAX_STEPS || this.#depth >= MAX_DEPTH) {
      throw new AnalysisLimitError();
    }
    this.#running.add(key);
    this.#depth++;
    const value = this.#evalNode(node, env, input);
    this.#depth--;
    this.#running.delete(key);
    this.#done.set(key, value);
    return value;
  }

  #evalNode(node: ExpressionAst, env: Env, input: Value): Value {
    const run = (expr: ExpressionAst, on = input) => this.#eval(expr, env, on);

    switch (node.type) {
      case 'identity':
        return input;
      case 'num':
      case 'bool':
      case 'null':
        return this.#literal;
      case 'str':
        if (!node.interpolated) {
          return this.#value({ strings: [node.value] });
        }
        for (const part of node.parts) {
          if (typeof part !== 'string') {
            this.#readWhole(run(part));
          }
        }
        return this.#computed;
      case 'format':
        this.#readWhole(input);
        return this.#computed;
      case 'var': {
        const binding = this.#find(env, node.name)?.binding;
        return binding?.type === 'value' ? binding.value : this.#computed;
      }
      case 'recursiveDescent':
        this.#readWhole(input);
        return this.#computed;
      case 'unary':
        this.#readWhole(run(node.expr));
        return this.#literal;
      case 'binary':
        return this.#binary(node, env, input);
      case 'index': {
        const value = run(node.expr);
        return typeof node.index === 'string'
          ? this.#field(value, node.index)
          : this.#lookup(value, run(node.index));
      }
      case 'slice': {
        for (const bound of [node.from, node.to]) {
          if (bound) {
            this.#readWhole(run(bound));
          }
        }
        return this.#part(run(node.expr));
      }
      case 'iterator':
        return this.#entry(run(node.expr));
      case 'array':
        return this.#value({
          items: node.expr ? run(node.expr) : this.#none,
        });
      case 'object': {
        const fields = new Map<string, Value>();
        let unnamed = this.#none;
        let missing = false;
        for (const { key, value } of node.entries) {
          const held =
            value === undefined
              ? this.#field(input, key as string)
              : run(value);
          const name =
            typeof key === 'string'
              ? this.#value({ strings: [key] })
              : run(key);
          // The other entries may still run, though they build nothing.
          missing ||= held === this.#none || name === this.#none;
          this.#readWhole(name);
          for (const string of name.strings) {
            fields.set(string, this.#join(fields.get(string) ?? held, held));
          }
          if (name.computed || name.paths.length > 0) {
            unnamed = this.#join(unnamed, held);
          }
        }
        return missing
          ? this.#none
          : this.#withAnywhere(this.#value({ fields }), unnamed);
      }
      case 'if': {
        const branches = [];
        for (const branch of [node, ...(node.elifs ?? [])]) {
          this.#use(run(branch.cond));
          branches.push(run(branch.then));
        }
        return this.#join(...branches, node.else ? run(node.else) : input);
      }
      case 'try': {
        const value = run(node.body);
        // What a `catch` is given is a message, or a value `error` has
        // already read whole.
        return node.catch
          ? this.#join(value, run(node.catch, this.#computed))
          : value;
      }
      case 'reduce':
      case 'foreach': {
        const step = run(node.expr);
        const init = run(node.init);
        if (step === this.#none || init === this.#none) {
          return node.type === 'reduce' ? init : this.#none;
        }
        const scope = this.#bind(env, node.var, { type: 'value', value: step });
        const state = this.#repeat(this.#join(init, this.#literal), (held) =>
          this.#eval(node.update, scope, held),
        );
        return node.type === 'foreach' && node.extract
          ? this.#eval(node.extract, scope, state)
          : state;
      }
      case 'varDeclaration': {
        const value = run(node.expr);
        if (value === this.#none) {
          return value;
        }
        const names = new Map<string, Value>();
        for (const pattern of node.destructuring) {
          this.#destructure(pattern, value, env, names);
        }
        let scope = env;
        for (const [name, bound] of names) {
          scope = this.#bind(scope, name, {
            type: 'value',
            // With alternatives, a name only another pattern binds is null.
            value:
              node.destructuring.length > 1
                ? this.#join(bound, this.#literal)
                : bound,
          });
        }
        return this.#eval(node.next, scope, input);
      }
      case 'def':
        return node.next
          ? this.#eval(
              node.next,
              this.#bind(env, node.name, { type: 'def', def: node }),
              input,
            )
          : input;
      case 'label':
        return run(node.next);
      case 'break':
        return this.#none;
      case 'filter':
        return this.#call(node, env, input);
    }
  }

  #repeat(start: Value, next: (value: Value) => Value): Value {
    let value = start;
    for (;;) {
      const grown = this.#join(value, next(value));
      if (grown === value) {
        return value;
      }
      value = grown;
      if (++this.#steps > MAX_STEPS) {
        throw new AnalysisLimitError();
      }
    }
  }

  #destructure(
    pattern: DestructuringAst,
    value: Value,
    env: Env,
    names: Map<string, Value>,
  ) {
    switch (pattern.type) {
      case 'var':
        names.set(
          pattern.name,
          this.#join(names.get(pattern.name) ?? value, value),
        );
        return;
      case 'arrayDestructuring':
        for (const element of pattern.destructuring) {
          this.#destructure(element, this.#element(value), env, names);
        }
        return;
      case 'objectDestructuring':
        for (const entry of pattern.entries) {
          if (!entry.destructuring) {
            this.#destructure(
              entry.key,
              this.#field(value, entry.key.name.slice(1)),
              env,
              names,
            );
            continue;
          }
          this.#destructure(
            entry.destructuring,
            typeof entry.key === 'string'
              ? this.#field(value, entry.key)
              : this.#lookup(value, this.#eval(entry.key, env, value)),
            env,
            names,
          );
        }
    }
  }

  #binary(
    node: Extract<ExpressionAst, { type: 'binary' }>,
    env: Env,
    input: Value,
  ): Value {
    const left = this.#eval(node.left, env, input);
    if (node.operator === '|') {
      return this.#eval(node.right, env, left);
    }
    if (node.operator === '|=') {
      // The evaluator copies each value it writes back, and everything in it.
      const updated = this.#eval(node.right, env, left);
      this.#readWhole(updated);
      return this.#assign(input, updated);
    }
    const right = this.#eval(node.right, env, input);
    switch (node.operator) {
      case ',':
        return this.#join(left, right);
      case '//':
      case '?//':
        this.#use(left);
        return this.#join(left, right);
      case 'and':
      case 'or':
        this.#use(left);
        this.#use(right);
        return this.#computed;
      case '==':
      case '!=':
      case '<':
      case '>':
      case '<=':
      case '>=':
        // Values of different types compare by type alone, so a scalar
        // literal on one side keeps the other's fields unread.
        if (this.#isScalarLiteral(left) || this.#isScalarLiteral(right)) {
          this.#use(left);
          this.#use(right);
        } else {
          this.#readWhole(left);
          this.#readWhole(right);
        }
        return this.#computed;
      case '+':
        // Joining two arrays copies elements without looking inside them.
        this.#readEntries(left);
        this.#readEntries(right);
        return this.#join(left, right, this.#computed);
      case '-':
      case '/':
      case '%':
        this.#readWhole(left);
        this.#readWhole(right);
        // Between arrays or strings these can give an array, but not with a
        // number on either side.
        return this.#isNumeric(left) || this.#isNumeric(right)
          ? this.#literal
          : this.#computed;
      case '*':
        this.#readWhole(left);
        this.#readWhole(right);
        return this.#computed;
      case '=':
      case '//=':
        this.#use(left);
        this.#readWhole(right);
        return this.#assign(input, right);
      default:
        // The arithmetic updates.
        this.#readWhole(left);
        this.#readWhole(right);
        return this.#assign(input, this.#computed);
    }
  }

  /** `target` with `held` written somewhere in it. */
  #assign(target: Value, held: Value): Value {
    this.#readEntries(target);
    return this.#withAnywhere(this.#join(target, held), held);
  }

  // ── Calls ──────────────────────────────────────────────────────────

  #call(node: FilterAst, env: Env, input: Value): Value {
    const found = this.#find(env, node.name);
    if (found?.binding?.type === 'closure') {
      const { node: body, env: scope } = found.binding;
      return this.#eval(body, scope, input);
    }
    if (found?.binding?.type === 'def') {
      return this.#callDef(found.binding.def, found, node, env, input);
    }
    if (TEXT_SEARCHES.has(node.name)) {
      return this.#searchText(node, env, input);
    }
    switch (node.name) {
      case 'flatten/0':
      case 'flatten/1':
        for (const depth of node.args) {
          this.#readWhole(this.#eval(depth, env, input));
        }
        return this.#value({ items: this.#unnested(this.#entry(input)) });
      case 'to_entries/0':
        // Its definition looks each entry up by a key it computes, which
        // would read the input whole.
        return this.#value({
          items: this.#value({
            fields: new Map([
              ['key', this.#computed],
              ['value', this.#entry(input)],
            ]),
          }),
        });
      case 'from_entries/0':
        return this.#fromEntries(this.#entry(input));
      case 'pick/1': {
        const picked = this.#eval(node.args[0], env, input);
        this.#readWhole(picked);
        // A value that isn't part of the input picks the input itself.
        if (picked.literal || picked.computed || picked.strings.length > 0) {
          this.#readWhole(input);
        }
        return this.#computed;
      }
    }
    if (Object.hasOwn(this.#registry.jq, node.name)) {
      const def = this.#registry.jq[node.name];
      return this.#callDef(def, this.#topLevel, node, env, input);
    }
    return this.#native(node, env, input);
  }

  #searchText(node: FilterAst, env: Env, input: Value): Value {
    this.#readWhole(input);
    for (const [i, arg] of node.args.entries()) {
      // A replacement runs on an object of the pattern's named captures.
      this.#readWhole(this.#eval(arg, env, i === 1 ? this.#computed : input));
    }
    return this.#computed;
  }

  /** An entry of a list, or the entries inside it when it is a list too. */
  #unnested(entry: Value): Value {
    this.#use(entry);
    return this.#join(
      this.#value({
        ...entry,
        items: undefined,
        // A field may be a list, so its elements come out in its place.
        paths: entry.paths.flatMap((path) =>
          isCardOrElement(path) ? [path] : [path, `${path}[]`],
        ),
      }),
      entry.items ? this.#unnested(entry.items) : this.#none,
      this.#deeper(entry),
    );
  }

  /**
   * `from_entries` looks for each key and value under several names. In an
   * entry the program built, those it has are known. One of the card's is read
   * whole, since the names it lacks aren't fields.
   */
  #fromEntries(entry: Value): Value {
    this.#readWhole(this.#value({ paths: entry.paths }));
    const named = (names: string[]) =>
      this.#join(
        ...names.map((name) => entry.fields?.get(name) ?? this.#none),
        this.#deeper(entry),
      );
    this.#readWhole(named(['key', 'Key', 'name', 'Name']));
    return this.#withAnywhere(
      this.#value({ fields: new Map(), computed: true }),
      named(['value', 'Value']),
    );
  }

  #callDef(
    def: DefAst,
    defined: Env,
    call: FilterAst,
    env: Env,
    input: Value,
  ): Value {
    let scope = defined;
    let missing = false;
    for (const [i, param] of def.args.entries()) {
      const arg = call.args[i];
      if (param.type === 'filterArg') {
        scope = this.#bind(scope, param.name, this.#closure(arg, env));
        continue;
      }
      const value = this.#eval(arg, env, input);
      missing ||= value === this.#none;
      scope = this.#bind(scope, param.name, { type: 'value', value });
    }
    return missing ? this.#none : this.#eval(def.body, scope, input);
  }

  #native(node: FilterAst, env: Env, input: Value): Value {
    const { name, args } = node;
    const arg = (i: number, on = input) => this.#eval(args[i], env, on);

    if (TESTS_INPUT.has(name)) {
      this.#use(input);
      return this.#computed;
    }
    if (MEASURES_INPUT.has(name)) {
      this.#use(input);
      return this.#literal;
    }
    if (TESTS_ARGUMENT.has(name)) {
      this.#use(arg(0));
      return this.#computed;
    }
    if (Object.hasOwn(ROW_KEY_ARGS, name)) {
      return this.#readRows(node, env, input);
    }

    switch (name) {
      case 'empty/0':
        return this.#none;
      case 'error/0':
      case 'halt_error/1':
        this.#readWhole(input);
        if (args.length > 0) {
          this.#readWhole(arg(0));
        }
        return this.#none;
      case 'js_length/1': {
        // How many elements a list has, or an object's own `length` field. A
        // path's entries are read without naming them, since only the field's
        // type tells the two apart. An object the formula built is known to
        // hold the field, so what it holds there is given on.
        const value = arg(0);
        this.#readEntries(value);
        return this.#join(
          this.#computed,
          value.fields?.get('length') ?? this.#none,
          this.#deeper(value),
        );
      }
      case 'js_index/2': {
        const value = arg(0);
        const key = arg(1);
        if (key.paths.length > 0 || key.computed) {
          // Unlike a jq path, it takes a key that isn't known as naming one
          // entry, never as a list to search for.
          this.#readWhole(key);
          return this.#join(this.#entry(value), this.#literal);
        }
        return this.#lookup(value, key);
      }
      case 'js_slice/2':
      case 'js_slice/3':
        for (let i = 1; i < args.length; i++) {
          this.#readWhole(arg(i));
        }
        return this.#part(arg(0));
      case 'js_spread/1':
        // The elements, copied without looking inside them.
        this.#readEntries(arg(0));
        return this.#part(arg(0));
      case 'js_flat/2': {
        const list = arg(0);
        this.#readEntries(list);
        this.#readWhole(arg(1));
        return this.#join(
          this.#value({ items: this.#unnested(this.#entry(list)) }),
          this.#computed,
        );
      }
      // Without keys the elements themselves are compared. With them, only
      // the keys are, and the elements pass through.
      case 'js_sort/1':
        this.#readWhole(arg(0));
        return this.#part(arg(0));
      case 'js_sort/3':
        this.#readWhole(arg(1));
        this.#readWhole(arg(2));
        return this.#part(arg(0));
      case 'js_includes/2':
      case 'js_includes/3':
      case 'js_index_of/2':
      case 'js_index_of/3':
        // Elements are compared without looking inside them.
        this.#readEntries(arg(0));
        for (let i = 1; i < args.length; i++) {
          this.#readWhole(arg(i));
        }
        return this.#computed;
      case 'IF/2':
      case 'IF/3':
        this.#use(arg(0));
        return this.#join(arg(1), args[2] ? arg(2) : this.#literal);
      case 'range/2':
        this.#readWhole(arg(0));
        this.#readWhole(arg(1));
        return this.#literal;
      case 'path/1':
        // Where the values are, without reading them.
        arg(0);
        return this.#computed;
      case 'resolveURL/1':
        // It resolves against the input's location: its id, or for a field
        // the id of the card that holds it. That is known without reading a
        // field.
        this.#use(input);
        this.#readWhole(arg(0));
        return this.#computed;
      case 'has/1': {
        const key = arg(0);
        this.#lookup(input, key);
        return this.#computed;
      }
      // The keys to order by are the argument; the elements pass through.
      case '_sort_by_impl/1':
        this.#readWhole(arg(0));
        return input;
      case '_group_by_impl/1':
        this.#readWhole(arg(0));
        return this.#value({
          items: this.#value({ items: this.#entry(input) }),
        });
      case '_max_by_impl/1':
      case '_min_by_impl/1':
        this.#readWhole(arg(0));
        return this.#join(this.#entry(input), this.#literal);
      case 'until/2':
        return this.#repeat(input, (value) => {
          this.#use(arg(0, value));
          return arg(1, value);
        });
      case 'while/2':
        return this.#repeat(input, (value) => {
          this.#use(arg(0, value));
          return arg(1, value);
        });
      case 'repeat/1':
        return arg(0);
      case 'recurse/1':
        return this.#repeat(input, (value) => arg(0, value));
      case 'recurse/2':
        return this.#repeat(input, (value) => {
          const next = arg(0, value);
          this.#use(arg(1, next));
          return next;
        });
      case 'CHOOSE/2': {
        this.#readWhole(arg(0));
        const options = arg(1);
        return this.#join(options, this.#entry(options));
      }
      case '_EXCEL_INDEX/2':
      case '_EXCEL_INDEX/3': {
        for (let i = 1; i < args.length; i++) {
          this.#readWhole(arg(i));
        }
        const row = this.#entry(arg(0));
        return this.#join(row, row.items ?? this.#none);
      }
    }
    if (/^IFS\/\d+$/.test(name)) {
      const results = [];
      for (let i = 0; i + 1 < args.length; i += 2) {
        this.#use(arg(i));
        results.push(arg(i + 1));
      }
      return this.#join(...results);
    }

    // Lazily loaded builtins are all native and take what they read as
    // arguments. A name that is no builtin could read anything.
    const values = args.map((_, i) => arg(i));
    if (nativeReadsInput(name) || !isBuiltin(name, this.#registry)) {
      values.push(input);
    }
    for (const value of values) {
      this.#readWhole(value);
    }
    return this.#computed;
  }

  #readRows(node: FilterAst, env: Env, input: Value): Value {
    const spec = ROW_KEY_ARGS[node.name];
    const values = node.args.map((arg) => this.#eval(arg, env, input));
    const row = this.#entry(values[spec.rows]);
    const cells = spec.keys.map((i) => this.#lookup(row, values[i]));
    if (spec.criteria !== undefined) {
      const criteria = values[spec.criteria];
      for (const name of criteria.fields?.keys() ?? []) {
        cells.push(this.#field(row, name));
      }
      if (criteria.computed || criteria.anywhere || criteria.paths.length > 0) {
        cells.push(this.#entry(row));
      }
    }
    for (const value of cells) {
      this.#readWhole(value);
    }
    for (const [i, value] of values.entries()) {
      if (i !== spec.rows) {
        this.#readWhole(value);
      }
    }
    return this.#computed;
  }
}
