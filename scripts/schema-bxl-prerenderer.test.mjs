#!/usr/bin/env node
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSchemaBxlPrerenderer } from '../packages/realm-server/lib/schema-bxl-prerenderer.ts';

const REALM = 'https://example.test/shop/';

const VIRTUAL_FILES = new Map([
  [
    `${REALM}pricing.gts`,
    `
    import NumberField from '@cardstack/base/number';
    <schema>
      export fn applyPct(amount: NumberField, pct: NumberField): NumberField =>
        ROUND(amount * (1 - pct / 100), 2);
    </schema>
    `,
  ],
  [
    `${REALM}base-product.gts`,
    `
    import { CardDef } from '@cardstack/base/card-api';
    import NumberField from '@cardstack/base/number';
    import StringField from '@cardstack/base/string';
    import { applyPct } from './pricing';

    // Runtime bomb — proves zero author JS is ever executed on the server!
    process.exit(99);

    export class BaseProduct extends CardDef {
      static displayName = 'Base Product';
      <schema>
        sku: contains<StringField> searchable;
        price: contains<NumberField> = 100;
        discountPct: contains<NumberField> = 0;
        seller: linksTo<Seller> searchable;
        finalPrice: contains<NumberField> computeVia applyPct(price, discountPct);
        sellerName: contains<StringField> computeVia seller.cardTitle;
      </schema>
    }
    `,
  ],
  [
    `${REALM}flash-deal.gts`,
    `
    import NumberField from '@cardstack/base/number';
    import StringField from '@cardstack/base/string';
    import { BaseProduct } from './base-product';
    import { FlashIcon } from './ui-icon';

    // UI-only reference outside <schema> — must stay out of schemaDeps
    export const ICON = FlashIcon;

    export class FlashDeal extends BaseProduct {
      static displayName = 'Flash Deal';
      <schema>
        discountPct: contains<NumberField> = 25;
        headline: contains<StringField> computeVia CONCAT(UPPER(sku), " - $", finalPrice, " by ", sellerName);
      </schema>
    }
    `,
  ],
  [
    `${REALM}legacy-card.gts`,
    `
    import { CardDef, field, contains } from '@cardstack/base/card-api';
    import StringField from '@cardstack/base/string';

    export class LegacyCard extends CardDef {
      static displayName = 'Legacy Card';
      @field title = contains(StringField);
    }
    `,
  ],
  [
    `${REALM}Seller/acme`,
    JSON.stringify({
      data: {
        id: `${REALM}Seller/acme`,
        type: 'card',
        attributes: { cardTitle: 'Acme Audio' },
      },
    }),
  ],
]);

test('SchemaBxlPrerenderer indexes pure <schema> cards in Node with ZERO Chromium calls', async () => {
  let chromiumCalls = 0;
  let events = [];
  let fetchCount = 0;

  let innerChromiumStub = {
    async prerenderModule() {
      throw new Error('unexpected prerenderModule');
    },
    async runCommand() {
      throw new Error('unexpected runCommand');
    },
    async prerenderVisit() {
      chromiumCalls++;
      throw new Error(
        'Chromium prerenderVisit MUST NOT be called for pure <schema> cards',
      );
    },
  };

  let prerenderer = createSchemaBxlPrerenderer(innerChromiumStub, {
    enabled: true,
    fetchText: async (url) => {
      fetchCount++;
      return VIRTUAL_FILES.get(url) ?? null;
    },
    onEvent: (e) => events.push(e),
  });

  let cardSource = JSON.stringify({
    data: {
      type: 'card',
      attributes: { sku: 'hd-650', price: 200 },
      relationships: {
        seller: { links: { self: '../Seller/acme' } },
      },
      meta: {
        adoptsFrom: { module: '../flash-deal', name: 'FlashDeal' },
      },
    },
  });

  let res = await prerenderer.prerenderVisit({
    affinityType: 'realm',
    affinityValue: REALM,
    realm: REALM,
    url: `${REALM}FlashDeal/deal-1.json`,
    auth: 'test-token',
    visitType: 'index',
    renderScope: `${REALM}@1`,
    cardSource: {
      source: cardSource,
      realmURL: REALM,
      lastModified: Date.now(),
    },
  });

  assert.equal(chromiumCalls, 0, 'zero Chromium calls');
  assert.equal(events.length, 1);
  assert.equal(events[0].outcome, 'bxl-fast-path');
  assert.equal(events[0].className, 'FlashDeal');

  assert.ok(res.card, 'returned RenderResponse');
  assert.equal(res.card.searchDoc.discountPct, 25);
  assert.equal(res.card.searchDoc.finalPrice, 150);
  assert.equal(res.card.searchDoc.sellerName, 'Acme Audio');
  assert.equal(res.card.searchDoc.headline, 'HD-650 - $150 by Acme Audio');
  assert.deepEqual(res.card.types, [
    `${REALM}flash-deal/FlashDeal`,
    `${REALM}base-product/BaseProduct`,
    'https://cardstack.com/base/card-api/CardDef',
    'https://cardstack.com/base/card-api/BaseDef',
  ]);
  assert.deepEqual(res.card.displayNames, [
    'Flash Deal',
    'Base Product',
    'Card',
    'Base',
  ]);
  assert.ok(res.card.deps.includes(`${REALM}flash-deal.gts`));
  assert.ok(res.card.deps.includes(`${REALM}base-product.gts`));
  assert.ok(res.card.deps.includes(`${REALM}pricing.gts`));
  assert.ok(res.card.deps.includes(`${REALM}Seller/acme`));
  assert.ok(res.card.sourceContentHash);

  // Second card in the same renderScope hits the module + link caches (zero extra fetches!)
  let fetchesBeforeSecondCard = fetchCount;
  let res2 = await prerenderer.prerenderVisit({
    affinityType: 'realm',
    affinityValue: REALM,
    realm: REALM,
    url: `${REALM}FlashDeal/deal-2.json`,
    auth: 'test-token',
    visitType: 'index',
    renderScope: `${REALM}@1`,
    cardSource: {
      source: cardSource,
      realmURL: REALM,
      lastModified: Date.now(),
    },
  });
  assert.equal(
    fetchCount,
    fetchesBeforeSecondCard,
    'renderScope cache avoided re-fetching modules and linked cards',
  );
  assert.equal(res2.card.searchDoc.headline, 'HD-650 - $150 by Acme Audio');
});

