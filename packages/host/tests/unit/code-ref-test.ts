import type { RenderingTestContext } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import type {
  CodeRef,
  Loader,
  LooseCardResource,
} from '@cardstack/runtime-common';
import { loadCardDef, rri, visitModuleDeps } from '@cardstack/runtime-common';
import {
  getAncestor,
  identifyLineage,
  isRelativePath,
} from '@cardstack/runtime-common/code-ref';
import * as CodeRefSerializer from '@cardstack/runtime-common/serializers/code-ref';

import {
  testRealmURL,
  testRRI,
  setupCardLogs,
  setupLocalIndexing,
  setupIntegrationTestRealm,
  setupRealmCacheTeardown,
  withCachedRealmSetup,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { renderComponent } from '../helpers/render-component';
import { setupRenderingTest } from '../helpers/setup';

import type * as CardAPI from '@cardstack/base/card-api';

module('code-ref', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);
  let mockMatrixUtils = setupMockMatrix(hooks);

  let loader: Loader;

  setupRealmCacheTeardown(hooks);

  hooks.beforeEach(async function (this: RenderingTestContext) {
    loader = getService('loader-service').loader;

    await withCachedRealmSetup(async () =>
      setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {
          'person.gts': `
          import { contains, field, CardDef } from '@cardstack/base/card-api';
          import StringField from '@cardstack/base/string';
          export class Person extends CardDef {
            static displayName = 'Person';
            @field firstName = contains(StringField);
          }
        `,
          'report.gts': `
          import { CardDef, Component } from '@cardstack/base/card-api';
          class Sheet extends CardDef {
            static embedded = class extends Component<typeof this> {
              <template><p data-test-template>Sheet</p></template>
            };
          }
          class Paper extends Sheet {
            static embedded = class extends Component<typeof this> {
              <template><p data-test-template>Paper</p></template>
            };
          }
          export class Memo extends Paper {}
          export class Report extends Paper {
            static embedded = class extends Component<typeof this> {
              <template><p data-test-template>Report</p></template>
            };
          }
        `,
          'code-ref-test.ts': `
          import { contains, field, Component, CardDef } from '@cardstack/base/card-api';
          import CodeRefField from '@cardstack/base/code-ref';

          export class TestCard extends CardDef {
            @field ref = contains(CodeRefField);
            static embedded = class Embedded extends Component<typeof this> {
              <template>
                <@fields.ref />
              </template>
            };
          }
        `,
        },
      }),
    );
  });

  setupCardLogs(
    hooks,
    async () => await loader.import('@cardstack/base/card-api'),
  );

  test('can dynamically load a card definition', async function (assert) {
    let ref = {
      module: testRRI('person'),
      name: 'Person',
    };
    await loadCardDef(ref, { loader });
    let doc = {
      data: {
        attributes: { firstName: 'Mango' },
        meta: { adoptsFrom: ref },
      },
    };
    let api = await loader.import<typeof CardAPI>('@cardstack/base/card-api');
    let person = await api.createFromSerialized<any>(doc.data, doc, undefined);
    assert.strictEqual(person.firstName, 'Mango', 'card data is correct');
  });

  test('can instantiate a card that uses a code-ref field', async function (assert) {
    let adoptsFrom = {
      module: testRRI('code-ref-test'),
      name: 'TestCard',
    };
    await loadCardDef(adoptsFrom, { loader });
    let ref = {
      module: testRRI('person'),
      name: 'Person',
    };
    let doc = {
      data: {
        attributes: { ref },
        meta: { adoptsFrom },
      },
    };
    let api = await loader.import<typeof CardAPI>('@cardstack/base/card-api');
    let testCard = await api.createFromSerialized<any>(
      doc.data,
      doc,
      undefined,
    );
    assert.deepEqual(testCard.ref, ref, 'card data is correct');
  });

  test('names every ancestor of a card, whatever else has reached one its module does not export', async function (assert) {
    let { Memo, Report } = await loader.import<
      Record<string, typeof CardAPI.CardDef>
    >(testRRI('report'));
    let report = { module: testRRI('report'), name: 'Report' };
    let paper = { type: 'ancestorOf', card: report };
    let expected = [
      report,
      paper,
      { type: 'ancestorOf', card: paper },
      { module: '@cardstack/base/card-api', name: 'CardDef' },
      { module: '@cardstack/base/card-api', name: 'BaseDef' },
    ];
    let refs = () => identifyLineage(Report).map(({ ref }) => ref);
    assert.deepEqual(refs(), expected as any, 'nothing has reached them');
    getAncestor(Memo);
    assert.deepEqual(refs(), expected as any, 'reached through another card');
  });

  test("renders a card with an ancestor's template when its module does not export the ancestor", async function (assert) {
    let { Report } = await loader.import<
      Record<string, typeof CardAPI.CardDef>
    >(testRRI('report'));
    let api = await loader.import<typeof CardAPI>('@cardstack/base/card-api');
    let report: CodeRef = { module: testRRI('report'), name: 'Report' };
    let paper: CodeRef = { type: 'ancestorOf', card: report };
    let sheet: CodeRef = { type: 'ancestorOf', card: paper };
    let card = new Report();
    for (let [componentCodeRef, template] of [
      [report, 'Report'],
      [paper, 'Paper'],
      [sheet, 'Sheet'],
    ] as const) {
      await renderComponent(
        api.getComponent(card, undefined, { componentCodeRef }),
        'embedded',
      );
      assert.dom('[data-test-template]').hasText(template);
    }
  });

  test('can visit module URLs of different types of modules', async function (assert) {
    let json: LooseCardResource = {
      meta: {
        adoptsFrom: {
          module: testRRI('code-ref-test'),
          name: 'TestCard',
        },
        fields: {
          field1: {
            adoptsFrom: {
              type: 'ancestorOf',
              card: {
                module: testRRI('code-ref-test-1'),
                name: 'TestCard1',
              },
            },
          },
          field2: [
            {
              adoptsFrom: {
                type: 'fieldOf',
                card: {
                  module: testRRI('code-ref-test-3'),
                  name: 'TestCard3',
                },
                field: 'someField',
              },
            },
          ],
        },
      },
    };
    visitModuleDeps(json, (moduleURL, setModuleURL) => {
      setModuleURL(rri(moduleURL.replace('code-ref-test', 'foo-bar')));
    });
    assert.deepEqual(json, {
      meta: {
        adoptsFrom: {
          module: testRRI('foo-bar'),
          name: 'TestCard',
        },
        fields: {
          field1: {
            adoptsFrom: {
              type: 'ancestorOf',
              card: {
                module: testRRI('foo-bar-1'),
                name: 'TestCard1',
              },
            },
          },
          field2: [
            {
              adoptsFrom: {
                type: 'fieldOf',
                card: {
                  module: testRRI('foo-bar-3'),
                  name: 'TestCard3',
                },
                field: 'someField',
              },
            },
          ],
        },
      },
    });
  });

  test('serializes CodeRef modules to absolute URLs', function (assert) {
    let ref = { module: './person', name: 'Person' };
    let base = new URL(`${testRealmURL}Listing/author`);
    let doc = { data: { id: base.href } };
    let serialized = CodeRefSerializer.serialize(ref, doc, undefined, {
      relativeTo: base,
    }) as any;
    assert.strictEqual(
      serialized.module,
      `${testRealmURL}Listing/person`,
      'module is absolutized using provided base URL',
    );
  });

  test('resolves relative CodeRef modules against a prefix-form RRI base', async function (assert) {
    // A card whose own id is canonical prefix-form (a realm with a prefix
    // mapping) with a relative CodeRef module: resolution must happen in RRI
    // space and stay prefix-form, not require an http(s) base.
    let ref = { module: './person', name: 'Person' };
    let baseRRI = rri('@cardstack/catalog/Listing/author');
    let doc = { data: { id: baseRRI } };
    let serialized = CodeRefSerializer.serialize(ref, doc, undefined, {
      relativeTo: baseRRI,
    }) as any;
    assert.strictEqual(
      serialized.module,
      '@cardstack/catalog/Listing/person',
      'module resolves against the prefix-form base, preserving prefix form',
    );

    // The same resolution on the deserialize-absolute path (the field
    // deserialize protocol), which passes the base through directly. Before
    // the RRI-space fix this reached `new URL('./person', undefined)`.
    let result = await CodeRefSerializer.deserializeAbsolute.call(
      class {} as any,
      ref,
      baseRRI,
      undefined,
      {} as any,
    );
    assert.strictEqual(
      (result as any).module,
      '@cardstack/catalog/Listing/person',
      'deserializeAbsolute resolves the relative module against the prefix base',
    );
  });

  test('classifies module references by form, not by whether they parse', function (assert) {
    // `URL.canParse` answers false for a prefix-form RRI, so asking only
    // whether a value parses reads the canonical spelling of every base-realm
    // module as a relative path. `resolveAdoptsFrom` then sends it down
    // relative resolution.
    //
    // Nothing breaks today because that path passes a prefix form through
    // unchanged — which is why this is asserted directly rather than through
    // behaviour: both routes agree, so a regression would be invisible.
    for (let absolute of [
      '@cardstack/base/card-api',
      '@cardstack/catalog/Listing/author',
      'https://cardstack.com/base/card-api',
      'http://test-realm/test/person',
      'data:text/javascript,export default 1',
    ]) {
      assert.false(
        isRelativePath(absolute),
        `${absolute} is an absolute reference`,
      );
    }

    for (let relative of ['./person', '../person', 'person', '/person']) {
      assert.true(
        isRelativePath(relative),
        `${relative} is a relative reference`,
      );
    }

    assert.false(isRelativePath(undefined), 'a non-string is not a path');
  });
});
