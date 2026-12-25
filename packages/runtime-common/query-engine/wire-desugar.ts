// Pure, total, idempotent surface-grammar desugaring pass for Query 2.2.
//
// Architectural invariant:
//   Surface Grammar (V2 wire syntax + Query 2.2 canonical + BXL)
//         │
//         ▼  desugarWireQuery()  — pure JSON→JSON lowering, zero DB/SQL
//   Canonical Wire / Algebraic IR (small, orthogonal, alias-free)
//         │
//         ▼  IndexQueryEngine / card_meta rewrite / Z3 / SQL CST / EXPLAIN
//
// Every surface alias dies in this module so the optimizer, SQL generator,
// Z3 proofs, and SQL AST audit never see alias proliferation.
//
// Formal property (enforced by conformance & language-reference tests):
//   desugarWireQuery(desugarWireQuery(q)) deepEquals desugarWireQuery(q)

const ITEM_PREFIX = 'item.';
const ITEM_ANCHOR = 'item.on';

function stripItemPrefix(path: string): string {
  return path.startsWith(ITEM_PREFIX) ? path.slice(ITEM_PREFIX.length) : path;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Normalizes a single filter node (recursively) from surface syntax to
 * canonical wire form. Preserves unknown keys untouched so downstream
 * `parseSearchEntryQuery` / `assertQuery` reports exact coded refusals.
 */
export function desugarWireFilter(filter: unknown): unknown {
  if (!isPlainObject(filter)) {
    return filter;
  }

  let out: Record<string, unknown> = {};

  // 1. `typeahead` → canonical `text` with `prefix: true`
  if (typeof filter.typeahead === 'string') {
    let textSpec: Record<string, unknown> = {
      query: filter.typeahead,
      prefix: true,
    };
    if (filter.typos !== undefined) textSpec.typos = filter.typos;
    if (filter.scope !== undefined) textSpec.scope = filter.scope;
    out.text = textSpec;
    if (filter.on !== undefined) out.on = filter.on;
    if (filter[ITEM_ANCHOR] !== undefined)
      out[ITEM_ANCHOR] = filter[ITEM_ANCHOR];
    return out;
  }

  // 2. `matches` accompanied by modifier flags (`prefix`, `scope`, `typos`,
  //    `minSimilarity`, `fields`, or string `within`) → canonical `text`
  if (
    typeof filter.matches === 'string' &&
    (filter.prefix !== undefined ||
      filter.scope !== undefined ||
      filter.typos !== undefined ||
      filter.minSimilarity !== undefined ||
      filter.fields !== undefined ||
      typeof filter.within === 'string')
  ) {
    let textSpec: Record<string, unknown> = { query: filter.matches };
    if (filter.prefix !== undefined) textSpec.prefix = filter.prefix;
    if (filter.scope !== undefined) textSpec.scope = filter.scope;
    if (filter.typos !== undefined) textSpec.typos = filter.typos;
    if (filter.minSimilarity !== undefined) {
      textSpec.minSimilarity = filter.minSimilarity;
    }
    if (filter.fields !== undefined) textSpec.fields = filter.fields;
    if (typeof filter.within === 'string') textSpec.within = filter.within;
    out.text = textSpec;
    if (filter.on !== undefined) out.on = filter.on;
    if (filter[ITEM_ANCHOR] !== undefined)
      out[ITEM_ANCHOR] = filter[ITEM_ANCHOR];
    return out;
  }

  // 2b. `exists` / `missing` field shorthands → canonical `not: { eq: { f: null } }` / `{ eq: { f: null } }`
  if (typeof filter.exists === 'string') {
    let field = filter.exists;
    out.not = { eq: { [field]: null } };
    if (filter.on !== undefined) out.on = filter.on;
    if (filter[ITEM_ANCHOR] !== undefined)
      out[ITEM_ANCHOR] = filter[ITEM_ANCHOR];
    return out;
  }
  if (typeof filter.missing === 'string') {
    let field = filter.missing;
    out.eq = { [field]: null };
    if (filter.on !== undefined) out.on = filter.on;
    if (filter[ITEM_ANCHOR] !== undefined)
      out[ITEM_ANCHOR] = filter[ITEM_ANCHOR];
    return out;
  }

  for (let [key, value] of Object.entries(filter)) {
    if (key === 'every' || key === 'any') {
      out[key] = Array.isArray(value)
        ? value.map((child) => desugarWireFilter(child))
        : value;
    } else if (key === 'not') {
      out.not = desugarWireFilter(value);
    } else if (key === 'near' && isPlainObject(value)) {
      if ('vector' in value) {
        out.near = value;
      } else {
        // Field-keyed form: `{ near: { embedding: { to: [...], minSimilarity?, maxDistance? } } }`
        let entries = Object.entries(value);
        if (entries.length === 1 && isPlainObject(entries[0][1])) {
          let [rawField, spec] = entries[0];
          let field = stripItemPrefix(rawField);
          let vec = spec.to ?? spec.vector;
          let maxDistance =
            spec.maxDistance !== undefined
              ? spec.maxDistance
              : typeof spec.minSimilarity === 'number'
                ? Math.max(0, Math.min(2, 1 - spec.minSimilarity))
                : undefined;
          out.near = {
            field,
            vector: vec,
            ...(maxDistance !== undefined ? { maxDistance } : {}),
          };
        } else {
          out.near = value;
        }
      }
    } else if (key === 'regex' && isPlainObject(value)) {
      // Field-keyed form: `{ regex: { title: "^foo" } }` → `{ pattern: { field: "title", regex: "^foo" } }`
      let entries = Object.entries(value);
      if (entries.length === 1 && typeof entries[0][1] === 'string') {
        let [rawField, rx] = entries[0];
        out.pattern = { field: stripItemPrefix(rawField), regex: rx };
      } else {
        out.regex = value;
      }
    } else if (key === 'pattern' && isPlainObject(value)) {
      let globToRegex = (glob: string) =>
        '^' +
        glob
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*')
          .replace(/\?/g, '.') +
        '$';
      if ('regex' in value) {
        out.pattern = value;
      } else if ('field' in value && typeof value.glob === 'string') {
        let { glob, ...rest } = value;
        out.pattern = {
          ...rest,
          regex: globToRegex(glob),
          caseInsensitive: rest.caseInsensitive ?? true,
        };
      } else if ('field' in value) {
        out.pattern = value;
      } else {
        // Field-keyed glob form: `{ pattern: { title: "foo*" } }` → `{ pattern: { field: "title", regex: "^foo.*$", caseInsensitive: true } }`
        let entries = Object.entries(value);
        if (entries.length === 1 && typeof entries[0][1] === 'string') {
          let [rawField, glob] = entries[0];
          out.pattern = {
            field: stripItemPrefix(rawField),
            regex: globToRegex(glob),
            caseInsensitive: true,
          };
        } else {
          out.pattern = value;
        }
      }
    } else if (key === 'linkedFrom' && isPlainObject(value)) {
      // `{ linkedFrom: { card, field } }` → canonical `{ links: { direction: 'inbound', target, field } }`
      if (typeof value.card === 'string' && typeof value.field === 'string') {
        out.links = {
          direction: 'inbound',
          target: value.card,
          field: stripItemPrefix(value.field),
        };
      } else {
        out.linkedFrom = value;
      }
    } else {
      out[key] = value;
    }
  }

  return out;
}

/**
 * Normalizes a single sort entry from surface syntax to canonical wire form.
 */
export function desugarWireSortEntry(entry: unknown): unknown {
  if (!isPlainObject(entry)) {
    return entry;
  }

  let out: Record<string, unknown> = { ...entry };

  // `{ relevance: true, direction? }` → `{ by: '_matchRelevance', direction: direction ?? 'desc' }`
  // `{ relevance: { text?, meaning?, quality?, popularity?, recency?, priority? }, near? }` → `{ blend: [...] }`
  if ('relevance' in out && typeof out.relevance === 'boolean') {
    let rel = out.relevance;
    delete out.relevance;
    if (rel) {
      out.by = '_matchRelevance';
      if (out.direction === undefined) {
        out.direction = 'desc';
      }
    }
  } else if ('relevance' in out && isPlainObject(out.relevance)) {
    let weights = out.relevance;
    let nearTarget = out.near;
    delete out.relevance;
    delete out.near;
    let signalFieldMap: Record<string, string> = {
      text: '_matchRelevance',
      quality: 'rating',
      popularity: 'unitsSold30d',
      recency: 'lastModified',
      priority: 'cardInfo.metrics.score',
    };
    let signals: Record<string, unknown>[] = [];
    for (let [sigKey, rawW] of Object.entries(weights)) {
      if (typeof rawW !== 'number' || !Number.isFinite(rawW) || rawW === 0) {
        continue;
      }
      if (sigKey === 'meaning') {
        if (nearTarget !== undefined) {
          signals.push({
            by: 'embedding',
            near: nearTarget,
            weight: Math.abs(rawW),
            ...(rawW < 0 ? { direction: 'asc' } : {}),
          });
        }
        continue;
      }
      let field = signalFieldMap[sigKey];
      if (!field) continue;
      signals.push({
        by: field,
        weight: Math.abs(rawW),
        ...(rawW < 0 ? { direction: 'asc' } : {}),
      });
    }
    if (signals.length === 0) {
      out.by = '_matchRelevance';
      if (out.direction === undefined) {
        out.direction = 'desc';
      }
    } else if (
      signals.length === 1 &&
      signals[0].by === '_matchRelevance' &&
      signals[0].direction === undefined
    ) {
      out.by = '_matchRelevance';
      if (out.direction === undefined) {
        out.direction = 'desc';
      }
    } else {
      out.blend = signals;
    }
  }

  // `{ by: '_blend', blend: [...] }` → `{ blend: [...] }`
  if (out.by === '_blend' && Array.isArray(out.blend)) {
    delete out.by;
  }

  return out;
}

/**
 * Normalizes a single facet request from surface syntax to canonical wire form.
 */
export function desugarWireFacet(facet: unknown): unknown {
  if (!isPlainObject(facet)) {
    return facet;
  }

  let out: Record<string, unknown> = { ...facet };
  if ('size' in out) {
    if (out.limit === undefined) {
      out.limit = out.size;
    }
    delete out.size;
  }
  return out;
}

/**
 * Normalizes a collapse spec from string shorthand or `{ by, keep }` to
 * canonical `{ by, perGroup }`.
 */
export function desugarWireCollapse(collapse: unknown): unknown {
  if (typeof collapse === 'string') {
    return { by: collapse, perGroup: 1 };
  }
  if (!isPlainObject(collapse)) {
    return collapse;
  }
  let out: Record<string, unknown> = { ...collapse };
  if ('keep' in out) {
    if (out.perGroup === undefined) {
      out.perGroup = out.keep;
    }
    delete out.keep;
  }
  return out;
}

/**
 * Pure, idempotent top-level desugaring pass for a Query 2.2 wire payload.
 */
export function desugarWireQuery(payload: unknown): unknown {
  if (!isPlainObject(payload)) {
    return payload;
  }

  let out: Record<string, unknown> = { ...payload };

  if (out.filter !== undefined) {
    out.filter = desugarWireFilter(out.filter);
  }
  if (Array.isArray(out.sort)) {
    out.sort = out.sort.map((s) => desugarWireSortEntry(s));
  }
  if (Array.isArray(out.facets)) {
    out.facets = out.facets.map((f) => desugarWireFacet(f));
  }
  if (out.collapse !== undefined) {
    out.collapse = desugarWireCollapse(out.collapse);
  }
  if (isPlainObject(out.rerank) && typeof out.rerank.expression === 'string') {
    let rerankSort: Record<string, unknown> = {
      expression: out.rerank.expression,
    };
    if (out.rerank.direction !== undefined) {
      rerankSort.direction = out.rerank.direction;
    }
    if (out.rerank.top !== undefined) rerankSort.top = out.rerank.top;
    if (out.rerank.compare !== undefined) {
      rerankSort.compare = out.rerank.compare;
    }
    let existingSort = Array.isArray(out.sort) ? out.sort : [];
    out.sort = [...existingSort, rerankSort];
    delete out.rerank;
  }
  if (isPlainObject(out.let)) {
    let desugaredLet: Record<string, unknown> = {};
    for (let [name, binding] of Object.entries(out.let)) {
      if (isPlainObject(binding) && isPlainObject(binding.from)) {
        let sub = desugarWireQuery(binding.from) as Record<string, unknown>;
        // Fold `from.type` (CodeRef) into `from.filter` so `let.$x.from`
        // uses canonical `filter.on` and never carries an unknown `type` key.
        if (
          isPlainObject(sub.type) &&
          typeof sub.type.module === 'string' &&
          typeof sub.type.name === 'string'
        ) {
          let typeRef = sub.type;
          delete sub.type;
          if (sub.filter === undefined) {
            sub.filter = { on: typeRef };
          } else if (isPlainObject(sub.filter)) {
            if (!('on' in sub.filter) && !(ITEM_ANCHOR in sub.filter)) {
              sub.filter = { on: typeRef, ...sub.filter };
            }
          }
        }
        desugaredLet[name] = {
          ...binding,
          from: sub,
        };
      } else {
        desugaredLet[name] = binding;
      }
    }
    out.let = desugaredLet;
  }

  return out;
}
