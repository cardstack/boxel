// Query 2.2 BXL Object-Predicate Parser & Postgres SQL Compiler.
//
// Compiles BXL `filter: { expression }` predicates paired with compile-time
// `types: Record<string, CodeRef>` aliases into parameterized Postgres SQL over
// `card_meta`, `card_field_types`, and `card_links`.
//
// Supported BXL primitives (case-insensitive keywords per BXL convention):
//   - `is(T1, T2, ...)`      polymorphic type / union  (<= T)
//   - `exact(T1, T2, ...)`   exact class only          (= T)
//   - `extends(T)`           strict subclasses only    (< T)
//   - `fields(T)[pred]`      cross-module FieldDef structural query
//   - `Field[pred]`          polymorphic linksTo / linksToMany selector
//   - `A.B.C <op> <lit>`     single- or multi-hop field comparison
//   - `and`, `or`, `not`, parentheses, `=`, `!=`, `<>`, `<`, `<=`, `>`, `>=`,
//     `LIKE`, `IN (...)`, `IS [NOT] NULL`
//
// Certified by Lean 4 theorems in `QueryV2.ObjectModel`:
//   - `polymorphic_type_filter_eq`, `exact_type_filter_eq`,
//     `strict_extends_filter_eq`, `type_union_anyOf_eq`,
//     `hasField_existence_eq`, `hasField_where_eq`,
//     `reverse_semijoin_eq_forward_exists`, `polymorphic_hop_target_eq`.

import {
  type CardExpression,
  type Expression,
  dbExpression,
  param,
} from '../expression.ts';
import type { CodeRef } from '../index.ts';
import { InvalidQueryError } from '../invalid-query-error.ts';
import type { BxlExpressionSource } from '../query.ts';
import type { VirtualNetwork } from '../virtual-network.ts';
import { canonicalTypeKey } from './object-navigation-sql.ts';
import {
  expandSemverTypes,
  type SemverExpansionWarning,
} from './semver-type-expansion.ts';

export function unwrapBxlExpression(input: BxlExpressionSource): string {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object') {
    if ('$bxl' in input && typeof input.$bxl === 'string') return input.$bxl;
    if ('source' in input && typeof input.source === 'string') {
      return input.source;
    }
  }
  throw new InvalidQueryError(
    'Expected a BXL/jq expression string or bxl`...` template value',
  );
}

export const BUILTIN_ROOT_TYPES: Record<string, string> = {
  BaseDef: '@cardstack/base/card-api/BaseDef',
  CardDef: '@cardstack/base/card-api/CardDef',
  FileDef: '@cardstack/base/card-api/FileDef',
  FieldDef: '@cardstack/base/card-api/FieldDef',
};

type TokKind =
  | 'ident'
  | 'string'
  | 'number'
  | 'lparen'
  | 'rparen'
  | 'lbracket'
  | 'rbracket'
  | 'comma'
  | 'dot'
  | 'pipe'
  | 'op'
  | 'eof';

interface Tok {
  kind: TokKind;
  value: string;
  pos: number;
}

function tokenize(src: string): Tok[] {
  let toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    let ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      toks.push({ kind: 'lparen', value: ch, pos: i++ });
      continue;
    }
    if (ch === ')') {
      toks.push({ kind: 'rparen', value: ch, pos: i++ });
      continue;
    }
    if (ch === '[') {
      toks.push({ kind: 'lbracket', value: ch, pos: i++ });
      continue;
    }
    if (ch === ']') {
      toks.push({ kind: 'rbracket', value: ch, pos: i++ });
      continue;
    }
    if (ch === ',') {
      toks.push({ kind: 'comma', value: ch, pos: i++ });
      continue;
    }
    if (ch === '.') {
      toks.push({ kind: 'dot', value: ch, pos: i++ });
      continue;
    }
    if (ch === '|') {
      toks.push({ kind: 'pipe', value: ch, pos: i++ });
      continue;
    }
    if (ch === "'" || ch === '"') {
      let quote = ch;
      let start = i++;
      let out = '';
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < src.length) {
          out += src[i + 1];
          i += 2;
        } else {
          out += src[i++];
        }
      }
      if (i >= src.length) {
        throw new InvalidQueryError(
          `Unterminated string literal at position ${start}`,
        );
      }
      i++; // closing quote
      toks.push({ kind: 'string', value: out, pos: start });
      continue;
    }
    if (
      (ch === '!' && src[i + 1] === '=') ||
      (ch === '<' && (src[i + 1] === '=' || src[i + 1] === '>')) ||
      (ch === '>' && src[i + 1] === '=') ||
      (ch === '=' && src[i + 1] === '=')
    ) {
      toks.push({ kind: 'op', value: src.slice(i, i + 2), pos: i });
      i += 2;
      continue;
    }
    if (ch === '=' || ch === '<' || ch === '>') {
      toks.push({ kind: 'op', value: ch, pos: i++ });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(src[i + 1] || ''))) {
      let start = i;
      if (ch === '-') i++;
      while (i < src.length && /[0-9.]/.test(src[i])) i++;
      toks.push({ kind: 'number', value: src.slice(start, i), pos: start });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let start = i;
      while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) i++;
      toks.push({ kind: 'ident', value: src.slice(start, i), pos: start });
      continue;
    }
    throw new InvalidQueryError(
      `Unexpected character "${ch}" at position ${i} in BXL filter expression`,
    );
  }
  toks.push({ kind: 'eof', value: '', pos: src.length });
  return toks;
}

export type TypeSpec =
  | { kind: 'is'; types: string[] }
  | { kind: 'exact'; types: string[] }
  | { kind: 'extends'; types: string[] };

export type BxlPredNode =
  | { kind: 'or'; left: BxlPredNode; right: BxlPredNode }
  | { kind: 'and'; left: BxlPredNode; right: BxlPredNode }
  | { kind: 'not'; expr: BxlPredNode }
  | { kind: 'type'; spec: TypeSpec }
  | { kind: 'fields'; spec: TypeSpec; where?: BxlPredNode }
  | { kind: 'linkSelector'; path: string[]; where: BxlPredNode }
  | { kind: 'multiFieldStream'; paths: string[][]; where: BxlPredNode }
  | {
      kind: 'compare';
      path: string[];
      op: '=' | '!=' | '<' | '<=' | '>' | '>=' | 'LIKE';
      value: string | number | boolean;
    }
  | {
      kind: 'in';
      path: string[];
      negated: boolean;
      values: (string | number | boolean)[];
    }
  | { kind: 'isNull'; path: string[]; negated: boolean };

export interface CompileBxlObjectFilterOptions {
  types?: Record<string, CodeRef>;
  /**
   * Optional pre-expanded concrete canonical type keys per alias (used when
   * semver range expansion maps one alias such as `Invoice` to multiple
   * concrete indexed versions `["@acme/billing@1.0.0/invoice/Invoice", ...]`).
   */
  expandedTypes?: Record<string, string[]>;
  /**
   * Optional catalog of concrete canonical type keys currently in the index.
   * When provided (and `expandedTypes` is not), `types` aliases are expanded
   * through `expandSemverTypes` (unversioned RRI defaults to `*`; explicit
   * semver ranges expand to matching indexed versions).
   */
  knownTypes?: Iterable<string>;
  includePrerelease?: boolean;
  virtualNetwork?: VirtualNetwork;
  /** Table alias for the root row (default `'i'`, expecting `card_meta` or `boxel_index`). */
  rootAlias?: string;
  /**
   * Storage backend for non-`card_meta` scalar attributes:
   * - `'value_store'` (default): queries `boxel_index_values` (Query V2 value store).
   * - `'search_doc'`: queries `boxel_index.search_doc` JSONB directly (for `main`).
   */
  attributeStorage?: 'value_store' | 'search_doc';
}

