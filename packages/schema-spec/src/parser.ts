import {
  CARD_IR_VERSION,
  type BacklinkIR,
  type ComputationIR,
  type ConstIR,
  type EventIR,
  type ExpressionFnIR,
  type ExternViewIR,
  type FieldIR,
  type FieldKind,
  type InterfaceMapEntryIR,
  type InterfaceMapIR,
  type InvariantIR,
  type LifecycleIR,
  type LifecycleTransitionIR,
  type ModifierArgIR,
  type ModifierIR,
  type ModuleSchemaIR,
  type OperationBase,
  type OperationIR,
  type ParamIR,
  type SchemaBlockIR,
  type SchemaDiagnostic,
  type SecurityIR,
  type SourceSpan,
  type TargetIR,
  type TypeRefIR,
} from './ir.ts';
import {
  offsetToLineCol,
  scanModuleSource,
  type ScannedModule,
  type ScannedSchemaBlock,
} from './scanner.ts';

const FIELD_KINDS = new Set<FieldKind>([
  'contains',
  'containsMany',
  'linksTo',
  'linksToMany',
  'containsMap',
  'containsSet',
]);

const FIELD_MODIFIERS = new Set<string>([
  'searchable',
  'unique',
  'query',
  'bits',
  'immutable',
  'optional',
  'seat',
  'custody',
  'bucket',
  'boundedReturn',
]);

const BACKLINK_QUERY_RE =
  /^query\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*\.([A-Za-z_][A-Za-z0-9_]*)\s*==\s*this\s*\)$/;

const OPERATION_BASES = new Set<OperationBase>([
  'transform',
  'transact',
  'create',
  'delete',
  'update',
  'appendContainsMany',
  'appendLine',
  'read',
  'query',
  'callApi',
]);

interface Token {
  kind: 'ident' | 'string' | 'number' | 'punct' | 'eof';
  value: string;
  start: number;
  end: number;
}

class ParseError extends Error {
  offset: number;
  code: string;
  constructor(message: string, offset: number, code = 'E_SCHEMA_PARSE') {
    super(message);
    this.offset = offset;
    this.code = code;
  }
}

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = src.length;

  while (i < n) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const start = i;
      const quote = ch;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\') i += 2;
        else i++;
      }
      i++;
      tokens.push({ kind: 'string', value: src.slice(start, i), start, end: i });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < n && /[0-9_.]/.test(src[i]!)) i++;
      tokens.push({ kind: 'number', value: src.slice(start, i), start, end: i });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i]!)) i++;
      tokens.push({ kind: 'ident', value: src.slice(start, i), start, end: i });
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '=>' || two === '->' || two === '==' || two === '!=' || two === '>=' || two === '<=') {
      tokens.push({ kind: 'punct', value: two, start: i, end: i + 2 });
      i += 2;
      continue;
    }
    tokens.push({ kind: 'punct', value: ch, start: i, end: i + 1 });
    i++;
  }

  tokens.push({ kind: 'eof', value: '', start: n, end: n });
  return tokens;
}

class SchemaBlockParser {
  private tokens: Token[];
  private pos = 0;
  private content: string;
  private fullSource: string;
  private baseOffset: number;

  constructor(content: string, fullSource: string, baseOffset: number) {
    this.content = content;
    this.fullSource = fullSource;
    this.baseOffset = baseOffset;
    this.tokens = tokenize(content);
  }

  private peek(ahead = 0): Token {
    return this.tokens[Math.min(this.pos + ahead, this.tokens.length - 1)]!;
  }

  private next(): Token {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos++;
    return tok;
  }

  private span(startLocal: number, endLocal: number): SourceSpan {
    const absStart = this.baseOffset + startLocal;
    const absEnd = this.baseOffset + endLocal;
    const { line, column } = offsetToLineCol(this.fullSource, absStart);
    return { start: absStart, end: absEnd, line, column };
  }

