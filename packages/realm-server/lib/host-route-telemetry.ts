// Per-request telemetry for a page request that a realm's host routes
// answered.
//
// One JSON-object log line per such request on the `boxel:host-routes`
// channel, the same emit convention as `boxel:search-shape` and
// `boxel:operations`: the whole line is one JSON object with an explicit
// `channel` field, so Loki's `| json` parse reads it, and every member is a
// flat scalar, so LogQL can filter and aggregate on it. The routes the
// resolver tried are one member, `steps`, a JSON string, so a request that
// tries many routes doesn't add a label per route.
//
// A request gets a line when a fixed route matched its path or the dynamic
// route resolver ran for it. A request no route was consulted for gets none.
//
// What it carries is the request path, the realm's routes and the cards they
// chose: card URLs, route paths, the filter each field match ran (its values
// are the path's own segments and the route's `where`), and the response
// status. It never carries the query string, a header, a cookie or anything
// else about the visitor.
//
// Timing is measured here, at the realm server's boundary, and never in the
// resolver, which doesn't read the clock. Each lookup is timed around the
// `load` or `search` the resolver calls; everything else the resolver does
// (matching the path against the routes, and checking a child card's link to
// its parent card on the two loaded cards) is `matchMs`. A lookup's read check
// is part of the lookup: the realm checks the visitor's read access as it
// answers.
//
// The request's context is held in `AsyncLocalStorage`, so the page handler
// (for a fixed route) and the routing functions that see the routes
// (`resolveDynamicHostRoute`, the realm server's `load` and `search`) report
// into it without the page handler passing a recorder through each call.

import { AsyncLocalStorage } from 'node:async_hooks';
import type Koa from 'koa';
import type {
  HostRoute,
  HostRouteLoad,
  HostRouteResolution,
  HostRouteSearch,
  HostRouteTraceStep,
  HostRoutingRule,
} from '@cardstack/runtime-common';
import { isRedirectRoutingRule, logger } from '@cardstack/runtime-common';
import { requestHostURL } from './realm-host-urls.ts';
import {
  isUntranslatedResponse,
  translatorFor,
} from './realm-host-urls-boundary.ts';

export const HOST_ROUTES_CHANNEL = 'boxel:host-routes';

// `steps` past this many characters loses its last steps, and
// `stepsTruncated` says so. A realm's routes are bounded by validation, but a
// `where` can be long.
const MAX_STEPS_CHARS = 8000;
const MAX_ERROR_CHARS = 300;
const TRUNCATED_FILTER = '(truncated)';

export type HostRouteOutcome =
  | 'served'
  | 'redirected'
  | 'not-found'
  | 'rate-limited'
  | 'unavailable'
  | 'other';

// A lookup's read check, from the status the realm answered the load with.
// A search has none of its own: the realm leaves the cards the visitor can't
// read out of the results.
export type HostRouteReadCheck = 'allowed' | 'denied' | 'not-found';

export interface HostRouteTelemetryStep {
  // The route's full path and its position in the route tree (`"4.0"` is
  // the first child of the fifth route).
  route: string;
  position: string;
  kind: HostRoute['kind'];
  outcome: HostRouteTraceStep['outcome'];
  reason?: string;
  lookup?: 'load' | 'search';
  // For a load, the card URL the template filled in.
  loadURL?: string;
  found?: boolean;
  read?: HostRouteReadCheck;
  // For a search, the whole filter it ran, and how many cards it returned.
  filter?: unknown;
  results?: number;
  ms?: number;
  // A child route's check that its card links to its parent route's card.
  membership?: 'passed' | 'failed';
  // The card the route resolved.
  card?: string;
}

