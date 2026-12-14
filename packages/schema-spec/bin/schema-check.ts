#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkSchemaCompliance } from '../src/compliance.ts';

function collectGtsFiles(targets: string[]): string[] {
  const out: string[] = [];
  for (const t of targets) {
    const abs = resolve(t);
    const st = statSync(abs);
    if (st.isFile()) {
      if (abs.endsWith('.gts')) out.push(abs);
    } else if (st.isDirectory()) {
      for (const entry of readdirSync(abs, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const child = join(abs, entry.name);
        if (entry.isDirectory()) out.push(...collectGtsFiles([child]));
        else if (entry.name.endsWith('.gts')) out.push(child);
      }
    }
  }
  return out.sort();
}

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('Usage: boxel-schema-check <file-or-dir> [...]');
  process.exit(2);
}

const files = collectGtsFiles(args);
let failed = 0;

for (const file of files) {
  const src = readFileSync(file, 'utf8');
  const report = checkSchemaCompliance(src, file);
  const errors = report.diagnostics.filter((d) => d.severity === 'error');
  const warnings = report.diagnostics.filter((d) => d.severity === 'warning');
  const status = report.ok ? 'PASS' : 'FAIL';
  if (!report.ok) failed++;

  const depsSummary = Object.keys(report.linkDependencies).length
    ? ` | linkDeps=${JSON.stringify(report.linkDependencies)}`
    : '';
  console.log(
    `[${status}] ${file} | tier=${report.tier} | blocks=${report.ir.blocks.length} | errors=${errors.length} warnings=${warnings.length}${depsSummary}`,
  );
  for (const d of report.diagnostics) {
    console.log(
      `       ${d.severity.toUpperCase()} [${d.code}] L${d.line}:${d.column}: ${d.message}`,
    );
  }
}

console.log(
  `\nChecked ${files.length} file(s): ${files.length - failed} passed, ${failed} failed.`,
);
process.exit(failed > 0 ? 1 : 0);
