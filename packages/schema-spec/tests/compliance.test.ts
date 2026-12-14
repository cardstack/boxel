import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSchemaCompliance } from '../src/compliance.ts';
import { lowerSchemaGtsToTypeScript } from '../src/lower-ts.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturesDir = resolve(__dirname, '../fixtures');

describe('@cardstack/schema-spec compliance suite', () => {
  it('accepts compliant Product CardDef fixture, extracts linkDependencies automatically, and lowers to TS/Glint', () => {
    const file = resolve(fixturesDir, 'positive/product-card.gts');
    const src = readFileSync(file, 'utf8');
    const report = checkSchemaCompliance(src, file);

    assert.equal(report.ok, true, JSON.stringify(report.diagnostics));
    assert.deepEqual(report.linkDependencies, {
      'Product.sellerName': ['seller.cardTitle'],
    });
    assert.equal(report.ir.blocks.length, 1);
    const block = report.ir.blocks[0]!;
    assert.equal(block.ownerKind, 'card-def');
    assert.deepEqual(
      block.operations.map((o) => `${o.name}:${o.base}`),
      ['create:create', 'applyDiscount:transform', 'syncToShopify:callApi'],
    );
    assert.match(
      block.operations[0]!.canonicalMutationSource ?? '',
      /\.sku=UPPER\(TRIM\(params\("sku"\)\)\);/,
    );
    assert.match(
      block.operations[1]!.canonicalMutationSource ?? '',
      /\.discountPct=params\("pct"\);/,
    );

    const sellerNameField = block.fields.find((f) => f.name === 'sellerName');
    assert.equal(sellerNameField?.computation?.isLinkDependent, true);
    const finalPriceField = block.fields.find((f) => f.name === 'finalPrice');
    assert.equal(finalPriceField?.computation?.isLinkDependent, false);

    const lowered = lowerSchemaGtsToTypeScript(src, file);
    assert.match(lowered.code, /declare sku: InstanceType<typeof StringField>;/);
    assert.match(lowered.code, /declare readonly finalPrice: InstanceType<typeof NumberField>;/);
    assert.match(lowered.code, /declare isOnSale: \(asOf: InstanceType<typeof DateTimeField>\) =>/);
    assert.match(lowered.code, /static readonly \[Symbol\.for\('boxel:schema-ir'\)\]/);
    assert.match(lowered.code, /<template>/);
    assert.equal(lowered.definitions[0]?.linkDependencies.join(','), 'seller.cardTitle');
  });

  it('accepts BillingQuote fixture with compound, pure BXL, onCreate actor/NOW/query BrandGuide, map & op param defaults', () => {
    const file = resolve(fixturesDir, 'positive/billing-quote-defaults.gts');
    const src = readFileSync(file, 'utf8');
    const report = checkSchemaCompliance(src, file);

    assert.equal(report.ok, true, JSON.stringify(report.diagnostics));
    const quote = report.ir.blocks.find((b) => b.className === 'BillingQuote')!;
    assert.equal(quote.fields.find((f) => f.name === 'slug')?.defaultMode, 'pure');
    assert.equal(quote.fields.find((f) => f.name === 'createdBy')?.defaultMode, 'onCreate');
    assert.equal(quote.fields.find((f) => f.name === 'theme')?.defaultMode, 'onCreate');
    assert.deepEqual(
      quote.fields.find((f) => f.name === 'theme')?.onCreateQueryTypes?.map((t) => t.name),
      ['BrandGuide'],
    );
    const grantOp = quote.operations.find((o) => o.name === 'grantRoleQuota')!;
    assert.equal(grantOp.params[1]?.defaultRaw, '250');
    assert.equal(grantOp.params[1]?.optional, true);
  });

  it('accepts Invoice fixture with complex 7-step BXL mutation, group_by, reduce & reorder_by', () => {
    const file = resolve(fixturesDir, 'positive/invoice-transform.gts');
    const src = readFileSync(file, 'utf8');
    const report = checkSchemaCompliance(src, file);

    assert.equal(report.ok, true, JSON.stringify(report.diagnostics));
    const inv = report.ir.blocks.find((b) => b.className === 'Invoice')!;
    const reprice = inv.operations.find((o) => o.name === 'applyPromoAndReprice')!;
    assert.equal(reprice.base, 'transform');
    assert.match(reprice.canonicalMutationSource ?? '', /del\(\.lineItems\[\]\|select\(\.qty<=0\)\);/);
    assert.match(reprice.canonicalMutationSource ?? '', /append\(\.auditTrail;/);
    const reorder = inv.operations.find((o) => o.name === 'reorderLines')!;
    assert.match(reorder.canonicalMutationSource ?? '', /reorder_by\(\.lineItems;\.sku;params\("order"\)\);/);
  });

  it('accepts Order fixture with single-card transform vs multi-card atomic transact', () => {
    const file = resolve(fixturesDir, 'positive/order-transact.gts');
    const src = readFileSync(file, 'utf8');
    const report = checkSchemaCompliance(src, file);

    assert.equal(report.ok, true, JSON.stringify(report.diagnostics));
    const order = report.ir.blocks[0]!;
    assert.deepEqual(
      order.operations.map((o) => `${o.name}:${o.base}`),
      ['updateQty:transform', 'checkout:transact'],
    );
    assert.deepEqual(report.linkDependencies, {
      'Order.totalAmount': ['product.finalPrice'],
    });
  });

  it('accepts compliant BoxelCredit ContractDef fixture with nested containsMap, zero-@ modifiers, transact & invariants', () => {
    const file = resolve(fixturesDir, 'positive/boxel-credit-contract.gts');
    const src = readFileSync(file, 'utf8');
    const report = checkSchemaCompliance(src, file);

    assert.equal(report.ok, true, JSON.stringify(report.diagnostics));
    const block = report.ir.blocks[0]!;
    assert.equal(block.ownerKind, 'contract-def');
    assert.equal(block.targets.length, 2);
    assert.equal(block.security?.rulesRaw.length, 2);
    assert.equal(block.invariants[0]?.name, 'supplyConservation');
    assert.equal(block.operations[0]?.base, 'transact');
    const allowance = block.fields.find((f) => f.name === 'allowance');
    assert.equal(allowance?.kind, 'containsMap');
    assert.equal(allowance?.type.mapValueKind, 'containsMap');
    assert.equal(allowance?.type.keyType?.name, 'CryptoAddressField');
    assert.equal(allowance?.type.valueType?.valueType?.name, 'WholeNumberField');
  });

  it('accepts compliant module-level expressionLib fixture with acyclic helper DAG', () => {
    const file = resolve(fixturesDir, 'positive/pricing-lib.gts');
    const src = readFileSync(file, 'utf8');
    const report = checkSchemaCompliance(src, file);

    assert.equal(report.ok, true, JSON.stringify(report.diagnostics));
    const block = report.ir.blocks[0]!;
    assert.equal(block.ownerKind, 'module-lib');
    assert.deepEqual(
      block.functions.map((f) => `${f.exported ? 'export ' : ''}${f.name}`),
      ['roundCurrency', 'export netDiscount', 'export priceVendorUsdMicros'],
    );
    const lowered = lowerSchemaGtsToTypeScript(src, file);
    assert.match(lowered.code, /export declare function netDiscount/);
    assert.match(lowered.code, /export const __schemaExpressionLib/);
  });

  it('rejects E_SCHEMA_DECORATOR_FORBIDDEN when @ decorators appear inside <schema>', () => {
    const file = resolve(fixturesDir, 'negative/decorator-and-volatile-default.gts');
    const report = checkSchemaCompliance(readFileSync(file, 'utf8'), file);
    assert.equal(report.ok, false);
    assert.ok(report.diagnostics.some((d) => d.code === 'E_SCHEMA_DECORATOR_FORBIDDEN'));
  });

  it('rejects E_VOLATILE_IN_PURE_DEFAULT for NOW(), actor(), or query in pure = defaults, but allows onCreate', () => {
    const bad = `
import { CardDef } from '@cardstack/base/card-api';
import DateTimeField from '@cardstack/base/datetime';
import StringField from '@cardstack/base/string';
import { BrandGuide } from './brand-guide';
import { Theme } from '@cardstack/base/theme';
export class BadDefaults extends CardDef {
  <schema>
    createdAt: contains<DateTimeField> = NOW();
    createdBy: contains<StringField> = actor();
    theme: linksTo<Theme> = query BrandGuide { filter: { eq: { isDefault: true } } } | .[0].theme;
  </schema>
}`;
    const report = checkSchemaCompliance(bad, 'bad-defaults.gts');
    assert.equal(report.ok, false);
    assert.equal(
      report.diagnostics.filter((d) => d.code === 'E_VOLATILE_IN_PURE_DEFAULT').length,
      3,
    );
  });

  it('rejects E_SCHEMA_CYCLIC_FN on mutual recursion in expressionLib', () => {
    const file = resolve(fixturesDir, 'negative/recursive-fn.gts');
    const report = checkSchemaCompliance(readFileSync(file, 'utf8'), file);
    assert.equal(report.ok, false);
    assert.ok(report.diagnostics.some((d) => d.code === 'E_SCHEMA_CYCLIC_FN'));
  });

  it('rejects E_SCHEMA_ATTRIBUTES_FORBIDDEN and E_SCHEMA_UNRESOLVED_IDENTIFIER', () => {
    const file = resolve(fixturesDir, 'negative/attrs-and-unimported-type.gts');
    const report = checkSchemaCompliance(readFileSync(file, 'utf8'), file);
    assert.equal(report.ok, false);
    const codes = new Set(report.diagnostics.map((d) => d.code));
    assert.ok(codes.has('E_SCHEMA_ATTRIBUTES_FORBIDDEN'));
    assert.ok(codes.has('E_SCHEMA_UNRESOLVED_IDENTIFIER'));
  });

  it('rejects E_VOLATILE_IN_INDEXED on NOW()/TODAY()/RAND() in indexed computeVia, but allows explicit asOf params', () => {
    const bad = `
import { CardDef } from '@cardstack/base/card-api';
import BooleanField from '@cardstack/base/boolean';
import DateTimeField from '@cardstack/base/datetime';
export class Invoice extends CardDef {
  <schema>
    dueAt: contains<DateTimeField>;
    isOverdue: contains<BooleanField> computeVia NOW() > dueAt;
  </schema>
}`;
    const badReport = checkSchemaCompliance(bad, 'bad-volatile.gts');
    assert.equal(badReport.ok, false);
    assert.ok(badReport.diagnostics.some((d) => d.code === 'E_VOLATILE_IN_INDEXED'));

    const good = `
import { CardDef } from '@cardstack/base/card-api';
import BooleanField from '@cardstack/base/boolean';
import DateTimeField from '@cardstack/base/datetime';
export class Invoice extends CardDef {
  <schema>
    dueAt: contains<DateTimeField>;
    isOverdue: contains<BooleanField> computeVia(asOf: DateTimeField) => asOf > dueAt;
  </schema>
}`;
    const goodReport = checkSchemaCompliance(good, 'good-asof.gts');
    assert.equal(goodReport.ok, true, JSON.stringify(goodReport.diagnostics));
  });

  it('rejects E_SCHEMA_MIXED_DECORATORS and E_JS_CONSTRUCTOR_MUTATES_SCHEMA', () => {
    const mixed = `
import { CardDef, field, contains } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
export class MixedCard extends CardDef {
  <schema>
    sku: contains<StringField>;
  </schema>
  @field legacyName = contains(StringField);
  constructor() {
    super();
    this.sku = 'SNEAKY';
  }
}`;
    const report = checkSchemaCompliance(mixed, 'mixed.gts');
    assert.equal(report.ok, false);
    const codes = new Set(report.diagnostics.map((d) => d.code));
    assert.ok(codes.has('E_SCHEMA_MIXED_DECORATORS'));
    assert.ok(codes.has('E_JS_CONSTRUCTOR_MUTATES_SCHEMA'));
  });

  it('rejects E_CARD_CONTRACT_ONLY_CONSTRUCT when seat or target is used on CardDef', () => {
    const src = `
import { CardDef } from '@cardstack/base/card-api';
import PartyField from '@cardstack/base/party';
export class BadCard extends CardDef {
  <schema>
    target evm { maxBytecodeBytes: 24576; }
    admin: contains<PartyField> seat(handoff: "twoStep");
  </schema>
}`;
    const report = checkSchemaCompliance(src, 'contract-on-card.gts');
    assert.equal(report.ok, false);
    assert.equal(
      report.diagnostics.filter((d) => d.code === 'E_CARD_CONTRACT_ONLY_CONSTRUCT').length,
      2,
    );
  });

  it('rejects deriveVia, constructor(...), init(...), and top-level callApi inside <schema>', () => {
    const badDerive = `
import { CardDef } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { Account } from './account';
export class OldDerive extends CardDef {
  <schema>
    account: linksTo<Account>;
    accountName: contains<StringField> deriveVia account.name;
  </schema>
}`;
    const dReport = checkSchemaCompliance(badDerive, 'bad-derive.gts');
    assert.equal(dReport.ok, false);
    assert.ok(
      dReport.diagnostics.some(
        (d) => d.code === 'E_SCHEMA_PARSE' && d.message.includes("Use 'computeVia'"),
      ),
    );

    for (const kw of ['constructor', 'init']) {
      const src = `
import { CardDef } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
export class BadInitCard extends CardDef {
  <schema>
    sku: contains<StringField>;
    ${kw}(sku: StringField) {
      sku = params("sku");
    }
  </schema>
}`;
      const report = checkSchemaCompliance(src, `bad-${kw}.gts`);
      assert.equal(report.ok, false);
      assert.ok(
        report.diagnostics.some(
          (d) => d.code === 'E_SCHEMA_PARSE' && d.message.includes("Use 'op create(...) as create'"),
        ),
      );
    }

    const badCallApi = `
import { CardDef } from '@cardstack/base/card-api';
export class BadApiCard extends CardDef {
  <schema>
    callApi fetchStuff() { url: "https://example.com"; }
  </schema>
}`;
    const apiReport = checkSchemaCompliance(badCallApi, 'bad-callapi.gts');
    assert.equal(apiReport.ok, false);
    assert.ok(
      apiReport.diagnostics.some(
        (d) => d.code === 'E_SCHEMA_PARSE' && d.message.includes('op fetchStuff(...) as callApi'),
      ),
    );
  });

  it('rejects E_BXL_MUTATION_COMPILE when CardDef op uses non-BXL syntax or volatile RAND()', () => {
    const nonBxl = `
import { CardDef } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
export class BadOpCard extends CardDef {
  <schema>
    sku: contains<StringField>;
    op create(sku: StringField) as create {
      set this.sku = sku;
    }
  </schema>
}`;
    const r1 = checkSchemaCompliance(nonBxl, 'non-bxl-op.gts');
    assert.equal(r1.ok, false);
    assert.ok(r1.diagnostics.some((d) => d.code === 'E_BXL_MUTATION_COMPILE'));

    const volatileOp = `
import { CardDef } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
export class VolatileOpCard extends CardDef {
  <schema>
    score: contains<NumberField>;
    op roll() {
      score = RAND();
    }
  </schema>
}`;
    const r2 = checkSchemaCompliance(volatileOp, 'volatile-op.gts');
    assert.equal(r2.ok, false);
    assert.ok(r2.diagnostics.some((d) => d.code === 'E_BXL_MUTATION_COMPILE'));
  });

  it('accepts unified CardIR (cardir/1): InterfaceDef + implements/map, unique 1:1 companion, and computeVia query(...) backlinks', () => {
    const src = `
import { CardDef, InterfaceDef } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';

export class Approvable extends InterfaceDef {
  <schema>
    title: contains<StringField>;
    amount: contains<NumberField>;
    status: contains<StringField>;
    op approve() as transform | transact;
  </schema>
}

export class Company extends CardDef {
  <schema>
    name: contains<StringField>;
    profile: linksTo<VendorProfile> computeVia query(VendorProfile, .company == this);
    orders: linksToMany<PurchaseOrder> computeVia query(PurchaseOrder, .vendor == this);
  </schema>
}

export class VendorProfile extends CardDef {
  <schema>
    company: linksTo<Company> unique;
    tier: contains<StringField> = "Standard";
  </schema>
}

export class PurchaseOrder extends CardDef implements Approvable {
  <schema>
    map Approvable {
      amount: total;
    }
    title: contains<StringField>;
    vendor: linksTo<Company>;
    total: contains<NumberField>;
    status: contains<StringField> searchable = "submitted";
    op approve() {
      assert(status == "submitted", "Only submitted orders");
      status = "approved";
    }
  </schema>
}
`;
    const report = checkSchemaCompliance(src, 'unified-ontology.gts');
    assert.equal(report.ok, true, JSON.stringify(report.diagnostics));
    assert.equal(report.ir.irVersion, 'cardir/1');

    const company = report.ir.blocks.find((b) => b.className === 'Company')!;
    const profileField = company.fields.find((f) => f.name === 'profile')!;
    const ordersField = company.fields.find((f) => f.name === 'orders')!;
    assert.deepEqual(profileField.backlink, {
      targetType: 'VendorProfile',
      refField: 'company',
      isSingular: true,
    });
    assert.deepEqual(ordersField.backlink, {
      targetType: 'PurchaseOrder',
      refField: 'vendor',
      isSingular: false,
    });

    const vp = report.ir.blocks.find((b) => b.className === 'VendorProfile')!;
    assert.equal(vp.fields.find((f) => f.name === 'company')?.unique, true);

    const lowered = lowerSchemaGtsToTypeScript(src, 'unified-ontology.gts');
    assert.match(lowered.code, /declare readonly amount: unknown;/);
  });

  it('enforces ContractDef profile boundaries identically to card-protocol (inheritance, linksTo/unique, op base, onCreate, impure FieldDef, InterfaceDef mismatch)', () => {
    const badContract = `
import { CardDef, ContractDef, FieldDef, InterfaceDef } from '@cardstack/base/card-api';
import DateTimeField from '@cardstack/base/datetime';
import NumberField from '@cardstack/base/number';
import PartyField from '@cardstack/base/party';
import StringField from '@cardstack/base/string';

export class Approvable extends InterfaceDef {
  <schema>
    title: contains<StringField>;
    amount: contains<NumberField>;
    op approve() as transact;
  </schema>
}

export class ImpureMeta extends FieldDef {
  <schema>
    ownerCard: linksTo<CardDef>;
  </schema>
}

export class BaseVault extends ContractDef implements Approvable {
  <schema>
    title: contains<StringField>;
    admin: contains<PartyField> seat(handoff: "twoStep");
    profile: linksTo<CardDef> unique;
    createdAt: contains<DateTimeField> onCreate NOW();
    meta: contains<ImpureMeta>;
    op ping() as callApi { url: "https://example.com"; }
  </schema>
}

export class ChildVault extends BaseVault {
  <schema>
    guardian: contains<PartyField>;
  </schema>
}
`;
    const report = checkSchemaCompliance(badContract, 'bad-contract-profile.gts');
    assert.equal(report.ok, false);
    const codes = new Set(report.diagnostics.map((d) => d.code));
    assert.ok(codes.has('E_CONTRACT_INHERITANCE_FORBIDDEN'));
    assert.ok(codes.has('E_CONTRACT_LINKS_FORBIDDEN'));
    assert.ok(codes.has('E_CONTRACT_NON_DETERMINISTIC_DEFAULT'));
    assert.ok(codes.has('E_CONTRACT_IMPURE_FIELDDEF'));
    assert.ok(codes.has('E_CONTRACT_UNSUPPORTED_OP_BASE'));
    assert.ok(codes.has('E_INTERFACE_CONTRACT_MISMATCH'));
  });
});
