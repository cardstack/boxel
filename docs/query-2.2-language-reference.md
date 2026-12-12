# Boxel Query 2.2 Language Reference (Executable Specification)

> **Self-Validating Reference:** Every ` ```json query ` block in this document is checked for **desugarer idempotence** (`desugarWireQuery(desugarWireQuery(q)) ≡ desugarWireQuery(q)`), parsed into Canonical Algebraic IR, compiled to PostgreSQL SQL, and independently parsed by `sql-parser-cst` via:
>
> ```bash
> node --experimental-strip-types scripts/query-2.2-validate.mjs
> ```
>
> Adding a wire member or filter operator to `runtime-common` without a passing example here fails validation automatically (**`17/17` wire members, `18/18` filter operators**).

---

## Architecture: Strict 2-Layer Compiler Pipeline

Query 2.2 separates surface syntax from the algebraic core so adding real-world ergonomics never multiplies optimizer or SQL edge cases:

```
Surface Grammar (Query 2.2 canonical + BXL + V2 example wire syntax)
        │
        ▼   desugarWireQuery()  [packages/runtime-common/query-engine/wire-desugar.ts]
            Pure, total JSON→JSON lowering. Invariant: idempotent.
            All aliases die here (typeahead, matches+flags, field-keyed near/regex/pattern,
            linkedFrom, sort[].relevance, sort[]._blend, facets[].size, collapse string/keep, rerank).
        │
        ▼
Canonical Algebraic IR (small, orthogonal, alias-free)
        │   ◄── card_meta narrow-table rewrite, Z3 SMT proofs, SQL CST/tenant audit,
        │       EXPLAIN plan audit, and differential PG fuzzing target ONLY this IR.
        ▼
