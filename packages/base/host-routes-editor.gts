// The routes editor of the realm config card: the `hostRoutingRules` tree
// (ADR 036), edited in place.
//
// `HostRoutesEditor` renders the realm's routes as an ordered, numbered list,
// each route with its child routes nested inside it, and gives every route
// editor the state they share through a context: the position of each route,
// the warnings validation gives it, and what the order means for it.
//
// The warnings come from `validateHostRoutes`, the validation the server
// runs when it indexes realm.json, run here on the routes as the author edits
// them. The definitions of the card types that field-match routes name come
// from the loader, so the editor gives the same answer the next index will,
// before the realm is indexed again.

import GlimmerComponent from '@glimmer/component';
import { cached, tracked } from '@glimmer/tracking';
import { action } from '@ember/object';
import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { guidFor } from '@ember/object/internals';
import { schedule } from '@ember/runloop';
import { consume, provide } from 'ember-provide-consume-context';
import { TrackedMap } from 'tracked-built-ins';
import {
  Component,
  getComponent,
  getFields,
  getRelationshipMembershipState,
  NumberField,
  primitive,
  realmInfo,
  realmURL,
  type BaseDef,
  type CardContext,
  type CardDef,
} from './card-api';
import * as cardApi from './card-api';
import { restartableTask } from 'ember-concurrency';
import {
  baseCardRef,
  baseRealmRRI,
  CardContextName,
  chooseCard,
  isCardInstance,
  codeRefFromInternalKey,
  getAncestor,
  definitionKind,
  getFieldDefinitions,
  hostRouteMatchFieldProblem,
  hostRouteTypeInfo,
  hostRouteParentLinkCandidates,
  hostRouteTypeRefs,
  hostRouteWhereProblem,
  identifyCard,
  internalKeyFor,
  isBaseDef,
  isLocalId,
  isUrlLike,
  joinRoutingPaths,
  encodeRouteSegment,
  normalizeRoutingPath,
  parseCardIdPattern,
  parseRedirectTargetTemplate,
  parseRoutePathPattern,
  RealmPaths,
  redirectTargetHasParam,
  REDIRECT_STATUS_CODES,
  DEFAULT_REDIRECT_STATUS,
  resolveRRIReference,
  rri,
  SupportedMimeType,
  waitForPromise,
  typeLookupKey,
  validateHostRoutes,
  validateRedirectTarget,
  validateRoutingPath,
  type CardIdPattern,
  type CodeRef,
  type HostCardIdRoute,
  type HostFieldMatchRoute,
  type HostRoute,
  type HostRouteTypeInfo,
  type HostRouteWarning,
  type RawHostRoutingRule,
  type ResolvedCodeRef,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import { and, cn, eq, not } from '@cardstack/boxel-ui/helpers';
import ArrowDownIcon from '@cardstack/boxel-icons/arrow-down';
import ArrowUpIcon from '@cardstack/boxel-icons/arrow-up';
import PlusIcon from '@cardstack/boxel-icons/plus';
import TrashIcon from '@cardstack/boxel-icons/trash-2';
import XIcon from '@cardstack/boxel-icons/x';
import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import { Checkbox } from '@cardstack/pretui/components/checkbox';
import { Chip } from '@cardstack/pretui/components/chip';
import { IconButton } from '@cardstack/pretui/components/icon-button';
import { Input } from '@cardstack/pretui/components/input';
import { InputGroup } from '@cardstack/pretui/components/input-group';
import { RadioGroup } from '@cardstack/pretui/components/radio-group';
import { Select } from '@cardstack/pretui/components/select';
import type { SelectOption } from '@cardstack/pretui/components/select';
import { Textarea } from '@cardstack/pretui/components/textarea';
import { ignoredByPasswordManagers } from './components/password-managers';
import { PermissionsConsumer } from './field-component';
import type { RoutingRuleField } from './realm-config';
import BooleanField from './boolean';

const HostRoutesEditorContextName = 'host-routes-editor-context';

// Base types that the realm's `_types` lists but no route shows.
const TYPE_PICKER_EXCLUDED_IDS = [
  `${baseRealmRRI}card-api/CardDef`,
  `${baseRealmRRI}cards-grid/CardsGrid`,
  `${baseRealmRRI}realm-config/RealmConfig`,
];

// The four forms a route can take.
type RouteKind = 'card' | 'redirect' | 'card-id' | 'field-match';

const KIND_LABELS: Record<RouteKind, string> = {
  card: 'One card',
  redirect: 'Redirect',
  'card-id': 'Card by file path',
  'field-match': 'Card by field value',
};

// What each form does, in the words of someone building a site.
const KIND_DESCRIPTIONS: Record<RouteKind, string> = {
  card: 'This address always shows the one card that you choose.',
  redirect: 'This address sends visitors to another address.',
  'card-id':
    'Shows a card from a folder of card files. A :name part of the address holds the file name, so one route shows each card in the folder.',
  'field-match':
    'The address holds a field value, such as a slug. The route shows the card whose field has that value, so one route serves many cards.',
};

// A top-level rule whose path is one of these names a status page, not an
// address: its `card` is the id of the card the site shows with that
// status. A real address starts with `/`, so neither can be one. The editor
// shows these rules as `StatusPageField`s, never as routes.
type StatusPagePath = '404' | '500';

const STATUS_PAGES: {
  status: StatusPagePath;
  label: string;
  hint: string;
}[] = [
  {
    status: '404',
    label: 'Not found page',
    hint: 'Visitors see this card when an address has no page. With no card, they see the standard “not found” page.',
  },
  {
    status: '500',
    label: 'Error page',
    hint: 'Visitors see this card when a page has an error. With no card, they see the standard error page.',
  },
];

function statusPageOf(
  rule: RoutingRuleField | undefined,
): StatusPagePath | undefined {
  let path = rule?.path?.trim();
  return STATUS_PAGES.find((page) => page.status === path)?.status;
}

// What validation says about a status page rule that names no card.
function noCardWarning(status: StatusPagePath): string {
  return `The ${status} page must set card to the id of a card`;
}

// Which form a route has, from its data alone, as the server reads it: a
// redirect target wins, then a card id template, then a field match, and a
// route with none of these is a fixed card route. A route type the author
// picked but has not filled in is kept in the form only (`RouteDrafts.kind`),
// so no key is ever saved blank to hold it.
function routeKind(rule: RoutingRuleField): RouteKind {
  if (rule.redirectTo != null) {
    return 'redirect';
  }
  if (rule.card != null) {
    return 'card-id';
  }
  if (namesType(rule.type) || rule.match != null || rule.where != null) {
    return 'field-match';
  }
  return 'card';
}

// Whether a route's `type` names a card type. A CodeRefField with no value
// reads as `{}`, so an empty object is a route with no type, not a field
// match. A realm.json written by hand can hold `"type": {}` too. The index reads it the same way:
// its search value for `{}` is null.
function namesType(type: { module?: string; name?: string } | undefined) {
  return Boolean(type?.module || type?.name);
}

function isDynamicCardKind(kind: RouteKind | undefined): boolean {
  return kind === 'card-id' || kind === 'field-match';
}

// The 1-based number of the item at `index`, as a control's name says it.
function ordinal(index: number): number {
  return index + 1;
}

function isBlank(value: unknown): boolean {
  return value == null || (typeof value === 'string' && value.trim() === '');
}

// The `:name`s of a path, in order, as far as the path can be read.
function pathParamNames(path: string | undefined): string[] {
  return normalizeRoutingPath(path ?? '/')
    .split('/')
    .filter((segment) => segment.startsWith(':') && segment.length > 1)
    .map((segment) => segment.slice(1));
}

// A route whose path has `:name` segments, which is tried after the fixed
// routes of its list and in order with the other dynamic ones.
function isDynamicRoute(route: HostRoute): boolean {
  return (
    route.kind === 'card-id' ||
    route.kind === 'field-match' ||
    (route.kind === 'redirect' && !!route.target)
  );
}

// A route's own path, segment by segment, with `undefined` for a `:name`.
// A top-level fixed route whose path the parser rejects has no pattern: it
// serves its path as written.
function ownSegments(route: HostRoute): (string | undefined)[] {
  return route.pattern
    ? route.pattern.segments.map((s) =>
        s.kind === 'param' ? undefined : s.value,
      )
    : route.path.split('/').filter(Boolean);
}

// Whether one path could match both of two lists of segments, with
// `undefined` for a `:name`.
function segmentsOverlap(
  x: (string | undefined)[],
  y: (string | undefined)[],
): boolean {
  return (
    x.length === y.length &&
    x.every((s, i) => s === undefined || y[i] === undefined || s === y[i])
  );
}

// Whether one path could match both of two sibling routes' own paths.
function patternsOverlap(a: HostRoute, b: HostRoute): boolean {
  return segmentsOverlap(ownSegments(a), ownSegments(b));
}

// Whether one card id could fit both of two card file paths.
function cardPathsOverlap(a: CardIdPattern, b: CardIdPattern): boolean {
  let segments = (card: CardIdPattern) =>
    card.segments.map((s) => (s.kind === 'param' ? undefined : s.value));
  return segmentsOverlap(segments(a), segments(b));
}

// The folder of a card path of one or more folders and a file name, such
// as `./Post/:id`, which names the cards the route gives an address to.
function cardFolder(card: CardIdPattern): string | undefined {
  let segments = card.segments;
  let last = segments[segments.length - 1];
  let folders = segments.slice(0, -1);
  return last?.kind === 'param' &&
    folders.length > 0 &&
    folders.every((s) => s.kind === 'literal')
    ? folders.map((s) => (s as { value: string }).value).join('/')
    : undefined;
}

// A card file path as the server parses it, or nothing when it doesn't
// parse.
function parsedCardPath(card: string | undefined): CardIdPattern | undefined {
  let parsed = parseCardIdPattern((card ?? '').trim());
  return parsed.ok ? parsed.pattern : undefined;
}

// The match field whose value is `:param`.
function fieldForParam(
  match: Record<string, unknown> | undefined,
  param: string,
): string | undefined {
  return Object.entries(match ?? {}).find(
    ([, value]) => typeof value === 'string' && value.trim() === `:${param}`,
  )?.[0];
}

// An example of an address or a card path: each `:name` that `value`
// gives a sample for is filled with it.
function fillExample(
  text: string,
  value: (name: string) => string | undefined,
): string {
  return text.replace(
    /:([A-Za-z_][A-Za-z0-9_]*)/g,
    (whole, name: string) => value(name) ?? whole,
  );
}

function positionKey(position: readonly number[]): string {
  return position.join('.');
}

function codeRefText(ref: { module?: string; name?: string } | undefined) {
  return ref?.module && ref?.name ? `${ref.module}/${ref.name}` : '';
}

// One route of the tree, where it is and what it is.
interface RouteEntry {
  rule: RoutingRuleField;
  position: number[];
  key: string;
  // The 1-based number shown for the route: `2`, or `4.1` for a child.
  label: string;
  // The path from the realm root, joined with the parents' paths.
  fullPath: string;
  kind: RouteKind;
  parent: RouteEntry | undefined;
}

interface LoadedType {
  status: 'loaded';
  info: HostRouteTypeInfo;
  displayName: string;
  // What a filter compares each plain field with.
  valueKinds: Record<string, FilterValueKind>;
  // The fields every card has (see `baseCardFields`).
  baseFields: string[];
}

type TypeRead =
  | LoadedType
  | { status: 'not-found' }
  | { status: 'failed'; error: string };

function loaded(
  read: TypeRead | 'checking' | undefined,
): LoadedType | undefined {
  return read && read !== 'checking' && read.status === 'loaded'
    ? read
    : undefined;
}

interface RouteStatus {
  state: 'served' | 'warned' | 'dropped' | 'checking';
  warnings: HostRouteWarning[];
  notes: string[];
}

// What the routes editor reads from the realm config card.
interface EditorInputs {
  rules: RoutingRuleField[];
  configId: string | undefined;
  realmURL: URL | undefined;
}

// A route that "Add route" opened, judged as if it were at the end of the
// routes under `parent`, or of the top-level routes.
// A change to the keys of a saved route, as `RoutingRuleField` holds them.
// A key set to `undefined` is removed; a key left out keeps its value.
interface RouteChange {
  path?: string;
  name?: string;
  card?: string;
  redirectTo?: string;
  statusCode?: number;
  parent?: string;
  where?: Record<string, any>;
  match?: Record<string, string>;
  type?: { module?: string; name?: string };
  instance?: CardDef | null;
}

const ROUTE_CHANGE_TEXT_KEYS = [
  'path',
  'name',
  'card',
  'redirectTo',
  'statusCode',
  'parent',
  'where',
  'match',
] as const;

interface ChangedRoute {
  rule: RoutingRuleField;
  change: RouteChange;
}

interface PendingRoute {
  rule: RoutingRuleField;
  parent: RoutingRuleField | undefined;
}

interface RouteAnalysis {
  statuses: Map<string, RouteStatus>;
  served: number;
  dropped: number;
  warned: number;
  checking: number;
}

interface RealmTypeOption {
  value: string;
  label: string;
}

// A folder of this realm that holds card files, for the file path picker.
interface RealmFolderOption {
  folder: string;
  label: string;
  // The file names of its cards, without .json.
  names: string[];
  sample: string;
}

// The fields that a card type has only because every card has them, such
// as cardTitle and cardThumbnailURL: the base card class declares them, and
// the type does not declare them again. The field pickers leave them out,
// so they show only the fields the author gave the type.
function baseCardFields(def: typeof BaseDef): string[] {
  let base = new Set<unknown>([cardApi.BaseDef, cardApi.CardDef]);
  return Object.keys(getFields(def, { includeComputeds: true })).filter(
    (name) => {
      let proto: object | null = def.prototype;
      while (proto && !Object.prototype.hasOwnProperty.call(proto, name)) {
        proto = Object.getPrototypeOf(proto);
      }
      return base.has(proto?.constructor);
    },
  );
}

// What a card type is to validation (`HostRouteTypeInfo`), read from the
// class the loader gives, as the index reads it from the type's definition:
// every field by name with the ones it inherits, the type a link points to,
// and the types it descends from.
async function readRouteType(
  ref: ResolvedCodeRef,
  virtualNetwork: VirtualNetwork,
): Promise<TypeRead> {
  try {
    // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
    let loader = import.meta.loader;
    let module = await loader.import<Record<string, unknown>>(ref.module);
    let def = module?.[ref.name];
    if (!isBaseDef(def)) {
      return { status: 'not-found' };
    }
    let keyFor = (codeRef: CodeRef) =>
      internalKeyFor(codeRef, undefined, virtualNetwork);
    let types: string[] = [];
    for (
      let current: typeof BaseDef | undefined = def;
      current;
      current = getAncestor(current) as typeof BaseDef | undefined
    ) {
      let id = identifyCard(current);
      if (!id) {
        break;
      }
      try {
        types.push(keyFor(id));
      } catch {
        break;
      }
    }
    let valueKinds: Record<string, FilterValueKind> = {};
    for (let [name, field] of Object.entries(
      getFields(def, { includeComputeds: true }),
    )) {
      if (primitive in field.card) {
        valueKinds[name] = filterValueKind(field.card);
      }
    }
    let definition = {
      ...getFieldDefinitions(cardApi, def),
      codeRef: ref,
      type: definitionKind(def),
      displayName: def.displayName,
    };
    return {
      status: 'loaded',
      displayName: def.displayName,
      valueKinds,
      baseFields: baseCardFields(def),
      info: hostRouteTypeInfo({ definition, types }, keyFor),
    };
  } catch (e: unknown) {
    return {
      status: 'failed',
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// The state every route editor of one realm config shares: where each route
// is, how validation judges it, and the card types the routes name.
class HostRoutesEditorState {
  // The read of each card type a route names, by `typeLookupKey`. Written
  // only when a read finishes, never while a render reads it.
  private typeReads = new TrackedMap<string, TypeRead>();
  private requestedTypes = new Map<string, Promise<void>>();
  @tracked private realmTypes: RealmTypeOption[] | undefined;
  @tracked private realmFolders: RealmFolderOption[] | undefined;
  private requestedLists = new Set<string>();

  private read: () => EditorInputs;

  constructor(read: () => EditorInputs) {
    this.read = read;
  }

  private get virtualNetwork(): VirtualNetwork | undefined {
    try {
      // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
      return import.meta.loader.getVirtualNetwork();
    } catch {
      return undefined;
    }
  }

  // The routes: every top-level rule but the status pages.
  @cached
  get rules(): RoutingRuleField[] {
    return this.read().rules.filter((rule) => !statusPageOf(rule));
  }

  // The rule that names a status page. The server reads the first one.
  // An arrow function, as `statusPageWarnings` is: a template calls it.
  statusPageRule = (status: StatusPagePath): RoutingRuleField | undefined => {
    return this.read().rules.find((rule) => statusPageOf(rule) === status);
  };

  // The status page rules and what validation says about them. The status
  // pages are validated apart from the routes, which they take no part in.
  @cached
  private get statusPageValidation() {
    let rules = this.read().rules.filter((rule) => statusPageOf(rule));
    let validation =
      rules.length > 0
        ? this.validate(rules.map((rule) => this.rawRule(rule)))
        : undefined;
    return { rules, warnings: validation?.warnings ?? [] };
  }

  // What validation says about one status page, ready to show. Validation
  // also says that a rule names no card. The field says that in its own
  // words, so that warning is left out here.
  statusPageWarnings = (status: StatusPagePath): string[] => {
    let { rules, warnings } = this.statusPageValidation;
    return warnings
      .filter((warning) => {
        let rule = rules[warning.position[0]!];
        if (
          (warning.code as string) !== 'invalid-status-page' ||
          statusPageOf(rule) !== status
        ) {
          return false;
        }
        return !(
          warning.position.length === 1 &&
          isBlank(rule?.card) &&
          warning.message === noCardWarning(status)
        );
      })
      .map((warning) => warning.message);
  };

  get realmURL(): URL | undefined {
    return this.read().realmURL;
  }

  // The routes under `rule`, or the top-level routes, with the route that
  // "Add route" opened at the end of its list when it is `pending`.
  private childrenOf(
    rule: RoutingRuleField | undefined,
    pending?: PendingRoute,
  ): RoutingRuleField[] {
    let children = ((rule ? rule.routes : this.rules) ?? []).filter(Boolean);
    return pending && pending.parent === rule
      ? [...children, pending.rule]
      : children;
  }

  // Every route, depth-first in authored order, by the route instance.
  private buildEntries(
    pending?: PendingRoute,
  ): Map<RoutingRuleField, RouteEntry> {
    let entries = new Map<RoutingRuleField, RouteEntry>();
    let visit = (
      rule: RoutingRuleField | undefined,
      parent: RouteEntry | undefined,
    ) => {
      this.childrenOf(rule, pending).forEach((child, index) => {
        let position = [...(parent?.position ?? []), index];
        let entry: RouteEntry = {
          rule: child,
          position,
          key: positionKey(position),
          label: position.map((i) => i + 1).join('.'),
          fullPath: joinRoutingPaths(
            parent?.fullPath ?? '/',
            child.path ?? '/',
          ),
          kind: routeKind(child),
          parent,
        };
        entries.set(child, entry);
        visit(child, entry);
      });
    };
    visit(undefined, undefined);
    return entries;
  }

  @cached
  get entries(): Map<RoutingRuleField, RouteEntry> {
    return this.buildEntries();
  }

  entryFor(rule: RoutingRuleField): RouteEntry | undefined {
    return this.entries.get(rule);
  }

  // The card type `type` of a field-match route, with a relative module
  // resolved against realm.json, as the index reads it. An undefined type
  // is no type, never the route's saved one.
  typeRefFor(
    type: { module?: string; name?: string } | undefined,
  ): ResolvedCodeRef | undefined {
    if (!type?.module || !type?.name) {
      return undefined;
    }
    let configId = this.read().configId;
    let module =
      isUrlLike(type.module) && configId
        ? resolveRRIReference(type.module, rri(configId))
        : type.module;
    return { module: rri(module), name: type.name };
  }

  // `type` is the type the editor shows, which may not be saved yet.
  typeReadFor(
    rule: RoutingRuleField,
    type?: { module?: string; name?: string },
  ): TypeRead | 'checking' | undefined {
    let ref = this.typeRefFor(type ?? rule.type);
    if (!ref) {
      return undefined;
    }
    this.requestType(ref);
    return this.typeReads.get(typeLookupKey(ref)) ?? 'checking';
  }

  // The read of a card type, once it has loaded.
  loadedTypeFor(
    rule: RoutingRuleField,
    type?: { module?: string; name?: string },
  ): LoadedType | undefined {
    return loaded(this.typeReadFor(rule, type));
  }

  typeInfoFor(
    rule: RoutingRuleField,
    type?: { module?: string; name?: string },
  ): HostRouteTypeInfo | undefined {
    return this.loadedTypeFor(rule, type)?.info;
  }

  // Resolves when the read of a card type has finished, so an action can
  // decide with the type's fields (`typeInfoFor`) rather than a render.
  async typeLoaded(type: { module?: string; name?: string }): Promise<void> {
    let ref = this.typeRefFor(type);
    if (ref) {
      await this.requestType(ref);
    }
  }

  private requestType(ref: ResolvedCodeRef): Promise<void> | undefined {
    let key = typeLookupKey(ref);
    let virtualNetwork = this.virtualNetwork;
    let request = this.requestedTypes.get(key);
    if (request || !virtualNetwork) {
      return request;
    }
    request = readRouteType(ref, virtualNetwork).then((read) => {
      this.typeReads.set(key, read);
    });
    this.requestedTypes.set(key, request);
    return request;
  }

  // A route as the server reads it from realm.json's search document
  // (`RawHostRoutingRule`): the linked card as `{ id }`, and the type's
  // module absolute.
  private rawRule(
    rule: RoutingRuleField,
    pending?: PendingRoute,
    changed?: ChangedRoute,
  ): RawHostRoutingRule {
    let raw: RawHostRoutingRule = {};
    for (let key of [
      'path',
      'name',
      'card',
      'redirectTo',
      'statusCode',
      'parent',
      'where',
      'match',
    ] as const) {
      let value = rule[key];
      if (value != null) {
        raw[key] = value;
      }
    }
    let slot = instanceSlot(rule);
    if (slot && slot.kind !== 'not-set' && slot.reference) {
      // A card the chooser has just created has a local id until its realm
      // saves it. The chooser creates it in this realm, so it stands in as
      // the realm's own URL until then.
      raw.instance = {
        id: isLocalId(slot.reference)
          ? (this.realmURL?.href ?? slot.reference)
          : slot.reference,
      };
    }
    let type = this.typeRefFor(rule.type);
    if (type) {
      raw.type = type;
    }
    if (changed?.rule === rule) {
      this.applyRawChange(raw, changed.change);
    }
    let children = this.childrenOf(rule, pending);
    if (children.length > 0) {
      raw.routes = children.map((child) =>
        this.rawRule(child, pending, changed),
      );
    }
    return raw;
  }

  private applyRawChange(raw: RawHostRoutingRule, change: RouteChange) {
    for (let key of ROUTE_CHANGE_TEXT_KEYS) {
      if (!(key in change)) {
        continue;
      }
      let value = change[key];
      if (value == null) {
        delete raw[key];
      } else {
        (raw as Record<string, unknown>)[key] = value;
      }
    }
    if ('type' in change) {
      let type = this.typeRefFor(change.type);
      if (type) {
        raw.type = type;
      } else {
        delete raw.type;
      }
    }
    if ('instance' in change) {
      let id =
        change.instance?.id ??
        (change.instance ? this.realmURL?.href : undefined);
      if (id) {
        raw.instance = { id };
      } else {
        delete raw.instance;
      }
    }
  }

  // The positions validation would keep if `change` were saved on `rule`,
  // and its warnings for `rule`. Undefined while that can't be told yet: a
  // card type the routes name is still being read.
  judgeChange(
    rule: RoutingRuleField,
    change: RouteChange,
  ): { kept: Set<string>; warnings: HostRouteWarning[] } | undefined {
    let entry = this.entries.get(rule);
    if (!entry) {
      return undefined;
    }
    if ('type' in change && change.type) {
      let read = this.typeReadFor(rule, change.type);
      if (read === 'checking') {
        return undefined;
      }
    }
    let changed = { rule, change };
    let raws = this.childrenOf(undefined).map((child) =>
      this.rawRule(child, undefined, changed),
    );
    let validation = this.validate(raws);
    if (!validation) {
      return undefined;
    }
    let kept = new Set<string>();
    let walk = (routes: readonly HostRoute[]) => {
      for (let route of routes) {
        kept.add(positionKey(route.position));
        walk(route.routes);
      }
    };
    walk(validation.routes);
    return {
      kept,
      warnings: validation.warnings.filter(
        (w) => positionKey(w.position) === entry!.key,
      ),
    };
  }

  // The server's validation of the routes, with the card types read so far.
  private validate(raws: RawHostRoutingRule[]) {
    let realmURL = this.realmURL;
    let virtualNetwork = this.virtualNetwork;
    if (!realmURL || !virtualNetwork) {
      return undefined;
    }
    for (let ref of hostRouteTypeRefs(raws, { realmURL, virtualNetwork })) {
      this.requestType(ref);
    }
    return validateHostRoutes(raws, {
      realmURL,
      virtualNetwork,
      lookupType: (ref) => {
        let read = this.typeReads.get(typeLookupKey(ref));
        if (!read || read.status === 'failed') {
          return 'unavailable';
        }
        return read.status === 'loaded' ? read.info : undefined;
      },
    });
  }

  // How validation will judge a route that "Add route" opened, as if it
  // were added at the end of its list: under `parent`, or at the top level.
  previewStatus(
    rule: RoutingRuleField,
    parent: RoutingRuleField | undefined,
  ): RouteStatus | undefined {
    if (parent && !this.entries.has(parent)) {
      return undefined;
    }
    let pending = { rule, parent };
    let entries = this.buildEntries(pending);
    return this.analyze(entries, pending).statuses.get(entries.get(rule)!.key);
  }

  // How validation judges each route, and what its place in the order means.
  @cached
  get analysis(): RouteAnalysis {
    return this.analyze(this.entries);
  }

  private analyze(
    entryMap: Map<RoutingRuleField, RouteEntry>,
    pending?: PendingRoute,
  ): RouteAnalysis {
    let statuses = new Map<string, RouteStatus>();
    let entries = [...entryMap.values()];
    let raws = this.childrenOf(undefined, pending).map((rule) =>
      this.rawRule(rule, pending),
    );
    let validation = this.validate(raws);
    if (!validation) {
      return { statuses, served: 0, dropped: 0, warned: 0, checking: 0 };
    }

    let byKey = new Map(entries.map((entry) => [entry.key, entry]));
    let kept = new Map<string, HostRoute>();
    let walk = (routes: readonly HostRoute[]) => {
      for (let route of routes) {
        kept.set(positionKey(route.position), route);
        walk(route.routes);
      }
    };
    walk(validation.routes);

    // A route whose type is still being read, and the routes under it, are
    // being checked rather than dropped.
    let checking = new Set<string>();
    for (let warning of validation.warnings) {
      if (warning.code !== 'type-unavailable') {
        continue;
      }
      let entry = byKey.get(positionKey(warning.position));
      let ref = entry ? this.typeRefFor(entry.rule.type) : undefined;
      if (ref && !this.typeReads.has(typeLookupKey(ref))) {
        checking.add(positionKey(warning.position));
      }
    }
    let warningsByKey = new Map<string, HostRouteWarning[]>();
    for (let warning of validation.warnings) {
      let key = positionKey(warning.position);
      let message = warning.message;
      if (warning.code === 'type-unavailable') {
        let entry = byKey.get(key);
        let ref = entry ? this.typeRefFor(entry.rule.type) : undefined;
        let read = ref ? this.typeReads.get(typeLookupKey(ref)) : undefined;
        if (ref && read?.status === 'failed') {
          let realm = this.realmURL?.href;
          let inRealm = (text: string) =>
            realm ? text.split(realm).join('./') : text;
          message = `The card type ${ref.name} in ${inRealm(ref.module)} can’t be read. Fix the module, or choose another card type. (${inRealm(read.error)})`;
        }
      }
      if (warning.code === 'invalid-parent-link') {
        let entry = byKey.get(key);
        if (
          entry &&
          isBlank(entry.rule.parent) &&
          parentLinkMustBeNamed(entry.rule, entry.kind, entry.parent)
        ) {
          message = NAME_PARENT_LINK;
        }
      }
      let list = warningsByKey.get(key) ?? [];
      list.push({ ...warning, message });
      warningsByKey.set(key, list);
    }

    // A card route whose card is gone is served, but shows an error. The
    // index finds this when it renders the route; the editor finds it when
    // it loads the card.
    for (let entry of entries) {
      if (entry.kind === 'card' && cardLinkMissing(entry.rule)) {
        let list = warningsByKey.get(entry.key) ?? [];
        list.push({
          code: 'invalid-instance',
          message:
            'The card of this route no longer exists. Visitors to this address see an error. Choose another card.',
          position: entry.position,
          path: entry.fullPath,
          dropped: false,
        });
        warningsByKey.set(entry.key, list);
      }
    }

    let notes = this.orderNotes(entries, byKey, kept);
    let served = 0;
    let dropped = 0;
    let warned = 0;
    let checkingCount = 0;
    for (let entry of entries) {
      let warnings = warningsByKey.get(entry.key) ?? [];
      let state: RouteStatus['state'];
      // Entries come parents first, so a route under one being checked is
      // marked as being checked too.
      if (entry.parent && checking.has(entry.parent.key)) {
        checking.add(entry.key);
      }
      if (checking.has(entry.key)) {
        state = 'checking';
        checkingCount++;
      } else if (!kept.has(entry.key)) {
        state = 'dropped';
        dropped++;
      } else if (warnings.length > 0) {
        state = 'warned';
        warned++;
        served++;
      } else {
        state = 'served';
        served++;
      }
      statuses.set(entry.key, {
        state,
        warnings: state === 'checking' ? [] : warnings,
        notes: notes.get(entry.key) ?? [],
      });
    }
    return {
      statuses,
      served,
      dropped,
      warned,
      checking: checkingCount,
    };
  }

  statusFor(rule: RoutingRuleField): RouteStatus | undefined {
    let entry = this.entryFor(rule);
    return entry ? this.analysis.statuses.get(entry.key) : undefined;
  }

  // What order means for each route: the earlier siblings tried before it
  // for a path both match, and which cards it gives their address to.
  private orderNotes(
    entries: RouteEntry[],
    byKey: Map<string, RouteEntry>,
    kept: Map<string, HostRoute>,
  ): Map<string, string[]> {
    let notes = new Map<string, string[]>();
    let add = (key: string, note: string) => {
      let list = notes.get(key) ?? [];
      list.push(note);
      notes.set(key, list);
    };
    let labelOf = (route: HostRoute) =>
      byKey.get(positionKey(route.position))?.label ?? '?';
    let routeList = (labels: string[]) =>
      `${labels.length === 1 ? 'route' : 'routes'} ${labels.join(', ')}`;

    // The served routes of each list, in order.
    let lists = new Map<RouteEntry | undefined, HostRoute[]>();
    for (let entry of entries) {
      let route = kept.get(entry.key);
      if (route) {
        let list = lists.get(entry.parent) ?? [];
        list.push(route);
        lists.set(entry.parent, list);
      }
    }
    for (let routes of lists.values()) {
      for (let [position, route] of routes.entries()) {
        if (!isDynamicRoute(route)) {
          continue;
        }
        let literalFirst: string[] = [];
        let triedBefore: string[] = [];
        for (let [index, other] of routes.entries()) {
          if (other === route || !patternsOverlap(route, other)) {
            continue;
          }
          if (!isDynamicRoute(other)) {
            literalFirst.push(labelOf(other));
          } else if (index < position) {
            triedBefore.push(labelOf(other));
          }
        }
        let key = positionKey(route.position);
        if (literalFirst.length > 0) {
          add(
            key,
            `A path that ${routeList(literalFirst)} also ${literalFirst.length === 1 ? 'matches goes to it' : 'match goes to them'} first: a literal segment is tried before a :name.`,
          );
        }
        if (triedBefore.length > 0) {
          add(
            key,
            `Tried after ${routeList(triedBefore)}, for a path that both match. It serves the path only when ${triedBefore.length === 1 ? 'that route finds' : 'those routes find'} no card.`,
          );
        }
      }
    }

    // The canonical route: the first route in depth-first order that
    // fits a card. A later route gives an address only to the cards the
    // earlier ones don't fit.
    let earlier: (HostCardIdRoute | HostFieldMatchRoute)[] = [];
    let infoOf = (route: HostFieldMatchRoute) =>
      loaded(this.typeReads.get(typeLookupKey(route.type)));
    let typeOf = (route: HostFieldMatchRoute) =>
      `${infoOf(route)?.displayName ?? route.type.name} cards`;
    let folderOf = (route: HostCardIdRoute) => {
      let folder = cardFolder(route.card);
      return folder ? `the cards in ${folder}` : undefined;
    };
    // Whether every card that `b` fits may also fit `a`, as far as the
    // editor can tell. A card type and a folder are not of one family: only
    // the cards of that type in that folder fit both.
    let sameFamily = (
      a: HostCardIdRoute | HostFieldMatchRoute,
      b: HostCardIdRoute | HostFieldMatchRoute,
    ) => {
      if (a.kind === 'card-id' && b.kind === 'card-id') {
        return cardPathsOverlap(a.card, b.card);
      }
      if (a.kind === 'field-match' && b.kind === 'field-match') {
        let aInfo = infoOf(a)?.info;
        let bInfo = infoOf(b)?.info;
        return (
          a.typeKey === b.typeKey ||
          !!aInfo?.types.includes(b.typeKey) ||
          !!bInfo?.types.includes(a.typeKey)
        );
      }
      return false;
    };
    let give = (labels: string[]) => (labels.length === 1 ? 'gives' : 'give');
    let visit = (routes: readonly HostRoute[]) => {
      for (let route of routes) {
        if (route.kind === 'card-id' || route.kind === 'field-match') {
          let key = positionKey(route.position);
          if (route.statusCode === 301) {
            add(
              key,
              "Alias: it answers 301 with the card's address, and serves the card only when the card has no other address.",
            );
          } else {
            let rivals = earlier.filter((other) => sameFamily(other, route));
            // The routes of the other kind fit only some of these cards: a
            // card type's cards in a folder, or a folder's cards of a type.
            let others = earlier.filter((other) => other.kind !== route.kind);
            let cards =
              route.kind === 'field-match'
                ? typeOf(route)
                : (folderOf(route) ??
                  `cards whose id fits ${route.card.source}`);
            let clauses: string[] = [];
            if (rivals.length > 0) {
              let labels = rivals.map(labelOf);
              clauses.push(
                `unless ${routeList(labels)} ${give(labels)} them one first`,
              );
            }
            if (others.length > 0) {
              let labels = others.map(labelOf);
              let some = [
                ...new Set(
                  others.map((other) =>
                    other.kind === 'field-match'
                      ? typeOf(other)
                      : (folderOf(other)?.replace(/^the cards/, 'the ones') ??
                        `the ones whose id fits ${other.card.source}`),
                  ),
                ),
              ].join(' and ');
              clauses.push(
                `except ${some}, which ${routeList(labels)} ${give(labels)} an address first`,
              );
            }
            add(
              key,
              clauses.length === 0
                ? `Gives ${cards} their address.`
                : `Gives ${cards} their address, ${clauses.join(', and ')}.`,
            );
            earlier.push(route);
          }
        }
        visit(route.routes);
      }
    };
    visit(lists.get(undefined) ?? []);
    return notes;
  }

  // The card types of this realm, for the type picker: what the realm's
  // `_types` lists, each as the code ref a route stores, with a module of
  // this realm written relative to realm.json (`./site/Post`), so the route
  // keeps working when the realm is published at another URL.
  get realmTypeOptions(): RealmTypeOption[] {
    this.loadOnce('types', () => this.loadRealmTypes());
    return this.realmTypes ?? [];
  }

  // The folders of this realm that hold card files, each with its number
  // of files, for the file path picker of a card by file path route.
  get realmFolderOptions(): RealmFolderOption[] {
    this.loadOnce('folders', () => this.loadRealmFolders());
    return this.realmFolders ?? [];
  }

  // Starts a load the first time a render asks for its list, after the
  // render, which must not write what it reads.
  private loadOnce(list: string, load: () => Promise<void>) {
    if (!this.requestedLists.has(list)) {
      this.requestedLists.add(list);
      void Promise.resolve().then(load);
    }
  }

  // The JSON of a realm endpoint, or nothing when the realm can't give it.
  private async fetchRealmJSON(
    path: string,
    accept: string,
  ): Promise<any | undefined> {
    let realmURL = this.realmURL;
    if (!realmURL) {
      return undefined;
    }
    try {
      // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
      let response = await import.meta.loader.fetch(`${realmURL.href}${path}`, {
        headers: { Accept: accept },
      });
      return response.ok ? await response.json() : undefined;
    } catch {
      return undefined;
    }
  }

  private async loadRealmFolders(): Promise<void> {
    let realm = this.realmURL?.href ?? '';
    let json = await this.fetchRealmJSON('_mtimes', SupportedMimeType.Mtimes);
    let mtimes = (json?.data?.attributes?.mtimes ?? {}) as Record<
      string,
      number
    >;
    let names = new Map<string, string[]>();
    for (let url of Object.keys(mtimes)) {
      if (!url.startsWith(realm) || !url.endsWith('.json')) {
        continue;
      }
      let path = url.slice(realm.length);
      let slash = path.lastIndexOf('/');
      if (slash <= 0) {
        continue;
      }
      let folder = decodeURIComponent(path.slice(0, slash));
      let name = decodeURIComponent(path.slice(slash + 1, -'.json'.length));
      let files = names.get(folder) ?? [];
      files.push(name);
      names.set(folder, files);
    }
    this.realmFolders = [...names.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([folder, files]) => {
        files.sort((a, b) => a.localeCompare(b));
        let shown = files.slice(0, 3).join(', ');
        let more = files.length - 3;
        return {
          folder,
          label: `${folder} (${files.length} ${files.length === 1 ? 'card' : 'cards'})`,
          names: files,
          sample: more > 0 ? `${shown} and ${more} more` : shown,
        };
      });
  }

  private async loadRealmTypes(): Promise<void> {
    let realm = this.realmURL?.href ?? '';
    let json = await this.fetchRealmJSON(
      '_types',
      SupportedMimeType.CardTypeSummary,
    );
    let summaries = (json?.data ?? []) as {
      id: string;
      attributes?: { displayName?: string; kind?: string; total?: number };
    }[];
    let options: RealmTypeOption[] = [];
    for (let summary of summaries) {
      if (summary.attributes?.kind === 'file') {
        continue;
      }
      let ref = codeRefFromInternalKey(summary.id);
      if (!ref || TYPE_PICKER_EXCLUDED_IDS.includes(summary.id)) {
        continue;
      }
      let module: string = ref.module;
      if (realm && module.startsWith(realm)) {
        module = `./${module.slice(realm.length)}`;
      }
      let total = summary.attributes?.total;
      options.push({
        value: `${module}/${ref.name}`,
        label: `${summary.attributes?.displayName ?? ref.name}${
          total != null ? ` (${total} ${total === 1 ? 'card' : 'cards'})` : ''
        }`,
      });
    }
    this.realmTypes = options;
  }
}

interface HostRoutesEditorSignature {
  Args: {
    config: {
      id?: string;
      hostRoutingRules?: RoutingRuleField[];
      policy?: string;
    };
    realmURL: URL | undefined;
    items: any;
    createRule: () => RoutingRuleField;
    context: CardContext | undefined;
  };
}

// The `hostRoutingRules` field of the realm config card, in edit format.
export class HostRoutesEditor extends GlimmerComponent<HostRoutesEditorSignature> {
  private state = new HostRoutesEditorState(() => ({
    rules: this.args.config.hostRoutingRules ?? [],
    configId: this.args.config.id,
    realmURL: this.args.realmURL,
  }));

  private guid = guidFor(this);

  @provide(HostRoutesEditorContextName)
  get routesEditor(): HostRoutesEditorState {
    return this.state;
  }

  private get allRules(): RoutingRuleField[] {
    return this.args.config.hostRoutingRules ?? [];
  }

  private get hasPolicy(): boolean {
    return Boolean(this.args.config.policy?.trim());
  }

  // The row component of each route. `@items` has one for every rule, the
  // status pages too.
  @cached
  private get routeItems(): unknown[] {
    let rules = this.allRules;
    return [...this.args.items].filter(
      (_item, index) => !statusPageOf(rules[index]),
    );
  }

  // The route list knows only the routes. The status pages are kept, after
  // the routes: their place among the rules has no meaning.
  @action private setRules(rules: RoutingRuleField[]) {
    this.args.config.hostRoutingRules = [
      ...rules,
      ...this.allRules.filter((rule) => statusPageOf(rule)),
    ];
  }

  // Names the card of a status page, or with no card removes the page. A
  // rule that names the page already keeps everything else it holds: only
  // its `card` changes. With no card, every rule that names the page goes.
  @action private setStatusPage(status: StatusPagePath, card?: string) {
    let named = this.allRules.find((rule) => statusPageOf(rule) === status);
    if (card && named) {
      named.card = card;
      return;
    }
    let rules = this.allRules.filter((rule) => statusPageOf(rule) !== status);
    if (card) {
      let rule = this.args.createRule();
      rule.path = status;
      rule.card = card;
      rules.push(rule);
    }
    this.args.config.hostRoutingRules = rules;
  }

  <template>
    <div class='host-routes-editor' data-test-host-routes-editor>
      {{#if this.state.entries.size}}
        <div class='summary' role='status' data-test-routes-summary>
          <span data-test-routes-count>
            {{this.state.entries.size}}
            {{if (eq this.state.entries.size 1) 'route' 'routes'}}
          </span>
          {{#if this.state.analysis.served}}
            <Chip @tone='success' data-test-routes-served>
              {{this.state.analysis.served}}
              served
            </Chip>
          {{/if}}
          {{#if this.state.analysis.dropped}}
            <Chip @tone='danger' data-test-routes-dropped>
              {{this.state.analysis.dropped}}
              not served
            </Chip>
          {{/if}}
          {{#if this.state.analysis.warned}}
            <Chip @tone='warning' data-test-routes-warned>
              {{this.state.analysis.warned}}
              with
              {{if (eq this.state.analysis.warned 1) 'a warning' 'warnings'}}
            </Chip>
          {{/if}}
          {{#if this.state.analysis.checking}}
            <Chip data-test-routes-checking>
              checking
              {{this.state.analysis.checking}}
            </Chip>
          {{/if}}
        </div>
      {{else}}
        <p class='empty' data-test-routes-empty>No routes yet. A route gives a
          card an address on your published site, such as /about.</p>
      {{/if}}
      <RouteList
        @items={{this.routeItems}}
        @rules={{this.state.rules}}
        @onChange={{this.setRules}}
        @createRule={{@createRule}}
        @addLabel='Add route'
      />
      {{! Status pages are part of Host Mode v2. Without it the section is
        hidden; its rules stay out of the routes and are kept on save. }}
      {{#if @context.hostModeV2}}
        <section
          class='status-pages'
          aria-labelledby='{{this.guid}}-status-pages'
          data-test-status-pages
        >
          <h3 class='status-pages-title' id='{{this.guid}}-status-pages'>Status
            pages</h3>
          {{#each STATUS_PAGES as |page|}}
            <StatusPageField
              @page={{page}}
              @rule={{this.state.statusPageRule page.status}}
              @warnings={{this.state.statusPageWarnings page.status}}
              @realmURL={{@realmURL}}
              @hasPolicy={{this.hasPolicy}}
              @context={{@context}}
              @onChange={{fn this.setStatusPage page.status}}
            />
          {{/each}}
        </section>
      {{/if}}
    </div>
    <style scoped>
      .status-pages {
        container-type: inline-size;
        display: grid;
        gap: var(--boxel-sp-xs);
        padding-top: var(--boxel-sp-sm);
        border-top: 1px solid var(--border);
      }
      .status-pages-title {
        font-size: var(--boxel-font-size-sm);
        font-weight: 600;
        color: var(--foreground);
      }
      .empty {
        font-size: var(--boxel-font-size-sm);
        color: var(--muted-foreground);
      }
      .host-routes-editor {
        display: grid;
        gap: var(--boxel-sp-sm);
      }
      .summary {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-2xs);
        font-size: var(--boxel-font-size-sm);
      }
    </style>
  </template>
}

interface StatusPageFieldSignature {
  Args: {
    page: (typeof STATUS_PAGES)[number];
    rule: RoutingRuleField | undefined;
    warnings: string[];
    realmURL: URL | undefined;
    // Whether the realm names a policy.
    hasPolicy: boolean;
    context: CardContext | undefined;
    // The id of the chosen card, relative to the realm, or nothing to
    // remove the page.
    onChange: (card?: string) => void;
  };
}

// One status page: the card the site shows with that status, chosen from
// the realm's cards with the card chooser.
class StatusPageField extends GlimmerComponent<StatusPageFieldSignature> {
  private guid = guidFor(this);

  private get cardId(): string | undefined {
    return this.args.rule?.card?.trim() || undefined;
  }

  // The card's URL: the id is relative to the realm, and the file name of
  // the card is taken as its id.
  private get cardURL(): string | undefined {
    let { realmURL } = this.args;
    if (!this.cardId || !realmURL) {
      return undefined;
    }
    try {
      return resolveRRIReference(this.cardId, realmURL).replace(/\.json$/, '');
    } catch {
      return undefined;
    }
  }

  // Read when the field first needs the card, and again when the context
  // changes: the context can come after the field does.
  @cached
  private get cardResource() {
    return this.args.context?.getCard(this, () => this.cardURL);
  }

  private get card(): CardDef | undefined {
    return this.cardURL ? this.cardResource?.card : undefined;
  }

  // The rule names a card, and the card cannot be loaded.
  private get cardMissing(): boolean {
    return Boolean(
      this.cardId &&
      !this.card &&
      (!this.cardURL || this.cardResource?.cardError),
    );
  }

  // The rule names the page and no card.
  private get cardNotNamed(): boolean {
    return Boolean(this.args.rule && !this.cardId);
  }

  // What the rule holds besides its card, by the names realm.json has for
  // them. The field shows none of it, and "Remove" removes it with the rule.
  private get otherFields(): string | undefined {
    let { rule } = this.args;
    if (!rule) {
      return undefined;
    }
    let slot = instanceSlot(rule);
    let names = [
      ...(['name', 'redirectTo', 'statusCode', 'parent'] as const).filter(
        (key) => rule[key] != null && !isBlank(rule[key]),
      ),
      ...(['type', 'where', 'match'] as const).filter((key) => {
        let value = rule[key] as object | null | undefined;
        return value != null && Object.keys(value).length > 0;
      }),
      ...(slot && slot.kind !== 'not-set' ? ['instance'] : []),
      ...((rule.routes ?? []).length > 0 ? ['routes'] : []),
    ];
    return names.length > 0 ? names.join(', ') : undefined;
  }

  // Whether a visitor who is not signed in can read the chosen card. The
  // server shows a status page's card only to a visitor who may read it. In
  // a realm with public read, that is every card. In a realm with no policy
  // it is none (`no`). In a realm with a policy it is a card the policy
  // opens to such a visitor, so the editor asks the realm for the card as
  // one, as the server does (`policy-no` when the realm refuses, `unknown`
  // when it can't be asked). The realm's info on the loaded card says
  // whether the realm has public read. The card gets that info when it
  // loads, so the answer stays as it is until the card loads again, also
  // after the realm gets public read.
  private get visitorRead():
    | 'yes'
    | 'no'
    | 'policy-no'
    | 'unknown'
    | undefined {
    let visibility = this.card?.[realmInfo]?.visibility;
    let { cardURL } = this;
    if (!visibility || !cardURL) {
      return undefined;
    }
    if (visibility === 'public') {
      return 'yes';
    }
    if (!this.args.hasPolicy) {
      return 'no';
    }
    if (!this.askedVisitorRead.has(cardURL)) {
      this.askedVisitorRead.add(cardURL);
      // After the render, which must not write what it reads.
      void waitForPromise(
        Promise.resolve().then(() => this.askVisitorRead(cardURL)),
        'host-routes-editor:visitor-read',
      );
    }
    return this.visitorReads.get(cardURL);
  }

  private askedVisitorRead = new Set<string>();
  private visitorReads = new TrackedMap<
    string,
    'yes' | 'policy-no' | 'unknown'
  >();

  // Asks the realm for the card with no session, the way a visitor who isn't
  // signed in asks. The network's own fetch sends no session, where the
  // loader's would send the editor's.
  private async askVisitorRead(cardURL: string): Promise<void> {
    let answer: 'yes' | 'policy-no' | 'unknown' = 'unknown';
    try {
      let network: VirtualNetwork | undefined =
        // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
        import.meta.loader.getVirtualNetwork();
      if (network) {
        let response = await network.fetch(cardURL, {
          headers: { Accept: SupportedMimeType.CardJson },
          credentials: 'omit',
        });
        await response.body?.cancel().catch(() => {});
        if (response.ok) {
          answer = 'yes';
        } else if ([401, 403, 404].includes(response.status)) {
          answer = 'policy-no';
        }
      }
    } catch {
      // The realm couldn't be asked.
    }
    this.visitorReads.set(cardURL, answer);
  }

  @action private choose() {
    this.chooseTask.perform();
  }

  // "Remove" is shown only while the page has a card, so it goes away with
  // the card. The focus moves to the button that is left.
  @action private remove(event: Event) {
    let field = (event.currentTarget as Element | null)?.closest(
      '[data-status-page]',
    );
    this.args.onChange();
    schedule('afterRender', () => {
      field
        ?.querySelector<HTMLButtonElement>('[data-status-page-choose]')
        ?.focus();
    });
  }

  // The same chooser a route's card has, locked to this realm: a status
  // page's card must be in the realm.
  private chooseTask = restartableTask(async () => {
    let realm = this.args.realmURL;
    let cardId = await chooseCard(
      { filter: { type: baseCardRef } },
      { consumingRealm: realm, lockConsumingRealm: realm != null },
    );
    if (!cardId || !realm) {
      return;
    }
    let paths = new RealmPaths(realm);
    if (!paths.inRealm(rri(cardId))) {
      return;
    }
    this.args.onChange(`./${paths.local(rri(cardId)).replace(/\.json$/, '')}`);
  });

  <template>
    <PermissionsConsumer as |permissions|>
      <div
        class='status-page'
        data-status-page
        data-test-status-page={{@page.status}}
      >
        <span class='form-label' id='{{this.guid}}-label'>{{@page.label}}</span>
        <div class='form-value'>
          <div
            class='card-picker'
            role='group'
            aria-labelledby='{{this.guid}}-label'
          >
            {{#if this.card}}
              <div class='card-slot' data-test-status-page-card>
                {{#let (getComponent this.card) as |Card|}}
                  <Card @format='fitted' @displayContainer={{true}} />
                {{/let}}
              </div>
            {{else if @rule}}
              <code class='card-id' data-test-status-page-card-id>
                {{if this.cardId this.cardId 'No card'}}
              </code>
            {{else if (not permissions.canWrite)}}
              <span class='none' data-test-status-page-none>Standard page</span>
            {{/if}}
            {{#if permissions.canWrite}}
              <div class='card-actions'>
                <Button
                  @tone='neutral'
                  @appearance='outlined'
                  @size='s'
                  @icon={{unless @rule PlusIcon}}
                  @busy={{this.chooseTask.isRunning}}
                  @disabled={{not @realmURL}}
                  {{on 'click' this.choose}}
                  data-status-page-choose
                  data-test-status-page-choose
                >
                  {{if @rule 'Change card' 'Choose card'}}
                </Button>
                {{#if @rule}}
                  <Button
                    @tone='neutral'
                    @appearance='plain'
                    @size='s'
                    aria-label='Remove the card of the {{@page.label}}'
                    {{on 'click' this.remove}}
                    data-test-status-page-remove
                  >
                    Remove
                  </Button>
                {{/if}}
              </div>
            {{/if}}
          </div>
          {{#each @warnings as |warning|}}
            <Alert @tone='warning' role='status' data-test-status-page-warning>
              {{warning}}
            </Alert>
          {{else}}
            {{#if this.cardMissing}}
              <Alert
                @tone='warning'
                role='status'
                data-test-status-page-missing
              >
                This card can’t be loaded, so visitors see the standard page.
                Choose another card.
              </Alert>
            {{else if this.cardNotNamed}}
              <Alert
                @tone='warning'
                role='status'
                data-test-status-page-no-card
              >
                This page has no card, so visitors see the standard page. Choose
                a card.
              </Alert>
            {{else if (eq this.visitorRead 'no')}}
              <Alert
                @tone='warning'
                role='status'
                data-test-status-page-not-public='no'
              >
                Visitors who aren’t signed in can’t see this card, because this
                workspace isn’t public. They see the standard page. To show this
                card, make the workspace public, or add a policy that lets them
                read it.
              </Alert>
            {{else if (eq this.visitorRead 'policy-no')}}
              <Alert
                @tone='warning'
                role='status'
                data-test-status-page-not-public='policy-no'
              >
                Visitors who aren’t signed in can’t see this card, because the
                workspace’s policy doesn’t let them read it. They see the
                standard page. To show this card, change the policy to let them
                read it, or make the workspace public.
              </Alert>
            {{else if (eq this.visitorRead 'unknown')}}
              <Alert
                @tone='warning'
                role='status'
                data-test-status-page-not-public='unknown'
              >
                This workspace isn’t public, and we couldn’t check whether its
                policy lets visitors who aren’t signed in read this card. If it
                doesn’t, they see the standard page.
              </Alert>
            {{/if}}
          {{/each}}
          {{#if this.otherFields}}
            <Alert
              @tone='warning'
              role='status'
              data-test-status-page-other-fields
            >
              In realm.json, this rule also sets
              {{this.otherFields}}. The site uses only the card, and “Remove”
              removes the whole rule.
            </Alert>
          {{/if}}
          <span class='hint' data-test-status-page-hint>{{@page.hint}}</span>
        </div>
      </div>
    </PermissionsConsumer>
    <style scoped>
      .status-page {
        display: grid;
        grid-template-columns: 8.5rem minmax(0, 1fr);
        gap: var(--boxel-sp-2xs) var(--boxel-sp-sm);
        align-items: start;
        min-width: 0;
      }
      .form-label {
        font-size: var(--boxel-font-size-sm);
        font-weight: 600;
        color: var(--foreground);
        padding-top: var(--boxel-sp-2xs);
      }
      .form-value {
        display: grid;
        gap: var(--boxel-sp-5xs);
        min-width: 0;
      }
      .card-picker {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xs);
        min-width: 0;
      }
      .card-slot {
        flex: 1 1 16rem;
        min-width: 0;
        height: 4rem;
        container-type: size;
      }
      .card-actions {
        display: flex;
        gap: var(--boxel-sp-2xs);
      }
      .card-id {
        font-family: var(--font-mono);
        font-size: var(--boxel-font-size-sm);
        min-width: 0;
        overflow-wrap: break-word;
      }
      .none,
      .hint {
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
        color: var(--muted-foreground);
      }
      .none {
        padding-top: var(--boxel-sp-2xs);
      }
      @container (max-width: 34rem) {
        .status-page {
          grid-template-columns: minmax(0, 1fr);
        }
      }
    </style>
  </template>
}

// Routes that "Add route" opened and that are not in the list yet.
const newRules = new WeakSet<RoutingRuleField>();
// The route each new child route will be added under.
const newRuleParents = new WeakMap<RoutingRuleField, RoutingRuleField>();

// The state of a fixed card route's link to its card.
function instanceSlot(rule: RoutingRuleField) {
  return getRelationshipMembershipState(rule as unknown as CardDef, 'instance')
    .membership?.[0];
}

// Whether a fixed card route has a card, or a link to one that is missing.
function hasCardLink(rule: RoutingRuleField): boolean {
  let slot = instanceSlot(rule);
  return Boolean(
    slot &&
    slot.kind !== 'not-set' &&
    (slot.reference || slot.kind === 'not-found' || slot.kind === 'error'),
  );
}

// Whether a dynamic child route must name its link to its parent route:
// the server finds the link by itself only from the two card types, and a
// card by file path route, on either side, has none. A card path that uses
// a :name of the parent's address finds the card without a link.
function parentLinkMustBeNamed(
  rule: RoutingRuleField,
  kind: RouteKind,
  parent: RouteEntry | undefined,
): boolean {
  if (!isDynamicCardKind(kind) || !isDynamicCardKind(parent?.kind)) {
    return false;
  }
  if (kind === 'card-id') {
    let parentNames = pathParamNames(parent!.fullPath);
    let cardNames = parsedCardPath(rule.card)?.paramNames ?? [];
    return !cardNames.some((name) => parentNames.includes(name));
  }
  return parent!.kind === 'card-id';
}

// The validator's message for a parent link that has to be named, in the
// words of the form.
const NAME_PARENT_LINK =
  'Choose the parent link: the link field that connects this route’s card to its parent route’s card. A card by file path route has no card type, so the link can’t be found by itself.';

// Whether a route links a card that could not be loaded: one that no
// longer exists, or one whose file has an error.
function cardLinkMissing(rule: RoutingRuleField): boolean {
  let slot = instanceSlot(rule);
  return slot?.kind === 'not-found' || slot?.kind === 'error';
}

// One sentence of the steps still to do, such as "Choose a card type, and
// add a card value to the address.", or nothing when none are left.
function stepsToDo(...steps: (string | false)[]): string | undefined {
  let text = steps.filter(Boolean).join(', and ');
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}.` : undefined;
}

// What a route still needs before it can be saved, or undefined when it
// has what its route type needs. A picked route type that is not saved yet
// counts only the values entered for it.
function missingTarget(rule: RoutingRuleField): string | undefined {
  let draft = draftsFor(rule);
  let saved = draft.kind === undefined;
  let kind = draft.kind ?? routeKind(rule);
  let segments = draft.segments;
  let missing: string | undefined;
  // A name that another route has is kept out of the route (see
  // `setName`): a new route isn't saved without the name its form shows.
  if (draft.name !== undefined) {
    return 'Choose another route name.';
  }
  switch (kind) {
    case 'card':
    case 'redirect': {
      if (draft.path !== undefined) {
        return 'Fix the address.';
      }
      // A route that "Add route" opened has no address until one is typed.
      let noAddress = isBlank(rule.path);
      missing =
        kind === 'card'
          ? saved && hasCardLink(rule)
            ? undefined
            : 'Choose a card.'
          : !isBlank(draft.redirectTo)
            ? 'Fix where to send visitors.'
            : saved && !isBlank(rule.redirectTo)
              ? undefined
              : 'Enter where to send visitors.';
      if (noAddress) {
        let address =
          kind === 'redirect' ? 'Enter the old address.' : 'Enter an address.';
        return missing ? `${address} ${missing}` : address;
      }
      return missing;
    }
    case 'card-id': {
      let hasPath = saved && !isBlank(rule.card);
      let hasFolder = hasPath || Boolean(draft.cardFolder);
      let hasFileName = hasPath || Boolean(draft.cardParam);
      missing = stepsToDo(
        !hasFolder && 'choose where the cards are',
        !hasFileName && 'add the file name to the address',
      );
      break;
    }
    case 'field-match': {
      let hasType = namesType(saved ? rule.type : draft.pendingType);
      let hasField = segments
        ? segments.some((s) => s.isValue && s.field)
        : saved && Object.keys(rule.match ?? {}).length > 0;
      missing = stepsToDo(
        !hasType && 'choose a card type',
        !hasField && 'add a card value to the address',
      );
      break;
    }
  }
  if (!missing && segments && !segmentsComplete(segments)) {
    if (!segments.some((s) => s.isValue)) {
      return kind === 'card-id'
        ? 'Add the file name to the address.'
        : 'Add a card value to the address.';
    }
    return 'Fill in every part of the address.';
  }
  if (!missing && kind === 'field-match') {
    let filterProblem = filterDraftProblem(draft);
    if (filterProblem) {
      return filterProblem;
    }
    // A card type picked for a saved route stays in the form only while
    // the address or the filter does not fit it (see `maybeApplyType`).
    if (saved && draft.pendingType) {
      return 'Choose fields of the new card type.';
    }
  }
  return missing;
}

interface RouteListSignature {
  Args: {
    items: any;
    rules: RoutingRuleField[];
    onChange: (rules: RoutingRuleField[]) => void;
    createRule: () => RoutingRuleField;
    addLabel: string;
    isChildList?: boolean;
    // Whether the add button shows. A closed parent route hides it.
    canAdd?: boolean;
  };
}

// One level of the route tree: its routes in order, each with buttons to
// move it up or down within the level or remove it, and a button to add one.
class RouteList extends GlimmerComponent<RouteListSignature> {
  @consume(HostRoutesEditorContextName)
  declare routesEditor: HostRoutesEditorState | undefined;

  private get canAdd(): boolean {
    return this.args.canAdd !== false;
  }

  private get lastIndex(): number {
    return (this.args.rules?.length ?? 0) - 1;
  }

  // The route at `index` as its row's buttons name it, by the number it
  // shows ("route 1.2"), so a screen reader's list of controls or a voice
  // command can tell one route's buttons from another's.
  private routeName = (index: number): string => {
    let rule = this.args.rules?.[index];
    let label = rule ? this.routesEditor?.entryFor(rule)?.label : undefined;
    return `route ${label ?? index + 1}`;
  };

  @action private move(index: number, by: number, event?: Event) {
    let rules = [...(this.args.rules ?? [])];
    let to = index + by;
    if (to < 0 || to >= rules.length) {
      return;
    }
    [rules[index], rules[to]] = [rules[to]!, rules[index]!];
    this.args.onChange(rules);
    // The moved route keeps the focus, so the same key moves it again
    // rather than the route that took its place.
    let list = (event?.currentTarget as Element | null)?.closest('ol');
    let direction = by < 0 ? 'up' : 'down';
    schedule('afterRender', () => {
      let item = list?.children[to];
      let button =
        item?.querySelector<HTMLButtonElement>(
          `[data-route-move='${direction}']:not(:disabled)`,
        ) ??
        item?.querySelector<HTMLButtonElement>(
          '[data-route-move]:not(:disabled)',
        );
      button?.focus();
    });
  }

  @action private remove(index: number) {
    let rules = (this.args.rules ?? []).filter((_rule, at) => at !== index);
    this.args.onChange(rules);
  }

  // A route that "Add route" opened. It is not in the list, so nothing is
  // saved, until it has what its route type needs and the author adds it.
  @tracked private newRule: RoutingRuleField | undefined;

  private get NewRuleEditor() {
    return this.newRule ? getComponent(this.newRule) : undefined;
  }

  // What the new route needs before it can be saved. A route that would
  // not be served is not saved either: the form says why.
  @cached
  private get newRuleMissing(): string | undefined {
    let rule = this.newRule;
    if (!rule) {
      return undefined;
    }
    let missing = missingTarget(rule);
    if (missing) {
      return missing;
    }
    let status = this.routesEditor?.previewStatus(
      rule,
      newRuleParents.get(rule),
    );
    return status?.state === 'dropped'
      ? 'This route would not be served. Fix the problem above.'
      : undefined;
  }

  @action private add() {
    let rule = this.args.createRule();
    // A new route doesn't start with an address that another route of this
    // level already has, such as a second "/".
    let taken = (this.args.rules ?? []).some(
      (other) =>
        normalizeRoutingPath(other.path ?? '/') ===
        normalizeRoutingPath(rule.path ?? '/'),
    );
    if (taken) {
      (rule as { path?: string }).path = undefined;
    }
    newRules.add(rule);
    this.newRule = rule;
  }

  @action private saveNewRule() {
    let rule = this.newRule;
    if (!rule || this.newRuleMissing) {
      return;
    }
    this.newRule = undefined;
    newRules.delete(rule);
    let rules = [...(this.args.rules ?? []), rule];
    this.args.onChange(rules);
  }

  @action private cancelNewRule() {
    if (this.newRule) {
      newRules.delete(this.newRule);
    }
    this.newRule = undefined;
  }

  <template>
    <PermissionsConsumer as |permissions|>
      <div class='route-list'>
        {{#if @rules.length}}
          <ol class='routes' data-test-route-list>
            {{#each @items as |Item index|}}
              <li class='route-item' data-test-route-item={{index}}>
                <div class='route-slot'>
                  <Item @format='edit' />
                </div>
                {{#if permissions.canWrite}}
                  <div class='controls'>
                    <IconButton
                      @label='Move {{this.routeName index}} up'
                      @icon={{ArrowUpIcon}}
                      @appearance='plain'
                      @size='s'
                      @disabled={{eq index 0}}
                      {{on 'click' (fn this.move index -1)}}
                      data-route-move='up'
                      data-test-move-route-up={{index}}
                    />
                    <IconButton
                      @label='Move {{this.routeName index}} down'
                      @icon={{ArrowDownIcon}}
                      @appearance='plain'
                      @size='s'
                      @disabled={{eq index this.lastIndex}}
                      {{on 'click' (fn this.move index 1)}}
                      data-route-move='down'
                      data-test-move-route-down={{index}}
                    />
                    <IconButton
                      @label='Remove {{this.routeName index}}'
                      @icon={{TrashIcon}}
                      @appearance='plain'
                      @size='s'
                      {{on 'click' (fn this.remove index)}}
                      data-test-remove-route={{index}}
                    />
                  </div>
                {{/if}}
              </li>
            {{/each}}
          </ol>
        {{/if}}
        {{#if this.NewRuleEditor}}
          <div class='new-route' data-test-new-route>
            <this.NewRuleEditor @format='edit' />
            <div class='new-route-actions'>
              <Button
                @tone='primary'
                @appearance='accent'
                @size='s'
                @disabled={{if this.newRuleMissing true false}}
                {{on 'click' this.saveNewRule}}
                data-test-new-route-save
              >
                Save route
              </Button>
              <Button
                @tone='neutral'
                @appearance='plain'
                @size='s'
                {{on 'click' this.cancelNewRule}}
                data-test-new-route-cancel
              >
                Cancel
              </Button>
              {{#if this.newRuleMissing}}
                <span class='new-route-hint' data-test-new-route-missing>
                  {{this.newRuleMissing}}
                </span>
              {{/if}}
            </div>
          </div>
        {{else if (and permissions.canWrite this.canAdd)}}
          {{! The top level's button is styled like the realm config's other
              section actions, such as "New automation"; a child list's
              button is a quieter, outlined one. }}
          <Button
            @tone={{if @isChildList 'neutral' 'primary'}}
            @appearance={{if @isChildList 'outlined' 'accent'}}
            @size='s'
            @icon={{PlusIcon}}
            {{on 'click' this.add}}
            data-test-add-route
          >
            {{@addLabel}}
          </Button>
        {{/if}}
      </div>
    </PermissionsConsumer>
    <style scoped>
      /* One column for the routes and one for their buttons, shared by
         every row, so a route that "Add route" opened is as wide as the
         saved routes and its form has the same layout. */
      .route-list {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: var(--boxel-sp-xs) var(--boxel-sp-2xs);
        justify-items: start;
      }
      .route-list > * {
        grid-column: 1;
      }
      .route-list > .routes {
        grid-column: 1 / -1;
        list-style: none;
        margin: 0;
        padding: 0;
        display: grid;
        grid-template-columns: subgrid;
        row-gap: var(--boxel-sp-xs);
        width: 100%;
      }
      .route-item {
        grid-column: 1 / -1;
        display: grid;
        grid-template-columns: subgrid;
        align-items: start;
      }
      .controls {
        display: flex;
        gap: var(--boxel-sp-5xs);
        padding-top: var(--boxel-sp-5xs);
      }
      .route-slot {
        min-width: 0;
      }
      .route-slot:only-child {
        grid-column: 1 / -1;
      }
      .new-route {
        display: grid;
        gap: var(--boxel-sp-xs);
        width: 100%;
      }
      .new-route-actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xs);
      }
      .new-route-hint {
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
        color: var(--muted-foreground);
      }
    </style>
  </template>
}

// A card id as the file it names: `./Post/hello` is `Post/hello.json`. A
// full URL is kept as it is.
function cardFileName(cardId: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(cardId)) {
    return cardId;
  }
  let path = cardId.replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  return path.endsWith('.json') ? path : `${path}.json`;
}

const isPlainObject = (value: unknown): value is Record<string, any> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// The text of a `where` filter as an object, or undefined when it is blank
// or does not parse to one.
function parseWhere(text: string | undefined): Record<string, any> | undefined {
  let trimmed = (text ?? '').trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    let parsed = JSON.parse(trimmed);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// Whether a filter's text is no filter: blank, or `{}`, which the server
// also reads as no filter.
function isNoFilter(text: string | undefined): boolean {
  let parsed = parseWhere(text);
  return !(text ?? '').trim() || (!!parsed && Object.keys(parsed).length === 0);
}

// Why the filter in the form cannot be saved with the route, if it cannot:
// a condition row is not filled in, or the JSON is not a filter the server
// serves the route with. Empty JSON, or `{}`, is no filter.
function filterDraftProblem(draft: RouteDrafts): string | undefined {
  if (draft.conditions && !draft.conditions.every(conditionComplete)) {
    return 'Fill in every condition of the filter, or remove it.';
  }
  if (!isNoFilter(draft.where) && !usableWhere(draft.where)) {
    return 'Fix the filter, or clear it.';
  }
  return undefined;
}

// A filter as JSON that the route can be saved with: one that parses, has a
// condition, and that the server would not drop the route for.
function usableWhere(
  text: string | undefined,
): Record<string, any> | undefined {
  let parsed = parseWhere(text);
  return parsed && !isNoFilter(text) && !hostRouteWhereProblem(parsed)
    ? parsed
    : undefined;
}

// What a filter compares a field with, from the field's class.
type FilterValueKind = 'text' | 'number' | 'boolean';

function filterValueKind(card: typeof BaseDef): FilterValueKind {
  for (
    let current: typeof BaseDef | undefined = card;
    current;
    current = getAncestor(current) as typeof BaseDef | undefined
  ) {
    if (current === (BooleanField as unknown)) {
      return 'boolean';
    }
    if (current === (NumberField as unknown)) {
      return 'number';
    }
  }
  return 'text';
}

// One condition of a card by field value route's filter: a field of the
// card is, or is not, a value. The value is kept as the author typed it,
// and is written as the field's kind of value.
interface FilterCondition {
  field: string;
  negate: boolean;
  value: string;
}

// The conditions a filter has, or undefined when the filter has a part
// the condition rows can't show, such as `any` or `range`.
function conditionsFromWhere(
  where: Record<string, unknown> | undefined,
): FilterCondition[] | undefined {
  if (!where || Object.keys(where).length === 0) {
    return [];
  }
  let keys = Object.keys(where);
  let parts =
    keys.length === 1 && keys[0] === 'every' && Array.isArray(where.every)
      ? (where.every as unknown[])
      : [where];
  let conditions: FilterCondition[] = [];
  for (let part of parts) {
    let negate = false;
    let inner: unknown = part;
    if (isPlainObject(part) && Object.keys(part).join() === 'not') {
      negate = true;
      inner = part.not;
    }
    if (
      !isPlainObject(inner) ||
      Object.keys(inner).join() !== 'eq' ||
      !isPlainObject(inner.eq)
    ) {
      return undefined;
    }
    let entries = Object.entries(inner.eq);
    if (entries.length === 0 || (negate && entries.length !== 1)) {
      return undefined;
    }
    for (let [field, value] of entries) {
      if (!['string', 'number', 'boolean'].includes(typeof value)) {
        return undefined;
      }
      conditions.push({ field, negate, value: String(value) });
    }
  }
  return conditions;
}

function conditionComplete(condition: FilterCondition): boolean {
  return condition.field !== '' && condition.value.trim() !== '';
}

// Whether a card type has the field that a dotted path starts with.
function typeHasTopField(info: HostRouteTypeInfo, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(
    info.fields,
    field.split('.')[0]!,
  );
}

// The fields a filter tests. A part that names its own card type (`on`)
// tests the fields of that type, so they are not counted.
function whereFields(where: unknown): string[] {
  if (!isPlainObject(where) || 'on' in where) {
    return [];
  }
  return Object.entries(where).flatMap(([key, value]) =>
    key === 'every' || key === 'any'
      ? (Array.isArray(value) ? value : []).flatMap(whereFields)
      : key === 'not'
        ? whereFields(value)
        : isPlainObject(value)
          ? Object.keys(value)
          : [],
  );
}

// The filter the conditions make. Every condition must hold.
function whereFromConditions(
  conditions: FilterCondition[],
  kinds: Record<string, FilterValueKind>,
): Record<string, unknown> | undefined {
  let parts = conditions.map((condition) => {
    let text = condition.value.trim();
    let kind = kinds[condition.field] ?? 'text';
    let value =
      kind === 'boolean'
        ? text === 'true'
        : kind === 'number' && Number.isFinite(Number(text))
          ? Number(text)
          : text;
    let eq = { eq: { [condition.field]: value } };
    return condition.negate ? { not: eq } : eq;
  });
  if (parts.length === 0) {
    return undefined;
  }
  return parts.length === 1 ? parts[0] : { every: parts };
}

// One part of a dynamic route's address: fixed text, or a card value that
// a `:name` holds. For a card by field value route, the value is a field
// of the card; for a card by file path route, it is the card's file name.
interface AddressSegment {
  isValue: boolean;
  text: string;
  param?: string;
  field?: string;
}

// Whether an address can be saved: every part is filled in, and it has a
// card value, without which a route of many cards shows none of them.
function segmentsComplete(segments: AddressSegment[]): boolean {
  return (
    segments.some((s) => s.isValue && s.param) &&
    segments.every((s) => (s.isValue ? Boolean(s.param) : s.text.trim() !== ''))
  );
}

// The choice a card by file path route's card value has.
const FILE_NAME = '\u0000file-name';

// What the author has entered that the route can't hold yet: a filter
// condition with no value, `where` JSON that doesn't parse, an address
// part that is empty. Kept by the route, so a reorder that hands a route
// editor another route never shows one route's draft on another.
class RouteDrafts {
  // The filter as JSON text, for a filter the condition rows can't show.
  @tracked where: string | undefined;
  // The filter's conditions while one is not filled in, or while the
  // route type is not saved yet.
  @tracked conditions: FilterCondition[] | undefined;
  // Whether the author chose to write the filter as JSON.
  @tracked whereAsJson: boolean | undefined;
  // A route type the author picked but has not filled in yet. The route is
  // saved with it only when its first value is entered, so a click on a
  // type never saves a route with a blank value, or drops the settings of
  // the type it has.
  @tracked kind: RouteKind | undefined;
  // The folder or the :name picked for a card file path before the other
  // half is picked. The path is saved when it has both.
  @tracked cardFolder: string | undefined;
  @tracked cardParam: string | undefined;
  // The address parts while one is still empty (fixed text not typed yet,
  // or a card value not picked yet). The path is saved when every part is
  // filled in.
  @tracked segments: AddressSegment[] | undefined;
  // The card type picked while the route type is not saved yet, or, for a
  // saved card by field value route, while the address or the filter uses
  // a field that the picked type does not have.
  @tracked pendingType: ResolvedCodeRef | undefined;
  // The redirect type or the old-address choice made while the route type
  // is not saved yet. Saved with the type.
  @tracked statusCode: number | undefined;
  // Whether the author opened the route's form.
  @tracked open: boolean | undefined;
  // The redirect target field while it is empty or wrong, which is never
  // saved.
  @tracked redirectTo: string | undefined;
  // The address field while it is not a valid address, which is never
  // saved.
  @tracked path: string | undefined;
  // A valid address typed while the route type is not saved yet. Saved
  // with the type (see `applyKind`), so the route keeps serving its old
  // address until then.
  @tracked pendingPath: string | undefined;
  // Why the last value entered was not saved: saving it would stop the
  // server serving this route, or a route under it (see `stopsServing`).
  @tracked refused: string | undefined;
  // The name field while another route has that name, which is never
  // saved.
  @tracked name: string | undefined;
}

// The text fields whose value is kept in the form while it can't be saved.
type DraftText = 'path' | 'redirectTo' | 'name';

const drafts = new WeakMap<RoutingRuleField, RouteDrafts>();

function draftsFor(rule: RoutingRuleField): RouteDrafts {
  let found = drafts.get(rule);
  if (!found) {
    found = new RouteDrafts();
    drafts.set(rule, found);
  }
  return found;
}

// The edit template of one route (`RoutingRuleField`).
export class RoutingRuleEditor extends Component<typeof RoutingRuleField> {
  @consume(HostRoutesEditorContextName)
  declare routesEditor: HostRoutesEditorState | undefined;

  private guid = guidFor(this);

  private get bodyId(): string {
    return `${this.guid}-body`;
  }

  private kindOptions: { value: RouteKind; label: string }[] = [
    { value: 'card', label: KIND_LABELS.card },
    { value: 'redirect', label: KIND_LABELS.redirect },
    { value: 'card-id', label: KIND_LABELS['card-id'] },
    { value: 'field-match', label: KIND_LABELS['field-match'] },
  ];

  private statusCodeOptions: SelectOption[] = REDIRECT_STATUS_CODES.map(
    (code) => ({
      value: String(code),
      label: code === 301 ? 'Permanent (301)' : 'Temporary (302)',
    }),
  );

  private negateOptions: SelectOption[] = [
    { value: 'false', label: 'is' },
    { value: 'true', label: 'is not' },
  ];

  private booleanOptions: SelectOption[] = [
    { value: 'true', label: 'Yes' },
    { value: 'false', label: 'No' },
  ];

  // Bound rather than written inline: the template linter reads braces in
  // template text as markup.
  // It uses the route's own name once it has one.
  private get nameExample(): string {
    let name = this.nameValue.trim() || 'home';
    return `{{hrefTo card route='${name}'}}`;
  }

  @consume(CardContextName) declare cardContext: CardContext | undefined;

  private get rule(): RoutingRuleField {
    return this.args.model as RoutingRuleField;
  }

  // Inputs are disabled only where the card says it can't be edited.
  private get readOnly(): boolean {
    return this.args.canEdit === false;
  }

  private get entry(): RouteEntry | undefined {
    return this.routesEditor?.entryFor(this.rule);
  }

  // A new route is judged as if it were added, so a problem shows before
  // the author saves it. Until it has what its route type needs, it is not
  // judged: the save button says what is missing.
  @cached
  private get status(): RouteStatus | undefined {
    if (this.isNew) {
      return missingTarget(this.rule)
        ? undefined
        : this.routesEditor?.previewStatus(
            this.rule,
            newRuleParents.get(this.rule),
          );
    }
    return this.routesEditor?.statusFor(this.rule);
  }

  // The route type the form shows: the one the author picked, or else the
  // one the route is saved with.
  get kind(): RouteKind {
    return draftsFor(this.rule).kind ?? this.savedKind;
  }

  private get savedKind(): RouteKind {
    return routeKind(this.rule);
  }

  private get refused(): string | undefined {
    return draftsFor(this.rule).refused;
  }

  private get isKindPending(): boolean {
    return this.kind !== this.savedKind;
  }

  // What a saved route switched to another type still is on the site,
  // until the new type has what it needs.
  private get keptKindNote(): string | undefined {
    if (this.isNew || !this.isKindPending) {
      return undefined;
    }
    let saved = {
      card: 'a one-card route',
      redirect: 'a redirect',
      'card-id': 'a card by file path route',
      'field-match': 'a card by field value route',
    }[this.savedKind];
    // A target that is typed and good waits for the author to leave the
    // field (see `setRedirectTo`).
    let target = draftsFor(this.rule).redirectTo;
    let todo =
      this.kind === 'redirect' &&
      !isBlank(target) &&
      !this.redirectProblem(target)
        ? 'Press Enter or leave the field to save the redirect.'
        : missingTarget(this.rule);
    return `${todo ?? ''} Until then, the route stays ${saved}.`.trim();
  }

  // A card type picked for a card by field value route that is not saved
  // yet: the address or the filter does not fit it (see `maybeApplyType`).
  private get isTypePending(): boolean {
    return (
      !this.isKindPending && draftsFor(this.rule).pendingType !== undefined
    );
  }

  // What a saved route with another card type picked still shows on the
  // site. A new route's save button says what is missing.
  private get keptTypeNote(): string | undefined {
    let state = this.typeState;
    if (this.isNew || !this.isTypePending || state === 'checking') {
      return undefined;
    }
    let picked = this.typeName(this.shownType);
    let kept = namesType(this.rule.type)
      ? `the route keeps showing ${this.typeName(this.rule.type)} cards`
      : 'the card type is not saved';
    return state === 'unreadable'
      ? `The card type ${picked} can’t be read. Until it can, ${kept}.`
      : `Until the address and the filter use fields of ${picked}, ${kept}.`;
  }

  private get kindLabel(): string {
    return KIND_LABELS[this.kind];
  }

  private get kindDescription(): string {
    return KIND_DESCRIPTIONS[this.kind];
  }

  private get pathHelp(): string {
    if (this.kind === 'redirect') {
      return 'The old address, such as /old-page. A :name part, such as :id in /p/:id, matches any value, and the new address can use it.';
    }
    return 'The address of this page on your published site, such as /about.';
  }

  // A route that is not in the list yet: "Add route" opened it.
  private get isNew(): boolean {
    return newRules.has(this.rule);
  }

  private get parentEntry(): RouteEntry | undefined {
    if (this.entry) {
      return this.entry.parent;
    }
    let parent = newRuleParents.get(this.rule);
    return parent ? this.routesEditor?.entryFor(parent) : undefined;
  }

  private get parentFullPath(): string {
    return this.parentEntry?.fullPath ?? '/';
  }

  private get fullPath(): string {
    return (
      this.entry?.fullPath ??
      joinRoutingPaths(this.parentFullPath, this.rule.path ?? '/')
    );
  }

  // A route that "Add route" opened has no address until one is typed.
  private get hasAddress(): boolean {
    return !isBlank(this.rule.path);
  }

  // A new top-level route with no address is titled "New route".
  private get showsFullPath(): boolean {
    return this.hasAddress || Boolean(this.parentEntry);
  }

  // A new child route with no address yet shows the parent's address that
  // it continues: `/c/:category/…`.
  private get fullPathParts(): { text: string; isParam: boolean }[] {
    let parts: { text: string; isParam: boolean }[] = [];
    let segments = this.fullPath.split('/').filter(Boolean);
    for (let segment of segments) {
      parts.push({ text: '/', isParam: false });
      parts.push({ text: segment, isParam: segment.startsWith(':') });
    }
    if (!this.hasAddress) {
      parts.push({ text: '/…', isParam: false });
    } else if (parts.length === 0) {
      parts.push({ text: '/', isParam: false });
    }
    return parts;
  }

  // The parent's full path, which a child's own path continues.
  private get pathPrefix(): string {
    let parent = this.parentFullPath;
    return parent === '/' ? '/' : `${parent}/`;
  }

  // While a picked route type is not saved, the status and warnings of the
  // saved route are about another type, so they are not shown.
  private get statusState(): RouteStatus['state'] | undefined {
    return this.isKindPending ? undefined : this.status?.state;
  }

  // A route that is not saved yet is not served: its status says what it
  // will be once saved.
  private get statusLabel(): string | undefined {
    switch (this.statusState) {
      case 'served':
        return this.isNew ? 'Ready to save' : 'Served';
      case 'warned':
        return this.isNew
          ? 'Ready to save, with a warning'
          : 'Served, with a warning';
      case 'dropped':
        return this.isNew ? 'Would not be served' : 'Not served';
      case 'checking':
        return 'Checking';
      default:
        return undefined;
    }
  }

  // The status chip's tone, the same tones API Keys and Automations give
  // their state chips. Checking is neutral.
  private get statusTone(): 'success' | 'warning' | 'danger' | undefined {
    switch (this.statusState) {
      case 'served':
        return 'success';
      case 'warned':
        return 'warning';
      case 'dropped':
        return 'danger';
      default:
        return undefined;
    }
  }

  private get notes(): string[] {
    return this.isKindPending ? [] : (this.status?.notes ?? []);
  }

  // The warnings validation gives this route, less a path warning the path
  // input already shows.
  private get routeWarnings(): HostRouteWarning[] {
    if (this.isKindPending) {
      return [];
    }
    let warnings = this.status?.warnings ?? [];
    if (this.pathWarning) {
      warnings = warnings.filter((w) => w.code !== 'invalid-path');
    }
    // Some of the validator's words are about the keys of realm.json. Here
    // they are said in the words of the form.
    let match = this.rule.match;
    let noMatch = !match || Object.keys(match).length === 0;
    warnings = warnings.map((w) => {
      let message: string | undefined;
      if (w.code === 'invalid-match' && noMatch) {
        message =
          'The address has no card value, so the route can’t find a card. Add a card value to the address.';
      } else if (w.code === 'invalid-path' && this.rule.path == null) {
        message = 'This route has no address. Enter one.';
      } else if (w.code === 'duplicate-path') {
        message = `Another route already uses the address ${this.fullPath}. Only the first one is served. Change one of the two addresses.`;
      } else if (w.code === 'missing-form') {
        message = missingTarget(this.rule) ?? w.message;
      }
      return message ? { ...w, message } : w;
    });
    return warnings;
  }

  // Whether the form of the route is open. A saved route shows only its
  // summary line until the author opens it; a new route is always open.
  private get isOpen(): boolean {
    return this.isNew || (draftsFor(this.rule).open ?? false);
  }

  @action toggleOpen() {
    draftsFor(this.rule).open = !this.isOpen;
  }

  // What the route shows, in a few words, for the summary line.
  private get summary(): string {
    switch (this.kind) {
      case 'card': {
        let slot = instanceSlot(this.rule);
        if (slot?.kind === 'present') {
          return `Shows ${slot.value.cardTitle ?? cardFileName(slot.reference)}`;
        }
        if (slot?.kind === 'not-loaded') {
          // Reading the link loads its card, so a closed route, which shows
          // no card, also finds out whether its card still exists.
          void this.rule.instance;
          return `Shows ${cardFileName(slot.reference)}`;
        }
        return this.cardIsMissing ? 'Card not found' : 'No card';
      }
      case 'redirect':
        return this.rule.redirectTo
          ? `To ${this.rule.redirectTo}${this.isAlias ? ' (permanent)' : ''}`
          : 'No target';
      case 'card-id': {
        let parts = this.cardPathParts;
        return parts
          ? `Cards in ${parts.folder}`
          : this.rule.card
            ? `Cards at ${this.rule.card}`
            : 'No cards chosen';
      }
      case 'field-match': {
        // A card type that is not saved yet (`isTypePending`) is not what
        // the route shows.
        let type = this.isKindPending ? this.shownType : this.rule.type;
        if (!namesType(type)) {
          return 'No card type';
        }
        let name = this.typeName(type);
        let fields = this.matchRows.map((r) => r.field).filter(Boolean);
        return `${name} cards${fields.length ? ` by ${fields.join(' and ')}` : ''}${
          Object.keys(this.rule.where ?? {}).length ? ', filtered' : ''
        }`;
      }
    }
  }

  // The first problem of a closed route, shown under its summary line.
  private get closedProblem(): string | undefined {
    if (this.isOpen) {
      return undefined;
    }
    return (
      this.pathWarning ?? this.redirectWarning ?? this.routeWarnings[0]?.message
    );
  }

  // A fixed card route whose card can't be found.
  private get cardIsMissing(): boolean {
    return this.kind === 'card' && cardLinkMissing(this.rule);
  }

  // Whether the path is read as a pattern with `:name` segments. A top-level
  // fixed route or redirect keeps the path rules it always had, unless it is
  // a redirect whose target uses a `:name` too.
  private isPatternPath(path = this.rule.path): boolean {
    if (this.parentEntry || isDynamicCardKind(this.kind)) {
      return true;
    }
    return (
      this.kind === 'redirect' &&
      pathParamNames(path).length > 0 &&
      redirectTargetHasParam(this.rule.redirectTo)
    );
  }

  // While the route type is not saved yet, only an address the author
  // typed is checked: the saved one was written for the saved type.
  get pathWarning(): string | undefined {
    if (this.isKindPending && draftsFor(this.rule).path === undefined) {
      return undefined;
    }
    return this.pathProblem(this.shownPath);
  }

  // The address in the field: the one typed, while it is not valid or the
  // route type is not saved yet, or else the saved one.
  private get shownPath(): string | undefined {
    let draft = draftsFor(this.rule);
    return draft.path ?? draft.pendingPath ?? this.rule.path;
  }

  // A text field shows the value typed while it can't be saved, or else
  // the saved one.
  private shown(key: DraftText): string | undefined {
    return draftsFor(this.rule)[key] ?? this.rule[key];
  }

  // Saves a typed value, or, when it is `rejected`, keeps it in the form
  // only, so the route keeps its last value.
  // `save` returns false when it does not save either (see `saveChange`).
  private keepOrSave(
    key: DraftText,
    value: string,
    rejected: boolean,
    save: () => boolean | void,
  ) {
    let draft = draftsFor(this.rule);
    if (!rejected && save() !== false) {
      draft[key] = undefined;
      return;
    }
    draft[key] = value;
  }

  // What is wrong with an address, or nothing. A top-level fixed route or
  // redirect keeps the path rules it always had (see `isPatternPath`).
  private pathProblem(path: string | undefined): string | undefined {
    if (isBlank(path)) {
      return undefined;
    }
    if (!this.isPatternPath(path)) {
      return validateRoutingPath(path);
    }
    let parentNames = this.parentEntry
      ? pathParamNames(this.parentEntry.fullPath)
      : [];
    let parsed = parseRoutePathPattern(normalizeRoutingPath(path!.trim()), {
      usedNames: parentNames,
    });
    return parsed.ok ? undefined : parsed.error.message;
  }

  // The address the route keeps while the one in the field is not valid.
  private get keptPath(): string | undefined {
    return draftsFor(this.rule).path !== undefined &&
      !this.isKindPending &&
      this.hasAddress
      ? this.fullPath
      : undefined;
  }

  // The stored path always starts with "/", which the input shows as a fixed
  // accessory in front of the text the author edits.
  get pathInputValue(): string {
    let raw = this.shownPath ?? '';
    return raw.startsWith('/') ? raw.slice(1) : raw;
  }

  // An example address, shown while the route has none: a route that "Add
  // route" opened starts with no address.
  private get pathPlaceholder(): string | undefined {
    if (this.isPatternPath()) {
      return 'posts/:slug';
    }
    if (!isBlank(this.rule.path)) {
      return undefined;
    }
    return this.kind === 'redirect' ? 'old-page' : 'about';
  }

  // An address that is not valid is never saved: it stays in the form, and
  // the route keeps the last address it had.
  // A saved route switched to another type keeps serving its saved
  // address until the type is saved: the new address is saved with it.
  @action
  setPathFromInput(value: string) {
    let path = `/${(value ?? '').replace(/^\/+/, '')}`;
    let rejected = Boolean(this.pathProblem(path));
    let draft = draftsFor(this.rule);
    if (this.isKindPending && !this.isNew) {
      draft.path = rejected ? path : undefined;
      draft.pendingPath = rejected ? undefined : path;
      if (!rejected) {
        this.maybeApplyKind();
      }
      return;
    }
    this.keepOrSave('path', path, rejected, () => this.saveChange({ path }));
  }

  // A click on a route type only changes the form. The route keeps the
  // type it is saved with until the first value of the new type is entered
  // (see `applyKind`).
  @action
  setKind(value: string) {
    let kind = value as RouteKind;
    let draft = draftsFor(this.rule);
    draft.kind = kind === this.savedKind ? undefined : kind;
    draft.path = undefined;
    draft.pendingPath = undefined;
    draft.refused = undefined;
    draft.where = undefined;
    draft.conditions = undefined;
    draft.whereAsJson = undefined;
    draft.statusCode = undefined;
    draft.pendingType = undefined;
    draft.segments = undefined;
    draft.cardFolder = undefined;
    draft.cardParam = undefined;
    draft.redirectTo = undefined;
  }

  // The card type the form shows: the one picked that is not saved yet, or
  // else the saved one.
  private get shownType(): { module?: string; name?: string } | undefined {
    return draftsFor(this.rule).pendingType ?? this.rule.type;
  }

  // Saves a picked route type once the route has all that the type needs,
  // so the route is never saved half done:
  // - a card by field value route: a card type and a field in the address
  // - a card by file path route: a folder and the file name in the address
  private maybeApplyKind() {
    if (!this.isKindPending) {
      return;
    }
    if (this.kind === 'card-id') {
      this.writeCardPath();
      return;
    }
    if (this.kind === 'field-match') {
      // Every card value names a field, and the filter, as condition rows
      // or as JSON, can be saved: a route that went live without them
      // would serve cards the author meant to leave out, or none.
      let segments = this.addressSegments;
      let values = segments.filter((s) => s.isValue);
      let ready =
        namesType(this.shownType) &&
        segmentsComplete(segments) &&
        values.length > 0 &&
        values.every((s) => s.field) &&
        !filterDraftProblem(draftsFor(this.rule));
      if (ready) {
        this.applyKind();
      }
    }
  }

  // Saves a card type picked for a saved card by field value route once
  // the address and the filter in the form fit it: every field they use is
  // a field of the type, and no part is left to fill in. The type, the
  // address and the filter are saved together, so the route is never saved
  // with a field its card type does not have (validation drops such a
  // route). Returns whether the type was saved.
  private maybeApplyType(): boolean {
    let draft = draftsFor(this.rule);
    let type = draft.pendingType;
    let info = this.isTypePending ? this.typeInfo : undefined;
    if (!type || !info) {
      return false;
    }
    let has = (field: string) => typeHasTopField(info!, field);
    let segments = draft.segments ?? this.parsedSegments;
    let matchFields = segments
      ? segments.flatMap((s) => (s.isValue && s.field ? [s.field] : []))
      : Object.keys(this.rule.match ?? {});
    let conditions = this.filterConditions;
    let where = conditions
      ? whereFromConditions(conditions, this.valueKinds)
      : usableWhere(this.whereText);
    let fits =
      matchFields.every((field) => !hostRouteMatchFieldProblem(info!, field)) &&
      (!draft.segments ||
        (segmentsComplete(draft.segments) &&
          draft.segments.every((s) => !s.isValue || s.field))) &&
      (conditions
        ? conditions.every((c) => c.field === '' || has(c.field)) &&
          (!draft.conditions || conditions.every(conditionComplete))
        : (where !== undefined || isBlank(this.whereText)) &&
          whereFields(where).every(has));
    if (!fits) {
      return false;
    }
    let change: RouteChange = { type };
    if (draft.segments) {
      Object.assign(change, this.segmentsChange(draft.segments, 'field-match'));
    }
    if (draft.conditions || draft.where !== undefined) {
      change.where = where;
    }
    if (!this.saveChange(change)) {
      return false;
    }
    draft.pendingType = undefined;
    draft.segments = undefined;
    draft.conditions = undefined;
    return true;
  }

  // Decides about a picked card type once its fields are read: the type is
  // saved when the address and the filter fit it. Otherwise each field the
  // type does not have is cleared in the form, for the author to choose
  // again, and the route keeps what it is saved with.
  private settleType = restartableTask(async (type: ResolvedCodeRef) => {
    let rule = this.rule;
    let draft = draftsFor(rule);
    await this.routesEditor?.typeLoaded(type);
    // A reorder can hand this editor another route, and the author can
    // pick again, while the type is read.
    if (this.rule !== rule || draft.pendingType !== type) {
      return;
    }
    let info = this.typeInfo;
    if (this.isKindPending) {
      if (info) {
        this.clearFieldsTypeLacks(info);
      }
      this.maybeApplyKind();
      return;
    }
    if (this.maybeApplyType() || !info) {
      return;
    }
    this.clearFieldsTypeLacks(info);
  });

  // Clears in the form each field of the address and the filter that the
  // card type `info` does not have, for the author to choose again.
  private clearFieldsTypeLacks(info: HostRouteTypeInfo) {
    let draft = draftsFor(this.rule);
    let lacks = (s: AddressSegment) =>
      Boolean(s.field && hostRouteMatchFieldProblem(info, s.field));
    let segments = draft.segments ?? this.parsedSegments;
    if (segments?.some(lacks)) {
      draft.segments = segments.map((s) =>
        lacks(s) ? { ...s, field: undefined } : s,
      );
    }
    let fits = (c: FilterCondition) =>
      c.field === '' || typeHasTopField(info, c.field);
    let conditions = this.filterConditions;
    if (conditions && !conditions.every(fits)) {
      draft.conditions = conditions.map((c) =>
        fits(c) ? c : { ...c, field: '', value: '' },
      );
    }
  }

  // The address and match from the address parts.
  private segmentsChange(
    segments: AddressSegment[],
    kind: RouteKind,
  ): RouteChange {
    let change: RouteChange = {
      path: `/${segments
        .map((s) => (s.isValue ? `:${s.param}` : s.text.trim()))
        .join('/')}`,
    };
    if (kind === 'field-match') {
      let match: Record<string, string> = {};
      for (let segment of segments) {
        if (segment.isValue && segment.field) {
          match[segment.field] = `:${segment.param}`;
        }
      }
      change.match = match;
    }
    return change;
  }

  // What saving the picked route type writes: every key of the other types
  // cleared, so the route never has two types (validation drops a route
  // that does), the values the form holds for the new type, and `values`,
  // which the author has just entered. No key gets a blank value.
  private kindChange(kind: RouteKind, values: RouteChange = {}): RouteChange {
    let draft = draftsFor(this.rule);
    let change: RouteChange = {};
    if (kind !== 'card') {
      // A route with no card is saved with a `"self": null` link, which
      // clears the link the realm stored for the route.
      change.instance = null;
    }
    if (kind !== 'redirect') {
      change.redirectTo = undefined;
    }
    if (kind !== 'card-id') {
      change.card = undefined;
    }
    if (kind !== 'field-match') {
      change.type = undefined;
      change.where = undefined;
      change.match = undefined;
    } else {
      let conditions = draft.conditions;
      let where =
        conditions && conditions.every(conditionComplete)
          ? whereFromConditions(conditions, this.valueKinds)
          : usableWhere(draft.where);
      if (where) {
        change.where = where;
      }
      if (draft.pendingType) {
        change.type = draft.pendingType;
      }
    }
    if (!isDynamicCardKind(kind)) {
      change.parent = undefined;
    }
    change.statusCode = kind === 'card' ? undefined : draft.statusCode;
    if (draft.pendingPath !== undefined) {
      change.path = draft.pendingPath;
    }
    // The address built while the route type was not saved.
    let segments = draft.segments;
    if (segments && segmentsComplete(segments)) {
      Object.assign(change, this.segmentsChange(segments, kind));
    }
    return { ...change, ...values };
  }

  // Saves the picked route type with its first value, `values`, when the
  // server will serve the route that makes (see `stopsServing`). Otherwise
  // the form keeps it all. Without a picked type, it saves `values` alone.
  // Returns whether anything was saved.
  private applyKind(values: RouteChange = {}): boolean {
    let draft = draftsFor(this.rule);
    let kind = draft.kind;
    if (kind === undefined || kind === this.savedKind) {
      draft.kind = undefined;
      draft.statusCode = undefined;
      return this.saveChange(values);
    }
    if (!this.saveChange(this.kindChange(kind, values))) {
      return false;
    }
    draft.kind = undefined;
    draft.statusCode = undefined;
    draft.pendingType = undefined;
    draft.pendingPath = undefined;
    if (draft.segments && segmentsComplete(draft.segments)) {
      draft.segments = undefined;
    }
    if (draft.conditions?.every(conditionComplete)) {
      draft.conditions = undefined;
    }
    return true;
  }

  // Why saving `change` would stop the server serving this route, or a
  // route under it, that it serves now. Nothing when it would not, or when
  // nothing there is served now: a route that is not served can be fixed
  // one value at a time. A route that "Add route" opened is judged when it
  // is saved (see `RouteList.newRuleMissing`).
  private stopsServing(change: RouteChange): string | undefined {
    let editor = this.routesEditor;
    let entry = editor?.entryFor(this.rule);
    if (!editor || !entry || this.isNew) {
      return undefined;
    }
    let key = entry.key;
    let served = [...editor.analysis.statuses]
      .filter(
        ([at, status]) =>
          (at === key || at.startsWith(`${key}.`)) &&
          (status.state === 'served' || status.state === 'warned'),
      )
      .map(([at]) => at);
    if (served.length === 0) {
      return undefined;
    }
    let judged = editor.judgeChange(this.rule, change);
    if (!judged) {
      return 'Checking the card type…';
    }
    if (served.includes(key) && !judged.kept.has(key)) {
      return (
        judged.warnings.find((w) => w.dropped)?.message ??
        'The server would not serve this route.'
      );
    }
    if (served.some((at) => !judged!.kept.has(at))) {
      return this.kind === 'redirect'
        ? 'A redirect can’t have routes under it. Remove them first.'
        : 'A route under this one would no longer be served.';
    }
    return undefined;
  }

  // Saves `change` when the server will still serve what it serves now.
  // Otherwise the form says why (see `RouteDrafts.refused`).
  private saveChange(change: RouteChange): boolean {
    let draft = draftsFor(this.rule);
    draft.refused = this.stopsServing(change);
    if (draft.refused) {
      return false;
    }
    let model = this.args.model as unknown as Record<string, unknown>;
    for (let [key, value] of Object.entries(change)) {
      model[key] = value;
    }
    return true;
  }

  // Redirect

  get redirectToValue(): string {
    return this.shown('redirectTo') ?? '';
  }

  // An empty or a wrong target is never saved: it stays in the form, and
  // the route keeps the last target it had.
  // The first target of a saved route switched to a redirect is saved only
  // when the author leaves the field or presses Enter: that save removes the
  // card the route shows, so a part typed so far, such as "/", must not.
  @action
  setRedirectTo(value: string) {
    this.saveRedirectTo(value ?? '', this.waitsForRedirectCommit);
  }

  @action
  commitRedirectTo() {
    if (this.waitsForRedirectCommit) {
      this.saveRedirectTo(this.redirectToValue, false);
    }
  }

  private get waitsForRedirectCommit(): boolean {
    return this.isKindPending && !this.isNew;
  }

  private saveRedirectTo(value: string, wait: boolean) {
    let rejected = isBlank(value) || Boolean(this.redirectProblem(value));
    this.keepOrSave('redirectTo', value, rejected || wait, () =>
      this.applyKind({ redirectTo: value }),
    );
  }

  // What is wrong with a target, in the words of the form: one the server
  // would not serve.
  private redirectProblem(value: string | undefined): string | undefined {
    if (isBlank(value)) {
      return undefined;
    }
    let target = value!.trim();
    if (validateRedirectTarget(target)) {
      return target.startsWith('//')
        ? 'Start the address with a single /, or enter a full http(s) URL.'
        : 'Start the address with /, such as /about, or enter a full http(s) URL.';
    }
    if (!redirectTargetHasParam(target)) {
      return undefined;
    }
    let parsed = parseRedirectTargetTemplate(target);
    if (typeof parsed === 'string') {
      return parsed;
    }
    let own = pathParamNames(this.fullPath);
    let unknown = parsed.pattern.paramNames.find((name) => !own.includes(name));
    return unknown
      ? `The address ${this.fullPath} has no :${unknown} part to use.`
      : undefined;
  }

  // The target the route keeps while the field is empty or wrong.
  private get keptRedirectTo(): string | undefined {
    return draftsFor(this.rule).redirectTo !== undefined &&
      !this.isKindPending &&
      !isBlank(this.rule.redirectTo)
      ? this.rule.redirectTo
      : undefined;
  }

  private get redirectToIsBlank(): boolean {
    return isBlank(this.redirectToValue);
  }

  get redirectWarning(): string | undefined {
    return this.kind === 'redirect'
      ? this.redirectProblem(this.redirectToValue)
      : undefined;
  }

  // While the route type is not saved yet, the redirect type and the
  // old-address choice are kept with the picked type.
  private get statusCodeValue(): number | undefined {
    return this.isKindPending
      ? draftsFor(this.rule).statusCode
      : this.rule.statusCode;
  }

  private writeStatusCode(code: number | undefined) {
    if (this.isKindPending) {
      draftsFor(this.rule).statusCode = code;
    } else {
      this.args.model.statusCode = code;
    }
  }

  get statusCodeText(): string {
    return String(this.statusCodeValue ?? DEFAULT_REDIRECT_STATUS);
  }

  @action
  setStatusCode(value: string) {
    let code = Number(value);
    if (Number.isFinite(code)) {
      this.writeStatusCode(code);
    }
  }

  // Card id template and field match

  @action
  setCard(value: string): boolean {
    if (isBlank(value)) {
      return false;
    }
    return this.applyKind({ card: value });
  }

  // A card file path the pickers can show: `./<folder>/:<name>`.
  private get cardPathParts(): { folder: string; param: string } | undefined {
    let pattern = parsedCardPath(this.rule.card);
    let folder = pattern ? cardFolder(pattern) : undefined;
    return folder
      ? { folder, param: pattern!.paramNames[pattern!.paramNames.length - 1]! }
      : undefined;
  }

  // A saved file path the pickers can't show, which the form shows as text.
  private get customCardPath(): string | undefined {
    let card = (this.rule.card ?? '').trim();
    return card && !this.cardPathParts ? card : undefined;
  }

  private get selectedCardFolder(): string | undefined {
    return draftsFor(this.rule).cardFolder ?? this.cardPathParts?.folder;
  }

  private get selectedCardParam(): string | undefined {
    let param = draftsFor(this.rule).cardParam ?? this.cardPathParts?.param;
    if (param) {
      return param;
    }
    let values = this.addressSegments.filter((s) => s.isValue && s.param);
    if (values.length === 1) {
      return values[0]!.param;
    }
    let names = this.addressNames;
    return names.length === 1 ? names[0] : undefined;
  }

  private get realmFolderOptions(): RealmFolderOption[] {
    return this.routesEditor?.realmFolderOptions ?? [];
  }

  // Each folder with a sample of its file names, and the folder the route
  // uses if it is not one of them.
  private get cardFolderOptions(): SelectOption[] {
    let options: SelectOption[] = this.realmFolderOptions.map((o) => ({
      value: o.folder,
      label: o.label,
      meta: o.sample || undefined,
    }));
    let current = this.selectedCardFolder;
    return current && !options.some((o) => o.value === current)
      ? [...options, { value: current, label: current }]
      : options;
  }

  private get cardFolderValue(): string {
    return this.selectedCardFolder ?? '';
  }

  @action
  setCardFolder(folder: string) {
    if (!folder) {
      return;
    }
    draftsFor(this.rule).cardFolder = folder;
    this.writeCardPath();
  }

  // Saves the file path once both the folder and the :name are picked, and,
  // for a route type that is not saved yet, once every part of the address
  // is filled in, so the route is never saved with a path that has no
  // :name for the file name.
  private writeCardPath() {
    let folder = this.selectedCardFolder;
    let param = this.selectedCardParam;
    if (!folder || !param) {
      return;
    }
    if (this.isKindPending && !segmentsComplete(this.addressSegments)) {
      return;
    }
    if (this.setCard(`./${folder}/:${param}`)) {
      let draft = draftsFor(this.rule);
      draft.cardFolder = undefined;
      draft.cardParam = undefined;
    }
  }

  // Card type picker

  private get typeOptions(): RealmTypeOption[] {
    let options = this.realmTypeOptions;
    let current = this.shownTypeValue;
    if (!current || options.some((o) => o.value === current)) {
      return options;
    }
    // A type that isn't one of this workspace's card types, such as one
    // whose module can't be read, is named like the others: `Star (./star)`.
    let slash = current.lastIndexOf('/');
    let label =
      slash > 0
        ? `${current.slice(slash + 1)} (${current.slice(0, slash)})`
        : current;
    return [...options, { value: current, label }];
  }

  // The shown card type as an option's value. A saved type's module is read
  // back as a full URL, and an option names a module of this realm by its
  // path in the realm, such as `./pet`.
  private get shownTypeValue(): string {
    let text = codeRefText(this.shownType);
    let realm = this.routesEditor?.realmURL?.href;
    return realm && text.startsWith(realm)
      ? `./${text.slice(realm.length)}`
      : text;
  }

  // An option's value is a code ref as text, `<module>/<name>`: the module
  // is everything before the last `/`.
  @action
  setTypeOption(text: string) {
    let slash = text.lastIndexOf('/');
    if (slash > 0 && slash < text.length - 1) {
      this.setType({
        module: rri(text.slice(0, slash)),
        name: text.slice(slash + 1),
      });
    }
  }

  // Address builder (card by file path and card by field value routes)

  // The route's own path as builder parts, or undefined when the path has
  // a part the builder can't show, such as `:slug.html`.
  private get parsedSegments(): AddressSegment[] | undefined {
    let path = normalizeRoutingPath(this.rule.path ?? '/');
    let parsed = parseRoutePathPattern(path);
    if (!parsed.ok) {
      return undefined;
    }
    let parts = path.split('/').filter(Boolean);
    return parsed.pattern.segments.map((segment, index) =>
      segment.kind === 'param'
        ? {
            isValue: true,
            text: '',
            param: segment.name,
            field: fieldForParam(this.rule.match, segment.name),
          }
        : { isValue: false, text: parts[index]! },
    );
  }

  // The parts the builder shows. A route with no parts yet starts with an
  // empty fixed text and an empty card value, which are saved only when
  // they are filled in.
  private get addressSegments(): AddressSegment[] {
    let draft = draftsFor(this.rule).segments;
    if (draft) {
      return draft;
    }
    let parsed = this.parsedSegments ?? [];
    return parsed.length > 0
      ? parsed
      : [
          { isValue: false, text: '' },
          { isValue: true, text: '' },
        ];
  }

  // The saved address a route keeps while the address in the form is not
  // complete.
  private get keptAddress(): string | undefined {
    let segments = draftsFor(this.rule).segments;
    return !this.isNew &&
      !this.isKindPending &&
      segments &&
      !segmentsComplete(segments)
      ? this.fullPath
      : undefined;
  }

  private get showAddressBuilder(): boolean {
    return (
      isDynamicCardKind(this.kind) &&
      (draftsFor(this.rule).segments !== undefined ||
        this.parsedSegments !== undefined)
    );
  }

  // A card by file path route has one card value: the file name.
  private get canAddValueSegment(): boolean {
    return (
      this.kind !== 'card-id' || !this.addressSegments.some((s) => s.isValue)
    );
  }

  private get valuePlaceholder(): string {
    if (this.kind !== 'field-match' || this.matchFieldOptions.length > 0) {
      return 'Choose a card value';
    }
    switch (this.typeState) {
      case 'none':
        return 'Choose a card type first';
      case 'checking':
        return 'Checking the card type…';
      case 'unreadable':
        return 'The card type can’t be read';
      default:
        return 'The card type has no fields';
    }
  }

  // Where the shown card type is: not chosen, being read, read, or not
  // readable (its module or its definition is missing or has an error).
  private get typeState(): 'none' | 'checking' | 'loaded' | 'unreadable' {
    if (!namesType(this.shownType)) {
      return 'none';
    }
    let read = this.typeRead;
    if (!read || read === 'checking') {
      return 'checking';
    }
    return read.status === 'loaded' ? 'loaded' : 'unreadable';
  }

  // The values a card value part can hold: the card's file name, or the
  // card type's fields that no other part uses.
  @action
  valueChoices(index: number): SelectOption[] {
    if (this.kind === 'card-id') {
      return [{ value: FILE_NAME, label: 'file name' }];
    }
    let segments = this.addressSegments;
    let own = segments[index]?.field;
    let used = segments
      .filter((s, at) => at !== index && s.field)
      .map((s) => s.field);
    let fields = this.matchFieldOptions.filter((f) => !used.includes(f));
    return (own && !fields.includes(own) ? [own, ...fields] : fields).map(
      (field) => ({ value: field, label: field }),
    );
  }

  // The value a card value part holds, or '' while none is picked.
  @action
  valueChoice(index: number): string {
    let segment = this.addressSegments[index];
    if (!segment?.isValue) {
      return '';
    }
    if (this.kind === 'card-id') {
      return segment.param && segment.param === this.selectedCardParam
        ? FILE_NAME
        : '';
    }
    return segment.field ?? '';
  }

  // A `:name` no other part of the address, or of its parents', uses.
  private uniqueParam(base: string, segments: AddressSegment[]): string {
    let name = base.replace(/[^A-Za-z0-9_]/g, '_').replace(/^(?=[0-9])/, '_');
    let used = [
      ...pathParamNames(this.parentFullPath),
      ...segments.map((s) => s.param).filter(Boolean),
    ];
    let candidate = name || 'value';
    for (let n = 2; used.includes(candidate); n++) {
      candidate = `${name}${n}`;
    }
    return candidate;
  }

  // Saves the address when every part is filled in, and, for a card by
  // field value route, the field each card value matches. Until then the
  // parts are kept as a draft.
  private commitSegments(segments: AddressSegment[]) {
    let draft = draftsFor(this.rule);
    if (
      !segmentsComplete(segments) ||
      this.isKindPending ||
      this.isTypePending
    ) {
      // Kept until every part is filled in, and, for a route type or a
      // card type that is not saved yet, until the route has all that the
      // type needs.
      draft.segments = segments;
      this.maybeApplyKind();
      this.maybeApplyType();
      return;
    }
    // An address the server would not serve the route at, such as one with
    // a `..` part, stays in the form with the reason (see
    // `stopsServing`).
    if (this.saveChange(this.segmentsChange(segments, this.kind))) {
      draft.segments = undefined;
    } else {
      draft.segments = segments;
    }
  }

  @action
  setSegmentText(index: number, value: string) {
    let segments = this.addressSegments.map((s) => ({ ...s }));
    segments[index]!.text = (value ?? '').replace(/[^A-Za-z0-9._~%-]/g, '');
    this.commitSegments(segments);
  }

  @action
  setSegmentValue(index: number, choice: string | null) {
    if (!choice) {
      return;
    }
    let segments = this.addressSegments.map((s) => ({ ...s }));
    let segment = segments[index]!;
    if (this.kind === 'card-id') {
      segment.param = segment.param ?? this.uniqueParam('id', segments);
      draftsFor(this.rule).cardParam = segment.param;
      this.commitSegments(segments);
      this.writeCardPath();
      return;
    }
    segment.field = choice;
    segment.param = segment.param ?? this.uniqueParam(choice, segments);
    this.commitSegments(segments);
  }

  @action
  removeSegment(index: number) {
    this.commitSegments(this.addressSegments.filter((_s, at) => at !== index));
  }

  @action
  addTextSegment() {
    this.commitSegments([
      ...this.addressSegments,
      { isValue: false, text: '' },
    ]);
  }

  @action
  addValueSegment() {
    this.commitSegments([...this.addressSegments, { isValue: true, text: '' }]);
  }

  // The :names of the address, the parent's included.
  private get addressNames(): string[] {
    return [
      ...pathParamNames(this.parentFullPath),
      ...pathParamNames(this.rule.path),
    ];
  }

  // A sample address and the card file it shows, made from the author's own
  // settings by putting a sample value in for each :name.
  // None while the address in the form is not complete: the route still
  // has its saved address, which `keptAddress` names.
  private get cardIdExample(): { address: string; file: string } | undefined {
    let template = this.rule.card?.trim();
    let names = this.addressNames;
    if (!template || names.length === 0 || this.keptAddress) {
      return undefined;
    }
    // The :name that is the file name gets the name of a real card file.
    let parts = this.cardPathParts;
    let realName = parts
      ? this.realmFolderOptions.find((o) => o.folder === parts!.folder)
          ?.names[0]
      : undefined;
    let value = (name: string, encode: (v: string) => string = (v) => v) =>
      !names.includes(name)
        ? undefined
        : realName && name === parts?.param
          ? encode(realName)
          : `example-${name}`;
    return {
      address: fillExample(this.fullPath, (name) =>
        value(name, encodeRouteSegment),
      ),
      file: cardFileName(fillExample(template, value)),
    };
  }

  // A sample address and the card it shows, made from the author's own
  // settings by putting a sample value in for each :name.
  private get fieldMatchExample():
    | {
        address: string;
        typeName: string;
        conditions: string;
      }
    | undefined {
    let type = this.shownType;
    if (!namesType(type) || this.keptAddress || this.isTypePending) {
      return undefined;
    }
    let conditions = this.matchRows
      .filter((row) => row.field)
      .map((row) => `${row.field} is example-${row.param}`);
    if (conditions.length === 0) {
      return undefined;
    }
    let names = this.addressNames;
    let address = fillExample(this.fullPath, (name) =>
      names.includes(name) ? `example-${name}` : undefined,
    );
    let typeName = this.loadedType?.displayName ?? type?.name ?? 'matching';
    return { address, typeName, conditions: conditions.join(' and ') };
  }

  // A card by file path or card by field value route, which can be an
  // old address of its cards.
  private get isDynamicCard(): boolean {
    return isDynamicCardKind(this.kind);
  }

  get isAlias(): boolean {
    return this.statusCodeValue === 301;
  }

  @action
  toggleAlias(checked: boolean) {
    this.writeStatusCode(checked ? 301 : undefined);
  }

  // Keeps the picked card type in the form until the route can be saved
  // with it: while the route type is not saved yet, until the route has a
  // card value in its address too; for a saved route, until the address
  // and the filter use only fields of the type (see `settleType`).
  private setType(ref: ResolvedCodeRef) {
    let draft = draftsFor(this.rule);
    if (this.isKindPending) {
      draft.pendingType = ref;
      this.settleType.perform(ref);
      return;
    }
    let editor = this.routesEditor;
    if (!editor) {
      this.args.model.type = ref;
      return;
    }
    let saved = editor.typeRefFor(this.rule.type);
    let picked = editor.typeRefFor(ref);
    if (saved && picked && typeLookupKey(saved) === typeLookupKey(picked)) {
      // The saved type again: the form shows the saved route again.
      if (draft.pendingType) {
        draft.pendingType = undefined;
        draft.segments = undefined;
        draft.conditions = undefined;
        draft.where = undefined;
      }
      return;
    }
    draft.pendingType = ref;
    this.settleType.perform(ref);
  }

  private get realmTypeOptions() {
    return this.routesEditor?.realmTypeOptions ?? [];
  }

  @cached
  private get typeRead() {
    return this.routesEditor?.typeReadFor(this.rule, this.shownType);
  }

  private get loadedType(): LoadedType | undefined {
    return loaded(this.typeRead);
  }

  // The name of a card type, as its definition gives it once it is read.
  private typeName(type: { module?: string; name?: string } | undefined) {
    return (
      this.routesEditor?.loadedTypeFor(this.rule, type)?.displayName ??
      type?.name ??
      ''
    );
  }

  private get typeInfo(): HostRouteTypeInfo | undefined {
    return this.loadedType?.info;
  }

  // The fields a `:name` can match: the type's own fields that hold a plain
  // value. A field of a link or a compound field is matched with a dotted
  // path, which the author types.
  @cached
  private get matchFieldOptions(): string[] {
    let fields = this.typeInfo?.fields ?? {};
    let base = this.loadedType?.baseFields ?? [];
    return Object.entries(fields)
      .filter(
        ([name, field]) =>
          field.isPrimitive &&
          field.type === 'contains' &&
          !base.includes(name),
      )
      .map(([name]) => name);
  }

  // The `:name`s of the route's own path, each with the field it matches.
  private get matchRows(): { param: string; field: string }[] {
    return pathParamNames(this.rule.path).map((param) => ({
      param,
      field: fieldForParam(this.rule.match, param) ?? '',
    }));
  }

  @cached
  get whereText(): string {
    let draft = draftsFor(this.rule).where;
    if (draft !== undefined) {
      return draft;
    }
    let where = this.rule.where;
    return where && Object.keys(where).length > 0
      ? JSON.stringify(where, null, 2)
      : '';
  }

  // The `where` filter as JSON. Text that doesn't parse, or a filter the
  // server would drop the route for, stays a draft and isn't written, so
  // the route keeps the last filter that worked.
  @action
  setWhereText(value: string) {
    draftsFor(this.rule).where = value;
    if (this.isKindPending) {
      // A filter alone does not make a route. It is saved with the route
      // type, once the route has all that the type needs.
      this.maybeApplyKind();
      return;
    }
    if (this.isTypePending) {
      // Saved with the card type, when it fits the type.
      this.maybeApplyType();
      return;
    }
    let text = (value ?? '').trim();
    if (isNoFilter(text)) {
      this.saveChange({ where: undefined });
      return;
    }
    let where = usableWhere(text);
    if (where) {
      this.saveChange({ where });
    }
  }

  // Filter conditions

  // What a filter compares each field of the card type with.
  private get valueKinds(): Record<string, FilterValueKind> {
    return this.loadedType?.valueKinds ?? {};
  }

  // The conditions the filter shows, or undefined when the filter is shown
  // as JSON: the author chose that, or the filter has a part the rows can't
  // show.
  private get filterConditions(): FilterCondition[] | undefined {
    let draft = draftsFor(this.rule);
    if (draft.whereAsJson) {
      return undefined;
    }
    if (draft.conditions) {
      return draft.conditions;
    }
    if (draft.where !== undefined) {
      // JSON the author is typing stays JSON.
      return undefined;
    }
    return conditionsFromWhere(
      this.isKindPending ? undefined : (this.rule.where ?? undefined),
    );
  }

  // The fields a condition can test: the card type's own fields that hold
  // a plain value.
  @cached
  private get filterFields(): string[] {
    let base = this.loadedType?.baseFields ?? [];
    return Object.keys(this.valueKinds).filter((name) => !base.includes(name));
  }

  // The filter that the conditions make, as it is saved in realm.json: only
  // the conditions that are filled in.
  @cached
  get filterJson(): string | undefined {
    let where = whereFromConditions(
      (this.filterConditions ?? []).filter(conditionComplete),
      this.valueKinds,
    );
    return where ? JSON.stringify(where, null, 2) : undefined;
  }

  // A condition is written as its field's kind of value, which is known
  // only once the card type is read.
  private get conditionsLocked(): boolean {
    return this.readOnly || this.typeState !== 'loaded';
  }

  private get filterIsJson(): boolean {
    return this.filterConditions === undefined;
  }

  private get noFilterFields(): boolean {
    return this.filterFields.length === 0;
  }

  private get filterHint(): string {
    if (this.noFilterFields) {
      switch (this.typeState) {
        case 'none':
          return 'Choose a card type first. Then you can give an address only to the cards that pass a condition.';
        case 'checking':
          return 'Checking the card type…';
        case 'unreadable':
          return 'The card type can’t be read, so no condition can be added or changed.';
        default:
          return 'The card type has no fields that a condition can test.';
      }
    }
    let conditions = this.filterConditions ?? [];
    if (conditions.length === 0) {
      return 'Every card of the type gets an address. Add a condition to give an address only to some cards.';
    }
    return conditions.every(conditionComplete)
      ? 'Only the cards that pass every condition get an address.'
      : 'Fill in every condition. Until then, the filter is not saved.';
  }

  // Saves the filter when every condition is filled in. Until then the
  // conditions are kept as a draft, and the route keeps its last filter.
  private commitConditions(conditions: FilterCondition[]) {
    let draft = draftsFor(this.rule);
    draft.where = undefined;
    if (
      this.isKindPending ||
      this.isTypePending ||
      !conditions.every(conditionComplete)
    ) {
      draft.conditions = conditions;
      // A route type or a card type that is not saved yet is saved with
      // the filter, when the filter completes it.
      this.maybeApplyKind();
      this.maybeApplyType();
      return;
    }
    let where = whereFromConditions(conditions, this.valueKinds);
    draft.conditions = this.saveChange({ where }) ? undefined : conditions;
  }

  // The fields a condition can test: the card type's fields that hold a
  // plain value, and the condition's own field.
  @action
  conditionFields(index: number): SelectOption[] {
    let fields = this.filterFields;
    let own = this.filterConditions?.[index]?.field;
    return (own && !fields.includes(own) ? [own, ...fields] : fields).map(
      (field) => ({ value: field, label: field }),
    );
  }

  @action
  conditionKind(index: number): FilterValueKind {
    let field = this.filterConditions?.[index]?.field ?? '';
    return this.valueKinds[field] ?? 'text';
  }

  @action
  addCondition() {
    let conditions = this.filterConditions ?? [];
    this.commitConditions([
      ...conditions,
      { field: '', negate: false, value: '' },
    ]);
  }

  @action
  removeCondition(index: number) {
    this.commitConditions(
      (this.filterConditions ?? []).filter((_c, at) => at !== index),
    );
  }

  @action
  setConditionField(index: number, field: string | null) {
    if (!field) {
      return;
    }
    let conditions = (this.filterConditions ?? []).map((c) => ({ ...c }));
    let condition = conditions[index]!;
    if (condition.field !== field) {
      // A value for another field may not suit this one.
      condition.value = this.valueKinds[field] === 'boolean' ? 'true' : '';
    }
    condition.field = field;
    this.commitConditions(conditions);
  }

  @action
  setConditionNegate(index: number, value: string) {
    let conditions = (this.filterConditions ?? []).map((c) => ({ ...c }));
    conditions[index]!.negate = value === 'true';
    this.commitConditions(conditions);
  }

  @action
  setConditionValue(index: number, value: string | null) {
    let conditions = (this.filterConditions ?? []).map((c) => ({ ...c }));
    conditions[index]!.value = value ?? '';
    this.commitConditions(conditions);
  }

  // The JSON shows the saved filter: a row that is not filled in was never
  // saved, and a saved condition being changed is still saved as it was.
  // While the route type or the card type is not saved, the JSON shows
  // what the filled-in rows will be saved as.
  @action
  writeFilterAsJson() {
    let draft = draftsFor(this.rule);
    let where =
      draft.conditions && (this.isKindPending || this.isTypePending)
        ? whereFromConditions(
            draft.conditions.filter(conditionComplete),
            this.valueKinds,
          )
        : this.isKindPending
          ? undefined
          : this.rule.where;
    draft.conditions = undefined;
    draft.where =
      where && Object.keys(where).length > 0
        ? JSON.stringify(where, null, 2)
        : '';
    draft.whereAsJson = true;
  }

  // The JSON filter as condition rows, when the rows can show it. JSON that
  // does not parse stays JSON, for the author to fix.
  private get jsonFilterFitsRows(): boolean {
    let text = this.whereText.trim();
    if (!text) {
      return true;
    }
    let parsed = parseWhere(text);
    return parsed !== undefined && conditionsFromWhere(parsed) !== undefined;
  }

  @action
  useFilterRows() {
    let draft = draftsFor(this.rule);
    let conditions = conditionsFromWhere(parseWhere(this.whereText));
    if (!conditions) {
      return;
    }
    draft.whereAsJson = undefined;
    draft.where = undefined;
    draft.conditions =
      this.isKindPending || this.isTypePending ? conditions : undefined;
  }

  private get whereInvalid(): boolean {
    return this.whereStatus?.ok === false;
  }

  @cached
  private get whereStatus(): { ok: boolean; message: string } | undefined {
    let text = this.whereText.trim();
    if (!text) {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        message: 'Not valid JSON. The route keeps the last filter that was.',
      };
    }
    if (isNoFilter(text)) {
      return {
        ok: true,
        message: 'No filter: every card of the type gets an address.',
      };
    }
    let problem = hostRouteWhereProblem(parsed);
    if (!problem) {
      return { ok: true, message: 'The browser can check this filter.' };
    }
    // Typed text that the route isn't saved with: the route keeps its last
    // filter.
    let kept =
      draftsFor(this.rule).where !== undefined
        ? ' The route keeps the last filter that worked.'
        : '';
    return { ok: false, message: `${problem.replace(/\.$/, '')}.${kept}` };
  }

  // Parent link

  // A dynamic route under a dynamic route needs the link between their
  // cards, which is known only once the route has a card type.
  private get showParentLink(): boolean {
    return (
      isDynamicCardKind(this.kind) &&
      isDynamicCardKind(this.parentEntry?.kind) &&
      (this.kind === 'card-id' || namesType(this.shownType))
    );
  }

  private get parentRule(): RoutingRuleField | undefined {
    return this.parentEntry?.rule;
  }

  @cached
  private get parentLinkCandidates(): {
    field: string;
    side: 'child' | 'parent';
    kind: 'linksTo' | 'linksToMany';
  }[] {
    let parent = this.parentRule;
    if (!parent || !this.routesEditor) {
      return [];
    }
    let childType = this.typeInfo;
    let parentType = this.routesEditor.typeInfoFor(parent);
    if (childType && parentType) {
      return hostRouteParentLinkCandidates(childType, parentType);
    }
    // Only one side's type is known: offer its stored link fields.
    let known = childType ?? parentType;
    let side: 'child' | 'parent' = childType ? 'child' : 'parent';
    return Object.entries(known?.fields ?? {})
      .filter(
        ([, field]) =>
          (field.type === 'linksTo' || field.type === 'linksToMany') &&
          !field.isQueryBacked,
      )
      .map(([field, def]) => ({
        field,
        side,
        kind: def.type as 'linksTo' | 'linksToMany',
      }));
  }

  private get parentLinkHint(): string {
    let candidates = this.parentLinkCandidates;
    if (candidates.length === 0) {
      return 'Name the link field between this route’s card and its parent route’s card.';
    }
    return `Links between the two cards: ${candidates
      .map(
        (c) =>
          `${c.field} (${c.kind}, on the ${c.side === 'child' ? 'child' : 'parent'} route’s card)`,
      )
      .join(', ')}.`;
  }

  // The link the server finds by itself: the only link between the two
  // cards. The editor never writes it. `parent` is needed only when two or
  // more links are possible, and then the author names one.
  private get inferredParentField(): string | undefined {
    if (!this.showParentLink || !isBlank(this.rule.parent)) {
      return undefined;
    }
    let parent = this.parentRule;
    if (!parent || !this.typeInfo || !this.routesEditor?.typeInfoFor(parent)) {
      return undefined;
    }
    let candidates = this.parentLinkCandidates;
    return candidates.length === 1 ? candidates[0]!.field : undefined;
  }

  private get parentHelp(): string {
    if (this.parentLinkMustBeNamed) {
      return `${this.parentLinkHint} A card by file path route has no card type, so the link can’t be found by itself: choose it.`;
    }
    let inferred = this.inferredParentField;
    if (inferred) {
      return `Not needed: ${inferred} is the only link between the two cards, and the server uses it. Name a link only when there are two or more.`;
    }
    return `${this.parentLinkHint} When there are two or more, name the one to use.`;
  }

  get parentValue(): string {
    return this.rule.parent ?? '';
  }

  // The automatic choice is ''. With no automatic choice, nothing is
  // selected until a link is named.
  private get parentSelectValue(): string {
    return this.parentValue;
  }

  // The parent link choices: "found by the server" (no `parent`), then each
  // link between the two cards, and the saved link if it is not one of them.
  // When the server can't find the link by itself, there is no automatic
  // choice: the author names one.
  private get parentChoices(): SelectOption[] {
    let fields = this.parentLinkCandidates.map((c) => c.field);
    let current = this.parentValue;
    if (current && !fields.includes(current)) {
      fields = [current, ...fields];
    }
    return (this.parentLinkMustBeNamed ? fields : ['', ...fields]).map(
      (field) => ({ value: field, label: this.parentChoiceLabel(field) }),
    );
  }

  private get parentLinkMustBeNamed(): boolean {
    return parentLinkMustBeNamed(this.rule, this.kind, this.parentEntry);
  }

  private parentChoiceLabel(field: string): string {
    if (field) {
      return field;
    }
    let inferred = this.inferredParentField;
    return inferred
      ? `Automatic (${inferred}, the only link)`
      : 'Automatic (the only link)';
  }

  @action
  setParent(value: string | null) {
    this.saveChange({ parent: isBlank(value) ? undefined : value!.trim() });
  }

  // Name

  get nameValue(): string {
    return this.shown('name') ?? '';
  }

  // A name another route has is never saved: the server would stop serving
  // the route. It stays in the form, and the route keeps its last name.
  @action
  setName(value: string) {
    this.keepOrSave('name', value, Boolean(this.nameTakenBy(value)), () => {
      this.args.model.name = isBlank(value) ? undefined : value;
    });
  }

  // The number of the other route that has this name, if one has it.
  private nameTakenBy(value: string | undefined): string | undefined {
    let name = value?.trim();
    if (!name || !this.routesEditor) {
      return undefined;
    }
    for (let [rule, entry] of this.routesEditor.entries) {
      if (rule !== this.rule && rule.name?.trim() === name) {
        return entry.label;
      }
    }
    return undefined;
  }

  private get nameProblem(): string | undefined {
    let draft = draftsFor(this.rule).name;
    let taken = draft === undefined ? undefined : this.nameTakenBy(draft);
    if (!taken) {
      return undefined;
    }
    let kept = isBlank(this.rule.name)
      ? 'Until then, the route has no name.'
      : `Until then, the route keeps the name ${this.rule.name}.`;
    return `Route ${taken} already has this name. ${kept}`;
  }

  // Child routes

  // A redirect resolves no card, so it can't have child routes.
  // A new route gets child routes after it is saved.
  private get canHaveChildren(): boolean {
    return !this.isNew && this.kind !== 'redirect';
  }

  // The child routes of a route switched to a redirect still show, so the
  // author can remove them: the redirect is not saved until then (see
  // `stopsServing`).
  private get canAddChild(): boolean {
    return this.canHaveChildren && this.isOpen;
  }

  private get childRules(): RoutingRuleField[] {
    return this.rule.routes ?? [];
  }

  // Child routes show under a closed route too. The button to add one shows
  // only in the open form.
  private get showChildren(): boolean {
    return (
      !this.isNew &&
      (this.childRules.length > 0 || (this.canHaveChildren && this.isOpen))
    );
  }

  @action
  setChildren(rules: RoutingRuleField[]) {
    this.args.model.routes = rules;
  }

  // A child of a dynamic route is dynamic too: a fixed route can't be
  // under one. So it starts as a field match.
  @action
  createChild(): RoutingRuleField {
    let RuleClass = this.rule.constructor as typeof RoutingRuleField;
    let child = new RuleClass({});
    if (isDynamicCardKind(this.kind)) {
      // Only in the form: nothing is saved until the route is complete.
      draftsFor(child).kind = 'field-match';
    }
    newRuleParents.set(child, this.rule);
    return child;
  }

  // A fixed card route has a card, or a link to one that is missing.
  private get hasCard(): boolean {
    return hasCardLink(this.rule);
  }

  private get showChooseCard(): boolean {
    return this.isKindPending || !this.hasCard;
  }

  @action
  changeCard() {
    this.chooseCard.perform();
  }

  // The same chooser the link field opens, locked to this realm.
  private chooseCard = restartableTask(async () => {
    let consumingRealm = this.consumingRealm;
    let cardId = await chooseCard(
      { filter: { type: baseCardRef } },
      {
        offerToCreate: {
          ref: baseCardRef,
          relativeTo: undefined,
          realmURL: consumingRealm,
        },
        createNewCard: this.args.createCard,
        consumingRealm,
        lockConsumingRealm: consumingRealm != null,
      },
    );
    if (!cardId || !this.cardContext?.store) {
      return;
    }
    let card = await this.cardContext.store.get(cardId);
    if (isCardInstance(card)) {
      this.applyKind({ instance: card as CardDef });
    }
  });

  // The chooser for a fixed route's card is locked to the realm the config
  // belongs to.
  get consumingRealm(): URL | undefined {
    return this.routesEditor?.realmURL ?? this.rule[realmURL];
  }

  <template>
    <div
      class={{cn 'route' this.statusState}}
      data-test-routing-rule-edit
      data-test-route={{this.entry.label}}
    >
      <header class={{cn 'route-header' open=this.isOpen}}>
        <div class='route-title'>
          {{#if this.entry}}
            <span class='order-number' data-test-route-number>
              {{this.entry.label}}
            </span>
          {{/if}}
          {{#if this.showsFullPath}}
            <code class='full-path' data-test-route-full-path>
              {{~#each this.fullPathParts as |part|~}}
                {{~#if part.isParam~}}
                  <span class='param'>{{part.text}}</span>
                {{~else~}}
                  {{part.text}}
                {{~/if~}}
              {{~/each~}}
            </code>
          {{else}}
            <span class='no-address' data-test-route-no-address>New route</span>
          {{/if}}
          <Chip
            @label={{this.kindLabel}}
            @dot={{false}}
            @appearance='outlined'
            data-test-route-form
          />
          {{#if this.statusLabel}}
            <Chip
              @label={{this.statusLabel}}
              @tone={{this.statusTone}}
              data-test-route-status={{this.statusState}}
            />
          {{/if}}
        </div>
        {{#if this.summary}}
          <span class='summary-text' data-test-route-summary>
            {{this.summary}}
          </span>
        {{/if}}
        {{#unless this.isNew}}
          <Button
            @tone='neutral'
            @appearance='plain'
            @size='s'
            class='toggle-button'
            aria-label='{{if
              this.isOpen
              "Close"
              "Edit"
            }} route {{this.entry.label}}'
            aria-expanded={{if this.isOpen 'true' 'false'}}
            aria-controls={{if this.isOpen this.bodyId}}
            {{on 'click' this.toggleOpen}}
            data-test-route-toggle
          >
            {{if this.isOpen 'Close' 'Edit'}}
          </Button>
        {{/unless}}
      </header>
      {{#if this.closedProblem}}
        <p
          class={{cn 'closed-problem' this.statusState}}
          data-test-route-closed-problem
        >{{this.closedProblem}}</p>
      {{/if}}
      {{#if this.isOpen}}
        {{#if this.notes.length}}
          <ul class='order-notes'>
            {{#each this.notes as |note|}}
              <li data-test-route-order-note>{{note}}</li>
            {{/each}}
          </ul>
        {{/if}}
        <div class='route-body' id={{this.bodyId}}>
          <div class='field-row'>
            <span class='form-label' id='{{this.guid}}-kind-label'>Route type</span>
            <div class='form-value'>
              {{! RadioGroup names its radios once per instance, which keeps
                each route's radios independent. }}
              <RadioGroup
                @options={{this.kindOptions}}
                @value={{this.kind}}
                @onValueChange={{this.setKind}}
                @disabled={{this.readOnly}}
                aria-labelledby='{{this.guid}}-kind-label'
                aria-describedby='{{this.guid}}-kind-note'
                data-test-routing-rule-kind
              />
              <span id='{{this.guid}}-kind-note' class='kind-note'>
                <span class='hint' data-test-route-kind-description>
                  {{this.kindDescription}}
                </span>
                {{#if this.keptKindNote}}
                  <span class='hint pending' data-test-route-kind-kept>
                    {{this.keptKindNote}}
                  </span>
                {{/if}}
              </span>
              {{#if (eq this.kind 'field-match')}}
                <details class='how-it-works' data-test-route-match-how>
                  <summary class='how-title'>How does this work?</summary>
                  <p>Say each Post card has a
                    <code>slug</code>
                    field, such as
                    <code>hello-world</code>. One route can show each post by
                    its slug:</p>
                  <dl class='how-settings'>
                    <dt>Card type</dt>
                    <dd>Post</dd>
                    <dt>Address</dt>
                    <dd>The fixed text
                      <code>posts</code>, then the card value
                      <code>slug</code></dd>
                  </dl>
                  <p>A visitor to
                    <code>/posts/hello-world</code>
                    sees the Post card whose slug is
                    <code>hello-world</code>. The address stays the same when
                    the card's file is renamed. A filter, such as "status is
                    published", gives an address only to some cards.</p>
                </details>
              {{/if}}
              {{#if (eq this.kind 'card-id')}}
                <details class='how-it-works' data-test-route-card-how>
                  <summary class='how-title'>How does this work?</summary>
                  <p>Say this workspace has the card files
                    <code>Post/hello.json</code>
                    and
                    <code>Post/intro.json</code>. One route can show both:</p>
                  <dl class='how-settings'>
                    <dt>Cards from</dt>
                    <dd>Post</dd>
                    <dt>Address</dt>
                    <dd>The fixed text
                      <code>posts</code>, then the card value
                      <code>file name</code></dd>
                  </dl>
                  <p>A visitor to
                    <code>/posts/hello</code>
                    sees the card in
                    <code>Post/hello.json</code>. A visitor to
                    <code>/posts/intro</code>
                    sees the card in
                    <code>Post/intro.json</code>. A new file in the Post folder
                    gets its address with no change to the route.</p>
                </details>
              {{/if}}
            </div>
          </div>

          {{#if (eq this.kind 'card-id')}}
            <div class='field-row'>
              <span class='form-label'>Cards from</span>
              <div class='form-value'>
                {{#if this.customCardPath}}
                  <code class='custom-value' data-test-route-card-custom>
                    {{this.customCardPath}}
                  </code>
                  <span class='hint'>This file path was written by hand. Choose
                    where the cards are to replace it.</span>
                {{/if}}
                <Select
                  @options={{this.cardFolderOptions}}
                  @value={{this.cardFolderValue}}
                  @onValueChange={{this.setCardFolder}}
                  @placeholder='Choose where the cards are'
                  @searchEnabled={{true}}
                  @disabled={{this.readOnly}}
                  @label='Cards from'
                  class='route-select'
                  data-test-route-card-folder
                />
                <span class='hint'>Each card is a file in a folder of this
                  workspace, such as Star/sirius.json. The route shows the cards
                  of the folder that you choose.</span>
              </div>
            </div>
          {{else if (eq this.kind 'field-match')}}
            <div class='field-row'>
              <span class='form-label'>Card type</span>
              <div class='form-value'>
                <Select
                  @options={{this.typeOptions}}
                  @value={{this.shownTypeValue}}
                  @onValueChange={{this.setTypeOption}}
                  @placeholder='Choose a card type'
                  @searchEnabled={{true}}
                  @disabled={{this.readOnly}}
                  @label='Card type'
                  class='route-select'
                  data-test-route-type-select
                />
                {{#if (eq this.typeRead 'checking')}}
                  <span class='hint' data-test-route-type-hint>
                    Checking the card type…
                  </span>
                {{else if this.keptTypeNote}}
                  <span class='hint pending' data-test-route-type-kept>
                    {{this.keptTypeNote}}
                  </span>
                {{else}}
                  <span class='hint'>The card type of this workspace whose cards
                    the route shows.</span>
                {{/if}}
              </div>
            </div>
          {{/if}}

          {{#if this.showAddressBuilder}}
            <div class='field-row'>
              <span
                class='form-label'
                id='{{this.guid}}-address-label'
              >Address</span>
              <div class='form-value'>
                <div
                  class='address-builder'
                  role='group'
                  aria-labelledby='{{this.guid}}-address-label'
                  data-test-address-builder
                >
                  <span class='address-prefix'>{{this.pathPrefix}}</span>
                  {{#each this.addressSegments key='@index' as |segment index|}}
                    {{#if index}}
                      <span class='address-slash'>/</span>
                    {{/if}}
                    <span class='address-part'>
                      {{#if segment.isValue}}
                        <Select
                          @options={{this.valueChoices index}}
                          @value={{this.valueChoice index}}
                          @onValueChange={{fn this.setSegmentValue index}}
                          @placeholder={{this.valuePlaceholder}}
                          @disabled={{this.readOnly}}
                          @label='Card value in the address'
                          class='address-value'
                          data-test-address-value={{index}}
                          data-test-route-match-field={{segment.param}}
                        />
                      {{else}}
                        <Input
                          @value={{segment.text}}
                          @onInput={{fn this.setSegmentText index}}
                          @placeholder='posts'
                          @disabled={{this.readOnly}}
                          aria-label='Fixed text in the address'
                          class='address-text'
                          {{ignoredByPasswordManagers}}
                          data-test-address-text={{index}}
                        />
                      {{/if}}
                      {{#unless this.readOnly}}
                        <IconButton
                          @label='Remove address part {{ordinal index}}'
                          @icon={{XIcon}}
                          @appearance='plain'
                          @size='s'
                          {{on 'click' (fn this.removeSegment index)}}
                          data-test-address-remove={{index}}
                        />
                      {{/unless}}
                    </span>
                  {{/each}}
                </div>
                {{#unless this.readOnly}}
                  <div class='address-actions'>
                    <Button
                      @tone='neutral'
                      @appearance='outlined'
                      @size='s'
                      @icon={{PlusIcon}}
                      {{on 'click' this.addTextSegment}}
                      data-test-address-add-text
                    >
                      Fixed text
                    </Button>
                    {{#if this.canAddValueSegment}}
                      <Button
                        @tone='neutral'
                        @appearance='outlined'
                        @size='s'
                        @icon={{PlusIcon}}
                        {{on 'click' this.addValueSegment}}
                        data-test-address-add-value
                      >
                        Card value
                      </Button>
                    {{/if}}
                  </div>
                {{/unless}}
                {{#if this.keptAddress}}
                  <span class='hint pending' data-test-address-kept>Until the
                    address is complete, the route keeps the address
                    <code>{{this.keptAddress}}</code>.</span>
                {{/if}}
                <span class='hint'>Fixed text is the same for every card, such
                  as posts. A card value is different for each card, such as its
                  slug, so each card gets its own address.</span>
                {{#if (eq this.kind 'card-id')}}
                  {{#if this.cardIdExample}}
                    <span class='example' data-test-route-card-example>
                      With these settings, a visitor to
                      <code>{{this.cardIdExample.address}}</code>
                      sees the card in
                      <code>{{this.cardIdExample.file}}</code>.
                    </span>
                  {{/if}}
                {{else}}
                  {{#if this.fieldMatchExample}}
                    <span class='example' data-test-route-match-example>
                      With these settings, a visitor to
                      <code>{{this.fieldMatchExample.address}}</code>
                      sees the
                      {{this.fieldMatchExample.typeName}}
                      card whose
                      {{this.fieldMatchExample.conditions}}.
                    </span>
                  {{/if}}
                {{/if}}
              </div>
            </div>
          {{else}}
            <div class='field-row'>
              <label class='form-label' for='{{this.guid}}-path'>Address</label>
              <div class='form-value'>
                {{! The prefix is the parent's address, cut from its start
                  when it is long: the end is the part next to the text. }}
                <InputGroup
                  @invalid={{if this.pathWarning true false}}
                  @disabled={{this.readOnly}}
                  class='path-cell'
                  data-test-path-input
                >
                  <:before as |Accessories|>
                    <Accessories.Text>
                      <span class='path-prefix' title={{this.pathPrefix}}><bdi
                          dir='ltr'
                        >{{this.pathPrefix}}</bdi></span>
                    </Accessories.Text>
                  </:before>
                  <:default as |Controls|>
                    <Controls.Input
                      @value={{this.pathInputValue}}
                      @onInput={{this.setPathFromInput}}
                      @disabled={{this.readOnly}}
                      @placeholder={{this.pathPlaceholder}}
                      id='{{this.guid}}-path'
                      aria-invalid={{if this.pathWarning 'true'}}
                      aria-describedby='{{this.guid}}-path-note'
                      {{ignoredByPasswordManagers}}
                    />
                  </:default>
                </InputGroup>
                <span id='{{this.guid}}-path-note' class='field-note'>
                  {{#if this.pathWarning}}
                    <span
                      class='hint pending'
                      role='status'
                      data-test-path-warning
                    >{{this.pathWarning}}</span>
                  {{/if}}
                  {{#if this.keptPath}}
                    <span class='hint pending' data-test-path-kept>Until then,
                      the route keeps the address
                      {{this.keptPath}}.</span>
                  {{else if (not this.pathWarning)}}
                    <span class='hint'>{{this.pathHelp}}</span>
                  {{/if}}
                </span>
              </div>
            </div>
          {{/if}}

          {{#if (eq this.kind 'redirect')}}
            <div class='field-row'>
              <label class='form-label' for='{{this.guid}}-redirect'>Send
                visitors to</label>
              <div class='form-value'>
                <Input
                  @controlId='{{this.guid}}-redirect'
                  @value={{this.redirectToValue}}
                  @onInput={{this.setRedirectTo}}
                  @placeholder='/about or https://example.com/page'
                  @disabled={{this.readOnly}}
                  @invalid={{if this.redirectWarning true false}}
                  @describedBy='{{this.guid}}-redirect-note'
                  {{on 'change' this.commitRedirectTo}}
                  {{ignoredByPasswordManagers}}
                  data-test-redirect-input
                />
                <span id='{{this.guid}}-redirect-note' class='field-note'>
                  {{#if this.redirectWarning}}
                    <span
                      class='hint pending'
                      role='status'
                      data-test-redirect-warning
                    >{{this.redirectWarning}}</span>
                  {{/if}}
                  {{#if this.keptRedirectTo}}
                    <span class='hint pending' data-test-redirect-kept>
                      {{#if this.redirectToIsBlank}}
                        Enter where to send visitors. Until you do, the route
                        keeps sending them to
                        {{this.keptRedirectTo}}.
                      {{else}}
                        Until then, the route keeps sending visitors to
                        {{this.keptRedirectTo}}.
                      {{/if}}
                    </span>
                  {{else if (not this.redirectWarning)}}
                    <span class='hint'>A path on this site or a full URL. It can
                      use the :name parts of the address, such as /p/:id.</span>
                  {{/if}}
                </span>
              </div>
            </div>
            <div class='field-row'>
              <span class='form-label' id='{{this.guid}}-status-label'>Redirect
                type</span>
              <div class='form-value'>
                <div class='status-code-cell'>
                  <Select
                    @options={{this.statusCodeOptions}}
                    @value={{this.statusCodeText}}
                    @onValueChange={{this.setStatusCode}}
                    @disabled={{this.readOnly}}
                    @labelledBy='{{this.guid}}-status-label'
                    class='status-code-select'
                    data-test-status-code-select
                  />
                </div>
                <span class='hint'>Permanent tells browsers and search engines
                  that the page moved for good. Temporary keeps the old address.</span>
              </div>
            </div>
          {{else if (eq this.kind 'field-match')}}
            <div class='field-row'>
              <span class='form-label' id='{{this.guid}}-filter-label'>Filter
                <span class='optional'>optional</span></span>
              <div
                class='form-value'
                role='group'
                aria-labelledby='{{this.guid}}-filter-label'
                data-test-route-filter
              >
                {{#if this.filterIsJson}}
                  <Textarea
                    @value={{this.whereText}}
                    @onInput={{this.setWhereText}}
                    @disabled={{this.readOnly}}
                    @invalid={{this.whereInvalid}}
                    @describedBy='{{this.guid}}-where-note'
                    aria-label='Filter as JSON'
                    data-test-route-where-input
                  />
                  {{#if this.whereStatus}}
                    <span
                      id='{{this.guid}}-where-note'
                      class={{cn
                        'hint'
                        ok=this.whereStatus.ok
                        bad=(not this.whereStatus.ok)
                      }}
                      role='status'
                      data-test-route-where-status={{if
                        this.whereStatus.ok
                        'ok'
                        'bad'
                      }}
                    >{{this.whereStatus.message}}</span>
                  {{else}}
                    <span id='{{this.guid}}-where-note' class='hint'>Leave it
                      empty to give every card of the type an address.</span>
                  {{/if}}
                  {{#if (and this.jsonFilterFitsRows (not this.readOnly))}}
                    <div class='address-actions'>
                      <Button
                        @tone='neutral'
                        @appearance='outlined'
                        @size='s'
                        {{on 'click' this.useFilterRows}}
                        data-test-filter-rows
                      >
                        Use conditions
                      </Button>
                    </div>
                  {{/if}}
                {{else}}
                  {{#each
                    this.filterConditions key='@index'
                    as |condition index|
                  }}
                    <div
                      class='filter-condition'
                      data-test-filter-condition={{index}}
                    >
                      <span class='filter-word'>{{if
                          index
                          'and'
                          'Only cards where'
                        }}</span>
                      <Select
                        @options={{this.conditionFields index}}
                        @value={{condition.field}}
                        @onValueChange={{fn this.setConditionField index}}
                        @placeholder='Choose a field'
                        @disabled={{this.conditionsLocked}}
                        @label='Field'
                        data-test-filter-field={{index}}
                      />
                      <Select
                        @options={{this.negateOptions}}
                        @value={{if condition.negate 'true' 'false'}}
                        @onValueChange={{fn this.setConditionNegate index}}
                        @disabled={{this.conditionsLocked}}
                        @label='Is or is not'
                        data-test-filter-negate={{index}}
                      />
                      {{#if (eq (this.conditionKind index) 'boolean')}}
                        <Select
                          @options={{this.booleanOptions}}
                          @value={{condition.value}}
                          @onValueChange={{fn this.setConditionValue index}}
                          @disabled={{this.conditionsLocked}}
                          @label='Value'
                          data-test-filter-value={{index}}
                        />
                      {{else}}
                        <Input
                          @type={{if
                            (eq (this.conditionKind index) 'number')
                            'number'
                            'text'
                          }}
                          @value={{condition.value}}
                          @onInput={{fn this.setConditionValue index}}
                          @placeholder='Value'
                          @disabled={{this.conditionsLocked}}
                          aria-label='Value'
                          {{ignoredByPasswordManagers}}
                          data-test-filter-value={{index}}
                        />
                      {{/if}}
                      {{#unless this.readOnly}}
                        <IconButton
                          @label='Remove condition {{ordinal index}}'
                          @icon={{XIcon}}
                          @appearance='plain'
                          @size='s'
                          {{on 'click' (fn this.removeCondition index)}}
                          data-test-filter-remove={{index}}
                        />
                      {{/unless}}
                    </div>
                  {{/each}}
                  {{#unless this.readOnly}}
                    <div class='address-actions'>
                      <Button
                        @tone='neutral'
                        @appearance='outlined'
                        @size='s'
                        @icon={{PlusIcon}}
                        @disabled={{this.noFilterFields}}
                        {{on 'click' this.addCondition}}
                        data-test-filter-add
                      >
                        Condition
                      </Button>
                      <Button
                        @tone='neutral'
                        @appearance='plain'
                        @size='s'
                        {{on 'click' this.writeFilterAsJson}}
                        data-test-filter-json
                      >
                        Write as JSON
                      </Button>
                    </div>
                  {{/unless}}
                  <span
                    class='hint'
                    data-test-filter-hint
                  >{{this.filterHint}}</span>
                  {{#if this.filterJson}}
                    <pre
                      class='filter-json'
                      aria-label='The filter as JSON'
                      data-test-filter-json-preview
                    >{{this.filterJson}}</pre>
                  {{/if}}
                {{/if}}
              </div>
            </div>
          {{else if (eq this.kind 'card')}}
            <div class='field-row'>
              <span class='form-label' id='{{this.guid}}-card-label'>Card</span>
              <div class='form-value'>
                <div
                  class='card-picker'
                  role='group'
                  aria-labelledby='{{this.guid}}-card-label'
                >
                  {{#if this.showChooseCard}}
                    {{! A route with no card gets one from the chooser, which
                      also saves a route type that is not saved yet. The link
                      field only shows a chosen card. }}
                    <Button
                      @tone='neutral'
                      @appearance='outlined'
                      @size='s'
                      @icon={{PlusIcon}}
                      @busy={{this.chooseCard.isRunning}}
                      @disabled={{this.readOnly}}
                      {{on 'click' this.changeCard}}
                      data-test-add-new='instance'
                    >
                      Choose card
                    </Button>
                  {{else}}
                    {{! The card is shown, not edited here: "Change card" picks
                        another. A one-card route always has a card. }}
                    <div class='card-slot' data-test-route-card>
                      <@fields.instance @format='fitted' />
                    </div>
                  {{/if}}
                  {{#if this.hasCard}}
                    {{#unless this.readOnly}}
                      <div class='card-actions'>
                        <Button
                          @tone='neutral'
                          @appearance='outlined'
                          @size='s'
                          @busy={{this.chooseCard.isRunning}}
                          {{on 'click' this.changeCard}}
                          data-test-route-change-card
                        >
                          Change card
                        </Button>
                      </div>
                    {{/unless}}
                  {{/if}}
                </div>
                {{#if this.hasAddress}}
                  <span class='hint'>Visitors to
                    <code>{{this.fullPath}}</code>
                    see this card.</span>
                {{/if}}
              </div>
            </div>
          {{/if}}

          {{#if this.isDynamicCard}}
            <div class='field-row'>
              <span class='form-label'>Old address</span>
              <div class='form-value'>
                <Checkbox
                  @checked={{this.isAlias}}
                  @disabled={{this.readOnly}}
                  @onCheckedChange={{this.toggleAlias}}
                  @label="Redirect to the card's main address (301)"
                  class='checkbox-row'
                  data-test-route-alias
                />
                <span class='hint'>Turn this on for an address that you replaced
                  with a new one. Links to the old address keep working.</span>
              </div>
            </div>
          {{/if}}

          {{#if this.showParentLink}}
            <div class='field-row' data-test-route-parent>
              <span class='form-label'>Parent link</span>
              <div class='form-value'>
                <Select
                  @options={{this.parentChoices}}
                  @value={{this.parentSelectValue}}
                  @placeholder={{if
                    this.parentLinkMustBeNamed
                    'Choose the link'
                  }}
                  @onValueChange={{this.setParent}}
                  @disabled={{this.readOnly}}
                  @label='Parent link'
                  class='route-select'
                  data-test-route-parent-select
                />
                <span
                  class='hint'
                  data-test-route-parent-hint
                >{{this.parentHelp}}</span>
              </div>
            </div>
          {{/if}}

          <div class='field-row'>
            <label class='form-label' for='{{this.guid}}-name'>Route name
              <span class='optional'>optional</span></label>
            <div class='form-value name-value'>
              <Input
                @controlId='{{this.guid}}-name'
                @value={{this.nameValue}}
                @onInput={{this.setName}}
                @disabled={{this.readOnly}}
                @invalid={{if this.nameProblem true false}}
                @describedBy='{{this.guid}}-name-note'
                {{ignoredByPasswordManagers}}
                data-test-route-name-input
              />
              {{#if this.nameProblem}}
                <span
                  id='{{this.guid}}-name-note'
                  class='hint pending'
                  role='status'
                  data-test-route-name-taken
                >{{this.nameProblem}}</span>
              {{else}}
                <span id='{{this.guid}}-name-note' class='hint'>A name that card
                  templates use to link to this route, such as
                  <code>{{this.nameExample}}</code>. It must be unique.</span>
              {{/if}}
            </div>
          </div>

          {{#if this.refused}}
            <Alert @tone='warning' role='status' data-test-route-refused>Not
              saved:
              {{this.refused}}</Alert>
          {{/if}}
          {{#each this.routeWarnings as |warning|}}
            <Alert
              @tone={{if warning.dropped 'danger' 'warning'}}
              data-test-route-warning={{warning.code}}
            >
              {{if warning.dropped 'Not served: '}}{{warning.message}}
            </Alert>
          {{/each}}
        </div>
      {{/if}}
      {{#if this.showChildren}}
        <div class='children' data-test-child-routes>
          {{#if this.childRules.length}}
            <span class='children-label'>Child routes of
              <code>{{this.fullPath}}</code></span>
          {{/if}}
          <RouteList
            @items={{@fields.routes}}
            @rules={{this.childRules}}
            @onChange={{this.setChildren}}
            @createRule={{this.createChild}}
            @addLabel='Add child route'
            @isChildList={{true}}
            @canAdd={{this.canAddChild}}
          />
        </div>
      {{/if}}
    </div>
    <style scoped>
      .route {
        /* The width of the address and name inputs, which line up. */
        --_route-input-width: 28rem;
        /* The tint behind a :name in an address. */
        --_route-param-bg: color-mix(in oklch, var(--primary) 18%, transparent);
        container-type: inline-size;
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius);
        background-color: var(--background);
        color: var(--foreground);
      }
      .route.dropped {
        border-color: var(--destructive-ink);
      }
      /* The title and the Edit button share the first line; the summary
         has a line of its own, so every closed route reads the same way. */
      .route-header {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        align-items: center;
        gap: var(--boxel-sp-2xs) var(--boxel-sp-xs);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
      }
      .route-title {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-2xs) var(--boxel-sp-xs);
        min-width: 0;
      }
      .route-header > .summary-text {
        grid-column: 1 / -1;
        grid-row: 2;
      }
      .route-header.open {
        border-bottom: 1px solid var(--border);
      }
      .summary-text {
        min-width: 0;
        font-size: var(--boxel-font-size-sm);
        color: var(--muted-foreground);
        overflow-wrap: break-word;
      }
      .toggle-button {
        grid-column: 2;
        grid-row: 1;
      }
      .closed-problem {
        padding: 0 var(--boxel-sp-sm) var(--boxel-sp-xs);
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
        color: var(--warning-ink);
      }
      .closed-problem.dropped {
        color: var(--destructive-ink);
      }
      .order-number {
        font-family: var(--font-mono);
        font-size: var(--boxel-font-size-xs);
        font-weight: 500;
        line-height: var(--boxel-line-height-xs);
        background-color: var(--foreground);
        color: var(--background);
        border-radius: var(--boxel-border-radius-xs);
        padding: 0 var(--boxel-sp-2xs);
      }
      .no-address {
        font-size: var(--boxel-font-size-sm);
        font-weight: 600;
        color: var(--muted-foreground);
      }
      .full-path {
        min-width: 0;
        font-family: var(--font-mono);
        font-size: var(--boxel-font-size-sm);
        font-weight: 600;
        overflow-wrap: break-word;
      }
      .param {
        color: var(--foreground);
        background-color: var(--_route-param-bg);
        border-radius: var(--boxel-border-radius-2xs);
        padding: 0 var(--boxel-sp-6xs);
        font-family: var(--font-mono);
      }
      .order-notes {
        list-style: none;
        margin: 0;
        padding: var(--boxel-sp-2xs) var(--boxel-sp-sm) 0;
        display: grid;
        gap: var(--boxel-sp-5xs);
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
        color: var(--muted-foreground);
      }
      .route-body {
        display: grid;
        gap: var(--boxel-sp-xs);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm) var(--boxel-sp-sm);
      }
      /* One row per setting: a label column and a value column, the way the
         realm config lays out its own fields. */
      .field-row {
        display: grid;
        grid-template-columns: 8.5rem minmax(0, 1fr);
        gap: var(--boxel-sp-2xs) var(--boxel-sp-sm);
        align-items: start;
        min-width: 0;
      }
      .form-label {
        font-size: var(--boxel-font-size-sm);
        font-weight: 600;
        color: var(--foreground);
        padding-top: var(--boxel-sp-2xs);
      }
      .optional {
        display: block;
        font-size: var(--boxel-font-size-xs);
        font-weight: 400;
        color: var(--muted-foreground);
      }
      .form-value {
        display: grid;
        gap: var(--boxel-sp-5xs);
        min-width: 0;
      }
      .kind-note,
      .field-note {
        display: grid;
        gap: var(--boxel-sp-5xs);
      }
      /* The fixed part in front of the editable text: "/", or the parent's
         address. A long one is cut from its start, so the end next to the
         text stays in view. */
      .path-prefix {
        display: block;
        max-width: 12rem;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        direction: rtl;
        font-family: var(--font-mono);
        /* The accessory pads both its ends, and the input pads its start:
           without the accessory's end padding, the prefix and the text
           read as one address. The right side, as the span is right to
           left. */
        margin-right: calc(-1 * var(--boxel-input-group-padding-x));
      }
      .path-cell {
        max-width: var(--_route-input-width);
      }
      .status-code-cell {
        justify-self: start;
        min-width: 11rem;
        max-width: 100%;
      }
      .card-picker {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xs);
        min-width: 0;
      }
      .card-slot {
        flex: 1 1 16rem;
        min-width: 0;
        height: 4rem;
        container-type: size;
      }
      .card-actions {
        display: flex;
        gap: var(--boxel-sp-2xs);
      }
      .name-value {
        max-width: var(--_route-input-width);
      }
      .checkbox-row {
        padding-top: var(--boxel-sp-2xs);
      }
      .hint,
      .example {
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
        color: var(--muted-foreground);
      }
      .example {
        color: var(--foreground);
      }
      .how-it-works {
        display: grid;
        gap: var(--boxel-sp-2xs);
        max-width: 40rem;
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border-radius: var(--boxel-border-radius);
        background-color: color-mix(
          in oklch,
          var(--foreground) 4%,
          transparent
        );
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
      }
      .route-select {
        max-width: 24rem;
      }
      .address-builder {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-2xs);
      }
      .address-prefix,
      .address-slash {
        font-family: var(--font-mono);
        color: var(--muted-foreground);
      }
      .address-part {
        display: inline-flex;
        align-items: center;
        gap: var(--boxel-sp-5xs);
      }
      .address-text {
        width: 9rem;
      }
      .address-value {
        min-width: 12rem;
      }
      .address-actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--boxel-sp-2xs);
      }
      .custom-value {
        font-family: var(--font-mono);
        overflow-wrap: anywhere;
      }
      /* One condition per row: field, is or is not, value, remove. */
      .filter-condition {
        display: grid;
        grid-template-columns:
          minmax(0, 1.2fr) minmax(5.5rem, auto) minmax(0, 1fr)
          auto;
        align-items: center;
        gap: var(--boxel-sp-2xs);
      }
      .filter-json {
        margin: 0;
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        background-color: var(--muted);
        border-radius: var(--boxel-border-radius-sm);
        font-family: var(--font-mono);
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      .filter-word {
        grid-column: 1 / -1;
        font-size: var(--boxel-font-size-sm);
        color: var(--muted-foreground);
      }
      .how-title {
        font-weight: 600;
        cursor: pointer;
      }
      .how-it-works:not([open]) {
        background-color: transparent;
        padding: 0;
      }
      .how-settings {
        display: grid;
        grid-template-columns: max-content minmax(0, 1fr);
        gap: var(--boxel-sp-5xs) var(--boxel-sp-sm);
        margin: 0;
      }
      .how-settings dt {
        color: var(--muted-foreground);
      }
      .how-settings dd {
        margin: 0;
      }
      .how-it-works code {
        font-family: var(--font-mono);
        overflow-wrap: anywhere;
      }
      .hint code,
      .example code {
        font-family: var(--font-mono);
        overflow-wrap: anywhere;
      }
      .hint.ok {
        color: var(--success-ink);
      }
      .hint.bad {
        color: var(--destructive-ink);
      }
      /* An edit the route waits for before it changes. */
      .hint.pending {
        color: var(--warning-ink);
      }
      .children {
        display: grid;
        gap: var(--boxel-sp-xs);
        border-top: 1px dashed var(--border);
        border-left: 3px solid var(--border-strong);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm) var(--boxel-sp-sm)
          var(--boxel-sp);
      }
      .children-label {
        font-size: var(--boxel-font-size-xs);
        font-weight: 600;
        color: var(--muted-foreground);
      }
      .children-label code {
        font-family: var(--font-mono);
      }
      @container (max-width: 520px) {
        .field-row {
          grid-template-columns: minmax(0, 1fr);
        }
      }
    </style>
  </template>
}
