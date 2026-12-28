import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Query } from '@cardstack/runtime-common';
import {
  LiveSearchCache,
  type LiveSearchCacheSummary,
} from '../live-search-cache.ts';

function personQuery(name = 'Person'): Query {
  return {
    filter: { type: { module: 'http://example.com/person', name } },
  } as Query;
}

// A populate whose resolution the test controls, so concurrency windows are
// deterministic rather than raced against real work.
function deferredPopulate(body: string) {
  let resolve!: (value: string) => void;
  let reject!: (reason: unknown) => void;
  let calls = 0;
  let promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {
    populate: () => {
      calls++;
      return promise;
    },
    resolve: () => resolve(body),
    reject: (reason: unknown) => reject(reason),
    get calls() {
      return calls;
    },
  };
}

function sleep(ms: number) {
  return new Promise((res) => setTimeout(res, ms));
}

module(basename(import.meta.filename), function () {
  test('concurrent identical requests share one populate', async function (assert) {
    let cache = new LiveSearchCache({ ttlMs: 60_000 });
    let deferred = deferredPopulate('{"data":[1]}');
    let realms = ['http://a/'];

    let first = cache.getOrPopulate({
      realms,
      query: personQuery(),
      opts: undefined,
      populate: deferred.populate,
    });
    let second = cache.getOrPopulate({
      realms,
      query: personQuery(),
      opts: undefined,
      populate: deferred.populate,
    });
    deferred.resolve();
    let [a, b] = await Promise.all([first, second]);

    assert.strictEqual(deferred.calls, 1, 'populate ran once');
    assert.strictEqual(a.outcome, 'miss');
    assert.strictEqual(b.outcome, 'join');
    assert.strictEqual(a.body, b.body, 'both callers share the body');
  });

  test('onOutcome fires when the cache decides, not when the body resolves', async function (assert) {
    let cache = new LiveSearchCache({ ttlMs: 60_000 });
    let deferred = deferredPopulate('{"data":[1]}');
    let realms = ['http://a/'];
    let decided: string[] = [];
    let load = () =>
      cache.getOrPopulate({
        realms,
        query: personQuery(),
        opts: undefined,
        populate: deferred.populate,
        onOutcome: (outcome) => decided.push(outcome),
      });

    let first = load();
    assert.deepEqual(decided, ['miss'], 'the miss is announced as it starts');
    let second = load();
    assert.deepEqual(
      decided,
      ['miss', 'join'],
      'the join is announced before the joiner has anything to wait on',
    );
    assert.strictEqual(deferred.calls, 1, 'one populate');

    deferred.resolve();
    await Promise.all([first, second]);

    let third = load();
    assert.deepEqual(
      decided,
      ['miss', 'join', 'hit'],
      'a hit is announced synchronously on the call',
    );
    assert.strictEqual((await third).outcome, 'hit');
  });

  test('different queries do not coalesce', async function (assert) {
    let cache = new LiveSearchCache({ ttlMs: 60_000 });
    let realms = ['http://a/'];
    let calls = 0;
    let populate = async () => {
      calls++;
      return `{"n":${calls}}`;
    };

    let [a, b] = await Promise.all([
      cache.getOrPopulate({
        realms,
        query: personQuery('Person'),
        opts: undefined,
        populate,
      }),
      cache.getOrPopulate({
        realms,
        query: personQuery('Pet'),
        opts: undefined,
        populate,
      }),
    ]);
    assert.strictEqual(calls, 2, 'each distinct query computes');
    assert.strictEqual(a.outcome, 'miss');
    assert.strictEqual(b.outcome, 'miss');
  });

  test('a body is served from cache within the TTL and recomputed after it', async function (assert) {
    let cache = new LiveSearchCache({ ttlMs: 50 });
    let realms = ['http://a/'];
    let calls = 0;
    let populate = async () => {
      calls++;
      return `{"n":${calls}}`;
    };
    let args = () => ({
      realms,
      query: personQuery(),
      opts: undefined,
      populate,
    });

    let first = await cache.getOrPopulate(args());
    let second = await cache.getOrPopulate(args());
    assert.strictEqual(first.outcome, 'miss');
    assert.strictEqual(second.outcome, 'hit');
    assert.strictEqual(second.body, first.body);
    assert.strictEqual(calls, 1);

    await sleep(80);
    let third = await cache.getOrPopulate(args());
    assert.strictEqual(third.outcome, 'miss', 'expired entry recomputes');
    assert.strictEqual(calls, 2);
  });

  test('a body read from another realm as its reader is served only to that reader', async function (assert) {
    let cache = new LiveSearchCache({ ttlMs: 60_000 });
    let realms = ['http://a/'];
    // Each request computes its own body, and says whether that computation
    // read another realm as its reader.
    let request = (
      reader: string,
      populate: () => Promise<string>,
      readOtherRealm = true,
    ) => {
      let decided: string[] = [];
      let slotsReacquired = 0;
      let result = cache.getOrPopulate({
        realms,
        query: personQuery(),
        opts: undefined,
        populate,
        reader: { key: reader, readOtherRealm: () => readOtherRealm },
        reacquireSlot: async () => {
          slotsReacquired++;
        },
        onOutcome: (outcome) => decided.push(outcome),
      });
      return {
        result,
        decided,
        get slotsReacquired() {
          return slotsReacquired;
        },
      };
    };

    // The owner computes first, and the reader joins before anyone knows the
    // owner's body read another realm.
    let ownerCompute = deferredPopulate('{"for":"owner"}');
    let owner = request('owner', ownerCompute.populate);
    let reader = request('reader', async () => '{"for":"reader"}');
    ownerCompute.resolve();

    assert.strictEqual((await owner.result).body, '{"for":"owner"}');
    let readerResult = await reader.result;
    assert.strictEqual(
      readerResult.body,
      '{"for":"reader"}',
      'the joiner is not handed the body made for the owner',
    );
    assert.deepEqual(
      reader.decided,
      ['join', 'miss'],
      'the joiner reports the computation it then made',
    );
    assert.strictEqual(readerResult.outcome, 'miss');
    assert.strictEqual(
      reader.slotsReacquired,
      1,
      'it takes an admission slot again before computing',
    );
    assert.strictEqual(owner.slotsReacquired, 0);

    // Now the query is known to read another realm, so each reader looks up
    // their own body from the start.
    let other = request('other', async () => '{"for":"other"}');
    assert.strictEqual((await other.result).body, '{"for":"other"}');
    assert.deepEqual(other.decided, ['miss'], 'no join to unwind');
    let ownerAgain = request('owner', async () => '{"stale":true}');
    let ownerAgainResult = await ownerAgain.result;
    assert.strictEqual(ownerAgainResult.outcome, 'miss');
    assert.strictEqual(
      ownerAgainResult.body,
      '{"stale":true}',
      'a body kept under the shared key while it was unknown is not served',
    );
    let readerAgain = request('reader', async () => '{"recomputed":true}');
    let readerAgainResult = await readerAgain.result;
    assert.strictEqual(readerAgainResult.outcome, 'hit');
    assert.strictEqual(readerAgainResult.body, '{"for":"reader"}');
  });

  test('a body that read no other realm is shared across readers', async function (assert) {
    let cache = new LiveSearchCache({ ttlMs: 60_000 });
    let lookup = (reader: string, body: string) =>
      cache.getOrPopulate({
        realms: ['http://a/'],
        query: personQuery(),
        opts: undefined,
        populate: async () => body,
        reader: { key: reader, readOtherRealm: () => false },
      });

    await lookup('owner', '{"shared":true}');
    let second = await lookup('reader', '{"recomputed":true}');
    assert.strictEqual(second.outcome, 'hit');
    assert.strictEqual(second.body, '{"shared":true}');
  });

  test('ttl 0 disables retention but still coalesces in-flight requests', async function (assert) {
    let cache = new LiveSearchCache({ ttlMs: 0 });
    let realms = ['http://a/'];
    let deferred = deferredPopulate('{"data":[]}');

    let first = cache.getOrPopulate({
      realms,
      query: personQuery(),
      opts: undefined,
      populate: deferred.populate,
    });
    let second = cache.getOrPopulate({
      realms,
      query: personQuery(),
      opts: undefined,
      populate: deferred.populate,
    });
    deferred.resolve();
    let [a, b] = await Promise.all([first, second]);
    assert.strictEqual(a.outcome, 'miss');
    assert.strictEqual(b.outcome, 'join', 'coalescing still applies');

    let calls = 0;
    let third = await cache.getOrPopulate({
      realms,
      query: personQuery(),
      opts: undefined,
      populate: async () => {
        calls++;
        return '{"data":[]}';
      },
    });
    assert.strictEqual(third.outcome, 'miss', 'nothing was retained');
    assert.strictEqual(calls, 1);
    assert.strictEqual(cache.stats.entryCount, 0);
  });

  test('changed realm generations in opts address a different entry', async function (assert) {
    let cache = new LiveSearchCache({ ttlMs: 60_000 });
    let realms = ['http://a/'];
    let calls = 0;
    let populate = async () => {
      calls++;
      return `{"n":${calls}}`;
    };
    let argsAtGeneration = (index: number) => ({
      realms,
      query: personQuery(),
      opts: { generations: { 'http://a/': { index, html: 0 } } },
      populate,
    });

    let before = await cache.getOrPopulate(argsAtGeneration(1));
    let after = await cache.getOrPopulate(argsAtGeneration(2));
    assert.strictEqual(before.outcome, 'miss');
    assert.strictEqual(
      after.outcome,
      'miss',
      'a generation bump busts the entry',
    );
    assert.strictEqual(calls, 2);
    assert.notStrictEqual(after.body, before.body);
  });

  test('a rejected populate propagates to every waiter and is not retained', async function (assert) {
    let cache = new LiveSearchCache({ ttlMs: 60_000 });
    let realms = ['http://a/'];
    let deferred = deferredPopulate('unused');

    let first = cache.getOrPopulate({
      realms,
      query: personQuery(),
      opts: undefined,
      populate: deferred.populate,
    });
    let second = cache.getOrPopulate({
      realms,
      query: personQuery(),
      opts: undefined,
      populate: deferred.populate,
    });
    deferred.reject(new Error('search blew up'));
    for (let promise of [first, second]) {
      try {
        await promise;
        assert.ok(false, 'should have rejected');
      } catch (e: unknown) {
        assert.strictEqual((e as Error).message, 'search blew up');
      }
    }

    let retry = await cache.getOrPopulate({
      realms,
      query: personQuery(),
      opts: undefined,
      populate: async () => '{"data":[]}',
    });
    assert.strictEqual(
      retry.outcome,
      'miss',
      'the failed key recomputes rather than joining a dead promise',
    );
  });

  test('the byte cap evicts least-recently-used entries', async function (assert) {
    // Each body is 10 chars; cap of 25 holds two entries, not three.
    let cache = new LiveSearchCache({ ttlMs: 60_000, maxBytes: 25 });
    let realms = ['http://a/'];
    let body = '0123456789';
    let load = (name: string) =>
      cache.getOrPopulate({
        realms,
        query: personQuery(name),
        opts: undefined,
        populate: async () => body,
      });

    await load('A');
    await load('B');
    // Touch A so B is the least-recently-used entry when C arrives.
    let touched = await load('A');
    assert.strictEqual(touched.outcome, 'hit');

    await load('C');
    assert.strictEqual(cache.stats.entryCount, 2, 'cap held two entries');
    assert.strictEqual((await load('A')).outcome, 'hit', 'A survived');
    assert.strictEqual((await load('C')).outcome, 'hit', 'C survived');
    assert.strictEqual((await load('B')).outcome, 'miss', 'B was evicted');
  });

  test('a body larger than the whole cap is served but never retained', async function (assert) {
    let cache = new LiveSearchCache({ ttlMs: 60_000, maxBytes: 5 });
    let realms = ['http://a/'];
    let result = await cache.getOrPopulate({
      realms,
      query: personQuery(),
      opts: undefined,
      populate: async () => 'a-body-larger-than-the-cap',
    });
    assert.strictEqual(result.outcome, 'miss');
    assert.strictEqual(result.body, 'a-body-larger-than-the-cap');
    assert.strictEqual(cache.stats.entryCount, 0);
    assert.strictEqual(cache.stats.sizeBytes, 0);
    assert.strictEqual(cache.stats.oversized, 1, 'the skip is counted');
  });

  test('lifecycle counters attribute expiry, eviction, and errors separately', async function (assert) {
    let cache = new LiveSearchCache({ ttlMs: 50, maxBytes: 25 });
    let realms = ['http://a/'];
    let load = (name: string) =>
      cache.getOrPopulate({
        realms,
        query: personQuery(name),
        opts: undefined,
        populate: async () => '0123456789',
      });

    // Three 10-char bodies against a 25-char cap: C's arrival evicts A (LRU).
    await load('A');
    await load('B');
    await load('C');
    assert.strictEqual(cache.stats.evicted, 1, 'cap displacement is evicted');
    assert.strictEqual(cache.stats.expired, 0);

    // Aging out and re-requesting counts as expired, not evicted.
    await sleep(80);
    await load('B');
    assert.ok(
      cache.stats.expired >= 1,
      `aged-out entries count as expired (saw ${cache.stats.expired})`,
    );
    assert.strictEqual(cache.stats.evicted, 1, 'evicted is unchanged');

    // A failed compute is one error, regardless of joiner count.
    let deferred = deferredPopulate('unused');
    let attempts = [
      cache.getOrPopulate({
        realms,
        query: personQuery('D'),
        opts: undefined,
        populate: deferred.populate,
      }),
      cache.getOrPopulate({
        realms,
        query: personQuery('D'),
        opts: undefined,
        populate: deferred.populate,
      }),
    ];
    deferred.reject(new Error('boom'));
    for (let attempt of attempts) {
      await attempt.catch(() => {});
    }
    assert.strictEqual(cache.stats.errors, 1, 'one error per failed compute');

    // The reasons account for exactly the misses, asserted here because this
    // cache has also seen an eviction, an expiry and a failed populate. A
    // failed compute is an error rather than a miss, so a reason counted before
    // the populate resolves would break the sum on this path and on no other.
    assert.strictEqual(
      cache.stats.missesKeyAbsent + cache.stats.missesKeyExpired,
      cache.stats.misses,
      'every miss is attributed to exactly one reason',
    );
  });

  test('a miss says whether the key was absent or had aged out', async function (assert) {
    let cache = new LiveSearchCache({ ttlMs: 50 });
    let realms = ['http://a/'];
    let load = (name: string) =>
      cache.getOrPopulate({
        realms,
        query: personQuery(name),
        opts: undefined,
        populate: async () => '0123456789',
      });

    await load('A');
    assert.strictEqual(
      cache.stats.missesKeyAbsent,
      1,
      'a key never stored misses because it is absent',
    );
    assert.strictEqual(cache.stats.missesKeyExpired, 0);

    // The same key past its TTL. The reason is the TTL, not capacity, and the
    // two point at different fixes — a longer TTL against a bigger cache.
    await sleep(80);
    await load('A');
    assert.strictEqual(
      cache.stats.missesKeyExpired,
      1,
      'a key that aged out misses because it expired',
    );
    assert.strictEqual(
      cache.stats.missesKeyAbsent,
      1,
      'and that is not also counted as absent',
    );
  });

  test('a key reclaimed before its own next lookup still reports expiring', async function (assert) {
    let cache = new LiveSearchCache({ ttlMs: 50 });
    let realms = ['http://a/'];
    let load = (name: string) =>
      cache.getOrPopulate({
        realms,
        query: personQuery(name),
        opts: undefined,
        populate: async () => '0123456789',
      });

    await load('A');
    await sleep(80);

    // `B` is a key of its own, and serving it sweeps the aged-out `A` away on
    // the way past. This is the ordering a busy cache produces almost always,
    // and it is the one that would otherwise blame the cache's size for what
    // the TTL did.
    await load('B');
    assert.ok(cache.stats.expired >= 1, 'the sweep reclaimed the aged-out key');
    assert.strictEqual(
      cache.stats.missesKeyExpired,
      0,
      "B's own miss is not attributed to A's expiry",
    );

    await load('A');
    assert.strictEqual(
      cache.stats.missesKeyExpired,
      1,
      'and A still misses for having expired, though it was swept by another lookup',
    );
    assert.strictEqual(
      cache.stats.missesKeyAbsent,
      2,
      'while the two keys that were never stored account for the rest',
    );
  });

  test('a key displaced by the byte cap is not reported as expiring', async function (assert) {
    let cache = new LiveSearchCache({ ttlMs: 60_000, maxBytes: 25 });
    let realms = ['http://a/'];
    let load = (name: string) =>
      cache.getOrPopulate({
        realms,
        query: personQuery(name),
        opts: undefined,
        populate: async () => '0123456789',
      });

    // Three 10-char bodies against a 25-char cap: C's arrival displaces A, and
    // the TTL is nowhere near. Re-reading A has to read as capacity pressure,
    // which is the diagnosis opposite to expiry.
    await load('A');
    await load('B');
    await load('C');
    await load('A');
    // Re-storing A displaces another entry in turn, so the cap is doing the
    // work throughout and the count is not the point — that none of it reads
    // as expiry is.
    assert.ok(cache.stats.evicted >= 1, 'the cap displaced an entry');
    assert.strictEqual(
      cache.stats.missesKeyExpired,
      0,
      'and no miss here is blamed on a TTL none of them reached',
    );
    assert.strictEqual(
      cache.stats.missesKeyAbsent,
      4,
      'every miss is attributed to the key not being held',
    );
  });

  test('telemetry summarizes window deltas once per interval', async function (assert) {
    let summaries: LiveSearchCacheSummary[] = [];
    let cache = new LiveSearchCache({
      ttlMs: 60_000,
      telemetryIntervalMs: 200,
      emitTelemetry: (summary) => summaries.push(summary),
    });
    let realms = ['http://a/'];
    let body = '{"data":[]}';
    let load = () =>
      cache.getOrPopulate({
        realms,
        query: personQuery(),
        opts: undefined,
        populate: async () => body,
      });

    await load(); // miss
    await load(); // hit — within the interval, so nothing emits yet
    assert.strictEqual(summaries.length, 0, 'the floor interval holds');

    await sleep(250);
    await load(); // hit — crosses the interval, emitting the whole window
    assert.strictEqual(summaries.length, 1, 'one summary per interval');
    let [summary] = summaries;
    assert.strictEqual(summary.event_type, 'summary');
    assert.strictEqual(summary.misses, 1);
    assert.strictEqual(summary.hits, 2);
    assert.strictEqual(summary.missBytes, body.length);
    assert.strictEqual(summary.hitBytes, body.length * 2);
    assert.ok(summary.windowMs >= 200, 'the window spans the interval');
    assert.strictEqual(summary.entryCount, 1);
    assert.strictEqual(summary.sizeBytes, body.length);
    assert.strictEqual(summary.ttlMs, 60_000, 'config echoes on the line');

    // The next window's deltas start from zero.
    await sleep(250);
    await load(); // hit
    assert.strictEqual(summaries.length, 2);
    assert.strictEqual(summaries[1].hits, 1, 'deltas reset per window');
    assert.strictEqual(summaries[1].misses, 0);
  });

  test('telemetry interval 0 disables emission', async function (assert) {
    let summaries: LiveSearchCacheSummary[] = [];
    let cache = new LiveSearchCache({
      ttlMs: 60_000,
      telemetryIntervalMs: 0,
      emitTelemetry: (summary) => summaries.push(summary),
    });
    await cache.getOrPopulate({
      realms: ['http://a/'],
      query: personQuery(),
      opts: undefined,
      populate: async () => '{"data":[]}',
    });
    await sleep(10);
    await cache.getOrPopulate({
      realms: ['http://a/'],
      query: personQuery(),
      opts: undefined,
      populate: async () => '{"data":[]}',
    });
    assert.strictEqual(summaries.length, 0, 'nothing emits');
  });
});
