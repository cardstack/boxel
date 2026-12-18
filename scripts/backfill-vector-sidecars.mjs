/* global Buffer, console, process */
// Zero-reencode migration script: reads existing `*.vectors.jsonl` sidecar
// files from one or more realm directories and bulk-upserts their pre-computed
// embeddings directly into Postgres `card_embeddings` (no LLM/API calls).
//
// Usage:
//   node scripts/backfill-vector-sidecars.mjs \
//     --realm https://example.test/sample-user/notes/=/persistent/realms/sample-user/notes \
//     --realm https://example.test/sample-user/media/=/persistent/realms/sample-user/media

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SIDECAR_SUFFIX = '.vectors.jsonl';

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

function walkSidecars(dir, out = []) {
  for (let entry of fs.readdirSync(dir, { withFileTypes: true })) {
    let full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSidecars(full, out);
    } else if (entry.isFile() && entry.name.endsWith(SIDECAR_SUFFIX)) {
      out.push(full);
    }
  }
  return out;
}

function flushBatch(rows) {
  if (rows.length === 0) return;
  let valuesSql = rows
    .map((r) => {
      let esc = (s) => `'${String(s).replace(/'/g, "''")}'`;
      let arr = `ARRAY[${r.vec.join(',')}]::double precision[]`;
      return `(${esc(r.realmUrl)}, ${esc(r.cardUrl)}, 'instance', ${esc(r.fieldPath)}, ${esc(r.model ?? 'default')}, ${r.vec.length}, ${arr})`;
    })
    .join(',\n');
  let sql = `INSERT INTO card_embeddings (realm_url, url, type, field_path, model, dims, vec) VALUES\n${valuesSql}\nON CONFLICT (realm_url, url, type, field_path, model) DO UPDATE SET dims = EXCLUDED.dims, vec = EXCLUDED.vec;`;
  execFileSync('psql', ['--pset', 'pager=off', '-v', 'ON_ERROR_STOP=1'], {
    input: sql,
    stdio: ['pipe', 'ignore', 'inherit'],
  });
}

let mappings = [];
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--realm' && process.argv[i + 1]) {
    let [realmUrl, dir] = process.argv[++i].split('=');
    if (realmUrl && dir) {
      mappings.push({
        realmUrl: realmUrl.endsWith('/') ? realmUrl : `${realmUrl}/`,
        dir,
      });
    }
  }
}

if (mappings.length === 0) {
  console.error(
    'Usage: node scripts/backfill-vector-sidecars.mjs --realm <realmURL>=<dir> [...]',
  );
  process.exit(1);
}

let totalFiles = 0;
let totalVectors = 0;
let batch = [];

for (let { realmUrl, dir } of mappings) {
  if (!fs.existsSync(dir)) {
    console.warn(`Skipping missing directory: ${dir}`);
    continue;
  }
  let files = walkSidecars(dir);
  totalFiles += files.length;
  for (let file of files) {
    let rel = path.relative(dir, file).split(path.sep).join('/');
    let cardUrl = `${realmUrl}${rel.slice(0, -SIDECAR_SUFFIX.length)}.json`;
    let lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let raw of lines) {
      let trimmed = raw.trim();
      if (!trimmed) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      let vec = decodeSidecarValues(parsed);
      if (!vec || vec.length === 0) continue;
      let fieldPath = parsed.item
        ? `${parsed.field}[${parsed.item}]`
        : parsed.field;
      let model =
        typeof parsed.model === 'string' && parsed.model.length > 0
          ? parsed.model
          : typeof parsed.space === 'string' && parsed.space.length > 0
            ? parsed.space
            : 'default';
      batch.push({ realmUrl, cardUrl, fieldPath, model, vec });
      totalVectors++;
      if (batch.length >= 200) {
        flushBatch(batch);
        batch = [];
      }
    }
  }
}
flushBatch(batch);
console.log(
  `Backfilled ${totalVectors} pre-computed vectors from ${totalFiles} .vectors.jsonl sidecars into card_embeddings.`,
);
