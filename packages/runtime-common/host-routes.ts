// Validation of a realm's host routes: the `hostRoutingRules` tree of its
// realm.json, read raw from the search document, in; the routes the server
// may route on, and a warning for each route it dropped or has doubts
// about, out.
//
// It is a pure function. What it needs from the index, the definitions of
// the card types that field-match routes name, comes in as a lookup the
// caller fills beforehand (see `hostRouteTypeRefs` and `hostRouteTypeInfo`),
// so the server and the host app can run the same validation.
//
// The validated tree keeps the authored order, since order decides
// fall-through among dynamic siblings and which route is a card's canonical
// one, and it keeps each pattern parsed, so nothing downstream parses again.
//
// Top-level fixed card routes and redirects without `:name` segments are
// validated exactly as the routing map always validated them: their path is
// any string, normalized but not parsed, so a realm.json written before
// dynamic routes routes the same way. `hostRoutingMapFromRoutes` turns the
// validated tree back into that map.

import type { CodeRef, ResolvedCodeRef } from './code-ref.ts';
import type { Definition, FieldDefinition } from './definitions.ts';
import {
  assertQuery,
  filterNestsDeeperThan,
  MAX_FILTER_DEPTH,
  type Filter,
} from './query.ts';
import { isClientEvaluable } from './instance-filter-matcher.ts';
import { RealmPaths } from './paths.ts';
import { rri } from './realm-identifiers.ts';
import type { VirtualNetwork } from './virtual-network.ts';
import {
  HOST_ROUTE_REDIRECT_STATUS,
  findRedirectCycles,
  normalizeRoutingPath,
  parseRedirectStatusCode,
  validateRedirectTarget,
  type HostRoutingRule,
  type RedirectStatusCode,
  isStatusPagePath,
  type StatusPagePath,
} from './host-routing-validation.ts';
import {
  parseCardIdPattern,
  matchRoutePathPattern,
  parseRoutePathPattern,
  type CardIdPattern,
  type RoutePathPattern,
} from './route-pattern.ts';

// One host routing rule as the indexed realm.json's search document holds it,
// before any validation: a value can have any shape a hand-edited realm.json
// gives it. Fields the rule leaves unset are absent. Two fields differ from
// what realm.json says: `instance` is the linked card as the search document
// flattens it (`{ id, ...its searchable fields }`, `id` absolute), and `type`
// is a code ref whose module is absolute (the search document stores it as
// one `module/name` string, which the read splits back). Any other field the
// search document holds comes through under its own name.
export interface RawHostRoutingRule {
  [field: string]: unknown;
  path?: unknown;
  name?: unknown;
  card?: unknown;
  type?: unknown;
  where?: unknown;
  match?: unknown;
  parent?: unknown;
  instance?: unknown;
  redirectTo?: unknown;
  statusCode?: unknown;
  routes?: RawHostRoutingRule[];
}

// Reads the `hostRoutingRules` of a RealmConfig search document, child routes
// included, in authored order. Anything that isn't an object is skipped.
export function readRawHostRoutingRules(
  searchDoc: Record<string, unknown> | null | undefined,
): RawHostRoutingRule[] {
  return readRawRoutingRuleList(searchDoc?.hostRoutingRules);
}

function readRawRoutingRuleList(value: unknown): RawHostRoutingRule[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((rule) =>
    rule && typeof rule === 'object' && !Array.isArray(rule)
      ? [readRawRoutingRule(rule as Record<string, unknown>)]
      : [],
  );
}

function readRawRoutingRule(rule: Record<string, unknown>): RawHostRoutingRule {
  let raw: RawHostRoutingRule = {};
  for (let [key, value] of Object.entries(rule)) {
    if (value != null && key !== 'type' && key !== 'routes') {
      raw[key] = value;
    }
  }
  let type = rule.type;
  if (typeof type === 'string') {
    let slash = type.lastIndexOf('/');
    raw.type =
      slash > 0 && slash < type.length - 1
        ? { module: type.slice(0, slash), name: type.slice(slash + 1) }
        : type;
  } else if (type != null) {
    raw.type = type;
  }
  let routes = readRawRoutingRuleList(rule.routes);
  if (routes.length > 0) {
    raw.routes = routes;
  }
  return raw;
}

// The URL the index keys a realm's RealmConfig card by: its realm.json,
// without the extension.
export function realmConfigCardURL(realmURL: URL): URL {
  return new URL('realm', realmURL);
}

// The URL of a realm's routes endpoint. An HTML visit reads the routes from
// it, and a render that works out a link's address records this URL as a
// dependency of the row it renders, whether or not the routes give the link
// an address. No file is behind it, so no change to a file reaches the row
// through it: the commit that stores other routes looks the rows up by it.
export function hostRoutesReadURL(realmURL: URL | string): string {
  return `${typeof realmURL === 'string' ? realmURL : realmURL.href}_host-routes`;
}

// The most dynamic routes a realm may have. Routes after the limit, in
// depth-first authored order, are dropped.
export const MAX_DYNAMIC_HOST_ROUTES = 20;

// What validation needs to know about a card type that a field-match route
// names. Types are compared by key, and the caller spells every key the
// same way (the server uses `internalKeyFor`).
export interface HostRouteTypeInfo {
  // The type's own key.
  key: string;
  // The type's key, then the key of each type it descends from, when the
  // caller knows them; otherwise just the type's key.
  types: readonly string[];
  // Whether the type is a card type (not a field or file type).
  isCardType: boolean;
  // All of the type's fields by name, including the ones it inherits (as
  // `Definition.fields` lists them): the link dedupe in `linkCandidates`
  // relies on a child type having the link field it inherits from its
  // parent type. `isPrimitive` is false for a link or a compound field.
  // `target` is the key of the card type a `linksTo` or `linksToMany`
  // field points to. `isQueryBacked` is true for a link field declared with
  // a `query`: its value comes from a search, so it can't be a nested
  // route's parent link.
  fields: Readonly<Record<string, HostRouteTypeField>>;
}

export interface HostRouteTypeField {
  type: FieldDefinition['type'];
  isPrimitive: boolean;
  target?: string;
  isQueryBacked?: true;
}

// Builds a `HostRouteTypeInfo` from a type's indexed definition, and its
// adoption chain when the caller has it (a definition entry's `types`).
// `keyFor` spells a code ref as a key, the same way `types` spells them.
// Without `types`, a link counts only when it names the type itself, not a
// type it descends from.
export function hostRouteTypeInfo(
  entry: { definition: Definition; types?: readonly string[] },
  keyFor: (ref: CodeRef) => string,
): HostRouteTypeInfo {
  let { definition } = entry;
  let types = entry.types ?? [];
  let fields: Record<string, HostRouteTypeField> = {};
  for (let [name, defId] of Object.entries(definition.fields)) {
    let fieldDef = definition.fieldDefs[defId];
    if (!fieldDef) {
      continue;
    }
    let target: string | undefined;
    if (fieldDef.type === 'linksTo' || fieldDef.type === 'linksToMany') {
      try {
        target = keyFor(fieldDef.fieldOrCard);
      } catch {
        target = undefined;
      }
    }
    let isPrimitive = fieldDef.isPrimitive;
    let field: HostRouteTypeField = target
      ? { type: fieldDef.type, isPrimitive, target }
      : { type: fieldDef.type, isPrimitive };
    if (isLinkType(fieldDef.type) && fieldDef.query) {
      field.isQueryBacked = true;
    }
    fields[name] = field;
  }
  let key = types[0] ?? keyFor(definition.codeRef);
  return {
    key,
    types: types.length > 0 ? types : [key],
    isCardType: definition.type === 'card-def',
    fields,
  };
}