  private expect(value: string): Token {
    const tok = this.peek();
    if (tok.value !== value) {
      throw new ParseError(
        `Expected '${value}' but found '${tok.value || 'EOF'}'`,
        tok.start,
      );
    }
    return this.next();
  }

  private expectIdent(label: string): Token {
    const tok = this.peek();
    if (tok.kind !== 'ident') {
      throw new ParseError(
        `Expected ${label} identifier but found '${tok.value || 'EOF'}'`,
        tok.start,
      );
    }
    return this.next();
  }

  private assertNotDecorator(): void {
    const tok = this.peek();
    if (tok.value === '@') {
      const next = this.peek(1);
      const name = next.kind === 'ident' ? next.value : '...';
      throw new ParseError(
        `Decorators ('@${name}') are not allowed inside <schema> (reserved for imported TypeScript decorators like @tracked/@action outside <schema>). Use plain <schema> keywords instead (e.g. 'searchable', 'query { ... }', 'op ... as callApi').`,
        tok.start,
        'E_SCHEMA_DECORATOR_FORBIDDEN',
      );
    }
  }

  private readBalancedSlice(open: string, close: string): { raw: string; start: number; end: number } {
    const startTok = this.expect(open);
    let depth = 1;
    while (this.peek().kind !== 'eof' && depth > 0) {
      const t = this.next();
      if (t.value === open) depth++;
      else if (t.value === close) {
        depth--;
        if (depth === 0) {
          return {
            raw: this.content.slice(startTok.end, t.start).trim(),
            start: startTok.start,
            end: t.end,
          };
        }
      }
    }
    throw new ParseError(`Unclosed '${open}' in <schema> block`, startTok.start);
  }

  private readUntilSemicolon(): { raw: string; start: number; end: number } {
    const start = this.peek().start;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    while (this.peek().kind !== 'eof') {
      const t = this.peek();
      if (t.value === ';' && paren === 0 && brace === 0 && bracket === 0) {
        const end = t.start;
        this.next();
        return {
          raw: this.content.slice(start, end).trim(),
          start,
          end,
        };
      }
      this.next();
      if (t.value === '(') paren++;
      else if (t.value === ')') paren = Math.max(0, paren - 1);
      else if (t.value === '{') brace++;
      else if (t.value === '}') brace = Math.max(0, brace - 1);
      else if (t.value === '[') bracket++;
      else if (t.value === ']') bracket = Math.max(0, bracket - 1);
    }
    throw new ParseError("Expected ';' terminating declaration", start);
  }

  private readParamDefault(): { raw: string; start: number; end: number } {
    const start = this.peek().start;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    while (this.peek().kind !== 'eof') {
      const t = this.peek();
      if ((t.value === ',' || t.value === ')') && paren === 0 && brace === 0 && bracket === 0) {
        return {
          raw: this.content.slice(start, t.start).trim(),
          start,
          end: t.start,
        };
      }
      this.next();
      if (t.value === '(') paren++;
      else if (t.value === ')') paren = Math.max(0, paren - 1);
      else if (t.value === '{') brace++;
      else if (t.value === '}') brace = Math.max(0, brace - 1);
      else if (t.value === '[') bracket++;
      else if (t.value === ']') bracket = Math.max(0, bracket - 1);
    }
    throw new ParseError("Unclosed parameter default", start);
  }