export interface CompiledBxlObjectFilter {
  expression: CardExpression;
  resolvedTypes: Record<string, string[]>;
  warnings: SemverExpansionWarning[];
}

function resolveTypeName(
  token: Tok,
  types: Record<string, CodeRef>,
  expandedTypes: Record<string, string[]>,
  virtualNetwork?: VirtualNetwork,
): string[] {
  if (token.kind === 'string') {
    let raw = token.value;
    let hash = raw.lastIndexOf('#');
    if (hash > 0) {
      let mod = raw.slice(0, hash);
      let name = raw.slice(hash + 1);
      return [canonicalTypeKey({ module: mod as any, name }, virtualNetwork)];
    }
    return [raw];
  }
  // Support both bare `Art3D` and canonical jq variable `$Art3D`
  let rawName = token.value;
  let bareName = rawName.startsWith('$') ? rawName.slice(1) : rawName;
  if (Object.hasOwn(expandedTypes, rawName)) {
    return expandedTypes[rawName];
  }
  if (Object.hasOwn(expandedTypes, bareName)) {
    return expandedTypes[bareName];
  }
  if (Object.hasOwn(types, rawName)) {
    return [canonicalTypeKey(types[rawName], virtualNetwork)];
  }
  if (Object.hasOwn(types, bareName)) {
    return [canonicalTypeKey(types[bareName], virtualNetwork)];
  }
  if (Object.hasOwn(BUILTIN_ROOT_TYPES, bareName)) {
    return [BUILTIN_ROOT_TYPES[bareName]];
  }
  throw new InvalidQueryError(
    `Unknown type alias "${token.value}" in BXL filter expression; declare it in the query's "types" map`,
  );
}

function substituteSelfPath(node: BxlPredNode, path: string[]): BxlPredNode {
  switch (node.kind) {
    case 'or':
      return {
        kind: 'or',
        left: substituteSelfPath(node.left, path),
        right: substituteSelfPath(node.right, path),
      };
    case 'and':
      return {
        kind: 'and',
        left: substituteSelfPath(node.left, path),
        right: substituteSelfPath(node.right, path),
      };
    case 'not':
      return { kind: 'not', expr: substituteSelfPath(node.expr, path) };
    case 'compare':
      return node.path.length === 0 ? { ...node, path } : node;
    case 'in':
      return node.path.length === 0 ? { ...node, path } : node;
    case 'isNull':
      return node.path.length === 0 ? { ...node, path } : node;
    default:
      return node;
  }
}

function hasSelfPath(node: BxlPredNode): boolean {
  switch (node.kind) {
    case 'or':
    case 'and':
      return hasSelfPath(node.left) || hasSelfPath(node.right);
    case 'not':
      return hasSelfPath(node.expr);
    case 'compare':
    case 'in':
    case 'isNull':
      return node.path.length === 0;
    default:
      return false;
  }
}

class Parser {
  #toks: Tok[];
  #pos = 0;
  #types: Record<string, CodeRef>;
  #expandedTypes: Record<string, string[]>;
  #virtualNetwork?: VirtualNetwork;

  constructor(
    toks: Tok[],
    types: Record<string, CodeRef>,
    expandedTypes: Record<string, string[]>,
    virtualNetwork?: VirtualNetwork,
  ) {
    this.#toks = toks;
    this.#types = types;
    this.#expandedTypes = expandedTypes;
    this.#virtualNetwork = virtualNetwork;
  }