// The card types the field-match routes in `rules` name, each once, in the
// order they first appear, less those a route may not name
// (`isAllowedRouteTypeModule`), whose routes are dropped without a read. A
// caller looks these up before it validates.
export function hostRouteTypeRefs(
  rules: readonly RawHostRoutingRule[],
  realm: { realmURL: URL; virtualNetwork: VirtualNetwork },
): ResolvedCodeRef[] {
  let refs = new Map<string, ResolvedCodeRef>();
  let visit = (list: readonly RawHostRoutingRule[]) => {
    for (let rule of list) {
      let ref = asCodeRef(rule.type);
      if (
        ref &&
        isAllowedRouteTypeModule(
          ref.module,
          realm.realmURL,
          realm.virtualNetwork,
        ) &&
        !refs.has(typeLookupKey(ref))
      ) {
        refs.set(typeLookupKey(ref), ref);
      }
      if (rule.routes) {
        visit(rule.routes);
      }
    }
  };
  visit(rules);
  return [...refs.values()];
}

// Whether a field-match route may name a type from `module`: a module of the
// routing realm itself, or of a realm the server maps by prefix (the base
// realm, the catalog), in either spelling. Told from the module's address
// alone. The validated routes are public, and a type in any other realm, a
// user's workspace, is one a visitor may not be able to read.
export function isAllowedRouteTypeModule(
  module: string,
  realmURL: URL,
  virtualNetwork: VirtualNetwork,
): boolean {
  if (virtualNetwork.isRegisteredPrefix(module)) {
    return true;
  }
  let url: URL;
  try {
    url = virtualNetwork.toURL(module);
  } catch {
    return false;
  }
  return (
    new RealmPaths(realmURL).inRealm(url) ||
    virtualNetwork.isRegisteredPrefix(virtualNetwork.unresolveURL(url.href))
  );
}

// The key `hostRouteTypeRefs` dedupes on. A caller may key its lookup on it.
export function typeLookupKey(ref: ResolvedCodeRef): string {
  return `${ref.module}/${ref.name}`;
}

interface HostRouteBase {
  // Where the authored route sits: its index in the list at each level,
  // starting at the top. Stable for as long as the realm.json doesn't
  // change, so the routes editor can put a warning next to its route.
  position: readonly number[];
  name: string | undefined;
  // The route's own path, normalized: without a trailing slash, with `/`
  // kept for the realm root. A child's path is relative to its parent's.
  path: string;
  // The path from the realm root: the parents' paths and this one, joined.
  fullPath: string;
  // The `:name`s of the parents' paths, then those of this route's path,
  // in order.
  paramNames: readonly string[];
  // The child routes, in authored order.
  routes: readonly HostRoute[];
}

// A fixed card route: one path, one card (`instance`).
export interface HostFixedCardRoute extends HostRouteBase {
  kind: 'fixed-card';
  // The served URL of the card, as an href: the URL the realm is served at
  // and the index keys the card by, in this realm. Not an identifier
  // (ADR 002), so it is never in prefix form.
  cardHref: string;
  // The route's own path, parsed, with no `:name` segments. A top-level
  // fixed route's path is held to the rules it was always held to, so it
  // can be a path the parser rejects; then this is `undefined`, the route
  // still serves its card at `path`, and its child routes are dropped.
  pattern: RoutePathPattern | undefined;
}

// A redirect. When the full path has `:name` segments, it is a dynamic
// redirect: `target` is the target parsed, and the resolver fills it with
// the values the request path matched.
export interface HostRedirectRoute extends HostRouteBase {
  kind: 'redirect';
  // As authored, trimmed: a realm-relative path or an http(s) URL.
  redirectTo: string;
  statusCode: RedirectStatusCode;
  // Set as for a fixed card route. Always set on a dynamic redirect.
  pattern: RoutePathPattern | undefined;
  // Set only on a dynamic redirect. Its `:name`s are all in `paramNames`.
  target: HostRedirectTargetTemplate | undefined;
}

// A dynamic redirect target, `redirectTo` split in three: what comes before
// the path (an external target's origin, or nothing for a realm-relative
// target), the path as a pattern, and the query and fragment after it,
// copied as written.
export interface HostRedirectTargetTemplate {
  origin: string;
  pattern: RoutePathPattern;
  suffix: string;
}

// A card id template: the path's values fill `card`, and the card is loaded
// by id.
export interface HostCardIdRoute extends HostRouteBase {
  kind: 'card-id';
  pattern: RoutePathPattern;
  // Has at least one `:name`, every `:name` of the route's own path, and
  // otherwise only `:name`s of its parents' paths.
  card: CardIdPattern;
  // How a card this route resolves belongs to its parent route's card.
  // `undefined` for a route whose parent is fixed or that has no parent,
  // and for a route whose `card` uses its parent's own `:name`s, where the
  // id carries the nesting.
  parentLink: HostRouteParentLink | undefined;
  // 302 on an alias route: it resolves the card, then redirects to the
  // card's canonical address. Never canonical itself. An authored 301
  // makes an alias too.
  statusCode: RedirectStatusCode | undefined;
}

// A field match: the path's values become one `eq` per field, plus `where`,
// on cards of `type`.
export interface HostFieldMatchRoute extends HostRouteBase {
  kind: 'field-match';
  pattern: RoutePathPattern;
  type: ResolvedCodeRef;
  // The key of `type`, as `HostRouteTypeInfo.key` spells it.
  typeKey: string;
  // Client-evaluable. `undefined` when the route has none.
  where: Filter | undefined;
  // One entry for each `:name` of the route's own path, in path order.
  // `field` is the field as authored, which may be a dotted path.
  match: readonly { field: string; param: string }[];
  // As on a card id template, except that it is always set when the parent
  // route is dynamic.
  parentLink: HostRouteParentLink | undefined;
  statusCode: RedirectStatusCode | undefined;
}

// The link that ties a dynamic child route's card to its parent route's
// card. `side` says which card holds the link: `child` for a field on the
// child's card that points to the parent's (a `linksTo`, or a
// `linksToMany` that holds it), `parent` for a field on the parent's card
// that points to the child's. When the type of either route isn't known
// (a card id template doesn't check types), a named `parent` can't be
// checked, and its side is `unverified`: the field may be on either card.
export type HostRouteParentLink =
  | {
      field: string;
      side: 'child' | 'parent';
      kind: 'linksTo' | 'linksToMany';
      // Whether validation inferred the link, as opposed to `parent` naming
      // it.
      inferred: boolean;
    }
  | { field: string; side: 'unverified'; inferred: false };

export type HostRoute =
  | HostFixedCardRoute
  | HostRedirectRoute
  | HostCardIdRoute
  | HostFieldMatchRoute;