  private parseModifiers(): ModifierIR[] {
    const list: ModifierIR[] = [];
    while (true) {
      this.assertNotDecorator();
      const tok = this.peek();
      if (tok.kind !== 'ident' || !FIELD_MODIFIERS.has(tok.value)) break;
      this.next();
      const args: ModifierArgIR[] = [];
      let blockRaw: string | undefined;
      let end = tok.end;

      if (this.peek().value === '(') {
        const open = this.next();
        let paren = 1;
        let brace = 0;
        let bracket = 0;
        let segStart = this.peek().start;
        while (this.peek().kind !== 'eof' && paren > 0) {
          const t = this.peek();
          if (t.value === ',' && paren === 1 && brace === 0 && bracket === 0) {
            this.pushModifierArg(args, this.content.slice(segStart, t.start).trim());
            this.next();
            segStart = this.peek().start;
            continue;
          }
          if (t.value === ')' && paren === 1 && brace === 0 && bracket === 0) {
            const chunk = this.content.slice(segStart, t.start).trim();
            if (chunk) this.pushModifierArg(args, chunk);
            end = t.end;
            this.next();
            paren = 0;
            break;
          }
          this.next();
          if (t.value === '(') paren++;
          else if (t.value === ')') paren--;
          else if (t.value === '{') brace++;
          else if (t.value === '}') brace = Math.max(0, brace - 1);
          else if (t.value === '[') bracket++;
          else if (t.value === ']') bracket = Math.max(0, bracket - 1);
        }
        if (paren !== 0) {
          throw new ParseError(`Unclosed '(' in modifier '${tok.value}'`, open.start);
        }
      } else if (tok.value === 'query' && this.peek().value === '{') {
        const body = this.readBalancedSlice('{', '}');
        blockRaw = body.raw;
        end = body.end;
      }

      list.push({
        name: tok.value,
        args,
        blockRaw,
        span: this.span(tok.start, end),
      });
    }
    return list;
  }

