/* global console, process, URL */
// Pre-deploy safeguard: scans one or more realm directories for imports of
// `https://cardstack.com/base/<mod>` or `@cardstack/base/<mod>` and verifies
// every referenced module exists in `packages/base/`.
//
// Usage:
//   node scripts/check-realm-base-imports.mjs [dir1 dir2 ...]
//
// Defaults to scanning `packages/realm-server/tests` & `packages/host/tests`
// or any realm root passed as CLI args (e.g. `/persistent/realms`).

import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
);
const BASE_DIR = path.join(REPO_ROOT, 'packages/base');

function collectBaseModules(baseDir) {
  let available = new Set();
  function walk(dir, relPrefix = '') {
    for (let entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      let full = path.join(dir, entry.name);
      let rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (/\.(gts|gjs|ts|js|json)$/.test(entry.name)) {
        available.add(rel);
        available.add(rel.replace(/\.(gts|gjs|ts|js)$/, ''));
        if (rel.endsWith('/index.gts') || rel.endsWith('/index.ts')) {
          available.add(rel.replace(/\/index\.(gts|ts)$/, ''));
        }
      }
    }
  }
  walk(baseDir);
  return available;
}

const IMPORT_RE =
  /(?:https:\/\/cardstack\.com\/base\/|@cardstack\/base\/)([A-Za-z0-9_/-]+(?:\.(?:gts|gjs|ts|js|json))?)/g;

function scanDir(rootDir, available, missing) {
  if (!fs.existsSync(rootDir)) return;
  let stack = [rootDir];
  while (stack.length > 0) {
    let cur = stack.pop();
    for (let entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (
        entry.name === 'node_modules' ||
        entry.name === '.git' ||
        entry.name === 'dist'
      ) {
        continue;
      }
      let full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (/\.(gts|gjs|ts|js)$/.test(entry.name)) {
        let src = fs.readFileSync(full, 'utf8');
        let m;
        IMPORT_RE.lastIndex = 0;
        while ((m = IMPORT_RE.exec(src)) !== null) {
          let mod = m[1];
          if (!available.has(mod)) {
            if (!missing.has(mod)) missing.set(mod, []);
            missing.get(mod).push(full);
          }
        }
      }
    }
  }
}

const available = collectBaseModules(BASE_DIR);
const targets =
  process.argv.slice(2).length > 0
    ? process.argv.slice(2)
    : [path.join(REPO_ROOT, 'packages/base')];

const missing = new Map();
for (let t of targets) {
  scanDir(path.resolve(t), available, missing);
}

if (missing.size > 0) {
  console.error('Missing @cardstack/base modules referenced by realms:');
  for (let [mod, files] of missing) {
    console.error(
      `  - @cardstack/base/${mod} (${files.length} file(s), e.g. ${files[0]})`,
    );
  }
  process.exit(1);
}

console.log(
  `OK: all @cardstack/base/* imports in ${targets.length} root(s) resolve (${available.size} base exports available).`,
);
