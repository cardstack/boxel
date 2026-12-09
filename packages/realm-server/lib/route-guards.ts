import { METHODS } from 'node:http';
import type Router from '@koa/router';

// What guards a realm-server route: the middleware that refuses a caller
// before the route's work runs, or, for a route with no such middleware, what
// its handler checks itself. Each guard is tagged where it is built, and the
// tag is read back from the router, so the server can list every route with
// the guard it is registered behind (`RealmServer.routeDescriptions`). A tag
// changes nothing a request sees: the function the router calls is the one
// that was tagged. It stands in for the posture a route's descriptor will
// declare once realm-server routes register from one (ADR 055 §1.2).

export interface RouteGuard {
  // The guard's name: a middleware factory's name (`jwtMiddleware`), or what
  // a handler checks itself (`handler checks: monitoring token`).
  guard: string;
  // The options the guard was built with that change whom it admits.
  options?: Record<string, unknown>;
}

const guards = new WeakMap<object, RouteGuard>();

// A function registered on several routes carries one tag for all of them,
// so tagging it again as something else would silently relabel the others.
export function tagGuard<F extends object>(fn: F, guard: RouteGuard): F {
  let existing = guards.get(fn);
  if (existing && JSON.stringify(existing) !== JSON.stringify(guard)) {
    throw new Error(
      `a guard tagged ${JSON.stringify(existing)} can't also be tagged ${JSON.stringify(guard)}`,
    );
  }
  guards.set(fn, guard);
  return fn;
}

// Tags a route's handler that checks the request's credential itself, since
// no middleware in front of it does. `checks` says what it checks:
// `no credential` for a route that answers anyone.
export function checksItself<F extends object>(checks: string, handler: F): F {
  return tagGuard(handler, { guard: `handler checks: ${checks}` });
}

export function guardOf(fn: object): RouteGuard | undefined {
  return guards.get(fn);
}

// One registered route, as `describeRoutes` lists it.
export interface RouteDescription {
  // The methods it is registered for, without the `HEAD` the router adds to
  // every `GET` route. A route registered for every method (`router.all`) is
  // `['*']`.
  methods: string[];
  // The path pattern it is registered with, as the router matches it. Every
  // realm-server route is registered with a string.
  path: string;
  // The first tagged function in the route's middleware chain, or undefined
  // when nothing in it is tagged.
  guard: RouteGuard | undefined;
}

type Layer = Router['stack'][number];

// Every route registered on `router`, in registration order, with the guard
// it is registered behind. Middleware the router runs for every path
// (`router.use`) is not a route and is left out.
export function describeRoutes(router: Router): RouteDescription[] {
  return router.stack.filter(isRoute).map(describeLayer);
}

// The route `router` dispatches a request with this method and path to: the
// first route registered for both, as the router picks it.
export function routeFor(
  router: Router,
  method: string,
  path: string,
): RouteDescription | undefined {
  let layer = router.match(path, method).pathAndMethod.find(isRoute);
  return layer ? describeLayer(layer) : undefined;
}

function isRoute(layer: Layer): boolean {
  return layer.methods.length > 0;
}

function describeLayer(layer: Layer): RouteDescription {
  let methods =
    // `router.all` registers a route for every method Node knows.
    METHODS.every((method) => layer.methods.includes(method))
      ? ['*']
      : layer.methods.filter(
          (method) => method !== 'HEAD' || !layer.methods.includes('GET'),
        );
  return {
    methods,
    path: String(layer.path),
    guard: layer.stack
      .map((fn) => guardOf(fn))
      .find((guard) => guard !== undefined),
  };
}
