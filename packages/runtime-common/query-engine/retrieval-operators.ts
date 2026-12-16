// Semantic & document retrieval operators for Postgres:
//   - `text`: weighted `card_meta.search_tsv` + type-ahead `prefix` + `pg_trgm` `typos` + `scope`
//   - `pattern`: bounded safe regex (`~` / `~*`) over `card_meta.title` or `boxel_index_values`
//   - `within`: passage-level full-text retrieval over `card_passages`
//   - `near`: semantic cosine-distance retrieval over `card_embeddings`
//   - `logLines`: structured log-line filtering over `card_passages`

import {
  type CardExpression,
  type Expression,
  dbExpression,
  param,
} from '../expression.ts';
import { InvalidQueryError } from '../invalid-query-error.ts';
import type {
  LogLinesFilter,
  NearFilter,
  PatternFilter,
  TextFilter,
  WithinFilter,
} from '../query.ts';

const MAX_REGEX_LENGTH = 256;
export const MAX_NEAR_DIMS = 4096;
const SAFE_FIELD_RE = /^[A-Za-z_][A-Za-z0-9_.]*$/;

function escapeIlikeLiteral(raw: string): string {
  return raw.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function assertSafeRegex(regex: string, label: string) {
  if (typeof regex !== 'string' || !regex || regex.length > MAX_REGEX_LENGTH) {
    throw new InvalidQueryError(
      `${label} must be a non-empty string of at most ${MAX_REGEX_LENGTH} characters`,
    );
  }
  // Reject backreferences and JS-only lookbehind/named-group syntax that
  // Postgres ARE does not support (which would otherwise 500 with 2201B).
  if (/\\[1-9]/.test(regex) || /\(\?<[=!]|\(\?<[A-Za-z_]/.test(regex)) {
    throw new InvalidQueryError(
      `${label} uses unsupported regex features (backreferences or lookbehind/named groups)`,
    );
  }
  // Linear parenthesis-depth scanner: reject any quantified group that
  // contains an inner quantifier or alternation (`((a)+)+`, `((a){1,50}){1,50}`,
  // `(a|a)+`, `(?:(a)+)+`, etc.).
  let stack: { hasQuantOrAlt: boolean }[] = [];
  let inCharClass = false;
  for (let i = 0; i < regex.length; i++) {
    let ch = regex[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantOrAlt: false });
      // Skip `?` group-modifier introducer (e.g. `(?:foo)+`) so it isn't
      // miscounted as an inner quantifier.
      if (regex[i + 1] === '?') {
        i++;
      }
      continue;
    }
    if (ch === ')') {
      let frame = stack.pop();
      let next = regex[i + 1];
      let isQuantified =
        next === '+' || next === '*' || next === '?' || next === '{';
      if (frame?.hasQuantOrAlt && isQuantified) {
        throw new InvalidQueryError(
          `${label} contains nested quantifiers or quantified alternation and was rejected`,
        );
      }
      if (stack.length > 0 && (frame?.hasQuantOrAlt || isQuantified)) {
        stack[stack.length - 1].hasQuantOrAlt = true;
      }
      continue;
    }
    if (
      stack.length > 0 &&
      (ch === '+' || ch === '*' || ch === '?' || ch === '{' || ch === '|')
    ) {
      stack[stack.length - 1].hasQuantOrAlt = true;
    }
  }
  try {
    new RegExp(regex);
  } catch {
    throw new InvalidQueryError(`${label} is not a valid regular expression`);
  }
}

function buildPrefixTsQuery(raw: string): string {
  let tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/[^A-Za-z0-9_]/g, ''))
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new InvalidQueryError(
      'text.query must contain at least one search term',
    );
  }
  return tokens.map((t) => `${t}:*`).join(' & ');
}

