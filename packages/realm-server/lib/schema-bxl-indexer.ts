// Zero-Chromium Batched Node BXL Indexer for `<schema>` `.gts` cards.
//
// - Never launches Playwright / headless Chromium.
// - Never imports or executes author `.gts` JavaScript (zero Node ESM cache leak).
// - Keeps a bounded LRU cache of compiled `<schema>` IR + `PreparedNativeJq`
//   evaluators keyed by `(modulePath, schemaHash)`.
// - Hydrates pure `=` defaults, batch-prefetches static `linkDependencies`,
//   evaluates `computeVia` formulas via real `@cardstack/bxl`, and bulk-upserts
//   into PostgreSQL `boxel_index` (which triggers `card_meta`,
//   `boxel_index_values`, `card_links`, and `card_field_types`).

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';
import {
  compileClassSchema,
  parseModuleSchema,
  resolveClassAncestors,
  type CompiledClassSchema,
  type ParsedModuleSchema,
  type ParsedSchemaFn,
} from '../../runtime-common/schema-compiler/index.ts';

export interface IndexedCardRecord {
  url: string;
  fileAlias: string;
  realmUrl: string;
  types: string[];
  displayNames: string[];
  searchDoc: Record<string, unknown>;
  relationshipDeps: string[];
  sourceContentHash: string;
  lastModified: number;
  resourceCreatedAt: number;
}

export interface SchemaIndexStats {
  totalFiles: number;
  cardsIndexed: number;
  schemaCompileMs: number;
  diskReadMs: number;
  bxlEvalMs: number;
  pgWriteMs: number;
  totalMs: number;
  cardsPerSec: number;
}

/** Bounded LRU cache for compiled module schemas (prevents unbounded growth on hot edits). */
export class BoundedSchemaCache<V> {
  private readonly maxEntries: number;
  private readonly map = new Map<string, V>();

  constructor(maxEntries = 512) {
    this.maxEntries = maxEntries;
  }

  get(key: string): V | undefined {
    let val = this.map.get(key);
    if (val !== undefined) {
      this.map.delete(key);
      this.map.set(key, val);
    }
    return val;
  }

  set(key: string, val: V): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, val);
    if (this.map.size > this.maxEntries) {
      let oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  get size(): number {
    return this.map.size;
  }
}

export class SchemaBxlIndexer {
  private readonly moduleCache = new BoundedSchemaCache<ParsedModuleSchema>(
    512,
  );
  private readonly classCache = new BoundedSchemaCache<CompiledClassSchema>(
    512,
  );
  private readonly moduleHashByPath = new Map<string, string>();