test('SchemaBxlPrerenderer transparently falls back to Chromium for legacy @field cards and prerender-html visits', async () => {
  let chromiumCalls = [];
  let events = [];

  let innerChromiumStub = {
    async prerenderModule() {
      return { meta: {} };
    },
    async runCommand() {
      return {};
    },
    async prerenderVisit(args) {
      chromiumCalls.push({ url: args.url, visitType: args.visitType });
      return { card: { searchDoc: { _fromChromium: true } } };
    },
  };

  let prerenderer = createSchemaBxlPrerenderer(innerChromiumStub, {
    enabled: true,
    fetchText: async (url) => VIRTUAL_FILES.get(url) ?? null,
    onEvent: (e) => events.push(e),
  });

  // 1. Legacy @field card -> fallback to Chromium
  let legacySource = JSON.stringify({
    data: {
      type: 'card',
      attributes: { title: 'Old card' },
      meta: { adoptsFrom: { module: '../legacy-card', name: 'LegacyCard' } },
    },
  });
  let legacyRes = await prerenderer.prerenderVisit({
    affinityType: 'realm',
    affinityValue: REALM,
    realm: REALM,
    url: `${REALM}LegacyCard/1.json`,
    auth: 'test-token',
    visitType: 'index',
    renderScope: `${REALM}@2`,
    cardSource: {
      source: legacySource,
      realmURL: REALM,
      lastModified: Date.now(),
    },
  });
  assert.equal(legacyRes.card.searchDoc._fromChromium, true);
  assert.equal(events[0].outcome, 'fallback');
  assert.equal(events[0].reason, 'non-schema-card');

  // 2. `prerender-html` visit on a `<schema>` card -> passes through to Chromium
  let htmlRes = await prerenderer.prerenderVisit({
    affinityType: 'realm',
    affinityValue: REALM,
    realm: REALM,
    url: `${REALM}FlashDeal/deal-1.json`,
    auth: 'test-token',
    visitType: 'prerender-html',
    renderScope: `${REALM}@2`,
  });
  assert.equal(htmlRes.card.searchDoc._fromChromium, true);
  assert.equal(chromiumCalls.length, 2);
  assert.equal(chromiumCalls[1].visitType, 'prerender-html');
});