export function compileTextCondition(filter: TextFilter): CardExpression {
  let spec = filter.text;
  let q = spec.query.trim();
  if (!q) {
    throw new InvalidQueryError('text.query must be a non-empty string');
  }

  let scope = spec.scope ?? 'all';
  let tsvExpr =
    scope === 'title'
      ? `to_tsvector('english', COALESCE(cm_txt.title, ''))`
      : 'cm_txt.search_tsv';

  let matchPred: Expression;
  if (spec.prefix) {
    let prefixQuery = buildPrefixTsQuery(q);
    matchPred = [
      `${tsvExpr} @@ to_tsquery('english',`,
      param(prefixQuery),
      ')',
    ];
  } else {
    matchPred = [
      `${tsvExpr} @@ websearch_to_tsquery('english',`,
      param(q),
      ')',
    ];
  }

  if (spec.typos) {
    let minSim = spec.minSimilarity ?? 0.35;
    if (
      typeof minSim !== 'number' ||
      !Number.isFinite(minSim) ||
      minSim < 0 ||
      minSim > 1
    ) {
      throw new InvalidQueryError(
        'text.minSimilarity must be a finite number between 0 and 1',
      );
    }
    matchPred = [
      '(',
      ...matchPred,
      'OR word_similarity(',
      param(q),
      ", COALESCE(cm_txt.title, '')) >=",
      param(minSim),
      ')',
    ];
  }

  let sqliteTokens = q
    .split(/\s+/)
    .map((t) => t.replace(/[^A-Za-z0-9_]/g, ''))
    .filter(Boolean);
  let sqliteTitleExpr = `COALESCE(json_extract(i.search_doc, '$._title'), json_extract(i.search_doc, '$.title'), '')`;
  let sqliteTarget =
    scope === 'title'
      ? sqliteTitleExpr
      : `(${sqliteTitleExpr} || ' ' || COALESCE(i.search_doc, ''))`;
  let sqlitePred: Expression = [];
  if (sqliteTokens.length > 0) {
    sqlitePred.push('(');
    sqliteTokens.forEach((tok, idx) => {
      if (idx > 0) sqlitePred.push('AND');
      sqlitePred.push(
        `LOWER(${sqliteTarget}) LIKE LOWER(`,
        param(`%${escapeIlikeLiteral(tok)}%`),
        ") ESCAPE '\\'",
      );
    });
    sqlitePred.push(')');
  } else {
    sqlitePred.push(
      `LOWER(${sqliteTarget}) LIKE LOWER(`,
      param(`%${escapeIlikeLiteral(q)}%`),
      ") ESCAPE '\\'",
    );
  }
  if (spec.typos) {
    let minSim = spec.minSimilarity ?? 0.35;
    sqlitePred = [
      '(',
      ...sqlitePred,
      'OR boxel_word_similarity(',
      param(q),
      `, ${sqliteTitleExpr}) >=`,
      param(minSim),
      ')',
    ];
  }

  return [
    dbExpression({
      pg: [
        '(i.realm_url, i.url, i.type) IN (SELECT cm_txt.realm_url, cm_txt.url, cm_txt.type FROM card_meta AS cm_txt WHERE cm_txt.is_deleted = FALSE AND',
        ...matchPred,
        ')',
      ],
      sqlite: sqlitePred,
    }),
  ];
}

export function compilePatternCondition(filter: PatternFilter): CardExpression {
  let spec = filter.pattern;
  let { field, regex, caseInsensitive } = spec;
  if (!SAFE_FIELD_RE.test(field)) {
    throw new InvalidQueryError(
      `pattern.field "${field}" is not a valid field path`,
    );
  }
  assertSafeRegex(regex, 'pattern.regex');
  let op = caseInsensitive ? '~*' : '~';

  let ciFlag = caseInsensitive ? 1 : 0;

  if (field === '_title') {
    return [
      dbExpression({
        pg: [
          `(i.realm_url, i.url, i.type) IN (SELECT cm_pat.realm_url, cm_pat.url, cm_pat.type FROM card_meta AS cm_pat WHERE cm_pat.is_deleted = FALSE AND cm_pat.title ${op}`,
          param(regex),
          ')',
        ],
        sqlite: [
          `boxel_regexp(`,
          param(regex),
          `, COALESCE(json_extract(i.search_doc, '$._title'), json_extract(i.search_doc, '$.title'), ''), ${ciFlag}) = 1`,
        ],
      }),
    ];
  }

  let sqliteJsonPath = `$.${field}`;
  return [
    dbExpression({
      pg: [
        `(i.type = 'instance' AND (i.realm_url::text COLLATE "C", i.url::text COLLATE "C") IN (SELECT vc_pat.realm_url, vc_pat.url FROM boxel_index_value_paths AS vp_pat JOIN boxel_index_value_realms AS vr_pat ON TRUE JOIN boxel_index_values AS v_pat ON v_pat.realm_id = vr_pat.id AND v_pat.path_id = vp_pat.id JOIN boxel_index_value_cards AS vc_pat ON vc_pat.id = v_pat.card_id WHERE vp_pat.path =`,
        param(field),
        `AND v_pat.txt IS NOT NULL AND v_pat.txt ${op}`,
        param(regex),
        '))',
      ],
      sqlite: [
        `(i.type = 'instance' AND json_extract(i.search_doc,`,
        param(sqliteJsonPath),
        `) IS NOT NULL AND boxel_regexp(`,
        param(regex),
        `, CAST(json_extract(i.search_doc,`,
        param(sqliteJsonPath),
        `) AS TEXT), ${ciFlag}) = 1)`,
      ],
    }),
  ];
}