export type HostRouteWarningCode =
  // The route has no usable `path`, or it doesn't parse.
  | 'invalid-path'
  // The route sets none of the four forms.
  | 'missing-form'
  // The route sets more than one form.
  | 'multiple-forms'
  // `name` is set but isn't a non-empty string.
  | 'invalid-name'
  // A top-level fixed route or a redirect without parameters has a segment
  // that starts with `:`, in its path or in its redirect target, which it
  // serves as literal text, not as a `:name`.
  | 'literal-param-segment'
  // `instance` has no usable id.
  | 'invalid-instance'
  // `instance` is a card in another realm.
  | 'cross-realm-instance'
  // A fixed card route with `:name` segments, or under a dynamic route.
  | 'fixed-route-with-params'
  // A redirect target that isn't usable. On a route that also has an
  // `instance`, the route serves that card instead and isn't dropped.
  | 'invalid-redirect-target'
  // A redirect target that uses a `:name` not in the route's path.
  | 'redirect-unknown-param'
  // A redirect that loops back to itself.
  | 'redirect-cycle'
  // A child of a redirect, which resolves no card to nest in.
  | 'redirect-with-children'
  // `card` doesn't parse.
  | 'invalid-card-pattern'
  // `card` has no `:name`.
  | 'card-pattern-without-param'
  // `card` uses a `:name` that isn't in the route's path or its parents'.
  | 'card-pattern-unknown-param'
  // A `:name` of the route's own path that `card` doesn't use.
  | 'card-pattern-missing-param'
  // `type` isn't a code ref.
  | 'invalid-type'
  // `type` is in a realm other than this one that the server doesn't map by
  // prefix: another user's workspace (`isAllowedRouteTypeModule`).
  | 'type-outside-realm'
  // `type` isn't a card type the index knows.
  | 'not-card-type'
  // The definition of `type` couldn't be read when the realm was indexed:
  // its module has an error or can't be found, its render timed out, or a
  // server couldn't be reached. The next index reads it again.
  | 'type-unavailable'
  // `match` is missing or malformed, or doesn't match each `:name` of the
  // route's own path with exactly one field.
  | 'invalid-match'
  // A `match` field the type doesn't have.
  | 'unknown-field'
  // `where` isn't a valid filter, or the browser can't evaluate it.
  | 'invalid-where'
  // A dynamic child route whose link to its parent route is missing,
  // ambiguous or not a link between the two types.
  | 'invalid-parent-link'
  // `parent` set where it has no meaning. Ignored.
  | 'ignored-parent'
  // `statusCode` other than 301 or 302 on a dynamic card route. Ignored.
  | 'ignored-status-code'
  // A route name an earlier route already has.
  | 'duplicate-name'
  // A fixed path an earlier fixed route already has.
  | 'duplicate-path'
  // A dynamic route past `MAX_DYNAMIC_HOST_ROUTES`.
  | 'dynamic-route-limit'
  // A route under a route that was dropped.
  | 'parent-dropped'
  // A nested route whose cards get no address from the card alone: only
  // the parent's card holds the link, and the type has no route of its
  // own. The route is kept.
  | 'no-address-from-one-card'
  // A status page (path `404` or `500`) that isn't usable: it sets
  // something other than `card`, its `card` isn't the id of a card of this
  // realm, or an earlier rule already names the page.
  | 'invalid-status-page'
  // A nested route whose `parent` names a query-backed link on the one card
  // type validation can read. The other route's card may store a link of
  // that name. The route is kept.
  | 'query-backed-parent-link';

export interface HostRouteWarning {
  code: HostRouteWarningCode;
  // Human-readable, ready to show as is.
  message: string;
  // As `HostRoute.position`.
  position: readonly number[];
  // The route's full path as far as it could be read.
  path: string;
  // Whether the route (and with it its child routes) was dropped.
  dropped: boolean;
}

export interface HostRoutesValidation {
  routes: readonly HostRoute[];
  warnings: readonly HostRouteWarning[];
  // The cards the realm shows as status pages, by status: the URL of the
  // card each top-level rule with the path `404` or `500` names. They are
  // not routes, so they are not in `routes`. Absent when the rules name
  // none.
  statusCards?: HostStatusCards;
}

export type HostStatusCards = Readonly<Partial<Record<StatusPagePath, string>>>;

// The definitions of the types a realm's field-match routes name, by
// `typeLookupKey`, as `ValidateHostRoutesOptions.lookupType` answers for
// each.
export type HostRouteTypes = ReadonlyMap<
  string,
  HostRouteTypeInfo | 'unavailable' | undefined
>;

// What the index read for each type a realm's field-match routes name, by
// `typeLookupKey`: as `HostRouteTypes`, `'transient'` for a read that
// failed for a reason that may pass (a render timeout, a prerender server
// or another realm's server that can't be reached), and `'errored'` for a
// type whose module is there and has an error. For those two the commit
// validates with the definition the stored routes were validated with.
export type HostRouteTypeReads = ReadonlyMap<
  string,
  HostRouteTypeInfo | 'unavailable' | 'transient' | 'errored' | undefined
>;

// How long a server asks a client to wait before it asks again for what it
// answers 503 because a realm's host routes can't be read or served yet, in
// seconds (`Retry-After`).
export const HOST_ROUTES_RETRY_AFTER_SECONDS = '30';

// Thrown by a read of a realm's host routes when the index can't be read.
// The read may pass when tried again, so a server answers 503 with
// `Retry-After` rather than a page or a tree without routes.
export class HostRoutesReadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'HostRoutesReadError';
  }
}

// The path patterns of the routes dropped because their type's definition
// couldn't be read (`type-unavailable`), and of the routes under them: the
// paths the realm's next index may route. Such a path isn't known to be
// not found.
export function unavailableRoutePatterns(
  validation: HostRoutesValidation,
): RoutePathPattern[] {
  let unavailable = validation.warnings
    .filter((w) => w.code === 'type-unavailable')
    .map((w) => w.position);
  if (unavailable.length === 0) {
    return [];
  }
  let patterns: RoutePathPattern[] = [];
  for (let warning of validation.warnings) {
    let underUnavailable = unavailable.some((position) =>
      position.every((index, i) => warning.position[i] === index),
    );
    if (!warning.dropped || !underUnavailable) {
      continue;
    }
    let parsed = parseRoutePathPattern(warning.path);
    if (parsed.ok) {
      patterns.push(parsed.pattern);
    }
  }
  return patterns;
}

// Whether a route dropped because its type's definition couldn't be read,
// or a route under it, matches `pathInRealm` (a path within the realm that
// starts with `/`).
export function unavailableRouteMayAnswer(
  validation: HostRoutesValidation,
  pathInRealm: string,
): boolean {
  return unavailableRoutePatterns(validation).some(
    (pattern) => matchRoutePathPattern(pattern, pathInRealm) !== undefined,
  );
}

// Whether a route was dropped because its type's definition couldn't be
// read. The tree may then be missing a card's canonical route.
export function hasUnavailableRoutes(
  validation: HostRoutesValidation,
): boolean {
  return validation.warnings.some((w) => w.code === 'type-unavailable');
}

export interface ValidateHostRoutesOptions {
  // The URL the realm is served at, ending with `/`. A fixed route's card
  // must be in it.
  realmURL: URL;
  // Tells a module of a realm the server maps by prefix, which a
  // field-match route may name a type from (`isAllowedRouteTypeModule`).
  virtualNetwork: VirtualNetwork;
  // The definition of a type a field-match route names. `undefined` when
  // there is no such type; `'unavailable'` when its definition couldn't be
  // read, which drops its routes like any other invalid route.
  lookupType: (
    type: ResolvedCodeRef,
  ) => HostRouteTypeInfo | 'unavailable' | undefined;
  // Defaults to `MAX_DYNAMIC_HOST_ROUTES`.
  maxDynamicRoutes?: number;
}

/**
 * Validates a realm's raw routing rules (`readRawHostRoutingRules`) and
 * returns the routes to route on, in authored order, and a warning for
 * every route dropped or in doubt. A dropped route drops its child routes.
 * Never throws.
 */
