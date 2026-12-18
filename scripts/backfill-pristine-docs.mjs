/* global console, process, URL */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pg = require('../packages/realm-server/node_modules/pg');

const REALMS_ROOT =
  process.env.SCHEMA_ORB_DEMO_ROOT ||
  path.resolve(
    import.meta.dirname,
    '../packages/realm-server/realms/schema-orb-demo',
  );
const REALMS = [
  { rel: 'user/objectiv', realmUrl: 'https://localhost:4201/user/objectiv/' },
  {
    rel: 'developer/chorus',
    realmUrl: 'https://localhost:4201/developer/chorus/',
  },
  {
    rel: 'developer/updraft',
    realmUrl: 'https://localhost:4201/developer/updraft/',
  },
  {
    rel: 'developer/ontube',
    realmUrl: 'https://localhost:4201/developer/ontube/',
  },
];

function sanitizeJson(obj) {
  return JSON.parse(
    JSON.stringify(obj, (_k, v) =>
      typeof v === 'string' ? v.toWellFormed().replaceAll('\u0000', '') : v,
    ),
  );
}

function resolveRel(ref, baseCardUrl) {
  if (typeof ref !== 'string') return ref;
  if (
    ref.startsWith('http://') ||
    ref.startsWith('https://') ||
    ref.startsWith('@')
  ) {
    return ref;
  }
  try {
    return new URL(ref, baseCardUrl).href;
  } catch {
    return ref;
  }
}

function walkJsonFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsonFiles(full, out);
    } else if (
      entry.isFile() &&
      entry.name.endsWith('.json') &&
      !entry.name.endsWith('.vec.json')
    ) {
      out.push(full);
    }
  }
  return out;
}

const pool = new pg.Pool({
  host: 'localhost',
  port: 5435,
  user: 'postgres',
  password: 'postgres',
  database: 'boxel_schema_orb_demo',
});

async function main() {
  const filterRealm = process.argv[2];
  for (const r of REALMS) {
    if (filterRealm && !r.rel.includes(filterRealm)) continue;
    const dir = path.join(REALMS_ROOT, r.rel);
    const files = walkJsonFiles(dir);
    console.log(`[${r.rel}] scanning ${files.length} json files...`);
    const t0 = Date.now();
    let updated = 0;
    const BATCH = 1000;
    let urls = [];
    let docs = [];

    const flush = async () => {
      if (urls.length === 0) return;
      await pool.query(
        `UPDATE boxel_index AS bi
         SET pristine_doc = u.doc
         FROM UNNEST($1::text[], $2::jsonb[]) AS u(url, doc)
         WHERE bi.realm_url = $3
           AND bi.type = 'instance'
           AND bi.url = u.url`,
        [urls, docs, r.realmUrl],
      );
      updated += urls.length;
      urls = [];
      docs = [];
    };

    for (const file of files) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        continue;
      }
      if (!parsed || !parsed.data || parsed.data.type !== 'card') continue;
      const relPath = path
        .relative(dir, file)
        .replace(/\\/g, '/')
        .replace(/\.json$/, '');
      const cardUrl = `${r.realmUrl}${relPath}`;
      const d = sanitizeJson(parsed.data);
      d.id = cardUrl;
      d.meta = d.meta ?? {};
      d.meta.realmURL = r.realmUrl;
      if (d.meta.adoptsFrom?.module) {
        d.meta.adoptsFrom.module = resolveRel(
          d.meta.adoptsFrom.module,
          cardUrl,
        );
      }
      if (d.relationships && typeof d.relationships === 'object') {
        for (const [, rel] of Object.entries(d.relationships)) {
          if (
            rel &&
            typeof rel === 'object' &&
            rel.links &&
            typeof rel.links.self === 'string'
          ) {
            rel.links.self = resolveRel(rel.links.self, cardUrl);
          }
        }
      }
      // Preserve Concept computed fields in attributes
      if (
        d.meta.adoptsFrom?.name === 'Concept' &&
        Array.isArray(d.attributes?.clips) &&
        d.attributes.clips[0]
      ) {
        const c0 = d.attributes.clips[0];
        d.attributes.bestVid = c0.vid ?? null;
        d.attributes.bestStart = c0.start ?? null;
        d.attributes.bestEnd = c0.end ?? null;
        d.attributes.bestQuote = c0.quote ?? null;
        d.attributes.bestScore = c0.score ?? null;
      }
      urls.push(cardUrl);
      docs.push(JSON.stringify(d));
      if (urls.length >= BATCH) {
        await flush();
      }
    }
    await flush();
    console.log(
      `[${r.rel}] updated ${updated} pristine_doc rows in ${((Date.now() - t0) / 1000).toFixed(2)}s`,
    );
  }
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