export function compileWithinCondition(filter: WithinFilter): CardExpression {
  let spec = filter.within;
  let q = spec.query.trim();
  if (!q) {
    throw new InvalidQueryError('within.query must be a non-empty string');
  }

  let pgExpr: Expression = [
    `EXISTS (SELECT 1 FROM card_passages AS cp_w WHERE cp_w.realm_url = i.realm_url AND cp_w.url = i.url AND cp_w.type = i.type AND cp_w.body_tsv @@ websearch_to_tsquery('english',`,
    param(q),
    ')',
  ];
  let sqliteExpr: Expression = [
    `EXISTS (SELECT 1 FROM card_passages AS cp_w WHERE cp_w.realm_url = i.realm_url AND cp_w.url = i.url AND cp_w.type = i.type AND LOWER(cp_w.body) LIKE LOWER(`,
    param(`%${escapeIlikeLiteral(q)}%`),
    ") ESCAPE '\\'",
  ];
  if (spec.heading !== undefined) {
    if (typeof spec.heading !== 'string') {
      throw new InvalidQueryError('within.heading must be a string');
    }
    if (spec.heading) {
      let headingPat = `%${escapeIlikeLiteral(spec.heading)}%`;
      pgExpr.push('AND cp_w.heading ILIKE', param(headingPat), "ESCAPE '\\'");
      sqliteExpr.push(
        "AND LOWER(COALESCE(cp_w.heading, '')) LIKE LOWER(",
        param(headingPat),
        ") ESCAPE '\\'",
      );
    }
  }
  pgExpr.push(')');
  sqliteExpr.push(')');
  return [dbExpression({ pg: pgExpr, sqlite: sqliteExpr })];
}

const LET_VECTOR_REF_BRAND = Symbol('boxel.letVectorRef');

export interface LetVectorRef {
  readonly [LET_VECTOR_REF_BRAND]: true;
  __letVectorRef: {
    realmUrl: string;
    url: string;
    fieldPath: string;
  };
}

export function createLetVectorRef(ref: {
  realmUrl: string;
  url: string;
  fieldPath: string;
}): LetVectorRef {
  return {
    [LET_VECTOR_REF_BRAND]: true,
    __letVectorRef: ref,
  };
}

export function isLetVectorRef(v: unknown): v is LetVectorRef {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  if ((v as Partial<LetVectorRef>)[LET_VECTOR_REF_BRAND] !== true) {
    return false;
  }
  let inner = (v as Record<string, unknown>).__letVectorRef;
  return (
    Boolean(inner) &&
    typeof inner === 'object' &&
    typeof (inner as Record<string, unknown>).realmUrl === 'string' &&
    typeof (inner as Record<string, unknown>).url === 'string' &&
    typeof (inner as Record<string, unknown>).fieldPath === 'string'
  );
}

