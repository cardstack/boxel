#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { codemodLegacyToSchema } from '../src/codemod.ts';
import { checkSchemaCompliance } from '../src/compliance.ts';

const args = process.argv.slice(2);
const writeMode = args.includes('--write');
const partial = args.includes('--partial');
const files = args.filter((a) => !a.startsWith('--'));

if (files.length === 0) {
  console.error('Usage: boxel-schema-codemod [--dry-run|--write] [--partial] <file.gts> [...]');
  process.exit(2);
}

let exitCode = 0;

for (const rawFile of files) {
  const file = resolve(rawFile);
  const src = readFileSync(file, 'utf8');
  const res = codemodLegacyToSchema(src, { partial });
  const check = res.changed ? checkSchemaCompliance(res.code, file) : undefined;

  console.log(
    `[${res.changed ? 'MODIFIED' : 'UNCHANGED'}] ${file} | classes=${res.classesConverted} fields=${res.fieldsConverted} manualReview=${res.manualReview.length}${check ? ` | compliant=${check.ok} tier=${check.tier}` : ''}`,
  );
  for (const issue of res.manualReview) {
    console.log(`       MANUAL ${issue.className}.${issue.fieldName}: ${issue.reason}`);
  }
  if (check && !check.ok) {
    exitCode = 1;
    for (const d of check.diagnostics) {
      console.log(`       ${d.severity.toUpperCase()} [${d.code}] L${d.line}:${d.column}: ${d.message}`);
    }
  }
  if (writeMode && res.changed && (!check || check.ok)) {
    writeFileSync(file, res.code, 'utf8');
  } else if (!writeMode && res.changed) {
    console.log('--- Preview ---');
    console.log(res.code);
  }
}

process.exit(exitCode);
