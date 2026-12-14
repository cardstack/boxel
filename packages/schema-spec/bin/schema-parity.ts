#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBxlEvalParityCase, runLegacyToSchemaParity, type EvalParityCase } from '../src/parity.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../..');

const defaultCorpusFiles = [
  'packages/base/amount-with-currency.gts',
  'packages/experiments-realm/product.gts',
  'packages/experiments-realm/crm/contact.gts',
  'packages/experiments-realm/booking.gts',
  'packages/experiments-realm/ratings-summary.gts',
  'packages/realm-server/scripts/bench-realm/fixtures/source-realm/darkfactory.gts',
];

const targetFiles = process.argv.slice(2).length
  ? process.argv.slice(2).map((p) => resolve(p))
  : defaultCorpusFiles.map((rel) => resolve(repoRoot, rel)).filter((p) => existsSync(p));

let failed = 0;

console.log('=== 1. Structural Schema Parity (Legacy @field -> <schema> -> Definition) ===');
for (const file of targetFiles) {
  const src = readFileSync(file, 'utf8');
  const res = runLegacyToSchemaParity(src, file);
  console.log(
    `[${res.ok ? 'PASS' : 'FAIL'}] ${file} | classes=${res.classesChecked} fields=${res.fieldsChecked} manual=${res.manualReviewCount} diffs=${res.diffs.length}`,
  );
  if (!res.ok) {
    failed++;
    for (const d of res.diffs) {
      console.log(`       DIFF ${d.className}.${d.fieldName}.${d.property}: expected=${JSON.stringify(d.expected)} actual=${JSON.stringify(d.actual)}`);
    }
    for (const err of res.complianceErrors) {
      console.log(`       ERR  ${err}`);
    }
  }
}

console.log('\n=== 2. Runtime BXL vs. JavaScript Evaluation Parity ===');
const evalCases: EvalParityCase[] = [
  {
    name: 'product-final-price',
    className: 'Product',
    fieldName: 'finalPrice',
    schemaGts: `
import { CardDef } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
export class Product extends CardDef {
  <schema>
    price: contains<NumberField>;
    discountPct: contains<NumberField> = 0;
    finalPrice: contains<NumberField> computeVia ROUND(price * (1 - discountPct / 100), 2);
  </schema>
}`,
    input: { price: 149.99, discountPct: 15 },
    jsReference: (d) => Math.round((Number(d.price) * (1 - Number(d.discountPct) / 100)) * 100) / 100,
  },
  {
    name: 'contact-full-name',
    className: 'Contact',
    fieldName: 'fullName',
    schemaGts: `
import { CardDef } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
export class Contact extends CardDef {
  <schema>
    firstName: contains<StringField>;
    lastName: contains<StringField>;
    fullName: contains<StringField> computeVia TEXTJOIN(" ", TRUE, [firstName, lastName]);
  </schema>
}`,
    input: { firstName: 'Ada', lastName: 'Lovelace' },
    jsReference: (d) => [d.firstName, d.lastName].filter(Boolean).join(' '),
  },
  {
    name: 'deal-active-flag',
    className: 'Deal',
    fieldName: 'isActive',
    schemaGts: `
import { CardDef } from '@cardstack/base/card-api';
import BooleanField from '@cardstack/base/boolean';
import StringField from '@cardstack/base/string';
export class Deal extends CardDef {
  <schema>
    statusLabel: contains<StringField>;
    isActive: contains<BooleanField> computeVia statusLabel != "Closed Won" AND statusLabel != "Closed Lost";
  </schema>
}`,
    input: { statusLabel: 'Negotiation' },
    jsReference: (d) => d.statusLabel !== 'Closed Won' && d.statusLabel !== 'Closed Lost',
  },
  {
    name: 'deal-profit-margin',
    className: 'Deal',
    fieldName: 'profitMargin',
    schemaGts: `
import { CardDef } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
export class Deal extends CardDef {
  <schema>
    currentAmount: contains<NumberField>;
    predictedAmount: contains<NumberField>;
    profitMargin: contains<NumberField> computeVia IF(currentAmount > 0 AND predictedAmount > 0, ROUND((currentAmount / predictedAmount) * 100, 2), 0);
  </schema>
}`,
    input: { currentAmount: 7500, predictedAmount: 10000 },
    jsReference: (d) => Math.round(((Number(d.currentAmount) / Number(d.predictedAmount)) * 100) * 100) / 100,
  },
  {
    name: 'deal-derived-link-contact',
    className: 'Deal',
    fieldName: 'accountCompanyName',
    schemaGts: `
import { CardDef } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { Account } from './account';
export class Deal extends CardDef {
  <schema>
    account: linksTo<Account>;
    accountCompanyName: contains<StringField> computeVia account.companyName;
  </schema>
}`,
    input: { account: { companyName: 'Objectiv Labs' } },
    jsReference: (d) => (d.account as { companyName: string }).companyName,
  },
];

for (const tc of evalCases) {
  const res = await runBxlEvalParityCase(tc);
  console.log(
    `[${res.ok ? 'PASS' : 'FAIL'}] ${res.name} | expected=${JSON.stringify(res.expected)} actual=${JSON.stringify(res.actual)} | bxl=${res.solidifiedBxl ?? '-'}`,
  );
  if (!res.ok) {
    failed++;
    if (res.error) console.log(`       ERR: ${res.error}`);
  }
}

console.log(`\nParity summary: ${failed === 0 ? 'ALL PASS' : `${failed} FAILURE(S)`}`);
process.exit(failed > 0 ? 1 : 0);