export function compileNearCondition(filter: NearFilter): CardExpression {
  let spec = filter.near;
  if (spec.vector == null) {
    return ['FALSE'];
  }
  let fieldPath = spec.field ?? '';
  let model = spec.model ?? 'default';
  let maxDistance = spec.maxDistance ?? 0.5;
  if (typeof maxDistance !== 'number' || !Number.isFinite(maxDistance)) {
    throw new InvalidQueryError('near.maxDistance must be a finite number');
  }

  // Inline `let` vector reference — keep the vector inside Postgres by joining
  // via a PK lookup on `card_embeddings` instead of bouncing floats through Node.
  if (isLetVectorRef(spec.vector)) {
    let ref = spec.vector.__letVectorRef;
    return [
      dbExpression({
        pg: [
          `EXISTS (SELECT 1 FROM card_embeddings AS ce_n JOIN card_embeddings AS ce_ref ON ce_ref.realm_url =`,
          param(ref.realmUrl),
          'AND ce_ref.url =',
          param(ref.url),
          "AND ce_ref.type = 'instance' AND ce_ref.field_path =",
          param(ref.fieldPath),
          'AND ce_ref.model =',
          param(model),
          'AND ce_ref.vec_pg IS NOT NULL WHERE ce_n.realm_url = i.realm_url AND ce_n.url = i.url AND ce_n.type = i.type AND ce_n.field_path =',
          param(fieldPath),
          'AND ce_n.model =',
          param(model),
          'AND ce_n.dims = ce_ref.dims AND ce_n.vec_pg IS NOT NULL AND cosine_distance(ce_n.vec_pg, ce_ref.vec_pg) <=',
          param(maxDistance),
          ')',
        ],
        sqlite: [
          `EXISTS (SELECT 1 FROM card_embeddings AS ce_n JOIN card_embeddings AS ce_ref ON ce_ref.realm_url =`,
          param(ref.realmUrl),
          'AND ce_ref.url =',
          param(ref.url),
          "AND ce_ref.type = 'instance' AND ce_ref.field_path =",
          param(ref.fieldPath),
          'AND ce_ref.model =',
          param(model),
          'AND ce_ref.vec IS NOT NULL WHERE ce_n.realm_url = i.realm_url AND ce_n.url = i.url AND ce_n.type = i.type AND ce_n.field_path =',
          param(fieldPath),
          'AND ce_n.model =',
          param(model),
          'AND ce_n.dims = ce_ref.dims AND ce_n.vec IS NOT NULL AND boxel_cosine_distance(ce_n.vec, ce_ref.vec) <=',
          param(maxDistance),
          ')',
        ],
      }),
    ];
  }

  if (!Array.isArray(spec.vector) || spec.vector.length === 0) {
    throw new InvalidQueryError(
      'near.vector must be a non-empty array of numbers',
    );
  }
  if (spec.vector.length > MAX_NEAR_DIMS) {
    throw new InvalidQueryError(
      `near.vector supports at most ${MAX_NEAR_DIMS} dimensions`,
    );
  }
  if (!spec.vector.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw new InvalidQueryError('near.vector elements must be finite numbers');
  }
  let vecLiteral = JSON.stringify(spec.vector);
  let dims = spec.vector.length;

  return [
    dbExpression({
      pg: [
        `EXISTS (SELECT 1 FROM card_embeddings AS ce_n WHERE ce_n.realm_url = i.realm_url AND ce_n.url = i.url AND ce_n.type = i.type AND ce_n.field_path =`,
        param(fieldPath),
        'AND ce_n.model =',
        param(model),
        `AND ce_n.dims = ${dims} AND ce_n.vec_pg IS NOT NULL AND cosine_distance(ce_n.vec_pg, boxel_query_vector(`,
        param(vecLiteral),
        '::text)) <=',
        param(maxDistance),
        ')',
      ],
      sqlite: [
        `EXISTS (SELECT 1 FROM card_embeddings AS ce_n WHERE ce_n.realm_url = i.realm_url AND ce_n.url = i.url AND ce_n.type = i.type AND ce_n.field_path =`,
        param(fieldPath),
        'AND ce_n.model =',
        param(model),
        `AND ce_n.dims = ${dims} AND ce_n.vec IS NOT NULL AND boxel_cosine_distance(ce_n.vec,`,
        param(vecLiteral),
        ') <=',
        param(maxDistance),
        ')',
      ],
    }),
  ];
}

export function compileLogLinesCondition(
  filter: LogLinesFilter,
): CardExpression {
  let spec = filter.logLines;
  let pgExpr: Expression = [
    `EXISTS (SELECT 1 FROM card_passages AS cp_l WHERE cp_l.realm_url = i.realm_url AND cp_l.url = i.url AND cp_l.type = i.type AND cp_l.heading = 'log'`,
  ];
  let sqliteExpr: Expression = [
    `EXISTS (SELECT 1 FROM card_passages AS cp_l WHERE cp_l.realm_url = i.realm_url AND cp_l.url = i.url AND cp_l.type = i.type AND cp_l.heading = 'log'`,
  ];
  if (spec.level !== undefined) {
    if (typeof spec.level !== 'string' || !spec.level.trim()) {
      throw new InvalidQueryError('logLines.level must be a non-empty string');
    }
    let levelToken = `[${escapeIlikeLiteral(spec.level.toUpperCase())}]`;
    pgExpr.push('AND cp_l.body ILIKE', param(`%${levelToken}%`), "ESCAPE '\\'");
    sqliteExpr.push(
      'AND LOWER(cp_l.body) LIKE LOWER(',
      param(`%${levelToken}%`),
      ") ESCAPE '\\'",
    );
  }
  if (spec.contains !== undefined) {
    if (typeof spec.contains !== 'string') {
      throw new InvalidQueryError('logLines.contains must be a string');
    }
    let pat = `%${escapeIlikeLiteral(spec.contains)}%`;
    pgExpr.push('AND cp_l.body ILIKE', param(pat), "ESCAPE '\\'");
    sqliteExpr.push(
      'AND LOWER(cp_l.body) LIKE LOWER(',
      param(pat),
      ") ESCAPE '\\'",
    );
  }
  if (spec.pattern) {
    assertSafeRegex(spec.pattern, 'logLines.pattern');
    pgExpr.push('AND cp_l.body ~*', param(spec.pattern));
    sqliteExpr.push(
      'AND boxel_regexp(',
      param(spec.pattern),
      ', cp_l.body, 1) = 1',
    );
  }
  pgExpr.push(')');
  sqliteExpr.push(')');
  return [dbExpression({ pg: pgExpr, sqlite: sqliteExpr })];
}