export interface HostRouteTelemetryEvent {
  realmURL: string;
  // The host URL the request came in on, or null for a request to the
  // realm's own URL.
  hostURL: string | null;
  // The URL the visitor asked for, on the host URL when there is one,
  // without its query string.
  requestedURL: string;
  // The request path relative to the realm's root, percent-encoded.
  path: string;
  // How the routes answered: a fixed route (`fixed`), or the dynamic
  // resolver's result kind.
  resolution: 'fixed' | HostRouteResolution['kind'];
  // For `nothing`, why.
  nothingReason: string | null;
  // The route that answered, when one did: the route the resolver's result
  // names, or the fixed route. Null when no route answered (`nothing`).
  routePath: string | null;
  routeKind: HostRoute['kind'] | null;
  routePosition: string | null;
  // The card the routes chose, when they chose one.
  cardURL: string | null;
  // What the visitor got, by the response status.
  outcome: HostRouteOutcome;
  status: number;
  // For a redirect, the pathname it sent the visitor to.
  redirectPath: string | null;
  // Whether the page handler passed the request on to the realm, which then
  // answered it.
  passedOn: boolean;
  // For an `error` resolution, the error's message.
  error: string | null;
  // Routes the resolver tried, and how many of those missed before a later
  // sibling answered or every route missed.
  routesTried: number;
  missedSiblings: number;
  lookupCount: number;
  membershipFailures: number;
  readDenied: number;
  // Time in each layer, in milliseconds. `matchMs` is the resolver's own
  // work, `lookupMs` the sum of its lookups, and `serveMs` everything else
  // the request took: the checks and reads of serving the page, or the
  // realm's own answer when it was passed on.
  matchMs: number | null;
  lookupMs: number | null;
  resolveMs: number | null;
  serveMs: number;
  totalMs: number;
  // The routes the resolver tried, in order, as a JSON array of
  // `HostRouteTelemetryStep`.
  steps: string | null;
  stepsTruncated: boolean;
}

interface LookupTiming {
  ms: number;
  status?: number;
}

interface FixedMatch {
  realmURL: string;
  path: string;
  rule: HostRoutingRule;
}

interface DynamicResolution {
  realmURL: string;
  path: string;
  routes: readonly HostRoute[];
  lookups: LookupTiming[];
  resolveMs: number;
  result: HostRouteResolution;
}

class HostRouteRequestRecorder {
  readonly startedAt = performance.now();
  fixed: FixedMatch | undefined;
  dynamic: DynamicResolution | undefined;
  private resolving = false;
  private openLookup: LookupTiming | undefined;

  noteFixed(match: FixedMatch) {
    this.fixed = match;
  }

  // The first resolution in a request is the request's own; a later one,
  // such as the check of an alias's canonical address, is part of serving
  // the page.
  startResolution(
    realmURL: string,
    path: string,
    routes: readonly HostRoute[],
  ): HostRouteResolutionTiming | undefined {
    if (this.dynamic || this.resolving) {
      return undefined;
    }
    this.resolving = true;
    let lookups: LookupTiming[] = [];
    let started = performance.now();
    let timed = <A, R>(run: (arg: A) => Promise<R>) => {
      return async (arg: A): Promise<R> => {
        let timing: LookupTiming = { ms: 0 };
        lookups.push(timing);
        this.openLookup = timing;
        let lookupStarted = performance.now();
        try {
          return await run(arg);
        } finally {
          timing.ms = performance.now() - lookupStarted;
          this.openLookup = undefined;
        }
      };
    };
    return {
      time: ({ load, search }) => ({
        load: timed(load),
        search: timed(search),
      }),
      finish: (result) => {
        this.resolving = false;
        this.dynamic = {
          realmURL,
          path,
          routes,
          lookups,
          resolveMs: performance.now() - started,
          result,
        };
      },
    };
  }

  noteLookupStatus(status: number) {
    if (this.openLookup && this.openLookup.status === undefined) {
      this.openLookup.status = status;
    }
  }
}

export interface HostRouteResolutionTiming {
  time(lookups: { load: HostRouteLoad; search: HostRouteSearch }): {
    load: HostRouteLoad;
    search: HostRouteSearch;
  };
  finish(result: HostRouteResolution): void;
}

