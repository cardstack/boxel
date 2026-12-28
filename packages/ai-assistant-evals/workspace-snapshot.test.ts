import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { CardDocument } from './realm-api.ts';
import { readSettledHostRoutes } from './workspace-snapshot.ts';

const REALM = 'https://realm-server.example.localhost/user/shop/';
const FAST = { intervalMs: 1, timeoutMs: 200 };

// A realm whose index catches up with realm.json after `indexAfter` card
// reads, and which answers the next tree in `trees` on each routes read (the
// last one from then on).
function realm({
  indexAfter = 0,
  trees,
}: {
  indexAfter?: number;
  trees: unknown[][];
}) {
  let cardReads = 0;
  let routeReads = 0;
  return {
    get routeReads() {
      return routeReads;
    },
    async getSource(_realmUrl: string, url: string) {
      return { url, body: new Uint8Array(), lastModified: 20 };
    },
    async getCard() {
      let lastModified = cardReads++ < indexAfter ? 10 : 20;
      return { data: { meta: { lastModified } } } as unknown as CardDocument;
    },
    async getHostRoutes() {
      return trees[Math.min(routeReads++, trees.length - 1)];
    },
  };
}

test('the routes are read after the index holds the realm.json on disk', async () => {
  let client = realm({ indexAfter: 3, trees: [[{ path: '/' }]] });
  let result = await readSettledHostRoutes(client, REALM, true, FAST);
  assert.deepEqual(result, { routes: [{ path: '/' }], problem: undefined });
});

test('a tree that changes between reads is read again until it holds', async () => {
  let client = realm({ trees: [[], [{ path: '/' }], [{ path: '/' }]] });
  let result = await readSettledHostRoutes(client, REALM, true, FAST);
  assert.deepEqual(result.routes, [{ path: '/' }]);
  assert.equal(result.problem, undefined);
  assert.equal(client.routeReads, 3);
});

test('an index that never catches up is said, with the last tree read', async () => {
  let client = realm({ indexAfter: Infinity, trees: [[]] });
  let result = await readSettledHostRoutes(client, REALM, true, FAST);
  assert.deepEqual(result.routes, []);
  assert.match(result.problem ?? '', /realm\.json did not index within/);
});

test('a workspace with no realm.json has its routes read without that wait', async () => {
  let client = realm({ indexAfter: Infinity, trees: [[]] });
  let result = await readSettledHostRoutes(client, REALM, false, FAST);
  assert.deepEqual(result, { routes: [], problem: undefined });
});
