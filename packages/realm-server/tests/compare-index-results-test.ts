import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  compareIndexResults,
  describeDifference,
  type ComparedCardError,
  type ComparedCardResult,
  type IndexResultComparison,
  type NodeIndexResult,
} from '@cardstack/runtime-common/index-runner/compare-index-results';
import type { IndexVisitOutput } from '@cardstack/runtime-common/index-runner/index-visit-producer';
import { compareVisits } from '@cardstack/runtime-common/helpers/row-parity';
import type { BrokenLinkSummary } from '@cardstack/runtime-common';
import { runNativeJq } from '@cardstack/bxl';

const realm = 'http://test-realm/';
const personModule = `${realm}person`;
const nameFieldModule = `${realm}name-field`;
const templateOnlyModule = `${realm}fancy-avatar`;
const commandModule = `${realm}approve-chain-step-command`;
const otherRealmCard = 'http://other-realm/Person/2';
const staticImportGraph = new Set([
  personModule,
  nameFieldModule,
  templateOnlyModule,
]);
const modules = new Set([...staticImportGraph, commandModule]);
const schemaModules = new Set([personModule, nameFieldModule]);
const options = {
  staticImportGraph,
  isModule: (dep: string) => modules.has(dep),
  isSchemaModule: (dep: string) => schemaModules.has(dep),
};

function cardResult(
  overrides: Partial<ComparedCardResult> = {},
): ComparedCardResult {
  return {
    kind: 'card',
    sourceContentHash: 'hash-1',
    serialized: {
      data: {
        id: `${realm}Person/1`,
        type: 'card',
        attributes: { name: 'Mango', nicknames: ['Mangy', 'Goat'] },
        relationships: {
          friend: { links: { self: '../Person/2' } },
        },
        meta: { adoptsFrom: { module: '../person', name: 'Person' } },
      },
    },
    searchDoc: {
      name: 'Mango',
      nicknames: ['Mangy', 'Goat'],
      friend: { id: `${realm}Person/2` },
    },
    types: [
      `${personModule}/Person`,
      'https://cardstack.com/base/card-api/CardDef',
    ],
    displayNames: ['Person', 'Card'],
    deps: [personModule, nameFieldModule, `${realm}Person/2.json`],
    relationshipLinks: [`${realm}Person/2.json`],
    brokenLinks: [],
    ...overrides,
  };
}

function compare(
  browser: Parameters<typeof compareIndexResults>[0],
  node: NodeIndexResult,
) {
  return compareIndexResults(browser, node, options);
}

