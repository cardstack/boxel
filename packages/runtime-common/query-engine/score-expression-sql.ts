// Safe BXL numeric score-expression tokenizer & Postgres SQL compiler.
//
// Compiles arithmetic, comparisons, and allowlisted math/conditional/date
// functions (`ABS`, `ROUND`, `SQRT`, `LN`, `LOG10`, `EXP`, `POWER`, `MIN`,
// `MAX`, `COALESCE`, `IF`, `IFERROR`, `DAYS`, `NOW`, `TODAY`) over numeric
// card fields into parameterized Postgres `double precision` expressions.

import { InvalidQueryError } from '../invalid-query-error.ts';

const SAFE_MATH_FNS = new Map<string, string>([
  ['ABS', 'ABS'],
  ['ROUND', 'ROUND'],
  ['SQRT', 'SQRT'],
  ['LN', 'LN'],
  ['LOG10', 'LOG'],
  ['EXP', 'EXP'],
  ['POWER', 'POWER'],
  ['MIN', 'LEAST'],
  ['MAX', 'GREATEST'],
  ['COALESCE', 'COALESCE'],
]);

export type ScoreTok =
  | { kind: 'num'; value: string }
  | { kind: 'ident'; value: string }
  | { kind: 'op'; value: string }
  | { kind: 'cmp'; value: string }
  | { kind: 'lparen' }
  | { kind: 'rparen' }
  | { kind: 'comma' }
  | { kind: 'eof' };

