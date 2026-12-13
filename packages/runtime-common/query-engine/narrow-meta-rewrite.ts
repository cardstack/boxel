// Certified Narrow-Index (`card_meta`) SQL Rewriter for Query V2.
//
// Rewrites Postgres `boxel_index` count, polymorphic type, and column-facet
// statements to read from the narrow `card_meta` index table whenever the
// statement references ONLY columns materialized on `card_meta` (`url`,
// `realm_url`, `type`, `is_deleted`, `has_error`, `is_card_instance_file`,
// `primary_type`, `types`, `field_types`, `card_type`, `title`, `title_sort`,
// `last_modified`, `resource_created_at`, `generation`).
//
// Certified by Lean 4 theorems in `QueryV2.NarrowIndex` and `QueryV2.ObjectModel`:
//   - `narrow_filter_count_eq`   (metadata counts are identical on `card_meta`)
//   - `narrow_filter_proj_eq`    (metadata facets are identical on `card_meta`)
//   - `driving_table_route_eq`   (queries driven by `boxel_index`-only GIN
//                                 indexes such as `search_tsv` or
//                                 `relationship_deps` stay on `boxel_index`
//                                 with zero redundant join)
//   - `polymorphic_type_filter_eq` (`i.types @> ARRAY[T]` on `card_meta`
//                                 matches every class and all descendants)