  private pushModifierArg(args: ModifierArgIR[], raw: string): void {
    if (!raw) return;
    const named = raw.match(/^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]+)$/);
    if (named && !raw.startsWith('{')) {
      args.push({ name: named[1], rawValue: named[2]!.trim() });
    } else {
      args.push({ rawValue: raw });
    }
  }

  private parseTypeRef(): TypeRefIR {
    const startTok = this.expectIdent('type name');
    let name = startTok.value;
    let end = startTok.end;
    while (this.peek().value === '.') {
      this.next();
      const seg = this.expectIdent('qualified type segment');
      name += '.' + seg.value;
      end = seg.end;
    }
    return { name, span: this.span(startTok.start, end) };
  }

  private parseFieldKindAndType(): { kind: FieldKind; type: TypeRefIR } {
    const kindTok = this.expectIdent('Boxel field primitive');
    if (!FIELD_KINDS.has(kindTok.value as FieldKind)) {
      throw new ParseError(
        `Unknown field primitive '${kindTok.value}'. Expected one of: contains, containsMany, linksTo, linksToMany, containsMap, containsSet`,
        kindTok.start,
      );
    }
    const kind = kindTok.value as FieldKind;
    this.expect('<');
    if (kind === 'containsMap') {
      const keyType = this.parseTypeRef();
      this.expect(',');
      let valueType: TypeRefIR;
      let mapValueKind: FieldKind | undefined;
      if (
        this.peek().kind === 'ident' &&
        FIELD_KINDS.has(this.peek().value as FieldKind) &&
        this.peek(1).value === '<'
      ) {
        const nested = this.parseFieldKindAndType();
        mapValueKind = nested.kind;
        valueType = nested.type;
      } else {
        valueType = this.parseTypeRef();
      }
      const close = this.expect('>');
      return {
        kind,
        type: {
          name: valueType.name,
          keyType,
          valueType,
          mapValueKind,
          span: this.span(kindTok.start, close.end),
        },
      };
    }
    const inner = this.parseTypeRef();
    this.expect('>');
    return { kind, type: inner };
  }

  private parseParamList(): ParamIR[] {
    this.expect('(');
    const params: ParamIR[] = [];
    while (this.peek().value !== ')' && this.peek().kind !== 'eof') {
      const nameTok = this.expectIdent('parameter name');
      let optional = false;
      if (this.peek().value === '?') {
        optional = true;
        this.next();
      }
      this.expect(':');
      let kind: FieldKind | undefined;
      let type: TypeRefIR;
      if (
        this.peek().kind === 'ident' &&
        FIELD_KINDS.has(this.peek().value as FieldKind) &&
        this.peek(1).value === '<'
      ) {
        const parsed = this.parseFieldKindAndType();
        kind = parsed.kind;
        type = parsed.type;
      } else {
        type = this.parseTypeRef();
      }
      const modifiers = this.parseModifiers();
      let defaultRaw: string | undefined;
      let end = modifiers.length
        ? modifiers[modifiers.length - 1]!.span.end - this.baseOffset
        : type.span.end - this.baseOffset;
      if (this.peek().value === '=') {
        this.next();
        const def = this.readParamDefault();
        defaultRaw = def.raw;
        optional = true;
        end = def.end;
      }
      params.push({
        name: nameTok.value,
        optional,
        kind,
        type,
        modifiers,
        defaultRaw,
        span: this.span(nameTok.start, end),
      });
      if (this.peek().value === ',') this.next();
      else break;
    }
    this.expect(')');
    return params;
  }

  private parseTarget(): TargetIR {
    const kw = this.expect('target');
    const nameTok = this.expectIdent('target name');
    const body = this.readBalancedSlice('{', '}');
    return {
      name: nameTok.value,
      optionsRaw: body.raw,
      span: this.span(kw.start, body.end),
    };
  }

  private parseSecurity(): SecurityIR {
    const kw = this.expect('security');
    const body = this.readBalancedSlice('{', '}');
    const rulesRaw = body.raw
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    return { rulesRaw, span: this.span(kw.start, body.end) };
  }

  private parseLifecycle(): LifecycleIR {
    const kw = this.expect('lifecycle');
    const args: ModifierArgIR[] = [];
    if (this.peek().value === '(') {
      const inner = this.readBalancedSlice('(', ')');
      for (const part of inner.raw.split(',')) {
        this.pushModifierArg(args, part.trim());
      }
    }
    const body = this.readBalancedSlice('{', '}');
    const transitions: LifecycleTransitionIR[] = [];
    for (const stmt of body.raw.split(';')) {
      const line = stmt.trim();
      if (!line) continue;
      const parts = line.split('->');
      if (parts.length !== 2) {
        throw new ParseError(`Invalid lifecycle rule '${line}'`, body.start);
      }
      const from = parts[0]!.split(',').map((s) => s.trim()).filter(Boolean);
      const to = parts[1]!.split('|').map((s) => s.trim()).filter(Boolean);
      transitions.push({ from, to });
    }
    return { args, transitions, span: this.span(kw.start, body.end) };
  }

  private parseConst(): ConstIR {
    const kw = this.expect('const');
    const nameTok = this.expectIdent('const name');
    let type: TypeRefIR | undefined;
    if (this.peek().value === ':') {
      this.next();
      type = this.parseTypeRef();
    }
    this.expect('=');
    const val = this.readUntilSemicolon();
    return {
      name: nameTok.value,
      type,
      valueRaw: val.raw,
      span: this.span(kw.start, val.end),
    };
  }

  private parseEvent(): EventIR {
    const kw = this.expect('event');
    const nameTok = this.expectIdent('event name');
    const params = this.readBalancedSlice('(', ')');
    const semi = this.expect(';');
    return {
      name: nameTok.value,
      fieldsRaw: params.raw,
      span: this.span(kw.start, semi.end),
    };
  }

  private parseExternView(): ExternViewIR {
    const kw = this.expect('extern');
    this.expect('view');
    const iface = this.expectIdent('interface name');
    this.expect('.');
    const method = this.expectIdent('method name');
    const params = this.parseParamList();
    this.expect(':');
    const returnType = this.parseTypeRef();
    const modifiers = this.parseModifiers();
    const semi = this.expect(';');
    return {
      interfaceName: iface.value,
      methodName: method.value,
      params,
      returnType,
      modifiers,
      span: this.span(kw.start, semi.end),
    };
  }

  private parseFn(exported: boolean, startOffset: number): ExpressionFnIR {
    this.expect('fn');
    const nameTok = this.expectIdent('function name');
    const params = this.parseParamList();
    this.expect(':');
    let returnKind: FieldKind | undefined;
    let returnType: TypeRefIR;
    if (
      this.peek().kind === 'ident' &&
      FIELD_KINDS.has(this.peek().value as FieldKind) &&
      this.peek(1).value === '<'
    ) {
      const parsed = this.parseFieldKindAndType();
      returnKind = parsed.kind;
      returnType = parsed.type;
    } else {
      returnType = this.parseTypeRef();
    }
    this.expect('=>');
    const expr = this.readUntilSemicolon();
    const calls = extractCalledIdentifiers(expr.raw);
    return {
      name: nameTok.value,
      exported,
      params,
      returnKind,
      returnType,
      readableSource: expr.raw,
      calls,
      span: this.span(startOffset, expr.end),
    };
  }

  private parseInvariant(): InvariantIR {
    const kw = this.expect('invariant');
    const nameTok = this.expectIdent('invariant name');
    this.expect('=>');
    const expr = this.readUntilSemicolon();
    return {
      name: nameTok.value,
      readableSource: expr.raw,
      span: this.span(kw.start, expr.end),
    };
  }

  private parseInterfaceMap(): InterfaceMapIR {
    const kw = this.expect('map');
    const ifaceTok = this.expectIdent('interface name');
    this.expect('{');
    const entries: InterfaceMapEntryIR[] = [];
    while (this.peek().kind !== 'eof' && this.peek().value !== '}') {
      const startTok = this.peek();
      let isOp = false;
      if (startTok.value === 'op') {
        isOp = true;
        this.next();
      }
      const keyTok = this.expectIdent('mapped member name');
      if (isOp && this.peek().value === '=>') {
        this.next();
      } else {
        this.expect(':');
      }
      const expr = this.readUntilSemicolon();
      entries.push({
        key: keyTok.value,
        ...(isOp ? { isOp: true } : {}),
        expr: expr.raw,
        span: this.span(startTok.start, expr.end),
      });
    }
    const endBrace = this.expect('}');
    if (this.peek().value === ';') this.next();
    return {
      interfaceName: ifaceTok.value,
      entries,
      span: this.span(kw.start, endBrace.end),
    };
  }

  private parseOp(): OperationIR {
    const kw = this.expect('op');
    const nameTok = this.expectIdent('operation name');
    const params = this.parseParamList();
    let returnType: TypeRefIR | undefined;
    if (this.peek().value === ':') {
      this.next();
      returnType = this.parseTypeRef();
    }
    let base: OperationBase = 'transform';
    const allowedBases: OperationBase[] = [];
    if (this.peek().value === 'as') {
      this.next();
      const baseTok = this.expectIdent('operation base');
      if (!OPERATION_BASES.has(baseTok.value as OperationBase)) {
        throw new ParseError(
          `Unknown operation base '${baseTok.value}'. Expected one of: ${[...OPERATION_BASES].join(', ')}`,
          baseTok.start,
        );
      }
      base = baseTok.value as OperationBase;
      allowedBases.push(base);
      while (this.peek().value === '|') {
        this.next();
        const nextTok = this.expectIdent('union operation base');
        if (!OPERATION_BASES.has(nextTok.value as OperationBase)) {
          throw new ParseError(
            `Unknown operation base '${nextTok.value}'. Expected one of: ${[...OPERATION_BASES].join(', ')}`,
            nextTok.start,
          );
        }
        allowedBases.push(nextTok.value as OperationBase);
      }
    }
    if (this.peek().value === ';') {
      const semi = this.next();
      return {
        name: nameTok.value,
        base,
        ...(allowedBases.length > 0 ? { allowedBases } : {}),
        isAbstract: true,
        params,
        returnType,
        bodyRaw: '',
        span: this.span(kw.start, semi.end),
      };
    }
    const body = this.readBalancedSlice('{', '}');
    return {
      name: nameTok.value,
      base,
      ...(allowedBases.length > 0 ? { allowedBases } : {}),
      params,
      returnType,
      bodyRaw: body.raw,
      span: this.span(kw.start, body.end),
    };
  }

  private extractQueryTypesFromExpr(raw: string, exprStartLocal: number): TypeRefIR[] {
    const found: TypeRefIR[] = [];
    const re = /\bquery\s+([A-Z][A-Za-z0-9_]*)\s*\{/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      const typeName = m[1]!;
      const localStart = exprStartLocal + m.index + m[0].indexOf(typeName);
      found.push({
        name: typeName,
        span: this.span(localStart, localStart + typeName.length),
      });
    }
    return found;
  }

  private parseField(): FieldIR {
    const nameTok = this.expectIdent('field name');
    this.expect(':');
    const { kind, type } = this.parseFieldKindAndType();
    const modifiers = this.parseModifiers();

    let defaultMode: 'pure' | 'onCreate' | undefined;
    let defaultRaw: string | undefined;
    let onCreateQueryTypes: TypeRefIR[] | undefined;
    let computation: ComputationIR | undefined;
    let end: number;

    const nextTok = this.peek();
    if (nextTok.value === '=') {
      this.next();
      const val = this.readUntilSemicolon();
      defaultMode = 'pure';
      defaultRaw = val.raw;
      end = val.end;
    } else if (nextTok.value === 'onCreate') {
      this.next();
      const val = this.readUntilSemicolon();
      defaultMode = 'onCreate';
      defaultRaw = val.raw;
      onCreateQueryTypes = this.extractQueryTypesFromExpr(val.raw, val.start);
      end = val.end;
    } else if (nextTok.value === 'deriveVia') {
      throw new ParseError(
        `'deriveVia' is not part of <schema>. Use 'computeVia' for all computed fields; the compiler extracts linkDependencies automatically.`,
        nextTok.start,
      );
    } else if (nextTok.value === 'computeVia') {
      const compStart = nextTok.start;
      this.next();
      let params: ParamIR[] = [];
      if (this.peek().value === '(') {
        const savePos = this.pos;
        let isParameterized = false;
        try {
          const parsedParams = this.parseParamList();
          if (this.peek().value === '=>') {
            this.next();
            params = parsedParams;
            isParameterized = true;
          }
        } catch {
          isParameterized = false;
        }
        if (!isParameterized) {
          this.pos = savePos;
        }
      }
      const expr = this.readUntilSemicolon();
      computation = {
        mode: 'computeVia',
        params,
        readableSource: expr.raw,
        span: this.span(compStart, expr.end),
      };
      end = expr.end;
    } else {
      const semi = this.expect(';');
      end = semi.end;
    }

    let backlink: BacklinkIR | undefined;
    if ((kind === 'linksTo' || kind === 'linksToMany') && computation) {
      const bm = BACKLINK_QUERY_RE.exec(computation.readableSource.trim());
      if (bm) {
        backlink = {
          targetType: bm[1]!,
          refField: bm[2]!,
          isSingular: kind === 'linksTo',
        };
      }
    }

    const unique = modifiers.some((mod) => mod.name === 'unique');
    return {
      name: nameTok.value,
      kind,
      type,
      modifiers,
      ...(unique ? { unique: true } : {}),
      defaultMode,
      defaultRaw,
      onCreateQueryTypes,
      computation,
      ...(backlink ? { backlink } : {}),
      span: this.span(nameTok.start, end),
    };
  }

  parse(scanned: ScannedSchemaBlock): SchemaBlockIR {
    const block: SchemaBlockIR = {
      ownerKind: scanned.ownerKind,
      className: scanned.className,
      extendsName: scanned.extendsName,
      implementsInterfaces: scanned.implementsInterfaces,
      exported: scanned.exported,
      span: scanned.span,
      fields: [],
      functions: [],
      operations: [],
      interfaceMaps: [],
      targets: [],
      consts: [],
      events: [],
      externViews: [],
      invariants: [],
    };

    while (this.peek().kind !== 'eof') {
      this.assertNotDecorator();
      const tok = this.peek();
      if (tok.kind === 'eof') break;

      if (tok.value === 'target') {
        block.targets.push(this.parseTarget());
        continue;
      }
      if (tok.value === 'security') {
        block.security = this.parseSecurity();
        continue;
      }
      if (tok.value === 'lifecycle') {
        block.lifecycle = this.parseLifecycle();
        continue;
      }
      if (tok.value === 'const') {
        block.consts.push(this.parseConst());
        continue;
      }
      if (tok.value === 'event') {
        block.events.push(this.parseEvent());
        continue;
      }
      if (tok.value === 'extern' && this.peek(1).value === 'view') {
        block.externViews.push(this.parseExternView());
        continue;
      }
      if (tok.value === 'export' && this.peek(1).value === 'fn') {
        const start = tok.start;
        this.next();
        block.functions.push(this.parseFn(true, start));
        continue;
      }
      if (tok.value === 'fn') {
        block.functions.push(this.parseFn(false, tok.start));
        continue;
      }
      if ((tok.value === 'constructor' || tok.value === 'init') && this.peek(1).value === '(') {
        throw new ParseError(
          `'${tok.value}(...)' is not allowed inside <schema>. Use 'op create(...) as create' (Boxel's base create operation) instead.`,
          tok.start,
        );
      }
      if (tok.value === 'invariant') {
        block.invariants.push(this.parseInvariant());
        continue;
      }
      if (tok.value === 'map' && this.peek(1).kind === 'ident' && this.peek(2).value === '{') {
        block.interfaceMaps!.push(this.parseInterfaceMap());
        continue;
      }
      if (tok.value === 'op' && this.peek(1).kind === 'ident' && this.peek(2).value === '(') {
        block.operations.push(this.parseOp());
        continue;
      }
      if (tok.value === 'callApi' && this.peek(1).kind === 'ident' && this.peek(2).value === '(') {
        throw new ParseError(
          `Top-level 'callApi ${this.peek(1).value}(...)' is not a separate keyword. Write 'op ${this.peek(1).value}(...) as callApi { ... }' instead.`,
          tok.start,
        );
      }

      block.fields.push(this.parseField());
    }

    return block;
  }
}