const requestRecorder = new AsyncLocalStorage<HostRouteRequestRecorder>();

// Called when a fixed route answers a page request.
export function noteFixedHostRoute(
  realmURL: string,
  path: string,
  rule: HostRoutingRule,
): void {
  requestRecorder.getStore()?.noteFixed({ realmURL, path, rule });
}

// Called before the dynamic route resolver runs for a page request. Returns
// what times its lookups and records its result, or undefined outside a page
// request or for a request whose resolution is already recorded.
export function startHostRouteResolution(
  realmURL: string,
  path: string,
  routes: readonly HostRoute[],
): HostRouteResolutionTiming | undefined {
  return requestRecorder.getStore()?.startResolution(realmURL, path, routes);
}

// Called with the status the realm answered a lookup request with.
export function noteHostRouteLookupStatus(status: number | undefined): void {
  if (status !== undefined) {
    requestRecorder.getStore()?.noteLookupStatus(status);
  }
}

// Test seam, as `setSearchShapeSink`: when set, events go to the sink
// instead of the logger.
let telemetrySink: ((event: HostRouteTelemetryEvent) => void) | undefined;

export function setHostRouteTelemetrySink(
  sink: ((event: HostRouteTelemetryEvent) => void) | undefined,
): void {
  telemetrySink = sink;
}

// Created lazily, as the other JSON channels do.
let telemetryLog: ReturnType<typeof logger> | undefined;
let warnLog: ReturnType<typeof logger> | undefined;

function emitHostRouteTelemetry(event: HostRouteTelemetryEvent): void {
  if (telemetrySink) {
    telemetrySink(event);
    return;
  }
  (telemetryLog ??= logger(HOST_ROUTES_CHANNEL)).info(
    JSON.stringify({ channel: HOST_ROUTES_CHANNEL, ...event }),
  );
}