export function validateHostRoutes(
  rules: readonly RawHostRoutingRule[],
  options: ValidateHostRoutesOptions,
): HostRoutesValidation {
  let validator = new Validator(options);
  return validator.run(rules);
}

// The routes of a tree an index stored before every redirect answered 302
// may hold a 301. Their redirects and aliases answer 302, as the routes
// validated now do.
export function withHostRouteRedirectStatus(
  routes: readonly HostRoute[],
): HostRoute[] {
  return routes.map((route): HostRoute => {
    let children = withHostRouteRedirectStatus(route.routes);
    if (
      route.kind === 'redirect' ||
      (route.kind !== 'fixed-card' && route.statusCode !== undefined)
    ) {
      return {
        ...route,
        statusCode: HOST_ROUTE_REDIRECT_STATUS,
        routes: children,
      };
    }
    return { ...route, routes: children };
  });
}

/**
 * The routing map of fixed paths the server has always served: each
 * top-level fixed card route and fixed redirect, in authored order.
 */
export function hostRoutingMapFromRoutes(
  routes: readonly HostRoute[],
): HostRoutingRule[] {
  return routes.flatMap((route): HostRoutingRule[] => {
    if (route.kind === 'fixed-card') {
      return [{ path: route.fullPath, id: route.cardHref }];
    }
    if (route.kind === 'redirect' && !route.target) {
      return [
        {
          path: route.fullPath,
          redirectTo: route.redirectTo,
          statusCode: route.statusCode,
        },
      ];
    }
    return [];
  });
}

// What a child route needs to know of the route it is under.
interface ParentContext {
  route: HostRoute;
  typeInfo: HostRouteTypeInfo | undefined;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

class Validator {
  private warnings: HostRouteWarning[] = [];
  private statusCards: Partial<Record<StatusPagePath, string>> = {};
  private realmPaths: RealmPaths;
  private options: ValidateHostRoutesOptions;

  constructor(options: ValidateHostRoutesOptions) {
    this.options = options;
    this.realmPaths = new RealmPaths(options.realmURL);
  }

  run(rules: readonly RawHostRoutingRule[]): HostRoutesValidation {
    let routes = this.validateList(rules, [], undefined);
    // Duplicates first, so a route dropped as a duplicate takes no part in
    // a redirect cycle.
    routes = this.applyRealmWideRules(routes);
    routes = this.dropRedirectCycles(routes);
    this.warnNoAddressFromOneCard(routes);
    return {
      routes,
      warnings: this.warnings,
      ...(Object.keys(this.statusCards).length > 0
        ? { statusCards: this.statusCards }
        : {}),
    };
  }

  // A top-level rule whose path is `404` or `500` names a status page: its
  // `card` is the id of the card the site shows with that status, relative
  // to the realm. The card must be in this realm, as a fixed route's is. It
  // is not a route: it serves no path and takes no part in matching.
  private validateStatusPage(
    rule: RawHostRoutingRule,
    path: StatusPagePath,
    position: readonly number[],
  ): void {
    let drop = (message: string) => {
      this.warn('invalid-status-page', message, position, path, true);
      this.warnDescendantsDropped(rule.routes, position, path);
    };
    if (
      rule.instance !== undefined ||
      !isBlank(rule.redirectTo) ||
      rule.type !== undefined ||
      !isEmptyObject(rule.match) ||
      !isEmptyObject(rule.where)
    ) {
      return drop(`The ${path} page must set only card`);
    }
    if (typeof rule.card !== 'string' || isBlank(rule.card)) {
      return drop(`The ${path} page must set card to the id of a card`);
    }
    let card = rule.card.trim();
    let cardURL: URL | undefined;
    try {
      cardURL = new URL(card, this.options.realmURL);
    } catch {
      cardURL = undefined;
    }
    if (
      !cardURL ||
      cardURL.search ||
      cardURL.hash ||
      hasParamSegment(cardURL.pathname)
    ) {
      return drop(`The ${path} page's card ${card} is not the id of a card`);
    }
    // A card's id has no `.json`; the file name of the card is taken as its
    // id.
    cardURL.pathname = cardURL.pathname.replace(/\.json$/, '');
    if (!this.realmPaths.inRealm(cardURL)) {
      return drop(`The ${path} page's card ${card} is outside this realm`);
    }
    if (this.statusCards[path]) {
      return drop(`An earlier rule already names the ${path} page`);
    }
    // The page is kept. It serves no path, so nothing can nest under it.
    for (let [index, child] of (rule.routes ?? []).entries()) {
      this.warn(
        'invalid-status-page',
        `The ${path} page cannot have child routes`,
        [...position, index],
        joinRoutingPaths(
          path,
          typeof child.path === 'string' ? child.path : '',
        ),
        true,
      );
    }
    this.statusCards[path] = cardURL.href;
  }

  private validateList(
    rules: readonly RawHostRoutingRule[],
    position: readonly number[],
    parent: ParentContext | undefined,
  ): HostRoute[] {
    let out: HostRoute[] = [];
    for (let [index, rule] of rules.entries()) {
      let path = typeof rule.path === 'string' ? rule.path.trim() : undefined;
      if (!parent && position.length === 0 && isStatusPagePath(path)) {
        this.validateStatusPage(rule, path, [index]);
        continue;
      }
      let route = this.validateRoute(rule, [...position, index], parent);
      if (route) {
        out.push(route);
      }
    }
    return out;
  }