export function extractCalledIdentifiers(bxlExpr: string): string[] {
  const calls = new Set<string>();
  const stripped = bxlExpr
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
  const re = /\b([A-Za-z_][\w.]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    calls.add(m[1]!);
  }
  return [...calls];
}

export interface ParseModuleResult {
  scanned: ScannedModule;
  ir: ModuleSchemaIR;
  diagnostics: SchemaDiagnostic[];
}

export function parseSchemaModule(
  source: string,
  filePath = '<memory>.gts',
): ParseModuleResult {
  const scanned = scanModuleSource(source, filePath);
  const diagnostics: SchemaDiagnostic[] = [];
  const blocks: SchemaBlockIR[] = [];

  for (const rawBlock of scanned.blocks) {
    if (rawBlock.openTagAttrs.length > 0) {
      diagnostics.push({
        code: 'E_SCHEMA_ATTRIBUTES_FORBIDDEN',
        severity: 'error',
        message: `<schema> MUST be a bare tag with zero attributes; found "${rawBlock.openTagAttrs}". Move directives inside <schema>.`,
        filePath,
        line: rawBlock.span.line,
        column: rawBlock.span.column,
      });
    }
    try {
      const parser = new SchemaBlockParser(
        rawBlock.rawContent,
        source,
        rawBlock.contentStart,
      );
      blocks.push(parser.parse(rawBlock));
    } catch (err) {
      const offset =
        err instanceof ParseError ? rawBlock.contentStart + err.offset : rawBlock.contentStart;
      const code = err instanceof ParseError ? err.code : 'E_SCHEMA_PARSE';
      const { line, column } = offsetToLineCol(source, offset);
      diagnostics.push({
        code,
        severity: 'error',
        message: err instanceof Error ? err.message : String(err),
        filePath,
        line,
        column,
      });
    }
  }

  return {
    scanned,
    ir: {
      irVersion: CARD_IR_VERSION,
      filePath,
      imports: scanned.imports,
      localTypes: scanned.localTypes,
      blocks,
    },
    diagnostics,
  };
}