  #peek(offset = 0): Tok {
    return this.#toks[Math.min(this.#pos + offset, this.#toks.length - 1)];
  }

  #next(): Tok {
    return this.#toks[this.#pos++];
  }

  #matchKeyword(kw: string): boolean {
    let t = this.#peek();
    if (t.kind === 'ident' && t.value.toLowerCase() === kw) {
      this.#pos++;
      return true;
    }
    return false;
  }

  #expect(kind: TokKind, label: string): Tok {
    let t = this.#peek();
    if (t.kind !== kind) {
      throw new InvalidQueryError(
        `Expected ${label} at position ${t.pos}, got "${t.value || t.kind}"`,
      );
    }
    return this.#next();
  }

  parse(): BxlPredNode {
    let node = this.#parsePipeNot();
    if (this.#peek().kind !== 'eof') {
      throw new InvalidQueryError(
        `Unexpected token "${this.#peek().value}" at position ${this.#peek().pos}`,
      );
    }
    return node;
  }

  #parsePipeNot(): BxlPredNode {
    let node = this.#parseOr();
    while (
      this.#peek().kind === 'pipe' &&
      this.#peek(1).kind === 'ident' &&
      this.#peek(1).value.toLowerCase() === 'not'
    ) {
      this.#next(); // '|'
      this.#next(); // 'not'
      node = { kind: 'not', expr: node };
    }
    return node;
  }

  #parseOr(): BxlPredNode {
    let left = this.#parseAnd();
    while (this.#matchKeyword('or')) {
      let right = this.#parseAnd();
      left = { kind: 'or', left, right };
    }
    return left;
  }

  #parseAnd(): BxlPredNode {
    let left = this.#parseNot();
    while (this.#matchKeyword('and')) {
      let right = this.#parseNot();
      left = { kind: 'and', left, right };
    }
    return left;
  }

  #parseNot(): BxlPredNode {
    if (this.#matchKeyword('not')) {
      return { kind: 'not', expr: this.#parseNot() };
    }
    return this.#parsePrimary();
  }

  #parseTypeList(): { types: string[]; argCount: number } {
    let out: string[] = [];
    let argCount = 0;
    this.#expect('lparen', '(');
    while (true) {
      let t = this.#peek();
      if (t.kind !== 'ident' && t.kind !== 'string') {
        throw new InvalidQueryError(
          `Expected type alias or string at position ${t.pos}`,
        );
      }
      out.push(
        ...resolveTypeName(
          this.#next(),
          this.#types,
          this.#expandedTypes,
          this.#virtualNetwork,
        ),
      );
      argCount++;
      if (this.#peek().kind === 'comma') {
        this.#next();
      } else {
        break;
      }
    }
    this.#expect('rparen', ')');
    return { types: out, argCount };
  }

  #parseTypeSpecInner(): TypeSpec {
    let t = this.#peek();
    if (
      t.kind === 'ident' &&
      this.#peek(1).kind === 'lparen' &&
      ['is', 'exact', 'extends'].includes(t.value.toLowerCase())
    ) {
      let fn = this.#next().value.toLowerCase();
      let { types: list, argCount } = this.#parseTypeList();
      if (fn === 'extends') {
        if (argCount !== 1) {
          throw new InvalidQueryError('extends() accepts exactly one type');
        }
        return { kind: 'extends', types: list };
      }
      return { kind: fn as 'is' | 'exact', types: list };
    }
    // Bare type name(s) inside `fields(Engine)` -> polymorphic `is(Engine)`
    let list: string[] = [];
    while (true) {
      let cur = this.#peek();
      if (cur.kind !== 'ident' && cur.kind !== 'string') {
        throw new InvalidQueryError(
          `Expected type alias inside fields() at position ${cur.pos}`,
        );
      }
      list.push(
        ...resolveTypeName(
          this.#next(),
          this.#types,
          this.#expandedTypes,
          this.#virtualNetwork,
        ),
      );
      if (this.#peek().kind === 'comma') {
        this.#next();
      } else {
        break;
      }
    }
    return { kind: 'is', types: list };
  }

  #parseLiteral(): string | number | boolean {
    let t = this.#peek();
    if (t.kind === 'string') {
      this.#next();
      return t.value;
    }
    if (t.kind === 'number') {
      this.#next();
      return Number(t.value);
    }
    if (t.kind === 'ident') {
      let low = t.value.toLowerCase();
      if (low === 'true') {
        this.#next();
        return true;
      }
      if (low === 'false') {
        this.#next();
        return false;
      }
    }
    throw new InvalidQueryError(
      `Expected literal value at position ${t.pos}, got "${t.value || t.kind}"`,
    );
  }

  #tryParseMultiFieldStream(): BxlPredNode | null {
    let saved = this.#pos;
    if (this.#peek().kind !== 'lparen') return null;
    this.#next(); // '('
    let paths: string[][] = [];
    while (true) {
      if (this.#peek().kind === 'dot') this.#next();
      if (this.#peek().kind !== 'ident') {
        this.#pos = saved;
        return null;
      }
      let p: string[] = [this.#next().value];
      while (this.#peek().kind === 'dot') {
        this.#next();
        if (this.#peek().kind !== 'ident') {
          this.#pos = saved;
          return null;
        }
        p.push(this.#next().value);
      }
      paths.push(p);
      if (this.#peek().kind === 'comma') {
        this.#next();
      } else {
        break;
      }
    }
    if (
      paths.length < 2 ||
      this.#peek().kind !== 'rparen' ||
      this.#peek(1).kind !== 'lbracket' ||
      this.#peek(2).kind !== 'rbracket' ||
      this.#peek(3).kind !== 'pipe'
    ) {
      this.#pos = saved;
      return null;
    }
    this.#next(); // ')'
    this.#next(); // '['
    this.#next(); // ']'
    this.#next(); // '|'
    if (!this.#matchKeyword('select')) {
      this.#pos = saved;
      return null;
    }
    this.#expect('lparen', '(');
    let where = this.#parseOr();
    this.#expect('rparen', ')');
    return { kind: 'multiFieldStream', paths, where };
  }

  #parsePrimary(): BxlPredNode {
    if (this.#peek().kind === 'lparen') {
      let multi = this.#tryParseMultiFieldStream();
      if (multi) return multi;
      this.#next();
      let inner = this.#parseOr();
      if (this.#peek().kind === 'pipe') {
        this.#next();
        if (this.#matchKeyword('not')) {
          inner = { kind: 'not', expr: inner };
        } else {
          throw new InvalidQueryError(
            `Expected "not" after "|" at position ${this.#peek().pos}`,
          );
        }
      }
      this.#expect('rparen', ')');
      return inner;
    }

    let t = this.#peek();
    if (t.kind === 'ident' && this.#peek(1).kind === 'lparen') {
      let fn = t.value.toLowerCase();
      if (fn === 'is' || fn === 'exact' || fn === 'extends') {
        this.#next();
        let { types: list, argCount } = this.#parseTypeList();
        if (fn === 'extends') {
          if (argCount !== 1) {
            throw new InvalidQueryError('extends() accepts exactly one type');
          }
          return { kind: 'type', spec: { kind: 'extends', types: list } };
        }
        return { kind: 'type', spec: { kind: fn, types: list } };
      }
      if (fn === 'contains') {
        this.#next();
        this.#expect('lparen', '(');
        if (this.#peek().kind === 'dot') this.#next();
        let path: string[] = [this.#expect('ident', 'field path').value];
        while (this.#peek().kind === 'dot') {
          this.#next();
          path.push(this.#expect('ident', 'field name').value);
        }
        this.#expect('comma', ',');
        let lit = this.#parseLiteral();
        if (typeof lit !== 'string') {
          throw new InvalidQueryError('contains() requires a string substring');
        }
        this.#expect('rparen', ')');
        return { kind: 'compare', path, op: 'LIKE', value: `%${lit}%` };
      }
      if (fn === 'fields') {
        this.#next();
        this.#expect('lparen', '(');
        let spec = this.#parseTypeSpecInner();
        this.#expect('rparen', ')');
        let where: BxlPredNode | undefined;
        if (this.#peek().kind === 'lbracket') {
          this.#next();
          if (this.#peek().kind === 'rbracket') {
            // Canonical jq: `fields(Engine)[] | select(.horsepower >= 300)`
            this.#next();
            if (this.#peek().kind === 'pipe') {
              this.#next();
              if (!this.#matchKeyword('select')) {
                throw new InvalidQueryError(
                  `Expected select(...) after "| " at position ${this.#peek().pos}`,
                );
              }
              this.#expect('lparen', '(');
              where = this.#parseOr();
              this.#expect('rparen', ')');
            }
          } else {
            // Readable BXL sugar: `fields(Engine)[Horsepower >= 300]`
            where = this.#parseOr();
            this.#expect('rbracket', ']');
          }
        }
        return { kind: 'fields', spec, where };
      }
    }

    // Optional leading dot for canonical jq paths (`.artist.nationality`, `._title`)
    // or standalone `.` inside `select(. == "urgent")` / `select(. | contains("urg"))`.
    let path: string[];
    if (this.#peek().kind === 'dot') {
      this.#next();
      if (this.#peek().kind === 'ident') {
        path = [this.#next().value];
        while (this.#peek().kind === 'dot') {
          this.#next();
          path.push(this.#expect('ident', 'field name').value);
        }
      } else {
        path = [];
      }
    } else {
      // Dotted path: `Artist.Nationality = 'Japanese'` or `Attachments[] | select(...)`
      path = [this.#expect('ident', 'field path').value];
      while (this.#peek().kind === 'dot') {
        this.#next();
        path.push(this.#expect('ident', 'field name').value);
      }
    }

    if (this.#peek().kind === 'lbracket') {
      this.#next();
      if (this.#peek().kind === 'rbracket') {
        // Canonical jq: `Attachments[] | select(is($VideoFile))` or `.tags[] | select(. == "urgent")`
        this.#next();
        this.#expect('pipe', '|');
        if (!this.#matchKeyword('select')) {
          throw new InvalidQueryError(
            `Expected select(...) after "| " at position ${this.#peek().pos}`,
          );
        }
        this.#expect('lparen', '(');
        let where = this.#parseOr();
        this.#expect('rparen', ')');
        if (hasSelfPath(where)) {
          return substituteSelfPath(where, path);
        }
        return { kind: 'linkSelector', path, where };
      }
      // Readable BXL sugar: `Attachments[is(VideoFile)]`
      let where = this.#parseOr();
      this.#expect('rbracket', ']');
      if (hasSelfPath(where)) {
        return substituteSelfPath(where, path);
      }
      return { kind: 'linkSelector', path, where };
    }

    if (this.#matchKeyword('is')) {
      let negated = this.#matchKeyword('not');
      if (!this.#matchKeyword('null')) {
        throw new InvalidQueryError(
          `Expected NULL after IS at position ${this.#peek().pos}`,
        );
      }
      return { kind: 'isNull', path, negated };
    }

    let negatedIn = false;
    if (this.#matchKeyword('not')) {
      negatedIn = true;
    }
    if (this.#matchKeyword('in')) {
      this.#expect('lparen', '(');
      let values: (string | number | boolean)[] = [];
      while (true) {
        values.push(this.#parseLiteral());
        if (this.#peek().kind === 'comma') this.#next();
        else break;
      }
      this.#expect('rparen', ')');
      return { kind: 'in', path, negated: negatedIn, values };
    }
    if (negatedIn) {
      throw new InvalidQueryError(
        `Unexpected NOT after path "${path.join('.')}"`,
      );
    }

    if (this.#peek().kind === 'pipe') {
      // Pure jq pipe: `.department.name | contains("Ancient")`
      this.#next();
      if (this.#matchKeyword('contains')) {
        this.#expect('lparen', '(');
        let lit = this.#parseLiteral();
        if (typeof lit !== 'string') {
          throw new InvalidQueryError('contains() requires a string substring');
        }
        this.#expect('rparen', ')');
        return { kind: 'compare', path, op: 'LIKE', value: `%${lit}%` };
      }
      throw new InvalidQueryError(
        `Unsupported jq pipe filter "${this.#peek().value}" at position ${this.#peek().pos}`,
      );
    }

    if (this.#matchKeyword('like')) {
      let lit = this.#parseLiteral();
      if (typeof lit !== 'string') {
        throw new InvalidQueryError('LIKE requires a string pattern');
      }
      return { kind: 'compare', path, op: 'LIKE', value: lit };
    }

    let opTok = this.#expect('op', 'comparison operator');
    let op =
      opTok.value === '=='
        ? '='
        : opTok.value === '<>'
          ? '!='
          : (opTok.value as '=' | '!=' | '<' | '<=' | '>' | '>=');
    let value = this.#parseLiteral();
    return { kind: 'compare', path, op, value };
  }
}

const MAX_BXL_LENGTH = 4096;
const MAX_BXL_DEPTH = 32;

export function parseBxlObjectFilter(
  expression: BxlExpressionSource,
  opts: CompileBxlObjectFilterOptions = {},
): BxlPredNode {
  let raw = unwrapBxlExpression(expression);
  if (raw.length > MAX_BXL_LENGTH) {
    throw new InvalidQueryError(
      `BXL filter expression exceeds maximum length of ${MAX_BXL_LENGTH} characters`,
    );
  }
  let toks = tokenize(raw);
  return new Parser(
    toks,
    opts.types ?? {},
    opts.expandedTypes ?? {},
    opts.virtualNetwork,
  ).parse();
}

function toCamelField(seg: string): string {
  if (seg.startsWith('_')) return seg;
  return seg[0].toLowerCase() + seg.slice(1);
}

function compileTypeSpecSql(alias: string, spec: TypeSpec): CardExpression {
  if (spec.types.length === 0) {
    // Empty semver range expansion matches nothing.
    return ['FALSE'];
  }
  if (spec.kind === 'is') {
    if (spec.types.length === 1) {
      return [
        `COALESCE(${alias}.types @> ARRAY[`,
        param(spec.types[0]),
        ']::text[], FALSE)',
      ];
    }
    return [
      `COALESCE(${alias}.types && ARRAY[`,
      ...spec.types.flatMap((t, idx) =>
        idx > 0 ? [',', param(t)] : [param(t)],
      ),
      ']::text[], FALSE)',
    ];
  }
  if (spec.kind === 'exact') {
    if (spec.types.length === 1) {
      return [`${alias}.primary_type =`, param(spec.types[0])];
    }
    return [
      `${alias}.primary_type = ANY(ARRAY[`,
      ...spec.types.flatMap((t, idx) =>
        idx > 0 ? [',', param(t)] : [param(t)],
      ),
      ']::text[])',
    ];
  }
  // strict extends(T): types && ARRAY[T...] AND NOT (primary_type = ANY(ARRAY[T...]))
  if (spec.types.length === 1) {
    return [
      `(COALESCE(${alias}.types @> ARRAY[`,
      param(spec.types[0]),
      `]::text[], FALSE) AND ${alias}.primary_type IS DISTINCT FROM`,
      param(spec.types[0]),
      ')',
    ];
  }
  return [
    `(COALESCE(${alias}.types && ARRAY[`,
    ...spec.types.flatMap((t, idx) => (idx > 0 ? [',', param(t)] : [param(t)])),
    `]::text[], FALSE) AND NOT (${alias}.primary_type = ANY(ARRAY[`,
    ...spec.types.flatMap((t, idx) => (idx > 0 ? [',', param(t)] : [param(t)])),
    ']::text[])))',
  ];
}

function fieldExprForCardMeta(
  alias: string,
  fieldSeg: string,
  fieldPathPrefix?: string,
): { sql: string; numericCast?: boolean } {
  let col = toCamelField(fieldSeg);
  if (!fieldPathPrefix) {
    if (col === '_title' || col === 'title') return { sql: `${alias}.title` };
    if (col === '_cardType' || col === 'cardType')
      return { sql: `${alias}.card_type` };
    if (col === 'lastModified')
      return { sql: `${alias}.last_modified`, numericCast: true };
    if (col === 'createdAt' || col === 'resourceCreatedAt')
      return { sql: `${alias}.resource_created_at`, numericCast: true };
  }
  // Non-card_meta attribute: resolve via `boxel_index_values` or `search_doc`
  return { sql: col };
}

function compileSearchDocAttrCompare(
  alias: string,
  leaf: string,
  op: '=' | '!=' | '<' | '<=' | '>' | '>=' | 'LIKE',
  value: string | number | boolean,
  counter: { n: number },
  fieldPathAlias?: string,
): CardExpression {
  let sqlOp = op === 'LIKE' ? 'ILIKE' : op;
  let wrap = (docExpr: string): CardExpression => {
    let pathExpr: CardExpression = fieldPathAlias
      ? [`string_to_array(${fieldPathAlias} || '.' ||`, param(leaf), ", '.')"]
      : leaf.includes('.')
        ? [`string_to_array(`, param(leaf), ", '.')"]
        : [`ARRAY[`, param(leaf), ']::text[]'];
    if (typeof value === 'number') {
      return [
        `(CASE WHEN jsonb_typeof(${docExpr} #>`,
        ...pathExpr,
        `) = 'number' THEN (${docExpr} #>>`,
        ...pathExpr,
        `)::numeric ${sqlOp}`,
        param(value),
        'ELSE FALSE END)',
      ];
    }
    if (typeof value === 'boolean') {
      return [
        `(CASE WHEN jsonb_typeof(${docExpr} #>`,
        ...pathExpr,
        `) = 'boolean' THEN (${docExpr} #>>`,
        ...pathExpr,
        `)::boolean ${sqlOp}`,
        param(value),
        'ELSE FALSE END)',
      ];
    }
    let elem = `el${++counter.n}`;
    return [
      `(CASE WHEN jsonb_typeof(${docExpr} #>`,
      ...pathExpr,
      `) = 'array' THEN EXISTS (SELECT 1 FROM jsonb_array_elements_text(${docExpr} #>`,
      ...pathExpr,
      `) AS ${elem} WHERE ${elem} ${sqlOp}`,
      param(value),
      `) ELSE COALESCE((${docExpr} #>>`,
      ...pathExpr,
      `) ${sqlOp}`,
      param(value),
      ', FALSE) END)',
    ];
  };
  if (alias === 'i') {
    return wrap('i.search_doc');
  }
  let bi = `bi${++counter.n}`;
  return [
    `EXISTS (SELECT 1 FROM boxel_index AS ${bi} WHERE ${bi}.realm_url = ${alias}.realm_url AND ${bi}.url = ${alias}.url AND ${bi}.type = ${alias}.type AND ${bi}.search_doc IS NOT NULL AND`,
    ...wrap(`${bi}.search_doc`),
    ')',
  ];
}

function compileNodeSql(
  node: BxlPredNode,
  alias: string,
  counter: { n: number },
  storage: 'value_store' | 'search_doc',
  fieldPathAlias?: string,
  depth = 0,
): CardExpression {
  if (depth > MAX_BXL_DEPTH) {
    throw new InvalidQueryError(
      `BXL filter expression exceeds maximum nesting depth of ${MAX_BXL_DEPTH}`,
    );
  }
  if (counter.n > 128) {
    throw new InvalidQueryError(
      `BXL filter expression exceeds maximum compiled subquery budget of 128`,
    );
  }
  switch (node.kind) {
    case 'or':
      return [
        '(',
        ...compileNodeSql(
          node.left,
          alias,
          counter,
          storage,
          fieldPathAlias,
          depth + 1,
        ),
        'OR',
        ...compileNodeSql(
          node.right,
          alias,
          counter,
          storage,
          fieldPathAlias,
          depth + 1,
        ),
        ')',
      ];
    case 'and':
      return [
        '(',
        ...compileNodeSql(
          node.left,
          alias,
          counter,
          storage,
          fieldPathAlias,
          depth + 1,
        ),
        'AND',
        ...compileNodeSql(
          node.right,
          alias,
          counter,
          storage,
          fieldPathAlias,
          depth + 1,
        ),
        ')',
      ];
    case 'not':
      return [
        'NOT (',
        ...compileNodeSql(
          node.expr,
          alias,
          counter,
          storage,
          fieldPathAlias,
          depth + 1,
        ),
        ')',
      ];
    case 'type': {
      // On root `boxel_index AS i` we probe `card_meta` (or directly on `alias` if already a `card_meta` alias)
      if (alias === 'i') {
        let cm = `cm${++counter.n}`;
        return [
          `EXISTS (SELECT 1 FROM card_meta AS ${cm} WHERE ${cm}.realm_url = i.realm_url AND ${cm}.url = i.url AND ${cm}.type = i.type AND ${cm}.is_deleted = FALSE AND`,
          ...compileTypeSpecSql(cm, node.spec),
          ')',
        ];
      }
      return compileTypeSpecSql(alias, node.spec);
    }
    case 'fields': {
      if (node.spec.types.length === 0) {
        return ['FALSE'];
      }
      if (
        !node.where &&
        node.spec.kind === 'is' &&
        node.spec.types.length === 1
      ) {
        let cm = `cm${++counter.n}`;
        return [
          `EXISTS (SELECT 1 FROM card_meta AS ${cm} WHERE ${cm}.realm_url = ${alias}.realm_url AND ${cm}.url = ${alias}.url AND ${cm}.type = ${alias}.type AND ${cm}.is_deleted = FALSE AND ${cm}.field_types @> ARRAY[`,
          param(node.spec.types[0]),
          ']::text[])',
        ];
      }
      let cft = `cft${++counter.n}`;
      let typeCond: CardExpression =
        node.spec.kind === 'extends'
          ? [
              `${cft}.field_type = ANY(ARRAY[`,
              ...node.spec.types.flatMap((t, idx) =>
                idx > 0 ? [',', param(t)] : [param(t)],
              ),
              `]::text[]) AND EXISTS (SELECT 1 FROM card_field_types AS ${cft}s WHERE ${cft}s.realm_url = ${cft}.realm_url AND ${cft}s.url = ${cft}.url AND ${cft}s.type = ${cft}.type AND ${cft}s.field_path = ${cft}.field_path AND NOT (${cft}s.field_type = ANY(ARRAY[`,
              ...node.spec.types.flatMap((t, idx) =>
                idx > 0 ? [',', param(t)] : [param(t)],
              ),
              ']::text[])))',
            ]
          : node.spec.types.length === 1
            ? [`${cft}.field_type =`, param(node.spec.types[0])]
            : [
                `${cft}.field_type = ANY(ARRAY[`,
                ...node.spec.types.flatMap((t, idx) =>
                  idx > 0 ? [',', param(t)] : [param(t)],
                ),
                ']::text[])',
              ];
      let expr: CardExpression = [
        `EXISTS (SELECT 1 FROM card_field_types AS ${cft} WHERE ${cft}.realm_url = ${alias}.realm_url AND ${cft}.url = ${alias}.url AND ${cft}.type = ${alias}.type AND`,
        ...typeCond,
      ];
      if (node.where) {
        expr.push(
          'AND (',
          ...compileNodeSql(
            node.where,
            alias,
            counter,
            storage,
            `${cft}.field_path`,
            depth + 1,
          ),
          ')',
        );
      }
      expr.push(')');
      return expr;
    }
    case 'multiFieldStream': {
      // Fast path: single-segment paths + simple self-compare (excluding `!=`
      // which must desugar through `NOT (==)` for complementarity)
      if (
        storage === 'value_store' &&
        !fieldPathAlias &&
        node.paths.every((p) => p.length === 1) &&
        node.where.kind === 'compare' &&
        node.where.op !== '!=' &&
        node.where.path.length === 0
      ) {
        let leaves = node.paths.map((p) => toCamelField(p[0]));
        let vc = `vc${++counter.n}`;
        let v = `v${counter.n}`;
        let vp = `vp${counter.n}`;
        let vr = `vr${counter.n}`;
        let valCol =
          typeof node.where.value === 'number' ? `${v}.num` : `${v}.txt`;
        let bindVal =
          typeof node.where.value === 'boolean'
            ? String(node.where.value)
            : node.where.value;
        let sqlOp = node.where.op === 'LIKE' ? 'ILIKE' : node.where.op;
        return [
          `EXISTS (SELECT 1 FROM boxel_index_value_realms AS ${vr} JOIN boxel_index_value_paths AS ${vp} ON ${vp}.path = ANY(ARRAY[`,
          ...leaves.flatMap((leaf, idx) =>
            idx > 0 ? [',', param(leaf)] : [param(leaf)],
          ),
          `]::text[]) JOIN boxel_index_value_cards AS ${vc} ON ${vc}.realm_url = ${alias}.realm_url AND ${vc}.url = ${alias}.url JOIN boxel_index_values AS ${v} ON ${v}.realm_id = ${vr}.id AND ${v}.path_id = ${vp}.id AND ${v}.card_id = ${vc}.id WHERE ${vr}.realm_url = ${alias}.realm_url AND ${alias}.type = 'instance' AND ${valCol} ${sqlOp}`,
          param(bindVal),
          ')',
        ];
      }
      // General path: desugar to OR over each field path in the comma stream
      let expanded = node.paths.map((p) =>
        hasSelfPath(node.where)
          ? substituteSelfPath(node.where, p)
          : ({
              kind: 'linkSelector',
              path: p,
              where: node.where,
            } as BxlPredNode),
      );
      let combined = expanded.reduce(
        (acc, cur): BxlPredNode => ({
          kind: 'or',
          left: acc,
          right: cur,
        }),
      );
      return compileNodeSql(
        combined,
        alias,
        counter,
        storage,
        fieldPathAlias,
        depth + 1,
      );
    }
    case 'linkSelector': {
      let via = node.path.map(toCamelField).join('.');
      let cl = `cl${++counter.n}`;
      let tgt = `tgt${counter.n}`;
      return [
        `EXISTS (SELECT 1 FROM card_links AS ${cl} JOIN card_meta AS ${tgt} ON ${tgt}.realm_url = ${alias}.realm_url AND ${tgt}.url = ${cl}.dst_url AND ${tgt}.is_deleted = FALSE AND ${tgt}.is_card_instance_file = FALSE WHERE ${cl}.realm_url = ${alias}.realm_url AND ${cl}.src_url = ${alias}.url AND ${cl}.src_type = ${alias}.type AND (${cl}.field_path =`,
        param(via),
        `OR ${cl}.field_path = '') AND (`,
        ...compileNodeSql(
          node.where,
          tgt,
          counter,
          storage,
          undefined,
          depth + 1,
        ),
        '))',
      ];
    }
    case 'compare': {
      // Compile `!=` uniformly as `NOT (==)` so missing fields and
      // plural arrays obey exact Boolean complementarity across both backends.
      if (node.op === '!=') {
        return [
          'NOT (',
          ...compileNodeSql(
            { ...node, op: '=' },
            alias,
            counter,
            storage,
            fieldPathAlias,
            depth + 1,
          ),
          ')',
        ];
      }
      // Multi-segment dotted path (`.origin.country == "Japan"`,
      // `.size.depthCm >= 30`, or `.artist.nationality == "Japanese"`):
      // match EITHER an embedded FieldDef path (`origin.country`, `size.depthCm`)
      // OR a card_links hop (`artist` -> target `.nationality`).
      if (node.path.length >= 2 && !fieldPathAlias) {
        let fullPath = node.path.map(toCamelField).join('.');
        let embeddedExpr: CardExpression;
        if (storage === 'search_doc') {
          embeddedExpr = compileSearchDocAttrCompare(
            alias,
            fullPath,
            node.op,
            node.value,
            counter,
            undefined,
          );
        } else {
          let vc = `vc${++counter.n}`;
          let v = `v${counter.n}`;
          let vp = `vp${counter.n}`;
          let vr = `vr${counter.n}`;
          let valCol = typeof node.value === 'number' ? `${v}.num` : `${v}.txt`;
          let bindVal =
            typeof node.value === 'boolean' ? String(node.value) : node.value;
          let sqlOp = node.op === 'LIKE' ? 'ILIKE' : node.op;
          embeddedExpr = [
            `EXISTS (SELECT 1 FROM boxel_index_value_realms AS ${vr} JOIN boxel_index_value_paths AS ${vp} ON ${vp}.path =`,
            param(fullPath),
            `JOIN boxel_index_value_cards AS ${vc} ON ${vc}.realm_url = ${alias}.realm_url AND ${vc}.url = ${alias}.url JOIN boxel_index_values AS ${v} ON ${v}.realm_id = ${vr}.id AND ${v}.path_id = ${vp}.id AND ${v}.card_id = ${vc}.id WHERE ${vr}.realm_url = ${alias}.realm_url AND ${alias}.type = 'instance' AND ${valCol} ${sqlOp}`,
            param(bindVal),
            ')',
          ];
        }
        let head = toCamelField(node.path[0]);
        let rest: BxlPredNode = {
          kind: 'compare',
          path: node.path.slice(1),
          op: node.op,
          value: node.value,
        };
        let linkExpr = compileNodeSql(
          { kind: 'linkSelector', path: [head], where: rest },
          alias,
          counter,
          storage,
          undefined,
          depth + 1,
        );
        return ['(', ...embeddedExpr, 'OR', ...linkExpr, ')'];
      }

      let leaf = node.path.map(toCamelField).join('.');
      if (!fieldPathAlias && alias !== 'i') {
        let meta = fieldExprForCardMeta(alias, leaf);
        if (meta.sql.startsWith(`${alias}.`)) {
          if (node.op === 'LIKE') {
            return [
              `COALESCE(${meta.sql} ILIKE`,
              param(node.value),
              ', FALSE)',
            ];
          }
          return [
            `COALESCE(${meta.sql} ${node.op}`,
            param(node.value),
            ', FALSE)',
          ];
        }
      }
      // On root `boxel_index AS i`, `_title` and `_cardType` live on
      // `card_meta` (not as columns on `boxel_index`), so probe `card_meta`
      // safely when `storage === 'value_store'`; regular `title` falls through
      // to `boxel_index_values` / `search_doc`.
      if (
        !fieldPathAlias &&
        alias === 'i' &&
        (leaf === '_title' || leaf === '_cardType')
      ) {
        if (storage === 'search_doc') {
          return compileSearchDocAttrCompare(
            alias,
            leaf,
            node.op,
            node.value,
            counter,
            undefined,
          );
        }
        let cm = `cm${++counter.n}`;
        let col = leaf === '_title' ? `${cm}.title` : `${cm}.card_type`;
        let sqlOp = node.op === 'LIKE' ? 'ILIKE' : node.op;
        return [
          `EXISTS (SELECT 1 FROM card_meta AS ${cm} WHERE ${cm}.realm_url = ${alias}.realm_url AND ${cm}.url = ${alias}.url AND ${cm}.type = ${alias}.type AND ${cm}.is_deleted = FALSE AND ${col} ${sqlOp}`,
          param(node.value),
          ')',
        ];
      }

      if (storage === 'search_doc') {
        return compileSearchDocAttrCompare(
          alias,
          leaf,
          node.op,
          node.value,
          counter,
          fieldPathAlias,
        );
      }

      // General typed attribute comparison via `boxel_index_values` (using cross-type index!)
      let vc = `vc${++counter.n}`;
      let v = `v${counter.n}`;
      let vp = `vp${counter.n}`;
      let vr = `vr${counter.n}`;
      let valCol = typeof node.value === 'number' ? `${v}.num` : `${v}.txt`;
      let bindVal =
        typeof node.value === 'boolean' ? String(node.value) : node.value;
      let sqlOp = node.op === 'LIKE' ? 'ILIKE' : node.op;
      let pathMatch: CardExpression = fieldPathAlias
        ? [`${vp}.path = (${fieldPathAlias} || '.' ||`, param(leaf), ')']
        : [`${vp}.path =`, param(leaf)];
      return [
        `EXISTS (SELECT 1 FROM boxel_index_value_realms AS ${vr} JOIN boxel_index_value_paths AS ${vp} ON`,
        ...pathMatch,
        `JOIN boxel_index_value_cards AS ${vc} ON ${vc}.realm_url = ${alias}.realm_url AND ${vc}.url = ${alias}.url JOIN boxel_index_values AS ${v} ON ${v}.realm_id = ${vr}.id AND ${v}.path_id = ${vp}.id AND ${v}.card_id = ${vc}.id WHERE ${vr}.realm_url = ${alias}.realm_url AND ${alias}.type = 'instance' AND ${valCol} ${sqlOp}`,
        param(bindVal),
        ')',
      ];
    }
    case 'in': {
      let leaf = node.path.map(toCamelField).join('.');
      if (storage === 'search_doc') {
        let clauses = node.values.map((val) =>
          compileSearchDocAttrCompare(
            alias,
            leaf,
            '=',
            val,
            counter,
            fieldPathAlias,
          ),
        );
        let body: CardExpression = ['('];
        clauses.forEach((c, idx) => {
          if (idx > 0) body.push('OR');
          body.push(...c);
        });
        body.push(')');
        return node.negated ? ['NOT', ...body] : body;
      }
      let vc = `vc${++counter.n}`;
      let v = `v${counter.n}`;
      let vp = `vp${counter.n}`;
      let vr = `vr${counter.n}`;
      let isNum = node.values.every((x) => typeof x === 'number');
      let valCol = isNum ? `${v}.num` : `${v}.txt`;
      let cast = isNum ? '::numeric[]' : '::text[]';
      let prefix = node.negated ? 'NOT EXISTS' : 'EXISTS';
      let pathMatch: CardExpression = fieldPathAlias
        ? [`${vp}.path = (${fieldPathAlias} || '.' ||`, param(leaf), ')']
        : [`${vp}.path =`, param(leaf)];
      return [
        `${prefix} (SELECT 1 FROM boxel_index_value_realms AS ${vr} JOIN boxel_index_value_paths AS ${vp} ON`,
        ...pathMatch,
        `JOIN boxel_index_value_cards AS ${vc} ON ${vc}.realm_url = ${alias}.realm_url AND ${vc}.url = ${alias}.url JOIN boxel_index_values AS ${v} ON ${v}.realm_id = ${vr}.id AND ${v}.path_id = ${vp}.id AND ${v}.card_id = ${vc}.id WHERE ${vr}.realm_url = ${alias}.realm_url AND ${alias}.type = 'instance' AND ${valCol} = ANY(ARRAY[`,
        ...node.values.flatMap((val, idx) =>
          idx > 0 ? [',', param(val)] : [param(val)],
        ),
        `]${cast}))`,
      ];
    }
    case 'isNull': {
      let leaf = node.path.map(toCamelField).join('.');
      if (!fieldPathAlias && alias !== 'i') {
        let meta = fieldExprForCardMeta(alias, leaf);
        if (meta.sql.startsWith(`${alias}.`)) {
          return [`${meta.sql} IS ${node.negated ? 'NOT ' : ''}NULL`];
        }
      }
      if (storage === 'search_doc') {
        let pathExpr: CardExpression = fieldPathAlias
          ? [
              `string_to_array(${fieldPathAlias} || '.' ||`,
              param(leaf),
              ", '.')",
            ]
          : leaf.includes('.')
            ? [`string_to_array(`, param(leaf), ", '.')"]
            : [`ARRAY[`, param(leaf), ']::text[]'];
        if (alias === 'i') {
          return [
            `(i.search_doc #>>`,
            ...pathExpr,
            `) IS ${node.negated ? 'NOT ' : ''}NULL`,
          ];
        }
        let bi = `bi${++counter.n}`;
        return [
          `EXISTS (SELECT 1 FROM boxel_index AS ${bi} WHERE ${bi}.realm_url = ${alias}.realm_url AND ${bi}.url = ${alias}.url AND ${bi}.type = ${alias}.type AND (${bi}.search_doc #>>`,
          ...pathExpr,
          `) IS ${node.negated ? 'NOT ' : ''}NULL)`,
        ];
      }
      let vc = `vc${++counter.n}`;
      let v = `v${counter.n}`;
      let vp = `vp${counter.n}`;
      let vr = `vr${counter.n}`;
      let prefix = node.negated ? 'EXISTS' : 'NOT EXISTS';
      let pathMatch: CardExpression = fieldPathAlias
        ? [`${vp}.path = (${fieldPathAlias} || '.' ||`, param(leaf), ')']
        : [`${vp}.path =`, param(leaf)];
      return [
        `${prefix} (SELECT 1 FROM boxel_index_value_realms AS ${vr} JOIN boxel_index_value_paths AS ${vp} ON`,
        ...pathMatch,
        `JOIN boxel_index_value_cards AS ${vc} ON ${vc}.realm_url = ${alias}.realm_url AND ${vc}.url = ${alias}.url JOIN boxel_index_values AS ${v} ON ${v}.realm_id = ${vr}.id AND ${v}.path_id = ${vp}.id AND ${v}.card_id = ${vc}.id WHERE ${vr}.realm_url = ${alias}.realm_url AND ${alias}.type = 'instance')`,
      ];
    }
  }
}

function compileTypeSpecSqlite(alias: string, spec: TypeSpec): CardExpression {
  if (spec.types.length === 0) {
    return ['0 = 1'];
  }
  let inList = (col: string, vals: string[]): CardExpression => [
    `${col} IN (`,
    ...vals.flatMap((t, idx) => (idx > 0 ? [',', param(t)] : [param(t)])),
    ')',
  ];
  let primaryExpr = `json_extract(${alias}.types, '$[0]')`;
  if (spec.kind === 'is') {
    return [
      `EXISTS (SELECT 1 FROM json_each(${alias}.types) WHERE`,
      ...inList('value', spec.types),
      ')',
    ];
  }
  if (spec.kind === 'exact') {
    return inList(primaryExpr, spec.types);
  }
  // strict extends(T): has T in types AND primary type is not in T
  return [
    `(EXISTS (SELECT 1 FROM json_each(${alias}.types) WHERE`,
    ...inList('value', spec.types),
    `) AND (`,
    `${primaryExpr} IS NULL OR NOT (`,
    ...inList(primaryExpr, spec.types),
    ')))',
  ];
}

function sqliteJsonPathExpr(
  leaf: string,
  fieldPathAlias?: string,
): CardExpression {
  if (fieldPathAlias) {
    return [`('$.' || ${fieldPathAlias} || '.' ||`, param(leaf), ')'];
  }
  return [param(`$.${leaf}`)];
}

function compileSearchDocAttrCompareSqlite(
  alias: string,
  leaf: string,
  op: '=' | '!=' | '<' | '<=' | '>' | '>=' | 'LIKE',
  value: string | number | boolean,
  counter: { n: number },
  fieldPathAlias?: string,
): CardExpression {
  let docExpr = `${alias}.search_doc`;
  let jp = sqliteJsonPathExpr(leaf, fieldPathAlias);
  if (typeof value === 'number') {
    let sqlOp = op === '!=' ? '<>' : op;
    return [
      `(CASE WHEN json_type(${docExpr},`,
      ...jp,
      `) IN ('integer', 'real') THEN CAST(json_extract(${docExpr},`,
      ...jp,
      `) AS REAL) ${sqlOp}`,
      param(value),
      'ELSE 0 END)',
    ];
  }
  if (typeof value === 'boolean') {
    let sqlOp = op === '!=' ? '<>' : op;
    let boolNum = value ? 1 : 0;
    return [
      `(CASE WHEN json_type(${docExpr},`,
      ...jp,
      `) IN ('true', 'false') THEN CAST(json_extract(${docExpr},`,
      ...jp,
      `) AS INTEGER) ${sqlOp}`,
      param(boolNum),
      'ELSE 0 END)',
    ];
  }
  let el = `el${++counter.n}`;
  if (op === 'LIKE') {
    return [
      `(CASE WHEN json_type(${docExpr},`,
      ...jp,
      `) = 'array' THEN EXISTS (SELECT 1 FROM json_each(${docExpr},`,
      ...jp,
      `) AS ${el} WHERE LOWER(CAST(${el}.value AS TEXT)) LIKE LOWER(`,
      param(value),
      `) ESCAPE '\\') ELSE LOWER(COALESCE(CAST(json_extract(${docExpr},`,
      ...jp,
      `) AS TEXT), '')) LIKE LOWER(`,
      param(value),
      `) ESCAPE '\\' END)`,
    ];
  }
  let sqlOp = op === '!=' ? '<>' : op;
  return [
    `(CASE WHEN json_type(${docExpr},`,
    ...jp,
    `) = 'array' THEN EXISTS (SELECT 1 FROM json_each(${docExpr},`,
    ...jp,
    `) AS ${el} WHERE CAST(${el}.value AS TEXT) ${sqlOp}`,
    param(value),
    `) ELSE COALESCE(CAST(json_extract(${docExpr},`,
    ...jp,
    `) AS TEXT) ${sqlOp}`,
    param(value),
    ', 0) END)',
  ];
}

function compileNodeSqlSqlite(
  node: BxlPredNode,
  alias: string,
  counter: { n: number },
  fieldPathAlias?: string,
): CardExpression {
  switch (node.kind) {
    case 'or':
      return [
        '(',
        ...compileNodeSqlSqlite(node.left, alias, counter, fieldPathAlias),
        'OR',
        ...compileNodeSqlSqlite(node.right, alias, counter, fieldPathAlias),
        ')',
      ];
    case 'and':
      return [
        '(',
        ...compileNodeSqlSqlite(node.left, alias, counter, fieldPathAlias),
        'AND',
        ...compileNodeSqlSqlite(node.right, alias, counter, fieldPathAlias),
        ')',
      ];
    case 'not':
      return [
        '(NOT (',
        ...compileNodeSqlSqlite(node.expr, alias, counter, fieldPathAlias),
        '))',
      ];
    case 'type':
      return compileTypeSpecSqlite(alias, node.spec);
    case 'fields': {
      let cft = `cft${++counter.n}`;
      let typeIn: CardExpression = [
        `${cft}.field_type IN (`,
        ...node.spec.types.flatMap((t, idx) =>
          idx > 0 ? [',', param(t)] : [param(t)],
        ),
        ')',
      ];
      if (!node.where) {
        return [
          `EXISTS (SELECT 1 FROM card_field_types AS ${cft} WHERE ${cft}.realm_url = ${alias}.realm_url AND ${cft}.url = ${alias}.url AND ${cft}.type = ${alias}.type AND`,
          ...typeIn,
          ')',
        ];
      }
      return [
        `EXISTS (SELECT 1 FROM card_field_types AS ${cft} WHERE ${cft}.realm_url = ${alias}.realm_url AND ${cft}.url = ${alias}.url AND ${cft}.type = ${alias}.type AND`,
        ...typeIn,
        'AND',
        ...compileNodeSqlSqlite(
          node.where,
          alias,
          counter,
          `${cft}.field_path`,
        ),
        ')',
      ];
    }
    case 'linkSelector': {
      let cl = `cl${++counter.n}`;
      let tgt = `tgt${++counter.n}`;
      let fieldPath = node.path.map(toCamelField).join('.');
      return [
        `EXISTS (SELECT 1 FROM card_links AS ${cl} JOIN boxel_index AS ${tgt} ON ${tgt}.realm_url = ${alias}.realm_url AND (${tgt}.url = ${cl}.dst_url OR ${tgt}.url = ${cl}.dst_url || '.json') AND (${tgt}.is_deleted = 0 OR ${tgt}.is_deleted IS NULL) WHERE ${cl}.realm_url = ${alias}.realm_url AND ${cl}.src_url = ${alias}.url AND ${cl}.src_type = ${alias}.type AND ${cl}.field_path =`,
        param(fieldPath),
        'AND',
        ...compileNodeSqlSqlite(node.where, tgt, counter),
        ')',
      ];
    }
    case 'multiFieldStream': {
      let branches = node.paths.map((p) => {
        let fieldPath = p.map(toCamelField).join('.');
        return compileNodeSqlSqlite(
          node.where,
          alias,
          counter,
          `'${fieldPath.replace(/'/g, "''")}'`,
        );
      });
      if (branches.length === 0) return ['0 = 1'];
      return [
        '(',
        ...branches.flatMap((b, idx) => (idx > 0 ? ['OR', ...b] : b)),
        ')',
      ];
    }
    case 'compare': {
      let leaf = node.path.map(toCamelField).join('.');
      return compileSearchDocAttrCompareSqlite(
        alias,
        leaf,
        node.op,
        node.value,
        counter,
        fieldPathAlias,
      );
    }
    case 'in': {
      if (node.values.length === 0) {
        return [node.negated ? '1 = 1' : '0 = 1'];
      }
      let leaf = node.path.map(toCamelField).join('.');
      let jp = sqliteJsonPathExpr(leaf, fieldPathAlias);
      let isNum = node.values.every((v) => typeof v === 'number');
      let extractExpr: CardExpression = isNum
        ? [`CAST(json_extract(${alias}.search_doc,`, ...jp, `) AS REAL)`]
        : [`CAST(json_extract(${alias}.search_doc,`, ...jp, `) AS TEXT)`];
      let listExpr: CardExpression = node.values.flatMap((v, idx) =>
        idx > 0 ? [',', param(v)] : [param(v)],
      );
      return [
        '(',
        ...extractExpr,
        node.negated ? 'NOT IN (' : 'IN (',
        ...listExpr,
        '))',
      ];
    }
    case 'isNull': {
      let leaf = node.path.map(toCamelField).join('.');
      let jp = sqliteJsonPathExpr(leaf, fieldPathAlias);
      return [
        `(json_extract(${alias}.search_doc,`,
        ...jp,
        `) IS ${node.negated ? 'NOT ' : ''}NULL)`,
      ];
    }
  }
}

export function compileBxlObjectFilterWithMeta(
  expression: BxlExpressionSource,
  opts: CompileBxlObjectFilterOptions = {},
): CompiledBxlObjectFilter {
  let expandedTypes = opts.expandedTypes;
  let warnings: SemverExpansionWarning[] = [];
  if (!expandedTypes && opts.types && opts.knownTypes) {
    let expanded = expandSemverTypes(opts.types, {
      knownTypes: opts.knownTypes,
      includePrerelease: opts.includePrerelease,
      virtualNetwork: opts.virtualNetwork,
    });
    expandedTypes = expanded.expandedTypes;
    warnings = expanded.warnings;
  }
  let ast = parseBxlObjectFilter(expression, { ...opts, expandedTypes });
  let rootAlias = opts.rootAlias ?? 'i';
  let pgExpr = compileNodeSql(
    ast,
    rootAlias,
    { n: 0 },
    opts.attributeStorage ?? 'value_store',
  );
  let sqliteExpr = compileNodeSqlSqlite(ast, rootAlias, { n: 0 });
  return {
    expression: [
      dbExpression({
        pg: pgExpr as Expression,
        sqlite: sqliteExpr as Expression,
      }),
    ],
    resolvedTypes: expandedTypes ?? {},
    warnings,
  };
}

export function compileBxlObjectFilter(
  expression: BxlExpressionSource,
  opts: CompileBxlObjectFilterOptions = {},
): CardExpression {
  return compileBxlObjectFilterWithMeta(expression, opts).expression;
}