export function tokenizeScore(src: string): ScoreTok[] {
  let toks: ScoreTok[] = [];
  let i = 0;
  while (i < src.length) {
    let ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      toks.push({ kind: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      toks.push({ kind: 'rparen' });
      i++;
      continue;
    }
    if (ch === ',') {
      toks.push({ kind: 'comma' });
      i++;
      continue;
    }
    let two = src.slice(i, i + 2);
    if (two === '<=' || two === '>=' || two === '!=' || two === '<>') {
      toks.push({ kind: 'cmp', value: two === '!=' ? '<>' : two });
      i += 2;
      continue;
    }
    if (ch === '<' || ch === '>' || ch === '=') {
      toks.push({ kind: 'cmp', value: ch });
      i++;
      continue;
    }
    if ('+-*/'.includes(ch)) {
      toks.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let start = i;
      while (i < src.length && /[0-9.]/.test(src[i])) i++;
      toks.push({ kind: 'num', value: src.slice(start, i) });
      continue;
    }
    if (/[A-Za-z_.]/.test(ch)) {
      let start = i;
      while (i < src.length && /[A-Za-z0-9_.]/.test(src[i])) i++;
      toks.push({ kind: 'ident', value: src.slice(start, i) });
      continue;
    }
    throw new InvalidQueryError(
      `Unsupported character "${ch}" in score expression "${src}"`,
    );
  }
  toks.push({ kind: 'eof' });
  return toks;
}

/**
 * Compiles a safe numeric BXL score expression (arithmetic + allowlisted math
 * functions over numeric `search_doc` or projected `boxel_index_values` fields)
 * into a parameterized Postgres SQL expression returning `double precision`.
 */
export function compileScoreExpressionSql(
  expr: string,
  alias: string,
  values: unknown[],
  numColMap?: ReadonlyMap<string, string>,
  dialect: 'pg' | 'sqlite' = 'pg',
): string {
  let isSqlite = dialect === 'sqlite';
  let jsonPathFor = (segments: string[]) => `$.${segments.join('.')}`;
  if (expr.length > 1024) {
    throw new InvalidQueryError(
      `score expression exceeds maximum length of 1024 characters`,
    );
  }
  let toks = tokenizeScore(expr);
  let pos = 0;
  let depth = 0;
  let peek = () => toks[pos];
  let next = () => toks[pos++];

  let parseCompare = (): string => {
    let left = parseAdd();
    if (peek().kind === 'cmp') {
      let op = (next() as { kind: 'cmp'; value: string }).value;
      let right = parseAdd();
      return `(${left} ${op} ${right})`;
    }
    return left;
  };

  let parseBoolCondition = (): string => {
    let t = peek();
    // Bare boolean field reference like `IF(inStock, ...)`
    if (
      t.kind === 'ident' &&
      toks[pos + 1]?.kind !== 'lparen' &&
      toks[pos + 1]?.kind !== 'cmp' &&
      toks[pos + 1]?.kind !== 'op'
    ) {
      next();
      let cleanPath = t.value.replace(/^\./, '');
      let mapped = numColMap?.get(cleanPath);
      if (mapped) {
        return `${alias}.${mapped}`;
      }
      let segments = cleanPath.split('.').filter(Boolean);
      if (segments.length === 0) {
        throw new InvalidQueryError(
          `Invalid field reference "${t.value}" in score expression`,
        );
      }
      if (isSqlite) {
        values.push(jsonPathFor(segments));
        let p = `$${values.length}`;
        return `(CASE WHEN json_type(${alias}.search_doc, ${p}) IN ('true', 'false') THEN CAST(json_extract(${alias}.search_doc, ${p}) AS INTEGER) <> 0 WHEN json_type(${alias}.search_doc, ${p}) IN ('integer', 'real') THEN CAST(json_extract(${alias}.search_doc, ${p}) AS REAL) <> 0 ELSE 0 END)`;
      }
      values.push(segments);
      let p = `$${values.length}::text[]`;
      return `(CASE WHEN jsonb_typeof(${alias}.search_doc #> ${p}) = 'boolean' THEN (${alias}.search_doc #>> ${p})::boolean WHEN jsonb_typeof(${alias}.search_doc #> ${p}) = 'number' THEN (${alias}.search_doc #>> ${p})::double precision <> 0 ELSE false END)`;
    }
    let left = parseAdd();
    if (peek().kind === 'cmp') {
      let op = (next() as { kind: 'cmp'; value: string }).value;
      let right = parseAdd();
      return `(${left} ${op} ${right})`;
    }
    return `(COALESCE(${left}, 0) <> 0)`;
  };

  let parseTimestampArg = (): string => {
    let t = peek();
    if (
      t.kind === 'ident' &&
      (t.value.toUpperCase() === 'NOW' || t.value.toUpperCase() === 'TODAY') &&
      toks[pos + 1]?.kind === 'lparen' &&
      toks[pos + 2]?.kind === 'rparen'
    ) {
      next();
      next();
      next();
      return isSqlite ? `julianday('now')` : `NOW()`;
    }
    if (t.kind === 'ident' && toks[pos + 1]?.kind !== 'lparen') {
      next();
      let cleanPath = t.value.replace(/^\./, '');
      let mapped = numColMap?.get(cleanPath);
      if (mapped) {
        return `${alias}.${mapped}`;
      }
      let segments = cleanPath.split('.').filter(Boolean);
      if (segments.length === 0) {
        throw new InvalidQueryError(
          `Invalid field reference "${t.value}" in DAYS()`,
        );
      }
      if (isSqlite) {
        values.push(jsonPathFor(segments));
        let p = `$${values.length}`;
        return `(CASE WHEN json_type(${alias}.search_doc, ${p}) = 'text' THEN julianday(json_extract(${alias}.search_doc, ${p})) ELSE NULL END)`;
      }
      values.push(segments);
      let p = `$${values.length}::text[]`;
      return `(CASE WHEN jsonb_typeof(${alias}.search_doc #> ${p}) = 'string' THEN (${alias}.search_doc #>> ${p})::timestamptz ELSE NULL END)`;
    }
    throw new InvalidQueryError(
      `DAYS() expects NOW()/TODAY() or a date field in score expression`,
    );
  };

  let parseAdd = (): string => {
    if (++depth > 32) {
      throw new InvalidQueryError(`score expression exceeds max nesting depth`);
    }
    try {
      let left = parseMul();
      while (peek().kind === 'op' && (peek() as any).value.match(/^[+-]$/)) {
        let op = (next() as { kind: 'op'; value: string }).value;
        let right = parseMul();
        left = `(${left} ${op} ${right})`;
      }
      return left;
    } finally {
      depth--;
    }
  };

  let parseMul = (): string => {
    let left = parseUnary();
    while (peek().kind === 'op' && (peek() as any).value.match(/^[*/]$/)) {
      let op = (next() as { kind: 'op'; value: string }).value;
      let right = parseUnary();
      if (op === '/') {
        left = `(${left} / NULLIF(${right}, 0))`;
      } else {
        left = `(${left} * ${right})`;
      }
    }
    return left;
  };

  let parseUnary = (): string => {
    if (peek().kind === 'op' && (peek() as any).value === '-') {
      next();
      return `(-(${parseUnary()}))`;
    }
    return parsePrimary();
  };

  let parsePrimary = (): string => {
    let t = peek();
    if (t.kind === 'lparen') {
      next();
      let inner = parseCompare();
      if (peek().kind !== 'rparen') {
        throw new InvalidQueryError(`Expected ")" in score expression`);
      }
      next();
      return `(${inner})`;
    }
    if (t.kind === 'num') {
      next();
      values.push(Number(t.value));
      return isSqlite
        ? `CAST($${values.length} AS REAL)`
        : `$${values.length}::double precision`;
    }
    if (t.kind === 'ident') {
      next();
      if (peek().kind === 'lparen') {
        let upper = t.value.toUpperCase();
        next(); // '('
        if (upper === 'NOW' || upper === 'TODAY') {
          if (peek().kind !== 'rparen') {
            throw new InvalidQueryError(`${t.value}() takes no arguments`);
          }
          next();
          return isSqlite
            ? `CAST(unixepoch('subsec') AS REAL)`
            : `EXTRACT(EPOCH FROM NOW())::double precision`;
        }
        if (upper === 'DAYS') {
          let a = parseTimestampArg();
          if (peek().kind !== 'comma') {
            throw new InvalidQueryError(`DAYS() expects 2 arguments`);
          }
          next();
          let b = parseTimestampArg();
          if (peek().kind !== 'rparen') {
            throw new InvalidQueryError(`Expected ")" after DAYS() arguments`);
          }
          next();
          return isSqlite
            ? `((${a}) - (${b}))`
            : `(EXTRACT(EPOCH FROM ((${a}) - (${b}))) / 86400.0)`;
        }
        if (upper === 'IF') {
          let cond = parseBoolCondition();
          if (peek().kind !== 'comma') {
            throw new InvalidQueryError(`IF() expects 3 arguments`);
          }
          next();
          let thenExpr = parseAdd();
          if (peek().kind !== 'comma') {
            throw new InvalidQueryError(`IF() expects 3 arguments`);
          }
          next();
          let elseExpr = parseAdd();
          if (peek().kind !== 'rparen') {
            throw new InvalidQueryError(`Expected ")" after IF() arguments`);
          }
          next();
          return `(CASE WHEN ${cond} THEN (${thenExpr}) ELSE (${elseExpr}) END)`;
        }
        if (upper === 'IFERROR') {
          let first = parseAdd();
          if (peek().kind !== 'comma') {
            throw new InvalidQueryError(`IFERROR() expects 2 arguments`);
          }
          next();
          let fallback = parseAdd();
          if (peek().kind !== 'rparen') {
            throw new InvalidQueryError(
              `Expected ")" after IFERROR() arguments`,
            );
          }
          next();
          return `COALESCE(${first}, ${fallback})`;
        }
        let fn = SAFE_MATH_FNS.get(upper);
        if (!fn) {
          throw new InvalidQueryError(
            `Unsupported function "${t.value}" in score expression`,
          );
        }
        let args: string[] = [];
        if (peek().kind !== 'rparen') {
          while (true) {
            args.push(parseAdd());
            if (peek().kind === 'comma') next();
            else break;
          }
        }
        if (peek().kind !== 'rparen') {
          throw new InvalidQueryError(
            `Expected ")" after arguments to ${t.value}()`,
          );
        }
        if (args.length === 0 || args.length > 4) {
          throw new InvalidQueryError(
            `Function ${t.value}() expects between 1 and 4 arguments`,
          );
        }
        next();
        if (upper === 'ROUND') {
          if (isSqlite) {
            return args.length === 1
              ? `CAST(ROUND(${args[0]}) AS REAL)`
              : `CAST(ROUND(${args[0]}, CAST(${args[1]} AS INTEGER)) AS REAL)`;
          }
          if (args.length === 1) {
            return `ROUND((${args[0]})::numeric)::double precision`;
          }
          return `ROUND((${args[0]})::numeric, (${args[1]})::integer)::double precision`;
        }
        if (isSqlite) {
          if (upper === 'MIN') return `MIN(${args.join(', ')})`;
          if (upper === 'MAX') return `MAX(${args.join(', ')})`;
        }
        return `${fn}(${args.join(', ')})`;
      }
      let cleanPath = t.value.replace(/^\./, '');
      let mapped = numColMap?.get(cleanPath);
      if (mapped) {
        return `${alias}.${mapped}`;
      }
      let segments = cleanPath.split('.').filter(Boolean);
      if (segments.length === 0) {
        throw new InvalidQueryError(
          `Invalid field reference "${t.value}" in score expression`,
        );
      }
      if (isSqlite) {
        values.push(jsonPathFor(segments));
        let p = `$${values.length}`;
        return `(CASE WHEN json_type(${alias}.search_doc, ${p}) IN ('integer', 'real') THEN CAST(json_extract(${alias}.search_doc, ${p}) AS REAL) ELSE NULL END)`;
      }
      values.push(segments);
      let p = `$${values.length}::text[]`;
      return `(CASE WHEN jsonb_typeof(${alias}.search_doc #> ${p}) = 'number' THEN (${alias}.search_doc #>> ${p})::double precision ELSE NULL END)`;
    }
    throw new InvalidQueryError(
      `Unexpected token in score expression "${expr}"`,
    );
  };

  let sql = parseAdd();
  if (peek().kind !== 'eof') {
    throw new InvalidQueryError(
      `Unexpected trailing token in score expression "${expr}"`,
    );
  }
  return sql;
}
