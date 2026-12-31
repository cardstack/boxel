import { waitUntil } from '@ember/test-helpers';

import {
  CardDef,
  FieldDef,
  contains,
  containsMany,
  field,
  getFields,
  getQueryableValue,
  linksTo,
  serializeCard,
} from '@cardstack/base/card-api';
import DateField from '@cardstack/base/date';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import { bxl, expression, fx, jq } from '@cardstack/bxl';
import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import type { Realm, IndexedInstance } from '@cardstack/runtime-common';
import type { Loader } from '@cardstack/runtime-common/loader';

import {
  testRealmURL,
  setupCardLogs,
  setupLocalIndexing,
  setupIntegrationTestRealm,
} from '../helpers';
import {
  bxlTrackingPol100Renewal,
  bxlTrackingRealmContents,
} from '../helpers/cards/bxl-tracking';
import { shimTestModule } from '../helpers/identity-tags';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupRenderingTest } from '../helpers/setup';

// The core BXL-on-real-cards suite: the `expression()` factory driving
// computeVia on actual CardDef instances through the real card-api — the
// field metadata (`getFields`) that `{ as: FieldDef }` materialization
// consults, the real link-loading machinery under jq path traversal, and the
// real indexer generating search docs from BXL computeds. Plain-JSON inputs
// are covered by the bxl package's own unit suite; everything here goes
// through cards.
//
// The realm fixtures live in helpers/cards/bxl-tracking.ts and are shared
// with the platform-module suite; the factory-level dimensions (metadata,
// memoization, materialization shapes) use a purpose-built card class so
// each assertion touches only its own dimension.
module('Integration | bxl expressions on real cards', function (hooks) {
  setupRenderingTest(hooks);
  let loader: Loader;
  let realm: Realm;

  setupLocalIndexing(hooks);
  setupCardLogs(
    hooks,
    async () => await loader.import('@cardstack/base/card-api'),
  );

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    autostart: true,
  });

  hooks.beforeEach(async function () {
    loader = getService('loader-service').loader;
    ({ realm } = await setupIntegrationTestRealm({
      mockMatrixUtils,
      contents: bxlTrackingRealmContents,
    }));
    // Query-backed inverses resolve against the live index at visit time, and
    // the from-scratch pass above ran with an empty live index — POL-100's
    // claims aggregations baked in their empty-set values (that first-pass
    // contract is pinned by the platform-module suite). Re-visiting the
    // policy now that the claims are live converges them; the assertions in
    // this suite are all against the converged state.
    await realm.write(
      'Policy/pol-100.json',
      JSON.stringify(bxlTrackingPol100Renewal),
    );
  });

  async function indexedSearchDoc(id: string) {
    let entry = await realm.realmIndexQueryEngine.instance(new URL(id));
    if (!entry || entry.type === 'instance-error') {
      throw new Error(
        `expected ${id} to index cleanly, got ${JSON.stringify(entry?.error)}`,
      );
    }
    return (entry as IndexedInstance).searchDoc ?? {};
  }

  // ===========================================================================
  // The three syntax modes
  // ===========================================================================

  test('all three syntax modes drive computeVia on real fields', async function (assert) {
    let searchDoc = await indexedSearchDoc(`${testRealmURL}Policy/pol-100`);
    assert.strictEqual(
      searchDoc.premiumWithTax,
      12840,
      'plain string compiles as readable BXL',
    );
    assert.strictEqual(
      searchDoc.monthlyPayment,
      1032.8,
      'fx compiles Excel-like readable syntax (PascalCase labels)',
    );
    // `customerName` (`jq`.customer.name``) demonstrates jq mode on a field
    // that reaches its value through a `linksTo` rather than the query-backed
    // `claims` inverse — the aggregations that read that inverse are omitted
    // from the index (see the omission tests below).
    assert.strictEqual(
      searchDoc.customerName,
      'Acme Freight',
      'jq is handed straight to the jq engine',
    );
  });

  test('the bxl tag computes the same value as the bxl(fx) call', async function (assert) {
    class Quote extends CardDef {
      static displayName = 'Quote';
      @field subtotal = contains(NumberField);
      @field note = contains(StringField);
      @field viaTag = contains(StringField, {
        computeVia: bxl`ROUND(Subtotal * 1.075, 2) & " " & Note`,
      });
      @field viaCall = contains(StringField, {
        computeVia: bxl(fx`ROUND(Subtotal * 1.075, 2) & " " & Note`),
      });
    }

    let quote = new Quote({ subtotal: 99.99, note: 'net' });
    assert.strictEqual(quote.viaTag, '107.49 net');
    assert.strictEqual(quote.viaTag, quote.viaCall);
  });

  // ===========================================================================
  // Linked-card traversal
  // ===========================================================================

  test('jq paths traverse linksTo targets', async function (assert) {
    let searchDoc = await indexedSearchDoc(`${testRealmURL}Policy/pol-100`);
    assert.strictEqual(searchDoc.customerName, 'Acme Freight');
    assert.strictEqual(searchDoc.underwriterName, 'Dana Reeve');
  });

  test('a dotted path crosses two links', async function (assert) {
    // claim → policy → customer
    let searchDoc = await indexedSearchDoc(`${testRealmURL}Claim/clm-1`);
    assert.strictEqual(searchDoc.customerName, 'Acme Freight');
  });

  test('aggregations over the query-backed claims inverse are omitted from the index', async function (assert) {
    // A computed that reads the query-backed `claims` inverse derives from a
    // live search the index cannot invalidate: a write to a matching claim
    // never reindexes the policy, so a stored aggregate would go stale. Such a
    // computed is left out of the indexed document rather than baked in.
    let searchDoc = await indexedSearchDoc(`${testRealmURL}Policy/pol-100`);
    assert.strictEqual(searchDoc.paidClaimsTotal, undefined);
    assert.strictEqual(searchDoc.reservedClaimsTotal, undefined);
    assert.strictEqual(searchDoc.openClaimCount, undefined);
    // The taint is transitive: `lossRatio` reads the aggregates through fx
    // rather than the inverse directly, and is omitted on the same terms.
    assert.strictEqual(
      searchDoc.lossRatio,
      undefined,
      'a computed chained off the query-derived aggregates is omitted too',
    );
  });

  test('a formula sorts a query-backed list by what its cards hold', async function (assert) {
    // A field that holds one page of a longer result set returns the search's
    // own tracked array, as every query-backed field does while prerendering.
    // The index leaves out what a formula makes of one, so this evaluates on
    // the live card.
    await realm.write(
      'claim-log.gts',
      `
        import { CardDef, field, linksToMany } from '@cardstack/base/card-api';
        import { Claim } from './tracking';
        export class ClaimLog extends CardDef {
          @field claims = linksToMany(() => Claim, {
            query: {
              filter: {
                type: {
                  module: \`\${new URL('./tracking', import.meta.url).href}\`,
                  name: 'Claim',
                },
              },
              sort: [{ by: 'claimId', direction: 'asc' }],
              page: { size: 2 },
            },
          });
        }
      `,
    );
    await realm.write(
      'log.json',
      JSON.stringify({
        data: {
          type: 'card',
          meta: { adoptsFrom: { module: './claim-log', name: 'ClaimLog' } },
        },
      }),
    );
    await getService('realm').login(testRealmURL);
    let log = (await getService('store').get(
      `${testRealmURL}log`,
    )) as CardDef & { claims: { claimId: string }[] };
    await waitUntil(() => log.claims.length === 2, { timeout: 5000 });
    assert.deepEqual(
      log.claims.map(({ claimId }) => claimId),
      ['CLM-1', 'CLM-2'],
      'the query orders claims by id',
    );
    let byAmount = expression(
      jq`[js_sort(js_spread(.claims); [js_spread(.claims)[] | [.paidAmount]]; "a - b")[] | .claimId]`,
    );
    assert.deepEqual(byAmount.call(log), ['CLM-2', 'CLM-1']);
  });

  // ===========================================================================
  // Card-input builtins
  // ===========================================================================

  test('card-input builtins read the indexed card, its type and its location', async function (assert) {
    // The builtins read what card-api keeps on a live instance: the class's
    // displayName, the card's [meta] and a field value's [relativeTo]. Those
    // are card-api's own conventions, so they are checked here, on a card the
    // real indexer loaded, rather than only on stand-ins.
    await realm.write(
      'card-inputs.gts',
      `
        import { CardDef, FieldDef, field, contains } from '@cardstack/base/card-api';
        import NumberField from '@cardstack/base/number';
        import StringField from '@cardstack/base/string';
        import { expression } from '@cardstack/bxl';

        export class Venue extends FieldDef {
          static displayName = 'Venue';
          @field photo = contains(StringField);
          @field photoURL = contains(StringField, {
            computeVia: expression('resolveURL(Photo)'),
          });
          @field kind = contains(StringField, {
            computeVia: expression('cardDisplayName()'),
          });
        }

        export class Listing extends CardDef {
          static displayName = 'Listing';
          @field headline = contains(StringField);
          @field logo = contains(StringField);
          @field price = contains(NumberField);
          @field body = contains(StringField);
          @field venue = contains(Venue);
          @field label = contains(StringField, {
            computeVia: expression(
              'IF(ISBLANK(Headline), "Untitled " & cardDisplayName(), Headline)',
            ),
          });
          @field logoURL = contains(StringField, {
            computeVia: expression('resolveURL(Logo)'),
          });
          @field priceText = contains(StringField, {
            computeVia: expression('formatNumber(Price, 2)'),
          });
          @field wordCount = contains(NumberField, {
            computeVia: expression('words(markdownText(Body))'),
          });
          @field updated = contains(NumberField, {
            computeVia: expression('cardMeta("lastModified")'),
          });
        }
      `,
    );
    await realm.write(
      'Listing/l-1.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: {
            logo: '../images/logo.png',
            price: 1234567.5,
            body: '# Loft\n\nA **bright** loft, see [photos](./p).',
            venue: { photo: './hall.jpg' },
          },
          meta: {
            adoptsFrom: { module: '../card-inputs', name: 'Listing' },
          },
        },
      }),
    );

    let id = `${testRealmURL}Listing/l-1`;
    let entry = (await realm.realmIndexQueryEngine.instance(
      new URL(id),
    )) as IndexedInstance;
    let searchDoc = await indexedSearchDoc(id);
    assert.strictEqual(searchDoc.label, 'Untitled Listing');
    assert.strictEqual(searchDoc.logoURL, `${testRealmURL}images/logo.png`);
    assert.strictEqual(searchDoc.priceText, '1,234,567.50');
    assert.strictEqual(searchDoc.wordCount, 6);
    assert.strictEqual(
      searchDoc.venue?.photoURL,
      `${testRealmURL}Listing/hall.jpg`,
      'a field value resolves against the card it sits on',
    );
    assert.strictEqual(searchDoc.venue?.kind, 'Venue');
    assert.strictEqual(typeof searchDoc.updated, 'number');
    assert.strictEqual(
      searchDoc.updated,
      entry.instance.meta.lastModified,
      "cardMeta reads the card's own metadata, in seconds",
    );
  });

  // ===========================================================================
  // Null tolerance
  // ===========================================================================

  test('missing links propagate null through jq paths and the card still indexes', async function (assert) {
    let searchDoc = await indexedSearchDoc(`${testRealmURL}Policy/pol-200`);
    let customerName = searchDoc.customerName ?? null;
    let underwriterName = searchDoc.underwriterName ?? null;
    assert.strictEqual(customerName, null);
    assert.strictEqual(underwriterName, null);
    // The query-backed aggregation is omitted whether or not the inverse is
    // empty — omission is a property of what it reads, not of what it derives.
    assert.strictEqual(searchDoc.paidClaimsTotal, undefined);
    assert.strictEqual(searchDoc.lossRatio, undefined);
  });

  test('blank numeric fields read as 0 under Excel blank semantics', async function (assert) {
    // CLM-3 has no amounts and no policy link.
    let searchDoc = await indexedSearchDoc(`${testRealmURL}Claim/clm-3`);
    assert.strictEqual(searchDoc.incurredAmount, 0);
    assert.strictEqual(searchDoc.severityBand, 'Minor');
    let customerName = searchDoc.customerName ?? null;
    assert.strictEqual(
      customerName,
      null,
      'the two-hop path yields null when the first hop is missing',
    );
  });

  // ===========================================================================
  // Excel error sentinels
  // ===========================================================================

  test('Excel error sentinels surface as null, never a crashed compute', async function (assert) {
    let searchDoc = await indexedSearchDoc(`${testRealmURL}Policy/pol-100`);
    let notApplicable = searchDoc.notApplicable ?? null;
    let divByZero = searchDoc.divByZero ?? null;
    assert.strictEqual(notApplicable, null, '#N/A → null');
    assert.strictEqual(divByZero, null, '#DIV/0! → null');
  });

  // ===========================================================================
  // { as: FieldDef } materialization
  // ===========================================================================

  test('{ as: FieldDef } computeds that read the query inverse are omitted from the index', async function (assert) {
    // `riskBand` and `claimBands` materialize into real field instances, but
    // both derive from the query-backed `claims` inverse — `riskBand` through
    // `lossRatio`, `claimBands` directly — so both are omitted from the index
    // rather than persisted as stale structured values. (`{ as: FieldDef }`
    // materialization itself is covered below on a self-derived computed.)
    let searchDoc = await indexedSearchDoc(`${testRealmURL}Policy/pol-100`);
    assert.strictEqual(searchDoc.riskBand, undefined);
    assert.strictEqual(searchDoc.claimBands, undefined);
  });

  test('{ as: FieldDef } materializes real instances through getFields', async function (assert) {
    class BadgeField extends FieldDef {
      static displayName = 'Badge';
      @field text = contains(StringField);
    }
    class PanelField extends FieldDef {
      static displayName = 'Panel';
      @field label = contains(StringField);
      @field score = contains(NumberField);
      @field flags = containsMany(StringField);
      @field badge = contains(BadgeField);
    }
    class Quote extends CardDef {
      static displayName = 'Quote';
      @field subtotal = contains(NumberField);
      @field statusPanel = contains(PanelField, {
        computeVia: expression(
          jq`{
            label: (if .subtotal > 50 then "big" else "small" end),
            score: .subtotal,
            flags: ["checked"],
            badge: { text: "hot" }
          }`,
          { as: PanelField },
        ),
      });
      @field panels = containsMany(PanelField, {
        computeVia: expression(
          jq`[{ label: "a", score: 1 }, { label: "b", score: 2 }]`,
          { as: PanelField },
        ),
      });
    }

    let quote = new Quote({ subtotal: 100 });
    let panel = quote.statusPanel;
    assert.true(
      panel instanceof PanelField,
      'the serializer-identifiable class, not an anonymous object',
    );
    assert.strictEqual(panel.label, 'big');
    assert.strictEqual(panel.score, 100);
    assert.deepEqual([...panel.flags], ['checked']);
    // The nested shape is the discriminator between field-metadata
    // materialization and BXL's plain-copy fallback (which it degrades to
    // when no getFields bridge is registered): only the getFields walk
    // rebuilds nested contains values as their own field-def instances.
    assert.true(
      panel.badge instanceof BadgeField,
      'nested contains values materialize through the real getFields',
    );
    assert.strictEqual(panel.badge.text, 'hot');

    let panels = quote.panels;
    assert.strictEqual(panels.length, 2);
    assert.true(
      panels.every((entry: unknown) => entry instanceof PanelField),
      'every array element is materialized',
    );
    assert.deepEqual(
      panels.map((entry: PanelField & { label: string }) => entry.label),
      ['a', 'b'],
    );
  });

  test('a translated compound value serializes and indexes as the JavaScript one does', async function (assert) {
    class CurrencyField extends FieldDef {
      static displayName = 'Currency';
      @field code = contains(StringField);
    }
    class CryptoField extends CurrencyField {
      static displayName = 'Crypto';
      @field chain = contains(StringField);
    }
    class PriceField extends FieldDef {
      static displayName = 'Price';
      @field amount = contains(NumberField);
      @field currency = contains(CurrencyField);
      @field due = contains(DateField);
      @field tags = containsMany(StringField);
      @field label = contains(StringField, {
        // @js-compute-fixture: its text tells an undefined amount from a null one, which a formula reads alike
        computeVia: function (this: PriceField) {
          return `${this.amount} ${this.currency?.code}`;
        },
      });
    }
    class CostField extends FieldDef {
      static displayName = 'Cost';
      @field amount = contains(NumberField);
      @field note = contains(StringField);
      @field currency = contains(CurrencyField);
      @field tags = containsMany(StringField);
    }
    class Vendor extends CardDef {
      static displayName = 'Vendor';
      @field amount = contains(NumberField);
      @field note = contains(StringField);
      @field currency = contains(CurrencyField);
      @field tags = containsMany(StringField);
    }
    class Order extends CardDef {
      static displayName = 'Order';
      @field vendor = linksTo(Vendor);
      @field amount = contains(NumberField);
      @field currency = contains(CurrencyField);
      @field due = contains(DateField);
      @field tags = containsMany(StringField);
      @field amounts = containsMany(NumberField);
    }
    class JsOrder extends Order {
      @field price = contains(PriceField, {
        // @js-compute-fixture: the test compares the JavaScript with the formula in BxlOrder
        computeVia: function (this: JsOrder) {
          return new PriceField({
            amount: (this.amount ?? 0) * 2,
            currency: this.currency,
            due: this.due,
            tags: this.tags,
          });
        },
      });
      @field prices = containsMany(PriceField, {
        // @js-compute-fixture: the test compares the JavaScript with the formula in BxlOrder
        computeVia: function (this: JsOrder) {
          return (this.amounts ?? []).map(
            (amount) => new PriceField({ amount }),
          );
        },
      });
      @field quote = contains(PriceField, {
        // @js-compute-fixture: the test compares the JavaScript with the formula in BxlOrder
        computeVia: function (this: JsOrder) {
          if (this.amount == null) {
            return undefined;
          }
          return new PriceField({ amount: this.amount });
        },
      });
      @field quotes = containsMany(PriceField, {
        // @js-compute-fixture: the test compares the JavaScript with the formula in BxlOrder
        computeVia: function (this: JsOrder) {
          if (this.amount == null) {
            return undefined;
          }
          return [new PriceField({ amount: this.amount })];
        },
      });
      @field vendorCost = contains(CostField, {
        // @js-compute-fixture: the test compares the JavaScript with the formula in BxlOrder
        computeVia: function (this: JsOrder) {
          return new CostField({
            amount: this.vendor?.amount,
            note: this.vendor?.note,
            currency: this.vendor?.currency,
          });
        },
      });
    }
    class BxlOrder extends Order {
      @field price = contains(PriceField, {
        computeVia: bxl(
          jq`{ amount: (js_mul(if .amount == null then 0 else .amount end; 2)), currency: .currency, due: .due, tags: .tags }`,
          { as: PriceField },
        ),
      });
      @field prices = containsMany(PriceField, {
        computeVia: bxl(
          jq`[(if .amounts == null then [] else .amounts end)[] as $amount | { amount: $amount }]`,
          { as: PriceField },
        ),
      });
      @field quote = contains(PriceField, {
        computeVia: bxl(
          jq`if (.amount == null) then {} else { amount: .amount } end`,
          { as: PriceField },
        ),
      });
      @field quotes = containsMany(PriceField, {
        computeVia: bxl(
          jq`if (.amount == null) then [] else [{ amount: .amount }] end`,
          { as: PriceField },
        ),
      });
      @field vendorCost = contains(CostField, {
        computeVia: bxl(
          jq`{ amount: .vendor.amount, note: .vendor.note, currency: .vendor.currency }`,
          { as: CostField },
        ),
      });
    }
    // card-api can't serialize the `undefined` list the JavaScript gives here.
    class VendorTags extends Order {
      @field cost = contains(CostField, {
        computeVia: bxl(jq`{ tags: .vendor.tags }`, { as: CostField }),
      });
    }
    shimTestModule(loader, `${testRealmURL}orders`, {
      CurrencyField,
      CryptoField,
      PriceField,
      CostField,
      Vendor,
      JsOrder,
      BxlOrder,
      VendorTags,
    });

    for (let [name, data] of Object.entries({
      'every field, with a subclass of a nested type': () => ({
        amount: 21,
        currency: new CryptoField({ code: 'ETH', chain: 'main' }),
        due: new Date(2026, 0, 2),
        tags: ['a', 'b'],
        amounts: [1, 2],
      }),
      'a card with no values': () => ({}),
    })) {
      let js = new JsOrder(data());
      let translated = new BxlOrder(data());
      let valuesOf = (card: Order) => {
        let { attributes, meta } = serializeCard(card, {
          includeComputeds: true,
        }).data;
        let { price, prices, quote, quotes } = getQueryableValue(
          card.constructor as typeof CardDef,
          card,
        );
        return {
          serialized: [
            attributes?.price,
            attributes?.prices,
            attributes?.quote,
            attributes?.quotes,
            attributes?.vendorCost,
            meta.fields,
          ],
          searchDoc: [price, prices, quote, quotes],
        };
      };
      assert.deepEqual(valuesOf(translated), valuesOf(js), name);
    }

    let { attributes } = serializeCard(new VendorTags(), {
      includeComputeds: true,
    }).data;
    assert.deepEqual(
      (attributes?.cost as { tags: unknown }).tags,
      [],
      'a list read through an empty link',
    );
  });

  // ===========================================================================
  // Factory metadata + memoization
  // ===========================================================================

  test('factory metadata is reachable from the field definition', async function (assert) {
    class Quote extends CardDef {
      static displayName = 'Quote';
      @field subtotal = contains(NumberField);
      @field taxRate = contains(NumberField);
      @field total = contains(NumberField, {
        computeVia: expression('.subtotal * (1 + .taxRate)'),
      });
      @field rounded = contains(NumberField, {
        computeVia: expression(fx`ROUND(Subtotal, 0)`),
      });
    }

    let fields = getFields(Quote, { includeComputeds: true }) as Record<
      string,
      { computeVia?: unknown }
    >;
    let totalMeta = (fields.total.computeVia as any).bxl;
    assert.strictEqual(totalMeta.source, '.subtotal * (1 + .taxRate)');
    assert.deepEqual([...totalMeta.deps].sort(), ['subtotal', 'taxRate']);
    assert.strictEqual(totalMeta.memoize, 'microtask');

    let roundedMeta = (fields.rounded.computeVia as any).bxl;
    assert.strictEqual(roundedMeta.source, 'ROUND(Subtotal, 0)');
    assert.strictEqual(
      roundedMeta.compiledSource,
      'ROUND(.subtotal; 0)',
      'the compiled canonical jq is exposed alongside the source',
    );
  });

  test('computeVia results are memoized per card instance within a microtask', async function (assert) {
    class PanelField extends FieldDef {
      static displayName = 'Panel';
      @field label = contains(StringField);
    }
    class Quote extends CardDef {
      static displayName = 'Quote';
      @field subtotal = contains(NumberField);
      @field panel = contains(PanelField, {
        computeVia: expression(jq`{ label: "memoized" }`, { as: PanelField }),
      });
      @field doubled = contains(NumberField, {
        computeVia: bxl(jq`.subtotal * 2`),
      });
      @field freshPanel = contains(PanelField, {
        computeVia: expression(jq`{ label: "fresh" }`, {
          as: PanelField,
          memoize: false,
        }),
      });
    }

    let quote = new Quote({ subtotal: 1 });
    let fields = getFields(Quote, { includeComputeds: true }) as Record<
      string,
      { computeVia?: (this: object) => unknown }
    >;
    let computePanel = fields.panel.computeVia!;
    let computeFresh = fields.freshPanel.computeVia!;

    let first = computePanel.call(quote);
    let second = computePanel.call(quote);
    assert.strictEqual(
      first,
      second,
      'synchronous re-reads within a microtask return the cached value',
    );

    assert.strictEqual(quote.doubled, 2);
    quote.subtotal = 5;
    assert.strictEqual(
      quote.doubled,
      2,
      'a write does not clear the cached value within the microtask',
    );
    await Promise.resolve();
    assert.strictEqual(
      quote.doubled,
      10,
      'the write is seen once the microtask ends',
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    let third = computePanel.call(quote);
    assert.notStrictEqual(
      third,
      first,
      'the cache expires with the microtask cycle',
    );
    assert.strictEqual((third as any).label, 'memoized');

    assert.notStrictEqual(
      computeFresh.call(quote),
      computeFresh.call(quote),
      'memoize: false disables the per-instance cache',
    );
  });
});