const HOT_DOC_IS_CARD_INSTANCE_FILE_RE =
  /\(CASE WHEN \(search_keys \? '\$doc'\) OR jsonb_typeof\(search_keys #> '\{"_isCardInstanceFile"\}'\) = 'object' THEN search_doc ELSE search_keys END\)\s*->>\s*'_isCardInstanceFile'/g;

const HOT_DOC_CARD_TYPE_RE =
  /\(CASE WHEN \(search_keys \? '\$doc'\) OR jsonb_typeof\(search_keys #> '\{"_cardType"\}'\) = 'object' THEN search_doc ELSE search_keys END\)\s*->>\s*'_cardType'/g;

const HOT_DOC_TITLE_RE =
  /\(CASE WHEN \(search_keys \? '\$doc'\) OR jsonb_typeof\(search_keys #> '\{"_title"\}'\) = 'object' THEN search_doc ELSE search_keys END\)\s*->>\s*'_title'/g;

const DIRECT_IS_CARD_INSTANCE_FILE_RE =
  /(?:i\.)?search_doc\s*->>\s*'_isCardInstanceFile'/g;

const DIRECT_CARD_TYPE_RE = /(?:i\.)?search_doc\s*->>\s*'_cardType'/g;

const DIRECT_TITLE_RE = /(?:i\.)?search_doc\s*->>\s*'_title'/g;

const PRIMARY_TYPE_RE = /\bi\.types\s*->>\s*0\b/g;

// Matches Query V2's Postgres `types-contains` rendering:
// `COALESCE( i.types , '[]'::jsonb) @> $k ::jsonb`
const TYPES_CONTAINS_PARAM_RE =
  /COALESCE\(\s*i\.types\s*,\s*'(\[\])'::jsonb\s*\)\s*@>\s*\$(\d+)\s*::jsonb/g;

// Matches positive GIN containment `i.search_doc @> $k::jsonb` so single-key
// metadata predicates (`{"_cardType": "..."}`, `{"_title": "..."}`) rewrite
// directly to `card_meta.card_type` / `card_meta.title`.
const SEARCH_DOC_CONTAINS_PARAM_RE =
  /\b(?:i\.)?search_doc\s*@>\s*\$(\d+)\s*::jsonb/g;

// Any remaining reference to a wide `boxel_index`-only column, a wildcard
// projection (`SELECT *` / `i.*`), a lateral expansion, or a `prerendered_html`
// join disqualifies `card_meta` routing so the query stays directly on
// `boxel_index` (no partial rewrite, no extra join).
const WIDE_ONLY_RE =
  /\b(search_doc|search_keys|pristine_doc|error_doc|deps|relationship_deps|search_tsv|rank_tsv|pattern_text|markdown|diagnostics|display_names|file_alias|indexed_at|isolated_html|embedded_html|atom_html|fitted_html|icon_html|head_html|host_shell_generation|source_content_hash|search_text_fp|search_keys_fp|prerendered_html)\b|\bph\.|\bi\.\*|\bSELECT\s+(?:DISTINCT\s+)?\*|CROSS\s+JOIN\s+LATERAL/i;

// After rewriting `i.types ->> 0` and `COALESCE(i.types, '[]'::jsonb) @> $k::jsonb`,
// any other unrewritten `i.types` reference (e.g. jsonb_array_elements(i.types))
// stays on `boxel_index`.
// Stateless (no `/g`) so repeated `.test()` calls never advance `lastIndex`.
const UNREWRITTEN_TYPES_RE = /\bi\.types\b(?!\s*@>)/;

const FROM_BOXEL_INDEX_RE = /\bFROM\s+boxel_index\s+AS\s+i\b/g;

// Masks the self-contained render-error anti-join emitted directly by
// `IndexQueryEngine` on Postgres (`ph_err` alias, probing the partial
// `prerendered_html_errored_idx`) using balanced parenthesis scanning so
// arbitrary nesting inside `ungatedRenderErrorSQL('ph_err')` is handled
// cleanly with zero regex fragility.
function maskDirectPhErrAntiJoins(sql: string): {
  masked: string;
  saved: string[];
} {
  let marker = 'NOT EXISTS (SELECT 1 FROM prerendered_html AS ph_err ';
  let saved: string[] = [];
  let out = '';
  let cursor = 0;
  while (cursor < sql.length) {
    let idx = sql.indexOf(marker, cursor);
    if (idx < 0) {
      out += sql.slice(cursor);
      break;
    }
    let openParen = idx + 'NOT EXISTS '.length;
    let depth = 0;
    let end = -1;
    for (let i = openParen; i < sql.length; i++) {
      let ch = sql[i];
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) {
      out += sql.slice(cursor);
      break;
    }
    out += sql.slice(cursor, idx);
    let slot = saved.length;
    saved.push(sql.slice(idx, end + 1));
    out += `__CARD_META_PH_ERR_ANTIJOIN_${slot}__`;
    cursor = end + 1;
  }
  return { masked: out, saved };
}

export interface RewrittenSql {
  text: string;
  values: unknown[];
}

/**
 * Attempts to rewrite a Postgres SQL statement targeting `boxel_index AS i`
 * to target `card_meta AS i`. Returns `{ text, values }` when every referenced
 * column is covered by `card_meta`, or `null` when the query must remain on
 * `boxel_index`.
 */
export function tryRewriteSqlToCardMetaWithValues(
  sql: string,
  values: unknown[],
): RewrittenSql | null {
  if (!/^\s*(?:SELECT|WITH)\b/i.test(sql) || !FROM_BOXEL_INDEX_RE.test(sql)) {
    return null;
  }
  FROM_BOXEL_INDEX_RE.lastIndex = 0;

  let nextValues = values.slice();
  let paramRewriteFailed = false;

  // 0. Mask the self-contained `ph_err` render-error anti-join emitted directly
  //    by `IndexQueryEngine` on Postgres so `WIDE_ONLY_RE` and `hasUserNegation`
  //    inspect only the outer query predicates.
  let { masked: preSql, saved: savedAntiJoins } = maskDirectPhErrAntiJoins(sql);
  // Normalize `NOT COALESCE(i.has_error, FALSE)` before checking for user `NOT (...)`
  // so positive `i.types @>` predicates still emit bare GIN-indexable syntax.
  let normalizedPreSql = preSql
    .replace(
      /\bNOT\s+COALESCE\(\s*i\.has_error\s*,\s*FALSE\s*\)/gi,
      'i.has_error = FALSE',
    )
    .replace(
      /\bi\.is_deleted\s*=\s*FALSE\s+OR\s+i\.is_deleted\s+IS\s+NULL\b/gi,
      'i.is_deleted = FALSE',
    )
    .replace(/\bi\.is_deleted\s+IS\s+NOT\s+TRUE\b/gi, 'i.is_deleted = FALSE');

  let hasUserNegation = /\bNOT\s*\(/i.test(normalizedPreSql);

  let rewritten = normalizedPreSql
    // 1. Replace `_isCardInstanceFile` existence checks with the boolean column.
    .replace(
      new RegExp(
        `(?:${HOT_DOC_IS_CARD_INSTANCE_FILE_RE.source}|${DIRECT_IS_CARD_INSTANCE_FILE_RE.source})\\s+IS\\s+NULL`,
        'g',
      ),
      '(i.is_card_instance_file = FALSE)',
    )
    .replace(
      new RegExp(
        `(?:${HOT_DOC_IS_CARD_INSTANCE_FILE_RE.source}|${DIRECT_IS_CARD_INSTANCE_FILE_RE.source})\\s+IS\\s+NOT\\s+NULL`,
        'g',
      ),
      '(i.is_card_instance_file = TRUE)',
    )
    // 2. Replace `_cardType`, `_title`, and primary type (`i.types ->> 0`),
    //    plus single-key `search_doc @> '{"_cardType": "..."}'` / `{"_title": "..."}`
    //    containment predicates emitted by the positive-eq GIN path.
    .replace(HOT_DOC_CARD_TYPE_RE, 'i.card_type')
    .replace(DIRECT_CARD_TYPE_RE, 'i.card_type')
    .replace(HOT_DOC_TITLE_RE, 'i.title')
    .replace(DIRECT_TITLE_RE, 'i.title')
    .replace(PRIMARY_TYPE_RE, 'i.primary_type')
    .replace(SEARCH_DOC_CONTAINS_PARAM_RE, (match, idxStr) => {
      let idx = Number(idxStr) - 1;
      let raw = nextValues[idx];
      if (typeof raw !== 'string') return match;
      try {
        let parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          let entries = Object.entries(parsed as Record<string, unknown>);
          if (entries.length === 1 && typeof entries[0][1] === 'string') {
            let [k, v] = entries[0];
            if (k === '_cardType') {
              nextValues[idx] = v;
              return `i.card_type = $${idxStr}::text`;
            }
            if (k === '_title') {
              nextValues[idx] = v;
              return `i.title = $${idxStr}::text`;
            }
          }
        }
      } catch {
        // leave unrewritten so WIDE_ONLY_RE rejects cleanly
      }
      return match;
    })
    // 3. Rewrite polymorphic `types-contains` JSONB containment to `card_meta.types TEXT[]` GIN.
    //    At positive polarity (no user `NOT (...)`), emit bare `i.types @> $N::text[]`
    //    so Postgres can use `card_meta_types_gin_idx` directly (`COALESCE(..., FALSE)`
    //    defeats GIN index matching). Keep `COALESCE` when `NOT` is present so NULL
    //    `types` still inverts to TRUE under `NOT`.
    .replace(TYPES_CONTAINS_PARAM_RE, (_m, _empty, idxStr) => {
      let idx = Number(idxStr) - 1;
      let raw = nextValues[idx];
      let arr: string[] | null = null;
      if (typeof raw === 'string') {
        try {
          let parsed = JSON.parse(raw);
          if (
            Array.isArray(parsed) &&
            parsed.every((v) => typeof v === 'string')
          ) {
            arr = parsed;
          }
        } catch {
          arr = null;
        }
      } else if (
        Array.isArray(raw) &&
        raw.every((v) => typeof v === 'string')
      ) {
        arr = raw as string[];
      }
      if (!arr) {
        paramRewriteFailed = true;
        return _m;
      }
      nextValues[idx] = arr;
      return hasUserNegation
        ? `COALESCE(i.types @> $${idxStr}::text[], FALSE)`
        : `i.types @> $${idxStr}::text[]`;
    });

  if (paramRewriteFailed) {
    return null;
  }

  // 4. Reject if ANY wide-only column, unrewritten `i.types`, `ph.` join, or
  //    `CROSS JOIN LATERAL` remains.
  if (WIDE_ONLY_RE.test(rewritten) || UNREWRITTEN_TYPES_RE.test(rewritten)) {
    return null;
  }

  // 5. Swap the driving table to `card_meta AS i`, restore the certified
  //    render-error anti-join (if any), and add `i.is_card_instance_file = FALSE`
  //    on instance-only queries so Postgres matches `card_meta`'s partial indexes
  //    (`WHERE is_deleted = false AND type = 'instance' AND is_card_instance_file = false`).
  let finalSql = rewritten.replace(FROM_BOXEL_INDEX_RE, 'FROM card_meta AS i');
  for (let i = 0; i < savedAntiJoins.length; i++) {
    finalSql = finalSql.replace(
      `__CARD_META_PH_ERR_ANTIJOIN_${i}__`,
      savedAntiJoins[i],
    );
  }

  if (!/\bis_card_instance_file\b/i.test(finalSql)) {
    if (/\bi\.type\s*=\s*'instance'/i.test(finalSql)) {
      finalSql = finalSql.replace(
        /\bi\.type\s*=\s*'instance'/i,
        "i.type = 'instance' AND i.is_card_instance_file = FALSE",
      );
    } else {
      let paramTypeMatch = /\bi\.type\s*=\s*\$(\d+)\b/i.exec(finalSql);
      if (
        paramTypeMatch &&
        nextValues[Number(paramTypeMatch[1]) - 1] === 'instance'
      ) {
        finalSql = finalSql.replace(
          paramTypeMatch[0],
          `${paramTypeMatch[0]} AND i.type = 'instance' AND i.is_card_instance_file = FALSE`,
        );
      }
    }
  }

  return {
    text: finalSql,
    values: nextValues,
  };
}

/**
 * Convenience wrapper for SQL strings without parameter rewriting.
 */
export function isCardMetaRoutingDisabled(): boolean {
  return (
    typeof process !== 'undefined' &&
    process.env?.BOXEL_DISABLE_CARD_META_ROUTING === '1'
  );
}

export function tryRewriteSqlToCardMeta(sql: string): string | null {
  let out = tryRewriteSqlToCardMetaWithValues(sql, []);
  return out ? out.text : null;
}
