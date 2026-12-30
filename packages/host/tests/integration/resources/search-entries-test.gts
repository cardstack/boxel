import { destroy } from '@ember/destroyable';
import { setOwner } from '@ember/owner';
import type { RenderingTestContext } from '@ember/test-helpers';
import { render, settled, waitUntil } from '@ember/test-helpers';
import GlimmerComponent from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { CardDef, contains, field } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import {
  buildIconResource,
  clearInjectedScopedCSS,
  htmlResourceId,
  CssResourceType,
  HtmlResourceType,
  IconResourceType,
  EntryResourceType,
  resetSearchBoundsForTests,
  setSearchBoundsForTests,
  type CardErrorJSONAPI,
  type EntrySingleDocument,
  type Loader,
  type Realm,
  type SearchEntryResults,
  type SearchEntryWireQuery,
} from '@cardstack/runtime-common';

import CardError from '@cardstack/host/components/operator-mode/card-error';
import {
  knownFileMetaUrls,
  clearKnownFileMetaUrls,
} from '@cardstack/host/lib/known-file-meta-urls';
import {
  getSearchEntriesResource,
  SearchEntriesResource,
} from '@cardstack/host/resources/search-entries';

import type LoaderService from '@cardstack/host/services/loader-service';
import type StoreService from '@cardstack/host/services/store';