  private validateRoute(
    rule: RawHostRoutingRule,
    position: readonly number[],
    parent: ParentContext | undefined,
  ): HostRoute | undefined {
    let parentRoute = parent?.route;
    let displayPath = joinRoutingPaths(
      parentRoute?.fullPath ?? '/',
      typeof rule.path === 'string' ? rule.path : '',
    );
    let drop = (code: HostRouteWarningCode, message: string) => {
      this.warn(code, message, position, displayPath, true);
      this.warnDescendantsDropped(rule.routes, position, displayPath);
      return undefined;
    };

    if (typeof rule.path !== 'string') {
      return drop('invalid-path', 'Route has no path');
    }
    if (
      parentRoute &&
      parentRoute.kind !== 'fixed-card' &&
      parentRoute.kind !== 'card-id' &&
      parentRoute.kind !== 'field-match'
    ) {
      return drop(
        'redirect-with-children',
        'A redirect resolves no card, so it cannot have child routes',
      );
    }
    if (parentRoute && !parentPattern(parentRoute)) {
      return drop(
        'invalid-path',
        `Its parent's path "${parentRoute.fullPath}" is not a valid route path, so it cannot have child routes`,
      );
    }

    let hasInstance = rule.instance !== undefined;
    let hasRedirect = !isBlank(rule.redirectTo);
    let hasCard = !isBlank(rule.card);
    let hasFieldMatch =
      rule.type !== undefined ||
      !isEmptyObject(rule.match) ||
      !isEmptyObject(rule.where);
    let formCount = [hasInstance, hasRedirect, hasCard, hasFieldMatch].filter(
      Boolean,
    ).length;
    if (formCount === 0) {
      return drop(
        'missing-form',
        'Route must set one of instance, redirectTo, card, or type and match',
      );
    }
    // A redirect with an instance is the one combination a realm.json
    // could always have: the redirect wins, and the instance is the
    // fallback when the redirect target isn't usable.
    let legacyPair = formCount === 2 && hasInstance && hasRedirect;
    if (formCount > 1 && !legacyPair) {
      return drop(
        'multiple-forms',
        'Route must set only one of instance, redirectTo, card, or type and match',
      );
    }

    // A top-level fixed card route or redirect keeps the path rules it
    // always had, unless it is a redirect whose path and target both have a
    // `:name`. A segment that starts with `:` in its path, or in its
    // redirect target, is literal text, as it always was (`/talks/:2024`):
    // such a route has no `:name` segments.
    let legacy =
      !parentRoute &&
      (hasInstance || hasRedirect) &&
      !(
        hasRedirect &&
        hasParamSegment(rule.path) &&
        redirectTargetHasParam(rule.redirectTo)
      );
    if (legacy) {
      let segments = paramSegments(rule.path);
      if (segments.length > 0) {
        this.warn(
          'literal-param-segment',
          `${segments.join(', ')} ${segments.length === 1 ? 'is' : 'are'} served as literal text, not as a :name: a fixed route, or a redirect whose target uses no :name, has no parameters`,
          position,
          displayPath,
          false,
        );
      }
      let targetSegments = hasRedirect
        ? paramSegments(redirectTargetPath(rule.redirectTo))
        : [];
      if (targetSegments.length > 0) {
        this.warn(
          'literal-param-segment',
          `The redirect target's ${targetSegments.join(', ')} ${targetSegments.length === 1 ? 'is' : 'are'} sent as literal text, not as a :name: the route's path has no :name`,
          position,
          displayPath,
          false,
        );
      }
    }
    let literalPath = legacy && hasParamSegment(rule.path);

    let name: string | undefined;
    if (rule.name !== undefined && !isBlank(rule.name)) {
      if (typeof rule.name === 'string') {
        name = rule.name.trim();
      } else if (legacy) {
        // These routes never had names, so a realm.json may hold anything
        // there; the route is served without one.
        this.warn(
          'invalid-name',
          'Route name must be a string; ignored',
          position,
          displayPath,
          false,
        );
      } else {
        return drop('invalid-name', 'Route name must be a string');
      }
    }

    let path = normalizeRoutingPath(rule.path);
    let pattern: RoutePathPattern | undefined;
    if (!literalPath) {
      let parsed = parseRoutePathPattern(path, {
        usedNames: parentRoute?.paramNames,
      });
      if (parsed.ok) {
        pattern = parsed.pattern;
      } else if (!legacy) {
        return drop('invalid-path', parsed.error.message);
      }
    }
    let base: Omit<HostRouteBase, 'routes'> & { routes: HostRoute[] } = {
      position,
      name,
      path,
      fullPath: joinRoutingPaths(parentRoute?.fullPath ?? '/', path),
      paramNames: [
        ...(parentRoute?.paramNames ?? []),
        ...(pattern?.paramNames ?? []),
      ],
      routes: [],
    };
    displayPath = base.fullPath;
    let parentIsDynamic =
      parentRoute?.kind === 'card-id' || parentRoute?.kind === 'field-match';

    if (
      !isBlank(rule.parent) &&
      !parentIsDynamic &&
      (hasCard || hasFieldMatch)
    ) {
      this.warn(
        'ignored-parent',
        parentRoute
          ? 'parent is ignored on a route under a fixed route'
          : 'parent is ignored on a top-level route',
        position,
        displayPath,
        false,
      );
    }

    let route: Mutable<HostRoute> | undefined;
    let typeInfo: HostRouteTypeInfo | undefined;

    if (hasRedirect) {
      let redirectTo =
        typeof rule.redirectTo === 'string' ? rule.redirectTo.trim() : '';
      let warning =
        typeof rule.redirectTo === 'string'
          ? validateRedirectTarget(redirectTo)
          : 'Redirect target must be a string';
      let target: HostRedirectTargetTemplate | undefined;
      // A redirect is dynamic when its path has a `:name` or its target
      // uses one (a top-level redirect only when both do; otherwise it is
      // literal, as above), and its target uses only its path's names.
      if (
        !warning &&
        !legacy &&
        (base.paramNames.length > 0 || redirectTargetHasParam(redirectTo))
      ) {
        let result = parseRedirectTargetTemplate(redirectTo);
        if (typeof result === 'string') {
          warning = result;
        } else {
          let unknown = result.pattern.paramNames.find(
            (n) => !base.paramNames.includes(n),
          );
          if (unknown) {
            return drop(
              'redirect-unknown-param',
              `Redirect target uses :${unknown}, which is not in the route's path`,
            );
          }
          target = result;
        }
      }
      if (warning) {
        if (!hasInstance) {
          return drop('invalid-redirect-target', warning);
        }
        this.warn(
          'invalid-redirect-target',
          `${warning}; the route serves its instance instead`,
          position,
          displayPath,
          false,
        );
      } else {
        route = {
          ...base,
          kind: 'redirect',
          redirectTo,
          statusCode: HOST_ROUTE_REDIRECT_STATUS,
          pattern,
          target,
        };
      }
    }

    if (!route && hasInstance) {
      if (base.paramNames.length > 0) {
        return drop(
          'fixed-route-with-params',
          'A fixed route cannot have :name segments in its path or be under a dynamic route',
        );
      }
      let id =
        rule.instance && typeof rule.instance === 'object'
          ? (rule.instance as Record<string, unknown>).id
          : undefined;
      let idURL = typeof id === 'string' ? safeURL(id) : undefined;
      if (typeof id !== 'string' || !idURL) {
        return drop('invalid-instance', 'Route instance is not a card');
      }
      // The serve-index rewrite would otherwise serve another realm's
      // prerendered HTML, a private realm's included, at this realm's path.
      if (!this.realmPaths.inRealm(idURL)) {
        return drop(
          'cross-realm-instance',
          `Route instance ${id} is outside this realm`,
        );
      }
      route = { ...base, kind: 'fixed-card', cardHref: id, pattern };
    }

    if (!route && hasCard) {
      if (typeof rule.card !== 'string') {
        return drop('invalid-card-pattern', 'card must be a string');
      }
      let cardResult = parseCardIdPattern(rule.card.trim());
      if (!cardResult.ok) {
        return drop('invalid-card-pattern', cardResult.error.message);
      }
      let card = cardResult.pattern;
      if (card.paramNames.length === 0) {
        return drop(
          'card-pattern-without-param',
          'card must have at least one :name segment',
        );
      }
      let unknown = card.paramNames.find((n) => !base.paramNames.includes(n));
      if (unknown) {
        return drop(
          'card-pattern-unknown-param',
          `card uses :${unknown}, which is not in the route's path`,
        );
      }
      let missing = pattern!.paramNames.find(
        (n) => !card.paramNames.includes(n),
      );
      if (missing) {
        return drop(
          'card-pattern-missing-param',
          `card must use :${missing} from the route's path`,
        );
      }
      let parentLink: HostRouteParentLink | undefined;
      if (parentIsDynamic) {
        let embedsParent = parentPattern(parentRoute!)!.paramNames.some((n) =>
          card.paramNames.includes(n),
        );
        if (!isBlank(rule.parent) || !embedsParent) {
          let link = this.resolveParentLink(
            rule.parent,
            undefined,
            parent!,
            (message) =>
              this.warn(
                'query-backed-parent-link',
                message,
                position,
                displayPath,
                false,
              ),
          );
          if (typeof link === 'string') {
            return drop('invalid-parent-link', link);
          }
          parentLink = link;
        }
      }
      route = {
        ...base,
        kind: 'card-id',
        pattern: pattern!,
        card,
        parentLink,
        statusCode: this.aliasStatusCode(rule, position, displayPath),
      };
    }

    if (!route && hasFieldMatch) {
      let type = asCodeRef(rule.type);
      if (!type) {
        return drop('invalid-type', 'type must name a module and an export');
      }
      if (
        !isAllowedRouteTypeModule(
          type.module,
          this.options.realmURL,
          this.options.virtualNetwork,
        )
      ) {
        return drop(
          'type-outside-realm',
          `type ${type.name} from ${type.module} is in another workspace; use a type from this workspace, the base realm or the catalog`,
        );
      }
      let found = this.options.lookupType(type);
      if (found === 'unavailable') {
        return drop(
          'type-unavailable',
          `The definition of ${type.name} from ${type.module} could not be read when the realm was indexed`,
        );
      }
      typeInfo = found;
      if (!typeInfo || !typeInfo.isCardType) {
        return drop(
          'not-card-type',
          `type ${type.name} from ${type.module} is not a card type`,
        );
      }
      let match = this.validateMatch(rule.match, pattern!, typeInfo);
      if ('code' in match) {
        return drop(match.code, match.message);
      }
      let where: Filter | undefined;
      if (!isEmptyObject(rule.where)) {
        let whereWarning = checkWhere(rule.where);
        if (whereWarning) {
          return drop('invalid-where', whereWarning);
        }
        where = rule.where as Filter;
      }
      let parentLink: HostRouteParentLink | undefined;
      if (parentIsDynamic) {
        let link = this.resolveParentLink(
          rule.parent,
          typeInfo,
          parent!,
          (message) =>
            this.warn(
              'query-backed-parent-link',
              message,
              position,
              displayPath,
              false,
            ),
        );
        if (typeof link === 'string') {
          return drop('invalid-parent-link', link);
        }
        parentLink = link;
      }
      route = {
        ...base,
        kind: 'field-match',
        pattern: pattern!,
        type,
        typeKey: typeInfo.key,
        where,
        match,
        parentLink,
        statusCode: this.aliasStatusCode(rule, position, displayPath),
      };
    }

    if (!route) {
      // A redirect whose target fell back to an instance that turned out
      // not usable either was dropped above; nothing else reaches here.
      return drop('missing-form', 'Route has no usable form');
    }

    if (rule.routes && rule.routes.length > 0) {
      route.routes = this.validateList(rule.routes, position, {
        route: route as HostRoute,
        typeInfo,
      });
    }
    return route as HostRoute;
  }

