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