  /**
   * Compiles all `.gts` modules in a realm directory statically (no JS import).
   * Returns a map from `"<moduleRelPath>#<ClassName>"` -> `CompiledClassSchema`.
   */
  async compileRealmSchemas(
    realmDir: string,
    realmUrl: string,
  ): Promise<{
    schemas: Map<string, CompiledClassSchema>;
    changedModules: string[];
    unchangedModules: string[];
  }> {
    let gtsFiles = await this.walkFiles(realmDir, '.gts');
    let parsedByRel = new Map<string, ParsedModuleSchema>();
    let changedModules: string[] = [];
    let unchangedModules: string[] = [];

    for (let absPath of gtsFiles) {
      let rel = path.relative(realmDir, absPath).split(path.sep).join('/');
      let modId = rel.replace(/\.gts$/, '');
      let source = await fs.readFile(absPath, 'utf8');
      let parsed = parseModuleSchema(modId, source);
      let prevHash = this.moduleHashByPath.get(modId);
      if (prevHash === parsed.schemaHash) {
        unchangedModules.push(modId);
      } else {
        changedModules.push(modId);
        this.moduleHashByPath.set(modId, parsed.schemaHash);
      }
      this.moduleCache.set(`${modId}:${parsed.schemaHash}`, parsed);
      parsedByRel.set(modId, parsed);
    }

    let schemas = new Map<string, CompiledClassSchema>();

    // First pass: build per-module `fn` environments (local + ESM-imported `export fn`)
    let fnEnvByMod = new Map<string, Map<string, ParsedSchemaFn>>();
    for (let [modId, parsed] of parsedByRel.entries()) {
      let fnEnv = new Map<string, ParsedSchemaFn>();
      for (let fn of parsed.functions) {
        fnEnv.set(fn.name, fn);
      }
      for (let imp of parsed.imports) {
        if (!imp.specifier.startsWith('.')) continue;
        let resolvedRel = path.posix
          .normalize(path.posix.join(path.posix.dirname(modId), imp.specifier))
          .replace(/\.gts$/, '');
        let targetMod = parsedByRel.get(resolvedRel);
        if (!targetMod) continue;
        for (let fn of targetMod.functions) {
          if (fn.exported && fn.name === imp.importedName) {
            fnEnv.set(imp.localName, fn);
          }
        }
        // Also transitively include private helpers of the imported module
        for (let fn of targetMod.functions) {
          if (!fnEnv.has(fn.name)) {
            fnEnv.set(fn.name, fn);
          }
        }
      }
      fnEnvByMod.set(modId, fnEnv);
    }

    // Second pass: compile every class with its full inherited ancestor chain
    for (let [modId, parsed] of parsedByRel.entries()) {
      if (parsed.classes.length === 0) continue;
      let fnEnv = fnEnvByMod.get(modId)!;

      for (let cls of parsed.classes) {
        let ancestors = resolveClassAncestors(
          modId,
          cls,
          parsedByRel,
          fnEnvByMod,
        );
        let ancestorHash = ancestors
          .map(
            (a) => `${a.mod.moduleId}#${a.cls.className}:${a.mod.schemaHash}`,
          )
          .join('|');
        let key = `${realmUrl}${modId}#${cls.className}`;
        let cacheKey = `${key}:${parsed.schemaHash}:${ancestorHash}:${fnEnv.size}`;
        let compiled = this.classCache.get(cacheKey);
        if (!compiled) {
          compiled = compileClassSchema(parsed, cls, fnEnv, ancestors);
          this.classCache.set(cacheKey, compiled);
        }
        schemas.set(key, compiled);
        // Also register module-relative shorthand key for local adoptsFrom
        schemas.set(`${modId}#${cls.className}`, compiled);
      }
    }

    return { schemas, changedModules, unchangedModules };
  }

  /**
   * Evaluates pure defaults + `computeVia` BXL formulas for one card document,
   * using pre-fetched linked card docs for any `linkDependencies`.
   */
  evaluateCardDocument(
    schema: CompiledClassSchema,
    rawCard: Record<string, unknown>,
    linkedDocs: Map<string, Record<string, unknown>>,
    _realmUrl: string,
    cardUrl: string,
  ): {
    searchDoc: Record<string, unknown>;
    relationshipDeps: string[];
  } {
    let data = (rawCard.data ?? {}) as Record<string, unknown>;
    let attrs = { ...((data.attributes ?? {}) as Record<string, unknown>) };
    let rels = (data.relationships ?? {}) as Record<string, any>;

    let doc: Record<string, unknown> = {
      id: cardUrl,
      ...attrs,
    };

    let relationshipDeps: string[] = [];

    // Resolve linksTo / linksToMany from relationships into doc (using pre-fetched targets)
    for (let [relKey, relVal] of Object.entries(rels)) {
      let selfLink = relVal?.links?.self;
      if (typeof selfLink === 'string' && selfLink.length > 0) {
        let absTarget = selfLink.startsWith('http')
          ? selfLink.replace(/\.json$/, '')
          : new URL(selfLink, cardUrl).href.replace(/\.json$/, '');
        relationshipDeps.push(absTarget);
        let targetDoc = linkedDocs.get(absTarget);
        if (targetDoc) {
          doc[relKey] = { id: absTarget, ...targetDoc };
        } else {
          doc[relKey] = { id: absTarget };
        }
      }
    }

    // 1. Hydrate pure `=` defaults for absent fields
    for (let def of schema.defaults) {
      if (doc[def.name] !== undefined && doc[def.name] !== null) continue;
      if (def.literalValue !== undefined) {
        doc[def.name] =
          typeof def.literalValue === 'object' && def.literalValue !== null
            ? structuredClone(def.literalValue)
            : def.literalValue;
      } else if (def.prepared) {
        let res = def.prepared.run(doc);
        doc[def.name] = res.outputs[0] ?? null;
      }
    }

    // 2. Evaluate topologically sorted `computeVia` formulas via real `@cardstack/bxl`
    for (let comp of schema.computedFields) {
      let res = comp.prepared.run(doc, {
        runtimeLimits: { maxSteps: 50_000 },
      });
      doc[comp.name] = res.outputs[0] ?? null;
    }

    // Populate Boxel search metadata fields (`_cardType`, `_title`)
    doc._cardType = schema.className;
    if (doc._title === undefined) {
      doc._title = doc.cardTitle ?? doc.title ?? doc.name ?? doc.sku ?? cardUrl;
    }

    return { searchDoc: doc, relationshipDeps };
  }