  private validateMatch(
    raw: unknown,
    pattern: RoutePathPattern,
    typeInfo: HostRouteTypeInfo,
  ):
    | HostFieldMatchRoute['match']
    | { code: 'invalid-match' | 'unknown-field'; message: string } {
    let invalid = (message: string) => ({
      code: 'invalid-match' as const,
      message,
    });
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return invalid('match must map card fields to :names of the route path');
    }
    let byParam = new Map<string, string>();
    for (let [field, value] of Object.entries(raw as Record<string, unknown>)) {
      let param =
        typeof value === 'string' && value.trim().startsWith(':')
          ? value.trim().slice(1)
          : undefined;
      if (!param) {
        return invalid(
          `match value for ${field} must be a :name of the route path`,
        );
      }
      if (!pattern.paramNames.includes(param)) {
        return invalid(
          `match uses :${param}, which is not in the route's own path`,
        );
      }
      if (byParam.has(param)) {
        return invalid(`:${param} is matched by more than one field`);
      }
      let problem = hostRouteMatchFieldProblem(typeInfo, field);
      if (problem) {
        return problem;
      }
      byParam.set(param, field);
    }
    let unmatched = pattern.paramNames.find((n) => !byParam.has(n));
    if (unmatched) {
      return invalid(`:${unmatched} is not matched by any field`);
    }
    if (pattern.paramNames.length === 0) {
      return invalid(
        'A field-match route must have at least one :name in its own path',
      );
    }
    return pattern.paramNames.map((param) => ({
      field: byParam.get(param)!,
      param,
    }));
  }

  // The link between a dynamic child route and its dynamic parent route,
  // named or inferred, or a warning that drops the route. `warnKept` gives a
  // warning for a route that is kept.
  private resolveParentLink(
    rawParent: unknown,
    childType: HostRouteTypeInfo | undefined,
    parent: ParentContext,
    warnKept: (message: string) => void,
  ): HostRouteParentLink | string {
    let parentType = parent.typeInfo;
    let named =
      typeof rawParent === 'string' && rawParent.trim()
        ? rawParent.trim()
        : undefined;
    if (rawParent !== undefined && !isBlank(rawParent) && !named) {
      return 'parent must be the name of a link field';
    }
    if (!childType || !parentType) {
      if (named) {
        // Only one side's type is known, at most. The field is on the child
        // when the child's type has it as a stored link: a link from the
        // child to its parent is the one each card can be addressed by.
        // Otherwise a field of that name on the known type doesn't show which
        // card holds the link, since the other route's card may have a field
        // of that name too, so it is left for the resolver to read on
        // whichever card has it, as is a field the known type doesn't have.
        // A query-backed link on the known type can't be the one read, so
        // the route is kept with a warning that only the other card's link
        // can serve it.
        let known = childType ?? parentType;
        let field = known?.fields[named];
        if (field && isLinkType(field.type) && field.isQueryBacked) {
          warnKept(
            `parent ${named} is a query-backed link on ${
              childType ? "this route's" : "the parent route's"
            } card type, which is not read as a parent link; the route serves a card only when the other route's card stores a link named ${named}`,
          );
        } else if (childType && field && isLinkType(field.type)) {
          return {
            field: named,
            side: 'child',
            kind: field.type,
            inferred: false,
          };
        }
        return { field: named, side: 'unverified', inferred: false };
      }
      return "parent must name the link field that connects this route's card to its parent route's card: a card id template has no type to infer it from";
    }
    let all = linkCandidates(childType, parentType);
    // A query-backed link has no stored value: reading a card runs its
    // query, and the result stops at a page limit. Membership is read from
    // the stored links on the two loaded cards, with no search, so a
    // query-backed link is never inferred, and it can't be named either.
    // Only the route's own type is read here. A field-match search also
    // returns cards of its subtypes, and a subtype can declare a field of
    // the same name as stored or as query-backed.
    let candidates = hostRouteParentLinkCandidates(childType, parentType);
    if (named) {
      let matching = candidates.filter((c) => c.field === named);
      if (matching.length === 1) {
        return { ...matching[0]!, inferred: false };
      }
      if (matching.length > 1) {
        return `parent ${named} is ambiguous: both cards have a link field ${named} to the other`;
      }
      if (all.some((c) => c.field === named)) {
        return queryBackedParent(named);
      }
      return `parent ${named} is not a linksTo or linksToMany field connecting the two routes' card types`;
    }
    if (candidates.length === 1) {
      return { ...candidates[0]!, inferred: true };
    }
    if (candidates.length === 0) {
      return all.length > 0
        ? `No stored linksTo or linksToMany field connects this route's card type to its parent route's card type; a query-backed link (${all
            .map((c) => `${c.side}.${c.field}`)
            .join(', ')}) can't be a parent link`
        : "No linksTo or linksToMany field connects this route's card type to its parent route's card type";
    }
    return `parent is required: more than one link connects the two card types (${candidates
      .map((c) => `${c.side === 'child' ? 'child' : 'parent'}.${c.field}`)
      .join(', ')})`;
  }

