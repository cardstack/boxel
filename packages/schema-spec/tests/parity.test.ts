import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  runBxlEvalParityCase,
  runLegacyToSchemaParity,
  type EvalParityCase,
} from '../src/parity.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../..');

const REAL_BOXEL_CORPUS = [
  'packages/base/amount-with-currency.gts',
  'packages/experiments-realm/product.gts',
  'packages/experiments-realm/crm/contact.gts',
  'packages/experiments-realm/booking.gts',
  'packages/experiments-realm/ratings-summary.gts',
  'packages/realm-server/scripts/bench-realm/fixtures/source-realm/darkfactory.gts',
];

describe('@cardstack/schema-spec parity suite', () => {
  for (const relPath of REAL_BOXEL_CORPUS) {
    it(`structural schema parity on real Boxel file: ${relPath}`, () => {
      const absPath = resolve(repoRoot, relPath);
      const src = readFileSync(absPath, 'utf8');
      const res = runLegacyToSchemaParity(src, absPath);

      assert.equal(
        res.ok,
        true,
        `Parity failed for ${relPath}: diffs=${JSON.stringify(res.diffs)} errors=${JSON.stringify(res.complianceErrors)}`,
      );
      assert.ok(
        res.classesChecked > 0 && res.fieldsChecked > 0,
        `Expected converted classes/fields in ${relPath}`,
      );
    });
  }

  const evalCases: EvalParityCase[] = [
    {
      name: 'arithmetic-discounted-price',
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
      input: { price: 199.95, discountPct: 20 },
      jsReference: (d) =>
        Math.round(Number(d.price) * (1 - Number(d.discountPct) / 100) * 100) / 100,
    },
    {
      name: 'string-join-full-name',
      className: 'Contact',
      fieldName: 'name',
      schemaGts: `
import { CardDef } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
export class Contact extends CardDef {
  <schema>
    firstName: contains<StringField>;
    lastName: contains<StringField>;
    name: contains<StringField> computeVia TEXTJOIN(" ", TRUE, [firstName, lastName]);
  </schema>
}`,
      input: { firstName: 'Grace', lastName: 'Hopper' },
      jsReference: (d) => [d.firstName, d.lastName].filter(Boolean).join(' '),
    },
    {
      name: 'nullish-fallback-email',
      className: 'Contact',
      fieldName: 'email',
      schemaGts: `
import { CardDef } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
export class Contact extends CardDef {
  <schema>
    primaryEmail: contains<StringField>;
    secondaryEmail: contains<StringField>;
    email: contains<StringField> computeVia IF(ISBLANK(primaryEmail), secondaryEmail, primaryEmail);
  </schema>
}`,
      input: { primaryEmail: null, secondaryEmail: 'grace@navy.mil' },
      jsReference: (d) => d.primaryEmail ?? d.secondaryEmail,
    },
    {
      name: 'status-boolean-label',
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
      input: { statusLabel: 'Proposal' },
      jsReference: (d) =>
        d.statusLabel !== 'Closed Won' && d.statusLabel !== 'Closed Lost',
    },
    {
      name: 'compute-through-link',
      className: 'Deal',
      fieldName: 'primaryContactEmail',
      schemaGts: `
import { CardDef } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { Account } from './account';
export class Deal extends CardDef {
  <schema>
    account: linksTo<Account>;
    primaryContactEmail: contains<StringField> computeVia account.primaryContact.email;
  </schema>
}`,
      input: { account: { primaryContact: { email: 'cto@objectiv.example' } } },
      jsReference: (d) =>
        (d.account as { primaryContact: { email: string } }).primaryContact.email,
    },
  ];

  for (const tc of evalCases) {
    it(`runtime BXL vs JS eval parity: ${tc.name}`, async () => {
      const res = await runBxlEvalParityCase(tc);
      assert.equal(
        res.ok,
        true,
        `Eval parity failed for ${tc.name}: expected=${JSON.stringify(res.expected)} actual=${JSON.stringify(res.actual)} err=${res.error ?? ''}`,
      );
    });
  }
});