import {
  setupIntegrationTestRealm,
  setupLocalIndexing,
  testRealmURL,
  testRRI,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { setupRenderingTest } from '../../helpers/setup';

const testRealm2URL = 'http://test-realm/test2/';

interface TestNamedArgs {
  query: SearchEntryWireQuery | undefined;
  cardInitiated?: boolean;
  getDefaultRealm?: () => string | undefined;
}

function getResourceForTest(
  parent: object,
  args: () => {
    named: TestNamedArgs;
  },
) {
  return SearchEntriesResource.from(parent, args) as unknown as Omit<
    SearchEntriesResource,
    'loaded'
  > & {
    // we expose the private loaded promise just for our tests
    loaded: Promise<void>;
    modify: (positional: never[], named: TestNamedArgs) => void;
  };
}

module('Integration | search-entries resource', function (hooks) {
  let loader: Loader;
  let loaderService: LoaderService;
  let storeService: StoreService;
  let realm: Realm;
  let realm2: Realm;

  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL, testRealm2URL],
    autostart: true,
  });

  let bookRef = { module: testRRI('book'), name: 'Book' };

  hooks.beforeEach(async function (this: RenderingTestContext) {
    loaderService = getService('loader-service');
    loader = loaderService.loader;
    storeService = getService('store');

    class Book extends CardDef {
      static displayName = 'Book';
      @field title = contains(StringField);
      @field status = contains(StringField);
    }

    ({ realm } = await setupIntegrationTestRealm({
      mockMatrixUtils,
      realmURL: testRealmURL,
      contents: {
        // `book.gts` is shimmed first, so it owns the class's identity and is
        // the module the index stamps rows under. `catalog.gts` re-exports
        // the same class, giving a query a second, non-canonical spelling of
        // the same type to name it by.
        'book.gts': { Book },
        'catalog.gts': { Book },
        'books/1.json': new Book({ title: 'Mango', status: 'ready' }),
        'books/2.json': new Book({ title: 'Van Gogh', status: 'draft' }),
      },
    }));
    ({ realm: realm2 } = await setupIntegrationTestRealm({
      mockMatrixUtils,
      realmURL: testRealm2URL,
      contents: {
        'books/other.json': {
          data: {
            type: 'card',
            attributes: { title: 'Paper', status: 'ready' },
            meta: {
              adoptsFrom: {
                module: testRRI('book'),
                name: 'Book',
              },
            },
          },
        },
      },
    }));
  });

  function bookDoc(title: string) {
    return JSON.stringify({
      data: {
        type: 'card',
        attributes: { title, status: 'ready' },
        meta: {
          adoptsFrom: {
            module: testRRI('book'),
            name: 'Book',
          },
        },
      },
    });
  }

  // A book result carrying the generations the selective refresh reads. `htmlGen`
  // omitted → an empty-html (item-fallback) row. `cssHref` links a scoped
  // stylesheet, so `loadStylesheets` has something to import.
  interface BookEntrySpec {
    id: string;
    indexGen: number;
    htmlGen?: number;
    html?: string;
    cssHref?: string;
    // The version of the icon stored for the book's type.
    iconVersion?: string;
  }

  function fittedHtmlId(id: string) {
    return htmlResourceId({ url: id, format: 'fitted', renderType: bookRef });
  }

  function entryResourceFor(
    spec: BookEntrySpec,
  ): SearchEntryResults['data'][number] {
    return {
      type: EntryResourceType,
      id: spec.id,
      relationships: {
        html: {
          data:
            spec.htmlGen !== undefined
              ? [{ type: HtmlResourceType, id: fittedHtmlId(spec.id) }]
              : [],
        },
        ...(spec.iconVersion !== undefined
          ? { icon: { data: { type: IconResourceType, id: 'book-type' } } }
          : {}),
      },
      meta: { generation: spec.indexGen },
    };
  }

  function htmlResourceFor(
    spec: BookEntrySpec,
  ): NonNullable<SearchEntryResults['included']>[number] {
    return {
      type: HtmlResourceType,
      id: fittedHtmlId(spec.id),
      attributes: {
        html: spec.html ?? '<div>book</div>',
        cardType: 'Book',
        format: 'fitted',
        renderType: bookRef,
      },
      relationships: {
        styles: {
          data: spec.cssHref
            ? [{ type: CssResourceType, id: `css-${spec.id}` }]
            : [],
        },
      },
      meta: { generation: spec.htmlGen! },
    };
  }

  function cssResourcesFor(
    specs: BookEntrySpec[],
  ): NonNullable<SearchEntryResults['included']> {
    return specs
      .filter((spec) => spec.cssHref !== undefined)
      .map((spec) => ({
        type: CssResourceType,
        id: `css-${spec.id}`,
        attributes: { href: spec.cssHref! },
      }));
  }

  function iconResourcesFor(
    specs: BookEntrySpec[],
  ): NonNullable<SearchEntryResults['included']> {
    return specs
      .filter((spec) => spec.iconVersion !== undefined)
      .slice(0, 1)
      .map((spec) =>
        buildIconResource({
          internalKey: 'book-type',
          iconHtml: `<svg data-icon="${spec.iconVersion}"></svg>`,
          displayName: 'Book',
          codeRef: bookRef,
          version: spec.iconVersion,
        }),
      );
  }

  // A `_federated-search` collection document echoing the default htmlQuery
  // (`{ eq: { format: 'fitted' } }` — no renderType), as the server returns
  // for `{ 'item.on': Book }` with no htmlQuery bound.
  function entryCollectionDoc(specs: BookEntrySpec[]): SearchEntryResults {
    return {
      data: specs.map(entryResourceFor),
      included: [
        ...specs
          .filter((spec) => spec.htmlGen !== undefined)
          .map(htmlResourceFor),
        ...iconResourcesFor(specs),
      ],
      meta: {
        page: { total: specs.length },
        htmlQuery: { eq: { format: 'fitted' } },
      },
    };
  }

  // The single-instance card+html GET's response for one book.
  function entrySingleDoc(spec: BookEntrySpec): EntrySingleDocument {
    return {
      data: entryResourceFor(spec),
      included:
        spec.htmlGen !== undefined
          ? [
              htmlResourceFor(spec),
              ...cssResourcesFor([spec]),
              ...iconResourcesFor([spec]),
            ]
          : [],
    };
  }

  test('exposes entries joined from the wire document (default fieldset: html renderings)', async function (assert) {
    let search = getResourceForTest(storeService, () => ({
      named: {
        query: {
          filter: { 'item.on': bookRef },
          realms: [testRealmURL],
        },
      },
    }));
    await search.loaded;

    assert.strictEqual(search.entries.length, 2, 'both books are returned');
    assert.strictEqual(search.meta.page.total, 2);
    assert.strictEqual(search.errors, undefined);
    for (let entry of search.entries) {
      assert.strictEqual(entry.realmUrl, testRealmURL);
      assert.strictEqual(
        entry.html.length,
        1,
        'the default htmlQuery selects the fitted rendering',
      );
      let [rendering] = entry.html;
      assert.strictEqual(rendering.format, 'fitted');
      assert.strictEqual(rendering.cardType, 'Book');
      assert.false(rendering.isError);
      assert.ok(rendering.html, 'the rendering carries markup');
      assert.strictEqual(
        entry.item,
        undefined,
        'an html-bearing entry has no item fallback',
      );
    }
  });

  test('a card-initiated no-realm search scopes to the default realm instead of fanning out', async function (assert) {
    // The footgun this guards against: a card whose realms array resolves to
    // empty (e.g. its model has no id yet) would otherwise turn a single-realm
    // render into a federated scan across every readable realm. Card-initiated,
    // it targets the default realm (the realm the `@context` was provided with)
    // and never sees realm2's matching book.
    let search = getResourceForTest(storeService, () => ({
      named: {
        query: { filter: { 'item.on': bookRef } },
        cardInitiated: true,
        getDefaultRealm: () => testRealmURL,
      },
    }));
    await search.loaded;

    assert.strictEqual(
      search.entries.length,
      2,
      'only the two books in the default realm are returned',
    );
    assert.true(
      search.entries.every((entry) => entry.realmUrl === testRealmURL),
      'every result is from the default realm',
    );
    assert.false(
      search.entries.some((entry) => entry.realmUrl === testRealm2URL),
      'realm2 was never searched — no fan-out',
    );
  });

  test('a card-initiated no-realm search with no resolvable default realm yields no results', async function (assert) {
    // When the default realm cannot be determined (the model has no id yet), a
    // card search returns nothing rather than falling back to every realm.
    let search = getResourceForTest(storeService, () => ({
      named: {
        query: { filter: { 'item.on': bookRef } },
        cardInitiated: true,
        getDefaultRealm: () => undefined,
      },
    }));
    await search.loaded;

    assert.strictEqual(
      search.entries.length,
      0,
      'no results, rather than a fan-out across all realms',
    );
  });

  test('a host-owned no-realm search keeps the all-realms fallback', async function (assert) {
    // Host-owned surfaces (the search sheet, choosers, playground) legitimately
    // want every readable realm — leaving `cardInitiated` unset preserves that.
    let search = getResourceForTest(storeService, () => ({
      named: {
        query: { filter: { 'item.on': bookRef } },
      },
    }));
    await search.loaded;

    assert.true(
      search.entries.some((entry) => entry.realmUrl === testRealmURL),
      'the default realm is searched',
    );
    assert.true(
      search.entries.some((entry) => entry.realmUrl === testRealm2URL),
      'realm2 is searched too — the all-realms fallback still fans out',
    );
  });

  test('a search naming only cards in a realm still being looked up reports loading until the lookup ends, then settles', async function (assert) {
    const nowhereRealmURL = 'http://test-realm/nowhere/';
    let lookupStarted = false;
    let answerLookup = () => {};
    let lookupAnswered = new Promise<void>((resolve) => {
      answerLookup = resolve;
    });
    let { virtualNetwork } = getService('network');
    let noRealmAnswers = async (request: Request) => {
      if (!request.url.startsWith(nowhereRealmURL)) {
        return null;
      }
      if (request.method === 'HEAD') {
        lookupStarted = true;
        await lookupAnswered;
      }
      return new Response(null, { status: 404 });
    };
    virtualNetwork.mount(noRealmAnswers, { prepend: true });
    try {
      let query: SearchEntryWireQuery = {
        cardUrls: [`${nowhereRealmURL}books/1.json`],
        scope: 'cards',
      };
      let search = getResourceForTest(storeService, () => ({
        named: { query },
      }));
      search.isLoading;
      await waitUntil(() => lookupStarted);

      assert.true(search.isLoading, 'the search is loading during the lookup');
      assert.strictEqual(
        search.entriesQuery,
        undefined,
        'no answer is recorded during the lookup',
      );

      answerLookup();
      await settled();

      assert.false(search.isLoading, 'the search settles once the lookup ends');
      assert.deepEqual(
        search.entriesQuery,
        query,
        'the search records its answer',
      );
      assert.strictEqual(search.entries.length, 0, 'no card matched');
    } finally {
      virtualNetwork.unmount(noRealmAnswers);
    }
  });

  test('registers file result URLs so clicks/overlay classify them as files', async function (assert) {
    // A file row's `file-meta` serialization is HTML-only / never stored, so
    // the operator-mode click + overlay path consults `knownFileMetaUrls` to
    // classify a clicked URL as a file. The resource must register both an
    // item-only file row and an html-backed file row (whose rendering carries
    // no render type — files render natively).
    let itemFileUrl = `${testRealmURL}notes.txt`;
    let htmlFileUrl = `${testRealmURL}readme.md`;
    let renderingId = htmlResourceId({ url: htmlFileUrl, format: 'fitted' });
    let doc: SearchEntryResults = {
      data: [
        {
          type: EntryResourceType,
          id: itemFileUrl,
          relationships: {
            item: { data: { type: 'file-meta', id: itemFileUrl } },
          },
        },
        {
          type: EntryResourceType,
          id: htmlFileUrl,
          relationships: {
            html: { data: [{ type: HtmlResourceType, id: renderingId }] },
          },
        },
      ],
      // The item-only file row registers off its `item` relationship's
      // `file-meta` type — the resolved serialization need not ride in
      // `included`. The html-backed file row needs its rendering (no render
      // type → a file rendering).
      included: [
        {
          type: HtmlResourceType,
          id: renderingId,
          attributes: {
            html: '<div>readme</div>',
            cardType: '',
            format: 'fitted',
          },
          relationships: { styles: { data: [] } },
        },
      ],
      meta: { page: { total: 2 } },
    };
    let originalSearchEntries = storeService.searchEntries.bind(storeService);
    storeService.searchEntries = async () => doc;
    clearKnownFileMetaUrls();
    try {
      let search = getResourceForTest(storeService, () => ({
        named: {
          query: {
            filter: { 'item.on': bookRef },
            realms: [testRealmURL],
          },
        },
      }));
      await search.loaded;

      assert.true(
        knownFileMetaUrls.has(itemFileUrl),
        'the item-only file row is registered',
      );
      assert.true(
        knownFileMetaUrls.has(htmlFileUrl),
        'the html-backed file row (no render type) is registered',
      );
    } finally {
      storeService.searchEntries = originalSearchEntries;
      clearKnownFileMetaUrls();
    }
  });

  test('exposes raw item serializations per the fieldset, without touching the store', async function (assert) {
    let search = getResourceForTest(storeService, () => ({
      named: {
        query: {
          filter: { 'item.on': bookRef },
          fields: { entry: ['item'] },
          realms: [testRealmURL],
        },
      },
    }));
    await search.loaded;

    assert.strictEqual(search.entries.length, 2);
    for (let entry of search.entries) {
      assert.deepEqual(
        entry.html,
        [],
        'an item-only fieldset pins an empty html branch',
      );
      assert.ok(entry.item, 'the raw serialization rides on the entry');
      assert.strictEqual(entry.item!.type, 'card');
      assert.strictEqual(
        storeService.peek(entry.id),
        undefined,
        'nothing is hydrated into the store',
      );
    }
    assert.deepEqual(
      search.entries.map((entry) => entry.item!.attributes?.title).sort(),
      ['Mango', 'Van Gogh'],
    );
  });

  // Orthogonal to the /render route (which host tests don't exercise — that's
  // the server prerendering suite): this drives the resource directly with the
  // prerender signal set by hand and asserts it registers its search with the
  // render store's readiness mechanism. The end-to-end "/render waits for the
  // search before HTML capture" behavior is covered server-side.
  test('registers the in-flight search with the render store readiness signal during a prerender', async function (assert) {
    let renderStore = getService('render-store');
    let trackedLoads: Promise<unknown>[] = [];
    let originalTrackLoad = renderStore.trackLoad.bind(renderStore);
    renderStore.trackLoad = (load: Promise<unknown>) => {
      trackedLoads.push(load);
      originalTrackLoad(load);
    };
    let generationBefore = renderStore.loadGeneration;
    (globalThis as any).__boxelRenderContext = true;
    try {
      let search = getResourceForTest(storeService, () => ({
        named: {
          query: {
            filter: { 'item.on': bookRef },
            realms: [testRealmURL],
          },
        },
      }));
      // Reading a resource property runs modify(), which performs the search
      // and registers it — synchronously, before the fetch resolves.
      let load = search.loaded;
      assert.strictEqual(
        trackedLoads.length,
        1,
        'the search registers exactly one load with the render store',
      );
      assert.strictEqual(
        trackedLoads[0],
        load,
        'the registered load is the in-flight search',
      );
      assert.true(
        renderStore.loadGeneration > generationBefore,
        'registering the search advances the render store load generation, so the settle loop waits for it',
      );

      await load;
      assert.strictEqual(
        search.entries.length,
        2,
        'the tracked load is the real search and it produced results',
      );
    } finally {
      // `trackLoad` is a StoreService prototype method, so the spy is an own
      // property; deleting it restores the inherited method.
      delete (renderStore as any).trackLoad;
      delete (globalThis as any).__boxelRenderContext;
    }
  });

  test('re-runs the search on an incremental index event', async function (assert) {
    let search = getResourceForTest(storeService, () => ({
      named: {
        query: {
          filter: { 'item.on': bookRef },
          realms: [testRealmURL],
        },
      },
    }));
    await search.loaded;
    assert.strictEqual(search.entries.length, 2);

    await realm.write('books/3.json', bookDoc('Paper'));
    await waitUntil(() => search.entries.length === 3, { timeout: 10_000 });

    assert.ok(
      search.entries.find((entry) => entry.id === `${testRealmURL}books/3`),
      'the new book appears after the incremental index event',
    );
  });

  // An index event names the adoption chains its pass touched, so a query
  // whose type anchors are disjoint from them can sit the event out instead of
  // re-running in full on every client holding it.
  module('index event type gating', function () {
    // Nothing in this realm adopts from it — the stand-in for "somebody else's
    // unrelated write".
    const unrelatedType = 'http://test-realm/test/observation/Observation';

    function relayIndexEvent(invalidatedTypes?: string[]) {
      getService('message-service').relayRealmEvent({
        eventName: 'index',
        indexType: 'incremental',
        invalidations: [`${testRealmURL}observations/1.json`],
        ...(invalidatedTypes !== undefined ? { invalidatedTypes } : {}),
        realmURL: testRealmURL,
      });
    }

    function countingSearch(): () => number {
      let searchCount = 0;
      storeService.searchEntries = async () => {
        searchCount++;
        return entryCollectionDoc([
          {
            id: `${testRealmURL}books/1`,
            indexGen: 1,
            htmlGen: 1,
            html: '<div>Mango</div>',
          },
        ]);
      };
      return () => searchCount;
    }

    test('an event that touched no anchored type does not re-run the query', async function (assert) {
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      let searchCount = countingSearch();

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;
        let baseline = searchCount();

        // The anchors resolve off the first event that carries types, so that
        // event takes the re-run it would have taken anyway.
        relayIndexEvent([unrelatedType]);
        await settled();
        assert.strictEqual(
          searchCount(),
          baseline + 1,
          'the first typed event re-runs while the anchors resolve',
        );

        relayIndexEvent([unrelatedType]);
        await settled();
        assert.strictEqual(
          searchCount(),
          baseline + 1,
          'a write to a type the query is not anchored on is skipped',
        );

        // Spelled out rather than derived through `internalKeyFor`: the
        // resource resolves its anchors with that same function, so deriving
        // the expected key here would move both sides of the comparison
        // together and assert nothing about the spelling.
        relayIndexEvent([unrelatedType, `${testRealmURL}book/Book`]);
        await settled();
        assert.strictEqual(
          searchCount(),
          baseline + 2,
          'an event naming the anchored type re-runs the query',
        );

        relayIndexEvent();
        await settled();
        assert.strictEqual(
          searchCount(),
          baseline + 3,
          'an event carrying no type information re-runs the query',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
      }
    });

    test('an anchor resolves through the module that defines the type, not only the one the query names', async function (assert) {
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      let searchCount = countingSearch();

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: {
              filter: {
                'item.on': { module: testRRI('catalog'), name: 'Book' },
              },
              realms: [testRealmURL],
            },
          },
        }));
        await search.loaded;
        let baseline = searchCount();

        relayIndexEvent([unrelatedType]);
        await settled();
        assert.strictEqual(
          searchCount(),
          baseline + 1,
          'the first typed event re-runs while the anchors resolve',
        );

        // The query names `catalog`, the rows are stamped under `book`. The
        // anchor's own spelling shares no key with them, so only the
        // canonical half of the resolution can bridge the two — without it
        // this event reads as unrelated and the member is silently missed.
        relayIndexEvent([`${testRealmURL}book/Book`]);
        await settled();
        assert.strictEqual(
          searchCount(),
          baseline + 2,
          'an event naming the defining module re-runs a query anchored through the re-exporting one',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
      }
    });

    test('a loader replacement re-resolves the anchors before they gate again', async function (assert) {
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      let searchCount = countingSearch();

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;
        let baseline = searchCount();

        relayIndexEvent([unrelatedType]);
        await settled();
        relayIndexEvent([unrelatedType]);
        await settled();
        assert.strictEqual(
          searchCount(),
          baseline + 1,
          'the anchors resolve and the second event is skipped',
        );

        // A module rewrite replaces the loader, and what a ref canonicalizes
        // to is a property of the loader that resolved it — a module that
        // re-exports a type can name a different one across that boundary.
        getService('loader-service').resetLoader({
          clearFetchCache: true,
          reason: 'test',
          codeChange: true,
        });

        relayIndexEvent([unrelatedType]);
        await settled();
        assert.strictEqual(
          searchCount(),
          baseline + 2,
          'the first event after the replacement re-runs while the anchors re-resolve',
        );

        relayIndexEvent([unrelatedType]);
        await settled();
        assert.strictEqual(
          searchCount(),
          baseline + 2,
          'the re-resolved anchors gate again',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
      }
    });

    test('a query that admits an entry of any type re-runs on every event', async function (assert) {
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      let searchCount = countingSearch();

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: {
              filter: { eq: { 'item.status': 'ready' } },
              realms: [testRealmURL],
            },
          },
        }));
        await search.loaded;
        let baseline = searchCount();

        relayIndexEvent([unrelatedType]);
        await settled();
        relayIndexEvent([unrelatedType]);
        await settled();

        assert.strictEqual(
          searchCount(),
          baseline + 2,
          'an unanchored filter can gain a member of any type, so nothing is skipped',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
      }
    });
  });

  test('a burst of realm events coalesces into a single re-run', async function (assert) {
    let searchCount = 0;
    let originalSearchEntries = storeService.searchEntries.bind(storeService);
    storeService.searchEntries = async () => {
      searchCount++;
      return entryCollectionDoc([
        {
          id: `${testRealmURL}books/1`,
          indexGen: 1,
          htmlGen: 1,
          html: '<div>Mango</div>',
        },
      ]);
    };

    try {
      let search = getResourceForTest(storeService, () => ({
        named: {
          query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
        },
      }));
      await search.loaded;
      let baseline = searchCount;
      let messageService = getService('message-service');

      for (let i = 1; i <= 5; i++) {
        messageService.relayRealmEvent({
          eventName: 'index',
          indexType: 'incremental',
          invalidations: [`${testRealmURL}books/${i}.json`],
          realmURL: testRealmURL,
        });
      }
      await settled();

      assert.strictEqual(
        searchCount,
        baseline + 1,
        'five index events inside one window produce one re-run',
      );

      // The scheduler re-arms after a flush: a later event is not starved by
      // the earlier burst.
      messageService.relayRealmEvent({
        eventName: 'index',
        indexType: 'incremental',
        invalidations: [`${testRealmURL}books/1.json`],
        realmURL: testRealmURL,
      });
      await settled();

      assert.strictEqual(
        searchCount,
        baseline + 2,
        'an event after the flush schedules its own re-run',
      );
    } finally {
      storeService.searchEntries = originalSearchEntries;
    }
  });

  test('a query change inside the window cancels the armed re-run', async function (assert) {
    let searchCount = 0;
    let originalSearchEntries = storeService.searchEntries.bind(storeService);
    storeService.searchEntries = async () => {
      searchCount++;
      return entryCollectionDoc([
        {
          id: `${testRealmURL}books/1`,
          indexGen: 1,
          htmlGen: 1,
          html: '<div>Mango</div>',
        },
      ]);
    };

    try {
      let search = getResourceForTest(storeService, () => ({
        named: {
          query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
        },
      }));
      await search.loaded;
      let baseline = searchCount;
      let messageService = getService('message-service');

      // Arm the scheduler with an event, then change the query before the
      // window flushes. The query change owns the whole result set again and
      // must cancel the armed flush — the events it accumulated describe a
      // result set that no longer exists. Without the cancel a redundant
      // second search fires a window later.
      messageService.relayRealmEvent({
        eventName: 'index',
        indexType: 'incremental',
        invalidations: [`${testRealmURL}books/1.json`],
        realmURL: testRealmURL,
      });
      search.modify([], {
        query: {
          filter: { 'item.on': bookRef, eq: { 'item.status': 'ready' } },
          realms: [testRealmURL],
        },
      });
      await settled();

      assert.strictEqual(
        searchCount,
        baseline + 1,
        'the query change cancels the armed flush; only its own search runs',
      );
    } finally {
      storeService.searchEntries = originalSearchEntries;
    }
  });

  // A prerender_html event can't change a structured query's membership, so a
  // live search refreshes only the invalidated members' HTML through a
  // conditional card+html GET — it never re-queries the whole search.
  module('prerender_html selective per-member refresh', function () {
    function relayPrerenderHtml(invalidations: string[], generation: number) {
      getService('message-service').relayRealmEvent({
        eventName: 'prerender_html',
        realmURL: testRealmURL,
        generation,
        invalidations,
      });
    }

    test('refreshes only the invalidated member via a card+html GET; no full re-query', async function (assert) {
      let searchCount = 0;
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () => {
        searchCount++;
        return entryCollectionDoc([
          {
            id: `${testRealmURL}books/1`,
            indexGen: 1,
            htmlGen: 1,
            html: '<div>Mango v1</div>',
          },
          {
            id: `${testRealmURL}books/2`,
            indexGen: 1,
            htmlGen: 1,
            html: '<div>Van Gogh v1</div>',
          },
        ]);
      };

      let getCalls: { url: string; ifNoneMatch?: string; format?: string }[] =
        [];
      let originalFetchCardEntry =
        storeService.fetchCardEntry.bind(storeService);
      storeService.fetchCardEntry = (async (url: string, opts: any) => {
        getCalls.push({
          url,
          ifNoneMatch: opts.ifNoneMatch,
          format: opts.format,
        });
        return {
          notModified: false,
          doc: entrySingleDoc({
            id: `${testRealmURL}books/1`,
            indexGen: 1,
            htmlGen: 2,
            html: '<div>Mango v2</div>',
          }),
        };
      }) as typeof storeService.fetchCardEntry;

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;
        assert.strictEqual(search.entries.length, 2);
        let book2Before = search.entries.find(
          (entry) => entry.id === `${testRealmURL}books/2`,
        );
        let baseline = searchCount;

        relayPrerenderHtml([`${testRealmURL}books/1.json`], 2);
        await waitUntil(() => getCalls.length > 0, { timeout: 10_000 });
        await settled();

        assert.strictEqual(
          searchCount,
          baseline,
          'no whole-search re-query is issued',
        );
        assert.strictEqual(getCalls.length, 1, 'exactly one card+html GET');
        assert.strictEqual(getCalls[0].url, `${testRealmURL}books/1`);
        assert.strictEqual(
          getCalls[0].ifNoneMatch,
          '"1:1"',
          'the held composite validator (index:html) is sent as If-None-Match',
        );
        assert.strictEqual(getCalls[0].format, 'fitted');

        assert.strictEqual(
          search.entries[0].html[0].html,
          '<div>Mango v2</div>',
          'the invalidated member swaps in the fresh HTML',
        );
        assert.strictEqual(
          search.entries.find((entry) => entry.id === `${testRealmURL}books/2`),
          book2Before,
          'the uninvalidated member keeps its identity',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
        storeService.fetchCardEntry = originalFetchCardEntry;
      }
    });

    test('a member that comes back without the markup the search served it re-runs the whole search', async function (assert) {
      // The card+html GET serves the formats a card's type withholds
      // data-only, while an ad-hoc search declares nothing and serves every
      // format. A refreshed member that lost its markup is re-read through
      // the search rather than spliced in, so it keeps the shape the search
      // gives it.
      let searchCount = 0;
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () => {
        searchCount++;
        return entryCollectionDoc([
          {
            id: `${testRealmURL}books/1`,
            indexGen: 1,
            htmlGen: searchCount,
            html: `<div>Mango v${searchCount}</div>`,
          },
        ]);
      };

      let getCount = 0;
      let originalFetchCardEntry =
        storeService.fetchCardEntry.bind(storeService);
      storeService.fetchCardEntry = (async () => {
        getCount++;
        return {
          notModified: false,
          doc: entrySingleDoc({ id: `${testRealmURL}books/1`, indexGen: 1 }),
        };
      }) as typeof storeService.fetchCardEntry;

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;
        let baseline = searchCount;

        relayPrerenderHtml([`${testRealmURL}books/1.json`], 2);
        await waitUntil(() => searchCount > baseline, { timeout: 10_000 });
        await settled();

        assert.strictEqual(getCount, 1, 'the member was asked for first');
        assert.strictEqual(
          search.entries[0].html[0]?.html,
          `<div>Mango v${searchCount}</div>`,
          'and the search’s own answer, with its markup, is what the member shows',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
        storeService.fetchCardEntry = originalFetchCardEntry;
      }
    });

    test('a 304 keeps the current rendering and the member identity', async function (assert) {
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () =>
        entryCollectionDoc([
          {
            id: `${testRealmURL}books/1`,
            indexGen: 1,
            htmlGen: 1,
            html: '<div>Mango v1</div>',
          },
        ]);

      let getCount = 0;
      let originalFetchCardEntry =
        storeService.fetchCardEntry.bind(storeService);
      storeService.fetchCardEntry = (async () => {
        getCount++;
        return { notModified: true };
      }) as typeof storeService.fetchCardEntry;

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;
        let before = search.entries[0];

        relayPrerenderHtml([`${testRealmURL}books/1.json`], 2);
        await waitUntil(() => getCount > 0, { timeout: 10_000 });
        await settled();

        assert.strictEqual(getCount, 1, 'the conditional GET was issued');
        assert.strictEqual(
          search.entries[0],
          before,
          'a 304 leaves the member object untouched (a hydrated row stays live)',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
        storeService.fetchCardEntry = originalFetchCardEntry;
      }
    });

    test('a member already at or above the event generation is not fetched', async function (assert) {
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () =>
        entryCollectionDoc([
          {
            id: `${testRealmURL}books/1`,
            indexGen: 5,
            htmlGen: 5,
            html: '<div>Mango</div>',
          },
        ]);

      let getCount = 0;
      let originalFetchCardEntry =
        storeService.fetchCardEntry.bind(storeService);
      storeService.fetchCardEntry = (async () => {
        getCount++;
        return { notModified: true };
      }) as typeof storeService.fetchCardEntry;

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;
        let before = search.entries[0];

        // The event's generation (5) is not newer than the member's held HTML
        // generation (5), so there is nothing to refresh.
        relayPrerenderHtml([`${testRealmURL}books/1.json`], 5);
        await settled();

        assert.strictEqual(getCount, 0, 'no GET is issued for a fresh member');
        assert.strictEqual(
          search.entries[0],
          before,
          'the member is untouched',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
        storeService.fetchCardEntry = originalFetchCardEntry;
      }
    });

    test('an event whose URLs are not in the visible set does no work', async function (assert) {
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () =>
        entryCollectionDoc([
          {
            id: `${testRealmURL}books/1`,
            indexGen: 1,
            htmlGen: 1,
            html: '<div>Mango</div>',
          },
        ]);

      let getCount = 0;
      let originalFetchCardEntry =
        storeService.fetchCardEntry.bind(storeService);
      storeService.fetchCardEntry = (async () => {
        getCount++;
        return { notModified: true };
      }) as typeof storeService.fetchCardEntry;

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;
        let before = search.entries[0];

        relayPrerenderHtml([`${testRealmURL}books/999.json`], 9);
        await settled();

        assert.strictEqual(getCount, 0, 'no GET for an unrelated invalidation');
        assert.strictEqual(search.entries[0], before);
      } finally {
        storeService.searchEntries = originalSearchEntries;
        storeService.fetchCardEntry = originalFetchCardEntry;
      }
    });

    test("a member shown with its type's stored icon names the icon in its validator", async function (assert) {
      let member = { id: `${testRealmURL}books/1`, indexGen: 1, htmlGen: 1 };
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () =>
        entryCollectionDoc([{ ...member, iconVersion: 'v1' }]);

      let originalFetchCardEntry =
        storeService.fetchCardEntry.bind(storeService);
      let validators: (string | undefined)[] = [];
      storeService.fetchCardEntry = (async (_url: string, opts: any) => {
        validators.push(opts.ifNoneMatch);
        return {
          notModified: false,
          doc: entrySingleDoc({ ...member, htmlGen: 2, iconVersion: 'v2' }),
        };
      }) as typeof storeService.fetchCardEntry;

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;
        assert.strictEqual(
          search.entries[0].iconHtml,
          '<svg data-icon="v1"></svg>',
        );

        relayPrerenderHtml([`${testRealmURL}books/1.json`], 2);
        await waitUntil(
          () => search.entries[0].iconHtml === '<svg data-icon="v2"></svg>',
          { timeout: 10_000 },
        );
        relayPrerenderHtml([`${testRealmURL}books/1.json`], 3);
        await waitUntil(() => validators.length === 2, { timeout: 10_000 });
        assert.deepEqual(validators, ['"1:1:icon-v1"', '"1:2:icon-v2"']);
      } finally {
        storeService.searchEntries = originalSearchEntries;
        storeService.fetchCardEntry = originalFetchCardEntry;
      }
    });

    test('an empty-html member upgrades when its rendering lands', async function (assert) {
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () =>
        // No rendering yet (empty html array), so no held html generation.
        entryCollectionDoc([{ id: `${testRealmURL}books/1`, indexGen: 2 }]);

      let originalFetchCardEntry =
        storeService.fetchCardEntry.bind(storeService);
      let capturedIfNoneMatch: string | undefined;
      storeService.fetchCardEntry = (async (_url: string, opts: any) => {
        capturedIfNoneMatch = opts.ifNoneMatch;
        return {
          notModified: false,
          doc: entrySingleDoc({
            id: `${testRealmURL}books/1`,
            indexGen: 2,
            htmlGen: 2,
            html: '<div>Mango</div>',
          }),
        };
      }) as typeof storeService.fetchCardEntry;

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;
        assert.deepEqual(search.entries[0].html, [], 'no rendering initially');

        relayPrerenderHtml([`${testRealmURL}books/1.json`], 2);
        await waitUntil(() => search.entries[0]?.html.length === 1, {
          timeout: 10_000,
        });

        assert.strictEqual(search.entries[0].html[0].html, '<div>Mango</div>');
        assert.strictEqual(
          capturedIfNoneMatch,
          '"2:none"',
          'a member with no rendering sends the none-html validator',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
        storeService.fetchCardEntry = originalFetchCardEntry;
      }
    });

    test('a full-text (matches) query re-runs in full instead of refreshing members', async function (assert) {
      let searchCount = 0;
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () => {
        searchCount++;
        return entryCollectionDoc([
          {
            id: `${testRealmURL}books/1`,
            indexGen: 1,
            htmlGen: 1,
            html: '<div>Mango</div>',
          },
        ]);
      };

      let getCount = 0;
      let originalFetchCardEntry =
        storeService.fetchCardEntry.bind(storeService);
      storeService.fetchCardEntry = (async () => {
        getCount++;
        return { notModified: true };
      }) as typeof storeService.fetchCardEntry;

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: {
              filter: { 'item.on': bookRef, matches: 'mango' },
              realms: [testRealmURL],
            },
          },
        }));
        await search.loaded;
        let baseline = searchCount;

        relayPrerenderHtml([`${testRealmURL}books/1.json`], 2);
        await waitUntil(() => searchCount > baseline, { timeout: 10_000 });
        await settled();

        assert.ok(
          searchCount > baseline,
          'a matches query re-runs the whole search (membership can change)',
        );
        assert.strictEqual(
          getCount,
          0,
          'no per-member GET for a matches query',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
        storeService.fetchCardEntry = originalFetchCardEntry;
      }
    });

    test('a failed member GET falls back to a full re-run', async function (assert) {
      let searchCount = 0;
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () => {
        searchCount++;
        return entryCollectionDoc([
          {
            id: `${testRealmURL}books/1`,
            indexGen: 1,
            htmlGen: 1,
            html: '<div>Mango</div>',
          },
        ]);
      };

      let originalFetchCardEntry =
        storeService.fetchCardEntry.bind(storeService);
      storeService.fetchCardEntry = (async () => {
        throw new Error('boom');
      }) as typeof storeService.fetchCardEntry;

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;
        let baseline = searchCount;

        relayPrerenderHtml([`${testRealmURL}books/1.json`], 2);
        await waitUntil(() => searchCount > baseline, { timeout: 10_000 });
        await settled();

        assert.ok(
          searchCount > baseline,
          'a member the GET could not refresh triggers a coarse re-run',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
        storeService.fetchCardEntry = originalFetchCardEntry;
      }
    });

    test('an item-only fieldset takes the coarse re-run — render errors can flip its membership', async function (assert) {
      // Without the html branch the search runs the data-only projection,
      // which excludes file rows with an effective error and whose full-text
      // `matches` reads the render channel — and a render error lands on the
      // prerendered_html channel. So a prerender_html event can
      // change this query's membership and a per-member refresh would miss
      // that. The doc content is irrelevant to the routing decision under
      // test.
      let itemOnlyDoc: SearchEntryResults = {
        data: [
          {
            type: EntryResourceType,
            id: `${testRealmURL}books/1`,
            relationships: {},
            meta: { generation: 1 },
          },
        ],
        meta: { page: { total: 1 } },
      };
      let searchCount = 0;
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () => {
        searchCount++;
        return itemOnlyDoc;
      };
      let getCount = 0;
      let originalFetchCardEntry =
        storeService.fetchCardEntry.bind(storeService);
      storeService.fetchCardEntry = (async () => {
        getCount++;
        return { notModified: true };
      }) as typeof storeService.fetchCardEntry;

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: {
              filter: { 'item.on': bookRef },
              fields: { entry: ['item'] },
              realms: [testRealmURL],
            },
          },
        }));
        await search.loaded;
        let baseline = searchCount;

        relayPrerenderHtml([`${testRealmURL}books/1.json`], 2);
        await waitUntil(() => searchCount > baseline, { timeout: 10_000 });
        await settled();

        assert.ok(
          searchCount > baseline,
          'an item-only query re-runs the whole search on a prerender_html event',
        );
        assert.strictEqual(getCount, 0, 'no per-member GET is attempted');
      } finally {
        storeService.searchEntries = originalSearchEntries;
        storeService.fetchCardEntry = originalFetchCardEntry;
      }
    });

    test('coalesced events refresh the union of their members, each judged at its own generation', async function (assert) {
      let book1 = `${testRealmURL}books/1`;
      let book2 = `${testRealmURL}books/2`;
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () =>
        entryCollectionDoc([
          { id: book1, indexGen: 1, htmlGen: 1, html: '<div>Mango v1</div>' },
          {
            id: book2,
            indexGen: 1,
            htmlGen: 1,
            html: '<div>Van Gogh v1</div>',
          },
        ]);

      // The first GET (event 1's member) never resolves, holding the run
      // mid-GET so event 2 restarts it; the replacement run must cover both
      // events' members.
      let getUrls: string[] = [];
      let originalFetchCardEntry =
        storeService.fetchCardEntry.bind(storeService);
      storeService.fetchCardEntry = (async (url: string) => {
        getUrls.push(url);
        if (getUrls.length === 1) {
          return new Promise(() => {});
        }
        return {
          notModified: false,
          doc: entrySingleDoc({
            id: url,
            indexGen: 1,
            htmlGen: url === book2 ? 3 : 2,
            html: `<div>${url === book2 ? 'Van Gogh' : 'Mango'} v2</div>`,
          }),
        };
      }) as typeof storeService.fetchCardEntry;

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;

        relayPrerenderHtml([`${testRealmURL}books/1.json`], 2);
        await waitUntil(() => getUrls.length === 1, { timeout: 10_000 });
        relayPrerenderHtml([`${testRealmURL}books/2.json`], 3);
        await waitUntil(
          () =>
            search.entries.find((e) => e.id === book1)?.htmlGeneration === 2 &&
            search.entries.find((e) => e.id === book2)?.htmlGeneration === 3,
          { timeout: 10_000 },
        );
        await settled();

        assert.deepEqual(
          getUrls.slice(1).sort(),
          [book1, book2],
          "the replacement run refreshes both events' members",
        );
        assert.strictEqual(
          search.entries.find((e) => e.id === book1)?.html[0]?.html,
          '<div>Mango v2</div>',
        );
        assert.strictEqual(
          search.entries.find((e) => e.id === book2)?.html[0]?.html,
          '<div>Van Gogh v2</div>',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
        storeService.fetchCardEntry = originalFetchCardEntry;
      }
    });

    test('an index event on another realm mid-refresh does not drop the HTML update', async function (assert) {
      let bookAId = `${testRealmURL}books/1`;
      let bookBId = `${testRealm2URL}books/other`;
      let staleDoc = entryCollectionDoc([
        { id: bookAId, indexGen: 1, htmlGen: 1, html: '<div>Mango v1</div>' },
        { id: bookBId, indexGen: 1, htmlGen: 1, html: '<div>Paper</div>' },
      ]);
      let freshDoc = entryCollectionDoc([
        { id: bookAId, indexGen: 1, htmlGen: 2, html: '<div>Mango v2</div>' },
        { id: bookBId, indexGen: 1, htmlGen: 1, html: '<div>Paper</div>' },
      ]);
      let fetchedRealms: string[][] = [];
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async (_query, realms) => {
        fetchedRealms.push([...(realms ?? [])].sort());
        return fetchedRealms.length === 1 ? staleDoc : freshDoc;
      };

      // The member GET never resolves, holding the selective refresh mid-GET
      // so the index event's restart lands while it is in flight.
      let getCount = 0;
      let originalFetchCardEntry =
        storeService.fetchCardEntry.bind(storeService);
      storeService.fetchCardEntry = (async () => {
        getCount++;
        return new Promise(() => {});
      }) as typeof storeService.fetchCardEntry;

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: {
              filter: { 'item.on': bookRef },
              realms: [testRealmURL, testRealm2URL],
            },
          },
        }));
        await search.loaded;
        assert.strictEqual(search.entries.length, 2);

        relayPrerenderHtml([`${testRealmURL}books/1.json`], 2);
        await waitUntil(() => getCount > 0, { timeout: 10_000 });

        // An incremental index event on the OTHER realm restarts the task
        // while the member GET is in flight. The queued HTML invalidation
        // must fold into the coarse re-run — not die with the cancelled run.
        getService('message-service').relayRealmEvent({
          eventName: 'index',
          indexType: 'incremental',
          invalidations: [],
          realmURL: testRealm2URL,
        });
        await waitUntil(
          () =>
            search.entries.find((e) => e.id === bookAId)?.htmlGeneration === 2,
          { timeout: 10_000 },
        );
        await settled();

        assert.deepEqual(
          fetchedRealms[fetchedRealms.length - 1],
          [testRealmURL, testRealm2URL].sort(),
          "the coarse re-run covers the prerender event's realm too",
        );
        assert.strictEqual(
          search.entries.find((e) => e.id === bookAId)?.html[0]?.html,
          '<div>Mango v2</div>',
          'the invalidated member picked up the fresh HTML through the fold',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
        storeService.fetchCardEntry = originalFetchCardEntry;
      }
    });

    test('a stylesheet-import failure during a member refresh degrades that entry to unstyled without a full re-run', async function (assert) {
      let cssHref = `${testRealmURL}book.gts.deadbeef.glimmer-scoped.css`;
      let searchCount = 0;
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () => {
        searchCount++;
        return entryCollectionDoc([
          {
            id: `${testRealmURL}books/1`,
            indexGen: 1,
            htmlGen: 1,
            html: '<div>Mango v1</div>',
          },
        ]);
      };
      let originalFetchCardEntry =
        storeService.fetchCardEntry.bind(storeService);
      storeService.fetchCardEntry = (async () => ({
        notModified: false,
        doc: entrySingleDoc({
          id: `${testRealmURL}books/1`,
          indexGen: 1,
          htmlGen: 2,
          html: '<div>Mango v2</div>',
          cssHref,
        }),
      })) as typeof storeService.fetchCardEntry;
      // Stubbed on the loader current at event time: `loaderService.loader`
      // is a field the service REPLACES on reset/clone, so an instance
      // captured earlier (e.g. in beforeEach) can be stale by now.
      let importCalls: string[] = [];
      let stubbedLoader: Loader | undefined;
      let originalImport: Loader['import'] | undefined;

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;
        let baseline = searchCount;

        stubbedLoader = loaderService.loader;
        originalImport = stubbedLoader.import.bind(stubbedLoader);
        stubbedLoader.import = (async (url: string) => {
          importCalls.push(url);
          if (url === cssHref) {
            throw new Error('stylesheet fetch failed');
          }
          return originalImport!(url);
        }) as Loader['import'];

        relayPrerenderHtml([`${testRealmURL}books/1.json`], 2);
        await waitUntil(() => search.entries[0]?.htmlGeneration === 2, {
          timeout: 10_000,
        });
        await settled();

        assert.true(
          importCalls.includes(cssHref),
          'the member refresh actually attempted the stylesheet import',
        );
        assert.strictEqual(
          searchCount,
          baseline,
          'a failed stylesheet import degrades the entry rather than triggering the coarse re-run',
        );
        assert.strictEqual(
          search.entries[0]?.htmlGeneration,
          2,
          "the member's refresh is applied even though its stylesheet failed to load",
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
        storeService.fetchCardEntry = originalFetchCardEntry;
        if (stubbedLoader && originalImport) {
          stubbedLoader.import = originalImport;
        }
      }
    });

    test('a row whose only change is its generation stamps keeps identity and adopts the stamps', async function (assert) {
      // The invalidation fan-out re-indexes dependents whose content is often
      // byte-identical — only the stamps move. Those rows must not remount
      // (identity preserved) but must carry the fresh stamps, or later events
      // would judge staleness against outdated generations.
      let docs = [
        entryCollectionDoc([
          {
            id: `${testRealmURL}books/1`,
            indexGen: 1,
            htmlGen: 1,
            html: '<div>Mango</div>',
          },
        ]),
        entryCollectionDoc([
          {
            id: `${testRealmURL}books/1`,
            indexGen: 2,
            htmlGen: 2,
            html: '<div>Mango</div>',
          },
        ]),
      ];
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () => docs.shift() ?? docs[0];

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;
        let before = search.entries[0];
        assert.strictEqual(before.htmlGeneration, 1);

        getService('message-service').relayRealmEvent({
          eventName: 'index',
          indexType: 'incremental',
          invalidations: [`${testRealmURL}books/1.json`],
          realmURL: testRealmURL,
        });
        await waitUntil(() => search.entries[0]?.htmlGeneration === 2, {
          timeout: 10_000,
        });
        await settled();

        assert.strictEqual(
          search.entries[0],
          before,
          'the content-unchanged row keeps its object identity',
        );
        assert.strictEqual(before.indexGeneration, 2, 'the stamps are adopted');
      } finally {
        storeService.searchEntries = originalSearchEntries;
      }
    });

    test('clearing the query mid-refresh stops the remaining member GETs', async function (assert) {
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () =>
        entryCollectionDoc([
          {
            id: `${testRealmURL}books/1`,
            indexGen: 1,
            htmlGen: 1,
            html: '<div>Mango</div>',
          },
          {
            id: `${testRealmURL}books/2`,
            indexGen: 1,
            htmlGen: 1,
            html: '<div>Van Gogh</div>',
          },
        ]);

      // The first GET is held open; once the query is cleared and the GET
      // resolves, the (uncancellable) helper must not proceed to the second
      // member.
      let getCount = 0;
      let releaseFirstGet: (value: {
        notModified: false;
        doc: EntrySingleDocument;
      }) => void;
      let firstGet = new Promise<{
        notModified: false;
        doc: EntrySingleDocument;
      }>((resolve) => (releaseFirstGet = resolve));
      let originalFetchCardEntry =
        storeService.fetchCardEntry.bind(storeService);
      storeService.fetchCardEntry = (async () => {
        getCount++;
        return firstGet;
      }) as typeof storeService.fetchCardEntry;

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;

        relayPrerenderHtml(
          [`${testRealmURL}books/1.json`, `${testRealmURL}books/2.json`],
          2,
        );
        await waitUntil(() => getCount === 1, { timeout: 10_000 });

        search.modify([], { query: undefined });
        releaseFirstGet!({
          notModified: false,
          doc: entrySingleDoc({
            id: `${testRealmURL}books/1`,
            indexGen: 1,
            htmlGen: 2,
            html: '<div>Mango v2</div>',
          }),
        });
        await settled();

        assert.strictEqual(
          getCount,
          1,
          'no further member GET fires after the query is cleared',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
        storeService.fetchCardEntry = originalFetchCardEntry;
      }
    });

    test('a non-incremental index event does not re-run the search', async function (assert) {
      let searchCount = 0;
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async () => {
        searchCount++;
        return entryCollectionDoc([
          {
            id: `${testRealmURL}books/1`,
            indexGen: 1,
            htmlGen: 1,
            html: '<div>Mango</div>',
          },
        ]);
      };

      try {
        let search = getResourceForTest(storeService, () => ({
          named: {
            query: { filter: { 'item.on': bookRef }, realms: [testRealmURL] },
          },
        }));
        await search.loaded;
        let baseline = searchCount;

        getService('message-service').relayRealmEvent({
          eventName: 'index',
          indexType: 'full',
          realmURL: testRealmURL,
        });
        await settled();

        assert.strictEqual(
          searchCount,
          baseline,
          'a full (non-incremental) index event leaves the search alone',
        );
      } finally {
        storeService.searchEntries = originalSearchEntries;
      }
    });

    // Exercises the real card+html GET (not stubbed) against the in-browser
    // realm: the validator the client reconstructs from a member's held
    // generations must match the server's composite ETag, or the 304 that keeps
    // a rendering live would never fire.
    test('the real card+html GET round-trips and its ETag matches the reconstructed validator', async function (assert) {
      let url = `${testRealmURL}books/1`;
      let first = await storeService.fetchCardEntry(url, {
        kind: 'card',
        format: 'fitted',
      });
      assert.false(first.notModified, 'the first GET returns the entry');
      if (!first.notModified) {
        let entry = first.doc.data;
        assert.strictEqual(entry.id, url);
        let htmlRef = entry.relationships.html?.data?.[0];
        assert.ok(htmlRef, 'the entry carries a rendering');
        let htmlResource = first.doc.included?.find(
          (resource) => resource.id === htmlRef!.id,
        );
        assert.ok(htmlResource, 'the rendering rides in included');

        // Reconstruct the composite validator the selective refresh sends,
        // from the generations the response carries — the same shape
        // `memberValidator` builds.
        let indexGeneration = (
          entry.meta as { generation?: number } | undefined
        )?.generation;
        let htmlGeneration = (
          htmlResource as { meta?: { generation?: number } } | undefined
        )?.meta?.generation;
        let validator = `"${indexGeneration ?? 0}:${htmlGeneration ?? 'none'}"`;

        let second = await storeService.fetchCardEntry(url, {
          kind: 'card',
          format: 'fitted',
          ifNoneMatch: validator,
        });
        assert.true(
          second.notModified,
          'the reconstructed validator matches the server ETag, so the GET 304s',
        );
      }
    });
  });

  // Each searched realm names a shared hashed stylesheet under its own
  // `_scoped-css/` path; the copies carry one content hash.
  module('stylesheets shared across realms', function () {
    const sharedHash = '0123456789abcdef0123456789abcdef';
    let sharedHref = (realmURL: string) =>
      `${realmURL}_scoped-css/book.md5-${sharedHash}.glimmer-scoped.css`;
    let specs: BookEntrySpec[] = [
      {
        id: `${testRealmURL}books/1`,
        indexGen: 1,
        htmlGen: 1,
        cssHref: sharedHref(testRealmURL),
      },
      {
        id: `${testRealm2URL}books/other`,
        indexGen: 1,
        htmlGen: 1,
        cssHref: sharedHref(testRealm2URL),
      },
    ];

    // The rows, and their stylesheets, of the searched realms.
    function styledDoc(
      realms: string[],
      rows: BookEntrySpec[],
    ): SearchEntryResults {
      let searched = rows.filter((spec) =>
        realms.some((realm) => spec.id.startsWith(realm)),
      );
      let doc = entryCollectionDoc(searched);
      doc.included = [...(doc.included ?? []), ...cssResourcesFor(searched)];
      return doc;
    }

    function searchRealms(realms = [testRealmURL, testRealm2URL]) {
      return getResourceForTest(storeService, () => ({
        named: {
          query: { filter: { 'item.on': bookRef }, realms },
        },
      }));
    }

    // Records every search and every stylesheet import on the current loader;
    // `failing` hrefs reject, once `failuresWaitFor` settles when it is given,
    // and the rest resolve without a fetch. Searches return `rows`.
    async function withStubbedStylesheets(
      failing: string[],
      run: (importCalls: string[], searchCount: () => number) => Promise<void>,
      {
        failuresWaitFor,
        rows = specs,
      }: { failuresWaitFor?: Promise<void>; rows?: BookEntrySpec[] } = {},
    ) {
      let originalSearchEntries = storeService.searchEntries.bind(storeService);
      let searches = 0;
      storeService.searchEntries = async (_query, realms) => {
        searches++;
        return styledDoc(realms ?? [], rows);
      };
      let stubbedLoader = loaderService.loader;
      let originalImport = stubbedLoader.import.bind(stubbedLoader);
      let importCalls: string[] = [];
      stubbedLoader.import = (async (url: string) => {
        if (!url.endsWith('.glimmer-scoped.css')) {
          return originalImport(url);
        }
        importCalls.push(url);
        if (failing.includes(url)) {
          await failuresWaitFor;
          throw new Error('stylesheet fetch failed');
        }
        return {};
      }) as Loader['import'];
      try {
        await run(importCalls, () => searches);
      } finally {
        storeService.searchEntries = originalSearchEntries;
        stubbedLoader.import = originalImport;
      }
    }

    test('a stylesheet several realms share loads once', async function (assert) {
      await withStubbedStylesheets([], async (importCalls) => {
        let search = searchRealms();
        await search.loaded;
        assert.strictEqual(search.entries.length, 2, 'both realms have a row');
        assert.deepEqual(
          importCalls,
          [sharedHref(testRealmURL)],
          "one realm's copy loads; the other realm's copy is not fetched",
        );

        // The loader serves this import from its cache; it still runs, so it
        // records the stylesheet as a dependency of whatever is rendering.
        let again = searchRealms();
        await again.loaded;
        assert.deepEqual(
          importCalls,
          [sharedHref(testRealmURL), sharedHref(testRealmURL)],
          'a later search imports the copy that loaded, never the other copy',
        );
      });
    });

    test('realms whose stylesheets differ each load their own', async function (assert) {
      let otherHref = `${testRealm2URL}_scoped-css/book.md5-fedcba9876543210fedcba9876543210.glimmer-scoped.css`;
      let rows = [specs[0], { ...specs[1], cssHref: otherHref }];
      await withStubbedStylesheets(
        [],
        async (importCalls) => {
          await searchRealms().loaded;
          assert.deepEqual(importCalls, [sharedHref(testRealmURL), otherHref]);
        },
        { rows },
      );
    });

    test("a realm whose copy fails to load falls back to another realm's copy", async function (assert) {
      await withStubbedStylesheets(
        [sharedHref(testRealmURL)],
        async (importCalls) => {
          let search = searchRealms();
          await search.loaded;
          assert.deepEqual(importCalls, [
            sharedHref(testRealmURL),
            sharedHref(testRealm2URL),
          ]);

          let again = searchRealms();
          await again.loaded;
          assert.deepEqual(
            importCalls,
            [
              sharedHref(testRealmURL),
              sharedHref(testRealm2URL),
              sharedHref(testRealm2URL),
            ],
            'the copy that loaded serves later searches',
          );
        },
      );
    });

    test('a stylesheet that no copy could load is tried again by the next search', async function (assert) {
      await withStubbedStylesheets(
        [sharedHref(testRealmURL), sharedHref(testRealm2URL)],
        async (importCalls) => {
          let search = searchRealms();
          await search.loaded;
          assert.strictEqual(
            search.entries.length,
            2,
            'the rows render unstyled',
          );
          assert.strictEqual(importCalls.length, 2, 'both copies were tried');

          let again = searchRealms();
          await again.loaded;
          assert.strictEqual(importCalls.length, 4, 'both copies tried again');
        },
      );
    });

    test("a search that joined another search's failing load falls back to its own realm's copy", async function (assert) {
      let releaseFailure!: () => void;
      let failureHeld = new Promise<void>((resolve) => {
        releaseFailure = resolve;
      });
      await withStubbedStylesheets(
        [sharedHref(testRealmURL)],
        async (importCalls, searchCount) => {
          let first = searchRealms([testRealmURL]).loaded;
          let second = searchRealms([testRealm2URL]).loaded;
          await waitUntil(
            () =>
              searchCount() === 2 &&
              importCalls.includes(sharedHref(testRealmURL)),
          );
          // Lets the second search reach its stylesheets, joining the first
          // search's load while that load is still pending.
          await new Promise((resolve) => setTimeout(resolve, 0));
          assert.deepEqual(
            importCalls,
            [sharedHref(testRealmURL)],
            'the second search joined the load already running',
          );

          releaseFailure();
          await Promise.all([first, second]);
          assert.deepEqual(importCalls, [
            sharedHref(testRealmURL),
            sharedHref(testRealm2URL),
          ]);
        },
        { failuresWaitFor: failureHeld },
      );
    });

    test("a search loads its own realm's copy when the copy that loaded earlier stops loading", async function (assert) {
      let failing: string[] = [];
      await withStubbedStylesheets(failing, async (importCalls) => {
        await searchRealms().loaded;
        failing.push(sharedHref(testRealmURL));

        await searchRealms([testRealm2URL]).loaded;
        assert.deepEqual(importCalls, [
          sharedHref(testRealmURL),
          sharedHref(testRealmURL),
          sharedHref(testRealm2URL),
        ]);
      });
    });

    test('a copy that failed before another copy loaded is tried again when the loaded copy stops loading', async function (assert) {
      let failing = [sharedHref(testRealmURL)];
      await withStubbedStylesheets(failing, async (importCalls) => {
        await searchRealms().loaded;
        failing.splice(0, failing.length, sharedHref(testRealm2URL));

        let again = searchRealms();
        await again.loaded;
        assert.deepEqual(importCalls, [
          sharedHref(testRealmURL),
          sharedHref(testRealm2URL),
          sharedHref(testRealm2URL),
          sharedHref(testRealmURL),
        ]);
      });
    });

    test('clearing the injected stylesheets lets the next search load them again', async function (assert) {
      await withStubbedStylesheets([], async (importCalls) => {
        let search = searchRealms([testRealm2URL]);
        await search.loaded;
        assert.deepEqual(importCalls, [sharedHref(testRealm2URL)]);

        clearInjectedScopedCSS();

        let again = searchRealms();
        await again.loaded;
        assert.deepEqual(
          importCalls,
          [sharedHref(testRealm2URL), sharedHref(testRealmURL)],
          'the next search loads its own first copy, not the one loaded before',
        );
      });
    });

    // A card error in the second realm that shows its last-known-good HTML,
    // which names that realm's copy of the shared stylesheet.
    async function renderCardErrorWithLastKnownGoodHtml() {
      let error: CardErrorJSONAPI = {
        id: `${testRealm2URL}books/broken`,
        status: 500,
        title: 'Internal Server Error',
        message: 'the card failed to render',
        realm: testRealm2URL,
        meta: {
          lastKnownGoodHtml: '<p data-test-last-known-good>Broken</p>',
          cardTitle: 'Broken',
          scopedCssUrls: [sharedHref(testRealm2URL)],
          stack: null,
        },
      };
      await render(<template><CardError @error={{error}} /></template>);
    }

    test("a card error's last-known-good HTML reuses the stylesheet a search loaded from another realm", async function (assert) {
      await withStubbedStylesheets([], async (importCalls) => {
        await searchRealms([testRealmURL]).loaded;
        assert.deepEqual(importCalls, [sharedHref(testRealmURL)]);

        await renderCardErrorWithLastKnownGoodHtml();
        await waitUntil(() => importCalls.length === 2);
        assert.dom('[data-test-last-known-good]').exists();
        assert.deepEqual(
          importCalls,
          [sharedHref(testRealmURL), sharedHref(testRealmURL)],
          "the card error imports the copy that loaded, not its own realm's",
        );
      });
    });

    test("a search reuses the stylesheet a card error's last-known-good HTML loaded from another realm", async function (assert) {
      await withStubbedStylesheets([], async (importCalls) => {
        await renderCardErrorWithLastKnownGoodHtml();
        await waitUntil(() => importCalls.length === 1);
        assert.deepEqual(importCalls, [sharedHref(testRealm2URL)]);

        await searchRealms().loaded;
        assert.deepEqual(
          importCalls,
          [sharedHref(testRealm2URL), sharedHref(testRealm2URL)],
          "the search imports the card error's copy, not the first realm's",
        );
      });
    });

    test("a card error's last-known-good HTML renders unstyled, naming each copy's error, when no copy of its stylesheet loads", async function (assert) {
      let failing: string[] = [];
      let warnings: string[] = [];
      let originalWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(String(args[0]));
        originalWarn.apply(console, args);
      };
      try {
        await withStubbedStylesheets(failing, async (importCalls) => {
          await searchRealms([testRealmURL]).loaded;
          failing.push(sharedHref(testRealmURL), sharedHref(testRealm2URL));

          await renderCardErrorWithLastKnownGoodHtml();
          await waitUntil(() =>
            warnings.some((w) => w.includes('glimmer-scoped.css')),
          );
          assert.dom('[data-test-last-known-good]').exists();
          assert.deepEqual(importCalls, [
            sharedHref(testRealmURL),
            sharedHref(testRealmURL),
            sharedHref(testRealm2URL),
          ]);
          let cssWarnings = warnings.filter((w) =>
            w.includes('glimmer-scoped.css'),
          );
          assert.strictEqual(cssWarnings.length, 1, 'one warning');
          let [warning] = cssWarnings;
          assert.true(
            warning.startsWith(
              `could not load scoped stylesheet ${sharedHref(testRealm2URL)}; ` +
                `last known good HTML renders unstyled: `,
            ),
            "the warning names the card error's stylesheet and its consequence",
          );
          for (let href of [
            sharedHref(testRealmURL),
            sharedHref(testRealm2URL),
          ]) {
            assert.true(
              warning.includes(`${href}: Error: stylesheet fetch failed`),
              `the warning labels ${href}'s error`,
            );
          }
        });
      } finally {
        console.warn = originalWarn;
      }
    });
  });

  test('an entry with an empty html array upgrades when its rendering lands on a later event', async function (assert) {
    let entryURL = `${testRealmURL}books/1`;
    let renderingId = htmlResourceId({
      url: entryURL,
      format: 'fitted',
      renderType: bookRef,
    });
    let cssHref = `${testRealmURL}book.gts.abc123.glimmer-scoped.css`;

    // The matched-but-not-yet-rendered shape: the html branch is pinned but
    // no rendering satisfies the htmlQuery yet.
    let unrenderedDoc: SearchEntryResults = {
      data: [
        {
          type: EntryResourceType,
          id: entryURL,
          relationships: { html: { data: [] } },
        },
      ],
      meta: { page: { total: 1 } },
    };
    let renderedDoc: SearchEntryResults = {
      data: [
        {
          type: EntryResourceType,
          id: entryURL,
          relationships: {
            html: { data: [{ type: HtmlResourceType, id: renderingId }] },
          },
        },
      ],
      included: [
        {
          type: HtmlResourceType,
          id: renderingId,
          attributes: {
            html: '<div>Mango</div>',
            cardType: 'Book',
            format: 'fitted',
            renderType: bookRef,
          },
          relationships: {
            styles: { data: [{ type: CssResourceType, id: 'deadbeef' }] },
          },
        },
        {
          type: CssResourceType,
          id: 'deadbeef',
          attributes: { href: cssHref },
        },
      ],
      meta: { page: { total: 1 } },
    };

    let docs = [unrenderedDoc, renderedDoc, renderedDoc];
    let originalSearchEntries = storeService.searchEntries.bind(storeService);
    storeService.searchEntries = async () => docs.shift() ?? renderedDoc;
    let originalImport = loader.import.bind(loader);
    loader.import = (async (url: string) =>
      url === cssHref ? {} : originalImport(url)) as Loader['import'];

    try {
      let search = getResourceForTest(storeService, () => ({
        named: {
          query: {
            filter: { 'item.on': bookRef },
            realms: [testRealmURL],
          },
        },
      }));
      await search.loaded;

      assert.strictEqual(search.entries.length, 1);
      assert.deepEqual(
        search.entries[0].html,
        [],
        'the entry matched but carries no rendering yet',
      );

      // Any incremental event in the realm triggers the re-run that picks up
      // the landed rendering.
      await realm.write('books/9.json', bookDoc('Trigger'));
      await waitUntil(() => search.entries[0]?.html.length === 1, {
        timeout: 10_000,
      });

      let [rendering] = search.entries[0].html;
      assert.strictEqual(rendering.id, renderingId);
      assert.strictEqual(rendering.html, '<div>Mango</div>');
      assert.deepEqual(
        rendering.cssUrls,
        [cssHref],
        'the styles references resolve to the stylesheet hrefs',
      );
    } finally {
      storeService.searchEntries = originalSearchEntries;
      loader.import = originalImport;
    }
  });

  test('an incremental event refreshes only its own realm, leaving other realms untouched', async function (assert) {
    let fetchedRealms: string[][] = [];
    let originalSearchEntries = storeService.searchEntries.bind(storeService);
    storeService.searchEntries = async (query, realms) => {
      fetchedRealms.push(realms ?? []);
      return await originalSearchEntries(query, realms);
    };

    try {
      let search = getResourceForTest(storeService, () => ({
        named: {
          query: {
            filter: { 'item.on': bookRef },
            realms: [testRealmURL, testRealm2URL],
          },
        },
      }));
      await search.loaded;

      assert.strictEqual(
        search.entries.length,
        3,
        'both realms contribute entries',
      );
      let entriesBefore = [...search.entries];
      let orderBefore = entriesBefore.map((entry) => entry.id);
      let realm2EntryBefore = entriesBefore.find(
        (entry) => entry.realmUrl === testRealm2URL,
      );
      assert.ok(realm2EntryBefore, 'realm 2 contributed an entry');

      await realm.write('books/3.json', bookDoc('Paper'));
      await waitUntil(() => search.entries.length === 4, { timeout: 10_000 });

      assert.deepEqual(
        fetchedRealms[fetchedRealms.length - 1],
        [testRealmURL],
        'the refresh fetch is scoped to the realm whose index moved',
      );
      assert.deepEqual(
        search.entries.map((entry) => entry.id),
        [...orderBefore, `${testRealmURL}books/3`],
        'surviving rows keep their positions; the new row appends',
      );
      let realm2EntryAfter = search.entries.find(
        (entry) => entry.realmUrl === testRealm2URL,
      );
      assert.strictEqual(
        realm2EntryAfter,
        realm2EntryBefore,
        "realm 2's entry keeps its identity through realm 1's refresh",
      );
      for (let entryBefore of entriesBefore.filter(
        (entry) => entry.realmUrl === testRealmURL,
      )) {
        assert.strictEqual(
          search.entries.find((entry) => entry.id === entryBefore.id),
          entryBefore,
          `unchanged refreshed row ${entryBefore.id} keeps its identity`,
        );
      }
      assert.strictEqual(search.meta.page.total, 4);
    } finally {
      storeService.searchEntries = originalSearchEntries;
    }
  });

  test("a realm a refresh leaves out has no total, and the answer stays marked incomplete through another realm's refresh", async function (assert) {
    let realm1Fails = false;
    let originalSearchEntries = storeService.searchEntries.bind(storeService);
    storeService.searchEntries = async (query, realms) => {
      // As the server answers a search of one realm that fails to mount or
      // search: a success with no rows, no per-realm totals, marked
      // incomplete.
      if (realm1Fails && realms?.length === 1 && realms[0] === testRealmURL) {
        return { data: [], meta: { page: { total: 0 }, incomplete: true } };
      }
      return await originalSearchEntries(query, realms);
    };

    try {
      let search = getResourceForTest(storeService, () => ({
        named: {
          query: {
            filter: { 'item.on': bookRef },
            realms: [testRealmURL, testRealm2URL],
          },
        },
      }));
      await search.loaded;
      assert.strictEqual(search.meta.realmTotals?.[testRealmURL], 2);
      assert.strictEqual(search.meta.realmTotals?.[testRealm2URL], 1);

      realm1Fails = true;
      await realm.write('books/3.json', bookDoc('Ink'));
      await waitUntil(() => search.meta.incomplete === true, {
        timeout: 10_000,
      });
      await settled();

      assert.deepEqual(
        search.entries.map((entry) => entry.realmUrl),
        [testRealm2URL],
        'the realm left out has no rows',
      );
      assert.strictEqual(
        search.meta.realmTotals?.[testRealmURL],
        undefined,
        'the realm left out has no total',
      );
      assert.strictEqual(search.meta.realmTotals?.[testRealm2URL], 1);

      await realm2.write('books/more.json', bookDoc('Quill'));
      await waitUntil(() => search.entries.length === 2, { timeout: 10_000 });
      await settled();

      assert.true(
        search.meta.incomplete,
        "another realm's full answer leaves the answer marked incomplete",
      );
      assert.strictEqual(
        search.meta.realmTotals?.[testRealmURL],
        undefined,
        'the realm left out still has no total',
      );
      assert.strictEqual(search.meta.realmTotals?.[testRealm2URL], 2);
    } finally {
      storeService.searchEntries = originalSearchEntries;
    }
  });

  test('a paginated query takes a full re-run on an incremental event, keeping the server total', async function (assert) {
    let fetchedRealms: string[][] = [];
    let originalSearchEntries = storeService.searchEntries.bind(storeService);
    storeService.searchEntries = async (query, realms) => {
      fetchedRealms.push(realms ?? []);
      return await originalSearchEntries(query, realms);
    };

    try {
      let search = getResourceForTest(storeService, () => ({
        named: {
          query: {
            filter: { 'item.on': bookRef },
            page: { size: 2 },
            realms: [testRealmURL, testRealm2URL],
          },
        },
      }));
      await search.loaded;

      // federated pagination applies per realm: realm 1 contributes a full
      // page (2 of its 2 books), realm 2 its single book
      assert.strictEqual(search.entries.length, 3);
      assert.strictEqual(
        search.meta.page.total,
        3,
        'the server total spans all pages',
      );

      await realm.write('books/3.json', bookDoc('Paper'));
      await waitUntil(() => search.meta.page.total === 4, { timeout: 10_000 });

      assert.deepEqual(
        fetchedRealms[fetchedRealms.length - 1],
        [testRealmURL, testRealm2URL],
        'a paginated query re-fetches all realms — no realm-scoped splice',
      );
      assert.strictEqual(
        search.entries.length,
        3,
        "realm 1's contribution stays page-limited",
      );
      assert.strictEqual(
        search.meta.page.total,
        4,
        'the total stays server-accurate after the live update',
      );
    } finally {
      storeService.searchEntries = originalSearchEntries;
    }
  });

  module('a query naming no page that the server pages', function (hooks) {
    let fetchedRealms: string[][];
    let originalSearchEntries: StoreService['searchEntries'];

    hooks.beforeEach(function () {
      fetchedRealms = [];
      originalSearchEntries = storeService.searchEntries.bind(storeService);
      storeService.searchEntries = async (query, realms) => {
        fetchedRealms.push(realms ?? []);
        return await originalSearchEntries(query, realms);
      };
    });

    hooks.afterEach(function () {
      storeService.searchEntries = originalSearchEntries;
      resetSearchBoundsForTests();
    });

    test('rows short of the total take a full re-run, keeping the server total', async function (assert) {
      // A default page of one: realm 1 answers one of its two books.
      setSearchBoundsForTests({ serverMaxPageSize: 1 });
      let search = getResourceForTest(storeService, () => ({
        named: {
          query: {
            filter: { 'item.on': bookRef },
            realms: [testRealmURL, testRealm2URL],
          },
        },
      }));
      await search.loaded;
      assert.strictEqual(search.entries.length, 2, 'one row per realm');
      assert.strictEqual(search.meta.page.total, 3, 'the server total');

      await realm.write('books/3.json', bookDoc('Paper'));
      await waitUntil(() => search.meta.page.total === 4, { timeout: 10_000 });

      assert.deepEqual(
        fetchedRealms[fetchedRealms.length - 1],
        [testRealmURL, testRealm2URL],
        'the refresh re-fetches every realm — no realm-scoped splice',
      );
      assert.strictEqual(
        search.entries.length,
        2,
        'each realm still answers one page',
      );
    });

    test('a realm-scoped refresh that comes back short re-runs over every realm', async function (assert) {
      // A default page of two holds every row (two books in realm 1, one in
      // realm 2) until a third book lands in realm 1.
      setSearchBoundsForTests({ serverMaxPageSize: 2 });
      let search = getResourceForTest(storeService, () => ({
        named: {
          query: {
            filter: { 'item.on': bookRef },
            realms: [testRealmURL, testRealm2URL],
          },
        },
      }));
      await search.loaded;
      assert.strictEqual(search.entries.length, 3, 'every row is held');
      assert.strictEqual(search.meta.page.total, 3);

      await realm.write('books/3.json', bookDoc('Paper'));
      await waitUntil(() => search.meta.page.total === 4, { timeout: 10_000 });

      assert.deepEqual(
        fetchedRealms.slice(-2),
        [[testRealmURL], [testRealmURL, testRealm2URL]],
        'the realm-scoped fetch came back short, so every realm is re-fetched',
      );
      assert.strictEqual(
        search.entries.length,
        3,
        "realm 1's rows stay one page; realm 2's row is kept",
      );
      assert.strictEqual(
        search.meta.page.total,
        4,
        'the total stays server-accurate',
      );
    });
  });

  test('a realm named by a registered prefix is searched, tagged and refreshed by the spelling the caller used', async function (assert) {
    let { virtualNetwork } = getService('network');
    virtualNetwork.addRealmMapping('@test/mapped/', testRealm2URL);
    let fetchedRealms: string[][] = [];
    let originalSearchEntries = storeService.searchEntries.bind(storeService);
    storeService.searchEntries = async (query, realms) => {
      fetchedRealms.push(realms ?? []);
      return await originalSearchEntries(query, realms);
    };

    try {
      let search = getResourceForTest(storeService, () => ({
        named: {
          query: {
            filter: { 'item.on': bookRef },
            realms: [testRealmURL, '@test/mapped/'],
          },
        },
      }));
      await search.loaded;

      assert.strictEqual(search.entries.length, 3, 'both realms answer');
      let realm1EntriesBefore = search.entries.filter(
        (entry) => entry.realmUrl === testRealmURL,
      );
      assert.strictEqual(realm1EntriesBefore.length, 2);
      assert.deepEqual(
        search.entries
          .filter((entry) => entry.realmUrl === '@test/mapped/')
          .map((entry) => entry.id),
        [`${testRealm2URL}books/other`],
        "the prefixed realm's row carries the realm as the caller named it",
      );

      await realm2.write('books/another.json', bookDoc('Hassan'));
      await waitUntil(() => search.entries.length === 4, { timeout: 10_000 });

      assert.deepEqual(
        fetchedRealms[fetchedRealms.length - 1],
        ['@test/mapped/'],
        'the event on the backing realm refreshes that realm alone',
      );
      for (let entryBefore of realm1EntriesBefore) {
        assert.strictEqual(
          search.entries.find((entry) => entry.id === entryBefore.id),
          entryBefore,
          `the other realm's row ${entryBefore.id} keeps its identity`,
        );
      }
    } finally {
      storeService.searchEntries = originalSearchEntries;
      virtualNetwork.removeRealmMapping('@test/mapped/');
    }
  });

  test("an event in realm 2 refreshes realm 2's rows", async function (assert) {
    let search = getResourceForTest(storeService, () => ({
      named: {
        query: {
          filter: { 'item.on': bookRef },
          realms: [testRealmURL, testRealm2URL],
        },
      },
    }));
    await search.loaded;
    assert.strictEqual(search.entries.length, 3);

    await realm2.write(
      'books/another.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: { title: 'Hassan', status: 'ready' },
          meta: {
            adoptsFrom: {
              module: testRRI('book'),
              name: 'Book',
            },
          },
        },
      }),
    );
    await waitUntil(() => search.entries.length === 4, { timeout: 10_000 });

    assert.ok(
      search.entries.find(
        (entry) => entry.id === `${testRealm2URL}books/another`,
      ),
      "realm 2's new book appears",
    );
  });

  test('does not re-fetch when the query is structurally unchanged', async function (assert) {
    let fetchCount = 0;
    let originalSearchEntries = storeService.searchEntries.bind(storeService);
    storeService.searchEntries = async (query, realms) => {
      fetchCount++;
      return await originalSearchEntries(query, realms);
    };

    try {
      let query: SearchEntryWireQuery = {
        filter: { 'item.on': bookRef },
        realms: [testRealmURL],
      };
      let search = getResourceForTest(storeService, () => ({
        named: { query },
      }));
      await search.loaded;
      assert.strictEqual(fetchCount, 1, 'initial search performed once');

      // a structurally-equal but referentially-new query must not re-run
      search.modify([], { query: JSON.parse(JSON.stringify(query)) });
      await settled();

      assert.strictEqual(fetchCount, 1, 'no re-fetch for a deep-equal query');

      search.modify([], {
        query: {
          filter: { 'item.on': bookRef, eq: { 'item.status': 'ready' } },
          realms: [testRealmURL],
        },
      });
      await settled();

      assert.strictEqual(fetchCount, 2, 'a changed query re-runs the search');
      assert.strictEqual(
        search.entries.length,
        1,
        'the new query narrows the result set',
      );
    } finally {
      storeService.searchEntries = originalSearchEntries;
    }
  });

  test('destroying the resource tears down its realm subscriptions', async function (this: RenderingTestContext, assert) {
    let fetchCount = 0;
    let originalSearchEntries = storeService.searchEntries.bind(storeService);
    storeService.searchEntries = async (query, realms) => {
      fetchCount++;
      return await originalSearchEntries(query, realms);
    };

    try {
      // The resource's lifetime is linked to its parent; destroying the
      // parent is what tears the resource down (`Resource.from` hands back a
      // lazy proxy, not the destroyable instance itself).
      let parent = {};
      setOwner(parent, this.owner);
      let search = getResourceForTest(parent, () => ({
        named: {
          query: {
            filter: { 'item.on': bookRef },
            realms: [testRealmURL],
          },
        },
      }));
      await search.loaded;
      assert.strictEqual(fetchCount, 1);

      destroy(parent);
      await settled();

      await realm.write('books/3.json', bookDoc('Paper'));
      await settled();

      assert.strictEqual(
        fetchCount,
        1,
        'no fetch fires for a realm event after the resource is destroyed',
      );
    } finally {
      storeService.searchEntries = originalSearchEntries;
    }
  });

  test('a failed fetch surfaces errors; a later successful run clears them', async function (assert) {
    let failNext = true;
    let originalSearchEntries = storeService.searchEntries.bind(storeService);
    storeService.searchEntries = async (query, realms) => {
      if (failNext) {
        failNext = false;
        let err = new Error('search exploded') as Error & { status: number };
        err.status = 500;
        throw err;
      }
      return await originalSearchEntries(query, realms);
    };

    try {
      let search = getResourceForTest(storeService, () => ({
        named: {
          query: {
            filter: { 'item.on': bookRef },
            realms: [testRealmURL],
          },
        },
      }));
      await search.loaded;

      assert.strictEqual(search.entries.length, 0);
      assert.strictEqual(search.errors?.length, 1);
      assert.strictEqual(search.errors?.[0].type, 'instance-error');
      assert.false(
        search.isLoading,
        'a failed run settles isLoading (no permanent "Searching…")',
      );

      await realm.write('books/3.json', bookDoc('Paper'));
      await waitUntil(() => search.entries.length === 3, { timeout: 10_000 });

      assert.strictEqual(
        search.errors,
        undefined,
        'a successful re-run clears the errors',
      );
    } finally {
      storeService.searchEntries = originalSearchEntries;
    }
  });

  // modify() runs inside a tracked computation (property access on the
  // resource proxy during render), so these tests exercise the resource the
  // way a real component consumes it — any tracked read-then-write inside
  // modify() throws Glimmer's mutation-after-consumption assertion here,
  // which plain-JS consumption can never surface.
  module('rendered consumption', function () {
    class QueryState {
      @tracked query: SearchEntryWireQuery | undefined;
    }

    class Harness extends GlimmerComponent<{
      Args: { state: QueryState };
    }> {
      search = getSearchEntriesResource(this, () => this.args.state.query);
      <template>
        <div data-test-entry-count>{{this.search.entries.length}}</div>
      </template>
    }

    test('a rendered consumer activates from an idle query and clears back to idle', async function (assert) {
      let state = new QueryState();

      await render(<template><Harness @state={{state}} /></template>);
      assert
        .dom('[data-test-entry-count]')
        .hasText('0', 'an idle (undefined) query renders empty');

      state.query = {
        filter: { 'item.on': bookRef },
        realms: [testRealmURL],
      };
      await settled();
      assert
        .dom('[data-test-entry-count]')
        .hasText('2', 'setting the query activates the search');

      state.query = undefined;
      await settled();
      assert
        .dom('[data-test-entry-count]')
        .hasText('0', 'returning to idle clears the standing entries');

      state.query = {
        filter: { 'item.on': bookRef, eq: { 'item.status': 'ready' } },
        realms: [testRealmURL],
      };
      await settled();
      assert
        .dom('[data-test-entry-count]')
        .hasText('1', 'a fresh query after idle re-activates');
    });

    test('changing realms while entries are standing re-runs cleanly', async function (assert) {
      let state = new QueryState();
      state.query = {
        filter: { 'item.on': bookRef },
        realms: [testRealmURL],
      };

      await render(<template><Harness @state={{state}} /></template>);

      assert.dom('[data-test-entry-count]').hasText('2');

      state.query = {
        filter: { 'item.on': bookRef },
        realms: [testRealm2URL],
      };
      await settled();
      assert
        .dom('[data-test-entry-count]')
        .hasText('1', "only the new realm's entries remain after the re-run");
    });
  });
});