test('SchemaBxlPrerenderer compiles pure <schema> modules via prerenderModule with ZERO Chromium calls', async () => {
  let chromiumModuleCalls = 0;
  let events = [];

  let innerChromiumStub = {
    async prerenderModule() {
      chromiumModuleCalls++;
      throw new Error(
        'Chromium prerenderModule MUST NOT be called for pure <schema> modules',
      );
    },
    async runCommand() {
      throw new Error('unexpected runCommand');
    },
    async prerenderVisit() {
      throw new Error('unexpected prerenderVisit');
    },
  };

  let prerenderer = createSchemaBxlPrerenderer(innerChromiumStub, {
    enabled: true,
    fetchText: async (url) => VIRTUAL_FILES.get(url) ?? null,
    onEvent: (e) => events.push(e),
  });

  // 1. Pure `<schema>` card module with inheritance + UI-only import + ancestor runtime bomb
  let modRes = await prerenderer.prerenderModule({
    realm: REALM,
    url: `${REALM}flash-deal.gts`,
    auth: 'test-token',
  });

  assert.equal(chromiumModuleCalls, 0, 'zero Chromium prerenderModule calls');
  assert.equal(modRes.status, 'ready');
  assert.equal(modRes.isStaticSchema, true);
  assert.ok(modRes.exports.includes('FlashDeal'));
  assert.ok(modRes.exports.includes('ICON'));

  // `schemaDeps` includes schema parent, excludes UI-only `./ui-icon.gts`
  assert.ok(
    modRes.schemaDeps.includes(`${REALM}base-product.gts`),
    'schemaDeps includes parent schema module',
  );
  assert.ok(
    !modRes.schemaDeps.includes(`${REALM}ui-icon.gts`),
    'schemaDeps excludes UI-only template import',
  );
  assert.ok(
    modRes.deps.includes(`${REALM}ui-icon.gts`),
    'full deps still tracks UI-only import',
  );

  // Verify interned Definition + new `<schema>` IR fields
  let entry = modRes.definitions.FlashDeal;
  assert.equal(entry.type, 'definition');
  let def = entry.definition;
  assert.equal(def.type, 'card-def');
  assert.equal(def.displayName, 'Flash Deal');
  assert.ok(def.schemaHash && def.schemaHash.length > 0);
  assert.deepEqual(def.extends, {
    module: `${REALM}base-product`,
    name: 'BaseProduct',
  });
  assert.ok(def.linkDependencies.includes('seller.cardTitle'));

  // Resolve interned fields
  let skuField = def.fieldDefs[def.fields.sku];
  assert.equal(skuField.type, 'contains');
  assert.equal(skuField.isPrimitive, true);
  assert.equal(skuField.searchable, true);

  let discountField = def.fieldDefs[def.fields.discountPct];
  assert.deepEqual(discountField.default, { kind: 'literal', value: 25 });

  let headlineField = def.fieldDefs[def.fields.headline];
  assert.equal(headlineField.isComputed, true);
  assert.ok(headlineField.computeVia.expr.includes('CONCAT'));
  assert.ok(headlineField.computeVia.jq.length > 0);
  assert.ok(headlineField.computeVia.deps.includes('sku'));
  assert.ok(headlineField.computeVia.deps.includes('finalPrice'));
  assert.ok(def.fieldHashes.headline && def.fieldHashes.headline.length === 16);

  // 2. Pure `<schema> export fn` BXL library module (`pricing.gts`)
  let fnModRes = await prerenderer.prerenderModule({
    realm: REALM,
    url: `${REALM}pricing.gts`,
    auth: 'test-token',
  });

  assert.equal(chromiumModuleCalls, 0, 'still zero Chromium calls');
  assert.equal(fnModRes.status, 'ready');
  assert.equal(fnModRes.isStaticSchema, true);
  assert.deepEqual(fnModRes.definitions, {});
  assert.ok(fnModRes.exports.includes('applyPct'));
  assert.ok(fnModRes.functions?.applyPct);
  assert.equal(fnModRes.functions.applyPct.exported, true);
  assert.deepEqual(
    fnModRes.functions.applyPct.params.map((p) => p.name),
    ['amount', 'pct'],
  );
  assert.ok(fnModRes.functions.applyPct.body.includes('ROUND'));
});

test('SchemaBxlPrerenderer falls back to Chromium prerenderModule for legacy @field modules', async () => {
  let chromiumModuleCalls = [];
  let events = [];

  let innerChromiumStub = {
    async prerenderModule(args) {
      chromiumModuleCalls.push(args.url);
      return {
        id: args.url,
        status: 'ready',
        nonce: 'chromium-nonce',
        isShimmed: false,
        lastModified: 1,
        createdAt: 1,
        deps: [],
        definitions: {},
        exports: ['LegacyCard'],
      };
    },
    async runCommand() {
      return {};
    },
    async prerenderVisit() {
      return {};
    },
  };

  let prerenderer = createSchemaBxlPrerenderer(innerChromiumStub, {
    enabled: true,
    fetchText: async (url) => VIRTUAL_FILES.get(url) ?? null,
    onEvent: (e) => events.push(e),
  });

  let res = await prerenderer.prerenderModule({
    realm: REALM,
    url: `${REALM}legacy-card.gts`,
    auth: 'test-token',
  });

  assert.deepEqual(chromiumModuleCalls, [`${REALM}legacy-card.gts`]);
  assert.equal(res.nonce, 'chromium-nonce');
  assert.equal(events[0].outcome, 'fallback');
  assert.equal(events[0].phase, 'module');
  assert.equal(events[0].reason, 'no-schema-blocks');
});
