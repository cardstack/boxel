import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  applyFederatedRowBudget,
  applySearchPageBound,
  applyServerSearchPageBound,
  assertRealmsBound,
  runWithSearchTimeBudget,
  setSearchBoundsForTests,
  resetSearchBoundsForTests,
  SearchBoundError,
  MAX_SEARCH_PAGE_SIZE,
  SERVER_MAX_SEARCH_PAGE_SIZE,
  SERVER_ABSOLUTE_MAX_PAGE_SIZE,
  MAX_REALMS_PER_SEARCH_REQUEST,
  type Query,
} from '@cardstack/runtime-common';

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module(basename(import.meta.filename), function (hooks) {
  hooks.afterEach(function () {
    resetSearchBoundsForTests();
  });

  module('applySearchPageBound', function () {
    test('an absent page is clamped to the max (mandatory pagination)', function (assert) {
      let bounded = applySearchPageBound({ filter: { eq: {} } } as Query);
      assert.deepEqual(
        bounded.page,
        { size: MAX_SEARCH_PAGE_SIZE },
        'a default page size is injected',
      );
    });

    test('a page at or under the max passes through unchanged', function (assert) {
      let query = { page: { size: MAX_SEARCH_PAGE_SIZE, number: 2 } } as Query;
      assert.strictEqual(applySearchPageBound(query), query);
    });

    test('a page object with a missing size is clamped, not left unbounded', function (assert) {
      let bounded = applySearchPageBound({
        page: { number: 0 },
      } as unknown as Query);
      assert.deepEqual(
        bounded.page,
        { number: 0, size: MAX_SEARCH_PAGE_SIZE },
        'the cap is injected and page.number is preserved',
      );
    });

    test('zero requests counts without any rows', function (assert) {
      for (let bound of [applySearchPageBound, applyServerSearchPageBound]) {
        assert.strictEqual(bound({ page: { size: 0 } } as Query).page?.size, 0);
      }
    });

    test('invalid page sizes are clamped', function (assert) {
      for (let bad of [-1, null, false, ' ']) {
        let bounded = applySearchPageBound({
          page: { size: bad },
        } as unknown as Query);
        assert.strictEqual(
          bounded.page?.size,
          MAX_SEARCH_PAGE_SIZE,
          `size ${bad} is clamped to the cap`,
        );
      }
    });

    test('an explicit page.size over the max is rejected with a 400', function (assert) {
      try {
        applySearchPageBound({
          page: { size: MAX_SEARCH_PAGE_SIZE + 1 },
        } as Query);
        assert.ok(false, 'expected a SearchBoundError');
      } catch (e) {
        assert.true(e instanceof SearchBoundError);
        assert.strictEqual((e as SearchBoundError).status, 400);
      }
    });

    test('a numeric-string page.size over the max is also rejected', function (assert) {
      try {
        applySearchPageBound({
          page: { size: String(MAX_SEARCH_PAGE_SIZE + 500) },
        } as unknown as Query);
        assert.ok(false, 'expected a SearchBoundError');
      } catch (e) {
        assert.true(e instanceof SearchBoundError);
        assert.strictEqual((e as SearchBoundError).status, 400);
      }
    });

    test('the override lowers the effective cap', function (assert) {
      setSearchBoundsForTests({ maxPageSize: 10 });
      assert.throws(
        () => applySearchPageBound({ page: { size: 11 } } as Query),
        (e: Error) => e instanceof SearchBoundError,
      );
      let clamped = applySearchPageBound({} as Query);
      assert.deepEqual(clamped.page, { size: 10 });
    });
  });

  module('applyServerSearchPageBound', function () {
    test('the server ceiling is higher than the card @context cap', function (assert) {
      assert.true(
        SERVER_MAX_SEARCH_PAGE_SIZE > MAX_SEARCH_PAGE_SIZE,
        'the server backstop lets the host page larger than a card',
      );
    });

    test('a page at or under the server ceiling passes through unchanged', function (assert) {
      let query = { page: { size: SERVER_MAX_SEARCH_PAGE_SIZE } } as Query;
      assert.strictEqual(applyServerSearchPageBound(query), query);
    });

    test('an absent page is clamped to the server ceiling', function (assert) {
      let bounded = applyServerSearchPageBound({ filter: { eq: {} } } as Query);
      assert.deepEqual(bounded.page, { size: SERVER_MAX_SEARCH_PAGE_SIZE });
    });

    test('an explicit page over the default is honored up to the absolute maximum', function (assert) {
      // Naming a size is the opt-in: the caller asked for that cost knowingly,
      // where a caller that named nothing gets the default. This is what lets a
      // query-backed field declare the page it needs.
      let query = { page: { size: SERVER_MAX_SEARCH_PAGE_SIZE + 1 } } as Query;
      assert.strictEqual(applyServerSearchPageBound(query), query);
      let atMax = { page: { size: SERVER_ABSOLUTE_MAX_PAGE_SIZE } } as Query;
      assert.strictEqual(applyServerSearchPageBound(atMax), atMax);
    });

    test('an explicit page over the absolute maximum is clamped, not rejected', function (assert) {
      // A query-backed field's page is applied by the indexer's expansion, by a
      // peer realm's `_search`, and by the client's live refresh. Rejecting on
      // one leg and clamping on another is how a field resolves from its seed
      // and then fails the first time it refreshes, so every leg clamps.
      let bounded = applyServerSearchPageBound({
        page: { size: SERVER_ABSOLUTE_MAX_PAGE_SIZE + 1, number: 3 },
      } as Query);
      assert.deepEqual(bounded.page, {
        size: SERVER_ABSOLUTE_MAX_PAGE_SIZE,
        number: 3,
      });
    });

    test('the input query is left unmutated when clamped', function (assert) {
      let query = {
        page: { size: SERVER_ABSOLUTE_MAX_PAGE_SIZE + 10 },
      } as Query;
      applyServerSearchPageBound(query);
      assert.deepEqual(query.page, {
        size: SERVER_ABSOLUTE_MAX_PAGE_SIZE + 10,
      });
    });

    test('a page whose size cannot bound anything falls back to the default', function (assert) {
      for (let bad of [undefined, null, false, '', '  ', -1, 'lots']) {
        let bounded = applyServerSearchPageBound({
          page: { size: bad },
        } as unknown as Query);
        assert.deepEqual(
          bounded.page,
          { size: SERVER_MAX_SEARCH_PAGE_SIZE },
          `page.size ${JSON.stringify(bad)} takes the default`,
        );
      }
    });

    test('the absolute maximum is at least the default', function (assert) {
      // Opt-in territory can be empty but never inverted: an env override that
      // put the maximum below the default would make the size a non-paginating
      // caller is clamped to itself rejectable.
      assert.true(
        SERVER_ABSOLUTE_MAX_PAGE_SIZE >= SERVER_MAX_SEARCH_PAGE_SIZE,
        'the rejection threshold never sits below the mandatory default',
      );
    });

    test('a page allowed by the server ceiling can still exceed the card cap', function (assert) {
      // The same page the card cap would reject is fine at the server ceiling —
      // this is what lets the trusted host page larger than a card.
      let query = { page: { size: MAX_SEARCH_PAGE_SIZE + 1 } } as Query;
      assert.throws(
        () => applySearchPageBound(query),
        (e: Error) => e instanceof SearchBoundError,
        'the card cap rejects it',
      );
      assert.strictEqual(
        applyServerSearchPageBound(query),
        query,
        'the server ceiling passes it through',
      );
    });

    test('the overrides move the default and the maximum independently', function (assert) {
      setSearchBoundsForTests({
        serverMaxPageSize: 3,
        serverAbsoluteMaxPageSize: 8,
      });
      let clamped = applyServerSearchPageBound({} as Query);
      assert.deepEqual(
        clamped.page,
        { size: 3 },
        'a query naming no page takes the default',
      );
      let optedIn = { page: { size: 8 } } as Query;
      assert.strictEqual(
        applyServerSearchPageBound(optedIn),
        optedIn,
        'a query naming a size within the maximum keeps it',
      );
      assert.deepEqual(
        applyServerSearchPageBound({ page: { size: 9 } } as Query).page,
        { size: 8 },
        'and is clamped past the maximum',
      );
    });

    test('a default above the maximum cannot hand out a larger page than an explicit request', function (assert) {
      // Production floors the pair at module load, but the test seam does not,
      // and an unclamped default would give a caller that named nothing a
      // bigger page than one that asked for the maximum.
      setSearchBoundsForTests({
        serverMaxPageSize: 1000,
        serverAbsoluteMaxPageSize: 10,
      });
      assert.deepEqual(
        applyServerSearchPageBound({} as Query).page,
        { size: 10 },
        'the default is held to the maximum',
      );
    });

    test('collapsing the two overrides leaves no opt-in room', function (assert) {
      setSearchBoundsForTests({
        serverMaxPageSize: 5,
        serverAbsoluteMaxPageSize: 5,
      });
      assert.deepEqual(
        applyServerSearchPageBound({ page: { size: 6 } } as Query).page,
        { size: 5 },
        'a larger page clamps straight back to the default',
      );
      assert.deepEqual(applyServerSearchPageBound({} as Query).page, {
        size: 5,
      });
    });

    test('the card @context cap still rejects rather than clamping', function (assert) {
      // The two answers are for two kinds of caller: card code calling
      // getCards surfaces the error in the card, so the author who wrote the
      // number is the one who sees it.
      assert.throws(
        () =>
          applySearchPageBound({
            page: { size: MAX_SEARCH_PAGE_SIZE + 1 },
          } as Query),
        (e: Error) => e instanceof SearchBoundError,
      );
    });
  });

  module('assertRealmsBound', function () {
    test('a request at the cap is allowed', function (assert) {
      let realms = Array.from(
        { length: MAX_REALMS_PER_SEARCH_REQUEST },
        (_v, i) => `http://r${i}/`,
      );
      assert.strictEqual(assertRealmsBound(realms), undefined);
    });

    test('a request over the cap is rejected with a 400', function (assert) {
      let realms = Array.from(
        { length: MAX_REALMS_PER_SEARCH_REQUEST + 1 },
        (_v, i) => `http://r${i}/`,
      );
      try {
        assertRealmsBound(realms);
        assert.ok(false, 'expected a SearchBoundError');
      } catch (e) {
        assert.true(e instanceof SearchBoundError);
        assert.strictEqual((e as SearchBoundError).status, 400);
      }
    });
  });

  module('applyFederatedRowBudget', function () {
    test('a single realm keeps its page', function (assert) {
      setSearchBoundsForTests({ serverAbsoluteMaxPageSize: 10 });
      let query = { page: { size: 10 } } as Query;
      assert.strictEqual(applyFederatedRowBudget(query, 1), query);
    });

    test('realms whose pages fit the maximum together keep them', function (assert) {
      setSearchBoundsForTests({ serverAbsoluteMaxPageSize: 10 });
      let query = { page: { size: 5 } } as Query;
      assert.strictEqual(applyFederatedRowBudget(query, 2), query);
    });

    test('realms whose pages would pass the maximum share it', function (assert) {
      setSearchBoundsForTests({ serverAbsoluteMaxPageSize: 10 });
      assert.deepEqual(
        applyFederatedRowBudget({ page: { size: 10, number: 2 } } as Query, 3)
          .page,
        { size: 3, number: 2 },
        'each realm gets its share, and the page number is carried through',
      );
    });

    test('a realm always gets at least one row', function (assert) {
      setSearchBoundsForTests({ serverAbsoluteMaxPageSize: 2 });
      assert.deepEqual(
        applyFederatedRowBudget({ page: { size: 2 } } as Query, 5).page,
        { size: 1 },
      );
    });
  });

  module('runWithSearchTimeBudget', function () {
    test('a search that finishes within budget returns its value', async function (assert) {
      let result = await runWithSearchTimeBudget(async () => {
        await wait(5);
        return 'ok';
      }, 1000);
      assert.strictEqual(result, 'ok');
    });

    test('an over-budget search is cut off with a 408 and the signal aborts', async function (assert) {
      let aborted = false;
      try {
        await runWithSearchTimeBudget(async (signal) => {
          signal.addEventListener('abort', () => {
            aborted = true;
          });
          await wait(200);
          return 'too-late';
        }, 20);
        assert.ok(false, 'expected a SearchBoundError');
      } catch (e) {
        assert.true(e instanceof SearchBoundError);
        assert.strictEqual((e as SearchBoundError).status, 408);
      }
      assert.true(aborted, 'the runner signal was aborted on timeout');
    });
  });
});