  /**
   * Bulk-upserts a batch of evaluated cards into Postgres `boxel_index` using a
   * single parameterized `UNNEST(...)` statement per batch (triggers automatically
   * maintain `card_meta`, `boxel_index_values`, `card_links`, and `card_field_types`).
   */
  async upsertBatchPostgres(
    client: Pool | PoolClient,
    records: IndexedCardRecord[],
    generation = 1,
  ): Promise<void> {
    if (records.length === 0) return;

    let urls: string[] = new Array(records.length);
    let fileAliases: string[] = new Array(records.length);
    let realmUrls: string[] = new Array(records.length);
    let typesJson: string[] = new Array(records.length);
    let displayNamesJson: string[] = new Array(records.length);
    let searchDocsJson: string[] = new Array(records.length);
    let relDepsJson: string[] = new Array(records.length);
    let hashes: string[] = new Array(records.length);
    let lastMods: number[] = new Array(records.length);
    let createdAts: number[] = new Array(records.length);

    for (let i = 0; i < records.length; i++) {
      let r = records[i];
      urls[i] = r.url;
      fileAliases[i] = r.fileAlias;
      realmUrls[i] = r.realmUrl;
      typesJson[i] = JSON.stringify(r.types);
      displayNamesJson[i] = JSON.stringify(r.displayNames);
      searchDocsJson[i] = JSON.stringify(r.searchDoc);
      relDepsJson[i] = JSON.stringify(r.relationshipDeps);
      hashes[i] = r.sourceContentHash;
      lastMods[i] = r.lastModified;
      createdAts[i] = r.resourceCreatedAt;
    }

    await client.query(
      `
      INSERT INTO boxel_index (
        url,
        file_alias,
        realm_url,
        type,
        types,
        display_names,
        search_doc,
        relationship_deps,
        source_content_hash,
        last_modified,
        resource_created_at,
        indexed_at,
        is_deleted,
        has_error,
        generation
      )
      SELECT
        u.url,
        u.file_alias,
        u.realm_url,
        'instance',
        u.types_json::jsonb,
        u.display_names_json::jsonb,
        u.search_doc_json::jsonb,
        u.rel_deps_json::jsonb,
        u.source_content_hash,
        u.last_modified,
        u.resource_created_at,
        $11::bigint,
        FALSE,
        FALSE,
        $12::integer
      FROM UNNEST(
        $1::text[],
        $2::text[],
        $3::text[],
        $4::text[],
        $5::text[],
        $6::text[],
        $7::text[],
        $8::text[],
        $9::bigint[],
        $10::bigint[]
      ) AS u(
        url,
        file_alias,
        realm_url,
        types_json,
        display_names_json,
        search_doc_json,
        rel_deps_json,
        source_content_hash,
        last_modified,
        resource_created_at
      )
      ON CONFLICT (url, realm_url, type) DO UPDATE SET
        file_alias = EXCLUDED.file_alias,
        types = EXCLUDED.types,
        display_names = EXCLUDED.display_names,
        search_doc = EXCLUDED.search_doc,
        relationship_deps = EXCLUDED.relationship_deps,
        source_content_hash = EXCLUDED.source_content_hash,
        last_modified = EXCLUDED.last_modified,
        resource_created_at = EXCLUDED.resource_created_at,
        indexed_at = EXCLUDED.indexed_at,
        is_deleted = FALSE,
        has_error = FALSE,
        generation = EXCLUDED.generation
      `,
      [
        urls,
        fileAliases,
        realmUrls,
        typesJson,
        displayNamesJson,
        searchDocsJson,
        relDepsJson,
        hashes,
        lastMods,
        createdAts,
        Date.now(),
        generation,
      ],
    );
  }

