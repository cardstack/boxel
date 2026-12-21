import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  compareIndexResults,
  type ComparedCardResult,
  type NodeIndexResult,
} from '@cardstack/runtime-common/index-runner/compare-index-results';
import type { IndexVisitOutput } from '@cardstack/runtime-common/index-runner/index-visit-producer';
import { assertRowParity } from '@cardstack/runtime-common/helpers/row-parity';
import type { BrokenLinkSummary } from '@cardstack/runtime-common';

const realm = 'http://test-realm/';
const personModule = `${realm}person`;
const nameFieldModule = `${realm}name-field`;
const templateOnlyModule = `${realm}fancy-avatar`;
const commandModule = `${realm}approve-chain-step-command`;
const staticImportGraph = new Set([
  personModule,
  nameFieldModule,
  templateOnlyModule,
]);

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
  return compareIndexResults(browser, node, { staticImportGraph });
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
        types: [...cardResult().types].reverse(),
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

    test('a card dep on one side only is a mismatch, even when the render edge links to it', function (assert) {
      let extraCard = `${realm}Person/3.json`;
      let browser = cardResult({ deps: [...cardResult().deps, extraCard] });
      let node: NodeIndexResult = {
        ...cardResult(),
        renderEdgeModules: [extraCard],
      };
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
    test('errors match on their kind', function (assert) {
      assert.strictEqual(
        compare(
          { kind: 'error', sourceContentHash: null, error: { status: 500 } },
          { kind: 'error', sourceContentHash: null, error: { status: 500 } },
        ).verdict,
        'match',
      );
      assert.deepEqual(
        compare(
          { kind: 'error', sourceContentHash: null, error: { status: 500 } },
          {
            kind: 'error',
            sourceContentHash: null,
            error: { status: 500, code: 'renderTimeout' },
          },
        ),
        {
          verdict: 'mismatch',
          differences: [{ column: 'error_doc', path: '' }],
        },
      );
    });

    test('an error on one side only is a mismatch', function (assert) {
      assert.deepEqual(
        compare(cardResult(), {
          kind: 'error',
          sourceContentHash: 'hash-1',
          error: { status: 404 },
        }),
        {
          verdict: 'mismatch',
          differences: [{ column: 'error_doc', path: '' }],
        },
      );
    });

    test('a Node result with a computed-cycle null where the browser render failed is computed-cycle', function (assert) {
      let node: NodeIndexResult = {
        ...cardResult(),
        nulledFields: [{ field: 'summary', reason: 'computed-cycle' }],
      };
      assert.deepEqual(
        compare(
          { kind: 'error', sourceContentHash: null, error: { status: 500 } },
          node,
        ),
        {
          verdict: 'match',
          differences: [
            { column: 'error_doc', path: '', code: 'computed-cycle' },
          ],
        },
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
      assert.deepEqual(
        compare(browser, {
          ...nulled,
          nulledFields: [{ field: 'title', reason: 'fallback-null' }],
        }),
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
          nulledFields: [{ field: 'title', reason: 'fallback-null' }],
        }).verdict,
        'mismatch',
        'a reported field that holds a value other than null is a mismatch',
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

  module('assertRowParity', function () {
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

    function recordingAssert() {
      let results: { result: boolean; message?: string }[] = [];
      return {
        results,
        assert: {
          pushResult(r: { result: boolean; message?: string }) {
            results.push(r);
          },
        } as unknown as Assert,
      };
    }

    test('passes when two producers match', function (assert) {
      let { assert: recording, results } = recordingAssert();
      let comparison = assertRowParity(
        recording,
        visitOutput({}),
        visitOutput({}),
        { staticImportGraph },
      );
      assert.strictEqual(comparison.verdict, 'match');
      assert.deepEqual(
        results.map((r) => r.result),
        [true],
      );
    });

    test('fails on a mismatch, naming each difference without its values', function (assert) {
      let { assert: recording, results } = recordingAssert();
      assertRowParity(
        recording,
        visitOutput({ searchDoc: { name: 'SECRET-A', notes: null } }),
        visitOutput({ searchDoc: { name: 'SECRET-B' } }),
        { staticImportGraph },
      );
      assert.strictEqual(results.length, 1);
      assert.false(results[0].result);
      assert.strictEqual(
        results[0].message,
        [
          'row parity: mismatch',
          '  search_doc name',
          '  search_doc notes (null versus absent)',
        ].join('\n'),
      );
    });

    test('compares the error kind of each producer, not the message', function (assert) {
      let renderError = (message: string) => ({
        type: 'instance-error' as const,
        error: { message, status: 500, additionalErrors: null },
      });
      let { assert: recording, results } = recordingAssert();
      assertRowParity(
        recording,
        visitOutput({ error: renderError('browser said this') }),
        visitOutput({ error: renderError('node said that') }),
        { staticImportGraph },
      );
      assert.deepEqual(
        results.map((r) => r.result),
        [true],
      );
    });

    test('reports broken links from each producer’s diagnostics', function (assert) {
      let link = {
        fieldName: 'friend',
        reference: `${realm}Person/9`,
        kind: 'not-found' as const,
      };
      let { assert: recording } = recordingAssert();
      let comparison = assertRowParity(
        recording,
        visitOutput({}),
        visitOutput({}, [link]),
        { staticImportGraph },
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
