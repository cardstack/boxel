import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { codemodLegacyToSchema } from '../src/codemod.ts';
import { checkSchemaCompliance } from '../src/compliance.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../..');

describe('@cardstack/schema-spec codemod suite', () => {
  it('codemods legacy Contact card (contains, linksTo, containsMany, simple JS computeVia) into compliant <schema>', () => {
    const file = resolve(repoRoot, 'packages/experiments-realm/crm/contact.gts');
    const src = readFileSync(file, 'utf8');
    const res = codemodLegacyToSchema(src);

    assert.equal(res.changed, true);
    assert.equal(res.classesConverted, 1);
    assert.equal(res.manualReview.length, 0);
    assert.match(res.code, /<schema>/);
    assert.match(res.code, /crmApp: linksTo<CrmApp> searchable;/);
    assert.match(res.code, /company: linksTo<Company> searchable\("crmApp"\);/);
    assert.match(res.code, /socialLinks: containsMany<SocialLinkField>;/);
    assert.match(res.code, /name: contains<StringField> computeVia TEXTJOIN\(" ", TRUE, \[firstName, lastName\]\);/);
    assert.match(res.code, /email: contains<StringField> computeVia IF\(ISBLANK\(primaryEmail\), secondaryEmail, primaryEmail\);/);

    const check = checkSchemaCompliance(res.code, file);
    assert.equal(check.ok, true, JSON.stringify(check.diagnostics));
  });

  it('extracts linkDependencies automatically from codemoded computeVia without deriveVia', () => {
    const legacy = `
import { CardDef, field, contains, linksTo } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { Account } from './account';
import { Contact } from './contact';

export class MiniDeal extends CardDef {
  @field name = contains(StringField);
  @field account = linksTo(() => Account, { searchable: ['company', 'primaryContact'] });
  @field title = contains(StringField, {
    computeVia: function (this: MiniDeal) {
      return this.name;
    },
  });
  @field primaryContact = linksTo(() => Contact, {
    computeVia: function (this: MiniDeal) {
      return this.account?.primaryContact;
    },
  });
}`;
    const res = codemodLegacyToSchema(legacy);
    assert.equal(res.changed, true);
    assert.equal(res.manualReview.length, 0);
    assert.match(res.code, /title: contains<StringField> computeVia name;/);
    assert.match(res.code, /primaryContact: linksTo<Contact> computeVia account\.primaryContact;/);

    const check = checkSchemaCompliance(res.code, 'mini-deal.gts');
    assert.equal(check.ok, true, JSON.stringify(check.diagnostics));
    assert.deepEqual(check.linkDependencies, {
      'MiniDeal.primaryContact': ['account.primaryContact'],
    });
  });

  it('codemods ContractDef containsMap / mapOf / @seat / bxl computeVia cleanly', () => {
    const legacyContract = `
import { ContractDef, field, seat, contains, containsMap, mapOf, bxl } from '@cardstack/base/card-api';
import CryptoAddressField from '@cardstack/base/crypto-address';
import PartyField from '@cardstack/base/party';
import StringField from '@cardstack/base/string';
import WholeNumberField from '@cardstack/base/whole-number';

export class MiniToken extends ContractDef {
  @seat({ handoff: 'twoStep' }) admin = contains(PartyField);
  @field totalSupply = contains(WholeNumberField, { default: 0n });
  @field balanceOf = containsMap(CryptoAddressField, WholeNumberField, { default: 0 });
  @field allowance = containsMap(
    CryptoAddressField,
    mapOf(CryptoAddressField, WholeNumberField, { default: 0 }),
  );
  @field symbol = contains(StringField, { computeVia: bxl\`"BXC"\` });
}`;
    const res = codemodLegacyToSchema(legacyContract);
    assert.equal(res.changed, true);
    assert.equal(res.manualReview.length, 0);
    assert.match(res.code, /admin: contains<PartyField> seat\(handoff: "twoStep"\);/);
    assert.match(
      res.code,
      /allowance: containsMap<CryptoAddressField, containsMap<CryptoAddressField, WholeNumberField>> = 0;/,
    );
    assert.match(res.code, /symbol: contains<StringField> computeVia "BXC";/);

    const check = checkSchemaCompliance(res.code, 'mini-token.gts');
    assert.equal(check.ok, true, JSON.stringify(check.diagnostics));
  });

  it('refuses to emit mixed <schema> + @field when a class has untranslatable JS computeVia', () => {
    const complex = `
import { CardDef, field, contains } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
export class ComplexCard extends CardDef {
  @field raw = contains(StringField);
  @field weird = contains(StringField, {
    computeVia: function (this: ComplexCard) {
      let acc = '';
      for (let c of this.raw ?? '') acc = c + acc;
      return acc;
    },
  });
}`;
    const res = codemodLegacyToSchema(complex);
    assert.equal(res.changed, false);
    assert.equal(res.manualReview.length, 1);
    assert.equal(res.manualReview[0]?.fieldName, 'weird');
  });
});
