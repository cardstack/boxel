// Global symbol channels an extract function routes values on that belong
// on the file-meta resource or the indexed row rather than in the flat
// `search_doc`. The extract chain lifts each off the extract's result.

// Per-field meta (e.g. the concrete subclass of a polymorphic field), which
// lands in the resource's `meta.fields`.
export const FILE_FIELD_META_SYMBOL = Symbol.for('boxel:file-field-meta');

// Global symbol channel used by file-def `extractAttributes` implementations
// to route a `FrontmatterParseError` back to the host file extractor without
// it leaking into the flat `search_doc`. Producer and consumer must agree on
// the exact string key — exported here so callers share one source of truth
// and a typo can't silently break the handoff.
export const FRONTMATTER_PARSE_ERROR_SYMBOL = Symbol.for(
  'boxel:file-frontmatter-parse-error',
);

// Same symbol-channel pattern for a frontmatter value that must differ
// between the search doc and the file-meta resource: when a
// `FrontmatterField` subclass produces index-only enrichment (e.g. a skill's
// generated tool definitions, which are multi-KB and must never land in
// `search_doc`), `extractAttributes` routes the enriched copy under this key
// and the host file extractor stamps it onto the resource, leaving the
// search doc's `frontmatter` as authored.
export const FRONTMATTER_FILE_META_VALUE_SYMBOL = Symbol.for(
  'boxel:file-frontmatter-file-meta-value',
);

// Same symbol-channel pattern for the `Partial<Diagnostics>` a
// `FrontmatterField` subclass contributes to the indexed row (e.g. a skill's
// `toolSchemaErrors`); the host file extractor lifts it into the extract
// result so the indexer can merge it onto the row's `diagnostics`. Which
// keys the bag carries is the subclass's own knowledge.
export const FRONTMATTER_DIAGNOSTICS_SYMBOL = Symbol.for(
  'boxel:file-frontmatter-diagnostics',
);