  /**
   * Full zero-Chromium cold index of a realm directory into PostgreSQL.
   * Two-pass link-aware ordering: indexes dependency targets (cards without
   * linkDependencies) first so cross-link `computeVia` cards resolve linked
   * fields directly from an in-memory map with zero extra DB round-trips.
   */
  async indexRealmFromScratch(
    realmDir: string,
    realmUrl: string,
    pool: Pool,
    opts: { batchSize?: number; readConcurrency?: number } = {},
  ): Promise<SchemaIndexStats> {
    let batchSize = opts.batchSize ?? 1000;
    let readConcurrency = opts.readConcurrency ?? 64;
    let tTotal0 = performance.now();

    // 1. Static `<schema>` compile (zero JS import)
    let tSchema0 = performance.now();
    let { schemas } = await this.compileRealmSchemas(realmDir, realmUrl);
    let schemaCompileMs = performance.now() - tSchema0;

    // 2. Discover `.json` card instances
    let jsonFiles = await this.walkFiles(realmDir, '.json');

    // 3. Read & parse JSON cards in bounded concurrent waves
    let tDisk0 = performance.now();
    let parsedCards: Array<{
      url: string;
      fileAlias: string;
      schema: CompiledClassSchema;
      raw: Record<string, unknown>;
      hash: string;
      mtime: number;
    }> = [];

    for (let i = 0; i < jsonFiles.length; i += readConcurrency) {
      let chunk = jsonFiles.slice(i, i + readConcurrency);
      let loaded = await Promise.all(
        chunk.map(async (absPath) => {
          let rawText = await fs.readFile(absPath, 'utf8');
          let raw = JSON.parse(rawText) as Record<string, unknown>;
          let adopts = (raw.data as any)?.meta?.adoptsFrom as
            | { module?: string; name?: string }
            | undefined;
          if (!adopts?.module || !adopts?.name) return null;
          let rel = path.relative(realmDir, absPath).split(path.sep).join('/');
          let modRel = path.posix
            .normalize(path.posix.join(path.posix.dirname(rel), adopts.module))
            .replace(/\.gts$/, '');
          let schema = schemas.get(`${modRel}#${adopts.name}`);
          if (!schema) return null;
          let url = `${realmUrl}${rel.replace(/\.json$/, '')}`;
          let hash = createHash('sha1').update(rawText).digest('hex');
          return {
            url,
            fileAlias: `${realmUrl}${rel}`,
            schema,
            raw,
            hash,
            mtime: Math.floor(Date.now() / 1000),
          };
        }),
      );
      for (let item of loaded) {
        if (item) parsedCards.push(item);
      }
    }
    let diskReadMs = performance.now() - tDisk0;

    // Partition into dependency-free cards first, then cards with linkDependencies
    let baseCards = parsedCards.filter(
      (c) => c.schema.allLinkDependencies.length === 0,
    );
    let linkedCards = parsedCards.filter(
      (c) => c.schema.allLinkDependencies.length > 0,
    );

    let linkedDocs = new Map<string, Record<string, unknown>>();
    let records: IndexedCardRecord[] = [];

    let tBxl0 = performance.now();
    for (let card of [...baseCards, ...linkedCards]) {
      let { searchDoc, relationshipDeps } = this.evaluateCardDocument(
        card.schema,
        card.raw,
        linkedDocs,
        realmUrl,
        card.url,
      );
      // Cache evaluated doc for downstream linked cards
      linkedDocs.set(card.url, searchDoc);
      let primaryType = `${realmUrl}${card.schema.moduleId}/${card.schema.className}`;
      records.push({
        url: card.url,
        fileAlias: card.fileAlias,
        realmUrl,
        types: [primaryType, 'https://cardstack.com/base/card-api/CardDef'],
        displayNames: [card.schema.className, 'Card'],
        searchDoc,
        relationshipDeps,
        sourceContentHash: card.hash,
        lastModified: card.mtime,
        resourceCreatedAt: card.mtime,
      });
    }
    let bxlEvalMs = performance.now() - tBxl0;

    // 4. Bulk-upsert into Postgres in batches
    let tPg0 = performance.now();
    let client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < records.length; i += batchSize) {
        await this.upsertBatchPostgres(
          client,
          records.slice(i, i + batchSize),
          1,
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    let pgWriteMs = performance.now() - tPg0;

    let totalMs = performance.now() - tTotal0;
    return {
      totalFiles: jsonFiles.length,
      cardsIndexed: records.length,
      schemaCompileMs,
      diskReadMs,
      bxlEvalMs,
      pgWriteMs,
      totalMs,
      cardsPerSec: Math.round((records.length / totalMs) * 1000),
    };
  }

  /**
   * Incremental single-field recompute when ONE `computeVia` formula changes:
   * reads only `(url, search_doc)` for cards of that `primary_type`, recomputes
   * ONLY the changed formula(s) in Node BXL, and bulk-updates `boxel_index.search_doc`.
   */
  async recomputeFieldForType(
    pool: Pool,
    realmUrl: string,
    primaryType: string,
    schema: CompiledClassSchema,
    changedFieldName: string,
    batchSize = 2000,
  ): Promise<{
    updatedCards: number;
    evalMs: number;
    pgMs: number;
    totalMs: number;
  }> {
    let t0 = performance.now();
    let targetComp = schema.computedFields.find(
      (c) => c.name === changedFieldName,
    );
    if (!targetComp) {
      throw new Error(
        `Computed field "${changedFieldName}" not found on ${schema.className}`,
      );
    }

    let { rows } = await pool.query<{
      url: string;
      search_doc: Record<string, unknown>;
    }>(
      `SELECT url, search_doc FROM boxel_index
       WHERE realm_url = $1 AND type = 'instance' AND is_deleted IS NOT TRUE
         AND types ->> 0 = $2`,
      [realmUrl, primaryType],
    );

    let tEval0 = performance.now();
    let urls: string[] = new Array(rows.length);
    let updatedDocs: string[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      let doc = rows[i].search_doc;
      let res = targetComp.prepared.run(doc, {
        runtimeLimits: { maxSteps: 50_000 },
      });
      doc[changedFieldName] = res.outputs[0] ?? null;
      urls[i] = rows[i].url;
      updatedDocs[i] = JSON.stringify(doc);
    }
    let evalMs = performance.now() - tEval0;

    let tPg0 = performance.now();
    let client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < urls.length; i += batchSize) {
        await client.query(
          `UPDATE boxel_index AS bi
           SET search_doc = u.doc::jsonb, generation = bi.generation + 1
           FROM UNNEST($1::text[], $2::text[]) AS u(url, doc)
           WHERE bi.realm_url = $3 AND bi.type = 'instance' AND bi.url = u.url`,
          [
            urls.slice(i, i + batchSize),
            updatedDocs.slice(i, i + batchSize),
            realmUrl,
          ],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    let pgMs = performance.now() - tPg0;

    return {
      updatedCards: rows.length,
      evalMs,
      pgMs,
      totalMs: performance.now() - t0,
    };
  }

  private async walkFiles(
    dir: string,
    ext: string,
    out: string[] = [],
  ): Promise<string[]> {
    let entries = await fs.readdir(dir, { withFileTypes: true });
    for (let entry of entries) {
      let full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await this.walkFiles(full, ext, out);
      } else if (entry.isFile() && entry.name.endsWith(ext)) {
        out.push(full);
      }
    }
    return out;
  }
}