module(basename(import.meta.filename), function () {
  module('normalization and documents', function () {
    test('identical results match, whatever their key order', function (assert) {
      let browser = cardResult();
      let node = cardResult({
        searchDoc: {
          friend: { id: `${realm}Person/2` },
          nicknames: ['Mangy', 'Goat'],
          name: 'Mango',
        },
      });
      assert.deepEqual(compare(browser, node), {
        verdict: 'match',
        differences: [],
      });
    });

    test('a key that is null on one side and absent on the other is a mismatch', function (assert) {
      let browser = cardResult({
        searchDoc: { name: 'Mango', cardInfo: { notes: null } },
      });
      let node = cardResult({
        searchDoc: { name: 'Mango', cardInfo: {} },
      });
      assert.deepEqual(compare(browser, node), {
        verdict: 'mismatch',
        differences: [
          {
            column: 'search_doc',
            path: 'cardInfo.notes',
            nullVersusAbsent: true,
          },
        ],
      });
    });

    test('a key whose value is undefined is absent', function (assert) {
      let browser = cardResult({ searchDoc: { name: 'Mango' } });
      let node = cardResult({ searchDoc: { name: 'Mango', notes: undefined } });
      assert.strictEqual(compare(browser, node).verdict, 'match');
    });

    test('a reordered containsMany is a mismatch at each moved item', function (assert) {
      let browser = cardResult();
      let node = cardResult({
        serialized: {
          data: {
            id: `${realm}Person/1`,
            type: 'card',
            attributes: { name: 'Mango', nicknames: ['Goat', 'Mangy'] },
            relationships: { friend: { links: { self: '../Person/2' } } },
            meta: { adoptsFrom: { module: '../person', name: 'Person' } },
          },
        },
      });
      assert.deepEqual(compare(browser, node), {
        verdict: 'mismatch',
        differences: [
          { column: 'pristine_doc', path: 'data.attributes.nicknames[0]' },
          { column: 'pristine_doc', path: 'data.attributes.nicknames[1]' },
        ],
      });
    });

    test('an array that is longer on one side differs at each extra item', function (assert) {
      let browser = cardResult({ searchDoc: { tags: ['a'] } });
      let node = cardResult({ searchDoc: { tags: ['a', 'b', 'c'] } });
      assert.deepEqual(compare(browser, node).differences, [
        { column: 'search_doc', path: 'tags[1]' },
        { column: 'search_doc', path: 'tags[2]' },
      ]);
    });

    test('links.self is compared as spelled, not resolved', function (assert) {
      let browser = cardResult();
      let node = cardResult({
        serialized: {
          data: {
            id: `${realm}Person/1`,
            type: 'card',
            attributes: { name: 'Mango', nicknames: ['Mangy', 'Goat'] },
            relationships: {
              friend: { links: { self: `${realm}Person/2` } },
            },
            meta: { adoptsFrom: { module: '../person', name: 'Person' } },
          },
        },
      });
      assert.deepEqual(compare(browser, node).differences, [
        {
          column: 'pristine_doc',
          path: 'data.relationships.friend.links.self',
        },
      ]);
    });

    test('a link the browser spelled by its loaded target is an allowed difference', function (assert) {
      let catalog = 'https://catalog.test/catalog/';
      let result = (id: string, self: string | null) =>
        cardResult({
          serialized: {
            data: {
              id,
              type: 'card',
              relationships: { 'cardInfo.theme': { links: { self } } },
              meta: { realmURL: id.startsWith(realm) ? realm : catalog },
            },
          },
        });
      let compareLinks = (
        id: string,
        browser: string | null,
        node: string | null,
      ) =>
        compareIndexResults(result(id, browser), result(id, node), {
          ...options,
          unresolveURL: (url) => url.replace(catalog, '@cardstack/catalog/'),
        });
      let inPrefix = '@cardstack/catalog/cards/one';
      let inURL = `${realm}cards/one`;
      let dark = '@cardstack/catalog/themes/dark';
      for (let [id, browser, node] of [
        [inPrefix, dark, '../themes/dark'],
        [inPrefix, dark, '../themes/dark.json'],
        [inPrefix, dark, `${dark}.json`],
        [inPrefix, '@cardstack/catalog/a.json', '../a.json'],
        [inURL, dark, `${catalog}themes/dark`],
        // The spelling Node keeps for a file that holds the full URL.
        [inPrefix, dark, `${catalog}themes/dark`],
        [inURL, '../themes/dark', '../themes/dark.json'],
      ]) {
        assert.deepEqual(
          compareLinks(id, browser, node),
          {
            verdict: 'match',
            differences: [
              {
                column: 'pristine_doc',
                path: 'data.relationships["cardInfo.theme"].links.self',
                code: 'loaded-link-spelling',
              },
            ],
          },
          `${browser} for ${node}`,
        );
      }
      for (let [id, browser, node] of [
        [inPrefix, dark, '../themes/light'],
        [inPrefix, dark, './themes/dark'],
        // The right card, spelled as the Node result never does.
        [inPrefix, dark, './../themes/dark'],
        [inPrefix, dark, '$REALM/themes/dark'],
        [inURL, `${realm}themes/dark`, `${realm}themes/dark.json`],
        // The Node result never spells a link by its target's id itself.
        [inPrefix, '../themes/dark', dark],
        [inURL, '../themes/dark', `${realm}themes/dark`],
        [inURL, '../themes/dark.json', '../themes/dark'],
        [inPrefix, dark, null],
        [inPrefix, null, '../themes/dark'],
      ]) {
        let { verdict, differences } = compareLinks(id!, browser, node);
        assert.strictEqual(verdict, 'mismatch', `${browser} for ${node}`);
        assert.strictEqual(differences[0].code, undefined);
      }
    });

    test('the id a search doc holds for a link it does not expand may be spelled by the loaded target', function (assert) {
      let catalog = 'https://catalog.test/catalog/';
      let dark = '@cardstack/catalog/themes/dark';
      let compareThemes = (
        browser: unknown,
        node: unknown,
        unexpandedLinks = ['cardInfo.theme'],
      ) =>
        compareIndexResults(
          cardResult({ searchDoc: { cardInfo: { theme: browser } } }),
          {
            ...cardResult({ searchDoc: { cardInfo: { theme: node } } }),
            unexpandedLinks,
          },
          {
            ...options,
            unresolveURL: (url) => url.replace(catalog, '@cardstack/catalog/'),
          },
        );
      for (let [browser, node] of [
        [dark, `${catalog}themes/dark`],
        [dark, `${dark}.json`],
        // A link the tab hasn't loaded, resolved against the card's URL.
        [`${catalog}themes/dark`, dark],
        [`${realm}a`, `${realm}a.json`],
      ]) {
        assert.deepEqual(
          compareThemes({ id: browser }, { id: node }),
          {
            verdict: 'match',
            differences: [
              {
                column: 'search_doc',
                path: 'cardInfo.theme.id',
                code: 'loaded-link-spelling',
              },
            ],
          },
          `${browser} for ${node}`,
        );
      }
      for (let [browser, node] of [
        [{ id: dark }, { id: `${catalog}themes/light` }],
        [{ id: `${catalog}themes/light` }, { id: dark }],
        // The browser writes the target's own id or the card's spelling, and
        // the Node result the card's.
        [{ id: `${realm}a.json` }, { id: `${realm}a` }],
        // An expanded target has one spelling.
        [
          { id: dark, name: 'Dark' },
          { id: `${dark}.json`, name: 'Dark' },
        ],
      ]) {
        let { verdict, differences } = compareThemes(browser, node);
        assert.strictEqual(verdict, 'mismatch', JSON.stringify(node));
        assert.strictEqual(differences[0].code, undefined);
      }
      assert.strictEqual(
        compareThemes({ id: `${realm}a` }, { id: `${realm}a.json` }, [])
          .verdict,
        'mismatch',
        'data shaped like a link that is not one',
      );
    });

    test('a key that is not an identifier is quoted in the path', function (assert) {
      let browser = cardResult({
        serialized: {
          data: { relationships: { 'friends.0': { links: { self: './a' } } } },
        },
      });
      let node = cardResult({
        serialized: {
          data: { relationships: { 'friends.0': { links: { self: './b' } } } },
        },
      });
      assert.deepEqual(compare(browser, node).differences, [
        {
          column: 'pristine_doc',
          path: 'data.relationships["friends.0"].links.self',
        },
      ]);
    });

    test('types and display names must be equal in order', function (assert) {
      let browser = cardResult();
      let node = cardResult({
        types: [...cardResult().types!].reverse(),
        displayNames: ['Person'],
      });
      assert.deepEqual(compare(browser, node), {
        verdict: 'mismatch',
        differences: [
          { column: 'types', path: '[0]' },
          { column: 'types', path: '[1]' },
          { column: 'display_names', path: '[1]' },
        ],
      });
    });
  });

  module('deps and relationship_deps', function () {
    test('a module the Node deps leave out and its render edge covers is narrower-index-edge', function (assert) {
      let browser = cardResult({
        deps: [...cardResult().deps, templateOnlyModule],
      });
      let node: NodeIndexResult = {
        ...cardResult(),
        renderEdgeModules: [personModule, nameFieldModule, templateOnlyModule],
      };
      assert.deepEqual(compare(browser, node), {
        verdict: 'match',
        differences: [
          {
            column: 'deps',
            path: '',
            url: templateOnlyModule,
            code: 'narrower-index-edge',
          },
        ],
      });
    });

    test('a schema module the Node deps leave out is a mismatch, even when its render edge holds it', function (assert) {
      let node: NodeIndexResult = {
        ...cardResult({ deps: [nameFieldModule, `${realm}Person/2.json`] }),
        renderEdgeModules: [personModule, nameFieldModule],
      };
      let expected: IndexResultComparison = {
        verdict: 'mismatch',
        differences: [{ column: 'deps', path: '', url: personModule }],
      };
      assert.deepEqual(compare(cardResult(), node), expected);
      assert.deepEqual(
        compareIndexResults(cardResult(), node, {
          ...options,
          isSchemaModule: () => false,
        }),
        expected,
        "the modules of the browser's own types are schema modules, whatever the caller says",
      );
    });

    test('a type past the first bundled one is no schema module of its own', function (assert) {
      let image = '@cardstack/base/image';
      let cardAPI = '@cardstack/base/card-api';
      let types = [
        `${personModule}/Person`,
        `${image}/default`,
        `${cardAPI}/CardDef`,
      ];
      let deps = [...cardResult().deps, image, cardAPI];
      let compareWithout = (dep: string) =>
        compareIndexResults(
          cardResult({ types, deps }),
          {
            ...cardResult({ types, deps: deps.filter((d) => d !== dep) }),
            renderEdgeModules: [personModule, image, cardAPI],
          },
          {
            staticImportGraph: new Set([...staticImportGraph, image, cardAPI]),
            isModule: (dep) => dep === image || dep === cardAPI,
            isSchemaModule: () => false,
          },
        );
      assert.deepEqual(compareWithout(cardAPI), {
        verdict: 'match',
        differences: [
          {
            column: 'deps',
            path: '',
            url: cardAPI,
            code: 'narrower-index-edge',
          },
        ],
      });
      assert.deepEqual(compareWithout(image), {
        verdict: 'mismatch',
        differences: [{ column: 'deps', path: '', url: image }],
      });
    });

    test('a module neither Node edge holds and no reached definition imports is browser-overcapture', function (assert) {
      let browser = cardResult({ deps: [...cardResult().deps, commandModule] });
      assert.deepEqual(compare(browser, cardResult()), {
        verdict: 'match',
        differences: [
          {
            column: 'relationship_deps',
            path: '',
            url: commandModule,
            code: 'browser-overcapture',
          },
        ],
      });
    });

    test('a module neither Node edge holds that a reached definition imports is a mismatch', function (assert) {
      let browser = cardResult({
        deps: [...cardResult().deps, templateOnlyModule],
      });
      assert.deepEqual(compare(browser, cardResult()), {
        verdict: 'mismatch',
        differences: [
          { column: 'relationship_deps', path: '', url: templateOnlyModule },
        ],
      });
    });

    test('deps are compared as a set', function (assert) {
      let browser = cardResult();
      let node = cardResult({ deps: [...cardResult().deps].reverse() });
      assert.strictEqual(compare(browser, node).verdict, 'match');
    });

    test('a card dep on one side only is a mismatch, even when both link to it', function (assert) {
      let extraCard = `${realm}Person/3.json`;
      let links = [`${realm}Person/2.json`, extraCard];
      let browser = cardResult({
        deps: [...cardResult().deps, extraCard],
        relationshipLinks: links,
      });
      let node = cardResult({ relationshipLinks: links });
      assert.deepEqual(compare(browser, node), {
        verdict: 'mismatch',
        differences: [{ column: 'deps', path: '', url: extraCard }],
      });
      assert.deepEqual(
        compare(
          cardResult(),
          cardResult({ deps: [...cardResult().deps, extraCard] }),
        ),
        {
          verdict: 'mismatch',
          differences: [{ column: 'deps', path: '', url: extraCard }],
        },
      );
    });

    test('relationship links must be equal exactly', function (assert) {
      let browser = cardResult();
      let node = cardResult({
        relationshipLinks: [`${realm}Person/2.json`, `${realm}Person/3.json`],
      });
      assert.deepEqual(compare(browser, node), {
        verdict: 'mismatch',
        differences: [
          {
            column: 'relationship_deps',
            path: '',
            url: `${realm}Person/3.json`,
          },
        ],
      });
    });
    test('a card in another realm, spelled without an extension, is a card dep', function (assert) {
      let browser = cardResult({
        deps: [...cardResult().deps, otherRealmCard],
      });
      assert.deepEqual(compare(browser, cardResult()), {
        verdict: 'mismatch',
        differences: [{ column: 'deps', path: '', url: otherRealmCard }],
      });
    });

    test('a static import graph that misses the Node render edge is refused', function (assert) {
      assert.throws(
        () =>
          compareIndexResults(
            cardResult(),
            { ...cardResult(), renderEdgeModules: [personModule] },
            { ...options, staticImportGraph: new Set() },
          ),
        /staticImportGraph is missing modules the Node render edge holds/,
      );
    });

    test('relationship links supplied by one side only are a mismatch', function (assert) {
      assert.deepEqual(
        compare(cardResult(), cardResult({ relationshipLinks: undefined })),
        {
          verdict: 'mismatch',
          differences: [{ column: 'relationship_deps', path: '' }],
        },
      );
    });
  });

  module('broken links', function () {
    const missing = {
      fieldName: 'friend',
      reference: `${realm}Person/9`,
      kind: 'not-found' as const,
    };
    const unloaded = {
      fieldName: 'bestFriend',
      reference: `${realm}Person/8`,
      kind: 'not-found' as const,
    };

    test('broken links the Node producer adds are extra-broken-links', function (assert) {
      let browser = cardResult({ brokenLinks: [missing] });
      let node = cardResult({ brokenLinks: [unloaded, missing] });
      assert.deepEqual(compare(browser, node), {
        verdict: 'match',
        differences: [
          {
            column: 'diagnostics.brokenLinks',
            path: 'bestFriend',
            url: unloaded.reference,
            code: 'extra-broken-links',
          },
        ],
      });
    });

    test('a broken link may spell its realm by the prefix or the URL', function (assert) {
      let catalog = 'https://catalog.test/catalog/';
      let brokenAt = (reference: string) =>
        cardResult({ brokenLinks: [{ ...missing, reference }] });
      let compareAt = (browser: string, node: string) =>
        compareIndexResults(brokenAt(browser), brokenAt(node), {
          ...options,
          unresolveURL: (url) => url.replace(catalog, '@cardstack/catalog/'),
        });
      assert.deepEqual(
        compareAt(`${catalog}License/mit`, '@cardstack/catalog/License/mit'),
        { verdict: 'match', differences: [] },
      );
      assert.strictEqual(
        compareAt(`${catalog}License/mit`, '@cardstack/catalog/License/gpl')
          .verdict,
        'mismatch',
      );
    });

    test('the Node dep on the target of a broken link it adds is extra-broken-links', function (assert) {
      let browser = cardResult();
      let depOn = (id: string) =>
        cardResult({
          brokenLinks: [unloaded],
          deps: [...browser.deps, `${id}.json`],
        });
      assert.deepEqual(compare(browser, depOn(unloaded.reference)), {
        verdict: 'match',
        differences: [
          {
            column: 'deps',
            path: '',
            url: `${unloaded.reference}.json`,
            code: 'extra-broken-links',
          },
          {
            column: 'diagnostics.brokenLinks',
            path: 'bestFriend',
            url: unloaded.reference,
            code: 'extra-broken-links',
          },
        ],
      });
      assert.strictEqual(
        compare(browser, depOn(`${realm}Person/7`)).verdict,
        'mismatch',
        'a dep on any other card',
      );
    });

    test('a broken link whose target the browser loaded is a mismatch', function (assert) {
      let loadedTarget = {
        fieldName: 'friend',
        reference: `${realm}Person/2`,
        kind: 'not-found' as const,
      };
      assert.deepEqual(
        compare(cardResult(), cardResult({ brokenLinks: [loadedTarget] })),
        {
          verdict: 'mismatch',
          differences: [
            {
              column: 'diagnostics.brokenLinks',
              path: 'friend',
              url: loadedTarget.reference,
            },
          ],
        },
      );
    });

    test('a broken link to a target the browser failed to load through another field is extra-broken-links', function (assert) {
      // The render tried the target, so it is in the browser's deps, but the
      // load failed: the browser lists it broken under the field it loaded.
      let viaFriend = {
        fieldName: 'friend',
        reference: `${realm}Person/2`,
        kind: 'not-found' as const,
      };
      let viaBestFriend = { ...viaFriend, fieldName: 'bestFriend' };
      assert.deepEqual(
        compare(
          cardResult({ brokenLinks: [viaFriend] }),
          cardResult({ brokenLinks: [viaFriend, viaBestFriend] }),
        ),
        {
          verdict: 'match',
          differences: [
            {
              column: 'diagnostics.brokenLinks',
              path: 'bestFriend',
              url: viaFriend.reference,
              code: 'extra-broken-links',
            },
          ],
        },
      );
    });

    test('a broken link only the browser found is a mismatch', function (assert) {
      let browser = cardResult({ brokenLinks: [missing] });
      assert.deepEqual(compare(browser, cardResult()), {
        verdict: 'mismatch',
        differences: [
          {
            column: 'diagnostics.brokenLinks',
            path: 'friend',
            url: missing.reference,
          },
        ],
      });
    });
  });

  module('errors and nulled fields', function () {
    function errorResult(
      error: Partial<ComparedCardError['error']> = {},
      deps: string[] = [personModule],
    ): ComparedCardError {
      return {
        kind: 'error',
        sourceContentHash: null,
        error: { type: 'instance-error', status: 500, ...error },
        deps,
      };
    }

    test('errors match on their type, status and code', function (assert) {
      assert.strictEqual(
        compare(errorResult(), errorResult()).verdict,
        'match',
      );
      for (let other of [
        errorResult({ code: 'renderTimeout' }),
        errorResult({ status: 404 }),
        errorResult({ type: 'module-error' }),
      ]) {
        assert.deepEqual(compare(errorResult(), other), {
          verdict: 'mismatch',
          differences: [{ column: 'error_doc', path: '' }],
        });
      }
    });

    test('error deps follow the deps rule', function (assert) {
      assert.deepEqual(compare(errorResult(), errorResult({}, [])), {
        verdict: 'mismatch',
        differences: [{ column: 'deps', path: '', url: personModule }],
      });
      assert.strictEqual(
        compare(errorResult({}, []), errorResult()).verdict,
        'match',
        'the browser had not got to a module when it failed',
      );
    });

    test('an error on one side only is a mismatch', function (assert) {
      assert.deepEqual(
        compare(cardResult(), {
          ...errorResult({ status: 404 }),
          sourceContentHash: 'hash-1',
        }),
        {
          verdict: 'mismatch',
          differences: [{ column: 'error_doc', path: '' }],
        },
      );
    });

    test('a Node computed-cycle null where the browser render overflowed its stack is computed-cycle', function (assert) {
      let cycle: NodeIndexResult = {
        ...cardResult({ searchDoc: { name: 'Mango', summary: null } }),
        nulledFields: [{ field: 'summary', reason: 'computed-cycle' }],
      };
      let overflow = errorResult({ code: 'stack-overflow' });
      assert.deepEqual(compare(overflow, cycle), {
        verdict: 'match',
        differences: [
          { column: 'error_doc', path: '', code: 'computed-cycle' },
        ],
      });
      assert.strictEqual(
        compare(errorResult({ status: 404 }), cycle).verdict,
        'mismatch',
        'a browser error that is not a stack overflow is a mismatch',
      );
      assert.strictEqual(
        compare(overflow, {
          ...cycle,
          nulledFields: [{ field: 'missing', reason: 'computed-cycle' }],
        }).verdict,
        'mismatch',
        'a reported field that is not null in the Node result is a mismatch',
      );
      assert.deepEqual(
        compare(overflow, { ...cycle, deps: [] }),
        {
          verdict: 'mismatch',
          differences: [
            { column: 'error_doc', path: '', code: 'computed-cycle' },
            { column: 'deps', path: '', url: personModule },
          ],
        },
        'the Node result must cover the deps the browser recorded before overflowing',
      );
      assert.deepEqual(
        compare(
          { ...overflow, types: [`${personModule}/Person`] },
          { ...cycle, types: [`${nameFieldModule}/Name`] },
        ),
        {
          verdict: 'mismatch',
          differences: [
            { column: 'error_doc', path: '', code: 'computed-cycle' },
            { column: 'types', path: '' },
          ],
        },
        'the Node types must start with the partial types the browser got to',
      );
    });

    test('a field the Node producer nulled in place of fallback text is fallback-null', function (assert) {
      let browser = cardResult({
        serialized: { data: { attributes: { title: 'Job listing' } } },
        searchDoc: { title: 'Job listing' },
      });
      let nulled = cardResult({
        serialized: { data: { attributes: { title: null } } },
        searchDoc: { title: null },
      });
      let reported = [
        {
          field: 'title',
          reason: 'fallback-null' as const,
          fallback: 'Job listing',
        },
      ];
      assert.deepEqual(
        compare(browser, { ...nulled, nulledFields: reported }),
        {
          verdict: 'match',
          differences: [
            {
              column: 'pristine_doc',
              path: 'data.attributes.title',
              code: 'fallback-null',
            },
            { column: 'search_doc', path: 'title', code: 'fallback-null' },
          ],
        },
      );
      assert.deepEqual(
        compare(browser, {
          ...nulled,
          searchDoc: {},
          nulledFields: reported,
        }).differences.map((d) => d.code),
        ['fallback-null', 'fallback-null'],
        'a search doc may leave the value out',
      );
      assert.strictEqual(
        compare(browser, nulled).verdict,
        'mismatch',
        'without the Node producer reporting it, the same null is a mismatch',
      );
      assert.strictEqual(
        compare(browser, {
          ...cardResult({
            serialized: { data: { attributes: { title: 'Other' } } },
            searchDoc: { title: 'Other' },
          }),
          nulledFields: reported,
        }).verdict,
        'mismatch',
        'a reported field that holds a value other than null is a mismatch',
      );
      assert.strictEqual(
        compare(cardResult({ serialized: {}, searchDoc: {} }), {
          ...cardResult({ serialized: {}, searchDoc: { title: null } }),
          nulledFields: reported,
        }).verdict,
        'mismatch',
        'a reported field absent from the browser result is null versus absent',
      );
      assert.strictEqual(
        compare(cardResult({ serialized: {}, searchDoc: { title: 7 } }), {
          ...cardResult({ serialized: {}, searchDoc: { title: null } }),
          nulledFields: reported,
        }).verdict,
        'mismatch',
        'a reported field the browser filled with something other than text is a mismatch',
      );
      assert.strictEqual(
        compare(
          cardResult({
            serialized: { data: { attributes: { title: 'Senior Engineer' } } },
            searchDoc: { title: 'Senior Engineer' },
          }),
          { ...nulled, nulledFields: reported },
        ).verdict,
        'mismatch',
        'a browser value other than the fallback text is a mismatch: the JavaScript succeeded',
      );
      assert.deepEqual(
        compare(browser, {
          ...nulled,
          nulledFields: [{ field: 'title', reason: 'fallback-null' }],
        }).differences.map((d) => d.code),
        ['fallback-null-unverified', 'fallback-null-unverified'],
        'without the fallback text, the difference is counted as unverified',
      );
    });

    test('a nulled field inside a containsMany item is matched by its index', function (assert) {
      let items = (title: string | null) => [{ title: 'kept' }, { title }];
      assert.deepEqual(
        compare(
          cardResult({
            serialized: { data: { attributes: { items: items('n/a') } } },
            searchDoc: { items: items('n/a') },
          }),
          {
            ...cardResult({
              serialized: { data: { attributes: { items: items(null) } } },
              searchDoc: { items: items(null) },
            }),
            nulledFields: [
              {
                field: 'items[1].title',
                reason: 'fallback-null',
                fallback: 'n/a',
              },
            ],
          },
        ),
        {
          verdict: 'match',
          differences: [
            {
              column: 'pristine_doc',
              path: 'data.attributes.items[1].title',
              code: 'fallback-null',
            },
            {
              column: 'search_doc',
              path: 'items[1].title',
              code: 'fallback-null',
            },
          ],
        },
      );
      assert.deepEqual(
        compare(errorResult({ code: 'stack-overflow' }), {
          ...cardResult({ searchDoc: { items: [{ summary: null }] } }),
          nulledFields: [
            { field: 'items[0].summary', reason: 'computed-cycle' },
          ],
        }).differences.map((d) => d.code),
        ['computed-cycle'],
        'a computed cycle inside an item is found in the Node search doc',
      );
    });

    test('a nulled field whose name is not an identifier is matched by its quoted path', function (assert) {
      assert.strictEqual(
        compare(
          cardResult({ serialized: {}, searchDoc: { 'job-title': 'x' } }),
          {
            ...cardResult({ serialized: {}, searchDoc: { 'job-title': null } }),
            nulledFields: [{ field: 'job-title', reason: 'fallback-null' }],
          },
        ).verdict,
        'match',
      );
    });
  });

  module('undefined reads', function () {
    // The card's file omits `tax` and `lastName`. A JavaScript computeVia
    // reads an omitted field as `undefined`, and its translation reads it as
    // `null`.
    let stored = { price: 5, firstName: 'Ada' };
    let fromFile = stored as typeof stored & {
      tax?: number;
      lastName?: string;
    };
    // The JavaScript bodies, `this.price + this.tax` and
    // `` `${this.firstName} ${this.lastName}` ``, stored as JSON.
    let javascript = JSON.parse(
      JSON.stringify({
        total: fromFile.price + (fromFile.tax as number),
        fullName: `${fromFile.firstName} ${fromFile.lastName}`,
      }),
    );
    // Their translations, run over the file's fields.
    let bxl = {
      total: runNativeJq('js_add(.price; .tax)', stored).outputs[0],
      fullName: runNativeJq(
        'js_add(js_add(js_string(.firstName); " "); js_string(.lastName))',
        stored,
      ).outputs[0],
    };
    let resultWith = (computed: Record<string, unknown>) =>
      cardResult({
        serialized: { data: { attributes: { ...stored, ...computed } } },
        searchDoc: { ...stored, ...computed },
      });

    test('the JavaScript and its translation differ on an omitted string and number field', function (assert) {
      assert.deepEqual(javascript, { total: null, fullName: 'Ada undefined' });
      assert.deepEqual(bxl, { total: 5, fullName: 'Ada null' });
    });

    test('a read through an empty link differs the same way and is undefined-read', function (assert) {
      // `` `by ${this.author?.name}` `` with no author, and its translation.
      let noAuthor = { author: null } as { author: { name: string } | null };
      let javascriptByline = `by ${noAuthor.author?.name}`;
      let bxlByline = runNativeJq(
        'js_add("by "; js_string(.author.name))',
        noAuthor,
      ).outputs[0];
      assert.deepEqual(
        [javascriptByline, bxlByline],
        ['by undefined', 'by null'],
      );
      assert.strictEqual(
        compare(resultWith({ byline: javascriptByline }), {
          ...resultWith({ byline: bxlByline }),
          undefinedReads: ['byline'],
        }).verdict,
        'match',
      );
    });

    test('a difference in a computed field that read an omitted field is undefined-read', function (assert) {
      let comparison = compare(resultWith(javascript), {
        ...resultWith(bxl),
        undefinedReads: ['total', 'fullName'],
      });
      assert.deepEqual(comparison, {
        verdict: 'match',
        differences: [
          {
            column: 'pristine_doc',
            path: 'data.attributes.fullName',
            code: 'undefined-read',
          },
          {
            column: 'pristine_doc',
            path: 'data.attributes.total',
            code: 'undefined-read',
          },
          {
            column: 'search_doc',
            path: 'fullName',
            code: 'undefined-read',
          },
          { column: 'search_doc', path: 'total', code: 'undefined-read' },
        ],
      });
      assert.strictEqual(
        compare(resultWith(javascript), resultWith(bxl)).verdict,
        'mismatch',
        'without the Node producer reporting the reads, the same values are a mismatch',
      );
      assert.deepEqual(
        compare(resultWith(javascript), {
          ...resultWith(bxl),
          undefinedReads: ['total'],
        }).differences.filter((d) => !d.code),
        [
          { column: 'pristine_doc', path: 'data.attributes.fullName' },
          { column: 'search_doc', path: 'fullName' },
        ],
        'only the reported fields are allowed to differ',
      );
    });

    test('covers a reported field and its value, not a field whose name extends it', function (assert) {
      let comparison = compare(
        resultWith({
          summary: { label: 'undefined units', count: null },
          summaryNote: 'a',
        }),
        {
          ...resultWith({
            summary: { label: 'null units', count: 2 },
            summaryNote: 'b',
          }),
          undefinedReads: ['summary'],
        },
      );
      assert.deepEqual(
        comparison.differences
          .filter((d) => d.column === 'search_doc')
          .map(({ path, code }) => [path, code ?? null]),
        [
          ['summary.count', 'undefined-read'],
          ['summary.label', 'undefined-read'],
          ['summaryNote', null],
        ],
      );
      assert.strictEqual(comparison.verdict, 'mismatch');
    });

    test('names a computed in every containsMany element once, without indices', function (assert) {
      let browser = resultWith({
        items: [{ total: 7 }, { total: null }],
        tags: ['red', 'undefined'],
      });
      let node = resultWith({
        items: [{ total: 7 }, { total: 5 }],
        tags: ['red', 'null'],
      });
      assert.deepEqual(
        compare(browser, {
          ...node,
          undefinedReads: ['items.total', 'tags'],
        }),
        {
          verdict: 'match',
          differences: [
            {
              column: 'pristine_doc',
              path: 'data.attributes.items[1].total',
              code: 'undefined-read',
            },
            {
              column: 'pristine_doc',
              path: 'data.attributes.tags[1]',
              code: 'undefined-read',
            },
            {
              column: 'search_doc',
              path: 'items[1].total',
              code: 'undefined-read',
            },
            {
              column: 'search_doc',
              path: 'tags[1]',
              code: 'undefined-read',
            },
          ],
        },
      );
    });

    test('allows only the differences undefined and null make', function (assert) {
      let verdict = (browserValue: unknown, nodeValue: unknown) =>
        compare(resultWith({ total: browserValue }), {
          ...resultWith({ total: nodeValue }),
          undefinedReads: ['total'],
        }).verdict;
      assert.strictEqual(verdict(null, 12), 'match', 'NaN stored as null');
      assert.strictEqual(verdict(NaN, 12), 'match', 'NaN before it is stored');
      assert.strictEqual(
        verdict('Tax: undefined', 'Tax: null'),
        'match',
        '"undefined" printed where BXL printed "null"',
      );
      assert.strictEqual(
        verdict(false, true),
        'match',
        'a comparison with undefined is false',
      );
      assert.strictEqual(
        verdict('Tax: undefined', 'Tax: 0'),
        'mismatch',
        'text that differs elsewhere',
      );
      assert.strictEqual(verdict(3, 5), 'mismatch', 'a different number');
      assert.strictEqual(
        verdict(true, false),
        'mismatch',
        'a comparison that was true in JavaScript',
      );
      assert.strictEqual(
        verdict('undefined: undefined', 'undefined: null'),
        'match',
        'text that held the word undefined',
      );
      assert.strictEqual(
        verdict('(a+b)* undefined', '(a+b)* null'),
        'match',
        'text with regular-expression characters',
      );
      assert.strictEqual(
        verdict(null, 'Xnull'),
        'mismatch',
        'text where JavaScript gave null, which no arithmetic produced',
      );
      assert.strictEqual(
        verdict(null, [1, 2]),
        'mismatch',
        'a list where JavaScript gave null',
      );
      for (let [browserText, nodeText] of [
        ['Tax: NaN', 'Tax: 5'],
        ['$NaN', '$0.00'],
        ['NaN', '-1,234,567.5'],
        ['NaN', '1e+21'],
        ['NaN,NaN', '1,200'],
        ['NaN,NaN', '1,234,567'],
        ['undefined: NaN', 'null: 0'],
        ['NaN of NaN', 'NaN of 3'],
      ]) {
        assert.strictEqual(
          verdict(browserText, nodeText),
          'match',
          `"${browserText}" where BXL printed "${nodeText}"`,
        );
      }
      for (let [browserText, nodeText] of [
        ['Tax: NaN', 'Cost: 5'],
        ['Tax: NaN', 'Tax: null'],
        ['Tax: NaN', 'Tax: '],
        ['Tax: NaN', 'Tax: 5 due'],
        ['Tax: 5', 'Tax: NaN'],
        ['NaN', '1,23'],
        ['NaN', '1.2.3'],
      ]) {
        assert.strictEqual(
          verdict(browserText, nodeText),
          'mismatch',
          `"${browserText}" where BXL printed "${nodeText}"`,
        );
      }
      assert.strictEqual(
        verdict(
          Array(5000).fill('NaN').join(),
          `${Array(5000).fill('100').join()}!`,
        ),
        'mismatch',
        'a long list of numbers with one difference at its end',
      );
    });

    test('a reported computed the browser left out and BXL set to null is undefined-read', function (assert) {
      assert.deepEqual(
        compare(resultWith({}), {
          ...resultWith({ nickname: null }),
          undefinedReads: ['nickname'],
        }).differences,
        [
          {
            column: 'pristine_doc',
            path: 'data.attributes.nickname',
            nullVersusAbsent: true,
            code: 'undefined-read',
          },
          {
            column: 'search_doc',
            path: 'nickname',
            nullVersusAbsent: true,
            code: 'undefined-read',
          },
        ],
      );
      assert.strictEqual(
        compare(resultWith({ nickname: null }), {
          ...resultWith({}),
          undefinedReads: ['nickname'],
        }).verdict,
        'mismatch',
        'null in the browser and absent in BXL is not this divergence',
      );
    });
  });

  module('verdicts', function () {
    test('a different source content hash is superseded', function (assert) {
      let node = cardResult({
        sourceContentHash: 'hash-2',
        searchDoc: { name: 'Different' },
      });
      assert.deepEqual(compare(cardResult(), node), {
        verdict: 'superseded',
        differences: [{ column: 'source_content_hash', path: '' }],
      });
    });

    test('differences in a result that read off the snapshot are off-snapshot-read', function (assert) {
      let node: NodeIndexResult = {
        ...cardResult({ searchDoc: { name: 'Mango', friend: { id: 'x' } } }),
        offSnapshotReads: ['https://other-server/Person/2'],
      };
      let comparison = compare(
        cardResult({ searchDoc: { name: 'Mango', friend: { id: 'y' } } }),
        node,
      );
      assert.deepEqual(comparison, {
        verdict: 'superseded',
        differences: [
          {
            column: 'search_doc',
            path: 'friend.id',
            code: 'off-snapshot-read',
          },
        ],
      });
    });

    test('differences in a result that read a newer cross-realm card are stale-cross-realm-read', function (assert) {
      let browser = cardResult({
        searchDoc: { name: 'Mango', theme: { name: 'old' } },
        visitStartedAt: 1000,
      });
      let node = (targetWrittenAt: number): NodeIndexResult => ({
        ...cardResult({ searchDoc: { name: 'Mango', theme: { name: 'new' } } }),
        crossRealmReads: [
          { id: `${realm}Person/2`, writtenAt: 500 },
          { id: 'http://test-realm-2/Theme/1', writtenAt: targetWrittenAt },
        ],
      });
      assert.deepEqual(compare(browser, node(1001)), {
        verdict: 'superseded',
        differences: [
          {
            column: 'search_doc',
            path: 'theme.name',
            code: 'stale-cross-realm-read',
          },
        ],
      });
      for (let notNewer of [1000, 999]) {
        assert.deepEqual(
          compare(browser, node(notNewer)),
          {
            verdict: 'mismatch',
            differences: [{ column: 'search_doc', path: 'theme.name' }],
          },
          `a target written at ${notNewer}, not after the row, excuses nothing`,
        );
      }
      assert.strictEqual(
        compare({ ...browser, visitStartedAt: undefined }, node(1)).verdict,
        'superseded',
        'when the row time is unknown, every cross-realm read counts as newer',
      );
      assert.strictEqual(
        compare(
          { ...browser, visitStartedAt: undefined },
          {
            ...cardResult({
              searchDoc: { name: 'Mango', theme: { name: 'new' } },
            }),
            crossRealmReads: [
              { id: 'http://test-realm-2/Theme/9', writtenAt: null },
            ],
          },
        ).verdict,
        'mismatch',
        'a target with no row is never newer',
      );
      assert.strictEqual(
        compare(cardResult({ visitStartedAt: 1000 }), {
          ...cardResult(),
          crossRealmReads: [
            { id: 'http://test-realm-2/Theme/1', writtenAt: 2000 },
          ],
        }).verdict,
        'match',
        'a newer cross-realm read with no difference is still a match',
      );
    });

    test('differences in a result that read a same-realm card at a later generation are stale-same-realm-read', function (assert) {
      let browser = cardResult({
        searchDoc: { name: 'Mango', friend: { name: 'old' } },
        generation: 7,
        indexedAt: 5000,
      });
      let node = (
        generation: number | null,
        writtenAt: number | null = generation === null ? null : 1000,
      ): NodeIndexResult => ({
        ...cardResult({
          searchDoc: { name: 'Mango', friend: { name: 'new' } },
        }),
        sameRealmReads: [{ id: `${realm}Person/2`, generation, writtenAt }],
      });
      assert.deepEqual(compare(browser, node(8)), {
        verdict: 'superseded',
        differences: [
          {
            column: 'search_doc',
            path: 'friend.name',
            code: 'stale-same-realm-read',
          },
        ],
      });
      for (let notNewer of [7, 6, null]) {
        assert.strictEqual(
          compare(browser, node(notNewer)).verdict,
          'mismatch',
          `a target at generation ${notNewer} written before the row excuses nothing`,
        );
      }
      assert.strictEqual(
        compare(browser, node(6, 6000)).verdict,
        'superseded',
        'a target at a lower generation written after the row was committed by a peer while the row was revisited',
      );
      assert.strictEqual(
        compare(browser, node(7, 6000)).verdict,
        'mismatch',
        'a target at the same generation was written by the same pass',
      );
    });

    test('differences in a result that read a card unreadable under a policy are set aside', function (assert) {
      assert.deepEqual(
        compare(cardResult({ searchDoc: { name: 'A' } }), {
          ...cardResult({ searchDoc: { name: 'B' } }),
          unreadableUnderPolicyReads: [`${realm}Secret/1`],
        }),
        {
          verdict: 'superseded',
          differences: [
            {
              column: 'search_doc',
              path: 'name',
              code: 'unreadable-under-policy',
            },
          ],
        },
      );
    });

    test('differences in a result that read a target with an error row are set aside', function (assert) {
      let reference = `${realm}Person/bad`;
      let brokenAs = (kind: 'error' | 'not-found') =>
        cardResult({ brokenLinks: [{ fieldName: 'friend', reference, kind }] });
      let { verdict, differences } = compare(brokenAs('not-found'), {
        ...brokenAs('error'),
        errorRowReads: [{ id: reference, fields: ['friend'] }],
      });
      assert.strictEqual(verdict, 'superseded');
      assert.true(differences.some(({ code }) => code === 'error-row-read'));
      assert.strictEqual(
        compare(brokenAs('not-found'), {
          ...cardResult(),
          errorRowReads: [],
        }).verdict,
        'mismatch',
      );
      assert.strictEqual(
        compare(brokenAs('error'), {
          ...brokenAs('error'),
          errorRowReads: [{ id: reference, fields: ['friend'] }],
        }).verdict,
        'match',
        'a result that agrees still matches',
      );
    });

    test('only the differences that trace to a target with an error row are set aside', function (assert) {
      let id = `${realm}Person/bad`;
      let base = cardResult();
      let document = (attributes: Record<string, unknown>) => {
        let { data } = base.serialized as { data: Record<string, any> };
        return {
          data: { ...data, attributes: { ...data.attributes, ...attributes } },
        };
      };
      let browser = cardResult({
        serialized: document({ pets: [{ owner: 'Bad' }] }),
        searchDoc: {
          ...(base.searchDoc as object),
          friend: { id, name: 'Bad' },
          pets: [{ owner: 'Bad' }],
        },
        deps: [...base.deps, `${id}.json`, `${realm}Person/of-bad.json`],
      });
      let node = (name: string) => ({
        ...cardResult({
          serialized: document({ pets: [{ owner: null }] }),
          searchDoc: {
            ...(base.searchDoc as object),
            name,
            friend: { id },
            pets: [{ owner: null }],
          },
          brokenLinks: [
            { fieldName: 'friend', reference: id, kind: 'error' as const },
          ],
          deps: [...base.deps, `${id}.json`],
        }),
        errorRowReads: [{ id, fields: ['friend', 'pets[0].owner'] }],
      });
      let traced = compare(browser, node('Mango'));
      assert.strictEqual(traced.verdict, 'superseded');
      assert.deepEqual(
        traced.differences.map(({ column, path, url, code }) => [
          column,
          url ?? path,
          code,
        ]),
        [
          ['pristine_doc', 'data.attributes.pets[0].owner', 'error-row-read'],
          ['search_doc', 'friend.name', 'error-row-read'],
          ['search_doc', 'pets[0].owner', 'error-row-read'],
          ['deps', `${realm}Person/of-bad.json`, 'error-row-read'],
          ['diagnostics.brokenLinks', id, 'error-row-read'],
        ],
      );
      let { verdict, differences } = compare(browser, node('Other'));
      assert.strictEqual(verdict, 'mismatch', 'a field that read no such card');
      assert.deepEqual(
        differences.filter(({ code }) => !code),
        [{ column: 'search_doc', path: 'name' }],
      );
    });

    test('what a link nothing read was checked against explains only a difference in that link', function (assert) {
      let id = `${realm}Person/bad`;
      let brokenAs = (kind: 'error' | 'not-found') =>
        cardResult({
          brokenLinks: [{ fieldName: 'friend', reference: id, kind }],
          visitStartedAt: 5000,
          indexedAt: 5000,
          generation: 7,
        });
      let sameRealm = (generation: number, writtenAt: number) => ({
        row: { inIndexingRealm: true, generation, writtenAt },
      });
      let otherRealm = (writtenAt: number) => ({
        row: { inIndexingRealm: false, generation: 99, writtenAt },
      });
      for (let [check, code] of [
        [{ reason: 'error-row' }, 'error-row-read'],
        [{ reason: 'unreadable-under-policy' }, 'unreadable-under-policy'],
        [{ offSnapshot: true }, 'off-snapshot-read'],
        [sameRealm(8, 6000), 'stale-same-realm-read'],
        [otherRealm(6000), 'stale-cross-realm-read'],
        [{ reason: 'archived' }, undefined],
        [sameRealm(7, 4000), undefined],
        [otherRealm(4000), undefined],
      ] as const) {
        let linkChecks = [{ id, status: 'error' as const, ...check }];
        let { verdict, differences } = compare(brokenAs('not-found'), {
          ...brokenAs('error'),
          linkChecks,
        });
        assert.strictEqual(
          verdict,
          code ? 'superseded' : 'mismatch',
          JSON.stringify(check),
        );
        assert.deepEqual(
          differences.map((d) => d.code),
          [code, 'extra-broken-links'],
        );
        assert.strictEqual(
          compare(brokenAs('error'), {
            ...brokenAs('error'),
            searchDoc: { name: 'Other' },
            linkChecks,
          }).verdict,
          'mismatch',
          'a difference in a field',
        );
      }
      assert.strictEqual(
        compare(brokenAs('not-found'), {
          ...cardResult(),
          linkChecks: [{ id, status: 'found', ...sameRealm(8, 6000) }],
        }).verdict,
        'superseded',
        "a target created after the browser's visit",
      );
    });

    test('a card result without a source content hash is superseded', function (assert) {
      assert.deepEqual(
        compare(cardResult(), cardResult({ sourceContentHash: null })),
        {
          verdict: 'superseded',
          differences: [{ column: 'source_content_hash', path: '' }],
        },
      );
      assert.deepEqual(
        compare(
          cardResult({ sourceContentHash: null }),
          cardResult({ sourceContentHash: null }),
        ),
        {
          verdict: 'superseded',
          differences: [{ column: 'source_content_hash', path: '' }],
        },
      );
    });

    test('a timeout and a rejection are their own verdicts', function (assert) {
      assert.strictEqual(
        compare(cardResult(), { kind: 'timeout' }).verdict,
        'timeout',
      );
      assert.strictEqual(
        compare(cardResult(), { kind: 'rejected' }).verdict,
        'rejected',
      );
    });

    test('differences carry columns, paths and codes, never values', function (assert) {
      let secret = (n: number) => `SECRET-VALUE-${n}`;
      let browser = cardResult({
        serialized: {
          data: { attributes: { a: secret(1), list: [secret(2)] } },
        },
        searchDoc: { a: secret(3), b: null, nested: { c: secret(4) } },
        types: [secret(5)],
        displayNames: [secret(6)],
      });
      let node: NodeIndexResult = {
        ...cardResult({
          serialized: {
            data: {
              attributes: { a: secret(7), list: [secret(8), secret(9)] },
            },
          },
          searchDoc: { a: { deep: secret(10) }, nested: { c: 42 } },
          types: [secret(11)],
          displayNames: [secret(12)],
        }),
        nulledFields: [{ field: 'a', reason: 'fallback-null' }],
      };
      let { differences } = compare(browser, node);
      assert.ok(differences.length >= 8, 'every column differs');
      let serialized = JSON.stringify(differences);
      assert.notOk(
        /SECRET-VALUE|42/.test(serialized),
        `no field value appears in ${serialized}`,
      );
      for (let difference of differences) {
        assert.deepEqual(
          Object.keys(difference).filter(
            (key) =>
              !['column', 'path', 'url', 'code', 'nullVersusAbsent'].includes(
                key,
              ),
          ),
          [],
          `${difference.column} ${difference.path} has only its location and code`,
        );
      }
    });
  });

  module('compareVisits', function () {
    function visitOutput(
      card: Partial<NonNullable<IndexVisitOutput['card']>>,
      brokenLinks?: BrokenLinkSummary[],
    ): IndexVisitOutput {
      let { kind: _kind, relationshipLinks: _links, ...base } = cardResult();
      return {
        card: { ...base, ...card } as IndexVisitOutput['card'],
        fileExtract: undefined,
        fileRender: undefined,
        pageUnusableError: undefined,
        diagnostics: brokenLinks ? { brokenLinks } : undefined,
      };
    }

    test('matches when two producers agree', function (assert) {
      let comparison = compareVisits(visitOutput({}), visitOutput({}), options);
      assert.deepEqual(comparison, { verdict: 'match', differences: [] });
    });

    test('is a mismatch on a difference with no allowed code', function (assert) {
      let comparison = compareVisits(
        visitOutput({ searchDoc: { name: 'SECRET-A', notes: null } }),
        visitOutput({ searchDoc: { name: 'SECRET-B' } }),
        options,
      );
      assert.strictEqual(comparison.verdict, 'mismatch');
      assert.deepEqual(comparison.differences.map(describeDifference), [
        'search_doc name',
        'search_doc notes (null versus absent)',
      ]);
    });

    test('compares the error kind of each producer, not the message', function (assert) {
      let renderError = (message: string) => ({
        type: 'instance-error' as const,
        error: { message, status: 500, additionalErrors: null },
      });
      let comparison = compareVisits(
        visitOutput({ error: renderError('browser said this') }),
        visitOutput({ error: renderError('node said that') }),
        options,
      );
      assert.deepEqual(comparison, { verdict: 'match', differences: [] });
    });

    test('carries what only the Node producer reports', function (assert) {
      let comparison = compareVisits(
        visitOutput({ deps: [...cardResult().deps, templateOnlyModule] }),
        { ...visitOutput({}), renderEdgeModules: [templateOnlyModule] },
        options,
      );
      assert.deepEqual(comparison.differences, [
        {
          column: 'deps',
          path: '',
          url: templateOnlyModule,
          code: 'narrower-index-edge',
        },
      ]);
      assert.strictEqual(comparison.verdict, 'match');
    });

    test('carries the undefined reads the Node producer reports', function (assert) {
      let comparison = compareVisits(
        visitOutput({ searchDoc: { fullName: 'Ada undefined' } }),
        {
          ...visitOutput({ searchDoc: { fullName: 'Ada null' } }),
          undefinedReads: ['fullName'],
        },
        options,
      );
      assert.strictEqual(comparison.verdict, 'match');
      assert.deepEqual(
        comparison.differences.map(({ code }) => code),
        ['undefined-read'],
      );
    });

    test('reads a stack overflow as the browser side of a computed cycle', function (assert) {
      let comparison = compareVisits(
        visitOutput({
          error: {
            type: 'instance-error',
            error: {
              message: 'RangeError: Maximum call stack size exceeded',
              status: 500,
              additionalErrors: null,
            },
          },
        }),
        {
          ...visitOutput({ searchDoc: { summary: null } }),
          nulledFields: [{ field: 'summary', reason: 'computed-cycle' }],
        },
        options,
      );
      assert.strictEqual(comparison.verdict, 'match');
      assert.deepEqual(
        comparison.differences.map(({ code }) => code),
        ['computed-cycle'],
      );
    });

    test('keeps a card result when the page died after it', function (assert) {
      let pageDied = {
        type: 'instance-error' as const,
        error: { message: 'tab crashed', status: 500, additionalErrors: null },
      };
      let comparison = compareVisits(
        {
          ...visitOutput({ searchDoc: { name: 'A' } }),
          pageUnusableError: pageDied,
        },
        {
          ...visitOutput({ searchDoc: { name: 'B' } }),
          pageUnusableError: pageDied,
        },
        options,
      );
      assert.strictEqual(
        comparison.verdict,
        'mismatch',
        'the two cards are compared',
      );
    });

    test('compares file rows exactly', function (assert) {
      let extract = (title: string) => ({
        id: `${realm}notes.md`,
        nonce: 'n',
        status: 'ready' as const,
        searchDoc: { title },
        types: ['https://cardstack.com/base/markdown-file-def/MarkdownDef'],
        displayNames: ['Markdown'],
        deps: ['https://cardstack.com/base/markdown-file-def'],
      });
      let fileOnly = (title: string): IndexVisitOutput => ({
        ...visitOutput({}),
        card: undefined,
        fileExtract: extract(title),
      });
      assert.deepEqual(compareVisits(fileOnly('a'), fileOnly('a'), options), {
        verdict: 'match',
        differences: [],
      });
      let comparison = compareVisits(fileOnly('a'), fileOnly('b'), options);
      assert.strictEqual(comparison.verdict, 'mismatch');
      assert.deepEqual(comparison.differences, [
        { row: 'file', column: 'search_doc', path: 'title' },
      ]);

      let fileError = (renderTimeout?: true): IndexVisitOutput => ({
        ...fileOnly('a'),
        fileExtract: {
          ...extract('a'),
          status: 'error',
          error: {
            type: 'file-error',
            error: {
              message: 'failed',
              status: 500,
              additionalErrors: null,
              ...(renderTimeout ? { renderTimeout } : {}),
            },
          },
        },
      });
      assert.deepEqual(
        compareVisits(fileError(true), fileError(), options).differences,
        [{ row: 'file', column: 'error_doc', path: '' }],
        'a timed-out file error differs from a plain one with the same status',
      );
    });

    test('throws when neither producer returned a result', function (assert) {
      let empty: IndexVisitOutput = { ...visitOutput({}), card: undefined };
      assert.throws(
        () => compareVisits(empty, empty, options),
        /neither producer returned a result/,
      );
    });

    test('reports broken links from each producer’s diagnostics', function (assert) {
      let link = {
        fieldName: 'friend',
        reference: `${realm}Person/9`,
        kind: 'not-found' as const,
      };
      let comparison = compareVisits(
        visitOutput({}),
        visitOutput({}, [link]),
        options,
      );
      assert.deepEqual(comparison.differences, [
        {
          column: 'diagnostics.brokenLinks',
          path: 'friend',
          url: link.reference,
          code: 'extra-broken-links',
        },
      ]);
    });
  });
});