  private aliasStatusCode(
    rule: RawHostRoutingRule,
    position: readonly number[],
    path: string,
  ): RedirectStatusCode | undefined {
    if (rule.statusCode === undefined) {
      return undefined;
    }
    if (parseRedirectStatusCode(rule.statusCode) !== undefined) {
      return HOST_ROUTE_REDIRECT_STATUS;
    }
    this.warn(
      'ignored-status-code',
      'statusCode on a dynamic card route can only be 301 or 302, which makes it an alias that redirects to the canonical address; ignored',
      position,
      path,
      false,
    );
    return undefined;
  }

  // Drops the fixed redirects that loop back to themselves. Every fixed
  // card route and redirect takes part, top-level or not, in authored
  // order, as the routing map always checked them.
  private dropRedirectCycles(routes: HostRoute[]): HostRoute[] {
    let fixed: { path: string; redirectTo?: string }[] = [];
    walk(routes, (route) => {
      if (route.kind === 'fixed-card') {
        fixed.push({ path: route.fullPath });
      } else if (route.kind === 'redirect' && !route.target) {
        fixed.push({ path: route.fullPath, redirectTo: route.redirectTo });
      }
    });
    let looping = new Set(findRedirectCycles(fixed));
    if (looping.size === 0) {
      return routes;
    }
    return this.filterTree(routes, (route) =>
      route.kind === 'redirect' && !route.target && looping.has(route.fullPath)
        ? {
            code: 'redirect-cycle',
            message: 'Redirect target loops back to this route',
          }
        : undefined,
    );
  }

  // Unique names, unique fixed paths and the dynamic route limit, applied
  // in depth-first authored order: the earlier route wins. Names and the
  // limit are applied first, and fixed paths then only among the routes
  // they keep, so a dropped route holds no path. A fixed path that a kept
  // top-level fixed route has is the one exception to the order: the first
  // such top-level route keeps it, even after a nested fixed route with the
  // same path. Only top-level fixed routes are in the routing map, so a
  // nested route must not take a path from one.
  private applyRealmWideRules(routes: HostRoute[]): HostRoute[] {
    let names = new Set<string>();
    let dynamicCount = 0;
    let max = this.options.maxDynamicRoutes ?? MAX_DYNAMIC_HOST_ROUTES;
    let kept = this.filterTree(routes, (route) => {
      if (route.name !== undefined && names.has(route.name)) {
        return {
          code: 'duplicate-name',
          message: `Another route is already named ${route.name}`,
        };
      }
      if (isDynamic(route)) {
        if (dynamicCount >= max) {
          return {
            code: 'dynamic-route-limit',
            message: `A realm can have at most ${max} dynamic routes`,
          };
        }
        dynamicCount++;
      }
      if (route.name !== undefined) {
        names.add(route.name);
      }
      return undefined;
    });

    let fixedPaths = new Set<string>();
    let topLevelFixed = new Map<string, HostRoute>();
    for (let route of kept) {
      if (!isDynamic(route) && !topLevelFixed.has(route.fullPath)) {
        topLevelFixed.set(route.fullPath, route);
      }
    }
    return this.filterTree(kept, (route) => {
      if (isDynamic(route)) {
        return undefined;
      }
      let owner = topLevelFixed.get(route.fullPath);
      if (fixedPaths.has(route.fullPath) || (owner && owner !== route)) {
        return {
          code: 'duplicate-path',
          message: `Another fixed route already has the path ${route.fullPath}`,
        };
      }
      fixedPaths.add(route.fullPath);
      return undefined;
    });
  }

  // D24: a nested route whose link to its parent is held only by the
  // parent's card gives one card alone no address, unless the card's type
  // also has a route outside any dynamic route.
  private warnNoAddressFromOneCard(routes: readonly HostRoute[]): void {
    let standaloneTypes = new Set<string>();
    let visit = (list: readonly HostRoute[], underDynamic: boolean) => {
      for (let route of list) {
        if (route.kind === 'field-match' && !underDynamic) {
          standaloneTypes.add(route.typeKey);
        }
        visit(route.routes, underDynamic || isDynamicCardRoute(route));
      }
    };
    visit(routes, false);
    walk(routes, (route) => {
      if (
        (route.kind === 'field-match' || route.kind === 'card-id') &&
        route.parentLink?.side === 'parent'
      ) {
        if (route.kind === 'field-match') {
          let info = this.options.lookupType(route.type);
          if (
            info &&
            info !== 'unavailable' &&
            info.types.some((key) => standaloneTypes.has(key))
          ) {
            return;
          }
        }
        this.warn(
          'no-address-from-one-card',
          `Only the parent route's card links to this route's card (${route.parentLink.field}), so a link to the card alone gets no address here; give the card a link to its parent or its type a route of its own`,
          route.position,
          route.fullPath,
          false,
        );
      }
    });
  }

  // Keeps the routes `reject` returns nothing for, with their child routes
  // filtered the same way, depth-first.
  private filterTree(
    routes: readonly HostRoute[],
    reject: (
      route: HostRoute,
    ) => { code: HostRouteWarningCode; message: string } | undefined,
  ): HostRoute[] {
    let out: HostRoute[] = [];
    for (let route of routes) {
      let rejection = reject(route);
      if (rejection) {
        this.warn(
          rejection.code,
          rejection.message,
          route.position,
          route.fullPath,
          true,
        );
        walk(route.routes, (child) =>
          this.warn(
            'parent-dropped',
            'Dropped with the route it is under',
            child.position,
            child.fullPath,
            true,
          ),
        );
        continue;
      }
      let children = this.filterTree(route.routes, reject);
      out.push(
        children.length === route.routes.length &&
          children.every((c, i) => c === route.routes[i])
          ? route
          : ({ ...route, routes: children } as HostRoute),
      );
    }
    return out;
  }

  private warnDescendantsDropped(
    rules: readonly RawHostRoutingRule[] | undefined,
    position: readonly number[],
    parentPath: string,
  ): void {
    for (let [index, rule] of (rules ?? []).entries()) {
      let childPosition = [...position, index];
      let path = joinRoutingPaths(
        parentPath,
        typeof rule.path === 'string' ? rule.path : '',
      );
      this.warn(
        'parent-dropped',
        'Dropped with the route it is under',
        childPosition,
        path,
        true,
      );
      this.warnDescendantsDropped(rule.routes, childPosition, path);
    }
  }

  private warn(
    code: HostRouteWarningCode,
    message: string,
    position: readonly number[],
    path: string,
    dropped: boolean,
  ): void {
    this.warnings.push({ code, message, position, path, dropped });
  }
}

function queryBackedParent(field: string): string {
  return `parent ${field} is a query-backed link: its value comes from a search that stops at a page limit, and a parent link is read on the loaded cards with no search; name a stored linksTo or linksToMany field instead`;
}

