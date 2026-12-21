import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import Router from '@koa/router';
import type Koa from 'koa';
import {
  checksItself,
  describeRoutes,
  routeFor,
  tagGuard,
} from '../lib/route-guards.ts';

// The contract the refusal matrix's guard test relies on: how a router's
// routes are listed, and what a tag may and may not do. A router upgrade
// that changes how it records methods fails here, by name.

function guard(): Koa.Middleware {
  return async (_ctxt, next) => {
    await next();
  };
}

function handler(): Koa.Middleware {
  return async (ctxt) => {
    ctxt.status = 204;
  };
}

module(basename(import.meta.filename), function () {
  test('a GET route is listed without the HEAD the router adds', function (assert) {
    let router = new Router();
    router.get('/thing', handler());
    assert.deepEqual(
      describeRoutes(router).map(({ methods }) => methods),
      [['GET']],
    );
  });

  test('a route registered for every method is listed as *', function (assert) {
    let router = new Router();
    router.all('/anything', handler());
    assert.deepEqual(
      describeRoutes(router).map(({ methods }) => methods),
      [['*']],
    );
  });

  test('a route with nothing tagged is listed with no guards', function (assert) {
    let router = new Router();
    router.post('/open', guard(), handler());
    assert.deepEqual(describeRoutes(router), [
      { methods: ['POST'], path: '/open', guards: [] },
    ]);
  });

  test('every tagged function in a chain is listed, in the order it runs', function (assert) {
    let router = new Router();
    router.get(
      '/stacked',
      tagGuard(guard(), { guard: 'first', options: { level: 1 } }),
      guard(),
      tagGuard(guard(), { guard: 'second' }),
      checksItself('no credential', handler()),
    );
    assert.deepEqual(describeRoutes(router)[0].guards, [
      { guard: 'first', options: { level: 1 } },
      { guard: 'second' },
      { guard: 'handler checks: no credential' },
    ]);
  });

  test('middleware for every path is not listed as a route', function (assert) {
    let router = new Router();
    router.use(tagGuard(guard(), { guard: 'everywhere' }));
    router.get('/thing', handler());
    assert.deepEqual(
      describeRoutes(router).map(({ path }) => path),
      ['/thing'],
    );
  });

  test('routeFor names the route the router dispatches to', function (assert) {
    let router = new Router();
    router.get('/_items/:id', tagGuard(guard(), { guard: 'items' }), handler());
    router.get('/_items/new', tagGuard(guard(), { guard: 'new' }), handler());
    assert.deepEqual(
      routeFor(router, 'GET', '/_items/new')?.guards,
      [{ guard: 'items' }],
      'the first route registered for the method and path wins',
    );
    assert.strictEqual(routeFor(router, 'POST', '/_items/1'), undefined);
  });

  test('a function tagged twice keeps one tag', function (assert) {
    let fn = guard();
    tagGuard(fn, { guard: 'same', options: { a: 1 } });
    tagGuard(fn, { guard: 'same', options: { a: 1 } });
    assert.throws(
      () => tagGuard(fn, { guard: 'other' }),
      /can't also be tagged/,
      'a second, different tag would relabel every route that shares it',
    );
    let router = new Router();
    router.get('/shared', fn, handler());
    assert.deepEqual(describeRoutes(router)[0].guards, [
      { guard: 'same', options: { a: 1 } },
    ]);
  });
});
