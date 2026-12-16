// Query 2.2 Object-Database Navigation & Field-Type SQL Compiler.
//
// Compiles `hasField` (embedded `FieldDef` queries over `card_meta.field_types`
// and `card_field_types`) and `links` (polymorphic 1-hop and bounded transitive
// `linksTo` / `linksToMany` graph navigation over `card_links` + `card_meta.types`).
//
// Certified by Lean 4 theorems in `QueryV2.ObjectModel`:
//   - `hasField_existence_eq`
//   - `hasField_where_eq`
//   - `reverse_semijoin_eq_forward_exists`
//   - `polymorphic_hop_target_eq`
//   - `bounded_hops_rev_eq_fwd`

import { type CardExpression, dbExpression, param } from '../expression.ts';
import { InvalidQueryError } from '../invalid-query-error.ts';
import { internalKeyFor, type CodeRef } from '../index.ts';
import type { VirtualNetwork } from '../virtual-network.ts';
import type { HasFieldFilter, LinksFilter } from '../query.ts';

export function canonicalTypeKey(
  ref: CodeRef,
  virtualNetwork?: VirtualNetwork,
): string {
  if (virtualNetwork) {
    return internalKeyFor(ref, undefined, virtualNetwork);
  }
  if ('module' in ref && 'name' in ref) {
    return `${ref.module.replace(/\.(gts|gjs|ts|js)$/, '')}/${ref.name}`;
  }
  throw new Error('Cannot resolve relative CodeRef without virtualNetwork');
}

export const MAX_OBJECT_NAV_HOPS = 4;

export interface NormalizedHasField {
  type: CodeRef;
  path?: string;
  where?: HasFieldFilter['hasField'] extends infer H
    ? H extends { where?: infer W }
      ? W
      : never
    : never;
}

export function normalizeHasField(
  spec: HasFieldFilter['hasField'],
): NormalizedHasField {
  if ('module' in spec && 'name' in spec) {
    return { type: spec };
  }
  let obj = spec as {
    type: CodeRef;
    path?: string;
    where?: NormalizedHasField['where'];
  };
  return {
    type: obj.type,
    path: obj.path,
    where: obj.where,
  };
}

export function normalizeHops(hops: LinksFilter['links']['hops']): {
  min: number;
  max: number;
} {
  if (hops === undefined) {
    return { min: 1, max: 1 };
  }
  let min: number;
  let max: number;
  if (typeof hops === 'number') {
    min = hops;
    max = hops;
  } else {
    min = hops.min ?? 1;
    max = hops.max;
  }
  if (
    !Number.isInteger(min) ||
    !Number.isInteger(max) ||
    min < 1 ||
    max < min ||
    max > MAX_OBJECT_NAV_HOPS
  ) {
    throw new InvalidQueryError(
      `links.hops must satisfy 1 <= min <= max <= ${MAX_OBJECT_NAV_HOPS} (got min=${min}, max=${max})`,
    );
  }
  return { min, max };
}

/**
 * Compiles a `hasField` filter into a Postgres SQL `CardExpression`:
 *   - Existence-only (`{ hasField: Address }`): single GIN lookup against
 *     `card_meta.field_types @> ARRAY[$1]::text[]`.
 *   - With `path` or `where`: index seek against `card_field_types`
 *     (`(realm_url, field_type, field_path, url, type)`).
 */
export function compileHasFieldCondition(
  filter: HasFieldFilter,
  opts?: {
    virtualNetwork?: VirtualNetwork;
    compileFieldWhere?: (
      where: NonNullable<NormalizedHasField['where']>,
    ) => CardExpression;
  },
): CardExpression {
  let { type, path, where } = normalizeHasField(filter.hasField);
  let fieldTypeKey = canonicalTypeKey(type, opts?.virtualNetwork);

  if (!path && !where) {
    return [
      dbExpression({
        pg: [
          'EXISTS (SELECT 1 FROM card_meta AS cm WHERE cm.realm_url = i.realm_url AND cm.url = i.url AND cm.type = i.type AND cm.is_deleted = FALSE AND cm.field_types @> ARRAY[',
          param(fieldTypeKey),
          ']::text[])',
        ],
        sqlite: [
          '(EXISTS (SELECT 1 FROM card_meta AS cm WHERE cm.realm_url = i.realm_url AND cm.url = i.url AND cm.type = i.type AND cm.is_deleted = 0 AND EXISTS (SELECT 1 FROM json_each(cm.field_types) WHERE value =',
          param(fieldTypeKey),
          ')) OR EXISTS (SELECT 1 FROM card_field_types AS cft WHERE cft.realm_url = i.realm_url AND cft.url = i.url AND cft.type = i.type AND cft.field_type =',
          param(fieldTypeKey),
          '))',
        ],
      }),
    ];
  }

  let expr: CardExpression = [
    'EXISTS (SELECT 1 FROM card_field_types AS cft WHERE cft.realm_url = i.realm_url AND cft.url = i.url AND cft.type = i.type AND cft.field_type =',
    param(fieldTypeKey),
  ];
  if (path) {
    expr.push('AND cft.field_path =', param(path));
  }
  if (where) {
    if (!opts?.compileFieldWhere) {
      throw new InvalidQueryError(
        'hasField.where is not supported on this query surface; use a BXL `fields($T)[] | select(...)` expression instead',
      );
    }
    expr.push('AND (', ...opts.compileFieldWhere(where), ')');
  }
  expr.push(')');
  return expr;
}

