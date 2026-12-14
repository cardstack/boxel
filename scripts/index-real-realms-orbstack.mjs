#!/usr/bin/env node
/* global console, process, Buffer, URL, performance */
// Zero-Chromium BXL & Static-Schema Indexer for the 4 real sample realms
// (OnTube, Objectiv, Updraft, Chorus) into local OrbStack Postgres (`boxel-pg`).
//
// - Statically parses `.gts` inheritance chains + `<schema>` blocks (zero Chromium, zero JS eval).
// - Bulk-upserts all `.json` cards into `boxel_index` (triggering `card_meta`,
//   `boxel_index_values`, `card_links`, and `card_field_types`).
// - Bulk-loads all `.vectors.jsonl` sidecars directly into `card_embeddings`.

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execSync } from 'node:child_process';
import pg from '../packages/postgres/node_modules/pg/esm/index.mjs';
import {
  parseEsmImports,
  parseModuleSchema,
  compileClassSchema,
  resolveClassAncestors,
} from '../packages/runtime-common/schema-compiler/index.ts';

const DB_NAME = process.env.PGDATABASE || 'boxel_schema_orb_demo';
const REALM_ORIGIN = (
  process.env.REALM_ORIGIN || 'http://localhost:4201'
).replace(/\/$/, '');
const SRC_ROOT =
  process.env.STUDIO_ORB_SOURCE_ROOT ||
  path.resolve(
    import.meta.dirname,
    '../packages/realm-server/realms/studio-orb-cached',
  );

const REALMS = [
  { rel: 'developer/ontube', dir: path.join(SRC_ROOT, 'developer/ontube') },
  { rel: 'user/objectiv', dir: path.join(SRC_ROOT, 'user/objectiv') },
  { rel: 'developer/updraft', dir: path.join(SRC_ROOT, 'developer/updraft') },
  { rel: 'developer/chorus', dir: path.join(SRC_ROOT, 'developer/chorus') },
];