Postgres SQL Compiler (`card_meta`, `card_field_types`, `card_links`, `card_embeddings`, `boxel_log_lines`)
```

### Storage & Indexing Surfaces

- **`card_meta` / `card_field_types` / `card_links`** — narrow relational indexes synced via Postgres triggers on `boxel_index`.
- **`card_embeddings`** — cosine-distance vector store (`pgvector` `cosine_distance`) auto-synced from inline `VectorField` (`vec:[...]`) values via trigger (preserving sidecar-only rows across live card updates) and populated zero-reencode from `.vectors.jsonl` sidecars (`vector-sidecar.ts`, `scripts/backfill-vector-sidecars.mjs`).
- **`card_passages` & `boxel_log_lines` (query compiler ready; ingestion deferred)** — `within` / `logLines` compile against `card_passages` (schema provisioned; automated passage ingestion is deferred to a follow-up), and standalone `from: { log | logs }` compiles against `boxel_log_lines` (`log-query-pg.ts`, returning an `InvalidQueryError` when `boxel_log_lines` is not provisioned).
- **Base Card API support** — `Field.searchIntent` (`searchIntent` / `search: { facet: true }`), `CardMetricsField` (`cardInfo.metrics.{score,rank,views}` + `cardInfo.alternativeNames`), `PassageField` (`@cardstack/base/passage`), `VectorField` (`@cardstack/base/vector`), and `Vectorizer` (`@cardstack/base/vectorizer`).

---

## 1. Core Wire Structure (`QUERY /_search` & `/_federated-search`)

A Query 2.2 request carries a JSON object with any combination of the **17 registered wire members**:

- `realms` / `federation` — target realms and federation options. Each realm applies pagination before the relevance merge.
- `scope` — `'cards'` | `'files'` | `'all'`
- `cardUrls` — explicit URL allowlist
- `type` — root type shorthand (`"$REALM/module#Export"` or `CodeRef`), inherited by bare fields/sorts
- `types` — alias map (`{ "$Alias": CodeRef }`) used by BXL object expressions (`is`, `exact`, `extends`, `fields`)
- `filter` — predicate tree (JSON operators and/or pure-jq BXL `expression` / `$bxl`)
- `sort` — field sort, `relevance: true` / `_matchRelevance`, `expression` numeric score sort, `near` cosine-distance sort (including `$let.field` hydration from `card_embeddings`), or `blend` (RRF / weighted, supporting `near` signals)
- `rerank` — top-level rerank expression (desugars to trailing expression sort)
- `facets` — single-CTE aggregations (`_cardType`, `_realm`, `_type` with `label`, or any card field) with optional `stats: true` (`meta.facetStats`) and `ranges` (numeric or relative-date windows)
- `collapse` — top-K deduplication per group (string shorthand or `{ by, perGroup | keep }`)
- `let` — scalar (`one: true`, with `card_embeddings` hydration) or list (`select`) subqueries over cards or `log`/`logs`, bound to `$var` across both `filter` and `sort`
- `select` — compact tabular row projection returning `rows: [[id, ...values]]`
- `explain` — emits per-row `entry.meta._explain` (`{ k, signals: [{ rank, weight }] }`) for `blend` sorts
- `timeZone` — IANA time zone for relative-date resolution
- `page` — `{ size, number, total: 'exact' | 'capped' | 'none', session? }` (`meta.page.hasMore` is present when true)
- `fields` — sparse fieldset (`{ entry: ['item.title', ...] }`)

Standalone log queries send `{ from: { log | logs }, filter?, sort?, group?: { by, aggregates }, facets?, page? }` to the same `QUERY /_search` endpoint.

### Minimal Polymorphic Type + Pagination + Sparse Fields

```json query
{
  "realms": ["https://example.test/museum/"],
  "scope": "cards",
  "type": "$REALM/artwork#Artwork",
  "filter": {
    "eq": { "item.featured": true }
  },
  "sort": [{ "by": "item.year", "direction": "desc" }],
  "fields": { "entry": ["item.title", "item.year"] },
  "page": { "size": 20, "number": 0, "total": "exact" }
}
```

### Explicit `cardUrls` + `federation` Budget

```json query
{
  "realms": ["https://example.test/museum/", "https://example.test/archive/"],
  "federation": { "timeoutMs": 2000 },
  "cardUrls": ["https://example.test/museum/Work/1"],
  "page": { "size": 10, "total": "capped" }
}
```

---

## 2. Pure-jq BXL Object Queries (`expression` / `$bxl`)

BXL expressions compile through the real BXL/jq parser and lower to PostgreSQL SQL over `card_meta`, `card_field_types`, `card_links`, and `boxel_index_values` (with automatic `search_doc` parity).

### Polymorphic Hierarchy (`is`, `exact`, `extends`, postfix `| not`)

```json query
{
  "types": {
    "Artwork": {
      "module": "https://example.test/museum/artwork",
      "name": "Artwork"
    },
    "Art3D": {
      "module": "https://example.test/museum/artwork",
      "name": "Art3D"
    },
    "Jewelry": {
      "module": "https://example.test/museum/artwork",
      "name": "Jewelry"
    },
    "Painting": {
      "module": "https://example.test/museum/artwork",
      "name": "Painting"
    }
  },
  "filter": {
    "expression": "(is($Art3D) and (is($Jewelry) | not)) or exact($Painting) or extends($Artwork)"
  },
  "page": { "size": 20, "total": "exact" }
}
```

### Cross-Module `FieldDef` Navigation (`fields($T)[] | select(...)`) + Dotted Paths

```json query
{
  "types": {
    "Dimensions3D": {
      "module": "https://example.test/museum/fields",
      "name": "Dimensions3D"
    }
  },
  "filter": {
    "expression": "fields($Dimensions3D)[] | select(.depthCm >= 30)"
  }
}
```

### Multi-Field Stream + 3-Valued Inequality (`!=` := `NOT (==)`) + Link Hop

```json query
{
  "types": {
    "Artwork": {
      "module": "https://example.test/museum/artwork",
      "name": "Artwork"
    }
  },
  "filter": {
    "expression": "is($Artwork) and ((.title, .medium)[] | select(. == \"Bronze\")) and .year != 1800 and .artist.country == \"Japan\""
  }
}
```

### Tagged `$bxl` Wire Form

```json query
{
  "types": {
    "Artwork": {
      "module": "https://example.test/museum/artwork",
      "name": "Artwork"
    }
  },
  "filter": {
    "$bxl": "is($Artwork) and .rating >= 4.5"
  }
}
```

---

## 3. Boolean Combinators & Standard Operators (`every`, `any`, `not`, `eq`, `in`, `contains`, `range`, `matches`, `paths`)

### `every`, `any`, `not`, `contains`, `in`, `range` (with Relative Date Math)

```json query
{
  "type": "https://example.test/museum/artwork#Artwork",
  "filter": {
    "every": [
      { "contains": { "item.title": "Wheel" } },
      { "in": { "item.culture": ["Japan", "France"] } },
      { "range": { "item.year": { "gte": 1500, "lte": 1900 } } },
      { "range": { "item.createdAt": { "gte": "now-1y/M", "lte": "now/d" } } },
      {
        "any": [
          { "eq": { "item.featured": true } },
          { "not": { "eq": { "item.archived": true } } }
        ]
      }
    ]
  }
}
```

### `matches` + `paths`

```json query
{
  "filter": {
    "every": [{ "matches": "bronze relief" }, { "paths": ["Work/"] }]
  }
}
```

### `matches` with Query V2 Prefix Shorthand (Lowered to `text`)

```json query
{
  "type": "https://example.test/museum/artwork#Artwork",
  "filter": {
    "matches": "rif",
    "prefix": true,
    "scope": "title"
  }
}
```

---

## 4. Object Navigation Operators (`hasField`, `links`)

### `hasField` (Embedded `FieldDef` Existence & Path)

```json query
{
  "filter": {
    "hasField": {
      "type": {
        "module": "https://example.test/museum/fields",
        "name": "Dimensions3D"
      },
      "path": "size"
    }
  }
}
```

### `links` (1-Hop & Bounded Cycle-Safe Transitive `hops: 1..4`)

```json query
{
  "filter": {
    "links": {
      "via": "mentor",
      "hops": { "min": 1, "max": 3 },
      "targetType": {
        "module": "https://example.test/museum/artist",
        "name": "Artist"
      }
    }
  }
}
```

---

## 5. Facets & Algebraic Plan Operators (`facets`, `collapse`, `blend`, `let`, `expression` sort)

### Facets (`page.size: 0` Count-Only)

```json query
{
  "type": "https://example.test/museum/artwork#Artwork",
  "facets": [
    { "by": "_cardType", "size": 20 },
    { "by": "_realm", "size": 10 }
  ],
  "page": { "size": 0, "total": "exact" }
}
```

### `collapse` + `blend` (RRF) + Numeric `expression` Sort

```json query
{
  "type": "https://example.test/media/video-moment#VideoMoment",
  "collapse": { "by": "vid", "perGroup": 1 },
  "sort": [
    {
      "blend": [
        { "by": "item.hnPoints", "direction": "desc", "weight": 0.7 },
        { "by": "item.publishedAt", "direction": "desc", "weight": 0.3 }
      ],
      "method": "rrf",
      "k": 60,
      "direction": "desc"
    },
    { "expression": ".rating * 10 - .year / 100", "direction": "desc" }
  ],
  "page": { "size": 12, "total": "none" }
}
```

### `let` Subquery Binding (`in: { field: "$var" }`)

```json query
{
  "let": {
    "$featured": {
      "from": {
        "filter": {
          "on": {
            "module": "https://example.test/museum/artwork",
            "name": "Artwork"
          },
          "eq": { "featured": true }
        },
        "page": { "size": 50 }
      },
      "select": "id"
    }
  },
  "type": "https://example.test/museum/artwork#Artwork",
  "filter": {
    "in": { "item.id": "$featured" }
  }
}
```

---

## 6. Semantic & Document Retrieval (`text`, `pattern`, `within`, `near`, `logLines`)

### `text` (Weighted Full-Text, Prefix Type-Ahead, Typo Tolerance, Scope)

```json query
{
  "type": "https://example.test/museum/artwork#Artwork",
  "filter": {
    "text": {
      "query": "rif",
      "prefix": true,
      "typos": true,
      "minSimilarity": 0.35,
      "scope": "title"
    }
  }
}
```

### `pattern` (Safe Regex on Attribute or `_title`)

```json query
{
  "filter": {
    "pattern": {
      "field": "title",
      "regex": "^(?:Wheel|Match)-Lock",
      "caseInsensitive": true
    }
  }
}
```

### `within` (Passage Retrieval)

```json query
{
  "filter": {
    "within": { "query": "bronze casting", "heading": "Conservation" }
  }
}
```

### `near` (Semantic Vector Cosine Distance)

```json query
{
  "filter": {
    "near": { "vector": [0.1, 0.2, 0.3, 0.4], "maxDistance": 0.25 }
  }
}
```

### `logLines` (Structured Log Passage Filtering)

```json query
{
  "filter": {
    "logLines": {
      "level": "error",
      "contains": "timeout",
      "pattern": "^ERR_[0-9]+"
    }
  }
}
```

---

## 7. Security & Safety Refusals (Must Be Rejected with HTTP 400)

### SQLi in `blend[].weight` (Expected Refusal)

```json query-error
{
  "sort": [
    {
      "blend": [
        {
          "by": "item.lastModified",
          "weight": "1::double precision + (SELECT 1)"
        }
      ]
    }
  ]
}
```

### Catastrophic ReDoS Regex (Expected Refusal)

```json query-error
{
  "filter": {
    "pattern": { "field": "title", "regex": "((a){1,50}){1,50}" }
  }
}
```

### Unbounded Relative Date Offset (Expected Refusal)

```json query-error
{
  "type": "https://example.test/museum/artwork#Artwork",
  "filter": {
    "range": { "item.createdAt": { "gte": "now+999999999y" } }
  }
}
```

---

## 8. Example Regression Patterns (Search, Media, Posts, Notes)

The language validator checks these examples against the wire parser and SQL compiler.

### Search: `matches` + `prefix: true` Combined with `sort: [{ relevance: true }]` + Keyed Facets

```json query
{
  "realms": [
    "https://example.test/media/",
    "https://example.test/notes/",
    "https://example.test/posts/"
  ],
  "filter": {
    "every": [{ "matches": "STEVE JOBS", "prefix": true }]
  },
  "sort": [{ "relevance": true }],
  "facets": [
    { "by": "_realm", "size": 20 },
    { "by": "_cardType", "size": 20 }
  ],
  "page": { "size": 24, "number": 0, "total": "capped" }
}
```

### Search: Legacy `sort.on` Type Anchor Alias

```json query
{
  "type": "https://example.test/posts/post#Post",
  "sort": [
    {
      "on": { "module": "https://example.test/posts/post", "name": "Post" },
      "by": "postedAt",
      "direction": "desc"
    }
  ],
  "page": { "size": 20, "total": "exact" }
}
```

### Media: Concept Autocomplete (`any` of `matches+prefix+scope` and `contains`)

```json query
{
  "filter": {
    "any": [
      { "matches": "kleppm", "prefix": true, "scope": "title" },
      {
        "item.on": {
          "module": "https://example.test/media/concept",
          "name": "Concept"
        },
        "contains": { "item.domainName": "kleppm" }
      }
    ]
  },
  "page": { "size": 20, "total": "none" }
}
```

### Posts: `let` + `in: { postId: "$engaged" }` + Legacy `sort.on`

```json query
{
  "let": {
    "$engaged": {
      "from": {
        "filter": {
          "on": {
            "module": "https://example.test/posts/post",
            "name": "Post"
          },
          "eq": { "authorHandle": "robin" }
        },
        "page": { "size": 100 }
      },
      "select": "postId"
    }
  },
  "type": "https://example.test/posts/post#Post",
  "filter": {
    "in": { "item.postId": "$engaged" }
  },
  "sort": [
    {
      "on": { "module": "https://example.test/posts/post", "name": "Post" },
      "by": "postedAt",
      "direction": "desc"
    }
  ],
  "page": { "size": 100 }
}
```

### Notes: `select` Table Projection, `explain`, `collapse.keep`, Field-Keyed `near` + `sort[].near`

```json query
{
  "type": {
    "module": "https://example.test/notes/stance",
    "name": "PostStance"
  },
  "filter": {
    "every": [
      { "in": { "dimension": ["entity", "genre"] } },
      { "near": { "keywordVector": { "to": [0.1, 0.2, 0.3, 0.4] } } }
    ]
  },
  "sort": [{ "by": "keywordVector", "near": [0.1, 0.2, 0.3, 0.4] }],
  "collapse": { "by": "authorHandle", "keep": 1 },
  "select": ["postUri", "topic", "topicLabel"],
  "explain": true,
  "page": { "size": 50 }
}
```

### Surface Desugaring: `rerank`, `timeZone`, `typeahead`, `regex`, `linkedFrom`, and String `collapse`

```json query
{
  "type": "https://example.test/media/models#Talk",
  "filter": {
    "every": [
      { "typeahead": "kleppm", "typos": true },
      { "regex": { "title": "^Design" } },
      {
        "linkedFrom": {
          "card": "https://example.test/media/Channel/example-channel",
          "field": "talks"
        }
      }
    ]
  },
  "collapse": "channel",
  "rerank": {
    "expression": "hnScore * 2",
    "direction": "desc",
    "top": 100
  },
  "timeZone": "America/New_York",
  "page": { "size": 24 }
}
```

### Media & Posts Full Parity: `facets[].ranges` (Relative Date Windows) + `let.from.logs`

```json query
{
  "let": {
    "$engaged": {
      "from": {
        "logs": ["Network/reactions.jsonl", "Network/comments.jsonl"],
        "filter": { "eq": { "what.handle": "robin" } }
      },
      "select": "what.postId"
    }
  },
  "type": "https://example.test/posts/post#Post",
  "filter": {
    "in": { "item.postId": "$engaged" }
  },
  "facets": [
    {
      "by": "item.lastRecommendedOn",
      "own": "ignore",
      "ranges": [
        { "key": "month", "from": "now-1M/M" },
        { "key": "year", "from": "now-1y/M" }
      ]
    }
  ],
  "page": { "size": 20 }
}
```

## Query diagnostics

On an isolated development server, set `BOXEL_QUERY_PLAN_HEADER=true` to include `X-Boxel-Query-Plan` when a plan is recorded. Leave this disabled on shared servers. The header reveals execution and timing information even when the response has no rows. Its labels describe the SQL generated by the application. Use PostgreSQL `EXPLAIN` to check which indexes actually ran.