// The link fields that connect a child route's type and its parent route's
// type, in either direction. A field that connects them both ways (the two
// types are the same, or one descends from the other) counts once: a
// `linksTo` as the child's link to its parent, a `linksToMany` as the
// parent's list of its children.
function linkCandidates(
  childType: HostRouteTypeInfo,
  parentType: HostRouteTypeInfo,
): {
  field: string;
  side: 'child' | 'parent';
  kind: 'linksTo' | 'linksToMany';
  isQueryBacked: boolean;
}[] {
  let out: {
    field: string;
    side: 'child' | 'parent';
    kind: 'linksTo' | 'linksToMany';
    isQueryBacked: boolean;
  }[] = [];
  // When one type is, or descends from, the other, a field with the same
  // name and definition on both is the one field, inherited.
  let related =
    childType.key === parentType.key ||
    childType.types.includes(parentType.key) ||
    parentType.types.includes(childType.key);
  let sameField = (field: string, def: HostRouteTypeField, other: Fields) =>
    related &&
    other[field]?.type === def.type &&
    other[field]?.target === def.target &&
    !!other[field]?.isQueryBacked === !!def.isQueryBacked;
  for (let [field, def] of Object.entries(childType.fields)) {
    if (!isLinkType(def.type) || !def.target) {
      continue;
    }
    let toParent = parentType.types.includes(def.target);
    let toChild = childType.types.includes(def.target);
    if (
      toParent &&
      !(
        toChild &&
        def.type === 'linksToMany' &&
        sameField(field, def, parentType.fields)
      )
    ) {
      out.push({
        field,
        side: 'child',
        kind: def.type,
        isQueryBacked: !!def.isQueryBacked,
      });
    }
  }
  for (let [field, def] of Object.entries(parentType.fields)) {
    if (!isLinkType(def.type) || !def.target) {
      continue;
    }
    let toChild = childType.types.includes(def.target);
    let toParent = parentType.types.includes(def.target);
    if (
      toChild &&
      !(
        toParent &&
        def.type === 'linksTo' &&
        sameField(field, def, childType.fields)
      )
    ) {
      out.push({
        field,
        side: 'parent',
        kind: def.type,
        isQueryBacked: !!def.isQueryBacked,
      });
    }
  }
  return out;
}

// The stored link fields a nested route's `parent` may name, as validation
// counts them: each field that connects the child route's card type and its
// parent route's card type, in either direction, less the query-backed ones.
// The routes editor offers these. It writes none of them: with one, the
// route leaves `parent` out and validation infers it (ADR 036 §1.3).
export function hostRouteParentLinkCandidates(
  childType: HostRouteTypeInfo,
  parentType: HostRouteTypeInfo,
): {
  field: string;
  side: 'child' | 'parent';
  kind: 'linksTo' | 'linksToMany';
}[] {
  return linkCandidates(childType, parentType)
    .filter((c) => !c.isQueryBacked)
    .map(({ isQueryBacked: _, ...link }) => link);
}

// What is wrong with a field that a field-match route's `match` names on a
// card type, or nothing: a field the type doesn't have, or a link or a
// compound field without a dotted path into it.
export function hostRouteMatchFieldProblem(
  typeInfo: HostRouteTypeInfo,
  field: string,
): { code: 'invalid-match' | 'unknown-field'; message: string } | undefined {
  let [topField, ...rest] = field.split('.');
  if (!Object.prototype.hasOwnProperty.call(typeInfo.fields, topField!)) {
    return {
      code: 'unknown-field',
      message: `Card type has no field ${topField}`,
    };
  }
  // A path value is one string, so it can only equal a primitive value: a
  // link or a compound field is matched through a dotted path into it.
  if (rest.length === 0 && !typeInfo.fields[topField!]!.isPrimitive) {
    return {
      code: 'invalid-match',
      message: `${field} is a link or a compound field; match one of its fields with a dotted path, such as ${field}.slug`,
    };
  }
  return undefined;
}

// Why a field-match route's `where` would be dropped, as validation words it,
// or `undefined` when the filter is one the browser can check. An empty
// filter is no filter, as validation reads it.
export function hostRouteWhereProblem(where: unknown): string | undefined {
  return isEmptyObject(where) ? undefined : checkWhere(where);
}

type Fields = HostRouteTypeInfo['fields'];

function isLinkType(
  type: FieldDefinition['type'],
): type is 'linksTo' | 'linksToMany' {
  return type === 'linksTo' || type === 'linksToMany';
}

function isDynamicCardRoute(route: HostRoute): boolean {
  return route.kind === 'card-id' || route.kind === 'field-match';
}

function isDynamic(route: HostRoute): boolean {
  return (
    isDynamicCardRoute(route) || (route.kind === 'redirect' && !!route.target)
  );
}

function parentPattern(route: HostRoute): RoutePathPattern | undefined {
  return route.pattern;
}

function walk(
  routes: readonly HostRoute[],
  visit: (route: HostRoute) => void,
): void {
  for (let route of routes) {
    visit(route);
    walk(route.routes, visit);
  }
}

// The full path of a route, from its parent's full path and its own path,
// which is relative to the parent's.
export function joinRoutingPaths(parentFullPath: string, path: string): string {
  let own = normalizeRoutingPath(path);
  if (parentFullPath === '/') {
    return own;
  }
  return own === '/' ? parentFullPath : `${parentFullPath}${own}`;
}

function hasParamSegment(path: string): boolean {
  return path.split('/').some((segment) => segment.startsWith(':'));
}

function paramSegments(path: string): string[] {
  return path.split('/').filter((segment) => segment.startsWith(':'));
}

// The redirect target's path, without its origin, query and fragment.
function redirectTargetPath(redirectTo: unknown): string {
  if (typeof redirectTo !== 'string') {
    return '';
  }
  let target = redirectTo.trim().split(/[?#]/, 1)[0]!;
  return target.replace(EXTERNAL_ORIGIN, '');
}

// Whether a redirect target's path, without its origin, query and
// fragment, has a `:name` segment.
export function redirectTargetHasParam(redirectTo: unknown): boolean {
  return hasParamSegment(redirectTargetPath(redirectTo));
}

const EXTERNAL_ORIGIN = /^(https?:\/\/[^/?#]*)/i;

// Splits a dynamic redirect target into its origin, its path as a pattern,
// and its query and fragment. Returns a warning when the path doesn't
// parse.
export function parseRedirectTargetTemplate(
  target: string,
): HostRedirectTargetTemplate | string {
  let origin = target.match(EXTERNAL_ORIGIN)?.[1] ?? '';
  let rest = target.slice(origin.length) || '/';
  let suffixStart = rest.search(/[?#]/);
  let path = suffixStart === -1 ? rest : rest.slice(0, suffixStart);
  let suffix = suffixStart === -1 ? '' : rest.slice(suffixStart);
  let parsed = parseRoutePathPattern(path || '/');
  if (!parsed.ok) {
    return `Redirect target path: ${parsed.error.message}`;
  }
  return { origin, pattern: parsed.pattern, suffix };
}

function checkWhere(where: unknown): string | undefined {
  if (!where || typeof where !== 'object' || Array.isArray(where)) {
    return 'where must be a filter object';
  }
  try {
    assertQuery({ filter: where });
  } catch (e: unknown) {
    return `where is not a valid filter: ${e instanceof Error ? e.message : String(e)}`;
  }
  // A lookup nests `where` one level deeper, under the route's type anchor,
  // and its search holds the result to `MAX_FILTER_DEPTH`.
  if (filterNestsDeeperThan(where, MAX_FILTER_DEPTH - 1)) {
    return `where may nest at most ${MAX_FILTER_DEPTH - 1} levels deep, since a lookup nests it one level deeper`;
  }
  try {
    if (!isClientEvaluable(where as Filter)) {
      return 'where must be a filter the browser can evaluate (no matches)';
    }
  } catch {
    return 'where must be a filter the browser can evaluate (no matches)';
  }
  return undefined;
}

function asCodeRef(value: unknown): ResolvedCodeRef | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  let { module, name } = value as Record<string, unknown>;
  return typeof module === 'string' &&
    module &&
    typeof name === 'string' &&
    name
    ? { module: rri(module), name }
    : undefined;
}

function isBlank(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '')
  );
}

function isEmptyObject(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value as object).length === 0)
  );
}

function safeURL(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}