async function walk(dir, out = []) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (let e of entries) {
    let full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      await walk(full, out);
    } else if (e.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Statically extracts class declarations (`export class Foo extends Bar`) and
 * ESM imports across all `.gts` files in a realm so every card receives its
 * exact polymorphic `types` chain without executing module JS or Chromium.
 */
async function buildStaticTypeGraph(realmDir, realmUrl, gtsFiles) {
  let classInfo = new Map(); // key: `${modId}#${className}` -> { modId, className, displayName, parentKey, compiledSchema }
  let parsedModules = new Map();

  for (let abs of gtsFiles) {
    let rel = path.relative(realmDir, abs).split(path.sep).join('/');
    let modId = rel.replace(/\.gts$/, '');
    let src = await fs.readFile(abs, 'utf8');
    let imports = parseEsmImports(src);
    let importMap = new Map(imports.map((i) => [i.localName, i]));

    // Parse any `<schema>` blocks if present
    let parsedSchema = null;
    if (src.includes('<schema>')) {
      try {
        parsedSchema = parseModuleSchema(modId, src);
        parsedModules.set(modId, parsedSchema);
      } catch {
        // Non-conforming draft block; fall back to static class graph
      }
    }

    let classRe =
      /export\s+class\s+([A-Za-z_][A-Za-z0-9_]*)\s+extends\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g;
    let m;
    while ((m = classRe.exec(src)) !== null) {
      let className = m[1];
      let baseLocal = m[2];
      let after = src.slice(m.index, m.index + 600);
      let dnMatch = after.match(/static\s+displayName\s*=\s*['"]([^'"]+)['"]/);
      let displayName = dnMatch ? dnMatch[1] : className;

      let parentKey = null;
      if (baseLocal === 'CardDef') {
        parentKey = 'https://cardstack.com/base/card-api/CardDef';
      } else if (baseLocal === 'FieldDef') {
        parentKey = 'https://cardstack.com/base/card-api/FieldDef';
      } else if (importMap.has(baseLocal)) {
        let imp = importMap.get(baseLocal);
        if (imp.specifier.startsWith('.')) {
          let targetMod = path.posix
            .normalize(
              path.posix.join(path.posix.dirname(modId), imp.specifier),
            )
            .replace(/\.gts$/, '');
          let expName =
            imp.importedName === 'default' ? baseLocal : imp.importedName;
          parentKey = `${targetMod}#${expName}`;
        } else if (imp.specifier.startsWith('https://')) {
          let clean = imp.specifier.replace(/\.gts$/, '');
          parentKey = `${clean}/${imp.importedName === 'default' ? 'default' : imp.importedName}`;
        } else if (
          imp.specifier.startsWith('https://cardstack.com/base/') ||
          imp.specifier.startsWith('@cardstack/base/')
        ) {
          let baseMod = imp.specifier
            .replace(/^@cardstack\/base\//, 'https://cardstack.com/base/')
            .replace(/\.gts$/, '');
          parentKey = `${baseMod}/${imp.importedName === 'default' ? 'default' : imp.importedName}`;
        }
      } else {
        // Same-module superclass
        parentKey = `${modId}#${baseLocal}`;
      }

      classInfo.set(`${modId}#${className}`, {
        modId,
        className,
        displayName,
        parentKey,
        compiledSchema: null,
      });
    }
  }

  // Pass 2: compile `<schema>` classes with their full inherited ancestor chain
  let fnEnvByMod = new Map();
  for (let [modId, parsed] of parsedModules.entries()) {
    let fnEnv = new Map(parsed.functions.map((f) => [f.name, f]));
    for (let imp of parsed.imports) {
      if (!imp.specifier.startsWith('.')) continue;
      let resolvedRel = path.posix
        .normalize(path.posix.join(path.posix.dirname(modId), imp.specifier))
        .replace(/\.gts$/, '');
      let targetMod = parsedModules.get(resolvedRel);
      if (!targetMod) continue;
      for (let fn of targetMod.functions) {
        if (fn.exported && fn.name === imp.importedName) {
          fnEnv.set(imp.localName, fn);
        }
      }
      for (let fn of targetMod.functions) {
        if (!fnEnv.has(fn.name)) {
          fnEnv.set(fn.name, fn);
        }
      }
    }
    fnEnvByMod.set(modId, fnEnv);
  }

  for (let [modId, parsed] of parsedModules.entries()) {
    let fnEnv = fnEnvByMod.get(modId);
    for (let clsSchema of parsed.classes) {
      let entry = classInfo.get(`${modId}#${clsSchema.className}`);
      if (!entry) continue;
      try {
        let ancestors = resolveClassAncestors(
          modId,
          clsSchema,
          parsedModules,
          fnEnvByMod,
        );
        entry.compiledSchema = compileClassSchema(
          parsed,
          clsSchema,
          fnEnv,
          ancestors,
        );
      } catch {
        // Keep static graph if expression references unresolved external helper
      }
    }
  }

  function resolveTypes(modRel, name) {
    let types = [];
    let displayNames = [];
    let visited = new Set();
    let cur = `${modRel}#${name}`;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      if (cur.startsWith('https://')) {
        types.push(cur);
        displayNames.push(cur.split('/').pop());
        if (cur !== 'https://cardstack.com/base/card-api/CardDef') {
          types.push('https://cardstack.com/base/card-api/CardDef');
          displayNames.push('Card');
        }
        break;
      }
      let info = classInfo.get(cur);
      if (!info) {
        let [mPath, cName] = cur.split('#');
        types.push(`${realmUrl}${mPath}/${cName}`);
        displayNames.push(cName);
        types.push('https://cardstack.com/base/card-api/CardDef');
        displayNames.push('Card');
        break;
      }
      types.push(`${realmUrl}${info.modId}/${info.className}`);
      displayNames.push(info.displayName);
      cur = info.parentKey;
    }
    return { types, displayNames, info: classInfo.get(`${modRel}#${name}`) };
  }

  return { resolveTypes, classInfo };
}

function decodeSidecarValues(line) {
  if (!line || typeof line.values !== 'string' || !line.field) return null;
  let buf = Buffer.from(line.values, 'base64');
  let encoding = line.encoding ?? 'float32';
  if (encoding === 'int8') {
    let scale =
      typeof line.scale === 'number' && Number.isFinite(line.scale)
        ? line.scale
        : 1;
    let out = new Array(buf.length);
    for (let i = 0; i < buf.length; i++) {
      let signed = buf[i] > 127 ? buf[i] - 256 : buf[i];
      out[i] = Number((signed * scale).toPrecision(7));
    }
    return out;
  }
  if (encoding === 'float32' && buf.length >= 4 && buf.length % 4 === 0) {
    let dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let n = buf.length / 4;
    let out = new Array(n);
    for (let i = 0; i < n; i++) {
      out[i] = Number(dv.getFloat32(i * 4, true).toPrecision(7));
    }
    return out;
  }
  return null;
}

function resolveRelUrl(selfLink, cardUrl) {
  if (selfLink.startsWith('http://') || selfLink.startsWith('https://')) {
    return selfLink.replace(/\.json$/, '');
  }
  try {
    return new URL(selfLink, cardUrl).href.replace(/\.json$/, '');
  } catch {
    return selfLink.replace(/\.json$/, '');
  }
}

function safeJson(val) {
  return JSON.stringify(val, (_k, v) =>
    typeof v === 'string' ? v.toWellFormed().replaceAll('\u0000', '') : v,
  );
}

async function flushCards(client, batch, nowMs) {
  if (batch.length === 0) return;
  let n = batch.length;
  let urls = new Array(n);
  let aliases = new Array(n);
  let realms = new Array(n);
  let typesArr = new Array(n);
  let dnsArr = new Array(n);
  let docsArr = new Array(n);
  let depsArr = new Array(n);
  let hashes = new Array(n);
  let mtimes = new Array(n);

  for (let i = 0; i < n; i++) {
    let r = batch[i];
    urls[i] = r.url;
    aliases[i] = r.fileAlias;
    realms[i] = r.realmUrl;
    typesArr[i] = safeJson(r.types);
    dnsArr[i] = safeJson(r.displayNames);
    docsArr[i] = safeJson(r.searchDoc);
    depsArr[i] = safeJson(r.relationshipDeps);
    hashes[i] = r.hash;
    mtimes[i] = r.mtime;
  }

  await client.query(
    `INSERT INTO boxel_index (
       url, file_alias, realm_url, type, types, display_names,
       search_doc, relationship_deps, source_content_hash,
       last_modified, resource_created_at, indexed_at, is_deleted, has_error, generation
     )
     SELECT
       u.url, u.alias, u.realm, 'instance',
       u.types::jsonb, u.dns::jsonb, u.doc::jsonb, u.deps::jsonb,
       u.hash, u.mtime, u.mtime, $10::bigint, FALSE, FALSE, 1
     FROM UNNEST(
       $1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
       $6::text[], $7::text[], $8::text[], $9::bigint[]
     ) AS u(url, alias, realm, types, dns, doc, deps, hash, mtime)
     ON CONFLICT (url, realm_url, type) DO UPDATE SET
       file_alias = EXCLUDED.file_alias,
       types = EXCLUDED.types,
       display_names = EXCLUDED.display_names,
       search_doc = EXCLUDED.search_doc,
       relationship_deps = EXCLUDED.relationship_deps,
       source_content_hash = EXCLUDED.source_content_hash,
       last_modified = EXCLUDED.last_modified,
       indexed_at = EXCLUDED.indexed_at,
       is_deleted = FALSE,
       has_error = FALSE,
       generation = EXCLUDED.generation`,
    [
      urls,
      aliases,
      realms,
      typesArr,
      dnsArr,
      docsArr,
      depsArr,
      hashes,
      mtimes,
      nowMs,
    ],
  );
}

async function flushEmbeddings(client, batch) {
  if (batch.length === 0) return;
  let params = [];
  let tuples = [];
  for (let r of batch) {
    let base = params.length;
    params.push(
      r.realmUrl,
      r.cardUrl,
      r.fieldPath,
      r.model,
      r.vec.length,
      r.vec,
    );
    tuples.push(
      `($${base + 1}, $${base + 2}, 'instance', $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}::double precision[])`,
    );
  }
  await client.query(
    `INSERT INTO card_embeddings (realm_url, url, type, field_path, model, dims, vec)
     VALUES ${tuples.join(',')}
     ON CONFLICT (realm_url, url, type, field_path, model) DO UPDATE SET
       dims = EXCLUDED.dims,
       vec = EXCLUDED.vec`,
    params,
  );
}

async function indexOneRealm(pool, { rel, dir }) {
  let realmUrl = `${REALM_ORIGIN}/${rel}/`;
  let t0 = performance.now();

  let allFiles = await walk(dir);
  let gtsFiles = allFiles.filter((f) => f.endsWith('.gts'));
  let jsonFiles = allFiles.filter(
    (f) => f.endsWith('.json') && !f.endsWith('/.realm.json'),
  );
  let vecFiles = allFiles.filter((f) => f.endsWith('.vectors.jsonl'));

  let tSchema0 = performance.now();
  let { resolveTypes, classInfo } = await buildStaticTypeGraph(
    dir,
    realmUrl,
    gtsFiles,
  );
  let schemaMs = performance.now() - tSchema0;

  // Read & build card records in concurrent waves, flushing every 1000 rows
  let client = await pool.connect();
  let cardsIndexed = 0;
  let vectorsIndexed = 0;
  let tCards0 = performance.now();
  let nowMs = Date.now();
  let nowSec = Math.floor(nowMs / 1000);

  try {
    await client.query('BEGIN');
    let cardBatch = [];

    for (let i = 0; i < jsonFiles.length; i += 128) {
      let chunk = jsonFiles.slice(i, i + 128);
      let loaded = await Promise.all(
        chunk.map(async (abs) => {
          let text = await fs.readFile(abs, 'utf8');
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch {
            return null;
          }
          let data = parsed?.data;
          if (!data || data.type !== 'card') return null;
          let adopts = data.meta?.adoptsFrom;
          if (!adopts?.module || !adopts?.name) return null;

          let relPath = path.relative(dir, abs).split(path.sep).join('/');
          let cardUrl = `${realmUrl}${relPath.replace(/\.json$/, '')}`;
          let modRel = adopts.module.startsWith('http')
            ? adopts.module
            : path.posix
                .normalize(
                  path.posix.join(path.posix.dirname(relPath), adopts.module),
                )
                .replace(/\.gts$/, '');

          let { types, displayNames, info } = resolveTypes(modRel, adopts.name);
          let attrs = { ...(data.attributes ?? {}) };
          let rels = data.relationships ?? {};
          let relDeps = [];

          // Populate relationship IDs into search_doc
          for (let [rk, rv] of Object.entries(rels)) {
            let dotIdx = rk.indexOf('.');
            let selfLink = rv?.links?.self;
            if (typeof selfLink !== 'string' || !selfLink) continue;
            let targetUrl = resolveRelUrl(selfLink, cardUrl);
            relDeps.push(targetUrl);
            if (dotIdx > 0) {
              let baseField = rk.slice(0, dotIdx);
              if (!Array.isArray(attrs[baseField])) attrs[baseField] = [];
              attrs[baseField].push({ id: targetUrl });
            } else {
              attrs[rk] = { id: targetUrl };
            }
          }

          let searchDoc = {
            id: cardUrl,
            ...attrs,
            _cardType: displayNames[0] ?? adopts.name,
            _title:
              attrs.cardTitle ??
              attrs.title ??
              attrs.name ??
              attrs.sku ??
              relPath.replace(/\.json$/, ''),
          };

          // Evaluate any `<schema>` BXL computeVia fields if compiled
          if (info?.compiledSchema) {
            for (let comp of info.compiledSchema.computedFields) {
              try {
                let res = comp.prepared.run(searchDoc, {
                  runtimeLimits: { maxSteps: 50_000 },
                });
                searchDoc[comp.name] = res.outputs[0] ?? null;
              } catch {
                // Keep static attributes
              }
            }
          }

          return {
            url: cardUrl,
            fileAlias: `${realmUrl}${relPath}`,
            realmUrl,
            types,
            displayNames,
            searchDoc,
            relationshipDeps: Array.from(new Set(relDeps)),
            hash: createHash('sha1').update(text).digest('hex'),
            mtime: nowSec,
          };
        }),
      );

      for (let item of loaded) {
        if (!item) continue;
        cardBatch.push(item);
        cardsIndexed++;
        if (cardBatch.length >= 1000) {
          await flushCards(client, cardBatch, nowMs);
          cardBatch = [];
        }
      }
    }
    await flushCards(client, cardBatch, nowMs);

    // Second pass: embed searchable `linksTo` target scalar fields into
    // `search_doc.<field>` so nested facet/filter paths like `brand.name` and
    // `category.name` resolve without Chromium serialization.
    let searchableLinkFields = new Set();
    for (let info of classInfo.values()) {
      for (let f of info.compiledSchema?.fields ?? []) {
        if (f.kind === 'linksTo' && f.searchable) {
          searchableLinkFields.add(f.name);
        }
      }
    }
    for (let linkField of searchableLinkFields) {
      await client.query(
        `WITH enriched AS (
           SELECT
             p.url,
             jsonb_strip_nulls(jsonb_build_object(
               'id', t.url,
               'name', t.search_doc->'name',
               'title', t.search_doc->'title',
               '_title', t.search_doc->'_title',
               'slug', t.search_doc->'slug'
             )) AS target_doc
           FROM boxel_index AS p
           JOIN boxel_index AS t
             ON t.realm_url = p.realm_url
             AND t.type = 'instance'
             AND NOT t.is_deleted
             AND t.url = (p.search_doc->$2->>'id')
           WHERE p.realm_url = $1
             AND p.type = 'instance'
             AND NOT p.is_deleted
             AND p.search_doc ? $2
         )
         UPDATE boxel_index AS p
         SET search_doc = p.search_doc || jsonb_build_object($2::text, e.target_doc)
         FROM enriched AS e
         WHERE p.realm_url = $1
           AND p.type = 'instance'
           AND p.url = e.url`,
        [realmUrl, linkField],
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  let cardsMs = performance.now() - tCards0;

  // Bulk-load `.vectors.jsonl` sidecars directly into `card_embeddings`
  let tVec0 = performance.now();
  if (vecFiles.length > 0) {
    let vClient = await pool.connect();
    try {
      await vClient.query('BEGIN');
      let vBatch = [];
      for (let i = 0; i < vecFiles.length; i += 128) {
        let chunk = vecFiles.slice(i, i + 128);
        let texts = await Promise.all(chunk.map((f) => fs.readFile(f, 'utf8')));
        for (let k = 0; k < chunk.length; k++) {
          let relPath = path.relative(dir, chunk[k]).split(path.sep).join('/');
          let cardUrl = `${realmUrl}${relPath.slice(0, -'.vectors.jsonl'.length)}`;
          for (let line of texts[k].split('\n')) {
            let trimmed = line.trim();
            if (!trimmed) continue;
            let obj;
            try {
              obj = JSON.parse(trimmed);
            } catch {
              continue;
            }
            let vec = decodeSidecarValues(obj);
            if (!vec || vec.length === 0) continue;
            let fieldPath = obj.item ? `${obj.field}[${obj.item}]` : obj.field;
            let model =
              typeof obj.model === 'string' && obj.model.length > 0
                ? obj.model
                : typeof obj.space === 'string' && obj.space.length > 0
                  ? obj.space
                  : 'default';
            vBatch.push({ realmUrl, cardUrl, fieldPath, model, vec });
            vectorsIndexed++;
            if (vBatch.length >= 250) {
              await flushEmbeddings(vClient, vBatch);
              vBatch = [];
            }
          }
        }
      }
      await flushEmbeddings(vClient, vBatch);
      await vClient.query('COMMIT');
    } catch (err) {
      await vClient.query('ROLLBACK');
      throw err;
    } finally {
      vClient.release();
    }
  }
  let vecMs = performance.now() - tVec0;
  let totalMs = performance.now() - t0;

  console.log(
    `[${rel}] ${cardsIndexed.toLocaleString()} cards + ${vectorsIndexed.toLocaleString()} vectors in ${(totalMs / 1000).toFixed(2)}s ` +
      `(schema=${schemaMs.toFixed(0)}ms, cards+triggers=${(cardsMs / 1000).toFixed(2)}s [${Math.round((cardsIndexed / cardsMs) * 1000).toLocaleString()} cards/s], vectors=${(vecMs / 1000).toFixed(2)}s)`,
  );
  return { rel, cardsIndexed, vectorsIndexed, totalMs };
}

async function main() {
  const onlyArg = process.argv.find((a) => a.startsWith('--only='));
  const onlySet = onlyArg
    ? new Set(
        onlyArg
          .slice('--only='.length)
          .split(',')
          .map((s) => s.trim()),
      )
    : null;
  const targetRealms = onlySet
    ? REALMS.filter(
        (r) => onlySet.has(r.rel) || onlySet.has(r.rel.split('/').pop()),
      )
    : REALMS;

  if (!onlySet) {
    console.log(
      `=== Provisioning OrbStack Postgres DB "${DB_NAME}" with all Query 2.2 LOGGED migrations ===`,
    );
    execSync(
      `docker exec boxel-pg dropdb --if-exists -U postgres -w ${DB_NAME}`,
      { stdio: 'ignore' },
    );
    execSync(`docker exec boxel-pg createdb -U postgres -w ${DB_NAME}`, {
      stdio: 'inherit',
    });
    execSync(
      `PGHOST=localhost PGPORT=5435 PGDATABASE=${DB_NAME} PGUSER=postgres PGPASSWORD=postgres ./scripts/migrate-local.sh`,
      { cwd: path.resolve('packages/postgres'), stdio: 'ignore' },
    );
  }

  const pool = new pg.Pool({
    host: 'localhost',
    port: 5435,
    database: DB_NAME,
    user: 'postgres',
    password: 'postgres',
    max: 8,
  });

  let tAll0 = performance.now();
  let totalCards = 0;
  let totalVecs = 0;
  try {
    for (let r of targetRealms) {
      let res = await indexOneRealm(pool, r);
      totalCards += res.cardsIndexed;
      totalVecs += res.vectorsIndexed;
    }

    let summary = await pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM boxel_index WHERE type = 'instance') AS boxel_index_rows,
        (SELECT COUNT(*)::int FROM card_meta WHERE type = 'instance' AND is_deleted = FALSE) AS card_meta_rows,
        (SELECT COUNT(*)::int FROM boxel_index_values) AS biv_rows,
        (SELECT COUNT(*)::int FROM card_links) AS card_links_rows,
        (SELECT COUNT(*)::int FROM card_embeddings) AS card_embeddings_rows
    `);
    let totalSec = (performance.now() - tAll0) / 1000;
    console.log(
      `\n=== ALL 4 REAL REALMS INDEXED IN ${totalSec.toFixed(2)}s (${totalCards.toLocaleString()} cards + ${totalVecs.toLocaleString()} vectors) ===`,
    );
    console.table(summary.rows);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