/**
 * Compiles a `links` filter (1-hop or bounded transitive `hops` <= 4) into a
 * bottom-up reverse semi-join over `card_links` + `card_meta.types`.
 */
export function compileLinksCondition(
  filter: LinksFilter,
  opts?: {
    virtualNetwork?: VirtualNetwork;
    realmURL?: URL;
    compileTargetWhere?: (
      where: NonNullable<LinksFilter['links']['where']>,
    ) => CardExpression;
  },
): CardExpression {
  let spec = filter.links as LinksFilter['links'] & {
    direction?: 'outbound' | 'inbound';
    target?: string;
    field?: string;
  };
  let { via, type, where, hops, direction, target, field } = spec;
  let effectiveVia = via ?? field;

  // Inbound links (`linkedFrom: { card, field }`, desugared to
  // `{ links: { direction: 'inbound', target, field } }`):
  // Match cards `i` that are linked TO (`cl.dst_url`) from `target` (`cl.src_url`).
  // Tolerates both canonical (`.../Wishlist/mine`) and `.json` (`.../Wishlist/mine.json`)
  // URL spellings on both `cl.src_url` and `cl.dst_url`.
  if (direction === 'inbound') {
    let expr: CardExpression = [
      "EXISTS (SELECT 1 FROM card_links AS cl WHERE cl.realm_url = i.realm_url AND (cl.dst_url = i.url OR cl.dst_url || '.json' = i.url)",
    ];
    if (typeof target === 'string' && target.length > 0) {
      let resolved = target;
      if (opts?.realmURL && !/^https?:\/\//i.test(target)) {
        try {
          resolved = new URL(target, opts.realmURL).href;
        } catch {
          resolved = target;
        }
      }
      let noJson = resolved.replace(/\.json$/i, '');
      let withJson = `${noJson}.json`;
      expr.push(
        'AND cl.src_url IN (',
        param(noJson),
        ',',
        param(withJson),
        ')',
      );
    }
    if (effectiveVia) {
      expr.push('AND cl.field_path =', param(effectiveVia));
    }
    expr.push(')');
    return expr;
  }

  let { min, max } = normalizeHops(hops);
  let targetTypeKey = type
    ? canonicalTypeKey(type, opts?.virtualNetwork)
    : undefined;

  if (min === 1 && max === 1) {
    let expr: CardExpression = [
      "EXISTS (SELECT 1 FROM card_links AS cl JOIN card_meta AS tgt ON tgt.realm_url = i.realm_url AND (tgt.url = cl.dst_url OR tgt.url = cl.dst_url || '.json') AND tgt.is_deleted = FALSE AND tgt.is_card_instance_file = FALSE WHERE cl.realm_url = i.realm_url AND cl.src_url = i.url AND cl.src_type = i.type",
    ];
    if (effectiveVia) {
      expr.push('AND cl.field_path =', param(effectiveVia));
    }
    if (targetTypeKey) {
      expr.push(
        'AND',
        dbExpression({
          pg: ['tgt.types @> ARRAY[', param(targetTypeKey), ']::text[]'],
          sqlite: [
            'EXISTS (SELECT 1 FROM json_each(tgt.types) WHERE value =',
            param(targetTypeKey),
            ')',
          ],
        }),
      );
    }
    if (where) {
      if (!opts?.compileTargetWhere) {
        throw new InvalidQueryError(
          'links.where is not supported on this query surface; use a BXL link-selector expression instead',
        );
      }
      expr.push('AND (', ...opts.compileTargetWhere(where), ')');
    }
    expr.push(')');
    return expr;
  }

  // Bounded transitive reachability (1 <= min <= max <= 4) with cycle-safe UNION
  let viaBase: CardExpression = effectiveVia
    ? ['AND cl.field_path =', param(effectiveVia)]
    : [];
  let viaStep: CardExpression = effectiveVia
    ? ['AND cl2.field_path =', param(effectiveVia)]
    : [];

  let expr: CardExpression = [
    'EXISTS (WITH RECURSIVE reach(dst_url, depth) AS (SELECT cl.dst_url, 1 FROM card_links AS cl WHERE cl.realm_url = i.realm_url AND cl.src_url = i.url AND cl.src_type = i.type',
    ...viaBase,
    'UNION SELECT cl2.dst_url, r.depth + 1 FROM reach AS r JOIN card_links AS cl2 ON cl2.realm_url = i.realm_url AND cl2.src_url = r.dst_url',
    ...viaStep,
    `WHERE r.depth < ${max}) SELECT 1 FROM reach AS r JOIN card_meta AS tgt ON tgt.realm_url = i.realm_url AND tgt.url = r.dst_url AND tgt.is_deleted = FALSE AND tgt.is_card_instance_file = FALSE WHERE r.depth >= ${min}`,
  ];
  if (targetTypeKey) {
    expr.push(
      'AND',
      dbExpression({
        pg: ['tgt.types @> ARRAY[', param(targetTypeKey), ']::text[]'],
        sqlite: [
          'EXISTS (SELECT 1 FROM json_each(tgt.types) WHERE value =',
          param(targetTypeKey),
          ')',
        ],
      }),
    );
  }
  if (where) {
    if (!opts?.compileTargetWhere) {
      throw new InvalidQueryError(
        'links.where is not supported on this query surface; use a BXL link-selector expression instead',
      );
    }
    expr.push('AND (', ...opts.compileTargetWhere(where), ')');
  }
  expr.push(')');
  return expr;
}