// Wraps the page handler, so each page request that its realm's routes
// answered records one line when the handler is done. The request is passed
// on to the next middleware outside the recorder, so nothing downstream
// reports into it.
export function withHostRouteTelemetry<T>(
  handler: (ctxt: Koa.Context, next: Koa.Next) => Promise<T>,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<T> {
  return async (ctxt, next) => {
    let recorder = new HostRouteRequestRecorder();
    let passedOn = false;
    let thrownStatus: number | undefined;
    try {
      return await requestRecorder.run(recorder, () =>
        handler(ctxt, () => {
          passedOn = true;
          return requestRecorder.exit(next);
        }),
      );
    } catch (error) {
      thrownStatus = statusOfThrown(error);
      throw error;
    } finally {
      // A redirect to the canonical host URL records nothing, though a route
      // may have been resolved before it: the routes did not decide the
      // response, and the line would read as a route's own redirect.
      if (
        (recorder.fixed || recorder.dynamic) &&
        !isUntranslatedResponse(ctxt)
      ) {
        try {
          let match = requestHostURL(ctxt);
          // The boundary translates `Location` to the host URL only after
          // this handler returns, so it is translated here too: the redirect
          // path recorded is the one the visitor is sent to.
          let location = ctxt.response.get('Location');
          if (match && location) {
            location = translatorFor(match).outboundHeader(
              'Location',
              location,
            );
          }
          emitHostRouteTelemetry(
            buildHostRouteTelemetryEvent(recorder, {
              hostURL: match?.hostURL ?? null,
              status: thrownStatus ?? ctxt.status,
              location,
              passedOn,
            }),
          );
        } catch (error) {
          (warnLog ??= logger('realm-server:host-routes')).warn(
            `could not record a page request on ${HOST_ROUTES_CHANNEL}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
  };
}

function buildHostRouteTelemetryEvent(
  recorder: HostRouteRequestRecorder,
  response: {
    hostURL: string | null;
    status: number;
    location: string;
    passedOn: boolean;
  },
): HostRouteTelemetryEvent {
  let totalMs = performance.now() - recorder.startedAt;
  let { dynamic, fixed } = recorder;
  let realmURL = (dynamic ?? fixed)!.realmURL;
  let path = (dynamic ?? fixed)!.path;
  let requestedURL = (response.hostURL ?? realmURL) + path.slice(1);
  let common = {
    realmURL,
    hostURL: response.hostURL,
    requestedURL,
    path,
    outcome: outcomeFor(response.status),
    status: response.status,
    redirectPath: redirectPathOf(response.location),
    passedOn: response.passedOn,
    totalMs: round(totalMs),
  };

  if (!dynamic) {
    let rule = fixed!.rule;
    return {
      ...common,
      resolution: 'fixed',
      nothingReason: null,
      routePath: rule.path,
      routeKind: isRedirectRoutingRule(rule) ? 'redirect' : 'fixed-card',
      routePosition: null,
      cardURL: isRedirectRoutingRule(rule) ? null : rule.id,
      error: null,
      routesTried: 0,
      missedSiblings: 0,
      lookupCount: 0,
      membershipFailures: 0,
      readDenied: 0,
      matchMs: null,
      lookupMs: null,
      resolveMs: null,
      serveMs: round(totalMs),
      steps: null,
      stepsTruncated: false,
    };
  }

  let { result, routes, lookups, resolveMs } = dynamic;
  let steps = describeSteps(result.trace, routes, lookups);
  let lookupMs = lookups.reduce((sum, lookup) => sum + lookup.ms, 0);
  // Every result but `nothing` names the route that answered by its
  // position. A `nothing` has no answering route, even when a parent route
  // resolved before each of its children missed.
  let answeringPosition =
    result.kind === 'nothing' ? undefined : result.position.join('.');
  let answering =
    answeringPosition === undefined
      ? undefined
      : result.trace.find(
          (step) => step.position.join('.') === answeringPosition,
        );
  let { rendered: renderedSteps, truncated: stepsTruncated } =
    renderSteps(steps);
  return {
    ...common,
    resolution: result.kind,
    nothingReason: result.kind === 'nothing' ? result.reason : null,
    routePath: answering?.fullPath ?? null,
    routeKind: answering?.routeKind ?? null,
    routePosition: answeringPosition ?? null,
    cardURL:
      result.kind === 'card' || result.kind === 'alias'
        ? result.cardHref
        : null,
    error:
      result.kind === 'error'
        ? (result.error instanceof Error
            ? result.error.message
            : String(result.error)
          ).slice(0, MAX_ERROR_CHARS)
        : null,
    routesTried: result.trace.length,
    missedSiblings: result.trace.filter((step) => step.outcome === 'miss')
      .length,
    lookupCount: lookups.length,
    membershipFailures: steps.filter((step) => step.membership === 'failed')
      .length,
    readDenied: steps.filter((step) => step.read === 'denied').length,
    matchMs: round(Math.max(0, resolveMs - lookupMs)),
    lookupMs: round(lookupMs),
    resolveMs: round(resolveMs),
    serveMs: round(Math.max(0, totalMs - resolveMs)),
    steps: renderedSteps,
    stepsTruncated,
  };
}

// Each trace step with the lookup timing that belongs to it. The resolver
// calls `load` or `search` once for each step that has a `lookup`, in trace
// order, so the two lists line up.
function describeSteps(
  trace: readonly HostRouteTraceStep[],
  routes: readonly HostRoute[],
  lookups: readonly LookupTiming[],
): HostRouteTelemetryStep[] {
  let nextLookup = 0;
  return trace.map((step) => {
    let out: HostRouteTelemetryStep = {
      route: step.fullPath,
      position: step.position.join('.'),
      kind: step.routeKind,
      outcome: step.outcome,
    };
    if (step.reason) {
      out.reason = step.reason;
    }
    if (step.lookup) {
      let timing = lookups[nextLookup++];
      out.lookup = step.lookup.kind;
      if (step.lookup.kind === 'load') {
        out.loadURL = step.lookup.cardHref;
        out.found = step.lookup.found;
        let read = readCheck(timing?.status);
        if (read) {
          out.read = read;
        }
      } else {
        out.filter = step.lookup.filter;
        out.results = step.lookup.resultCount;
      }
      if (timing) {
        out.ms = round(timing.ms);
      }
    }
    if (step.reason === 'not-in-parent') {
      out.membership = 'failed';
    } else if (
      step.outcome === 'resolved' &&
      step.position.length > 1 &&
      hasParentLink(routeAt(routes, step.position))
    ) {
      out.membership = 'passed';
    }
    if (step.cardHref) {
      out.card = step.cardHref;
    }
    return out;
  });
}

// `steps` as JSON of at most `MAX_STEPS_CHARS`. Past that, steps are dropped
// from the end, and a step still too long on its own loses its filter, so
// the string always parses. Exported for tests.
export function renderSteps(steps: HostRouteTelemetryStep[]): {
  rendered: string;
  truncated: boolean;
} {
  let rendered = JSON.stringify(steps);
  if (rendered.length <= MAX_STEPS_CHARS) {
    return { rendered, truncated: false };
  }
  let kept = [...steps];
  while (kept.length > 1 && rendered.length > MAX_STEPS_CHARS) {
    kept.pop();
    rendered = JSON.stringify(kept);
  }
  if (rendered.length > MAX_STEPS_CHARS) {
    kept = kept.map((step) => ({ ...step, filter: TRUNCATED_FILTER }));
    rendered = JSON.stringify(kept);
  }
  if (rendered.length > MAX_STEPS_CHARS) {
    rendered = '[]';
  }
  return { rendered, truncated: true };
}

// The status Koa answers a thrown error with: its own 4xx or 5xx `status`
// or `statusCode`, or 500.
function statusOfThrown(error: unknown): number {
  if (error && typeof error === 'object') {
    let { status, statusCode } = error as {
      status?: unknown;
      statusCode?: unknown;
    };
    for (let candidate of [status, statusCode]) {
      if (
        typeof candidate === 'number' &&
        candidate >= 400 &&
        candidate < 600
      ) {
        return candidate;
      }
    }
  }
  return 500;
}

function readCheck(status: number | undefined): HostRouteReadCheck | undefined {
  if (status === undefined) {
    return undefined;
  }
  if (status === 401 || status === 403) {
    return 'denied';
  }
  if (status === 404) {
    return 'not-found';
  }
  return status >= 200 && status < 300 ? 'allowed' : undefined;
}

function routeAt(
  routes: readonly HostRoute[],
  position: readonly number[],
): HostRoute | undefined {
  let route: HostRoute | undefined;
  let level = routes;
  for (let index of position) {
    route = level[index];
    if (!route) {
      return undefined;
    }
    level = route.routes;
  }
  return route;
}

function hasParentLink(route: HostRoute | undefined): boolean {
  return (
    (route?.kind === 'card-id' || route?.kind === 'field-match') &&
    !!route.parentLink
  );
}

function outcomeFor(status: number): HostRouteOutcome {
  if ((status >= 200 && status < 300) || status === 304) {
    return 'served';
  }
  if (status >= 300 && status < 400) {
    return 'redirected';
  }
  if (status === 404) {
    return 'not-found';
  }
  if (status === 429) {
    return 'rate-limited';
  }
  if (status === 503) {
    return 'unavailable';
  }
  return 'other';
}

// Only the pathname: a redirect carries the request's query string over.
function redirectPathOf(location: string): string | null {
  if (!location) {
    return null;
  }
  try {
    return new URL(location, 'http://placeholder.invalid').pathname;
  } catch {
    return null;
  }
}

function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}
